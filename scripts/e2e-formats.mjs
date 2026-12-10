import puppeteer from 'puppeteer-core';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const base = process.argv[2] ?? 'http://127.0.0.1:4173/';
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome-stable', headless: true, args: ['--no-sandbox', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'] });
mkdirSync('.tmp', { recursive: true });
try {
  const page = await browser.newPage();
  page.on('dialog', dialog => dialog.accept());
  await page.setViewport({ width: 1440, height: 960 });
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  async function boot() {
    await page.goto(`${base}?e2e=1`, { waitUntil: 'networkidle0' });
    await page.waitForFunction(() => window.__ved);
    // Each format case starts fresh; recovery itself is covered in e2e-workflows.
    await page.waitForFunction(() => document.querySelector('#save-status').textContent === 'Autosave ready' || !document.querySelector('#recovery-notice').hidden);
    if (await page.$eval('#recovery-notice', el => !el.hidden)) {
      await page.click('#discard-recovery');
      await page.waitForFunction(() => document.querySelector('#recovery-notice').hidden);
    }
  }
  async function load(name) {
    await page.evaluate(async (name) => { const r = await fetch(`media/${name}`); if (!r.ok) throw new Error('fixture missing'); window.__ved.openMediaFile(new File([await r.blob()], name)); }, name);
    await page.waitForFunction(() => window.__ved.store.clips.length > 0);
    await new Promise(r => setTimeout(r, 800));
  }
  async function exportFile(path) {
    const bytes = await page.evaluate(async () => Array.from(await window.__ved.exportToMemory()));
    writeFileSync(path, Buffer.from(bytes));
    const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
    assert.ok(pixels[0] + pixels[1] + pixels[2] > 120, `exported frame must contain media: ${pixels}`);
    console.log(path, 'decoded export pixel:', [...pixels]);
  }
  await boot();
  assert.equal(await page.$eval('#play-btn', el => el.disabled), true);
  await page.screenshot({path: '.tmp/editor-empty.png'});
  await load('test-still.webp');
  assert.equal(await page.evaluate(() => window.__ved.store.timelineDuration()), 5);
  await page.click('.clip-block');
  await page.waitForFunction(() => document.querySelector('#inspector').textContent.includes('Transform'));
  const block = await page.$('.clip-block'); const rect = await block.boundingBox();
  await page.mouse.move(rect.x + 50, rect.y + 20); await page.mouse.down(); await page.mouse.move(rect.x + 90, rect.y + 20, {steps: 5}); await page.mouse.up();
  assert.ok(await page.evaluate(() => window.__ved.store.clips[0].timelineStart > .8));
  await page.evaluate(() => { const s = window.__ved.store; s.moveClip(s.clips[0].id, 0); s.trimClipRight(s.clips[0].id, 1); });
  await new Promise(r => setTimeout(r, 100));
  await exportFile('.tmp/webp-export.mp4');
  await page.screenshot({path: '.tmp/editor-webp.png'});
  await boot(); await load('test-quicktime.mov');
  assert.ok(await page.evaluate(() => window.__ved.store.clips.some(c => c.kind === 'video')));
  const mute = '.tl-ms-btn[title="Mute"]';
  if (await page.$(mute)) { await page.click(mute); assert.equal(await page.$eval(mute, el => el.getAttribute('aria-pressed')), 'true'); }
  await exportFile('.tmp/mov-export.mp4');
  await page.setViewport({width: 800, height: 700});
  await page.screenshot({path: '.tmp/editor-compact.png'});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(errors, []);
  console.log('WebP, MOV, export pixels, clip drag, mute state and compact layout passed');
} finally { await browser.close(); }
