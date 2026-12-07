/**
 * Per-clip AudioDecoder → SharedArrayBuffer ring producer (spec §2.4 Phase 5).
 *
 * One instance per ACTIVE audio clip. Owns an AudioDecoder, feeds it from the
 * Demux Worker's byte-range service, converts decoded AudioData to interleaved
 * stereo Float32 and writes it into the clip's ring slot in the audio SAB.
 * The AudioWorklet is the consumer; this class is the single producer of
 * `wptr` (the worklet owns `rptr`).
 *
 * Backpressure: feeding pauses while the ring is fuller than RING_SOFT_LIMIT —
 * decoded-but-unwritten PCM queues in `pending` and drains as the worklet
 * consumes. Seeks bump the slot generation so the consumer flushes instantly.
 */

import { keyframeAtOrBefore } from '../shared/mp4-parse';
import type { TrackIndexData } from '../shared/protocol';
import type { SourceTrackInfo } from '../shared/source-info';
import {
  SLOT_FRAME_CAPACITY,
  slotActive, slotGeneration, slotWptr, slotRptr, slotTrackIdx,
  slotSampleRate, slotDataOffset,
} from '../shared/audio-sab';

const LOOKAHEAD_SEC = 0.25;        // decode this far past the playhead target
const RING_SOFT_LIMIT_FRAMES = 96_000; // ≈1s @48k stereo before pausing feed
const REQUEST_BATCH = 256;         // audio samples per demux request

export interface AudioSampleBatch {
  first: number;
  count: number;
  buffer: ArrayBuffer;
  ptsSec: Float64Array;
  dtsSec: Float64Array;
  sizes: Uint32Array;
  offsetsRel: Float64Array;
}

export class AudioClipDecoder {
  indexData: TrackIndexData | null = null;

  private decoder: AudioDecoder | null = null;
  private batches: AudioSampleBatch[] = [];
  private inflightFirsts = new Set<number>();
  private nextSampleIdx = 0;
  private targetPts = -Infinity;
  private disposed = false;
  private failed = false;

  /** Decoded stereo frames awaiting ring space (interleaved Float32). */
  private pending: Float32Array[] = [];
  private pendingFrames = 0;

  private readonly i32: Int32Array;
  private readonly f64: Float64Array;
  private readonly ring: Float32Array;
  private readonly dataBase: number;

  constructor(
    readonly clipId: string,
    readonly sourceId: string,
    readonly track: SourceTrackInfo,
    readonly slot: number,
    readonly storeTrackIdx: number,
    audioSab: SharedArrayBuffer,
    private readonly requestSamples: (sourceId: string, trackIdx: number, first: number, count: number) => void,
    private readonly onStatus: (msg: string) => void,
  ) {
    this.i32 = new Int32Array(audioSab, 0, 8192 / 4);
    this.f64 = new Float64Array(audioSab, 8192, 4096 / 8);
    this.ring = new Float32Array(audioSab);
    this.dataBase = slotDataOffset(slot);
  }

  setIndex(data: TrackIndexData): void {
    this.indexData = data;
    this.pump();
  }

  /** Activate the ring slot + decoder and start at `targetSec`. */
  start(targetSec: number): void {
    if (this.disposed || this.failed) return;
    // Slot reset: bump generation (consumer flushes), zero both pointers.
    Atomics.add(this.i32, slotGeneration(this.slot), 1);
    Atomics.store(this.i32, slotWptr(this.slot), 0);
    Atomics.store(this.i32, slotRptr(this.slot), 0);
    this.f64[slotSampleRate(this.slot)] = this.track.sampleRate;
    Atomics.store(this.i32, slotTrackIdx(this.slot), this.storeTrackIdx);
    Atomics.store(this.i32, slotActive(this.slot), 1);

    this.pending.length = 0;
    this.pendingFrames = 0;
    this.seekTo(targetSec);
  }

  /** Release the slot and tear down the decoder. */
  stop(): void {
    Atomics.store(this.i32, slotActive(this.slot), 0);
    try { this.decoder?.close(); } catch { /* noop */ }
    this.decoder = null;
    this.pending.length = 0;
    this.pendingFrames = 0;
    this.targetPts = -Infinity;
  }

  dispose(): void {
    if (this.disposed) return;
    this.stop();
    this.disposed = true;
  }

  /** Latest-Wins seek: reset decoder to nearest sample ≤ target, flush ring. */
  seekTo(targetSec: number): void {
    if (this.disposed || this.failed || !this.indexData) return;
    const kf = keyframeAtOrBefore(this.indexData, targetSec);
    this.nextSampleIdx = Math.max(0, kf < 0 ? 0 : kf);
    this.targetPts = targetSec;

    if (this.decoder) {
      try { this.decoder.reset(); } catch { /* noop */ }
      this.configureDecoder();
    } else {
      this.ensureDecoder();
    }
    // Flush ring + consumer state.
    Atomics.add(this.i32, slotGeneration(this.slot), 1);
    Atomics.store(this.i32, slotWptr(this.slot), 0);
    Atomics.store(this.i32, slotRptr(this.slot), 0);
    this.pending.length = 0;
    this.pendingFrames = 0;
    this.pump();
  }

  setTarget(targetSec: number): void {
    if (this.disposed || this.failed) return;
    this.targetPts = targetSec;
    this.pump();
  }

  onBatch(batch: AudioSampleBatch): void {
    if (this.disposed || this.failed) return;
    this.inflightFirsts.delete(batch.first);
    this.batches = this.batches.filter((b) => b.first + b.count > this.nextSampleIdx);
    if (batch.count > 0) {
      let i = this.batches.length;
      while (i > 0 && this.batches[i - 1].first > batch.first) i--;
      this.batches.splice(i, 0, batch);
    }
    this.pump();
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private ensureDecoder(): void {
    if (this.decoder || this.disposed || this.failed) return;
    const dec = new AudioDecoder({
      output: (data: AudioData): void => this.onAudioData(data),
      error: (e: unknown): void => {
        this.failed = true;
        this.onStatus(`audio decoder failed for clip ${this.clipId}: ${e instanceof Error ? e.message : String(e)}`);
        try { this.decoder?.close(); } catch { /* noop */ }
        this.decoder = null;
      },
    });
    this.decoder = dec;
    dec.ondequeue = (): void => this.pump();
    this.configureDecoder();
  }

  private configureDecoder(): void {
    if (!this.decoder) return;
    const config: AudioDecoderConfig = {
      codec: this.track.codecString,
      description: this.track.description ?? undefined,
      sampleRate: this.track.sampleRate || 48000,
      numberOfChannels: Math.max(1, this.track.channelCount || 2),
    };
    try {
      this.decoder.configure(config);
    } catch (err) {
      this.failed = true;
      this.onStatus(`audio configure failed for ${this.clipId} (${config.codec}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private onAudioData(data: AudioData): void {
    const frames = data.numberOfFrames;
    const ch = data.numberOfChannels;
    if (frames === 0) { data.close(); return; }

    // Convert to interleaved f32 in one shot, then downmix/upmix to stereo.
    const tmp = new Float32Array(frames * ch);
    try {
      data.copyTo(tmp, { format: 'f32', planeIndex: 0 });
    } catch {
      data.close();
      return;
    }
    data.close(); // cleanup checklist (spec §4)

    const stereo = new Float32Array(frames * 2);
    if (ch === 1) {
      for (let i = 0; i < frames; i++) { stereo[i * 2] = tmp[i]; stereo[i * 2 + 1] = tmp[i]; }
    } else if (ch === 2) {
      stereo.set(tmp);
    } else {
      for (let i = 0; i < frames; i++) { stereo[i * 2] = tmp[i * ch]; stereo[i * 2 + 1] = tmp[i * ch + 1]; }
    }
    this.pending.push(stereo);
    this.pendingFrames += frames;
    this.flushPending();
  }

  /** Write queued PCM into the ring while space allows. */
  private flushPending(): void {
    const wptr = Atomics.load(this.i32, slotWptr(this.slot));
    const rptr = Atomics.load(this.i32, slotRptr(this.slot));
    let free = SLOT_FRAME_CAPACITY - (wptr - rptr);

    while (this.pending.length > 0 && free > 0) {
      const block = this.pending[0];
      const frames = block.length / 2;
      if (frames > free) break; // not enough space — wait for the consumer
      let pos = wptr % SLOT_FRAME_CAPACITY;
      for (let i = 0; i < frames; i++) {
        this.ring[this.dataBase + pos * 2] = block[i * 2];
        this.ring[this.dataBase + pos * 2 + 1] = block[i * 2 + 1];
        pos = (pos + 1) % SLOT_FRAME_CAPACITY;
      }
      Atomics.store(this.i32, slotWptr(this.slot), wptr + frames);
      this.pending.shift();
      this.pendingFrames -= frames;
      free -= frames;
    }
  }

  /** Feed the decoder toward target while ring/queue caps allow. */
  private pump(): void {
    if (this.disposed || this.failed) return;
    this.ensureDecoder();
    const dec = this.decoder;
    const idx = this.indexData;
    if (!dec || !idx || this.targetPts === -Infinity) return;

    const n = idx.keyframes.length;
    while (this.nextSampleIdx < n) {
      if (idx.dtsSec[this.nextSampleIdx] > this.targetPts + LOOKAHEAD_SEC) break;
      // Ring backpressure: don't decode further ahead than the soft limit.
      if (this.pendingFrames > RING_SOFT_LIMIT_FRAMES) break;

      const batch = this.batches.find((b) => this.nextSampleIdx >= b.first && this.nextSampleIdx < b.first + b.count);
      if (!batch) {
        const first = this.nextSampleIdx;
        if (!this.inflightFirsts.has(first)) {
          this.inflightFirsts.add(first);
          this.requestSamples(this.sourceId, this.track.trackIdx, first, Math.min(REQUEST_BATCH, n - first));
        }
        break;
      }

      let off = this.nextSampleIdx - batch.first;
      while (off < batch.count && this.pendingFrames <= RING_SOFT_LIMIT_FRAMES) {
        const s = batch.first + off;
        if (s >= n) break;
        if (idx.dtsSec[s] > this.targetPts + LOOKAHEAD_SEC) break;
        const data = new Uint8Array(batch.buffer, batch.offsetsRel[off], batch.sizes[off]);
        try {
          dec.decode(new EncodedAudioChunk({
            type: 'key', // audio samples are all sync samples (no stss in MP4 audio)
            timestamp: Math.round(batch.ptsSec[off] * 1e6),
            duration: 0,
            data,
          }));
        } catch (err) {
          this.failed = true;
          this.onStatus(`audio decode() failed for ${this.clipId}: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        this.nextSampleIdx = s + 1;
        off++;
      }
    }
    this.flushPending();
  }
}
