/*
 * swarf run plan — one job plan for every way a program runs (source
 * file → strict parse → immutable job plan → validation → operator authorization →
 * execution). The plan holds every move the machine will make, the entry and the exits
 * included, and every output switch, dwell and hold, in work millimeters. The preview draws
 * it, the simulator plays it and the ShopBot driver sends it; nothing adds a move afterwards.
 *
 *   const plan = SwarfRunPlan.build(prog, { pos, live, cfg })
 *     prog   { name, moves, events?, sbp?, spindle, cut?, kind }   (a program from swarf-run-parse;
 *            spindle: the router is on where it starts; cut: a cut even if it starts with it off)
 *     pos    where the bit is now (work mm)
 *     live   the router may run (a cut or a continue)
 *     cfg    { safeZ, rapid: {xy, z}, move: {xy, z}, jog: {z}, spinUp, changeZ, unit, tickHz }
 *   plan.steps      [{ move: {x, y, z}, feed, line, work?, phase }, { router: true|false, line },
 *                    { out: n, on, line }, { dwell: s, line }, { rpm, line }]   in order (a router step
 *                    carries the speed in force, rpm, when the file named one; S0 is a speed of 0,
 *                    never the same as no S at all)
 *
 *   One line's events act in this order: its S, then its switches (M3/M5, C6/C7, SO 1) and tool
 *   number, then its motion, then a pause (M0/M1) after the motion. A speed of 0 with
 *   cfg.spindleSpeed (a spindle the controller turns at the S it is sent) is the spindle
 *   stopped: a cut below the board then is refused, and a later speed above 0 waits cfg.spinUp
 *   before the next move.
 *   plan.rate       the share of the file's feeds its program moves run at (an air cut's 0.75; else 1)
 *   plan.hold       the tool change or pause that ends it early, or null
 *   plan.moves      the moves as segments (x0..z) for the preview
 *   plan.problems   why it must not run ([] when it may)
 *   plan.armed      set by the student's checklist; the driver refuses a plan that needs it and lacks it
 *   plan.id         a fingerprint of everything it does: arming one plan never arms another
 *   plan.ctx        what it was made for (the machine's zero and link); a plan for another zero will not run
 *
 * The file behind the moves (prog.source, or prog.sbp read again) is checked
 * here too, so a line the reader refused stops the plan whoever calls it; a plan is frozen all the
 * way down and checks its own fingerprint before it runs (verify); a resume after a pause is a
 * plan of its own (resumeFrom); the card's slowest step is counted in whole steps (segProblem),
 * and jogs and seeks use the same check.
 */
(function (root) {
  'use strict';
  (typeof window !== 'undefined' ? window : globalThis).SWARF_BUILDS = Object.assign((typeof window !== 'undefined' ? window : globalThis).SWARF_BUILDS || {}, { 'swarf-run-plan.js': '__SWARF_BUILD__' });

  function build(prog, { pos, live, cfg, ctx }) {
    const P = root.SwarfRunParse;
    const S = cfg.safeZ;
    const steps = [], problems = [];
    // the file these moves came from, checked here as well as on the page
    const src = prog.source || (prog.sbp && P ? P.parse(prog.sbp, { machineUnits: 'mm' }) : null);
    if (!src) problems.push('there is no checked file behind these moves');
    else for (const v of validate(src)) problems.push(v.text);
    // the events are the program's own (a trace or an air cut writes its own file); the source is only checked
    // one line's events in the order they act: speed, then switches, then whatever follows the motion
    const events = (prog.events || (prog.sbp && P ? (prog.source ? P.parse(prog.sbp, { machineUnits: 'mm' }) : src).events : src ? src.events : [])).slice().sort((a, b) => a.line - b.line || rank(a) - rank(b));
    // rpm: the speed in force, null while the file has named none
    let router = false, e = 0, moved = false, hold = null, rpm = null;
    const say = (on, line) => { if (on !== router) { router = on; steps.push({ router: on, line: line || 0, ...(on && rpm !== null ? { rpm } : {}) }); if (on) steps.push({ dwell: cfg.spinUp, line: line || 0 }); } };
    const move = (t, feed, line, phase, work) => steps.push({ move: { x: t.x, y: t.y, z: t.z }, feed, line: line || 0, phase, ...(work ? { work } : {}) });
    const event = ev => {
      const k = ev.kind;
      if (k === 'rpm') {
        // the parser refuses a speed below 0; anything not a number is no speed at all
        if (!live || !Number.isFinite(ev.value) || ev.value < 0 || ev.value === rpm) return;
        const was = rpm;
        rpm = ev.value;
        if (router) {
          steps.push({ rpm, line: ev.line });
          // from a standstill (S0) up to speed: the same wait as a start
          if (cfg.spindleSpeed && was === 0 && rpm > 0) steps.push({ dwell: cfg.spinUp, line: ev.line });
        }
      }
      else if (live && k === 'spindle-on') say(true, ev.line);
      else if (live && k === 'spindle-off') say(false, ev.line);
      else if (live && k === 'output' && ev.value[0] === 1) say(ev.value[1] === 1, ev.line);
      else if (live && k === 'output' && ev.value[0] >= 2 && ev.value[0] <= 12) steps.push({ out: ev.value[0], on: ev.value[1] === 1, line: ev.line });
      else if (k === 'pause' && ev.value > 0) steps.push({ dwell: ev.value, line: ev.line });
      else if (moved && !hold && (k === 'tool-change' || k === 'pause' || k === 'zero-z' || k === 'home')) hold = { hold: k === 'tool-change' ? k : 'pause', line: ev.line };
    };
    let moves = prog.moves;
    const lifting = moves.length && moves[0].liftFirst;
    if (!moves.length) problems.push('there are no moves to run');
    else if (!lifting) {
      // every run enters the same way from wherever the bit is
      const E = P.entryMoves(pos, moves[0], S);
      if (E.skipFirst) moves = moves.slice(1);
      for (const x of E) {
        if (x.routerHere && live) say(true, 0);
        if (x.move) move(x.move, x.move.kind === 'down' ? Math.min(10, cfg.move.z) : x.move.kind === 'up' ? cfg.rapid.z : (cfg.lead || cfg.rapid).xy, x.move.line, 'entry');
      }
    }
    let started = !lifting;
    let at = { ...pos };
    for (const m of moves) {
      if (hold) break;
      // a continue starts by going straight up from wherever the bit is, then over at that height
      // (the lift-first move itself), the router on there, then slowly down to the line's start
      if (m.liftFirst) {
        move({ x: at.x, y: at.y, z: Math.max(at.z, m.z) }, cfg.rapid.z, m.line, 'entry');
        move({ x: m.x, y: m.y, z: Math.max(at.z, m.z) }, (cfg.lead || cfg.rapid).xy, m.line, 'entry');
        at = { x: m.x, y: m.y, z: Math.max(at.z, m.z) };
        continue;
      }
      if (!started) {
        // a continue: the speed in force where it starts (carried in just before its first line) goes with the start
        while (e < events.length && events[e].line < m.line && events[e].kind === 'rpm') event(events[e++]);
        if (live && prog.spindle !== false) say(true, m.line);
        started = true;
      }
      // the move's own line's speed and switches (G1 X10 M5 S0, G1 Z-1 F300 M3 S8000) act before the move
      while (e < events.length && (events[e].line < m.line || (events[e].line === m.line && preMotion(events[e])))) event(events[e++]);
      if (hold) break;
      let feed = m.rapid ? (m.z !== m.z0 && m.x === m.x0 && m.y === m.y0 ? cfg.rapid.z : cfg.rapid.xy) : (m.feed || cfg.move.xy);
      if (!m.rapid) {
        // never faster than the machine's own move speeds ([VS]): XY, and Z along the move
        const L = Math.hypot(m.x - m.x0, m.y - m.y0, m.z - m.z0), dz = Math.abs(m.z - m.z0);
        feed = Math.min(feed, cfg.move.xy);
        if (dz > 1e-9 && L > 0) feed = Math.min(feed, cfg.move.z * L / dz);
      }
      // a cut never feeds into the board with the router off, or with the spindle at S0
      if (live && !m.rapid && Math.min(m.z, m.z0) < -0.05 && !problems.some(t => /router off|spindle stopped/.test(t))) {
        if (!router) problems.push(`line ${m.line} feeds into the board with the router off`);
        else if (cfg.spindleSpeed && rpm === 0) problems.push(`line ${m.line} feeds into the board with the spindle stopped (S0)`);
      }
      move(m, feed, m.line, m.lead ? 'entry' : 'program', m);
      at = { x: m.x, y: m.y, z: m.z };
      moved = true;
    }
    if (!hold) while (e < events.length) event(events[e++]);
    // the end: the router off; a hold lifts clear over the same spot (a tool change high enough for a wrench)
    say(false, hold ? hold.line : 0);
    steps.push({ restore: true, line: hold ? hold.line : 0 });   // every other output back as it was
    if (hold) {
      const up = hold.hold === 'tool-change' ? Math.max(S, cfg.changeZ || 50) : S;
      if (at.z < up) move({ x: at.x, y: at.y, z: up }, Math.min(cfg.jog.z, cfg.move.z), hold.line, 'exit');
    }
    // the card's slowest step, per move from its own steps
    if (cfg.unit && cfg.tickHz) {
      let from = { ...pos };
      for (const s of steps) {
        if (!s.move) continue;
        const why = segProblem(from, s.move, s.feed, cfg, s.work && s.work.rapid);
        if (why) { problems.push(`line ${s.line} ${why}`); break; }
        from = s.move;
      }
    }
    // the moves as segments, for the preview: what will run, from where the bit is
    const segs = [];
    let p = { ...pos };
    for (const s of steps) if (s.move) { segs.push({ x0: p.x, y0: p.y, z0: p.z, ...s.move, rapid: s.phase !== 'program' || !!(s.work && s.work.rapid), feed: s.feed, line: s.line, phase: s.phase }); p = s.move; }
    return seal({ kind: prog.kind || (live ? 'cut' : 'test'), name: prog.name, live, rate: prog.rate > 0 ? prog.rate : 1, from: { ...pos }, steps, hold, moves: segs, problems, ctx: ctx || null, armed: false });
  }

  function isSwitch(ev) { return ev.kind === 'spindle-on' || ev.kind === 'spindle-off' || (ev.kind === 'output' && ev.value[0] === 1); }
  // what acts before the motion on its own line; a pause (M0/M1) acts after it, and a tool change
  // with motion on one line is refused by the reader
  function preMotion(ev) { return ev.kind === 'rpm' || isSwitch(ev) || ev.kind === 'tool' || ev.kind === 'tool-name'; }
  function rank(ev) { return ev.kind === 'rpm' ? 0 : preMotion(ev) ? 1 : 2; }

  // a copy of the plan's data (no shared objects with whoever made it), frozen all the way down,
  // with its fingerprint
  function seal(plan) {
    const p = deepFreeze(JSON.parse(JSON.stringify(plan)));
    return Object.freeze(Object.assign({}, p, { id: fingerprint(p) }));
  }
  function deepFreeze(o) { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const k of Object.keys(o)) deepFreeze(o[k]); } return o; }

  // a fingerprint of everything a plan does: where it starts, what it is for, every move, feed,
  // switch, dwell and hold, in order. A consistency check (a changed plan no longer matches its
  // id), not a credential.
  function fingerprint(plan) {
    let h = 2166136261 >>> 0;
    const add = v => { const s = typeof v === 'number' ? v.toFixed(4) : JSON.stringify(v === undefined ? null : v); for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } };
    add(plan.kind); add(plan.name); add(plan.live); add(plan.rate); add(plan.from.x); add(plan.from.y); add(plan.from.z); add(plan.ctx); add(plan.hold);
    for (const s of plan.steps) {
      if (s.move) { add('m'); add(s.move.x); add(s.move.y); add(s.move.z); add(s.feed); add(s.line); add(s.phase); add(!!(s.work && s.work.rapid)); }
      else { add(s.router); add(s.out); add(s.on); add(s.dwell); add(s.restore); add(s.rpm); add(s.line); }
    }
    return h.toString(36) + ':' + plan.steps.length;
  }

  // the student's checklist arms exactly this plan: a sealed copy marked armed, its id unchanged
  function arm(plan) {
    if (!plan || !verify(plan)) return null;
    return Object.freeze(Object.assign({}, plan, { armed: true }));
  }
  // a plan still is what its fingerprint says (nothing changed it after it was made)
  function verify(plan) { return !!(plan && plan.steps && plan.id && Object.isFrozen(plan.steps) && fingerprint(plan) === plan.id); }

  // What swarf can carry out exactly, checked on the file itself (the page, the plan and the
  // driver all use this one list): every line understood, Z zero on the board's top. An inch file
  // runs (VCarve's ShopBot post writes inches): the reader turns every length and speed
  // into millimeters before any plan is made, so the plan, its fingerprint and the card only ever
  // see millimeters, and the checklist has the student confirm the size in both.
  function validate(src) {
    const out = [];
    if (!src) return [{ k: 'none', text: 'there is no file' }];
    if (src.units && src.units !== 'mm' && src.units !== 'in') out.push({ k: 'units', text: `the file's units (${src.units}) are not inches or millimeters` });
    for (const u of src.unsupported || []) out.push({ k: 'unsupported', line: u.line, text: `line ${u.line} is something swarf can't carry out exactly ("${String(u.text).slice(0, 40)}"${u.why ? `: ${u.why}` : ''})` });
    // swarf zeros Z on the board's top: a file whose cuts all sit above Z 0 was zeroed on the table
    // (or on a spoil board), and every safe height in it would sit inside the board
    const cuts = (src.moves || []).filter(m => !m.rapid);
    // VCarve says where it put Z zero: &PWZorigin = Table Surface
    const zo = (src.events || []).filter(e => e.kind === 'z-origin').pop();
    if (zo && /table/i.test(zo.value)) out.push({ k: 'table-zero', text: 'the file says Z zero is on the table surface, not on the board\'s top' });
    else if (cuts.length && cuts.every(m => m.z > -0.01 && m.z0 > -0.01) && cuts.some(m => m.z > 0.5)) out.push({ k: 'table-zero', text: 'every cut in this file is above Z 0: it looks made with Z zero on the table, not on the board\'s top. swarf runs only files zeroed on the board\'s top' });
    return out;
  }

  // One move the card can make as asked, counted in the whole steps it will send:
  // a feed under the card's slowest step for that move would run faster than asked. A move
  // of no whole steps does nothing and is fine. Returns why not, or ''.
  // a feed in words, in cam's units when the page has them
  function rate(mmMin) { return root.SwarfLength ? root.SwarfLength.rate(mmMin) : `${Math.round(mmMin)} mm/min`; }
  function segProblem(a, b, feed, cfg, rapid) {
    if (![b.x, b.y, b.z, feed].every(Number.isFinite)) return 'has a position or speed that is not a number';
    if (rapid || !cfg.unit || !cfg.tickHz) return '';
    const u = cfg.unit, T = cfg.tickHz / 65536;
    const d = k => Math.abs(Math.round(b[k] * u[k]) - Math.round(a[k] * u[k]));
    const st = Math.max(d('x'), d('y'), d('z'));
    if (!st) return '';
    const L = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    return feed < (T * L / st) * 1.02 ? `is slower than the card can step (${rate(feed * 60)})` : '';
  }

  // A resume after a pause, as a plan of its own: up where the bit stopped,
  // the router on up there (a cut), the outputs the file had on at that point, slowly down to
  // where it stopped, then the rest of the original plan from the step it was in.
  // `now`: where the bit is when resume is pressed, when that is not where it stopped (raised
  // during the pause to look at the part or fit the dust skirt): the plan starts there, the router
  // comes on up there, and the bit goes back over and down to where it stopped before the job goes on.
  // `ctx`: a stopped job resumed on a new connection takes that connection's (the driver checked the
  // zero and the card's count first)
  function resumeFrom(plan, k, at, cfg, now, ctx) {
    const steps = [];
    const S = cfg.safeZ, up = Math.max(at.z, S);
    let cur = now && Math.hypot(now.x - at.x, now.y - at.y, now.z - at.z) > 0.01 ? { x: now.x, y: now.y, z: now.z } : null;
    // the outputs as the file had them when it paused
    const outs = new Map();
    let router = false;
    for (let i = 0; i < k; i++) { const s = plan.steps[i]; if (s.out) outs.set(s.out, s.on); if (s.router !== undefined) router = s.router; if (s.restore) { outs.clear(); } }
    // nothing to switch back on (a pause on the way in, or a test run): carry straight on
    const restart = (plan.live && router) || [...outs.values()].some(Boolean);
    const ln = plan.steps[k] ? plan.steps[k].line : 0;
    const on = () => {
      if (plan.live && router) { steps.push({ router: true, line: 0 }); steps.push({ dwell: cfg.spinUp, line: 0 }); }
      for (const [n, v] of outs) if (v) steps.push({ out: n, on: true, line: 0 });
    };
    // paused on the way in, nothing on yet: the plan's own way in carries on from up here (the bit
    // never comes down to where it stopped only to go straight back up)
    const next = plan.steps.slice(k).find(x => x.move || x.router !== undefined || x.out);
    const ownWay = cur && !restart && next && next.move && next.phase === 'entry' && next.move.z >= S - 1e-6;
    if (cur && !ownWay) {
      // up first if it is lower than the way back needs, over if it moved, the router on up there,
      // down to the lift height, then slowly the last of the way
      const hi = Math.max(cur.z, up);
      if (cur.z < hi - 1e-6) steps.push({ move: { x: cur.x, y: cur.y, z: hi }, feed: cfg.rapid.z, line: ln, phase: 'entry' });
      if (Math.hypot(cur.x - at.x, cur.y - at.y) > 0.01) steps.push({ move: { x: at.x, y: at.y, z: hi }, feed: cfg.rapid.xy, line: ln, phase: 'entry' });
      on();
      if (hi > up + 1e-6) steps.push({ move: { x: at.x, y: at.y, z: up }, feed: cfg.move.z, line: ln, phase: 'entry', back: true });
      if (at.z < up - 1e-6) steps.push({ move: { x: at.x, y: at.y, z: at.z }, feed: Math.min(10, cfg.move.z), line: ln, phase: 'entry' });
    } else if (!cur) {
      const lift = restart && at.z < up - 1e-6;
      if (lift) steps.push({ move: { x: at.x, y: at.y, z: up }, feed: cfg.rapid.z, line: ln, phase: 'entry' });
      on();
      if (lift) steps.push({ move: { x: at.x, y: at.y, z: at.z }, feed: Math.min(10, cfg.move.z), line: ln, phase: 'entry' });
    }
    for (let i = k; i < plan.steps.length; i++) steps.push(plan.steps[i]);
    const problems = [];
    const start = cur || at;
    let from = { ...start };
    for (const s of steps) if (s.move) { const why = segProblem(from, s.move, s.feed, cfg, s.work && s.work.rapid); if (why) { problems.push(`line ${s.line} ${why}`); break; } from = s.move; }
    const segs = [];
    let p = { ...start };
    for (const s of steps) if (s.move) { segs.push({ x0: p.x, y0: p.y, z0: p.z, ...s.move, rapid: s.phase !== 'program' || !!(s.work && s.work.rapid), feed: s.feed, line: s.line, phase: s.phase }); p = s.move; }
    return seal({ kind: 'resume', name: plan.name, live: plan.live, rate: plan.rate, from: { ...start }, steps, hold: plan.hold, moves: segs, problems, ctx: ctx || plan.ctx, armed: false, resumes: plan.id, ...(cur ? { stoppedAt: { ...at } } : {}) });
  }

  // the way in, in words, for the cards: "up to 25 mm, the router on, over to X 12, Y 40, down to Z -1.5"
  // (opt.len: a height in words, opt.at: a coordinate's number, both in the student's units;
  // opt.tool: what turns the bit on this machine, "router" or "spindle")
  function entryWords(plan, opt) {
    const len = (opt && opt.len) || (v => `${v.toFixed(0)} mm`), at = (opt && opt.at) || (v => v.toFixed(0)), tool = (opt && opt.tool) || 'router';
    const out = [];
    let p = plan.from || { x: 0, y: 0, z: 0 };
    for (const s of plan.steps) {
      // the file's own first lines can switch it off and on again before the first cut (C7 before a
      // tool change, then C6): the words say once that it turns on, before the bit comes down
      if (s.router === true) { if (!out.includes(`the ${tool} on`)) out.push(`the ${tool} on`); continue; }
      if (!s.move) continue;
      if (s.phase !== 'entry') break;
      const m = s.move;
      if (m.z > p.z + 1e-6 && Math.hypot(m.x - p.x, m.y - p.y) < 1e-6) out.push(`up to ${len(m.z)}`);
      else if (m.z < p.z - 1e-6) out.push(`${s.back || s.feed > 10 ? 'down' : 'slowly down'} to Z ${opt && opt.at ? opt.at(m.z) : m.z.toFixed(1)}`);
      else out.push(`over to X ${at(m.x)}, Y ${at(m.y)}`);
      p = m;
    }
    return out.join(', ');
  }

  const api = { build, arm, verify, validate, segProblem, resumeFrom, entryWords, fingerprint };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.SwarfRunPlan = api;
})(typeof window !== 'undefined' ? window : globalThis);
