// The material's ramp reaches the toolpaths however the page starts (12-08: Edge on the shop's Windows laptop,
// swarf from the flash drive kit: the materials file came before Kiri's settings, the ramp was skipped, and a
// hard wood part ramped in at Kiri's 10 degrees instead of the material's 5; Chrome on the same laptop got 5).
// Here Kiri's main script is held back 3 s. NOTE: this does not reproduce the Edge failure (the old build passes
// it too); the Windows Edge leg did (old: 10 degrees, three runs; fixed: 5, G-code identical to Chrome). A guard.
//   - a new browser: hard wood, ramp on at 5 degrees
//   - another material picked: its own ramp
//   node tools/probe_material_ramp.mjs [url]
import puppeteer from 'puppeteer-core';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROME } from './chrome-path.mjs';
const PAGE = process.argv[2] || 'http://localhost:8080/kiri/';
const wait = ms => new Promise(r => setTimeout(r, ms));
const errors = [], bad = [];
const check = (ok, what) => { console.log(ok ? 'ok  ' : 'FAIL', what); if (!ok) bad.push(what); };
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', userDataDir: mkdtempSync(join(tmpdir(), 'swarf-ramp-')), args: ['--window-size=1440,900'] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.on('pageerror', e => errors.push(e.message));
  await page.setRequestInterception(true);
  let held = 0;
  page.on('request', async req => {
    if (/\/lib\/main\/kiri\.js(\?|$)/.test(req.url())) { held++; await wait(3000); }
    try { await req.continue(); } catch (e) { /* page gone */ }
  });
  await page.goto(PAGE, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForFunction(() => !!(window.kiri?.api?.conf && document.getElementById('swarf-material-select')), { timeout: 120000, polling: 200 });
  await wait(3000);
  check(held >= 1, `Kiri's main script was held back (${held})`);
  const r0 = await page.evaluate(() => { const p = window.kiri.api.conf.get().process; return { m: document.getElementById('swarf-material-select').value, ease: p.camEaseDown, angle: p.camEaseAngle, want: window.__swarfMaterial?.ramp }; });
  check(r0.m === 'hardwood' && r0.ease === true && r0.angle === r0.want?.angle && r0.angle === 5, `a new browser: hard wood ramps in at its 5 degrees (${JSON.stringify(r0)})`);
  const r1 = await page.evaluate(async () => { const sel = document.getElementById('swarf-material-select'); const o = [...sel.options].find(o => o.value === 'mdf') || [...sel.options].find(o => o.value !== sel.value); sel.value = o.value; sel.dispatchEvent(new Event('change', { bubbles: true })); await new Promise(r => setTimeout(r, 500)); const p = window.kiri.api.conf.get().process; return { m: sel.value, angle: p.camEaseAngle, want: window.__swarfMaterial?.ramp?.angle }; });
  check(r1.want === undefined || r1.angle === r1.want, `another material: its own ramp (${JSON.stringify(r1)})`);
} finally {
  await browser.close();
}
check(errors.length === 0, `no page errors${errors.length ? ': ' + errors.slice(0, 3).join(' / ') : ''}`);
console.log(bad.length ? `material ramp: ${bad.length} FAIL` : 'material ramp: ok');
process.exit(bad.length ? 1 : 0);
