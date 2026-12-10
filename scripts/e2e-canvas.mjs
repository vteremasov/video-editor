import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
const base=process.argv[2]??'http://127.0.0.1:4174/';
const browser=await puppeteer.launch({executablePath:process.env.CHROME_PATH??'/usr/bin/google-chrome-stable',headless:true,args:['--no-sandbox','--enable-unsafe-swiftshader','--autoplay-policy=no-user-gesture-required']});
const wait=ms=>new Promise(r=>setTimeout(r,ms));
try{
 const page=await browser.newPage();await page.setViewport({width:1440,height:960});const errors=[];page.on('pageerror',e=>errors.push(String(e)));page.on('dialog',d=>d.accept());
 await page.goto(`${base}?e2e=1`,{waitUntil:'networkidle0'});await page.waitForFunction(()=>window.__ved);
 async function load(name){await page.evaluate(async name=>{const s=window.__ved.store;s.restore({sources:[],tracks:[],clips:[],outputCrop:{x:0,y:0,w:1,h:1},selectedClipId:null},true);const r=await fetch(`media/${name}`);window.__ved.openMediaFile(new File([await r.blob()],name));},name);await page.waitForFunction(()=>window.__ved.store.clips.length>0);await wait(300);}
 async function clip(){return page.evaluate(()=>window.__ved.store.clips.find(c=>c.kind==='video'));}
 async function drag(x,y,dx,dy){await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x+dx,y+dy,{steps:8});await page.mouse.up();}
 for(const name of ['test-vp8-opus.webm','test-vp9-opus.webm']){
  await load(name);assert.equal(await page.evaluate(()=>window.__ved.store.clips.length),2);
  await page.click('#play-btn');await wait(150);assert.ok(await page.evaluate(()=>window.__ved.ctrl.playhead>.04));await page.click('#play-btn');
  assert.ok(await page.evaluate(()=>new Int32Array(window.__ved.audioSab)[2]>0),'WebM audio samples produced');
  await page.evaluate(()=>window.__ved.ctrl.requestSeek(.2));await wait(200);
  const bytes=await page.evaluate(async()=>Array.from(await window.__ved.exportToMemory()));const path=`.tmp/${name}.mp4`;writeFileSync(path,Buffer.from(bytes));await page.waitForFunction(()=>document.querySelector('#export-detail').textContent==='Export complete.');
  const streams=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_type','-of','json',path],{encoding:'utf8'}));assert.ok(streams.streams.some(s=>s.codec_type==='audio'));assert.ok(streams.streams.some(s=>s.codec_type==='video'));
  const audio=execFileSync('ffmpeg',['-v','error','-i',path,'-vn','-f','s16le','pipe:1']);assert.ok(audio.some(v=>v!==0),'exported WebM audio is not silent');
  console.log('✓',name,'playback, seek, audio production and MP4 export');
 }
 await load('test-orientation.webp');
 const stage=await(await page.$('#stage-wrap')).boundingBox();
 await page.mouse.click(stage.x+stage.width/2,stage.y+stage.height/2);
 assert.equal(await page.evaluate(()=>window.__ved.store.selectedClipId),(await clip()).id);
 assert.equal(await page.$eval('.transform-outline',e=>e.hidden),false);
 await drag(stage.x+stage.width/2,stage.y+stage.height/2,50,30);
 let moved=await clip();assert.ok(moved.x>.08&&moved.y>.08);
 const inspectorX=await page.$eval('input[aria-label="X"]',e=>Number(e.value));assert.ok(Math.abs(inspectorX-moved.x)<.02);
 await page.click('#undo-btn');assert.equal((await clip()).x,0);assert.equal((await clip()).y,0);await page.click('#redo-btn');assert.ok((await clip()).x>.08);
 // Start smaller so all four corner handles are visible, then verify the opposite corner remains anchored.
 await page.evaluate(()=>{const s=window.__ved.store;s.updateClip(s.selectedClipId,{x:0,y:0,scale:.6});});await wait(100);
 const oppositeBefore=await(await page.$('.transform-handle.nw')).boundingBox();
 const handle=await(await page.$('.transform-handle.se')).boundingBox();await drag(handle.x+handle.width/2,handle.y+handle.height/2,45,25);
 assert.ok((await clip()).scale>.65);
 const oppositeAfter=await(await page.$('.transform-handle.nw')).boundingBox();assert.ok(Math.abs(oppositeAfter.x-oppositeBefore.x)<2&&Math.abs(oppositeAfter.y-oppositeBefore.y)<2);
 await page.click('#undo-btn');assert.ok(Math.abs((await clip()).scale-.6)<.001);
 const rotation=await(await page.$('.transform-rotation')).boundingBox();await drag(rotation.x+rotation.width/2,rotation.y+rotation.height/2,80,40);assert.ok(Math.abs((await clip()).rotationDeg)>15);
 await page.click('#undo-btn');assert.equal((await clip()).rotationDeg,0);
 await page.evaluate(()=>window.__ved.store.setOutputCrop({x:.1,y:.1,w:.8,h:.8}));await wait(100);
 const beforeCropMove=await clip();await drag(stage.x+stage.width/2,stage.y+stage.height/2,40,0);assert.ok((await clip()).x>beforeCropMove.x+.04);
 await page.click('.canvas-transform-toolbar button');assert.equal((await clip()).x,0);assert.equal((await clip()).scale,1);
 await page.screenshot({path:'.tmp/canvas-transforms.png'});
 console.log('✓ Canvas selection, move, anchored resize, rotation, crop mapping, inspector sync, reset and grouped undo');
 assert.deepEqual(errors,[]);
}finally{await browser.close();}
