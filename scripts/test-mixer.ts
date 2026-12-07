/**
 * Node unit test for the ved-mixer AudioWorklet (spec §4 Phase 5).
 *
 * Headless Chrome has no audio sink, so the worklet can't be exercised in the
 * E2E smoke test. Here we shim the AudioWorkletGlobalScope globals, load the
 * real worklet module, and drive process() directly against synthetic ring
 * data — verifying playback gating, resampling, gain/mute, and generation
 * resets.
 *
 * Run: npm run test:mixer
 */

import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, extra?: unknown): void {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.error(`  ✗ FAIL: ${name}`, extra ?? ''); }
}

// ── Ring layout mirror (must match src/audio/mixer.worklet.js) ──────────────
const MAX_AUDIO_SLOTS = 8;
const SLOT_FRAME_CAPACITY = 192000;
const AUDIO_SAB_INT_BYTES = 8192;
const AUDIO_SAB_F64_BYTES = 4096;
const AUDIO_DATA_BASE = AUDIO_SAB_INT_BYTES + AUDIO_SAB_F64_BYTES;
const slotActive = (s: number) => s * 8 + 0;
const slotGeneration = (s: number) => s * 8 + 1;
const slotWptr = (s: number) => s * 8 + 2;
const slotRptr = (s: number) => s * 8 + 3;
const slotTrackIdx = (s: number) => s * 8 + 4;
const trackFlags = (t: number) => 64 + t * 4;
const slotSampleRate = (s: number) => s * 2;
const trackGain = (t: number) => 64 + t;
const slotDataOffset = (slot: number) => (AUDIO_DATA_BASE + slot * SLOT_FRAME_CAPACITY * 2) / 4;
const C_STATE = 2;

// ── Load the worklet with shimmed globals ───────────────────────────────────
type ProcessorCtor = new () => { process(inputs: unknown, outputs: Float32Array[][]): boolean };

async function loadWorklet(): Promise<ProcessorCtor> {
  // Bundle the worklet (plain JS, self-contained) and evaluate it with shims.
  execSync(
    'npx esbuild src/audio/mixer.worklet.js --bundle --platform=node --format=cjs --outfile=.tmp/mixer.cjs',
    { stdio: 'pipe' },
  );
  let captured: ProcessorCtor | null = null;
  (globalThis as Record<string, unknown>).registerProcessor = (_name: string, ctor: ProcessorCtor): void => {
    captured = ctor;
  };
  (globalThis as Record<string, unknown>).sampleRate = 48000;
  const require_ = createRequire(path.resolve(process.cwd(), '.tmp/_shim.cjs'));
  require_(path.resolve(process.cwd(), '.tmp/mixer.cjs'));
  if (!captured) throw new Error('worklet did not call registerProcessor');
  return captured;
}

// ── SAB helpers ─────────────────────────────────────────────────────────────
function makeSabs(): { mainSab: SharedArrayBuffer; audioSab: SharedArrayBuffer; mainI32: Int32Array; audioI32: Int32Array; audioF64: Float64Array; ring: Float32Array } {
  const mainSab = new SharedArrayBuffer(64 * 1024);
  const audioSab = new SharedArrayBuffer(AUDIO_DATA_BASE + MAX_AUDIO_SLOTS * SLOT_FRAME_CAPACITY * 2 * 4);
  return {
    mainSab, audioSab,
    mainI32: new Int32Array(mainSab),
    audioI32: new Int32Array(audioSab, 0, AUDIO_SAB_INT_BYTES / 4),
    audioF64: new Float64Array(audioSab, AUDIO_SAB_INT_BYTES, AUDIO_SAB_F64_BYTES / 8),
    ring: new Float32Array(audioSab),
  };
}

function activateSlot(
  sabs: ReturnType<typeof makeSabs>, slot: number, sampleRate: number, trackIdx: number,
): void {
  Atomics.store(sabs.audioI32, slotActive(slot), 1);
  Atomics.store(sabs.audioI32, slotGeneration(slot), 1);
  Atomics.store(sabs.audioI32, slotWptr(slot), 0);
  Atomics.store(sabs.audioI32, slotRptr(slot), 0);
  Atomics.store(sabs.audioI32, slotTrackIdx(slot), trackIdx);
  sabs.audioF64[slotSampleRate(slot)] = sampleRate;
  sabs.audioF64[trackGain(trackIdx)] = 1;
  Atomics.store(sabs.audioI32, trackFlags(trackIdx), 0);
}

function writeFrames(sabs: ReturnType<typeof makeSabs>, slot: number, fromFrame: number, count: number, fn: (frame: number) => [number, number]): void {
  const base = slotDataOffset(slot);
  for (let i = 0; i < count; i++) {
    const idx = ((fromFrame + i) % SLOT_FRAME_CAPACITY) * 2;
    const [l, r] = fn(fromFrame + i);
    sabs.ring[base + idx] = l;
    sabs.ring[base + idx + 1] = r;
  }
  Atomics.store(sabs.audioI32, slotWptr(slot), fromFrame + count);
}

function runQuanta(
  proc: { process(inputs: unknown, outputs: Float32Array[][]): boolean },
  quanta: number,
): Float32Array[] {
  const L = new Float32Array(quanta * 128);
  const R = new Float32Array(quanta * 128);
  for (let q = 0; q < quanta; q++) {
    const outL = L.subarray(q * 128, q * 128 + 128);
    const outR = R.subarray(q * 128, q * 128 + 128);
    proc.process([], [[outL, outR]]);
  }
  return [L, R];
}

async function main(): Promise<void> {
  const Ctor = await loadWorklet();

  // ── 1. Passthrough at equal rates + gain/mute ─────────────────────────────
  {
    const sabs = makeSabs();
    (globalThis as Record<string, unknown>).processorOptions = { mainSab: sabs.mainSab, audioSab: sabs.audioSab };
    const proc = new Ctor();
    Atomics.store(sabs.mainI32, C_STATE, 3); // Playing

    activateSlot(sabs, 0, 48000, 0);
    // L = ramp 0..1 over 1000 frames; R = constant 0.25
    writeFrames(sabs, 0, 0, 1000, (f) => [f / 1000, 0.25]);

    const [L, R] = runQuanta(proc, 8); // 1024 output frames ≥ 1000 written
    // Mid-stream sample (the final source frame can't be interpolated — the
    // resampler needs one lookahead frame beyond it).
    check('passthrough: L ramp matches', Math.abs(L[900] - 0.9) < 0.01, { l900: L[900] });
    check('passthrough: R constant', Math.abs(R[500] - 0.25) < 1e-6, { r500: R[500] });
    check('underrun after source end → silence', L[1010] === 0 && R[1010] === 0, { l: L[1010] });

    // Mute → silence while consuming.
    Atomics.store(sabs.audioI32, trackFlags(0), 4); // effectiveMute
    const [L2] = runQuanta(proc, 4);
    check('muted slot outputs silence', L2.every((v) => v === 0));

    // Unmute + gain 0.5 → halved.
    Atomics.store(sabs.audioI32, trackFlags(0), 0);
    sabs.audioF64[trackGain(0)] = 0.5;
    writeFrames(sabs, 0, 1024, 512, (f) => [1, 1]);
    const [L3] = runQuanta(proc, 4);
    check('gain 0.5 halves output', Math.abs(L3[200] - 0.5) < 1e-6, { v: L3[200] });
  }

  // ── 2. Resampling 96k → 48k preserves frequency ───────────────────────────
  {
    const sabs = makeSabs();
    (globalThis as Record<string, unknown>).processorOptions = { mainSab: sabs.mainSab, audioSab: sabs.audioSab };
    const proc = new Ctor();
    Atomics.store(sabs.mainI32, C_STATE, 3);

    activateSlot(sabs, 0, 96000, 0);
    const freq = 1000; // Hz at SOURCE rate
    writeFrames(sabs, 0, 0, 4800, (f) => [Math.sin((2 * Math.PI * freq * f) / 96000), 0]);

    const [L] = runQuanta(proc, 16); // 2048 output frames @48k = 42.7ms
    // Count zero crossings (positive-going) in the middle of the stream:
    let crossings = 0;
    for (let i = 512; i < 1536; i++) if (L[i - 1] <= 0 && L[i] > 0) crossings++;
    const seconds = 1024 / 48000;
    const measuredHz = crossings / seconds;
    check(`resample 96k→48k keeps ~1kHz (measured ${measuredHz.toFixed(0)}Hz)`, Math.abs(measuredHz - freq) < freq * 0.15, { measuredHz });
  }

  // ── 3. Generation reset flushes consumer state ────────────────────────────
  {
    const sabs = makeSabs();
    (globalThis as Record<string, unknown>).processorOptions = { mainSab: sabs.mainSab, audioSab: sabs.audioSab };
    const proc = new Ctor();
    Atomics.store(sabs.mainI32, C_STATE, 3);

    activateSlot(sabs, 0, 48000, 0);
    writeFrames(sabs, 0, 0, 512, () => [1, 1]);
    runQuanta(proc, 2); // consume some

    // "Seek": bump generation, reset pointers, new content.
    Atomics.add(sabs.audioI32, slotGeneration(0), 1);
    Atomics.store(sabs.audioI32, slotWptr(0), 0);
    Atomics.store(sabs.audioI32, slotRptr(0), 0);
    writeFrames(sabs, 0, 0, 512, () => [-1, -1]);

    const [L] = runQuanta(proc, 4);
    check('generation reset: consumer replays new content from 0', Math.abs(L[64] + 1) < 1e-6, { v: L[64] });
    check('rptr published for producer', Atomics.load(sabs.audioI32, slotRptr(0)) > 0);
  }

  // ── 4. Paused gate freezes output ─────────────────────────────────────────
  {
    const sabs = makeSabs();
    (globalThis as Record<string, unknown>).processorOptions = { mainSab: sabs.mainSab, audioSab: sabs.audioSab };
    const proc = new Ctor();
    Atomics.store(sabs.mainI32, C_STATE, 0); // Idle

    activateSlot(sabs, 0, 48000, 0);
    writeFrames(sabs, 0, 0, 512, () => [1, 1]);
    const [L] = runQuanta(proc, 4);
    check('paused: silence + no ring consumption', L.every((v) => v === 0) && Atomics.load(sabs.audioI32, slotRptr(0)) === 0);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

void main();
