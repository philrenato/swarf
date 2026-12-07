/*
 * Swarf Dial, virtual: the dial in the page, with the same faces, the same input rules and the same
 * JSON lines as its firmware, hardware/swarf-dial/swarf_dial/swarf_dial.ino (keep the two in step). It plugs into swarf-dial.js through a port shaped
 * like a Web Serial port, so the link code under test is the code the real dial uses.
 *
 * Opens with ?dial=virtual. Hands: wheel or [ ] = turn one click; Enter / middle of the dial =
 * press (hold 1.3 s = zero the axis); click X Y Z or the step button on the face = tap; drag sideways = swipe.
 * Window.SwarfDialVirtual drives it from a gate: turn(n), burst(n) (n clicks in one line), press(ms), tap(x, y), canvas.
 */
(function () {
  'use strict';
  if (window.SwarfDialVirtual) return;
  window.SWARF_BUILDS = Object.assign(window.SWARF_BUILDS || {}, { 'swarf-dial-virtual.js': '__SWARF_BUILD__' });
  const FW = 'sk00000-025v';
  const THEMES = {
    swarf:   { bg: '#0a0808', pane: '#16110f', line: '#3a1e18', ink: '#e8e2d6', ink2: '#8a857c', accent: '#d02020', stop: '#d02020', tick: '#7a5a50', onAccent: '#fff', warn: '#e0a040', ok: '#3fbf6a', x: '#ff4fa8', y: '#5cdc48', z: '#2ccfe8', hi: '#000', lo: '#000', bevel: false },
    glass:   { bg: '#f1f1f2', pane: '#fafafa', line: '#d3d4d5', ink: '#212223', ink2: '#57585a', accent: '#3e4146', stop: '#c22a1d', tick: '#b1b2b4', onAccent: '#fff', warn: '#805a1e', ok: '#2e7d4f', x: '#e0479a', y: '#3c9230', z: '#0e8aae', hi: '#fff', lo: '#b1b2b4', bevel: false },
    classic: { bg: '#c0c0c0', pane: '#dfdfdf', line: '#808080', ink: '#000', ink2: '#404040', accent: '#000080', stop: '#c00000', tick: '#707070', onAccent: '#fff', warn: '#7a4e00', ok: '#008000', x: '#b0186e', y: '#1f7a12', z: '#005f86', hi: '#fff', lo: '#404040', bevel: true }
  };
  // layout: the firmware's numbers
  // the face is round: each row is as wide as the glass allows at its height, clear of the rim and the ticks
  const CX = 180, CY = 180, PILL_Y = 232, PILL_H = 60, PILL_GAP = 6, CHIP_Y = 162, CHIP_W = 236, CHIP_H = 60;
  const PLATE = { x: 120, y: 56, w: 120, h: 40 };
  // classic's square corners need narrower pills to stay off the ticks
  const pillW = () => (T().bevel ? 72 : 78);
  const pillX = a => CX - (pillW() * 3 + PILL_GAP * 2) / 2 + a * (pillW() + PILL_GAP);
  const FONT = '"DejaVu Sans", Verdana, sans-serif';

  const V = {
    skin: 'glass', st: 'off', m: '', u: 'in', pos: ['0.0000', '0.0000', '0.0000'], steps: ['0.01', '0.1', '1', 'slow', 'med', 'fast'], stepsz: ['0.01', '0.1', '1', 'slow', 'fast'], resumeHold: 0, stopY: -1, plateDrawn: false,
    zeroed: [false, false, false], why: '', whyMs: 0, heard: 0,
    axis: 0, stepI: [3, 3], defS: 3, defSZ: 3, lastU: '', stopUntil: 0, zeroPendMs: 0, stepMode: false, tickTurn: 0, zeroHold: 0, zeroSentMs: 0, undoUntil: 0, flashMs: 0, flashDir: 0, lastClickMs: 0,
    btn: false, fired: false, btnT0: 0, mutedUntil: 0,
    plate: false, pl: '', plWhy: '', q: -1, qMs: 0, plDoneSeen: false, plFailSeen: false, wid: 0, dn: ['', '', ''], dl: ['', '', ''], dr: ['', '', ''], jogMuteUntil: 0, swSeenMs: -1e9, undoHold: 0, zeroFlashMs: -1e9, lostRun: false, wasLive: false, lastFace: 'nolink', leds: Array(8).fill('#000'), ov: 100, ovk: 'feed', pr: 0, pid: 0, px: -1, py: -1, path: null, pathId: 0
  };
  // the step, kept per axis family: Z never inherits an X/Y step (as the firmware's stepI)
  Object.defineProperty(V, 'stepIdx', { get() { return V.stepI[V.axis === 2 ? 1 : 0]; }, set(v) { V.stepI[V.axis === 2 ? 1 : 0] = v; } });
  const now = () => performance.now();
  const linked = ms => V.heard && ms - V.heard < 1500;
  const maxStep = () => (V.axis === 2 ? V.stepsz : V.steps).length - 1;
  const isNum = s => /^[0-9]/.test(s);   // a gear is a size (0.01) or a word (slow): units follow only a size
  const stepStr = i => (V.axis === 2 ? V.stepsz : V.steps)[Math.max(0, Math.min(maxStep(), i))];
  const AX = 'xyz';

  // ------------------------------------------------ the port (shaped like Web Serial)
  let toSwarf = null;
  const enc = new TextEncoder(), dec = new TextDecoder();
  let inbuf = '';
  const out = obj => { if (toSwarf) try { toSwarf.enqueue(enc.encode(JSON.stringify(obj) + '\n')); } catch (e) { /* closed */ } };
  const port = {
    readable: null, writable: null,
    getInfo: () => ({ usbVendorId: 0x303A, usbProductId: 0x1001 }),
    async open() {
      this.readable = new ReadableStream({ start: c => { toSwarf = c; }, cancel: () => { toSwarf = null; } });
      this.writable = new WritableStream({ write: chunk => { inbuf += dec.decode(chunk, { stream: true }); let i; while ((i = inbuf.indexOf('\n')) >= 0) { const l = inbuf.slice(0, i); inbuf = inbuf.slice(i + 1); onLine(l); } } });
    },
    async close() { try { if (toSwarf) toSwarf.close(); } catch (e) { /* closed */ } toSwarf = null; this.readable = this.writable = null; }
  };
  function onLine(l) {
    let s; try { s = JSON.parse(l); } catch (e) { return; }
    const ms = now();
    if (s.t === 'hi') { out({ k: 'hello', dev: 'swarf-dial', fw: FW }); return; }
    if (s.t === 'p' && Array.isArray(s.pts)) { V.path = s.pts; V.pathId = s.id; return; }
    if (s.t !== 's') return;
    if (!V.heard) out({ k: 'hello', dev: 'swarf-dial', fw: FW });
    V.heard = ms;
    V.st = s.st || 'off'; V.m = s.m || ''; V.u = s.u || 'in';
    V.pos = [s.x, s.y, s.z].map(String);
    V.zeroed = [!!s.zx, !!s.zy, !!s.zz];
    if (s.why && (s.why !== V.why || s.wid !== V.wid)) V.whyMs = ms;   // a new refusal (or the same words again) shows 4 s
    V.why = s.why || ''; V.wid = s.wid || 0;
    if (s.undo && V.zeroPendMs && ms - V.zeroPendMs < 3000) { V.zeroPendMs = 0; V.zeroFlashMs = ms; V.undoUntil = ms + 4000; }   // the flash says Swarf took the zero
    if (!s.undo && V.undoUntil && ms - V.zeroSentMs > 800) V.undoUntil = 0;
    if (THEMES[s.skin]) V.skin = s.skin;
    if (Array.isArray(s.steps)) V.steps = s.steps.slice(0, 8).map(String);
    if (Array.isArray(s.stepsz)) V.stepsz = s.stepsz.slice(0, 8).map(String); else if (Array.isArray(s.steps)) V.stepsz = V.steps.slice(0, -1);
    // the defaults (10 mm X/Y, 1 mm Z): taken on the first status and when the units change
    if (s.sd != null) V.defS = s.sd; if (s.sdz != null) V.defSZ = s.sdz;
    if (V.lastU !== V.u) { V.lastU = V.u; V.stepI = [V.defS, V.defSZ]; }
    // what each turn does, per axis: the words for the arrows (none from an older Swarf: no arrows)
    for (const k of ['dn', 'dl', 'dr']) V[k] = [0, 1, 2].map(i => (Array.isArray(s[k]) && typeof s[k][i] === 'string' ? s[k][i] : '').slice(0, 10));
    V.plate = !!s.plate; if ((s.pl || '') !== V.pl) { V.pl = s.pl || ''; if (V.pl === 'done') V.plDoneSeen = false; if (V.pl === 'fail') V.plFailSeen = false; }
    V.plWhy = s.pw || '';
    V.ptr = s.ptr || '2 in'; V.ov = s.ov || 100; V.ovk = s.ovk || 'feed'; V.tl = s.tl || ''; V.te = s.te || '';
    V.pr = (s.pr || 0) / 1000; V.px = s.px == null ? -1 : s.px; V.py = s.py == null ? -1 : s.py;
    if (s.pid && s.pid !== V.pathId && s.pid !== V.pid) out({ k: 'path' });
    V.pid = s.pid || 0;
    if (!s.pid) { V.pid = 0; V.path = null; V.pathId = 0; }
  }

  // ------------------------------------------------ input, as the firmware
  // the plate's questions, one a screen: a press is yes, the ring backs out, the last yes touches off
  const QS = [['Bit over the board?', 'at most @ above', ''], ['Clip on the bit?', 'wire clear of the bit', ''], ['Plate under the bit?', 'flat on the board', 'Hands clear']];   // the third line is the safety line, in full ink
  const Q_MS = 20000, MUTE_MS = 700;
  // which face is up: one answer, used by input, drawing and the LEDs alike
  function face(ms) {
    if (!linked(ms)) return V.lostRun ? 'lost' : 'nolink';
    if (V.st === 'off') return 'off';
    if (V.st === 'running') return 'running';
    if (V.st === 'paused') return 'paused';
    if (V.pl === 'touching') return 'touching';
    if (V.pl === 'fail' && !V.plFailSeen) return 'fail';
    if (V.pl === 'done' && !V.plDoneSeen) return 'done';
    if (V.q >= 0) return 'question';
    return 'jog';
  }
  const moving = ms => linked(ms) && V.st === 'moving';
  const muted = ms => ms < V.jogMuteUntil;
  function turn(d) {
    const ms = now();
    if (!d || V.btn || ms < V.mutedUntil) return;
    V.tickTurn += d; V.flashMs = ms; V.flashDir = d > 0 ? 1 : -1;
    const f = face(ms);
    if (f === 'running' || f === 'paused') { out({ k: 'feed', n: d > 0 ? 1 : -1 }); return; }
    if (f === 'question') { V.q = -1; return; }                                   // turn = back
    if (f === 'done' || f === 'fail') { dismiss(); return; }                       // a turn only clears the face
    if (f !== 'jog') return;
    if (V.stepMode) { V.stepIdx = Math.max(0, Math.min(maxStep(), V.stepIdx + (d > 0 ? 1 : -1))); return; }   // never moves the machine
    if (muted(ms)) { V.jogMuteUntil = ms + 400; return; }                          // the ring must rest before it jogs again
    V.undoUntil = 0;                                                              // a jog ends the undo window
    out({ k: 'jog', a: AX[V.axis], i: V.stepIdx, n: d });   // every click goes out, as the signed count (Swarf banks them)
    V.lastClickMs = ms; V.stopUntil = ms + 1000;
  }
  function dismiss() { if (V.pl === 'done') V.plDoneSeen = true; if (V.pl === 'fail') V.plFailSeen = true; out({ k: 'seen' }); }
  function down() {
    if (V.btn) return;
    const ms = now();
    V.btn = true; V.fired = false; V.btnT0 = ms; V.swSeenMs = ms;
    // a press while anything moves is a stop, at once, on the way down
    const f = face(ms);
    if (f === 'running') { out({ k: 'pause' }); V.fired = true; }   // as Swarf's keys: a press holds the job
    else if (f === 'touching' || (f !== 'paused' && (moving(ms) || (f === 'jog' && ms < V.stopUntil)))) { out({ k: 'stop' }); V.fired = true; V.q = -1; }   // late or panicked: a stop, never a zero or an axis
  }
  function up() {
    if (!V.btn) return;
    const ms = now();
    V.btn = false; V.mutedUntil = ms + 150; V.swSeenMs = ms;
    if (!V.fired && ms - V.btnT0 < 400) {
      const f = face(ms);
      if (f === 'question' && V.btnT0 - V.qMs < 700) { /* a question must be up long enough to be read */ }
      else if (f === 'question') { V.q++; V.qMs = ms; if (V.q >= QS.length) { V.q = -1; out({ k: 'plate' }); } }
      else if (f === 'done' || f === 'fail') dismiss();
      else if (f === 'lost') V.lostRun = false;
      else if (f === 'jog' && V.stepMode) endStep(ms);                    // in step mode a press is done
      else if (f === 'jog') pickAxis((V.axis + 1) % 3);   // a press is always next axis
    }
    V.zeroHold = 0; V.undoHold = 0; V.resumeHold = 0;
  }
  function holdTick(ms) {
    const f = face(ms);
    // leaving a question, a result, the touch off or a run: the ring rests before it jogs
    if (f !== V.lastFace) {
      if (f === 'jog' && V.lastFace !== 'nolink' && V.lastFace !== 'off') V.jogMuteUntil = ms + MUTE_MS;
      // back from a run or the plate: a big step falls back to 1, so the next bump is small
      if (f === 'jog' && ['running', 'paused', 'touching', 'done', 'fail'].includes(V.lastFace)) V.stepI = [Math.min(V.stepI[0], V.defS), Math.min(V.stepI[1], V.defSZ)];
      if (V.btn) V.fired = true;   // a held press doesn't carry into a new face (a pause that became a zero)
      V.lastFace = f;
    }
    if (moving(ms)) V.stopUntil = ms + 1000;
    if (V.lastClickMs && ms - V.lastClickMs > 60000) { V.lastClickMs = 0; V.stepI = [Math.min(V.stepI[0], V.defS), Math.min(V.stepI[1], V.defSZ)]; }   // a minute untouched: big steps fall back to the default
    const live = linked(ms);
    if (V.wasLive && !live && (V.st === 'running' || V.st === 'paused' || V.pl === 'touching')) V.lostRun = true;
    if (live) V.lostRun = false;
    V.wasLive = live;
    if (f !== 'jog') V.stepMode = false;
    // paused: hold the press 1 s = resume (what the laptop's resume button does)
    if (V.btn && !V.fired && f === 'paused') {
      V.resumeHold = Math.max(0, Math.min(1, (ms - V.btnT0 - 300) / 1700));   // 2 s: the router starts
      if (V.resumeHold >= 1) { V.fired = true; V.resumeHold = 0; out({ k: 'resume' }); }
    }
    if (V.btn && !V.fired && f === 'jog' && !moving(ms) && !V.stepMode) {
      if (ms < V.undoUntil) {                     // inside the undo window a second hold takes the zero back
        V.undoHold = Math.max(0, Math.min(1, (ms - V.btnT0) / 600));
        if (V.undoHold >= 1) { V.fired = true; V.undoHold = 0; out({ k: 'undo' }); V.undoUntil = 0; }
      } else {
        V.zeroHold = Math.max(0, Math.min(1, (ms - V.btnT0 - 300) / 1000));
        if (V.zeroHold >= 1) { V.fired = true; V.zeroHold = 0; out({ k: 'zero', a: AX[V.axis] }); V.zeroSentMs = ms; V.zeroPendMs = ms; }
      }
    }
    if (V.q >= 0 && ms - V.qMs > Q_MS) V.q = -1;        // questions left alone go away (drained on the rim first)
    if (V.stepIdx > maxStep()) V.stepIdx = maxStep();
    if (ms > V.undoUntil) V.undoUntil = 0;
    leds(ms, f);
  }
  const plateChip = () => V.axis === 2 && V.plate;
  // a tap: dropped when the switch was down around it (the whole face is the switch), right after a ring click, or too short
  function endStep(ms) { V.stepMode = false; V.jogMuteUntil = ms + 400; }   // the hand that sized the step rests before it jogs
  function touchOk(t0, t1) {
    if (V.swSeenMs >= t0 - 150 && V.swSeenMs <= t1 + 150) return false;
    if (V.btn || t0 - V.flashMs < 300 || t1 - t0 < 40) return false;
    return face(now()) === 'jog';
  }
  function pickAxis(a) { if (a !== V.axis) { V.undoUntil = 0; V.jogMuteUntil = now() + 400; } V.axis = a; if (V.stepIdx > maxStep()) V.stepIdx = maxStep(); }   // a new axis rests the ring
  // a sideways swipe: finger to the left = the next axis, to the right = the one before (as paging)
  function swipe(dir, t0, t1, x = CX, y = CY) { if (!touchOk(t0, t1) || V.stepMode) return; pickAxis((V.axis + (dir < 0 ? 1 : 2)) % 3); }
  function tap(x, y, t0, t1) {
    const ms = now();
    t0 = t0 == null ? ms - 100 : t0; t1 = t1 == null ? ms : t1;
    if (!touchOk(t0, t1)) return;
    if (V.stepMode) { endStep(ms); return; }   // in step mode any tap is done
    // the hit boxes grow inward only: the outside of the glass is where the ring is gripped
    for (let a = 0; a < 3; a++) if (x >= pillX(a) - 3 && x < pillX(a) + pillW() + 3 && y >= PILL_Y - 8 && y < PILL_Y + PILL_H) { pickAxis(a); return; }
    if (V.plateDrawn && x >= PLATE.x - 6 && x < PLATE.x + PLATE.w + 6 && y >= PLATE.y - 6 && y < PLATE.y + PLATE.h + 6) { V.q = 0; V.qMs = ms; return; }
    if (y >= CHIP_Y - 8 && y < CHIP_Y + CHIP_H + 8 && x >= CX - CHIP_W / 2 - 8 && x < CX + CHIP_W / 2 + 8) { V.stepMode = true; V.undoUntil = 0; }
  }

  // ------------------------------------------------ the LED ring (8 behind the glass), as the firmware
  const AMBER = '#ffb020', RED = '#ff2020', GREEN = '#30d060', WHITE = '#ffffff';
  function leds(ms, f) {
    const L = V.leds, all = c => L.fill(c), axc = [THEMES.swarf.x, THEMES.swarf.y, THEMES.swarf.z];
    const dim = (c, k) => mixHex('#000000', c, k);
    if (f === 'nolink') { all('#000'); L[0] = dim(WHITE, 0.15 + 0.35 * (0.5 + 0.5 * Math.sin(ms / 2000 * Math.PI * 2))); }
    else if (f === 'lost') all(Math.floor(ms / 250) % 2 ? RED : '#000');
    else if (f === 'running') { const n = Math.round(V.pr * 8); for (let i = 0; i < 8; i++) L[i] = i < n ? WHITE : i === n ? dim(WHITE, 0.3 + 0.7 * (0.5 + 0.5 * Math.sin(ms / 160))) : '#000'; }
    else if (f === 'paused') all(Math.floor(ms / 500) % 2 ? AMBER : '#000');
    else if (f === 'touching') { const h = Math.floor(ms / 250) % 8; for (let i = 0; i < 8; i++) L[i] = i === h ? axc[2] : dim(axc[2], 0.15); }
    else if (f === 'question') all(dim(axc[2], 0.35 + 0.4 * (0.5 + 0.5 * Math.sin(ms / 1500 * Math.PI * 2))));
    else if (f === 'done') all(GREEN);
    else if (f === 'fail') all(RED);
    else if (f === 'off') all(dim(WHITE, 0.1));
    else if (V.why && ms - V.whyMs < 600 && (ms - V.whyMs) % 300 < 150) all(AMBER);   // a refusal: two amber blinks
    else if (V.stepMode) { const n = Math.floor((V.stepIdx + 1) * 8 / (maxStep() + 1)); for (let i = 0; i < 8; i++) L[i] = i < n ? WHITE : mixHex('#000000', WHITE, 0.08); }
    else if (ms - V.zeroFlashMs < 150) all(WHITE);
    else if (V.zeroHold > 0) { const n = Math.ceil(V.zeroHold * 8); for (let i = 0; i < 8; i++) L[i] = i < n ? axc[V.axis] : dim(axc[V.axis], 0.2); }
    else if (ms < V.undoUntil) { const n = Math.ceil((V.undoUntil - ms) / 4000 * 8); for (let i = 0; i < 8; i++) L[i] = i < n ? AMBER : '#000'; }
    else { const k = ((V.tickTurn % 8) + 8) % 8; for (let i = 0; i < 8; i++) L[i] = i === k ? axc[V.axis] : dim(axc[V.axis], 0.2); }
  }

  // ------------------------------------------------ the face, as the firmware draws it
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 360;
  const g = canvas.getContext('2d');
  const T = () => THEMES[V.skin];
  const axisCol = a => [T().x, T().y, T().z][a];
  function mixHex(a, b, k) {
    const p = h => { if (h.startsWith('rgb')) return h.match(/\d+/g).slice(0, 3).map(Number); h = h.replace('#', ''); if (h.length === 3) h = h.split('').map(c => c + c).join(''); return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)); };
    const A = p(a), B = p(b); k = Math.max(0, Math.min(1, k));
    return `rgb(${A.map((v, i) => Math.round(v * (1 - k) + B[i] * k)).join(',')})`;
  }
  // the device's DejaVu sizes are the canvas's at 1:1 (digits 42 px tall at 56, as on the glass)
  const fontPx = px => px;
  // LovyanGFX draws its fonts 1-bit (no smoothing): text is drawn on a scratch canvas and cut at half alpha, as the glass shows it
  const scratch = document.createElement('canvas'), sg = scratch.getContext('2d', { willReadFrequently: true });
  function text(s, x, y, px, col, align = 'center', base = 'middle', italic = false) {
    const font = `${italic ? 'italic ' : ''}${fontPx(px)}px ${FONT}`;
    g.font = font; const w = Math.ceil(g.measureText(s).width) + 8, h = Math.ceil(fontPx(px) * 1.6) + 4;
    if (!w || !h) return;
    if (scratch.width < w || scratch.height < h) { scratch.width = Math.max(w, scratch.width); scratch.height = Math.max(h, scratch.height); }
    sg.clearRect(0, 0, w, h); sg.font = font; sg.fillStyle = col; sg.textAlign = 'left'; sg.textBaseline = base;
    const oy = base === 'alphabetic' ? Math.round(h * 0.75) : Math.round(h / 2);
    sg.fillText(s, 4, oy);
    const im = sg.getImageData(0, 0, w, h), d = im.data;
    for (let i = 3; i < d.length; i += 4) d[i] = d[i] >= 128 ? 255 : 0;
    sg.putImageData(im, 0, 0);
    const left = align === 'center' ? x - (w - 8) / 2 : align === 'right' ? x - (w - 8) : x;
    g.drawImage(scratch, 0, 0, w, h, Math.round(left - 4), Math.round(y - oy), w, h);
  }
  function textW(s, px) { g.font = `${fontPx(px)}px ${FONT}`; return g.measureText(s).width; }
  // two lines at most, broken at a space near the middle when longer than n characters
  // up to three lines of at most n characters, broken at spaces (the firmware's text2)
  function wrap2(s, n) {
    const out = []; let i = 0;
    while (i < s.length && out.length < 3) {
      while (s[i] === ' ') i++;
      let e = Math.min(s.length, i + n);
      if (e < s.length) { let j = e; while (j > i && s[j] !== ' ') j--; if (j > i) e = j; }
      out.push(s.slice(i, e)); i = e;
    }
    return out;
  }
  const lines = (s, n, y, dy, px, col) => { const L = wrap2(s, n); L.forEach((l, j) => text(l, CX, y - (L.length - 1) * dy / 2 + j * dy, px, col)); };
  function arc(r0, r1, a0, a1, col) {   // degrees, 0 = 3 o'clock, clockwise (LovyanGFX fillArc)
    g.beginPath(); g.arc(CX, CY, r0, a0 * Math.PI / 180, a1 * Math.PI / 180); g.arc(CX, CY, r1, a1 * Math.PI / 180, a0 * Math.PI / 180, true); g.closePath(); g.fillStyle = col; g.fill();
  }
  function bevel(x, y, w, h, sunk, fill) {
    const t = T();
    g.fillStyle = fill; g.fillRect(x, y, w, h);
    g.fillStyle = sunk ? t.lo : t.hi; g.fillRect(x, y, w, 1); g.fillRect(x, y, 1, h);
    g.fillStyle = sunk ? t.hi : t.lo; g.fillRect(x, y + h - 1, w, 1); g.fillRect(x + w - 1, y, 1, h);
  }
  function pill(x, y, w, h, fill, edge, sunk, edgeW = 1) {
    if (T().bevel) { bevel(x, y, w, h, sunk, fill); if (edgeW > 1) { g.strokeStyle = edge; g.lineWidth = edgeW; g.strokeRect(x + 1, y + 1, w - 2, h - 2); } return; }
    g.beginPath(); g.roundRect(x + edgeW / 2, y + edgeW / 2, w - edgeW, h - edgeW, h / 2); g.fillStyle = fill; g.fill(); g.strokeStyle = edge; g.lineWidth = edgeW; g.stroke();
  }
  function dot(x, y, r, col) { g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fillStyle = col; g.fill(); }
  function tri(x, y, up, col) { g.beginPath(); if (up) { g.moveTo(x - 6, y + 5); g.lineTo(x + 6, y + 5); g.lineTo(x, y - 6); } else { g.moveTo(x - 6, y - 5); g.lineTo(x + 6, y - 5); g.lineTo(x, y + 6); } g.closePath(); g.fillStyle = col; g.fill(); }
  // the job's path, done in the accent (3 px), to-do in secondary ink, the bit a dot
  const PB = 96, PBX = CX - PB / 2, PBY = 60;   // clear of the header, and of the time left under it
  function drawPath(t) {
    const p = V.path; if (!p || p.length < 4) return;
    const n = p.length / 2, done = Math.floor(V.pr * n), sc = PB / 255;
    const P = i => [PBX + p[2 * i] * sc, PBY + PB - p[2 * i + 1] * sc];
    for (let i = 1; i < n; i++) {
      const [x0, y0] = P(i - 1), [x1, y1] = P(i);
      g.strokeStyle = i <= done ? t.accent : t.ink2; g.lineWidth = i <= done ? 3 : 1;
      g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
    }
    if (V.px >= 0 && V.py >= 0 && V.px <= 255 && V.py <= 255) dot(PBX + V.px * sc, PBY + PB - V.py * sc, 5, t.accent);
  }
  // which way each turn goes, said on the rim either side of the 12 o'clock index (jog face only).
  // Right = the ring turned clockwise. Angles in degrees, 0 = 3 o'clock; the left side is the right mirrored (-180 - a).
  const ARR = { r: 150, w: 6, a0: -62, a1: -36, head: 10 };
  const arrowShape = (side, col) => {
    const m = a => (side > 0 ? a : -180 - a), P = (a, r) => [CX + Math.cos(m(a) * Math.PI / 180) * r, CY + Math.sin(m(a) * Math.PI / 180) * r];
    const lo = ARR.r - ARR.w / 2, hi = ARR.r + ARR.w / 2;
    if (side > 0) arc(hi, lo, ARR.a0, ARR.a1, col); else arc(hi, lo, m(ARR.a1), m(ARR.a0), col);
    const b = P(ARR.a1, ARR.r + ARR.head), c = P(ARR.a1, ARR.r - ARR.head), tip = P(ARR.a1 + 11, ARR.r);
    g.beginPath(); g.moveTo(b[0], b[1]); g.lineTo(tip[0], tip[1]); g.lineTo(c[0], c[1]); g.closePath(); g.fillStyle = col; g.fill();
  };
  function jogArrows(ms, mute, t, ac, label) {
    const on = V.axis, flash = ms - V.flashMs < 160;
    const sides = [[-1, V.dl[on]], [1, V.dr[on]]];
    const col = mute || V.stepMode ? t.ink2 : ac;
    V.drawn = { n: V.dn[on], l: V.dl[on], r: V.dr[on], label };   // what the gate reads: the words on the glass now
    for (const [side, word] of sides) {
      if (!word) continue;   // an older Swarf says nothing: no arrow
      const hot = flash && !mute && V.flashDir === side;
      arrowShape(side, hot ? mixHex(col, t.ink, 0.5) : col);
    }
    if (!label) return;
    const wc = mute ? t.ink2 : ac, z = V.plateDrawn, yC = PLATE.y + PLATE.h / 2 + 1;
    if (z) {   // Z with the plate button: no room for words beside it, so a chevron each side: up on the right, down on the left
      const hot = side => flash && !mute && V.flashDir === side;
      for (const [side, word] of sides) {
        if (!word) continue;
        const x = CX + side * 79, y = yC, up = side > 0;
        g.beginPath(); if (up) { g.moveTo(x - 9, y + 8); g.lineTo(x + 9, y + 8); g.lineTo(x, y - 8); } else { g.moveTo(x - 9, y - 8); g.lineTo(x + 9, y - 8); g.lineTo(x, y + 8); }
        g.closePath(); g.fillStyle = wc; g.fill();
      }
      return;
    }
    // the subject once, centred between the arrows (18, grey); the destinations 24 in the axis colour, each clear of its arrow by 8 px
    const yD = 90, yN = 64, name = V.dn[on];
    if (name) text(name, CX, yN, 18, t.ink2);
    for (const [side, word] of sides) {
      if (!word) continue;
      const lim = Math.sqrt(139 * 139 - (CY - (yD + 12)) ** 2), off = Math.max(6, Math.min(14, lim - textW(word, 24)));
      text(word, CX + side * off, yD, 24, wc, side > 0 ? 'left' : 'right');
    }
  }
  // STOP: a pill with a ring mark, never the e-stop's mushroom
  const STOP_W = 230, STOP_H = 56;
  function stopPill(y, t) {
    V.stopY = y;
    pill(CX - STOP_W / 2, y, STOP_W, STOP_H, t.stop, V.skin === 'swarf' ? '#e8e2d6' : t.stop, false, V.skin === 'swarf' ? 2 : 1);   // swarf: STOP apart from the red accent
    const cy = y + STOP_H / 2;
    dot(CX - 62, cy, 12, '#fff'); dot(CX - 62, cy, 7, t.stop); dot(CX - 62, cy, 4, '#fff');
    text('STOP', CX + 14, cy + 1, 40, '#fff');
  }
  const onStop = (x, y) => V.stopY >= 0 && y >= V.stopY - 8 && y < V.stopY + STOP_H + 8 && x >= CX - STOP_W / 2 - 6 && x < CX + STOP_W / 2 + 6;
  // STOP acts on the touch, at once (the firmware sends it on touch-down)
  function touchDown(x, y) { const f = face(now()); if ((f === 'running' || f === 'paused' || f === 'touching') && onStop(x, y)) { out({ k: 'stop' }); V.q = -1; return true; } return false; }
  // a button's edge: the swarf skin's line is too dark on its pane; glass gets a 2 px shadow so a white pill reads through dust
  const idleEdge = t => (V.skin === 'swarf' ? t.tick : t.line);
  function shadow(x, y, w, h) { if (V.skin !== 'glass') return; g.lineWidth = 1; g.strokeStyle = '#d9dadb'; g.beginPath(); g.roundRect(x + 0.5, y + 1.5, w - 1, h, h / 2); g.stroke(); }
  function header(ms, t) {
    // unlinked, the name: SwarfDial, run together, Dial in italic
    const live = linked(ms), s = !live ? 'Swarf' : (V.m || 'swarf'),   // the name only: "ShopBot  running" ran into the rim
      w = textW(s, 24) + (live ? 0 : textW('Dial', 24) + 3) + 16;
    // unlinked, the dot breathes: on and waiting, not frozen
    dot(CX - w / 2 + 5, 40, 5, live ? t.ok : mixHex(t.bg, t.ink2, 0.25 + 0.75 * (0.5 + 0.5 * Math.sin(ms / 1000 * Math.PI))));
    text(s, CX - w / 2 + 16, 40, 24, t.ink2, 'left');
    if (!live) text('Dial', CX - w / 2 + 16 + textW(s, 24), 40, 24, t.ink2, 'left', 'middle', true);
  }
  function draw(ms) {
    const t = T(), f = face(ms), live = linked(ms), ac = axisCol(V.axis), mute = muted(ms);
    g.save();
    V.stopY = -1; V.plateDrawn = false;
    g.fillStyle = '#000'; g.fillRect(0, 0, 360, 360);
    g.beginPath(); g.arc(CX, CY, 180, 0, Math.PI * 2); g.clip();
    g.fillStyle = t.bg; g.fillRect(0, 0, 360, 360);
    for (let i = 0; i < 60; i++) {
      const deg = i * 6 + V.tickTurn * 6, a = deg * Math.PI / 180 - Math.PI / 2;
      const major = (((i + V.tickTurn) % 5) + 5) % 5 === 0, r0 = major ? 164 : 169, r1 = 176;
      g.strokeStyle = t.tick; g.lineWidth = 1;
      g.beginPath(); g.moveTo(CX + Math.cos(a) * r0, CY + Math.sin(a) * r0); g.lineTo(CX + Math.cos(a) * r1, CY + Math.sin(a) * r1); g.stroke();
    }
    // the 12 o'clock index: the axis the ring moves (grey while the ring must rest)
    if (f === 'jog') arc(179, 160, -93, -87, V.stepMode ? t.ink : mute ? t.ink2 : ac);
    if (V.zeroHold > 0) arc(179, 171, -90, -90 + 360 * V.zeroHold, ac);
    if (ms < V.undoUntil) arc(179, 175, -90, -90 + 360 * (V.undoUntil - ms) / 4000, t.warn);
    if (V.undoHold > 0) arc(175, 168, -90, -90 - 360 * V.undoHold, t.warn);          // the second hold runs backwards
    if (f === 'running' || (f === 'paused' && Math.floor(ms / 500) % 2)) arc(179, 172, -90, -90 + 360 * Math.max(0.002, V.pr), t.accent);
    if (V.resumeHold > 0) arc(179, 171, -90, -90 + 360 * V.resumeHold, t.ok);
    if (f === 'question' && ms - V.qMs > Q_MS - 5000) arc(179, 175, -90, -90 + 360 * (Q_MS - (ms - V.qMs)) / 5000, t.warn);
    if (ms - V.flashMs < 160 && (f === 'jog' || f === 'running') && (!mute || V.stepMode)) { const a0 = V.flashDir > 0 ? -78 : -102; arc(179, 171, a0 - 6, a0 + 6, f === 'running' ? t.accent : V.stepMode ? t.ink : ac); }

    if (f !== 'lost') header(ms, t);
    if (f === 'nolink') {
      // the way in, one step a line (24 px is the smallest text anywhere)
      text('plug in >', CX, 112, 24, t.ink);
      text('launch swarf >', CX, 148, 24, t.ink);
      text('open control >', CX, 184, 24, t.ink);
      const w1 = textW('click ', 24), w2 = textW('dial', 24), x0 = CX - (w1 + w2 + 4) / 2;
      text('click ', x0, 220, 24, t.ink, 'left');
      text('dial', x0 + w1, 220, 24, t.ink, 'left', 'middle', true);
      text('hold = off', CX, 282, 24, t.ink2);   // the firmware's soft off (screen + LEDs dark until a turn, a press or Swarf)
    } else if (f === 'lost') {
      text('no link', CX, 150, 40, t.stop);
      text('use the e-stop', CX, 200, 24, t.ink);
      text('press = ok', CX, 254, 24, t.ink2);
    } else if (f === 'off') {
      text('connect the machine', CX, 165, 24, t.ink);
      text('in swarf control', CX, 199, 24, t.ink2);
    } else if (f === 'running' || f === 'paused') {
      // the big line is the time left (the rim and the LEDs show how far along); under it when it ends, or the feed once changed
      const hasPath = V.path && V.path.length >= 4, off = V.ov !== 100, alt = Math.floor(ms / 2500) % 2;   // the bottom line takes turns
      const fit = (str, w, ...px) => px.find(p => textW(str, p) <= w) || px[px.length - 1];
      const fd = `${V.ovk === 'air' ? 'air' : 'feed'} ${V.ov}%`;
      const feedLine = y => { tri(CX - textW(fd, 24) / 2 - 14, y, V.ov > 100, t.warn); text(fd, CX, y, 24, t.warn); };
      if (hasPath) drawPath(t);
      if (f === 'paused') {
        text('paused', CX, hasPath ? 182 : 130, hasPath ? 40 : 56, t.warn);
        text('hold 2 s = resume', CX, hasPath ? 214 : 190, 24, t.ok);
        stopPill(232, t);
        text(alt ? 'tap STOP = stop' : 'router comes on', CX, 304, 24, alt ? t.ink2 : t.warn);
      } else {
        if (hasPath) {
          const big = V.tl ? `${V.tl} left` : `${Math.round(V.pr * 100)}%`;
          text(big, CX, 182, fit(big, 280, 40, 24), t.ink);
          if (off) feedLine(214); else if (V.te) text(`done ${V.te}`, CX, 214, 24, t.ink2);
        } else {
          if (V.tl) { text(V.tl, CX, 116, fit(V.tl, 290, 72, 56, 40), t.ink); text(V.te ? `left, done ${V.te}` : 'left', CX, 170, 24, t.ink2); }
          else text(`${Math.round(V.pr * 100)}%`, CX, 130, 72, t.ink);
          if (off) feedLine(204);
        }
        stopPill(232, t);
        text(alt ? 'tap STOP = stop' : 'press = pause', CX, 304, 24, t.ink2);
      }
    } else if (f === 'touching') {
      text('Z plate', CX, 106, 24, axisCol(2));
      text('touching off', CX, 156, 40, t.ink);
      stopPill(210, t);
      text(Math.floor(ms / 2500) % 2 ? 'tap STOP = stop' : 'press = stop', CX, 300, 24, t.ink2);
    } else if (f === 'done') {
      text('Z zero set', CX, 130, 40, axisCol(2));
      text('put the plate', CX, 186, 24, t.ink);
      text('and the clip away', CX, 216, 24, t.ink);
      text('press = done', CX, 270, 24, t.ink2);
    } else if (f === 'fail') {
      text('Z not set', CX, 130, 40, t.stop);
      lines(V.plWhy || 'stopped', 15, 200, 28, 24, t.ink);
      text('press = ok', CX, 270, 24, t.ink2);
    } else if (f === 'question') {
      const Q = QS[V.q];
      text(`Z plate  ${V.q + 1} of ${QS.length}`, CX, 88, 24, axisCol(2));
      text(Q[0], CX, 146, 24, t.ink);
      text(Q[1].replace('@', V.ptr), CX, Q[2] ? 182 : 190, 24, t.ink2);
      if (Q[2]) text(Q[2], CX, 212, 24, t.ink);
      pill(CX - 115, 244, 230, 46, t.bg, axisCol(2), false, 2);   // an outline: the press answers, a touch here does nothing
      text(V.q === QS.length - 1 ? 'press = touch off' : 'press = yes', CX, 267, 24, axisCol(2));
      text('turn = back', CX, 312, 24, t.ink2);
    } else if (V.stepMode) {   // the step, big: the ring sizes it, a press (or a tap) goes back to jogging
      const big = V.stepIdx >= maxStep(), stepCol = big ? t.warn : ac;
      text(`${'XYZ'[V.axis]} step`, CX, 86, 24, ac);
      const sv = stepStr(V.stepIdx);
      text(sv, CX, 152, textW(sv, 72) <= 270 ? 72 : 56, big ? t.warn : t.ink);
      text(isNum(sv) ? V.u : 'keeps going', CX, 206, 24, t.ink2);
      const n = maxStep() + 1, bw = 16, gap = 8, x0 = CX - (n * bw + (n - 1) * gap) / 2;
      for (let k = 0; k < n; k++) { const h = 12 + Math.floor(k * 36 / Math.max(1, n - 1)); g.fillStyle = k <= V.stepIdx ? stepCol : t.line; g.fillRect(x0 + k * (bw + gap), 266 - h, bw, h); }
      text('press = done', CX, 298, 24, t.ink2);
    } else {
      const big = V.stepIdx >= maxStep(), stepCol = big ? t.warn : ac;
      // the top band: a refusal (seen because the band is usually empty), else the Z plate button
      if (V.why && ms - V.whyMs < 4000) lines(V.why, 15, 83, 26, 24, t.warn);
      else if (plateChip()) { V.plateDrawn = true; pill(PLATE.x, PLATE.y, PLATE.w, PLATE.h, t.pane, axisCol(2), false); shadow(PLATE.x, PLATE.y, PLATE.w, PLATE.h); text('Z plate', CX, PLATE.y + PLATE.h / 2 + 1, 24, axisCol(2)); }
      jogArrows(ms, mute, t, ac, !(V.why && ms - V.whyMs < 4000));
      // the axis and where it is: as big as the glass allows; a long number drops the letter before the size
      const L = 'XYZ'[V.axis], pos = V.pos[V.axis], lw = textW(L, 40);
      let vf = 56, vw = textW(pos, 56), letter = true;
      if (lw + 12 + vw > 290) { letter = false; if (vw > 290) { vf = 40; vw = textW(pos, 40); } }
      const gx = CX - ((letter ? lw + 12 : 0) + vw) / 2;
      if (letter) text(L, gx, 150, 40, ac, 'left', 'alphabetic');
      text(pos, gx + (letter ? lw + 12 : 0), 150, vf, V.zeroed[V.axis] ? t.ink : t.ink2, 'left', 'alphabetic');
      // the step button: tap it, then the ring sizes the step
      pill(CX - CHIP_W / 2, CHIP_Y, CHIP_W, CHIP_H, t.pane, big ? t.warn : idleEdge(t), false, big ? 2 : 1);
      shadow(CX - CHIP_W / 2, CHIP_Y, CHIP_W, CHIP_H);
      {
        const sv = stepStr(V.stepIdx), n = maxStep() + 1, bw = n > 6 ? 5 : 6, bg = n > 6 ? 2 : 3, barsW = n * bw + (n - 1) * bg, uw = isNum(sv) ? textW(V.u, 24) : 0;
        let sf = 40, sw = textW(sv, 40);
        if (barsW + 12 + sw + 6 + uw > CHIP_W - 24) { sf = 24; sw = textW(sv, 24); }
        const x0 = CX - (barsW + 12 + sw + 6 + uw) / 2, cy = CHIP_Y + CHIP_H / 2;
        for (let k = 0; k < n; k++) { const h = 8 + Math.floor(k * 26 / Math.max(1, n - 1)); g.fillStyle = k <= V.stepIdx ? stepCol : t.line; g.fillRect(x0 + k * (bw + bg), cy + 17 - h, bw, h); }
        text(sv, x0 + barsW + 12, cy + 2, sf, big ? t.warn : t.ink, 'left');
        if (uw) text(V.u, x0 + barsW + 12 + sw + 6, cy + 6, 24, t.ink2, 'left');
      }
      for (let a = 0; a < 3; a++) {
        const on = a === V.axis, pw = pillW(), fill = on ? (t.bevel ? t.pane : axisCol(a)) : t.pane;
        pill(pillX(a), PILL_Y, pw, PILL_H, fill, on ? axisCol(a) : idleEdge(t), on);
        if (!on) shadow(pillX(a), PILL_Y, pw, PILL_H);
        text('XYZ'[a], pillX(a) + pw / 2, PILL_Y + PILL_H / 2 - 3, 40, on ? (t.bevel ? axisCol(a) : t.onAccent) : axisCol(a));
        if (V.zeroed[a]) { g.fillStyle = on && !t.bevel ? t.onAccent : axisCol(a); g.fillRect(pillX(a) + pw / 2 - 17, PILL_Y + PILL_H - 11, 34, 6); }
        if (on && t.bevel) { g.fillStyle = '#ffcc00'; g.fillRect(pillX(a) + 4, PILL_Y - 5, pw - 8, 4); }
      }
      // the hold, said where nothing else is: zero is the main act and the face says how
      if (moving(ms) || ms < V.stopUntil) text('press = stop', CX, 314, 24, t.stop);
      else if (ms < V.undoUntil) text('hold = undo', CX, 314, 24, t.warn); else text('hold = zero', CX, 314, 24, t.ink2);
    }
    g.restore();
  }
  // ------------------------------------------------ the body on the page
  const css = `
#swarf-dial-v { position: fixed; right: 24px; bottom: 24px; z-index: 9999; width: 400px; height: 452px; user-select: none; font: 12px ui-monospace, monospace; }
#swarf-dial-v .body { position: absolute; left: 0; top: 0; width: 400px; height: 400px; border-radius: 50%; cursor: grab;
  background: radial-gradient(circle at 35% 28%, #5a5c61, #1d1e21 62%, #0b0b0c); box-shadow: 0 18px 40px rgba(0,0,0,.45), inset 0 2px 3px rgba(255,255,255,.25); }
#swarf-dial-v canvas { position: absolute; left: 20px; top: 20px; width: 360px; height: 360px; border-radius: 50%; cursor: pointer; }
#swarf-dial-v .hint { position: absolute; left: 0; right: 0; top: 410px; text-align: center; color: #888; line-height: 1.5; }
#swarf-dial-v .hint b { color: #ccc; font-weight: 600; }
#swarf-dial-v .led { position: absolute; width: 10px; height: 10px; margin: -5px 0 0 -5px; border-radius: 50%; pointer-events: none; }`;
  function mount() {
    if (document.getElementById('swarf-dial-v')) return;
    const st = document.createElement('style'); st.textContent = css; document.head.append(st);
    const box = document.createElement('div'); box.id = 'swarf-dial-v';
    box.innerHTML = '<div class="body"></div><div class="hint"><b>wheel</b> or <b>[ ]</b> turn · <b>Enter</b> press · hold <b>Enter</b> = zero<br>click X Y Z or the step button · swipe = axis · drag the rim to move</div>';
    box.querySelector('.body').append(canvas);
    // the 8 LEDs behind the glass, shown round the rim
    const ledEls = [];
    for (let i = 0; i < 8; i++) { const d = document.createElement('div'); d.className = 'led'; const a = i / 8 * Math.PI * 2 - Math.PI / 2; d.style.left = (200 + Math.cos(a) * 190) + 'px'; d.style.top = (200 + Math.sin(a) * 190) + 'px'; box.querySelector('.body').append(d); ledEls.push(d); }
    setInterval(() => ledEls.forEach((d, i) => { d.style.background = V.leds[i]; d.style.boxShadow = `0 0 10px 3px ${V.leds[i]}`; }), 50);
    document.body.append(box);
    // wheel = clicks; the canvas is the touchscreen; the rim drags the dial around the page
    let acc = 0;
    box.addEventListener('wheel', e => { e.preventDefault(); acc += e.deltaY; while (Math.abs(acc) >= 40) { turn(acc > 0 ? -1 : 1); acc -= Math.sign(acc) * 40; } }, { passive: false });
    canvas.addEventListener('pointerdown', e => {
      const r = canvas.getBoundingClientRect(), x = (e.clientX - r.left) * 360 / r.width, y = (e.clientY - r.top) * 360 / r.height;
      // the open middle of the face is the push (the real dial presses its whole face)
      if (Math.hypot(x - CX, y - CY) < 60 && y > 100 && y < 180) { down(); const u = () => { up(); removeEventListener('pointerup', u); }; addEventListener('pointerup', u); }
      else if (touchDown(x, y)) { /* STOP */ }
      else {
        const t0 = now(), sx = e.clientX, u = ev => {
          removeEventListener('pointerup', u);
          const dx = (ev.clientX - sx) * 360 / r.width, t1 = Math.max(now(), t0 + 60);
          if (Math.abs(dx) >= 45) swipe(dx, t0, t1, x, y); else tap(x, y, t0, t1);
        };
        addEventListener('pointerup', u);
      }
    });
    const body = box.querySelector('.body');
    body.addEventListener('pointerdown', e => {
      if (e.target !== body) return;
      const sx = e.clientX, sy = e.clientY, b = box.getBoundingClientRect();
      const mv = ev => { box.style.left = (b.left + ev.clientX - sx) + 'px'; box.style.top = (b.top + ev.clientY - sy) + 'px'; box.style.right = box.style.bottom = 'auto'; };
      const done = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', done); };
      addEventListener('pointermove', mv); addEventListener('pointerup', done);
    });
    addEventListener('keydown', e => {
      if (/input|textarea/i.test((e.target && e.target.tagName) || '')) return;
      if (e.key === ']') { e.preventDefault(); turn(1); }
      if (e.key === '[') { e.preventDefault(); turn(-1); }
      if (e.key === 'Enter' && !e.repeat && !document.querySelector('#swarf-run .sr-sheet.on')) { down(); }
    }, true);
    addEventListener('keyup', e => { if (e.key === 'Enter') up(); }, true);
  }

  // a heartbeat like the firmware's, and the frame clock
  setInterval(() => out({ k: 'ping' }), 500);
  function frame() { const ms = now(); holdTick(ms); draw(ms); requestAnimationFrame(frame); }

  function start() {
    mount(); requestAnimationFrame(frame);
    const t = setInterval(() => { if (window.SwarfDial && window.SwarfDial.openVirtual) { clearInterval(t); window.SwarfDial.openVirtual(port); } }, 200);
  }
  if (document.body) start(); else addEventListener('DOMContentLoaded', start);

  // a scripted hand for gates and recordings
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  window.SwarfDialVirtual = {
    state: V, canvas, port,
    turn(n) { const d = Math.sign(n); for (let i = 0; i < Math.abs(n); i++) turn(d); },
    burst(n) { turn(Math.round(n)); },   // n clicks read at once: one line with n (the firmware's read of 2-3 clicks)
    async press(ms = 120) { down(); await sleep(ms); up(); },
    // a finger tap of 100 ms ending now; pressAt = the switch pressed with the finger over (x, y): both happen, as on the glass
    tap(x, y) { const t = now(); tap(x, y, t - 100, t); },
    async pressAt(x, y, ms = 120) { const t0 = now(); down(); await sleep(ms); up(); tap(x, y, t0, now()); },
    plateTap() { const t = now(); tap(PLATE.x + PLATE.w / 2, PLATE.y + PLATE.h / 2, t - 100, t); },
    stepTap() { const t = now(); tap(CX, CHIP_Y + CHIP_H / 2, t - 100, t); },
    swipe(dir) { const t = now(); swipe(dir, t - 200, t); },
    stopTap() { return touchDown(CX, V.stopY + STOP_H / 2); },
    drawn: () => V.drawn, face: () => face(now()), leds: () => V.leds.slice()
  };
})();
