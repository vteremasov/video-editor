/**
 * Main Thread — UI ONLY (spec §2.1).
 *
 * Hard rules enforced here:
 *   - The <canvas> control is transferred to the Render Worker immediately;
 *     this thread never renders, decodes, or touches media bytes.
 *   - All hot-path state changes are Atomics writes into the SharedArrayBuffer
 *     (seek targets, play/pause). postMessage carries only lifecycle commands
 *     and throttled editor-graph snapshots.
 *   - The per-frame UI loop only READS the SAB and patches DOM when values
 *     actually change — no layout thrash, no heavy work, 60+ FPS.
 *   - A watchdog counts any frame gap > STALL_MS as a "stall" so non-blocking
 *     behavior is measurable, not just claimed (spec §4 verification).
 */

import { createStateBridge, PlaybackState, STALL_MS, C_AUDIO_ACTIVE, D_AUDIO_CLOCK } from './shared/sab';
import type { FromDemuxMessage, FromRenderMessage, ToRenderMessage } from './shared/protocol';
import type { RenderGraphSnapshot } from './shared/editor-state';
import { createAudioSab, trackFlags, trackGain, MAX_MIX_TRACKS } from './shared/audio-sab';
import { pickMediaFile } from './ui/filePicker';
import { EditorStore } from './ui/store';
import { TimelineView } from './ui/timeline';
import { InspectorView } from './ui/inspector';
import { setupProjects } from './ui/projects';
import { CanvasTransforms } from './ui/canvasTransforms';
import { CropOverlay } from './ui/cropOverlay';

/** An empty project has no playable duration. */
const EMPTY_DURATION_SEC = 0;

// ── DOM references ──────────────────────────────────────────────────────────
function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id} in index.html`);
  return el;
}

const stageWrap = $('stage-wrap');
const canvasEl = $('viewport') as HTMLCanvasElement;
const openBtn = $('open-btn') as HTMLButtonElement;
const exportBtn = $('export-btn') as HTMLButtonElement;
const playBtn = $('play-btn') as HTMLButtonElement;
const scrubber = $('scrubber') as HTMLInputElement;
const timeLabel = $('time-label');
const statusEl = $('status');
const mainFpsEl = $('main-fps');
const workerFpsEl = $('worker-fps');
const stallEl = $('stall-count');
const timelineBody = $('timeline-body');
const timelineToolbar = $('timeline-toolbar');
const inspectorEl = $('inspector');

// ── Editor store + views ────────────────────────────────────────────────────
const store = new EditorStore();
const timeline = new TimelineView(timelineBody, timelineToolbar, store, {
  onSeek: (tSec) => seekTo(tSec), // Atomics write; Latest-Wins in the worker
  getPlayhead: () => ctrl.playhead,         // SAB read (clock master lives in the worker)
});
new InspectorView(inspectorEl, store);
new CropOverlay(stageWrap, store);

// ── Cross-origin isolation guard ─────────────────────────────────────────────
// SharedArrayBuffer (the whole control plane) only exists in cross-origin
// isolated documents. Vite dev/preview send COOP/COEP headers; on static hosts
// like GitHub Pages the coi-sw.js service worker injects them. If we are still
// not isolated, explain it instead of crashing inside `new SharedArrayBuffer`.
if (!crossOriginIsolated) {
  statusEl.textContent =
    'Not cross-origin isolated — SharedArrayBuffer is unavailable. ' +
    'The page must be served with COOP: same-origin + COEP: require-corp headers ' +
    '(the bundled coi-sw.js service worker handles this on GitHub Pages).';
  throw new Error('crossOriginIsolated === false');
}

// ── SharedArrayBuffer control plane + workers ───────────────────────────────
const { sab, ctrl } = createStateBridge();
ctrl.duration = EMPTY_DURATION_SEC;
const canvasTransforms = new CanvasTransforms(stageWrap, store, () => ctrl.playhead);

/** Audio ring-buffer SAB: Render Worker produces PCM, AudioWorklet consumes. */
const audioSab = createAudioSab();
const audioI32 = new Int32Array(audioSab, 0, 8192 / 4);
const audioF64 = new Float64Array(audioSab, 8192, 4096 / 8);

/**
 * Direct Render↔Demux data plane. Sample byte ranges flow worker→worker over
 * this channel; the Main Thread never proxies media bytes (spec §2).
 */
const dataChannel = new MessageChannel();

const renderWorker = new Worker(new URL('./workers/render.worker.ts', import.meta.url), {
  type: 'module',
  name: 'render-worker',
});
const demuxWorker = new Worker(new URL('./workers/demux.worker.ts', import.meta.url), {
  type: 'module',
  name: 'demux-worker',
});

// Hand one end of the data plane to each worker.
demuxWorker.postMessage({ type: 'data-port', port: dataChannel.port1 }, [dataChannel.port1]);

// Transfer canvas control immediately — from this line on, the Main Thread
// has no rendering capability at all.
function bootRenderWorker(): void {
  const rect = stageWrap.getBoundingClientRect();
  try {
    const offscreen = canvasEl.transferControlToOffscreen();
    renderWorker.postMessage(
      {
        type: 'init',
        canvas: offscreen,
        sab, // shared by reference — not copied
        audioSab,
        dataPort: dataChannel.port2,
        width: Math.max(1, Math.round(rect.width * devicePixelRatio)),
        height: Math.max(1, Math.round(rect.height * devicePixelRatio)),
      },
      [offscreen, dataChannel.port2],
    );
  } catch (err) {
    // A canvas can only be transferred once per page load; this can only
    // happen if the module is re-executed without a full reload.
    console.warn('Canvas control already transferred — hard-reload to restart.', err);
    statusEl.textContent = 'Canvas already transferred — hard reload (Ctrl+Shift+R) to restart.';
  }
}
bootRenderWorker();

// Keep the offscreen buffer in sync with the CSS layout box (device pixels).
const resizeObserver = new ResizeObserver((entries) => {
  const rect = entries[0].contentRect;
  renderWorker.postMessage({
    type: 'resize',
    width: Math.max(1, Math.round(rect.width * devicePixelRatio)),
    height: Math.max(1, Math.round(rect.height * devicePixelRatio)),
  });
});
resizeObserver.observe(stageWrap);

// ── Graph sync (rAF-coalesced; user-driven rate only) ───────────────────────
let syncPending = false;
function scheduleSyncGraph(): void {
  if (syncPending) return;
  syncPending = true;
  requestAnimationFrame(() => {
    syncPending = false;
    const graph: RenderGraphSnapshot = {
      sources: [...store.sources.values()],
      tracks: store.tracks,
      clips: store.clips,
      outputCrop: store.outputCrop,
    };
    renderWorker.postMessage({ type: 'graph', graph } satisfies ToRenderMessage);
    ctrl.duration = store.clips.length > 0
      ? Math.max(store.timelineDuration(), 0.1)
      : EMPTY_DURATION_SEC;
    if (!store.clips.length) {
      ctrl.setState(PlaybackState.Paused);
      Atomics.store(ctrl.i32, C_AUDIO_ACTIVE, 0);
      seekTo(0);
    } else if (ctrl.playhead > ctrl.duration) seekTo(ctrl.duration);
  });
}
store.onChange(scheduleSyncGraph);

// ── Worker message handlers (slow path only) ────────────────────────────────
renderWorker.onmessage = (e: MessageEvent<FromRenderMessage>): void => {
  const msg = e.data;
  switch (msg.type) {
    case 'error':
      console.error('[render-worker]', msg.message);
      statusEl.textContent = `Render error: ${msg.message}`;
      break;
    case 'export-progress':
      ($('export-progress') as HTMLProgressElement).value = msg.fraction;
      $('export-detail').textContent = `${Math.round(msg.fraction * 100)}% · ${msg.stage}`;
      statusEl.textContent = `Exporting… ${Math.round(msg.fraction * 100)}% (${msg.stage})`;
      break;
    case 'export-done':
      finishExport('Export complete.');
      exporting = false;
      refreshWorkspace();
      statusEl.textContent = `Export complete — ${formatBytes(msg.bytesWritten)} written to disk.`;
      break;
    case 'export-cancelled':
      finishExport('Export cancelled.');
      statusEl.textContent = 'Export cancelled.';
      memoryExportReject?.(new Error('Export cancelled')); memoryExportResolve = null; memoryExportReject = null;
      break;
    case 'export-error':
      finishExport(`Export failed: ${msg.message}`);
      exporting = false;
      refreshWorkspace();
      console.error('[render-worker] export:', msg.message);
      statusEl.textContent = `Export failed: ${msg.message}`;
      memoryExportReject?.(new Error(msg.message));
      memoryExportResolve = null;
      memoryExportReject = null;
      break;
    case 'export-memory':
      memoryExportResolve?.(new Uint8Array(msg.bytes));
      memoryExportResolve = null;
      break;
  }
};

demuxWorker.onmessage = (e: MessageEvent<FromDemuxMessage>): void => {
  const msg = e.data;
  switch (msg.type) {
    case 'file-opened':
      statusEl.textContent = `${msg.name} · ${formatBytes(msg.sizeBytes)} — indexing…`;
      break;
    case 'index-progress':
      statusEl.textContent = `Indexing… ${Math.round(msg.fraction * 100)}%`;
      break;
    case 'indexed':
      if (pendingImports.has(msg.fileId)) { pendingImports.get(msg.fileId)!.resolve(msg.info); pendingImports.delete(msg.fileId); break; }
      store.addSource(msg.info, 'overlay'); // auto-creates tracks + full-length clips → graph sync
      statusEl.textContent = describeSource(msg.info);
      break;
    case 'error':
      if (msg.fileId && pendingImports.has(msg.fileId)) { pendingImports.get(msg.fileId)!.reject(new Error(msg.message)); pendingImports.delete(msg.fileId); }
      console.error('[demux-worker]', msg.message);
      statusEl.textContent = `Could not import media: ${msg.message}`;
      break;
  }
};

// ── Audio graph (lazy: created on first playback for autoplay policies) ─────
let audioCtx: AudioContext | null = null;

/** Anchor mapping AudioContext time → timeline position (A/V sync master). */
let anchorPos = 0;
let anchorCtxTime = 0;

async function ensureAudioGraph(): Promise<void> {
  if (audioCtx) {
    if (audioCtx.state === 'suspended') await audioCtx.resume().catch(() => {});
    return;
  }
  try {
    audioCtx = new AudioContext({ latencyHint: 'interactive' });
    await audioCtx.audioWorklet.addModule(new URL('./audio/mixer.worklet.js', import.meta.url));
    const node = new AudioWorkletNode(audioCtx, 'ved-mixer', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      processorOptions: { mainSab: sab, audioSab },
    });
    node.connect(audioCtx.destination);
  } catch (err) {
    console.warn('[audio] graph unavailable — playback will be silent:', err);
    audioCtx = null;
  }
}

function setAudioAnchor(posSec: number): void {
  anchorPos = posSec;
  anchorCtxTime = audioCtx ? audioCtx.currentTime + 0.06 : 0;
}

/** Push per-track mixer state (gain/mute/solo) into the audio SAB for the worklet. */
function syncMixerState(): void {
  const anySolo = store.anySolo();
  for (let t = 0; t < Math.min(store.tracks.length, MAX_MIX_TRACKS); t++) {
    const track = store.tracks[t];
    if (track.kind !== 'audio') continue;
    const effectiveMute = track.muted || (anySolo && !track.soloed);
    Atomics.store(audioI32, trackFlags(t), (track.muted ? 1 : 0) | (track.soloed ? 2 : 0) | (effectiveMute ? 4 : 0));
    audioF64[trackGain(t)] = track.gain;
  }
}
store.onChange(syncMixerState);
syncMixerState();

// ── Transport controls (Atomics writes only) ────────────────────────────────
let playPending = false;
function togglePlay(): void {
  if (!store.clips.length || playPending) return;
  if (ctrl.state === PlaybackState.Playing) {
    ctrl.setState(PlaybackState.Paused);
    Atomics.store(ctrl.i32, C_AUDIO_ACTIVE, 0);
  } else {
    playPending = true;
    void ensureAudioGraph().then(() => {
      playPending = false;
      if (!store.clips.length) return;
      const start = ctrl.playhead >= ctrl.duration - 0.02 ? 0 : ctrl.playhead;
      if (start === 0) ctrl.requestSeek(0);
      setAudioAnchor(start);
      ctrl.setState(PlaybackState.Playing);
      ctrl.noteTransportChanged();
    });
    return;
  }
  ctrl.noteTransportChanged();
}

/** Seek wrapper: re-anchor the audio clock when scrubbing during playback. */
function seekTo(tSec: number): void {
  tSec = Math.max(0, Math.min(ctrl.duration, tSec));
  ctrl.requestSeek(tSec);
  if (ctrl.state === PlaybackState.Playing && audioCtx) setAudioAnchor(tSec);
}

playBtn.addEventListener('click', togglePlay);

window.addEventListener('keydown', (e: KeyboardEvent): void => {
  const t = e.target as HTMLElement | null;
  const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
  if (typing) return;

  if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') {
    e.preventDefault(); if (e.shiftKey) store.redo(); else store.undo();
  } else if ((e.ctrlKey || e.metaKey) && e.code === 'KeyY') {
    e.preventDefault(); store.redo();
  } else if (e.code === 'Space') {
    e.preventDefault();
    togglePlay();
  } else if (e.code === 'Delete' || e.code === 'Backspace') {
    if (store.selectedClipId) {
      e.preventDefault();
      store.deleteClip(store.selectedClipId);
    }
  } else if (e.code === 'KeyS' && !e.ctrlKey && !e.metaKey) {
    if (store.selectedClipId) {
      e.preventDefault();
      timeline.splitSelected();
    }
  }
});

let isScrubbing = false;
scrubber.addEventListener('pointerdown', () => { isScrubbing = true; });
window.addEventListener('pointerup', () => { isScrubbing = false; });

// Fires at pointer-event rate during a drag. Each call is two cheap memory
// ops; the worker adopts only the newest target on its next tick (Latest-Wins).
scrubber.addEventListener('input', (): void => {
  seekTo((Number(scrubber.value) / 1000) * ctrl.duration);
});

openBtn.addEventListener('click', (): void => {
  void (async () => {
    const file = await pickMediaFile();
    if (file) importFile(file);
  })();
});

// ── UI frame loop: SAB → DOM mirror + stall watchdog ────────────────────────
let lastFrameMs = 0;
let fpsWindowStart = 0;
let fpsFrames = 0;
let mainFps = 0;
let telemetryAt = 0;
let lastTimeText = '';
let lastPlayLabel = '';

function uiTick(nowMs: number): void {
  // Watchdog: any frame gap > STALL_MS means the main thread blocked.
  if (lastFrameMs !== 0 && nowMs - lastFrameMs > STALL_MS) {
    ctrl.countStall();
    // TEMP DIAGNOSTIC — where does the stall happen?
    console.warn(`[watchdog] frame gap ${(nowMs - lastFrameMs).toFixed(0)}ms at pageTime=${(nowMs / 1000).toFixed(2)}s playhead=${ctrl.playhead.toFixed(2)} clips=${store.clips.length}`);
  }
  lastFrameMs = nowMs;

  fpsFrames++;
  if (nowMs - fpsWindowStart >= 500) {
    mainFps = Math.round((fpsFrames * 1000) / (nowMs - fpsWindowStart));
    fpsFrames = 0;
    fpsWindowStart = nowMs;
    ctrl.beatMain(mainFps);
  }

  // Mirror SAB → DOM. Reads are Atomics/typed-array loads (nanoseconds);
  // DOM writes happen only when the rendered value actually changes.
  const state = ctrl.state;
  const playhead = ctrl.playhead;
  const duration = ctrl.duration;

  if (!isScrubbing && duration > 0) {
    const v = Math.round((playhead / duration) * 1000);
    if (Number(scrubber.value) !== v) scrubber.value = String(v);
  }

  const timeText = `${formatTime(playhead)} / ${formatTime(duration)}`;
  if (timeText !== lastTimeText) {
    timeLabel.textContent = timeText;
    lastTimeText = timeText;
  }

  const playLabel = state === PlaybackState.Playing ? '⏸ Pause' : '▶ Play';
  if (playLabel !== lastPlayLabel) {
    playBtn.textContent = playLabel;
    lastPlayLabel = playLabel;
  }

  canvasTransforms.update();
  timeline.updatePlayhead(); // transform-only playhead mirror + follow

  // ── Publish the audio-derived clock for the worker's A/V sync ────────────
  if (audioCtx && audioCtx.state === 'running' && state === PlaybackState.Playing) {
    Atomics.store(ctrl.i32, C_AUDIO_ACTIVE, 1);
    ctrl.f64[D_AUDIO_CLOCK] = anchorPos + (audioCtx.currentTime - anchorCtxTime);
  } else if (Atomics.load(ctrl.i32, C_AUDIO_ACTIVE) === 1) {
    Atomics.store(ctrl.i32, C_AUDIO_ACTIVE, 0);
  }

  if (nowMs - telemetryAt >= 500) {
    telemetryAt = nowMs;
    mainFpsEl.textContent = `UI ${mainFps} fps`;
    workerFpsEl.textContent = `Render ${Math.round(ctrl.workerFps)} fps`;
    stallEl.textContent = `Stalls: ${ctrl.stallFrames}`;
  }

  requestAnimationFrame(uiTick);
}
requestAnimationFrame((t) => {
  fpsWindowStart = t;
  uiTick(t);
});

// ── Formatting helpers ──────────────────────────────────────────────────────
function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const d = Math.floor((sec * 10) % 10);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${d}`;
}

function formatBytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function describeSource(info: { name: string; sizeBytes: number; durationSec: number; tracks: Array<{ kind: string; keyframeCount: number }> }): string {
  const v = info.tracks.filter((t) => t.kind === 'video').length;
  const a = info.tracks.filter((t) => t.kind === 'audio').length;
  const kf = info.tracks.reduce((s, t) => s + t.keyframeCount, 0);
  return `${info.name} · ${formatBytes(info.sizeBytes)} — ${v} video + ${a} audio track(s), ${kf} keyframes, ${formatTime(info.durationSec)}`;
}

// ── Export (Phase 5) ────────────────────────────────────────────────────────
let exporting = false;
let memoryExportResolve: ((bytes: Uint8Array) => void) | null = null;
let memoryExportReject: ((err: Error) => void) | null = null;

/** Native display resolution of the first video source, respecting rotation. */
function exportDimensions(): { width: number; height: number } {
  for (const src of store.sources.values()) {
    const v = src.tracks.find((t) => t.kind === 'video');
    if (v && v.width > 0) {
      const rotated = Math.abs(v.rotationDeg ?? 0) % 180 === 90;
      const width = rotated ? v.height : v.width, height = rotated ? v.width : v.height;
      return { width: Math.max(2, Math.round(width / 2) * 2), height: Math.max(2, Math.round(height / 2) * 2) };
    }
  }
  return { width: 1280, height: 720 };
}

const exportDialog = $('export-dialog') as HTMLDialogElement;
exportBtn.addEventListener('click', () => { if (store.clips.length) exportDialog.showModal(); });
function pausePlayback(): void { ctrl.setState(PlaybackState.Paused); ctrl.noteTransportChanged(); Atomics.store(ctrl.i32, C_AUDIO_ACTIVE, 0); }
function finishExport(message: string): void {
  exporting = false;
  $('export-detail').textContent = message;
  $('export-cancel').hidden = true; $('export-confirm').hidden = false;
  for (const id of ['export-resolution', 'export-fps']) ($(id) as HTMLSelectElement).disabled = false;
  refreshWorkspace();
}
$('export-close').addEventListener('click', () => exportDialog.close());
$('export-cancel').addEventListener('click', () => {
  renderWorker.postMessage({ type: 'export-cancel' } satisfies ToRenderMessage);
  $('export-detail').textContent = 'Cancelling…';
});
$('export-confirm').addEventListener('click', () => {
  void (async () => {
    if (exporting || !store.clips.length) return;
    const w = window as unknown as { showSaveFilePicker?: (options: unknown) => Promise<unknown> };
    if (!w.showSaveFilePicker) { $('export-detail').textContent = 'Use desktop Chrome to save your export.'; return; }
    exporting = true; refreshWorkspace();
    try {
      const handle = await w.showSaveFilePicker({ suggestedName: 'export.mp4', types: [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }] });
      const source = exportDimensions();
      const resolution = ($('export-resolution') as HTMLSelectElement).value;
      const scale = resolution === 'source' ? 1 : Number(resolution) / Math.min(source.width, source.height);
      const width = Math.max(2, Math.round(source.width * scale / 2) * 2);
      const height = Math.max(2, Math.round(source.height * scale / 2) * 2);
      const fps = Number(($('export-fps') as HTMLSelectElement).value);
      pausePlayback();
      $('export-progress').hidden = false; ($('export-progress') as HTMLProgressElement).value = 0;
      $('export-cancel').hidden = false; $('export-confirm').hidden = true;
      for (const id of ['export-resolution', 'export-fps']) ($(id) as HTMLSelectElement).disabled = true;
      $('export-detail').textContent = `${width} × ${height} · ${fps} fps`;
      renderWorker.postMessage({ type: 'export-start', handle, fps, width, height } satisfies ToRenderMessage);
    } catch (error) {
      finishExport(error instanceof DOMException && error.name === 'AbortError' ? 'Choose a file when you’re ready.' : `Export failed: ${String(error)}`);
    }
  })();
});

// ── E2E test hook (only active with ?e2e=1 in the URL) ──────────────────────
if (new URLSearchParams(location.search).has('e2e')) {
  (window as unknown as Record<string, unknown>).__ved = {
    store,
    ctrl,
    audioSab,
    togglePlay,
    openMediaFile: (file: File): void => {
      demuxWorker.postMessage({ type: 'open-file', fileId: crypto.randomUUID(), file });
    },
    /** Memory-mode export (no save dialog): resolves with the muxed bytes. */
    cancelExport: () => renderWorker.postMessage({ type: 'export-cancel' }),
    exportToMemory: (options?: { width?: number; height?: number; fps?: number }): Promise<Uint8Array> => new Promise((resolve, reject) => {
      if (exporting) { reject(new Error('Export already running')); return; }
      exporting = true;
      memoryExportResolve = resolve;
      memoryExportReject = reject;
      const { width, height } = exportDimensions();
      renderWorker.postMessage({ type: 'export-start', handle: null, fps: options?.fps ?? 30, width: options?.width ?? width, height: options?.height ?? height } satisfies ToRenderMessage);
    }),
  };
}


const pendingImports = new Map<string, { resolve: (info: import('./shared/source-info').SourceInfo) => void; reject: (error: Error) => void }>();
function indexFile(fileId: string, file: File): Promise<import('./shared/source-info').SourceInfo> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { pendingImports.delete(fileId); reject(new Error(`Import timed out: ${file.name}`)); }, 60_000);
    pendingImports.set(fileId, { resolve: (info) => { clearTimeout(timeout); resolve(info); }, reject: (error) => { clearTimeout(timeout); reject(error); } });
    demuxWorker.postMessage({ type: 'open-file', fileId, file });
  });
}
let importQueue = Promise.resolve();
function importFile(file: File): void {
  const placement = ($('import-placement') as HTMLSelectElement).value as 'append' | 'overlay';
  importQueue = importQueue.then(async () => {
    statusEl.textContent = `Opening ${file.name} (${formatBytes(file.size)})…`;
    const info = await indexFile(crypto.randomUUID(), file);
    store.addSource(info, placement); statusEl.textContent = describeSource(info);
  }).catch((error) => { statusEl.textContent = `Could not import: ${String(error)}`; });
}
setupProjects(store, async (id, file) => { await indexFile(id, file); }, pausePlayback);
$('undo-btn').addEventListener('click', () => store.undo());
$('redo-btn').addEventListener('click', () => store.redo());
$('duplicate-btn').addEventListener('click', () => { if (store.selectedClipId) store.duplicateClip(store.selectedClipId); });
$('unlink-btn').addEventListener('click', () => { if (store.selectedClipId) store.unlinkClip(store.selectedClipId); });
// One pointer or keyboard slider gesture is one undo step.
document.addEventListener('pointerdown', (event) => { if ((event.target as HTMLElement).matches('input[type="range"]:not(#scrubber), .crop-rect, .crop-handle')) store.beginEdit(); });
window.addEventListener('pointerup', () => store.endEdit());
window.addEventListener('pointercancel', () => store.endEdit());
document.addEventListener('keydown', (event) => { if ((event.target as HTMLElement).matches('input[type="range"]:not(#scrubber)')) store.beginEdit(); });
document.addEventListener('keyup', () => store.endEdit());
document.addEventListener('focusout', () => store.endEdit());

for (const id of ['empty-import', 'library-import']) $(id).addEventListener('click', () => openBtn.click());
$('demo-btn').addEventListener('click', async () => {
  const button = $('demo-btn') as HTMLButtonElement;
  button.disabled = true;
  try {
    const response = await fetch(`${import.meta.env.BASE_URL}media/test-vp9-opus.mp4`);
    if (!response.ok) throw new Error('Sample could not be loaded');
    importFile(new File([await response.blob()], 'Sample project.mp4', { type: 'video/mp4' }));
  } catch (err) { statusEl.textContent = String(err); }
  finally { button.disabled = false; }
});
window.addEventListener('dragover', (event) => { event.preventDefault(); stageWrap.classList.add('drag-over'); });
window.addEventListener('dragleave', (event) => { if (!event.relatedTarget) stageWrap.classList.remove('drag-over'); });
window.addEventListener('drop', (event) => {
  event.preventDefault(); stageWrap.classList.remove('drag-over');
  for (const file of event.dataTransfer?.files ?? []) importFile(file);
});
function refreshWorkspace(): void {
  const hasClips = store.clips.length > 0;
  $('empty-stage').hidden = hasClips;
  playBtn.disabled = !hasClips;
  scrubber.disabled = !hasClips;
  exportBtn.disabled = !hasClips;
  exportBtn.textContent = exporting ? 'Export progress…' : 'Export video ↗';
  ($('undo-btn') as HTMLButtonElement).disabled = !store.canUndo;
  ($('redo-btn') as HTMLButtonElement).disabled = !store.canRedo;
  ($('duplicate-btn') as HTMLButtonElement).disabled = !store.selectedClipId;
  ($('unlink-btn') as HTMLButtonElement).disabled = !store.clipById(store.selectedClipId)?.linkId;
  ($('tl-split') as HTMLButtonElement).disabled = !store.selectedClipId;
  ($('tl-delete') as HTMLButtonElement).disabled = !store.selectedClipId;
  $('media-count').textContent = String(store.sources.size);
  $('project-summary').textContent = hasClips ? `${store.clips.length} clips · ${formatTime(store.timelineDuration())}` : 'Ready when you are';
  $('preview-detail').textContent = hasClips ? 'Fit to canvas' : 'No media selected';
  const list = $('media-list');
  list.replaceChildren();
  for (const source of store.sources.values()) {
    const button = document.createElement('button'); button.className = 'media-item';
    const symbol = document.createElement('span'); symbol.className = 'media-symbol'; symbol.textContent = source.imageBlob ? '▧' : '▷';
    const info = document.createElement('span'); info.className = 'media-info';
    const name = document.createElement('strong'); name.textContent = source.name; button.title = source.name;
    const details = document.createElement('small'); details.textContent = `${source.animation ? 'Animated WebP · ' : source.imageBlob ? 'Still image · ' : ''}${formatTime(source.durationSec)} · ${formatBytes(source.sizeBytes)}`;
    info.append(name, details); button.append(symbol, info);
    button.title = `${source.name} — select clip, or add it again if removed`;
    button.addEventListener('click', () => {
      const clip = store.clips.find((c) => c.sourceId === source.fileId);
      if (clip) { store.select(clip.id); seekTo(clip.timelineStart); }
      else { store.addSource(source); }
    });
    list.append(button);
  }
}
store.onChange((kind) => { if (kind !== 'props') refreshWorkspace(); });
refreshWorkspace();
