/**
 * Per-source WebCodecs video decode pipeline (spec §2.3 / §4 Phase 3).
 *
 * Responsibilities:
 *   - Own one VideoDecoder for one source's video track.
 *   - Feed it EncodedVideoChunks assembled from byte-range batches served by
 *     the Demux Worker over the data plane (lookahead-bounded, never whole-file).
 *   - Latest-Wins Scrubbing: seekTo() calls decoder.reset(), drops every
 *     queued/in-flight batch, jumps to the nearest keyframe ≤ target and
 *     refills. Intermediate seeks collapse because the scheduler only ever
 *     passes the NEWEST SAB target here.
 *   - Backpressure: queued samples/bytes are capped; feeding resumes on the
 *     decoder's `dequeue` event.
 *   - Output frames are uploaded to GPU textures immediately and closed
 *     (frame.close()) per spec §2.3 — decoded pixels never linger in RAM.
 *   - A small presentation-ordered frame cache answers "which texture shows
 *     at local time T?" for the compositor.
 */

import { keyframeAtOrBefore } from '../shared/mp4-parse';
import type { TrackIndexData } from '../shared/protocol';
import type { SourceTrackInfo } from '../shared/source-info';

/** One byte-range response from the Demux Worker. */
export interface SampleBatch {
  first: number;
  count: number;
  buffer: ArrayBuffer;
  ptsSec: Float64Array;
  dtsSec: Float64Array;
  sizes: Uint32Array;
  offsetsRel: Float64Array;
  keyframes: Uint8Array;
}

export interface CachedFrame {
  ptsSec: number;
  texture: WebGLTexture;
  width: number;
  height: number;
}

/** GPU ownership boundary — implemented by the compositor. */
export interface FrameSink {
  /** Upload a decoded frame to a texture. Caller closes the frame right after. */
  upload(frame: VideoFrame): { texture: WebGLTexture; width: number; height: number } | null;
  /** Delete an evicted texture (memory-cleanup checklist, spec §4). */
  release(texture: WebGLTexture): void;
}

// ── Backpressure / cache tunables ───────────────────────────────────────────

/**
 * Module-level probe cache: `codec:descriptionLen` → support promise.
 * Decoders are only created for configs this browser build can actually parse —
 * codec-free builds (CI/headless) then get one clear status message instead of
 * a cascade of "Failed to parse avcC" / "closed codec" errors per seek.
 */
const supportCache = new Map<string, Promise<boolean>>();

export function isVideoConfigSupported(codec: string, description: Uint8Array | null): Promise<boolean> {
  const key = `${codec}:${description?.length ?? 0}`;
  const cached = supportCache.get(key);
  if (cached) return cached;
  const p: Promise<boolean> = VideoDecoder.isConfigSupported({ codec, description: description ?? undefined })
    .then((r) => r.supported === true)
    .catch(() => false);
  supportCache.set(key, p);
  return p;
}

const QUEUE_SAMPLE_LIMIT = 96;          // max samples handed to the decoder
const QUEUE_BYTE_LIMIT = 12 * 1024 * 1024; // ≈12MB of encoded data in flight
const REQUEST_BATCH = 64;               // samples per demux request
// Decode-ahead bound. Keep it SMALL: the frame cache must still contain the
// frame covering the current playhead, and a large lookahead would evict it
// (cache holds only the most recent N frames). The queue caps above provide
// the real buffering slack.
const LOOKAHEAD_SEC = 0.15;
const FRAME_CACHE_SIZE = 24;            // decoded frames kept for display
const FRAME_CACHE_PIXEL_BUDGET = 256 * 1024 * 1024; // ≈256MB of RGBA textures

export class SourceVideoDecoder {
  /** Index tables pushed by the Demux Worker (may arrive after construction). */
  indexData: TrackIndexData | null = null;

  private decoder: VideoDecoder | null = null;
  private batches: SampleBatch[] = [];        // sorted by `first`, unconsumed only
  private inflightFirsts = new Set<number>();
  private nextSampleIdx = 0;
  private queuedSamples = 0;
  private queuedBytes = 0;
  private targetPts = -Infinity;
  private frameCache: CachedFrame[] = [];     // sorted ascending by pts
  private cachedPixels = 0;                   // RGBA pixels held by the cache
  private disposed = false;
  /** Consecutive errors without a successful output — permanent-stop guard. */
  private errorStreak = 0;
  private failedPermanently = false;

  constructor(
    readonly sourceId: string,
    readonly track: SourceTrackInfo,
    private readonly sink: FrameSink,
    private readonly requestSamples: (sourceId: string, trackIdx: number, first: number, count: number) => void,
    private readonly onStatus: (msg: string) => void,
  ) {}

  // ── Public API ────────────────────────────────────────────────────────────

  setIndex(data: TrackIndexData): void {
    this.indexData = data;
    this.pump();
  }

  /** Continuous playback advance — extends the decode target (no reset). */
  setTarget(targetSec: number): void {
    if (this.disposed) return;
    this.targetPts = targetSec;
    this.pump();
  }

  /** Stop feeding (clip became inactive). Cached frames are kept briefly. */
  pause(): void {
    this.targetPts = -Infinity;
  }

  /**
   * Latest-Wins seek: reset the decoder, jump to the nearest keyframe ≤ target
   * and refill. Called when the SAB playhead jumps (scrub / seek command).
   */
  seekTo(targetSec: number): void {
    if (this.disposed || !this.indexData) return;
    const kf = keyframeAtOrBefore(this.indexData, targetSec);
    this.nextSampleIdx = kf < 0 ? 0 : kf;
    this.targetPts = targetSec;

    // Drop everything queued/in-flight — the new target wins immediately.
    if (this.decoder) {
      try { this.decoder.reset(); } catch { /* already closed */ }
      this.configureDecoder(); // reset() returns to default state → reconfigure
    }
    this.batches.length = 0;
    this.inflightFirsts.clear();
    this.queuedSamples = 0;
    this.queuedBytes = 0;

    // Flush the frame cache completely: after a seek, both stale-past AND
    // stale-future cached frames are useless (the decoder will re-produce the
    // window around the new target). Keeping them would also poison eviction —
    // sorted insert + shift-oldest would discard freshly decoded low-pts frames.
    for (const f of this.frameCache) this.sink.release(f.texture);
    this.frameCache.length = 0;
    this.cachedPixels = 0;

    this.pump();
  }

  /** The texture that should be visible at local time `targetPts`, if any. */
  frameAt(targetPts: number): CachedFrame | null {
    let best: CachedFrame | null = null;
    for (const f of this.frameCache) {
      if (f.ptsSec <= targetPts + 1e-6 && (!best || f.ptsSec > best.ptsSec)) best = f;
    }
    return best;
  }

  /** pts of the next sample that will be decoded (-1 at EOF) — scheduler hint. */
  get decodeFrontier(): number {
    if (!this.indexData || this.nextSampleIdx >= this.indexData.keyframes.length) return -1;
    return this.indexData.dtsSec[this.nextSampleIdx];
  }

  /** Feed a batch response from the data plane. */
  onBatch(batch: SampleBatch): void {
    if (this.disposed) return;
    this.inflightFirsts.delete(batch.first);
    // Drop fully-consumed batches, then insert (keep sorted by `first`).
    this.batches = this.batches.filter((b) => b.first + b.count > this.nextSampleIdx);
    if (batch.count > 0) {
      let i = this.batches.length;
      while (i > 0 && this.batches[i - 1].first > batch.first) i--;
      this.batches.splice(i, 0, batch);
    }
    this.pump();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try { this.decoder?.close(); } catch { /* noop */ }
    this.decoder = null;
    for (const f of this.frameCache) this.sink.release(f.texture);
    this.frameCache.length = 0;
    this.cachedPixels = 0;
    this.batches.length = 0;
    this.inflightFirsts.clear();
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private configureDecoder(): void {
    if (!this.decoder) return;
    const config: VideoDecoderConfig = {
      codec: this.track.codecString,
      description: this.track.description ?? undefined,
      optimizeForLatency: false,
    };
    try {
      this.decoder.configure(config);
    } catch (err) {
      // Synchronous configure failure counts toward the permanent-failure guard.
      this.handleDecoderError(`configure failed for ${this.track.codecString}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private ensureDecoder(): void {
    if (this.decoder || this.disposed || this.failedPermanently) return;
    const dec = new VideoDecoder({
      output: (frame: VideoFrame): void => this.onFrame(frame),
      error: (e: unknown): void => {
        this.handleDecoderError(e instanceof Error ? e.message : String(e));
      },
    });
    this.decoder = dec;
    dec.ondequeue = (): void => this.pump(); // backpressure valve
    this.configureDecoder();
  }

  /**
   * Single funnel for ALL decoder failures (async error events AND synchronous
   * decode()/configure() throws). After 3 consecutive failures without a
   * successful output, the source is given up on permanently — no infinite
   * reset/configure loops against an unusable codec.
   */
  private handleDecoderError(msg: string): void {
    if (this.failedPermanently) return;

    // A "closed codec" throw means Chrome already tore the decoder down — no
    // retry can succeed. Give up immediately instead of cascading reset →
    // configure-throw → reset … through the failure guard.
    if (this.decoder && this.decoder.state === 'closed') {
      this.failedPermanently = true;
      this.onStatus(`decoder for ${this.sourceId} failed permanently (${msg}) — giving up on this source`);
      this.decoder = null;
      return;
    }

    this.errorStreak++;
    if (this.errorStreak >= 3) {
      this.failedPermanently = true;
      this.onStatus(`decoder for ${this.sourceId} failed permanently (${msg}) — giving up on this source`);
      try { this.decoder?.close(); } catch { /* noop */ }
      this.decoder = null;
      return;
    }
    this.onStatus(`decoder error for ${this.sourceId}: ${msg}`);
    if (this.decoder) {
      try { this.decoder.reset(); } catch { /* noop */ }
      this.configureDecoder();
    }
  }

  private onFrame(frame: VideoFrame): void {
    if (this.disposed) { frame.close(); return; }
    this.errorStreak = 0; // healthy output resets the failure guard
    const ptsSec = frame.timestamp / 1e6;
    const uploaded = this.sink.upload(frame);
    frame.close(); // spec §2.3 — close immediately after GPU upload
    if (!uploaded) return;

    const entry: CachedFrame = { ptsSec, ...uploaded };
    let i = this.frameCache.length;
    while (i > 0 && this.frameCache[i - 1].ptsSec > ptsSec) i--;
    this.frameCache.splice(i, 0, entry);
    this.cachedPixels += entry.width * entry.height;
    // Evict oldest-first beyond the count cap OR the pixel budget (4K safety).
    while (
      this.frameCache.length > FRAME_CACHE_SIZE ||
      this.cachedPixels > FRAME_CACHE_PIXEL_BUDGET
    ) {
      const old = this.frameCache.shift()!;
      this.cachedPixels -= old.width * old.height;
      this.sink.release(old.texture);
    }
  }

  private batchCovering(sampleIdx: number): SampleBatch | null {
    for (const b of this.batches) {
      if (sampleIdx >= b.first && sampleIdx < b.first + b.count) return b;
    }
    return null;
  }

  private requestRange(): void {
    const first = this.nextSampleIdx;
    if (this.inflightFirsts.has(first)) return; // response already on the wire
    this.inflightFirsts.add(first);
    const count = Math.min(REQUEST_BATCH, this.sampleCount - first);
    this.requestSamples(this.sourceId, this.track.trackIdx, first, Math.max(1, count));
  }

  private get sampleCount(): number {
    return this.indexData?.keyframes.length ?? 0;
  }

  /** Feed the decoder toward targetPts while queue caps allow. */
  private pump(): void {
    if (this.disposed) return;
    this.ensureDecoder();
    const dec = this.decoder;
    const idx = this.indexData;
    if (!dec || !idx || this.targetPts === -Infinity) return;

    const n = idx.keyframes.length;
    while (this.nextSampleIdx < n) {
      // Decode-ahead bound: stop once the frontier passes target + lookahead.
      if (idx.dtsSec[this.nextSampleIdx] > this.targetPts + LOOKAHEAD_SEC) break;
      // Backpressure caps — resumed via the decoder's dequeue event → pump().
      if (this.queuedSamples >= QUEUE_SAMPLE_LIMIT || this.queuedBytes >= QUEUE_BYTE_LIMIT) break;

      const batch = this.batchCovering(this.nextSampleIdx);
      if (!batch) {
        this.requestRange();
        break; // wait for the data plane
      }

      let off = this.nextSampleIdx - batch.first;
      while (
        off < batch.count &&
        this.queuedSamples < QUEUE_SAMPLE_LIMIT &&
        this.queuedBytes < QUEUE_BYTE_LIMIT
      ) {
        const s = batch.first + off;
        if (s >= n) break;
        // Lookahead bound ALSO applies inside a batch — otherwise one response
        // would feed far past target+lookahead and trip the scheduler's
        // backward-jump heuristic into a reset storm.
        if (idx.dtsSec[s] > this.targetPts + LOOKAHEAD_SEC) break;
        const data = new Uint8Array(batch.buffer, batch.offsetsRel[off], batch.sizes[off]);
        try {
          dec.decode(new EncodedVideoChunk({
            type: batch.keyframes[off] === 1 ? 'key' : 'delta',
            timestamp: Math.round(batch.ptsSec[off] * 1e6),
            data,
          }));
        } catch (err) {
          this.handleDecoderError(`decode() failed: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        this.queuedSamples++;
        this.queuedBytes += batch.sizes[off];
        this.nextSampleIdx = s + 1;
        off++;
      }
    }

    // Accounting: queued counters decrease as the decoder consumes them —
    // approximate via dequeue events to keep pump() cheap and lock-free.
    if (dec.decodeQueueSize === 0 && this.queuedSamples > 0) {
      this.queuedSamples = 0;
      this.queuedBytes = 0;
    }
  }
}
