/**
 * Audio SharedArrayBuffer layout (spec §2.4 / §4 Phase 5).
 *
 * One SAB, three regions:
 *   [0, AUDIO_SAB_INT_BYTES)                 Int32 control region (Atomics)
 *   [AUDIO_SAB_INT_BYTES, +AUDIO_SAB_F64_BYTES)  Float64 metadata region
 *   [AUDIO_DATA_BASE, end)                   per-slot PCM ring data (Float32)
 *
 * Ring protocol — single producer / single consumer per slot:
 *   Producer (Render Worker decode thread): writes interleaved stereo frames,
 *     advances `wptr`. Reads `rptr` only for the free-space check.
 *   Consumer (AudioWorklet): reads frames, advances `rptr` (it is the ONLY
 *     writer of rptr). On a slot `generation` bump it flushes its local read
 *     state and stores rptr = 0 — the producer never writes rptr.
 *   Pointers are monotonic frame counters (int32; ~12h at 96kHz before wrap,
 *     and every seek resets them via generation anyway).
 *
 * Mixer controls live per EDITOR TRACK (not per slot): the Render Worker
 * records which track a slot belongs to (`trackIdx`), and the Main Thread
 * writes gain / mute / solo flags into the track region. The worklet resolves
 * slot → track → effective gain each quantum.
 */

export const MAX_AUDIO_SLOTS = 8;
export const MAX_MIX_TRACKS = 16;

/** Stereo frames per ring slot — 2s at 96kHz worst case. */
export const SLOT_FRAME_CAPACITY = 192_000;

export const AUDIO_SAB_INT_BYTES = 8192;
export const AUDIO_SAB_F64_BYTES = 4096;
export const AUDIO_DATA_BASE = AUDIO_SAB_INT_BYTES + AUDIO_SAB_F64_BYTES;

// ── Int32 region indices ────────────────────────────────────────────────────
export const SLOT_INT_STRIDE = 8;
export const slotActive = (s: number): number => s * SLOT_INT_STRIDE + 0;
export const slotGeneration = (s: number): number => s * SLOT_INT_STRIDE + 1;
export const slotWptr = (s: number): number => s * SLOT_INT_STRIDE + 2;
export const slotRptr = (s: number): number => s * SLOT_INT_STRIDE + 3;
export const slotTrackIdx = (s: number): number => s * SLOT_INT_STRIDE + 4;

export const TRACK_INT_BASE = 64;
export const TRACK_INT_STRIDE = 4;
/** bit0 muted, bit1 soloed, bit2 effectiveMute (muted || anySolo&&!soloed). */
export const trackFlags = (t: number): number => TRACK_INT_BASE + t * TRACK_INT_STRIDE;

// ── Float64 region indices (relative to AUDIO_SAB_INT_BYTES) ───────────────
export const slotF64Stride = 2;
export const slotSampleRate = (s: number): number => s * slotF64Stride + 0;
export const TRACK_F64_BASE = 64;
export const trackGain = (t: number): number => TRACK_F64_BASE + t;

// ── Data region ─────────────────────────────────────────────────────────────
/** Float32 element offset of a slot's ring data within the SAB. */
export function slotDataOffset(slot: number): number {
  return (AUDIO_DATA_BASE + slot * SLOT_FRAME_CAPACITY * 2) / 4;
}

export function audioSabByteLength(): number {
  return AUDIO_DATA_BASE + MAX_AUDIO_SLOTS * SLOT_FRAME_CAPACITY * 2 * 4;
}

export function createAudioSab(): SharedArrayBuffer {
  const sab = new SharedArrayBuffer(audioSabByteLength());
  // Zero the control regions explicitly (SAB memory is zero-initialized by
  // spec, but be explicit for readers).
  new Int32Array(sab, 0, AUDIO_SAB_INT_BYTES / 4).fill(0);
  return sab;
}
