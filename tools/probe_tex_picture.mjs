// probe_tex_picture: your own picture as a TEX texture. A part, a mark over its whole top, the
// picture fill; two PNGs brought through the card's picture… button: one that already tiles (fur,
// made on a torus) and a lamp-lit crop that does not. Checks: the picture lands in the fill, the tile is
// sized for the bit, the seam is said (kept / blended), and toolpaths + an exported file come out.
// Usage: node tools/probe_tex_picture.mjs http://127.0.0.1:PORT/swarf-app/
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { CHROME } from './chrome-path.mjs';
import C from '../web/kiri/swarf-tex-core.mjs';
const PAGE = process.argv[2] || 'http://127.0.0.1:8080/swarf-app/';
const OUT = process.env.OUT || fs.mkdtempSync((process.env.TMPDIR || '/tmp/') + 'swarf-texpic-');
fs.mkdirSync(OUT, { recursive: true });
const wait = ms => new Promise(r => setTimeout(r, ms));
const bad = [], errors = [];
const check = (ok, what) => { console.log(ok ? 'ok  ' : 'FAIL', what); if (!ok) bad.push(what); };

// ── fixtures: fur by line integral convolution of noise along a smooth flow, on a torus (it tiles) ──
function fur(N, seed, light = 0) {
  const noise = new Float32Array(N * N);
  for (let k = 0; k < N * N; k++) noise[k] = C.hash3(k % N, (k / N) | 0, 0, seed);
  const T = a => [Math.cos(a * 2 * Math.PI / N) * 2, Math.sin(a * 2 * Math.PI / N) * 2], ang = new Float32Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) { const [a, b] = T(i), [c, d] = T(j); ang[j * N + i] = 2.5 * C.perlin2(a + c * 0.7 + 5, b + d * 0.7 - 3, seed) + 1.8 * C.perlin2(a * 2 + d, b * 2 - c, seed + 1); }
  const w = x => ((Math.round(x) % N) + N) % N, g = new Uint8Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    let acc = 0, n = 0;
    for (const dir of [1, -1]) { let x = i, y = j; for (let s = 0; s < 9; s++) { const a = ang[w(y) * N + w(x)]; x += dir * Math.cos(a); y += dir * Math.sin(a); acc += noise[w(y) * N + w(x)]; n++; } }
    const v = (0.5 + (acc / n - 0.5) * 3.2) * (1 - light) + light * i / N;
    g[j * N + i] = Math.max(0, Math.min(255, v * 255));
  }
  return g;
}
function png(file, g, W, H, x0 = 0, y0 = 0, w = W, h = H) {
  const raw = Buffer.alloc((w + 1) * h);
  for (let j = 0; j < h; j++) { raw[j * (w + 1)] = 0; for (let i = 0; i < w; i++) raw[j * (w + 1) + 1 + i] = g[(y0 + j) * W + x0 + i]; }
  const crcT = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcT[n] = c >>> 0; }
  const crc = b => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 0;
  fs.writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
  return file;
}
const furA = png(`${OUT}/fur_tiles.png`, fur(256, 3), 256, 256);
const big = fur(384, 8, 0.45), furB = png(`${OUT}/fur_lit_crop.png`, big, 384, 384, 60, 90, 240, 240);

const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--window-size=1440,900'] });
const px = (page, x, y) => page.evaluate((x, y) => { const B = window.__swarfTex.state() || window.__swarfDraw.state(), r = document.querySelector('#swarf-draw svg').getBoundingClientRect(); return [r.left + B.ox + x * B.k, r.top + B.oy - y * B.k]; }, x, y);
async function drag(page, a, b, n = 10) {
  const [x0, y0] = await px(page, ...a), [x1, y1] = await px(page, ...b);
  await page.mouse.move(x0, y0); await page.mouse.down();
  for (let i = 1; i <= n; i++) { await page.mouse.move(x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n); await wait(15); }
  await page.mouse.up(); await wait(120);
}
const setField = (page, id, v) => page.evaluate((id, v) => { const i = document.getElementById(id); i.value = v; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); }, id, v);
// the card re-renders when its cut time comes back: a button found a moment before can be gone; try again
async function tap(page, sel) {
  for (let k = 0; ; k++) { try { await page.click(sel); return; } catch (e) { if (k > 6 || !/detached|not clickable|No node/i.test(String(e.message))) throw e; await wait(250); } }
}
const fillNow = page => page.evaluate(() => { const S = window.__swarfTex.state(), m = S.parts[S.sel].marks[S.mark], p = m.fill.params || {}; return { pattern: m.fill.pattern, tool: m.fill.tool, name: p.img && p.img.name, w: p.img && p.img.w, size: p.size, smooth: p.smooth, say: (document.getElementById('tx-say') || {}).textContent || '', row: (document.querySelector('.tx-picrow') || {}).textContent || '' }; });
async function bring(page, file) {
  const [chooser] = await Promise.all([page.waitForFileChooser({ timeout: 8000 }), tap(page, '#tx-pic-load')]);
  await chooser.accept([file]);
  await page.waitForFunction(n => { const S = window.__swarfTex.state(), m = S.parts[S.sel].marks[S.mark]; return m.fill.params && m.fill.params.img && m.fill.params.img.name === n; }, { timeout: 15000 }, file.split('/').pop());
  await wait(600);
}
try {
  const page = await browser.newPage();
  await page.setViewport({ width: +(process.env.W || 1440), height: +(process.env.H || 900) });
  page.on('pageerror', e => errors.push(`${e.message} ${(String(e.stack || '').split('\n')[1] || '').trim()}`));
  await page.goto(PAGE, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => !!(window.kiri?.api?.platform?.load_svg && window.__swarfDraw && window.__swarfTex && window.SwarfTexCore && document.getElementById('swarf-step-tex')), { timeout: 90000, polling: 200 });
  await wait(1500);
  await page.evaluate(() => window.kiri.api.devices.select('ShopBot.Basic'));
  await wait(800);
  await page.evaluate(() => { for (const w of window.kiri.api.widgets.all()) window.kiri.api.platform.delete(w); const s = window.kiri.api.conf.get(); s.process.ops = []; window.kiri.api.conf.save(); try { localStorage.removeItem('swarf-tex-fill'); } catch (e) { } });
  await wait(300);
  await page.click('#swarf-step-draw');
  await page.waitForFunction(() => window.__swarfDraw.state(), { timeout: 5000 });
  await page.evaluate(() => { const S = window.__swarfDraw.state(), r = document.getElementById('sd-svg').getBoundingClientRect(); S.k = 2.2; S.ox = r.width / 2 - 165; S.oy = r.height / 2 + 110; });
  await page.keyboard.press('r');
  await setField(page, 'sd-pen-t', '19');
  await drag(page, [0, 0], [150, 100]);
  await page.click('#sd-done');
  await wait(1500);
  await page.click('#swarf-step-tex');
  await page.waitForFunction(() => window.__swarfTex.state(), { timeout: 5000 });
  await page.evaluate(() => { const S = window.__swarfTex.state(), r = document.getElementById('tx-svg').getBoundingClientRect(); S.k = 2.2; S.ox = r.width / 2 - 165; S.oy = r.height / 2 + 110; });
  await page.keyboard.press('g');
  { const [x, y] = await px(page, 20, 20); await page.mouse.click(x, y); await wait(300); }
  // the picture swatch is there and picks the picture fill (a sample until one is brought)
  const hasSw = await page.evaluate(() => !!document.querySelector('.tx-sw[data-pat="picture"]'));
  check(hasSw, 'a picture swatch among the patterns');
  await tap(page, '.tx-sw[data-pat="picture"]');
  await wait(500);
  let f = await fillNow(page);
  const bitSaid = await page.evaluate(() => [...document.querySelectorAll('#tx-card select')].map(s => s.selectedOptions[0] && s.selectedOptions[0].textContent).join(' | '));
  check(f.pattern === 'picture' && !f.name && /sample/.test(f.row) && /1\/8/.test(bitSaid), `the picture fill starts on the sample, 1/8 in ball (${JSON.stringify({ p: f.pattern, row: f.row, bits: bitSaid })})`);
  await page.screenshot({ path: `${OUT}/0_sample.png` });

  await bring(page, furA);
  f = await fillNow(page);
  check(f.name === 'fur_tiles.png' && f.w === 256, `fur_tiles.png lands in the fill at 256 px (${f.name}, ${f.w})`);
  check(/already tiles/.test(f.say) && /already tiles/.test(f.row), `a picture that tiles is kept as it is, and said (${f.say})`);
  check(f.size >= 20 && f.size <= 200, `the tile is sized for the bit: ${f.size} mm, smooth ${f.smooth}`);
  await wait(2500);
  await page.screenshot({ path: `${OUT}/1_fur_tiles.png` });
  const card1 = await page.evaluate(() => document.getElementById('tx-card').innerText);
  check(/About .* to cut/.test(card1), 'the card works out a cut time');

  await bring(page, furB);
  f = await fillNow(page);
  check(/blended/.test(f.say) && /blended/.test(f.row), `a lit crop has its edges blended so it tiles (${f.say})`);
  await wait(2500);
  await page.screenshot({ path: `${OUT}/2_fur_lit_crop.png` });

  // the controls: distort, deepest = light, fit to bit after a bit change keeps a sane tile
  await page.evaluate(() => { const d = document.querySelector('details.tx-more:not(.tx-edge)'); if (d) d.open = true; });
  await setField(page, 'tx-p-warp', '4');
  await page.evaluate(() => { const s = document.getElementById('tx-p-deep'); s.value = 'light'; s.dispatchEvent(new Event('change', { bubbles: true })); });
  await wait(400);
  const pr = await page.evaluate(() => { const S = window.__swarfTex.state(); return S.parts[S.sel].marks[S.mark].fill.params; });
  check(pr.warp === 4 && pr.deep === 'light' && pr.img && pr.img.name === 'fur_lit_crop.png', `distort and deepest take, the picture stays (${pr.warp}, ${pr.deep})`);
  await tap(page, '#tx-pic-fit'); await wait(400);
  f = await fillNow(page);
  check(f.size >= 20 && f.size <= 200, `fit to bit: ${f.size} mm`);
  await wait(2000);
  await page.screenshot({ path: `${OUT}/3_controls.png` });

  // done → the texture step → toolpaths → a file with cutting moves below the top
  await page.click('#tx-done').catch(() => page.evaluate(() => document.getElementById('tx-done')?.click()));
  await wait(1500);
  await page.evaluate(() => document.getElementById('act-paths')?.click());
  const pv = await page.evaluate(() => new Promise(res => { window.kiri.api.event.on('preview.end', () => res('preview.end')); window.kiri.api.event.on('preview.error', e => res('preview.error ' + e)); setTimeout(() => res('timeout'), 240000); }));
  check(pv === 'preview.end', `toolpaths finish (${pv})`);
  const gc = await page.evaluate(() => new Promise(res => { try { window.kiri.api.function.export(g => res(typeof g === 'string' ? g : (g?.gcode || String(g)))); } catch (e) { res(''); } setTimeout(() => res(''), 120000); }));
  const zs = [...gc.matchAll(/\bZ(-?[\d.]+)/g)].map(m => +m[1]);
  const cuts = gc.split('\n').filter(l => /^\s*(G1|M3)\b/.test(l)).length;
  check(cuts > 1000, `the exported file cuts the picture: ${cuts} cutting lines, ${gc.length} bytes`);
  const ops = await page.evaluate(() => window.kiri.api.conf.get().process.ops.map(o => o.type));
  check(ops.includes('texture'), `a texture step in the run (${ops.join(', ')})`);
  await page.screenshot({ path: `${OUT}/4_paths.png` });
} catch (e) {
  check(false, `the probe ran to its end (${String(e && e.message || e).split('\n')[0]})`);
} finally {
  check(!errors.length, `no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
  await browser.close();
  console.log(`\nprobe_tex_picture: ${bad.length ? bad.length + ' FAILED' : 'all ok'}  (shots in ${OUT})`);
  process.exit(bad.length ? 1 : 0);
}
