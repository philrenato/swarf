// 12-08: a tab clicked twice on one spot (a student pressed six times) stopped every toolpath in the
// file: "Cannot read properties of undefined (reading '0')". A part with its tabs doubled (as a saved
// file brings them back) must still get its toolpaths, with every tab kept and no warning.
//   node tools/probe_tab_twice.mjs [url]
import puppeteer from 'puppeteer-core';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROME } from './chrome-path.mjs';
const PAGE = process.argv[2] || 'http://localhost:8080/kiri/';
const wait = ms => new Promise(r => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', userDataDir: mkdtempSync(join(tmpdir(), 'swarf-tabtwice-')), args: ['--window-size=1440,900'] });
const errors = [], bad = [];
const check = (ok, what) => { console.log(ok ? 'ok  ' : 'FAIL', what); if (!ok) bad.push(what); };
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.on('pageerror', e => errors.push(e.message));
  const ready = () => page.waitForFunction(() => !!(window.crossOriginIsolated && window.kiri?.api?.event && window.kiri.api.platform?.load_svg && window.__swarfShape && window.__swarfAutoTabs && document.getElementById('swarf-material-select')), { timeout: 120000, polling: 200 });
  await page.goto(PAGE, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await ready();
  await wait(1500);
  await page.evaluate(() => window.kiri.api.platform.clear());
  await wait(300);
  await page.evaluate(() => window.kiri.api.devices.select('ShopBot.Basic'));
  await wait(900);
  await page.evaluate(() => window.kiri.api.platform.load_svg(window.__swarfShape.svgFor('rect', { w: 300, h: 200 }), 'rectangle', { depth: 19.05, resolution: 2, segmin: 48, soup: true, dpi: 0, edge: { kind: 'straight', size: 0 } }));
  await page.waitForFunction(() => window.kiri.api.widgets.all().length === 1, { timeout: 10000 });
  await wait(600);
  await page.evaluate(() => {
    const a = window.kiri.api, s = a.conf.get();
    s.process.ops = [];
    const el = [...document.getElementById('op-add-list').children].find(c => c.innerText.trim().toLowerCase() === 'outline');
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    a.platform.select(a.widgets.all()[0]);
    window.__swarfAutoTabs.set({ density: 0, scale: 0, pin: {} });
  });
  await wait(300);
  await page.evaluate(() => document.getElementById('swarf-autotabs-go').click());
  await page.waitForFunction(() => (window.kiri.api.widgets.annotate(window.kiri.api.widgets.all()[0].id).tab || []).length >= 4, { timeout: 15000 });
  // each tab four times over, as the student's clicks left them; saved, then the page reloaded so
  // the part comes back with them as a file would
  const n = await page.evaluate(() => {
    const a = window.kiri.api, w = a.widgets.all()[0], an = a.widgets.annotate(w.id);
    const one = an.tab.map(r => ({ ...r, auto: false }));
    an.tab = [];
    one.forEach((r, i) => { for (let k = 0; k < 4; k++) an.tab.push({ ...JSON.parse(JSON.stringify(r)), id: r.id + 1000 * k + i }); });
    delete an.tabset;
    w.saveState(); a.conf.save();
    return an.tab.length;
  });
  await wait(1500);
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 90000 });
  await ready();
  await page.waitForFunction(() => window.kiri.api.widgets.all().length === 1, { timeout: 30000 });
  await wait(2500);
  const back = await page.evaluate(() => { const w = window.kiri.api.widgets.all()[0]; return { recs: (window.kiri.api.widgets.annotate(w.id).tab || []).length, boxes: Object.keys(w.tabs || {}).length }; });
  check(back.recs === n && back.boxes === n, `the part came back with every tab doubled up (${back.recs} records, ${back.boxes} boxes, ${n} set)`);
  // toolpaths: they finish, nothing said about a tab
  await page.evaluate(() => {
    window.__said = [];
    const sh = window.kiri.api.show, al = sh.alert.bind(sh);
    sh.alert = (t, ...r) => { window.__said.push(String(t)); return al(t, ...r); };
    window.__res = null;
    window.kiri.api.event.on('preview.end', () => { window.__res = window.__res || 'ok'; });
    window.kiri.api.event.on('preview.error', e => { window.__res = 'error ' + (e && e.message || e); });
  });
  await page.evaluate(() => document.getElementById('act-paths')?.click());
  await page.waitForFunction(() => window.__res, { timeout: 120000 }).catch(() => {});
  const r = await page.evaluate(() => {
    return { res: window.__res, said: window.__said.slice() };
  });
  check(r.res === 'ok', `toolpaths made: ${r.res}`);
  check(!r.said.some(t => /tab|Cannot read/i.test(t)), `no tab trouble said (${JSON.stringify(r.said)})`);
} finally {
  await browser.close();
}
for (const e of errors) console.log('PAGE ERROR', e);
console.log(bad.length || errors.length ? `tab twice: ${bad.length} failed, ${errors.length} page errors` : 'tab twice: ok');
process.exit(bad.length || errors.length ? 1 : 0);
