/**
 * Node test harness for src/shared/mp4-parse.ts (spec §4 Phase 2 verification).
 *
 * Part A: builds a synthetic `moov` box (video trak with signed ctts B-frame
 *         offsets, multi-chunk stsc, sparse stss; audio trak with esds→ASC)
 *         and asserts the parsed index against brute-force expectations.
 * Part B: optional real-file mode — `node test-mp4-parse.js <file.mp4>` walks
 *         top-level boxes, parses moov, and cross-checks sample counts against
 *         ffprobe when available.
 *
 * Run via: npx esbuild scripts/test-mp4-parse.ts --bundle --platform=node \
 *            --format=cjs --outfile=/tmp/opencode/test-mp4.cjs && \
 *          node /tmp/opencode/test-mp4.cjs [file.mp4]
 */

import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import {
  parseMoovBox, keyframeAtOrBefore, displaySampleAt, validateDescription, Mp4ParseError,
} from '../src/shared/mp4-parse';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean): void {
  if (cond) { passed++; } else { failed++; console.error(`FAIL: ${name}`); }
}
function eq(name: string, a: unknown, b: unknown): void {
  check(`${name} (${JSON.stringify(a)} === ${JSON.stringify(b)})`, a === b);
}

// ── Synthetic MP4 box builders ──────────────────────────────────────────────

class Writer {
  bytes: number[] = [];
  u8(v: number): this { this.bytes.push(v & 0xff); return this; }
  u16(v: number): this { this.u8(v >> 8); this.u8(v); return this; }
  u32(v: number): this { this.u16(Math.floor(v / 65536)); this.u16(v >>> 0 & 0xffff); return this; }
  fourcc(s: string): this { for (let i = 0; i < 4; i++) this.u8(s.charCodeAt(i)); return this; }
  raw(b: number[]): this { this.bytes.push(...b); return this; }
  pad(n: number): this { for (let i = 0; i < n; i++) this.u8(0); return this; }
}

/** Normal box: [size][fourcc][body] */
function box(fourcc: string, body: number[]): number[] {
  return [...new Writer().u32(8 + body.length).fourcc(fourcc).bytes, ...body];
}
/** Full box: [size][fourcc][version+flags][body] */
function fullBox(fourcc: string, version: number, body: number[]): number[] {
  return box(fourcc, [version, 0, 0, 0, ...body]);
}

// ── Part A fixtures ─────────────────────────────────────────────────────────

const TS = 90000;                        // video timescale
const N = 12;                            // video sample count
const SIZES = [100, 200, 300, 400, 150, 250, 350, 450, 120, 220, 320, 420];
const CHUNK_OFFSETS = [1000, 5000, 9000]; // 3 chunks × 4 samples
// Signed ctts offsets (v1) — index 1 is NEGATIVE on purpose to exercise the
// signed path and produce non-monotonic pts in storage order.
const CTTS = [6000, -3000, 3000, 1500, 7500, 4500, 9000, 2000, 5000, 1000, 8000, 3500];
const KEYFRAMES_1BASED = [1, 5, 9];

// avcC RECORD payload (no box header — WebCodecs format): configurationVersion,
// profile/compat/level, lengthSizeMinusOne|FC, numSPS|FC, SPS[len], numPPS, PPS[len].
const AVCC = [
  0x01, 0x64, 0x00, 0x1e, 0xff, 0xe1,
  0x00, 0x0a, ...Array.from({ length: 10 }, (_, i) => i), // 1 × SPS(10)
  0x01, 0x00, 0x04, 0x68, 0xce, 0x0f, 0xc8,               // 1 × PPS(4)
];
const ASC = [0x12, 0x10]; // AudioSpecificConfig content is irrelevant to the parser

function buildEsds(): number[] {
  // Full esds box: version/flags + descriptor chain 0x03 → 0x04 → 0x05.
  const dsi = [...new Writer().u8(0x05).u8(ASC.length).bytes, ...ASC];
  const dcdBody = [
    0x40,                          // objectTypeIndication: AAC
    0x15,                          // streamType=audio<<2 | upStream | reserved
    0x00, 0x03, 0xe8,              // bufferSizeDB
    0x00, 0x01, 0xc6, 0x40,        // maxBitrate
    0x00, 0x01, 0xc6, 0x40,        // avgBitrate
    ...dsi,
  ];
  const dcd = [...new Writer().u8(0x04).u8(dcdBody.length).bytes, ...dcdBody];
  const esBody = [0x00, 0x01, 0x00, ...dcd]; // ES_ID=1, flags=0 (no optional fields)
  const desc = [...new Writer().u8(0x03).u8(esBody.length).bytes, ...esBody];
  return fullBox('esds', 0, desc);
}

function buildVideoTrak(): number[] {
  // tkhd v0: creation(4) modification(4) track_ID(4) … — parser only reads version + track_ID.
  const tkhd = fullBox('tkhd', 0, [...new Writer().u32(0).u32(0).u32(1).pad(60).bytes]);

  // avc1 entry: 8-byte box header + exactly 78 fixed bytes → config child at entry+86.
  const avc1Fixed = new Writer()
    .pad(6).u16(1)                    // reserved[6] + data_reference_index   (@8..15)
    .u16(0).u16(0).pad(12)            // pre_defined/reserved/pre_defined[3]  (@16..27)
    .u16(1920).u16(1080)              // width/height                          (@32..35… entry-relative)
    .u32(0x00480000).u32(0x00480000).u32(0) // resolutions + reserved
    .u16(0)                           // frame_count
    .pad(32)                          // compressorname[32]
    .u16(24).u16(0xffff)              // depth + pre_defined(-1)
    .bytes;
  check('avc1 fixed header is 78 bytes', avc1Fixed.length === 78);
  const avc1Entry = box('avc1', [...avc1Fixed, ...box('avcC', AVCC)]);

  const stsd = fullBox('stsd', 0, [...new Writer().u32(1).bytes, ...avc1Entry]);
  const stts = fullBox('stts', 0, [...new Writer().u32(1).u32(N).u32(3000).bytes]);
  const stsc = fullBox('stsc', 0, [...new Writer().u32(1).u32(1).u32(4).u32(1).bytes]);
  const stsz = fullBox('stsz', 0, [
    ...new Writer().u32(0).u32(N).raw(SIZES.flatMap((s) => new Writer().u32(s).bytes)).bytes,
  ]);
  const stco = fullBox('stco', 0, [
    ...new Writer().u32(CHUNK_OFFSETS.length).raw(CHUNK_OFFSETS.flatMap((o) => new Writer().u32(o).bytes)).bytes,
  ]);
  const stss = fullBox('stss', 0, [
    ...new Writer().u32(KEYFRAMES_1BASED.length).raw(KEYFRAMES_1BASED.flatMap((k) => new Writer().u32(k).bytes)).bytes,
  ]);
  // ctts v1 (signed): one entry per sample.
  const cttsBody = new Writer().u32(N);
  for (const off of CTTS) cttsBody.u32(1).u32(off >>> 0);
  const ctts = fullBox('ctts', 1, cttsBody.bytes);

  const stbl = box('stbl', [...stsd, ...stts, ...stsc, ...stsz, ...stco, ...stss, ...ctts]);
  const minf = box('minf', [...fullBox('smhd', 0, [0, 0]), ...stbl]);
  // mdhd v0: creation(4) modification(4) timescale(4) duration(4) language(2) predef(2)
  const mdhd = fullBox('mdhd', 0, [...new Writer().u32(0).u32(0).u32(TS).u32(N * 3000).u16(0x55c4).u16(0).bytes]);
  const hdlr = fullBox('hdlr', 0, [...new Writer().u32(0).fourcc('vide').pad(20).bytes]);
  const mdia = box('mdia', [...mdhd, ...hdlr, ...minf]);
  return box('trak', [...tkhd, ...mdia]);
}

function buildAudioTrak(): number[] {
  const AN = 6; // audio sample count
  const tkhd = fullBox('tkhd', 0, [...new Writer().u32(0).u32(0).u32(2).pad(60).bytes]);

  // mp4a entry: 8-byte header + exactly 28 fixed bytes → esds child at entry+36.
  const mp4aFixed = new Writer()
    .pad(6).u16(1)              // reserved[6] + data_reference_index  (@8..15)
    .u16(0).u16(0).u32(0)       // (mp4box-named version/reserved/vendor fields) @16..23
    .u16(2).u16(16).u16(0).u16(0) // channelCount/samplesize/predef/lang  @24..31
    .u32(44100 << 16)           // sampleRate (16.16)                   @32..35
    .bytes;
  check('mp4a fixed header is 28 bytes', mp4aFixed.length === 28);
  const mp4aEntry = box('mp4a', [...mp4aFixed, ...buildEsds()]);

  const stsd = fullBox('stsd', 0, [...new Writer().u32(1).bytes, ...mp4aEntry]);
  const stts = fullBox('stts', 0, [...new Writer().u32(1).u32(AN).u32(1024).bytes]);
  const stsc = fullBox('stsc', 0, [...new Writer().u32(1).u32(1).u32(AN).u32(1).bytes]);
  const stsz = fullBox('stsz', 0, [...new Writer().u32(384).u32(AN).bytes]); // uniform-size path
  const stco = fullBox('stco', 0, [...new Writer().u32(1).u32(20000).bytes]);
  const stbl = box('stbl', [...stsd, ...stts, ...stsc, ...stsz, ...stco]);
  const minf = box('minf', [...fullBox('smhd', 0, [0, 0]), ...stbl]);
  const mdhd = fullBox('mdhd', 0, [...new Writer().u32(0).u32(0).u32(44100).u32(AN * 1024).u16(0x55c4).u16(0).bytes]);
  const hdlr = fullBox('hdlr', 0, [...new Writer().u32(0).fourcc('soun').pad(20).bytes]);
  const mdia = box('mdia', [...mdhd, ...hdlr, ...minf]);
  return box('trak', [...tkhd, ...mdia]);
}

function testSynthetic(): void {
  const moov = box('moov', [...buildVideoTrak(), ...buildAudioTrak()]);
  const tracks = parseMoovBox(new Uint8Array(moov));

  eq('track count', tracks.length, 2);
  const v = tracks.find((t) => t.kind === 'video');
  const a = tracks.find((t) => t.kind === 'audio');
  check('has video track', !!v);
  check('has audio track', !!a);
  if (!v || !a) return;

  eq('video trackId', v.trackId, 1);
  eq('audio trackId', a.trackId, 2);
  eq('video codec fourcc', v.codecFourcc, 'avc1');
  eq('audio codec fourcc', a.codecFourcc, 'mp4a');

  // ── descriptions (WebCodecs bare-record format: NO box header) ──
  check('avcC record extracted', !!v.description && v.description.length === AVCC.length);
  if (v.description) {
    eq('avcC configurationVersion', v.description[0], 1);
    check('avcC payload matches source bytes', AVCC.every((b, i) => v.description![i] === b));
    eq('validateDescription(avc1)', validateDescription(v), null);
  }
  check('ASC description extracted', !!a.description && a.description.length === ASC.length);
  if (a.description) check('ASC bytes match', ASC.every((b, i) => a.description![i] === b));

  // ── video sample index ──
  const vi = v.index;
  eq('video sampleCount', vi.sampleCount, N);
  for (let i = 0; i < N; i++) {
    const chunk = Math.floor(i / 4);
    const inChunk = i % 4;
    let expectedOffset = CHUNK_OFFSETS[chunk];
    for (let s = 0; s < inChunk; s++) expectedOffset += SIZES[chunk * 4 + s];
    eq(`video offset[${i}]`, vi.offsets[i], expectedOffset);
    eq(`video size[${i}]`, vi.sizes[i], SIZES[i]);
    eq(`video dts[${i}]`, vi.dtsSec[i], (i * 3000) / TS);
    eq(`video pts[${i}]`, vi.ptsSec[i], (i * 3000 + CTTS[i]) / TS);
    eq(`video duration[${i}]`, vi.durationsSec[i], 3000 / TS);
  }
  eq('keyframe[0]', vi.keyframes[0], 1);
  eq('keyframe[4]', vi.keyframes[4], 1);
  eq('keyframe[8]', vi.keyframes[8], 1);
  eq('keyframe[1] (non-key)', vi.keyframes[1], 0);

  let sortedOk = true;
  for (let i = 1; i < N; i++) {
    if (vi.ptsSec[vi.sortedPtsIdx[i - 1]] > vi.ptsSec[vi.sortedPtsIdx[i]]) sortedOk = false;
  }
  check('sortedPtsIdx is pts-sorted', sortedOk);

  // ── seek helpers vs brute force ──
  for (let t = 0; t <= 12; t += 0.25) {
    let expectDisplay = -1;
    for (let i = 0; i < N; i++) {
      if (vi.ptsSec[i] <= t + 1e-9 && (expectDisplay === -1 || vi.ptsSec[i] >= vi.ptsSec[expectDisplay])) {
        expectDisplay = i;
      }
    }
    eq(`displaySampleAt(${t})`, displaySampleAt(vi, t), expectDisplay);

    let expectKf = -1;
    for (let i = 0; i < N; i++) {
      if (vi.dtsSec[i] <= t + 1e-9 && vi.keyframes[i] === 1) expectKf = i;
    }
    eq(`keyframeAtOrBefore(${t})`, keyframeAtOrBefore(vi, t), expectKf);
  }

  // ── audio track ──
  const ai = a.index;
  eq('audio sampleCount', ai.sampleCount, 6);
  for (let i = 0; i < 6; i++) {
    eq(`audio offset[${i}]`, ai.offsets[i], 20000 + i * 384);
    eq(`audio size[${i}]`, ai.sizes[i], 384);
    eq(`audio pts[${i}]`, ai.ptsSec[i], (i * 1024) / 44100);
  }
  check('audio all keyframes (no stss)', ai.keyframes.every((k) => k === 1));

  // ── error paths ──
  let threw = false;
  try { parseMoovBox(new Uint8Array([1, 2, 3, 4])); } catch (e) { threw = e instanceof Mp4ParseError; }
  check('rejects non-moov input', threw);

  // ── byteOffset regression: moov as a view into a larger buffer ──
  const PAD = 512;
  const padded = new Uint8Array(PAD + moov.length + 64);
  padded.set([0xde, 0xad, 0xbe, 0xef], 0); // canary in the padding
  padded.set(new Uint8Array(moov), PAD);
  const tracks2 = parseMoovBox(padded.subarray(PAD, PAD + moov.length));
  eq('byteOffset stress: track count', tracks2.length, 2);
  const v2 = tracks2.find((t) => t.kind === 'video');
  const a2 = tracks2.find((t) => t.kind === 'audio');
  check('byteOffset stress: avcC exact bytes', !!v2?.description && AVCC.every((b, i) => v2.description![i] === b));
  check('byteOffset stress: ASC exact bytes', !!a2?.description && ASC.every((b, i) => a2.description![i] === b));
}

// ── Part B: real file validation ────────────────────────────────────────────

function testRealFile(path: string): void {
  const buf = readFileSync(path);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  // Minimal top-level walker to locate moov (mirrors demux.worker.ts strategy).
  let moovStart = -1;
  let moovSize = 0;
  let pos = 0;
  while (pos + 8 <= buf.byteLength) {
    let size = dv.getUint32(pos);
    const type = String.fromCharCode(dv.getUint8(pos + 4), dv.getUint8(pos + 5), dv.getUint8(pos + 6), dv.getUint8(pos + 7));
    if (size === 1) size = Number(dv.getBigUint64(pos + 8));
    else if (size === 0) size = buf.byteLength - pos;
    if (size < 8 || pos + size > buf.byteLength) break;
    if (type === 'moov') { moovStart = pos; moovSize = size; break; }
    pos += size;
  }
  check('real file: moov found', moovStart >= 0);
  if (moovStart < 0) return;

  const tracks = parseMoovBox(buf.slice(moovStart, moovStart + moovSize));
  console.log(`real file: ${tracks.length} playable track(s)`);
  for (const t of tracks) {
    console.log(`  track ${t.trackId} ${t.kind} ${t.codecFourcc}: ${t.index.sampleCount} samples, ` +
      `${t.durationSec.toFixed(2)}s, desc=${t.description ? t.description.length + 'B' : 'none'}, ` +
      `keyframes=${t.index.keyframes.reduce((s, k) => s + k, 0)}`);
    check(`real ${t.kind}: sampleCount > 0`, t.index.sampleCount > 0);
    check(`real ${t.kind}: description present`, !!t.description);
    eq(`real ${t.kind}: validateDescription`, validateDescription(t), null);

    let offsetsOk = true;
    for (let i = 1; i < Math.min(t.index.sampleCount, 5000); i++) {
      if (t.index.offsets[i] <= 0) offsetsOk = false;
      if (t.index.offsets[i] + t.index.sizes[i] > buf.byteLength + 1) offsetsOk = false;
    }
    check(`real ${t.kind}: offsets within file bounds`, offsetsOk);

    let maxPts = 0;
    for (let i = 0; i < t.index.sampleCount; i++) maxPts = Math.max(maxPts, t.index.ptsSec[i]);
    check(`real ${t.kind}: last pts ≈ duration`, Math.abs(maxPts - t.durationSec) < 2);

    const mid = t.durationSec / 2;
    const kf = keyframeAtOrBefore(t.index, mid);
    check(`real ${t.kind}: keyframeAtOrBefore(mid) valid`, kf >= 0 && t.index.keyframes[kf] === 1);
    check(`real ${t.kind}: displaySampleAt(75%) valid`, displaySampleAt(t.index, t.durationSec * 0.75) >= 0);
  }

  // Cross-check sample counts with ffprobe when available.
  try {
    const out = execSync(
      `ffprobe -v error -count_packets -show_entries stream=codec_type,nb_read_packets -of csv=p=0 "${path}"`,
      { encoding: 'utf8', timeout: 120000 },
    ).trim();
    for (const line of out.split('\n')) {
      const [ctype, countStr] = line.split(',');
      const count = parseInt(countStr ?? '', 10);
      if (!Number.isFinite(count)) continue;
      const t = tracks.find((tr) => tr.kind === (ctype === 'video' ? 'video' : ctype === 'audio' ? 'audio' : 'other'));
      if (t) eq(`ffprobe nb_packets vs index (${ctype})`, t.index.sampleCount, count);
    }
  } catch {
    console.log('real file: ffprobe cross-check skipped');
  }
}

// ── Run ──────────────────────────────────────────────────────────────────────

testSynthetic();
const realPath = process.argv[2];
if (realPath) testRealFile(realPath);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
