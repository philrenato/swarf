/**
 * swarf shopbot — Run mode's third back end: the ShopBot control box driven
 * straight from this page over WebUSB (Chrome/Edge) or the COM port (Windows).
 * Same interface as SimMachine in swarf-run-machine.js.
 *
 * Coordinates: the card counts steps from its own power-up. Work zero is an
 * origin in steps kept here (and in localStorage for a reload while the box
 * stays on); pos = (steps - origin) / unit.
 *
 * Settings default to the shop machine's own (metric): VU, VS, VR, VL.
 */
(function (root) {
  'use strict';
  // the deploy stamps every machine-control file; connect refuses a page that mixes two builds
  (typeof window !== 'undefined' ? window : globalThis).SWARF_BUILDS = Object.assign((typeof window !== 'undefined' ? window : globalThis).SWARF_BUILDS || {}, { 'swarf-shopbot-direct.js': '__SWARF_BUILD__' });

  const M = root.SwarfRunMachine;
  const { ShopBotCard, Planner } = root.ShopBotCard;
  const ShopBotLink = root.ShopBotLink;

  const SHOP = {
    unit: { x: 72.183661, y: 72.183661, z: 90.229567 },        // [VU] steps/mm
    move: { xy: 76.2, z: 25.4 }, jog: { xy: 100, z: 100 },      // [VS] mm/s
    rampSpeed: 10.16, rampRate: 5.08,                           // [VR]
    startSpeed: 2.54,                                           // from rest and to rest: lower than the ramp speed, so a move does not knock the gantry
    spinUp: 3,                                                  // s after the spindle starts
    safeZ: 25.4                                                 // work mm, Run mode's SAFE_Z
  };
  // the router: outputs 1 and 4 (measured at the machine: output 1 alone does not start it; the shop's
  // own router-on sets output 4, then output 1). Off clears both.
  const SPINDLE = 0x009;
  const ORIGIN_KEY = 'swarf-shopbot-origin';
  const FLIP_KEY = 'swarf-shopbot-flip';
  const LOG_MAX = 20000;
  const HOME_KEY = 'swarf-shopbot-home';
  // homing on the shop machine: normally-closed proximity sensors, X on input 2,
  // Y on input 3, reading 0 when covered; offset -0.5 in; fast seek <= 88.9 mm/s, back off 25.4 mm, slow seek <= 25.4 mm/s.
  const HOME = { x: { input: 2, hit: 0 }, y: { input: 3, hit: 0 }, offset: { x: -12.7, y: -12.7 },
    fast: 88.9, slow: 25.4, backOff: 25.4, travel: { x: 2600, y: 1400 }, block: 15, confirmed: false };
  // blocks the card holds ahead of the one it plays: three, about 80 ms at a trace's 50 mm/s, so a
  // moment's work on the page never lets it run dry (two stop and start the bit); a
  // stop ramps down from the last block sent, about 2 mm later than with two. Homing keeps two.
  const WINDOW = 3;
  // steady speeds an axis roars at, mm/s (docs/shopbot-motion.md): X, the gantry, from about 16 to 30.
  // Y is milder at every speed; Z is not measured.
  const ROUGH = { x: [16, 30] };
  const LEAD_MIN = 2500 / 60;   // mm/s: the lead-in into a job is never slower (a 250 mm/min jog row would crawl)
  const PLATE_KEY = 'swarf-shopbot-plate';
  const UNKNOWN = 'not now: swarf can\'t tell whether the router is on. Press the red e-stop on the floor, then all clear';
  // a pressed e-stop and an e-stop swarf could not read are two different things
  const STOP_KEY = 'swarf-shopbot-stop', STOP_DEFAULT = { input: 8, rest: 0 };
  const STOP_WORDS = {
    pressed: 'the e-stop reads pressed: release the red e-stop on the floor first',
    unread: 'swarf could not read the e-stop just now: check the USB cable and that the box is on, then try again'
  };
  // the Z plate on the shop machine: input 5, reading 0 on contact (1 at rest); plate 0.121 in;
  // first plunge 0.5 in/s, second 0.25 in/s, lift 1.0 in between and after.
  // travel: swarf stops after 150 mm (search down on the plate card sets 10-150). The card asks
  // for the bit less than that over the plate, so a seek that misses contact stops after it.
  // A fresh browser takes the shop's plate as known; machine setup sets another box's plate.
  const PLATE = { input: 5, hit: 0, thickness: 3.0734, fast: 12.7, slow: 6.35, lift: 25.4, travel: 150, confirmed: true };

  class DirectMachine extends M.Base {
    constructor(cfg = {}) {
      super();
      this.cfg = Object.assign({}, SHOP, cfg);
      // a program's rapids keep the shop speed; the jog row only changes cfg.jog,
      // and a jog never moves Z faster than 1000 mm/min, from the first connect on
      this.cfg.rapid = { ...this.cfg.jog };
      this.cfg.zJogMax = this.cfg.zJogMax || 1000 / 60;
      this.cfg.jog = { xy: this.cfg.jog.xy, z: Math.min(this.cfg.jog.z, this.cfg.zJogMax) };
      this.state.kind = 'shopbot';
      this.state.note = 'not connected';
      this.planner = new Planner({ unit: this.cfg.unit, rampSpeed: this.cfg.rampSpeed, startSpeed: this.cfg.startSpeed, rampRate: this.cfg.rampRate, maxFeed: 254 });   // 15240 mm/min, the machine's top
      this.origin = { x: 0, y: 0, z: 0 };
      // where homing put machine X 0, Y 0, in the card's steps; null until homed on this link.
      // Never saved: the card's count starts again at power-up, and a zero moves `origin`, not this.
      this.homeOrigin = null;
      this.steps = { x: 0, y: 0, z: 0 };
      this.outputs = 0;
      this.job = null;        // { ops, resumeAt } while a program runs
      this.flip = { x: false, y: false, z: false };
      this.traffic = [];
      try { Object.assign(this.origin, JSON.parse(localStorage.getItem(ORIGIN_KEY)) || {}); } catch (e) { /* none saved */ }
      try { Object.assign(this.flip, JSON.parse(localStorage.getItem(FLIP_KEY)) || {}); } catch (e) { /* none saved */ }
      this.homeCfg = JSON.parse(JSON.stringify(HOME));
      try { Object.assign(this.homeCfg, JSON.parse(localStorage.getItem(HOME_KEY)) || {}); } catch (e) { /* none saved */ }
      this.plateCfg = Object.assign({}, PLATE);
      try { Object.assign(this.plateCfg, JSON.parse(localStorage.getItem(PLATE_KEY)) || {}); } catch (e) { /* none saved */ }
      this.saneSaved();
      this.planner.m.invert = this.invertMask();
    }

    // Saved settings as read back, checked field by field (a corrupt origin would make every
    // position NaN and refuse every jog). A bad field takes the default; a repaired origin is
    // said (originRepaired), so control retires the zero kept with it.
    saneSaved() {
      const num = (v, ok) => typeof v === 'number' && Number.isFinite(v) && ok(v);
      const input = v => Number.isInteger(v) && v >= 1 && v <= 16, level = v => v === 0 || v === 1;
      for (const a of ['x', 'y', 'z']) {
        if (!num(this.origin[a], () => true)) { this.origin[a] = 0; this.originRepaired = true; }
        if (typeof this.flip[a] !== 'boolean') this.flip[a] = false;
      }
      const H = this.homeCfg, obj = v => !!v && typeof v === 'object';
      if (H.set !== undefined && !obj(H.set)) { delete H.set; H.confirmed = false; }
      if (!obj(H.offset)) H.offset = { ...HOME.offset };
      if (!obj(H.travel)) H.travel = { ...HOME.travel };
      for (const a of ['x', 'y']) {
        const s = H[a];
        // a sensor not read back is a sensor not set: home asks for it again
        if (!(obj(s) && input(s.input) && level(s.hit))) { H[a] = { ...HOME[a] }; H.confirmed = false; if (H.set) H.set = { ...H.set, [a]: false }; }
        if (!num(H.offset[a], () => true)) H.offset[a] = HOME.offset[a];
        if (!num(H.travel[a], v => v > 0)) H.travel[a] = HOME.travel[a];
      }
      for (const k of ['fast', 'slow', 'backOff', 'block']) if (!num(H[k], v => v > 0)) H[k] = HOME[k];
      if (typeof H.confirmed !== 'boolean') H.confirmed = false;
      const P = this.plateCfg;
      // input 1 reading 1 is not a plate on the shop's box (input 1 reads 1 at rest): saved, it takes the shop's
      if (P.input === 1 && P.hit === 1) { P.input = PLATE.input; P.hit = PLATE.hit; }
      if (!input(P.input) || !level(P.hit)) { P.input = PLATE.input; P.hit = PLATE.hit; P.confirmed = false; }
      // a plate on the e-stop's input or a home sensor's is a misread, not a plate: machine setup sets it again
      if (this.plateClash()) P.confirmed = false;
      if (!num(P.thickness, v => v > 0 && v < 50)) P.thickness = PLATE.thickness;     // setPlateThickness's range
      if (!num(P.travel, v => v >= 10 && v <= 150)) P.travel = PLATE.travel;          // setPlateTravel's
      if (P.travel === 60) P.travel = PLATE.travel;   // the old default, saved by browsers that never chose it: 150 now
      for (const k of ['fast', 'slow', 'lift']) if (!num(P[k], v => v > 0)) P[k] = PLATE[k];
      if (typeof P.confirmed !== 'boolean') P.confirmed = false;
      // the shop's own plate is known even where it was saved unconfirmed
      if (P.input === PLATE.input && P.hit === PLATE.hit && !this.plateClash()) P.confirmed = true;
    }

    // the saved plate input is one the e-stop or a home sensor uses
    plateClash() {
      const P = this.plateCfg, H = this.homeCfg || {};
      if (!P) return false;
      if (P.input === this.stopCfg().input) return true;
      return ['x', 'y'].some(a => H[a] && H[a].input === P.input && H.set && H.set[a]);
    }

    invertMask() { return (this.flip.x ? 1 : 0) | (this.flip.y ? 2 : 0) | (this.flip.z ? 4 : 0); }

    // A motor that runs backwards: the card's count for that axis is negated
    // from here on, and the axis is zeroed where it stands.
    setFlip(axis, on) {
      if (this.busy() || this.flip[axis] === !!on) return;
      this.flip[axis] = !!on;
      this.planner.m.invert = this.invertMask();
      this.steps[axis] = -this.steps[axis];
      this.dropHeld();
      this.origin[axis] = this.steps[axis];
      if (axis !== 'z') this.homeOrigin = null;
      try { localStorage.setItem(FLIP_KEY, JSON.stringify(this.flip)); localStorage.setItem(ORIGIN_KEY, JSON.stringify(this.origin)); } catch (e) { /* private window */ }
      this.set({ pos: this.work(this.steps), flip: { ...this.flip }, note: `${axis.toUpperCase()} runs the other way now; ${axis.toUpperCase()} is zero here` });
    }

    // Output n (1-12) on for `ms`, then back as it was. Idle only.
    // An off that did not land latches the router as unknown: nothing moves
    // or starts until an off reaches the card (recover) or the box is connected again.
    // The feed override (like the MR-1's): cuts only, 50 to 150 % in 5 % steps, never
    // past the machine's top speed; a raise ramps in, a cut slows at once.
    setOverride(pct) {
      if (!Number.isFinite(+pct)) return this.state.override || 100;
      const v = Math.max(50, Math.min(150, Math.round(pct / 5) * 5));
      this.planner.override = v / 100;
      this.planner.limited = false;
      this.set({ override: v, overrideHeld: false });
      return v;
    }

    // An air cut's speed (real speed, with an accelerator slider): 50 to
    // 400 % of the file's feeds, plunges and ramps too, since nothing is cutting; never past the
    // machine's move speeds. Air cuts only: a real cut keeps the override above.
    setRate(pct) {
      if (!Number.isFinite(+pct) || !this.job || !this.job.plan || this.job.plan.kind !== 'air') return this.state.rate || 100;
      const v = Math.max(50, Math.min(400, Math.round(pct / 5) * 5));
      this.planner.limited = false;
      this.planner.rate = v / 100;
      this.set({ rate: v, overrideHeld: false });
      return v;
    }

    // The router on by hand, to test it (a button in the jog pad): on until the button,
    // any key, the e-stop or 60 s turns it off. Nothing moves while it runs (busy), and the e-stop
    // is read ten times a second (a momentary press is short).
    async routerTest(on) {
      const word = w => [0xF0, w & 0xFF, (w >> 8) & 0x0F, 0xFF, 0xFF, 0xFF];
      if (on) {
        if (this.busy() || this.routerTesting || this.routerWarning) return false;
        if (this.state.routerUnknown) throw new Error(UNKNOWN);
        // the warning sound first, then a moment, then the router (a reminder before it starts)
        this.routerWarning = true;
        try {
          this.set({ note: 'the router is about to start' });
          this.cue('router');
          await new Promise(r => setTimeout(r, this.cfg.routerWarnMs ?? 1200));
        } finally { this.routerWarning = false; }
        if (!this.card || this.busy()) return false;
        const stop = await this.freshStop();
        if (stop !== 'clear') throw new Error(STOP_WORDS[stop]);
        await this.card.cmd(word(this.outputs | SPINDLE));
        this.routerTesting = true;
        clearTimeout(this.routerTimer);
        this.routerTimer = setTimeout(() => this.routerTest(false), 60000);
        this.set({ spindle: true, routerTest: true, note: 'the router is on (a test): press the router button or any key to stop it' });
        this.poll();
        return true;
      }
      if (!this.routerTesting) return true;
      clearTimeout(this.routerTimer);
      let off = this.card ? await this.card.cmd(word(this.outputs)).then(() => true, () => false) : false;
      if (!off) off = await this.outputsOff();
      this.routerTesting = false;
      this.set({ spindle: false, routerTest: false, routerUnknown: !off || this.state.routerUnknown,
        note: off ? 'the router is switched off; the bit coasts to a stop' : 'the router may still be on: the off did not reach the card. Press the red e-stop on the floor' });
      return off;
    }

    async testOutput(n, ms = 2000) {
      if (this.busy()) return false;
      if (this.state.routerUnknown) throw new Error(UNKNOWN);
      const on = this.outputs | (n === 1 ? SPINDLE : 1 << (n - 1));
      const word = w => [0xF0, w & 0xFF, (w >> 8) & 0x0F, 0xFF, 0xFF, 0xFF];
      this.testing = true;
      // the router: the same warning sound and moment as the router button
      if (n === 1) {
        this.set({ note: 'the router is about to start' });
        this.cue('router');
        await new Promise(r => setTimeout(r, this.cfg.routerWarnMs ?? 1200));
      }
      // nothing is sent at all without a fresh e-stop reading
      const stop = this.card ? await this.freshStop() : 'unread';
      if (stop !== 'clear') { this.testing = false; throw new Error(STOP_WORDS[stop]); }
      let off = false, pressed = false;
      try {
        await this.card.cmd(word(on));
        this.set({ spindle: n === 1, note: `output ${n} on` });
        // the e-stop read ten times a second while it is on: a press switches it off at once
        for (const end = performance.now() + ms; performance.now() < end;) {
          await new Promise(r => setTimeout(r, 100));
          try { this.read(await this.card.status()); } catch (e) { break; }
          if (!this.stopClear()) { pressed = true; break; }
        }
      } finally {
        off = await this.card.cmd(word(this.outputs)).then(() => true, () => false);
        if (!off) off = await this.outputsOff();
        this.testing = false;
        // the card took the off; a router still coasts down for a few seconds after it
        this.set({ spindle: false, routerUnknown: !off || this.state.routerUnknown,
          note: !off ? `output ${n} may still be on: the off did not reach the card. Press the red e-stop on the floor` : n === 1 ? 'the router is switched off; the bit coasts to a stop' : `output ${n} switched off` });
      }
      if (pressed) { this.estopPending = true; await this.estopped(); }
      return off;
    }

    // every output off; when the card takes it, the router's state is known again (all clear)
    async recover() {
      if (!this.card || this.state.running) return false;
      const off = await this.outputsOff();
      if (off) this.set({ routerUnknown: false, spindle: false });
      return off;
    }

    // A fresh reading of the e-stop (its input, stopCfg) before anything moves or switches on: 'clear', 'pressed', or 'unread' when no reading came. An old reading never stands in.
    async freshStop() {
      // a momentary e-stop let go is still a stop: nothing moves again on this link
      if (this.estopPending) return 'pressed';
      if (this.card && !this.card.streaming) {
        let st = null;
        try { st = await this.card.status(); } catch (e) { return 'unread'; }
        if (!st) return 'unread';
        this.read(st);
        return this.stopClear() ? 'clear' : 'pressed';
      }
      // while the card streams, its acks carry the inputs: they must be this second's
      const fresh = this.inputsAt && performance.now() - this.inputsAt < 1000;
      return !fresh ? 'unread' : this.stopClear() ? 'clear' : 'pressed';
    }

    record(dir, b) {
      this.traffic.push([performance.now(), dir, b]);
      if (this.traffic.length > LOG_MAX) this.traffic.splice(0, this.traffic.length - LOG_MAX);
    }

    // The card traffic as text: ms since connect, > to the card / < from it, hex.
    logText() {
      const t0 = this.traffic.length ? this.traffic[0][0] : 0;
      const hex = b => Array.from(b, x => x.toString(16).padStart(2, '0')).join(' ');
      const head = [`swarf ${root.SWARF_VERSION || ''} ShopBot USB log ${new Date().toISOString()}`,
        `flip ${JSON.stringify(this.flip)} origin ${JSON.stringify(this.origin)} steps ${JSON.stringify(this.steps)}`];
      return head.concat(this.traffic.map(([t, d, b]) => `${(t - t0).toFixed(1)} ${d} ${hex(b)}`)).join('\n') + '\n';
    }

    static supported() { return ShopBotLink.supported(); }
    static async known() { return DirectMachine.supported() && !!(await ShopBotLink.known().catch(() => null)); }

    // ask: true from a click (Chrome shows its device chooser once).
    async connect(ask) {
      let link = await ShopBotLink.known().catch(() => null);
      if (!link && ask) link = await ShopBotLink.request();
      if (!link) { this.set({ note: 'no ShopBot on USB' }); return false; }
      try {
        await link.open();
      } catch (e) {
        await link.close();
        if (!/COM port is in use/.test(e.message) && link.forgetPick && await link.forgetPick()) {
          this.set({ note: 'that port would not open, so it is not the ShopBot: press connect and pick another' });
          return false;
        }
        this.set({ note: /COM port is in use/.test(e.message)
          ? 'ShopBot 3 or another program has the COM port open: quit it and connect again'
          : /claim|busy|access|in use/i.test(e.message)
          ? 'another tab or program has the box open: close it and connect again'
          : `the USB link would not open (${e.message})` });
        return false;
      }
      link.onClose = () => this.lost();
      const m = await link.modem().catch(() => null);
      this.link = link;
      this.card = new ShopBotCard(link, { size: 149, timeoutMs: this.cfg.timeoutMs || 5000 });
      const write = link.write.bind(link), recv = link.onData;
      link.write = b => { this.record('>', b); return write(b); };
      link.onData = b => { this.record('<', b); recv(b); };
      try {
        const st = await this.card.status();
        await this.card.setBlocks(WINDOW);
        await this.card.cmd([0xF0, 0, 0, 0xFF, 0xFF, 0xFF]);
        await this.card.motors(true);
        // On the real box the first move straight after motors-on is counted but never moved (X, then Z); the drives need a moment.
        await new Promise(r => setTimeout(r, this.cfg.motorWakeMs ?? 500));
        this.read(st);
      } catch (e) {
        link.onClose = null;
        this.link = null;
        await link.close();
        if (link.forgetPick && await link.forgetPick()) {
          this.set({ connected: false, note: 'no ShopBot answered on that port: press connect and pick another (if it was the right one, switch the box on, pull the red stop buttons out and press the blue reset first)' });
          return false;
        }
        // CTS/DSR read 0 on the real box even while it answers, so they say nothing here
        this.set({ connected: false, note: `the box did not answer: switch it on, pull the red stop buttons out, press the blue reset (${e.message})` });
        return false;
      }
      if (ShopBotLink.worked) ShopBotLink.worked(link);
      this.linkNo = (this.linkNo || 0) + 1;     // a plan made on an earlier link will not run on this one
      this.homeOrigin = null;                   // the box may have restarted: its count is no longer the homed one
      this.set({ connected: true, routerUnknown: false, estopped: false, note: 'ShopBot connected over USB' });   // every output was sent off above
      this.poll();
      return true;
    }

    // The e-stop was pressed: when the machine is at rest, every output off and swarf lets
    // go of it. Connecting again is the student's say-so that the machine is safe, and clears it.
    async estopped() {
      if (!this.link || this.estopping) return;
      this.estopping = true;
      this.stopPoll();
      this.quiet();
      const off = await this.outputsOff().catch(() => false);
      const link = this.link;
      link.onClose = null;
      this.link = null; this.card = null;
      try { await link.close(); } catch (e) { /* unplugged already */ }
      this.estopPending = false; this.remoteStop = false; this.estopping = false;
      this.homeOrigin = null;
      this.set({ connected: false, running: false, moving: false, spindle: false, routerUnknown: !off, estopped: true,
        note: `stopped by the e-stop (input ${this.stopCfg().input}): swarf let go of the machine` });
    }

    // Let go of the box (Windows: the COM port takes one program at a time, so going back to
    // ShopBot 3 needs swarf to close it). Only at rest; every output is switched off first, and an
    // off that did not land keeps the link (the router's state would be unknown).
    async disconnect() {
      if (!this.link) return true;
      if (this.busy() || this.state.moving) { this.set({ note: 'stop the job before you disconnect' }); return false; }
      if (!(await this.outputsOff())) { this.set({ routerUnknown: true, note: 'the off did not reach the card: press the red e-stop on the floor' }); return false; }
      this.stopPoll();
      this.quiet();
      const link = this.link;
      link.onClose = null;
      this.link = null; this.card = null;
      try { await link.close(); } catch (e) { /* unplugged already */ }
      this.homeOrigin = null;
      this.set({ connected: false, spindle: false, routerUnknown: false, note: 'disconnected: the box is free for another program' });
      return true;
    }

    // A dropped link mid-job is never a finish: the UI keeps
    // the line and asks for a reconnect. Whether the card stops the spindle on
    // its own after a drop is not yet proven on the box.
    lost() {
      this.stopPoll();
      this.quiet();
      const mid = this.state.running;
      // best known position: what the planner had sent (the card is at most the queued blocks behind)
      if (this.card && this.card.streaming && this.planner.st) this.steps = { ...this.planner.st.cur };
      this.job = null; this.holdAt = null;
      this.homeOrigin = null;
      // a router test ends with the link (never left "on" and busy after a reconnect)
      clearTimeout(this.routerTimer);
      const testing = this.routerTesting;
      this.routerTesting = false;
      // swarf cannot know what the router does now: never show it as simply off
      const unknown = mid || testing || this.state.spindle || this.state.routerUnknown;
      this.set({ connected: false, running: false, moving: false, spindle: false, routerTest: false, routerUnknown: !!unknown, done: false,
        stopHit: mid || this.state.stopHit, lostMid: mid, note: 'USB link lost' });
    }

    read(st) {
      const f = this.flip;
      this.steps = { x: f.x ? -st.steps.x : st.steps.x, y: f.y ? -st.steps.y : st.steps.y, z: f.z ? -st.steps.z : st.steps.z };
      const u = this.cfg.unit;
      this.set({ pos: this.work(this.steps), mpos: { x: this.steps.x / u.x, y: this.steps.y / u.y, z: this.steps.z / u.z },
        inputs: { lo: st.inputs, hi: st.inputs2 }, flip: { ...f } });
      this.inputsAt = performance.now();
    }

    work(s) {
      const u = this.cfg.unit, o = this.origin;
      return { x: (s.x - o.x) / u.x, y: (s.y - o.y) / u.y, z: (s.z - o.z) / u.z };
    }

    machine(p) {
      const u = this.cfg.unit, o = this.origin;
      return { x: p.x + o.x / u.x, y: p.y + o.y / u.y, z: p.z + o.z / u.z };
    }

    // A loop already waiting on the card when the poll is stopped or restarted must not carry on
    // (a poll must not reschedule itself after disconnect, nor routerTest stack a second loop)
    stopPoll() { clearTimeout(this.timer); this.pollGen = (this.pollGen || 0) + 1; }
    poll() {
      this.stopPoll();
      const gen = this.pollGen;
      const loop = async () => {
        if (gen !== this.pollGen) return;
        if (this.estopPending && this.link && !this.busy() && !this.state.moving) { this.estopped(); return; }
        // the router on by hand and the e-stop pressed: off at once, then swarf lets go
        if (this.routerTesting && this.state.inputs && !this.stopClear()) {
          clearTimeout(this.routerTimer); this.routerTesting = false; this.estopPending = true;
          this.set({ routerTest: false, note: `stopped by the e-stop (input ${this.stopCfg().input})` });
          this.estopped(); return;
        }
        // at rest, and while paused (the job is still "running" then, with nothing streaming)
        const paused = this.state.running && this.state.paused && !this.state.moving;
        if (this.card && !this.card.streaming && (!this.state.running || paused) && !this.testing && !this.homing) {
          try { this.read(await this.card.status()); } catch (e) { /* busy or gone; onClose reports loss */ }
          if (gen !== this.pollGen) return;
          // the e-stop pressed at rest or during a pause is the same stop as during a move: outputs
          // off and let go; a paused job is over (a pause must not hide it, nor resume run on)
          if (this.link && this.state.inputs && !this.stopClear() && !this.estopping) {
            if (paused) { this.job = null; this.set({ paused: false, resumeLine: 0 }); }
            this.estopPending = true;
            this.estopped(); return;
          }
        }
        this.timer = setTimeout(loop, this.pollMs());
      };
      this.timer = setTimeout(loop, this.pollMs());
    }

    // inputs read at rest: fast while the router runs by hand or a card waits for a touch (wantInputs, set by the page)
    pollMs() { return this.routerTesting ? 100 : this.wantInputs && this.wantInputs() ? 75 : 400; }

    busy() { return !this.card || this.card.streaming || this.state.running || !!this.testing || !!this.homing || !!this.routerTesting; }

    // Run ops (machine mm) as one stack; resolves with the end report.
    // the e-stop's input and its released level. The shop's box (measured at the machine): the
    // red floor button is momentary on input 8, off at rest; ShopBot's usual input 4 is not it.
    // Machine setup's "that's the e-stop" sets another box's.
    stopCfg() {
      try { const v = JSON.parse(localStorage.getItem(STOP_KEY)); if (v && v.input >= 1 && v.input <= 12 && (v.rest === 0 || v.rest === 1)) return v; } catch (e) { /* none saved */ }
      return { ...STOP_DEFAULT };
    }
    setStop(input, rest) {
      try { localStorage.setItem(STOP_KEY, JSON.stringify({ input, rest })); } catch (e) { /* private window */ }
      this.set({ stopInput: input });
    }
    stopRest() { return this.stopCfg().rest; }
    // no reading is not "released" : fail closed
    stopClear(inputs) { const i = inputs || this.state.inputs, c = this.stopCfg(); return !!i && this.level(i, c.input) === c.rest; }

    async stack(ops, hook, wanted, lease) {
      // a stop pressed from here until the card starts streaming lands in stopEarly
      this.stacking = true; this.stopEarly = false;
      try { return await this.stackNow(ops, hook, wanted, lease); } finally { this.stacking = false; this.stopEarly = false; if (this.planner) this.planner.lease = null; }
    }
    async stackNow(ops, hook, wanted, lease) {
      // a fresh reading of the e-stop before anything moves, not the last poll's
      const stop = await this.freshStop();
      if (stop !== 'clear') { const e = new Error(STOP_WORDS[stop]); e.refused = true; throw e; }
      // a held jog let go while that reading was on its way never starts: items() below would
      // clear the stop the release asked for, and the axis would run on
      if (wanted && !wanted()) return null;
      if (!this.state.running) this.remoteStop = false;
      const from = this.work(this.steps);
      const start = this.machine(from);
      // every motion, a jog, a seek or a job, meets the same move check before the card sees it
      for (let i = 0, a = start; i < ops.length; i++) {
        const o = ops[i];
        if (o.out !== undefined || o.dwell !== undefined) continue;
        const why = root.SwarfRunPlan.segProblem(a, o, o.feed, this.planCfg(), o.work && o.work.rapid);
        if (why) { const e = new Error(`not moved: a move ${why}`); e.refused = true; throw e; }
        a = o;
      }
      // a stop, or a job's pause, pressed while the e-stop was read and the moves checked: nothing is sent
      if (this.stopEarly || (this.state.running && this.halted)) { const e = new Error('halted before it moved'); e.halted = true; throw e; }
      this.set({ moving: true });
      this.streamAt = performance.now();
      const p = this.planner;
      // homing and the Z plate keep the plain ramps: their contact is placed by counting the card's
      // ticks, and a seek starts and ends at the ramp speed as before; jogs and jobs start slow
      if (p && p.m) p.m.startSpeed = this.homing ? p.m.rampSpeed : (this.cfg.startSpeed || p.m.rampSpeed);
      let end;
      try {
        p.lease = lease || null;   // a bank jog's lease rides on this stream only
        end = await this.card.run(p.items(ops, start), {
          onAck: ack => {
            const inputs = { lo: ack.inputs, hi: ack.inputs2 };
            this.inputsAt = performance.now();
            // every motion, a jog or a seek as much as a cut, stops on the remote stop
            if (!this.stopClear(inputs) && !this.remoteStop) { this.remoteStop = true; this.estopPending = true; if (this.state.running) this.halted = 'stop'; this.planner.stop(); this.set({ note: `stopped by the e-stop (input ${this.stopCfg().input})` }); }
            if (hook) hook(inputs, ack);
            // the override held at a move's limits: said beside the percentage
            if (p.limited && !this.state.overrideHeld) this.set({ overrideHeld: true });
            // the readout follows at most ten times a second, after the next block is on its way: done
            // here on every ack, the page's redraw would hold the next block back long enough for the card to
            // run dry at a trace's speed, and the bit stopped and started (a jerky
            // trace)
            if (p.st) this.soon({ pos: this.work(p.st.cur), line: p.st.line > 0 ? p.st.line : this.state.line, step: p.st.si, inputs });
          }
        });
      } catch (e) {
        this.flushSoon();
        if (e.report) this.read(e.report);
        this.set({ moving: false });
        throw e;
      }
      this.flushSoon();
      this.read(end);
      this.set({ moving: false });
      return end;
    }

    // a state change for the page, gathered and passed on at most every 100 ms, never inside the stream's own turn
    soon(patch) {
      this.soonPatch = Object.assign(this.soonPatch || {}, patch);
      if (this.soonTimer) return;
      // the stream's first half second carries the page's own start of the job (its panel, its sheet
      // closing): the readout waits it out, so the first blocks are not held back by both
      const fresh = this.streamAt ? 500 - (performance.now() - this.streamAt) : 0;
      const wait = Math.max(0, fresh, 100 - (performance.now() - (this.soonAt || 0)));
      this.soonTimer = setTimeout(() => this.flushSoon(), wait);
    }
    flushSoon() {
      clearTimeout(this.soonTimer); this.soonTimer = null;
      const p = this.soonPatch; this.soonPatch = null;
      this.soonAt = performance.now();
      if (p) this.set(p);
    }

    // A jog's, a go-to's or a rapid's speed, moved out of an axis's rough band (ROUGH): a slanted move
    // at 2500 mm/min puts X at about 30 mm/s, where the gantry roars. To the nearer edge of the band
    // (faster only within the rapid speed), so the speed asked for changes as little as it can.
    // A move with Z in it keeps its speed; callers leave cuts, air cuts and seeks alone.
    smooth(a, b, v) {
      if (!a || !(v > 0) || Math.abs(b.z - a.z) > 1e-6) return v;
      const L = Math.hypot(b.x - a.x, b.y - a.y);
      if (!(L > 1e-6)) return v;
      const top = Math.max(v, (this.cfg.rapid && this.cfg.rapid.xy) || v);
      for (const k of Object.keys(ROUGH)) {
        const f = Math.abs(b[k] - a[k]) / L, [lo, hi] = ROUGH[k], vk = v * f;
        if (vk > lo && vk < hi) { const up = hi / f, down = lo / f; v = up <= top && up - v < v - down ? up : down; }
      }
      return v;
    }

    move(targets, speed, wanted, lease) {
      if (this.busy()) return;
      if (this.state.routerUnknown) { this.set({ note: UNKNOWN }); return; }
      const feeds = [], pc = this.planCfg();
      for (let i = 0, a = this.state.pos; i < targets.length; a = targets[i++]) {
        feeds.push(this.smooth(a, targets[i], speed(targets[i])));
        const why = root.SwarfRunPlan.segProblem(a, targets[i], feeds[i], pc);
        if (why) { this.set({ note: `not moved: that move ${why}` }); return; }
      }
      const ops = targets.map((t, i) => Object.assign(this.machine(t), { feed: feeds[i], line: 0 }));
      this.stack(ops, null, wanted, lease).catch(e => this.set({ moving: false, note: e.halted ? 'stopped' : e.message })).finally(() => { if (!this.state.running) this.halted = null; if (lease) this.leaseEnded(lease); });
    }

    jog(axis, dist) {
      if (this.busy()) return;
      const t = { ...this.state.pos };
      t[axis] = this.clamp(axis, t[axis] + dist);
      this.move([t], () => axis === 'z' ? this.cfg.jog.z : this.cfg.jog.xy);
    }

    // Travel limits mean something only once the machine has homed on its switches on this link:
    // until then no clamp, and a held jog runs until release.
    limitsKnown() { const s = this.homeCfg && this.homeCfg.set; return !!(s && s.x && s.y && this.homeOrigin); }
    // A work target held to the travel. X and Y are checked in machine mm from the homed corner
    // (LIMITS are the table's travel), whatever zero the student set since; Z has no home sensor,
    // so it keeps LIMITS.z around its work zero. From the current position: a clamp never turns a move around.
    clamp(axis, v) {
      if (!this.limitsKnown()) return v;
      const w = this.state.pos[axis];
      if (axis === 'z') return M.keep(M.LIMITS.z, w, v);
      const off = (this.origin[axis] - this.homeOrigin[axis]) / this.cfg.unit[axis];   // machine = work + off
      return M.keep(M.LIMITS[axis], w + off, v + off) - off;
    }

    // the machine's own position: the card's step count since power-up, in mm
    mabs() { const u = this.cfg.unit; return { x: this.steps.x / u.x, y: this.steps.y / u.y, z: this.steps.z / u.z }; }

    // Type a work position: this spot becomes `v` on `axis`.
    setWork(axis, v) {
      if (!isFinite(v)) return false;
      if (this.busy()) { this.set({ note: 'not now: the machine is still moving. Wait until it stops' }); return false; }
      this.dropHeld();
      this.origin[axis] = this.steps[axis] - v * this.cfg.unit[axis];
      try { localStorage.setItem(ORIGIN_KEY, JSON.stringify(this.origin)); } catch (e) { /* private window */ }
      this.set({ pos: this.work(this.steps), note: `${axis.toUpperCase()} set to ${v}` });
      return true;
    }

    jogHold(axis, dir) {
      if (this.busy()) return;
      const t = { ...this.state.pos };
      t[axis] = this.limitsKnown() ? this.clamp(axis, t[axis] + dir * 1e6) : t[axis] + dir * 5000;
      const hold = this.jogHeld = (this.jogHeld || 0) + 1;
      this.move([t], () => axis === 'z' ? this.cfg.jog.z : this.cfg.jog.xy, () => this.jogHeld === hold);
    }

    jogRelease() { this.jogHeld = (this.jogHeld || 0) + 1; this.leasing = null; this.leasePending = null; if (!this.state.running) this.planner.stop(); }

    // A bank jog (the Swarf Dial): toward work position endWork on one axis at mmPerS, no further. Running on the same
    // axis and direction, it only moves the end on (a nearer end is ignored). The Planner ramps down to the end along
    // its own ramp and ends the stream there; a browser that stalls starves the card, so the end is a hard bound.
    jogLease(axis, dir, mmPerS, endWork) {
      dir = dir < 0 ? -1 : 1;
      const end = this.limitsKnown() ? this.clamp(axis, endWork) : endWork, L = this.leasing;
      const endSteps = () => this.planner.toSteps(this.machine({ ...this.state.pos, [axis]: end }))[axis];
      if (L && L.axis === axis && L.dir === dir) {
        if (!L.lease.done) { const e = endSteps(); if ((e - L.lease.end) * dir > 0) L.lease.end = e; return true; }
        // the stream has just reached its end and is closing: the new end starts a lease of its own the moment it has
        this.leasePending = { axis, dir, mmPerS, endWork: end }; return true;
      }
      if (L || this.stacking || this.busy()) return false;   // another axis or way, or anything else under way: the dial stops first
      const t = { ...this.state.pos };
      t[axis] = this.limitsKnown() ? this.clamp(axis, t[axis] + dir * 1e6) : t[axis] + dir * 5000;
      const hold = this.jogHeld = (this.jogHeld || 0) + 1;
      const lease = { axis, dir, end: endSteps(), done: false };
      this.leasing = { axis, dir, lease };
      this.leasePending = null;
      this.move([t], () => mmPerS, () => this.jogHeld === hold, lease);
      if (!this.stacking && !this.card.streaming) { this.leasing = null; return false; }   // refused at once (a note says why)
      return true;
    }
    leaseActive() { return !!this.leasing; }
    leaseEnded(lease) {
      if (!this.leasing || this.leasing.lease !== lease) return;
      this.leasing = null;
      const q = this.leasePending; this.leasePending = null;
      if (q) this.jogLease(q.axis, q.dir, q.mmPerS, q.endWork);
    }

    goTo(t) {
      if (this.busy()) return;
      const p = { ...this.state.pos }, path = [];
      t = { ...t };
      for (const a of ['x', 'y', 'z']) if (t[a] !== undefined) t[a] = this.clamp(a, t[a]);
      if (t.z !== undefined && t.z > p.z) { p.z = t.z; path.push({ ...p }); }
      if (t.x !== undefined) p.x = t.x;
      if (t.y !== undefined) p.y = t.y;
      path.push({ ...p });
      if (t.z !== undefined && t.z < p.z) { p.z = t.z; path.push({ ...p }); }
      let last = this.state.pos;
      this.move(path, q => { const z = q.z !== last.z && q.x === last.x && q.y === last.y; last = q; return z ? this.cfg.jog.z : this.cfg.jog.xy; });
    }

    // true when set; false while moving: the card's step count is not final until the motion ends,
    // and the caller must not mark the axis zeroed
    zero(axes) {
      if (this.busy()) { this.set({ note: 'not now: the machine is still moving. Wait until it stops' }); return false; }
      this.dropHeld();
      for (const a of axes) this.origin[a] = this.steps[a];
      try { localStorage.setItem(ORIGIN_KEY, JSON.stringify(this.origin)); } catch (e) { /* private window */ }
      this.set({ pos: this.work(this.steps), note: `zeroed ${axes.toUpperCase()}` });
      return true;
    }

    // Input n (1-12): 1-8 = the first input byte's bits 0-7 (lo), 9-12 = the second's bits 0-3 (hi).
    level(inputs, n) { return n <= 8 ? (inputs.lo >> (n - 1)) & 1 : (inputs.hi >> (n - 9)) & 1; }

    // Which input a home sensor is on, and the level it reads when covered.
    setHomeSensor(axis, input, hit) {
      this.homeCfg[axis] = { input, hit };
      this.homeCfg.set = Object.assign({}, this.homeCfg.set, { [axis]: true });
      this.homeCfg.confirmed = !!(this.homeCfg.set.x && this.homeCfg.set.y);
      const { x, y, set, confirmed } = this.homeCfg;
      try { localStorage.setItem(HOME_KEY, JSON.stringify({ x, y, set, confirmed })); } catch (e) { /* private window */ }
      this.set({ homeCfg: { ...this.homeCfg } });
    }

    // Home (ShopBot's C3): spindle off, Z to safe height, then for X
    // and Y a fast seek toward the sensor, back off, a slow seek; the slow
    // contact becomes the offset (table -12.7 mm), then park at 0, 0.
    async home() {
      if (this.busy()) return;
      if (this.state.routerUnknown) { this.set({ note: UNKNOWN }); return; }
      const H = this.homeCfg;
      if (!H.confirmed) { this.set({ note: 'set the home sensors in "check the machine" first' }); return; }
      this.read(await this.card.status());
      const covered = ['x', 'y'].filter(a => this.level(this.state.inputs, H[a].input) === H[a].hit);
      if (covered.length) { this.set({ note: `the ${covered.join(' and ').toUpperCase()} home sensor is already covered: jog away from the corner, then home again` }); return; }
      this.homing = true;
      this.homeAbort = false;
      this.homeFail = null;
      this.set({ moving: true, note: 'homing' });
      const u = this.cfg.unit;
      try {
        await this.card.cmd([0xF0, 0, 0, 0xFF, 0xFF, 0xFF]);
        if (this.state.pos.z < this.cfg.safeZ) await this.stack([Object.assign(this.machine({ ...this.state.pos, z: this.cfg.safeZ }), { feed: this.cfg.jog.z, line: 0 })]);
        const fast = Math.min(this.cfg.jog.xy, H.fast), slow = Math.min(this.cfg.move.xy, H.slow);
        for (const a of ['x', 'y']) {
          if (this.homeAbort || this.homeFail) break;
          if (await this.seek(a, fast, H.travel[a]) === null || this.homeAbort) break;
          // back off until the sensor reads clear (the fast seek overshoots by its ramp)
          for (let tries = 0; ; tries++) {
            const back = { ...this.state.pos };
            back[a] += H.backOff;
            await this.stack([Object.assign(this.machine(back), { feed: fast, line: 0 })]);
            if (this.homeAbort) break;
            this.read(await this.card.status());
            if (this.level(this.state.inputs, H[a].input) !== H[a].hit) break;
            if (tries === 2) { this.homeFail = `the ${a.toUpperCase()} home sensor stays covered`; break; }
          }
          if (this.homeAbort || this.homeFail) break;
          // slow pass in short blocks: an ack every few steps places the contact
          await this.card.setBlocks(2, H.block);
          const c = await this.seek(a, slow, H.backOff * 2);
          await this.card.setBlocks(WINDOW, 149);
          if (c === null) break;
          this.dropHeld();
          this.origin[a] = Math.round(c - H.offset[a] * u[a]);
        }
        if (!this.homeAbort && !this.homeFail) {
          this.homeOrigin = { x: this.origin.x, y: this.origin.y };
          try { localStorage.setItem(ORIGIN_KEY, JSON.stringify(this.origin)); } catch (e) { /* private window */ }
          this.set({ pos: this.work(this.steps) });
          await this.stack([Object.assign(this.machine({ x: 0, y: 0, z: this.state.pos.z }), { feed: this.cfg.jog.xy, line: 0 })]);
        }
      } catch (e) {
        this.homeFail = e.message;
      } finally {
        await this.card.setBlocks(WINDOW, 149).catch(() => {});
        const note = this.homeAbort ? 'homing stopped' : this.homeFail ? `homing failed: ${this.homeFail}` : 'homed: X 0, Y 0 is the table corner';
        this.homing = false;
        this.homeFail = null;
        this.set({ moving: false, note });
      }
    }

    // Which input the Z plate is on, and the level it reads on contact.
    setPlate(input, hit) {
      Object.assign(this.plateCfg, { input, hit, confirmed: true });
      this.savePlate();
    }
    // what is kept of the plate: its input, its thickness and how far the bit searches down for it
    savePlate() {
      const { input, hit, confirmed, thickness, travel } = this.plateCfg;
      try { localStorage.setItem(PLATE_KEY, JSON.stringify({ input, hit, confirmed, thickness, travel })); } catch (e) { /* private window */ }
      this.set({ plateCfg: { ...this.plateCfg } });
    }
    // how far the bit comes down looking for the plate, mm (150 by default, 10-150 by hand)
    setPlateTravel(t) {
      if (!(t >= 10 && t <= 150)) return false;
      this.plateCfg.travel = t;
      this.savePlate();
      return true;
    }

    // The plate's own thickness, mm (measure it: plates differ). Kept with its input.
    setPlateThickness(t) {
      if (!(t > 0 && t < 50)) return false;
      this.plateCfg.thickness = t;
      this.savePlate();
      return true;
    }

    // Z zero on the plate (ShopBot's C2): outputs off, plunge until the bit touches the
    // plate, Z = plate thickness there, lift, plunge again slower, Z again,
    // lift to safe height. Short blocks on both plunges: an ack every few
    // steps stops the bit soon after contact. Resolves true when zeroed.
    async zZero() {
      // a move or test still finishing: wait for it a moment, then say what holds it
      for (let i = 0; i < 30 && this.busy(); i++) await new Promise(r => setTimeout(r, 100));
      if (this.busy()) { this.set({ note: `touch off can't start: ${this.busyWhy()}` }); return false; }
      try { return await this.zZeroNow(); } catch (e) {
        this.homing = false;
        this.set({ moving: false, note: `Z zero failed: ${e.message || e}` });
        return false;
      }
    }
    // what busy() is waiting on, in words
    busyWhy() {
      if (!this.card) return 'the ShopBot is not connected';
      if (this.card.streaming) return 'the machine is still finishing a move';
      if (this.state.running) return 'a job is running';
      if (this.testing) return 'the machine check is still running';
      if (this.homing) return 'homing or a Z zero is still running';
      if (this.routerTesting) return 'the router test is on: press it again to stop it';
      return 'the machine is busy';
    }
    async zZeroNow() {
      if (this.state.routerUnknown) { this.set({ note: UNKNOWN }); return false; }
      const P = this.plateCfg, u = this.cfg.unit.z;
      if (this.plateClash()) { P.confirmed = false; this.savePlate(); }
      if (!P.confirmed) { this.set({ note: 'the Z plate is not set on this computer: a teacher sets it in machine setup' }); return false; }
      this.read(await this.card.status());
      if (this.level(this.state.inputs, P.input) === P.hit) { this.set({ note: 'the plate already reads contact: lift the bit off the plate, then zero again' }); return false; }
      this.homing = true;
      this.homeAbort = false;
      this.homeFail = null;
      this.set({ moving: true, note: 'zeroing Z on the plate' });
      const sensor = { input: P.input, hit: P.hit }, what = 'Z plate contact';
      let done = false;
      try {
        await this.card.cmd([0xF0, 0, 0, 0xFF, 0xFF, 0xFF]);
        await this.card.setBlocks(2, this.homeCfg.block);
        let travel = P.travel;
        for (const speed of [P.fast, P.slow]) {
          const c = await this.seek('z', Math.min(speed, this.cfg.jog.z), travel, sensor, what);
          if (c === null || this.homeAbort) break;
          this.dropHeld();
          this.origin.z = Math.round(c - P.thickness * u);
          this.set({ pos: this.work(this.steps) });
          await this.card.setBlocks(WINDOW, 149);
          await this.stack([Object.assign(this.machine({ ...this.state.pos, z: P.lift }), { feed: this.cfg.jog.z, line: 0 })]);
          if (this.homeAbort) break;
          this.read(await this.card.status());
          if (this.level(this.state.inputs, P.input) === P.hit) { this.homeFail = 'the plate still reads contact with the bit lifted: check the clip and the plate'; break; }
          await this.card.setBlocks(2, this.homeCfg.block);
          travel = P.lift - P.thickness + 12.7;
          if (speed === P.slow) done = true;
        }
        if (done) { try { localStorage.setItem(ORIGIN_KEY, JSON.stringify(this.origin)); } catch (e) { /* private window */ } }
      } catch (e) {
        this.homeFail = e.message;
      } finally {
        await this.card.setBlocks(WINDOW, 149).catch(() => {});
        done = done && !this.homeAbort && !this.homeFail;
        const far = /^no Z plate contact within/.test(this.homeFail || '') ? ': bring the bit closer to the plate, or raise "search down" on the plate card' : '';
        const note = this.homeAbort ? 'Z zero stopped' : this.homeFail ? `Z zero failed: ${this.homeFail}${far}` : 'Z zeroed on the plate: put the plate away';
        this.homing = false;
        this.homeFail = null;
        this.set({ moving: false, note });
      }
      return done;
    }

    // Move toward -axis until the sensor reads its hit level; the contact is
    // the middle of the ack window it first showed in (one step per tick on
    // a one-axis move). Returns the contact in steps, or null.
    async seek(a, speed, travel, sensor = this.homeCfg[a], what = `${a.toUpperCase()} home sensor`) {
      const start = this.steps[a];
      const t = { ...this.state.pos };
      t[a] -= travel;
      let ran = 0, contact = null;
      await this.stack([Object.assign(this.machine(t), { feed: speed, line: 0 })], (inputs, ack) => {
        const was = ran;
        ran += ack.ticks;
        if (contact === null && this.level(inputs, sensor.input) === sensor.hit) {
          contact = start - (was + ran) / 2;
          this.planner.stop();
        }
      });
      if (contact === null && !this.homeAbort) this.homeFail = `no ${what} within ${root.SwarfLength ? root.SwarfLength.prose(travel, null, 0) : Math.round(travel) + ' mm'}`;
      return contact;
    }

    // prog.moves are work mm; rapids at jog speed. With the spindle allowed
    // (not trace/air), output 1 comes on at the start with a spin-up dwell
    // and goes off at the end, and the file's own SO / C6 / C7 / timed PAUSE
    // run in order with the motion. A tool change or an untimed PAUSE after
    // the first move ends the job there: spindle off, Z up to safe height,
    // and resumeLine says where "cut from line" picks up.
    // The job plan (swarf-run-plan.js) holds every move and switch; the driver only turns it into
    // the card's machine millimeters and output words. A plan that asks to be armed runs only armed.
    // the way into a job (up, over, down) goes over at the jog row's speed, never under 2500 mm/min and
    // never over the rapid (100 mm/s shakes the gantry through the lead-in)
    leadXY() { const r = this.cfg.rapid.xy, j = this.cfg.jog && this.cfg.jog.xy; return Math.min(r, Math.max(LEAD_MIN, j > 0 ? j : LEAD_MIN)); }
    planCfg() { return { safeZ: this.cfg.safeZ, rapid: this.cfg.rapid, lead: { xy: this.leadXY() }, move: this.cfg.move, jog: this.cfg.jog, spinUp: this.cfg.spinUp, changeZ: this.cfg.changeZ, unit: this.cfg.unit, tickHz: root.ShopBotCard.TICK_HZ }; }
    // what a plan is for: this zero, on this link (a reconnect or a new zero makes a new plan)
    planCtx() { const o = this.origin; return { machine: 'shopbot', link: this.linkNo || 0, origin: [Math.round(o.x), Math.round(o.y), Math.round(o.z)] }; }
    plan(prog) {
      return root.SwarfRunPlan.build(prog, { pos: this.state.pos, live: (prog.cut || prog.spindle !== false) && !prog.preview, cfg: this.planCfg(), ctx: this.planCtx() });
    }

    // Only a plan swarf made, the student confirmed, and nothing changed since runs:
    // a bare program, an unconfirmed plan, a plan whose fingerprint no longer matches, or
    // one made for another zero or link is refused, and so is any plan while the router's state
    // is unknown. Returns why not, or ''.
    refuse(plan) {
      const R = root.SwarfRunPlan;
      if (!plan || !plan.steps) return 'not run: swarf runs only a plan it has checked and you have confirmed';
      if (!R.verify(plan)) return 'not run: this plan changed after it was made';
      if (!plan.armed) return 'not run: this plan was not confirmed';
      if (JSON.stringify(plan.ctx) !== JSON.stringify(this.planCtx())) return 'not run: the zero or the connection changed since this plan was made';
      if (this.state.routerUnknown) return UNKNOWN;
      // a plan made from where the bit was must start from there
      const p = this.state.pos;
      if (plan.from && Math.hypot(p.x - plan.from.x, p.y - plan.from.y, p.z - plan.from.z) > 0.05) return 'not run: the bit has moved since this plan was made';
      if (plan.problems.length) return `${plan.problems[0]}: not run`;
      // the e-stop as last read; stack() reads it fresh before anything is sent
      if (!this.stopClear()) return STOP_WORDS[this.state.inputs ? 'pressed' : 'unread'];
      return '';
    }

    // the plan's steps as the card's ops: machine millimeters and whole output words. `out` is the
    // word the card has now. The router's cue rides on the move just before the router starts.
    opsOf(plan, out) {
      const ops = [];
      const word = w => { if (w !== out) { const on = (w & 1) && !(out & 1); out = w; const op = { out: w, line: 0 }; if (on) { const prev = ops[ops.length - 1]; (prev && prev.out === undefined && prev.dwell === undefined ? prev : op).cue = () => this.cue('router'); } ops.push(op); } };
      let was = null;
      const u = this.cfg.unit, T = root.ShopBotCard.TICK_HZ / 65536, mv = this.cfg.move;
      plan.steps.forEach((s, si) => {
        // cut: a program move that is not a rapid and does not go down, the moves the feed override
        // scales; a plunge or a ramp down keeps the file's feed (150 % would take a
        // plunge past the machine's Z speed)
        if (s.move) {
          const a = was, b = s.move;
          was = b;
          const down = a !== null && b.z < a.z - 1e-6;
          const air = plan.kind === 'air', worked = s.phase === 'program' && !(s.work && s.work.rapid);
          const op = Object.assign(this.machine(b), { feed: s.feed, line: s.line, si, cut: !air && worked && !down, rehearse: air && worked, ...(s.work ? { work: s.work } : {}) });
          // a rapid or the way in to the job (nothing cutting, nothing rehearsed): out of the rough band
          if (!op.cut && !op.rehearse) op.feed = this.smooth(a || this.state.pos, b, op.feed);
          // the override stays inside what the plan checked : at most the XY
          // speed and the Z speed along this move's slope, at least the card's slowest step for it
          if ((op.cut || op.rehearse) && a) {
            const L = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z), dz = Math.abs(b.z - a.z);
            const st = Math.max(...['x', 'y', 'z'].map(k => Math.abs(Math.round(b[k] * u[k]) - Math.round(a[k] * u[k]))));
            op.vmax = Math.min(mv.xy, dz > 1e-9 && L > 0 ? mv.z * L / dz : Infinity);
            op.vmin = st ? T * L / st * 1.02 : 0;
          }
          ops.push(op);
        }
        else if (s.router !== undefined) word(s.router ? out | SPINDLE : out & ~SPINDLE);
        else if (s.out) word(s.on ? out | (1 << (s.out - 1)) : out & ~(1 << (s.out - 1)));
        else if (s.dwell) ops.push({ dwell: s.dwell, line: s.line, si });
        else if (s.restore) word(this.outputs);
      });
      return ops;
    }

    run(plan) {
      if (this.busy()) return;
      const why = this.refuse(plan);
      if (why) { this.set({ note: why }); return; }
      this.dropHeld();
      const ops = this.opsOf(plan, this.outputs);
      // each job starts at its own feeds; an air cut at the plan's rate (swarf-run-parse.js AIR_RATE),
      // which its slider then moves between 50 and 400 %
      const airStart = plan.kind === 'air' ? Math.round((plan.rate > 0 ? plan.rate : 1) * 100) : 100;
      this.planner.rate = airStart / 100;
      this.state.rate = airStart;
      this.holdAt = plan.hold;
      this.job = { ops, spindle: plan.live, plan };
      this.halted = null;   // a stop pressed during an earlier jog must not end this job
      this.set({ running: true, paused: false, preview: false, line: 0, spindle: plan.live, stopHit: false, resumeLine: 0, done: false, lostMid: false, toolChange: false, coasting: false, note: 'running' });
      this.go(ops);
    }

    // a sound for the people near the machine (swarf-sound.js through the page); pending ones
    // go when the job stops
    cue(name, ms) {
      if (!this.onCue) return;
      if (ms) { this.cueT = setTimeout(() => { this.cueT = 0; this.set({ coasting: false }); this.onCue(name); }, ms); return; }
      this.onCue(name);
    }
    quiet() { clearTimeout(this.cueT); this.cueT = 0; if (this.state.coasting) this.set({ coasting: false }); }

    async go(ops) {
      this.remoteStop = false;
      this.quiet();
      this.cue('move');
      // the page's own start of a job (its panel, the sheet closing, the cue) runs first, then the
      // stream: started together, the first blocks waited on the page and the bit stuttered as it
      // set off (stub card in real time, CPU slowed 6x: ten stalls in the first second)
      // (the sheet's fade over the frosted panes costs the page most: 0.7 s, then a quiet moment)
      this.starting = true;
      await new Promise(r => setTimeout(r, 700));
      await new Promise(r => (typeof requestIdleCallback === 'function' ? requestIdleCallback(() => r(), { timeout: 300 }) : setTimeout(r, 60)));
      this.starting = false;
      // a stop or a pause pressed in that moment holds before anything is sent
      const heldBack = () => {
        const how = this.halted;
        this.halted = null;
        if (how === 'pause' && this.job) {
          this.job.rest = ops; this.job.restStep = ops.length && ops[0].si !== undefined ? ops[0].si : 0; this.job.haltAt = { ...this.state.pos };
          this.set({ paused: true, moving: false, spindle: false, note: 'paused' });
        } else {
          this.job = null; this.holdAt = null;
          this.set({ running: false, paused: false, moving: false, spindle: false, stopHit: true, note: 'stopped before it moved' });
        }
      };
      if (this.halted && this.job) { heldBack(); return; }
      try {
        await this.stack(ops);
      } catch (e) {
        if (e.halted) { if (!this.halted) this.halted = 'stop'; heldBack(); return; }
        if (e.refused) {
          // refused before anything was sent (the e-stop read): nothing moved, nothing switched
          this.job = null; this.holdAt = null;
          this.set({ running: false, moving: false, spindle: false, done: false, note: e.message });
          return;
        }
        this.quiet();
        // the stream ended without its end: switch every output off on the card itself
        let off = false;
        if (this.card) off = await this.card.cmd([0xF0, 0, 0, 0xFF, 0xFF, 0xFF]).then(() => true, () => false);
        this.set({ running: false, moving: false, spindle: false, routerUnknown: !off, done: false, stopHit: true, lostMid: true,
          note: off ? e.message : `${e.message}; the router may still be on: press the floor e-stop` });
        return;
      }
      const at = this.planner.at;
      if (this.halted === 'pause') {
        // continue later from the move it stopped in (by the op itself: an arc is many
        // moves on one line, and resuming from the line's first would cut a chord)
        const i = at && at.op ? ops.indexOf(at.op) : ops.findIndex(o => o.line === at.line && o.out === undefined && o.dwell === undefined);
        this.job.rest = i >= 0 ? ops.slice(i) : [];
        this.job.restStep = i >= 0 && ops[i].si !== undefined ? ops[i].si : this.job.plan.steps.length;
        this.job.haltAt = { ...this.state.pos };
        this.halted = null;
        // the router off has to land, or its state is unknown
        const off = await this.outputsOff();
        this.set({ paused: true, spindle: false, routerUnknown: !off, note: off ? 'paused' : 'paused; the router off did not reach the card' });
        return;
      }
      const stopped = this.halted === 'stop';
      this.halted = null;
      // a stop (the button, any key's stop, or the floor e-stop by mistake) keeps the job as a pause
      // does: where it stopped, the plan, the move it was in. Resume after a stop runs the same way
      // back as after a pause, once the student says nothing has moved (Phil 12-08)
      if (stopped && this.job && this.job.plan && at) {
        const i = at && at.op ? ops.indexOf(at.op) : ops.findIndex(o => o.line === at.line && o.out === undefined && o.dwell === undefined);
        if (i >= 0 && ops[i].si !== undefined) this.hold_(this.job.plan, ops[i].si, ops[i].line);
      }
      if (stopped) this.quiet();
      if (stopped && !(await this.outputsOff())) this.set({ routerUnknown: true });
      const live = this.job && this.job.spindle;
      this.job = null;
      const hold = !stopped && this.holdAt;
      this.holdAt = null;
      if (hold) {
        const next = hold.line + 1;
        this.set({ running: false, paused: false, spindle: false, stopHit: true, resumeLine: next, toolChange: hold.hold === 'tool-change',
          note: hold.hold === 'tool-change'
            ? `tool change at line ${hold.line}: change the bit, zero Z, then cut from line ${next}`
            : `the file pauses at line ${hold.line}: cut from line ${next} to go on` });
        return;
      }
      const remote = this.remoteStop; this.remoteStop = false;
      // finished: a cut's router was switched off, and its bit coasts down before anyone reaches in;
      // the chime waits for that
      const coast = !stopped && live ? this.coastMs() : 0;
      this.set({ running: false, paused: false, spindle: false, done: !stopped, coasting: !!coast, note: remote ? `stopped by the e-stop (input ${this.stopCfg().input})` : stopped ? 'stopped' : 'program finished' });
      if (!stopped) this.cue('done', coast);
      if (remote) await this.estopped();
    }

    pause() {
      if (!this.state.running || this.state.paused) return;
      if (this.starting) { this.halted = 'pause'; return; }
      this.halted = 'pause';
      this.planner.stop();
    }

    // every output off, and whether the card said so
    outputsOff() { return this.card ? this.card.cmd([0xF0, 0, 0, 0xFF, 0xFF, 0xFF]).then(() => true, () => false) : Promise.resolve(false); }

    // Resume is a plan of its own: straight up where the bit stopped, the router
    // on up there, the file's outputs as they were, slowly back down, then the rest of the job.
    // The page shows it and arms it like any other; never the router with the bit in the cut.
    resumePlan() {
      if (!this.state.paused && this.held && !this.state.running && !this.raising) {
        const h = this.held;
        return root.SwarfRunPlan.resumeFrom(h.plan, h.step, h.at, this.planCfg(), this.state.pos, this.planCtx());
      }
      if (!this.state.paused || !this.job || !this.job.rest || this.raising) return null;
      return root.SwarfRunPlan.resumeFrom(this.job.plan, this.job.restStep, this.job.haltAt, this.planCfg(), this.state.pos);
    }

    // A stopped job, kept to resume: the plan, the step it stopped in, where the bit was (work mm),
    // and the machine's own position then (the card's count and the zero), which resume checks.
    hold_(plan, step, line, at) {
      this.held = { plan, step, line, at: { ...(at || this.state.pos) }, steps: { ...this.steps }, origin: { ...this.origin } };
      this.set({ held: { line } });
    }
    // anything that moves the zero (or a new job) ends it: its stop point no longer means the same spot
    dropHeld() { if (this.held) { this.held = null; this.set({ held: null }); } }
    // whether the machine still is where the held job left it: the same zero, and the card's own count
    // of steps where the bit was put since (a jog moves both the same way)
    heldIntact(h = this.held) {
      if (!h) return false;
      const same = a => Math.abs(this.origin[a] - h.origin[a]) < 1;
      return ['x', 'y', 'z'].every(same);
    }
    // After the e-stop swarf lets go of the machine; connected again, the stopped job comes back only
    // if the card never lost its count (it stayed powered: the same steps it had at the stop, give or
    // take three) and the zero is the one the job ran on.
    adopt(h) {
      if (!h || !this.card || this.state.running) return false;
      const steady = ['x', 'y', 'z'].every(a => Math.abs(this.steps[a] - h.steps[a]) <= 3);
      if (!steady || !this.heldIntact(h)) return false;
      this.held = { ...h };
      this.set({ held: { line: h.line } });
      return true;
    }

    // While paused, the bit straight up out of the part (an inch and a half), to look at the cut or
    // fit the dust skirt. Router off, as the pause left it. Never above 2.5 in over the work zero, the
    // height a tool change already goes to, so Z never runs into the top of its travel and loses
    // steps. Resume's plan then starts up here and comes back down to where it stopped.
    raise(mm = M.RAISE) {
      if (!this.state.paused || !this.job || !this.job.rest) return Promise.resolve(false);
      if (this.raising || this.state.raised || !this.card || this.card.streaming || this.stacking) return Promise.resolve(false);
      if (this.state.routerUnknown) { this.set({ note: UNKNOWN }); return Promise.resolve(false); }
      const at = this.state.pos;
      const top = Math.min(at.z + mm, Math.max(M.RAISE_TOP, at.z));
      if (!(top > at.z + 0.5)) { this.set({ note: 'not raised: the bit is already as high as a raise goes' }); return Promise.resolve(false); }
      const op = Object.assign(this.machine({ ...at, z: top }), { feed: this.cfg.jog.z, line: 0 });
      this.raising = true;
      this.set({ raising: true, note: 'raising the bit' });
      return this.stack([op]).then(() => {
        if (this.job && this.state.paused) this.set({ raised: Math.max(0, this.state.pos.z - this.job.haltAt.z), note: 'paused, the bit raised' });
        return true;
      }, e => {
        this.set({ note: e.halted ? 'not raised: stopped' : e.message });
        return false;
      }).finally(() => {
        this.raising = false;
        this.set({ raising: false });
        // the e-stop pressed while it rose ends the job, as it would have mid-cut
        if (this.remoteStop) { this.halted = null; this.stop(); this.estopped(); }
      });
    }
    async resume(plan) {
      if (!this.state.paused && this.held && !this.state.running) return this.resumeHeld(plan);
      if (!this.state.paused || !this.job || !this.job.rest || this.raising) return;
      if (this.state.routerUnknown) { this.set({ note: 'not resumed: the router\'s state is unknown. Press the red e-stop on the floor, then end the job' }); return; }
      const why = this.refuse(plan) || (plan.resumes !== this.job.plan.id ? 'not resumed: that plan does not continue this job' : '');
      if (why) { this.set({ note: why }); return; }
      // the e-stop read fresh before the job is touched: a refusal leaves it paused, ready to resume
      const stop = await this.freshStop();
      if (stop !== 'clear') { this.set({ note: STOP_WORDS[stop] }); return; }
      if (!this.state.paused || !this.job || !this.job.rest) return;
      // everything was switched off at the pause: the card's word is 0
      const ops = this.opsOf(plan, 0);
      this.job = { ops, spindle: plan.live, plan };
      this.holdAt = plan.hold;
      this.set({ paused: false, raised: 0, spindle: plan.live, note: 'running' });
      this.go(ops);
    }

    // resume a stopped job: its own checked, armed plan from where the bit is now
    async resumeHeld(plan) {
      const h = this.held;
      if (this.busy()) return;
      if (!this.heldIntact()) { this.dropHeld(); this.set({ note: 'not resumed: the zero changed since it stopped' }); return; }
      const why = this.refuse(plan) || (!plan || plan.resumes !== h.plan.id ? 'not resumed: that plan does not continue this job' : '');
      if (why) { this.set({ note: why }); return; }
      const stop = await this.freshStop();
      if (stop !== 'clear') { this.set({ note: STOP_WORDS[stop] }); return; }
      if (this.held !== h || this.busy()) return;
      this.held = null;
      const ops = this.opsOf(plan, 0);
      this.holdAt = plan.hold;
      this.job = { ops, spindle: plan.live, plan };
      this.halted = null;
      this.set({ running: true, paused: false, raised: 0, held: null, preview: false, line: 0, spindle: plan.live, stopHit: false, resumeLine: 0, done: false, lostMid: false, toolChange: false, coasting: false, estopped: false, note: 'running' });
      this.go(ops);
    }

    // how long the router coasts after its off: 30 s; swarf-shopbot-coast, s, overrides it
    coastMs() { try { const v = +localStorage.getItem('swarf-shopbot-coast'); return (v > 0 && v < 120 ? v : 30) * 1000; } catch (e) { return 30000; } }

    stop() {
      if (this.state.paused) {
        if (this.raising) { this.halted = 'stop'; this.planner.stop(); }
        if (this.job && this.job.rest && this.job.restStep < this.job.plan.steps.length) this.hold_(this.job.plan, this.job.restStep, (this.job.rest[0] || {}).line || 0, this.job.haltAt);
        this.job = null;
        this.set({ running: false, paused: false, raised: 0, spindle: false, note: 'stopped' });
        return;
      }
      if (this.homing) this.homeAbort = true;
      // pressed while the job waits to set off: it never sets off
      if (this.starting) { this.halted = 'stop'; return; }
      if (this.card && this.card.streaming) { if (!this.homing) this.halted = 'stop'; this.planner.stop(); return; }
      // pressed while a job, a jog, a seek or a resume reads the e-stop and checks its moves: none of it is sent
      if (this.stacking) { this.stopEarly = true; if (this.state.running && !this.homing) this.halted = 'stop'; }
    }

    answer(v) { if (v === 1) this.resume(); else this.stop(); }
  }

  M.DirectMachine = DirectMachine;
})(window);
