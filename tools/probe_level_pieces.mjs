// Pieces at different heights (a student 12-05: one STL of flat plates, laid flat, cut one plate short and put
// its tabs below the bed): one part whose solids sit side by side with bottoms on different levels becomes a
// part per solid, each on the bed.
//   - one STL of three plates, one 1.5 mm higher: after the units card, three parts, each its own
//     thickness, each bottom on the bed; with rough and auto tabs every tab starts at the bed and every
//     part is cut to its bottom (no deeper than the plates)
//   - one STL standing up (plates at different depths): one part on import; lay it flat makes three
//     parts on the bed; one undo puts the one part back
//   - a plate with lettering standing on it (overlapping solids): left as one part
//   - three plates on one level: left as one part (separate the parts is the student's choice)
//   node tools/probe_level_pieces.mjs [url]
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
const plate = (w, d, T, z0 = 0) => grid(w, d, 2, (x, y) => (x > 14 && x < 44 && y > 14 && y < d - 14) ? 0 : T, z0);
const shift = (tris, dx, dy, dz = 0) => tris.map(t => t.map(([x, y, z]) => [x + dx, y + dy, z + dz]));
const stand = tris => tris.map(t => t.map(([x, y, z]) => [x, -z, y]));
const stl = tris => {
  const b = new Uint8Array(84 + tris.length * 50), v = new DataView(b.buffer); v.setUint32(80, tris.length, true);
  tris.forEach((t, i) => t.flat().forEach((n, k) => v.setFloat32(84 + i * 50 + 12 + k * 4, n, true)));
  return [...b];
};
const RAISED = stl([...plate(140, 90, 19.05), ...shift(plate(140, 90, 19.05, 1.5), 0, 110), ...shift(plate(120, 80, 19.05), 160, 0)]);
const STANDING = stl(stand([...plate(140, 90, 19.05), ...shift(plate(140, 90, 19.05, 25), 160, 0), ...shift(plate(120, 80, 19.05, 8), 320, 0)]));
// lettering: three bars standing on the plate's top, sunk 0.5 into it
const LETTERED = stl([...plate(140, 90, 12), ...shift(grid(10, 40, 2, () => 3), 70, 20, 11.5), ...shift(grid(10, 40, 2, () => 3), 90, 20, 11.5)]);
const LEVEL = stl([...plate(140, 90, 19.05), ...shift(plate(140, 90, 19.05), 0, 110), ...shift(plate(120, 80, 19.05), 160, 0)]);

const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', userDataDir: mkdtempSync(join(tmpdir(), 'swarf-level-')), args: ['--window-size=1440,900'] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(PAGE, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => !!(window.kiri?.api?.selection?.level && window.__swarfMenu && window.__swarfAutoTabs && document.getElementById('swarf-material-select')), { timeout: 90000, polling: 200 });
  await wait(1500);
  await page.evaluate(() => window.kiri.api.devices.select('ShopBot.Basic'));
  await wait(800);
  await page.evaluate(() => { const a = window.kiri.api, was = a.show.alert; window.__said = []; a.show.alert = function (t) { window.__said.push(String(t)); return was.apply(this, arguments); }; });
  const shut = async () => { for (let k = 0; k < 6; k++) { await wait(500); await page.evaluate(() => { for (const r of document.querySelectorAll('.swarf-stl-units .swarf-stl-ask input:checked')) r.click(); [...document.querySelectorAll('.swarf-stl-units button')].find(b => b.textContent === 'done')?.click(); }); } await wait(1200); };
  const load = async (bytes, name) => { await page.evaluate((b, n) => { const a = window.kiri.api; a.platform.clear(); window.__said = []; a.platform.load_files([new File([new Uint8Array(b)], n)]); }, bytes, name); await wait(1500); await shut(); };
  const parts = () => page.evaluate(() => window.kiri.api.widgets.all().map(w => { const b = new window.THREE.Box3().setFromObject(w.mesh); return { name: w.meta.file, lo: +b.min.y.toFixed(2), hi: +b.max.y.toFixed(2) }; }));
  const said = () => page.evaluate(() => window.__said.join(' | '));

  // 1. a plate raised 1.5 mm in one STL
  await load(RAISED, 'raised.stl');
  let ps = await parts();
  check(ps.length === 3, `a plate 1.5 mm higher: 3 parts (${ps.length}: ${ps.map(p => p.name)})`);
  check(ps.every(p => Math.abs(p.lo) < 0.02 && Math.abs(p.hi - 19.05) < 0.02), `each on the bed, 19.05 thick (${JSON.stringify(ps.map(p => [p.lo, p.hi]))})`);
  check(/different heights/.test(await said()), 'and it says why');
  check(!/separate the parts to pick/.test(await said()), 'not the old "right-click it" line as well');
  // rough + auto tabs: tabs start at the bed, each part cut to its bottom and no deeper
  await page.evaluate(() => {
    const a = window.kiri.api, s = a.conf.get(); s.process.ops = [];
    [...document.getElementById('op-add-list').children].find(e => e.innerText.trim().toLowerCase() === 'rough')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    a.platform.deselect(); for (const w of a.widgets.all()) a.platform.select(w, true);
    window.__swarfAutoTabs.set({ density: 0, scale: 0, pin: {} }); window.__swarfAutoTabs.place();
    a.conf.save(); a.event.emit('cam.op.render');
  });
  await wait(1200);
  const tabs = await page.evaluate(() => { const a = window.kiri.api; return a.widgets.all().flatMap(w => (a.widgets.annotate(w.id).tab || []).map(t => +(t.pos.z - t.dim.z / 2).toFixed(2))); });
  check(tabs.length >= 3 && tabs.every(z => Math.abs(z) < 0.02), `every tab starts at the bed (${tabs.length} tabs, bottoms ${[...new Set(tabs)]})`);
  await page.evaluate(() => { window.__done = null; const e = window.kiri.api.event; e.on('preview.end', () => window.__done = window.__done || 'ok'); e.on('preview.error', x => window.__done = 'error ' + x); document.getElementById('act-paths')?.click(); });
  await page.waitForFunction(() => !!window.__done, { timeout: 300000, polling: 500 });
  const text = await page.evaluate(() => new Promise(res => window.kiri.api.function.export(g => res(typeof g === 'string' ? g : (g?.gcode || String(g))))));
  const zs = P.parse(text).moves.map(m => m.z), lo = Math.min(...zs);
  check(lo <= -18.9 && lo >= -19.6, `the cut reaches the plates' bottom and no deeper (${lo.toFixed(2)} for 19.05)`);
  await page.evaluate(() => { const a = window.kiri.api; a.conf.get().process.ops = []; a.conf.save(); a.view.set_arrange(); });
  await wait(800);

  // 2. a standing file laid flat with the menu
  await load(STANDING, 'standing.stl');
  ps = await parts();
  check(ps.length === 1, `standing plates: one part on import (${ps.length})`);
  const at = await page.evaluate(() => {
    const w = window.kiri.api.widgets.all()[0], { camera, renderer } = window.moto.space.internals(), THREE = window.THREE;
    const pa = w.mesh.geometry.attributes.position, c = new THREE.Vector3(); let best = 0;
    for (let i = 0; i < pa.count; i += 3) { const A = new THREE.Vector3().fromBufferAttribute(pa, i), B = new THREE.Vector3().fromBufferAttribute(pa, i + 1), C = new THREE.Vector3().fromBufferAttribute(pa, i + 2); const ar = new THREE.Vector3().crossVectors(B.clone().sub(A), C.clone().sub(A)).length(); if (ar > best) { best = ar; c.copy(A).add(B).add(C).divideScalar(3); } }
    w.mesh.localToWorld(c); c.project(camera); const r = renderer.domElement.getBoundingClientRect();
    return { x: r.left + (c.x + 1) / 2 * r.width, y: r.top + (1 - c.y) / 2 * r.height };
  });
  await page.mouse.move(at.x, at.y); await page.mouse.down({ button: 'right' }); await page.mouse.up({ button: 'right' }); await wait(500);
  const pressed = await page.evaluate(() => { const b = [...document.querySelectorAll('.swarf-ctx button')].find(e => e.textContent === 'lay it flat' && !e.disabled); b?.click(); return !!b; });
  check(pressed, 'the menu offers lay it flat');
  await wait(1500);
  ps = await parts();
  check(ps.length === 3 && ps.every(p => Math.abs(p.lo) < 0.02 && Math.abs(p.hi - 19.05) < 0.05), `laid flat: 3 parts on the bed, 19.05 thick (${JSON.stringify(ps.map(p => [p.name, p.lo, p.hi]))})`);
  await page.evaluate(() => window.kiri.api.doit.undo()); await wait(800);
  ps = await parts();
  check(ps.length === 1 && ps[0].hi - ps[0].lo > 40, `one undo: the one part again, flat (${ps.length}, ${ps[0] && (ps[0].hi - ps[0].lo).toFixed(1)} high)`);

  // 3. lettering on a plate stays one part
  await load(LETTERED, 'lettered.stl');
  ps = await parts();
  check(ps.length === 1, `a plate with lettering on it: one part (${ps.length})`);
  // 4. plates on one level stay one part
  await load(LEVEL, 'level.stl');
  ps = await parts();
  check(ps.length === 1 && /separate the parts to pick/.test(await said()), `plates on one level: one part, and the old line says how to separate (${ps.length})`);
} finally {
  await browser.close();
}
check(errors.length === 0, `no page errors${errors.length ? ': ' + errors.slice(0, 3).join(' / ') : ''}`);
console.log(bad.length ? `level pieces: ${bad.length} FAIL` : 'level pieces: ok');
process.exit(bad.length ? 1 : 0);
