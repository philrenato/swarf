// The bank jog's lease (the Swarf Dial): the Planner ramps down to a lease end and ends the stream there, a moved
// end lets it speed up again, a stop keeps priority, and with no lease the stream is byte-for-byte what it was.
// Then DirectMachine.jogLease against the stand-in card. node tools/shopbot/test-lease.mjs
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { FakeCP210x, fakeUSB } from './fake-cp210x.mjs';
const require = createRequire(import.meta.url);
const C = require('../../web/kiri/swarf-shopbot-card.js');
const StubCard = require('./stub-card.cjs');
const unit = { x: 72.183661, y: 72.183661, z: 90.229567 };
const V0 = 10.16, RR = 5.08, K = 15.24 / RR, KSTOP = 50.8 / RR;
const mk = () => new C.Planner({ unit, rampSpeed: V0, rampRate: RR, startSpeed: 5 });

// ---- 1. no lease: the same bytes master's Planner made (sha256 of the stream, taken from master before the change)
{
  const stream = (p, ops) => Buffer.from([...p.items(ops, { x: 0, y: 0, z: 0 })]);
  const h = b => crypto.createHash('sha256').update(b).digest('hex');
  const job = [
    { x: 0, y: 0, z: 5, feed: 40, line: 1 }, { x: 20, y: 0, z: 5, feed: 40, line: 2 }, { x: 20, y: 0, z: -1, feed: 10, line: 3, cut: true },
    { x: 60, y: 0, z: -1, feed: 25, line: 4, cut: true }, { x: 60, y: 40, z: -1, feed: 25, line: 5, cut: true }, { out: 5, line: 6 },
    { dwell: 0.2, line: 7 }, { x: 0, y: 40, z: -1, feed: 25, line: 8, cut: true }, { x: 0, y: 0, z: 5, feed: 40, line: 9 }];
  const a = stream(mk(), job), b = stream(mk(), [{ x: 300, y: 0, z: 0, feed: 41.7, line: 0 }]);
  assert.equal(h(a), 'cf5f1c418b279b7fa744c53aea2aac9f5891da799f254f3c48d6cda7765f3121', 'a sample job is byte-identical to master');
  assert.equal(h(b), 'cfa1905447846755ad3df92e23c556f624bfd232d0e9a38469e51fd5f762d65c', 'a plain jog is byte-identical to master');
  console.log(`no lease: job ${a.length} bytes and jog ${b.length} bytes identical to master`);
}

// ---- decoding a stream: per tick the X position (steps) and the speed (mm/s) it ran at
function* ticks(p, ops) {
  const it = p.items(ops, { x: 0, y: 0, z: 0 })[Symbol.iterator]();
  let reload = 0xFF00, dirs = 7, x = 0, data = 0, end = false;
  for (let r = it.next(); !r.done; r = it.next()) {
    const b = r.value;
    if (data) { data--; continue; }
    if (b === C.END) { yield { end: true, x }; return; }
    data = C.itemData(b);
    if (b & 0x40) {
      if (b < 0x60) { dirs = it.next().value; it.next(); it.next(); const hi = it.next().value, lo = it.next().value; reload = hi << 8 | lo; data = 0; }
      else if (b < 0x70) { reload = 0xF000 | (b & 0x0F) << 8 | it.next().value; data = 0; }
      continue;
    }
    const counts = 0x10000 - reload;
    if (b >> 1 & 1) x += (dirs & 1) ? 1 : -1;
    yield { x, v: (1 / unit.x) / (counts / C.TICK_HZ) };
  }
}
const jog = (target = 5000, feed = 41.7) => [{ x: target, y: 0, z: 0, feed, line: 0 }];
const E = mm => Math.round(mm * unit.x);

// ---- 2. a lease ends at its end, at the ramp speed, never past it
for (const mm of [0.01, 0.1, 1, 5, 20, 60]) {
  const p = mk();
  p.lease = { axis: 'x', dir: 1, end: E(mm) };
  let x = 0, vEnd = 0, vMax = 0, last = null;
  for (const t of ticks(p, jog())) { if (t.end) { last = t; break; } x = t.x; vEnd = t.v; vMax = Math.max(vMax, t.v); assert.ok(x <= E(mm), `${mm} mm: past the end by ${x - E(mm)} steps`); }
  assert.ok(last && last.end, `${mm} mm: the stream ends`);
  assert.equal(x, E(mm), `${mm} mm: ends exactly on the lease end`);
  assert.ok(p.lease.done, 'the lease says it is done');
  assert.ok(vEnd <= V0 * 1.06, `${mm} mm: ends at the ramp speed (${vEnd.toFixed(2)} mm/s)`);
  console.log(`lease ${mm} mm: ${x} steps, top ${vMax.toFixed(1)} mm/s, ends at ${vEnd.toFixed(1)} mm/s`);
}
// and the other way (X negative)
{
  const p = mk();
  p.lease = { axis: 'x', dir: -1, end: -E(15) };
  let x = 0;
  for (const t of ticks(p, jog(-5000))) { if (t.end) break; x = t.x; assert.ok(x >= -E(15), 'negative: not past the end'); }
  assert.equal(x, -E(15));
}

// ---- 3. moving the end on during the ramp-down: it speeds up again (no faster than the ramp), and ends at the new end
{
  const p = mk();
  p.lease = { axis: 'x', dir: 1, end: E(40) };
  const vs = []; let extended = false, vAt = 0, x = 0, endNow = E(40);
  for (const t of ticks(p, jog())) {
    if (t.end) break;
    x = t.x; vs.push(t.v);
    if (!extended && t.x >= E(34) && vs.length > 100) { extended = true; vAt = t.v; p.lease.end = endNow = E(34) + E(40); }   // 6 mm from the end, coming down
    assert.ok(x <= endNow, 'never past the end');
  }
  assert.ok(extended && vAt > V0 * 1.5, `it was coming down (${vAt.toFixed(1)} mm/s) when the end moved`);
  const after = vs.slice(vs.length - E(40) - E(6), vs.length);
  assert.equal(x, E(34) + E(40), 'ends at the new end');
  const i0 = vs.findIndex((v, i) => i > 0 && vs[i - 1] === vAt) + 1 || 0;
  const rise = Math.max(...vs.slice(i0)) - vAt;
  assert.ok(rise > 5, `it sped up again after the end moved (${rise.toFixed(1)} mm/s more)`);
  // no faster rise than the ramp: over any 100 ticks at most k * their distance (+ the card's 0.5 % reload steps)
  let worst = 0;
  for (let i = i0 + 100; i < vs.length; i++) worst = Math.max(worst, vs[i] - vs[i - 100] - K * 100 / unit.x);
  assert.ok(worst < 0.5, `speed rises along the ramp (over by ${worst.toFixed(3)} mm/s in 100 ticks)`);
  console.log(`extension mid ramp-down: ${vAt.toFixed(1)} mm/s -> up ${rise.toFixed(1)} mm/s, ends at ${(x / unit.x).toFixed(2)} mm`);
}
// a smaller end moved back is the driver's business (it never lowers it); the planner reads what it is given
// ---- 4. a stop keeps priority and its own ramp, short of the end
{
  const p = mk();
  p.lease = { axis: 'x', dir: 1, end: E(200) };
  let x = 0, stopped = false, xs = 0, vEnd = 0;
  for (const t of ticks(p, jog())) {
    if (t.end) break;
    x = t.x; vEnd = t.v;
    if (!stopped && x === E(60)) { p.stop(); stopped = true; xs = x; }
  }
  const run = (x - xs) / unit.x;
  assert.ok(stopped && run < 12 && x < E(200), `a stop ran on ${run.toFixed(1)} mm (kStop ramp), not to the lease end`);
  assert.ok(vEnd <= V0 * 1.06);
  console.log(`stop under a lease: ${run.toFixed(1)} mm`);
}
// ---- 5. a lease already used up ends at once; an end behind the bit moves nothing
{
  const p = mk();
  p.lease = { axis: 'x', dir: 1, end: 0 };
  const all = [...ticks(p, jog())];
  assert.equal(all.length, 1); assert.ok(all[0].end);
}

// ---- 6. DirectMachine.jogLease against the stand-in card
async function machine() {
  const card = StubCard();
  card.state.realtime = true;   // blocks play at their own speed: a lease or a release meets a moving machine
  const dev = new FakeCP210x(card);
  const store = {};
  const win = { navigator: { usb: fakeUSB(dev) }, setTimeout, clearTimeout, setInterval, clearInterval, console, performance,
    requestAnimationFrame: f => setTimeout(() => f(performance.now()), 16),
    localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } } };
  win.window = win;
  vm.createContext(win);
  for (const f of ['swarf-run-parse.js', 'swarf-run-plan.js', 'swarf-run-machine.js', 'swarf-shopbot-usb.js', 'swarf-shopbot-card.js', 'swarf-shopbot-direct.js'])
    vm.runInContext(fs.readFileSync(new URL(`../../web/kiri/${f}`, import.meta.url), 'utf8'), win, { filename: f });
  const m = new win.SwarfRunMachine.DirectMachine({ spinUp: 0.02 });
  assert.ok(await m.connect(false));
  return { m, card };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (f, ms = 8000, what = 'condition') => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('timed out: ' + what); await sleep(10); } };
{
  const { m, card } = await machine();
  m.zero('xyz');
  const u = m.cfg.unit.x;
  // one lease: 12 mm at 25 mm/s
  assert.equal(m.jogLease('x', 1, 25, 12), true);
  assert.ok(m.leaseActive(), 'a lease is active');
  assert.equal(m.jogLease('y', 1, 25, 5), false, 'another axis while it runs is refused (the dial stops first)');
  await until(() => !m.leaseActive() && !m.state.moving, 8000, 'the lease to end');
  assert.ok(Math.abs(card.state.pos[0] - Math.round(12 * u)) <= 1, `ended on 12 mm (${card.state.pos[0]} steps)`);
  assert.equal(m.planner.lease, null, 'the lease is not left on the planner');
  // an extension while it runs, then one that arrives after it was used up is picked up by a lease of its own
  assert.equal(m.jogLease('x', 1, 25, 20), true);
  await sleep(150);
  assert.equal(m.jogLease('x', 1, 25, 30), true, 'extended');
  assert.equal(m.jogLease('x', 1, 25, 25), true, 'a nearer end is accepted and ignored');
  await until(() => !m.leaseActive() && !m.state.moving, 8000, 'the extended lease to end');
  assert.ok(Math.abs(card.state.pos[0] - Math.round(30 * u)) <= 1, `ended on 30 mm (${card.state.pos[0]} steps)`);
  // release = a stop: the stream is cut short of the end
  assert.equal(m.jogLease('x', -1, 25, -400), true);
  await sleep(500);
  m.jogRelease();
  await until(() => !m.leaseActive() && !m.state.moving, 8000, 'the release to land');
  const back = (Math.round(30 * u) - card.state.pos[0]) / u;
  assert.ok(back > 0 && back < 40, `release stopped it after ${back.toFixed(1)} mm`);
  // a plain jog afterwards carries no lease and goes its whole way
  m.jog('x', 5);
  await until(() => !m.state.moving && !m.card.streaming && card.state.pos[0] > 0, 8000, 'a plain jog');
  console.log(`DirectMachine.jogLease: 12 mm ok, extended to 30 mm ok, release cut a 400 mm lease at ${back.toFixed(1)} mm`);
}
console.log('lease: ok');
process.exit(0);
