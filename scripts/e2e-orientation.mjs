import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const base=process.argv[2]??'http://127.0.0.1:4174/';
const browser=await puppeteer.launch({executablePath:process.env.CHROME_PATH??'/usr/bin/google-chrome-stable',headless:true,args:['--no-sandbox','--enable-unsafe-swiftshader']});
const wait=ms=>new Promise(r=>setTimeout(r,ms));
function colors(bytes){return Array.from({length:4},(_,i)=>Array.from(bytes.subarray(i*3,i*3+3)));}
function assertColors(actual,expected,label){
 assert.equal(actual.length,4);
 for(let i=0;i<4;i++){
  const brightness=Math.max(...actual[i].slice(0,3)), target=Math.max(...expected[i]);
  assert.ok(brightness>40&&actual[i].slice(0,3).every((v,c)=>Math.abs(v/brightness-expected[i][c]/target)<.3),`${label}, quadrant ${i}: ${actual[i]}, expected hue ${expected[i]}`);
 }
}
const reference=name=>colors(execFileSync('ffmpeg',['-v','error','-i',`public/media/${name}`,'-frames:v','1','-vf','format=rgb24,scale=2:2:flags=neighbor','-f','rawvideo','-pix_fmt','rgb24','pipe:1']));
try{
 const page=await browser.newPage();await page.setViewport({width:1440,height:960});page.on('dialog',d=>d.accept());
 const errors=[];page.on('pageerror',e=>errors.push(String(e)));
 await page.goto(`${base}?e2e=1`,{waitUntil:'networkidle0'});await page.waitForFunction(()=>window.__ved);
 async function load(name){await page.evaluate(async name=>{const s=window.__ved.store;s.restore({sources:[],tracks:[],clips:[],outputCrop:{x:0,y:0,w:1,h:1},selectedClipId:null},true);const r=await fetch(`media/${name}`);window.__ved.openMediaFile(new File([await r.blob()],name));},name);await page.waitForFunction(()=>window.__ved.store.clips.length>0);await page.evaluate(()=>window.__ved.ctrl.requestSeek(.1));await wait(600);}
 async function verify(label,expected,{preview=true}={}){
  if(preview){const box=await(await page.$('#stage-wrap')).boundingBox();const shot=await page.screenshot({clip:box,encoding:'base64'});const pixels=await page.evaluate(async data=>{const bitmap=await createImageBitmap(await(await fetch(`data:image/png;base64,${data}`)).blob());const canvas=new OffscreenCanvas(bitmap.width,bitmap.height);const ctx=canvas.getContext('2d');ctx.drawImage(bitmap,0,0);return [[.25,.25],[.75,.25],[.25,.75],[.75,.75]].map(([x,y])=>Array.from(ctx.getImageData(Math.floor(x*bitmap.width),Math.floor(y*bitmap.height),1,1).data));},shot);assertColors(pixels,expected,`${label} preview`);}
  const bytes=await page.evaluate(async()=>Array.from(await window.__ved.exportToMemory()));writeFileSync('.tmp/orientation-export.mp4',Buffer.from(bytes));await page.waitForFunction(()=>document.querySelector('#export-detail').textContent==='Export complete.');
  const output=colors(execFileSync('ffmpeg',['-v','error','-i','.tmp/orientation-export.mp4','-frames:v','1','-vf','format=rgb24,scale=2:2:flags=neighbor','-f','rawvideo','-pix_fmt','rgb24','pipe:1']));assertColors(output,expected,`${label} export`);console.log('✓',label);
 }
 for(const name of ['test-orientation.mp4','test-orientation.webp','test-orientation-animated.webp']){
  await load(name);const expected=reference(name);await verify(`${name} unmodified`,expected);
  for(const effects of [['grading'],['vignette'],['blur'],['grading','vignette','blur']]){
   await page.evaluate(effects=>{const s=window.__ved.store,c=s.clips[0];s.updateClip(c.id,{effects:[]});for(const id of effects)s.setEffectEnabled(c.id,id,true);},effects);await wait(150);await verify(`${name} ${effects.join('+')}`,expected);
  }
  await page.evaluate(()=>{const s=window.__ved.store;s.updateClip(s.clips[0].id,{effects:[]});s.setOutputCrop({x:0,y:0,w:1,h:.5});});await wait(150);await verify(`${name} output top crop`,[expected[0],expected[1],expected[0],expected[1]]);
  await page.evaluate(()=>{const s=window.__ved.store;s.setOutputCrop({x:0,y:0,w:1,h:1});s.updateClip(s.clips[0].id,{cropT:.5});});await wait(150);await verify(`${name} clip top crop`,[expected[2],expected[3],expected[2],expected[3]]);
 }
 for(const name of ['test-vp9-opus.webm','test-vp8-opus.webm']) {await load(name);await verify(name,reference(name));}
 await load('test-orientation-rotated.mov');await verify('MOV rotation metadata',reference('test-orientation-rotated.mov'),{preview:false});
 assert.deepEqual(errors,[]);
}finally{await browser.close();}
