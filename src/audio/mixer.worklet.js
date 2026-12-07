/**
 * ved-mixer — AudioWorklet processor (spec §2.4 / §4 Phase 5).
 *
 * PLAIN JS + SELF-CONTAINED ON PURPOSE: Vite emits `new URL(...)` targets as
 * raw assets (no bundling, MIME from extension), so this file cannot import
 * shared modules and must stay .js for a text/javascript MIME type. The ring
 * layout constants below MIRROR src/shared/audio-sab.ts and the C_STATE index
 * mirror src/shared/sab.ts — change both together.
 *
 * Real-time audio thread. Each quantum it:
 *   1. Gates on playback state from the main control SAB (Atomics load).
 *   2. For every active ring slot: resyncs on generation bumps, reads available
 *      interleaved stereo frames, linearly resamples source rate → context
 *      rate with phase continuity across quanta, applies the track's gain /
 *      mute / effective-mute flags, and accumulates into the output.
 *   3. Publishes its read position (`rptr`) — it is the ONLY writer of rptr.
 *
 * Underruns produce silence for the missing span (never stale audio). Muted
 * slots still consume their ring so the producer's free-space accounting stays
 * correct. ~2.7ms per quantum; no allocation in the hot path beyond scratch.
 */

// ── Ring layout mirror (src/shared/audio-sab.ts) ────────────────────────────
const MAX_AUDIO_SLOTS = 8;
const SLOT_FRAME_CAPACITY = 192000; // stereo frames per slot (2s @96kHz)
const AUDIO_SAB_INT_BYTES = 8192;
const AUDIO_SAB_F64_BYTES = 4096;
const AUDIO_DATA_BASE = AUDIO_SAB_INT_BYTES + AUDIO_SAB_F64_BYTES;

const SLOT_INT_STRIDE = 8;
const slotActive = (s) => s * SLOT_INT_STRIDE + 0;
const slotGeneration = (s) => s * SLOT_INT_STRIDE + 1;
const slotWptr = (s) => s * SLOT_INT_STRIDE + 2;
const slotRptr = (s) => s * SLOT_INT_STRIDE + 3;
const slotTrackIdx = (s) => s * SLOT_INT_STRIDE + 4;

const TRACK_INT_BASE = 64;
const TRACK_INT_STRIDE = 4;
const trackFlags = (t) => TRACK_INT_BASE + t * TRACK_INT_STRIDE;

const slotSampleRate = (s) => s * 2; // f64 region, stride 2
const TRACK_F64_BASE = 64;
const trackGain = (t) => TRACK_F64_BASE + t;

const slotDataOffset = (slot) => (AUDIO_DATA_BASE + slot * SLOT_FRAME_CAPACITY * 2) / 4;

// ── Main control SAB mirror (src/shared/sab.ts) ─────────────────────────────
const C_STATE = 2;
const PLAYING = 3;

// `sampleRate` and `registerProcessor` are AudioWorkletGlobalScope globals.

class VedMixerProcessor {
  constructor() {
    // processorOptions arrive via the globalThis registration hook below.
    const opts = globalThis.processorOptions;
    if (!opts) throw new Error('ved-mixer: missing processorOptions');
    this.mainI32 = new Int32Array(opts.mainSab);
    this.audioI32 = new Int32Array(opts.audioSab, 0, AUDIO_SAB_INT_BYTES / 4);
    this.audioF64 = new Float64Array(opts.audioSab, AUDIO_SAB_INT_BYTES, AUDIO_SAB_F64_BYTES / 8);
    this.ringBase = new Float32Array(opts.audioSab);

    /** Per-slot consumer state. */
    this.slotGen = new Int32Array(MAX_AUDIO_SLOTS).fill(-1);
    this.rpos = new Int32Array(MAX_AUDIO_SLOTS);      // frames consumed from ring
    this.srcPos = new Float64Array(MAX_AUDIO_SLOTS);  // continuous source-frame cursor
    this.scratch = new Float32Array((SLOT_FRAME_CAPACITY + 8) * 2);
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length < 2) return true;
    const L = out[0];
    const R = out[1];
    const n = L.length;
    L.fill(0);
    R.fill(0);

    // Playback gate: while paused, rings are preserved untouched.
    if (Atomics.load(this.mainI32, C_STATE) !== PLAYING) return true;

    const ctxRate = sampleRate;

    for (let s = 0; s < MAX_AUDIO_SLOTS; s++) {
      if (Atomics.load(this.audioI32, slotActive(s)) === 0) continue;

      // Generation bump (seek / reassignment) → flush consumer state.
      const gen = Atomics.load(this.audioI32, slotGeneration(s));
      if (gen !== this.slotGen[s]) {
        this.slotGen[s] = gen;
        this.rpos[s] = 0;
        this.srcPos[s] = 0;
        Atomics.store(this.audioI32, slotRptr(s), 0);
      }

      const sr = this.audioF64[slotSampleRate(s)];
      if (!(sr > 0)) continue;

      // Mixer flags: muted slots consume-and-silence (keeps ring accounting sane).
      const tIdx = Atomics.load(this.audioI32, slotTrackIdx(s));
      const flags = tIdx >= 0 ? Atomics.load(this.audioI32, trackFlags(tIdx)) : 0;
      const gain = tIdx >= 0 ? this.audioF64[trackGain(tIdx)] : 1;
      const audible = (flags & 0b101) === 0 && gain !== 0; // bit0 muted | bit2 effectiveMute

      const wptr = Atomics.load(this.audioI32, slotWptr(s));
      const cur = this.srcPos[s];        // float cursor in absolute source frames
      const startFrame = Math.floor(cur);
      const avail = wptr - startFrame;   // readable frames from startFrame
      if (avail <= 0) continue;          // underrun → silence this quantum

      const ratio = sr / ctxRate;        // source frames per output frame
      const phase0 = cur - startFrame;
      const wantSrc = Math.ceil(n * ratio) + 2;
      const take = Math.min(wantSrc, avail);

      // Gather `take` source frames into scratch (ring is contiguous from 0).
      const base = slotDataOffset(s);
      for (let i = 0; i < take; i++) {
        const ringIdx = (startFrame + i) % SLOT_FRAME_CAPACITY;
        this.scratch[i * 2] = this.ringBase[base + ringIdx * 2];
        this.scratch[i * 2 + 1] = this.ringBase[base + ringIdx * 2 + 1];
      }

      // Linear resample with phase continuity across quanta.
      for (let f = 0; f < n; f++) {
        const srcF = phase0 + f * ratio;
        if (srcF >= take - 1) break; // starved — zero-fill the remainder
        const i0 = Math.floor(srcF);
        const frac = srcF - i0;
        const aL = this.scratch[i0 * 2];
        const aR = this.scratch[i0 * 2 + 1];
        const bL = this.scratch[(i0 + 1) * 2];
        const bR = this.scratch[(i0 + 1) * 2 + 1];
        if (audible) {
          L[f] += (aL + (bL - aL) * frac) * gain;
          R[f] += (aR + (bR - aR) * frac) * gain;
        }
      }

      // Advance cursors: never past available source; publish rptr for the producer.
      const end = Math.min(cur + n * ratio, startFrame + take);
      this.srcPos[s] = end;
      const newRpos = Math.floor(end);
      if (newRpos !== this.rpos[s]) {
        this.rpos[s] = newRpos;
        Atomics.store(this.audioI32, slotRptr(s), newRpos);
      }
    }

    // Hard clip guard.
    for (let i = 0; i < n; i++) {
      if (L[i] > 1) L[i] = 1; else if (L[i] < -1) L[i] = -1;
      if (R[i] > 1) R[i] = 1; else if (R[i] < -1) R[i] = -1;
    }
    return true;
  }
}

registerProcessor('ved-mixer', VedMixerProcessor);
