/*
 * Swarf Dial: a USB jog dial for control (still being tested). A round touchscreen with a turning ring, a
 * press on the whole face and 8 LEDs, used at the machine with the laptop turned away.
 *
 * The dial talks to swarf, never to the machine. A click of the ring becomes one call to the machine's own
 * jog, as control's step buttons make it, at the laptop's jog speed (never over 2500 mm/min from the dial),
 * with the driver's refusals and its stop. A machine that has not homed has no travel limits, so the dial
 * adds its own: no X/Y step over 10 mm (0.5 in) with the bit under 10 mm above its zero, no Z step that ends
 * below the zero (fine steps at most 1 mm under). A held press becomes control's own zero for that axis.
 *
 * Link: Web Serial (the ESP32-S3's own USB, Espressif vendor id 0x303A), one JSON object per line.
 *   dial → swarf   {"k":"hello","dev":"swarf-dial","fw":...}   the answer to {"t":"hi"}
 *                  {"k":"ping"}                        every 500 ms
 *                  {"k":"jog","a":"x","i":1,"n":1}    one click: axis, index into steps (X/Y) or stepsz (Z), +1 / -1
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
 *   one click = one step, never more than one step ahead: a click that lands while the last
 *   step still moves is dropped, so the machine stops when the hand stops;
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
  // step sizes per unit and axis, smallest first: X and Y reach 250 mm (10 in), Z 25 mm (1 in)
  const STEPS = { in: [0.001, 0.01, 0.1, 0.5, 1, 2, 4, 10], mm: [0.01, 0.1, 1, 10, 50, 100, 250] };
  const STEPS_Z = { in: [0.001, 0.01, 0.05, 0.1, 0.5, 1], mm: [0.01, 0.1, 1, 10, 25] };
  // the step the dial starts on, and falls back to after a minute idle or a run: 50 mm (2 in) in X/Y, 1 mm (0.05 in) in Z
  const DEF = { in: [5, 2], mm: [4, 2] };
  const UNDO_MS = 4000;
  const DIAL_XY_MAX = 2500 / 60;   // mm/s: the dial never jogs faster than this, whatever the speed row says
  const DIAL_SAFE_Z = 10;          // mm above the zeroed top: an X/Y step over 10 mm (0.5 in) from the dial needs the bit this high
  const K = { mineAt: 0, at100: 0, hiAt: 0, wid: 0, plWhy: '', pl: '', plAt: 0, pid: 0, path: null, pathSent: -1, port: null, reader: null, writer: null, live: false, fw: '', heard: 0, busyUntil: 0, inflight: false, undo: null, why: '', whyAt: 0, last: '', sentAt: 0, btn: null, opening: false };
  const R = () => window.__swarfRun;
  const S = () => (R() ? R().state : null);
  const enc = new TextEncoder(), dec = new TextDecoder();

  function units() { return R() && R().inch() ? 'in' : 'mm'; }
  function stepMm(axis, i) {
    const u = units(), list = (axis === 'z' ? STEPS_Z : STEPS)[u];
    const k = Math.max(0, Math.min(list.length - 1, i | 0));
    return u === 'in' ? list[k] * 25.4 : list[k];
  }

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
      steps: STEPS[u].map(String), stepsz: STEPS_Z[u].map(String), sd: DEF[u][0], sdz: DEF[u][1], skin, why, undo: K.undo && Date.now() < K.undo.until ? K.undo.a : '',
      plate: m && m.zZero && !(window.SwarfGrbl && m instanceof window.SwarfGrbl.GrblMachine) ? 1 : 0,
      pl: K.pl === 'done' && Date.now() - K.plAt > 15000 ? '' : K.pl,   // a failed plate stays until the dial says seen
      pw: K.pl === 'fail' ? K.plWhy : '', wid: K.wid,
      ptr: (() => { const tr = (m && m.plateCfg && m.plateCfg.travel) || 150; return u === 'in' ? `${+(tr / 25.4).toFixed(1)} in` : `${Math.round(tr)} mm`; })(),
      ov: st ? (air() ? (st.rate || 100) : (st.override || 100)) : 100, ovk: air() ? 'air' : 'feed'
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

  function jog(k) {
    const a = String(k.a || '').toLowerCase(), n = k.n > 0 ? 1 : k.n < 0 ? -1 : 0;
    if (!/^[xyz]$/.test(a) || !n) return;
    // a jog ends the undo window: undo after a nudge would put the old reading on the new place
    K.undo = null;
    const why = whyNot(); if (why) return refuse(why);
    const s = S(), m = s.machine, st = m.state, now = Date.now();
    // one step ahead at most: a click while the last one still moves (or is still being handed to the card) is dropped, not saved
    if (K.inflight || st.moving || now < K.busyUntil || (m.busy && m.busy()) || m.stacking) return;
    const d = n * stepMm(a, k.i);
    // the dial's own limits (the ShopBot without home switches has none): the bit up before a long X/Y step,
    // and no Z step that ends below the zeroed top of the work
    if (a !== 'z' && Math.abs(d) > 13 && s.zeroZ && (st.pos.z || 0) < DIAL_SAFE_Z) return refuse('raise Z first');
    if (a === 'z' && d < 0 && s.zeroZ && (Math.abs(d) >= 1 ? (st.pos.z || 0) + d < -1e-6 : (st.pos.z || 0) + d < -1 - 1e-6)) return refuse('below Z zero');   // fine steps may go 1 mm under, no further
    // the laptop's jog speed, never faster than 2500 mm/min from the dial
    if (R().jogSpeed) R().jogSpeed();
    if (m.cfg && m.cfg.jog && m.cfg.jog.xy > DIAL_XY_MAX) m.cfg.jog = { ...m.cfg.jog, xy: DIAL_XY_MAX, z: Math.min(m.cfg.jog.z || DIAL_XY_MAX, DIAL_XY_MAX) };
    const v = (a === 'z' ? (m.cfg && m.cfg.jog && m.cfg.jog.z) : (m.cfg && m.cfg.jog && m.cfg.jog.xy)) || 25;   // mm/s
    K.busyUntil = now + Math.max(60, Math.abs(d) / v * 1000);
    K.inflight = true; K.mineAt = now;
    const note = st.note;
    let r;
    try { r = m.jog(a, d); } catch (e) { K.inflight = false; return refuse('jog refused'); }
    // the ShopBot driver refuses by leaving a note and not moving: say it on the dial
    if (r === undefined && !st.moving && !m.stacking && st.note && st.note !== note) { K.inflight = false; return refuse(String(st.note).replace(/^not moved: /, '').slice(0, 30)); }
    Promise.resolve(r).then(ok => { if (ok === false && st.note) refuse(String(st.note).slice(0, 30)); })
      .catch(() => refuse('jog refused')).finally(() => { K.inflight = false; status(true); });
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
  function stop() { if (R() && R().dialStop) R().dialStop(); status(true); }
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
    const jogging = (K.inflight || Date.now() < K.busyUntil + 500) && m.state.moving;
    if (jogging || K.pl === 'touching') { if (R() && R().dialStop) R().dialStop(); }
  }
  async function drop() {
    stopMine();
    const p = K.port;
    const r = K.reader, w = K.writer;
    K.port = null; K.live = false; K.undo = null; K.inflight = false; K.reader = K.writer = null;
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
    catch (e) { R() && R().tell('No dial picked. Plug the Swarf Dial in, press connect dial, and pick "USB JTAG/serial debug unit" in the box under the address bar.', 'warn'); return; }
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
    if (K.port && K.live && Date.now() - K.heard > 1500) { K.live = false; K.inflight = false; K.undo = null; stopMine(); paint(); }
    if (K.undo && Date.now() > K.undo.until) { K.undo = null; status(true); }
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
