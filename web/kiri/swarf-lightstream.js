/**
 * swarf lightstream — the simulate trail: three overlaid flat ribbons (core / halo / bloom) along
 * the path the bit has cut, driven from the swarf.tool.move events the animators emit (non-indexed
 * CAM, swarf's mill mode, runs anim-2d.js, which has no path tracer of its own; Kiri's lineTracker
 * lives only in anim-3d.js, for indexed lathe ops).
 *
 *   - every tool-tip position appends to a growing polyline; a rapid or a lift breaks it
 *   - the trail is clipped to the board's top: above it the bit is in the air
 *   - each step's polylines can be hidden by its box in the toolpaths view's row
 *   - cleared on 'animate' / 'function.animate' / 'swarf.clear'; toolpaths fill it from the print stack
 */
(function () {
  'use strict';
  if (window.__swarfLightstreamLoaded) return;
  window.__swarfLightstreamLoaded = true;

  // ---- ribbon -----------------------------------------------------------
  let core = null, halo = null, bloom = null;
  let polylines = [[]], lastPos = null;
  let space = null;

  const CORE_COLOR  = 0xff2a1a;
  const HALO_COLOR  = 0xff8060;
  const BLOOM_COLOR = 0xff6040;
  // Three stacked flat quads — each wider and fainter than the last — so the
  // ribbon has a soft falloff edge and a broader bloom around the core,
  // without raising the peak brightness at the centerline.
  const CORE_WIDTH_MM  = 0.4;   // tight bright centerline
  const HALO_WIDTH_MM  = 1.4;   // mid glow
  const BLOOM_WIDTH_MM = 4.2;   // wide diffuse bloom (soft edge)
  const CORE_OPAC  = 0.58;      // low: brighter reads as too bright
  const HALO_OPAC  = 0.18;
  const BLOOM_OPAC = 0.06;

  // Only break the polyline on obvious rapids / retracts.
  // Use 3D distance so legitimate vertical plunges (contour side-passes)
  // don't get split — only true rapid repositioning breaks the line.
  const BREAK_3D_MM = 50;

  // The ribbons are drawn incrementally, so a texture's tens of thousands of moves stay cheap.
  // Each ribbon keeps one Float32Array, doubled when full; a move appends its new
  // segments (18 floats a ribbon), uploads only that range and moves the draw range to the end. The
  // whole trail is drawn again only where what is drawn changes behind the end: a step's box, the
  // print stack's fill at toolpaths.
  const CAP0 = 18 * 1024;       // floats a ribbon starts with (1024 segments)
  let ribbons = [];             // [{ obj, hw, uv }] bloom, halo, core, look
  // the skin's own look (in wet plastic like glass … in classic
  // a little like barber poles): one more ribbon, drawn by a shader from where it is along the path
  // (s, mm) and across it (t, -1..1); swarf keeps its glowing light
  let look = null, sAcc = 0;
  const LOOK_WIDTH_MM = 1.8;
  const LOOK_TINT = 0xcfe3ea, LOOK_RIM = 0x4f5f68;
  // the toolpaths view's cut (filled from the print stack) rather than a simulate run: a skin may
  // draw it as thinner, darker lines (--sk3d-path-preview-*), so a close pattern reads as lines
  let previewing = false;
  // the toolpaths view's "cuts" box is off: the preview's trail hides with Kiri's own cut lines
  let cutsOff = false;
  let cap = 0;                  // floats each ribbon's array holds
  let drawn = 0;                // floats of it drawn
  let synced = true;            // what is drawn is the polylines' segments (a rebuild with none to draw keeps the last drawing)

  // one ribbon: a mesh of quads, one per segment (putSeg), additive so the centerline is brightest
  function buildRibbon(color, opacity, renderOrder) {
    const THREE = window.THREE;
    const mat = new THREE.MeshBasicMaterial({
      color, transparent: true, opacity,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      depthTest: false,
      side: THREE.DoubleSide,
      fog: false,
    });
    const obj = new THREE.Mesh(newGeometry(new Float32Array(cap)), mat);
    obj.renderOrder = renderOrder;
    obj.frustumCulled = false;
    return obj;
  }
  // GLASS: a clear tube, its rims darker (seen edge-on), a white streak where the light catches it.
  // POLE: red, white and blue bands turning round it, shaded as a round rod
  function buildLook() {
    const THREE = window.THREE;
    const mat = new THREE.ShaderMaterial({
      uniforms: { mode: { value: 0 }, pitch: { value: 4.5 }, tint: { value: new THREE.Color(LOOK_TINT) }, rim: { value: new THREE.Color(LOOK_RIM) } },
      vertexShader: 'attribute vec2 st; varying vec2 vSt; void main() { vSt = st; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: [
        'uniform float mode; uniform float pitch; uniform vec3 tint; uniform vec3 rim; varying vec2 vSt;',
        'void main() {',
        '  float t = clamp(vSt.y, -1.0, 1.0), n = sqrt(max(0.0, 1.0 - t * t));',
        '  if (mode < 0.5) {',
        '    float edge = pow(1.0 - n, 2.0), streak = smoothstep(0.16, 0.0, abs(t + 0.42)) * 0.9 + smoothstep(0.1, 0.0, abs(t - 0.55)) * 0.35;',
        '    vec3 c = mix(mix(tint, rim, edge), vec3(1.0), streak);',
        // nearly opaque: the joins of a translucent ribbon double up into speckle; the glass is in the rims and streak
        '    gl_FragColor = vec4(c, min(1.0, 0.82 + 0.18 * edge + 0.3 * streak));',
        '  } else {',
        '    float band = fract(vSt.x / pitch + t * 0.9 / pitch);',
        '    vec3 c = band < 0.34 ? vec3(0.80, 0.10, 0.12) : band < 0.5 ? vec3(0.97) : band < 0.84 ? vec3(0.13, 0.27, 0.62) : vec3(0.97);',
        '    c *= 0.55 + 0.45 * n; c += vec3(0.35) * smoothstep(0.18, 0.0, abs(t + 0.4));',
        '    gl_FragColor = vec4(c, 1.0);',
        '  }',
        '}'
      ].join('\n'),
      transparent: true, depthWrite: false, depthTest: false, side: THREE.DoubleSide,
    });
    const obj = new THREE.Mesh(newGeometry(new Float32Array(cap), true), mat);
    obj.renderOrder = 1000;
    obj.frustumCulled = false;
    obj.visible = false;
    return obj;
  }
  function newGeometry(arr, uv, st) {
    const THREE = window.THREE, geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(arr, 3).setUsage(THREE.DynamicDrawUsage));
    if (uv) geo.setAttribute('st', new THREE.BufferAttribute(st || new Float32Array(arr.length / 3 * 2), 2).setUsage(THREE.DynamicDrawUsage));
    geo.setDrawRange(0, drawn / 3);
    return geo;
  }
  // every ribbon's array at size floats, what is drawn carried over; the old geometry is disposed
  function resize(size) {
    for (const r of ribbons) {
      const arr = new Float32Array(size), old = r.obj.geometry;
      arr.set(old.attributes.position.array.subarray(0, drawn));
      let st = null;
      if (r.uv) { st = new Float32Array(size / 3 * 2); st.set(old.attributes.st.array.subarray(0, drawn / 3 * 2)); }
      r.obj.geometry = newGeometry(arr, r.uv, st);
      old.dispose();
    }
    cap = size;
  }

  // One A→B segment's flat-ribbon quads, appended to every ribbon. Each point may carry w, the cut's
  // width there (the step's bit at that depth, widthAt); each ribbon makes its own width from it (r.wf),
  // or keeps its fixed one when it is not known. A segment that continues the last one drawn (join) is
  // mitered to it: the shared corner is moved to the bisector on both, so a curve is one ribbon, not
  // loose rectangles folding into bowties. A steep move (the V-carve going down a corner) keeps the
  // direction the ribbon was going: its own XY direction is a sliver and would spin the ribbon.
  let lastSeg = null;           // { off, nx, ny, nz } the segment drawn last, for the next one's join
  let dirtyFrom = Infinity;     // the lowest float a join rewrote behind the end
  const hwOf = (r, p) => (p && p.w > 0 && r.wf ? r.wf(p.w) : r.hw * 2) / 2;
  function putSeg(a, b, join) {
    const tx = b.x - a.x, ty = b.y - a.y, tz = b.z - a.z;
    const len3 = Math.hypot(tx, ty, tz);
    if (len3 < 1e-4) return;
    const lenXY = Math.hypot(tx, ty);
    const prev = join && lastSeg && lastSeg.off === drawn - 18 ? lastSeg : null;
    let nx, ny, nz = 0;
    if (prev && lenXY < 0.35 * len3 && prev.nz === 0) { nx = prev.nx; ny = prev.ny; }
    else if (lenXY > 1e-4) { nx = ty / lenXY; ny = -tx / lenXY; }
    else { nx = 1; ny = 0; }
    // the corner at a: the bisector of the two, longer by 1/cos of half the turn (at most 2x); a turn back
    // on itself (a zig-zag's end) is not mitered, it would fold
    let mx = nx, my = ny, ms = 1;
    if (prev && prev.nz === 0 && nz === 0) {
      const d = prev.nx * nx + prev.ny * ny;
      if (d > -0.3) {
        const bx = prev.nx + nx, by = prev.ny + ny, bl = Math.hypot(bx, by);
        if (bl > 1e-6) { mx = bx / bl; my = by / bl; ms = Math.min(2, 1 / Math.max(0.5, mx * nx + my * ny)); }
      }
    }
    if (drawn + 18 > cap) resize(Math.max(cap * 2, drawn + 18));
    for (const r of ribbons) {
      const v = r.obj.geometry.attributes.position.array, o = drawn;
      const ha = hwOf(r, a), hb = hwOf(r, b);
      const ax = mx * ha * ms, ay = my * ha * ms, dz = nz;
      const bx = nx * hb, by = ny * hb;
      const aLx = a.x - ax, aLy = a.y - ay, aLz = a.z - dz;
      const aRx = a.x + ax, aRy = a.y + ay, aRz = a.z + dz;
      const bLx = b.x - bx, bLy = b.y - by, bLz = b.z;
      const bRx = b.x + bx, bRy = b.y + by, bRz = b.z;
      // the last segment's end corners move to the same mitered points
      if (prev && (mx !== nx || my !== ny)) {
        const q = prev.off;
        v[q + 6] = aRx; v[q + 7] = aRy; v[q + 12] = aRx; v[q + 13] = aRy;
        v[q + 15] = aLx; v[q + 16] = aLy;
      }
      // tri 1: aL, aR, bR
      v[o]      = aLx; v[o + 1]  = aLy; v[o + 2]  = aLz;
      v[o + 3]  = aRx; v[o + 4]  = aRy; v[o + 5]  = aRz;
      v[o + 6]  = bRx; v[o + 7]  = bRy; v[o + 8]  = bRz;
      // tri 2: aL, bR, bL
      v[o + 9]  = aLx; v[o + 10] = aLy; v[o + 11] = aLz;
      v[o + 12] = bRx; v[o + 13] = bRy; v[o + 14] = bRz;
      v[o + 15] = bLx; v[o + 16] = bLy; v[o + 17] = bLz;
      if (r.uv) {
        const w = r.obj.geometry.attributes.st.array, q = o / 3 * 2, sa = sAcc, sb = sAcc + len3;
        // aL aR bR · aL bR bL: along, across
        w[q] = sa; w[q + 1] = -1; w[q + 2] = sa; w[q + 3] = 1; w[q + 4] = sb; w[q + 5] = 1;
        w[q + 6] = sa; w[q + 7] = -1; w[q + 8] = sb; w[q + 9] = 1; w[q + 10] = sb; w[q + 11] = -1;
      }
    }
    if (prev && (mx !== nx || my !== ny)) dirtyFrom = Math.min(dirtyFrom, prev.off);
    lastSeg = { off: drawn, nx, ny, nz: lenXY > 1e-4 || prev ? 0 : 1 };
    sAcc += len3;
    drawn += 18;
  }
  // floats [from, drawn) are new: upload them, draw to the end
  function show(from) {
    for (const r of ribbons) {
      const geo = r.obj.geometry, attr = geo.attributes.position;
      if (drawn > from && attr.addUpdateRange) attr.addUpdateRange(from, drawn - from);
      attr.needsUpdate = true;
      const st = geo.attributes.st;
      if (st) { if (drawn > from && st.addUpdateRange) st.addUpdateRange(from / 3 * 2, (drawn - from) / 3 * 2); st.needsUpdate = true; }
      geo.setDrawRange(0, drawn / 3);
      geo.boundingSphere = null;
    }
  }

  function ensure() {
    if (core) return true;
    if (!window.THREE || !space || !space.world) return false;
    cap = CAP0; drawn = 0; synced = true;
    bloom = buildRibbon(BLOOM_COLOR, BLOOM_OPAC, 997);
    halo  = buildRibbon(HALO_COLOR,  HALO_OPAC,  998);
    core  = buildRibbon(CORE_COLOR,  CORE_OPAC,  999);
    look  = buildLook();
    ribbons = [
      { obj: bloom, hw: BLOOM_WIDTH_MM / 2, wf: w => Math.min(BLOOM_WIDTH_MM, Math.max(0.6, 1.6 * w)) },
      { obj: halo, hw: HALO_WIDTH_MM / 2, wf: w => Math.min(HALO_WIDTH_MM, Math.max(0.3, 0.8 * w)) },
      { obj: core, hw: CORE_WIDTH_MM / 2, wf: w => Math.min(CORE_WIDTH_MM, Math.max(0.15, 0.35 * w)) },
      { obj: look, hw: LOOK_WIDTH_MM / 2, uv: true, wf: w => w },
    ];
    space.world.add(bloom);
    space.world.add(halo);
    space.world.add(core);
    space.world.add(look);
    reskin();
    return true;
  }

  // skins (swarf-skin.js): the trail's colors, and normal blending where the sky is pale
  // (additive light adds nothing to white)
  function reskin() {
    const S = window.SwarfSkin, THREE = window.THREE;
    if (!core || !THREE) return;
    const add = !S || S.number('trail-additive', 1) > 0.5;
    const set = (o, key, base) => {
      o.material.color.setHex(S ? S.color(key, base) : base);
      o.material.blending = add ? THREE.AdditiveBlending : THREE.NormalBlending;
      o.material.needsUpdate = true;
    };
    set(bloom, 'trail-bloom', BLOOM_COLOR); set(halo, 'trail-halo', HALO_COLOR); set(core, 'trail-core', CORE_COLOR);
    // wet plastic: glass; classic: a barber pole; swarf: the light alone
    look.material.uniforms.mode.value = skinNow() === 'classic' ? 1 : 0;
    if (lookStyle() && previewing) rebuild();
    cutLines();
    applyVisibility();
  }
  // Kiri's own cut lines in the toolpaths view, colored by feed: a skin with a preview line color
  // (--sk3d-path-preview-line) draws them in it, any other skin in their own colors
  let cutMeshes = [];
  function cutLines() {
    const S = window.SwarfSkin, line = S ? S.color('path-preview-line', null) : null;
    for (const m of cutMeshes) for (const mat of [].concat(m.material || [])) {
      if (!mat || !mat.color) continue;
      if (mat.userData.swarfColor === undefined) mat.userData.swarfColor = mat.color.getHex();
      mat.color.setHex(line !== null ? line : mat.userData.swarfColor);
    }
    const api = window.kiri && window.kiri.api;
    if (api && api.space && api.space.update) api.space.update();
  }
  // the look ribbon's width and colors: the skin's preview ones while the toolpaths view shows
  // the cut, the tube's own in simulate; true when its width changed
  function lookStyle() {
    if (!look) return false;
    const S = window.SwarfSkin, w = previewing && S ? S.number('path-preview-width', 0) : 0;
    const r = ribbons.find(r => r.obj === look), hw = (w > 0 ? w : LOOK_WIDTH_MM) / 2, was = r.hw;
    r.hw = hw;
    r.wf = w > 0 ? null : (cw => cw);
    const u = look.material.uniforms;
    u.tint.value.setHex(w > 0 ? S.color('path-preview-tint', LOOK_TINT) : LOOK_TINT);
    u.rim.value.setHex(w > 0 ? S.color('path-preview-rim', LOOK_RIM) : LOOK_RIM);
    return hw !== was;
  }
  window.addEventListener('swarf.skin', reskin);

  function clearTrail() {
    polylines = [[]]; lastPos = null;
    window.__swarfLSMoves = 0;
    window.__swarfLSPoints = 0;
    if (!core) return;
    drawn = 0; sAcc = 0; synced = true; lastSeg = null;
    // a long run's arrays go back to the start size
    if (cap > CAP0) resize(CAP0);
    show(0);
  }

  // The whole trail again, from every polyline whose step's box is ticked.
  function rebuild() {
    if (!core) return;
    const was = drawn;
    drawn = 0; sAcc = 0; lastSeg = null; dirtyFrom = Infinity;
    for (const pl of polylines) {
      if (pl.length < 2 || hidden.has(pl.step)) continue;
      for (let i = 0; i < pl.length - 1; i++) putSeg(pl[i], pl[i + 1], i > 0);
    }
    dirtyFrom = Infinity;
    if (drawn === 0) {
      // every step's box unticked: the trail empties (it kept the last drawing before)
      if (hidden.size) { window.__swarfLSPoints = 0; synced = true; show(0); }
      else { drawn = was; synced = was === 0; }
      return;
    }
    synced = true;
    window.__swarfLSPoints = drawn / 3;
    show(0);
  }
  // after a move: the segments it added (polylines[from] had `had` points before it, the ones after
  // it are new), appended to what is drawn
  function extend(from, had) {
    if (!synced) { rebuild(); return; }
    const was = drawn;
    dirtyFrom = Infinity;
    for (let k = from; k < polylines.length; k++) {
      const pl = polylines[k];
      if (hidden.has(pl.step)) continue;
      for (let i = k === from ? Math.max(0, had - 1) : 0; i < pl.length - 1; i++) putSeg(pl[i], pl[i + 1], i > 0);
    }
    if (drawn === was) return;
    window.__swarfLSPoints = drawn / 3;
    show(Math.min(was, dirtyFrom));
    dirtyFrom = Infinity;
  }

  // Extract segment pairs from a Three.js BufferGeometry. Handles both
  // regular LineSegments (paired vertices in position attribute) and
  // LineSegments2 / LineSegmentsGeometry (instanceStart / instanceEnd).
  function extractSegments(geom) {
    const out = [];
    if (!geom || !geom.attributes) return out;
    const a = geom.attributes.instanceStart;
    const b = geom.attributes.instanceEnd;
    if (a && b && a.array && b.array) {
      const aa = a.array, ba = b.array;
      const n = Math.min(aa.length, ba.length);
      for (let i = 0; i + 2 < n; i += 3) {
        out.push([
          { x: aa[i], y: aa[i+1], z: aa[i+2] },
          { x: ba[i], y: ba[i+1], z: ba[i+2] },
        ]);
      }
      return out;
    }
    const pos = geom.attributes.position;
    if (!pos || !pos.array) return out;
    const arr = pos.array;
    for (let i = 0; i + 5 < arr.length; i += 6) {
      out.push([
        { x: arr[i],   y: arr[i+1], z: arr[i+2] },
        { x: arr[i+3], y: arr[i+4], z: arr[i+5] },
      ]);
    }
    return out;
  }

  // the trail from the rendered print stack at preview.end, so the toolpaths view shows the cut
  // before any simulate; simulate clears it and draws from swarf.tool.move. Long segments
  // are dropped as rapids.
  function populateFromPrintStack() {
    if (!ensure()) return;
    const api = window.kiri && window.kiri.api;
    const stack = api && api.stacks && api.stacks.getStack && api.stacks.getStack('print');
    if (!stack || !stack.obj) { clearTrail(); return; }
    polylines = [[]];
    const top = boardTop();
    const meshes = stack.obj.meshes || [];
    // a cut-out's straight sides can be single moves 168 and 610 mm long, and a
    // "longer than 50 mm is a rapid" rule would drop them, so the trail would show only the curve and the
    // part read as half cut. The stack names each mesh's layer: take the cuts, at any length.
    const named = meshes.some(m => m && m.userData && m.userData.layer);
    let kept = 0;
    cutMeshes = meshes.filter(m => m && m.userData && m.userData.layer === 'milling');
    cutLines();
    for (const m of meshes) {
      if (!m || !m.geometry) continue;
      if (named && m.userData.layer !== 'milling') continue;
      for (const seg of extractSegments(m.geometry)) {
        const a = seg[0], b = seg[1];
        const d = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
        if (d < 1e-4 || (!named && d > BREAK_3D_MM)) continue;
        const c = clip(a, b, top);
        if (!c) continue;
        polylines.push(c);
        kept++;
      }
    }
    window.__swarfLSPrePop = kept;
    previewing = true;
    try { cutsOff = (api.conf.get().labels || {})[`${api.mode.get()}-${api.view.get()}-milling`] === false; } catch (e) { cutsOff = false; }
    lookStyle();
    rebuild();
  }

  // The trail is where the bit cuts, not where it travels: above the board's top it is in the air
  // (lifts to clearance, hops between dots), and drawn there, a texture's thousands of lifts would stand
  // as a gray fence over the part that reads as material puffed out of it. Every
  // segment is clipped to just under the top (riding the top cuts nothing); what is wholly above it
  // is not drawn.
  function boardTop() {
    try {
      const st = window.kiri.api.conf.get().stock;
      if (st && st.z > 0) return (st.center && st.center.z != null ? st.center.z + st.z / 2 : st.z) - 0.02;
    } catch (e) { /* no stock yet */ }
    return Infinity;
  }
  const at = (a, b, z) => { const t = (z - a.z) / (b.z - a.z); return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z }; };
  // a segment a→b clipped to z <= top, or null when it is all in the air
  function clip(a, b, top) {
    const ai = a.z <= top, bi = b.z <= top;
    if (ai && bi) return [a, b];
    if (!ai && !bi) return null;
    return ai ? [a, at(a, b, top)] : [at(a, b, top), b];
  }

  // How wide the bit cuts at z (mm), for step (its place in the step list), or 0 when not known.
  // A V: its tip and the cone out to its diameter; a ball: the chord at that depth; a straight bit, a
  // drill: its diameter. Never under 0.2 mm, so a V's first touch still shows.
  let bitCache = { key: null, bits: [] };
  function bitOfStep(step) {
    const api = window.kiri && window.kiri.api;
    let s; try { s = api.conf.get(); } catch (e) { return null; }
    const ops = (s.process && s.process.ops) || [], tools = s.tools || [];
    const key = ops.map(o => o && o.tool).join() + '|' + tools.length;
    if (bitCache.key !== key) bitCache = { key, bits: [] };
    if (bitCache.bits[step] !== undefined) return bitCache.bits[step];
    const op = ops[step], t = op && tools.find(t => t.id === op.tool);
    let bit = null;
    if (t) {
      const mm = v => (t.metric ? v : v * 25.4) || 0, D = mm(t.flute_diam || t.shaft_diam);
      if (D > 0) {
        if (t.type === 'tapermill' || t.type === 'taperball') {
          const tip = mm(t.taper_tip), half = t.taper_angle > 0 ? t.taper_angle : Math.atan((D - tip) / 2 / Math.max(1e-6, mm(t.flute_len))) * 180 / Math.PI;
          bit = { kind: 'v', D, tip, tan: Math.tan(Math.max(1, Math.min(89, half)) * Math.PI / 180) };
        } else if (t.type === 'ballmill') bit = { kind: 'ball', D };
        else bit = { kind: 'flat', D };
      }
    }
    return (bitCache.bits[step] = bit);
  }
  function widthAt(step, z, top) {
    if (step == null || !isFinite(top)) return 0;
    const bit = bitOfStep(step);
    if (!bit) return 0;
    const d = Math.max(0, top + 0.02 - z);
    let w = bit.D;
    if (bit.kind === 'v') w = Math.min(bit.D, bit.tip + 2 * d * bit.tan);
    else if (bit.kind === 'ball') { const r = bit.D / 2; w = d >= r ? bit.D : 2 * Math.sqrt(Math.max(0, r * r - (r - d) * (r - d))); }
    return Math.max(0.2, w);
  }

  function onMove(evt) {
    window.__swarfLSMoves = (window.__swarfLSMoves || 0) + 1;
    // a move still on its way when simulate was left does not start a new trail
    const v = window.kiri?.api?.view;
    if (v?.is_animate && !v.is_animate()) return;
    if (!ensure()) return;
    const pos = (evt && evt.detail) ? evt.detail.pos : (evt && evt.pos);
    if (!pos) return;
    if (!polylines.length) polylines.push([]);
    const from = polylines.length - 1, had = polylines[from].length, top = boardTop();
    // the toolpath's own points passed since the last frame (anim-2d.js via), then where the bit is now:
    // the trail is the path, its corners and rings, at any simulate speed
    const via = evt.via || (evt.detail && evt.detail.via);
    if (Array.isArray(via)) {
      for (const q of via) addPoint(q, q.step != null ? q.step : evt.step, top, true);
      window.__swarfLSVia = (window.__swarfLSVia || 0) + via.length;
    }
    addPoint(pos, evt.step, top, Array.isArray(via));
    extend(from, had);
  }
  // one point of the bit's way: a line in the board, broken where it leaves the top. A frame's sample
  // (no path points with it) more than 50 mm from the last is a jump, not a cut
  function addPoint(pos, step, top, onPath) {
    const prev = lastPos;
    if (prev && prev.x === pos.x && prev.y === pos.y && prev.z === pos.z) return;
    const p = { x: pos.x, y: pos.y, z: pos.z, w: widthAt(step, pos.z, top) };
    lastPos = p;
    // a new step starts its own line (from where the last one ended), so its box hides only its own cut
    if (step != null) { addStepBox(step); const a = polylines[polylines.length - 1]; if (a.step !== step) { if (a.length > 1) polylines.push([a[a.length - 1]]); polylines[polylines.length - 1].step = step; } }
    const active = polylines[polylines.length - 1];
    if (prev) {
      const d3 = Math.hypot(p.x - prev.x, p.y - prev.y, p.z - prev.z);
      const c = !onPath && d3 > BREAK_3D_MM ? null : clip(prev, p, top);
      if (!c) { if (active.length) newLine(step); return; }
      // into the board from the air: a new line from where it entered
      if (prev.z > top) { c[0].w = widthAt(step, c[0].z, top); newLine(step).push(c[0]); }
      if (c[1] !== p) c[1].w = widthAt(step, c[1].z, top);
      polylines[polylines.length - 1].push(c[1]);
      // out of the board: the line ends at the top
      if (p.z > top) newLine(step);
    } else if (p.z <= top) active.push(p);
  }
  // for the probes: each step's drawn segments, and whether its box hides them
  // which look draws the trail now (probe_skin_trail.mjs)
  window.__swarfLSLook = () => ({ light: !!(core && core.visible), look: !!(look && look.visible), mode: look ? look.material.uniforms.mode.value : null });
  // the trail's extent in X and Y (probe_cutout_perimeter: a cut-out's long straight sides are in it)
  window.__swarfLSSpan = () => { let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, n = 0; for (const pl of polylines) for (const p of pl) { n++; if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y; } return { x0, y0, x1, y1, n }; };
  // how far a point (x, y) is from the trail, in XY (probe_cutout_perimeter: the middle of each side)
  window.__swarfLSNear = (x, y) => { let best = Infinity; for (const pl of polylines) for (let i = 0; i + 1 < pl.length; i++) { const a = pl[i], b = pl[i + 1], dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy; const t = L ? Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / L)) : 0; best = Math.min(best, Math.hypot(a.x + t * dx - x, a.y + t * dy - y)); } return best; };
  window.__swarfLSSteps = () => { const o = {}; for (const pl of polylines) { const k = String(pl.step); o[k] = o[k] || { segs: 0, hidden: hidden.has(pl.step) }; o[k].segs += Math.max(0, pl.length - 1); } return o; };
  function newLine(step) { const l = []; l.step = step; polylines.push(l); return l; }

  // ---- each step's paths on and off: when simulate is done the visible
  // toolpaths turn on and off with checkboxes, as toolpaths does -------------
  // The boxes are Kiri's own layer toggles (api.uc.newBoolean in #layers, the toolpaths view's bit ·
  // direction · moves · cuts row), one per step named as the step list names it, raised above the
  // sim bar. They work while it plays too: a step's box appears when its cut begins. Every run
  // starts with all of them ticked, so a hidden step is never carried into the next simulate.
  const hidden = new Set();   // steps whose trail is off
  let boxes = {};             // step -> its checkbox
  function stepLabel(i) {
    let rec;
    try { rec = (window.kiri.api.conf.get().process.ops || [])[i]; } catch (e) { /* no settings */ }
    if (!rec || Array.isArray(rec)) return `step ${i + 1}`;
    // as init-ui.js opRender names the step: DRAW's engrave, TEX's mark, else its type (and #note)
    if (rec.engrave) return 'engrave';
    if (rec.type === 'texture' || rec.type === 'pierce' || rec.type === 'inlay' || rec.type === 'vcarve') return String(rec.texlabel || rec.type).replace(/^([\w-]+): (.+?) on .*$/, '$1 · $2');
    const tag = rec.note ? rec.note.split(' ').find(v => v.charAt(0) === '#') : null;
    return (rec.mode ? rec.type + ' ' + rec.mode : rec.type) + (tag ? ` (${tag.slice(1)})` : '');
  }
  function addStepBox(step) {
    if (boxes[step] && boxes[step].isConnected) return;
    const api = window.kiri && window.kiri.api, uc = api && api.uc, row = document.getElementById('layers');
    if (!uc || !row) return;
    // two steps of one name are told apart by a number, as "outline 2"
    const base = stepLabel(step), used = new Set(Object.values(boxes).filter(b => b.isConnected).map(b => b.swarfLabel));
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base} ${n}`;
    const cp = uc.checkpoint();
    uc.setGroup(row);
    const box = uc.newBoolean(name, () => { if (box.checked) hidden.delete(step); else hidden.add(step); rebuild(); api.space && api.space.update && api.space.update(); }, { title: `show or hide the paths of the ${name} step` });
    uc.restore(cp);
    box.checked = !hidden.has(step);
    box.swarfLabel = name; box.dataset.step = String(step);
    box.parentNode.classList.add('swarf-sim-path');
    boxes[step] = box;
    showBoxes();
  }
  // the row shows in simulate, above its bar, while the trail is on (with it off there is nothing to toggle)
  function showBoxes() {
    const api = window.kiri && window.kiri.api, row = document.getElementById('layers'), bar = document.getElementById('layer-animate');
    if (!row) return;
    const anim = !!(api && api.view && api.view.is_animate && api.view.is_animate());
    const on = anim && window.__swarfLightstream !== false && !!row.querySelector('.swarf-sim-path');
    document.body.classList.toggle('swarf-sim-paths', on);
    if (bar && bar.offsetHeight) document.documentElement.style.setProperty('--swarf-simbar-h', bar.offsetHeight + 'px');
    if (on) row.style.display = 'flex';
    else if (anim) row.style.display = 'none';
  }
  // a new simulate (or leaving it) takes the boxes away and ticks every step again
  function dropBoxes() {
    hidden.clear(); boxes = {};
    for (const r of document.querySelectorAll('#layers .swarf-sim-path')) r.remove();
    showBoxes();
  }

  const skinNow = () => document.documentElement.getAttribute('data-skin') || 'swarf';
  function applyVisibility() {
    const on = window.__swarfLightstream !== false, styled = skinNow() === 'glass' || skinNow() === 'classic';
    if (core)  core.visible  = on && !styled;
    if (halo)  halo.visible  = on && !styled;
    if (bloom) bloom.visible = on && !styled;
    if (look)  look.visible  = on && styled;
    if (previewing && cutsOff) for (const r of [core, halo, bloom, look]) if (r) r.visible = false;
  }

  function attach() {
    space = window.moto && window.moto.space;
    const api = window.kiri && window.kiri.api;
    if (!space || !space.world || !api || !api.event) return false;
    api.event.on('swarf.tool.move', ({ pos, step, via }) => onMove({ pos, step, via }));
    const simulating = () => { previewing = false; lookStyle(); };
    api.event.on('animate',          () => { ensure(); clearTrail(); simulating(); applyVisibility(); });
    // every step has its box from the start, so a step can be hidden before it runs
    const allBoxes = () => { let ops = []; try { ops = window.kiri.api.conf.get().process.ops || []; } catch (e) { /* no settings */ }
      ops.forEach((o, i) => { if (o && !Array.isArray(o) && o.type !== '|' && !o.disabled) addStepBox(i); }); };
    api.event.on('function.animate', () => { ensure(); clearTrail(); simulating(); applyVisibility(); dropBoxes(); setTimeout(allBoxes, 0); });
    api.event.on('view.set', () => { if (!(api.view.is_animate && api.view.is_animate())) dropBoxes(); });
    window.addEventListener('swarf.lightstream.toggle', showBoxes);
    window.addEventListener('resize', showBoxes);
    window.addEventListener('swarf.clear', clearTrail);
    // the sim bar's lightstreams pill
    window.addEventListener('swarf.lightstream.toggle', applyVisibility);
    // leaving simulate leaves no partial trail behind
    api.event.on('animate.end',   clearTrail);
    api.event.on('preview.begin', clearTrail);
    api.event.on('preview.end',   populateFromPrintStack);
    const cuts = off => label => { if (label !== 'milling') return; cutsOff = off; applyVisibility(); api.space && api.space.update && api.space.update(); };
    api.event.on('stack.hide', cuts(true));
    api.event.on('stack.show', cuts(false));
    return true;
  }

  let tries = 0;
  const poll = setInterval(() => {
    if (attach() || ++tries > 200) clearInterval(poll);
  }, 100);
})();
