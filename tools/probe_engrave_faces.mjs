// Engrave (Phil 12-08): pick faces on a part and a bit runs on them. A 60 x 60 x 20 tray with a
// 40 x 40 recess 8 deep: the engrave step is added from the list (picking starts), the recess floor
// is clicked as a student would (Kiri's face picking takes both its triangles), and the toolpaths and
// the file are read. With a V-bit: V-carved, no deeper than the floor (Z -8), inside the recess, the
// router on and no rapid in the wood. With a straight bit: cleared down to the floor. A second click
// on the floor drops it, and with no faces nothing is cut.
//   node tools/probe_engrave_faces.mjs [url]
import puppeteer from 'puppeteer-core';
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROME } from './chrome-path.mjs';
const P = createRequire(import.meta.url)('../web/kiri/swarf-run-parse.js');
const url = process.argv[2] || 'http://localhost:8080/kiri/';
const wait = ms => new Promise(r => setTimeout(r, ms));
const bad = [], errors = [];
const check = (ok, what) => { console.log(ok ? 'ok  ' : 'FAIL', what); if (!ok) bad.push(what); };
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', userDataDir: mkdtempSync(join(tmpdir(), 'swarf-engrave-faces-')), args: ['--window-size=1440,900'] });
try {
  const page = await browser.newPage(); await page.setViewport({ width: 1440, height: 900 });
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!(window.kiri?.api?.platform?.load_svg && window.__swarfTex && window.__swarfEngrave), { timeout: 120000, polling: 200 });
  await wait(1500);
  await page.evaluate(() => window.kiri.api.devices.select('ShopBot.Basic')); await wait(800);
  await page.evaluate(() => { const a = window.kiri.api, s = a.conf.get(); a.platform.clear(); s.process.ops = []; a.conf.save(); a.event.emit('cam.op.render'); }); await wait(500);
  // the tray (probe_pocket_route's): rim, outside, inside walls, the floor (triangles 24 and 25), the bottom
  await page.evaluate(() => {
    const L = 60, T = 20, F = 12, v = [];
    const q = (a, b, c, d) => v.push(...a, ...b, ...c, ...a, ...c, ...d);
    const o = [[0, 0], [L, 0], [L, L], [0, L]], i = [[10, 10], [50, 10], [50, 50], [10, 50]];
    for (let k = 0; k < 4; k++) {
      const n = (k + 1) % 4;
      q([...o[k], T], [...o[n], T], [...i[n], T], [...i[k], T]);
      q([...o[k], 0], [...o[n], 0], [...o[n], T], [...o[k], T]);
      q([...i[n], F], [...i[k], F], [...i[k], T], [...i[n], T]);
    }
    q([...i[0], F], [...i[1], F], [...i[2], F], [...i[3], F]);
    q([...o[3], 0], [...o[2], 0], [...o[1], 0], [...o[0], 0]);
    const w = window.kiri.api.new.widget(); w.loadVertices(new Float32Array(v)); window.kiri.api.platform.add(w);
  }); await wait(1200);
  // a 60° V-bit in the library is the default (Phil 12-09); without one, a 90° is added and taken
  const vid = await page.evaluate(() => {
    const s = window.kiri.api.conf.get(), have = s.tools.find(t => t.type === 'tapermill' && Math.abs(t.taper_angle - 30) < 0.01);
    if (have) return have.id;
    const id = Math.max(...s.tools.map(t => t.id)) + 1;
    s.tools.push({ id, number: id, type: 'tapermill', name: 'V 90 1/2in', metric: false, shaft_diam: 0.5, shaft_len: 1, flute_diam: 0.5, flute_len: 0.5, taper_tip: 0, taper_angle: 45 });
    window.kiri.api.conf.save();
    return id;
  });
  const listed = await page.evaluate(() => [...document.querySelectorAll('#op-add-list > div')].map(d => d.textContent.trim()));
  check(listed.includes('engrave'), `engrave is in the add list (${listed.join(', ')})`);
  await page.evaluate(() => [...document.querySelectorAll('#op-add-list > div')].find(d => d.textContent.trim() === 'engrave').click()); await wait(900);
  const added = await page.evaluate(() => { const o = window.kiri.api.conf.get().process.ops.find(o => o.type === 'engrave'); return o && { tool: o.tool, picking: window.__swarfEngrave.isPicking(o) }; });
  check(added && added.tool === vid, `added with the V-bit (${added && added.tool} vs ${vid})`);
  check(added && added.picking, 'and picking faces straight away');
  const card = () => page.evaluate(() => { const b = document.querySelector('#oplist .swarf-op-engrave button'), sum = [...document.querySelectorAll('#oplist .swarf-op-sum')].map(e => e.textContent).find(t => /face/.test(t)); return { word: b && b.textContent, sum }; });
  check((await card()).word === 'done picking', `the card's button says done picking (${(await card()).word})`);
  // the student clicks the floor
  const click = () => page.evaluate(() => { const a = window.kiri.api, w = a.widgets.all()[0]; a.feature.on_mouse_up({ face: { a: 72, b: 73, c: 74 }, object: { widget: w } }); });
  await click(); await wait(1500);
  const got = await page.evaluate(() => { const a = window.kiri.api, w = a.widgets.all()[0], o = a.conf.get().process.ops.find(o => o.type === 'engrave'); return { roots: (o.surfaces[w.id] || []).length, tris: ((o.faces || {})[w.id] || []).slice().sort((x, y) => x - y).join() }; });
  check(got.roots === 1 && got.tris === '24,25', `the click takes the whole floor: one face, both its triangles (${JSON.stringify(got)})`);
  check(/1 face\b/.test((await card()).sum || ''), `the step line counts it (${(await card()).sum})`);
  await page.keyboard.press('Escape'); await wait(400);
  check(await page.evaluate(() => !window.__swarfEngrave.picking), 'Esc ends picking');
  check((await card()).word === 'change faces', `and the button says change faces (${(await card()).word})`);
  const outline = await page.evaluate(() => { const a = window.kiri.api, w = a.widgets.all()[0], o = a.conf.get().process.ops.find(o => o.type === 'engrave'); const r = window.__swarfEngrave.facesOutline(w, o.faces[w.id]); return { n: r.loops.length, pts: r.loops[0] && r.loops[0].length, zhi: r.zhi }; });
  check(outline.n === 1 && outline.pts === 4, `the floor's outline is one square (${JSON.stringify(outline)})`);

  const cut = () => page.evaluate(() => new Promise(res => { const t = setTimeout(() => res(''), 180000); const a = window.kiri.api; a.platform.select(a.widgets.all()[0]); a.function.export(text => { clearTimeout(t); res(text); }); }));
  const read = text => {
    const parsed = P.parse(text, { machineUnits: 'mm' }), cuts = parsed.moves.filter(m => !m.rapid && Math.min(m.z, m.z0) < -0.01);
    const xs = cuts.map(m => m.x), ys = cuts.map(m => m.y);
    return { parsed, n: cuts.length, deepest: cuts.length ? Math.min(...cuts.map(m => m.z)) : 0, w: cuts.length ? Math.max(...xs) - Math.min(...xs) : 0, h: cuts.length ? Math.max(...ys) - Math.min(...ys) : 0 };
  };
  let r = read(await cut());
  check(r.n > 10, `the V-bit carves (${r.n} cutting moves)`);
  check(Math.abs(r.deepest + 8) < 0.05, `no deeper than the floor, Z -8 (${r.deepest.toFixed(3)})`);
  check(r.w > 30 && r.w <= 40.01 && r.h > 30 && r.h <= 40.01, `inside the 40 mm recess (${r.w.toFixed(2)} x ${r.h.toFixed(2)})`);
  check(!P.routerOffCut(r.parsed) && !P.rapidAcross(r.parsed), 'router on, no rapid in the wood');

  // a straight bit: the floor cleared down to
  await page.evaluate(() => { const a = window.kiri.api, s = a.conf.get(), o = s.process.ops.find(o => o.type === 'engrave'), f = s.tools.find(t => t.type === 'endmill' && (t.metric ? t.flute_diam : t.flute_diam * 25.4) <= 6.4); o.tool = f.id; a.conf.save(); });
  r = read(await cut());
  check(r.n > 10 && Math.abs(r.deepest + 8) < 0.05, `a straight bit clears down to the floor (${r.n} moves, ${r.deepest.toFixed(3)})`);
  check(r.w <= 40.01 && r.h <= 40.01, `inside the recess (${r.w.toFixed(2)} x ${r.h.toFixed(2)})`);

  // picked again: a click on the floor drops it, and nothing is cut
  await page.evaluate(() => document.querySelector('#oplist .swarf-op-engrave button').click()); await wait(800);
  await click(); await wait(1500);
  await page.keyboard.press('Escape'); await wait(400);
  const left = await page.evaluate(() => { const a = window.kiri.api, w = a.widgets.all()[0], o = a.conf.get().process.ops.find(o => o.type === 'engrave'); return (o.surfaces[w.id] || []).length; });
  check(left === 0, `a second click drops the floor (${left} left)`);
  check(/no faces picked/.test((await card()).sum || '') || (await page.evaluate(() => [...document.querySelectorAll('#oplist .swarf-op-sum')].some(e => /no faces picked/.test(e.textContent)))), 'the step line says no faces picked yet');
  r = read(await cut());
  check(r.n === 0, `nothing picked, nothing cut (${r.n})`);
  check(!errors.length, `no page errors (${errors.join(' | ')})`);
} catch (e) { check(false, 'threw: ' + e.message); }
await browser.close();
console.log(bad.length ? `engrave faces: ${bad.length} failed` : 'engrave faces: ok');
process.exit(bad.length ? 1 : 0);
