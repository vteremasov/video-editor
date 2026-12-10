/**
 * Pure MP4 sample-table parser (spec §4 Phase 2).
 *
 * Responsibilities are split with mp4box.js on purpose:
 *   - mp4box.js  → container validation + Movie/Track metadata (codec strings,
 *                  dimensions, sample rates) — see demux.worker.ts.
 *   - this module → the random-access data mp4box does not expose:
 *      • per-sample index table (offsets/sizes/dts/pts/keyframes) built from
 *        stts + stsc + stsz(stz2) + stco/co64 + stss + ctts
 *      • decoder description boxes (avcC / hvcC / vpcC / av1C / esds→ASC)
 *
 * No DOM/worker APIs are used, so this file is unit-testable in Node
 * (scripts/test-mp4-parse.ts). Offsets use Float64 (exact to 2^53 bytes ≫ any
 * realistic file), so 10GB+ sources are fine.
 *
 * Memory profile for a 2h/30fps file (~216k samples): ≈6MB per track —
 * comfortably inside the <50MB indexing budget (spec §3).
 *
 * IMPORTANT ordering semantics: samples are stored in DECODE order. With
 * B-frames, presentation order differs (ctts), so ptsSec is NOT monotonic in
 * storage order while dtsSec always is. Seek helpers below respect this.
 */

// ── Public types ────────────────────────────────────────────────────────────

export interface SampleIndex {
  sampleCount: number;
  /** Decode timestamp in seconds (monotonic in storage order). */
  dtsSec: Float64Array;
  /** Presentation timestamp in seconds (NOT monotonic in storage order). */
  ptsSec: Float64Array;
  /** Sample duration in seconds (stts delta / timescale). */
  durationsSec: Float64Array;
  /** Absolute byte offset of each sample in the source file. */
  offsets: Float64Array;
  sizes: Uint32Array;
  /** 1 = sync sample (keyframe). Absent stss ⇒ every sample is a keyframe. */
  keyframes: Uint8Array;
  /** Sample indices sorted by presentation time (for display lookups). */
  sortedPtsIdx: Uint32Array;
}

export interface ParsedTrack {
  presentationStartSec?: number;
  rotationDeg?: number;
  trackId: number;
  kind: 'video' | 'audio' | 'other';
  /** Sample-entry fourcc, e.g. 'avc1', 'mp4a', 'vp09'. */
  codecFourcc: string;
  /** avcC/hvcC/vpcC/av1C box bytes, or esds AudioSpecificConfig — feeds WebCodecs `description`. */
  description: Uint8Array | null;
  timescale: number;
  durationSec: number;
  index: SampleIndex;
}

export class Mp4ParseError extends Error {}
/** Signals that the caller should use a fragment-aware packet importer. */
export class FragmentedMp4Error extends Mp4ParseError {}

// ── Low-level helpers ───────────────────────────────────────────────────────

interface BoxRef {
  fourcc: string;
  /** First byte AFTER the 8-byte box header. */
  payloadStart: number;
  /** One past the last byte of the box. */
  payloadEnd: number;
}

function fourcc(dv: DataView, off: number): string {
  return String.fromCharCode(
    dv.getUint8(off), dv.getUint8(off + 1), dv.getUint8(off + 2), dv.getUint8(off + 3),
  );
}

/** Iterate sibling boxes in [start, end). Handles size==1 (largesize) and size==0 (to EOF). */
function* walkBoxes(dv: DataView, start: number, end: number): Generator<BoxRef> {
  let pos = start;
  while (pos + 8 <= end) {
    const type = fourcc(dv, pos + 4);
    let boxSize = dv.getUint32(pos); // size field is the FIRST 4 bytes of a box
    if (boxSize === 1) {
      boxSize = Number(dv.getBigUint64(pos + 8)); // 64-bit largesize
    } else if (boxSize === 0) {
      boxSize = end - pos; // extends to end of containing box/file
    }
    if (boxSize < 8 || pos + boxSize > end) break; // truncated/corrupt — stop
    yield { fourcc: type, payloadStart: pos + 8, payloadEnd: pos + boxSize };
    pos += boxSize;
  }
}

/** Skip the 4-byte version+flags of a FullBox; returns first content byte. */
function fullBody(_dv: DataView, box: BoxRef): number {
  if (box.payloadEnd - box.payloadStart < 4) throw new Mp4ParseError(`FullBox ${box.fourcc} too small`);
  return box.payloadStart + 4;
}

// ── stbl child parsers ──────────────────────────────────────────────────────

interface StsdEntry {
  codecFourcc: string;
  /** Raw bytes of the first recognized config child box (or ASC for esds). */
  description: Uint8Array | null;
}

const VIDEO_ENTRY_FOURCCS = new Set(['avc1', 'avc2', 'avc3', 'avc4', 'hvc1', 'hev1', 'vp08', 'vp09', 'av01']);
const AUDIO_ENTRY_FOURCCS = new Set(['mp4a', 'mp4s', 'ac-3', 'ec-3', 'Opus', 'fLaC', 'alac']);

function parseStsd(dv: DataView, box: BoxRef): StsdEntry | null {
  const body = fullBody(dv, box); // version+flags skipped; entry_count is first content field
  if (body + 4 > box.payloadEnd) return null;
  const entryCount = dv.getUint32(body);
  if (entryCount < 1) return null;

  const pos = body + 4;
  let entrySize = dv.getUint32(pos);
  const entryFourcc = fourcc(dv, pos + 4);
  if (entrySize === 1) entrySize = Number(dv.getBigUint64(pos + 8));
  if (entrySize < 8 || pos + entrySize > box.payloadEnd) return null;
  const entryEnd = pos + entrySize;

  let description: Uint8Array | null = null;
  if (VIDEO_ENTRY_FOURCCS.has(entryFourcc)) {
    description = findConfigChild(dv, pos + 86, entryEnd, ['avcC', 'hvcC', 'vpcC', 'av1C', 'lvcC']);
    // WebCodecs expects the BARE record payload (configurationVersion first),
    // NOT the box-wrapped bytes: passing size+fourcc makes Chrome fail with
    // "Failed to parse avcC" on every platform. Verified empirically against
    // Chromium 158 (isConfigSupported: full-box=false, stripped=true).
    if (description && description.length >= 8) description = description.slice(8);
  } else if (AUDIO_ENTRY_FOURCCS.has(entryFourcc)) {
    // AudioSampleEntry: child boxes (esds/dac3/…) start at entry offset +36.
    const esds = findConfigChild(dv, pos + 36, entryEnd, ['esds']);
    if (esds) description = extractAudioSpecificConfig(esds); // already payload-only
  }
  return { codecFourcc: entryFourcc, description };
}

/** Scan [from, to) for a child box with one of the given fourccs; returns its FULL bytes (header included). */
function findConfigChild(dv: DataView, from: number, to: number, wanted: string[]): Uint8Array | null {
  // dv may be a view into a larger buffer — Uint8Array construction needs ABSOLUTE offsets.
  const base = dv.byteOffset;
  for (const ref of walkBoxes(dv, from, to)) {
    if (wanted.includes(ref.fourcc)) {
      const size = dv.getUint32(ref.payloadStart - 8);
      return new Uint8Array(dv.buffer, base + ref.payloadStart - 8, Math.min(size, to - (ref.payloadStart - 8)));
    }
  }
  // Fallback for encoders that write non-standard padding before config boxes:
  // search for the fourcc signature with a plausible preceding size field.
  for (const w of wanted) {
    for (let i = from; i + 12 <= to; i++) {
      if (fourcc(dv, i) === w) {
        const size = dv.getUint32(i - 4);
        if (size >= 12 && i - 4 + size <= to) return new Uint8Array(dv.buffer, base + i - 4, size);
      }
    }
  }
  return null;
}

/** esds box bytes → AudioSpecificConfig bytes (WebCodecs `description` for mp4a). */
function extractAudioSpecificConfig(esdsBox: Uint8Array): Uint8Array | null {
  // esdsBox includes its own 8-byte header + 4-byte version/flags.
  const view = new DataView(esdsBox.buffer, esdsBox.byteOffset, esdsBox.byteLength);
  let pos = 12;
  const end = esdsBox.byteLength;

  /** MPEG-4 expandable descriptor length: 7 bits per byte, high bit = continue. */
  function readDescHeader(): { tag: number; len: number } | null {
    if (pos >= end) return null;
    const tag = view.getUint8(pos); pos += 1;
    let len = 0;
    for (let i = 0; i < 4 && pos < end; i++) {
      const b = view.getUint8(pos); pos += 1;
      len = (len << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    return { tag, len };
  }

  // Descriptor tree: ES_Desc(0x03) → DecoderConfig(0x04) → SpecificInfo(0x05).
  // Nested descriptors live INSIDE their parent's declared length.
  function findAsc(descEnd: number): Uint8Array | null {
    while (pos < descEnd) {
      const h = readDescHeader();
      if (!h || h.len <= 0 || pos + h.len > descEnd) return null;
      const bodyStart = pos;
      const bodyEnd = pos + h.len;
      if (h.tag === 0x05) return esdsBox.slice(bodyStart, bodyEnd); // the ASC bytes
      if (h.tag === 0x03) {
        // ES_Descriptor fixed part: ES_ID(2) + flags(1), then optional fields
        // selected by flag bits 0x80 / 0x40 / 0x20.
        pos += 3;
        const flags = view.getUint8(bodyStart + 2);
        if (flags & 0x80) pos += 2;                          // dependsOn_ES_ID
        if (flags & 0x40) pos += 1 + view.getUint8(pos);     // URL
        if (flags & 0x20) pos += 2;                          // OCR_ES_ID
      } else if (h.tag === 0x04) {
        // DecoderConfigDescriptor: oti(1)+streamType(1)+bufferSize(3)+maxBr(4)+avgBr(4).
        pos += 13;
      } else {
        pos = bodyEnd; // SL-config & friends — nothing nested we care about
        continue;
      }
      const found = findAsc(bodyEnd);
      if (found) return found;
      pos = bodyEnd;
    }
    return null;
  }

  return findAsc(end);
}

function parseStts(dv: DataView, box: BoxRef): Array<[number, number]> {
  const body = fullBody(dv, box);
  const count = dv.getUint32(body);
  const out: Array<[number, number]> = new Array(count);
  let pos = body + 4;
  for (let i = 0; i < count; i++, pos += 8) {
    out[i] = [dv.getUint32(pos), dv.getUint32(pos + 4)];
  }
  return out;
}

function parseStsc(dv: DataView, box: BoxRef): Array<[number, number]> {
  const body = fullBody(dv, box);
  const count = dv.getUint32(body);
  const out: Array<[number, number]> = new Array(count); // [firstChunk(1-based), samplesPerChunk]
  let pos = body + 4;
  for (let i = 0; i < count; i++, pos += 12) {
    out[i] = [dv.getUint32(pos), dv.getUint32(pos + 4)];
  }
  return out;
}

function parseStsz(dv: DataView, box: BoxRef): Uint32Array | null {
  const body = fullBody(dv, box);
  if (body + 8 > box.payloadEnd) return null;
  const uniform = dv.getUint32(body);
  const count = dv.getUint32(body + 4);
  const sizes = new Uint32Array(count);
  if (uniform !== 0) {
    sizes.fill(uniform);
    return sizes;
  }
  for (let i = 0; i < count; i++) sizes[i] = dv.getUint32(body + 8 + i * 4);
  return sizes;
}

/** stz2 (compact sample sizes): 16-bit uniform size field, variable-width table. */
function parseStz2(dv: DataView, box: BoxRef): Uint32Array | null {
  const body = fullBody(dv, box);
  if (body + 6 > box.payloadEnd) return null;
  const uniform = dv.getUint16(body);
  const count = dv.getUint32(body + 2);
  const sizes = new Uint32Array(count);
  if (uniform !== 0) {
    sizes.fill(uniform);
    return sizes;
  }
  let pos = body + 6;
  let max = 0;
  for (let i = 0; i < count; i++) {
    const v = dv.getUint8(pos + i);
    if (v > max) max = v;
  }
  const width = max <= 0xff ? 1 : max <= 0xffff ? 2 : 4;
  pos = body + 6;
  for (let i = 0; i < count; i++) {
    sizes[i] = width === 1 ? dv.getUint8(pos) : width === 2 ? dv.getUint16(pos) : dv.getUint32(pos);
    pos += width;
  }
  return sizes;
}

function parseStco(dv: DataView, box: BoxRef): Float64Array | null {
  const body = fullBody(dv, box);
  const count = dv.getUint32(body);
  const out = new Float64Array(count);
  for (let i = 0; i < count; i++) out[i] = dv.getUint32(body + 4 + i * 4);
  return out;
}

function parseCo64(dv: DataView, box: BoxRef): Float64Array | null {
  const body = fullBody(dv, box);
  const count = dv.getUint32(body);
  const out = new Float64Array(count);
  for (let i = 0; i < count; i++) out[i] = Number(dv.getBigUint64(body + 4 + i * 8));
  return out;
}

function parseStss(dv: DataView, box: BoxRef): Set<number> | null {
  const body = fullBody(dv, box);
  const count = dv.getUint32(body);
  const set = new Set<number>();
  for (let i = 0; i < count; i++) set.add(dv.getUint32(body + 4 + i * 4)); // 1-based sample numbers
  return set;
}

function parseCtts(dv: DataView, box: BoxRef): Float64Array | null {
  const body = fullBody(dv, box);
  const version = dv.getUint8(box.payloadStart);
  const count = dv.getUint32(body);
  if (body + 4 + count * 8 > box.payloadEnd) throw new Mp4ParseError('Truncated composition offsets');
  let samples = 0;
  for (let i = 0; i < count; i++) samples += dv.getUint32(body + 4 + i * 8);
  if (samples > 10_000_000) throw new Mp4ParseError('Composition offset table is too large');
  const out = new Float64Array(samples); // entry_count counts runs, not samples
  let pos = body + 4;
  let w = 0;
  for (let i = 0; i < count; i++, pos += 8) {
    const n = dv.getUint32(pos);
    const delta = version === 0 ? dv.getUint32(pos + 4) : dv.getInt32(pos + 4); // v1+ signed
    for (let j = 0; j < n && w < out.length; j++, w++) out[w] = delta;
  }
  return out;
}

// ── Track assembly ──────────────────────────────────────────────────────────

function parseTrak(dv: DataView, box: BoxRef, movieTimescale: number): ParsedTrack | null {
  let trackId = 0;
  let rotationDeg = 0;
  let editList: BoxRef | null = null;
  let timescale = 0;
  let mediaDuration = 0;
  let handler = '';
  let stsd: StsdEntry | null = null;
  let stts: Array<[number, number]> | null = null;
  let stsc: Array<[number, number]> | null = null;
  let sizes: Uint32Array | null = null;
  let chunkOffsets: Float64Array | null = null;
  let syncSamples: Set<number> | null = null;
  let ctts: Float64Array | null = null;

  for (const child of walkBoxes(dv, box.payloadStart, box.payloadEnd)) {
    if (child.fourcc === 'tkhd') {
      const body = fullBody(dv, child);
      const version = dv.getUint8(child.payloadStart);
      trackId = dv.getUint32(body + (version === 1 ? 16 : 8));
      const matrix = body + (version === 1 ? 48 : 36);
      if (matrix + 20 <= child.payloadEnd) rotationDeg = Math.round(Math.atan2(dv.getInt32(matrix + 4), dv.getInt32(matrix)) * 180 / Math.PI);
    } else if (child.fourcc === 'edts') {
      editList = [...walkBoxes(dv, child.payloadStart, child.payloadEnd)].find((b) => b.fourcc === 'elst') ?? null;
    } else if (child.fourcc === 'mdia') {
      for (const md of walkBoxes(dv, child.payloadStart, child.payloadEnd)) {
        if (md.fourcc === 'mdhd') {
          const body = fullBody(dv, md);
          const version = dv.getUint8(md.payloadStart);
          timescale = dv.getUint32(body + (version === 1 ? 16 : 8));
          mediaDuration = version === 1 ? Number(dv.getBigUint64(body + 20)) : dv.getUint32(body + 12);
        } else if (md.fourcc === 'hdlr') {
          const body = fullBody(dv, md); // body → pre_defined(4) → handler_type(4)
          handler = fourcc(dv, body + 4);
        } else if (md.fourcc === 'minf') {
          for (const mn of walkBoxes(dv, md.payloadStart, md.payloadEnd)) {
            if (mn.fourcc !== 'stbl') continue;
            for (const st of walkBoxes(dv, mn.payloadStart, mn.payloadEnd)) {
              switch (st.fourcc) {
                case 'stsd': stsd = parseStsd(dv, st); break;
                case 'stts': stts = parseStts(dv, st); break;
                case 'stsc': stsc = parseStsc(dv, st); break;
                case 'stsz': sizes = parseStsz(dv, st); break;
                case 'stz2': sizes = parseStz2(dv, st); break;
                case 'stco': chunkOffsets = parseStco(dv, st); break;
                case 'co64': chunkOffsets = parseCo64(dv, st); break;
                case 'stss': syncSamples = parseStss(dv, st); break;
                case 'ctts': ctts = parseCtts(dv, st); break;
              }
            }
          }
        }
      }
    }
  }

  if (!stsd || !stts || !stsc || !sizes || !chunkOffsets) {
    return null; // incomplete sample table — not playable through our pipeline
  }

  if (ctts && ctts.length !== sizes.length) throw new Mp4ParseError('Composition offsets do not match sample count');
  const index = buildIndex(stts, stsc, sizes, chunkOffsets, syncSamples, ctts, timescale);
  let durationSec = mediaDuration / timescale;
  let presentationStartSec = 0;
  if (editList) {
    if (!movieTimescale) throw new Mp4ParseError('Missing movie timescale for edit list');
    const version = dv.getUint8(editList.payloadStart);
    const body = fullBody(dv, editList), count = dv.getUint32(body);
    let position = body + 4, lead = 0, mediaStart: number | null = null, total = 0;
    for (let i = 0; i < count; i++) {
      const size = version === 1 ? 20 : 12;
      if (position + size > editList.payloadEnd) throw new Mp4ParseError('Truncated edit list');
      const duration = (version === 1 ? Number(dv.getBigUint64(position)) : dv.getUint32(position)) / movieTimescale;
      const time = version === 1 ? Number(dv.getBigInt64(position + 8)) : dv.getInt32(position + 4);
      const rate = dv.getInt32(position + size - 4);
      if (rate !== 65536) throw new Mp4ParseError('MOV speed/dwell edits are unsupported. Flatten the file before importing.');
      if (time === -1 && mediaStart === null) lead += duration;
      else if (time >= 0 && mediaStart === null) mediaStart = time / timescale;
      else throw new Mp4ParseError('MOV multi-segment edits are unsupported. Flatten the file before importing.');
      total += duration; position += size;
    }
    if (mediaStart !== null) {
      const shift = lead - mediaStart;
      for (let i = 0; i < index.sampleCount; i++) { index.ptsSec[i] += shift; index.dtsSec[i] += shift; }
      durationSec = total;
      presentationStartSec = lead;
    }
  }
  const kind: ParsedTrack['kind'] =
    handler === 'vide' ? 'video' : handler === 'soun' ? 'audio' : 'other';
  return {
    trackId,
    kind,
    codecFourcc: stsd.codecFourcc,
    description: stsd.description,
    timescale,
    durationSec,
    rotationDeg,
    presentationStartSec,
    index,
  };
}

function buildIndex(
  stts: Array<[number, number]>,
  stsc: Array<[number, number]>,
  sizes: Uint32Array,
  chunkOffsets: Float64Array,
  syncSamples: Set<number> | null,
  ctts: Float64Array | null,
  timescale: number,
): SampleIndex {
  const sampleCount = sizes.length;

  // ── Per-sample offsets: walk chunks, consuming samples per stsc mapping ──
  const offsets = new Float64Array(sampleCount);
  {
    let scIdx = 0;
    let sampleIdx = 0;
    for (let c = 0; c < chunkOffsets.length && sampleIdx < sampleCount; c++) {
      // stsc entries are ascending by first_chunk (1-based).
      while (scIdx + 1 < stsc.length && stsc[scIdx + 1][0] <= c + 1) scIdx++;
      const samplesPerChunk = stsc[scIdx][1];
      let pos = chunkOffsets[c];
      for (let s = 0; s < samplesPerChunk && sampleIdx < sampleCount; s++, sampleIdx++) {
        offsets[sampleIdx] = pos;
        pos += sizes[sampleIdx];
      }
    }
    // Corrupt/short stsc: continue contiguously after the last known sample.
    while (sampleIdx < sampleCount) {
      offsets[sampleIdx] = sampleIdx > 0 ? offsets[sampleIdx - 1] + sizes[sampleIdx - 1] : 0;
      sampleIdx++;
    }
  }

  // ── Timestamps: one pass over stts expands dts/pts/duration per sample ───
  const dtsSec = new Float64Array(sampleCount);
  const ptsSec = new Float64Array(sampleCount);
  const durationsSec = new Float64Array(sampleCount);
  {
    let w = 0;
    let acc = 0; // decode timestamp accumulator, timescale units
    for (const [count, delta] of stts) {
      for (let j = 0; j < count && w < sampleCount; j++, w++) {
        dtsSec[w] = acc / timescale;
        ptsSec[w] = (acc + (ctts ? ctts[w] : 0)) / timescale;
        durationsSec[w] = delta / timescale;
        acc += delta;
      }
    }
  }

  // ── Keyframe flags ────────────────────────────────────────────────────────
  const keyframes = new Uint8Array(sampleCount);
  if (syncSamples === null) {
    keyframes.fill(1); // no stss ⇒ every sample is a sync sample
  } else {
    for (const n of syncSamples) {
      if (n >= 1 && n <= sampleCount) keyframes[n - 1] = 1;
    }
  }

  // ── Presentation-order lookup table ───────────────────────────────────────
  const sortedPtsIdx = new Uint32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) sortedPtsIdx[i] = i;
  sortedPtsIdx.sort((a, b) => ptsSec[a] - ptsSec[b]);

  return { sampleCount, dtsSec, ptsSec, durationsSec, offsets, sizes, keyframes, sortedPtsIdx };
}

// ── Entry point ─────────────────────────────────────────────────────────────

/**
 * Validate extracted decoder descriptions (WebCodecs bare-record format).
 * Returns a precise error message, or null when the record looks sane. Catches
 * malformed extractions at index time instead of as cryptic decoder errors.
 */
export function validateDescription(t: ParsedTrack): string | null {
  const d = t.description;
  switch (t.codecFourcc) {
    case 'avc1': case 'avc2': case 'avc3': case 'avc4': {
      if (!d || d.length < 8) return 'missing avcC record';
      if (d[0] !== 1) return `avcC configurationVersion=${d[0]} (expected 1)`;
      if ((d[4] & 3) !== 3) return 'avcC NAL length size != 4 bytes';
      const numSps = d[5] & 31;
      if (numSps < 1) return 'avcC contains no SPS';
      let p = 6;
      for (let i = 0; i < numSps; i++) {
        if (p + 2 > d.length) return 'avcC truncated in SPS list';
        const len = (d[p] << 8) | d[p + 1];
        p += 2 + len;
      }
      if (p >= d.length) return 'avcC truncated after SPS list';
      const numPps = d[p];
      p += 1;
      for (let i = 0; i < numPps; i++) {
        if (p + 2 > d.length) return 'avcC truncated in PPS list';
        const len = (d[p] << 8) | d[p + 1];
        p += 2 + len;
      }
      return null;
    }
    case 'hvc1': case 'hev1':
      if (!d || d.length < 23) return 'missing/truncated hvcC record';
      return null;
    case 'vp08': case 'vp09':
      if (!d || d.length < 7) return 'missing/truncated vpcC record';
      return null;
    case 'av01':
      if (!d || d.length < 4) return 'missing/truncated av1C record';
      return null;
    default: {
      // AAC needs an AudioSpecificConfig; Opus/PCM decoders run without one.
      if (/^mp4a/i.test(t.codecFourcc) && (!d || d.length === 0)) {
        return 'no AudioSpecificConfig extracted from esds';
      }
      return null;
    }
  }
}

/**
 * Parse a complete `moov` box (bytes INCLUDE the 8-byte box header).
 * Returns one ParsedTrack per `trak` with a usable sample table.
 */
export function parseMoovBox(moovBytes: Uint8Array): ParsedTrack[] {
  const dv = new DataView(moovBytes.buffer, moovBytes.byteOffset, moovBytes.byteLength);
  if (moovBytes.byteLength < 16 || fourcc(dv, 4) !== 'moov') {
    throw new Mp4ParseError('parseMoovBox: not a moov box');
  }
  const children = [...walkBoxes(dv, 8, moovBytes.byteLength)];
  if (children.some((b) => b.fourcc === 'mvex')) throw new FragmentedMp4Error('Fragmented MP4/MOV requires packet indexing.');
  const mvhd = children.find((b) => b.fourcc === 'mvhd');
  const movieTimescale = mvhd ? dv.getUint32(fullBody(dv, mvhd) + (dv.getUint8(mvhd.payloadStart) === 1 ? 16 : 8)) : 0;
  const tracks: ParsedTrack[] = [];
  for (const child of walkBoxes(dv, 8, moovBytes.byteLength)) {
    if (child.fourcc === 'trak') {
      const t = parseTrak(dv, child, movieTimescale);
      if (t) tracks.push(t);
    }
  }
  if (tracks.length === 0) throw new Mp4ParseError('parseMoovBox: no playable traks found');
  return tracks;
}

// ── Seek helpers ────────────────────────────────────────────────────────────

/**
 * Structural view of an index table — satisfied by both SampleIndex (parser)
 * and TrackIndexData (data-plane push), so seek helpers work on either side.
 */
export interface SampleOrderView {
  dtsSec: Float64Array;
  ptsSec: Float64Array;
  keyframes: Uint8Array;
  sortedPtsIdx: Uint32Array;
}

/** Minimal view for decode-start seeks (no presentation-order table needed). */
export interface DtsKeyframeView {
  dtsSec: Float64Array;
  keyframes: Uint8Array;
}

/**
 * Nearest keyframe to start decoding from for a seek to `targetSec`:
 * the last sample with keyframe=1 AND dts <= target (dts is monotonic in
 * storage order, so binary search is valid). Returns -1 when no keyframe
 * qualifies — callers should then start from sample 0.
 */
export function keyframeAtOrBefore(index: DtsKeyframeView, targetSec: number): number {
  const n = index.keyframes.length;
  if (n === 0) return -1;
  let lo = 0;
  let hi = n - 1;
  let last = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (index.dtsSec[mid] <= targetSec + 1e-9) {
      last = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (last < 0) return -1;
  for (let i = last; i >= 0; i--) {
    if (index.keyframes[i] === 1) return i;
  }
  return -1;
}

/**
 * The sample that should be VISIBLE at `targetSec`: the one with the largest
 * pts <= target. Uses the presentation-order table (pts is not monotonic in
 * storage order when B-frames exist). Returns -1 if nothing qualifies yet.
 */
export function displaySampleAt(index: SampleOrderView, targetSec: number): number {
  const order = index.sortedPtsIdx;
  let lo = 0;
  let hi = order.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (index.ptsSec[order[mid]] <= targetSec + 1e-9) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best < 0 ? -1 : order[best];
}
