/**
 * swarf shopbot — the control card's wire protocol, and the motion planner
 * that feeds it. Talks to any byte link with write(bytes) / onData (the USB
 * link in swarf-shopbot-usb.js, or a stub card in tests).
 *
 * The card (ShopBot V20x) does not interpret OpenSBP. It plays
 * back time slices: the host decides, tick by tick, which axes step and how
 * long each tick lasts.
 *
 * Commands: 6 bytes, first byte >= 0x80, sent between blocks.
 *   E0 FF FF FF FF FF   status -> 50-byte report
 *   F9 n hi lo FF FF    block payload size (hi:lo), n = card window
 *   90 04 / 90 0C ...   motors on / off
 *   80 len ...          card identity -> len bytes
 * Blocks: `size` payload bytes + 1 byte sum mod 256. The card holds `n`
 * (F9) blocks; past that, a block's ack waits until one has played. The card answers each
 * with a 6-byte ack: [window, blocks, inputs 1-8, inputs 9-12, ticks lo, hi];
 * ticks = ticks run since the previous ack.
 * A reply starting FE/FF asks for the last block again.
 * Items inside the block stream (they may straddle blocks):
 *   0b00aaaaa0          one tick; bit n+1 steps axis n (X Y Z A B)
 *   40 dirs lineHi lineLo periodHi periodLo
 *                       direction bits (1 = count up), the line shown in
 *                       reports, and the tick length for later ticks
 *   6p q                reload = 0xF000 | p<<8 | q  (ticks <= 4096 counts)
 *   70 out hi           outputs 1-8, then 9-12
 *   78                  end of stack -> ack, then the 50-byte report
 * Tick length = (0x10000 - reload) counts of the card's 7.3728 MHz tick clock.
 * Report (50): [0] D4/D5, [1] inputs 1-8, [2] inputs 9-12, [3-4] tick ctr, [5] blocks,
 *   [6] lineLo, [7] lineHi, [8-15] ADC, [16-17] FF FF,
 *   [18-41] six int32 BE axis positions (steps), [42-45] ticks, [46-49] I/O.
 */
(function (root) {
  'use strict';
  // the deploy stamps every machine-control file; connect refuses a page that mixes two builds
  (typeof window !== 'undefined' ? window : globalThis).SWARF_BUILDS = Object.assign((typeof window !== 'undefined' ? window : globalThis).SWARF_BUILDS || {}, { 'swarf-shopbot-card.js': '__SWARF_BUILD__' });

  // ticks per second, measured on the real box (every job ran 1.2037x a 73.5 MHz plan).
  const TICK_HZ = 88473600 / 12;
  const AXES = ['x', 'y', 'z', 'a', 'b'];
  const END = 0x78;

  // ------------------------------------------------------------------ card
  class ShopBotCard {
    constructor(link, { size = 149, window = 1, timeoutMs = 5000 } = {}) {
      this.link = link;
      this.size = size;
      this.window = window;
      this.timeoutMs = timeoutMs;
      this.rx = [];
      this.want = null;           // { n, resolve, reject, timer }
      this.streaming = false;
      this.queue = Promise.resolve();
      link.onData = b => { for (const x of b) this.rx.push(x); this.drain(); };
    }

    drain() {
      const w = this.want;
      if (!w || this.rx.length < w.n) return;
      const out = Uint8Array.from(this.rx.splice(0, w.n));
      clearTimeout(w.timer);
      this.want = null;
      w.resolve(out);
    }

    expect(n) {
      if (this.want) return Promise.reject(new Error('card: a reply is already pending'));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.want = null;
          reject(new Error(`card: no reply (${this.rx.length} of ${n} bytes)`));
        }, this.timeoutMs);
        this.want = { n, resolve, reject, timer };
        this.drain();
      });
    }

    // A write that threw (the box unplugged) takes its reply with it: a wait left
    // pending would make the next command say "a reply is already pending" and not the real cause.
    // Only the wait this write made is dropped.
    async send(bytes, p, w) {
      try { await this.link.write(bytes); } catch (e) {
        if (p) p.catch(() => {});
        if (w && this.want === w) { clearTimeout(w.timer); this.want = null; w.reject(e); }
        throw e;
      }
    }

    // Commands queue: each waits for the one before to be answered.
    cmd(bytes, reply = 50) {
      const go = async () => {
        if (this.streaming) throw new Error('card: busy moving');
        const was = this.want, p = reply ? this.expect(reply) : null;
        await this.send(Uint8Array.from(bytes), p, this.want !== was ? this.want : null);
        return p ? p : new Uint8Array(0);
      };
      const r = this.queue.then(go, go);
      this.queue = r.catch(() => {});
      return r;
    }

    async status() { return parseReport(await this.cmd([0xE0, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF])); }
    async identity(n = 20) { return this.cmd([0x80, n, 0xFF, 0xFF, 0xFF, 0xFF], n); }
    async motors(on) { return parseReport(await this.cmd([0x90, on ? 0x04 : 0x0C, 0xFF, 0xFF, 0xFF, 0xFF])); }
    async setBlocks(window = 3, size = this.size) {
      this.size = size;
      return parseReport(await this.cmd([0xF9, window, (this.size >> 8) & 0xFF, this.size & 0xFF, 0xFF, 0xFF]));
    }

    block(payload) {
      const b = new Uint8Array(this.size + 1);
      b.set(payload);
      let s = 0;
      for (let i = 0; i < this.size; i++) s += b[i];
      b[this.size] = s & 0xFF;
      return b;
    }

    /**
     * Send an item stream as one stack. `items` yields bytes (any iterable,
     * read lazily, so a planner can react to stop/pause between blocks) and
     * should end with END; one is added if missing. Resolves with the end
     * report. onAck(ack, blockIndex) after every block.
     */
    // No item straddles two blocks (a USB drop after half an item leaves the card waiting for
    // the rest, and it answers nothing until switched off). An item that does not fit is put off to
    // the next block; the gap is filled with items that restate what the card already has (its
    // direction, line and tick length; its tick length; its outputs), and where no such fill fits,
    // the block's last ticks move to the next block, which leaves the motion as it was.
    async run(items, { onAck } = {}) {
      if (this.streaming) throw new Error('card: busy moving');
      this.streaming = true;
      await this.queue;
      const it = items[Symbol.iterator]();
      // outputs only once the stream itself has set them: a stale guess would switch the router
      const S = { dirs: null, lnHi: 0, lnLo: 0, reload: null, outs: null };
      const next = () => {
        const r = it.next();
        if (r.done) return null;
        const item = [r.value];
        for (let n = itemData(r.value); n > 0; n--) { const q = it.next(); if (q.done) break; item.push(q.value); }
        return item;
      };
      const track = item => {
        const b = item[0];
        if (b === 0x40) { S.dirs = item[1]; S.lnHi = item[2]; S.lnLo = item[3]; S.reload = item[4] << 8 | item[5]; }
        else if ((b & 0xF0) === 0x60) S.reload = 0xF000 | (b & 0x0F) << 8 | item[1];
        else if (b >= 0x70 && b < 0x74) S.outs = [item[1], item[2]];
      };
      // r bytes of items that change nothing, or null
      const fill = r => {
        const pieces = [];
        if (S.dirs !== null && S.reload !== null) pieces.push([0x40, S.dirs, S.lnHi, S.lnLo, S.reload >> 8, S.reload & 0xFF]);
        if (S.reload !== null && S.reload >= 0xF000) pieces.push([0x60 | ((S.reload >> 8) & 0x0F), S.reload & 0xFF]);
        if (S.outs) pieces.push([0x70, S.outs[0], S.outs[1]]);
        const best = [[]];
        for (let n = 1; n <= r; n++) {
          best[n] = null;
          for (const p of pieces) if (p.length <= n && best[n - p.length]) { best[n] = best[n - p.length].concat(p); break; }
        }
        return best[r];
      };
      let ended = false, k = 0, held = [];    // held: items put off to the next block, in order
      try {
        while (!ended) {
          const pay = [], placed = [];          // placed: { item, before } for each item in pay
          for (;;) {
            const item = held.length ? held.shift() : next();
            if (!item) { if (pay.length < this.size) { pay.push(END); ended = true; } else held.push([END]); break; }
            if (pay.length + item.length <= this.size) {
              placed.push({ item, before: { ...S } });
              pay.push(...item); track(item);
              if (item[0] === END && item.length === 1) { ended = true; break; }
              if (pay.length === this.size) break;
              continue;
            }
            // it does not fit: fill the gap; where no fill fits, move the last items on to the next
            // block too (the state they set rolls back with them)
            held.unshift(item);
            let f = fill(this.size - pay.length);
            while (!f && placed.length) {
              const last = placed.pop();
              pay.length -= last.item.length;
              Object.assign(S, last.before);
              held.unshift(last.item);
              f = fill(this.size - pay.length);
            }
            if (f) pay.push(...f);
            else {
              // never expected (an empty block with no state to restate): send as it comes, as before
              const it0 = held.shift(); const rest = this.size - pay.length;
              pay.push(...it0.slice(0, rest)); track(it0);
              if (it0.length > rest) held.unshift(it0.slice(rest));
            }
            break;
          }
          const blk = this.block(pay);
          for (let tries = 0; ; tries++) {
            const was = this.want, wait = this.expect(6);
            await this.send(blk, wait, this.want !== was ? this.want : null);
            const ack = await wait;
            // A report (D4/D5) where an ack belongs. After the END block it is
            // the normal end: with the card's window full the ack waits for a
            // block to drain, and END stops the stack first.
            // Anywhere else the card ended the stack itself.
            if (ack[0] === 0xD4 || ack[0] === 0xD5) {
              const rest = await this.expect(44);
              const r = new Uint8Array(50); r.set(ack); r.set(rest, 6);
              if (ended) return parseReport(r);
              const err = new Error('card: the move ended early (the card ran out of data)');
              err.report = parseReport(r);
              throw err;
            }
            if (ack[0] < 0xFE) { if (onAck) onAck(parseAck(ack), k); break; }
            if (tries >= 3) throw new Error('card: block refused 4 times');
          }
          k++;
        }
        return parseReport(await this.expect(50));
      } finally {
        this.streaming = false;
      }
    }
  }

  // Data bytes that follow an item byte; END (0x78) only ends a stack where an item starts.
  function itemData(b) {
    if (!(b & 0x40)) return (b & 1) ? 1 : 0;       // tick; bit 0 = an extra sub-tick byte
    if (b < 0x60) return 5;
    if (b < 0x70) return 1;
    if (b < 0x74) return 2;
    if (b < 0x78) return 1;
    if (b & 2) return 1;
    return 0;
  }

  function i32(b, o) { return (b[o] << 24 | b[o + 1] << 16 | b[o + 2] << 8 | b[o + 3]) | 0; }

  function parseReport(b) {
    const pos = {};
    AXES.forEach((a, i) => { pos[a] = i32(b, 18 + 4 * i); });
    return {
      raw: b, flag: b[0], inputs: b[1], inputs2: b[2], blocks: b[5],
      line: b[6] | b[7] << 8, adc: [0, 1, 2, 3].map(i => b[8 + 2 * i] << 8 | b[9 + 2 * i]),
      steps: pos, ticks: i32(b, 42) >>> 0, io: i32(b, 46) >>> 0
    };
  }

  function parseAck(b) {
    return { raw: b, window: b[0], blocks: b[1], inputs: b[2], inputs2: b[3], ticks: b[4] | b[5] << 8 };
  }

  // ------------------------------------------------------------------ planner
  /**
   * Turns straight moves into card items, with ShopBot-style ramps: speed
   * rises with distance, v = v0 + k*s (VR "ramp rate": 2 in/s gained per
   * `rate` of travel), from the ramp speed v0 up to the move's feed.
   * Corners slow toward v0 by angle; a straight continuation keeps speed.
   * A move from rest starts, and a move to rest ends, at the start speed (lower than v0: a jump
   * straight to v0 knocks the gantry, which then rings). A stop (pause, stop, e-stop, a seek's
   * contact) still ends at v0, at once.
   *
   *   const p = new Planner(machine)
   *   p.items(moves, startSteps)   -> iterator of item bytes
   *   p.stop()                     -> ramp down at the next tick it plans
   *   p.lease = {axis, dir, end}   -> a bank jog (Swarf Dial): the move may go only to `end` (steps), ramping down to it
   * machine: { unit: {x,y,z} steps/mm, rampSpeed mm/s, startSpeed mm/s (default rampSpeed), rampRate mm,
   *            maxTickHz, minTickHz, invert: direction bits to flip (X 1, Y 2, Z 4) }
   */
  class Planner {
    constructor(m) {
      this.m = Object.assign({ rampSpeed: 10.16, rampRate: 5.08, maxTickHz: 25000, minTickHz: 20, invert: 0 }, m);
      if (!(this.m.startSpeed > 0)) this.m.startSpeed = this.m.rampSpeed;
      // How fast speed rises with distance, measured from ShopBot 3 on the shop's machine (its
      // keypad jog reaches 38 mm/s in about 0.4 s, 3 mm/s per mm with this Ramp Rate of 5.08).
      // The manual's 2 units per Ramp Rate give 0.39 in this metric setup, which crawls through
      // the motors' rough band (below ~25 mm/s); 10 shook the gantry. A stop (pause, stop, e-stop)
      // keeps the quick ramp-down, about 6 mm from 100 mm/s.
      this.k = 15.24 / this.m.rampRate;            // (mm/s) per mm: ramps up and down in a move
      this.kStop = 50.8 / this.m.rampRate;         // (mm/s) per mm: a stop
      this.override = 1;                            // the feed override on cuts (1 = 100 %)
      this.rate = 1;                                // an air cut's speed (moves marked rehearse; nothing is cutting)
      this.halt = null;                             // 'stop' | null
      // a bank jog's lease (the Swarf Dial): { axis, dir, end (steps) }. The move it rides on is long; the lease is how far
      // it may go. Null for every other move. The end can be moved further along dir while the stream is read.
      this.lease = null;
      this.at = null;                               // { steps, line, v } as planned so far
    }

    stop() { this.halt = 'stop'; }

    toSteps(p) {
      const u = this.m.unit, s = {};
      for (const a of ['x', 'y', 'z']) s[a] = Math.round(p[a] * u[a]);
      return s;
    }

    // Junction speed limits between consecutive moves, then forward/backward
    // passes so no move needs more than k per mm of change.
    // An air cut's rate is planned in, not multiplied on later (the air cut's accelerator slider):
    // at 400 % the junction speeds would be 400 % too, and a square corner would take 40 mm/s.
    // vIn: the speed the run starts at, when the rate changed partway through.
    profile(moves, from, vIn0) {
      const v0 = this.m.rampSpeed, vs = Math.min(this.m.startSpeed, v0), k = this.k;
      const feedOf = mv => {
        if (!mv.rehearse || !mv.feed) return mv.feed || v0;
        const want = mv.feed * this.rate, f = Math.max(Math.min(want, mv.vmax ?? Infinity, this.m.maxFeed || Infinity), Math.min(mv.vmin ?? 0, mv.feed));
        if (f !== want) this.limited = true;
        return f;
      };
      const segs = [];
      let prev = from;
      for (const mv of moves) {
        const d = { x: mv.x - prev.x, y: mv.y - prev.y, z: mv.z - prev.z };
        const len = Math.hypot(d.x, d.y, d.z);
        if (len < 1e-9) { prev = mv; continue; }
        segs.push({ mv, from: prev, len, dir: { x: d.x / len, y: d.y / len, z: d.z / len }, feed: feedOf(mv) });   // below the start speed a move runs at its own feed, unramped
        prev = mv;
      }
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i], n = segs[i + 1];
        if (!n) { s.vEnd = vs; continue; }
        // the speed through a bend, by its angle: full through a gentle one (under 3°), down to the ramp
        // speed at a right angle or sharper, in a straight line between. 65 % of the feed at any
        // bend past 2.6° would run a curve or a texture's raster drawn in short segments at two speeds,
        // vertex by vertex, and shake it; air cut and cut are tuned as smooth
        // as the jogs
        const cos = Math.max(-1, Math.min(1, s.dir.x * n.dir.x + s.dir.y * n.dir.y + s.dir.z * n.dir.z));
        const deg = Math.acos(cos) * 180 / Math.PI;
        const f = deg <= 3 ? 1 : deg >= 90 ? 0 : 1 - (deg - 3) / 87;
        s.vEnd = Math.max(v0, Math.min(s.feed, n.feed) * f);
      }
      let vIn = vIn0 ?? vs;
      for (const s of segs) { s.vStart = Math.min(vIn, s.feed); s.vEnd = Math.min(s.vEnd, s.vStart + k * s.len); vIn = s.vEnd; }
      for (let i = segs.length - 1; i >= 0; i--) {
        const s = segs[i];
        const next = i + 1 < segs.length ? segs[i + 1].vStart : vs;
        s.vEnd = Math.min(s.vEnd, next);
        s.vStart = Math.min(s.vStart, s.vEnd + k * s.len);
      }
      return segs;
    }

    reloadFor(stepHz) {
      const hz = Math.min(this.m.maxTickHz, Math.max(this.m.minTickHz, stepHz));
      const counts = Math.max(1, Math.min(0xFFFF, Math.round(TICK_HZ / hz)));
      return 0x10000 - counts;
    }

    /**
     * Item bytes for `ops` from `start` (mm). An op is a move {x,y,z mm, feed
     * mm/s, line}, an output change {out: 12-bit word, line}, or a dwell
     * {dwell: seconds, line}. Motion comes to the start speed at every
     * non-move op.
     */
    // The reset happens when items() is called, not when the stream is first read:
    // card.run() waits for a pending poll before reading, and a stop pressed in that
    // gap must survive (cleared, a stop or a jog release would be lost).
    items(ops, start) {
      this.halt = null;
      this.vHalt = null;
      this.vLast = null;
      this.st = { cur: this.toSteps(start), dirs: -1, line: -1, reload: -1 };
      return this.stream(ops, start);
    }

    *stream(ops, start) {
      let run = [], from = start;
      for (const op of ops) {
        // a cue rides on the op: it sounds as the stream reaches it, just before that op is sent
        if (op.cue) { try { op.cue(); } catch (e) { /* a sound never stops a stream */ } }
        if (op.out === undefined && op.dwell === undefined) { run.push(op); continue; }
        if (run.length) { if (yield* this.moveRun(run, from)) return; from = run[run.length - 1]; run = []; }
        // halted at a switch or a dwell: the job picks up from this op, which was never sent
        if (this.halt) { this.at = { steps: this.st.cur, line: op.line, op }; yield END; return; }
        if (op.out !== undefined) { yield 0x70; yield op.out & 0xFF; yield (op.out >> 8) & 0x0F; }
        else yield* this.dwell(op.dwell, op.line);
      }
      if (run.length && (yield* this.moveRun(run, from))) return;
      this.at = { steps: this.st.cur, line: this.st.line };
      yield END;
    }

    // Empty ticks at the longest tick (65535 counts, 10.7 ms).
    *dwell(seconds, ln) {
      const st = this.st;
      const n = Math.ceil(Math.max(0, seconds) * TICK_HZ / 0xFFFF);
      if (!n) return;
      st.reload = 1; st.line = (ln || 0) & 0xFFFF;
      yield 0x40; yield Math.max(0, st.dirs) ^ this.m.invert; yield st.line >> 8; yield st.line & 0xFF; yield 0x00; yield 0x01;
      for (let i = 0; i < n && !this.halt; i++) yield 0x00;
    }

    // One run of moves with a shared ramp profile. Returns true when a stop
    // ended the stack.
    *moveRun(moves, start) {
      const u = this.m.unit, v0 = this.m.rampSpeed, vs = Math.min(this.m.startSpeed, v0), k = this.k;
      const st = this.st;
      let cur = st.cur;
      let dirs = st.dirs, line = st.line, reload = st.reload;
      let todo = moves, from = start, vIn;
      // once, unless an air cut's rate changes: then the rest is planned again from here
      replan: for (;;) {
      const rate = this.rate;
      const segs = this.profile(todo, from, vIn);
      for (const s of segs) {
        // the plan step being streamed: the page's time left reads it (the card says no line of its own)
        if (s.mv.si !== undefined) st.si = s.mv.si;
        const tgt = this.toSteps(s.mv);
        const d = { x: tgt.x - cur.x, y: tgt.y - cur.y, z: tgt.z - cur.z };
        const n = Math.max(Math.abs(d.x), Math.abs(d.y), Math.abs(d.z));
        if (!n) continue;
        const nd = (d.x >= 0 ? 1 : 0) | (d.y >= 0 ? 2 : 0) | (d.z >= 0 ? 4 : 0);
        const mmPerTick = s.len / n;
        const err = { x: n >> 1, y: n >> 1, z: n >> 1 };
        const ad = { x: Math.abs(d.x), y: Math.abs(d.y), z: Math.abs(d.z) };
        const ln = (s.mv.line || 0) & 0xFFFF;
        for (let i = 0; i < n; i++) {
          if (s.mv.rehearse && this.rate !== rate && !this.halt) {
            todo = todo.slice(todo.indexOf(s.mv));
            from = { x: cur.x / u.x, y: cur.y / u.y, z: cur.z / u.z };
            vIn = this.vLast ?? v0;
            continue replan;
          }
          const sDone = i * mmPerTick;
          let v = Math.min(s.feed, s.vStart + k * sDone, s.vEnd + k * (s.len - sDone));
          // a rate brought down comes down along the ramp, not at once (76 mm/s to 20 in one tick)
          if (s.mv.rehearse && this.vLast != null) v = Math.max(v, Math.min(this.vLast - k * mmPerTick, s.vEnd + k * (s.len - sDone)));
          // the feed override scales a cut's speed, never past the machine's top; a raise ramps in
          if (s.mv.cut && this.override !== 1) {
            // the move's own bounds (vmax / vmin, set by the driver from the checked plan): an override
            // never takes a cut past its axis speeds or under the card's slowest step for it
            const want = Math.max(Math.min(s.feed * this.override, s.mv.vmax ?? Infinity), Math.min(s.mv.vmin ?? 0, s.feed));
            if (want !== s.feed * this.override) this.limited = true;
            v = Math.min(want, this.m.maxFeed || Infinity, s.vStart * Math.max(1, this.override) + k * sDone, s.vEnd * Math.max(1, this.override) + k * (s.len - sDone));
            if (this.vLast != null) v = Math.min(v, this.vLast + k * mmPerTick);
          }
          // a lease: speed comes down along the normal ramp to the ramp speed at the lease end, and the stream ends there;
          // an end moved further lets it rise again, no faster than the ramp allows
          const L = this.lease;
          if (L) {
            const rem = (L.end - cur[L.axis]) * L.dir;
            if (rem <= 0) { L.done = true; this.at = { steps: cur, line: ln, op: s.mv }; yield END; return true; }
            v = Math.min(v, v0 + k * rem / u[L.axis]);
            if (this.vLast != null) v = Math.min(v, this.vLast + k * mmPerTick);
          }
          this.vLast = v;
          if (this.halt) {
            // the slow-down carries across segments (restarted at every
            // segment, curves made of short segments would never come down to a stop)
            this.vHalt = Math.max(0, Math.min(this.vHalt === null ? v : this.vHalt, v) - this.kStop * mmPerTick);
            v = this.vHalt;
            // a stop ends at the ramp speed, as quickly as before: a seek must not push on past contact
            if (v <= v0) { this.at = { steps: cur, line: ln, op: s.mv }; yield END; return true; }
          }
          let r = this.reloadFor(v / mmPerTick);
          // ramp in 0.5% steps. (0.1% steps do not cure the buzz: recorded at constant
          // speed, the buzz is the motors' full-step tone, a tenth of the step rate, and
          // finer steps only make more multi-byte items, so an item straddling two blocks likelier)
          if (reload >= 0 && Math.abs(r - reload) <= (0x10000 - reload) * 0.005) r = reload;
          if (nd !== dirs || ln !== line || (r !== reload && r < 0xF000)) {
            dirs = nd; line = st.line = ln; reload = r;
            yield 0x40; yield dirs ^ this.m.invert; yield ln >> 8; yield ln & 0xFF; yield r >> 8; yield r & 0xFF;
          } else if (r !== reload) {
            reload = r;
            yield 0x60 | ((r >> 8) & 0x0F); yield r & 0xFF;
          }
          let bits = 0;
          for (const [a, bit] of [['x', 1], ['y', 2], ['z', 4]]) {
            err[a] += ad[a];
            if (err[a] >= n) { err[a] -= n; bits |= bit; cur[a] += d[a] > 0 ? 1 : -1; }
          }
          yield bits << 1;
        }
        cur = st.cur = tgt;
      }
      break;
      }
      Object.assign(st, { cur, dirs, line, reload });
      return false;
    }
  }

  const api = { ShopBotCard, Planner, parseReport, parseAck, itemData, TICK_HZ, END };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ShopBotCard = api;
})(typeof window !== 'undefined' ? window : globalThis);
