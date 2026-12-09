// The jog pad never moves (Phil 12-09: "when we are hitting jog buttons they never move to make room for
// other information"). Control on a fake USB ShopBot (probe_direct_ui's harness); every animation frame
// the pad's place is read while the panel goes through what it shows around it: connect, messages short
// and long, jog presses, step and speed changes, zero x y / z (keep zero, go-to), the z plate guide, a
// file loaded, disconnect / reconnect. Any move over 0.5 px fails, naming what changed height above it.
//   node tools/shopbot/probe_jog_still.mjs [url]
import puppeteer from 'puppeteer-core';
import { readFileSync } from 'node:fs';
import { CHROME } from '../chrome-path.mjs';
const PAGE = process.argv[2] || 'http://localhost:8080/kiri/';
const direct = readFileSync(new URL('./probe_direct_ui.mjs', import.meta.url), 'utf8');
const fakeUsb = direct.slice(direct.indexOf('const fakeUsb = `') + 17, direct.indexOf('})();`;') + 5);
const stub = readFileSync(new URL('./stub-card.cjs', import.meta.url), 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));
let fail = 0;
const check = (ok, what) => { console.log(ok ? 'ok  ' : 'FAIL', what); if (!ok) fail++; };
const SIZES = (process.env.SIZES || '1440x900,1280x800,1920x1080').split(',').map(s => s.split('x').map(Number));
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--window-size=1920,1080', '--use-angle=metal'] });
try {
  for (const [W, H] of SIZES) {
    const page = await browser.newPage();
    await page.setViewport({ width: W, height: H });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.evaluateOnNewDocument(stub + fakeUsb);
    await page.goto(PAGE, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForFunction(() => window.__swarfRun && window.kiri && window.kiri.api, { timeout: 60000 });
    await page.evaluate(() => window.kiri.api.devices.select('ShopBot.Basic'));
    await wait(1500);
    await page.evaluate(() => window.__swarfRun.open());
    await page.waitForFunction(() => { const m = window.__swarfRun.state.machine; return m && m.state.connected; }, { timeout: 30000 });
    await wait(1200);
    // the watcher: the pad's box each frame; on a move, the heights of everything in the panel that sits above it
    await page.evaluate(() => {
      const pad = () => document.querySelector('#swarf-run .sr-pad');
      const sig = () => { const p = pad(); if (!p || !p.offsetParent) return null; const r = p.getBoundingClientRect(); return [r.left, r.top]; };
      const above = () => { const p = pad(); const out = {}; if (!p) return out; const pr = p.getBoundingClientRect();
        for (const e of document.querySelectorAll('#swarf-run *')) { if (!e.offsetParent || e.contains(p) || p.contains(e)) continue; const r = e.getBoundingClientRect(); if (r.bottom <= pr.top + 1 && r.height > 0) out[(e.className && typeof e.className === 'string' ? '.' + e.className.split(' ')[0] : e.tagName) + (e.textContent || '').trim().slice(0, 20).replace(/\s+/g, ' ')] = Math.round(r.height); }
        return out; };
      window.__jw = { base: sig(), baseAbove: above(), moves: [], what: '' };
      const tick = () => {
        const s = sig(), b = window.__jw.base;
        if (s && b && (Math.abs(s[0] - b[0]) > 0.5 || Math.abs(s[1] - b[1]) > 0.5)) {
          const now = above(), was = window.__jw.baseAbove, diff = [];
          for (const k of new Set([...Object.keys(now), ...Object.keys(was)])) if (now[k] !== was[k]) diff.push(`${k}: ${was[k] ?? '-'} → ${now[k] ?? '-'}`);
          if (window.__jw.moves.length < 40) window.__jw.moves.push({ what: window.__jw.what, dx: +(s[0] - b[0]).toFixed(1), dy: +(s[1] - b[1]).toFixed(1), diff: diff.slice(0, 6) });
          window.__jw.base = s; window.__jw.baseAbove = now;
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    const step = async (what, fn, ms = 700) => { await page.evaluate(w => { window.__jw.what = w; }, what); await fn(); await wait(ms); };
    const click = sel => page.evaluate(s => document.querySelector(s)?.click(), sel);
    const btn = (scope, text) => page.evaluate((sc, t) => [...document.querySelectorAll(sc + ' button')].find(b => b.textContent.trim() === t)?.click(), scope, text);
    const padBtns = await page.evaluate(() => [...document.querySelectorAll('#swarf-run .sr-pad button')].map(b => b.textContent.trim()));
    const press = async (i, ms) => { const r = await page.evaluate(i => { const b = document.querySelectorAll('#swarf-run .sr-pad button')[i]; const q = b.getBoundingClientRect(); return [q.left + q.width / 2, q.top + q.height / 2]; }, i);
      await page.mouse.move(r[0], r[1]); await page.mouse.down(); await wait(ms); await page.mouse.up(); };
    await step('a short message', () => page.evaluate(() => window.__swarfRun.tell('ok', 'good')));
    await step('a long message', () => page.evaluate(() => window.__swarfRun.tell('This is a much longer message that a real situation might put here, to see whether it wraps onto two or three lines and pushes the jog buttons down the panel when it does so.', 'bad')));
    await step('message cleared', () => page.evaluate(() => window.__swarfRun.tell('', '')));
    for (let i = 0; i < padBtns.length; i++) await step(`jog press ${padBtns[i]}`, () => press(i, 250), 900);
    const rows = await page.evaluate(() => [...document.querySelectorAll('#swarf-run .sr-modes')].map(r => [...r.querySelectorAll('button')].map(b => b.textContent.trim())));
    for (const [ri, row] of rows.entries()) for (const t of row) await step(`mode ${t}`, () => page.evaluate((ri, t) => [...document.querySelectorAll('#swarf-run .sr-modes')[ri].querySelectorAll('button')].find(b => b.textContent.trim() === t)?.click(), ri, t), 400);
    await step('jog after modes', () => press(1, 300), 900);
    await step('zero x y', () => click('#swarf-run .sr-zrow button'), 1200);
    await step('zero z', () => btn('#swarf-run .sr-zrow', 'zero z'), 1200);
    await step('jog after zero', () => press(1, 300), 1200);
    await step('z plate open', () => btn('#swarf-run .sr-zrow', 'z plate'), 900);
    await step('z plate closed', () => page.keyboard.press('Escape'), 900);
    await step('file loaded', () => page.evaluate(() => {
      const t = "'swarf test\nSA\nMS,1,0.5\nJ3,0,0,0.5\nM3,1,1,-0.1\nM3,2,1,-0.1\nJZ,0.5\n";
      return window.__swarfRun.loadProgram ? window.__swarfRun.loadProgram(t, 'test.sbp') : null;
    }), 2000);
    await step('jog with a file', () => press(1, 300), 1200);
    await step('disconnect', () => page.evaluate(() => document.querySelector('#swarf-run .sr-conn button')?.click()), 1500);
    await step('reconnect', () => page.evaluate(() => [...document.querySelectorAll('#swarf-run .sr-conn button')].find(b => b.textContent.trim() === 'connect')?.click()), 2500);
    const r = await page.evaluate(() => window.__jw);
    console.log(`  ${W}x${H}: pad buttons ${padBtns.join(' ')}`);
    for (const m of r.moves) console.log(`    moved ${m.dx},${m.dy} at "${m.what}": ${m.diff.join(' | ')}`);
    check(r.moves.length === 0, `${W}x${H}: the jog pad stays put (${r.moves.length} moves)`);
    check(!errors.length, `${W}x${H}: no page errors (${errors.slice(0, 2).join(' | ')})`);
    await page.close();
  }
} finally {
  await browser.close();
}
console.log(fail ? `\njog still: ${fail} FAILED` : '\njog still: ok');
process.exit(fail ? 1 : 0);
