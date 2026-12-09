/**
 * Offline export pipeline (spec §3 "Non-Blocking Offline Export" / §4 Phase 5).
 *
 * Runs entirely inside the Render Worker, decoupled from requestAnimationFrame
 * and the realtime clock:
 *   1. Renders the timeline frame-by-frame into a DEDICATED OffscreenCanvas +
 *      WebGL2 context (its own Compositor instance — the realtime view is
 *      untouched), reusing the same video decoders in "exact" mode.
 *   2. Encodes via mediabunny: CanvasSource captures each rendered frame and
 *      encodes with WebCodecs under its own backpressure (`await add(...)`).
 *   3. Audio is mixed offline in bounded 2s blocks (per-clip decode → linear
 *      resample to 48k stereo → gain/mute → sum) and fed through
 *      AudioSampleSource chunk by chunk.
 *   4. Muxes to MP4 (fastStart) and streams straight to disk through a
 *      FileSystemWritableFileStream wrapped in a WritableStream target — or to
 *      an in-memory buffer in e2e test mode.
 *
 * Codec selection is adaptive: H.264/AAC when the machine supports them
 * (real desktop Chrome), VP9/Opus otherwise (codec-free builds, CI).
 */

import {
  Output, Mp4OutputFormat, StreamTarget, CanvasSource, AudioSampleSource, AudioSample,
} from 'mediabunny';
import type { StreamTargetChunk } from 'mediabunny';
import type { RenderGraphSnapshot, ClipModel } from '../shared/editor-state';
import type { SourceVideoDecoder } from './decoder';
import type { Compositor } from './compositor';
import { keyframeAtOrBefore } from '../shared/mp4-parse';

export const EXPORT_SAMPLE_RATE = 48000;
const AUDIO_BLOCK_SEC = 2.0;

/** Minimal File System Access API surface (avoids lib.dom version drift). */
export interface FsWritableLike {
  write(chunk: { type: 'write'; data: Uint8Array; position?: number }): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}
export interface FsFileHandleLike {
  createWritable(): Promise<FsWritableLike>;
}

/** One demux batch as delivered to a registered request handler. */
export interface DemuxBatch {
  first: number;
  count: number;
  buffer: ArrayBuffer;
  ptsSec: Float64Array;
  dtsSec: Float64Array;
  sizes: Uint32Array;
  offsetsRel: Float64Array;
  keyframes: Uint8Array;
}

export interface ExportDeps {
  graph: RenderGraphSnapshot;
  fps: number;
  width: number;
  height: number;
  getVideoDecoder(clipId: string): SourceVideoDecoder | null;
  ensureVideoDecoder(clip: ClipModel): SourceVideoDecoder | null;
  /** Request a sample range; the batch is delivered to `onBatch` (reqId-routed). */
  requestData(sourceId: string, trackIdx: number, first: number, count: number, onBatch: (b: DemuxBatch) => void): void;
  /** Offline index view for a source track (worker keeps these live). */
  getOfflineIndex(sourceId: string, trackIdx: number): OfflineIndexView | undefined;
  trackMixerState(storeTrackIdx: number): { gain: number; muted: boolean };
  postProgress(fraction: number, stage: string): void;
}

export interface ExportResult {
  bytesWritten: number;
  cancelled: boolean;
}

/** Offline index view needed by the audio mixer. */
export interface OfflineIndexView {
  trackIdx: number;
  keyframes: Uint8Array;
  dtsSec: Float64Array;
  ptsSec: Float64Array;
}

export class Exporter {
  private cancelled = false;
  private bytesWritten = 0;
  private audioFedUntil = 0;
  private audioSourceRef!: AudioSampleSource;

  constructor(private readonly deps: ExportDeps) {}

  get isCancelled(): boolean { return this.cancelled; }
  cancel(): void { this.cancelled = true; }

  async run(
    handle: FsFileHandleLike | null,
    makeCompositor: (canvas: OffscreenCanvas) => Compositor,
    onMemory?: (bytes: Uint8Array) => void,
  ): Promise<ExportResult> {
    const { graph, fps, width, height } = this.deps;

    // ── Target: disk stream or memory buffer ────────────────────────────────
    const memChunks: Uint8Array[] = [];
    let fsw: FsWritableLike | null = null;
    if (handle) fsw = await handle.createWritable();

    const writable = new WritableStream<StreamTargetChunk>({
      write: async (chunk): Promise<void> => {
        if (this.cancelled) throw new Error('export cancelled');
        this.bytesWritten += chunk.data.byteLength;
        if (fsw) await fsw.write({ type: 'write', data: chunk.data, position: chunk.position });
        else memChunks.push(chunk.data.slice());
      },
      // The muxer also closes its target on cancellation. Commit only after finalize succeeds.
      close: async (): Promise<void> => {},
      abort: async (): Promise<void> => { try { await fsw?.abort?.(); } catch { /* noop */ } },
    });

    // ── Adaptive codec selection ────────────────────────────────────────────
    const videoCodec = await pickVideoCodec(width, height, fps);
    const audioCodec = await pickAudioCodec();

    const output = new Output({
      format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
      target: new StreamTarget(writable),
    });

    // ── Export canvas + compositor (dedicated GL context) ───────────────────
    const expCanvas = new OffscreenCanvas(width, height);
    let comp: Compositor | null = null;
    try {
      comp = makeCompositor(expCanvas);
      comp.resize(width, height);
      await comp.prepareImages(graph);

      const videoSource = new CanvasSource(expCanvas, {
        codec: videoCodec,
        bitrate: Math.round(width * height * fps * 0.1),
        keyFrameInterval: 2,
      });
      // NOTE: mediabunny validates `quality` as a Quality-class instance; a plain
      // positive-integer `bitrate` is the portable spelling for both validators.
      this.audioSourceRef = new AudioSampleSource({ codec: audioCodec, bitrate: 192_000 });

      output.addVideoTrack(videoSource);
      if (graph.clips.some((c) => c.kind === 'audio')) output.addAudioTrack(this.audioSourceRef);
      if (this.cancelled) throw new Error('export cancelled');
      await output.start();

      const duration = this.timelineDuration();
      const totalFrames = Math.max(1, Math.ceil(duration * fps));
      let lastProgress = -1;

      for (let i = 0; i < totalFrames && !this.cancelled; i++) {
        const t = i / fps;

        // Audio: mix + feed everything up to one block ahead of the frame.
        await this.feedAudioUpTo(t + AUDIO_BLOCK_SEC);

        // Video: make sure every active clip has its frame at t decoded.
        for (const need of this.activeVideoNeeds(t)) {
          const dec = this.deps.getVideoDecoder(need.clip.id) ?? this.deps.ensureVideoDecoder(need.clip);
          if (!dec) continue;
          await this.prepareFrame(dec, need.localTime);
        }

        await comp.prepareAnimationFrames(graph, t);
        comp.render(graph, t, (clip) => {
          const dec = this.deps.getVideoDecoder(clip.id);
          if (!dec) return null;
          return dec.frameAt(clip.inPoint + (t - clip.timelineStart));
        });

        await videoSource.add(t, 1 / fps);

        if (i % 30 === 0) {
          const frac = i / totalFrames;
          if (frac - lastProgress >= 0.02) {
            lastProgress = frac;
            this.deps.postProgress(frac, `encoding ${videoCodec}/${audioCodec}`);
          }
        }
      }

      if (!this.cancelled) await this.feedAudioUpTo(duration + AUDIO_BLOCK_SEC * 2);
      if (this.cancelled) throw new Error('export cancelled');

      await output.finalize();
      if (this.cancelled) throw new Error('export cancelled');
      await fsw?.close();
      this.deps.postProgress(1, 'finalizing');
    } catch (err) {
      try { await output.cancel(); } catch { /* noop */ }
      try { await fsw?.abort?.(); } catch { /* already closed */ }
      throw err;
    } finally {
      comp?.dispose();
    }

    if (!handle && onMemory) onMemory(concat(memChunks));
    return { bytesWritten: this.bytesWritten, cancelled: this.cancelled };
  }

  // ── Offline audio mixing ──────────────────────────────────────────────────

  private async feedAudioUpTo(untilSec: number): Promise<void> {
    const { graph } = this.deps;
    const audioClips = graph.clips.filter((c) => c.kind === 'audio');
    // Never feed past the last audio clip's end — silence blocks would stretch
    // the muxed audio track beyond the timeline.
    let audioEnd = 0;
    for (const c of audioClips) {
      audioEnd = Math.max(audioEnd, c.timelineStart + Math.max(0, c.outPoint - c.inPoint));
    }
    untilSec = Math.min(untilSec, audioEnd);
    if (audioClips.length === 0 || untilSec <= this.audioFedUntil) {
      this.audioFedUntil = Math.max(this.audioFedUntil, untilSec);
      return;
    }

    while (this.audioFedUntil < untilSec && !this.cancelled) {
      const blockStart = this.audioFedUntil;
      const blockEnd = Math.min(blockStart + AUDIO_BLOCK_SEC, untilSec);
      const blockFrames = Math.ceil((blockEnd - blockStart) * EXPORT_SAMPLE_RATE);
      const mix = new Float32Array(blockFrames * 2);

      for (const clip of audioClips) {
        const clipStart = clip.timelineStart;
        const clipEnd = clipStart + Math.max(0, clip.outPoint - clip.inPoint);
        if (blockEnd <= clipStart || blockStart >= clipEnd) continue;

        const decoded = await this.decodeClipBlock(clip, blockStart, blockEnd);
        if (!decoded) continue;
        const { gain, muted } = this.deps.trackMixerState(this.storeTrackIndexOf(clip));
        if (muted || gain === 0) continue;

        // Per-clip offset in the decoded PCM (accounts for keyframe-granular start).
        const offsetFrames = Math.round((blockStart - clipStart + clip.inPoint - decoded.startSec) * EXPORT_SAMPLE_RATE);
        for (let f = 0; f < blockFrames; f++) {
          const srcF = offsetFrames + f;
          if (srcF < 0 || srcF * 2 + 1 >= decoded.pcm.length) continue;
          mix[f * 2] += decoded.pcm[srcF * 2] * gain;
          mix[f * 2 + 1] += decoded.pcm[srcF * 2 + 1] * gain;
        }
      }

      const sample = new AudioSample({
        data: mix,
        format: 'f32',
        numberOfChannels: 2,
        sampleRate: EXPORT_SAMPLE_RATE,
        timestamp: blockStart,
      });
      await this.audioSourceRef.add(sample);
      sample.close(); // release the wrapped AudioData (GC warning otherwise)
      this.audioFedUntil = blockEnd;
    }
  }

  /** Decode one clip's PCM for [fromSec, toSec), resampled to 48k stereo. */
  private decodeClipBlock(
    clip: ClipModel,
    fromSec: number,
    toSec: number,
  ): Promise<{ pcm: Float32Array; startSec: number } | null> {
    const src = this.deps.graph.sources.find((s) => s.fileId === clip.sourceId);
    const track = src?.tracks.find((t) => t.trackIdx === clip.sourceTrackIdx && t.kind === 'audio');
    if (!track || !track.sampleRate) return Promise.resolve(null);

    const idx = this.deps.getOfflineIndex(clip.sourceId, track.trackIdx);
    if (!idx) return Promise.resolve(null);

    const fromMedia = clip.inPoint + (fromSec - clip.timelineStart);
    const toMedia = clip.inPoint + (toSec - clip.timelineStart);
    let first = keyframeAtOrBefore(idx, Math.max(0, fromMedia));
    if (first < 0) first = 0;
    const last = upperBoundDts(idx.dtsSec, toMedia); // exclusive

    return new Promise((resolve) => {
      const chunks: Float32Array[] = [];
      let frames = 0;
      let startSec = -1;
      let settled = false;
      let nextSample = first;
      let reqInFlight = false;
      let dec: AudioDecoder | null = null;

      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        try { dec?.close(); } catch { /* noop */ }
        resolve(chunks.length > 0 && startSec >= 0 ? { pcm: concatFloat(chunks), startSec } : null);
      };
      const timeout = setTimeout(finish, 10_000);

      const requestRange = (): void => {
        if (reqInFlight || nextSample >= last) return;
        reqInFlight = true;
        this.deps.requestData(clip.sourceId, track.trackIdx, nextSample, Math.min(512, last - nextSample), (batch) => {
          reqInFlight = false;
          onBatch(batch);
        });
      };

      const onBatch = (batch: DemuxBatch): void => {
        for (let i = 0; i < batch.count && nextSample < last; i++) {
          const s = batch.first + i;
          if (s >= last) break;
          const data = new Uint8Array(batch.buffer, batch.offsetsRel[i], batch.sizes[i]);
          try {
            dec?.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(batch.ptsSec[i] * 1e6), data }));
          } catch { finish(); return; }
          nextSample = s + 1;
        }
        if (nextSample >= last) setTimeout(finish, 400); // drain grace for pending outputs
        else requestRange();
      };

      try {
        dec = new AudioDecoder({
          output: (data: AudioData): void => {
            const nFrames = data.numberOfFrames;
            const ch = data.numberOfChannels;
            if (nFrames === 0) { data.close(); return; }
            if (startSec < 0) startSec = data.timestamp / 1e6;
            const tmp = new Float32Array(nFrames * ch);
            try { data.copyTo(tmp, { format: 'f32', planeIndex: 0 }); } catch { data.close(); return; }
            data.close();

            // Linear resample to 48k stereo.
            const outFrames = Math.ceil(nFrames * (EXPORT_SAMPLE_RATE / track.sampleRate));
            const stereo = new Float32Array(outFrames * 2);
            const ratio = track.sampleRate / EXPORT_SAMPLE_RATE;
            for (let f = 0; f < outFrames; f++) {
              const srcF = f * ratio;
              const i0 = Math.min(nFrames - 1, Math.floor(srcF));
              const i1 = Math.min(nFrames - 1, i0 + 1);
              const frac = srcF - i0;
              const l = tmp[i0 * ch] + (tmp[i1 * ch] - tmp[i0 * ch]) * frac;
              stereo[f * 2] = l;
              stereo[f * 2 + 1] = ch >= 2 ? tmp[i0 * ch + 1] + (tmp[i1 * ch + 1] - tmp[i0 * ch + 1]) * frac : l;
            }
            chunks.push(stereo);
            frames += outFrames;
            if (frames >= Math.ceil((toMedia - fromMedia) * track.sampleRate)) finish();
          },
          error: (): void => finish(),
        });
        dec.configure({
          codec: track.codecString,
          description: track.description ?? undefined,
          sampleRate: track.sampleRate,
          numberOfChannels: Math.max(1, track.channelCount || 2),
        });
      } catch {
        finish();
        return;
      }

      requestRange();
    });
  }

  // ── Video helpers ─────────────────────────────────────────────────────────

  private async prepareFrame(dec: SourceVideoDecoder, localTime: number): Promise<void> {
    const deadline = performance.now() + 8000;
    // Backward targets (export starts at t=0 while playback left the decoder
    // further ahead) need a full reset — setTarget alone can never go back.
    const frontier = dec.decodeFrontier;
    if (frontier < 0 || localTime < frontier - 1.0) {
      dec.seekTo(localTime);
    } else {
      dec.setTarget(localTime + 0.1);
    }
    while (performance.now() < deadline && !this.cancelled) {
      if (dec.frameAt(localTime)) return;
      await new Promise((r) => setTimeout(r, 4));
      dec.setTarget(localTime + 0.1);
    }
    throw new Error(`Could not decode video frame at ${localTime.toFixed(2)}s. Check the source codec.`);
  }

  private activeVideoNeeds(t: number): Array<{ sourceId: string; clip: ClipModel; localTime: number }> {
    const out: Array<{ sourceId: string; clip: ClipModel; localTime: number }> = [];
    for (const clip of this.deps.graph.clips) {
      if (clip.kind !== 'video') continue;
      const end = clip.timelineStart + Math.max(0, clip.outPoint - clip.inPoint);
      if (t < clip.timelineStart || t >= end) continue;
      out.push({ sourceId: clip.sourceId, clip, localTime: clip.inPoint + (t - clip.timelineStart) });
    }
    return out;
  }

  private timelineDuration(): number {
    let d = 0;
    for (const c of this.deps.graph.clips) {
      d = Math.max(d, c.timelineStart + Math.max(0, c.outPoint - c.inPoint));
    }
    return d;
  }

  private storeTrackIndexOf(clip: ClipModel): number {
    return this.deps.graph.tracks.findIndex((t) => t.id === clip.trackId);
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/** First index whose dts >= target (dts is monotonic in storage order). */
function upperBoundDts(dts: Float64Array, target: number): number {
  let lo = 0;
  let hi = dts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (dts[mid] < target - 1e-9) lo = mid + 1;
    else hi = mid;
  }
  return Math.max(1, Math.min(lo, dts.length));
}

async function pickVideoCodec(width: number, height: number, fps: number): Promise<'avc' | 'vp9'> {
  try {
    const r = await VideoEncoder.isConfigSupported({ codec: 'avc1.42C01E', width, height, framerate: fps });
    if (r.supported) return 'avc';
  } catch { /* fall through */ }
  return 'vp9';
}

async function pickAudioCodec(): Promise<'aac' | 'opus'> {
  try {
    const r = await AudioEncoder.isConfigSupported({ codec: 'mp4a.40.2', sampleRate: EXPORT_SAMPLE_RATE, numberOfChannels: 2 });
    if (r.supported) return 'aac';
  } catch { /* fall through */ }
  return 'opus';
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((s, c) => s + c.byteLength, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.byteLength; }
  return out;
}

function concatFloat(chunks: Float32Array[]): Float32Array {
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Float32Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}
