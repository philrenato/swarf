// Rough cuts a shallow engraved line (Phil 12-08: a student's line, wider than the bit, cut only by contour):
// rough steps down in levels, and a floor between two levels was skipped. "clear faces" (camRoughFlat) adds a
// pass on every flat floor; it is on by default and on rough's card.
//   - a 12 mm plate with a groove 10 mm wide, 0.8 mm deep: the rough card shows "clear faces", ticked
//   - the toolpath cuts the groove's floor (z -0.8) inside the groove
//   - unticked: no cut at the groove's floor (what students had)
//   - a browser that saved the old default (off) gets it on once, and keeps a later untick
//   node tools/probe_rough_flats.mjs [url]
import puppeteer from 'puppeteer-core';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { CHROME } from './chrome-path.mjs';
const P = createRequire(import.meta.url)('../web/kiri/swarf-run-parse.js');
const PAGE = process.argv[2] || 'http://localhost:8080/kiri/';
const wait = ms => new Promise(r => setTimeout(r, ms));
const errors = [], bad = [];
const check = (ok, what) => { console.log(ok ? 'ok  ' : 'FAIL', what); if (!ok) bad.push(what); };

// a closed solid from a height grid: h(x, y) = 0 (a hole) or a height, its bottom at z0
function grid(w, d, c, h, z0 = 0) {
  const nx = Math.round(w / c), ny = Math.round(d / c), H = (i, j) => (i < 0 || j < 0 || i >= nx || j >= ny) ? 0 : h((i + 0.5) * c, (j + 0.5) * c);
  const T = [], q = (a, b, cc, dd) => { T.push([a, b, cc], [a, cc, dd]); };
  for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) {
    const t = H(i, j); if (!t) continue;
    const x0 = i * c, x1 = x0 + c, y0 = j * c, y1 = y0 + c;
    q([x0, y0, z0 + t], [x1, y0, z0 + t], [x1, y1, z0 + t], [x0, y1, z0 + t]);
    q([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]);
    const wall = (ax, ay, bx, by, nb) => { if (nb >= t) return; q([ax, ay, z0 + nb], [bx, by, z0 + nb], [bx, by, z0 + t], [ax, ay, z0 + t]); };
    wall(x1, y0, x1, y1, H(i + 1, j)); wall(x0, y1, x0, y0, H(i - 1, j));
    wall(x1, y1, x0, y1, H(i, j + 1)); wall(x0, y0, x1, y0, H(i, j - 1));
  }
  return T;
}
const stl = tris => {
  const b = new Uint8Array(84 + tris.length * 50), v = new DataView(b.buffer); v.setUint32(80, tris.length, true);
  tris.forEach((t, i) => t.flat().forEach((n, k) => v.setFloat32(84 + i * 50 + 12 + k * 4, n, true)));
  return [...b];
};
const GROOVE = stl(grid(100, 60, 2, (x, y) => (y > 25 && y < 35 && x > 10 && x < 90) ? 11.2 : 12));

const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', userDataDir: mkdtempSync(join(tmpdir(), 'swarf-flats-')), args: ['--window-size=1440,900'] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.on('pageerror', e => errors.push(e.message));
  // 4 first: a browser whose saved settings hold the old default
  await page.goto(PAGE, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => !!(window.kiri?.api?.conf && document.getElementById('op-add-list')), { timeout: 90000, polling: 200 });
  await wait(1500);
  await page.evaluate(() => { const a = window.kiri.api, s = a.conf.get(); s.process.camRoughFlat = false; a.conf.save(); localStorage.removeItem('swarf-rough-flats-1208'); });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!(window.kiri?.api?.conf && document.getElementById('op-add-list') && document.getElementById('swarf-material-select')), { timeout: 90000, polling: 200 });
  await wait(1500);
  check(await page.evaluate(() => window.kiri.api.conf.get().process.camRoughFlat === true), 'a browser that saved it off: on after this build loads');
  await page.evaluate(() => window.kiri.api.devices.select('ShopBot.Basic'));
  await wait(800);
  const shut = async () => { for (let k = 0; k < 6; k++) { await wait(500); await page.evaluate(() => { for (const r of document.querySelectorAll('.swarf-stl-units .swarf-stl-ask input:checked')) r.click(); [...document.querySelectorAll('.swarf-stl-units button')].find(b => b.textContent === 'done')?.click(); }); } await wait(1200); };
  await page.evaluate(b => { const a = window.kiri.api; a.platform.clear(); a.platform.load_files([new File([new Uint8Array(b)], 'groove.stl')]); }, GROOVE);
  await wait(1500); await shut();
  await page.evaluate(() => {
    const a = window.kiri.api, s = a.conf.get(); s.process.ops = [];
    [...document.getElementById('op-add-list').children].find(e => e.innerText.trim().toLowerCase() === 'rough')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    a.platform.deselect(); for (const w of a.widgets.all()) a.platform.select(w, true);
    a.conf.save(); a.event.emit('cam.op.render');
  });
  await wait(1200);
  const box = await page.evaluate(() => { const i = document.querySelector('input[data-swarf-field="flats"]'); const l = i && i.closest('label'); return i ? { checked: i.checked, label: l.textContent.trim(), tip: l.title, rough: window.kiri.api.conf.get().process.ops.find(o => o.type === 'rough') } : null; });
  check(box && box.checked && box.label === 'clear faces' && /engrav/.test(box.tip), `rough's card: "clear faces", ticked (${JSON.stringify(box && { checked: box.checked, label: box.label })})`);
  check(box && box.rough && box.rough.flats === true, `the new rough step has flats on (${box && box.rough && box.rough.flats})`);
  const paths = async () => {
    await page.evaluate(() => { window.__done = null; const e = window.kiri.api.event; e.on('preview.end', () => window.__done = window.__done || 'ok'); e.on('preview.error', x => window.__done = 'error ' + x); document.getElementById('act-paths')?.click(); });
    await page.waitForFunction(() => !!window.__done, { timeout: 300000, polling: 500 });
    const text = await page.evaluate(() => new Promise(res => window.kiri.api.function.export(g => res(typeof g === 'string' ? g : (g?.gcode || String(g))))));
    await page.evaluate(() => window.kiri.api.view.set_arrange()); await wait(800);
    const mv = P.parse(text).moves, zs = mv.map(m => m.z);
    // cutting moves at the groove's floor, across the groove (part frame: x, y relative to the part's front-left)
    const floor = mv.filter(m => !m.rapid && Math.abs(m.z - (-0.8)) < 0.06 && Math.abs(m.z0 - m.z) < 1e-6);
    // and none at the part's own top: nothing stands above it, so a pass there swept the whole top (12-08)
    const top = mv.filter(m => !m.rapid && m.z > -0.05 && m.z < 0 && Math.abs(m.z0 - m.z) < 1e-6).length;
    return { top, floor: floor.length, levels: [...new Set(zs.map(z => +z.toFixed(2)))].sort((a, b) => b - a).slice(0, 8), lo: Math.min(...zs) };
  };
  const on = await paths();
  check(on.floor > 0, `ticked: rough cuts the groove's floor at -0.8 (${on.floor} moves; levels ${on.levels.join(' ')})`);
  check(on.top === 0, `no pass over the part's top (${on.top} moves just under Z 0)`);
  check(on.lo <= -11.9 && on.lo >= -12.6, `and still to the part's bottom (${on.lo.toFixed(2)} for 12)`);
  // untick on the card: what students had
  await page.evaluate(() => { const i = document.querySelector('input[data-swarf-field="flats"]'); if (i) { i.click(); i.dispatchEvent(new Event('change', { bubbles: true })); } });
  await wait(800);
  const unt = await page.evaluate(() => window.kiri.api.conf.get().process.ops.find(o => o.type === 'rough')?.flats);
  check(unt === false, `the box unticks the step (${unt})`);
  const off = await paths();
  check(off.floor === 0, `unticked: no cut at the groove's floor, the old miss (${off.floor} moves; levels ${off.levels.join(' ')})`);
  // a later untick of the default stays: the once-only switch does not run again
  await page.evaluate(() => { const a = window.kiri.api; a.conf.get().process.camRoughFlat = false; a.conf.save(); });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.kiri?.api?.conf, { timeout: 90000, polling: 200 });
  await wait(2500);
  check(await page.evaluate(() => window.kiri.api.conf.get().process.camRoughFlat === false), 'unticked later: stays unticked after a reload');
} finally {
  await browser.close();
}
check(errors.length === 0, `no page errors${errors.length ? ': ' + errors.slice(0, 3).join(' / ') : ''}`);
console.log(bad.length ? `rough flats: ${bad.length} FAIL` : 'rough flats: ok');
process.exit(bad.length ? 1 : 0);
