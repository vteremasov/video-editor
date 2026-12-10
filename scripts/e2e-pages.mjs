import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
const root=resolve('dist');
const prefix='/video-editor/';
const types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.mp4':'video/mp4','.webm':'video/webm','.webp':'image/webp'};
const server=createServer(async(req,res)=>{
 try{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/video-editor'){res.writeHead(301,{Location:prefix});res.end();return;}
  if(!url.pathname.startsWith(prefix)){res.writeHead(404);res.end();return;}
  const name=decodeURIComponent(url.pathname.slice(prefix.length))||'index.html';
  const path=resolve(root,name);if(!path.startsWith(root+'/')){res.writeHead(403);res.end();return;}
  const bytes=await readFile(path);res.writeHead(200,{'Content-Type':types[extname(path)]??'application/octet-stream','Cache-Control':'no-store'});res.end(bytes);
 }catch{res.writeHead(404);res.end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const local=`http://127.0.0.1:${server.address().port}${prefix}`;
const base=process.argv[2]??local;
const browser=await puppeteer.launch({executablePath:process.env.CHROME_PATH??'/usr/bin/google-chrome-stable',headless:true,args:['--no-sandbox','--enable-unsafe-swiftshader','--autoplay-policy=no-user-gesture-required']});
try{
 const page=await browser.newPage();await page.setViewport({width:1400,height:900});page.on('dialog',d=>d.accept());
 const errors=[];page.on('pageerror',e=>{errors.push(String(e));console.log('page error:',String(e));});page.on('console',m=>{if(m.type()==='error')console.log('console error:',m.text());});
 let navigations=0;page.on('framenavigated',frame=>{if(frame===page.mainFrame())navigations++;});
 await page.goto(`${base}?e2e=1`,{waitUntil:'networkidle0'});
 await page.waitForFunction(()=>window.crossOriginIsolated&&window.__ved,{timeout:20000});
 await page.click('#demo-btn');await page.waitForFunction(()=>window.__ved.store.clips.length>=2,{timeout:20000});
 await page.click('#play-btn');await new Promise(r=>setTimeout(r,700));
 assert.ok(await page.evaluate(()=>window.__ved.ctrl.playhead>.1),'render worker must play under Pages-style headers');
 assert.ok(await page.evaluate(()=>window.__ved.ctrl.workerFps>0),'render worker running');
 await page.click('#play-btn');
 const bytes=await page.evaluate(async()=>Array.from(await window.__ved.exportToMemory({width:160,height:90,fps:24})));assert.ok(bytes.length>10000,'export works on static hosting');
 await page.waitForFunction(()=>document.querySelector('#save-status').textContent==='Saved on this device');
 await Promise.all([page.waitForNavigation({waitUntil:'networkidle0'}),page.evaluate(()=>location.reload())]);await page.waitForFunction(()=>window.crossOriginIsolated&&window.__ved,{timeout:20000}).catch(async e=>{console.log(await page.evaluate(()=>({isolated:crossOriginIsolated,status:document.querySelector('#status')?.textContent,url:location.href,controller:!!navigator.serviceWorker.controller})));throw e;});
 assert.ok(navigations<=3,`no service-worker reload loop (${navigations} navigations)`);
 assert.deepEqual(errors,[]);
 console.log('Pages-style subpath, fresh isolation setup, workers, sample import, playback, export and reload passed');
}finally{await browser.close();await new Promise(r=>server.close(r));}
