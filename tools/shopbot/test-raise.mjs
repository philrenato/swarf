// Raise during a pause (Phil 12-08): paused mid-cut, the bit goes straight up an inch and a half,
// router off, so a student can look at the part or fit the dust skirt; resume starts the router up
// there, brings the bit back down to where it stopped, then cuts on. Against the stand-in card, and
// the simulator the same way.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { FakeCP210x, fakeUSB } from './fake-cp210x.mjs';
const StubCard = createRequire(import.meta.url)('./stub-card.cjs');

function context(usb) {
  const store = {};
  const win = { navigator: usb ? { usb } : {}, setTimeout, clearTimeout, setInterval, clearInterval, console, performance,
    requestAnimationFrame: f => setTimeout(() => f(performance.now()), 16), cancelAnimationFrame: t => clearTimeout(t),
    localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } } };
  win.window = win;
  vm.createContext(win);
  for (const f of ['swarf-run-parse.js', 'swarf-run-plan.js', 'swarf-run-machine.js', 'swarf-shopbot-usb.js', 'swarf-shopbot-card.js', 'swarf-shopbot-direct.js'])
    vm.runInContext(fs.readFileSync(new URL(`../../web/kiri/${f}`, import.meta.url), 'utf8'), win, { filename: f });
  return win;
}
async function machine() {
  const card = StubCard();
  const win = context(fakeUSB(new FakeCP210x(card)));
  const m = new win.SwarfRunMachine.DirectMachine({ spinUp: 0.02 });
  assert.ok(await m.connect(false));
  const R = win.SwarfRunPlan;
  m.exec = prog => m.run(R.arm(m.plan({ ...prog, source: { units: 'mm', unsupported: [], moves: [], events: [] } })));
  // the stub answers at once: slow the link so a pause lands mid-move
  const w = card.write;
  card.write = b => new Promise(r => setTimeout(() => r(w(b)), 3));
  return { m, card, R, M: win.SwarfRunMachine };
}
const until = (f, ms = 20000) => new Promise((r, j) => { const t0 = Date.now(), t = setInterval(() => { if (f()) { clearInterval(t); r(); } else if (Date.now() - t0 > ms) { clearInterval(t); j(new Error('timed out')); } }, 5); });
const near = (a, b, e = 0.05) => Math.abs(a - b) < e;
let n = 0;
const ok = (c, what) => { assert.ok(c, what); n++; };

{ // paused in a cut at Z -3: up 38.1, back down, cut on
  const { m, card, R, M } = await machine();
  const moves = [{ x0: 0, y0: 0, z0: -3, x: 200, y: 0, z: -3, feed: 76.2, line: 3 }, { x0: 200, y0: 0, z0: -3, x: 200, y: 50, z: -3, feed: 76.2, line: 4 }];
  m.zero('xyz');
  m.exec({ name: 'r', moves, spindle: true });
  await until(() => m.state.pos.x > 5 && near(m.state.pos.z, -3));
  ok(!(await m.raise()), 'no raise while it runs');
  m.pause();
  await until(() => m.state.paused);
  const at = { ...m.state.pos };
  const stale = m.resumePlan();
  ok((await m.raise()) === true, 'raised');
  ok(near(m.state.pos.z, at.z + M.RAISE) && near(m.state.pos.x, at.x) && near(m.state.pos.y, at.y), `straight up ${M.RAISE} mm: ${JSON.stringify(m.state.pos)}`);
  ok(near(m.state.raised, M.RAISE), 'state says how far');
  ok((card.state.outs & 1) === 0, 'router stays off while raised');
  ok(m.state.paused && m.state.running, 'still paused, the job kept');
  ok(!(await m.raise()), 'a second raise does nothing');
  // a plan made before the raise is refused: it would start from the old spot
  await m.resume(R.arm(stale));
  ok(m.state.paused && /moved/.test(m.state.note), `the old plan refused: ${m.state.note}`);
  const rp = m.resumePlan();
  ok(near(rp.from.z, at.z + M.RAISE), 'the way back starts where the bit is');
  // the router on before the bit comes down; down to safe Z, then slowly to where it stopped
  const iOn = rp.steps.findIndex(s => s.router === true), moved = rp.steps.map((s, i) => [s, i]).filter(([s]) => s.move);
  const firstDown = moved.find(([s]) => s.move.z < rp.from.z - 1e-6);
  ok(iOn >= 0 && iOn < firstDown[1], 'router on up there, before any move down');
  const back = moved.slice(0, 3).map(([s]) => s);
  ok(near(back[0].move.z, 25.4) && back[0].feed > 10, `down to safe Z first: ${JSON.stringify(back[0])}`);
  ok(near(back[1].move.z, at.z) && back[1].feed <= 10 && near(back[1].move.x, at.x), `then slowly to where it stopped: ${JSON.stringify(back[1])}`);
  ok(back[2].phase === 'program', 'then the job');
  const words = R.entryWords(rp);
  ok(/^the router on, down to Z 25\.4, slowly down to Z -3\.0/.test(words), `words: "${words}"`);
  await m.resume(R.arm(rp));
  await until(() => !m.state.running);
  ok(m.state.note === 'program finished' && near(m.state.pos.x, 200) && near(m.state.pos.y, 50), `finished: ${m.state.note} ${JSON.stringify(m.state.pos)}`);
  ok(!m.state.raised, 'raised cleared');
}
{ // paused on the way in (router not on yet): the plan's own way in goes on from up there, no trip down and back
  const { m, R, M } = await machine();
  m.zero('xyz');
  const plan = m.plan({ name: 'w', moves: [{ x0: 50, y0: 50, z0: -3, x: 100, y: 50, z: -3, feed: 76.2, line: 3 }], spindle: true, source: { units: 'mm', unsupported: [], moves: [], events: [] } });
  const at = { x: 0, y: 0, z: 0 }, now = { x: 0, y: 0, z: M.RAISE };
  const rp = R.resumeFrom(plan, 0, at, m.planCfg(), now);
  const mv = rp.steps.filter(x => x.move);
  ok(mv[0].move.z >= 25.4 - 1e-6, `first move stays above safe Z: ${JSON.stringify(mv[0].move)}`);
  ok(!mv.slice(0, 2).some(x => x.move.z < 25.4 - 1e-6), 'no trip down to where it stopped first');
  ok(rp.problems.length === 0 && rp.steps.some(x => x.router === true), `then the way in as planned (${R.entryWords(rp)})`);
}
{ // paused on a travel at safe Z: capped at 2.5 in over the zero
  const { m, M } = await machine();
  m.zero('xyz');
  m.exec({ name: 't', moves: [{ x0: 0, y0: 0, z0: 30, x: 300, y: 0, z: 30, feed: 76.2, line: 2 }], spindle: false });
  await until(() => m.state.pos.x > 5);
  m.pause();
  await until(() => m.state.paused);
  const z0 = m.state.pos.z;
  ok(await m.raise(), 'raised');
  ok(near(m.state.pos.z, M.RAISE_TOP), `capped at ${M.RAISE_TOP}: ${m.state.pos.z} from ${z0}`);
  // stop while raised: the job ends
  m.stop();
  ok(!m.state.running && !m.state.paused && !m.state.raised, 'end the job while raised');
}
{ // the simulator: up, and resume comes back down before it goes on
  const win = context(null);
  const s = new win.SwarfRunMachine.SimMachine();
  s.timeScale = 20;
  const R = win.SwarfRunPlan;
  const plan = R.arm(s.plan({ name: 's', moves: [{ x0: 0, y0: 0, z0: -3, x: 300, y: 0, z: -3, feed: 20, line: 2 }], spindle: true, source: { units: 'mm', unsupported: [], moves: [], events: [] } }));
  s.run(plan);
  await until(() => s.state.pos.x > 20 && near(s.state.pos.z, -3));
  s.pause();
  await new Promise(r => setTimeout(r, 50));
  const at = { ...s.state.pos };
  ok(await s.raise(), 'sim raised');
  ok(near(s.state.pos.z, at.z + win.SwarfRunMachine.RAISE) && near(s.state.pos.x, at.x), `sim up: ${JSON.stringify(s.state.pos)}`);
  await new Promise(r => setTimeout(r, 100));
  ok(near(s.state.pos.z, at.z + win.SwarfRunMachine.RAISE), 'sim stays up while paused');
  s.resume();
  // it reaches where it stopped before X moves on
  let bad = null;
  const un = s.on(st => { if (st.pos.x > at.x + 0.01 && st.pos.z > at.z + 0.05 && !bad) bad = { ...st.pos }; });
  await until(() => !s.state.running);
  un();
  ok(!bad, `sim: X moves on only once the bit is back down at Z ${at.z} (${JSON.stringify(bad)})`);
  ok(near(s.state.pos.x, 300), 'sim finished');
}
console.log(`raise: ${n} checks ok`);
process.exit(0);
