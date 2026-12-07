/**
 * Node integration test for src/shared/mp4-index.ts (spec §4 Phase 2).
 *
 * Runs the REAL streaming indexer against ffmpeg-generated MP4s using Node's
 * built-in File, with a slice-counting wrapper that proves the "never load the
 * whole file" property: a ~30MB moov-at-end file must index by reading only
 * the header regions (first chunk + tail chunk), never the mdat payload.
 *
 * Usage: node .tmp/test-demux-index.cjs <faststart.mp4> <moov-end.mp4> [big-moov-end.mp4]
 */

import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { indexMp4File } from '../src/shared/mp4-index';
import type { IndexableFile } from '../src/shared/mp4-index';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean): void {
  if (cond) { passed++; } else { failed++; console.error(`FAIL: ${name}`); }
}

function countedFile(path: string): IndexableFile & { bytesRead: number; file: File } {
  const buf = readFileSync(path);
  const file = new File([buf], path.split('/').pop() ?? 'test.mp4');
  const state = { bytesRead: 0 };
  return {
    get name() { return file.name; },
    get size() { return file.size; },
    slice(start: number, end: number) {
      const blob = file.slice(start, end);
      return {
        arrayBuffer: async (): Promise<ArrayBuffer> => {
          const b = await blob.arrayBuffer();
          state.bytesRead += b.byteLength;
          return b;
        },
      };
    },
    get bytesRead() { return state.bytesRead; },
    file,
  };
}

function ffprobeCounts(path: string): { video: number; audio: number } | null {
  try {
    const out = execSync(
      `ffprobe -v error -count_packets -show_entries stream=codec_type,nb_read_packets -of csv=p=0 "${path}"`,
      { encoding: 'utf8', timeout: 120000 },
    ).trim();
    let video = 0;
    let audio = 0;
    for (const line of out.split('\n')) {
      const [ctype, countStr] = line.split(',');
      const n = parseInt(countStr ?? '', 10);
      if (!Number.isFinite(n)) continue;
      if (ctype === 'video') video = n;
      if (ctype === 'audio') audio = n;
    }
    return { video, audio };
  } catch {
    return null;
  }
}

async function testFile(path: string, maxBytesReadFraction: number): Promise<void> {
  console.log(`\n=== ${path} ===`);
  const cf = countedFile(path);
  const sizeMB = cf.file.size / 1024 / 1024;

  const t0 = Date.now();
  const { info, bytesRead } = await indexMp4File(cf);
  const ms = Date.now() - t0;

  console.log(`file=${sizeMB.toFixed(1)}MB read=${(bytesRead / 1024 / 1024).toFixed(2)}MB ` +
    `tracks=${info.tracks.length} duration=${info.durationSec.toFixed(2)}s indexTime=${ms}ms`);

  check('has video track', info.tracks.some((t) => t.kind === 'video'));
  check('has audio track', info.tracks.some((t) => t.kind === 'audio'));

  const v = info.tracks.find((t) => t.kind === 'video');
  const a = info.tracks.find((t) => t.kind === 'audio');
  if (v) {
    check(`video codec string (${v.codecString})`, /^(avc1|avc3|hvc1|hev1|vp08|vp09|av01)\.[0-9A-Za-z.]+$/i.test(v.codecString));
    check('video description present', !!v.description && v.description.length > 8);
    check('video dimensions', v.width > 0 && v.height > 0);
    check('video sampleCount > 0', v.sampleCount > 0);
    check('video has keyframes', v.keyframeCount > 0 && v.keyframeCount <= v.sampleCount);
  }
  if (a) {
    check(`audio codec string (${a.codecString})`, /^mp4a\.\d+/i.test(a.codecString) || /^opus$/i.test(a.codecString));
    // avcC/ASC descriptions are required for H.264/AAC; Opus decodes without one.
    const needsDesc = /^mp4a/i.test(a.codecString);
    check('audio description (when required)', !needsDesc || (!!a.description && a.description.length > 0));
    check('audio sampleRate', a.sampleRate === 44100 || a.sampleRate === 48000);
    check('audio channelCount >= 1', a.channelCount >= 1);
  }

  // The core spec claim: indexing must NOT read the whole file.
  const fraction = bytesRead / cf.file.size;
  check(`bytesRead fraction ${(fraction * 100).toFixed(1)}% <= ${(maxBytesReadFraction * 100).toFixed(0)}%`,
    fraction <= maxBytesReadFraction);

  // Indexing must be fast (no full-file scan): <2s for any size here.
  check(`index time ${ms}ms < 2000ms`, ms < 2000);

  // Cross-check sample counts with ffprobe.
  const probe = ffprobeCounts(path);
  if (probe && v) check('video sampleCount == ffprobe', v.sampleCount === probe.video);
  if (probe && a) check('audio sampleCount == ffprobe', a.sampleCount === probe.audio);

  // Duration sanity vs ffprobe format duration.
  try {
    const dur = parseFloat(execSync(`ffprobe -v error -show_entries format=duration -of csv=p=0 "${path}"`, { encoding: 'utf8' }).trim());
    if (Number.isFinite(dur)) check(`duration ${info.durationSec.toFixed(2)} ≈ ${dur.toFixed(2)}`, Math.abs(info.durationSec - dur) < 1);
  } catch { /* ffprobe optional */ }
}

const args = process.argv.slice(2);
if (args.length === 0) {
  console.log('usage: test-demux-index <file.mp4> [more.mp4 ...]');
  process.exit(1);
}

async function main(): Promise<void> {
  for (const p of args) {
    // Small files fit in one 4MB chunk → allow reading ~the whole file.
    // Large files must exercise the mdat jump → cap at 40% of file size.
    const size = readFileSync(p).length;
    await testFile(p, size > 16 * 1024 * 1024 ? 0.4 : 1.0);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}
void main();
