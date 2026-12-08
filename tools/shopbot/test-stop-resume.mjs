// Stop resumes like pause (Phil 12-08: "Someone hit e stop on accident instead of pause and would have
// had to start over"). A job stopped partway, by the stop button or the floor e-stop, keeps where it
// stopped; resume goes up, starts the router, comes back down to the exact spot and cuts on. After the
// e-stop swarf lets go of the machine: connected again, the stopped job comes back only if the card
// kept its count and the zero is the same. A new zero, homing or a new job ends it.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { FakeCP210x, fakeUSB } from './fake-cp210x.mjs';
const StubCard = createRequire(import.meta.url)('./stub-card.cjs');

async function machine() {
  const card = StubCard();
  const store = {};
  const win = { navigator: { usb: fakeUSB(new FakeCP210x(card)) }, setTimeout, clearTimeout, setInterval, clearInterval, console, performance,
    requestAnimationFrame: f => setTimeout(() => f(performance.now()), 16),
    localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } } };
  win.window = win;
  vm.createContext(win);
  for (const f of ['swarf-run-parse.js', 'swarf-run-plan.js', 'swarf-run-machine.js', 'swarf-shopbot-usb.js', 'swarf-shopbot-card.js', 'swarf-shopbot-direct.js'])
    vm.runInContext(fs.readFileSync(new URL(`../../web/kiri/${f}`, import.meta.url), 'utf8'), win, { filename: f });
  const make = async () => { const d = new win.SwarfRunMachine.DirectMachine({ spinUp: 0.02 }); assert.ok(await d.connect(false)); return d; };
  const m = await make();
  const R = win.SwarfRunPlan;
  const exec = (d, prog) => d.run(R.arm(d.plan({ ...prog, source: { units: 'mm', unsupported: [], moves: [], events: [] } })));
  const w = card.write;
  card.write = b => new Promise(r => setTimeout(() => r(w(b)), 3));
  return { m, card, R, make, exec };
}
const until = (f, ms = 20000) => new Promise((r, j) => { const t0 = Date.now(), t = setInterval(() => { if (f()) { clearInterval(t); r(); } else if (Date.now() - t0 > ms) { clearInterval(t); j(new Error('timed out')); } }, 5); });
const near = (a, b, e = 0.05) => Math.abs(a - b) < e;
let n = 0;
const ok = (c, what) => { assert.ok(c, what); n++; };
const CUT = [{ x0: 0, y0: 0, z0: -3, x: 200, y: 0, z: -3, feed: 76.2, line: 3 }, { x0: 200, y0: 0, z0: -3, x: 200, y: 50, z: -3, feed: 76.2, line: 4 }];

{ // the stop button mid-cut, a jog up to look, then resume from the exact spot
  const { m, card, R, exec } = await machine();
  m.zero('xyz');
  exec(m, { name: 's', moves: CUT, spindle: true });
  await until(() => m.state.pos.x > 20 && near(m.state.pos.z, -3));
  m.stop();
  await until(() => !m.state.running);
  const at = { ...m.state.pos };
  ok(m.state.held && m.state.held.line === 3, `stopped, held at line ${m.state.held && m.state.held.line}`);
  ok((card.state.outs & 1) === 0, 'router off');
  m.jog('z', 20);
  await until(() => !m.state.moving && m.state.pos.z > at.z + 19);
  const rp = m.resumePlan();
  ok(rp && !rp.problems.length && near(rp.from.z, at.z + 20), 'the way back starts where the bit was jogged to');
  const words = R.entryWords(rp);
  ok(/the router on/.test(words) && /slowly down to Z -3\.0/.test(words), `words: ${words}`);
  await m.resume(R.arm(rp));
  ok(m.state.running, `running again: ${m.state.note}`);
  let early = null;
  const un = m.on(st => { if (!early && st.pos.x > at.x + 0.5 && st.pos.z > at.z + 0.1) early = { ...st.pos }; });
  await until(() => !m.state.running);
  un();
  ok(!early, `no cut moves until the bit is back down where it stopped (${JSON.stringify(early)})`);
  ok(m.state.note === 'program finished' && near(m.state.pos.x, 200) && near(m.state.pos.y, 50), `finished: ${m.state.note}`);
  ok(!m.state.held, 'nothing held after');
}
{ // a stopped job ends with a new zero, and with a new job
  const { m, exec } = await machine();
  m.zero('xyz');
  exec(m, { name: 's', moves: CUT, spindle: true });
  await until(() => m.state.pos.x > 20);
  m.stop();
  await until(() => !m.state.running);
  ok(m.state.held, 'held');
  m.zero('z');
  ok(!m.state.held && !m.resumePlan(), 'a new zero ends it');
  exec(m, { name: 's2', moves: CUT, spindle: true });
  await until(() => m.state.pos.x > 20 && near(m.state.pos.z, -3));
  m.stop();
  await until(() => !m.state.running);
  ok(m.state.held, 'held again');
  exec(m, { name: 's3', moves: [{ x0: 0, y0: 0, z0: 5, x: 10, y: 0, z: 5, feed: 76.2, line: 2 }], spindle: false });
  ok(!m.state.held, 'a new job ends it');
  await until(() => !m.state.running);
}
{ // end the job while paused: resumable the same way
  const { m, R, exec } = await machine();
  m.zero('xyz');
  exec(m, { name: 'p', moves: CUT, spindle: true });
  await until(() => m.state.pos.x > 20 && near(m.state.pos.z, -3));
  m.pause();
  await until(() => m.state.paused);
  m.stop();
  ok(!m.state.running && m.state.held, 'ended from the pause, held');
  await m.resume(R.arm(m.resumePlan()));
  await until(() => !m.state.running);
  ok(m.state.note === 'program finished' && near(m.state.pos.y, 50), `finished: ${m.state.note}`);
}
{ // the floor e-stop by mistake: swarf lets go; connected again on the same card, the job comes back
  const { m, card, R, make, exec } = await machine();
  m.zero('xyz');
  exec(m, { name: 'e', moves: CUT, spindle: true });
  await until(() => m.state.pos.x > 20 && near(m.state.pos.z, -3));
  card.state.inputs[0] ^= 0x80; setTimeout(() => { card.state.inputs[0] ^= 0x80; }, 100);
  await until(() => !m.state.connected && m.state.estopped, 5000);
  ok(m.held, 'the e-stopped job is held');
  await new Promise(r => setTimeout(r, 300));   // the button let go
  const d = await make();
  ok(d.adopt(m.held), 'the new connection takes it: same count, same zero');
  const rp = d.resumePlan();
  ok(rp && !rp.problems.length, `a way back on the new connection ${rp && rp.problems[0] || ''}`);
  await d.resume(R.arm(rp));
  ok(d.state.running, `running again: ${d.state.note}`);
  await until(() => !d.state.running);
  ok(d.state.note === 'program finished' && near(d.state.pos.x, 200) && near(d.state.pos.y, 50), `finished after the e-stop: ${d.state.note}`);
}
{ // the same, but the card restarted (its count is not the one it stopped at): no resume
  const { m, card, make, exec } = await machine();
  m.zero('xyz');
  exec(m, { name: 'e', moves: CUT, spindle: true });
  await until(() => m.state.pos.x > 20 && near(m.state.pos.z, -3));
  card.state.inputs[0] ^= 0x80; setTimeout(() => { card.state.inputs[0] ^= 0x80; }, 100);
  await until(() => !m.state.connected && m.state.estopped, 5000);
  card.state.pos.fill(0);
  const d = await make();
  ok(!d.adopt(m.held) && !d.state.held && !d.resumePlan(), 'a restarted card does not take the stopped job');
}
{ // the simulator, the same way: stop, resume, back down to where it stopped first
  const card = null;
  const win = { navigator: {}, setTimeout, clearTimeout, setInterval, clearInterval, console, performance, requestAnimationFrame: f => setTimeout(() => f(performance.now()), 16), localStorage: { getItem: () => null, setItem: () => {} } };
  win.window = win; vm.createContext(win);
  for (const f of ['swarf-run-parse.js', 'swarf-run-plan.js', 'swarf-run-machine.js']) vm.runInContext(fs.readFileSync(new URL(`../../web/kiri/${f}`, import.meta.url), 'utf8'), win, { filename: f });
  const s = new win.SwarfRunMachine.SimMachine();
  s.timeScale = 20;
  const R = win.SwarfRunPlan;
  s.run(R.arm(s.plan({ name: 's', moves: [{ x0: 0, y0: 0, z0: -3, x: 300, y: 0, z: -3, feed: 20, line: 2 }], spindle: true, source: { units: 'mm', unsupported: [], moves: [], events: [] } })));
  await until(() => s.state.pos.x > 20 && near(s.state.pos.z, -3));
  s.stop();
  const at = { ...s.state.pos };
  ok(!s.state.running && s.state.held, 'sim stopped, held');
  s.resume();
  let bad = null;
  const un = s.on(st => { if (!bad && st.pos.x > at.x + 0.01 && st.pos.z > at.z + 0.05) bad = { ...st.pos }; });
  await until(() => !s.state.running);
  un();
  ok(!bad && near(s.state.pos.x, 300) && /finished/.test(s.state.note), `sim resumed to the end (${s.state.note}, ${JSON.stringify(bad)})`);
  void card;
}
console.log(`stop resume: ${n} checks ok`);
process.exit(0);
