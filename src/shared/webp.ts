/** Read animation timing without decoding pixels; durations are milliseconds in ANMF. */
export function webpAnimation(bytes: Uint8Array): { starts: number[]; duration: number } | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WEBP') throw new Error('Invalid WebP file');
  const starts: number[] = [];
  let duration = 0;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const size = view.getUint32(offset + 4, true);
    if (offset + 8 + size > bytes.length) throw new Error('Truncated WebP file');
    if (tag(offset) === 'ANMF') {
      if (size < 16) throw new Error('Invalid WebP animation frame');
      const p = offset + 8 + 12;
      const ms = bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16);
      starts.push(duration); duration += Math.max(10, ms) / 1000;
    }
    offset += 8 + size + (size % 2);
  }
  return starts.length > 1 ? { starts, duration } : undefined;
}
export interface ImageDecoderLike {
  tracks: { ready: Promise<void> };
  decode(options: { frameIndex: number }): Promise<{ image: VideoFrame }>;
  close(): void;
}
export function imageDecoder(data: Uint8Array): ImageDecoderLike {
  const Constructor = (globalThis as unknown as { ImageDecoder?: new (config: { data: Uint8Array; type: string; preferAnimation: boolean }) => ImageDecoderLike }).ImageDecoder;
  if (!Constructor) throw new Error('Animated WebP requires a browser with ImageDecoder support. Use current Chrome.');
  return new Constructor({ data, type: 'image/webp', preferAnimation: true });
}
export function animationFrame(starts: number[], time: number): number {
  let lo = 0, hi = starts.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (starts[mid] <= time) lo = mid + 1; else hi = mid; }
  return Math.max(0, lo - 1);
}
