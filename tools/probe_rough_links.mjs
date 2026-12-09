// Rough's links stay in wood it has cleared (Phil 12-08, horse_Handle2: rough at 7 mm steps then contour; a thin
// wall stood between two handles). Rough clears a ring around each part and leaves the wood between them; Kiri's
// travel check knew only the parts' shadow, so the link from one part's last level to the next part's first fed
// 30-40 mm through solid wood at full depth. Four blocks 40 mm apart, rough 7 mm steps, depth first on and off:
//   - no move below the board's top passes over wood more than the rings' reach from every block
//   - still cut to the bottom
//   node tools/probe_rough_links.mjs [url]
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

// four 30 x 15 x 14 mm blocks, 40 mm apart each way, one solid (a student's sheet of parts)
const B = [[0, 0], [70, 0], [0, 55], [70, 55]], W = 30, D = 15, Hh = 14;
// the fuzz case (12-08): a 29 x 22 part with a hole and a 35 x 36 block 15 mm beyond it, 18 mm thick; with a
// 5/16 bit their outline grooves touch, so what a layer clears is one region and the link to the second part's
// top fed up through the wall between them
const TIGHT = stl(grid(36, 74, 1, (x, y) => (x < 29 && y < 22 && !(x > 7.25 && x < 21.75 && y > 5.5 && y < 16.5)) || (x < 35 && y > 37 && y < 73) ? 18 : 0));
const BLOCKS = stl(grid(100, 70, 1, (x, y) => B.some(([bx, by]) => x > bx && x < bx + W && y > by && y < by + D) ? Hh : 0));
const reachOf = (x, y) => Math.min(...B.map(([bx, by]) => Math.hypot(Math.max(bx - x, 0, x - bx - W), Math.max(by - y, 0, y - by - D))));

// how deep each sideways move bites into wood still standing (under the bit's middle 60%), measured against
// the wood as it stood when the move began; the top of the board is Z 0
function worstBite(moves, dia) {
  const G = 0.5, R = dia / 2, r = Math.ceil(R / G), core = (0.6 * R) ** 2, full = R * R;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const m of moves) { x0 = Math.min(x0, m.x0, m.x); y0 = Math.min(y0, m.y0, m.y); x1 = Math.max(x1, m.x0, m.x); y1 = Math.max(y1, m.y0, m.y); }
  x0 -= R + 2; y0 -= R + 2; const W = Math.ceil((x1 + R + 2 - x0) / G), H = Math.ceil((y1 + R + 2 - y0) / G), top = new Float32Array(W * H);
  let worst = 0, at = null;
  for (const m of moves) {
    if (Math.max(m.z0, m.z) >= 0) continue;
    const L = Math.hypot(m.x - m.x0, m.y - m.y0), n = Math.max(1, Math.ceil(L / G)), pts = [];
    let bite = 0;
    for (let k = 0; k <= n; k++) {
      const t = k / n, px = m.x0 + (m.x - m.x0) * t, py = m.y0 + (m.y - m.y0) * t, pz = m.z0 + (m.z - m.z0) * t;
      const ci = Math.round((px - x0) / G), cj = Math.round((py - y0) / G); pts.push([ci, cj, pz]);
      if (m.rapid || L < dia * 0.5) continue;
      // the depth over at least 1 mm2 of the bit's middle: a sliver where two grooves' round corners meet is not a wall
      const bs = [];
      for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) { if ((i * i + j * j) * G * G > core) continue; bs.push(top[(cj + j) * W + ci + i] - pz); }
      bs.sort((a, b) => b - a); const b4 = bs[Math.min(bs.length - 1, Math.round(1 / (G * G)) - 1)]; if (b4 > bite) bite = b4;
    }
    for (const [ci, cj, pz] of pts) for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) { if ((i * i + j * j) * G * G > full) continue; const q = (cj + j) * W + ci + i; if (top[q] > pz) top[q] = pz; }
    if (bite > worst) { worst = bite; at = m; }
  }
  return { worst, at: at && [at.line, at.x0, at.y0, at.z0, at.x, at.y, at.z].map(v => +(+v).toFixed(2)) };
}

const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', userDataDir: mkdtempSync(join(tmpdir(), 'swarf-links-')), args: ['--window-size=1440,900'] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(PAGE, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => !!(window.kiri?.api?.conf && document.getElementById('op-add-list') && document.getElementById('swarf-material-select')), { timeout: 90000, polling: 200 });
  await wait(1500);
  await page.evaluate(() => window.kiri.api.devices.select('ShopBot.Basic'));
  await wait(800);
  const shut = async () => { for (let k = 0; k < 6; k++) { await wait(500); await page.evaluate(() => { const r = [...document.querySelectorAll('.swarf-stl-units input[type=radio]')].find(r => r.value === 'mm'); if (r && !r.checked) r.click(); [...document.querySelectorAll('.swarf-stl-units button')].find(b => b.textContent === 'done')?.click(); }); } await wait(1200); };
  const load = async bytes => { await page.evaluate(b => { const a = window.kiri.api; a.platform.clear(); a.platform.load_files([new File([new Uint8Array(b)], 'blocks.stl')]); }, bytes); await wait(1500); await shut(); };
  await page.evaluate(b => { const a = window.kiri.api; a.platform.clear(); a.platform.load_files([new File([new Uint8Array(b)], 'blocks.stl')]); }, BLOCKS);
  await wait(1500); await shut();
  const size = await page.evaluate(() => { const w = window.kiri.api.widgets.all()[0]; const b = new window.THREE.Box3().setFromObject(w.mesh); return [b.max.x - b.min.x, b.max.y - b.min.y, b.max.z - b.min.z].map(v => +v.toFixed(1)); });
  check(size[0] === 100 && size[1] === 14, `the four blocks load as one part (${size})`);
  const run = async (depthFirst, kind = 'rough', tool = 1102, down = 7) => {
    await page.evaluate(([df, kind, tool, down]) => {
      const a = window.kiri.api, s = a.conf.get(); s.process.ops = []; s.process.camDepthFirst = df;
      [...document.getElementById('op-add-list').children].find(e => e.innerText.trim().toLowerCase() === kind)?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      const r = s.process.ops.find(o => o.type === kind); r.down = down; r.tool = s.tools.some(t => t.id === tool) ? tool : r.tool;
      a.platform.deselect(); for (const w of a.widgets.all()) a.platform.select(w, true);
      a.conf.save(); a.event.emit('cam.op.render');
    }, [depthFirst, kind, tool, down]);
    await wait(1000);
    await page.evaluate(() => { window.__done = null; const e = window.kiri.api.event; e.on('preview.end', () => window.__done = window.__done || 'ok'); e.on('preview.error', x => window.__done = 'error ' + x); document.getElementById('act-paths')?.click(); });
    await page.waitForFunction(() => !!window.__done, { timeout: 300000, polling: 500 });
    const text = await page.evaluate(() => new Promise(res => window.kiri.api.function.export(g => res(typeof g === 'string' ? g : (g?.gcode || String(g))))));
    await page.evaluate(() => window.kiri.api.view.set_arrange()); await wait(800);
    const mv = P.parse(text).moves, dia = await page.evaluate(() => { const s = window.kiri.api.conf.get(); const r = s.process.ops.find(o => o.type === 'rough' || o.type === 'outline'); return s.tools.find(t => t.id === r.tool).flute_diam * (s.tools.find(t => t.id === r.tool).metric ? 1 : 25.4); });
    // the rings reach the bit's width plus a little out from a block; past 2.5 widths is wood rough never cleared
    const far = 2.5 * dia, wild = [];
    for (const m of mv) {
      if (Math.max(m.z0, m.z) >= -0.5) continue;
      for (let t = 0; t <= 1; t += 0.05) { const x = m.x0 + (m.x - m.x0) * t, y = m.y0 + (m.y - m.y0) * t; if (reachOf(x, y) > far) { wild.push(m); break; } }
    }
    const wb = worstBite(mv, dia);
    return { bite: wb.worst, biteAt: wb.at, wild: wild.length, first: wild[0] && [wild[0].line, wild[0].x0, wild[0].y0, wild[0].z0, wild[0].x, wild[0].y, wild[0].z].map(v => +(+v).toFixed(2)), lo: Math.min(...mv.map(m => m.z)), dia };
  };
  let sheet = 'four';
  for (const [df, kind, want = 'four'] of [[true, 'rough'], [false, 'rough'], [true, 'outline'], [false, 'outline'], [true, 'outline', 'tight'], [false, 'outline', 'tight'], [true, 'rough', 'tight']]) {
    if (want !== sheet) { await load(want === 'tight' ? TIGHT : BLOCKS); sheet = want; }
    const r = sheet === 'tight' ? await run(df, kind, 1008, 2.55) : await run(df, kind);
    const limit = sheet === 'tight' ? 2.9 : 7.35;
    if (sheet === 'four') check(r.wild === 0, `${kind}, depth first ${df ? 'on' : 'off'}: no move below the top through wood it left (${r.wild}${r.first ? ', first ' + r.first.join(' ') : ''})`);
    check(r.bite <= limit, `${sheet === 'tight' ? 'two blocks 10 mm apart, ' : ''}${kind}, depth first ${df ? 'on' : 'off'}: no move bites more than the step-down into standing wood (${r.bite.toFixed(2)}${r.bite > limit ? ' at ' + r.biteAt.join(' ') : ''})`);
    if (sheet === 'four') check(r.lo <= -13.9 && r.lo >= -14.6, `${kind}, depth first ${df ? 'on' : 'off'}: still to the bottom (${r.lo.toFixed(2)} for 14)`);
  }
} finally {
  await browser.close();
}
check(errors.length === 0, `no page errors${errors.length ? ': ' + errors.slice(0, 3).join(' / ') : ''}`);
console.log(bad.length ? `rough links: ${bad.length} FAIL` : 'rough links: ok');
process.exit(bad.length ? 1 : 0);
