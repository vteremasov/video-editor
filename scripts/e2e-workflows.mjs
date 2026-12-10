import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';
import { writeFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const base = process.argv[2] ?? 'http://127.0.0.1:4174/';
const browser = await puppeteer.launch({executablePath: '/usr/bin/google-chrome-stable', headless: true, protocolTimeout: 120000, args: ['--no-sandbox','--enable-unsafe-swiftshader','--autoplay-policy=no-user-gesture-required']});
const wait = ms => new Promise(r => setTimeout(r, ms));
mkdirSync('.tmp/downloads', {recursive:true});
const download = `${process.cwd()}/.tmp/downloads/project.ved`; rmSync(download,{force:true});
try {
 const page = await browser.newPage(); await page.setViewport({width:1440,height:960});
 page.on('dialog', d=>d.accept()); const errors=[]; page.on('pageerror', e=>errors.push(String(e)));
 page.on('console', m=> {if(m.type()==='error') console.log('browser:',m.text());});
 const cdp=await page.createCDPSession(); await cdp.send('Page.setDownloadBehavior',{behavior:'allow',downloadPath:`${process.cwd()}/.tmp/downloads`});
 async function boot() { await page.goto(`${base}?e2e=1`,{waitUntil:'networkidle0'}); await page.waitForFunction(()=>window.__ved); }
 async function clean() { await page.evaluate(()=>window.__ved.store.restore({sources:[],tracks:[],clips:[],outputCrop:{x:0,y:0,w:1,h:1},selectedClipId:null},true)); }
 async function load(name) { const before=await page.evaluate(()=>window.__ved.store.clips.length); await page.evaluate(async name=>{const r=await fetch(`media/${name}`);window.__ved.openMediaFile(new File([await r.blob()],name));},name); await page.waitForFunction(n=>window.__ved.store.clips.length>n,{},before); await wait(300); }
 async function saveExport(path,options) {const bytes=await page.evaluate(async o=>Array.from(await window.__ved.exportToMemory(o)),options);writeFileSync(path,Buffer.from(bytes));return execFileSync('ffprobe',['-v','error','-show_entries','stream=width,height,r_frame_rate','-of','json',path],{encoding:'utf8'});}
 await boot();
 // Actual drop path must retain order and append, not layer files.
 await page.evaluate(async()=>{const transfer=new DataTransfer();for(const name of ['test-quicktime.mov','test-still.webp']){const r=await fetch(`media/${name}`);transfer.items.add(new File([await r.blob()],name));}window.dispatchEvent(new DragEvent('drop',{dataTransfer:transfer}));});
 await page.waitForFunction(()=>window.__ved.store.sources.size===2);
 const initial=await page.evaluate(()=>window.__ved.store.snapshot());
 assert.ok(initial.clips.at(-1).timelineStart>=1,'second import appended');
 await page.evaluate(()=>{const s=window.__ved.store;s.select(s.clips[0].id);s.moveClip(s.clips[0].id,2);});
 assert.equal(await page.evaluate(()=>window.__ved.store.clips[1].timelineStart),2);
 await page.click('#undo-btn'); assert.equal(await page.evaluate(()=>window.__ved.store.clips[1].timelineStart),0);
 await page.click('#redo-btn'); assert.equal(await page.evaluate(()=>window.__ved.store.clips[1].timelineStart),2);
 await page.waitForFunction(()=>document.querySelector('#save-status').textContent==='Saved on this device');
 await page.reload({waitUntil:'networkidle0'}); await page.waitForSelector('#recover-btn',{visible:true}); await page.click('#recover-btn');
 await page.waitForFunction(()=>window.__ved.store.clips.length===3 && document.querySelector('#save-status').textContent==='Saved on this device');
 assert.equal(await page.evaluate(()=>window.__ved.store.clips[1].timelineStart),2);
 console.log('Append order, linked movement, undo/redo and reload recovery passed');
 await page.click('#save-project'); for(let i=0;i<100&&!existsSync(download);i++)await wait(100); assert.ok(existsSync(download));
 await clean(); const chooser=page.waitForFileChooser(); await page.click('#load-project'); await (await chooser).accept([download]);
 await page.waitForFunction(()=>window.__ved.store.clips.length===3 && document.querySelector('#save-status').textContent==='Saved on this device');
 console.log('Portable project save/open with media passed');
 await clean(); await load('test-animated.webp');
 assert.equal(await page.evaluate(()=>window.__ved.store.sources.values().next().value.animation.starts.length),5);
 const info=JSON.parse(await saveExport('.tmp/animated-export.mp4',{width:320,height:180,fps:25}));
 assert.equal(info.streams[0].width,320);assert.equal(info.streams[0].r_frame_rate,'25/1');
 const frames=execFileSync('ffmpeg',['-v','error','-i','.tmp/animated-export.mp4','-vf','fps=2,scale=16:9','-pix_fmt','rgb24','-f','rawvideo','pipe:1']);
 assert.ok(!frames.subarray(0,432).equals(frames.subarray(432,864)),'animation frames differ');
 console.log('Animated WebP export and resolution/frame rate passed');
 // Cancellation must reject, release state, and allow another export.
 await page.evaluate(()=>{const s=window.__ved.store; s.updateClip(s.clips[0].id,{outPoint:20});window.cancelResult=window.__ved.exportToMemory({width:1280,height:720,fps:60}).then(()=> 'unexpected success',e=>String(e));});
 await wait(100); await page.evaluate(()=>window.__ved.cancelExport());
 assert.match(await page.evaluate(()=>window.cancelResult),/cancel/i);
 await page.evaluate(()=>{const s=window.__ved.store;s.updateClip(s.clips[0].id,{outPoint:1});});await wait(100);await saveExport('.tmp/after-cancel.mp4',{width:160,height:90,fps:24});
 console.log('Export cancellation and restart passed');
 await clean();await load('test-overlap.mp4');
 await page.evaluate(()=>{const s=window.__ved.store;const id=s.clips[0].id;s.unlinkClip(id);s.duplicateClip(id);s.unlinkClip(s.clips[1].id);s.updateClip(id,{inPoint:0,outPoint:.4,x:-.5,scale:.5});s.updateClip(s.clips[1].id,{timelineStart:0,inPoint:.5,outPoint:.9,x:.5,scale:.5});});await wait(300);
 await page.evaluate(()=>window.__ved.ctrl.requestSeek(.1)); await wait(600);
 const previewBox=await (await page.$('#stage-wrap')).boundingBox();
 const preview=await page.screenshot({encoding:'base64',clip:previewBox});
 const previewColors=await page.evaluate(async data=>{const bitmap=await createImageBitmap(await(await fetch(`data:image/png;base64,${data}`)).blob());const canvas=new OffscreenCanvas(bitmap.width,bitmap.height);const ctx=canvas.getContext('2d');ctx.drawImage(bitmap,0,0);return [.25,.75].map(x=>Array.from(ctx.getImageData(Math.floor(bitmap.width*x),Math.floor(bitmap.height/2),1,1).data));},preview);
 assert.ok(previewColors[0][0]>180&&previewColors[1][2]>180,`preview overlaps: ${previewColors}`);
 await saveExport('.tmp/overlap-export.mp4',{width:320,height:180,fps:25});
 const sample = x => [...execFileSync('ffmpeg',['-v','error','-i','.tmp/overlap-export.mp4','-frames:v','1','-vf',`crop=8:8:${x}:86,scale=1:1`,'-pix_fmt','rgb24','-f','rawvideo','pipe:1'])];
 const left=sample(76), right=sample(236);assert.ok(left[0]>180&&left[2]<60,`left is red: ${left}`);assert.ok(right[2]>180&&right[0]<60,`right is blue: ${right}`);
 console.log('Overlapping clips from one source show independent frames:',left,right);
 for(const name of ['test-bframes.mov','test-rotated.mov','test-gap.mov']) {await clean();await load(name);await saveExport(`.tmp/${name}.mp4`,{fps:24});}
 const rotated=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=width,height','-of','json','.tmp/test-rotated.mov.mp4'],{encoding:'utf8'})); assert.ok(rotated.streams[0].height>rotated.streams[0].width);
 console.log('B-frame and rotated MOV imports/exports passed');
 // Real settings dialog and real FileSystemFileHandle, without an OS picker in headless Chrome.
 await clean(); await load('test-overlap.mp4');
 await page.evaluate(async()=>{ const root=await navigator.storage.getDirectory(); window.testExportHandle=await root.getFileHandle('ui-export.mp4',{create:true}); window.showSaveFilePicker=async()=>window.testExportHandle; });
 await page.click('#export-btn'); await page.select('#export-resolution','480'); await page.select('#export-fps','24'); await page.click('#export-confirm');
 await page.waitForFunction(()=>document.querySelector('#export-detail').textContent==='Export complete.',{timeout:60000});
 const uiBytes=await page.evaluate(async()=>Array.from(new Uint8Array(await (await window.testExportHandle.getFile()).arrayBuffer())));
 writeFileSync('.tmp/ui-export.mp4',Buffer.from(uiBytes));
 const uiInfo=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=width,height,r_frame_rate','-of','json','.tmp/ui-export.mp4'],{encoding:'utf8'}));
 assert.equal(uiInfo.streams[0].height,480);assert.equal(uiInfo.streams[0].r_frame_rate,'24/1');
 await page.evaluate(()=>{const s=window.__ved.store;s.updateClip(s.clips[0].id,{outPoint:20});});await wait(100);
 await page.click('#export-confirm');await page.waitForSelector('#export-cancel',{visible:true});await page.click('#export-cancel');
 await page.waitForFunction(()=>document.querySelector('#export-detail').textContent==='Export cancelled.',{timeout:60000});
 assert.equal(await page.evaluate(async()=>(await window.testExportHandle.getFile()).size),uiBytes.length,'cancelled disk export retains previous file');
 await page.click('#export-close');
 console.log('Export dialog settings and atomic disk cancellation passed');
 for (const name of ['test-unsupported-prores.mov']) {
   const before=await page.evaluate(()=>window.__ved.store.clips.length);
   await page.evaluate(async name=>{const r=await fetch(`media/${name}`);window.__ved.openMediaFile(new File([await r.blob()],name));},name);
   await page.waitForFunction(()=>document.querySelector('#status').textContent.startsWith('Could not import media:'));
   const message=await page.$eval('#status',e=>e.textContent);assert.match(message,/Convert/);
   assert.equal(await page.evaluate(()=>window.__ved.store.clips.length),before);
   await page.evaluate(()=>document.querySelector('#status').textContent='Ready');
 }
 console.log('Unsupported MOV codec fails clearly without changing project');
 await clean(); await load('test-overlap.mp4');
 await page.evaluate(()=>{const s=window.__ved.store;s.trimClipRight(s.clips[0].id,.1);window.__ved.ctrl.requestSeek(0);}); await wait(300);
 for (let i=0;i<12;i++) {await page.evaluate(()=>window.__ved.exportToMemory({width:160,height:90,fps:24})); await page.waitForFunction(()=>document.querySelector('#export-detail').textContent==='Export complete.');}
 await page.evaluate(()=>window.__ved.ctrl.requestSeek(.05));await wait(600);
 const finalBox=await (await page.$('#stage-wrap')).boundingBox();
 const finalShot=await page.screenshot({encoding:'base64',clip:finalBox});
 const center=await page.evaluate(async data=>{const bitmap=await createImageBitmap(await(await fetch(`data:image/png;base64,${data}`)).blob());const canvas=new OffscreenCanvas(bitmap.width,bitmap.height);const ctx=canvas.getContext('2d');ctx.drawImage(bitmap,0,0);return Array.from(ctx.getImageData(Math.floor(bitmap.width/2),Math.floor(bitmap.height/2),1,1).data);},finalShot);
 assert.ok(center[0]>180&&center[1]<70&&center[2]<70,`preview still renders after repeated exports: ${center}`);
 console.log('Preview remains healthy after repeated exports');
 await page.screenshot({path:'.tmp/editor-workflows.png'});assert.deepEqual(errors,[]);
}finally{await browser.close();}
