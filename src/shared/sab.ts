/**
 * SharedArrayBuffer control plane (spec §2 "Thread Synchronization").
 *
 * One SAB is allocated ONCE by the Main Thread and shared by reference with
 * every thread that needs low-latency state (Render Worker now; Demux Worker
 * and AudioWorklet in later phases). postMessage is reserved for slow,
 * non-realtime commands — all hot-path state flows through Atomics here, so
 * there is zero message-queue congestion during scrubbing/playback.
 *
 * ── Memory layout ─────────────────────────────────────────────────────────
 *   bytes [0, CTRL_BYTES)        Int32 control region  (Atomics-compatible)
 *   bytes [CTRL_BYTES, end)      Float64 data region   (plain stores; the
 *                                 integer sequence counters act as release /
 *                                 acquire fences ordering the float writes)
 *
 * ── Ownership rules (single writer per field — enforced by convention) ────
 *   Main Thread writes:   C_STATE, C_SEEK_SEQ, C_TRANSPORT_SEQ,
 *                         D_TARGET_TS, D_RATE, D_DURATION,
 *                         C_MAIN_BEAT, D_MAIN_FPS, C_STALL_FRAMES
 *   Render Worker writes: D_PLAYHEAD (it is the clock master), D_WORKER_FPS,
 *                         C_WORKER_BEAT — and may transition C_STATE to
 *                         Paused on end-of-media (bumping C_TRANSPORT_SEQ so
 *                         the UI re-syncs).
 *   Phase 5 will add an AudioWorklet-owned audio clock region; the video
 *   clock then slaves to AudioContext.currentTime.
 *
 * ── Handshake pattern (Latest-Wins Scrubbing, spec §2.3) ──────────────────
 *   Writer:  store float value → Atomics.add(seq, 1)
 *   Reader:  Atomics.load(seq); if changed → read float.
 *   Because the reader only ever looks at the CURRENT value of the counter,
 *   N seeks issued between two worker ticks collapse into a single adoption
 *   of the newest target — intermediate requests are naturally dropped.
 */

export const SAB_BYTES = 64 * 1024;
/** Size of the Int32 (Atomics) region in bytes. Must be a multiple of 8. */
export const CTRL_BYTES = 1024;

// ── Int32 control-region indices ───────────────────────────────────────────
export const C_MAGIC = 0;          // SAB_MAGIC, written once at allocation
export const C_VERSION = 1;        // layout version, for future compatibility checks
export const C_STATE = 2;          // PlaybackState
export const C_SEEK_SEQ = 3;       // bumped by UI on every seek request
export const C_TRANSPORT_SEQ = 4;  // bumped on play/pause/rate changes
export const C_EXPORT_SEQ = 5;     // Phase 5: offline export control
export const C_MAIN_BEAT = 6;      // Main Thread heartbeat (UI frame counter)
export const C_WORKER_BEAT = 7;    // Render Worker heartbeat (render frame counter)
export const C_STALL_FRAMES = 8;   // UI watchdog: count of frames > STALL_MS
export const C_AUDIO_ACTIVE = 9;   // 1 while the audio pipeline is clocking playback

// ── Float64 data-region indices (relative to CTRL_BYTES) ──────────────────
export const D_TARGET_TS = 0;      // seconds — newest seek/play target (Main → Worker)
export const D_PLAYHEAD = 1;       // seconds — current playhead (Worker → UI)
export const D_DURATION = 2;       // seconds — timeline duration (Main sets after indexing)
export const D_RATE = 3;           // playback rate multiplier
export const D_WORKER_FPS = 4;     // render-loop FPS measured inside the worker
export const D_MAIN_FPS = 5;       // UI-loop FPS measured on the main thread
export const D_AUDIO_CLOCK = 6;    // seconds — audio-derived timeline clock (Main → Worker)

export const SAB_MAGIC = 0x5645_4431; // 'VED1'
export const SAB_VERSION = 1;

/** A main-thread frame gap longer than this counts as a "stall" (watchdog). */
export const STALL_MS = 50;

export const PlaybackState = {
  Idle: 0,
  Loading: 1,
  Ready: 2,
  Playing: 3,
  Paused: 4,
} as const;
export type PlaybackState = (typeof PlaybackState)[keyof typeof PlaybackState];

/**
 * Allocate the SAB and initialize the control block. Called once by the
 * Main Thread before any worker is spawned, so no race on magic/version.
 */
export function createStateBridge(): { sab: SharedArrayBuffer; ctrl: SabControl } {
  const sab = new SharedArrayBuffer(SAB_BYTES);
  const i32 = new Int32Array(sab, 0, CTRL_BYTES / 4);
  Atomics.store(i32, C_MAGIC, SAB_MAGIC);
  Atomics.store(i32, C_VERSION, SAB_VERSION);
  Atomics.store(i32, C_STATE, PlaybackState.Idle);
  // Initialize the float region explicitly — Float64Array defaults to 0, and
  // a zero playback rate would silently freeze the clock.
  const f64 = new Float64Array(sab, CTRL_BYTES, (sab.byteLength - CTRL_BYTES) / 8);
  f64[D_PLAYHEAD] = 0;
  f64[D_DURATION] = 0;
  f64[D_RATE] = 1; // neutral playback rate until the user changes it
  return { sab, ctrl: new SabControl(sab) };
}

/**
 * Per-thread view over the shared control plane. Each thread constructs its
 * own instance; the sequence-cursor fields are per-instance (worker-side).
 */
export class SabControl {
  readonly i32: Int32Array;
  readonly f64: Float64Array;

  /** Worker-side cursors for change detection (not shared state). */
  private lastSeekSeq = 0;
  private lastTransportSeq = 0;

  constructor(readonly sab: SharedArrayBuffer) {
    const head = new Int32Array(sab, 0, CTRL_BYTES / 4);
    if (Atomics.load(head, C_MAGIC) !== SAB_MAGIC) {
      throw new Error('SabControl: bad magic — SAB was not created by createStateBridge()');
    }
    this.i32 = head;
    this.f64 = new Float64Array(sab, CTRL_BYTES, (sab.byteLength - CTRL_BYTES) / 8);
  }

  // ── Playback state (Main writes; everyone reads) ────────────────────────
  get state(): PlaybackState {
    return Atomics.load(this.i32, C_STATE) as PlaybackState;
  }
  setState(state: PlaybackState): void {
    Atomics.store(this.i32, C_STATE, state);
  }

  // ── Seek handshake (Latest-Wins) ─────────────────────────────────────────
  /** Main → Worker. May be called at pointer-event rate; only the last value survives. */
  requestSeek(targetSec: number): void {
    this.f64[D_TARGET_TS] = targetSec;          // plain store…
    Atomics.add(this.i32, C_SEEK_SEQ, 1);       // …fenced by an atomic seq bump
  }

  /** Worker side. Returns the newest seek target if one arrived, else null. */
  consumeSeek(): number | null {
    const seq = Atomics.load(this.i32, C_SEEK_SEQ);
    if (seq === this.lastSeekSeq) return null;
    this.lastSeekSeq = seq;
    return this.f64[D_TARGET_TS];
  }

  // ── Transport handshake (play / pause / rate) ────────────────────────────
  noteTransportChanged(): void {
    Atomics.add(this.i32, C_TRANSPORT_SEQ, 1);
  }
  consumeTransportChanged(): boolean {
    const seq = Atomics.load(this.i32, C_TRANSPORT_SEQ);
    if (seq === this.lastTransportSeq) return false;
    this.lastTransportSeq = seq;
    return true;
  }

  /** Initialize worker-side cursors to current values (call once at startup). */
  initCursors(): void {
    this.lastSeekSeq = Atomics.load(this.i32, C_SEEK_SEQ);
    this.lastTransportSeq = Atomics.load(this.i32, C_TRANSPORT_SEQ);
  }

  // ── Clock / telemetry ────────────────────────────────────────────────────
  get playhead(): number { return this.f64[D_PLAYHEAD]; }
  set playhead(sec: number) { this.f64[D_PLAYHEAD] = sec; }

  get duration(): number { return this.f64[D_DURATION]; }
  set duration(sec: number) { this.f64[D_DURATION] = sec; }

  get rate(): number { return this.f64[D_RATE]; }
  set rate(v: number) { this.f64[D_RATE] = v; }

  get workerFps(): number { return this.f64[D_WORKER_FPS]; }
  get mainFps(): number { return this.f64[D_MAIN_FPS]; }

  /** Main Thread heartbeat + FPS telemetry. */
  beatMain(fps: number): void {
    Atomics.add(this.i32, C_MAIN_BEAT, 1);
    this.f64[D_MAIN_FPS] = fps;
  }

  /** Render Worker heartbeat + FPS telemetry. */
  beatWorker(fps: number): void {
    Atomics.add(this.i32, C_WORKER_BEAT, 1);
    this.f64[D_WORKER_FPS] = fps;
  }

  get stallFrames(): number { return Atomics.load(this.i32, C_STALL_FRAMES); }
  countStall(): void { Atomics.add(this.i32, C_STALL_FRAMES, 1); }
}
