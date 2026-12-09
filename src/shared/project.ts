import type { EditorSnapshot } from '../ui/store';

/** Portable project: JSON manifest followed by untouched media blobs. */
export function packProject(snapshot: EditorSnapshot): Blob {
  const files = snapshot.sources.map((s) => {
    if (!s.originalFile) throw new Error(`Missing original media: ${s.name}`);
    return s.originalFile;
  });
  const manifest = JSON.stringify({ version: 1, snapshot: { ...snapshot, sources: snapshot.sources.map((s) => ({
    ...s, originalFile: undefined, imageBlob: undefined,
    tracks: s.tracks.map((t) => ({ ...t, description: t.description ? Array.from(t.description) : null })),
  })) }, files: files.map((f) => ({ name: f.name, size: f.size, type: f.type, lastModified: f.lastModified })) });
  const bytes = new TextEncoder().encode(manifest);
  const header = new Uint8Array(8); header.set([86, 69, 68, 49]);
  new DataView(header.buffer).setUint32(4, bytes.length, true);
  return new Blob([header, bytes, ...files], { type: 'application/octet-stream' });
}
export async function unpackProject(blob: Blob): Promise<EditorSnapshot> {
  const header = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
  if (header.length !== 8 || String.fromCharCode(...header.subarray(0, 4)) !== 'VED1') throw new Error('This is not a VEd project file.');
  const length = new DataView(header.buffer).getUint32(4, true);
  if (length > 32 * 1024 * 1024 || length + 8 > blob.size) throw new Error('Invalid project manifest size.');
  const data = JSON.parse(await blob.slice(8, 8 + length).text());
  if (data.version !== 1 || !Array.isArray(data.files) || !Array.isArray(data.snapshot?.sources) || data.files.length !== data.snapshot.sources.length) throw new Error('Unsupported or damaged project.');
  let offset = 8 + length;
  for (let i = 0; i < data.files.length; i++) {
    const file = data.files[i], source = data.snapshot.sources[i];
    if (!Number.isSafeInteger(file.size) || file.size < 0 || offset + file.size > blob.size || typeof file.name !== 'string') throw new Error('Project media is truncated.');
    const original = new File([blob.slice(offset, offset + file.size)], file.name, { type: file.type, lastModified: file.lastModified });
    source.originalFile = original;
    if (/\.webp$/i.test(file.name) || file.type === 'image/webp') source.imageBlob = original;
    for (const track of source.tracks) if (track.description) track.description = new Uint8Array(track.description);
    offset += file.size;
  }
  if (offset !== blob.size) throw new Error('Unexpected data in project file.');
  validateProject(data.snapshot);
  return data.snapshot;
}
export function validateProject(value: EditorSnapshot): void {
  if (!Array.isArray(value.tracks) || !Array.isArray(value.clips) || !Array.isArray(value.sources)) throw new Error('Invalid project structure.');
  const tracks = new Map(value.tracks.map((t) => [t.id, t]));
  const sources = new Map(value.sources.map((s) => [s.fileId, s]));
  const ids = new Set(value.clips.map((c) => c.id));
  if (ids.size !== value.clips.length || tracks.size !== value.tracks.length || sources.size !== value.sources.length) throw new Error('Duplicate project identifiers.');
  for (const clip of value.clips) {
    const source = sources.get(clip.sourceId), track = tracks.get(clip.trackId);
    if (!source || !track || track.kind !== clip.kind || !source.tracks.some((t) => t.trackIdx === clip.sourceTrackIdx && t.kind === clip.kind)) throw new Error('A clip references missing or incompatible media.');
    const numbers = [clip.timelineStart, clip.inPoint, clip.outPoint, clip.x, clip.y, clip.scale, clip.rotationDeg, clip.opacity, clip.cropL, clip.cropT, clip.cropR, clip.cropB];
    if (!numbers.every(Number.isFinite) || clip.timelineStart < 0 || clip.inPoint < 0 || clip.outPoint <= clip.inPoint || clip.scale <= 0 || !Array.isArray(clip.effects)) throw new Error('Invalid clip settings.');
  }
  const c = value.outputCrop;
  if (!c || ![c.x, c.y, c.w, c.h].every(Number.isFinite) || c.x < 0 || c.y < 0 || c.w <= 0 || c.h <= 0 || c.x + c.w > 1.00001 || c.y + c.h > 1.00001) throw new Error('Invalid output crop.');
}
