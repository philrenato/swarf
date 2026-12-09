/*
 * swarf start — what an empty bed says: an empty bed
 * with a prompt. No demo cube: when nothing is on the bed, one quiet card in
 * the middle of it offers the three ways to begin, each the same as its step.
 */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const api = () => window.kiri && window.kiri.api;
  let card, closed = false, compact = false;

  function build() {
    card = document.createElement('div');
    card.id = 'swarf-start';
    // the hint goes while its button is pressed (the file picker opens under the mouse, so it would float over the next card)
    const b = (word, title, fn) => { const x = document.createElement('button'); x.textContent = word; x.title = title;
      x.onclick = () => { x.removeAttribute('title'); fn(); }; x.onmouseleave = () => { x.title = title; }; return x; };
    const row = document.createElement('div'); row.className = 'row';
    row.append(
      b('make a shape', 'a circle, rectangle, ring, polygon, star or slot, with a thickness', () => window.__swarfShape ? window.__swarfShape.open() : $('swarf-step-shape') && $('swarf-step-shape').click()),
      b('draw one', 'draw an outline or type words on the bed, seen from above', () => window.__swarfDraw && window.__swarfDraw.open()),
      b('open a file', 'a drawing (SVG, DXF, AI, PDF), a model (STL, OBJ) or a project (.swarf)', () => $('load-file') && $('load-file').click()));
    // the ShopBot works with an empty bed too: jog, zero, a test cut
    const row2 = document.createElement('div'); row2.className = 'row sb';
    row2.append(
      b('control the ShopBot', 'jog, zero and run the machine: no part needed', () => $('swarf-step-run') && $('swarf-step-run').click()),
      b('a test cut', 'learn the machine on a scrap of plywood', () => { const r = $('swarf-step-run'); if (r) r.click(); setTimeout(() => window.__swarfLessons && window.__swarfLessons.choose(), 400); }));
    // it steps aside when asked, and after a delete it is a strip, not a card over the bed
    const x = document.createElement('button'); x.className = 'swarf-start-x'; x.textContent = '×'; x.title = 'hide this until the bed is empty again';
    x.onclick = () => { closed = true; show(); };
    const h = document.createElement('h2'); h.textContent = 'The bed is empty';
    const p = document.createElement('p'); p.textContent = 'Make a shape, draw one, or open a file.';
    const s = document.createElement('small'); s.textContent = 'or drop a file anywhere on the bed';
    const m = document.createElement('small'); m.className = 'bed';
    // the shop poster as a walk-through, offered on the ShopBot (help › ShopBot quick start)
    const q = document.createElement('a'); q.className = 'swarf-start-quick'; q.href = '#'; q.textContent = 'first time on the ShopBot? the quick start';
    q.onclick = e => { e.preventDefault(); window.__swarfTutorial && window.__swarfTutorial.open(0); };
    card.append(x, h, p, row, row2, s, m, q);
    document.body.append(card);
  }

  // a bed's size in cam's units: 2438 × 1219 mm, or 96 × 48 in
  function bed(w, d) {
    const inch = window.SwarfLength && window.SwarfLength.unit() === 'in';
    return inch ? `${Math.round(w / 25.4)} × ${Math.round(d / 25.4)} in` : `${Math.round(w)} × ${Math.round(d)} mm`;
  }
  function show() {
    const a = api();
    if (!card || !a || !a.widgets) return;
    const empty = a.widgets.all().length === 0;
    const cls = document.body.classList;
    // the steps stay for the next part (a delete comes back with ⌘Z, a part drawn next reuses them);
    // with no part the list says they wait
    cls.toggle('swarf-bed-empty', empty);
    // never over a dialog (setup › machine among them)
    const modal = (document.getElementById('dialog') || {}).open || [...document.querySelectorAll('#modal, .mdialog')].some(m => m.offsetParent && getComputedStyle(m).display !== 'none' && m.id !== 'swarf-start');
    if (modal) { card.classList.remove('on'); return; }
    if (!empty) { closed = false; }
    card.classList.toggle('on', empty && !closed && !cls.contains('swarf-run-open') && !cls.contains('swarf-draw-open'));
    card.classList.toggle('compact', compact);
    // a router (the ShopBot, the MR-1): no lathe, index, loop or laser steps
    try { document.body.classList.toggle('swarf-router', /shopbot|mr-1/i.test(a.conf.get().device.deviceName || '')); } catch (e) { /* no device yet */ }
    try { card.querySelector('.row.sb').style.display = /shopbot/i.test(a.conf.get().device.deviceName || '') ? '' : 'none'; } catch (e) { /* no device yet */ }
    // which machine, and its bed, as DRAW names it
    try { card.querySelector('.swarf-start-quick').style.display = /shopbot/i.test(a.conf.get().device.deviceName || '') ? '' : 'none'; } catch (e) { /* no device yet */ }
    try { const d = a.conf.get().device; card.querySelector('.bed').textContent = `${(d.deviceName || 'machine').replace(/\./g, ' ')} · bed ${bed(d.bedWidth, d.bedDepth)}`; } catch (e) { /* no device yet */ }
  }

  let tries = 0;
  const t = setInterval(() => {
    const a = api();
    if ((a && a.event && a.widgets) || ++tries > 200) {
      clearInterval(t);
      if (!a || !a.event) return;
      build();
      // the origin defaults to the lower left, not the center: saved jobs from
      // before that carry the old center origin; move them over once (a choice made after stays)
      try {
        if (!localStorage.getItem('swarf-origin-front-left')) {
          const s = a.conf.get();
          if (s.process) s.process.camOriginCenter = false;
          const saved = s.sproc && (s.sproc.CAM || s.sproc.cam);
          if (saved) for (const k in saved) if (saved[k] && typeof saved[k] === 'object') saved[k].camOriginCenter = false;
          a.conf.save();
          localStorage.setItem('swarf-origin-front-left', '1');
        }
      } catch (e) { /* private window: the default already says front-left */ }
      // after a delete the bed is empty because the student emptied it: a strip, not the big card
      a.event.on('widget.delete', () => { compact = true; });
      for (const ev of ['widget.add', 'widget.delete', 'platform.layout', 'mode.set', 'device.select', 'units.set']) a.event.on(ev, () => setTimeout(show, 0));
      new MutationObserver(show).observe(document.body, { attributes: true, attributeFilter: ['class'] });
      show();
      setTimeout(show, 600);
      // setup › machine: the two machines, plainly; Kiri's own editor behind "machine settings"
      const dev = $('set-device');
      if (dev) dev.addEventListener('click', e => {
        e.stopImmediatePropagation(); e.preventDefault();
        const cur = (a.conf.get().device || {}).deviceName || '';
        const pre = ["<div class='f-col a-center swarf-shape'><h3>Which machine?</h3>",
          `<p class='swarf-shape-why' style='color:inherit;max-width:340px'>Now: ${String(cur).replace(/\./g, ' ').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)}. The ShopBot is the shop's 4 × 8 ft router, run from swarf's control. The MR-1 is the benchtop mill, run from control or from the exported file.</p></div>`];
        a.uc.confirm(undefined, { [`ShopBot (${bed(2438.4, 1219.2)} bed)`]: 'ShopBot.Basic', [`MR-1 (${bed(500, 500)} bed)`]: 'Langmuir.MR-1', 'machine settings': 'edit', cancel: false }, undefined, { pre }).then(v => {
          if (v === 'edit') return a.show.devices();
          if (v && v !== cur) a.devices.select(v);
        });
      }, true);
      // switching machine says at once what no longer fits
      a.event.on('device.selected', () => setTimeout(() => {
        try {
          const d = a.conf.get().device || {}, big = [];
          for (const w of a.widgets.all()) { const g = w.mesh.geometry; g.computeBoundingBox(); const b = g.boundingBox; if (b.max.x - b.min.x > d.bedWidth + 0.5 || b.max.y - b.min.y > d.bedDepth + 0.5) big.push(`${(w.meta && w.meta.file || 'a part').replace(/\.[^.]+$/, '')} is ${bed(b.max.x - b.min.x, b.max.y - b.min.y)}`); }
          if (big.length) a.show.alert(`${big.join('; ')}: bigger than this machine's ${bed(d.bedWidth, d.bedDepth)} bed.`, 10);
        } catch (e) { /* no parts yet */ }
      }, 300));
      // on an empty bed, toolpaths and export say why nothing happens
      for (const id of ['act-paths', 'act-export', 'act-animate']) {
        const b = $(id);
        if (b) b.addEventListener('click', e => {
          if (a.widgets.all().length) return;
          e.stopPropagation();
          const p = card.querySelector('p');
          p.textContent = 'Nothing to cut yet: make a shape, draw one, or open a file.';
          p.classList.add('nudge');
          clearTimeout(p.t); p.t = setTimeout(() => { p.textContent = 'Make a shape, draw one, or open a file.'; p.classList.remove('nudge'); }, 2500);
        }, true);
      }
      // a faded step says why it is off
      const sim = $('act-animate');
      if (sim) {
        const why = () => {
          const off = sim.classList.contains('disabled');
          if (off && !sim.dataset.title) sim.dataset.title = sim.title;
          sim.title = off ? (a.widgets.all().length ? 'simulate: press toolpaths first' : 'simulate: put a part on the bed, then press toolpaths') : (sim.dataset.title || sim.title);
        };
        new MutationObserver(why).observe(sim, { attributes: true, attributeFilter: ['class'] });
        for (const ev of ['widget.add', 'widget.delete']) a.event.on(ev, () => setTimeout(why, 0));
        why();
      }
    }
  }, 150);

  window.__swarfStart = { show };
})();
