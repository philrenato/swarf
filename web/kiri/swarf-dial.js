/*
 * Swarf Dial: a USB jog dial for control (still being tested). A round touchscreen with a turning ring, a
 * press on the whole face and 8 LEDs, used at the machine with the laptop turned away.
 *
 * The dial talks to swarf, never to the machine. The ring is a handwheel with a bank: every click adds its travel to
 * a lease (how far the machine may go ahead), and the machine's own jog (jogLease) runs toward the lease end, so a
 * steady turn is one continuous move and it comes to rest where the clicks run out. A gear is a step size and a speed:
 * fine gears (0.01 / 0.1 / 1 mm) are exact, one step a click, none dropped; slow / med / fast keep moving while you turn
 * and stop soon after you stop. A click the other way is a stop. Never over 2500 mm/min from the dial, nor over the
 * laptop's jog speed, with the driver's refusals and its stop. A machine that has not homed has no travel limits, so
 * the dial adds its own: no med/fast X/Y with the bit under 10 mm above its zero, no Z lease that ends below the zero
 * (fine gears at most 1 mm under). A held press becomes control's own zero for that axis.
 *
 * Link: Web Serial (the ESP32-S3's own USB, Espressif vendor id 0x303A), one JSON object per line.
 *   dial → swarf   {"k":"hello","dev":"swarf-dial","fw":...}   the answer to {"t":"hi"}
 *                  {"k":"ping"}                        every 500 ms
 *                  {"k":"jog","a":"x","i":1,"n":3}    n clicks (signed): axis, index into steps (X/Y) or stepsz (Z) = the gear
 *                  {"k":"zero","a":"z"}   {"k":"undo"}   {"k":"plate"}   {"k":"stop"}   {"k":"feed","n":1}
 *                  {"k":"pause"} (a running job)   {"k":"resume"} (a 2 s hold: the laptop's resume button)
 *                  {"k":"seen"} (a plate result read)   {"k":"path"} (send the path again)
 *   swarf → dial   {"t":"hi"}, and the status, 5-10 times a second while the dial is heard:
 *                  {"t":"s", st, m, u, x, y, z, zx, zy, zz, steps, stepsz, sd, sdz, skin, why, wid, undo,
 *                   plate, ptr, pl, pw, ov, ovk, pid, pr, px, py}
 *                  {"t":"p", id, pts} the job's cut path in XY (0..255), once per job
 * All the dial needs is said on the dial: the plate's checks, its result, every refusal.
 *
 * Rules:
 *   the bank: a click adds its travel to the lease, capped ahead of the bit (slow/med/fast 0.8 s of travel, fine gears the larger of that and 20 clicks); the machine
 *   runs at the gear's speed while lease remains and rests at the lease end; a click the same way goes on, one the other
 *   way is a stop (and the same way again for 250 ms is ignored); a changed axis or gear, the press, a silent link = stop;
 *   no jog while a program runs or is paused, or while the laptop holds a continuous jog;
 *   the dial never starts a job; it pauses one, and resumes one only on a 2 s hold that says the router starts;
 *   a zero can be put back for 4 s ({"k":"undo"}), unless the machine moved since;
 *   no word from the dial for 1.5 s, or the cable out: the dial is gone, nothing it sent is pending, and a jog
 *   or touch off it started is stopped (never a job). Swarf stops talking to a dial it isn't hearing (so the dial
 *   shows "no link") and says hi again on its next line; a stop or pause from it is taken even then.
 * The e-stop is the stop.
 */
(function () {
  'use strict';
  if (window.SwarfDial) return;
  window.SWARF_BUILDS = Object.assign(window.SWARF_BUILDS || {}, { 'swarf-dial.js': '__SWARF_BUILD__' });
  const VID = 0x303A;
  // gears per unit and axis, slowest first: [label, mm a click (0 = continuous: 0.35 s of travel), nominal mm/min].
  // The label is what the dial shows (sizes get the units after them, words do not).
  // med 2100 mm/min = 35 mm/s: the ShopBot's Y is quietest there and it is above X's rough band (docs/shopbot-motion.md); 1500 rattled Y (Phil)
  const WORDS_XY = [['slow', 0, 600], ['med', 0, 2100], ['fast', 0, 2500]];
  const GEARS_XY = { mm: [['0.01', 0.01, 250], ['0.1', 0.1, 250], ['1', 1, 600], ...WORDS_XY], in: [['0.001', 0.0254, 250], ['0.01', 0.254, 250], ['0.05', 1.27, 600], ...WORDS_XY] };
  const WORDS_Z = [['slow', 0, 300], ['fast', 0, 900]];
  const GEARS_Z = { mm: [['0.01', 0.01, 150], ['0.1', 0.1, 150], ['1', 1, 300], ...WORDS_Z], in: [['0.001', 0.0254, 150], ['0.01', 0.254, 150], ['0.05', 1.27, 300], ...WORDS_Z] };
  // the gear the dial starts on, and falls back to after a minute idle or a run: slow, in X/Y and in Z (Phil)
  const DEF = { in: [3, 3], mm: [3, 3] };
  const LEASE_S = 0.8, LEASE_CLICKS = 20, CLICK_S = 0.35, IGNORE_MS = 250, MAX_N = 20;
  const UNDO_MS = 4000;
  const DIAL_XY_MAX = 2500 / 60;   // mm/s: the dial never jogs faster than this, whatever the speed row says
  const DIAL_SAFE_Z = 10;          // mm above the zeroed top: an X/Y step over 10 mm (0.5 in) from the dial needs the bit this high
  const K = { mineAt: 0, at100: 0, hiAt: 0, wid: 0, plWhy: '', pl: '', plAt: 0, pid: 0, path: null, pathSent: -1, port: null, reader: null, writer: null, live: false, fw: '', heard: 0, bank: null, ign: null, undo: null, why: '', whyAt: 0, last: '', sentAt: 0, btn: null, opening: false };
  const R = () => window.__swarfRun;
  const S = () => (R() ? R().state : null);
  const enc = new TextEncoder(), dec = new TextDecoder();

  function units() { return R() && R().inch() ? 'in' : 'mm'; }
  // a gear as it runs now: speed in mm/s (the nominal, never over 2500 mm/min or the laptop's jog speed), mm a click
  function gear(axis, i) {
    const list = (axis === 'z' ? GEARS_Z : GEARS_XY)[units()], g = list[Math.max(0, Math.min(list.length - 1, i | 0))];
    const m = S() && S().machine, cj = m && m.cfg && m.cfg.jog, lap = cj ? (axis === 'z' ? cj.z : cj.xy) : 0;
    const v = Math.max(0.1, Math.min(g[2] / 60, DIAL_XY_MAX, lap > 0 ? lap : Infinity)), cont = !g[1];
    return { label: g[0], cont, v, per: cont ? CLICK_S * v : g[1], nom: g[2] };
  }
  const stepMm = (axis, i) => gear(axis, i).per;

  // what the dial may do now: '' = jog and zero allowed, else the reason in a few words
  function whyNot() {
    const s = S(), m = s && s.machine, st = m && m.state;
    if (!m || !st) return 'open control';
    if (!st.connected) return 'no machine';
    if (st.running) return 'program running';
    if (st.paused) return 'paused';
    if (m.homing) return 'homing';
    if (s.contHeld) return 'laptop jogging';
    return '';
  }
  function stateWord() {
    const s = S(), m = s && s.machine, st = m && m.state;
    if (!m || !st || !st.connected) return 'off';
    if (st.running && !st.paused) return 'running';
    if (st.paused) return 'paused';
    if (st.moving || m.homing) return 'moving';
    return 'idle';
  }
  function machineName() {
    const s = S(), m = s && s.machine, st = m && m.state;
    if (!m) return '';
    if (window.SwarfGrbl && m instanceof window.SwarfGrbl.GrblMachine) return 'MR-1';
    if (st && st.kind === 'sim') return 'sim';
    return 'ShopBot';
  }

  // what each turn of the ring does, per axis X Y Z: dn = what moves, dl = turned left, dr = turned right (the dial draws them as arrows).
  // ShopBot and sim: the table comes toward storage (right) or the wall (left), the router goes to the wall (right) or the shop (left).
  // MR-1's orientation is not known here, so it says the sign only.
  function dirWords() {
    const n = machineName();
    if (n === 'MR-1') return { dn: ['', '', ''], dl: ['X-', 'Y-', 'down'], dr: ['X+', 'Y+', 'up'] };
    if (!n) return { dn: ['', '', ''], dl: ['', '', ''], dr: ['', '', ''] };
    return { dn: ['table', 'router', 'bit'], dl: ['to wall', 'to shop', 'down'], dr: ['to storage', 'to wall', 'up'] };
  }

  // ---------------------------------------------------------------- swarf → dial
  function status(force) {
    if (!K.writer || !K.live) return;   // not heard: say nothing, so the dial falls to "no link" instead of looking live
    const s = S(), m = s && s.machine, st = m && m.state, u = units();
    const pos = (st && st.pos) || { x: 0, y: 0, z: 0 };
    const fmt = mm => (u === 'in' ? (mm / 25.4).toFixed(3) : mm.toFixed(2));   // 3 places in inches: the number stays big on the glass
    const skin = window.SwarfSkin ? SwarfSkin.get() : 'glass';
    const why = Date.now() - K.whyAt < 4000 ? K.why : '';
    const msg = {
      t: 's', st: stateWord(), m: machineName(), u,
      x: fmt(pos.x || 0), y: fmt(pos.y || 0), z: fmt(pos.z || 0),
      zx: s && (s.zx || s.zeroXY) ? 1 : 0, zy: s && (s.zy || s.zeroXY) ? 1 : 0, zz: s && s.zeroZ ? 1 : 0,
      steps: GEARS_XY[u].map(g => g[0]), stepsz: GEARS_Z[u].map(g => g[0]), sd: DEF[u][0], sdz: DEF[u][1], skin, why, undo: K.undo && Date.now() < K.undo.until ? K.undo.a : '',
      plate: m && m.zZero && !(window.SwarfGrbl && m instanceof window.SwarfGrbl.GrblMachine) ? 1 : 0,
      pl: K.pl === 'done' && Date.now() - K.plAt > 15000 ? '' : K.pl,   // a failed plate stays until the dial says seen
      pw: K.pl === 'fail' ? K.plWhy : '', wid: K.wid,
      ptr: (() => { const tr = (m && m.plateCfg && m.plateCfg.travel) || 150; return u === 'in' ? `${+(tr / 25.4).toFixed(1)} in` : `${Math.round(tr)} mm`; })(),
      ov: st ? (air() ? (st.rate || 100) : (st.override || 100)) : 100, ovk: air() ? 'air' : 'feed',
      ...dirWords()
    };
    // the job's time left, in words, and when it ends by the clock
    const left = s && R() && R().dialLeft ? R().dialLeft() : null;
    if (left) { msg.tl = left.tl; msg.te = left.te; }
    // the job's path, and where the bit is on it (0..255 in the path's box)
    const j = path();
    if (j) {
      msg.pid = j.id; msg.pr = Math.round(j.frac * 1000);
      msg.px = Math.round(((pos.x || 0) - j.b[0]) * j.k); msg.py = Math.round(((pos.y || 0) - j.b[1]) * j.k);
      if (K.pathSent !== j.id) { K.pathSent = j.id; send(JSON.stringify({ t: 'p', id: j.id, pts: j.pts })); }
    }
    const line = JSON.stringify(msg);
    // on change at once; unchanged, 5 times a second so the dial knows swarf is there
    if (!force && line === K.last && Date.now() - K.sentAt < 200) return;
    K.last = line; K.sentAt = Date.now();
    send(line);
  }
  // an air cut runs on setRate (50-400 %), a cut on the feed override (50-150 %)
  function air() { const s = S(); return !!(s && s.job === 'air' && s.machine && s.machine.setRate && s.machine.state.running); }
  // the cut moves in XY, at most 240 points, scaled into 0..255 keeping the shape
  function path() {
    const r = R(); if (!r || !r.dialJob) return null;
    const j = r.dialJob(); const mv = j.moves;
    if (!mv || !mv.length) return null;
    if (!K.path || K.path.src !== mv) {
      const cut = mv.filter(m => !m.rapid);
      const use = cut.length ? cut : mv;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const m of use) { x0 = Math.min(x0, m.x0, m.x); x1 = Math.max(x1, m.x0, m.x); y0 = Math.min(y0, m.y0, m.y); y1 = Math.max(y1, m.y0, m.y); }
      const k = 255 / Math.max(1e-6, x1 - x0, y1 - y0);
      const every = Math.max(1, Math.ceil(use.length / 240)), pts = [];
      for (let i = 0; i < use.length; i += every) { const m = use[i]; pts.push(Math.round((m.x - x0) * k), Math.round((m.y - y0) * k)); }
      K.pid = (K.pid % 9999) + 1;
      K.path = { src: mv, id: K.pid, pts, b: [x0, y0], k };
    }
    return { ...K.path, frac: j.frac };
  }
  let writing = Promise.resolve();
  function send(line) {
    const w = K.writer; if (!w) return;
    writing = writing.then(() => w.write(enc.encode(line + '\n'))).catch(() => { /* gone: the read loop closes it */ });
  }
  // every refusal gets a number, so the dial shows it again (and longer) even when the words repeat
  function refuse(why) { K.why = why; K.whyAt = Date.now(); K.wid = (K.wid % 9999) + 1; status(true); }

  // ---------------------------------------------------------------- dial → swarf
  function onLine(line) {
    let k; try { k = JSON.parse(line); } catch (e) { return; }
    if (!k || typeof k.k !== 'string') return;
    K.heard = Date.now();
    if (k.k === 'hello') { K.fw = String(k.fw || ''); K.live = k.dev === 'swarf-dial' || k.dev === 'swarf-dial'; paint(); status(true); return; }
    // a stop or a pause is taken even from a dial Swarf has stopped hearing as live: it only ever halts
    if (K.port && !K.live && (k.k === 'stop' || k.k === 'pause')) { if (k.k === 'stop') stop(); else if (R() && R().dialPause) R().dialPause(); }
    if (!K.live) {   // a dial talking that Swarf stopped hearing (a stall on the laptop): ask it to say hello again
      if (K.port && Date.now() - K.hiAt > 500) { K.hiAt = Date.now(); send('{"t":"hi"}'); }
      return;
    }
    if (k.k === 'ping') return;
    if (k.k === 'jog') return jog(k);
    if (k.k === 'zero') return zero(k);
    if (k.k === 'undo') return undo();
    if (k.k === 'stop') return stop();
    if (k.k === 'pause') { if (R() && R().dialPause) R().dialPause(); return status(true); }
    if (k.k === 'resume') return resume();
    if (k.k === 'plate') return plate();
    if (k.k === 'feed') return feed(k);
    if (k.k === 'path') { K.pathSent = -1; return; }
    if (k.k === 'seen') { if (K.pl === 'done' || K.pl === 'fail') K.pl = ''; status(true); return; }
  }

  // ---- the bank: the ring as a handwheel
  const machine = () => (S() && S().machine) || null;
  // a bank jog still running on the machine
  const bankLive = () => { const m = machine(); return !!(K.bank && m && m.leaseActive && m.leaseActive()); };
  // the lowest the lease may go on Z: the zero (fine gears 1 mm under, as before), or nothing before Z is zeroed
  function zFloor(B) { return S().zeroZ ? (B.cont || B.per >= 1 ? 0 : -1) : -Infinity; }
  // where the lease may end: n more clicks past the bank, never further than 0.8 s of travel (or 20 clicks) ahead of the bit
  function leaseEnd(B, from, n, pos) {
    let end = from + B.dir * n * B.per;
    // fine gears bank up to 20 clicks (exact steps, none dropped); slow/med/fast no more than 0.8 s of travel, so it stops soon after you do
    const cap = B.cont ? LEASE_S * B.v : Math.max(LEASE_S * B.v, LEASE_CLICKS * B.per);
    if ((end - pos) * B.dir > cap) end = pos + B.dir * cap;
    if (B.a === 'z' && B.dir < 0) end = Math.max(end, zFloor(B));
    return end;
  }
  function jog(k) {
    const a = String(k.a || '').toLowerCase(), c = Math.round(+k.n || 0);
    if (!/^[xyz]$/.test(a) || !c) return;
    const dir = c > 0 ? 1 : -1, cnt = Math.min(MAX_N, Math.abs(c)), now = Date.now();
    // a jog ends the undo window: undo after a nudge would put the old reading on the new place
    K.undo = null;
    // right after a reversal stop the rest of that stroke is ignored
    if (K.ign && K.ign.a === a && K.ign.dir === dir && now < K.ign.until) return;
    const why = whyNot(); if (why) return refuse(why);
    const s = S(), m = s.machine, st = m.state, B = bankLive() ? K.bank : null;
    if (B) {
      // another axis or gear, or a click back: a stop, bank emptied
      if (a !== B.a || (k.i | 0) !== B.i) return stopBank();
      if (dir !== B.dir) { stopBank(); K.ign = { a, dir, until: now + IGNORE_MS }; return; }
      const end = leaseEnd(B, B.end, cnt, st.pos[a] || 0);
      B.last = now;
      if ((end - B.end) * dir > 1e-9) { B.end = end; try { m.jogLease(a, dir, B.v, end); } catch (e) { /* the tick sees the lease gone */ } }
      return;
    }
    // coming to rest from a stop (or a laptop move): nothing starts
    if (st.moving || (m.busy && m.busy()) || m.stacking) return;
    if (!m.jogLease) return refuse('no dial jog here');
    if (R().jogSpeed) R().jogSpeed();   // the laptop's jog speed row applies to the dial too
    const g = gear(a, k.i), p0 = st.pos[a] || 0;
    // the dial's own limits (the ShopBot without home switches has none): the bit up before a quick X/Y jog,
    // and no Z lease that ends below the zeroed top of the work
    if (a !== 'z' && g.cont && g.nom > 600 && s.zeroZ && (st.pos.z || 0) < DIAL_SAFE_Z) return refuse('raise Z first');
    const nb = { a, dir, i: k.i | 0, v: g.v, per: g.per, cont: g.cont, end: p0, p0, last: now, start: now, moved: false, note0: st.note };
    if (a === 'z' && dir < 0 && p0 - zFloor(nb) < 1e-6) return refuse('below Z zero');
    nb.end = leaseEnd(nb, p0, cnt, p0);
    if ((nb.end - p0) * dir <= 1e-9) return refuse(a === 'z' ? 'below Z zero' : 'no room');
    K.bank = nb; K.mineAt = now;
    let r;
    try { r = m.jogLease(a, dir, g.v, nb.end); } catch (e) { K.bank = null; return refuse('jog refused'); }
    // the driver refuses by leaving a note and not moving: say it on the dial
    if (r === false) { K.bank = null; return refuse(String(st.note && st.note !== nb.note0 ? st.note : 'jog refused').replace(/^not moved: /, '').slice(0, 30)); }
    status(true);
  }
  // a stop: Swarf's own (Space / Esc), and the bank is empty
  function stopBank() {
    const m = machine(); K.bank = null; K.ign = null;
    if (R() && R().dialStop) R().dialStop();
    if (m && m.jogRelease && m.leaseActive && m.leaseActive()) m.jogRelease();   // a lease still being handed over has no motion for dialStop to see
    status(true);
  }
  // 10 times a second: a bank jog ends (release, idle, zero allowed again) once the lease is used up and the machine rests
  function bankTick() {
    const B = K.bank, m = machine(); if (!B) return;
    if (!m) { K.bank = null; return; }
    const st = m.state, now = Date.now();
    if (st.moving || Math.abs((st.pos[B.a] || 0) - B.p0) > 1e-4) B.moved = true;
    if (!bankLive()) {   // the machine ended it (the ShopBot and the sim end at the lease end by themselves, or a stop)
      if (!B.moved && st.note && st.note !== B.note0) refuse(String(st.note).replace(/^not moved: /, '').slice(0, 30));
      K.bank = null; return;
    }
    // used up: at the end (or it never will be: the driver's travel stops it short) with nothing moving and no click for a moment
    const reached = (B.end - (st.pos[B.a] || 0)) * B.dir <= 0.002;
    if (!st.moving && now - B.last > 150 && (reached || now - B.last > 1500)) { K.bank = null; Promise.resolve(m.jogRelease()).catch(() => {}).finally(() => status(true)); }
  }

  async function zero(k) {
    const a = String(k.a || '').toLowerCase();
    if (!/^[xyz]$/.test(a)) return;
    const why = whyNot(); if (why) return refuse(why);
    const s = S(), m = s.machine;
    if (m.state.moving) return refuse('still moving');
    // what undo puts back: the position here before, and control's own zero marks
    const was = { a, pos: m.state.pos[a] || 0, zx: s.zx, zy: s.zy, zeroXY: s.zeroXY, zeroZ: s.zeroZ, zStale: s.zStale, traced: s.traced, zeroSetAt: s.zeroSetAt, zeroFor: s.zeroFor, zeroLost: s.zeroLost, g54ok: s.g54ok, zBit: s.zBit };
    await R().zero(a);
    if (Math.abs(m.state.pos[a] || 0) < 1e-6) K.undo = { ...was, at: { ...m.state.pos }, until: Date.now() + UNDO_MS };
    else refuse('zero not set');
    status(true);
  }
  async function undo() {
    const u = K.undo; K.undo = null;
    if (!u || Date.now() > u.until) return refuse('too late to undo');
    const why = whyNot(); if (why) return refuse(why);
    const s = S(), m = s.machine;
    if (!m.setWork) return refuse('cannot undo here');
    // moved since (a laptop jog, a go-to, the plate): the old reading would land on a new place
    if (m.state.moving || ['x', 'y', 'z'].some(q => Math.abs((m.state.pos[q] || 0) - (u.at[q] || 0)) > 1e-4)) return refuse('moved: not undone');
    const ok = await m.setWork(u.a, u.pos);
    if (ok === false) return refuse('not undone');
    for (const f of ['zx', 'zy', 'zeroXY', 'zeroZ', 'zStale', 'traced', 'zeroSetAt', 'zeroFor', 'zeroLost', 'g54ok', 'zBit']) s[f] = u[f];
    R().refresh();
    status(true);
  }
  // a 2 s hold while paused: the laptop's resume button. Refused (router unknown, e-stop, plan problems): said on the dial.
  async function resume() {
    const m = S() && S().machine; if (!m || !m.state.paused || !R() || !R().dialResume) return;
    const note = m.state.note;
    let r; try { r = await R().dialResume(); } catch (e) { r = { ok: false, why: 'not resumed' }; }
    if (r && r.ok === false) return refuse(String(r.why || 'not resumed').slice(0, 30));
    // the driver may wait (a fresh e-stop read, the router spinning up) before it lets go of the pause
    setTimeout(() => { if (m.state.paused) refuse(String(m.state.note && m.state.note !== note ? m.state.note : 'not resumed').slice(0, 30)); else status(true); }, 4000);
  }
  // a press while anything moves: the stop Space and Esc give
  function stop() { K.bank = null; K.ign = null; if (R() && R().dialStop) R().dialStop(); { const m = machine(); if (m && m.jogRelease && m.leaseActive && m.leaseActive()) m.jogRelease(); } status(true); }
  async function plate() {
    const why = whyNot(); if (why) return refuse(why);
    if (S().machine.state.moving) return refuse('still moving');
    K.pl = 'touching'; K.plAt = Date.now(); K.mineAt = Date.now(); status(true);
    const r = await R().dialPlate();
    K.pl = r.ok ? 'done' : 'fail'; K.plAt = Date.now(); K.plWhy = r.ok ? '' : String(r.why || 'Z not zeroed').slice(0, 44);
    status(true);
  }
  // the ring while a program runs: 5 % a click, and a stop at 100 on the way through
  function feed(k) {
    const s = S(), m = s && s.machine, st = m && m.state, n = k.n > 0 ? 1 : k.n < 0 ? -1 : 0;
    if (!st || !st.running || !n) return;
    const a = air(), cur = a ? (st.rate || 100) : (st.override || 100);
    // 100 is a detent: the ring rests there 600 ms before it goes on through
    if (cur === 100 && Date.now() - K.at100 < 600) return;
    let v = cur + n * 5;
    if ((cur < 100 && v >= 100) || (cur > 100 && v <= 100)) { v = 100; K.at100 = Date.now(); }
    if (a) m.setRate(v); else if (m.setOverride) m.setOverride(v); else return refuse('no feed override');
    R().refresh(); status(true);
  }

  // ---------------------------------------------------------------- the port
  async function openPort(port) {
    if (K.port || K.opening) return false;
    K.opening = true;
    try {
      await port.open({ baudRate: 115200 });
    } catch (e) { K.opening = false; return false; }
    K.port = port; K.heard = Date.now(); K.live = false;
    K.writer = port.writable.getWriter();
    K.opening = false;
    readLoop(port);
    send('{"t":"hi"}');
    paint();
    return true;
  }
  async function readLoop(port) {
    let buf = '';
    try {
      K.reader = port.readable.getReader();
      for (;;) {
        const { value, done } = await K.reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line[0] === '{') onLine(line); }
        if (buf.length > 4096) buf = '';
      }
    } catch (e) { /* unplugged */ }
    if (K.port === port) drop();
  }
  // the dial gone while a move it started still runs: stop it (no dial, no dial stop)
  function stopMine() {
    const m = S() && S().machine; if (!m) return;
    if (m.state.running) return;   // a job is the laptop's: the dial gone never stops it
    const jogging = bankLive();
    K.bank = null;
    if (jogging || K.pl === 'touching') { if (R() && R().dialStop) R().dialStop(); if (jogging && m.jogRelease) m.jogRelease(); }
  }
  async function drop() {
    stopMine();
    const p = K.port;
    const r = K.reader, w = K.writer;
    K.port = null; K.live = false; K.undo = null; K.bank = null; K.reader = K.writer = null;
    try { if (r) await r.cancel(); } catch (e) { /* gone */ }
    try { if (r) r.releaseLock(); } catch (e) { /* gone */ }
    // a status line still being written held the writer, so the port never closed and Chrome kept the dial
    // (the flasher then found it busy): abort what is pending, then let go
    try { if (w) await w.abort(); } catch (e) { /* gone */ }
    try { if (w) w.releaseLock(); } catch (e) { /* gone */ }
    try { if (p) await p.close(); } catch (e) { console.warn('swarf dial: the port did not close', e); }
    paint();
  }
  const ours = p => { const i = p.getInfo ? p.getInfo() : {}; return i.usbVendorId === VID; };
  // opened by itself (page load, a plug-in): a port with Espressif's id that says no hello in 2.5 s is not a dial; let it go
  async function autoOpen(p) { if (await openPort(p)) setTimeout(() => { if (K.port === p && !K.live) drop(); }, 2500); return K.port === p; }
  async function known() {
    if (!navigator.serial) return;
    try { for (const p of await navigator.serial.getPorts()) if (ours(p) && !p.readable && await autoOpen(p)) return; } catch (e) { /* none */ }
  }
  async function ask() {
    if (!navigator.serial) return R() && R().tell('The Swarf Dial needs Chrome or Edge (Web Serial).', 'warn');
    if (K.port) { await drop(); return; }
    let p;
    try { p = await navigator.serial.requestPort({ filters: [{ usbVendorId: VID }] }); }
    catch (e) { R() && R().tell('No dial picked. Plug the Swarf Dial in, press connect dial, and pick "Swarf Dial" in the box under the address bar.', 'warn'); return; }
    if (!(await openPort(p))) { R() && R().tell('The dial did not open: another tab or program has it. Close that, then press connect dial again.', 'warn'); return; }
    // no hello within 2 s: a port, but not running the dial's firmware
    setTimeout(() => { if (K.port === p && !K.live) R() && R().tell('That port is not answering as the Swarf Dial: is the dial firmware on it?', 'warn'); }, 2000);
  }

  // ---------------------------------------------------------------- the chip in control's header
  function paint() {
    if (!navigator.serial) return;   // Safari, Firefox: no Web Serial, so no dial and no button
    const conn = document.querySelector('#swarf-run .sr-conn');
    if (!conn) return;
    if (!K.btn || !conn.contains(K.btn)) {
      K.btn = document.createElement('button');
      K.btn.className = 'sr-dial';
      K.btn.addEventListener('click', ask);
      conn.insertBefore(K.btn, conn.firstChild);
    }
    const on = !!K.port && K.live;
    K.btn.textContent = on ? 'dial ●' : K.port ? 'dial …' : 'connect dial';
    K.btn.title = on ? `Swarf Dial connected${K.fw ? ' (' + K.fw + ')' : ''}: click to let go of it` : 'Swarf Dial, still testing: help, then search "swarf dial"';
    K.btn.style.color = on ? '#3fbf6a' : '';
    K.btn.style.borderColor = on ? '#3fbf6a' : '';
  }

  // 10 times a second: status out, a silent dial dropped, the chip kept in the header
  setInterval(() => {
    if (K.port && K.live && Date.now() - K.heard > 1500) { K.live = false; K.undo = null; stopMine(); paint(); }
    if (K.undo && Date.now() > K.undo.until) { K.undo = null; status(true); }
    bankTick();
    status(false);
    if (!K.btn || !document.contains(K.btn)) paint();
  }, 100);
  if (navigator.serial) {
    navigator.serial.addEventListener('connect', e => { if (ours(e.target)) setTimeout(() => autoOpen(e.target), 600); });
    navigator.serial.addEventListener('disconnect', e => { if (e.target === K.port) drop(); });
    setTimeout(known, 1500);
  }

  // ?dial=virtual: the dial in the page (swarf-dial-virtual.js), on a port shaped like Web Serial
  try {
    if (new URLSearchParams(location.search).get('dial') === 'virtual') {
      const sc = document.createElement('script'); sc.src = 'swarf-dial-virtual.js'; document.head.append(sc);
    }
  } catch (e) { /* no URL */ }

  window.SwarfDial = { state: K, ask, drop, status, whyNot, stepMm, onLine, openVirtual: p => openPort(p) };
})();
