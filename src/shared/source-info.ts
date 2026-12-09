/**
 * Source metadata produced by the Demux Worker after indexing a file, and
 * consumed by the Main Thread (UI) and Render Worker (decoder configuration).
 * Kept in its own module so protocol.ts / editor-state.ts can share it
 * without import cycles.
 */

export interface SourceTrackInfo {
  /** Index into the demux worker's parsed-track array — stable sample-read handle. */
  rotationDeg?: number;
  presentationStartSec?: number;
  trackIdx: number;
  kind: 'video' | 'audio';
  /** WebCodecs-compatible codec string, e.g. 'avc1.640028', 'mp4a.40.2'. */
  codecString: string;
  /** avcC/hvcC/vpcC/av1C box bytes, or esds AudioSpecificConfig (WebCodecs `description`). */
  description: Uint8Array | null;
  width: number;
  height: number;
  sampleRate: number;
  channelCount: number;
  durationSec: number;
  sampleCount: number;
  keyframeCount: number;
}

export interface SourceInfo {
  /** Still image, decoded only in workers. */
  imageBlob?: Blob;
  originalFile?: File;
  animation?: { starts: number[]; duration: number };
  fileId: string;
  name: string;
  sizeBytes: number;
  /** Max track duration (seconds). */
  durationSec: number;
  tracks: SourceTrackInfo[];
}
