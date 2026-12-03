// Time left while a job runs (12-03): big in control's program box, in the tab's title, following the feed
// override, learning the machine's real speed, saying paused, and gone (title back) when the job ends.
//   node tools/probe_time_left.mjs [url]     (OUT=dir saves screenshots)
import puppeteer from 'puppeteer-core';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROME } from './chrome-path.mjs';
const PAGE = process.argv[2] || 'http://localhost:8080/kiri/';
const OUT = process.env.OUT || '';
const wait = ms => new Promise(r => setTimeout(r, ms));
const errors = [], bad = [];
const check = (ok, what) => { console.log(ok ? 'ok  ' : 'FAIL', what); if (!ok) bad.push(what); };
// "12 min left" / "1 h 5 min left" / "40 s left" -> seconds
const secs = t => { let s = 0; const h = /(\d+) h/.exec(t), m = /(\d+) min/.exec(t), x = /(\d+) s\b/.exec(t); if (h) s += 3600 * h[1]; if (m) s += 60 * m[1]; if (x) s += +x[1]; return s; };
const browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', protocolTimeout: 240000, userDataDir: mkdtempSync(join(tmpdir(), 'swarf-timeleft-')), args: ['--window-size=1500,960', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.on('pageerror', e => errors.push(e.message));
  await page.evaluateOnNewDocument(() => { try { localStorage.setItem('swarf_phone_mode', 'off'); } catch (e) {} });
  const shot = async what => { if (OUT) { await wait(300); await page.screenshot({ path: join(OUT, `time-left-${what}.png`) }); } };
  await page.goto(PAGE, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => !!(window.kiri?.api?.platform?.load_svg && window.__swarfRun && window.SwarfEstimate), { timeout: 90000, polling: 200 });
  await wait(1500);
  await page.evaluate(() => window.kiri.api.devices.select('ShopBot.Basic'));
  await wait(800);
  await page.evaluate(() => { const a = window.kiri.api; for (const w of a.widgets.all()) a.platform.delete(w); a.platform.load_svg('<svg xmlns="http://www.w3.org/2000/svg" width="1200mm" height="600mm" viewBox="0 0 1200 600">' + [150, 450, 750, 1050].flatMap(x => [150, 450].map(y => `<circle cx="${x}" cy="${y}" r="140" fill="black"/>`)).join('') + '</svg>', 'circle.svg'); });
  await wait(800);
  await page.evaluate(() => { const el = Array.from(document.getElementById('op-add-list').children).find(c => c.innerText.trim().toLowerCase() === 'outline'); el?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await wait(400);
  await page.evaluate(() => new Promise(res => { window.kiri.api.event.on('preview.end', res); document.getElementById('act-paths')?.click(); setTimeout(res, 60000); }));
  await wait(500);
  await page.click('#swarf-step-run');
  await page.waitForFunction(() => window.__swarfRun.state.prog && window.__swarfRun.state.machine, { timeout: 60000 });
  await wait(1200);
  const title0 = await page.title();
  check(await page.evaluate(() => getComputedStyle(document.querySelector('#swarf-run .sr-left')).display === 'none'), 'no time left shown before a job');
  // a cut on the simulator, running 1.5 x faster than the estimate expects (so the learning shows)
  await page.evaluate(() => [...document.querySelectorAll('#swarf-run .sr-actions button')].find(b => b.textContent.trim() === 'cut' && b.offsetParent).click());
  await wait(800);
  await page.evaluate(() => { window.__swarfRun.state.simRate = 1.5; const c = document.querySelector('#swarf-run .sr-card'); for (const b of c.querySelectorAll('input[type=checkbox]')) { b.checked = true; b.dispatchEvent(new Event('change')); } c.querySelector('.row .go').click(); });
  await page.waitForFunction(() => window.__swarfRun.state.machine.state.running, { timeout: 30000 });
  await wait(3500);
  const read = () => page.evaluate(() => { const q = s => document.querySelector('#swarf-run .sr-left ' + s); const box = document.querySelector('#swarf-run .sr-left');
    return { s: +box.dataset.s, shown: getComputedStyle(box).display !== 'none', big: q('.big').textContent, sub: q('.sub').textContent, bar: parseFloat(q('.bar i').style.width) || 0, title: document.title, fs: parseFloat(getComputedStyle(q('.big')).fontSize) }; });
  const a = await read();
  await shot('running');
  check(a.shown && /left$/.test(a.big) && secs(a.big) > 60 && a.fs >= 30, `big in the program box: "${a.big}" (${a.fs}px), "${a.sub}"`);
  check(/^done about \d{1,2}:\d{2}/.test(a.sub), `when it will be done, by the clock: "${a.sub}"`);
  check(/left · cutting — swarf$/.test(a.title), `the tab's title: "${a.title}"`);
  const box = await page.evaluate(() => { const r = document.querySelector('#swarf-run .sr-left').getBoundingClientRect(); return { top: r.top, bottom: r.bottom, w: r.width }; });
  check(box.bottom <= 900 && box.w > 150, `in view (${Math.round(box.top)}..${Math.round(box.bottom)} px)`);
  // the feed override: 150 % takes about a third off what is left
  const before = secs(a.big);
  await page.evaluate(async () => { for (let i = 0; i < 10; i++) { [...document.querySelectorAll('#swarf-run .sr-ovr button')].find(b => b.textContent === '+5%').click(); await new Promise(r => setTimeout(r, 30)); } });
  await wait(2200);
  const b = await read();
  const ratio = b.s / a.s;
  check(ratio > 0.55 && ratio < 0.78 && /at 150%/.test(b.sub), `at 150 % feed what is left drops to ${(ratio * 100).toFixed(0)} % ("${b.big}", "${b.sub}")`);
  // learning: after a minute of moves the clock runs at the machine's real pace (about 1 s per s)
  await wait(55000);
  const c1 = await read(); const t1 = Date.now();
  await wait(12000);
  const c2 = await read(); const dt = (Date.now() - t1) / 1000;
  const pace = (c1.s - c2.s) / dt;
  check(pace > 0.6 && pace < 1.45, `it learns the machine's pace: ${pace.toFixed(2)} s of "left" per real second ("${c1.big}" -> "${c2.big}")`);
  // pause
  await page.evaluate(() => [...document.querySelectorAll('#swarf-run .sr-actions button')].find(b => b.textContent.trim() === 'pause' && b.offsetParent).click());
  await wait(2500);
  const p = await read();
  await shot('paused');
  check(/^paused · .* left — swarf$/.test(p.title) && /paused/.test(p.sub), `paused: "${p.title}", "${p.sub}"`);
  // stop: the title comes back, the box goes
  await page.evaluate(() => { const S = window.__swarfRun.state; S.userStopped = true; S.machine.stop(); });
  await wait(2500);
  const e = await read();
  check(!e.shown && e.title === title0, `after the job: hidden, the title back ("${e.title}")`);
} finally {
  await browser.close();
  console.log(errors.length ? 'PAGE ERRORS:\n' + errors.join('\n') : 'no page errors');
  console.log(bad.length ? `FAIL (${bad.length})` : 'time left: ok');
  process.exitCode = errors.length || bad.length ? 1 : 0;
}
