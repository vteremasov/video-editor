import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { WebmSource } from '../src/shared/webm-index';
for (const name of ['test-vp9-opus.webm', 'test-vp8-opus.webm']) {
 const source = new WebmSource(new File([await readFile(`public/media/${name}`)],name));
 try {
  await source.index();assert.equal(source.info.tracks.length,2);
  assert.ok(Math.abs(source.info.durationSec-.4)<.05);
  for(const info of source.info.tracks){
   assert.ok(info.sampleCount>0);const all=await source.readSamples(info.trackIdx,0,info.sampleCount);
   const last=await source.readSamples(info.trackIdx,info.sampleCount-1,1);
   assert.equal(last.ptsSec[0],all.ptsSec[info.sampleCount-1]);
   assert.deepEqual(new Uint8Array(last.buffer),new Uint8Array(all.buffer,all.offsetsRel[info.sampleCount-1],all.sizes[info.sampleCount-1]));
  }
  console.log(name, source.info.tracks.map(t=>t.codecString), 'metadata and random sample reads passed');
 } finally {source.dispose();}
}
