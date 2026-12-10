/**
 * Demux & I/O Worker (spec §2.2, §4 Phase 2).
 *
 * Thin shell around shared/mp4-index.ts (the streaming header indexer, which
 * lives in a pure module so it is integration-testable in Node) plus the
 * byte-range sample server:
 *
 *   - Requests arrive on a direct MessageChannel from the Render Worker:
 *     { sourceId, trackIdx, firstSample, count }.
 *   - We read exactly the enclosing byte span via file.slice() (LRU-cached,
 *     64MB budget) and answer with the raw buffer + per-sample metadata.
 *   - The Main Thread never sees media bytes — it only receives the small
 *     SourceInfo summary for UI purposes.
 */

import { webpAnimation, imageDecoder } from '../shared/webp';
import { PacketSource } from '../shared/packet-index';
import { FragmentedMp4Error } from '../shared/mp4-parse';
import { indexMp4File } from '../shared/mp4-index';
import type { ParsedTrack } from '../shared/mp4-parse';
import type { SourceInfo } from '../shared/source-info';
import type { ToDemuxMessage, FromDemuxMessage, DataToDemux, DataFromDemux, TrackIndexData } from '../shared/protocol';
import { workerScope as wctx } from '../shared/worker-env';

// ── Tunables (spec §3: ~1–2s lookahead served on demand) ────────────────────
const MAX_SPAN_BYTES = 24 * 1024 * 1024; // largest byte range served per request
const CACHE_BUDGET_BYTES = 64 * 1024 * 1024;

interface IndexedSource {
  info: SourceInfo;
  file: File;
  parsed: ParsedTrack[];
  packetSource?: PacketSource;
}

const sources = new Map<string, IndexedSource>();
let dataPort: MessagePort | null = null;

// ── LRU byte-range cache (speeds up scrubbing near previously-read regions) ─
interface CacheEntry {
  key: string;
  start: number;
  end: number;
  buffer: ArrayBuffer;
}
const rangeCache: CacheEntry[] = []; // most-recently-used LAST
let cacheBytes = 0;

function cacheGet(key: string, start: number, end: number): ArrayBuffer | null {
  for (let i = rangeCache.length - 1; i >= 0; i--) {
    const e = rangeCache[i];
    if (e.key === key && e.start <= start && e.end >= end) {
      rangeCache.splice(i, 1); // MRU bump
      rangeCache.push(e);
      return start === e.start && end === e.end ? e.buffer : e.buffer.slice(start - e.start, end - e.start);
    }
  }
  return null;
}

function cachePut(key: string, start: number, end: number, buffer: ArrayBuffer): void {
  rangeCache.push({ key, start, end, buffer });
  cacheBytes += buffer.byteLength;
  while (cacheBytes > CACHE_BUDGET_BYTES && rangeCache.length > 1) {
    const evicted = rangeCache.shift()!;
    cacheBytes -= evicted.buffer.byteLength;
  }
}

function cachePurgeSource(sourceId: string): void {
  for (let i = rangeCache.length - 1; i >= 0; i--) {
    if (rangeCache[i].key.startsWith(`${sourceId}:`)) {
      cacheBytes -= rangeCache[i].buffer.byteLength;
      rangeCache.splice(i, 1);
    }
  }
}

// ── Message handling ────────────────────────────────────────────────────────

wctx.onmessage = (e: MessageEvent<ToDemuxMessage>): void => {
  const msg = e.data;
  switch (msg.type) {
    case 'open-file': {
      post({ type: 'file-opened', fileId: msg.fileId, name: msg.file.name, sizeBytes: msg.file.size, lastModified: msg.file.lastModified });
      void indexFile(msg.fileId, msg.file);
      break;
    }
    case 'data-port':
      dataPort = msg.port;
      dataPort.onmessage = onDataMessage;
      dataPort.start();
      break;
    case 'close': {
      sources.get(msg.fileId)?.packetSource?.dispose();
      sources.delete(msg.fileId);
      cachePurgeSource(msg.fileId);
      dataPort?.postMessage({ type: 'drop-source', sourceId: msg.fileId } satisfies DataToDemux);
      break;
    }
  }
};

async function validateCodecs(info: SourceInfo): Promise<void> {
  for (const track of info.tracks) {
    let supported = false;
    try {
      const config = track.kind === 'video'
        ? await VideoDecoder.isConfigSupported({ codec: track.codecString, description: track.description ?? undefined })
        : await AudioDecoder.isConfigSupported({ codec: track.codecString, description: track.description ?? undefined, sampleRate: track.sampleRate, numberOfChannels: track.channelCount });
      supported = config.supported === true;
    } catch { /* Invalid and unavailable codecs share an actionable import error. */ }
    if (!supported) throw new Error(`${info.name}: ${track.kind} codec ${track.codecString} is not supported in this browser. Convert to H.264 video with AAC audio in MP4 or MOV.`);
  }
}

async function indexPackets(fileId: string, file: File, format: 'webm' | 'isobmff'): Promise<void> {
  const packetSource = new PacketSource(file, format);
  try {
    await packetSource.index((fraction) => post({ type: 'index-progress', fileId, fraction }));
    packetSource.info.fileId = fileId;
    await validateCodecs(packetSource.info);
    sources.get(fileId)?.packetSource?.dispose();
    sources.set(fileId, { info: packetSource.info, file, parsed: [], packetSource });
    postToRender({ type: 'index-data', sourceId: fileId, tracks: packetSource.indexes });
    post({ type: 'indexed', fileId, info: packetSource.info });
  } catch (error) { packetSource.dispose(); throw error; }
}

async function indexFile(fileId: string, file: File): Promise<void> {
  try {
    if (/\.webp$/i.test(file.name) || file.type === 'image/webp') {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const animation = webpAnimation(bytes);
      if (animation) { const decoder = imageDecoder(bytes); try { await decoder.tracks.ready; const result = await decoder.decode({ frameIndex: 0 }); result.image.close(); } finally { decoder.close(); } }
      const bitmap = await createImageBitmap(file);
      const { width, height } = bitmap;
      bitmap.close();
      const info: SourceInfo = {
        fileId, name: file.name, sizeBytes: file.size, durationSec: animation?.duration ?? 5, imageBlob: file, originalFile: file, animation,
        tracks: [{ trackIdx: 0, kind: 'video', codecString: 'webp', description: null,
          width, height, sampleRate: 0, channelCount: 0, durationSec: animation?.duration ?? 5, sampleCount: 1, keyframeCount: 1 }],
      };
      sources.set(fileId, { info, file, parsed: [] });
      post({ type: 'indexed', fileId, info });
      return;
    }
    if (/\.webm$/i.test(file.name) || /^(video|audio)\/webm$/.test(file.type)) {
      await indexPackets(fileId, file, 'webm');
      return;
    }
    if (!/\.(mp4|mov|m4v|m4a)$/i.test(file.name)) {
      throw new Error('Unsupported file. Import MP4, MOV, WebM, M4A or a WebP image.');
    }
    let indexed: Awaited<ReturnType<typeof indexMp4File>>;
    try {
      indexed = await indexMp4File(file, (fraction) => post({ type: 'index-progress', fileId, fraction }));
    } catch (error) {
      if (!(error instanceof FragmentedMp4Error)) throw error;
      await indexPackets(fileId, file, 'isobmff');
      return;
    }
    const { info, parsed, bytesRead } = indexed;
    info.fileId = fileId;
    info.originalFile = file;
    await validateCodecs(info);
    sources.set(fileId, { info, file, parsed });
    // Log-only: proves the "never load the whole file" property at runtime.
    console.info(`[demux] indexed ${file.name}: read ${(bytesRead / 1024 / 1024).toFixed(1)}MB of ${(file.size / 1024 / 1024).toFixed(1)}MB`);
    post({ type: 'indexed', fileId, info });

    // Push full index tables directly to the Render Worker (data port) so it
    // can seek locally without asking us anything during scrubbing.
    const trackData: TrackIndexData[] = [];
    for (let i = 0; i < parsed.length; i++) {
      const t = parsed[i];
      if (t.kind !== 'video' && t.kind !== 'audio') continue;
      trackData.push({
        trackIdx: i,
        kind: t.kind,
        ptsSec: t.index.ptsSec,
        dtsSec: t.index.dtsSec,
        keyframes: t.index.keyframes,
        sortedPtsIdx: t.index.sortedPtsIdx,
      });
    }
    postToRender({ type: 'index-data', sourceId: fileId, tracks: trackData });
  } catch (err) {
    post({ type: 'error', fileId, message: err instanceof Error ? err.message : String(err) });
  }
}

function onDataMessage(e: MessageEvent<DataToDemux>): void {
  const msg = e.data;
  if (msg.type === 'drop-source') {
    sources.get(msg.sourceId)?.packetSource?.dispose();
    sources.delete(msg.sourceId);
    cachePurgeSource(msg.sourceId);
    return;
  }
  void serveSamples(msg).catch((err: unknown) => {
    postToRender({ type: 'samples-error', reqId: msg.reqId, sourceId: msg.sourceId, message: err instanceof Error ? err.message : String(err) });
  });
}

// ── Sample server ───────────────────────────────────────────────────────────

async function serveSamples(req: Extract<DataToDemux, { type: 'read-samples' }>): Promise<void> {
  const src = sources.get(req.sourceId);
  if (!src) throw new Error(`unknown source ${req.sourceId}`);
  if (src.packetSource) {
    const batch = await src.packetSource.readSamples(req.trackIdx, req.first, req.count);
    postToRender({ type: 'samples-data', reqId: req.reqId, sourceId: req.sourceId, trackIdx: req.trackIdx, ...batch });
    return;
  }
  const track = src.parsed[req.trackIdx];
  if (!track) throw new Error(`unknown trackIdx ${req.trackIdx} for ${req.sourceId}`);

  const idx = track.index;
  if (idx.sampleCount === 0) throw new Error(`track ${req.trackIdx} has no samples`);

  const first = Math.max(0, Math.min(req.first, idx.sampleCount - 1));
  let count = Math.max(0, Math.min(req.count, idx.sampleCount - first));

  // Clamp so the byte span fits MAX_SPAN_BYTES (samples may be non-contiguous
  // across chunks; walk down until the span fits).
  const spanEnd = (): number => idx.offsets[first + count - 1] + idx.sizes[first + count - 1];
  while (count > 1 && spanEnd() - idx.offsets[first] > MAX_SPAN_BYTES) count--;

  if (count === 0) {
    postToRender({
      type: 'samples-data', reqId: req.reqId, sourceId: req.sourceId, trackIdx: req.trackIdx,
      first, count: 0, buffer: new ArrayBuffer(0),
      ptsSec: new Float64Array(0), dtsSec: new Float64Array(0), sizes: new Uint32Array(0),
      offsetsRel: new Float64Array(0), keyframes: new Uint8Array(0),
    });
    return;
  }

  const start = idx.offsets[first];
  const end = spanEnd();
  const cacheKey = `${req.sourceId}:${req.trackIdx}`;

  let buffer = cacheGet(cacheKey, start, end);
  if (!buffer) {
    buffer = await src.file.slice(start, end).arrayBuffer();
    cachePut(cacheKey, start, end, buffer);
  }

  // Per-sample metadata for the requested window (small copies — clone-safe).
  const ptsSec = new Float64Array(count);
  const dtsSec = new Float64Array(count);
  const sizes = new Uint32Array(count);
  const offsetsRel = new Float64Array(count);
  const keyframes = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const s = first + i;
    ptsSec[i] = idx.ptsSec[s];
    dtsSec[i] = idx.dtsSec[s];
    sizes[i] = idx.sizes[s];
    offsetsRel[i] = idx.offsets[s] - start;
    keyframes[i] = idx.keyframes[s];
  }

  postToRender({
    type: 'samples-data', reqId: req.reqId, sourceId: req.sourceId, trackIdx: req.trackIdx,
    first, count, buffer, ptsSec, dtsSec, sizes, offsetsRel, keyframes,
  });
  // NOTE: deliberately NOT transferred — cached buffers must stay attached to
  // the cache for re-seeks. Structured-clone copies run at memcpy speed on
  // the demux thread (never the main thread), which is the right trade-off.
}

function postToRender(msg: DataFromDemux): void {
  if (!dataPort) throw new Error('data port not connected');
  dataPort.postMessage(msg);
}

function post(msg: FromDemuxMessage): void {
  wctx.postMessage(msg);
}
