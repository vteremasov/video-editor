/**
 * Headless-Chrome E2E smoke test (scripts/e2e-smoke.mjs).
 *
 * Drives the REAL app in google-chrome-stable headless:
 *   1. boot → workers + SAB bridge come up (?e2e=1 hook)
 *   2. fetch a real MP4 in-page, hand it to the Demux Worker
 *   3. wait for indexing → auto-created tracks/clips
 *   4. press Play → verify playhead advances, frames actually render
 *      (screenshot pixel analysis), stalls stay 0
 *   5. scrub via SAB requestSeek → verify Latest-Wins seek lands on target
 *
 * Usage: node scripts/e2e-smoke.mjs [url]   (default http://localhost:4173/)
 */

import puppeteer from 'puppeteer-core';
import { mkdirSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';

const BASE = process.argv[2] ?? 'http://localhost:4173/';
const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome-stable';

mkdirSync('.tmp', { recursive: true });

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ FAIL: ${name}`, extra ?? ''); }
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  protocolTimeout: 300_000, // software VP9 export of long clips can be slow
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--enable-unsafe-swiftshader', // software WebGL2 in headless containers
    '--autoplay-policy=no-user-gesture-required',
    '--window-size=1400,900',
  ],
});

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1400, height: 900 });

  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.log(`  [page:error] ${msg.text()}`);
  });

  console.log('1. boot');
  await page.goto(`${BASE}?e2e=1`, { waitUntil: 'networkidle0', timeout: 30000 });
  await page.waitForFunction(() => window.__ved !== undefined, { timeout: 15000 });
  check('app booted, E2E hook present', true);

  // Cross-origin isolation must be active for SharedArrayBuffer.
  const crossOriginIsolated = await page.evaluate(() => window.crossOriginIsolated === true);
  check('crossOriginIsolated (SAB available)', crossOriginIsolated);

  console.log('2. open media');
  await page.evaluate(async () => {
    const resp = await fetch('/media/test-vp9-opus.mp4');
    if (!resp.ok) throw new Error(`fetch failed: ${resp.status}`);
    const blob = await resp.blob();
    const file = new File([blob], 'test-vp9-opus.mp4', { type: blob.type || 'video/mp4' });
    window.__ved.openMediaFile(file);
  });

  console.log('3. wait for indexing + auto-clips');
  await page.waitForFunction(() => window.__ved.store.clips.length >= 2, { timeout: 30000 });
  const clipInfo = await page.evaluate(() => ({
    clips: window.__ved.store.clips.length,
    tracks: window.__ved.store.tracks.length,
    duration: window.__ved.ctrl.duration,
  }));
  check('clips auto-created', clipInfo.clips >= 2, clipInfo);
  check('duration ≈ 4s', Math.abs(clipInfo.duration - 4.04) < 0.5, clipInfo);

  console.log('4. playback');
  await page.click('#play-btn');
  await new Promise((r) => setTimeout(r, 2500));

  const playState = await page.evaluate(() => ({
    playhead: window.__ved.ctrl.playhead,
    stalls: window.__ved.ctrl.stallFrames,
    workerFps: window.__ved.ctrl.workerFps,
    mainFps: window.__ved.ctrl.mainFps,
  }));
  check('playhead advanced (~2.5s)', playState.playhead > 1.0 && playState.playhead < 4.2, playState);
  // Cold-start tolerance: a one-off >50ms hitch can occur while the first
  // frames upload under software GL (headless). Steady state must stay clean —
  // the scrub-burst check below asserts ZERO new stalls.
  check('main-thread stalls ≤1 during cold playback', playState.stalls <= 1, playState);
  check('render worker FPS healthy (>30)', playState.workerFps > 30, playState);
  check('main thread FPS healthy (>50)', playState.mainFps > 50, playState);

  // Pixel analysis: screenshot the stage and verify real video content.
  const stage = await page.$('#stage-wrap');
  const box = await stage.boundingBox();
  const shotB64 = await page.screenshot({
    encoding: 'base64',
    clip: { x: box.x + 10, y: box.y + 10, width: box.width - 20, height: box.height - 20 },
  });

  async function analyzeShot(b64) {
    return page.evaluate(async (data) => {
      const resp = await fetch(`data:image/png;base64,${data}`);
      const bmp = await createImageBitmap(await resp.blob());
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const ctx = c.getContext('2d');
      ctx.drawImage(bmp, 0, 0);
      const d = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
      let sum = 0; let max = 0; let bright = 0;
      for (let i = 0; i < d.length; i += 4) {
        const l = (d[i] + d[i + 1] + d[i + 2]) / 3;
        sum += l; if (l > max) max = l; if (l > 40) bright++;
      }
      const n = d.length / 4;
      return { avg: sum / n, max, brightFrac: bright / n };
    }, b64);
  }

  const stats1 = await analyzeShot(shotB64);
  writeFileSync('.tmp/e2e-frame-a.png', Buffer.from(shotB64, 'base64'));
  check('video frames visible on canvas (not black)', stats1.brightFrac > 0.3, stats1);

  console.log('4b. audio pipeline');
  await new Promise((r) => setTimeout(r, 1000));
  const ring = await page.evaluate(() => {
    // audioSab slot 0: int32 layout [active, gen, wptr, rptr, trackIdx, ...]
    const i32 = new Int32Array(window.__ved.audioSab, 0, 8192 / 4);
    return { active: i32[0], generation: i32[1], wptr: i32[2], rptr: i32[3] };
  });
  console.log('   ring slot0:', JSON.stringify(ring));
  check('audio producer wrote PCM into ring (wptr > 0)', ring.wptr > 0, ring);
  check('ring slot activated', ring.active === 1, ring);

  console.log('5. scrub (Latest-Wins)');
  // Pause first: while playing, the clock keeps advancing past the seek target.
  await page.click('#play-btn');
  await new Promise((r) => setTimeout(r, 300));
  await page.evaluate(() => window.__ved.ctrl.requestSeek(1.0));
  await new Promise((r) => setTimeout(r, 900));
  const afterSeek = await page.evaluate(() => window.__ved.ctrl.playhead);
  check('seek to 1.0s landed (paused)', Math.abs(afterSeek - 1.0) < 0.3, { afterSeek });

  // Rapid-fire seeks: only the newest should survive (no queue buildup).
  await page.evaluate(async () => {
    for (let i = 0; i < 30; i++) {
      window.__ved.ctrl.requestSeek(0.2 + i * 0.1);
      await new Promise((r) => setTimeout(r, 8));
    }
  });
  await new Promise((r) => setTimeout(r, 1200));
  const afterBurst = await page.evaluate(() => ({
    playhead: window.__ved.ctrl.playhead,
    stalls: window.__ved.ctrl.stallFrames,
  }));
  check('burst seek settled near last target (~3.1s)', Math.abs(afterBurst.playhead - 3.1) < 1.2, afterBurst);
  check('zero NEW stalls during scrub burst', afterBurst.stalls <= playState.stalls, { before: playState.stalls, after: afterBurst.stalls });

  const shotB64b = await page.screenshot({
    encoding: 'base64',
    clip: { x: box.x + 10, y: box.y + 10, width: box.width - 20, height: box.height - 20 },
  });
  const stats2 = await analyzeShot(shotB64b);
  writeFileSync('.tmp/e2e-frame-b.png', Buffer.from(shotB64b, 'base64'));
  check('frame content changed after seek', Math.abs(stats1.avg - stats2.avg) > 0.5 || stats1.brightFrac !== stats2.brightFrac, { stats1, stats2 });

  console.log('6. UI state');
  const uiState = await page.evaluate(() => ({
    clipBlocks: document.querySelectorAll('.clip-block').length,
    lanes: document.querySelectorAll('.tl-lane').length,
    headers: document.querySelectorAll('.tl-header-row').length,
    playheadVisible: !!document.querySelector('.tl-playhead'),
  }));
  check('timeline rendered clip blocks', uiState.clipBlocks >= 2, uiState);
  check('track lanes + headers rendered', uiState.lanes >= 2 && uiState.headers >= 2, uiState);

  console.log('7. offline export (memory mode)');
  const exportB64 = await page.evaluate(async () => {
    const bytes = await window.__ved.exportToMemory();
    let bin = '';
    for (let i = 0; i < bytes.length; i += 8192) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    return btoa(bin);
  });
  const exportBuf = Buffer.from(exportB64, 'base64');
  writeFileSync('.tmp/e2e-export.mp4', exportBuf);
  check('export produced bytes', exportBuf.length > 10_000, { size: exportBuf.length });

  // Validate the muxed file with ffprobe: video + audio streams, ~4s duration.
  try {
    const probe = execSync(
      'ffprobe -v error -show_entries stream=codec_type,codec_name -show_entries format=duration -of csv=p=0 .tmp/e2e-export.mp4',
      { encoding: 'utf8', timeout: 60000 },
    ).trim();
    console.log('   ffprobe:', probe.replace(/\n/g, ' | '));
    check('export has video stream', /video/.test(probe));
    check('export has audio stream', /audio/.test(probe));
    const dur = parseFloat(probe.split('\n').pop() ?? '');
    check('export duration ≈ 4s', Number.isFinite(dur) && Math.abs(dur - 4.0) < 1.0, { dur });
  } catch (err) {
    check('ffprobe validated export', false, String(err).slice(0, 200));
  }

  await page.screenshot({ path: '.tmp/e2e-final.png' });

  console.log('8. H.264 source decode (proprietary-codec builds)');
  await page.evaluate(async () => {
    const resp = await fetch('/media/test-faststart.mp4');
    if (!resp.ok) throw new Error(`fetch failed: ${resp.status}`);
    const blob = await resp.blob();
    window.__ved.openMediaFile(new File([blob], 'h264-fixture.mp4', { type: 'video/mp4' }));
  });
  await page.waitForFunction(() => window.__ved.store.clips.length >= 4, { timeout: 30000 });
  // Seek so both video clips are active; the H.264 track has higher Z and
  // composites on top — visible pixels prove its decoder + texture path work.
  await page.evaluate(() => window.__ved.ctrl.requestSeek(1.5));
  await new Promise((r) => setTimeout(r, 1500));
  const shotH = await page.screenshot({
    encoding: 'base64',
    clip: { x: box.x + 10, y: box.y + 10, width: box.width - 20, height: box.height - 20 },
  });
  const statsH = await analyzeShot(shotH);
  writeFileSync('.tmp/e2e-h264.png', Buffer.from(shotH, 'base64'));
  check('H.264 frames render on canvas', statsH.brightFrac > 0.3, statsH);

  check('no uncaught page errors', pageErrors.length === 0, pageErrors);
} finally {
  await browser.close();
}

console.log(failures === 0 ? '\nE2E SMOKE: ALL PASSED' : `\nE2E SMOKE: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
