/**
 * Streaming MP4 header indexer (spec §2.2 / §4 Phase 2).
 *
 * Extracted from the demux worker so it can run against real files in Node
 * tests (scripts/test-demux-index.ts) — it only needs a File-like object with
 * slice()/size/name, which Node's built-in File provides.
 *
 * Strategy:
 *   1. Read 4MB regions from offset 0; walk top-level boxes ourselves.
 *   2. Large skippable boxes (mdat/free/wide/…) are JUMPED over — their bytes
 *      are never read, so a 10GB file costs only a few MB of I/O to index.
 *   3. moov is located wherever it lives (faststart head OR file tail) and
 *      handed to shared/mp4-parse.ts for the per-sample index tables.
 *   4. mp4box.js runs alongside for container validation + WebCodecs codec
 *      strings / dimensions / sample rates. Feeding rules (verified against
 *      mp4box.js source):
 *        - the FIRST appended buffer must have fileStart === 0;
 *        - every region we read is fed wholesale; when mp4box parks on the
 *          incomplete mdat, our post-mdat region lets its internal seek
 *          resume parsing into moov → onReady fires;
 *        - overlapping feeds are de-duplicated by MultiBufferStream.
 */

import { createFile, MP4BoxBuffer } from 'mp4box';
import type { Movie } from 'mp4box';
import { parseMoovBox, validateDescription, FragmentedMp4Error } from './mp4-parse';
import type { ParsedTrack } from './mp4-parse';
import type { SourceInfo, SourceTrackInfo } from './source-info';

const HEADER_CHUNK = 4 * 1024 * 1024;
const MAX_MOOV_BYTES = 64 * 1024 * 1024;

/** Minimal File surface the indexer needs (Node File / browser File both fit). */
export interface IndexableFile {
  readonly name: string;
  readonly size: number;
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

export interface IndexResult {
  info: SourceInfo;
  parsed: ParsedTrack[];
  /** Total bytes actually read from the file during indexing. */
  bytesRead: number;
}

interface BoxHit {
  fourcc: string;
  absStart: number;
  size: number;
}

/** Walk top-level boxes inside one read region [pos, end). Reads are LOCAL to buf. */
function* walkRegion(buf: ArrayBuffer, pos: number, fileSize: number): Generator<BoxHit> {
  const dv = new DataView(buf);
  let local = 0;
  while (local + 8 <= buf.byteLength) {
    const abs = pos + local;
    let size = dv.getUint32(local);
    const fourcc = String.fromCharCode(dv.getUint8(local + 4), dv.getUint8(local + 5), dv.getUint8(local + 6), dv.getUint8(local + 7));
    if (size === 1) {
      size = Number(dv.getBigUint64(local + 8));
    } else if (size === 0) {
      size = fileSize - abs;
    }
    if (size < 8 || abs + size > fileSize) return; // corrupt/truncated tail
    yield { fourcc, absStart: abs, size };
    local += size;
  }
}

export async function indexMp4File(
  file: IndexableFile,
  onProgress?: (fraction: number) => void,
): Promise<IndexResult> {
  const fileSize = file.size;

  // Counting wrapper proves we never read the whole file.
  let bytesRead = 0;
  const readSlice = async (start: number, end: number): Promise<ArrayBuffer> => {
    const buf = await file.slice(start, end).arrayBuffer();
    bytesRead += buf.byteLength;
    return buf;
  };

  const mp4 = createFile();
  let resolveReady!: (m: Movie) => void;
  const readyPromise = new Promise<Movie>((res) => { resolveReady = res; });
  mp4.onReady = (info: Movie): void => { resolveReady(info); };
  // mp4box errors are non-fatal here: our own parser is the source of truth
  // for the index; mp4box supplies codec strings/metadata when it can.

  const feed = (buf: ArrayBufferLike, fileStart: number): void => {
    try {
      mp4.appendBuffer(MP4BoxBuffer.fromArrayBuffer(buf, fileStart));
    } catch {
      // ignore — metadata fallback below covers missing codec strings
    }
  };

  let pos = 0;
  let jumps = 0;
  let moovBytes: ArrayBuffer | null = null;
  let moovStart = -1;

  outer:
  while (pos < fileSize && jumps < 32) {
    const end = Math.min(pos + HEADER_CHUNK, fileSize);
    const buf = await readSlice(pos, end);
    feed(buf, pos);
    onProgress?.(Math.min(0.9, pos / Math.max(fileSize, 1)));

    for (const hit of walkRegion(buf, pos, fileSize)) {
      if (hit.fourcc === 'moof') {
        throw new FragmentedMp4Error('Fragmented MP4/MOV requires packet indexing.');
      }
      if (hit.fourcc === 'moov') {
        if (hit.absStart + hit.size > end) {
          // moov straddles the region boundary: read it fully, separately.
          if (hit.size > MAX_MOOV_BYTES) throw new Error(`moov too large (${hit.size} bytes)`);
          moovBytes = await readSlice(hit.absStart, hit.absStart + hit.size);
          feed(moovBytes, hit.absStart); // overlaps region tail; insertBuffer trims it
          moovStart = hit.absStart;
        } else {
          // Fully contained: zero-copy view into the region we already read.
          const off = hit.absStart - pos;
          moovBytes = buf.slice(off, off + hit.size);
          moovStart = hit.absStart;
        }
        break outer;
      }
      // Any large non-moov box (mdat payload, free padding, unknown containers):
      // jump over it — its bytes are never read. mp4box parks on the
      // incomplete mdat until our post-mdat region arrives, then resumes
      // parsing into moov. The size cap guarantees loop termination.
      if (hit.size > HEADER_CHUNK && hit.absStart + hit.size <= fileSize) {
        pos = hit.absStart + hit.size;
        jumps++;
        continue outer;
      }
    }

    pos = end;
  }

  if (!moovBytes || moovStart < 0) {
    throw new Error('moov atom not found — is this a progressive MP4?');
  }

  const movie = await withTimeout(readyPromise, 5000, 'mp4box onReady timeout').catch(() => null);

  // ── Build SourceInfo: our index tables + mp4box metadata ──
  const parsed = parseMoovBox(new Uint8Array(moovBytes));
  for (const t of parsed) {
    if (t.kind === 'video' || t.kind === 'audio') {
      const verr = validateDescription(t);
      if (verr) throw new Error(`track ${t.trackId} (${t.codecFourcc}): ${verr}`);
    }
  }
  const tracks: SourceTrackInfo[] = [];
  let durationSec = 0;

  for (let i = 0; i < parsed.length; i++) {
    const t = parsed[i];
    if (t.kind !== 'video' && t.kind !== 'audio') continue;
    const mp4Track = movie?.tracks.find((mt) => mt.id === t.trackId);

    let codecString = normalizeCodecString(mp4Track?.codec ?? '');
    if (!codecString && t.codecFourcc === 'avc1' && t.description && t.description.length >= 8) {
      // Fallback: avcC bytes 1..3 ARE the profile/compat/level of the codec string.
      const d = t.description;
      codecString = `avc1.${hex2(d[1]).toUpperCase()}${hex2(d[2]).toUpperCase()}${hex2(d[3]).toUpperCase()}`;
    }
    if (!codecString) {
      throw new Error(`no codec string for track ${t.trackId} (${t.codecFourcc})`);
    }

    let keyframeCount = 0;
    for (let k = 0; k < t.index.keyframes.length; k++) keyframeCount += t.index.keyframes[k];

    tracks.push({
      trackIdx: i,
      rotationDeg: t.rotationDeg,
      presentationStartSec: t.presentationStartSec,
      kind: t.kind,
      codecString,
      description: t.description,
      width: t.kind === 'video' ? (mp4Track?.video?.width ?? 0) : 0,
      height: t.kind === 'video' ? (mp4Track?.video?.height ?? 0) : 0,
      sampleRate: t.kind === 'audio' ? (mp4Track?.audio?.sample_rate ?? 0) : 0,
      channelCount: t.kind === 'audio' ? (mp4Track?.audio?.channel_count ?? 0) : 0,
      durationSec: t.durationSec,
      sampleCount: t.index.sampleCount,
      keyframeCount,
    });
    durationSec = Math.max(durationSec, t.durationSec);
  }

  if (tracks.length === 0) throw new Error('no video/audio tracks found in moov');

  const info: SourceInfo = {
    fileId: '', // assigned by the caller (demux worker)
    name: file.name,
    sizeBytes: fileSize,
    durationSec,
    tracks,
  };
  onProgress?.(1);
  return { info, parsed, bytesRead };
}

function hex2(v: number): string {
  return v.toString(16).padStart(2, '0');
}

/**
 * mp4box reports some codecs with fourcc casing ('Opus'); WebCodecs expects
 * its registered spellings ('opus'), and avc1 profile/level hex is canonical
 * uppercase. Normalize once here so decoders never see a mismatch.
 */
function normalizeCodecString(s: string): string {
  if (/^opus$/i.test(s)) return 'opus';
  if (/^avc1\./i.test(s)) return `avc1.${s.slice(5).toUpperCase()}`;
  return s;
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(label)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}
