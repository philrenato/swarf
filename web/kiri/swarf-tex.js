/*
 * swarf tex — mark a part, then texture the mark (draw is for making new shapes;
 * tex is for marking and then texturing and piercing those shapes).
 *
 * TEX opens the same board DRAW does (the bed from above, every part where it sits) with its own
 * tools: the brush paints a mark on a part and erases it (⌥ while painting, or the eraser), the
 * rectangle and ellipse drag one out, and a region fills one closed area of the part (its outline
 * less its holes). The card fills the picked mark: a pattern, its numbers, scale, turn and soft
 * edge, then how deep, with which bit and along which path. "done" keeps the marks and leaves.
 *
 * A mark lives on its part (meta.tex), in the part's own frame like DRAW's engraved lines, and
 * turns, scales, mirrors and copies with it. Each mark is a texture step in cam's list ("texture:
 * ocean waves on Seat"), before the steps that cut the parts free; the step's moves come from the
 * core's drop cutter (swarf-tex-core.mjs) in the slice worker (op-texture.js).
 *
 * A mark's fill is { fill: 'texture', … } (carves the top), { fill: 'vcarve', … } (cut in by a V-bit,
 * as deep as the shape is wide), { fill: 'inlay', … } (a flat pocket, and the plug that fills it as its
 * own part) or { fill: 'pierce', … } (cuts through).
 */
(function () {
  'use strict';
  const LEN = {
    unit: () => (window.SwarfLength ? window.SwarfLength.unit() : 'mm'),
    fld: v => (window.SwarfLength ? (window.SwarfLength.field || window.SwarfLength.show)(v) : String(v)),
    parse: t => (window.SwarfLength ? window.SwarfLength.parse(t) : parseFloat(t)),
    say: v => (window.SwarfLength ? window.SwarfLength.say(v) : `${+(+v).toFixed(2)} mm`),
    prose: v => (window.SwarfLength && window.SwarfLength.prose ? window.SwarfLength.prose(v, undefined, 2) : `${+(+v).toFixed(2)} mm`)
  };
  // DRAW's board (swarf-board.js): the view, the ground, the wiring, small helpers
  const Board = window.SwarfBoard;
  const { api, V, $, r3, clone, esc, isClosed, inLoop, hush } = Board;
  const T = () => window.SwarfTexCore;
  const BRUSH = 'swarf-tex-brush', FILL = 'swarf-tex-fill';
  // the core's bits, and the tool library's own for each (src/kiri/app/conf/defaults.js)
  const BITS = {
    ball18: { tool: 1004, say: '1/8 in ball' },
    ball14: { tool: 1018, say: '1/4 in ball' },
    v60: { tool: 1106, say: '60° V-bit' },
    v90: { tool: 1105, say: '90° V-bit' },
    flat14: { tool: 1101, say: '1/4 in straight (flat)' },
    flat18: { tool: 1001, say: '1/8 in straight (flat)' }
  };
  // the tool library's bits as the core's: ball, V (its included angle from its taper) or flat.
  // A texture takes any of the three, a pierce a flat (straight) bit. With none in the library,
  // the five above.
  function bitOf(t) {
    if (!t) return null;
    const mm = v => (t.metric ? v : v * 25.4) || 0;
    const d = mm(t.flute_diam || t.shaft_diam);
    if (!(d > 0)) return null;
    const name = t.name || `#${t.number}`;
    // how deep its flutes reach (a 1/2 in flute is never asked for 37 mm)
    const flute = mm(t.flute_len) > 0 ? mm(t.flute_len) : undefined;
    if (t.type === 'ballmill') return { id: `lib${t.id}`, name, type: 'ball', diameter: d, flute };
    if (t.type === 'endmill') return { id: `lib${t.id}`, name, type: 'flat', diameter: d, flute };
    if (t.type === 'tapermill') {
      const half = t.taper_angle > 0 ? t.taper_angle : Math.atan((d - mm(t.taper_tip)) / 2 / Math.max(1e-6, mm(t.flute_len))) * 180 / Math.PI;
      return half > 1 && half < 89 ? { id: `lib${t.id}`, name, type: 'v', angle: 2 * half, diameter: d, flute: mm(t.flute_len) > 0 ? mm(t.flute_len) : undefined } : null;
    }
    return null;
  }
  // a fill's bit in words: the library's name, or the core id's
  const bitName = f => (f && f.bit && f.bit.name) || ((BITS[f && f.tool] || {}).say) || 'bit';
  function libraryBits(pierce) {
    const a = api(), tools = (a && a.conf.get().tools) || [];
    const out = tools.map(t => [t, bitOf(t)]).filter(([, b]) => b && (pierce === 'v' ? b.type === 'v' : pierce ? b.type === 'flat' : true));
    return out.sort((x, y) => (x[1].type > y[1].type ? 1 : x[1].type < y[1].type ? -1 : x[1].diameter - y[1].diameter));
  }
  // a fill's bit made the library's: its tool id and spec (a fill from before names a core id)
  const straight = f => f && (f.fill === 'pierce' || f.fill === 'inlay');
  // the bits a fill can take: a V-carve only a V, a pierce or inlay only a straight one
  const bitKind = f => (f && f.fill === 'vcarve' ? 'v' : straight(f));
  function normBit(f) {
    const lib = libraryBits(bitKind(f));
    if (!lib.length) return f;
    const id = typeof f.tool === 'number' ? f.tool : (BITS[f.tool] || {}).tool;
    let hit = lib.find(([t]) => t.id === id);
    if (!hit && f.fill === 'vcarve') hit = lib.find(([, b]) => Math.abs(b.angle - 90) < 1) || lib[0];
    if (!hit && straight(f)) hit = lib.find(([, b]) => Math.abs(b.diameter - 3.175) < 0.01) || lib[0];
    if (!hit) hit = lib.find(([, b]) => b.type === 'ball' && Math.abs(b.diameter - 6.35) < 0.01) || lib[0];
    f.tool = hit[0].id; f.bit = hit[1];
    return f;
  }
  const PATHS = {
    auto: 'best',
    raster: 'raster',
    crosshatch: 'cross-hatch',
    plunge: 'plunge each dot',
    centerline: 'follow the centerline'
  };
  const TOOLS = {
    select: 'pick a part or a mark (V)',
    brush: 'paint a mark on a part; hold option (alt) to erase; [ and ] size the brush (B)',
    erase: 'erase from the mark (U)',
    rect: 'drag a rectangle onto the mark; with option (alt) it cuts it out (R)',
    ellipse: 'drag an ellipse onto the mark; with option (alt) it cuts it out (E)',
    region: 'click inside a part: its whole top, less its holes, joins the mark (G)',
    points: 'the mark\'s edge as points: drag one, click the edge to add one, Delete removes the picked (H)'
  };
  const BR0 = 0.5, BR1 = 100;                    // the brush slider's ends, mm
  const KEYS = { v: 'select', b: 'brush', u: 'erase', r: 'rect', e: 'ellipse', g: 'region', h: 'points' };
  const WORD = { select: 'select', brush: 'brush', erase: 'erase', rect: 'rectangle', ellipse: 'ellipse', region: 'region', points: 'points' };
  const nameOf = w => String((w.meta && w.meta.file) || 'part').replace(/\.(svg|dxf|ai|pdf|stl|obj|3mf)$/i, '');
  const newId = () => 'tx' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

  // ── a part from above: its outline loops on the bed (a drawing's, or its box) ──
  const flat = (crv, step = 1) => Board.flat(crv, step, 128);
  const loopArea = L => { let a = 0; for (let i = 0, j = L.length - 1; i < L.length; j = i++) a += (L[j][0] + L[i][0]) * (L[j][1] - L[i][1]); return Math.abs(a / 2); };
  // a part's outline loops in its own frame (bed − its place): even-odd, outline and holes
  function localLoops(w) {
    const pos = w.track.pos;
    const D = window.__swarfDraw;
    if (D && w.meta && w.meta.svg && !w.meta.tilted && V()) {
      try {
        const loops = D.bedCurves(w).filter(c => isClosed(c.crv)).map(c => flat(c.crv).map(([x, y]) => [x - pos.x, y - pos.y]));
        if (loops.length) return { loops, drawn: true };
      } catch (e) { /* no drawing: its box */ }
    }
    const g = w.mesh.geometry;
    g.computeBoundingBox();
    const b = g.boundingBox;
    // no drawing, or on its side: the face now on top, from the mesh (what is painted is that top);
    // its box only when the mesh has no flat top
    const loops = topFace(w);
    if (loops.length) return { loops, drawn: false, face: true };
    return { loops: [[[b.min.x, b.min.y], [b.max.x, b.min.y], [b.max.x, b.max.y], [b.min.x, b.max.y]]], drawn: false };
  }
  // the mesh's highest flat face, as outline loops in the part's frame: the facing-up triangles at the
  // top, their edges used once, joined end to end
  function topFace(w) {
    const g = w.mesh.geometry, P = g.attributes.position, I = g.index;
    g.computeBoundingBox();
    const zt = g.boundingBox.max.z, n = I ? I.count : P.count, at = k => (I ? I.getX(k) : k);
    const key = i => `${P.getX(i).toFixed(3)},${P.getY(i).toFixed(3)}`, xy = new Map(), edges = new Map();
    for (let t = 0; t + 2 < n; t += 3) {
      const v = [at(t), at(t + 1), at(t + 2)];
      if (!v.every(i => P.getZ(i) > zt - 1e-3)) continue;
      for (const i of v) xy.set(key(i), [P.getX(i), P.getY(i)]);
      for (const [a, c] of [[v[0], v[1]], [v[1], v[2]], [v[2], v[0]]]) {
        const ka = key(a), kc = key(c), k = ka < kc ? `${ka}|${kc}` : `${kc}|${ka}`;
        edges.set(k, (edges.get(k) || 0) + 1);
      }
    }
    const next = new Map();
    for (const [k, c] of edges) { if (c !== 1) continue; const [a, d] = k.split('|'); (next.get(a) || next.set(a, []).get(a)).push(d); (next.get(d) || next.set(d, []).get(d)).push(a); }
    const loops = [], seen = new Set();
    for (const s0 of next.keys()) {
      if (seen.has(s0)) continue;
      const L = []; let cur = s0, prev = null;
      for (let guard = 0; guard < 1e5; guard++) {
        seen.add(cur); L.push(xy.get(cur));
        const nx = (next.get(cur) || []).find(q => q !== prev && !seen.has(q));
        if (!nx) break;
        prev = cur; cur = nx;
      }
      if (L.length >= 3) loops.push(L);
    }
    return loops;
  }
  // ── a mark lives on one face of its part (its body's direction up when it was painted, m.face) and was
  // last placed for the rotation m.at; it is cut and shown only while that face is on top ──
  const rqOf = w => { const lead = (w.group && w.group[0]) || w; return (lead.meta && lead.meta.rq) || [0, 0, 0, 1]; };
  const faceNow = w => { const u = Board.bodyUp(rqOf(w)); return [u.x, u.y, u.z].map(v => Math.round(v * 1e6) / 1e6); };
  function claim(w, m, rq) { if (!m.face) { const u = Board.bodyUp(rq || rqOf(w)); m.face = [u.x, u.y, u.z].map(v => Math.round(v * 1e6) / 1e6); m.at = (rq || rqOf(w)).slice(); } return m; }
  const faceUp = (w, m, rq) => { claim(w, m, rq); const u = Board.bodyUp(rq || rqOf(w)); return u.x * m.face[0] + u.y * m.face[1] + u.z * m.face[2] > 0.999; };
  const onPart = (p, loops) => loops.reduce((n, L) => n + (inLoop(p, L) ? 1 : 0), 0) % 2 === 1;
  // what the part's outline is made from, short: its drawing hashed, or its box
  function outlineKey(w) {
    const t = w.meta && w.meta.svg;
    if (t) return `${t.length}:${hashOf(t)}`;
    const g = w.mesh.geometry;
    g.computeBoundingBox();
    const b = g.boundingBox;
    return [b.min.x, b.min.y, b.max.x, b.max.y].map(v => v.toFixed(3)).join(',');
  }
  function sizeOf(w) {
    const g = w.mesh.geometry;
    g.computeBoundingBox();
    const b = g.boundingBox;
    return { top: b.max.z, thick: r3(b.max.z - b.min.z) };
  }

  // ── marks: a paint grid in the mark's frame, xf to the part's ──
  // a fill this swarf can draw: a pattern from a newer swarf (or an edited file) becomes the plain
  // one of its kind, and says so (a card that threw would leave the mode half-open)
  let unknownFills = 0;
  function knownFill(f) {
    const C = T();
    if (f && f.fill === 'pierce' && C.PIERCES[f.pattern]) return f;
    if (f && f.fill === 'texture' && C.PATTERNS[f.pattern]) return f;
    if (f && (f.fill === 'inlay' || f.fill === 'vcarve')) return f;
    unknownFills++;
    return f && f.fill === 'pierce' ? C.newPierce('kerf', { tool: f.tool }) : C.newFill('waves', { tool: f && f.tool || 'ball14' });
  }
  function loadMark(m) {
    const region = T().regionSpec(m.region);
    return { id: m.id, made: m.made, region: { ...region, data: region.data ? region.data.slice() : region.data }, xf: (m.xf || T().IDENTITY).slice(), fill: normBit(knownFill(clone(m.fill))), est: m.est, face: m.face, at: m.at, drawn: m.drawn, ver: 1 };
  }
  function storeMark(m) {
    return { id: m.id, made: m.made, region: T().storeRegion(m.region), xf: m.xf.slice(), fill: clone(m.fill), est: m.est, face: m.face, at: m.at, ...(m.drawn ? { drawn: m.drawn } : {}) };
  }
  const markHas = m => m.region && m.region.data && m.region.data.some(v => v);
  function lastFill() {
    try { const f = JSON.parse(localStorage.getItem(FILL) || 'null'); if (f && ((f.fill === 'texture' && T().PATTERNS[f.pattern]) || f.fill === 'inlay' || f.fill === 'vcarve' || (f.fill === 'pierce' && T().PIERCES[f.pattern] && document.body.classList.contains('swarf-expert')))) return f; } catch (e) { /* private */ }
    return null;
  }
  function newMark(part, made) {
    const b = part.box, pad = 2;
    const region = T().newGrid(b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad, 0.5);
    // a visit from a pocket step's card starts on a flat pocket, deep enough to show, short of the bottom
    // (a plain pocket: its plug only when the card's button asks for one)
    const f = (pocketVisit && T().newInlay({ depth: Math.min(T().INLAY.depth, Math.max(0.5, r3(part.thick / 2))), plug: false })) || lastFill() || T().newFill('waves', { tool: 'ball14' });
    f.origin = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
    return { id: newId(), made: made || 'brush', region, xf: T().IDENTITY.slice(), fill: normBit(f), face: faceNow(part.w), at: rqOf(part.w).slice(), ver: 1 };
  }
  // the bed point p to the mark's frame
  function toMark(part, m, p) { return T().xfApply(T().xfInvert(m.xf), p[0] - part.pos[0], p[1] - part.pos[1]); }

  // ── the board ──
  let S = null;
  const ui = {};
  let pocketVisit = false;

  function open() {
    const a = api();
    if (!a || !T() || S) return;
    // one mode at a time: DRAW keeps its changes (as its done does) before TEX opens
    const D = window.__swarfDraw;
    if (D && D.state()) { D.close(true); if (D.state()) return; }
    // a part marked tipped over that lies flat after all is lined up again
    try { if (D && D.settleTilted) D.settleTilted(); } catch (e) { console.warn('swarf tex: settle', e); }
    const dev = a.conf.get().device || {};
    const parts = [];
    unknownFills = 0;
    for (const w of a.widgets.all()) {
      if (w.track && w.track.synth) continue;
      const { loops, drawn: fromDrawing, face } = localLoops(w);
      const drawn = fromDrawing || !!face;      // its outline is known (a drawing or its top face)
      const pos = [w.track.pos.x, w.track.pos.y];
      const b = [Infinity, Infinity, -Infinity, -Infinity];
      for (const L of loops) for (const q of L) { b[0] = Math.min(b[0], q[0]); b[1] = Math.min(b[1], q[1]); b[2] = Math.max(b[2], q[0]); b[3] = Math.max(b[3], q[1]); }
      parts.push({ w, name: nameOf(w), pos, loops, drawn, box: b, ...sizeOf(w), tilted: !!(w.meta && w.meta.tilted), marks: (w.meta && Array.isArray(w.meta.tex) ? w.meta.tex : []).filter(m => faceUp(w, m)).map(loadMark), dormant: (w.meta && Array.isArray(w.meta.tex) ? w.meta.tex : []).filter(m => !faceUp(w, m)), dirty: false });
    }
    // 12 mm, or 1/2 in when the units are inches (never 0.472 in)
    const brush0 = LEN.unit() === 'in' ? 12.7 : 12;
    let brush = brush0;
    try { brush = parseFloat(localStorage.getItem(BRUSH)) || brush0; } catch (e) { /* private */ }
    S = { parts, bed: [dev.bedWidth || 600, dev.bedDepth || 600], sel: -1, mark: -1, tool: 'select', brush, drag: null, hover: null, undo: [] };
    build();
    const picked = a.selection.widgets ? a.selection.widgets() : [];
    const i = parts.findIndex(p => picked.includes(p.w));
    if (i >= 0) { S.sel = i; S.mark = parts[i].marks.length ? 0 : -1; }
    // a picked part with no mark yet: the rectangle is on, so the first drag marks it
    if (i >= 0 && !parts[i].marks.length) S.tool = 'rect';
    fit();
    say(!parts.length ? 'No parts yet: import one, make a shape or draw one, then come back to mark it.'
      : S.sel >= 0 ? (S.tool === 'rect' ? `${parts[S.sel].name} is picked: drag a rectangle on it, or pick the brush or the ellipse.` : `${parts[S.sel].name} is picked: paint on it with the brush, or drag a rectangle or an ellipse.`)
        : 'Pick a part, then mark it: the brush paints, the rectangle and ellipse drag out, a region fills its top.');
    if (unknownFills) say(`${unknownFills === 1 ? 'A mark has' : unknownFills + ' marks have'} a pattern from a newer swarf: shown as the plain one of its kind. Done keeps the change; cancel leaves the file's as it was.`);
    render();
    imagesSoon();
    checkSoon();
  }

  function build() {
    const el = document.createElement('div');
    el.id = 'swarf-draw';                         // DRAW's board, its look in every skin
    el.className = 'sd-tex';
    const btn = t => `<button data-tool="${t}" title="${esc(TOOLS[t])}">${WORD[t]}</button>`;
    el.innerHTML = `
      <svg id="tx-svg" tabindex="0"></svg>
      <div class="sd-bar">
        ${['select', 'brush', 'erase', 'rect', 'ellipse', 'region', 'points'].map(btn).join('')}
        <span class="tx-bsize" id="tx-bsize-wrap" title="across the brush ([ and ] change it)"><input type="range" id="tx-bslide" class="sd-slide" min="0" max="1" step="0.001" aria-label="brush size"><input id="tx-bsize" inputmode="text"><span class="u"></span></span>
        <span class="sd-sep"></span>
        <button id="tx-undo" title="undo (⌘Z)">undo</button>
        <button id="tx-clear" title="remove the marks on the picked part, or every part">clear</button>
        <button id="tx-fit" title="show the parts, or the whole bed (F)">fit</button>
        <span class="sd-grow"></span>
        <button id="tx-cancel" title="close without changing the marks (press twice)">cancel</button>
        <button id="tx-done" class="sd-go" title="keep the marks and close">done</button>
      </div>
      <div class="sd-card" id="tx-card"></div>
      <p class="sd-say" id="tx-say"></p>`;
    (document.getElementById('app') || document.body).append(el);
    // swarf-draw-open: everything that steps aside for DRAW steps aside for TEX too
    document.body.classList.add('swarf-draw-open', 'swarf-tex-open');
    ui.el = el; ui.svg = $('tx-svg'); ui.card = $('tx-card');
    for (const b of el.querySelectorAll('[data-tool]')) b.onclick = () => setTool(b.dataset.tool);
    $('tx-undo').onclick = undo;
    $('tx-clear').onclick = () => { clearMarks(); ui.svg.focus(); };
    const bs = $('tx-bsize');
    const takeBrush = () => { const v = LEN.parse(bs.value); if (!(v >= 0.5)) { say('Give the brush at least 0.5 mm across.'); return; } S.brush = r3(v); try { localStorage.setItem(BRUSH, String(S.brush)); } catch (e) { /* private */ } render(); };
    bs.onkeydown = e => { e.stopPropagation(); if (e.key === 'Enter') { bs.dataset.took = bs.value; takeBrush(); bs.blur(); ui.svg.focus(); } if (e.key === 'Escape') { bs.dataset.took = bs.value; render(); ui.svg.focus(); } };
    bs.onchange = () => { if (bs.dataset.took !== bs.value) takeBrush(); };
    // the brush slider: 0.5 mm to 100 mm on a log scale, live while it moves
    const bsl = $('tx-bslide');
    bsl.oninput = () => { S.brush = r3(BR0 * Math.pow(BR1 / BR0, +bsl.value)); bs.value = LEN.fld(S.brush); render(); };
    bsl.onchange = () => { try { localStorage.setItem(BRUSH, String(S.brush)); } catch (e) { /* private */ } ui.svg.focus(); };
    bsl.onkeydown = e => e.stopPropagation();
    // a unit changed in cam: the card and the bar say it, and no stale line stays
    S.onUnits = () => setTimeout(() => { if (S) { say(''); render(); } }, 0);
    // (api(), not a: build has no a, and the ReferenceError hid in this catch since r2 N5)
    try { const u = api().ui.units; if (u) u.addEventListener('change', S.onUnits); } catch (e) { /* no units control */ }
    $('tx-fit').onclick = () => { fit(!S.whole); render(); ui.svg.focus(); };
    // cancel with changes asks once, as Esc does (never throwing marks away at once)
    $('tx-cancel').onclick = () => {
      if (S.parts.some(p => p.dirty) && !(S.cancelAt && performance.now() - S.cancelAt < 4000)) {
        S.cancelAt = performance.now();
        say('Press cancel again to throw away your changes, or done to keep them.');
        return;
      }
      close(false);
    };
    $('tx-done').onclick = () => close(true);
    ui.svg.addEventListener('pointerdown', down);
    ui.svg.addEventListener('pointermove', move);
    ui.svg.addEventListener('pointerup', up);
    ui.svg.addEventListener('pointerleave', () => { if (S && !S.drag) { S.hover = null; render(); } });
    ui.svg.addEventListener('wheel', wheel, { passive: false });
    ui.card.addEventListener('scroll', scrollCue);
    window.addEventListener('keydown', key, true);
    window.addEventListener('keypress', hush, true);
    window.addEventListener('resize', render);
    ui.svg.focus();
  }

  // done (apply) or cancel: either way TEX closes. Done never keeps you in TEX (a mode may
  // adapt, never trap): what it could not do, it says after.
  // quiet: the next mode speaks instead (make it a part / a hole: DRAW says what happens to the mark)
  function close(apply, quiet) {
    pocketVisit = false;
    if (!S) return;
    let said = '';
    if (apply) { try { said = commit(); } catch (e) { console.warn('swarf tex', e); said = `The marks could not all be kept: ${e.message || e}.`; } }
    window.removeEventListener('keydown', key, true);
    window.removeEventListener('keypress', hush, true);
    window.removeEventListener('resize', render);
    clearTimeout(S.checkT); clearTimeout(S.imgT);
    try { const u = api() && api().ui.units; if (u && S.onUnits) u.removeEventListener('change', S.onUnits); } catch (e) { /* gone */ }
    ui.el.remove();
    document.body.classList.remove('swarf-draw-open', 'swarf-tex-open');
    S = null;
    const a = api();
    // back in cam with the parts in view (a camera left inside a part stays there)
    try { if (a && a.reveal) a.reveal(); } catch (e) { /* no view */ }
    if (said && a && !quiet) a.show.alert(said, 10);
  }

  // ── view (as DRAW's): mm on the bed to px on the board ──
  function fit(whole) {
    let b = null;
    if (!whole && S.parts.length) {
      b = [Infinity, Infinity, -Infinity, -Infinity];
      for (const p of S.parts) { b[0] = Math.min(b[0], p.box[0] + p.pos[0]); b[1] = Math.min(b[1], p.box[1] + p.pos[1]); b[2] = Math.max(b[2], p.box[2] + p.pos[0]); b[3] = Math.max(b[3], p.box[3] + p.pos[1]); }
      const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2, h = Math.max(100, (b[2] - b[0]) * 0.62, (b[3] - b[1]) * 0.62);
      b = [cx - h, cy - h, cx + h, cy + h];
    }
    Board.view(S, ui.svg, b, 306, whole);
  }
  const sx = x => S.ox + x * S.k, sy = y => S.oy - y * S.k;
  const toMM = e => Board.toMM(S, ui.svg, e);

  // ── the marks as pictures: the texture carved into the part's own surface, in every skin ──
  // The part's fill over the bed is the surface; a bounded range around it (never near-black, never
  // white) shades the carving, so a mark reads alike in wet plastic, classic and swarf.
  function skinColors() {
    if (S.colors) return S.colors;
    const rgba = (el, prop) => { const m = /(\d+(?:\.\d+)?)[, ]+(\d+(?:\.\d+)?)[, ]+(\d+(?:\.\d+)?)(?:[, /]+(\d*\.?\d+))?/.exec(el ? getComputedStyle(el)[prop] : ''); return m ? [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]] : null; };
    const on = ui.svg.querySelector('.sd-part.on') || ui.svg.querySelector('.sd-part'), bedEl = ui.svg.querySelector('.sd-bed');
    const line = (rgba(on, 'stroke') || [242, 237, 228, 1]).slice(0, 3), bed = (rgba(bedEl, 'fill') || [26, 23, 22, 1]).slice(0, 3);
    const fill = rgba(on, 'fill') || [128, 128, 128, 0.2];
    const base = bed.map((b, i) => b + (fill[i] - b) * fill[3]);
    const light = (0.2126 * base[0] + 0.7152 * base[1] + 0.0722 * base[2]) / 255 > 0.5;
    const lo = base.map(c => Math.round(c * (light ? 0.64 : 0.55)));
    const hi = base.map(c => Math.round(c + (255 - c) * (light ? 0.16 : 0.3)));
    const c = { line, bed, base, lo, hi };
    if (on) S.colors = c;
    return c;
  }
  // mode: 'mask' (the painted area only, while painting is not shaded), 'coarse' (shaded, small:
  // under the brush every frame), 'full' (shaded, when the board rests). The picked mark's edge
  // comes along as a path for the board to dash over it.
  const RANK = { mask: 0, coarse: 1, full: 2 };
  function markImage(part, m, mode) {
    const g = m.region;
    if (m.img && m.img.ver === m.ver && RANK[m.img.mode] >= RANK[mode]) return m.img;
    let i0 = Infinity, j0 = Infinity, i1 = -1, j1 = -1;
    for (let j = 0; j < g.ny; j++) { const row = j * g.nx; for (let i = 0; i < g.nx; i++) if (g.data[row + i]) { if (i < i0) i0 = i; if (i > i1) i1 = i; if (j < j0) j0 = j; if (j > j1) j1 = j; } }
    if (i1 < 0) return (m.img = { ver: m.ver, mode, href: null });
    const cap = mode === 'coarse' ? 20000 : 90000;
    const q = Math.max(1, Math.ceil(Math.sqrt((i1 - i0 + 1) * (j1 - j0 + 1) / cap)));
    const W = Math.ceil((i1 - i0 + 1) / q), H = Math.ceil((j1 - j0 + 1) / q), res = g.res * q;
    const uL = g.x0 + i0 * g.res, vT = g.y0 + (j1 + 1) * g.res;
    const cell = (u, v) => { const i = Math.floor((u - g.x0) / g.res), j = Math.floor((v - g.y0) / g.res); return i >= 0 && j >= 0 && i < g.nx && j < g.ny && g.data[j * g.nx + i]; };
    let hf = null, dmax = 1;
    if (mode !== 'mask') {
      const s = T().xfScale(m.xf);
      const tex = T().markTexture({ region: g, xf: m.xf, fill: m.fill, drawn: m.drawn }, { part: part.loops, maxDepth: part.thick });
      if (tex) { const A = m.xf; hf = (u, v) => tex.h(A[0] * u + A[1] * v + A[4], A[2] * u + A[3] * v + A[5]); dmax = Math.max(0.5, tex.depth); }
    }
    const Hs = new Float32Array(W * H), In = new Uint8Array(W * H);
    for (let pj = 0; pj < H; pj++) for (let pi = 0; pi < W; pi++) {
      const u = uL + (pi + 0.5) * res, v = vT - (pj + 0.5) * res, k = pj * W + pi;
      In[k] = cell(u, v) && onPart(T().xfApply(m.xf, u, v), part.loops) ? 1 : 0;
      if (hf && In[k]) Hs[k] = hf(u, v);
    }
    const { line, lo, hi } = skinColors();
    const can = document.createElement('canvas'); can.width = W; can.height = H;
    const ctx = can.getContext('2d'), img = ctx.createImageData(W, H);
    const D = hf ? T().shadeHeight(Hs, W, H, res, { lo, hi }, In, dmax) : null;
    let edge = '';
    for (let pj = 0; pj < H; pj++) for (let pi = 0; pi < W; pi++) {
      const k = pj * W + pi, o = k * 4;
      if (!In[k]) continue;
      if (D) { img.data[o] = D[o]; img.data[o + 1] = D[o + 1]; img.data[o + 2] = D[o + 2]; img.data[o + 3] = 240; }
      else { for (let c = 0; c < 3; c++) img.data[o + c] = (lo[c] + hi[c]) >> 1; img.data[o + 3] = 170; }
      // the boundary: half strength, so the carving's own shading carries the edge
      const l = pi === 0 || !In[k - 1], r = pi === W - 1 || !In[k + 1], t = pj === 0 || !In[k - W], b = pj === H - 1 || !In[k + W];
      if (l || r || t || b) { for (let c = 0; c < 3; c++) img.data[o + c] = (img.data[o + c] + line[c]) >> 1; img.data[o + 3] = 255; }
      const x0 = pi * res, x1 = x0 + res, y0 = pj * res, y1 = y0 + res;
      if (l) edge += `M${x0},${y0}V${y1}`;
      if (r) edge += `M${x1},${y0}V${y1}`;
      if (t) edge += `M${x0},${y0}H${x1}`;
      if (b) edge += `M${x0},${y1}H${x1}`;
    }
    ctx.putImageData(img, 0, 0);
    return (m.img = { ver: m.ver, mode: hf ? mode : 'mask', href: can.toDataURL(), uL, vT, w: W * res, h: H * res, edge });
  }
  // the marks' pictures are made fine when the board rests
  function imagesSoon() {
    clearTimeout(S.imgT);
    S.imgT = setTimeout(() => { if (!S) return; for (const p of S.parts) for (const m of p.marks) markImage(p, m, 'full'); render(); }, 220);
  }
  // a pierce mark's cuts over it: slots a bit wide, holes their size
  function cutsSVG(p, m) {
    if (!(m.cuts && m.cuts.ver === m.ver)) {
      let c = null;
      try { c = T().pierceCuts({ region: m.region, xf: m.xf, fill: m.fill }, { thickness: p.thick, part: p.loops }); } catch (e) { console.warn('swarf tex', e); }
      m.cuts = { ver: m.ver, c };
    }
    const c = m.cuts.c, k = S.k;
    if (!c) return '';
    const X = x => sx(x + p.pos[0]), Y = y => sy(y + p.pos[1]);
    let d = '';
    for (const q of c.slots) d += `M${X(q.a[0])},${Y(q.a[1])}L${X(q.b[0])},${Y(q.b[1])}`;
    let o = d ? `<path class="tx-cut" d="${d}" style="stroke-width:${Math.max(1, c.width * k)}px"/>` : '';
    for (const h of c.holes) o += `<circle class="tx-cut tx-hole" cx="${X(h.x)}" cy="${Y(h.y)}" r="${Math.max(0.5, h.d / 2 * k)}"/>`;
    return o;
  }
  // ── points: the picked mark's edge as Pgon's and MASQ's region curve (swarf-tex-core fitCurves) ──
  function curveOf(m) {
    if (!(m.curve && m.curve.ver === m.ver)) {
      const count = m.curve && m.curve.count;
      const fit = count ? T().fitCurves(m.region, { count }) : T().fitCurves(m.region, { tol: 1 / T().xfScale(m.xf) });
      m.curve = { ver: m.ver, count: count || Math.max(...fit.loops.map(L => L.handles.length), 4), ...fit };
      S.pts = new Set();
    }
    return m.curve;
  }
  const bedOf = (part, m, q) => { const [x, y] = T().xfApply(m.xf, q[0], q[1]); return [x + part.pos[0], y + part.pos[1]]; };
  function pointsSVG() {
    const part = curPart(), m = curMark();
    if (!part || !m || !markHas(m)) return '';
    const c = curveOf(m), out = [];
    S.pts = S.pts || new Set();
    c.loops.forEach(L => {
      const P = T().sampleCurve(L.handles, 12).pts.map(q => bedOf(part, m, q));
      out.push(`<path class="sd-pen tx-curve" d="M${P.map(q => `${sx(q[0])},${sy(q[1])}`).join('L')}Z"/>`);
    });
    // as DRAW: unseen rings round the points, then the points
    c.loops.forEach((L, li) => L.handles.forEach((h, i) => { const [x, y] = bedOf(part, m, h); out.push(`<circle class="sd-pthit" data-pt="${li}:${i}" cx="${sx(x)}" cy="${sy(y)}" r="9"/>`); }));
    c.loops.forEach((L, li) => L.handles.forEach((h, i) => { const [x, y] = bedOf(part, m, h), on = S.pts.has(`${li}:${i}`); out.push(`<rect class="sd-pt${on ? ' on' : ''}" data-pt="${li}:${i}" x="${sx(x) - 4}" y="${sy(y) - 4}" width="8" height="8"/>`); }));
    return out.join('');
  }
  // the curve back into the mark: from the paint's grid at the start, clipped to the part's top.
  // A curve that would cross itself leaves the paint as it was, and says so.
  function rewrite(part, m, base, curve, dragging) {
    const r = T().rewriteFromCurves(base, curve);
    if (!r) { say(dragging ? 'Stopped where the edge would cross itself: let go and it stays there.' : 'That would make the edge cross itself: the mark stays as it was. Move the point back, or another way.'); return false; }
    const top = onTop(part, m), g = m.region;
    for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
      const k = j * g.nx + i;
      g.data[k] = r.data[k] && top(g.x0 + (i + 0.5) * g.res, g.y0 + (j + 0.5) * g.res) ? 1 : 0;
    }
    m.ver++; part.dirty = true;
    m.curve = { ...curve, ver: m.ver };
    return true;
  }
  function pointsDown(e, p) {
    const part = curPart(), m = curMark();
    if (!part || !m || !markHas(m)) { say('Pick a mark first: its edge shows its points.'); return; }
    const c = curveOf(m), id = e.target.dataset && e.target.dataset.pt;
    const base = { ...m.region, data: m.region.data.slice() }, start = clone({ loops: c.loops, count: c.count });
    if (id) {
      if (e.shiftKey) { S.pts.has(id) ? S.pts.delete(id) : S.pts.add(id); render(); return; }
      if (!S.pts.has(id)) S.pts = new Set([id]);
      snap();
      S.drag = { kind: 'pt', part, m, base, start, at: toMark(part, m, p), moved: false };
      ui.svg.setPointerCapture(e.pointerId);
      return;
    }
    // a click by the edge adds a point there
    const q = toMark(part, m, p), near = T().nearestOnCurves(c, q[0], q[1]);
    if (near && near.d * T().xfScale(m.xf) * S.k <= 8) {
      snap();
      const L = start.loops[near.loop];
      L.handles.splice(near.span + 1, 0, near.p);
      if (rewrite(part, m, base, start)) { S.pts = new Set([`${near.loop}:${near.span + 1}`]); say('A point added: drag it.'); } else S.undo.pop();
      render(); imagesSoon(); checkSoon();
      return;
    }
    // drag across points to pick them
    S.drag = { kind: 'ptbox', at: p, shift: e.shiftKey };
    ui.svg.setPointerCapture(e.pointerId);
  }
  function pointsMove(p, d) {
    if (d.kind === 'ptbox') { S.box = [d.at, p]; render(); return; }
    const q = toMark(d.part, d.m, p), dx = q[0] - d.at[0], dy = q[1] - d.at[1];
    if (!d.moved && Math.hypot(dx, dy) * T().xfScale(d.m.xf) * S.k < 2) return;
    d.moved = true;
    const curve = clone(d.start);
    for (const id of S.pts) { const [li, i] = id.split(':').map(Number), h = curve.loops[li] && curve.loops[li].handles[i]; if (h) { h[0] += dx; h[1] += dy; } }
    // a curve that would cross is not taken: the mark stays at the last place that did not
    d.bad = !rewrite(d.part, d.m, d.base, curve, true);
    renderSoon();
  }
  function pointsUp(d) {
    if (d.kind === 'ptbox') {
      const b = S.box; S.box = null;
      const part = curPart(), m = curMark();
      if (!b || !m) { render(); return; }
      if (!d.shift) S.pts = new Set();
      const x0 = Math.min(b[0][0], b[1][0]), x1 = Math.max(b[0][0], b[1][0]), y0 = Math.min(b[0][1], b[1][1]), y1 = Math.max(b[0][1], b[1][1]);
      curveOf(m).loops.forEach((L, li) => L.handles.forEach((h, i) => { const [x, y] = bedOf(part, m, h); if (x >= x0 && x <= x1 && y >= y0 && y <= y1) S.pts.add(`${li}:${i}`); }));
      render(); return;
    }
    if (!d.moved) { S.undo.pop(); render(); return; }
    // a drag that ended crossed lands where it last did not (rewrite kept that), and says so
    if (d.bad) say('The point stopped where the edge would have crossed itself.');
    render(); imagesSoon(); checkSoon();
  }
  function pointsDelete() {
    const part = curPart(), m = curMark();
    if (!m || !S.pts.size) return false;
    const c = clone({ loops: curveOf(m).loops, count: m.curve.count });
    const base = { ...m.region, data: m.region.data.slice() };
    const gone = {};
    for (const id of S.pts) { const [li, i] = id.split(':').map(Number); (gone[li] = gone[li] || new Set()).add(i); }
    c.loops = c.loops.map((L, li) => ({ ...L, handles: L.handles.filter((_, i) => !(gone[li] && gone[li].has(i))) }));
    if (c.loops.some(L => L.handles.length < 3)) { say('An edge needs at least three points.'); return true; }
    snap();
    if (rewrite(part, m, base, c)) { S.pts = new Set(); say('Points removed.'); } else S.undo.pop();
    render(); imagesSoon(); checkSoon();
    return true;
  }
  // ── a mark made into DRAW geometry: a part of its own, or a hole through its part ──
  // The outline is handed to DRAW (its own hole path: a hole inside, a notch across the edge), and
  // DRAW's done makes it. The mark goes when that outline is made, since it is the part's shape now
  // (a texture left on a hole would cut air); cancel in DRAW and the mark stays as it was.
  function makeOutline(part, m, as) {
    const C = T(), c = curveOf(m);
    if (!c.loops.length) return say('Paint the mark first: an outline comes from its edge.');
    if (C.curvesCross(c)) return say('The mark\'s edge crosses itself: fix its points first (points, H).');
    const a = api(), ops = a.conf.get().process.ops || [], tools = a.conf.get().tools || [];
    const cut = ops.find(o => o && (o.type === 'outline' || o.type === 'rough')), tool = cut && tools.find(t => t.id === cut.tool);
    const bit = tool ? (tool.metric ? 1 : 25.4) * (tool.flute_diam || 0.25) : 6.35;
    const reach = C.insideReach(m.region) * C.xfScale(m.xf);
    if (reach * 2 < bit * 1.05) return say(`The mark is too narrow for the ${tool ? tool.name : '1/4 in'} bit (${LEN.prose(bit)}) that cuts the outline: make it wider first.`);
    const loops = c.loops.map(L => C.sampleCurve(L.handles, 12).pts.map(q => bedOf(part, m, q)));
    const w = part.w, name = `${m.made || 'mark'} from ${part.name}`;
    // DRAW says what becomes of the mark; TEX's count would include the one leaving
    close(true, true);
    const D = window.__swarfDraw;
    if (!D) return;
    D.open();
    const said = D.adopt({ widget: w, loops, as, name, markId: m.id });
    if (D.say) D.say(said);
  }
  // ── the part as a mesh with its marks, for rendering (worked out in the worker) ──
  function saveMesh(part) {
    const w = texWorker(), cut = !!S.meshCut, fmt = S.meshFmt || 'stl', res = S.meshRes || T().autoMeshRes(part.loops);
    const marks = part.marks.filter(markHas).map(m => ({ id: m.id, region: m.region, xf: m.xf, fill: m.fill }));
    const name = `${part.name}${cut ? ' as cut' : ''}`;
    say(`Making ${name} as a mesh…`);
    // TEX may be shut by the time the worker answers: the file still comes, said as a notice
    const tell = t => { if (S) say(t); else { const a = api(); if (a) a.show.alert(t, 8); } };
    const done = r => {
      if (r.error) return tell(`The mesh could not be made: ${r.error}.`);
      const blob = r.buf ? new Blob([r.buf], { type: r.glb ? 'model/gltf-binary' : 'model/stl' }) : new Blob([r.text], { type: 'text/plain' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = `${name}.${fmt}`;
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      if (S) S.lastMesh = { name: a.download, bytes: blob.size, triangles: r.triangles, check: r.check };
      tell(`Saved ${a.download}: ${r.triangles} triangles, ${r.check && r.check.watertight ? 'a closed solid' : 'NOT closed'}, in mm.`);
    };
    const ask = { kind: 'mesh', loops: part.loops, thickness: part.thick, marks, res, cut, format: fmt, name };
    if (w) { const id = ++asked; pending.set(id, done); w.postMessage({ id, ...ask }); return; }
    try { done(T().meshFile(ask)); } catch (e) { done({ error: e.message || String(e) }); }
  }
  // fewer or more points: fitted again from the paint
  function pointsCount(n) {
    const m = curMark();
    if (!m) return;
    n = Math.max(4, Math.min(200, Math.round(n)));
    m.curve = { ver: -1, count: n };
    curveOf(m);
    render();
  }
  // while painting: one redraw a frame, the stroke's mark shaded coarse under the brush
  function renderSoon() {
    if (S.raf) return;
    S.raf = requestAnimationFrame(() => { if (!S) return; S.raf = 0; render(); });
  }

  function render() {
    if (!S) return;
    const k = S.k, out = [];
    // the ground as DRAW's: the bed, a 10 mm / 100 mm grid, its size, the origin, a scale bar
    out.push(...Board.ground(S, ui.svg, false));
    S.parts.forEach((p, pi) => {
      const d = p.loops.map(L => 'M' + L.map(q => `${sx(q[0] + p.pos[0])},${sy(q[1] + p.pos[1])}`).join('L') + 'Z').join('');
      out.push(`<path class="sd-part${pi === S.sel ? ' on' : ''}" data-part="${pi}" d="${d}"><title>${esc(p.name)}${p.drawn ? '' : ' (its box: it has no drawing)'}</title></path>`);
    });
    // the marks over their parts; the picked one's edge dashed over it
    const painting = S.drag && S.drag.kind === 'paint' ? S.drag.t.m : null;
    let picked = '';
    S.parts.forEach((p, pi) => p.marks.forEach((m, mi) => {
      const im = markImage(p, m, m === painting ? 'coarse' : 'mask');
      if (!im.href) return;
      const A = m.xf;
      const e = S.ox + k * (p.pos[0] + A[4] + A[0] * im.uL + A[1] * im.vT), f = S.oy - k * (p.pos[1] + A[5] + A[2] * im.uL + A[3] * im.vT);
      const tf = `matrix(${k * A[0]},${-k * A[2]},${-k * A[1]},${k * A[3]},${e},${f})`;
      const on = pi === S.sel && mi === S.mark;
      out.push(`<image class="tx-mark${on ? ' on' : ''}" data-part="${pi}" data-mark="${mi}" href="${im.href}" width="${im.w}" height="${im.h}" preserveAspectRatio="none" transform="${tf}" style="pointer-events:none"/>`);
      if (on && im.edge) picked = `<path class="sd-box tx-edge" d="${im.edge}" transform="${tf}"/>`;
      if (m.fill.fill === 'pierce') out.push(cutsSVG(p, m));
    }));
    out.push(picked);
    if (S.tool === 'points') out.push(pointsSVG());
    if (S.box) {
      const [a, b] = S.box;
      const x = Math.min(sx(a[0]), sx(b[0])), y = Math.min(sy(a[1]), sy(b[1])), w = Math.abs(a[0] - b[0]) * k, h = Math.abs(a[1] - b[1]) * k;
      out.push(S.tool === 'ellipse' ? `<ellipse class="sd-box" cx="${x + w / 2}" cy="${y + h / 2}" rx="${w / 2}" ry="${h / 2}"/>` : `<rect class="sd-box" x="${x}" y="${y}" width="${w}" height="${h}"/>`);
    }
    // the brush: its size, and inside it where the soft edge reaches full depth
    if (S.hover && (S.tool === 'brush' || S.tool === 'erase')) {
      const r = S.brush / 2 * k, m = curMark(), fade = m ? m.fill.fade || 0 : 0;
      const er = S.tool === 'erase' || S.alt;
      out.push(`<circle class="${er ? 'sd-box' : 'sd-pen'} tx-brush" cx="${sx(S.hover[0])}" cy="${sy(S.hover[1])}" r="${r}"/>`);
      if (!er && fade > 0 && fade * k < r - 2) out.push(`<circle class="sd-ctl tx-brush" cx="${sx(S.hover[0])}" cy="${sy(S.hover[1])}" r="${r - fade * k}"/>`);
    }
    ui.svg.innerHTML = out.join('');
    for (const b of ui.el.querySelectorAll('[data-tool]')) b.classList.toggle('on', b.dataset.tool === S.tool);
    $('tx-undo').disabled = !S.undo.length;
    $('tx-clear').disabled = !clearable().length;
    const bwrap = $('tx-bsize-wrap'), bin = $('tx-bsize');
    bwrap.style.display = S.tool === 'brush' || S.tool === 'erase' ? '' : 'none';
    if (document.activeElement !== bin) { bin.value = LEN.fld(r3(S.brush)); bwrap.querySelector('.u').textContent = LEN.unit(); }
    const bsl = $('tx-bslide');
    if (document.activeElement !== bsl) bsl.value = String(Math.log(Math.min(BR1, Math.max(BR0, S.brush)) / BR0) / Math.log(BR1 / BR0));
    if (!S.drag) card();
  }

  const curPart = () => S.parts[S.sel];
  const curMark = () => { const p = curPart(); return p && p.marks[S.mark]; };
  // a mark's name: how it was made and its size on the part ("2 · ellipse 40 × 23 mm")
  function markName(m, i) {
    const im = m.img && m.img.href ? m.img : null, s = T().xfScale(m.xf);
    const w = im ? im.w * s : 0, h = im ? im.h * s : 0, inch = LEN.unit() === 'in';
    const n = v => (inch ? +(v / 25.4).toFixed(1) : Math.round(v));
    if (m.drawn && m.drawn.name && T().drawnIntact(m)) return `${i + 1} · ${m.drawn.name}`;
    return `${i + 1} · ${m.made || 'mark'}${im ? ` ${n(w)} × ${n(h)} ${inch ? 'in' : 'mm'}` : ''}`;
  }

  // a kerfed board from the side, to its numbers: the board, the kerfs a bit wide at their pitch, the
  // skin left under them, and the arc it bends to (skin outside)
  function kerfPicture(part, f, pr) {
    const lib = T().fillTool(f), w = lib.diameter, Tb = part.thick || 19, skin = Math.min(Math.max(0, pr.skin), Tb);
    const pitch = T().kerfPitch(w, Tb, skin, pr.radius);
    // room kept right of the board for its "skin" label (a long board would clip it to "sk")
    const W = 240, H = 56, k = Math.min(3, (H - 28) / Tb), x0 = 10, y0 = 4, n = Math.max(2, Math.min(8, Math.floor((W - 54) / Math.max(1, pitch * k))));
    const span = Math.min(W - 44, n * pitch * k + w * k);
    let kerfs = '';
    for (let i = 0; i < n; i++) { const x = x0 + w * k / 2 + i * pitch * k + pitch * k / 2; kerfs += `<rect x="${(x - w * k / 2).toFixed(1)}" y="${y0}" width="${Math.max(1, w * k).toFixed(1)}" height="${((Tb - skin) * k).toFixed(1)}"/>`; }
    const by = y0 + Tb * k;
    return `<div class="tx-kerfpic" title="from the side: kerfs every ${esc(says(`⟦${pitch}⟧`))}, ${skin > 0 ? `${esc(says(`⟦${skin}⟧`))} of skin left` : 'right through'}">
      <svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true"><rect class="tx-kp-board" x="${x0}" y="${y0}" width="${span.toFixed(1)}" height="${(Tb * k).toFixed(1)}"/><g class="tx-kp-kerf">${kerfs}</g>
      <path class="tx-kp-arc" d="M${x0},${by + 6} Q${x0 + span / 2},${by + 6 + Math.min(10, 600 / pr.radius)} ${x0 + span},${by + 6}"/>
      <text class="tx-kp-t" x="${x0 + span + 4}" y="${y0 + Tb * k - 1}">skin</text><text class="tx-kp-t" x="${x0 + span / 2 - 14}" y="${H - 2}">bends this way</text></svg></div>`;
  }
  // a pattern said in a sentence: "Ocean waves: a sum of wave trains…" (a capital mid-line)
  const patSaid = p => `${p.label.charAt(0).toUpperCase()}${p.label.slice(1)}: ${p.blurb.charAt(0).toLowerCase()}${p.blurb.slice(1)}`;
  // the patterns as swatches, in the skin's colors, made once a visit
  function swatchHref(id) {
    S.sw = S.sw || {};
    if (S.sw[id]) return S.sw[id];
    const N = 48, { lo, hi } = skinColors();
    const can = document.createElement('canvas'); can.width = N; can.height = N;
    const ctx = can.getContext('2d'), img = ctx.createImageData(N, N);
    img.data.set(T().swatch(id, N, { lo, hi }));
    ctx.putImageData(img, 0, 0);
    return (S.sw[id] = can.toDataURL());
  }

  // the picture fill's tile shown 2 x 2, so a seam (if any) shows where the copies meet
  function pictureHref(f) {
    const C = T(), pr = { ...C.defaults('picture'), ...(f.params || {}) };
    const Fd = C.pictureField(pr.img, { lighting: pr.lighting, seam: pr.seam, contrast: pr.contrast });
    const key = `${pr.lighting}|${pr.seam}|${pr.contrast}|${pr.deep}`;
    S.picHref = S.picHref || new Map();
    let byPic = S.picHref.get(Fd);
    if (byPic && byPic[key]) return byPic[key];
    const N = 96, half = N / 2, { lo, hi } = skinColors(), dark = pr.deep !== 'light';
    const can = document.createElement('canvas'); can.width = N; can.height = N;
    const ctx = can.getContext('2d'), img = ctx.createImageData(N, N);
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const fx = (i % half) / half * Fd.w, fy = (j % half) / half * Fd.h, v = Fd.F[Math.min(Fd.h - 1, fy | 0) * Fd.w + Math.min(Fd.w - 1, fx | 0)];
      const t = dark ? v : 1 - v, o = (j * N + i) * 4;
      img.data[o] = lo[0] + (hi[0] - lo[0]) * t; img.data[o + 1] = lo[1] + (hi[1] - lo[1]) * t; img.data[o + 2] = lo[2] + (hi[2] - lo[2]) * t; img.data[o + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    if (!byPic) { if (S.picHref.size > 8) S.picHref.delete(S.picHref.keys().next().value); S.picHref.set(Fd, (byPic = {})); }
    return (byPic[key] = can.toDataURL());
  }
  const SEAM_SAID = { tiles: 'it already tiles', blend: 'edges blended so it tiles', mirror: 'mirrored so it tiles', none: 'repeated as it is: a seam may show' };
  function pictureRow(img) {
    const m = curMark(), f = m && m.fill;
    if (!f) return '';
    const Fd = T().pictureField(img, { lighting: (f.params || {}).lighting, seam: (f.params || {}).seam, contrast: (f.params || {}).contrast });
    const name = img && img.name ? img.name : 'a sample: bring your own';
    return `<div class="sd-row tx-picrow" title="four tiles of the picture; dark cuts deep. Drop a picture here">`
      + `<img class="tx-picprev" alt="" src="${pictureHref(f)}"><span class="tx-picname">${esc(name)}<br><span class="u">${esc(SEAM_SAID[Fd.seam] || '')}</span></span>`
      + `<span class="tx-picbtns"><button id="tx-pic-load" title="a PNG, JPEG or WebP: photo, scan or swatch">picture…</button>`
      + `<button id="tx-pic-fit" title="the tile sized so its finest detail suits the ${esc(bitName(f))}">fit to bit</button></span></div>`;
  }
  // a picture file -> the picture fill (the mark becomes a picture if it was another pattern), sized for its bit
  async function importPicture(file) {
    const m = curMark(), part = curPart(), C = T();
    if (!m || !part || !m.fill || m.fill.fill !== 'texture') return say('Pick a texture mark first, then bring the picture.');
    if (!file || !/^image\/(png|jpe?g|webp|gif|bmp)$/i.test(file.type)) return say('That is not a picture: bring a PNG, JPEG or WebP.');
    if (file.size > 40e6) return say('That picture is over 40 MB: save a smaller copy and bring that.');
    let bmp;
    try { bmp = await createImageBitmap(file); } catch (e) { return say('That picture would not open.'); }
    // the canvas shrinks it most of the way; the core finishes with an area average
    const k = Math.min(1, 1280 / Math.max(bmp.width, bmp.height)), w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k));
    const can = document.createElement('canvas'); can.width = w; can.height = h;
    const ctx = can.getContext('2d', { willReadFrequently: true }); ctx.imageSmoothingQuality = 'high'; ctx.drawImage(bmp, 0, 0, w, h);
    if (bmp.close) bmp.close();
    let img;
    try { img = C.pictureFromPixels(ctx.getImageData(0, 0, w, h).data, w, h, { name: file.name }); } catch (e) { return say('That picture would not open.'); }
    snap();
    const f = m.fill, was = f.pattern;
    if (was !== 'picture') { f.pattern = 'picture'; f.params = C.defaults('picture'); f.depth = f.params.depth; if (!f.bitChosen) { f.tool = C.suggestBit('picture', f.params); delete f.bit; normBit(f); } }
    const pr = { ...C.defaults('picture'), ...(f.params || {}), img };
    const fit = C.pictureFit(img, C.fillTool(f), f.depth, { lighting: pr.lighting, seam: pr.seam, contrast: pr.contrast });
    f.params = { ...pr, depth: f.depth, size: fit.size, smooth: fit.smooth };
    m.ver++; part.dirty = true;
    render(); imagesSoon(); checkSoon();
    say(`${file.name}: ${SEAM_SAID[fit.seam]}; ${LEN.say(fit.size)} a tile for the ${bitName(f)}${fit.smooth ? `, smoothed ${LEN.say(fit.smooth)}: its detail is finer than the bit cuts (a 60° V-bit keeps it, slower)` : ''}.`);
  }

  // ── the card: the part › its marks › the picked mark's texture › how it is cut ──
  function card() {
    const part = curPart(), m = curMark(), C = T();
    const keepTop = ui.card.scrollTop;
    const lenRow = (word, id, v, tip, slide = '') => `<div class="sd-row${slide ? ' sd-slid' : ''}"${tip ? ` title="${esc(tip)}"` : ''}><span>${word}</span>${slide}<input id="${id}" aria-label="${esc(word)}" value="${LEN.fld(r3(v))}" inputmode="text" data-len="1"><span class="u">${LEN.unit()}</span></div>`;
    const numRow = (word, id, v, unit, tip, slide = '') => `<div class="sd-row${slide ? ' sd-slid' : ''}"${tip ? ` title="${esc(tip)}"` : ''}><span>${word}</span>${slide}<input id="${id}" aria-label="${esc(word)}" value="${esc(v)}" inputmode="decimal"><span class="u">${unit}</span></div>`;
    const selRow = (word, id, opts, v, tip) => `<div class="sd-row"${tip ? ` title="${esc(tip)}"` : ''}><span>${word}</span><select id="${id}" aria-label="${esc(word)}">${opts.map(([k, t]) => `<option value="${esc(k)}"${k === v ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select><span class="u"></span></div>`;
    const paramRow = (q, v) => {
      const id = `tx-p-${q.k}`, word = q.label.toLowerCase();
      if (q.type === 'image') return pictureRow(v);
      if (q.shuffle) return `<div class="sd-row" title="another arrangement of the same pattern"><span>${word === 'seed' ? 'arrangement' : word}</span><button id="${id}" class="tx-shuffle">shuffle</button></div>`;
      if (q.type === 'select') return selRow(word, id, q.options.map(o => [o, o]), v);
      if (q.type === 'text') return `<div class="sd-row"><span>${word}</span><input id="${id}" class="wide" value="${esc(v)}"></div>`;
      // a slider beside each ranged number, as MASQ's: it fills the field and takes it on release
      const slide = q.type === 'range' && q.max > q.min ? `<input type="range" class="sd-slide" data-for="${id}" min="${q.min}" max="${q.max}" step="${q.step || 'any'}" value="${Math.min(q.max, Math.max(q.min, +v || 0))}" aria-label="${esc(word)}">` : '';
      if (q.unit === 'mm') return lenRow(word, id, v, q.tip, slide);
      return numRow(word, id, v, q.unit === '°' || q.unit === '%' ? q.unit : '', q.tip, slide);
    };
    // a slider for a field (its id), as paramRow's
    const sl = (id, min, max, step, v, word = '') => `<input type="range" class="sd-slide" data-for="${id}" min="${min}" max="${max}" step="${step}" value="${Math.min(max, Math.max(min, +v || 0))}"${word ? ` aria-label="${esc(word)}"` : ''}>`;
    let h = '', warns = '';
    if (!part) {
      h += `<div class="sd-note">${S.parts.length ? 'Click a part to mark it.' : 'No parts on the bed yet.'}</div>`;
    } else {
      h += `<div class="sd-row tx-parthead"><span class="sd-h">${esc(part.name)}</span><button id="tx-new" title="start another mark on this part (the brush paints it)">new mark</button>${m ? '<button id="tx-del" title="remove this mark (Delete)">delete</button>' : ''}</div>`;
      // on its side: one press lays it back the way it last lay flat (swarf-board turnOf keeps that)
      if (part.tilted) h += `<div class="sd-note">On its side: marks go on the face now on top, and stay with that face.${part.dormant && part.dormant.length ? ` ${part.dormant.length === 1 ? 'A mark' : `${part.dormant.length} marks`} on another face ${part.dormant.length === 1 ? 'waits' : 'wait'} until it is on top again.` : ''}</div><div class="sd-row"><button id="tx-layflat" title="turn it back the way it last lay flat">lay it flat</button></div>`;
      else if (part.dormant && part.dormant.length) h += `<div class="sd-note">${part.dormant.length === 1 ? 'A mark' : `${part.dormant.length} marks`} on another face of this part ${part.dormant.length === 1 ? 'waits' : 'wait'} until that face is on top again.</div>`;
      if (S.tool === 'points' && m && markHas(m)) {
        const c = curveOf(m), n = c.loops.reduce((a, L) => a + L.handles.length, 0);
        h += `<div class="sd-row tx-ptsrow" title="points on the edge: fewer is smoother, more follows the paint"><span>points</span><input id="tx-npts" value="${n}" inputmode="numeric"><button id="tx-fewer" title="fewer points: smoother">fewer</button><button id="tx-more" title="more points: closer to the paint">more</button></div>`;
      }
      if (part.marks.length) h += `<div class="tx-picks">${part.marks.map((q, i) => `<button class="tx-pick${i === S.mark ? ' on' : ''}" data-mi="${i}" title="pick this mark">${esc(markName(q, i))}</button>`).join('')}</div>`;
      if (m && markHas(m) && (S.tool === 'select' || S.tool === 'points')) h += '<div class="sd-row tx-makes"><button id="tx-as-part" title="a new part from this mark\'s outline, beside this one">make it a part</button><button id="tx-as-hole" title="cut this mark\'s outline through the part, as a hole">make it a hole</button></div>';
      if (!m) h += `<div class="sd-note">${part.marks.length ? 'Pick a mark, or start a new one.' : 'Paint on the part with the brush, or drag a rectangle or an ellipse: that is the mark. Then fill it here.'}</div>`;
    }
    const expert = document.body.classList.contains('swarf-expert');
    const bitRow = f => {
      const lib = libraryBits(bitKind(f));
      const opts = lib.length ? lib.map(([t, b]) => [String(t.id), b.name]) : Object.entries(BITS).filter(([k]) => (f.fill === 'vcarve' ? k.startsWith('v') : !straight(f) || k.startsWith('flat'))).map(([k, b]) => [k, b.say]);
      return selRow('bit', 'tx-bit', opts, String(f.tool), f.fill === 'pierce' ? 'the straight bit that cuts the kerfs or holes; its width is the kerf' : f.fill === 'inlay' ? 'the straight bit that cuts the pocket: its radius rounds the inside corners, of the pocket and the plug alike' : f.fill === 'vcarve' ? 'the V-bit that carves it: 90° is wider and shallower, 60° narrower and deeper' : 'the bit that cuts it: ball for smooth hollows, V for sharp grooves');
    };
    // pierce lives in advanced mode; a pierce mark seen from basic mode can still go back to
    // texture, and says where pierce lives
    // inlay is for everyone: a pocket, and the part that fills it
    const fillRow = f => `<div class="sd-row tx-fills" title="carve the top, cut in with a V-bit, sink a pocket${expert || f.fill === 'pierce' ? ', or pierce' : ''}"><span>fill</span><button class="tx-fill${f.fill === 'texture' ? ' on' : ''}" data-fill="texture">texture</button><button class="tx-fill${f.fill === 'vcarve' ? ' on' : ''}" data-fill="vcarve">v-carve</button><button class="tx-fill${f.fill === 'inlay' ? ' on' : ''}" data-fill="inlay">inlay</button>${expert || f.fill === 'pierce' ? `<button class="tx-fill${f.fill === 'pierce' ? ' on' : ''}" data-fill="pierce">pierce</button>` : ''}</div>${expert || f.fill !== 'pierce' ? '' : '<div class="sd-note tx-adv">Pierce lives in advanced mode (view › advanced): here it can go back to texture.</div>'}`;
    if (m && m.fill.fill === 'pierce') {
      const f = m.fill, P = C.PIERCES[f.pattern], pr = { ...C.pierceDefaults(f.pattern, part.thick), ...(f.params || {}) };
      h += fillRow(f);
      h += selRow('pattern', 'tx-pat', Object.entries(C.PIERCES).map(([k, q]) => [k, q.label]), f.pattern, P.blurb);
      // the fields first, then what they make (at 720 the picture and five
      // paragraphs first would put every field below the fold); short windows fold the longer notes and put the picture after
      const compact = window.innerHeight < 820;
      if (f.pattern === 'kerf' && !compact) h += kerfPicture(part, f, pr);
      for (const q of P.params) if (q.basic) h += paramRow(q, pr[q.k]);
      h += lenRow('soft edge', 'tx-fade', f.fade || 0, 'how far in from the mark\'s edge the pattern thins out: shorter slots, smaller holes');
      h += numRow(f.pattern === 'kerf' ? 'bend line' : 'turn', 'tx-angle', r3(f.angle || 0), '°', f.pattern === 'kerf' ? 'which way the kerfs run: the part bends across them' : 'the lattice turned');
      h += bitRow(f);
      const tex = m.info && m.info.ver === m.ver ? m.info : null;
      if (!tex) h += '<div class="sd-note">Working out the cut…</div>';
      else {
        h += `<div class="sd-note">${tex.seconds > 0 ? `About ${C.formatTime(tex.seconds)} to cut.` : 'Nothing to cut yet: no cut fits in the mark (below says why).'}</div>`;
        for (const w of tex.warnings) h += `<div class="sd-note tx-warn">${esc(w)}</div>`;
        const [first, ...rest] = tex.notes;
        if (first) h += `<div class="sd-note">${esc(first)}</div>`;
        if (rest.length && compact) h += `<details class="tx-more tx-why"${S.whyOpen ? ' open' : ''}><summary>about these numbers</summary>${rest.map(n => `<div class="sd-note">${esc(n)}</div>`).join('')}</details>`;
        else for (const n of rest) h += `<div class="sd-note">${esc(n)}</div>`;
      }
      if (f.pattern === 'kerf' && compact) h += kerfPicture(part, f, pr);
      h += '<div class="sd-row"><button id="tx-svg-save" title="the cuts as an SVG in mm, for the laser">save for the laser (svg)</button></div>';
      // bridges and slots are second-order: folded, also in advanced mode
      const more = S.morePierce ?? false;
      h += `<details class="tx-more tx-more-p"${more ? ' open' : ''}><summary>more</summary>`;
      for (const q of P.params) if (!q.basic) h += paramRow(q, pr[q.k]);
      h += '</details>';
    } else if (m && m.fill.fill === 'vcarve') {
      // V-CARVE: the shape cut in by a V-bit; the words of one drawn in DRAW change there
      const f = m.fill, tex = m.info && m.info.ver === m.ver ? m.info : null;
      h += fillRow(f);
      const nw = tex ? tex.warnings.length : 0;
      h += `<div class="sd-note tx-status">${!tex ? 'Working out the cut…' : tex.seconds > 0.5 ? `About ${C.formatTime(tex.seconds)} to carve.` : 'Nothing to cut yet.'}${nw ? ` <span class="tx-warn">${nw === 1 ? 'A note' : `${nw} notes`} below.</span>` : ''}</div>`;
      h += bitRow(f);
      h += lenRow('flat depth', 'tx-limit', f.limit || 0, 'the deepest it goes: wider than that, the floor is flat. 0: as deep as the shape and the bit allow', sl('tx-limit', 0, 10, 0.1, f.limit || 0));
      if (m.drawn && C.drawnIntact(m)) h += `<div class="sd-note">Drawn in draw: open draw to change ${m.drawn.text ? 'its words' : 'its outline'}. Painting here makes it a painted mark, and its ${m.drawn.text ? 'words go' : 'outline goes'}.</div>`;
      if (tex) {
        for (const w of tex.warnings) warns += `<div class="sd-note tx-warn">${esc(w)}</div>`;
        for (const n of tex.notes) warns += `<div class="sd-note">${esc(n)}</div>`;
      }
    } else if (m && m.fill.fill === 'inlay') {
      // INLAY: the mark sunk as a flat pocket, and its plug a part of its own to cut from
      // another wood. The fields, then what they make; what to watch for at the end
      const f = m.fill, tex = m.info && m.info.ver === m.ver ? m.info : null, I = C.INLAY;
      h += fillRow(f);
      const nw = tex ? tex.warnings.length : 0;
      h += `<div class="sd-note tx-status">${!tex ? 'Working out the cut…' : tex.seconds > 0.5 ? `About ${C.formatTime(tex.seconds)} to cut the pocket.` : 'Nothing to cut yet.'}${nw ? ` <span class="tx-warn">${nw === 1 ? 'A note' : `${nw} notes`} below.</span>` : ''}</div>`;
      h += lenRow('depth', 'tx-depth', f.depth ?? I.depth, 'how deep the pocket goes, a flat floor; the plug is this thick and a little more', sl('tx-depth', 0.5, 10, 0.1, f.depth ?? I.depth));
      h += lenRow('fit gap', 'tx-gap', f.gap ?? I.gap, 'how much smaller the plug is than the pocket, all round: 0.1 mm presses in with glue; more is looser', sl('tx-gap', 0, 0.5, 0.02, f.gap ?? I.gap));
      h += lenRow('stands proud', 'tx-proud', f.proud ?? I.proud, 'the plug is this much thicker than the pocket is deep, to sand flush once it is glued in', sl('tx-proud', 0, 5, 0.1, f.proud ?? I.proud));
      h += bitRow(f);
      const plug = plugOf(part, m);
      h += f.plug === false
        ? '<div class="sd-note tx-plugsay">A plain pocket. To fill it with another wood, add a plug: a part of its own that fits it.</div><div class="sd-row"><button id="tx-plug" title="a part that fits the pocket, cut from another wood">add a plug that fits</button></div>'
        : `<div class="sd-note tx-plugsay">${plug ? `The plug is <b>${esc(nameOf(plug))}</b> on the bed. To cut it: untick ${esc(part.name)} in objects, tick the plug, set the other wood's material.` : 'Press done: the plug comes onto the bed as its own part, left out of this run, to cut from another wood.'}</div>`;
      if (tex) {
        for (const w of tex.warnings) warns += `<div class="sd-note tx-warn">${esc(w)}</div>`;
        for (const n of tex.notes) warns += `<div class="sd-note">${esc(n)}</div>`;
      }
    } else if (m) {
      const f = m.fill, P = C.PATTERNS[f.pattern], pr = { ...C.defaults(f.pattern), ...(f.params || {}) };
      const compact = window.innerHeight < 820;
      h += `${fillRow(f)}<div class="tx-sws${compact ? ' tx-compact' : ''}">${Object.entries(C.PATTERNS).map(([k, p]) => `<button class="tx-sw${k === f.pattern ? ' on' : ''}" data-pat="${k}" aria-label="${esc(p.label)}: ${esc(p.blurb)}" data-hint="${esc(compact ? p.label : patSaid(p))}"><img alt="" src="${swatchHref(k)}"><span>${esc(p.short)}</span></button>`).join('')}</div>`;
      // at 720p the swatches keep their captions on two rows of five (not ten unlabeled
      // 16 px squares); the hint line goes (the captions and the pattern select name it) and path folds into more
      if (!compact) h += `<div class="sd-note tx-swhint" id="tx-swhint">${esc(patSaid(P))}</div>`;
      // a short window keeps the captioned swatches only (the select repeats them), so the shape row fits
      if (!compact) h += selRow('pattern', 'tx-pat', Object.entries(C.PATTERNS).map(([k, p]) => [k, p.label]), f.pattern, P.blurb);
      // what it costs and what to watch for, up by the pattern where it is seen
      const tex = m.info && m.info.ver === m.ver ? m.info : null;
      // one line up here, always one line: the time, or that it is being worked out. What to watch for goes
      // below the controls, so the UI never jumps when sliders move (a warning that came and went
      // above them would move every row 35 px under the pointer)
      warns = '';
      if (tex) {
        // nothing fits (a mark narrower than the bit): say why, never "About 0 s"
        if (!(tex.seconds > 0.5)) warns += `<div class="sd-note tx-warn">Nothing to cut: the mark is too narrow for the ${esc(bitName(f))}. Paint it wider, or pick a smaller bit.</div>`;
        for (const w of tex.warnings) warns += `<div class="sd-note tx-warn">${esc(w)}</div>`;
      }
      const nw = tex ? tex.warnings.length + (tex.seconds > 0.5 ? 0 : 1) : 0;
      h += `<div class="sd-note tx-status">${!tex ? 'Working out the cut…' : tex.seconds > 0.5 ? `About ${C.formatTime(tex.seconds)} to cut.` : 'Nothing to cut yet.'}${nw ? ` <span class="tx-warn">${nw === 1 ? 'A note' : `${nw} notes`} below.</span>` : ''}</div>`;
      for (const q of P.params) if (q.basic) h += paramRow(q, pr[q.k]);
      h += lenRow('depth', 'tx-depth', f.depth, 'the deepest the texture goes below the part\'s top', sl('tx-depth', 0.2, 6, 0.1, f.depth));
      h += lenRow('soft edge', 'tx-fade', f.fade || 0, 'how far in from the mark\'s edge the texture takes to reach its full depth', sl('tx-fade', 0, 20, 0.5, f.fade || 0));
      // which way it runs, and which way up (direction; invert,
      // where background lowers and tex raises), on the front: they change the look most
      const turnRows = numRow('direction', 'tx-angle', r3(f.angle || 0), '°', 'which way the pattern runs: 0 as drawn, 90 a quarter turn', sl('tx-angle', 0, 180, 1, f.angle || 0, 'direction'))
        + selRow('relief', 'tx-relief', [['in', 'cut in'], ['up', 'stands up']], f.relief === 'up' ? 'up' : 'in', 'cut in: the pattern is carved into the top. stands up: the ground around it is cut away and the pattern is left standing');
      if (!compact) h += turnRows;
      // the edge: how the soft edge falls off, and a border band along it. A short window
      // folds direction and relief in here too, so the basic card still fits without scrolling
      const bo = { ...C.borderDefaults(), ...(f.border || {}) }, hasB = bo.style !== 'none';
      const edgeOpen = S.edgeOpen ?? hasB;
      const said = [compact && (f.angle || f.relief === 'up') ? `${f.relief === 'up' ? 'stands up' : ''}${f.angle && f.relief === 'up' ? ', ' : ''}${f.angle ? `${r3(f.angle)}°` : ''}` : '', hasB ? C.BORDER_WORDS[bo.style] : ''].filter(Boolean).join(', ');
      h += `<details class="tx-more tx-edge"${edgeOpen ? ' open' : ''}><summary>${compact ? 'shape and edge' : 'edge'}${said ? `: ${esc(said)}` : ''}</summary>`;
      if (compact) h += turnRows;
      h += selRow('falloff', 'tx-curve', Object.entries(C.CURVE_WORDS), f.curve || 'smooth', 'the shape of the soft edge, from the mark\'s edge in to full depth (with a soft edge above 0)');
      h += selRow('border', 'tx-border', Object.entries(C.BORDER_WORDS), bo.style, 'a band along the mark\'s edge, cut its own way: a groove, a bead or a row of beads, a step, a chamfer, a roundover, a cove, or a plain rim the texture stops short of');
      if (hasB) {
        h += lenRow('width', 'tx-b-width', bo.width, 'how wide the band is', sl('tx-b-width', 1, 30, 0.5, bo.width));
        if (bo.style !== 'rim') h += lenRow('depth', 'tx-b-depth', bo.depth, 'how deep the band goes below the top', sl('tx-b-depth', 0.2, 6, 0.1, bo.depth));
        if (bo.style === 'beads') h += lenRow('bead spacing', 'tx-b-pitch', bo.pitch, 'from one bead\'s middle to the next: the band\'s width makes them touch', sl('tx-b-pitch', 2, 40, 0.5, bo.pitch));
        h += lenRow('in from edge', 'tx-b-inset', bo.inset, 'how far in from the mark\'s edge the band starts; the top is left between', sl('tx-b-inset', 0, 20, 0.5, bo.inset));
        if (m.region && m.region.type === 'paint') h += selRow('along', 'tx-b-along', [['all', 'every edge, the part\'s too'], ['paint', 'only where the paint stops']], bo.along === 'paint' ? 'paint' : 'all', 'where the paint runs to the part\'s edge, the band can follow that edge too');
      }
      h += '</details>';
      h += bitRow(f);
      // relief, a floor or a border make a surface for the raster (no plunges or centerlines)
      const kind = f.relief === 'up' || f.floor > 0 || hasB ? 'surface' : P.build(C.defaults(f.pattern)).kind;
      const ok = { auto: true, raster: true, crosshatch: true, plunge: kind === 'dots', centerline: kind === 'strokes' };
      const pathRow = selRow('path', 'tx-path', Object.entries(PATHS).filter(([k]) => ok[k]).map(([k, t]) => [k, k === 'auto' && tex ? `${t}: ${PATHS[tex.strategy]}` : t]), ok[f.path] ? f.path : 'auto', 'how the bit goes over it: best picks one plunge per dot when the bit can make the dots, a V-bit along each groove, else raster');
      // how finely the raster goes: smooth to bold ridges (finer and coarser, the passes showing on purpose)
      // while the cut is worked out, the last path known decides, so the finish row neither comes nor goes
      const strat = tex ? tex.strategy : m.lastStrategy;
      const rasters = !strat || strat === 'raster' || strat === 'crosshatch';
      const finRow0 = selRow('finish', 'tx-finish', [...Object.entries(C.FINISH_WORDS), ...(f.stepover > 0 ? [['custom', `custom: ${LEN.say(f.stepover)} apart`]] : [])], f.stepover > 0 ? 'custom' : (f.finish || 'standard'), 'how close the passes run: smoother takes longer; ridged and bold leave the passes showing as part of the look');
      // always there (a row that came with a raster path moved every row under it): idle off a raster
      const finRow = rasters ? finRow0 : finRow0.replace('<select id="tx-finish"', '<select id="tx-finish" disabled title="finish sets raster spacing; this path follows the lines"');
      h += compact ? pathRow : pathRow + finRow;
      // the pattern's finer points: folded, open in advanced mode
      const more = S.more ?? document.body.classList.contains('swarf-expert');
      h += `<details class="tx-more"${more ? ' open' : ''}><summary>more</summary>`;
      if (compact) h += finRow;
      for (const q of P.params) if (!q.basic && q.k !== 'depth') h += paramRow(q, pr[q.k]);
      h += numRow('scale', 'tx-scale', r3((f.scale || 1) * 100), '%', 'the pattern larger or smaller', sl('tx-scale', 25, 400, 5, r3((f.scale || 1) * 100), 'scale'));
      h += lenRow('floor', 'tx-floor', f.floor || 0, 'the whole mark sunk this deep first, the texture on its floor (0 for none)', sl('tx-floor', 0, 8, 0.1, f.floor || 0));
      h += lenRow('grit', 'tx-grit', f.grit || 0, 'a fine, rough noise added on top (0 for none)');
      h += '</details>';
    }
    if (part && part.marks.some(markHas)) {
      const res = S.meshRes || r3(T().autoMeshRes(part.loops)), size = T().partMeshSize(part.loops, res);
      h += `<details class="tx-more tx-mesh"${S.meshOpen ? ' open' : ''}><summary>save as a mesh</summary>
        ${selRow('version', 'tx-mesh-cut', [['designed', 'as designed'], ['cut', 'as cut']], S.meshCut ? 'cut' : 'designed', 'as designed: each pattern\'s own surface; as cut: what the bits leave, as simulate shows it')}
        ${selRow('file', 'tx-mesh-fmt', [['stl', 'STL'], ['obj', 'OBJ'], ['glb', 'GLB']], S.meshFmt || 'stl', 'the part with its marks, a closed solid: STL in mm, OBJ in mm with y up, GLB (glTF) in meters with y up')}
        ${lenRow('detail', 'tx-mesh-res', res, 'the grid the top is made on: finer is closer and bigger')}
        <div class="sd-note">About ${(size.triangles / 1000).toFixed(0)} thousand triangles, ${(size.triangles * 50 / 1e6).toFixed(1)} MB as STL.</div>
        <div class="sd-row"><button id="tx-mesh-save" title="the part as a mesh with its marks, for rendering">save the part</button></div></details>`;
    }
    // what to watch for, at the card's end, so its coming and going moves no control
    if (m && m.fill.fill !== 'pierce') h += warns;
    ui.card.innerHTML = h;
    ui.card.scrollTop = keepTop;
    scrollCue();
    const rd = el => (el.dataset.len ? LEN.parse(el.value) : parseFloat(el.value));
    const bind = (id, fn) => {
      const el = $(id); if (!el) return;
      if (el.tagName === 'SELECT') { el.onchange = () => { fn(el.value, el); ui.svg.focus(); }; return; }
      if (el.tagName === 'BUTTON') { el.onclick = () => { fn(null, el); ui.svg.focus(); }; return; }
      const value = () => (el.classList.contains('wide') ? el.value : rd(el));
      // Enter takes the value at once (as DRAW's fields do); the change that follows on blur is the same one
      el.onkeydown = e => { e.stopPropagation(); if (e.key === 'Enter') { el.dataset.took = el.value; fn(value(), el); el.blur(); } if (e.key === 'Escape') { el.dataset.took = el.value; render(); ui.svg.focus(); } };
      el.onchange = () => { if (el.dataset.took === el.value) return; fn(value(), el); };
    };
    for (const r of ui.card.querySelectorAll('.sd-slide')) {
      const f = $(r.dataset.for); if (!f) continue;
      const show = () => { f.value = f.dataset.len ? LEN.fld(r3(+r.value)) : String(+r.value); };
      r.oninput = show;
      r.onchange = () => { show(); f.dispatchEvent(new Event('change')); };
      r.onkeydown = e => e.stopPropagation();
    }
    for (const b of ui.card.querySelectorAll('.tx-pick')) b.onclick = () => { S.mark = +b.dataset.mi; render(); checkSoon(); ui.svg.focus(); };
    const md = ui.card.querySelector('.tx-mesh');
    if (md) md.ontoggle = () => { if (S) { S.meshOpen = md.open; scrollCue(); } };
    bind('tx-mesh-cut', v => { S.meshCut = v === 'cut'; render(); });
    bind('tx-mesh-fmt', v => { S.meshFmt = v; render(); });
    bind('tx-mesh-res', v => { if (!(v >= 0.1)) return say('Give the detail at least 0.1 mm.'); S.meshRes = r3(v); render(); });
    const ms = $('tx-mesh-save');
    if (ms) ms.onclick = () => saveMesh(part);
    // the toggle event lands after the card is drawn, so TEX may have closed by then
    for (const det of ui.card.querySelectorAll('.tx-more')) det.ontoggle = () => {
      if (!S) return;
      if (det.classList.contains('tx-why')) S.whyOpen = det.open;
      else if (det.classList.contains('tx-edge')) S.edgeOpen = det.open;
      else if (det.classList.contains('tx-more-p')) S.morePierce = det.open; else S.more = det.open;
      scrollCue();
    };
    const lf = $('tx-layflat');
    if (lf && part) lf.onclick = () => { layFlat(part); };
    const nb = $('tx-new');
    if (nb) nb.onclick = () => { snap(); part.marks.push(newMark(part)); S.mark = part.marks.length - 1; part.dirty = true; if (S.tool === 'select') S.tool = 'brush'; say('A new mark: paint it on the part.'); render(); ui.svg.focus(); };
    for (const [id, as] of [['tx-as-part', 'part'], ['tx-as-hole', 'hole']]) { const b = $(id); if (b) b.onclick = () => { makeOutline(part, m, as); }; }
    const db = $('tx-del');
    if (db) db.onclick = () => { delMark(); ui.svg.focus(); };
    const cnt = () => (m && m.curve ? m.curve.count : 12);
    const fw = $('tx-fewer'), mo = $('tx-more');
    if (fw) fw.onclick = () => { pointsCount(cnt() * 0.75); ui.svg.focus(); };
    if (mo) mo.onclick = () => { pointsCount(cnt() * 1.35 + 1); ui.svg.focus(); };
    bind('tx-npts', v => { if (!(v >= 4)) return say('Give it at least 4 points.'); const c = m.curve, tot = c.loops.reduce((a, L) => a + L.handles.length, 0); pointsCount(c.count * v / Math.max(1, tot)); });
    if (!m) return;
    const f = m.fill;
    // every change to the fill: undoable, remembered for the next mark, the picture and checks again
    const set = (fn) => { snap(); fn(f); m.ver++; part.dirty = true; try { localStorage.setItem(FILL, JSON.stringify({ ...f, origin: [0, 0], plug: undefined })); } catch (e) { /* private */ } render(); imagesSoon(); checkSoon(); };
    const pg = $('tx-plug');
    if (pg) pg.onclick = () => { set(f => { delete f.plug; }); say('Press done: the plug comes onto the bed, left out of this run.'); ui.svg.focus(); };
    const pierce = f.fill === 'pierce';
    const pick = v => set(f => {
      if (pierce) { f.pattern = v; f.params = C.pierceDefaults(v, part.thick); return; }
      f.pattern = v; f.params = C.defaults(v); f.depth = f.params.depth; if (!PATHS[f.path]) f.path = 'auto';
      // the pattern's own bit (a V for line patterns, the ball for the rest), unless one was picked by hand
      if (!f.bitChosen) { f.tool = C.suggestBit(v, f.params); delete f.bit; normBit(f); }
    });
    for (const b of ui.card.querySelectorAll('.tx-fill')) b.onclick = () => {
      const to = b.dataset.fill;
      if (to !== f.fill) {
        snap();
        const keep = { angle: f.angle || 0, origin: f.origin, fade: to === 'texture' ? 3 : 0 };
        // an inlay's depth stays short of the board's bottom
        const inl = () => C.newInlay({ depth: Math.min(C.INLAY.depth, Math.max(0.5, r3(part.thick / 2))) });
        m.fill = normBit(to === 'pierce' ? C.newPierce('kerf', keep, part.thick) : to === 'inlay' ? inl() : to === 'vcarve' ? C.newVcarve() : { ...C.newFill('waves'), ...keep });
        m.ver++; part.dirty = true;
        say(to === 'pierce' ? 'Pierce: cuts through the part. A starting point: cut a test strip first.' : to === 'inlay' ? 'Inlay: a flat pocket, and on done the plug that fills it, as its own part.' : to === 'vcarve' ? 'V-carve: cut in by a V-bit, as deep as the shape is wide, with sharp corners.' : 'Texture: carved into the part\'s top.');
        render(); imagesSoon(); checkSoon();
      }
      ui.svg.focus();
    };
    const sv = $('tx-svg-save');
    if (sv) sv.onclick = () => {
      const txt = T().pierceSVG({ region: m.region, xf: m.xf, fill: m.fill }, { thickness: part.thick });
      if (!txt) return say('Nothing to save: no cut fits in the mark yet (the card says why).');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([txt], { type: 'image/svg+xml' }));
      a.download = `${part.name}-${f.pattern}.svg`;
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      say(`Saved ${a.download}: cuts on the red layer, holes on the blue, in mm.`);
    };
    bind('tx-pat', pick);
    const hint = $('tx-swhint'), hint0 = hint && hint.textContent;
    for (const b of ui.card.querySelectorAll('.tx-sw')) {
      b.onclick = () => { if (b.dataset.pat !== f.pattern) pick(b.dataset.pat); ui.svg.focus(); };
      b.onmouseenter = () => { if (hint) hint.textContent = b.dataset.hint; };
      b.onmouseleave = () => { if (hint) hint.textContent = hint0; };
    }
    const pl = $('tx-pic-load');
    if (pl) pl.onclick = () => {
      const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/png,image/jpeg,image/webp,image/gif,image/bmp';
      inp.onchange = () => { if (inp.files && inp.files[0]) importPicture(inp.files[0]); };
      inp.click();
    };
    bind('tx-pic-fit', () => {
      const pr = { ...C.defaults('picture'), ...(f.params || {}) };
      const fit = C.pictureFit(pr.img, C.fillTool(f), f.depth, { lighting: pr.lighting, seam: pr.seam, contrast: pr.contrast });
      set(f => { f.params = { ...pr, depth: f.depth, size: fit.size, smooth: fit.smooth }; });
      say(`${LEN.say(fit.size)} a tile for the ${bitName(f)}${fit.smooth ? `, smoothed ${LEN.say(fit.smooth)}` : ''}.`);
    });
    // a picture dropped on the card: a texture mark takes it as its picture
    const texNow = () => { const cm = curMark(); return !!(cm && cm.fill && cm.fill.fill === 'texture'); };
    ui.card.ondragover = e => { if (texNow() && e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'copy'; } };
    ui.card.ondrop = e => { const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; if (texNow() && file && /^image\//.test(file.type)) { e.preventDefault(); e.stopPropagation(); importPicture(file); } };
    for (const q of (f.fill === 'inlay' || f.fill === 'vcarve' ? [] : (pierce ? C.PIERCES : C.PATTERNS)[f.pattern].params)) {
      if (q.k === 'depth' || q.type === 'image') continue;
      bind(`tx-p-${q.k}`, v => {
        if (q.shuffle) {
          const was = (f.params || {})[q.k] ?? q.def;
          let n = was;
          while (n === was) n = q.min + Math.floor(Math.random() * (q.max - q.min + 1));
          return set(f => { f.params = { ...C.defaults(f.pattern), ...(f.params || {}), [q.k]: n }; });
        }
        if (q.type === 'range') {
          if (!isFinite(v)) return say(`Give ${q.label.toLowerCase()} a number.`);
          // the slider is the usual range; a typed value may go past it, to the plausible ends (core typedRange)
          const [lo, hi] = C.typedRange(q);
          if (v < lo || v > hi) return say(`${q.label} can be from ${q.unit === 'mm' ? LEN.say(lo) : lo} to ${q.unit === 'mm' ? LEN.say(hi) : hi}${q.unit && q.unit !== 'mm' ? q.unit : ''}.`);
        }
        set(f => {
          f.params = { ...(pierce ? C.pierceDefaults(f.pattern, part.thick) : C.defaults(f.pattern)), ...(f.params || {}), [q.k]: q.type === 'range' ? r3(v) : v };
          // outline ↔ solid or pocket changes which bit suits it
          if (!pierce && q.k === 'fill' && !f.bitChosen) { f.tool = C.suggestBit(f.pattern, f.params); delete f.bit; normBit(f); }
        });
      });
    }
    bind('tx-scale', v => { if (!(v >= 5 && v <= 2000)) return say('Scale is a percentage from 5 to 2000.'); set(f => { f.scale = r3(v / 100); }); });
    // any angle can be typed; it is kept within one turn (400 is 40)
    bind('tx-angle', v => { if (!isFinite(v)) return say('Give the direction in degrees.'); set(f => { f.angle = r3(((v % 360) + 360) % 360); }); });
    bind('tx-fade', v => { if (!(v >= 0)) return say('The soft edge is 0 or more.'); set(f => { f.fade = r3(v); }); });
    bind('tx-depth', v => {
      const what = f.fill === 'inlay' ? 'pocket' : 'texture';
      if (!(v >= 0.1)) return say(`Give the ${what} at least 0.1 mm of depth.`);
      // as deep as the board or more: held 1 mm short, said, and the field shows it
      const top = part.thick > 1.5 ? Math.max(0.1, part.thick - 1 - (+f.floor || 0)) : v, d = Math.min(v, top);
      set(f => { f.depth = r3(d); if (f.fill !== 'inlay') f.params = { ...(f.params || {}), depth: r3(d) }; });
      if (d < v) say(`${LEN.prose(v)} is as deep as ${part.name} is thick or more: the ${what} would cut through, so it goes ${LEN.prose(d)} deep.`);
    });
    bind('tx-limit', v => { if (!(v >= 0)) return say('A flat depth is 0 or more (0: no flat floor but what the bit needs).'); set(f => { f.limit = r3(v); }); });
    bind('tx-gap', v => { if (!(v >= 0 && v <= 2)) return say('The fit gap goes from 0 to 2 mm (0.1 mm presses in with glue).'); set(f => { f.gap = r3(v); }); });
    bind('tx-proud', v => { if (!(v >= 0 && v <= 25)) return say('Stands proud goes from 0 to 25 mm.'); set(f => { f.proud = r3(v); }); });
    // the deepest the mark goes: its floor and texture, or its border
    const deepest = g => Math.max((+g.floor || 0) + (+g.depth || 0), g.border && g.border.style && g.border.style !== 'none' && g.border.style !== 'rim' ? +g.border.depth || 0 : 0);
    const room = part.thick > 1.5 ? part.thick - 1 : Infinity;
    // a change that would cut through: held, said (as depth's)
    const fits = (g, what) => { if (deepest(g) <= room) return true; say(`That takes ${what} to ${LEN.prose(deepest(g))}, as deep as ${part.name} is thick or more: it stays as it was.`); render(); return false; };
    bind('tx-relief', v => set(f => { f.relief = v === 'up' ? 'up' : 'in'; }));
    bind('tx-curve', v => set(f => { f.curve = v; }));
    bind('tx-floor', v => { if (!(v >= 0)) return say('The floor is 0 or more.'); if (!fits({ ...f, floor: v }, 'the mark')) return; set(f => { f.floor = r3(v); }); });
    const border = (k, v) => { const b = { ...C.borderDefaults(), ...(f.border || {}), [k]: v }; if (!fits({ ...f, border: b }, 'the border')) return; set(f => { f.border = b; }); };
    bind('tx-border', v => { if (v !== 'none') S.edgeOpen = true; border('style', v); });
    bind('tx-b-width', v => { if (!(v >= 0.5 && v <= 200)) return say('Give the border a width from 0.5 mm.'); border('width', r3(v)); });
    bind('tx-b-depth', v => { if (!(v >= 0.1)) return say('Give the border at least 0.1 mm of depth.'); border('depth', r3(v)); });
    bind('tx-b-inset', v => { if (!(v >= 0)) return say('In from the edge is 0 or more.'); border('inset', r3(v)); });
    bind('tx-b-pitch', v => { if (!(v >= 1)) return say('Give the beads at least 1 mm between middles.'); border('pitch', r3(v)); });
    bind('tx-b-along', v => border('along', v === 'paint' ? 'paint' : 'all'));
    bind('tx-grit', v => { if (!(v >= 0 && v <= 3)) return say('Grit goes from 0 to 3 mm.'); set(f => { f.grit = r3(v); }); });
    bind('tx-bit', v => set(f => {
      const t = ((api().conf.get().tools) || []).find(t => String(t.id) === String(v));
      if (t && bitOf(t)) { f.tool = t.id; f.bit = bitOf(t); } else { f.tool = v; delete f.bit; }
      // a bit picked by hand stays when the pattern changes
      f.bitChosen = true;
    }));
    bind('tx-path', v => set(f => { f.path = v; }));
    // a finish word sets the stepover again (a stepover typed in the step's card is custom until then)
    bind('tx-finish', v => set(f => { if (v !== 'custom') { f.finish = v; delete f.stepover; } }));
  }
  // a card taller than its room fades at the bottom while there is more below
  function scrollCue() {
    const c = ui.card;
    if (!c) return;
    c.classList.toggle('tx-below', c.scrollHeight - c.scrollTop - c.clientHeight > 4);
  }
  function say(t) { const el = $('tx-say'); if (el) el.textContent = t || ''; }

  // what a mark will cut, how long it takes, and what to watch for: worked out off the page's
  // thread (swarf-tex-worker.mjs), its lengths said here in cam's units
  let worker = null, asked = 0;
  const pending = new Map();
  function texWorker() {
    if (worker === false) return null;
    if (worker) return worker;
    try {
      worker = new Worker(new URL('swarf-tex-worker.mjs', document.baseURI), { type: 'module' });
      worker.onmessage = e => { const r = pending.get(e.data.id); pending.delete(e.data.id); if (r) r(e.data); };
      worker.onerror = () => { try { worker.terminate(); } catch (e) { /* gone */ } worker = false; for (const r of pending.values()) r({ error: 'no worker' }); pending.clear(); };
    } catch (e) { worker = false; }
    return worker || null;
  }
  // a length in the card's sentences: in inches the nearest 16th (SwarfLength.prose),
  // in mm to the decimal. Every length the checks say passes here once, so one pitch reads one way.
  const prose = v => (LEN.unit() === 'in' ? LEN.prose(v) : LEN.say(T().roundProse(v)));
  const says = t => String(t).replace(/⟦([-\d.e+]+)⟧/g, (_, v) => prose(+v));
  function info(part, m) {
    const op = stepOf(m.id) || {}, ver = m.ver;
    const ask = { mark: { id: m.id, region: m.region, xf: m.xf, fill: m.fill }, thickness: part.thick, part: part.loops, down: op.down || 0, rate: op.rate || 1500, plunge: op.plunge || 500 };
    const done = r => (r.error ? null : { ver, warnings: r.warnings.map(says), notes: r.notes.map(says), strategy: r.strategy, seconds: r.seconds });
    // a check that fails says so, never "Working out the cut…" for good
    const failed = e => ({ ver, warnings: [`swarf could not work out this cut: ${String(e && e.message || e)}`], notes: [], strategy: 'raster', seconds: 0 });
    const w = texWorker();
    if (w) return new Promise(res => { const id = ++asked; pending.set(id, r => { if (!r.error) return res(done(r)); try { res(here()); } catch (e) { res(failed(r.error === 'no worker' ? e : r.error)); } }); w.postMessage({ id, ...ask }); });
    try { return Promise.resolve(here()); } catch (e) { return Promise.resolve(failed(e)); }
    // no worker (an old browser): the worker's work, here
    function here() { return done(T().markReport(ask.mark, { ...ask, len: v => `⟦${+v}⟧` })); }
  }
  function checkSoon() {
    if (!S) return;
    clearTimeout(S.checkT);
    S.checkT = setTimeout(() => {
      if (!S) return;
      const p = curPart(), m = curMark();
      if (!(p && m && markHas(m)) || (m.info && m.info.ver === m.ver) || m.asking === m.ver) return;
      m.asking = m.ver;
      info(p, m).then(r => {
        m.asking = 0;
        if (!S || !r || r.ver !== m.ver) return;
        m.info = r; m.est = r.seconds; m.lastStrategy = r.strategy;
        if (!S.drag) render();
      }).catch(e => { m.asking = 0; console.warn('swarf tex', e); });
    }, 250);
  }

  // ── edits ──
  function snap() {
    S.undo.push({ sel: S.sel, mark: S.mark, parts: S.parts.map(p => ({ dirty: p.dirty, marks: p.marks.map(m => ({ ...m, region: { ...m.region, data: m.region.data.slice() }, xf: m.xf.slice(), fill: clone(m.fill), img: null, info: null })) })) });
    if (S.undo.length > 60) S.undo.shift();
  }
  function undo() {
    if (!S.undo.length) return;
    const u = S.undo.pop();
    u.parts.forEach((q, i) => { S.parts[i].marks = q.marks.map(m => ({ ...m, ver: (m.ver || 1) + 1, curve: m.curve ? { count: m.curve.count, ver: -1 } : null })); S.parts[i].dirty = true; });
    S.sel = u.sel; S.mark = u.mark;
    render(); imagesSoon(); checkSoon();
  }
  function delMark() {
    const p = curPart(), m = curMark();
    if (!m) return;
    snap();
    p.marks.splice(S.mark, 1); p.dirty = true;
    S.mark = p.marks.length ? Math.min(S.mark, p.marks.length - 1) : -1;
    say('The mark is gone (⌘Z brings it back). Done removes its step.');
    render();
  }
  // clear: the picked part's marks, else every part's; one undo step
  const clearable = () => (S.sel >= 0 ? [S.parts[S.sel]] : S.parts).filter(p => p && p.marks.length);
  function clearMarks() {
    const ps = clearable();
    if (!ps.length) return;
    snap();
    const n = ps.reduce((a, p) => a + p.marks.length, 0);
    for (const p of ps) { p.marks = []; p.dirty = true; }
    S.mark = -1; S.pts = new Set(); S.box = null;
    say(`${n === 1 ? 'The mark is' : `All ${n} marks are`} gone${S.sel >= 0 ? ` from ${S.parts[S.sel].name}` : ''} (undo brings ${n === 1 ? 'it' : 'them'} back). Done removes ${n === 1 ? 'its step' : 'their steps'}.`);
    render(); imagesSoon(); checkSoon();
  }
  function setTool(t) {
    S.tool = t; S.box = null; S.drag = null;
    const m = curMark();
    if (t === 'points' && m && markHas(m)) {
      const c = curveOf(m), n = c.loops.reduce((a, L) => a + L.handles.length, 0);
      say(`The edge fitted to ${n} points; more follows the paint closer. Drag one to reshape it; click the edge to add one.`);
    } else say(t === 'select' ? '' : `${WORD[t]}: ${TOOLS[t].replace(/ \(\w\)$/, '')}.`);
    render(); ui.svg.focus();
  }
  // the part under a bed point: the smallest whose top it is on
  function partAt(p) {
    let best = -1, area = Infinity;
    S.parts.forEach((q, i) => {
      const l = [p[0] - q.pos[0], p[1] - q.pos[1]];
      if (!onPart(l, q.loops)) return;
      const a = (q.box[2] - q.box[0]) * (q.box[3] - q.box[1]);
      if (a < area) { area = a; best = i; }
    });
    return best;
  }
  // the mark a tool works on: the picked part's picked mark; a press on another part picks it (and its
  // first mark, or a new one); a press off every part, with one picked, still marks the picked one
  function target(p, make) {
    const at = partAt(p);
    if (at >= 0 && at !== S.sel) { S.sel = at; S.mark = S.parts[at].marks.length ? 0 : -1; }
    const part = curPart();
    if (!part) {
      // a press on a part tipped on its side says so (it was "press on a part", on one)
      say('Press on a part: a mark lives on a part.');
      return null;
    }
    if (!curMark() && make) { part.marks.push(newMark(part, WORD[S.tool])); S.mark = part.marks.length - 1; }
    return curMark() ? { part, m: curMark() } : null;
  }
  // a mark takes paint only on its part's top, less its holes (paint never goes past
  // the top's edge; where it meets the edge the pattern runs full to it, swarf-tex-core clipToPart)
  const onTop = (part, m) => (u, v) => onPart(T().xfApply(m.xf, u, v), part.loops);
  function stamp(t, a, b, val) {
    const { part, m } = t, s = T().xfScale(m.xf);
    const A = toMark(part, m, a), B = toMark(part, m, b), r = S.brush / 2 / s, seg = [A[0], A[1], B[0], B[1]], top = onTop(part, m);
    const d2 = (x, y) => { const ex = B[0] - A[0], ey = B[1] - A[1], L = ex * ex + ey * ey, t = L > 0 ? Math.max(0, Math.min(1, ((x - A[0]) * ex + (y - A[1]) * ey) / L)) : 0; return (x - A[0] - t * ex) ** 2 + (y - A[1] - t * ey) ** 2; };
    const box = [Math.min(seg[0], seg[2]) - r, Math.min(seg[1], seg[3]) - r, Math.max(seg[0], seg[2]) + r, Math.max(seg[1], seg[3]) + r];
    if (T().paintWhere(m.region, (x, y) => d2(x, y) <= r * r && (!val || top(x, y)), val, box)) { m.ver++; part.dirty = true; }
  }
  function shapeInto(t, box, kind, val) {
    const { part, m } = t;
    const x0 = Math.min(box[0][0], box[1][0]), x1 = Math.max(box[0][0], box[1][0]), y0 = Math.min(box[0][1], box[1][1]), y1 = Math.max(box[0][1], box[1][1]);
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rx = (x1 - x0) / 2, ry = (y1 - y0) / 2;
    const top = onTop(part, m);
    const test = (u, v) => { const [x, y] = T().xfApply(m.xf, u, v), X = x + part.pos[0], Y = y + part.pos[1]; return (kind === 'rect' ? X >= x0 && X <= x1 && Y >= y0 && Y <= y1 : ((X - cx) / rx) ** 2 + ((Y - cy) / ry) ** 2 <= 1) && (!val || top(u, v)); };
    const cs = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(q => toMark(part, m, q));
    const n = T().paintWhere(m.region, test, val, [Math.min(...cs.map(q => q[0])), Math.min(...cs.map(q => q[1])), Math.max(...cs.map(q => q[0])), Math.max(...cs.map(q => q[1]))]);
    if (n) { m.ver++; part.dirty = true; }
    return n;
  }
  // a region: the closed area of the part that the press is in (its top less its holes, or a hole's own)
  function regionInto(t, p, val) {
    const { part, m } = t;
    const l = [p[0] - part.pos[0], p[1] - part.pos[1]];
    const inside = part.loops.filter(L => inLoop(l, L));
    if (!inside.length) { say('Click inside the part.'); return 0; }
    if (inside.length % 2 === 0) { say('That is a hole in the part: there is nothing there to texture.'); return 0; }
    const own = inside.reduce((a, L) => (loopArea(L) < loopArea(a) ? L : a));
    const kids = part.loops.filter(L => L !== own && inLoop(L[0], own) && loopArea(L) < loopArea(own));
    const test = (u, v) => { const q = T().xfApply(m.xf, u, v); return inLoop(q, own) && !kids.some(K => inLoop(q, K)); };
    const n = T().paintWhere(m.region, test, val);
    if (n) { m.ver++; part.dirty = true; }
    return n;
  }

  // ── pointer ──
  function down(e) {
    if (e.button === 1 || (e.button === 0 && S.space)) { S.drag = { kind: 'pan', x: e.clientX, y: e.clientY }; ui.svg.setPointerCapture(e.pointerId); return; }
    if (e.button !== 0) return;
    const p = toMM(e);
    S.alt = e.altKey;
    if (S.tool === 'points') { pointsDown(e, p); return; }
    if (S.tool === 'select') {
      const at = partAt(p);
      if (at < 0) { S.sel = -1; S.mark = -1; render(); return; }
      const part = S.parts[at];
      // a press on a mark picks it (the last made, on top, first)
      let mi = -1;
      for (let i = part.marks.length - 1; i >= 0 && mi < 0; i--) {
        const m = part.marks[i], g = m.region, [u, v] = toMark(part, m, p);
        const ci = Math.floor((u - g.x0) / g.res), cj = Math.floor((v - g.y0) / g.res);
        if (ci >= 0 && cj >= 0 && ci < g.nx && cj < g.ny && g.data[cj * g.nx + ci]) mi = i;
      }
      const same = S.sel === at;
      S.sel = at; S.mark = mi >= 0 ? mi : (same && curMark() ? S.mark : (part.marks.length ? 0 : -1));
      render(); checkSoon();
      return;
    }
    const erase = S.tool === 'erase' || e.altKey;
    if (S.tool === 'region') {
      snap();
      const t = target(p, !erase);
      if (!t) { S.undo.pop(); render(); return; }
      const n = regionInto(t, p, erase ? 0 : 1);
      if (!n) S.undo.pop(); else say(erase ? 'Taken out of the mark.' : t.part.drawn ? 'The region is in the mark.' : `The part's box is in the mark: ${t.part.name} has no drawing to find its outline from.`);
      render(); imagesSoon(); checkSoon();
      return;
    }
    snap();
    const t = target(p, !erase);
    if (!t) { S.undo.pop(); render(); return; }
    if (S.tool === 'brush' || S.tool === 'erase') {
      S.drag = { kind: 'paint', t, last: p, val: erase ? 0 : 1 };
      stamp(t, p, p, S.drag.val);
    } else S.drag = { kind: 'shape', t, at: p, val: erase ? 0 : 1 };
    ui.svg.setPointerCapture(e.pointerId);
    render();
  }
  function move(e) {
    const p = toMM(e), d = S.drag;
    S.alt = e.altKey;
    if (!d) { if (S.tool === 'brush' || S.tool === 'erase') { S.hover = p; renderSoon(); } return; }
    if (d.kind === 'pan') { S.ox += e.clientX - d.x; S.oy += e.clientY - d.y; d.x = e.clientX; d.y = e.clientY; render(); return; }
    if (d.kind === 'pt' || d.kind === 'ptbox') { pointsMove(p, d); return; }
    if (d.kind === 'paint') {
      S.hover = p;
      if (Math.hypot(p[0] - d.last[0], p[1] - d.last[1]) * S.k < 1.5) return;
      if (S.tool === 'brush') d.val = e.altKey ? 0 : 1;
      stamp(d.t, d.last, p, d.val);
      d.last = p;
      renderSoon();
      return;
    }
    if (d.kind === 'shape') {
      let b = p;
      if (e.shiftKey) { const s = Math.max(Math.abs(b[0] - d.at[0]), Math.abs(b[1] - d.at[1])); b = [d.at[0] + Math.sign(b[0] - d.at[0] || 1) * s, d.at[1] + Math.sign(b[1] - d.at[1] || 1) * s]; }
      d.to = b; S.box = [d.at, b];
      render();
      say(`${LEN.prose(Math.abs(b[0] - d.at[0]))} × ${LEN.prose(Math.abs(b[1] - d.at[1]))}`);
    }
  }
  function up() {
    const d = S.drag;
    S.drag = null;
    if (S.raf) { cancelAnimationFrame(S.raf); S.raf = 0; }
    if (!d) return;
    if (d.kind === 'pt' || d.kind === 'ptbox') { pointsUp(d); return; }
    if (d.kind === 'shape') {
      S.box = null;
      const b = d.to;
      if (!b || Math.abs(b[0] - d.at[0]) < 1 || Math.abs(b[1] - d.at[1]) < 1) { S.undo.pop(); say('Drag farther: a shape needs at least 1 mm each way.'); render(); return; }
      // off the part: said, and a mark this press made, still empty, goes again
      if (!shapeInto(d.t, [d.at, b], S.tool, d.val)) {
        S.undo.pop();
        const { part, m } = d.t, i = part.marks.indexOf(m);
        if (i >= 0 && !markHas(m)) { part.marks.splice(i, 1); S.mark = part.marks.length - 1; }
        say('That shape is off the part: drag it over the part\'s top.'); render(); return;
      }
    }
    if (d.kind === 'paint' || d.kind === 'shape') {
      const m = d.t.m;
      if (!markHas(m) && d.val) say('Paint on the part: the mark is where you paint.');
      else if (d.val) say(m.fill && m.fill.fill === 'inlay' ? 'Marked. Type its depth in the card; press done to keep it.' : 'Marked. Pick its pattern in the card; press done to keep it.');
    }
    render(); imagesSoon(); checkSoon();
  }
  function wheel(e) { Board.wheel(S, ui.svg, e); render(); }
  function key(e) {
    if (!S) return;
    const typing = e.target && /INPUT|SELECT|TEXTAREA/.test(e.target.tagName);
    if (typing) return;
    e.stopPropagation();
    const k = e.key;
    if ((e.metaKey || e.ctrlKey) && k.toLowerCase() === 'z') { e.preventDefault(); undo(); return; }
    if (k === 'Alt') { if (e.repeat) return; S.alt = true; window.addEventListener('keyup', function u(ev) { if (ev.key === 'Alt') { if (S) { S.alt = false; render(); } window.removeEventListener('keyup', u, true); } }, true); render(); return; }
    if (k === ' ') { e.preventDefault(); if (S.space) return; S.space = true; window.addEventListener('keyup', function u(ev) { if (ev.key === ' ') { if (S) S.space = false; window.removeEventListener('keyup', u, true); } }, true); return; }
    if (k === 'Escape') {
      e.preventDefault();
      if (S.drag) { S.drag = null; S.box = null; render(); return; }
      if (S.tool !== 'select') { setTool('select'); return; }
      if (S.mark >= 0) { S.mark = -1; render(); return; }
      if (S.sel >= 0) { S.sel = -1; render(); return; }
      // the last Escape leaves, never throwing marks away without asking (as DRAW)
      // a burst of Escs stops on the question: only a press after a beat answers it
      if (S.parts.some(p => p.dirty)) {
        const since = S.escAt ? performance.now() - S.escAt : Infinity;
        if (since < 400) return;
        if (since > 3000) {
          S.escAt = performance.now();
          say('Press Escape again to leave without your changes, or done to keep them.');
          return;
        }
      }
      close(false);
      return;
    }
    if (e.metaKey || e.ctrlKey) return;
    const lk = k.toLowerCase();
    if (KEYS[lk]) { setTool(KEYS[lk]); return; }
    if (lk === 'f') { fit(!S.whole); render(); return; }
    if (k === '[' || k === ']') {
      S.brush = r3(Math.max(0.5, Math.min(300, S.brush * (k === ']' ? 1.25 : 0.8))));
      try { localStorage.setItem(BRUSH, String(S.brush)); } catch (er) { /* private */ }
      say(`Brush ${LEN.prose(S.brush)} across.`); render(); return;
    }
    if ((k === 'Delete' || k === 'Backspace') && S.tool === 'points') { e.preventDefault(); pointsDelete(); return; }
    if ((k === 'Delete' || k === 'Backspace') && curMark() && S.tool !== 'points') { e.preventDefault(); delMark(); return; }
    // arrows slide the picked points (points), else the picked mark on its part (shift: 10 mm)
    const ar = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[k];
    const m = curMark();
    if (ar && m && S.tool === 'points' && S.pts && S.pts.size) {
      e.preventDefault();
      const part = curPart(), st = e.shiftKey ? 10 : 1, I = T().xfInvert(m.xf);
      // a step on the part, in the mark's frame (its turn and scale undone)
      const du = I[0] * ar[0] * st + I[1] * ar[1] * st, dv = I[2] * ar[0] * st + I[3] * ar[1] * st;
      const curve = clone({ loops: curveOf(m).loops, count: m.curve.count });
      for (const id of S.pts) { const [li, i] = id.split(':').map(Number), h = curve.loops[li] && curve.loops[li].handles[i]; if (h) { h[0] += du; h[1] += dv; } }
      snap();
      const keep = new Set(S.pts);
      if (rewrite(part, m, { ...m.region, data: m.region.data.slice() }, curve)) S.pts = keep; else S.undo.pop();
      render(); imagesSoon(); checkSoon();
      return;
    }
    if (ar && m) {
      e.preventDefault();
      const s = e.shiftKey ? 10 : 1;
      snap(); m.xf[4] += ar[0] * s; m.xf[5] += ar[1] * s; m.ver++; curPart().dirty = true;
      render(); imagesSoon(); checkSoon();
    }
  }

  // ── done: each changed part keeps its marks; the steps follow ──
  // the marks and the steps, as they are on the parts and in cam: one undo step either side of done
  function texSnap(parts) {
    const a = api();
    // each step is kept as itself with its values: put back, it is the same step the other undo
    // entries (a step added, deleted, a number typed on its card) hold
    return { parts: parts.map(w => ({ w, tex: w.meta && w.meta.tex ? clone(w.meta.tex) : undefined })), ops: (a.conf.get().process.ops || []).map(op => ({ op, was: clone(op) })) };
  }
  function texPut(snap) {
    const a = api();
    for (const { w, tex } of snap.parts) {
      if (!w.meta) continue;
      if (tex) w.meta.tex = clone(tex); else delete w.meta.tex;
      if (w.saveState) w.saveState(() => {});
    }
    a.conf.get().process.ops = snap.ops.map(({ op, was }) => {
      for (const k of Object.keys(op)) if (!(k in was)) delete op[k];
      return Object.assign(op, clone(was));
    });
    a.conf.save();
    a.event.emit('cam.op.render');
    // an inlay's plug follows its mark back and forth
    try { syncPlugs(a); } catch (e) { console.warn('swarf tex: plug', e); }
  }
  function commit() {
    const a = api();
    // TEX's done is undoable in cam like a tab or a move (⌘Z never says "nothing to undo")
    const before = a.doit ? texSnap(S.parts.filter(p => p.dirty).map(p => p.w)) : null;
    const done = commit1();
    if (before && before.parts.length) {
      const after = texSnap(before.parts.map(s => s.w));
      const sig = snap => JSON.stringify([snap.parts.map(s => s.tex), snap.ops.map(o => o.was)]);
      if (sig(after) !== sig(before)) {
        a.doit.push(() => texPut(before), () => texPut(after), { undo: 'tex marks: undone', redo: 'tex marks: back' });
      }
    }
    return done;
  }
  function commit1() {
    const a = api();
    let kept = 0, changed = 0;
    for (const p of S.parts) {
      if (!p.dirty) continue;
      changed++;
      const list = p.marks.filter(markHas);
      for (const m of list) if (!(m.info && m.info.ver === m.ver)) delete m.est;
      const all = [...list.map(storeMark), ...(p.dormant || [])];
      if (all.length) p.w.meta.tex = all; else delete p.w.meta.tex;
      kept += list.length;
      // saved now, not on the usual delay: a reload right after done keeps the marks
      if (p.w.saveState) p.w.saveState(() => {});
    }
    if (!changed) return S.parts.some(p => p.marks.some(markHas)) ? '' : 'Nothing was marked.';
    const r = syncSteps(a);
    let plugs = { made: [], redone: [], gone: 0 };
    try { plugs = syncPlugs(a); } catch (e) { console.warn('swarf tex: plug', e); }
    const plugSaid = plugs.made.length ? ` ${plugs.made.map(p => `"${p.meta.file}"`).join(', ')} ${plugs.made.length === 1 ? 'is its plug, on the bed' : 'are their plugs, on the bed'} and left out of this run: tick ${plugs.made.length === 1 ? 'it' : 'them'} in objects to cut from another wood.` : plugs.redone.length ? ' The plug changed with its pocket.' : plugs.gone ? ' Its plug went with it.' : '';
    const ops = a.conf.get().process.ops || [], free = ops.some(o => o && (o.type === 'outline' || o.type === 'rough'));
    // worded per fill (a pierce mark's toast never says "a texture step")
    const by = r.addedBy || { texture: r.added, vcarve: 0, inlay: 0, pierce: 0 };
    const kinds = ['texture', 'vcarve', 'inlay', 'pierce'].filter(k => by[k]).map(k => (by[k] === 1 ? `${r.added === 1 ? (k === 'inlay' ? 'an' : 'a') : '1'} ${k} step` : `${by[k]} ${k} steps`).replace('vcarve', 'v-carve'));
    const added = `${kinds.join(' and ')} ${r.added === 1 ? 'was' : 'were'} added`;
    const steps = r.added ? (free ? `${added} before the cut-out` : `${added}; add an outline to cut the part free`) : r.removed ? `${r.removed === 1 ? 'its step was' : `${r.removed} steps were`} removed` : kept === 1 ? 'its step cuts it' : 'their steps cut them';
    return (kept ? `${kept === 1 ? '1 mark is' : `${kept} marks are`} kept: ${steps}. Next: toolpaths.` : `No marks left${r.removed ? `: ${steps}` : ''}.`) + plugSaid;
  }

  // a part on its side turned back the way it last lay flat; TEX opens again on it, flat
  function layFlat(part) {
    const w = part.w, THREE = window.THREE, m = w.meta || {};
    const now = new THREE.Quaternion(...(m.rq || [0, 0, 0, 1])), flat = new THREE.Quaternion(...(m.rflat || [0, 0, 0, 1]));
    const q = flat.clone().multiply(now.clone().invert());
    close(true, true);
    w.rotate(q);
    const a = api();
    try { a.platform.update_bounds(); a.space.auto_save(); } catch (e) { /* no workspace */ }
    if (w.meta.tilted) { if (a) a.show.alert(`${nameOf(w)} could not be laid flat here: turn it in cam.`, 8); return; }
    try { a.platform.select(w); } catch (e) { /* none */ }
    open();
    say(`${nameOf(w)} lies flat again: paint on it.`);
  }

  // ── an inlay's plug: a part of its own on the bed (a matching part
  // in the scene to machine in another material), made on done and kept in step with its
  // mark: changed with it, gone with it. It arrives left out of this run (unticked in objects), beside
  // its part, lined up with where it goes ──
  const plugOf = (part, m) => { const a = api(); return a ? a.widgets.all().find(w => w.meta && w.meta.inlay && w.meta.inlay.mark === m.id) || null : null; };
  const hashOf = t => { let h = 2166136261 >>> 0; for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 16777619) >>> 0; return h.toString(36); };
  function syncPlugs(a) {
    return a.doit && a.doit.quietly ? a.doit.quietly(() => syncPlugs1(a)) : syncPlugs1(a);
  }
  function syncPlugs1(a) {
    const C = T(), all = a.widgets.all(), want = new Map(), gone = [], made = [];
    // a delete lays the bed out again in cam: every part goes back where it was
    const was = new Map(all.map(w => [w, [w.track.pos.x, w.track.pos.y]]));
    for (const w of all) for (const m of (w.meta && w.meta.tex) || []) if (m.fill && m.fill.fill === 'inlay' && m.fill.plug !== false && !want.has(m.id)) want.set(m.id, { w, m });
    // a mark gone from a part still here: its plugs go. A part deleted keeps its plugs (they may be
    // being cut on their own)
    for (const w of all) { const q = w.meta && w.meta.inlay; if (q && !want.has(q.mark) && all.some(x => x.id === q.src)) gone.push(w); }
    let n = 0, dropped = gone.length;
    for (const [id, { w, m }] of want) {
      n++;
      const loops = localLoops(w).loops, f = m.fill, bit = C.fillTool(f);
      const sig = hashOf(JSON.stringify([m.region, m.xf, f.depth, f.gap, f.proud, bit.diameter, loops]));
      const olds = all.filter(x => x.meta && x.meta.inlay && x.meta.inlay.mark === id);
      if (olds.length && olds.every(o => o.meta.inlay.sig === sig)) continue;
      const plug = C.inlayPlug({ ...m, region: C.regionSpec(m.region) }, { part: loops });
      gone.push(...olds);
      if (!plug) { dropped += olds.length; continue; }
      // where: beside the part, each piece at its own height on the part and the pieces in a row 10 mm
      // apart (cut side by side as they sit in the pocket, the bit could not pass between them); a plug
      // made again goes where the old one sat, moved by hand or not
      const o0 = olds.find(o => o.meta.inlay.row);
      const lb = loops.reduce((b, L) => L.reduce((b, q) => [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.max(b[2], q[0]), Math.max(b[3], q[1])], b), [Infinity, Infinity, -Infinity, -Infinity]);
      const row = o0 ? [was.get(o0)[0] - o0.meta.inlay.row[0], was.get(o0)[1] - o0.meta.inlay.row[1]] : [w.track.pos.x + lb[2] + 15, w.track.pos.y];
      const base = olds.length ? olds[0].meta.inlay.name : `${nameOf(w)} plug${want.size > 1 ? ` ${n}` : ''}`;
      const off = olds.length ? olds.every(o => o.meta.disabled) : true;
      const pieces = plug.pieces.slice().sort((p, q) => p.box[0] - q.box[0]);
      let x = 0;
      pieces.forEach((pc, i) => {
        const name = pieces.length > 1 ? `${base} ${i + 1}` : base;
        const ws = a.platform.load_svg(C.inlayPlugSVG(pc), name, { depth: r3(plug.thickness), soup: true, dpi: 0, place: true }) || [];
        const wd = pc.box[2] - pc.box[0], at = [x + wd / 2, (pc.box[1] + pc.box[3]) / 2];
        x += wd + 10;
        for (const p of ws) {
          was.set(p, [row[0] + at[0], row[1] + at[1]]);
          p.meta.inlay = { mark: id, of: nameOf(w), src: w.id, sig, row: at, name: base };
          if (off) p.meta.disabled = true;
          made.push({ p, fresh: !olds.length });
        }
      });
    }
    if (gone.length) a.platform.delete(gone);
    for (const [w, q] of was) if (!gone.includes(w) && a.widgets.all().includes(w) && (Math.abs(w.track.pos.x - q[0]) > 1e-6 || Math.abs(w.track.pos.y - q[1]) > 1e-6)) w.move(q[0], q[1], w.track.pos.z, true);
    if (made.length) a.platform.set_cut(made.map(q => q.p).filter(p => !p.meta.disabled), true);
    if (made.length) a.platform.set_cut(made.map(q => q.p).filter(p => p.meta.disabled), false);
    for (const { p } of made) if (p.saveState) p.saveState(() => {});
    return { made: made.filter(q => q.fresh).map(q => q.p), redone: made.filter(q => !q.fresh).map(q => q.p), gone: dropped };
  }

  // ── the steps: one texture step per mark, before the steps that cut the parts free ──
  const STEP = o => o && (o.type === 'texture' || o.type === 'pierce' || o.type === 'inlay' || o.type === 'vcarve');
  const stepType = mark => (mark.fill && (mark.fill.fill === 'pierce' || mark.fill.fill === 'inlay' || mark.fill.fill === 'vcarve') ? mark.fill.fill : 'texture');
  // a step's title in words: "texture: waves", "inlay: 3 mm pocket", "pierce: kerfs"
  const fillWords = mark => {
    const t = stepType(mark), f = mark.fill;
    if (t === 'inlay') return `inlay: ${LEN.say(f.depth ?? T().INLAY.depth)} pocket`;
    if (t === 'vcarve') return `v-carve: ${mark.drawn && mark.drawn.name ? mark.drawn.name : 'painted'}`;
    const P = (t === 'pierce' ? T().PIERCES : T().PATTERNS)[f.pattern];
    return `${t}: ${P ? P.label.toLowerCase() : f.pattern}`;
  };
  function stepOf(id) {
    const a = api(), ops = (a && a.conf.get().process.ops) || [];
    return ops.find(o => STEP(o) && o.texmark === id) || null;
  }
  function kiriTool(bit, tools) {
    if (typeof bit === 'number' && tools.some(t => t.id === bit)) return bit;
    const want = (BITS[bit] || BITS.ball14).tool;
    if (tools.some(t => t.id === want)) return want;
    // the same kind of bit, never a ball standing in for a straight one
    const kind = String(bit).startsWith('flat') ? 'endmill' : String(bit).startsWith('v') ? 'tapermill' : 'ballmill';
    const like = tools.find(t => t.type === kind);
    return like ? like.id : (tools[0] && tools[0].id);
  }
  function marksOnBed(a) {
    const out = new Map();
    for (const w of a.widgets.all()) {
      if (!(w.meta && Array.isArray(w.meta.tex))) continue;
      for (const m of w.meta.tex) {
        if (!out.has(m.id)) out.set(m.id, { mark: m, ws: [] });
        out.get(m.id).ws.push(w);
      }
    }
    return out;
  }
  const stepLabel = e => {
    const names = e.ws.map(nameOf);
    const who = names.length > 2 ? `${names.slice(0, 2).join(', ')} +${names.length - 2}` : names.join(', ');
    return `${fillWords(e.mark)} on ${who}`;
  };
  // addOnly: a part come back (undo of a delete) gets its steps again, and nothing is taken away
  // (parts arrive one by one when a workspace loads)
  function syncSteps(a, addOnly) {
    a = a || api();
    const s = a.conf.get(), proc = s.process, ops = proc.ops || (proc.ops = []);
    const marks = marksOnBed(a);
    let added = 0, removed = 0, changed = false;
    const addedBy = { texture: 0, vcarve: 0, inlay: 0, pierce: 0 };
    for (let i = ops.length - 1; i >= 0 && !addOnly; i--) {
      const o = ops[i];
      if (STEP(o) && !marks.has(o.texmark)) { ops.splice(i, 1); removed++; }
    }
    const tools = s.tools || [], base = new Map();
    for (const [id, e] of marks) {
      let op = ops.find(o => STEP(o) && o.texmark === id);
      const type = stepType(e.mark);
      // a mark whose fill changed: its step changes kind, and moves to its kind's place
      if (op && op.type !== type) { ops.splice(ops.indexOf(op), 1); op.type = type; delete op.preset; op = { ...op, moved: true }; }
      const tool = kiriTool(e.mark.fill.tool, tools), label = stepLabel(e);
      base.set(id, label);
      if (!op || op.moved) {
        const like = ops.find(o => o && (o.type === 'outline' || o.type === 'rough')) || {};
        const was = op;
        op = was ? { ...was } : {
          type, texmark: id, tool, texlabel: label,
          spindle: like.spindle || proc.camTraceSpindle || 12000, rate: like.rate || proc.camTraceSpeed || 1500,
          plunge: like.plunge || proc.camTracePlunge || 500, down: like.down || 2, marks: {}
        };
        delete op.moved;
        // texture first, then v-carve, then inlay, then pierce, then the steps that cut parts free (an outline, a
        // rough), all before the end-of-steps marker
        const after = { texture: ['vcarve', 'inlay', 'pierce'], vcarve: ['inlay', 'pierce'], inlay: ['pierce'], pierce: [] }[type];
        let at = ops.findIndex(o => o && (o.type === 'outline' || o.type === 'rough' || o.type === '|' || after.includes(o.type)));
        if (at < 0) at = ops.length;
        ops.splice(at, 0, op);
        if (was) changed = true; else { added++; addedBy[type]++; }
        continue;
      }
      // a new bit: the material's numbers for it again (swarf-material.js re-derives an unstamped step)
      if (op.tool !== tool) { op.tool = tool; delete op.preset; changed = true; }
    }
    // two steps that would read alike are numbered, in the order they cut
    const count = {}, seen = {};
    for (const o of ops) if (STEP(o) && base.has(o.texmark)) count[base.get(o.texmark)] = (count[base.get(o.texmark)] || 0) + 1;
    for (const o of ops) {
      if (!(STEP(o) && base.has(o.texmark))) continue;
      const b = base.get(o.texmark), label = count[b] > 1 ? `${b} · ${(seen[b] = (seen[b] || 0) + 1)}` : b;
      if (o.texlabel !== label) { o.texlabel = label; changed = true; }
    }
    for (const o of ops) if (STEP(o)) { const e = marks.get(o.texmark); if (e && e.mark.est != null) o.texest = e.mark.est; }
    if (added || removed || changed) {
      a.conf.save();
      a.event.emit('cam.op.render');
    }
    return { added, removed, addedBy };
  }
  // each texture step's marks, from every part's own, when the toolpaths are made: the mark, the
  // part's top and its thickness (the moves never go below the board)
  function texAreas() {
    const a = api();
    const s = a.conf.get(), ops = (s.process || {}).ops || [];
    if (!ops.some(STEP)) return;
    const marks = marksOnBed(a);
    for (const op of ops) {
      if (!STEP(op)) continue;
      op.marks = {};
      const e = marks.get(op.texmark);
      if (!e) continue;
      op.tool = kiriTool(e.mark.fill.tool, s.tools || []);
      for (const w of e.ws) {
        const { top, thick } = sizeOf(w);
        const part = localLoops(w).loops;
        op.marks[w.id] = w.meta.tex.filter(m => m.id === op.texmark && faceUp(w, m)).map(mark => ({ mark, top, thick, part }));
      }
    }
  }

  // ── concerns (sync.js asks): what each mark cannot do as set ──
  const said = new Map();
  function concerns() {
    const a = api(), out = [];
    if (!a || !T()) return out;
    // a plug cut by a wider bit than its pocket's rounds its inside corners past the pocket's: it will
    // not go in (core inlayFit: a 1/4 in bit round a 1/8 in pocket's star stands 0.34 mm proud)
    try {
      const s = a.conf.get(), tools = s.tools || [], marks = marksOnBed(a);
      const cut = (s.process.ops || []).filter(o => o && (o.type === 'outline' || o.type === 'rough') && !o.disabled);
      for (const w of a.widgets.all()) {
        const q = w.meta && w.meta.inlay, e = q && marks.get(q.mark);
        if (!e || w.meta.disabled) continue;
        const pocket = T().fillTool(e.mark.fill).diameter;
        for (const o of cut) {
          const t = tools.find(t => t.id === o.tool), d = t ? (t.metric ? 1 : 25.4) * (t.flute_diam || 0) : 0;
          if (d > pocket + 0.01) out.push({ title: `the plug ${nameOf(w)}`, body: `The ${o.type} cuts ${nameOf(w)} with the ${t.name}, wider than the ${LEN.say(pocket)} bit that cuts its pocket: the plug's inside corners come out rounder than the pocket's and it will not go in. Cut the plug with the pocket's bit or a thinner one.`, hint: `steps: the ${o.type}'s bit` });
        }
      }
    } catch (x) { /* cam not ready */ }
    // a V-carve with no V-bit to cut it: the library's first bit would stand in, the wrong shape
    try {
      const tools = a.conf.get().tools || [];
      if (!tools.some(t => t.type === 'tapermill')) for (const [, e] of marksOnBed(a)) if (stepType(e.mark) === 'vcarve') out.push({ title: fillWords(e.mark), body: 'There is no V-bit in the tool library, and a V-carve needs one.', hint: 'bits: add a V-bit' });
    } catch (x) { /* cam not ready */ }
    for (const w of a.widgets.all()) {
      if (!(w.meta && Array.isArray(w.meta.tex)) || w.meta.disabled) continue;   // left out of this run
      const { thick } = sizeOf(w), name = nameOf(w);
      let loops = null;
      for (const m of w.meta.tex) {
        if (!faceUp(w, m)) continue;   // a face not on top cuts nothing
        const key = JSON.stringify([m.id, m.fill, m.xf, thick, m.region.nx, (m.region.runs || []).length, LEN.unit(), w.meta.svg ? w.meta.svg.length : 0]);
        if (!said.has(key)) {
          loops = loops || localLoops(w).loops;
          const mark = { ...m, region: T().regionSpec(m.region) };
          const part = { loops };
          const chk = T().markChecks(mark, { thickness: thick, len: prose, part: part.loops });
          said.set(key, chk.warnings);
          if (said.size > 200) said.delete(said.keys().next().value);
        }
        // words carved in DRAW: letters off the part (each by its letter, when DRAW said which)
        const D = window.__swarfDraw;
        if (m.drawn && Array.isArray(m.drawn.loops) && D && D.offPieces) {
          const okey = JSON.stringify(['off', m.id, m.xf, m.drawn.sig, m.drawn.chars, outlineKey(w)]);
          if (!said.has(okey)) {
            loops = loops || localLoops(w).loops;
            const A = m.xf || T().IDENTITY, mine = m.drawn.loops.map(L => L.map(q => T().xfApply(A, q[0], q[1])));
            const r = D.offPieces(mine, m.drawn.chars || null, loops, m.drawn.name || 'the carving', name);
            said.set(okey, r ? [r.say] : []);
          }
          for (const body of said.get(okey)) out.push({ title: `${fillWords(m)} on ${name}`, body, hint: 'draw: drag the words onto the part' });
        }
        const type = stepType(m);
        for (const body of said.get(key)) out.push({
          title: `${fillWords(m)} on ${name}`,
          body,
          hint: /cut through/.test(body) ? 'tex: less depth, or a thicker board' : type === 'pierce' ? 'tex: a gentler bend, bigger spacing or a thinner bit; cut a test strip first' : type === 'inlay' ? 'tex: paint wider, or a thinner flat bit' : type === 'vcarve' ? 'draw or tex: a flat depth, or another V-bit' : 'tex: another bit, a bigger pattern, or less depth'
        });
      }
    }
    return out;
  }

  // ── the part's turns, scales and mirrors after it was marked: each mark follows it ──
  function track(w, M, still) {
    const d = (!still && w.track && w.track.center) || { dx: 0, dy: 0 };
    for (const g of (w.group && w.group.length ? w.group : [w])) {
      if (!(g.meta && Array.isArray(g.meta.tex) && g.meta.tex.length)) continue;
      for (const m of g.meta.tex) m.xf = T().xfThen(m.xf || T().IDENTITY, [M[0], M[1], M[2], M[3], -(d.dx || 0), -(d.dy || 0)]);
    }
  }
  // a tilt (lay flat off the bed's plane): the marks stay as they are; flat again (flipped over and
  // back, or upside down), they follow the turn since it last lay flat, about its middle
  // each mark whose face is on top after the turn is placed for it: turned with it since it was last
  // placed (about the part's middle; a turn about Z alone also carries cam's re-centering); a mark whose
  // face went down keeps its place and waits for its face to come back up
  function onRotate(ev) {
    const r = Board.turnOf(ev), zonly = !!Board.rotationOf(ev), w = ev.widget;
    const d = (w.track && w.track.center) || { dx: 0, dy: 0 };
    for (const g of (w.group && w.group.length ? w.group : [w])) {
      if (!(g.meta && Array.isArray(g.meta.tex))) continue;
      for (const m of g.meta.tex) {
        claim(g, m, r.prev);
        if (!faceUp(g, m, r.rq)) continue;
        const was = JSON.stringify(m.at) === JSON.stringify(r.prev);
        const M = Board.twoOf(Board.between(m.at, r.rq)).map(v => (Math.abs(v) < 1e-9 ? 0 : v));
        const off = zonly && was ? d : { dx: 0, dy: 0 };
        m.xf = T().xfThen(m.xf || T().IDENTITY, [M[0], M[1], M[2], M[3], -(off.dx || 0), -(off.dy || 0)]);
        m.at = r.rq.slice();
      }
    }
  }

  // ── wiring ──
  Board.wire('swarf-step-tex', (a, step) => {
    const later = fn => (...args) => { try { fn(...args); } catch (e) { console.warn('swarf tex', e); } };
    a.event.on('widget.scale', later(({ widget, x, y }) => track(widget, [x || 1, 0, 0, y || 1])));
    a.event.on('widget.rotate', later(onRotate));
    a.event.on('widget.mirror', later(({ widget }) => track(widget, [-1, 0, 0, 1])));
    a.event.on('slice.begin', later(() => texAreas()));
    // a part deleted or copied: its marks' steps follow (a copy shares its marks' steps)
    for (const ev of ['widget.delete', 'widget.duplicate']) a.event.on(ev, later(() => setTimeout(later(() => { if (T()) syncSteps(a); }), 0)));
    a.event.on('cam.op.deleted', later(rec => {
      if (!STEP(rec)) return;
      const names = [];
      for (const w of a.widgets.all()) {
        if (!(w.meta && Array.isArray(w.meta.tex))) continue;
        const left = w.meta.tex.filter(m => m.id !== rec.texmark);
        if (left.length === w.meta.tex.length) continue;
        if (left.length) w.meta.tex = left; else delete w.meta.tex;
        names.push(nameOf(w));
        if (w.saveState) w.saveState(() => {});
      }
      if (names.length) a.show.alert(`The mark on ${names.join(', ')} went with its step. ⌘Z brings both back.`, 8);
      syncSteps(a);
    }));
    a.event.on('widget.add', later(w => setTimeout(later(() => { if (T() && [].concat(w).some(x => x && x.meta && Array.isArray(x.meta.tex))) syncSteps(a, true); }), 0)));
    if (step && !step.dataset.wired) { step.dataset.wired = '1'; step.addEventListener('click', open); }
  });

  function pierceAvoid(w) {
    const list = (w && w.meta && Array.isArray(w.meta.tex) ? w.meta.tex : []).filter(m => stepType(m) === 'pierce');
    if (!list.length || !T()) return null;
    const marks = list.map(m => ({ g: T().regionSpec(m.region), I: T().xfInvert(m.xf || T().IDENTITY), s: T().xfScale(m.xf || T().IDENTITY) }));
    const at = (q, x, y) => { const [u, v] = T().xfApply(q.I, x, y), g = q.g, i = Math.floor((u - g.x0) / g.res), j = Math.floor((v - g.y0) / g.res); return i >= 0 && j >= 0 && i < g.nx && j < g.ny && g.data[j * g.nx + i]; };
    return (x, y, r) => marks.some(q => { if (at(q, x, y)) return true; for (let k = 0; k < 16; k++) { const a = k / 16 * 2 * Math.PI; for (const f of [0.5, 1]) if (at(q, x + r * f * Math.cos(a), y + r * f * Math.sin(a))) return true; } return false; });
  }

  // a texture or pierce step's card in the steps panel (the parameters are given
  // in tex, and changed or tuned here too, like other toolpaths): the mark's own
  // bit, path, finish and stepover, read and written from there; one value, every copy of the mark
  function stepCard(id) {
    const a = api(), e = a && marksOnBed(a).get(id);
    if (!e) return null;
    const f = e.mark.fill, C = T(), pierce = f.fill === 'pierce';
    const lib = libraryBits(bitKind(f));
    const bits = lib.length ? lib.map(([t, b]) => [String(t.id), b.name]) : Object.entries(BITS).map(([k, b]) => [k, b.say]);
    // the mark's bit as the library knows it (a fill from TEX may name a core bit, "ball14")
    const tool = lib.length ? String(normBit({ ...f }).tool) : String(f.tool);
    if (pierce || f.fill === 'vcarve') return { pierce, tool, bits };
    // an inlay's pocket: its rings' stepover, 40% of the bit unless typed
    if (f.fill === 'inlay') { const bit = C.fillTool(f); return { pierce, inlay: true, tool, bits, stepover: f.stepover > 0 ? Math.min(f.stepover, bit.diameter / 2) : 0.4 * bit.diameter, custom: f.stepover > 0, bitWidth: bit.diameter / 2 }; }
    const P = C.PATTERNS[f.pattern], border = f.border && f.border.style && f.border.style !== 'none';
    const kind = f.relief === 'up' || f.floor > 0 || border ? 'surface' : P ? P.build(C.defaults(f.pattern)).kind : 'surface';
    const ok = { auto: true, raster: true, crosshatch: true, plunge: kind === 'dots', centerline: kind === 'strokes' };
    const custom = f.stepover > 0, bit = C.fillTool(f);
    return {
      pierce, tool, bits, path: ok[f.path] ? f.path : 'auto', paths: Object.entries(PATHS).filter(([k]) => ok[k]),
      finish: custom ? 'custom' : (f.finish || 'standard'),
      finishes: [...Object.entries(C.FINISH_WORDS), ...(custom ? [['custom', 'custom stepover']] : [])],
      stepover: C.fillStepover(f), custom, bitWidth: bit.diameter,
    };
  }
  function setStepCard(id, k, v) {
    const a = api();
    if (!a) return false;
    const e = marksOnBed(a).get(id);
    if (!e) return false;
    const tools = (a.conf.get().tools) || [];
    for (const w of e.ws) for (const m of w.meta.tex || []) {
      if (m.id !== id) continue;
      const f = m.fill;
      if (k === 'tool') {
        const t = tools.find(t => String(t.id) === String(v));
        if (t && bitOf(t)) { f.tool = t.id; f.bit = bitOf(t); } else { f.tool = v; delete f.bit; }
        f.bitChosen = true;
      } else if (k === 'path') f.path = v;
      // a finish word sets the stepover again; a stepover typed is the step's own until a finish is picked
      else if (k === 'finish') { if (v !== 'custom') { f.finish = v; delete f.stepover; } }
      else if (k === 'stepover') { if (v > 0) f.stepover = v; else delete f.stepover; }
      m.ver = (m.ver || 0) + 1;
      delete m.info;
    }
    // TEX open on this mark: its card shows the new value
    if (S) { for (const p of S.parts) for (const m of p.marks) if (m.id === id) { m.ver++; delete m.info; } render(); checkSoon(); }
    try { a.space.auto_save(); } catch (x) { /* no workspace */ }
    syncSteps(a);
    // a new bit rounds an inlay's corners its own way: the plug follows
    if (k === 'tool' && e.mark.fill && e.mark.fill.fill === 'inlay') { try { syncPlugs(a); } catch (x) { console.warn('swarf tex: plug', x); } }
    return true;
  }
  // ── a drawing carved into a part, from DRAW: a mark like any other, that also
  // keeps what was drawn, so DRAW can show its words again. Everything comes in the part's own frame.
  // A mark already on that part keeps its frame, its turns and its copies; every copy takes the change.
  function carve(w, { id, loops, curves, chars, text, name, tool, limit }) {
    const C = T(), holders = api().widgets.all().filter(g => g.meta && Array.isArray(g.meta.tex) && g.meta.tex.some(m => m.id === id));
    const had = holders.includes(w) ? w.meta.tex.find(m => m.id === id) : null;
    if (id && !had) uncarve(id);
    const I = C.xfInvert(had ? had.xf || C.IDENTITY : C.IDENTITY), to = (x, y) => C.xfApply(I, x, y);
    const mine = loops.map(L => C.thinLoop(L, 0.008).map(q => to(q[0], q[1]).map(v => +v.toFixed(3))));
    const { region, sig } = C.drawnRegion(mine);
    const drawn = { loops: mine, sig, name, ...(chars && chars.length === mine.length ? { chars } : {}),
      curves: curves.map(c => ({ crv: { ...c.crv, ctrlPts: c.crv.ctrlPts.map(([x, y, , wt]) => [...to(x, y), 0, wt ?? 1]) } })),
      ...(text ? { text: { ...text, at: to(text.at[0], text.at[1]) } } : {}) };
    const stored = C.storeRegion(region);
    const fill = normBit(C.newVcarve({ tool, limit: limit || 0 }));
    if (had) {
      for (const g of holders) for (const m of g.meta.tex) if (m.id === id) {
        m.region = stored; m.drawn = drawn; m.fill = { ...m.fill, tool: fill.tool, bit: fill.bit, limit: fill.limit };
        delete m.est;
        if (g.saveState) g.saveState(() => {});
      }
      return id;
    }
    const mark = { id: id || newId(), made: 'draw', region: stored, xf: C.IDENTITY.slice(), fill, face: faceNow(w), at: rqOf(w).slice(), drawn };
    (w.meta.tex = w.meta.tex || []).push(mark);
    if (w.saveState) w.saveState(() => {});
    return mark.id;
  }
  function uncarve(id) {
    for (const w of api().widgets.all()) {
      if (!(w.meta && Array.isArray(w.meta.tex))) continue;
      const left = w.meta.tex.filter(m => m.id !== id);
      if (left.length === w.meta.tex.length) continue;
      if (left.length) w.meta.tex = left; else delete w.meta.tex;
      if (w.saveState) w.saveState(() => {});
    }
  }
  // what fn carves, one undo in cam (as TEX's done), and the steps that follow
  function carving(fn) {
    const a = api(), ws = a.widgets.all();
    const before = a.doit ? texSnap(ws) : null;
    fn();
    const r = syncSteps(a);
    if (before) { const after = texSnap(ws); a.doit.push(() => texPut(before), () => texPut(after), { undo: 'carved words: undone', redo: 'carved words: back' }); }
    return r;
  }
  // from a pocket step's card: this visit's new marks are flat pockets (init-ui.js pocketRoute)
  function openPocket() {
    pocketVisit = true;
    const a = api(), picked = a && a.selection.widgets ? a.selection.widgets() : [];
    if (a && !picked.length) { const one = a.widgets.all().find(w => !(w.track && w.track.synth) && !(w.meta && w.meta.disabled)); if (one) a.platform.select(one); }
    open();
    // tex did not open (draw would not close): no visit to be a pocket one, so the flag goes
    if (!S) pocketVisit = false;
    if (S) { say('Pocket: drag a rectangle or an ellipse on the part, then type its depth on the card. Done adds an inlay step.'); render(); }
  }
  window.__swarfTex = { open, openPocket, close, say, setTool, render, state: () => S, lastMesh: () => S && S.lastMesh, concerns, syncSteps, pierceAvoid, stepCard, setStepCard, carve, uncarve, carving };
})();
