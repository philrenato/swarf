/**
 * swarf run — the machine behind Run mode.
 *
 * Two back ends with one interface:
 *   SimMachine     — a ShopBot in the page; moves at the program's speeds
 *   DirectMachine  — the real box over USB (swarf-shopbot-direct.js); swarf
 *                    is the whole controller, no ShopBot software
 *
 * Interface (both):
 *   state            { kind, connected, pos:{x,y,z}, running, paused, preview,
 *                      moving, spindle, line, dialog, note }
 *   on(fn)           fn(state) on every change
 *   jog(axis, dist)  relative jog at jog speed;  jogHold(axis, dir) / jogRelease()
 *   goTo({x,y,z})    absolute jog, axes left out stay put
 *   zero(axes)       'xy' | 'z' | 'xyz' — current location becomes 0
 *   home()           ShopBot C3
 *   run(prog)        prog = { sbp, moves, name, preview }
 *   pause() resume() stop()
 *
 * Positions are ShopBot locations (work coordinates), mm.
 */
(function (root) {
  'use strict';
  // the deploy stamps every machine-control file; connect refuses a page that mixes two builds
  (typeof window !== 'undefined' ? window : globalThis).SWARF_BUILDS = Object.assign((typeof window !== 'undefined' ? window : globalThis).SWARF_BUILDS || {}, { 'swarf-run-machine.js': '__SWARF_BUILD__' });

  // Table travel of the shop machine (mm).
  const LIMITS = { x: [-12.7, 2451.1], y: [-12.7, 1231.9], z: [-50.8, 203.2] };

  class Base {
    constructor() {
      this.subs = new Set();
      this.state = {
        kind: 'sim', connected: false, pos: { x: 0, y: 0, z: 25.4 },
        running: false, paused: false, preview: false, moving: false,
        spindle: false, line: 0, dialog: null, note: '', limits: LIMITS
      };
    }
    on(fn) { this.subs.add(fn); fn(this.state); return () => this.subs.delete(fn); }
    set(patch) {
      Object.assign(this.state, patch);
      for (const fn of this.subs) fn(this.state);
    }
    clamp(axis, v) {
      const [lo, hi] = LIMITS[axis];
      return Math.min(hi, Math.max(lo, v));
    }
  }
  // A target `to` kept inside [lo, hi] for a move starting at `from`: a start already outside may
  // come back in but never goes further out, and the clamp never turns a move around.
  // a raise during a pause: an inch and a half up, never above 2.5 in over the work zero
  const RAISE = 38.1, RAISE_TOP = 63.5;
  function keep([lo, hi], from, to) { return Math.min(Math.max(hi, from), Math.max(Math.min(lo, from), to)); }

  // ---------------------------------------------------------------- sim
  class SimMachine extends Base {
    constructor() {
      super();
      this.state.connected = true;
      this.state.note = 'simulator';
      // mm/s, ShopBot [VS] jog defaults on the shop machine. cfg.jog as on the real
      // driver, so CONTROL's speed row (setJogSpeed) reaches the simulator too: the
      // simulator would otherwise jog at 6000 mm/min whatever the row said
      this.cfg = { jog: { xy: 100, z: 100 } };
      this.zeroOffset = { x: 0, y: 0, z: 0 };
      this.raf = 0;
      this.queue = [];
      // the Z plate, simulated: a board whose top is at work Z boardZ, and a plate on it
      this.boardZ = 0;
      this.plateCfg = { thickness: 3.0734, fast: 12.7, slow: 6.35, lift: 25.4, travel: 60, confirmed: true, sim: true };
      try { const t = parseFloat(localStorage.getItem('swarf-plate-thickness')); if (t > 0) this.plateCfg.thickness = t; } catch (e) { /* private window */ }
      this.homing = false;
    }

    setPlateThickness(t) {
      if (!(t > 0 && t < 50)) return false;
      this.plateCfg.thickness = t;
      try { localStorage.setItem('swarf-plate-thickness', String(t)); } catch (e) { /* private window */ }
      this.set({ plateCfg: { ...this.plateCfg } });
      return true;
    }
    // search down, as on the real driver (else the plate card would refuse every value in the simulator)
    setPlateTravel(t) {
      if (!(t >= 10 && t <= 150)) return false;
      this.plateCfg.travel = t;
      this.set({ plateCfg: { ...this.plateCfg } });
      return true;
    }
    get jogSpeed() { return this.cfg.jog; }
    idle() {
      return new Promise(res => { const un = this.on(st => { if (!this.queue.length && !st.moving) { setTimeout(() => un(), 0); res(); } }); });
    }
    // ShopBot C2 on the simulator: down to the plate fast, Z = plate thickness there,
    // lift, down again slowly, Z again, lift. Too far above the plate (more than its
    // travel) and it goes the whole travel and fails, as the machine would.
    async zZero() {
      if (this.busy() || this.homing) return false;
      const P = this.plateCfg, plateTop = () => this.boardZ + P.thickness;   // in work Z, which each touch re-zeroes
      if (this.state.pos.z <= plateTop() + 0.01) { this.set({ note: 'the plate already reads contact: lift the bit off the plate, then zero again' }); return false; }
      this.homing = true; this.homeAbort = false;
      this.set({ moving: true, note: 'zeroing Z on the plate' });
      let ok = true;
      for (const speed of [P.fast, P.slow]) {
        const top = plateTop(), far = this.state.pos.z - top > P.travel;
        this.moveTo({ ...this.state.pos, z: far ? this.state.pos.z - P.travel : top }, speed);
        await this.idle();
        if (this.homeAbort) { ok = false; break; }
        if (far) { ok = false; this.set({ note: `Z zero failed: no Z plate contact within ${root.SwarfLength ? root.SwarfLength.prose(P.travel) : P.travel + ' mm'}` }); break; }
        // contact: this height is the plate's thickness above the board
        const shift = this.state.pos.z - P.thickness;
        this.boardZ -= shift;
        this.set({ pos: { ...this.state.pos, z: P.thickness } });
        this.moveTo({ ...this.state.pos, z: P.lift }, this.jogSpeed.z);
        await this.idle();
        if (this.homeAbort) { ok = false; break; }
      }
      this.homing = false;
      if (ok) this.set({ moving: false, note: 'Z zeroed on the plate: put the plate away' });
      else if (this.homeAbort) this.set({ moving: false, note: 'Z zero stopped' });
      return ok;
    }

    // A straight move from the current position, at speed mm/s.
    moveTo(p, speed, line) {
      this.queue.push({ x: p.x, y: p.y, z: p.z, speed, line });
      if (!this.raf) this.tick(performance.now());
    }

    tick(t0) {
      let last = t0;
      const step = (t) => {
        const dt = Math.min(0.1, (t - last) / 1000);
        last = t;
        if (this.state.paused && !(this.queue[0] && this.queue[0].park)) { this.raf = requestAnimationFrame(step); return; }
        // the simulated speed speeds up the program only: a jog, the z plate or a raise moves at the
        // machine's own speed, so a held jog stops where you let go (at 10x it ran 10 times as far, 12-09)
        let budget = dt;
        const pos = { ...this.state.pos };
        let line = this.state.line;
        while (budget > 0 && this.queue.length) {
          const q = this.queue[0];
          // paused: only a raise (or its way back) moves, and the job waits behind it
          if (this.state.paused && !q.park) break;
          const d = Math.hypot(q.x - pos.x, q.y - pos.y, q.z - pos.z);
          const prog = this.state.running && !q.park;
          const ov = prog ? (this.state.override || 100) / 100 * (this.timeScale || 1) : 1;   // the feed override and the simulated speed scale the program, never a jog
          const can = q.speed * ov * budget;
          if (can >= d) {
            pos.x = q.x; pos.y = q.y; pos.z = q.z;
            budget -= d / (q.speed * ov);
            line = q.line || line;
            this.queue.shift();
          } else {
            const f = can / d;
            pos.x += (q.x - pos.x) * f; pos.y += (q.y - pos.y) * f; pos.z += (q.z - pos.z) * f;
            line = q.line || line;
            budget = 0;
          }
        }
        const done = !this.queue.length;
        this.set({ pos, line, moving: !done });
        if (done) {
          this.raf = 0;
          const h = !this.stopped && this.planHold;
          this.planHold = null;
          if (this.state.running && h) this.set({ running: false, spindle: false, stopHit: true, toolChange: h.hold === 'tool-change', resumeLine: h.line + 1,
            note: h.hold === 'tool-change' ? `tool change at line ${h.line}: change the bit, zero Z, then cut from line ${h.line + 1}` : `the file pauses at line ${h.line}: cut from line ${h.line + 1} to go on` });
          else if (this.state.running) this.set({ running: false, spindle: false, note: this.stopped ? 'stopped' : 'program finished' });
          this.stopped = false;
          return;
        }
        this.raf = requestAnimationFrame(step);
      };
      this.raf = requestAnimationFrame(step);
    }

    busy() { return this.state.running || this.queue.length > 0; }

    // LIMITS are machine travel: a work position is held to them through the work offset
    clamp(axis, v, from = this.target()[axis]) {
      const o = (this.wOff || { x: 0, y: 0, z: 0 })[axis];
      return keep(LIMITS[axis], from + o, v + o) - o;
    }
    jog(axis, dist) {
      if (this.state.running) return;
      const p = { ...this.target() };
      p[axis] = this.clamp(axis, p[axis] + dist, p[axis]);
      this.moveTo(p, axis === 'z' ? this.jogSpeed.z : this.jogSpeed.xy);
    }
    target() { const q = this.queue[this.queue.length - 1]; return q ? { x: q.x, y: q.y, z: q.z } : this.state.pos; }
    jogHold(axis, dir) {
      if (this.state.running) return;
      this.queue = [];
      const p = { ...this.state.pos };
      p[axis] = this.clamp(axis, p[axis] + dir * 1e6, p[axis]);
      this.moveTo(p, axis === 'z' ? this.jogSpeed.z : this.jogSpeed.xy);
    }
    jogRelease() { this.leasing = null; if (!this.state.running) this.queue = []; }
    // A bank jog (the Swarf Dial): toward work position endWork on one axis at mmPerS and no further. Running on the
    // same axis and direction, only the end moves on (a nearer end is ignored). The sim has no ramp: it stops at the end.
    jogLease(axis, dir, mmPerS, endWork) {
      if (this.state.running) return false;
      dir = dir < 0 ? -1 : 1;
      const L = this.leaseActive() ? this.leasing : null;
      if (L && (L.axis !== axis || L.dir !== dir)) return false;
      const end = this.clamp(axis, endWork, this.state.pos[axis]);
      if (L) {
        if ((end - L.end) * dir > 0) { L.end = end; this.queue[this.queue.length - 1][axis] = end; }
        return true;
      }
      if (this.busy()) return false;
      if ((end - this.state.pos[axis]) * dir <= 0) return false;
      this.leasing = { axis, dir, end };
      const p = { ...this.state.pos }; p[axis] = end;
      this.moveTo(p, mmPerS);
      return true;
    }
    leaseActive() { return !!(this.leasing && this.queue.length); }
    goTo(t) {
      if (this.state.running) return;
      const p = { ...this.target() };
      if (t.z !== undefined && t.z > p.z) { p.z = t.z; this.moveTo({ ...p }, this.jogSpeed.z); }
      if (t.x !== undefined) p.x = this.clamp('x', t.x, p.x);
      if (t.y !== undefined) p.y = this.clamp('y', t.y, p.y);
      this.moveTo({ ...p }, this.jogSpeed.xy);
      if (t.z !== undefined && t.z < p.z) { p.z = t.z; this.moveTo({ ...p }, this.jogSpeed.z); }
    }
    // the machine's own position (the real box's step count, in mm): work position + this offset
    mabs() { const o = this.wOff || (this.wOff = { x: 0, y: 0, z: 0 }), p = this.state.pos; return { x: p.x + o.x, y: p.y + o.y, z: p.z + o.z }; }
    // true when set; false while moving (nothing changes, and the caller must not mark the axis zeroed)
    zero(axes) {
      if (this.busy()) { this.set({ note: 'not now: the machine is still moving. Wait until it stops' }); return false; }
      this.dropHeld();
      const pos = { ...this.state.pos };
      if (axes.includes('z')) this.boardZ -= pos.z;          // the board stays where it is; its Z number moves
      this.mabs();
      for (const a of axes) { this.wOff[a] += pos[a]; pos[a] = 0; }
      this.set({ pos, note: `zeroed ${axes.toUpperCase()}` });
      return true;
    }
    // type a position: here becomes v on that axis (the real driver's VA)
    setWork(axis, v) {
      if (!isFinite(v)) return false;
      if (this.busy()) { this.set({ note: 'not now: the machine is still moving. Wait until it stops' }); return false; }
      this.dropHeld();
      const pos = { ...this.state.pos };
      if (axis === 'z') this.boardZ += v - pos.z;
      this.mabs(); this.wOff[axis] += pos[axis] - v;
      pos[axis] = v;
      this.set({ pos, note: `${axis.toUpperCase()} set to ${v}` });
      return true;
    }
    home() {
      if (this.busy()) return;
      // homing seeks the proximity switches at the -X/-Y corner
      this.goTo({ z: this.state.pos.z });
      this.moveTo({ x: 0, y: 0, z: this.state.pos.z }, this.jogSpeed.xy);
      this.set({ note: 'homing' });
    }
    // the simulator plays the same job plan the ShopBot runs (swarf-run-plan.js): its entry, its
    // moves, its hold at a tool change
    plan(prog) {
      return root.SwarfRunPlan.build(prog, { pos: this.state.pos, live: (prog.cut || prog.spindle !== false) && !prog.preview,
        cfg: { safeZ: 25.4, rapid: { xy: this.jogSpeed.xy, z: this.jogSpeed.z }, move: { xy: 76.2, z: 25.4 }, jog: { z: this.jogSpeed.z }, spinUp: 0, changeZ: 50 } });
    }
    run(progOrPlan) {
      if (this.busy()) return;
      // the simulator holds itself to the ShopBot's rule: only a checked, confirmed, unchanged plan
      const plan = progOrPlan;
      if (!plan || !plan.steps) { this.set({ note: 'not run: swarf runs only a plan it has checked and you have confirmed' }); return; }
      if (!root.SwarfRunPlan.verify(plan)) { this.set({ note: 'not run: this plan changed after it was made' }); return; }
      if (!plan.armed) { this.set({ note: 'not run: this plan was not confirmed' }); return; }
      if (plan.problems.length) { this.set({ note: `${plan.problems[0]}: not run` }); return; }
      // as the ShopBot refuses it (never a plan run from wherever the bit has gone)
      const p = this.state.pos;
      if (plan.from && Math.hypot(p.x - plan.from.x, p.y - plan.from.y, p.z - plan.from.z) > 0.05) { this.set({ note: 'not run: the bit has moved since this plan was made' }); return; }
      this.dropHeld();
      this.queue = [];
      this.planHold = plan.hold;
      this.set({ running: true, paused: false, preview: false, spindle: plan.live, line: 0, toolChange: false, resumeLine: 0, note: 'running', override: 100 });   // a dial's feed from the last run never carries over
      for (const st of plan.steps) if (st.move) this.moveTo(st.move, st.feed || 50, st.line);
    }
    // the feed override, as on the real drivers: 50 to 150 % in 5 % steps
    setOverride(pct) {
      if (!Number.isFinite(+pct)) return this.state.override || 100;
      const v = Math.max(50, Math.min(150, Math.round(pct / 5) * 5));
      this.set({ override: v });
      return v;
    }
    pause() { if (this.state.running) this.set({ paused: true, note: 'paused' }); }
    // the simulator keeps its queue through a pause: nothing to plan again
    resumePlan() { return null; }
    // the ShopBot's raise, simulated: up while paused, and resume comes back down to where it stopped first
    raise(mm = RAISE) {
      if (!this.state.paused || this.parkAt || this.state.raised || !this.queue.length) return Promise.resolve(false);
      const at = { ...this.state.pos }, top = Math.min(at.z + mm, Math.max(RAISE_TOP, at.z));
      if (!(top > at.z + 0.5)) { this.set({ note: 'not raised: the bit is already as high as a raise goes' }); return Promise.resolve(false); }
      this.parkAt = at;
      this.queue.unshift({ x: at.x, y: at.y, z: top, speed: this.jogSpeed.z, line: this.state.line, park: true });
      this.set({ raising: true, note: 'raising the bit' });
      if (!this.raf) this.tick(performance.now());
      return new Promise(res => {
        let fired = false;
        const un = this.on(st => {
          if (fired || (this.queue[0] && this.queue[0].park)) return;
          fired = true;
          setTimeout(() => { un(); if (this.parkAt) this.set({ raising: false, raised: st.pos.z - at.z, note: 'paused, the bit raised' }); res(!!this.parkAt); }, 0);
        });
      });
    }
    dropHeld() { if (this.held) { this.held = null; this.set({ held: null }); } }
    resume() {
      // a stopped job: up, over and down to where it stopped (the bit may have been jogged), then the rest
      if (!this.state.paused && this.held && !this.state.running) {
        if (this.busy()) return;
        const h = this.held, p = this.state.pos, hi = Math.max(p.z, h.at.z, 25.4);
        this.held = null;
        this.queue = [];
        this.stopped = false;
        this.planHold = h.planHold;
        this.set({ running: true, paused: false, held: null, spindle: h.spindle, toolChange: false, resumeLine: 0, note: 'running' });
        this.moveTo({ ...p, z: hi }, this.jogSpeed.z, h.line);
        this.moveTo({ ...h.at, z: hi }, this.jogSpeed.xy, h.line);
        this.moveTo(h.at, 10, h.line);
        for (const q of h.queue) this.moveTo(q, q.speed, q.line);
        return;
      }
      if (!this.state.paused || this.state.raising) return;
      if (this.parkAt) { const a = this.parkAt; this.parkAt = null; this.queue.unshift({ x: a.x, y: a.y, z: a.z, speed: 25.4, line: this.state.line, park: true }); }
      this.set({ paused: false, raised: 0, note: 'running' });
    }
    stop() {
      if (this.homing) this.homeAbort = true;
      // a job stopped partway is kept to resume, as on the ShopBot (the raise's way back is not the job)
      const rest = this.state.running ? this.queue.filter(q => !q.park) : [];
      if (rest.length) {
        this.held = { queue: rest.map(q => ({ ...q })), at: { ...(this.parkAt || this.state.pos) }, line: rest[0].line || this.state.line, spindle: this.state.spindle, planHold: this.planHold };
        this.set({ held: { line: this.held.line } });
      }
      this.parkAt = null;
      if (this.state.raised || this.state.raising) this.set({ raised: 0, raising: false });
      this.queue = [];
      this.stopped = true;
      this.set({ paused: false, running: false, spindle: false, moving: false, note: 'stopped' });
    }
    answer() { this.set({ dialog: null }); }
  }

  root.SwarfRunMachine = { Base, SimMachine, LIMITS, keep, RAISE, RAISE_TOP };
})(window);
