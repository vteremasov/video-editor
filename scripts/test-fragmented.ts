import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PacketSource } from '../src/shared/packet-index';
import { indexMp4File } from '../src/shared/mp4-index';
import { FragmentedMp4Error } from '../src/shared/mp4-parse';
for(const name of ['test-fragmented.mp4','test-fragmented-av.mp4','test-fragmented-bframes.mp4','test-fragmented-audio.m4a','test-fragmented.mov']){
 const file=new File([await readFile(`public/media/${name}`)],name);
 await assert.rejects(indexMp4File(file),FragmentedMp4Error,'fragmented files select the packet importer');
 const source=new PacketSource(file,'isobmff');
 try{
  await source.index();assert.ok(source.info.tracks.length>0);assert.ok(source.info.durationSec>0);
  for(const track of source.info.tracks){
   const index=source.indexes[track.trackIdx];
   assert.ok([...index.ptsSec].every(Number.isFinite));
   assert.ok([...index.dtsSec].every((v,i)=>!i||v>=index.dtsSec[i-1]));
   const all=await source.readSamples(track.trackIdx,0,track.sampleCount);
   for(const at of [track.sampleCount-1,Math.floor(track.sampleCount/2),0]){
    const one=await source.readSamples(track.trackIdx,at,1);
    assert.equal(one.ptsSec[0],all.ptsSec[at]);
    assert.deepEqual(new Uint8Array(one.buffer),new Uint8Array(all.buffer,all.offsetsRel[at],all.sizes[at]));
   }
  }
  console.log(name,source.info.tracks.map(t=>`${t.kind}:${t.sampleCount}`).join(', '),'metadata and out-of-order reads passed');
 }finally{source.dispose();}
}
