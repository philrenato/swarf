/*
 * swarf menu — what you can do with a part, where it is (right-click features, as in
 * Unreason: rotate and the rest reached from the part itself).
 * Right-click a part on the bed: turn it, turn it over, stand it on its side or lay it flat,
 * mirror, duplicate, leave it out of this run, separate the parts, edit it in draw, carve words, pocket a shape,
 * texture an area, delete. Right-
 * click the empty bed: make a shape, draw, open a file, select all, and three ways to look. In
 * simulate: play or pause, start over, and the ways to look.
 *
 * As in Unreason (its context menus, 372):
 *   - a right-click opens the menu on release, and only if the mouse did not move: a right-drag
 *     still pans the view
 *   - a long press (half a second, under 8 px of movement) opens it on a touch screen or a pencil,
 *     which have no right button; Shift+F10 or the menu key opens it for the picked parts
 *   - only what can act is listed: no grayed rows
 *   - a press on a row runs it (closing on any pointerdown would empty the menu under the press)
 * Every row calls what the app already does (cam's selection, the objects list's tick, TEX's
 * lay flat): the menu is a way there, not a second copy.
 */
(function () {
  'use strict';
  const api = () => window.kiri && window.kiri.api;
  const LONG_MS = 500, SLOP = 8;
  let menu = null, press = null, longT = 0;

  // the part's name as the objects list says it (no .stl on the end)
  const nameOf = w => { const a = api(); return w && a && a.platform && a.platform.part_name ? a.platform.part_name(w) : (w && w.meta && String(w.meta.file || '').replace(/\.[a-z0-9]{2,4}$/i, '')) || 'the part'; };
  const busy = () => ['swarf-draw-open', 'swarf-tex-open', 'swarf-run-open'].some(c => document.body.classList.contains(c));
  const CLEAR_SAY = 'Press clear to change the parts.';
  const said = t => { const a = api(); try { a.event.alerts(true); a.show.alert(t, 5); } catch (e) { /* no alerts */ } };
  // after a turn: unless the part was separated into its pieces (that says why itself)
  const saidOn = (w, t) => { try { if (api().widgets.all().includes(w)) said(t); } catch (e) { /* no alerts */ } };

  // the part under the pointer, by the view's own camera
  function partAt(x, y) {
    const a = api(), THREE = window.THREE, sp = window.moto && window.moto.space;
    if (!a || !THREE || !sp || !sp.internals) return null;
    const { camera, renderer } = sp.internals();
    const r = renderer.domElement.getBoundingClientRect();
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2((x - r.left) / r.width * 2 - 1, -((y - r.top) / r.height) * 2 + 1), camera);
    const ws = a.widgets.all().filter(w => w.mesh && w.mesh.visible !== false);
    const hit = ray.intersectObjects(ws.map(w => w.mesh), false)[0];
    return hit ? ws.find(w => w.mesh === hit.object) || null : null;
  }

  // rotation as cam rotates the picked parts (selected.js rotate: groups, bounds, save, the
  // selection.rotate event that keeps a part's turn and its TEX marks)
  const turn = (x, y, z) => api().selection.rotate(x, y, z);
  // back the way it last lay flat (swarf-board.js keeps meta.rq and meta.rflat for each part)
  function layFlat(w) {
    const THREE = window.THREE, m = w.meta || {};
    const now = new THREE.Quaternion(...(m.rq || [0, 0, 0, 1])), flat = new THREE.Quaternion(...(m.rflat || [0, 0, 0, 1]));
    w.rotate(flat.multiply(now.invert()));
    const a = api();
    try { a.selection.update_bounds(); a.platform.update_bounds(); a.space.auto_save(); a.selection.update_info(); window.moto.space.update(); } catch (e) { /* no workspace */ }
    try { if (a.selection.level) a.selection.level(w); } catch (e) { /* left as one part */ }
  }

  // a part standing up (the common case is a file whose XY came in vertical): taller than
  // its narrower side on the bed. Laid flat by a quarter turn that puts its thinnest side up, and that
  // way is its flat from then on (an import's own way up is not a flat to go back to).
  function standing(w) {
    const b = w.getBoundingBox ? w.getBoundingBox() : null;
    if (!b) return false;
    const dx = b.max.x - b.min.x, dy = b.max.y - b.min.y, dz = b.max.z - b.min.z;
    return dz > Math.min(dx, dy) * 1.01 + 0.01;
  }
  function layDown(w) {
    const b = w.getBoundingBox();
    if (b.max.x - b.min.x < b.max.y - b.min.y) turn(0, Math.PI / 2, 0); else turn(Math.PI / 2, 0, 0);
    for (const p of (w.group && w.group.length ? w.group : [w])) if (p.meta) { p.meta.rflat = p.meta.rq; delete p.meta.tilted; }
    try { api().space.auto_save(); } catch (e) { /* no workspace */ }
  }

  // onto its long edge: the turn is about the part's longer side on the bed, so a plank stands on
  // its long edge, not on its end
  function standOnEdge(w) {
    const b = w.getBoundingBox ? w.getBoundingBox() : null;
    const long = b && (b.max.y - b.min.y) > (b.max.x - b.min.x) ? 'y' : 'x';
    if (long === 'x') turn(Math.PI / 2, 0, 0); else turn(0, Math.PI / 2, 0);
  }

  // carving words, pocketing a shape and texturing an area live in three modes (draw, a step, tex):
  // a student starts from the part and the row says which mode owns the task.
  // Each opens that mode as it already is, with this part picked (partItems picked it).
  //   carve words: draw's text tool, carving into this part (only a 2D part draw can carve into)
  //   pocket a shape: a part with a floor to pick gets a pocket step; a flat part goes to tex's inlay,
  //     the way the pocket card's own "pocket in tex" does (init-ui.js pocketRoute)
  //   texture an area: tex on this part
  function boardItems(w) {
    const D = window.__swarfDraw, Tx = window.__swarfTex, m = w.meta || {};
    const out = [];
    if (D && m.svg && !m.tilted) out.push({ label: 'carve words', title: 'draw opens with text: letters V-carved into this part', run: () => D.open({ text: true }) });
    if (Tx) out.push({ label: 'pocket a shape', title: 'a pocket step, or tex inlay when the part is flat', run: () => pocketShape(w) });
    if (Tx) out.push({ label: 'texture an area', title: 'tex opens on this part: paint a texture or a mark', run: () => Tx.open() });
    return out;
  }
  function pocketShape(w) {
    const a = api(), H = window.__swarfHoles;
    let floor = false;
    try { floor = !!(H && H.recess(w)); } catch (e) { /* no reading: the flat route */ }
    if (!floor) { window.__swarfTex.openPocket(); return; }
    // a pocket step with nothing picked yet is used again, not doubled
    const ops = (a.conf.get().process || {}).ops || [];
    const empty = ops.find(o => o.type === 'pocket' && !Object.values(o.surfaces || {}).some(l => l && l.length));
    if (!empty) {
      const add = [...document.querySelectorAll('#op-add-list > div')].find(d => d.textContent.trim() === 'pocket');
      if (!add) { said('No pocket step in this mode.'); return; }
      add.click();
    }
    said(`${empty ? 'The pocket step is' : 'A pocket step is added'}: open its card, press select, and click the floor of ${nameOf(w)}.`);
  }

  function partItems(w) {
    const a = api(), sel = a.selection.widgets ? a.selection.widgets() : [];
    // a part already among the picked ones: the rows act on all of them; else on this one alone
    // (a group picks its members with shift held, so the old pick is let go first)
    if (!sel.includes(w)) { a.platform.deselect(); a.platform.select(w, false); }
    const list = a.selection.widgets ? a.selection.widgets() : [w];
    const who = list.length > 1 ? `${list.length} parts` : nameOf(w);
    const out = list.every(p => p.meta && p.meta.disabled);
    const tilted = list.some(p => p.meta && p.meta.tilted);
    const upright = !tilted && list.length === 1 && standing(w);
    const items = [
      // both ways, side by side: lay it flat (greyed when it already lies flat) and rotate on its side
      tilted
        ? { label: 'lay it flat', title: 'back the way it last lay flat', run: () => { for (const p of list) if (p.meta && p.meta.tilted) layFlat(p); saidOn(w, `${who} lies flat again.`); } }
        : upright
          ? { label: 'lay it flat', title: 'a quarter turn onto its widest side', run: () => { layDown(w); saidOn(w, `${who} lies flat.`); } }
          : { label: 'lay it flat', title: 'it already lies flat', disabled: true },
      { label: 'rotate on its side', title: 'a quarter turn onto its long edge: to cut into that edge', run: () => { standOnEdge(w); saidOn(w, `${who} is on its long edge. Lay it flat to turn it back.`); } },
      { label: 'turn left 90°', title: 'a quarter turn counterclockwise, seen from above', run: () => { turn(0, 0, Math.PI / 2); saidOn(w, `Turned ${who} a quarter left.`); } },
      { label: 'turn right 90°', title: 'a quarter turn clockwise, seen from above', run: () => { turn(0, 0, -Math.PI / 2); saidOn(w, `Turned ${who} a quarter right.`); } },
      { label: 'turn it over', title: 'upside down, its bottom on top: to cut its other side', run: () => { turn(0, Math.PI, 0); saidOn(w, `Turned ${who} over: its other side is on top.`); } },
      { label: 'mirror', title: 'flipped left to right', run: () => { a.selection.mirror(); said(`Mirrored ${who}.`); } },
      { label: 'duplicate', title: 'a copy beside it', run: () => a.selection.duplicate() },
      { label: 'copies…', title: 'rows and columns of it, with a gap', run: () => window.__swarfSize && window.__swarfSize.copies() },
      { sep: true },
      out
        ? { label: 'cut it in this run', title: 'tick it in objects again: its toolpaths come back', run: () => { a.platform.set_cut(list, true); said(`${who} will be cut in this run.`); } }
        : { label: 'leave it out of this run', title: 'untick it in objects: it stays on the bed, nothing cuts it', run: () => { a.platform.set_cut(list, false); said(`${who} is left out of this run: tick it in objects to cut it again.`); } },
    ];
    // parts that came in together (one STL of several solids, or a file's objects grouped): each
    // becomes its own part, to pick, move, cut or delete alone
    const how = list.length === 1 || list.every(p => p.group === w.group) ? a.selection.separable && a.selection.separable(w) : null;
    if (how) items.push({ label: 'separate the parts', title: how === 'group' ? 'they came in together: each moves on its own' : 'one part for each solid in it, each where it sits', run: () => {
      const r = a.selection.separate(w) || {};
      if (r.how === 'one') said(`${nameOf(w)} is one solid: nothing to separate.`);
      else if (r.how === 'group') said(`The ${r.n} parts that came in together now move on their own. ⌘Z puts them back together.`);
      else if (r.n) said(`${nameOf(w)} is now ${r.n} parts: pick, move or delete each on its own.${(r.lost || []).length ? ' ' + r.lost.join('; ') + '.' : ''} ⌘Z puts it back.`);
    } });
    if (list.length === 1 && w.meta && w.meta.svg && window.__swarfDraw) items.push({ label: 'edit in draw', title: 'move its points, reshape it, change its thickness or edge', run: () => window.__swarfDraw.open() });
    if (list.length === 1) items.push({ sep: true }, ...boardItems(w));
    items.push({ sep: true }, { label: 'delete', title: '⌘Z brings it back', danger: true, run: () => a.selection.delete() });
    return { title: who, items };
  }

  function bedItems() {
    const a = api(), V = window.moto && window.moto.space && window.moto.space.view;
    const $ = id => document.getElementById(id);
    const items = [];
    if ($('swarf-step-shape')) items.push({ label: 'make a shape', title: 'a circle, rectangle, ring, polygon, star or slot, with a thickness', run: () => $('swarf-step-shape').click() });
    if (window.__swarfDraw) items.push({ label: 'draw a part', title: 'an outline or words, seen from above', run: () => window.__swarfDraw.open() });
    if ($('load-file')) items.push({ label: 'open a file', title: 'a drawing, a model or a .swarf project', run: () => $('load-file').click() });
    if (a.widgets.all().length && a.view.is_arrange()) items.push({ label: 'select all', title: 'every part on the bed', run: () => a.platform.select_all() });
    if (V) items.push({ sep: true },
      { label: 'look from above', run: () => V.top() },
      { label: 'look from the front', run: () => V.front() },
      { label: 'look around it', title: 'the view swarf starts with', run: () => V.home() });
    return { title: null, items: items.filter((it, i, l) => !(it.sep && (i === 0 || i === l.length - 1))) };
  }

  // in simulate the part is under the stock and the bed's rows make nothing there: the player and
  // the ways to look (the bar's own buttons, pressed)
  function simItems() {
    const an = (api().ui || {}).anim || {}, V = window.moto && window.moto.space && window.moto.space.view;
    const shown = b => b && b.style && b.style.display !== 'none' && b.isConnected;
    const items = [];
    if (shown(an.pause)) items.push({ label: 'pause', run: () => an.pause.click() });
    else if (shown(an.play)) items.push({ label: 'play', run: () => an.play.click() });
    if (an.replay) items.push({ label: 'start over', title: 'the board uncut, the bit at its first move', run: () => an.replay.click() });
    if (V) items.push({ sep: true },
      { label: 'look from above', run: () => V.top() },
      { label: 'look from the front', run: () => V.front() },
      { label: 'look around it', title: 'the view swarf starts with', run: () => V.home() });
    return { title: null, items: items.filter((it, i, l) => !(it.sep && (i === 0 || i === l.length - 1))) };
  }

  function close() {
    if (!menu) return;
    menu.remove(); menu = null;
  }

  function open(x, y, w) {
    close();
    const a = api();
    if (!a || busy()) return false;
    // parts are changed while arranging; simulate has the player; else the bed's rows. A part
    // under the toolpaths cannot be changed there: say how to get back to it
    if (w && !a.view.is_arrange() && a.view.get && a.view.get() !== 4) { said(CLEAR_SAY); return true; }
    const spec = a.view.get && a.view.get() === 4 ? simItems() : w && a.view.is_arrange() ? partItems(w) : bedItems();
    if (!spec.items.length) return false;
    menu = document.createElement('div');
    menu.className = 'swarf-ctx';
    menu.setAttribute('role', 'menu');
    if (spec.title) menu.append(Object.assign(document.createElement('div'), { className: 'swarf-ctx-title', textContent: spec.title }));
    for (const it of spec.items) {
      if (it.sep) { menu.append(Object.assign(document.createElement('div'), { className: 'swarf-ctx-sep' })); continue; }
      const b = document.createElement('button');
      b.type = 'button'; b.setAttribute('role', 'menuitem');
      b.textContent = it.label;
      if (it.title) b.title = it.title;
      if (it.danger) b.classList.add('danger');
      if (it.disabled) { b.disabled = true; b.setAttribute('aria-disabled', 'true'); }
      b.onclick = () => { close(); try { it.run(); } catch (e) { console.warn('swarf menu:', e); } };
      menu.append(b);
    }
    document.body.append(menu);
    // inside the window, beside the pointer
    const r = menu.getBoundingClientRect(), W = innerWidth, H = innerHeight;
    menu.style.left = Math.max(8, Math.min(x, W - r.width - 8)) + 'px';
    menu.style.top = Math.max(8, Math.min(y, H - r.height - 8)) + 'px';
    const first = menu.querySelector('button:not([disabled])');
    if (first) first.focus({ preventScroll: true });
    return true;
  }

  // the keys a menu answers to: up, down, Home, End, Escape (Enter and space press the row)
  document.addEventListener('keydown', e => {
    if (menu) {
      const bs = [...menu.querySelectorAll('button:not([disabled])')], i = bs.indexOf(document.activeElement);
      if (e.key === 'Escape') { close(); e.preventDefault(); e.stopPropagation(); return; }
      const go = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: bs.length - 1 }[e.key];
      if (go !== undefined) { bs[(go + bs.length) % bs.length].focus(); e.preventDefault(); e.stopPropagation(); }
      else if (e.key === 'Tab') close();
      return;
    }
    // Delete under the toolpaths: the parts cannot change there (keyboard.js deletes picked parts only)
    if (e.key === 'Delete' || e.key === 'Backspace') {
      const a = api(), t = e.target;
      if (!a || !a.view || a.view.is_arrange() || busy() || (a.modal && a.modal.visible && a.modal.visible())) return;
      if (t && t.closest && t.closest('input, textarea, select, [contenteditable]')) return;
      const sel = a.selection && a.selection.widgets ? a.selection.widgets() : [];
      if (!sel.length && a.widgets.all().length) said(CLEAR_SAY);
      return;
    }
    // Shift+F10 or the menu key: the picked parts' menu, at the middle of the view
    if ((e.key === 'F10' && e.shiftKey) || e.key === 'ContextMenu') {
      const a = api(), t = e.target;
      if (!a || (t && t.closest && t.closest('input, textarea, select, [contenteditable]'))) return;
      const sel = a.selection && a.selection.widgets ? a.selection.widgets() : [];
      const c = canvas(), r = c ? c.getBoundingClientRect() : { left: innerWidth / 2, top: innerHeight / 2, width: 0, height: 0 };
      if (open(r.left + r.width / 2, r.top + r.height / 2, sel[0] || null)) e.preventDefault();
    }
  }, true);

  const canvas = () => { try { return window.moto.space.internals().renderer.domElement; } catch (e) { return null; } };

  function hook() {
    const c = canvas();
    if (!c || !api()) return false;
    // a press anywhere but on the menu closes it (capture: before the view takes the press)
    document.addEventListener('pointerdown', e => { if (menu && !(e.target.closest && e.target.closest('.swarf-ctx'))) close(); }, true);
    for (const ev of ['wheel', 'resize', 'blur']) window.addEventListener(ev, close, { passive: true });
    c.addEventListener('pointerdown', e => {
      clearTimeout(longT);
      press = { x: e.clientX, y: e.clientY, button: e.button, moved: false, type: e.pointerType };
      // a touch or a pencil held still: the menu
      if (e.pointerType !== 'mouse' && e.isPrimary) longT = setTimeout(() => { if (press && !press.moved) { press.long = true; open(press.x, press.y, partAt(press.x, press.y)); } }, LONG_MS);
    });
    window.addEventListener('pointermove', e => {
      if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > (press.type === 'mouse' ? 4 : SLOP)) { press.moved = true; clearTimeout(longT); }
    });
    // a right-click is told from a right-drag (a pan) on its release
    window.addEventListener('pointerup', e => {
      const p = press; press = null; clearTimeout(longT);
      if (!p || p.moved || p.button !== 2 || p.type !== 'mouse') return;
      // after the view's own mouseup, so its click handling never meets an open menu
      const w = partAt(e.clientX, e.clientY);
      setTimeout(() => open(e.clientX, e.clientY, w), 0);
    });
    // a held finger's menu stays open as it lifts; the view's own click on release is left alone
    window.addEventListener('pointercancel', () => { press = null; clearTimeout(longT); });
    return true;
  }

  window.__swarfMenu = { open, close, partAt, isOpen: () => !!menu, rows: () => menu ? [...menu.querySelectorAll('button')].map(b => b.textContent) : [] };
  let tries = 0;
  const t = setInterval(() => { if (hook() || ++tries > 200) clearInterval(t); }, 150);
})();
