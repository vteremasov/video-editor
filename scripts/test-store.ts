import assert from 'node:assert/strict';
import { EditorStore } from '../src/ui/store';
import type { SourceInfo } from '../src/shared/source-info';
function source(fileId: string): SourceInfo {
  return { fileId, name: fileId, sizeBytes: 1, durationSec: 10, tracks: [{
    trackIdx: 0, kind: 'video', codecString: 'avc1', description: null,
    width: 320, height: 180, sampleRate: 0, channelCount: 0,
    durationSec: 10, sampleCount: 10, keyframeCount: 1,
  }] };
}
const store = new EditorStore();
store.addSource(source('a')); store.addSource(source('b'));
const empty = store.addTrack('audio');
const b = store.clips.find((c) => c.sourceId === 'b')!;
store.select(store.clips[0].id); store.removeSource('a');
assert.equal(store.selectedClipId, null);
assert.ok(store.trackById(b.trackId), 'unrelated populated track survives source removal');
assert.ok(store.trackById(empty.id), 'unrelated empty track survives source removal');
assert.equal(store.tracks.length, 2);
store.updateClip(b.id, { inPoint: 4, timelineStart: 1 });
const end = store.clipEndSec(b);
store.trimClipLeft(b.id, 0);
assert.equal(b.timelineStart, 0);
assert.equal(b.inPoint, 3);
assert.equal(store.clipEndSec(b), end, 'left trim preserves right edge at timeline origin');
const still = source('still'); still.imageBlob = new Blob(); store.addSource(still);
const image = store.clips.find((c) => c.sourceId === 'still')!;
store.trimClipRight(image.id, 30);
assert.equal(image.outPoint, 30, 'still images can be extended');
console.log('Store regressions passed');

const linked = new EditorStore();
const av = source('av'); av.tracks.push({ ...av.tracks[0], trackIdx: 1, kind: 'audio' });
linked.addSource(av);
const video = linked.clips[0].id, audio = linked.clips[1].id;
linked.moveClip(video, 2);
assert.equal(linked.clipById(audio)!.timelineStart, 2);
linked.trimClipLeft(video, 1);
assert.equal(linked.clipById(audio)!.inPoint, 1);
linked.undo(); assert.equal(linked.clipById(audio)!.inPoint, 0);
linked.redo(); assert.equal(linked.clipById(audio)!.inPoint, 1);
linked.beginEdit(); linked.updateClip(video, { opacity: .8 }); linked.updateClip(video, { opacity: .4 }); linked.endEdit();
linked.undo(); assert.equal(linked.clipById(video)!.opacity, 1, 'slider drag is one undo step');
linked.redo(); assert.equal(linked.clipById(video)!.opacity, .4);
linked.splitClipAt(video, 5);
assert.equal(linked.clips.length, 4);
assert.equal(linked.clips[2].linkId, linked.clips[3].linkId);
assert.notEqual(linked.clips[0].linkId, linked.clips[2].linkId);
linked.deleteClip(video); assert.equal(linked.clips.length, 2);
linked.undo(); assert.equal(linked.clips.length, 4);
linked.unlinkClip(video); linked.moveClip(video, 0);
assert.equal(linked.clipById(audio)!.timelineStart, 3, 'unlinked audio stays put');
linked.addSource(source('second'));
assert.equal(linked.clips.at(-1)!.timelineStart, 12, 'imports append after existing sequence');
linked.undo(); linked.addTrack('video'); assert.equal(linked.canRedo, false, 'new edits clear redo');
linked.duplicateClip(video); assert.ok(linked.clips.filter(c => c.sourceId === 'av').length > 4);
console.log('Linked edits, grouped undo/redo, append, unlink and duplicate passed');
