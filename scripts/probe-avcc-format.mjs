import puppeteer from 'puppeteer-core';
import { readFileSync } from 'node:fs';

const { full, stripped } = JSON.parse(readFileSync('.tmp/avcc-formats.json', 'utf8'));

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome-stable',
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--enable-unsafe-swiftshader'],
});
const page = await browser.newPage();
await page.goto('http://localhost:4173/', { waitUntil: 'domcontentloaded', timeout: 30000 });

const result = await page.evaluate(async (fmt) => {
  const fullDesc = new Uint8Array(fmt.full);
  const strippedDesc = new Uint8Array(fmt.stripped);
  const codec = 'avc1.42C01E';

  async function probe(label, description) {
    const sup = await VideoDecoder.isConfigSupported({ codec, description });
    let configureOutcome = 'ok';
    try {
      const dec = new VideoDecoder({ output: () => {}, error: (e) => { configureOutcome = `error: ${e.message}`; } });
      dec.configure({ codec, description });
      await new Promise((r) => setTimeout(r, 400)); // let async parse errors surface
      const state = dec.state;
      try { dec.close(); } catch { /* noop */ }
      if (state !== 'configured') configureOutcome = `state=${state}`;
    } catch (e) {
      configureOutcome = `throw: ${e.message}`;
    }
    return { label, supported: sup.supported, configureOutcome };
  }

  return [
    await probe('full-box (with avcC header)', fullDesc),
    await probe('stripped record (no header)', strippedDesc),
    await probe('no description', undefined),
  ];
}, { full, stripped });

for (const r of result) console.log(`${r.label}: supported=${r.supported} configure=${r.configureOutcome}`);
await browser.close();
