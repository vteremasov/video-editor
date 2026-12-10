/**
 * Render & Decode Worker (spec §2.3).
 *
 * Phase 3 implementation:
 *   - Owns the transferred OffscreenCanvas + WebGL2 context and runs its own
 *     requestAnimationFrame loop.
 *   - Polls the SharedArrayBuffer control plane via Atomics every tick — no
 *     postMessage in the hot path. SAB seek adoption implements Latest-Wins
 *     Scrubbing: intermediate targets between ticks are simply overwritten.
 *   - Manages one SourceVideoDecoder per source (WebCodecs VideoDecoder fed
 *     by byte-range batches from the Demux Worker over the data plane).
 *   - Draws active video clips as textured quads (Phase 4 replaces this with
 *     the full multi-track compositor + effect chain; the decode/scheduling
 *     layer below is what Phase 4 builds upon).
 */

import { SabControl, PlaybackState, C_AUDIO_ACTIVE, D_AUDIO_CLOCK } from '../shared/sab';
import type { ToRenderMessage, FromRenderMessage, DataFromDemux, TrackIndexData } from '../shared/protocol';
import type { RenderGraphSnapshot, ClipModel, SourceInfo } from '../shared/editor-state';
import { workerScope as wctx } from '../shared/worker-env';
import { SourceVideoDecoder, isVideoConfigSupported } from '../render/decoder';
import type { SampleBatch, CachedFrame } from '../render/decoder';
import { AudioClipDecoder } from '../render/audiodecoder';
import type { DemuxBatch } from '../render/exporter';
import { Exporter } from '../render/exporter';
import type { FsFileHandleLike } from '../render/exporter';
import { Compositor } from '../render/compositor';
import { uploadVideoFrame } from '../render/glutil';
import {
  MAX_AUDIO_SLOTS, slotActive,
} from '../shared/audio-sab';

// ── Thread state ────────────────────────────────────────────────────────────
let control: SabControl | null = null;
let canvas: OffscreenCanvas | null = null;
let gl: WebGL2RenderingContext | null = null;
let dataPort: MessagePort | null = null;
let compositor: Compositor | null = null;
let audioSab: SharedArrayBuffer | null = null;

/** Editor graph snapshot pushed by the Main Thread (slow path). */
let graph: RenderGraphSnapshot | null = null;
const sources = new Map<string, SourceInfo>();
const sourceIndexes = new Map<string, TrackIndexData[]>();
const decoders = new Map<string, SourceVideoDecoder>();

/** Per-active-audio-clip decode producers + their ring slots. */
const audioDecoders = new Map<string, AudioClipDecoder>();
const usedSlots = new Set<number>();

/** reqId → batch handler (unifies realtime + offline export routing). */
const pendingRequests = new Map<number, (b: DemuxBatch) => void>();

let exporter: Exporter | null = null;
let exportMode = false;

/** Clock master for the timeline (Phase 5 hands this to AudioContext time). */
let playheadSec = 0;
let lastTickMs = 0;
let fpsFrames = 0;
let fpsWindowStart = 0;
let reqSeq = 0;

wctx.onmessage = (e: MessageEvent<ToRenderMessage>): void => {
  const msg = e.data;
  switch (msg.type) {
    case 'init':
      init(msg.canvas, msg.sab, msg.audioSab, msg.dataPort, msg.width, msg.height);
      break;
    case 'resize':
      resize(msg.width, msg.height);
      break;
    case 'graph':
      applyGraph(msg.graph);
      void compositor?.prepareImages(msg.graph).catch((err) => reportStatus(String(err)));
      break;
    case 'export-start':
      void startExport(msg.handle as FsFileHandleLike | null, msg.fps, msg.width, msg.height);
      break;
    case 'export-cancel':
      exporter?.cancel();
      break;
    case 'shutdown':
      shutdown();
      wctx.close();
      break;
  }
};

function init(
  offscreen: OffscreenCanvas,
  sab: SharedArrayBuffer,
  audioSabIn: SharedArrayBuffer,
  port: MessagePort,
  width: number,
  height: number,
): void {
  canvas = offscreen;
  audioSab = audioSabIn;
  control = new SabControl(sab);
  control.initCursors();
  resize(width, height);

  gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: false,
    desynchronized: true,
  });
  if (!gl) {
    post({ type: 'error', message: 'WebGL2 context unavailable in Render Worker' });
    return;
  }

  try {
    compositor = new Compositor(gl);
    compositor.resize(canvas.width, canvas.height);
  } catch (err) {
    post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
    return;
  }

  dataPort = port;
  dataPort.onmessage = onDataMessage;
  dataPort.start();

  post({ type: 'ready' });
  lastTickMs = 0;
  fpsWindowStart = 0;
  wctx.requestAnimationFrame(tick);
}

function applyGraph(g: RenderGraphSnapshot): void {
  graph = g;
  for (const [id, decoder] of decoders) {
    if (!g.clips.some((c) => c.id === id)) { decoder.dispose(); decoders.delete(id); }
  }
  for (const s of g.sources) sources.set(s.fileId, s);
}

// ── Data plane (Demux Worker → here) ────────────────────────────────────────

function onDataMessage(e: MessageEvent<DataFromDemux>): void {
  const msg = e.data;
  switch (msg.type) {
    case 'index-data':
      sourceIndexes.set(msg.sourceId, msg.tracks);
      // Attach indexes to already-created decoders.
      for (const dec of decoders.values()) {
        if (dec.sourceId !== msg.sourceId) continue;
        const track = msg.tracks.find((tr) => tr.trackIdx === dec.track.trackIdx);
        if (track) dec.setIndex(track);
      }
      break;
    case 'samples-data': {
      // reqId-routed: offline export handlers take priority; otherwise the
      // realtime video decoder for this (source, track) consumes it.
      const handler = pendingRequests.get(msg.reqId);
      if (handler) {
        pendingRequests.delete(msg.reqId);
        handler({
          first: msg.first, count: msg.count, buffer: msg.buffer,
          ptsSec: msg.ptsSec, dtsSec: msg.dtsSec, sizes: msg.sizes,
          offsetsRel: msg.offsetsRel, keyframes: msg.keyframes,
        });
        break;
      }
      break;
    }
    case 'samples-error':
      console.error(`[render] samples error (source ${msg.sourceId}): ${msg.message}`);
      break;
  }
}

function requestData(
  sourceId: string,
  trackIdx: number,
  first: number,
  count: number,
  onBatch?: (b: DemuxBatch) => void,
): void {
  const reqId = ++reqSeq;
  pendingRequests.set(reqId, onBatch ?? ((b) => {
    const dec = decoders.get(sourceId);
    if (dec && dec.track.trackIdx === trackIdx) {
      dec.onBatch(b as SampleBatch); // DemuxBatch is structurally a SampleBatch
    }
  }));
  dataPort?.postMessage({ type: 'read-samples', reqId, sourceId, trackIdx, first, count });
}

// ── Frame sink: VideoFrame → GPU texture (spec §2.3 zero-linger rule) ──────

const frameSink = {
  upload(frame: VideoFrame): { texture: WebGLTexture; width: number; height: number } | null {
    if (!gl) return null;
    return uploadVideoFrame(gl, frame, null);
  },
  release(texture: WebGLTexture): void {
    gl?.deleteTexture(texture); // memory-cleanup checklist (spec §4)
  },
};

// ── Render loop ─────────────────────────────────────────────────────────────

function tick(nowMs: number): void {
  if (!control || !gl || !canvas) return;

  if (lastTickMs === 0) {
    lastTickMs = nowMs;
    fpsWindowStart = nowMs;
  }
  const dtSec = Math.min((nowMs - lastTickMs) / 1000, 0.1); // clamp: no catch-up storms after suspend
  lastTickMs = nowMs;

  // ── Poll control plane (Atomics; zero postMessage traffic) ───────────────
  let seekAdopted = false;
  const seekTarget = control.consumeSeek();
  if (seekTarget !== null) {
    playheadSec = clamp(seekTarget, 0, control.duration);
    seekAdopted = true;
  }

  if (control.consumeTransportChanged()) {
    // Pressing Play at the very end rewinds to the start.
    if (control.state === PlaybackState.Playing && playheadSec >= control.duration - 1e-3) {
      playheadSec = 0;
      seekAdopted = true;
    }
  }

  if (control.state === PlaybackState.Playing) {
    playheadSec += dtSec * control.rate;
    if (playheadSec >= control.duration) {
      playheadSec = control.duration;
      // Documented exception to Main-Thread state ownership: end-of-media
      // auto-pause. Bump the transport seq so the UI re-syncs its mirrors.
      control.setState(PlaybackState.Paused);
      control.noteTransportChanged();
    }

    // ── A/V sync: glide (or snap) the video clock toward the audio clock ──
    if (Atomics.load(control.i32, C_AUDIO_ACTIVE) === 1) {
      const err = control.f64[D_AUDIO_CLOCK] - playheadSec;
      if (Math.abs(err) > 0.25) playheadSec = control.f64[D_AUDIO_CLOCK];
      else if (Math.abs(err) > 0.04) playheadSec += err * Math.min(1, dtSec * 6);
    }
  }
  control.playhead = playheadSec;

  // ── Decode scheduling (export mode: the exporter drives the decoders) ────
  if (!exportMode) updateDecoders(seekAdopted);

  // ── Telemetry (every 500ms window) ────────────────────────────────────────
  fpsFrames++;
  if (nowMs - fpsWindowStart >= 500) {
    const fps = (fpsFrames * 1000) / (nowMs - fpsWindowStart);
    fpsFrames = 0;
    fpsWindowStart = nowMs;
    control.beatWorker(fps);
  }

  // ── Draw ──────────────────────────────────────────────────────────────────
  drawFrame();

  wctx.requestAnimationFrame(tick);
}

interface ActiveNeed {
  clip: ClipModel;
  localTime: number;
  z: number;
}

/**
 * Per tick: resolve which video clips are active at the playhead, pick the
 * dominant clip per source (highest track z), and drive its decoder:
 *   - SAB seek adopted (or backward jump) → seekTo() = reset + keyframe jump
 *   - continuous playback               → setTarget() = extend lookahead
 */
function updateDecoders(seekAdopted: boolean): void {
  if (!graph) return;

  const trackZ = new Map<string, number>();
  for (const t of graph.tracks) trackZ.set(t.id, t.z);

  const needed = new Map<string, ActiveNeed>();
  for (const clip of graph.clips) {
    if (clip.kind !== 'video') continue;
    if (playheadSec < clip.timelineStart || playheadSec >= clipEnd(clip)) continue;
    const localTime = clip.inPoint + (playheadSec - clip.timelineStart);
    const z = trackZ.get(clip.trackId) ?? 0;
    needed.set(clip.id, { clip, localTime, z });
  }

  for (const need of needed.values()) {
    const dec = getOrCreateVideoDecoder(need.clip);
    if (!dec) continue; // graph or index not arrived yet — retry next tick

    const frontier = dec.decodeFrontier;
    if (seekAdopted || (frontier >= 0 && need.localTime < frontier - 1.5)) {
      // Latest-Wins: newest target only, decoder reset to nearest keyframe.
      // (frontier < 0 means EOF — never "needs a seek"; just idle.)
      dec.seekTo(need.localTime);
    } else {
      dec.setTarget(need.localTime);
    }
  }

  // Pause decoders whose clips went inactive (keep caches for quick re-entry).
  for (const [sourceId, dec] of decoders) {
    if (!needed.has(sourceId)) { dec.dispose(); decoders.delete(sourceId); }
  }

  updateAudioDecoders(seekAdopted);
}

// ── Codec support gating (codec-free builds get one clear message) ──────────
/** Per-source decoder gate: probe in flight → ok/unsupported. */
const decoderGate = new Map<string, 'pending' | 'ok' | 'unsupported'>();

function findVideoTrack(clip: ClipModel) {
  const src = sources.get(clip.sourceId);
  return src?.tracks.find((t) => t.trackIdx === clip.sourceTrackIdx && t.kind === 'video') ??
    src?.tracks.find((t) => t.kind === 'video');
}

function getOrCreateVideoDecoder(clip: ClipModel): SourceVideoDecoder | null {
  const existing = decoders.get(clip.id);
  if (existing) return existing;

  const gate = decoderGate.get(clip.sourceId);
  if (gate === 'unsupported') return null;

  const src = sources.get(clip.sourceId);
  const vtrack = findVideoTrack(clip);
  const idx = sourceIndexes.get(clip.sourceId)?.find((t) => t.trackIdx === vtrack?.trackIdx && t.kind === 'video');
  if (!src || !vtrack || !idx) return null;

  if (gate === undefined) {
    // First encounter: probe support once, create the decoder on a later tick.
    decoderGate.set(clip.sourceId, 'pending');
    void isVideoConfigSupported(vtrack.codecString, vtrack.description).then((ok) => {
      decoderGate.set(clip.sourceId, ok ? 'ok' : 'unsupported');
      if (!ok) {
        reportStatus(
          `Video codec ${vtrack.codecString} is not supported by this browser build — ` +
          `skipping video for "${src.name}" (try a VP9/AV1 source).`,
        );
      }
    });
    return null;
  }
  if (gate === 'pending') return null; // probe in flight

  // gate === 'ok' → commit.
  const dec = new SourceVideoDecoder(clip.sourceId, vtrack, frameSink,
    (sid, tid, first, count) => requestData(sid, tid, first, count, (batch) => dec.onBatch(batch)), reportStatus);
  dec.setIndex(idx);
  decoders.set(clip.id, dec);
  return dec;
}
// ── Audio clip scheduling (ring-slot producers) ─────────────────────────────

function findFreeSlot(ai32: Int32Array): number {
  for (let s = 0; s < MAX_AUDIO_SLOTS; s++) {
    if (!usedSlots.has(s) && Atomics.load(ai32, slotActive(s)) === 0) return s;
  }
  return -1;
}

function updateAudioDecoders(seekAdopted: boolean): void {
  if (!graph || !audioSab) return;
  const ai32 = new Int32Array(audioSab, 0, 8192 / 4);
  const active = new Set<string>();

  for (const clip of graph.clips) {
    if (clip.kind !== 'audio') continue;
    const end = clip.timelineStart + Math.max(0, clip.outPoint - clip.inPoint);
    if (playheadSec < clip.timelineStart || playheadSec >= end) continue;
    active.add(clip.id);

    let adec = audioDecoders.get(clip.id);
    if (!adec) {
      const slot = findFreeSlot(ai32);
      if (slot < 0) continue; // mix cap reached — documented limitation
      const src = sources.get(clip.sourceId);
      const atrack = src?.tracks.find((t) => t.trackIdx === clip.sourceTrackIdx && t.kind === 'audio');
      if (!atrack || !atrack.sampleRate) continue;
      const storeTrackIdx = Math.max(0, graph.tracks.findIndex((t) => t.id === clip.trackId));
      // Explicit batch routing: the default requestData handler only knows the
      // VIDEO decoder map, so audio batches must carry their own onBatch.
      let handle: AudioClipDecoder | null = null;
      const reqAudio = (s: string, t: number, f: number, c: number): void => {
        requestData(s, t, f, c, (b) => handle?.onBatch(b));
      };
      handle = new AudioClipDecoder(clip.id, clip.sourceId, atrack, slot, storeTrackIdx, audioSab, reqAudio, reportStatus);
      const idx = sourceIndexes.get(clip.sourceId)?.find((t) => t.trackIdx === atrack.trackIdx);
      if (idx) handle.setIndex(idx);
      adec = handle;
      audioDecoders.set(clip.id, adec);
      usedSlots.add(slot);
      // Activate the ring slot + decoder at the clip's local time.
      adec.start(clip.inPoint + (playheadSec - clip.timelineStart));
    } else if (seekAdopted) {
      adec.seekTo(clip.inPoint + (playheadSec - clip.timelineStart));
    } else {
      adec.setTarget(clip.inPoint + (playheadSec - clip.timelineStart));
    }
  }

  for (const [clipId, adec] of audioDecoders) {
    if (!active.has(clipId)) {
      adec.stop();
      usedSlots.delete(adec.slot);
      audioDecoders.delete(clipId);
    }
  }
}

function clipEnd(clip: ClipModel): number {
  return clip.timelineStart + Math.max(0, clip.outPoint - clip.inPoint);
}

let lastReportedStatus = '';
function reportStatus(msg: string): void {
  console.error('[render]', msg);
  // Dedupe: identical consecutive messages would spam the status bar/console.
  if (msg === lastReportedStatus) return;
  lastReportedStatus = msg;
  post({ type: 'error', message: msg });
}

// ── Offline export orchestration (Phase 5) ──────────────────────────────────

async function startExport(
  handle: FsFileHandleLike | null,
  fps: number,
  width: number,
  height: number,
): Promise<void> {
  if (exporter) {
    post({ type: 'export-error', message: 'export already running' });
    return;
  }
  if (!graph) {
    post({ type: 'export-error', message: 'no editor graph yet' });
    return;
  }

  exportMode = true;
  const exportGraph = structuredClone(graph);
  const exportDecoders = new Map<string, SourceVideoDecoder>();
  let exportGl: WebGL2RenderingContext | null = null;
  let releaseExportContext = (): void => {};
  const exp = new Exporter({
    graph: exportGraph,
    fps,
    width,
    height,
    getVideoDecoder: (sid) => exportDecoders.get(sid) ?? null,
    ensureVideoDecoder: (clip) => {
      const existing = exportDecoders.get(clip.id);
      if (existing) return existing;
      const source = exportGraph.sources.find((s) => s.fileId === clip.sourceId);
      if (source?.imageBlob) return null;
      const track = source?.tracks.find((t) => t.trackIdx === clip.sourceTrackIdx);
      const index = sourceIndexes.get(clip.sourceId)?.find((t) => t.trackIdx === clip.sourceTrackIdx);
      const g = exportGl;
      if (!track || !index || !g) throw new Error('Export source is not ready');
      const decoder = new SourceVideoDecoder(clip.sourceId, track, {
        upload: (frame) => uploadVideoFrame(g, frame, null),
        release: (texture) => g.deleteTexture(texture),
      }, (sid, tid, first, count) => requestData(sid, tid, first, count, (batch) => decoder.onBatch(batch)), reportStatus);
      exportDecoders.set(clip.id, decoder);
      decoder.setIndex(index);
      return decoder;
    },
    requestData: (s, t, f, c, onBatch) => requestData(s, t, f, c, onBatch),
    getOfflineIndex: (sid, tidx) => sourceIndexes.get(sid)?.find((x) => x.trackIdx === tidx),
    trackMixerState: (tIdx) => {
      const track = exportGraph.tracks[tIdx];
      const solo = exportGraph.tracks.some((t) => t.kind === 'audio' && t.soloed);
      return { gain: track?.gain ?? 1, muted: !track || track.muted || (solo && !track.soloed) };
    },
    postProgress: (fraction, stage) => post({ type: 'export-progress', fraction, stage }),
  });
  exporter = exp;

  try {
    const result = await exp.run(handle, (cv) => {
      const g2 = cv.getContext('webgl2', {
        alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: true,
      });
      if (!g2) throw new Error('export: WebGL2 context unavailable');
      exportGl = g2;
      releaseExportContext = () => { g2.getExtension('WEBGL_lose_context')?.loseContext(); };
      return new Compositor(g2);
    }, handle ? undefined : (bytes) => {
      // Memory mode (e2e): hand the muxed bytes back to the Main Thread.
      const buf = bytes.buffer as ArrayBuffer;
      post({ type: 'export-memory', bytes: buf }, [buf]);
    });
    post({ type: 'export-done', bytesWritten: result.bytesWritten });
  } catch (err) {
    if (exp.isCancelled) post({ type: 'export-cancelled' });
    else post({ type: 'export-error', message: err instanceof Error ? err.message : String(err) });
  } finally {
    for (const decoder of exportDecoders.values()) decoder.dispose();
    releaseExportContext();
    exporter = null;
    exportMode = false;
  }
}

// ── Display: full multi-track compositor (Phase 4) ──────────────────────────

let animationUpdate: Promise<void> | null = null;
function drawFrame(): void {
  const g = gl;
  const c = canvas;
  if (!g || !c || !compositor) return;

  compositor.resize(c.width, c.height);

  // frameAt(clip): decoder cache lookup at the clip's local media time.
  const frameAt = (clip: ClipModel): CachedFrame | null => {
    const dec = decoders.get(clip.id);
    if (!dec) return null;
    const localTime = clip.inPoint + (playheadSec - clip.timelineStart);
    return dec.frameAt(localTime);
  };

  if (graph) {
    if (!animationUpdate) {
      animationUpdate = compositor.prepareAnimationFrames(graph, playheadSec)
        .catch((err) => reportStatus(String(err))).finally(() => { animationUpdate = null; });
    }
    compositor.render(graph, playheadSec, frameAt);
  } else {
    // No graph yet: clear to background through a minimal path.
    g.bindFramebuffer(g.FRAMEBUFFER, null);
    g.viewport(0, 0, c.width, c.height);
    g.clearColor(0.035, 0.035, 0.045, 1);
    g.clear(g.COLOR_BUFFER_BIT);
  }
}

function resize(width: number, height: number): void {
  if (!canvas) return;
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
    compositor?.resize(w, h);
  }
}

function shutdown(): void {
  for (const dec of decoders.values()) dec.dispose();
  decoders.clear();
  for (const adec of audioDecoders.values()) adec.dispose();
  audioDecoders.clear();
  usedSlots.clear();
  pendingRequests.clear();
  sourceIndexes.clear();
  sources.clear();
  graph = null;
  compositor?.dispose(); // deletes programs/FBOs/textures (cleanup checklist, spec §4)
  compositor = null;
  dataPort?.close();
  dataPort = null;
  gl = null;
  canvas = null;
  control = null;
}

function post(msg: FromRenderMessage, transfer?: Transferable[]): void {
  wctx.postMessage(msg, transfer);
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
