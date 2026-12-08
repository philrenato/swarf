// Where the job is, for its time left (swarf-run.js stepAt / lineAt). A part cut in depth laps ends with a
// retract straight up at the corner where the first lap's ramp starts; with the bit's position rounded to
// motor steps, the nearest-segment guess jumped to that retract (a student's "2 min left" that was 18, 12-08).
// 1. lineAt, fed step-rounded positions along the whole job, never runs ahead of the bit.
// 2. The card planner's streamed plan step (st.si) is never ahead of the bytes sent, and stepAt follows it.
// node tools/shopbot/test-time-left-place.mjs
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Parse = require('../../web/kiri/swarf-run-parse.js');
globalThis.SwarfRunParse = Parse;
const Card = require('../../web/kiri/swarf-shopbot-card.js');
const Plan = require('../../web/kiri/swarf-run-plan.js');
const S0 = require('../../web/kiri/swarf-estimate.js').SHOP;

// the real functions, out of the page
const src = fs.readFileSync(new URL('../../web/kiri/swarf-run.js', import.meta.url), 'utf8');
const a = src.indexOf('  function stepAt('), b = src.indexOf('  // ------------------------------------------------------------ open/close');
assert(a > 0 && b > a, 'stepAt and lineAt found in swarf-run.js');
const ctx = vm.createContext({ S: {}, Number, Math });
vm.runInContext(src.slice(a, b) + '\nthis.stepAt = stepAt; this.lineAt = lineAt;', ctx);

// a 200 x 120 outline in ramped laps to 19 mm, then up at the corner the first ramp started from (Swarf's own shape)
function file() {
  const L = ["'UNITS:MM", 'TR,18000', 'C6', 'MS,40,10', 'J3,203.175,123.175,5', 'M3,203.175,123.175,-1.9'];
  for (let z = -1.9; z > -19.06; z -= 1.9) {
    const zn = Math.max(-19.06, z - 1.9);
    L.push(`M3,-3.175,123.175,${zn.toFixed(3)}`, `M3,-3.175,-3.175,${zn.toFixed(3)}`, `M3,203.175,-3.175,${zn.toFixed(3)}`, `M3,203.175,123.175,${zn.toFixed(3)}`);
  }
  L.push('M3,-3.175,123.175,-19.06', 'M3,-3.175,-3.175,-19.06', 'M3,203.175,-3.175,-19.06', 'M3,203.175,123.175,-19.06', 'J3,203.175,123.175,25.4', 'C7', 'END');
  return L.join('\r\n');
}
const p = Parse.parse(file(), { machineUnits: 'mm' });
const m0 = p.moves[0], pos = { x: m0.x0, y: m0.y0, z: m0.z0 };
const cfg = { safeZ: 25.4, rapid: S0.rapid, move: S0.move, jog: { xy: 100, z: 100 }, spinUp: S0.spinUp, changeZ: 50, unit: S0.unit, tickHz: Card.TICK_HZ };
const plan = Plan.build({ name: 't', moves: p.moves, events: p.events, source: p, spindle: true }, { pos, live: true, cfg });
assert.deepEqual(plan.problems, []);
const mv = plan.moves, U = S0.unit;

// ---- 1. lineAt along the job, 40 samples a move, positions rounded to motor steps
{
  ctx.S.runMoves = mv; ctx.S.runIdx = 0; ctx.S.runPlan = null;
  let ahead = 0, worst = 0;
  for (let k = 0; k < mv.length; k++) for (let i = 0; i < 40; i++) {
    const m = mv[k], u = i / 40, q = {};
    for (const ax of ['x', 'y', 'z']) q[ax] = Math.round((m[ax + '0'] + (m[ax] - m[ax + '0']) * u) * U[ax]) / U[ax];
    ctx.lineAt(q);
    if (ctx.S.runIdx > k + 1) { ahead++; worst = Math.max(worst, ctx.S.runIdx - k); }
  }
  assert.equal(ahead, 0, `lineAt ran ahead of the bit ${ahead} times (by up to ${worst} moves)`);
  console.log(`lineAt: ${mv.length} moves x 40 rounded positions, never ahead of the bit`);
}

// ---- 2. the planner's streamed step, and stepAt
{
  const ops = [];
  plan.steps.forEach((s, si) => { if (s.move) ops.push({ ...s.move, feed: s.feed, line: s.line, si, cut: s.phase === 'program' }); });
  const P = new Card.Planner({ unit: U, rampSpeed: 10.16, rampRate: 5.08, startSpeed: 5 });
  ctx.S.runMoves = mv; ctx.S.runPlan = plan; ctx.S.runIdx = 0; ctx.S.runStepOf = null;
  let n = 0, last = 0, back = 0;
  for (const byte of P.items(ops, pos)) {
    if (++n % 997) continue;
    const si = P.st.si;
    if (si === undefined) continue;
    const line = ctx.stepAt(si);
    assert(Number.isInteger(line), 'stepAt gives a line while a step streams');
    // the move stepAt names is the step's own move
    assert.deepEqual([mv[ctx.S.runIdx].x, mv[ctx.S.runIdx].y, mv[ctx.S.runIdx].z], [plan.steps[si].move.x, plan.steps[si].move.y, plan.steps[si].move.z], 'stepAt names the streamed step\'s move');
    if (ctx.S.runIdx < last) back++;
    last = ctx.S.runIdx;
  }
  assert.equal(back, 0, 'never backwards');
  assert(last >= mv.length - 2, `reaches the end (${last} of ${mv.length})`);
  assert.equal(ctx.stepAt(undefined), null, 'no step: null (lineAt takes over)');
  console.log(`stepAt: follows the planner's step through ${n} bytes, to move ${last} of ${mv.length}`);
}
console.log('ok');
