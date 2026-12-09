// Random student sheets through swarf's toolpaths; each case's G-code + what it used, for engage.py
//   node tools/fuzz_sheets.mjs URL OUTDIR CASES SEED   then: python3 tools/check_gcode_bites.py OUTDIR/cNNN.sbp --down D --dia DIA
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');
const [PAGE, OUT, CASES = '40', SEED = '1'] = process.argv.slice(2);
fs.mkdirSync(OUT, { recursive: true });
let seed = +SEED; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const pick = a => a[Math.floor(rnd() * a.length)], between = (a, b) => a + rnd() * (b - a);
const wait = ms => new Promise(r => setTimeout(r, ms));

function grid(w, d, c, h) {
  const nx = Math.round(w / c), ny = Math.round(d / c), H = (i, j) => (i < 0 || j < 0 || i >= nx || j >= ny) ? 0 : h((i + 0.5) * c, (j + 0.5) * c);
  const T = [], q = (a, b, cc, dd) => { T.push([a, b, cc], [a, cc, dd]); };
  for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) {
    const t = H(i, j); if (!t) continue;
    const x0 = i * c, x1 = x0 + c, y0 = j * c, y1 = y0 + c;
    q([x0, y0, t], [x1, y0, t], [x1, y1, t], [x0, y1, t]);
    q([x0, y0, 0], [x0, y1, 0], [x1, y1, 0], [x1, y0, 0]);
    const wall = (ax, ay, bx, by, nb) => { if (nb >= t) return; q([ax, ay, nb], [bx, by, nb], [bx, by, t], [ax, ay, t]); };
    wall(x1, y0, x1, y1, H(i + 1, j)); wall(x0, y1, x0, y0, H(i - 1, j));
    wall(x1, y1, x0, y1, H(i, j + 1)); wall(x0, y0, x1, y0, H(i, j - 1));
  }
  return T;
}
const stl = tris => { const b = new Uint8Array(84 + tris.length * 50), v = new DataView(b.buffer); v.setUint32(80, tris.length, true);
  tris.forEach((t, i) => t.flat().forEach((n, k) => v.setFloat32(84 + i * 50 + 12 + k * 4, n, true))); return [...b]; };

function sheet() {
  const T = Math.round(between(6, 19)), n = 1 + Math.floor(rnd() * 6), parts = [];
  let x = 0, y = 0, rowH = 0;
  const gap = pick([2, 4, 7, 10, 15, 25, 40]), cols = 1 + Math.floor(rnd() * 3);
  for (let k = 0; k < n; k++) {
    const w = Math.round(between(15, 60)), d = Math.round(between(12, 45)), kind = pick(['block', 'block', 'recess', 'hole', 'step', 'L']);
    if (k && k % cols === 0) { x = 0; y += rowH + gap; rowH = 0; }
    parts.push({ x, y, w, d, kind, rd: Math.round(between(1, T * 0.6)) });
    x += w + gap + Math.round(between(0, 8)); rowH = Math.max(rowH, d);
  }
  const W = Math.max(...parts.map(p => p.x + p.w)), D = Math.max(...parts.map(p => p.y + p.d));
  const h = (px, py) => {
    for (const p of parts) {
      const u = px - p.x, v = py - p.y; if (u < 0 || v < 0 || u > p.w || v > p.d) continue;
      const inner = u > p.w * 0.25 && u < p.w * 0.75 && v > p.d * 0.25 && v < p.d * 0.75;
      if (p.kind === 'recess' && inner) return T - p.rd;
      if (p.kind === 'hole' && inner) return 0;
      if (p.kind === 'step' && u > p.w / 2) return T - p.rd;
      if (p.kind === 'L' && u > p.w / 2 && v > p.d / 2) return 0;
      return T;
    }
    return 0;
  };
  return { T, gap, parts, W, D, tris: grid(Math.ceil(W) + 1, Math.ceil(D) + 1, 1, h) };
}

const browser = await puppeteer.launch({ executablePath: (await import('./chrome-path.mjs')).CHROME, headless: 'new',
  userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'swarf-fuzz-')), args: ['--window-size=1440,900'] });
const page = await browser.newPage(); await page.setViewport({ width: 1440, height: 900 });
const errors = []; page.on('pageerror', e => errors.push(e.message));
await page.goto(PAGE, { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForFunction(() => !!(window.kiri?.api?.conf && document.getElementById('op-add-list') && window.__swarfAutoTabs), { timeout: 120000, polling: 200 });
await wait(1500);
await page.evaluate(() => window.kiri.api.devices.select('ShopBot.Basic')); await wait(800);
const tools = await page.evaluate(() => window.kiri.api.conf.get().tools.filter(t => t.type === 'endmill' || t.type === 'ballmill').map(t => ({ id: t.id, name: t.name, type: t.type, dia: t.flute_diam * (t.metric ? 1 : 25.4) })).filter(t => t.dia >= 3 && t.dia <= 13));
console.log('tools', tools.map(t => t.name + ' ' + t.dia.toFixed(2)).join(' | '));
for (let c = 1; c <= +CASES; c++) {
  const s = sheet(), tool = pick(tools), units = pick(['mm', 'mm', 'in']);
  const plan = { ops: pick([['rough'], ['rough'], ['rough', 'outline'], ['outline']]), down: +between(1.5, Math.min(8, tool.dia * 1.2)).toFixed(2),
    step: +between(0.25, 0.7).toFixed(2), flats: rnd() < 0.6, depthFirst: rnd() < 0.6, leave: pick([0, 0, 0.5]), tabs: rnd() < 0.5 };
  const meta = { case: c, seed: +SEED, sheet: { T: s.T, gap: s.gap, parts: s.parts }, tool, units, plan };
  try {
    await page.evaluate(u => { const sel = window.kiri.api.ui.units; if (sel && sel.value !== u) { sel.value = u; sel.dispatchEvent(new Event('change', { bubbles: true })); } }, units);
    await page.evaluate(b => { const a = window.kiri.api; a.platform.clear(); a.platform.load_files([new File([new Uint8Array(b)], 'sheet.stl')]); }, stl(s.tris));
    await page.waitForFunction(() => !!document.querySelector('.swarf-stl-units'), { timeout: 20000 }).catch(() => {});
    await page.evaluate(() => { const r = [...document.querySelectorAll('.swarf-stl-units input[type=radio]')].find(r => r.value === 'mm'); if (r && !r.checked) r.click(); });
    await wait(500);
    await page.evaluate(() => [...document.querySelectorAll('.swarf-stl-units button')].find(b => b.textContent.trim() === 'done')?.click());
    await page.waitForFunction(() => window.kiri.api.widgets.all().length === 1 && window.kiri.api.widgets.all()[0].mesh, { timeout: 30000 });
    await wait(800);
    await page.evaluate(p => {
      const a = window.kiri.api, st = a.conf.get(); st.process.ops = []; st.process.camDepthFirst = p.plan.depthFirst;
      for (const t of p.plan.ops) [...document.getElementById('op-add-list').children].find(e => e.innerText.trim().toLowerCase() === t)?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      for (const o of st.process.ops) { o.tool = p.tool.id; o.down = p.plan.down; if (o.type === 'rough') { o.step = p.plan.step; o.flats = p.plan.flats; o.leave = p.plan.leave; } }
      a.platform.deselect(); for (const w of a.widgets.all()) a.platform.select(w, true);
      a.conf.save(); a.event.emit('cam.op.render');
    }, meta);
    await wait(600);
    if (plan.tabs) { await page.evaluate(() => document.getElementById('swarf-autotabs-go')?.click()); await wait(1500); }
    meta.size = await page.evaluate(() => { const w = window.kiri.api.widgets.all()[0]; const bb = new window.THREE.Box3().setFromObject(w.mesh); return [bb.max.x - bb.min.x, bb.max.z - bb.min.z, bb.max.y - bb.min.y].map(v => +v.toFixed(1)); });
    meta.tabs = await page.evaluate(() => (window.kiri.api.widgets.annotate(window.kiri.api.widgets.all()[0].id).tab || []).length);
    meta.opsNow = await page.evaluate(() => window.kiri.api.conf.get().process.ops.map(o => [o.type, o.down, o.tool, o.step]));
    await page.evaluate(() => { window.__done = null; const e = window.kiri.api.event; e.on('preview.end', () => window.__done = window.__done || 'ok'); e.on('preview.error', x => window.__done = 'error ' + x); document.getElementById('act-paths')?.click(); });
    await page.waitForFunction(() => !!window.__done, { timeout: 300000, polling: 500 });
    meta.done = await page.evaluate(() => window.__done);
    meta.minutes = await page.evaluate(() => document.getElementById('oplist')?.innerText.match(/(\d+ h )?\d+ min/g));
    const text = await page.evaluate(() => new Promise(res => window.kiri.api.function.export(g => res(typeof g === 'string' ? g : (g?.gcode || String(g))))));
    await page.evaluate(() => window.kiri.api.view.set_arrange()); await wait(500);
    fs.writeFileSync(`${OUT}/c${String(c).padStart(3, '0')}.sbp`, text);
  } catch (e) { meta.error = String(e.message).slice(0, 200); }
  meta.pageErrors = errors.splice(0);
  fs.writeFileSync(`${OUT}/c${String(c).padStart(3, '0')}.json`, JSON.stringify(meta));
  console.log('case', c, plan.ops.join('+'), tool.name, 'down', plan.down, 'df', plan.depthFirst, 'parts', s.parts.length, 'gap', s.gap, units, meta.error || meta.done);
}
// a headless browser can hang on close after a long run: the cases are written, so leave
await Promise.race([browser.close(), wait(10000)]);
process.exit(0);
