import { BlobSource, EncodedPacketSink, Input, MP4, QTFF, WEBM } from 'mediabunny';
import type { EncodedPacket } from 'mediabunny';
import type { SourceInfo, SourceTrackInfo } from './source-info';
import type { TrackIndexData } from './protocol';

/** Packet metadata is scanned off-thread; encoded payloads are read on demand. */
export class PacketSource {
  readonly input: Input;
  readonly info: SourceInfo;
  readonly indexes: TrackIndexData[] = [];
  private tracks: Array<{ sink: EncodedPacketSink; packets: EncodedPacket[] }> = [];
  constructor(private file: File, format: 'webm' | 'isobmff') {
    this.input = new Input({ source: new BlobSource(file, { maxCacheSize: 8 * 1024 * 1024 }), formats: format === 'webm' ? [WEBM] : [MP4, QTFF] });
    this.info = { fileId: '', name: file.name, sizeBytes: file.size, durationSec: 0, originalFile: file, tracks: [] };
  }
  async index(progress?: (fraction: number) => void): Promise<void> {
    const tracks = (await this.input.getTracks()).filter((t) => t.isVideoTrack() || t.isAudioTrack());
    if (!tracks.length) throw new Error('Media file contains no video or audio tracks.');
    for (const track of tracks) {
      if (!track.isVideoTrack() && !track.isAudioTrack()) continue;
      const config = await track.getDecoderConfig();
      if (!config) throw new Error('Unsupported media codec. Use H.264/AAC in MP4 or VP8/VP9 with Opus in WebM.');
      const description = config.description;
      const sink = new EncodedPacketSink(track);
      const packets: EncodedPacket[] = [];
      let duration = 0, scannedBytes = 0;
      for await (const packet of sink.packets(undefined, undefined, { metadataOnly: true })) {
        if (!Number.isFinite(packet.timestamp) || !Number.isFinite(packet.duration)) throw new Error('Invalid media timestamps.');
        if (packet.sideData.alphaByteLength) throw new Error('WebM alpha-channel video is not supported. Export an opaque VP9 WebM first.');
        packets.push(packet); duration = Math.max(duration, packet.timestamp + packet.duration);
        scannedBytes += packet.byteLength;
        if (packets.length % 256 === 0) progress?.(Math.min(.95, scannedBytes / Math.max(1, this.file.size)));
      }
      if (!packets.length) continue;
      const trackIdx = this.tracks.length;
      const kind = track.isVideoTrack() ? 'video' : 'audio';
      const info: SourceTrackInfo = {
        trackIdx, kind, codecString: config.codec,
        description: description ? ArrayBuffer.isView(description)
          ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength).slice()
          : new Uint8Array(description).slice() : null,
        width: track.isVideoTrack() ? await track.getSquarePixelWidth() : 0,
        height: track.isVideoTrack() ? await track.getSquarePixelHeight() : 0,
        rotationDeg: track.isVideoTrack() ? await track.getRotation() : 0,
        sampleRate: track.isAudioTrack() ? await track.getSampleRate() : 0,
        channelCount: track.isAudioTrack() ? await track.getNumberOfChannels() : 0,
        durationSec: duration, sampleCount: packets.length,
        keyframeCount: packets.filter((p) => p.type === 'key').length,
        presentationStartSec: Math.max(0, packets.reduce((start, p) => Math.min(start, p.timestamp), Infinity)),
      };
      const ptsSec = Float64Array.from(packets, (p) => p.timestamp);
      const dtsSec = new Float64Array(ptsSec.length);
      // Packet APIs expose PTS and decode order, not container DTS. The suffix minimum
      // is a monotonic scheduling clock: decode all reference packets needed before a
      // target PTS, including future-presented references that precede B-frames.
      let frontier = Infinity;
      for (let i = ptsSec.length - 1; i >= 0; i--) dtsSec[i] = frontier = Math.min(frontier, ptsSec[i]);
      const sortedPtsIdx = Uint32Array.from(packets, (_, i) => i);
      sortedPtsIdx.sort((a, b) => ptsSec[a] - ptsSec[b]);
      this.indexes.push({ trackIdx, kind, ptsSec, dtsSec, sortedPtsIdx, keyframes: Uint8Array.from(packets, (p) => p.type === 'key' ? 1 : 0) });
      this.tracks.push({ sink, packets }); this.info.tracks.push(info);
      this.info.durationSec = Math.max(this.info.durationSec, duration);
    }
    if (!this.tracks.length) throw new Error('Media file contains no playable samples.');
    progress?.(1);
  }
  async readSamples(trackIdx: number, requestedFirst: number, requestedCount: number) {
    const track = this.tracks[trackIdx], index = this.indexes[trackIdx];
    if (!track || !index) throw new Error('Unknown media track');
    const first = Math.max(0, Math.min(requestedFirst, track.packets.length - 1));
    const count = Math.max(0, Math.min(requestedCount, track.packets.length - first));
    const data: Uint8Array[] = [];
    let total = 0;
    let packet = count === 0 ? null : first === 0 ? await track.sink.getFirstPacket() : await track.sink.getNextPacket(track.packets[first - 1]);
    for (let i = 0; i < count; i++) {
      if (!packet || packet.sequenceNumber !== track.packets[first + i].sequenceNumber) throw new Error('Media sample index mismatch');
      if (i > 0 && total + packet.data.byteLength > 24 * 1024 * 1024) break;
      data.push(packet.data); total += packet.data.byteLength;
      if (i + 1 < count) packet = await track.sink.getNextPacket(packet);
    }
    const buffer = new ArrayBuffer(total), bytes = new Uint8Array(buffer);
    const sizes = new Uint32Array(data.length), offsetsRel = new Float64Array(data.length);
    let offset = 0;
    for (let i = 0; i < data.length; i++) { sizes[i] = data[i].length; offsetsRel[i] = offset; bytes.set(data[i], offset); offset += data[i].length; }
    return { first, count: data.length, buffer, sizes, offsetsRel,
      ptsSec: index.ptsSec.slice(first, first + data.length), dtsSec: index.dtsSec.slice(first, first + data.length), keyframes: index.keyframes.slice(first, first + data.length) };
  }
  dispose(): void { this.input.dispose(); }
}
