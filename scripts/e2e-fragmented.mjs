import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
const base=process.argv[2]??'http://127.0.0.1:4174/';
const browser=await puppeteer.launch({executablePath:process.env.CHROME_PATH??'/usr/bin/google-chrome-stable',headless:true,args:['--no-sandbox','--enable-unsafe-swiftshader','--autoplay-policy=no-user-gesture-required']});
mkdirSync('.tmp',{recursive:true});
try {
 for(const name of ['test-fragmented.mp4','test-fragmented-av.mp4','test-fragmented-bframes.mp4','test-fragmented.mov','test-fragmented-audio.m4a']) {
  const context=await browser.createBrowserContext();const page=await context.newPage();const errors=[];
  page.on('pageerror',e=>errors.push(String(e)));
  await page.goto(`${base}?e2e=1`,{waitUntil:'networkidle0'});await page.waitForFunction(()=>window.__ved);
  await page.evaluate(async name=>{const r=await fetch(`media/${name}`);if(!r.ok)throw Error('Missing fixture');window.__ved.openMediaFile(new File([await r.blob()],name));},name);
  await page.waitForFunction(()=>window.__ved.store.clips.length>0);
  await page.click('#play-btn');await new Promise(r=>setTimeout(r,500));
  assert.ok(await page.evaluate(()=>window.__ved.ctrl.playhead>.1));await page.click('#play-btn');
  await page.evaluate(()=>window.__ved.ctrl.requestSeek(.2));await new Promise(r=>setTimeout(r,300));
  const bytes=await page.evaluate(async()=>Array.from(await window.__ved.exportToMemory({width:160,height:90,fps:24})));
  const path=`.tmp/export-${name}.mp4`;writeFileSync(path,Buffer.from(bytes));
  if(!name.includes('audio')) {
   const pixels=execFileSync('ffmpeg',['-v','error','-ss','0.3','-i',path,'-frames:v','1','-vf','scale=1:1','-f','rawvideo','-pix_fmt','rgb24','pipe:1']);
   assert.ok([...pixels].reduce((a,b)=>a+b,0)>60,`visible video: ${name}`);
  }
  if(name.includes('audio')||name.includes('-av')||name.endsWith('.mov')) {
   const pcm=execFileSync('ffmpeg',['-v','error','-i',path,'-map','0:a:0','-f','f32le','pipe:1']);
   let peak=0;for(let i=0;i<pcm.length;i+=4)peak=Math.max(peak,Math.abs(pcm.readFloatLE(i)));
   assert.ok(peak>.01,`audible export: ${name}`);
  }
  assert.deepEqual(errors,[]);console.log(`${name}: import, playback, seek, decoded export passed`);await context.close();
 }
}finally{await browser.close();}
