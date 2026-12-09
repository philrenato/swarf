/**
 * swarf simulate-bar extensions: names the bar, labels its numbers, adds the chips and
 * lightstreams toggles (window.__swarfChipsVisible / __swarfLightstream, saved in
 * localStorage, announced by CustomEvent) and an editable speed field.
 * Both toggle states stay visible; the skin draws .swarf-toggle-on / -off.
 */
(function () {
  'use strict';
  if (window.__swarfSimBarLoaded) return;
  window.__swarfSimBarLoaded = true;

  // swarf: chips default OFF — reserved for when the student
  // explicitly turns on the "feels like a real cut" view.
  try {
    const chipsSaved = localStorage.getItem('swarf.chips');
    window.__swarfChipsVisible = chipsSaved === '1';
  } catch (e) { window.__swarfChipsVisible = false; }
  window.__swarfCustomSpeed = null; // a script's own speed (times the real cut); null = the chips'
  // simulate's speed, times the real cut on the machine; saved on this computer, always shown lit
  const TIMES_KEY = 'swarf.sim.times';
  const SIM_TIMES = [1, 10, 50, 200, Infinity];
  try {
    const v = localStorage.getItem(TIMES_KEY);
    window.__swarfSimTimes = v === 'max' ? Infinity : (SIM_TIMES.includes(+v) ? +v : 50);
  } catch (e) { window.__swarfSimTimes = 50; }

  // __swarfLightstream: the bit's red ribbon trail (default on)
  const LS_KEY = 'swarf.lightstream';
  const CH_KEY = 'swarf.chips';
  try {
    const lsSaved = localStorage.getItem(LS_KEY);
    window.__swarfLightstream = lsSaved === null ? true  : lsSaved === '1';
  } catch (e) { window.__swarfLightstream = true; }

  // ─── button factory ─────────────────────────────────────────────────────
  const CFG = {
    chips: {
      flag: '__swarfChipsVisible', key: CH_KEY, event: 'swarf.chips.toggle',
      offLabel: 'chips', onLabel: 'chips',
      offTitle: 'flying chips: off',
      onTitle:  'flying chips: on',
    },
    lightstream: {
      flag: '__swarfLightstream', key: LS_KEY, event: 'swarf.lightstream.toggle',
      offLabel: 'lightstreams', onLabel: 'lightstreams',
      offTitle: 'the bit\'s trail: off',
      onTitle:  'the bit\'s trail: on',
    },
  };

  // every rendered mirror so we can keep them in lockstep when one flips.
  const mirrors = { chips: [], lightstream: [] };

  function paint(b, kind) {
    const cfg = CFG[kind];
    const on  = !!window[cfg.flag];
    b.textContent = on ? cfg.onLabel : cfg.offLabel;
    // one pill style for every toggle on the bar, chips, lightstreams
    // and machine alike: each skin draws .swarf-toggle-on / -off (the swarf skin: on = mill-red)
    b.title              = on ? cfg.onTitle : cfg.offTitle;
    b.classList.toggle('swarf-toggle-on',  on);
    b.classList.toggle('swarf-toggle-off', !on);
    // the state is the pill's fill, as machine's; the word stays the same
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  function makeToggle(kind) {
    const cfg = CFG[kind];
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'swarf-sim-extra swarf-toggle swarf-toggle-' + kind;
    b.onclick = () => {
      window[cfg.flag] = !window[cfg.flag];
      try { localStorage.setItem(cfg.key, window[cfg.flag] ? '1' : '0'); } catch (e) {}
      try { window.dispatchEvent(new CustomEvent(cfg.event, { detail: window[cfg.flag] })); } catch (e) {}
    };
    mirrors[kind].push(b);
    paint(b, kind);
    return b;
  }

  // when a flag flips (any mirror, or code), repaint every mirror
  function syncAll(kind) { mirrors[kind].forEach(b => paint(b, kind)); }
  window.addEventListener('swarf.chips.toggle',       () => syncAll('chips'));
  window.addEventListener('swarf.lightstream.toggle', () => syncAll('lightstream'));

  // ─── SIMULATE sim-bar injection ─────────────────────────────────────────
  function injectSimBar() {
    const bar = document.getElementById('layer-animate');
    if (!bar || bar.dataset.swarfExtras === '1') return;
    if (!bar.querySelector('button')) return; // wait for Kiri to populate
    bar.dataset.swarfExtras = '1';
    // the bar names itself in every skin, and its two numbers say
    // what they are: "speed ×1" and "done 35 %"
    const name = document.createElement('span');
    name.className = 'swarf-sim-name';
    name.textContent = 'simulate';
    bar.prepend(name);
    const pct = [...bar.querySelectorAll('label')].find(l => l.textContent.trim() === '%');
    if (pct) {
      pct.textContent = 'done';
      pct.classList.add('swarf-sim-word');
      const v = pct.nextElementSibling;
      if (v && v.tagName === 'INPUT') {
        v.title = 'how much of the cut has run';
        const u = document.createElement('span'); u.className = 'swarf-sim-word swarf-sim-unit'; u.textContent = '%';
        v.after(u);
      }
    }

    // swarf: no paths button on the bar; the paths' checkboxes are Kiri's native
    // label row, which in simulate holds one box per step, above this bar
    // (swarf-lightstream.js addStepBox). The bar keeps chips + lightstreams.
    bar.appendChild(makeToggle('chips'));
    bar.appendChild(makeToggle('lightstream'));

    // ── speed: times the real cut (12-09) ──
    // Kiri's speed was a distance per frame: "x1" played a minute's cut in 1 s on one job and in 10 on
    // another, its fast-forward stepped a hidden speed saved per computer, and the box beside it said
    // something else. Now one row of chips, each times the real cut on the machine, and the one lit is
    // the one playing.
    const speedBtn = bar.querySelector('button[title="toggle speed"]');
    const speedLabelEl = speedBtn
      ? speedBtn.nextElementSibling
      : bar.querySelector('input[readonly][size="3"]');
    if (speedBtn) speedBtn.style.display = 'none';
    if (speedLabelEl && speedLabelEl.tagName === 'INPUT') {
      speedLabelEl.style.display = 'none';
      // the chips sit straight in the bar, as lightstreams and machine do: the skins' toggle looks are
      // written for the bar's own buttons (inside a wrapper, the second chip took the play button's look)
      const row = document.createDocumentFragment();
      const sw = document.createElement('span'); sw.className = 'swarf-sim-word'; sw.textContent = 'speed';
      sw.title = 'Times the real cut: 10× plays 10 minutes in one';
      row.append(sw);
      const chips = [];
      const paint = () => { for (const c of chips) { const on = c.times === window.__swarfSimTimes; c.classList.toggle('swarf-toggle-on', on); c.classList.toggle('on', on); c.classList.toggle('swarf-toggle-off', !on); c.setAttribute('aria-pressed', on ? 'true' : 'false'); } };
      for (const t of SIM_TIMES) {
        const c = document.createElement('button');
        c.type = 'button';
        c.className = 'swarf-sim-extra swarf-toggle swarf-sim-times';
        c.times = t;
        c.textContent = Number.isFinite(t) ? `${t}×` : 'max';
        c.title = Number.isFinite(t) ? (t === 1 ? 'as fast as the machine cuts' : `${t} times as fast as the machine cuts`) : 'as fast as this computer can draw it';
        c.onclick = (e) => {
          e.stopPropagation();
          window.__swarfSimTimes = t;
          window.__swarfCustomSpeed = null;   // a script's speed gives way to a chip
          try { localStorage.setItem(TIMES_KEY, Number.isFinite(t) ? String(t) : 'max'); } catch (err) {}
          paint();
          try { window.dispatchEvent(new CustomEvent('swarf.speed.custom', { detail: t })); } catch (err) {}
        };
        chips.push(c); row.append(c);
      }
      const lastChip = chips[chips.length - 1];
      paint();
      window.addEventListener('swarf.speed.custom', paint);
      speedLabelEl.parentNode.insertBefore(row, speedLabelEl.nextSibling);
      // only when this computer can't keep up (or at max): how fast it really plays (swarf-estimate.js)
      const real = document.createElement('span');
      real.id = 'swarf-sim-real';
      real.className = 'swarf-sim-word swarf-sim-real';
      real.title = 'How fast it really plays here, against the real cut';
      lastChip.after(real);
    }
  }

  // ─── observers ──────────────────────────────────────────────────────────
  function wireObservers() {
    const bar = document.getElementById('layer-animate');
    if (bar) {
      new MutationObserver(() => {
        try { injectSimBar(); } catch (e) { console.warn('swarf sim bar inject failed', e); }
      }).observe(bar, { childList: true, subtree: true, attributes: true, attributeFilter: ['class','style'] });
    }
  }
  // Space in simulate plays and pauses; it never scrolls the page
  function onSpace(e) {
    if (e.key !== ' ' || e.metaKey || e.ctrlKey || e.altKey) return;
    const bar = document.getElementById('layer-animate');
    if (!bar || !bar.offsetParent || document.body.classList.contains('swarf-run-open') || document.body.classList.contains('swarf-draw-open')) return;
    const t = e.target;
    if (t && (/^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(t.tagName) || t.isContentEditable)) return;
    e.preventDefault();
    if (e.repeat) return;
    const vis = title => [...bar.querySelectorAll(`button[title="${title}"]`)].find(b => b.offsetParent);
    const b = vis('pause') && window.__swarfSimPlaying ? vis('pause') : vis('play');
    if (b) { b.click(); window.__swarfSimPlaying = b.title === 'play'; }
  }
  // Esc leaves simulate for the toolpaths, as Esc leaves DRAW, TEX and the tab card
  function onEsc(e) {
    if (e.key !== 'Escape') return;
    const bar = document.getElementById('layer-animate');
    if (!bar || !bar.offsetParent || document.body.classList.contains('swarf-run-open') || document.body.classList.contains('swarf-draw-open')) return;
    const t = e.target;
    if (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable)) return;
    const modal = document.getElementById('modal');
    if (modal && modal.style.display === 'flex') return;
    const paths = document.getElementById('act-paths');
    if (paths) paths.click();
  }
  function boot() {
    document.addEventListener('keydown', onSpace);
    document.addEventListener('keydown', onEsc);
    wireObservers();
    // poll a few times in case layer-animate materializes after load
    let tries = 0;
    const poll = setInterval(() => {
      try { injectSimBar(); } catch (e) {}
      if (++tries > 40) clearInterval(poll);
    }, 500);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
