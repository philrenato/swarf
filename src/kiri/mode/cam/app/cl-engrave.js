/** swarf: the engrave step (Phil 12-08) — pick faces on a part, and a bit runs on them.
 *
 * Picking is Kiri's surface select (CAM.surface_toggle): a click on a part takes the whole logical face
 * under it (the touching triangles that turn less than the follow angle), lit on the part, and a click
 * on a lit face drops it. The step keeps the faces as op.surfaces[widget.id] = [face ids].
 *
 * When the toolpaths are made (slice.begin) the step is filled for the worker (op-engrave.js):
 *   a V-bit: the faces' outline, V-carved by the TEX core, no deeper than the faces sit below the
 *            part's top (a recess keeps its floor; a face on the top is carved as deep as it is wide)
 *   a flat or ball bit: Kiri's pocket clears down to the faces
 */

import { api } from '../../../app/api.js';
import { env, clearPops } from './init-ui.js';
import { CAM } from './dispatch.js';

const DEG2RAD = Math.PI / 180;

let picking = null, alert = null;

// a library tool as the TEX core's bit (swarf-tex.js bitOf), or null
function bitOf(t) {
    if (!t) return null;
    const mm = v => (t.metric ? v : v * 25.4) || 0;
    const d = mm(t.flute_diam || t.shaft_diam);
    if (!(d > 0)) return null;
    const flute = mm(t.flute_len) > 0 ? mm(t.flute_len) : undefined;
    if (t.type === 'tapermill') {
        const half = t.taper_angle > 0 ? t.taper_angle : Math.atan((d - mm(t.taper_tip)) / 2 / Math.max(1e-6, mm(t.flute_len))) * 180 / Math.PI;
        return half > 1 && half < 89 ? { id: `lib${t.id}`, name: t.name, type: 'v', angle: 2 * half, diameter: d, flute } : null;
    }
    if (t.type === 'ballmill') return { id: `lib${t.id}`, name: t.name, type: 'ball', diameter: d, flute };
    return { id: `lib${t.id}`, name: t.name, type: 'flat', diameter: d, flute };
}

const toolsOf = () => (api.conf.get().tools || []);
const toolFor = rec => toolsOf().find(t => t.id === rec.tool);

/** the library's V-bit for a new engrave step: the 60° one, else the nearest to 60° (Phil 12-09), or null */
export function defaultVBit() {
    const vs = toolsOf().filter(t => t.type === 'tapermill' && bitOf(t));
    return vs.length ? vs.sort((a, b) => Math.abs(bitOf(a).angle - 60) - Math.abs(bitOf(b).angle - 60) || bitOf(a).angle - bitOf(b).angle)[0] : null;
}

/** how many faces a step has picked, on how many parts */
export function picked(rec) {
    const s = rec && rec.surfaces || {};
    const parts = Object.entries(s).filter(([wid, l]) => l && l.length && api.widgets.forid(wid));
    return { faces: parts.reduce((n, [, l]) => n + l.length, 0), parts: parts.length };
}

export const isPicking = rec => !!picking && (!rec || picking.rec === rec);

/** start picking faces for this step (or stop, if it is the one picking) */
export function pickFaces(rec, onchange) {
    if (picking) { const was = picking.rec; pickDone(); if (was === rec) return; }
    clearPops();
    rec.surfaces = rec.surfaces || {};
    const radians = (rec.follow ?? api.conf.get().controller.edgeangle ?? 10) * DEG2RAD;
    picking = { rec, onchange };
    alert = api.show.alert(rec.type === 'pocket'
        ? 'click the floor of a recess on the part: the pocket clears down to it. Click it again to drop it; Esc or done picking when finished'
        : 'click a face on the part to engrave it, click it again to drop it; Esc or done picking when finished');
    CAM.surface_prep((env.currentIndex || 0) * 180 / Math.PI, () => {
        if (!picking || picking.rec !== rec) return;
        // the faces already picked, lit again
        for (const [wid, arr] of Object.entries(rec.surfaces)) {
            const w = api.widgets.forid(wid);
            if (w && arr && arr.length) for (const id of arr) CAM.surface_toggle(w, id, radians, () => {});
        }
    });
    api.feature.on_mouse_up = (obj) => {
        if (!picking || !obj || !obj.face || !obj.object || !obj.object.widget) return;
        const { face } = obj, w = obj.object.widget;
        if (w.track && w.track.synth) return;
        const id = Math.min(face.a, face.b, face.c) / 3;
        CAM.surface_toggle(w, id, radians, ids => {
            // the roots (Kiri's pocket expands them in the worker) and every triangle they take (the outline)
            rec.faces = rec.faces || {};
            const all = Object.values(w._surfaces || {}).flat();
            if (ids && ids.length) rec.surfaces[w.id] = ids; else delete rec.surfaces[w.id];
            if (ids && ids.length && all.length) rec.faces[w.id] = all; else delete rec.faces[w.id];
            api.conf.save();
            if (picking && picking.onchange) picking.onchange();
        });
    };
    if (onchange) onchange();
}

export function pickDone() {
    if (!picking) return;
    const { rec, onchange } = picking;
    picking = null;
    for (const wid of Object.keys(rec.surfaces || {})) {
        const w = api.widgets.forid(wid);
        if (w) CAM.surface_clear(w); else { delete rec.surfaces[wid]; if (rec.faces) delete rec.faces[wid]; }
    }
    if (alert) api.hide.alert(alert);
    alert = null;
    api.feature.on_mouse_up = undefined;
    api.conf.save();
    if (onchange) onchange();
}

// The picked faces' outline, in the part's frame (its mesh's own coordinates): the edges only one picked
// triangle uses, joined end to end. And the faces' highest point: a V-carve never goes below it.
export function facesOutline(widget, ids) {
    const P = widget.mesh.geometry.attributes.position;
    const key = i => `${P.getX(i).toFixed(3)},${P.getY(i).toFixed(3)}`;
    const xy = new Map(), edges = new Map();
    let zhi = -Infinity, zlo = Infinity;
    for (const id of ids) {
        const v = [id * 3, id * 3 + 1, id * 3 + 2];
        if (v[2] >= P.count) continue;
        // a wall (seen edge on from above) has no area to carve
        const ax = P.getX(v[0]), ay = P.getY(v[0]), bx = P.getX(v[1]), by = P.getY(v[1]), cx = P.getX(v[2]), cy = P.getY(v[2]);
        if (Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay)) < 1e-6) continue;
        for (const i of v) { xy.set(key(i), [P.getX(i), P.getY(i)]); zhi = Math.max(zhi, P.getZ(i)); zlo = Math.min(zlo, P.getZ(i)); }
        for (const [a, c] of [[v[0], v[1]], [v[1], v[2]], [v[2], v[0]]]) {
            const ka = key(a), kc = key(c);
            if (ka === kc) continue;
            const k = ka < kc ? `${ka}|${kc}` : `${kc}|${ka}`;
            edges.set(k, (edges.get(k) || 0) + 1);
        }
    }
    const next = new Map();
    for (const [k, n] of edges) {
        if (n !== 1) continue;
        const [a, d] = k.split('|');
        (next.get(a) || next.set(a, []).get(a)).push(d);
        (next.get(d) || next.set(d, []).get(d)).push(a);
    }
    const loops = [], seen = new Set();
    for (const s0 of next.keys()) {
        if (seen.has(s0)) continue;
        const L = [];
        let cur = s0, prev = null;
        for (let guard = 0; guard < 1e6; guard++) {
            seen.add(cur); L.push(xy.get(cur));
            const nx = (next.get(cur) || []).find(q => q !== prev && !seen.has(q));
            if (!nx) break;
            prev = cur; cur = nx;
        }
        if (L.length >= 3) loops.push(L);
    }
    return { loops, zhi, zlo };
}

// Each engrave step, filled for the worker when the toolpaths are made
function fill() {
    const s = api.conf.get(), ops = (s.process || {}).ops || [];
    for (const op of ops) {
        if (!op || op.type !== 'engrave') continue;
        op.marks = {};
        const bit = bitOf(toolFor(op));
        const any = picked(op).faces > 0;
        op.engraveMode = !any || !bit ? 'none' : bit.type === 'v' ? 'vcarve' : 'pocket';
        if (op.engraveMode !== 'vcarve') continue;
        for (const [wid, ids] of Object.entries(op.surfaces || {})) {
            const w = api.widgets.forid(wid);
            if (!w || !ids || !ids.length || (w.meta && w.meta.disabled)) continue;
            const g = w.mesh.geometry;
            g.computeBoundingBox();
            const top = g.boundingBox.max.z, thick = top - g.boundingBox.min.z;
            const { loops, zhi } = facesOutline(w, (op.faces && op.faces[wid]) || ids);
            if (!loops.length) continue;
            // a recess: no deeper than its floor; a face on the top: as deep as the cone goes
            const depth = top - zhi;
            const mark = { id: `engrave-${wid}`, loops, fill: { fill: 'vcarve', bit, limit: depth > 0.05 ? depth : 0 } };
            op.marks[wid] = [{ mark, top, thick, part: null }];
        }
    }
}

export function initEngrave() {
    api.event.on('slice.begin', fill);
    // leaving CAM, or another step's own selecting, ends picking
    for (const ev of ['mode.set', 'view.set', 'widget.delete', 'slice.begin']) api.event.on(ev, () => pickDone());
    window.addEventListener('keydown', e => { if (picking && e.key === 'Escape') pickDone(); }, true);
    window.__swarfEngrave = { picked, pickFaces, pickDone, isPicking, facesOutline, defaultVBit, get picking() { return picking ? picking.rec : null; } };
}

