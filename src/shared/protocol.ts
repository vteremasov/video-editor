/**
 * Slow-path message protocol between threads (postMessage).
 *
 * Everything realtime (playhead, seek targets, playback state) flows through
 * the SharedArrayBuffer — see shared/sab.ts. postMessage carries only
 * lifecycle commands and results: file handles, indexing results, resize
 * events, errors. Keeping this channel sparse is what protects the Main
 * Thread from queue congestion during rapid scrubbing.
 */

import type { SourceInfo, RenderGraphSnapshot } from './editor-state';

export type { SourceInfo };

// ── Main Thread → Demux & I/O Worker ───────────────────────────────────────
export type ToDemuxMessage =
  /** `file` is a structured-clone reference — zero bytes are copied. */
  | { type: 'open-file'; fileId: string; file: File }
  /** Direct render↔demux data plane (sample byte ranges never touch Main). */
  | { type: 'data-port'; port: MessagePort }
  | { type: 'close'; fileId: string };

// ── Demux & I/O Worker → Main Thread ───────────────────────────────────────
export type FromDemuxMessage =
  | {
      type: 'file-opened';
      fileId: string;
      name: string;
      sizeBytes: number;
      lastModified: number;
    }
  /** Chunked moov parsing progress (0..1). */
  | { type: 'index-progress'; fileId: string; fraction: number }
  /** Keyframe/sample index table is ready. */
  | { type: 'indexed'; fileId: string; info: SourceInfo }
  | { type: 'error'; fileId: string | null; message: string };

// ── Data plane: Render Worker ↔ Demux Worker (direct MessageChannel) ───────

export type DataToDemux =
  | { type: 'read-samples'; reqId: number; sourceId: string; trackIdx: number; first: number; count: number }
  | { type: 'drop-source'; sourceId: string };

/** Per-track index arrays pushed once after indexing — lets the Render Worker
 *  do local binary-search seeking (keyframeAtOrBefore / displaySampleAt) with
 *  zero round-trips during rapid scrubbing. */
export interface TrackIndexData {
  trackIdx: number;
  kind: 'video' | 'audio';
  ptsSec: Float64Array;
  dtsSec: Float64Array;
  keyframes: Uint8Array;
  sortedPtsIdx: Uint32Array;
}

export type DataFromDemux =
  | { type: 'index-data'; sourceId: string; tracks: TrackIndexData[] }
  | {
      type: 'samples-data';
      reqId: number;
      sourceId: string;
      trackIdx: number;
      first: number;
      count: number;
      /** Raw sample bytes [offsetsRel[0] .. offsetsRel[count-1]+sizes[last]). */
      buffer: ArrayBuffer;
      ptsSec: Float64Array;
      dtsSec: Float64Array;
      sizes: Uint32Array;
      /** Byte offset of each sample RELATIVE to `buffer`. */
      offsetsRel: Float64Array;
      keyframes: Uint8Array;
    }
  | { type: 'samples-error'; reqId: number; sourceId: string; message: string };

// ── Main Thread → Render Worker ────────────────────────────────────────────
export type ToRenderMessage =
  /**
   * `canvas` arrives via transferControlToOffscreen() — the Main Thread keeps
   * no rendering capability afterwards (spec §2.1). The SAB is shared by
   * reference, not copied. `dataPort` connects to the Demux Worker directly.
   */
  | {
      type: 'init';
      canvas: OffscreenCanvas;
      sab: SharedArrayBuffer;
      audioSab: SharedArrayBuffer;
      dataPort: MessagePort;
      width: number;
      height: number;
    }
  | { type: 'resize'; width: number; height: number }
  /** Editor state snapshot (tracks/clips/effects) — Phase 4. */
  | { type: 'graph'; graph: RenderGraphSnapshot }
  /** Offline export request (Phase 5). */
  | { type: 'export-start'; handle: unknown; fps: number; width: number; height: number }
  | { type: 'export-cancel' }
  | { type: 'shutdown' };

// ── Render Worker → Main Thread ────────────────────────────────────────────
export type FromRenderMessage =
  | { type: 'ready' }
  | { type: 'error'; message: string }
  /** Phase 5 export progress/completion. */
  | { type: 'export-progress'; fraction: number; stage: string }
  | { type: 'export-done'; bytesWritten: number }
  | { type: 'export-error'; message: string }
  | { type: 'export-cancelled' }
  /** Memory-mode export (e2e): the muxed file bytes, transferred. */
  | { type: 'export-memory'; bytes: ArrayBuffer };
