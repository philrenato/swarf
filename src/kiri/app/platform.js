/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { $, h, esc } from '../../moto/webui.js';
import { ajax, js2o } from '../core/utils.js';
import { api } from './api.js';
import { MODES, VIEWS } from './consts.js';
import { colorSchemeRegistry } from './color/schemes.js';
import { load as file_load } from '../../load/file.js';
import { stlUnitsWhy, stlUnitsSay, stlHasTriangle, STL_UNITS, STL_UNIT_NAMES as STL_NAMES } from '../../load/stl.js';
import { load_url as url_load } from '../../load/url.js';
import { newBounds } from '../../geo/bounds.js';
import { Packer } from './pack.js';
import { space } from '../../moto/space.js';
import { THREE } from '../../ext/three.js';
import { Widget, newWidget } from './widget.js';
import { profileSolid } from './swarf-profile.js';
import { JSZip } from '../../ext/jszip-esm.js';

const V0 = new THREE.Vector3(0,0,0);

/**
 * Get current color scheme
 */
function getColorScheme() {
    const mode = api.mode.get_id();
    const theme = api.space.is_dark() ? 'dark' : 'light';
    return colorSchemeRegistry.getScheme(mode, theme);
}

/** Bounds update callback */
let setbounds = undefined;

/** Flag indicating if grouping operation is in progress */
let grouping = false;

/** Maximum Z height of all widgets on platform */
let topZ = 0;

/**
 * Get current settings object.
 * @returns {object} Current configuration
 */
function current() {
    return api.conf.get();
}

/**
 * Get current mode ID constant.
 * @returns {number} Mode ID
 */
function get_mode() {
    return api.mode.get_id();
}

/**
 * Update platform origin position and rulers.
 * Calculates origin based on mode, device, and process settings:
 * - FDM: Corner or center based on device.originCenter/bedRound
 * - CAM: Relative to stock, with optional top origin
 * - 2D modes (LASER, DRAG, WJET, WEDM): Corner, center, or bounds-based
 * - Belt: Special Y offset handling
 * Applies mode-specific origin offsets and updates visual rulers.
 *
 * @param {boolean} [update_bounds=true] - Whether to recalculate bounds first
 */
function update_origin(update_bounds = true) {
    if (update_bounds) {
        platform.update_bounds();
    }

    const settings = current();
    const { device, process, controller, stock, bounds } = settings;
    const { FDM, CAM, SLA, LASER, DRAG, WJET, WEDM } = MODES;
    const TWOD = [ LASER, DRAG, WJET, WEDM ];
    const MODE = get_mode();

    let ruler = controller.showRulers;
    let stockCenter = stock.center || { x: 0, y: 0, z: 0 };
    let isIndexed = process.camStockIndexed;
    let isBelt = device.bedBelt;
    let origin = settings.origin = { x: 0, y: 0, z: 0 };
    let center = MODE === MODES.FDM ? device.originCenter || device.bedRound :
       MODE === MODES.SLA ? false :
       MODE === MODES.CAM ? process.camOriginCenter :
       device.originCenter || process.ctOriginCenter;

    if (MODE === MODES.CAM && process.camOriginTop) {
        origin.z = stock.z + 0.01;
    }

    if (!center) {
        if (MODE === MODES.CAM) {
            origin.x = (-stock.x / 2) + stockCenter.x;
            origin.y = (stock.y / 2) - stockCenter.y;
        } else {
            if (TWOD.contains(MODE) && process.ctOriginBounds) {
                let b = bounds;
                origin.x = b.min.x,
                origin.y = -b.min.y
            } else {
                origin.x = -device.bedWidth / 2;
                origin.y = device.bedDepth / 2;
            }
        }
    } else if (MODE === MODES.CAM) {
        origin.x = stockCenter.x;
        origin.y = -stockCenter.y;
    } else if (TWOD.contains(MODE) && process.ctOriginBounds ) {
        let b = bounds,
            mx = bounds.min.x,
            my = bounds.min.y,
            xd = b.max.x - mx,
            yd = b.max.y - my;
        origin.x += (mx + xd / 2);
        origin.y -= (my + yd / 2);
    } else if (isBelt) {
        origin.y = device.bedDepth / 2;
    }

    // CNC origin offsets
    if (MODE === MODES.CAM) {
        origin.x += process.camOriginOffX;
        origin.y -= process.camOriginOffY;
        origin.z += process.camOriginOffZ;
        if (isIndexed) {
            origin.y = 0;
        }
    }

    //  WireEDM origin offsets
    if (MODE === MODES.WEDM && process.ctOriginBounds) {
        origin.x -= process.ctOriginOffX;
        origin.y += process.ctOriginOffY;
    }
    space.platform.setRulers(ruler, ruler, 1 / api.view.unit_scale(), 'X', isBelt ? 'Z' : 'Y');

    let { x, y, z } = origin;
    let oz = process.camStockIndexed ? z / 2 : z;
    if (controller.showOrigin && MODE !== MODES.SLA) {
        space.platform.setOrigin(x, y, oz, true);
    } else {
        space.platform.setOrigin(x, y, oz, false);
    }
}

/**
 * Update platform size and visual appearance.
 * Sets platform dimensions from device settings, updates grid/rulers,
 * and applies dark mode styling if enabled.
 *
 * @param {boolean} [updateDark=true] - Whether to update dark mode styling
 */
// the floor's own color, kept when a skin first recolors it, so the swarf look gets it back
let baseFloor;
// a new skin repaints the floor, its grid and its rulers
if (self.addEventListener) self.addEventListener('swarf.skin', () => { try { update_size(); } catch (e) { /* not ready */ } });

function update_size(updateDark = true) {
    const { process, device, controller } = current();
    const { showRulers, units } = controller;

    space.platform.setRound(device.bedRound);
    space.platform.setSize(
       parseInt(device.bedWidth || 300),
       parseInt(device.bedDepth || 300),
       parseFloat(device.bedHeight || 5),
       parseFloat(device.maxHeight || 100)
    );

    const ruler = showRulers,
        unitMM = units === 'mm',
        gridMajor = unitMM ? 25 : 25.4,
        gridMinor = unitMM ? 5 : 25.4 / 10;

    if (updateDark) {
       const scheme = getColorScheme();
       // swarf viewport: dark gray background, translucent red (X)
       // and amber (Y) grid lines, bed sized to the machine. Quieter than LastFirst.
       //   sky #14120f  (dark warm gray)
       //   major grid  X = 0x5a1a14  (translucent red)   Y = 0x5a3a14  (translucent amber)
       //   minor grid  X = 0x2a1a14                      Y = 0x2a2012
       // setGrid(major, minor, colorMajor, colorMinor) takes a single color per level,
       // so we alternate by using major=red-ish, minor=amber-ish as the two visible layers.
       // swarf viewport v2: mill-red X rails, iron Y grid,
       // brighter so the bed reads as a Tron-terminal workfield — still the carving
       // instrument, not a poster. CSS adds soft corner bloom via #container gradients.
       // swarf grid v3: lighter translucent gray floor,
       // soft gray grid (red mill-rails read too hot); rulers thinned via faint bone
       // color so they read as helvetica-neue-thin in spirit (real font swap requires
       // a new bitmap atlas — deferred).
       // swarf skins: the floor's colors come from the skin (swarf-skin.js),
       // the red-sky look's own when no skin is set
       const SK = self.SwarfSkin, hex = n => '#' + n.toString(16).padStart(6, '0');
       const skc = (k, d) => SK ? SK.color(k, d) : d, skn = (k, d) => SK ? SK.number(k, d) : d;
       space.platform.set({ light: skn('floor-light', 0.06) });
       space.platform.setFont({ rulerColor: hex(skc('ruler', 0x7a7670)) }); // faint bone, thin-weight feel
       space.platform.setGrid(gridMajor, gridMinor, skc('grid-major', 0x6a6660), skc('grid-minor', 0x3a3833));
       {
           const f = skc('floor', null);
           if (f !== null) { const was = space.platform.setColor(f); if (baseFloor === undefined) baseFloor = was; }
           else if (baseFloor !== undefined) space.platform.setColor(baseFloor);
       }
       space.platform.opacity(skn('floor-opacity', 0.10));
       // swarf: null sky color = transparent scene background, so the body's
       // red-sky CSS gradient shows through canvas alpha.
       space.sky.set({ color: null, ambient: { intensity: 0.6 } });
       document.documentElement.setAttribute('data-theme', 'dark');
       space.platform.setSize();
    }

    space.platform.setRulers(ruler, ruler, 1 / api.view.unit_scale(), 'X', device.bedBelt ? 'Z' : 'Y');
    platform.update_origin();
}

/**
 * Update topZ to track maximum Z height of all widgets.
 * Used for belt mode and other Z-dependent calculations.
 */
function platformUpdateMidZ() {
    topZ = 0;
    api.widgets.each(widget => {
        topZ = Math.max(topZ, widget.mesh.getBoundingBox().max.z);
    });
    space.platform.setMaxZ(topZ);
}

/**
 * Update widget Z positioning based on CAM anchoring settings.
 * In CAM mode, anchors widgets to top/middle/bottom of stock with offset.
 * In other modes, resets topZ to 0.
 */
function update_top_z() {
    const { process, stock } = current();
    const MODE = get_mode();
    api.widgets.each(widget => {
        if (MODE === MODES.CAM) {
            const bounds = widget.getBoundingBox();
            const wzmax = bounds.max.z;
            const zdelta = process.camZOffset || 0;
            // swarf: stock sized from the parts (offset) is each part's own, as the slicer reads it:
            // a part is anchored in its own stock and sits on the bed, never floated in a taller
            // part's (a thinner part beside a thicker one would be cut short of its bottom)
            const sz = process.camStockOffset && !widget.isIndexed ? wzmax + (process.camStockZ || 0) : stock.z;
            switch (process.camZAnchor) {
                case 'top':
                    widget.setTopZ(sz - zdelta, true);
                    break;
                case 'middle':
                    if (widget.isIndexed) {
                        widget.setTopZ(zdelta, true);
                    } else {
                        widget.setTopZ(sz - (sz - wzmax) / 2 + zdelta, true);
                    }
                    break;
                case 'bottom':
                    widget.setTopZ(wzmax + zdelta, true);
                    break;
            }
        } else {
            widget.setTopZ(0);
        }
    });
}

/**
 * Calculate and update stock dimensions for CAM mode.
 * Stock dimensions can be absolute or relative (offset from bounds).
 * Falls back to offset mode if any stock dimension is 0.
 * Calculates stock center point for origin calculations.
 * In non-CAM modes, clears stock object.
 */
function platformUpdateStock() {
    const settings = current();
    const { bounds, process, mode } = settings;
    const { camStockX, camStockY, camStockZ, camStockOffset, camStockIndexed } = process;
    if (mode === 'CAM') {
        let stock = settings.stock = {
            x: camStockX,
            y: camStockY,
            z: camStockZ
        };
        // drop back to offset mode if any stock dimension is 0
        if (camStockOffset || (stock.x * stock.y * stock.z === 0)) {
            stock.x += bounds.max.x - bounds.min.x;
            stock.y += bounds.max.y - bounds.min.y;
            stock.z += bounds.max.z - bounds.min.z;
        }
        stock.center = {
            x: (bounds.max.x + bounds.min.x) / 2,
            y: (bounds.max.y + bounds.min.y) / 2,
            z: camStockIndexed ? 0 : stock.z / 2
        };
    } else {
       settings.stock = {};
    }
}

/**
 * Set explicit platform bounds and trigger update.
 * @param {THREE.Box3} bounds - Bounding box to set
 * @returns {THREE.Box3} Updated bounds
 */
function set_bounds(bounds) {
    setbounds = bounds;
    return update_bounds();
}

/**
 * Calculate platform bounds from all widgets or use explicit bounds.
 * Unions all widget bounding boxes translated by their positions.
 * Updates stock, top Z, midZ, and origin after calculation.
 * @returns {THREE.Box3} Calculated or explicit bounds
 */
function update_bounds() {
    const bounds = setbounds || new THREE.Box3();
    // swarf: a part left out of this run (unticked in objects) sits on the bed but is no part of the
    // stock, its zero or its height, unless every part is left out
    const cutting = api.widgets.all().filter(w => !w.meta.disabled);
    if (!setbounds)
    (cutting.length ? cutting : api.widgets.all()).forEach(widget => {
        let wp = widget.track.pos;
        let wb = widget.getBoundingBox().clone();
        wb.min.x += wp.x;
        wb.max.x += wp.x;
        wb.min.y += wp.y;
        wb.max.y += wp.y;
        bounds.union(wb);
    });
    if (bounds.isEmpty()) {
        bounds.set(V0, V0);
    }
    current().bounds = bounds;
    platformUpdateStock();
    update_top_z();
    platformUpdateMidZ();
    update_origin(false);
    return bounds;
}

/**
 * Get count of selected widgets in arrange view.
 * @returns {number} Selection count (0 if not in arrange view)
 */
function selected_count() {
    return api.view.is_arrange() ? api.selection.count() : 0;
}

/**
 * Update visual appearance of selected widgets.
 * Sets selected color and highlights extruder buttons for FDM multi-extruder devices.
 * Saves widget state after selection.
 */
function update_selected() {
    const settings = current();

    const { device } = settings;
    const { extruders } = device;
    const { selection, ui } = api;

    if (extruders) {
        for (let i = 0; i < extruders.length; i++) {
            let b = $(`sel-ext-${i}`);
            if (b) b.classList.remove('pop-sel');
        }
        const scheme = getColorScheme();
        selection.for_widgets(w => {
            w.setColor(scheme.widget.selected);
            let ext = api.widgets.annotate(w.id).extruder || 0;
            let b = $(`sel-ext-${ext}`);
            if (b) b.classList.add('pop-sel');
            w.saveState();
        }, true);
    } else {
        const scheme = getColorScheme();
        selection.for_widgets(w => {
            w.setColor(scheme.widget.selected);
        }, true);
    }
}

/**
 * Select a widget on the platform.
 * Only works in arrange view. Handles group selection recursively.
 * With shift key, toggles selection. Without shift, replaces selection.
 * Emits 'widget.select' event and updates UI.
 * @param {Widget} widget - Widget to select
 * @param {boolean} shift - Whether shift key is pressed (multi-select)
 * @param {boolean} [recurse=true] - Whether to recursively select group members
 */
function select(widget, shift, recurse = true) {
    const { event, selection, view } = api;

    // swarf: a click on a part while looking at its toolpaths goes back to
    // arranging, with that part picked, so what was just made can be
    // selected, deleted and so on. Not while a simulation plays.
    if (!view.is_arrange() && widget && view.get && view.get() === VIEWS.PREVIEW) {
        view.set_arrange();
    }
    if (!view.is_arrange()) {
        return;
    }

    // apply select to entire group
    if (recurse && widget && widget.group.length > 1) {
        for (let w of widget.group) {
            select(w, true, false);
        }
        return;
    }

    if (selection.contains(widget)) {
        if (shift) {
            platform.deselect(widget, recurse)
        } else if (selection.count() > 1) {
            platform.deselect(undefined, recurse);
            platform.select(widget, false, recurse);
        }
    } else {
        // prevent selection in slice view, and of a part no longer on the bed (a pick remembered
        // from before it was deleted)
        if (!widget.isVisible() || !api.widgets.all().includes(widget)) {
            return;
        }
        if (!shift) {
            platform.deselect(undefined, recurse);
        }
        selection.add(widget);
        event.emit('widget.select', widget);
        const scheme = getColorScheme();
        widget.setColor(scheme.widget.selected);
        $(`ws-${widget.id}`)?.classList.add('selected');
        selection.update_info();
    }

    platform.update_selected();
    space.update();
}

/**
 * Deselect widget(s) on the platform.
 * Only works in arrange view. Handles group deselection recursively.
 * If no widget provided, deselects all widgets.
 * Emits 'widget.deselect' event and updates UI.
 * @param {Widget} [widget] - Widget to deselect, or undefined to deselect all
 * @param {boolean} [recurse=true] - Whether to recursively deselect group members
 */
function deselect(widget, recurse = true) {
    const { selection, view } = api;

    if (!view.is_arrange()) {
        // don't de-select and re-color widgets in,
        // for example, sliced or preview modes
        return;
    }

    // apply deselect to entire group
    if (recurse && widget && widget.group.length > 1) {
        for (let w of widget.group) {
            deselect(w, false);
        }
        return;
    }

    if (!widget) {
        api.widgets.each(function(widget) {
            platform.deselect(widget);
        });
        // and any pick of a part no longer on the bed (it has no group left to turn or move)
        const bed = api.widgets.all();
        for (const w of selection.widgets()) if (!bed.includes(w)) selection.remove(w);
        return;
    }

    if (selection.remove(widget)) {
        api.event.emit('widget.deselect', widget);
    }

    $(`ws-${widget.id}`)?.classList.remove('selected');
    const scheme = getColorScheme();
    widget.setColor(scheme.widget.deselected);
    platform.update_selected();
    selection.update_info();
    space.update();
}

/**
 * Load mesh from URL (.stl or raw vertex data).
 * Detects file type and delegates to load_stl or ajax loader.
 * @param {string} url - URL to load from
 * @param {Function} [onload] - Callback(vertices, widget) on load complete
 */
function load(url, onload) {
    if (url.toLowerCase().indexOf(".stl") > 0) {
        platform.load_stl(url, onload);
    } else {
        ajax(url, vertices => {
            vertices = js2o(vertices).toFloat32();
            let widget = newWidget().loadVertices(vertices);
            widget.meta.url = url;
            platform.add(widget);
            if (onload) onload(vertices, widget);
        });
    }
}

/**
 * Load STL file from URL and add to platform.
 * @param {string} url - URL to STL file
 * @param {Function} [onload] - Callback(vertices, widget) on load complete
 * @param {FormData} [formdata] - Optional form data for POST request
 * @param {boolean} [credentials] - Include credentials in request
 * @param {object} [headers] - Additional HTTP headers
 */
function load_stl(url, onload, formdata, credentials, headers) {
    new file_load.STL().load(url, (vertices, filename) => {
        if (vertices) {
            let widget = newWidget().loadVertices(vertices);
            widget.meta.file = filename;
            platform.add(widget);
            if (onload) {
                onload(vertices, widget);
            }
        }
    }, formdata, 1 / api.view.unit_scale(), credentials, headers);
}

/**
 * Load mesh(es) from URL via file loader.
 * Supports multiple file formats. Groups loading to prevent intermediate layouts.
 * Emits 'load.url' event with loaded widgets.
 * @param {string} url - URL to load from
 * @param {object} [options={}] - Load options including optional group array
 */
function load_url(url, options = {}) {
    platform.group();
    url_load(url, options).then(objects => {
        let widgets = [];
        for (let object of objects) {
            let widget = newWidget(undefined, options.group).loadVertices(object.mesh);
            widget.meta.file = object.file;
            platform.add(widget);
            widgets.push(widget);
        }
        platform.group_done();
        api.event.emit("load.url", {
            url,
            options,
            widgets
        });
    }).catch(error => {
        api.show.alert(error);
    });
}

/**
 * Begin group loading mode.
 * Defers layout and group position updates until group_done() is called.
 */
function group() {
    grouping = true;
}

/**
 * Complete group loading and finalize widget positions.
 * Called after all widgets in a group are loaded.
 * Triggers layout if drop_layout feature is enabled.
 * @param {boolean} [skipLayout] - Whether to skip auto-layout
 */
function group_done(skipLayout) {
    grouping = false;
    Widget.Groups.loadDone();
    // swarf: parts from a drawing learn how far the group's centering moved them (load_svg_into)
    for (const w of api.widgets.all()) {
        if (!w.meta || !w.meta.tFix) continue;
        const d = (w.group && w.group[0] && w.group[0].track.center) || { dx: w.meta.c0[0], dy: w.meta.c0[1] };
        w.meta.t = [w.meta.c0[0] - d.dx, w.meta.c0[1] - d.dy];
        delete w.meta.tFix;
    }
    if (api.feature.drop_layout && !skipLayout) {
        platform.layout();
    }
}

/** Deferred widget additions pending batch processing */
let deferred = [];

/** Timeout handle for deferred widget batch processing */
let deferTimeout;

/**
 * Add widget to platform and 3D scene.
 * Can defer addition for batch processing to improve performance.
 * Initializes widget annotation (extruder assignment).
 * Updates bounds, triggers save, and positions widget if autoLayout is disabled.
 * Emits 'widget.add' event.
 * @param {Widget} widget - Widget to add
 * @param {boolean} shift - Whether to multi-select (shift key pressed)
 * @param {boolean} nolayout - Skip layout/positioning
 * @param {boolean} defer - Batch multiple adds for better performance
 */
function add(widget, shift, nolayout, defer) {
    api.widgets.add(widget);
    space.world.add(widget.mesh);
    widget.anno = widget.anno || {};
    widget.anno.extruder = widget.anno.extruder || 0;
    if (defer) {
        deferred.push({widget, shift, nolayout});
        clearTimeout(deferTimeout);
        deferTimeout = setTimeout(platformAddDeferred, 150);
    } else {
        platform.select(widget, shift);
        platform.update_bounds();
        api.space.auto_save();
        changed();
        api.event.emit('widget.add', widget);
        // Apply saved visual state AFTER selection/color to avoid being overwritten
        api.visuals.apply_visual_state(widget);
        if (nolayout) {
            return;
        }
        if (!grouping) {
            group_done(nolayout);
            if (!current().controller.autoLayout) {
                positionNewWidget(widget);
            }
        }
    }
}

/**
 * Process batch of deferred widget additions.
 * Called after 150ms timeout to batch multiple rapid additions.
 * Positions widgets if autoLayout is disabled, then completes grouping.
 * @private
 */
function platformAddDeferred() {
    let skiplayout = false;
    for (let rec of deferred) {
        let { widget, shift, nolayout } = rec;
        skiplayout |= nolayout;
        // platform.select(widget, shift);
        if (!nolayout && !current().controller.autoLayout) {
            positionNewWidget(widget);
        }
    }
    if (!grouping) {
        group_done(skiplayout);
    }
    api.event.emit('widget.add', deferred.map(r => r.widget));
    // Apply visual state to all deferred widgets after they're positioned
    for (let rec of deferred) {
        api.visuals.apply_visual_state(rec.widget);
    }
    platform.update_bounds();
    api.space.auto_save();
    changed();
    deferred = [];
}

/**
 * Find non-colliding position for newly added widget.
 * Uses spiral search pattern radiating from center (0,0).
 * Tests 360 positions at each radius (10, 20, 30...200mm).
 * Skips if this is the first widget on platform.
 * @param {Widget} widget - Widget to position
 * @private
 */
function positionNewWidget(widget) {
    if (api.widgets.count() <= 1) {
        return;
    }
    const settings = current();
    const { device } = settings;
    const { bedWidth, bedDepth } = device;
    const wbb = widget.getBoundingBox();
    const dim = {
        x: wbb.max.x - wbb.min.x,
        y: wbb.max.y - wbb.min.y
    };
    const hdim = {
        x: dim.x / 2,
        y: dim.y / 2
    };
    const bounds = newBounds();
    const target = newBounds();
    const DEG2RAD = Math.PI / 180;
    const WIDGETS = api.widgets.all();
    // look for best position for new widget that doesn't collide
    outer: for (let rad = 10; rad < 200; rad += 10) {
        inner: for (let d = 0; d < 360; d += 1) {
            let dx = Math.cos(d * DEG2RAD) * rad;
            let dy = Math.sin(d * DEG2RAD) * rad;
            bounds.set(dx - hdim.x, dx + hdim.x, dy - hdim.y, dy + hdim.y);
            for (let w = 0, wl = WIDGETS.length; w < wl; w++) {
                let wt = WIDGETS[w];
                if (wt === widget) {
                    continue;
                }
                let tpo = wt.track.pos;
                let tbb = wt.getBoundingBox();
                let dim = {
                    x: (tbb.max.x - tbb.min.x) / 2,
                    y: (tbb.max.y - tbb.min.y) / 2
                };
                target.set(tpo.x - dim.x, tpo.x + dim.x, tpo.y - dim.y, tpo.y + dim.y);
                if (target.overlaps(bounds, 5)) {
                    continue inner;
                }
            }
            widget._move(dx, dy, widget.track.pos.z, true);
            break outer;
        }
    }
}

/**
 * Delete widget(s) from platform.
 * Handles single widget, array of widgets, or widget records.
 * Removes from API widget collection, selection, groups, and 3D scene.
 * Can defer post-processing for batch deletions.
 * Emits 'widget.delete' event.
 * @param {Widget|Array<Widget>} widget - Widget(s) to delete
 * @param {boolean} [defer] - Skip post-processing (for batch operations)
 */
function platformDelete(widget, defer) {
    if (!widget) {
        return;
    }
    if (Array.isArray(widget)) {
        // swarf: an empty list deletes nothing, so it says nothing
        if (!widget.length) return;
        const mc = widget.slice();
        for (let i = 0; i < mc.length; i++) {
            platform.delete(mc[i].widget || mc[i], true);
        }
        delete_post();
        api.event.emit('widget.delete', widget);
        return;
    }
    api.client.clear(widget);
    api.widgets.remove(widget);
    api.selection.remove(widget);
    Widget.Groups.remove(widget);
    space.world.remove(widget.mesh);
    if (!defer) {
        delete_post();
        api.event.emit('widget.delete', widget);
    }
}

/**
 * Post-deletion cleanup and updates.
 * Updates slider, bounds, layout, selection, triggers save.
 * @private
 */
function delete_post() {
    api.view.update_slider_max();
    platform.update_bounds();
    // swarf: a delete leaves the other parts where they were put (and the undo history whole);
    // an undo of copies puts the bed back as it was, it does not pack it again
    const keep = get_mode() === MODES.CAM || (api.doit.telling && api.doit.telling());
    if (get_mode() !== MODES.FDM && !keep) {
        platform.layout();
    }
    space.update();
    platform.update_selected();
    if (api.feature.drop_layout && !keep) {
        platform.layout();
    }
    api.space.auto_save();
    changed();
}

/**
 * swarf: one name for a part wherever it is said. A group (a word, a drawing's
 * pieces kept together) is "shapes (2 pieces)" as a whole, and "shapes piece 2" for one of them.
 * @param {Widget} w
 * @param {boolean} [whole] - name the whole group, not this piece
 * @returns {string}
 */
function partName(w, whole) {
    const file = String((w && w.meta && w.meta.file) || 'a part').replace(/\.[a-z0-9]{2,4}$/i, '');
    const group = (w && w.group) || [];
    if (group.length < 2) return file;
    const base = String((group[0].meta && group[0].meta.file) || file).replace(/\.[a-z0-9]{2,4}$/i, '').replace(/-\d+$/, '');
    return whole ? `${base} (${group.length} pieces)` : `${base} piece ${group.indexOf(w) + 1}`;
}

/**
 * Render widget list UI with action buttons.
 * Creates interactive widget cards with save/rename/replace/disable/delete buttons.
 * Highlights widgets on hover. Updates when widgets are added/removed/modified.
 */
function changed() {
    // swarf: one row per group (a word is one row, "swarf (5 pieces)"),
    // and the whole name, cut at its end by CSS if it must be, never in the middle
    const lead = w => !w.group || w.group.length < 2 || w.group[0] === w;
    h.bind($('ws-widgets'), api.widgets.all().filter(lead).map(w => {
        let color;
        const many = w.group && w.group.length > 1;
        let fsho = partName(w, true);
        let file = fsho;
        return [
            h.div({
                onmouseenter() {
                    color = w.getColor();
                    w.setColor(0x0088ff, null, false);
                },
                onmouseleave() {
                    w.setColor(color, null, false);
                },
            },[
                h.div({ class: "widpop" }, [
                    h.div({ class: "widopt" }, [
                        h.button(
                            {
                                title: "save",
                                onclick() { w.saveToCatalog(null,true) }
                            },
                            [ h.i({ class:"fas fa-save" }) ]
                        ),
                        h.button(
                            {
                                title: "rename",
                                onclick() { api.widgets.rename(w) }
                            },
                            [ h.i({ class:"fas fa-pen-to-square" }) ]
                        ),
                        h.button(
                            {
                                title: "replace",
                                onclick() { api.widgets.replace(null,w) }
                            },
                            [ h.i({ class:"fas fa-rotate" }) ]
                        ),
                        h.button(
                            {
                                title: "delete",
                                onclick() { platformDelete(many ? w.group.slice() : w) }
                            },
                            [ h.i({ class:"fas fa-trash" }), ]
                        )
                    ])
                    // swarf: no caret-left toggle —
                    // .widopt already appears on hover via CSS.
                ]),
                // swarf: a toggle on each part that grays it; the current machining run
                // ignores it: ticked parts are cut; an unticked one stays on the bed, see-through
                h.input({
                    type: "checkbox",
                    class: "swarf-cut-tick",
                    id: `w-cut-${w.id}`,
                    title: esc(w.meta.disabled ? `${file} is left out of this run: tick it to cut it` : `${file} is cut in this run: untick to leave it out`),
                    _checked: !w.meta.disabled,
                    onclick(ev) {
                        ev.stopPropagation();
                        set_cut(many ? w.group.slice() : [w], !w.meta.disabled ? false : true);
                    }
                }),
                h.button({
                    _: esc(fsho),
                    id: `ws-${w.id}`,
                    class: w.meta.disabled ? "grow name leftout" : "grow name",
                    title: esc(file),
                    // onmouseenter() {
                    //     color = w.getColor();
                    //     w.setColor(0x0088ff, null, false);
                    // },
                    // onmouseleave() {
                    //     w.setColor(color, null, false);
                    // },
                    onclick() {
                        select(w, true, !many ? false : true);
                        color = w.getColor();
                    }
                })
            ])
        ]
    }));
}

/**
 * swarf: cut these parts in this run (true), or leave them on the bed out of it (false): grayed and
 * see-through, out of the toolpaths, the stock and its zero. Kept with the part (meta.disabled).
 */
function set_cut(widgets, on) {
    // undone part by part (some may have been in this run, some out); a step that changes
    // parts with its own undo (TEX's plugs) runs quietly and pushes nothing here
    const was = widgets.filter(w => w && w.meta).map(w => [w, !w.meta.disabled]);
    cutSet(widgets, on);
    if (!was.length || (api.doit.quiet && api.doit.quiet()) || !api.doit.push) return;
    const name = was.length === 1 ? partName(was[0][0]) : `${was.length} parts`;
    const back = () => {
        for (const c of [true, false]) { const ws = was.filter(r => r[1] === c).map(r => r[0]); if (ws.length) cutSet(ws, c); }
    };
    api.doit.push(back, () => cutSet(was.map(r => r[0]), on), {
        undo: on ? `${name}: left out again` : `${name}: back in this run`,
        redo: on ? `${name}: back in this run` : `${name}: left out of this run`,
    });
}

function cutSet(widgets, on) {
    const scheme = getColorScheme();
    // the toolpaths shown were for the parts as they were: back to the parts (not while a simulation plays)
    const { view } = api;
    if (view.get && view.get() === VIEWS.PREVIEW) view.set_arrange();
    for (const w of widgets) {
        if (!w || !w.meta) continue;
        if (on) delete w.meta.disabled; else w.meta.disabled = true;
        const sel = api.selection.contains(w);
        w.setColor(sel ? scheme.widget.selected : scheme.widget.deselected, null, false);
        if (w.saveState) w.saveState();
    }
    update_bounds();
    api.event.emit('widget.cut', { widgets, on });
    api.space.auto_save();
    changed();
}

/**
 * Select all widgets on platform.
 * Adds each widget to selection without recursing into groups.
 */
function select_all() {
    api.widgets.each(widget => {
        if (!api.selection.contains(widget)) platform.select(widget, true, false);
    });
}

/**
 * Arrange widgets on platform using automatic layout.
 * Behavior varies by mode:
 * - FDM: 2D bin packing with support spacing. Belt mode uses linear Y layout with optional X randomization.
 * - SLA: 2D bin packing with support spacing
 * - CAM/LASER: 2D bin packing with configurable tile spacing
 *
 * Belt mode special handling:
 * - Positions widgets linearly along Y axis
 * - Adds belt lead spacing
 * - Optional X randomization for better adhesion
 * - Auto-expands bed depth if needed
 *
 * Standard mode:
 * - Uses 2D bin packing algorithm (Packer class)
 * - Grows packing area by 10% if widgets don't fit
 * - Centers packed layout on platform
 *
 * Emits 'platform.layout' event when complete.
 */
function layout() {
    const MODE = get_mode();
    const settings = current();
    const { process, device, controller } = settings;
    const { ui } = api;

    const auto = ui.autoLayout.checked,
        isBelt = device.bedBelt,
        isArrange = api.view.is_arrange(),
        layout = isArrange && auto;

    let gap = controller.spaceLayout;

    switch (MODE) {
        case MODES.SLA:
            gap = gap || (process.slaSupportLayers && process.slaSupportDensity ? 2 : 1);
            break;
        case MODES.CAM:
            // swarf: parts packed 1 mm apart read as one part, and no bit
            // fits between them: room for a 1/4 in bit and some
            gap = Math.max(gap || process.ctOutTileSpacing || 1, 12);
            break;
        case MODES.LASER:
            gap = gap || process.ctOutTileSpacing || 1;
            break;
        case MODES.FDM:
            gap = gap || ((process.sliceSupportExtra || 0) * 2) + 1;
            // auto resize device to support a larger object
            if (isBelt) {
                fit();
            }
            break;
    }

    api.view.set_arrange();
    api.view.hide_slices();
    api.space.auto_save();

    if (!isArrange) {
        // skip auto-layout when not in arrange mode
        api.event.emit('platform.layout');
        return space.update();
    }

    // do not layout when switching back from slice view
    if (!auto || (!space && !layout)) {
        api.event.emit('platform.layout');
        return space.update();
    }

    // TODO: in CNC mode with >1 widget, force layout min spacing @ largest tool diameter

    // space parts to account for anchor in belt mode
    if (isBelt) {
        gap += process.firstLayerBeltLead || 0;
        const WIDGETS = api.widgets.all();
        let bounds = update_bounds(),
            movey = -(device.bedDepth / 2);
        for (let widget of WIDGETS) {
            let ylen = widget.track.box.h;
            // only move the root widget in the group
            if (widget.id === widget.group.id) {
                widget.move(0, movey + ylen/2, 0, true);
                movey += ylen + gap;
            }
        }
        if (controller.spaceLayout === 0) {
            let sum = 0;
            let sorted = WIDGETS.sort((a, b) => a.track.pos.y - b.track.pos.y);
            sorted.forEach(w => {
                w.move(0, sum, 0);
                sum += w.track.box.d + 1 + gap;
            });
        }
        if (controller.spaceRandoX) {
            for (let w of WIDGETS) {
                w.move(
                    (0.5 - Math.random()) * (device.bedWidth - w.track.box.w - process.firstLayerBrim),
                    0, 0);
            }
        }
    } else {
        let i, m, sz = space.platform.size(),
            mp = [sz.x, sz.y],
            ms = [mp[0] / 2, mp[1] / 2],
            c = Widget.Groups.blocks().sort(),
            p = new Packer(ms[0], ms[1], gap).fit(c);

        // swarf: a part with no finite size can never pack; give up after the bed is far outgrown
        for (let grow = 0; !p.packed && grow < 200; grow++) {
            ms[0] *= 1.1;
            ms[1] *= 1.1;
            p = new Packer(ms[0], ms[1], gap).fit(c);
        }

        for (i = 0; p.packed && i < c.length; i++) {
            m = c[i];
            if (!m.fit) continue;
            m.fit.x += m.w / 2;
            m.fit.y += m.h / 2;
            m.move(p.max.w / 2 - m.fit.x, p.max.h / 2 - m.fit.y, 0, true);
        }
    }

    platform.update_origin();
    space.update();
    // swarf: true when the parts were packed again (undo's moves no longer hold); the early
    // returns above moved nothing
    api.event.emit('platform.layout', true);
}

/**
 * Create widget from vertex data and add to platform.
 * Optionally saves to catalog and adds to group.
 * @param {Array} [group] - Optional group array for grouping multiple widgets
 * @param {Float32Array|Array} vertices - Vertex data (converted to Float32Array if needed)
 * @param {string} [filename] - Optional filename for metadata and catalog
 * @returns {Widget} Created widget
 */
function load_verts(group, vertices, filename) {
    const widget = newWidget(undefined, group).loadVertices(vertices.toFloat32(), true);
    widget.meta.file = filename;
    if (filename) widget.saveToCatalog(filename);
    add(widget);
    return widget;
}

// the largest side (mm) a drawing or model may have
function tableTop() {
    const dev = current().device || {};
    return Math.max(5000, 2 * Math.max(dev.bedWidth || 0, dev.bedDepth || 0));
}

// a part far bigger than any table (a units mix-up, a typo in a radius) is refused before it is
// made: its view, stock and toolpaths would take the page down. Returns why, or ''.
function tooBig(list, name) {
    const top = tableTop();
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const v of list) for (let i = 0; i + 2 < v.length; i += 3) for (let k = 0; k < 3; k++) {
        const x = v[i + k];
        if (x < lo[k]) lo[k] = x;
        if (x > hi[k]) hi[k] = x;
    }
    const side = [0, 1, 2].map(k => hi[k] > lo[k] ? hi[k] - lo[k] : 0);
    if (side.every(d => d <= top)) return '';
    const L = self.SwarfLength, say = v => L ? L.prose(v, null, 0) : `${Math.round(v)} mm`;
    const size = side.every(Number.isFinite) ? ` is ${side.map(say).join(' × ')},` : '';
    return `${name}${size} far bigger than any machine's table. Check the units it was saved in, or make it smaller where it was drawn.`;
}

/**
 * swarf: make parts from SVG text (the shape tool, and 2D files converted to SVG).
 * opt as the SVG import dialog's: { depth, resolution, segmin, soup, dpi }.
 * Returns the widgets made.
 */
function load_svg(text, name, opt = {}) {
    platform.group();
    const made = load_svg_into([], text, name, opt);
    flagDoubled(made, text);
    // opt.place: the drawing is in bed millimeters (DRAW), so each part goes where it was drawn
    if (opt.place) for (const w of made) w.move(w.meta.c0[0], w.meta.c0[1], w.track.pos.z, true);
    platform.group_done(!!opt.place);
    return made;
}

// swarf (KCAD's guidelines): a drawing with an outline drawn twice,
// or two outlines lying on top of each other, cuts the same place twice or leaves a sliver. Say
// so when the parts arrive: same size at the same place is a doubled line, a big overlap is two
// outlines on top of each other.
function flagDoubled(made, text) {
    if (!api.show || !api.show.alert) return;
    // the same shape written twice: under even-odd filling the copies cancel, so look at the
    // drawing's own elements, not the parts (two equal rectangles make no part at all)
    try {
        const doc = new DOMParser().parseFromString(text, 'image/svg+xml'), seen = new Map();
        let twice = 0;
        for (const e of doc.querySelectorAll('path, rect, circle, ellipse, polygon, polyline, line')) {
            const key = e.tagName + '|' + ['d', 'points', 'x', 'y', 'width', 'height', 'cx', 'cy', 'r', 'rx', 'ry', 'x1', 'y1', 'x2', 'y2', 'transform'].map(a => (e.getAttribute(a) || '').replace(/\s+/g, ' ').trim()).join('|');
            if (seen.has(key)) twice++; else seen.set(key, 1);
        }
        if (twice) { api.show.alert(`${twice} shape${twice > 1 ? 's are' : ' is'} drawn twice in this drawing, on top of ${twice > 1 ? 'themselves' : 'itself'}: the copies cancel or cut twice. Delete the extra in your drawing and open it again.`, 12); return; }
    } catch (e) { /* not parseable here: the parts' own check below */ }
    if (!made || made.length < 2) return;
    const box = w => { const g = w.mesh.geometry; g.computeBoundingBox(); const b = g.boundingBox, c = w.meta && w.meta.c0 || [0, 0]; return { x0: c[0] + b.min.x, x1: c[0] + b.max.x, y0: c[1] + b.min.y, y1: c[1] + b.max.y }; };
    const B = made.map(box);
    let doubled = 0, over = 0;
    for (let i = 0; i < B.length; i++) for (let j = i + 1; j < B.length; j++) {
        const a = B[i], b = B[j];
        const same = Math.abs(a.x0 - b.x0) < 0.05 && Math.abs(a.x1 - b.x1) < 0.05 && Math.abs(a.y0 - b.y0) < 0.05 && Math.abs(a.y1 - b.y1) < 0.05;
        if (same) { doubled++; continue; }
        const ix = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0), iy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
        const small = Math.min((a.x1 - a.x0) * (a.y1 - a.y0), (b.x1 - b.x0) * (b.y1 - b.y0));
        if (ix > 0 && iy > 0 && small > 0 && ix * iy > small * 0.5) over++;
    }
    if (doubled) api.show.alert(`${doubled} outline${doubled > 1 ? 's are' : ' is'} drawn twice in this drawing: swarf would cut ${doubled > 1 ? 'them' : 'it'} twice. Delete the extra in your drawing, or here (select it, delete).`, 12);
    else if (over) api.show.alert(`${over} pair${over > 1 ? 's' : ''} of outlines lie on top of each other: check the drawing; overlapping parts cut into each other.`, 12);
}

// parts from SVG text into a load group. Each part keeps its own drawing
// (meta.svg), the drawing's center for that part (meta.c0, where cam centered
// it) and a 2D transform (meta.xf, kept by swarf-draw.js as the part is scaled,
// turned and mirrored, with meta.t the shift cam's re-centering adds), so DRAW
// and "save drawing" put it where the part is.
function load_svg_into(group, text, name, opt = {}) {
    const made = [], boxes = [];
    let ind = 0;
    const solids = svg_solids(text, opt);
    if (solids.error) { made.error = solids.error; return made; }
    const big = tooBig(solids, name);
    if (big) { made.error = big; return made; }
    // a pixels-per-inch reading scales the parts (svg.js); the kept drawing is scaled with them
    if (opt.dpi > 0) text = svgTimes(text, 25.4 / opt.dpi);
    for (const v of solids) {
        faceOut(v);
        const b = [Infinity, Infinity, -Infinity, -Infinity];
        for (let i = 0; i < v.length; i += 3) {
            b[0] = Math.min(b[0], v[i]); b[1] = Math.min(b[1], v[i + 1]);
            b[2] = Math.max(b[2], v[i]); b[3] = Math.max(b[3], v[i + 1]);
        }
        const w = load_verts(group, v, ind++ ? `${name}-${ind}` : name);
        w.meta.svg = text;
        w.meta.c0 = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
        w.meta.xf = [1, 0, 0, 1];
        if (opt.edge && opt.edge.kind !== 'straight') w.meta.edge = { kind: opt.edge.kind, size: +opt.edge.size };
        w.meta.t = [0, 0];
        made.push(w);
        boxes.push(b);
    }
    // cam centers the load group as one in group_done (Widget.Groups.loadDone):
    // a part's offset from its own drawing center is what that moves it
    for (const w of made) w.meta.tFix = true;
    // two parts from one drawing: each keeps only its own shapes
    const V = window.SwarfVector;
    if (made.length > 1 && V && V.split) {
        const own = V.split(text, boxes);
        made.forEach((w, i) => { if (own[i]) w.meta.svg = own[i]; });
    }
    return made;
}

// a solid's faces turned outward: an outline drawn clockwise extrudes inside
// out (negative volume), which renders dark from above
function faceOut(v) {
    let vol = 0;
    for (let i = 0; i + 8 < v.length; i += 9) {
        const ax = v[i], ay = v[i + 1], az = v[i + 2], bx = v[i + 3], by = v[i + 4], bz = v[i + 5], cx = v[i + 6], cy = v[i + 7], cz = v[i + 8];
        vol += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
    }
    if (vol >= 0) return v;
    for (let i = 0; i + 8 < v.length; i += 9) {
        for (let k = 3; k < 6; k++) { const t = v[i + k]; v[i + k] = v[i + k + 3]; v[i + k + 3] = t; }
    }
    return v;
}

// the solids an SVG makes at opt.depth: straight walls, or with a shaped top
// edge (opt.edge = { kind: 'chamfer' | 'round', size }, swarf-profile.js).
// Returns vertex arrays, or { error } when the edge cannot fit the shape.
function svg_solids(text, opt = {}) {
    const edge = opt.edge;
    if (!edge || edge.kind === 'straight' || !(+edge.size > 0)) return file_load.SVG.parse(text, opt);
    const depth = parseFloat(opt.depth) || 5;
    const out = [];
    for (const poly of file_load.SVG.parse(text, { ...opt, flat: true })) {
        const r = profileSolid(poly, depth, edge);
        if (r.error) return { error: r.error };
        out.push(r.vertices);
    }
    return out;
}

// why this edge cannot be made on this drawing, or null (for the shape and draw dialogs)
function edge_problem(text, opt = {}) {
    try {
        const r = svg_solids(text, opt);
        return r.error || (r.length ? null : 'Nothing closed to give a thickness to.');
    } catch (e) {
        return `swarf could not shape that edge (${e.message}).`;
    }
}

/**
 * Load multiple files from File objects.
 * Supports: STL, OBJ, 3MF, SVG, PNG, JPG, KMZ, Gerber (.gbr), gcode, raw vertex data.
 * Also handles settings import (.b64, .km, .ini files).
 * Groups loading to prevent intermediate layouts.
 * Prompts user for grouping when multiple objects detected.
 * @param {Array<File>} files - Array of File objects from file input or drag/drop
 * @param {Array} [group] - Optional group array for grouping loaded widgets
 */
function load_files(files, group) {
    platform.group();
    let loading = files.length;
    stlLoading += [...files].filter(f => /\.stl$/i.test(f.name)).length;
    for (let file of files) {
        const name = file.name,
            reader = new FileReader(),
            lower = name.toLowerCase(),
            isstl = lower.endsWith(".stl"),
            isobj = lower.endsWith(".obj"),
            is3mf = lower.endsWith(".3mf"),
            issvg = lower.endsWith(".svg"),
            isdxf = lower.endsWith(".dxf"),
            isai = lower.endsWith(".ai") || lower.endsWith(".pdf"),
            ispng = lower.endsWith(".png"),
            isjpg = lower.endsWith(".jpg") || lower.endsWith(".jpeg") || lower.endsWith(".heic") || lower.endsWith(".webp"),
            iskmz = lower.endsWith(".kmz"),
            isswarf = lower.endsWith(".swarf"),
            isini = lower.endsWith(".ini"),
            isgbr = lower.endsWith(".gbr"),
            israw = lower.endsWith(".raw") || lower.indexOf('.') < 0,
            isset = lower.endsWith(".b64") || lower.endsWith(".km"),
            isgcode = lower.endsWith(".gcode") || lower.endsWith(".nc");
        reader.file = file;
        reader.onloadend = function(e) {
            const data = e.target.result;
            if (isstl) stlLoading = Math.max(0, stlLoading - 1);
            function load_dec() {
                if (--loading === 0) {
                    platform.group_done(isgcode);
                }
            }
            if (israw) {
                load_verts(group, JSON.parse(data));
                load_dec();
            } else if (api.feature.on_load && (isstl || isobj || is3mf)) {
                api.feature.on_load(data, file);
                load_dec();
            } else if (api.feature.on_add_stl && isstl) {
                api.feature.on_add_stl(data, file);
                load_dec();
            } else if (isstl) {
                // an STL has no units: read as mm, as meters or inches when that is the reading that
                // fits the bed (mm and inches both fit: the units switch decides); the card says which and switches
                let stl, parser = new file_load.STL();
                try { stl = parser.parse(data, 1); } catch (e) { stl = null; }
                if (!stlHasTriangle(stl)) {
                    api.show.alert(`${name}: nothing in this file to make a part from${parser.reason ? ` (${parser.reason})` : ''}`, 8);
                    load_dec();
                    return;
                }
                const read = stlReading(stl), reading = read.reading;
                const k = STL_UNITS[reading];
                if (k !== 1) for (let i = 0; i < stl.length; i++) stl[i] *= k;
                const big = tooBig([stl], name);
                if (big) {
                    api.show.alert(big, 12);
                    load_dec();
                    return;
                }
                const sw = load_verts(group, stl, name);
                load_dec();
                stlCardsDue++;
                setTimeout(() => { stlCardsDue--; stlUnitsCard(sw, name, read); }, 300);
                // swarf: an STL of several solids arrives as one part: say how to
                // make each its own (right-click › separate the parts)
                setTimeout(() => {
                    try {
                        const n = api.widgets.all().includes(sw) && sw.meta.vertices / 3 <= 1000000 ? api.selection.pieces(sw).length : 0;
                        if (n > 1 && !api.selection.uneven(sw)) api.show.alert(`${name} holds ${n} separate solids: right-click it › separate the parts to pick each on its own`, 10);
                    } catch (e) { /* no count: no sentence */ }
                }, 400);
            } else if (isobj) {
                let objs;
                try { objs = file_load.OBJ.parse(data.textDecode('utf-8')); } catch (e) { objs = []; }
                const refused = objs.refused || 0;
                const skipped = refused ? `${refused} face${refused > 1 ? 's' : ''} pointing at missing corners ${refused > 1 ? 'were' : 'was'} left out` : '';
                if (!objs.length) {
                    api.show.alert(`${name}: nothing in this file to make a part from${skipped ? ` (${skipped})` : ''}`, 8);
                    load_dec();
                    return;
                }
                const big = tooBig(objs, name);
                if (big) {
                    api.show.alert(big, 12);
                    load_dec();
                    return;
                }
                if (skipped) api.show.alert(`${name}: ${skipped}`, 10);
                const ondn = function() {
                    const made = [];
                    for (let obj of objs) {
                        made.push(load_verts(group, obj, obj.name ? `${obj.name}-${name}` : name));
                    }
                    load_dec();
                    // swarf: say its size and which way is up; Y up / Z up turns it in place
                    setTimeout(() => objUpCard(made, name), 300);
                };
                if (objs.length > 1 && !group) {
                    api.uc.confirm('group objects?').then(ok => {
                        group = ok ? [] : group;
                        ondn();
                    });
                } else {
                    ondn();
                }
            } else if (isgbr) {
                let text = data.textDecode('utf-8');
                if (api.conf.get().controller.devel) {
                    api.event.emit('cam.parse.gerber', { data: text });
                } else {
                    api.client.gerber2mesh(text, progress => {
                        api.show.progress(progress, "converting");
                    }, vertices => {
                        api.show.progress(0);
                        let wid = load_verts(group, vertices, name);
                        if (api.mode.is_cam()) {
                            // attach raw illustration
                            // api.event.emit('cam.parse.gerber', { data: text, mesh: wid.mesh });
                        }
                    });
            }
            } else if (is3mf) {
                let odon = function(models) {
                    const big = tooBig(models.map(m => m.faces), name);
                    if (big) {
                        api.show.alert(big, 12);
                        load_dec();
                        return;
                    }
                    let msg = api.show.alert('Adding Objects');
                    for (let model of models) {
                        load_verts(group, model.faces, model.name ? `${model.name}-${name}` : name);
                    }
                    load_dec();
                    api.hide.alert(msg);
                }
                let msg = api.show.alert('Decoding 3MF');
                file_load.TMF.parseAsync(data).then(models => {
                    api.hide.alert(msg);
                    if (models.length > 1 && !group) {
                        api.uc.confirm(`group ${models.length} objects?`).then(ok => {
                            if (ok) {
                                group = [];
                            }
                            odon(models);
                        });
                    } else {
                        odon(models);
                    }
                });
            } else if (isgcode) {
                api.function.parse(data.textDecode('utf-8'), 'gcode');
                load_dec();
            } else if (issvg) {
                // swarf: as an .ai or .pdf does (load_svg_into), so each part keeps its own
                // drawing (meta.svg) and DRAW, TEX and "save drawing" can use it; open lines are
                // said as an .ai's are, and cancel (or Esc) ends the load as it began
                // <use> copies drawn, hidden and clip shapes out, text counted (src/load/svg.js tidy)
                const tidy = file_load.SVG.tidy(data.textDecode('utf-8'));
                const text = svgInMM(tidy.svg);
                const open = svgOpenLines(text);
                loadSVGDialog(opt => {
                    group = group || [];
                    // the part is "bracket", not "bracket.svg" (never "kerfs on bracket.svg-1" in TEX)
                    let made;
                    try {
                        made = load_svg_into(group, text, name.replace(/\.svg$/i, ''), opt);
                    } catch (e) {
                        api.show.alert(`could not read that drawing: ${e.message}`, 10);
                        load_dec();
                        return;
                    }
                    if (made.error) {
                        api.show.alert(made.error, 12);
                    } else if (made.length === 0) {
                        api.show.alert(nothingIn({ ...tidy, open }), 12);
                    } else {
                        leftOut({ ...tidy, open });
                    }
                    load_dec();
                }, load_dec, svgSizeLine(text, svgAssumedPPI(text)), svgAssumedPPI(text));
            } else if (isai) {
                // swarf: Illustrator / PDF drawings through Unreason's reader (web/kiri/swarf-vector.mjs),
                // as SVG in mm into the same thickness dialog as an SVG
                const V = window.SwarfVector;
                if (!V) { api.show.alert('the drawing reader is still loading: try again', 6); load_dec(); return; }
                V.toSVG(name, new Uint8Array(data)).then(r => {
                    if (!r.svg) {
                        api.show.alert(nothingIn(r), 12);
                        load_dec();
                        return;
                    }
                    loadSVGDialog(opt => {
                        group = group || [];
                        const made = load_svg_into(group, r.svg, name.replace(/\.(ai|pdf)$/i, ''), opt);
                        if (made.error) api.show.alert(made.error, 12);
                        else leftOut(r);
                        load_dec();
                    }, load_dec, svgSizeLine(r.svg));
                }).catch(e => { api.show.alert(`could not read that drawing: ${e.message}`, 10); load_dec(); });
            } else if (isdxf) {
                // read by Unreason's DXF reader (web/kiri/swarf-vector.mjs) as an SVG in mm of its
                // closed shapes, into the same thickness dialog as an SVG
                const V = window.SwarfVector;
                if (!V) { api.show.alert('the drawing reader is still loading: try again', 6); load_dec(); return; }
                const base = name.replace(/\.dxf$/i, ''), bytes = new Uint8Array(data), maxMM = tableTop();
                const refuse = r => { api.show.alert(tooBig([[0, 0, 0, r.big[0], r.big[1], 0]], name), 12); load_dec(); };
                V.toSVG(name, bytes, { maxMM }).then(r => {
                    if (r.big) return refuse(r);
                    if (!r.svg) {
                        api.show.alert(nothingIn(r), 12);
                        load_dec();
                        return;
                    }
                    leftOut(r);
                    // a file that does not say its units: the card asks, and says the size each way
                    const w = r.box[2] - r.box[0], h = r.box[3] - r.box[1];
                    const units = r.fileUnits ? null : { start: r.units || 'mm', size: u => dxfSizeLine(w, h, (u === 'inch' ? 25.4 : 1) / (r.units === 'inch' ? 25.4 : 1), true) };
                    loadSVGDialog(async opt => {
                        try {
                            group = group || [];
                            let got = r;
                            if (units && opt.units && opt.units !== units.start) got = await V.toSVG(name, bytes, { units: opt.units, maxMM });
                            if (got.big) return refuse(got);
                            const made = load_svg_into(group, got.svg, base, opt);
                            if (made.error) api.show.alert(made.error, 12);
                            // curves drawn at several heights were all pressed onto Z 0: say so, and how thick
                            else if (made.length && got.heights > 1) {
                                const L = self.SwarfLength, say = v => L ? L.say(v) : `${+v.toFixed(2)} mm`;
                                api.show.alert(`drawn at ${got.heights} heights: projected flat onto the board, ${say(opt.depth)} thick`, 10);
                            }
                        } catch (e) {
                            api.show.alert(`could not read that drawing: ${e.message}`, 10);
                        }
                        load_dec();
                    }, load_dec, units ? units.size(units.start) : dxfSizeLine(w, h, 1, false), 0, units);
                }).catch(e => { api.show.alert(`could not read that drawing: ${e.message}`, 10); load_dec(); });
            }
            // swarf: a whole project (web/kiri/swarf-file.js)
            else if (isswarf) {
                // as a .kmz does: the parts keep their places (no layout, no group centering)
                const done = () => { if (--loading === 0) grouping = false; };
                if (self.SwarfFile) self.SwarfFile.open(data, name, JSZip).finally(done);
                else { api.show.alert('the project reader is still loading: try again', 6); done(); }
            }
            else if (iskmz) api.settings.import_zip(data, true);
            else if (isset) api.settings.import(data.textDecode('utf-8'), true);
            // swarf: a picture is not a cut. The image-to-relief path stretched it over the whole bed
            // and could hang on a phone photo; tracing it into lines is the way in
            else if (ispng || isjpg) { api.show.alert(`${name} is a picture: swarf cuts lines. Trace it into an SVG first (Inkscape: Path › Trace Bitmap), then import that.`, 12); load_dec(); }
            else if (isini) api.settings.import_prusa(data.textDecode('utf-8'));
            else { api.show.alert(`Unsupported file: ${reader.file.name}`); load_dec(); }
        };
        reader.readAsArrayBuffer(reader.file);
    }
}

// swarf: the thickness SHAPE last used, so an import starts where a shape would
function lastThickness() {
    try {
        const t = JSON.parse(localStorage.getItem('swarf-shape-last')).t;
        if (t > 0) return t;
    } catch (e) { /* none yet */ }
    return 19.05;   // 3/4 in plywood, as SHAPE starts (6 mm was under the ShopBot's 1/4 in floor)
}

/**
 * Show dialog to configure SVG import settings.
 * Prompts for extrusion depth, arc resolution, DPI, and nesting.
 * @param {Function} doit - Callback with options: {soup, resolution, segmin, depth, dpi}
 * @private
 */
// swarf: an import's thickness in the cards' units (inches or mm), read as SHAPE reads it
// (3/4, 19 mm), refused outside 0.1 to 150 mm ("3/4" is never 3 mm, "abc" never 5 mm)
function depthUnit() { return self.SwarfLength ? self.SwarfLength.unit() : 'mm'; }
function depthShow(mm) { return self.SwarfLength ? self.SwarfLength.show(mm) : mm; }
function depthRead(text) {
    const v = self.SwarfLength ? self.SwarfLength.parse(text) : parseFloat(text);
    if (v >= 0.1 && v <= 150) return v;
    api.show.alert(`thickness: type a length from 0.1 to 150 mm, like 3/4 or 19 mm ("${String(text).slice(0, 20)}" is not one). Import the file again.`, 8);
    return NaN;
}

// swarf: the open lines in an SVG (a path with no closing z, a polyline, a line): they make no
// part, so the import says how many it left out, as an .ai or .pdf import does
function svgOpenLines(text) {
    try {
        const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
        let open = doc.querySelectorAll('polyline, line').length;
        for (const p of doc.querySelectorAll('path')) {
            for (const sub of (p.getAttribute('d') || '').split(/(?=[Mm])/)) {
                if (/[LlHhVvCcSsQqTtAa]/.test(sub) && !/[Zz]\s*$/.test(sub.trim())) open++;
            }
        }
        return open;
    } catch (e) { return 0; }
}

// swarf: an SVG's width in real units and its viewBox together say how big one unit is; the width's
// suffix alone would bring width="8in" viewBox="0 0 203.2 127" in 25.4 times too
// big. The text is rewritten in mm here, so the part, its kept drawing and DRAW agree.
const SVG_UNITS = { in: 25.4, mm: 1, cm: 10, pt: 25.4 / 72, pc: 25.4 / 6 };
function svgInMM(text) {
    try {
        const doc = new DOMParser().parseFromString(text, 'image/svg+xml'), root = doc.documentElement;
        if (root.nodeName !== 'svg' || doc.querySelector('parsererror')) return text;
        const m = /^\s*([\d.]+)\s*(in|mm|cm|pt|pc)\s*$/.exec(root.getAttribute('width') || '');
        let vb = (root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
        const hasVB = vb.length === 4 && vb[2] > 0 && vb[3] > 0;
        if (!m) {
            // no real units (none, px, or a viewBox alone): the part is made at one unit to the mm,
            // so the kept drawing says the same: its size in mm, one viewBox unit to the mm
            if (!hasVB) {
                const num = a => { const r = /^\s*([\d.]+)\s*(px)?\s*$/.exec(root.getAttribute(a) || ''); return r ? +r[1] : 0; };
                const W = num('width'), H = num('height');
                if (W > 0 && H > 0) vb = [0, 0, W, H];
                else {
                    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
                    for (const poly of file_load.SVG.parse(text, { flat: true, soup: false })) for (const p of poly.points) {
                        x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x);
                        y0 = Math.min(y0, -p.y); y1 = Math.max(y1, -p.y);
                    }
                    if (!(x1 > x0) || !(y1 > y0)) return text;
                    vb = [x0, y0, x1 - x0, y1 - y0];
                }
            }
            // the viewBox's corner moved to 0, 0 for both readers alike
            if (vb[0] || vb[1]) {
                const g = doc.createElementNS('http://www.w3.org/2000/svg', 'g');
                g.setAttribute('transform', `translate(${-vb[0]} ${-vb[1]})`);
                while (root.firstChild) g.appendChild(root.firstChild);
                root.appendChild(g);
            }
            root.setAttribute('viewBox', `0 0 ${vb[2]} ${vb[3]}`);
            root.setAttribute('width', `${vb[2]}mm`);
            root.setAttribute('height', `${vb[3]}mm`);
            // the size card still says the file itself had no real units
            root.setAttribute('data-swarf-units', 'none');
            return new XMLSerializer().serializeToString(doc);
        }
        if (!hasVB || !(+m[1] > 0)) return text;
        const wide = +m[1] * SVG_UNITS[m[2]], unit = wide / vb[2], tall = vb[3] * unit;
        if (m[2] === 'mm' && Math.abs(unit - 1) < 1e-6) return text;
        const g = doc.createElementNS('http://www.w3.org/2000/svg', 'g');
        g.setAttribute('transform', `scale(${unit}) translate(${-vb[0]} ${-vb[1]})`);
        while (root.firstChild) g.appendChild(root.firstChild);
        root.appendChild(g);
        root.setAttribute('width', `${wide}mm`);
        root.setAttribute('height', `${tall}mm`);
        root.setAttribute('viewBox', `0 0 ${wide} ${tall}`);
        return new XMLSerializer().serializeToString(doc);
    } catch (e) { return text; }
}

// an SVG in mm (svgInMM) drawn k times larger: its width and height grow, its viewBox stays
function svgTimes(text, k) {
    try {
        if (!(k > 0) || k === 1) return text;
        const doc = new DOMParser().parseFromString(text, 'image/svg+xml'), root = doc.documentElement;
        if (root.nodeName !== 'svg' || doc.querySelector('parsererror')) return text;
        for (const a of ['width', 'height']) {
            const r = /^\s*([\d.]+)\s*mm\s*$/.exec(root.getAttribute(a) || '');
            if (!r) return text;
            root.setAttribute(a, `${+r[1] * k}mm`);
        }
        return new XMLSerializer().serializeToString(doc);
    } catch (e) { return text; }
}

// an SVG with no real units is read as the program that wrote it meant: 96 units to the inch (the web's
// pixel), or 72 when Adobe Illustrator wrote it. 0 when the file has real units
function svgAssumedPPI(text) {
    try {
        const root = new DOMParser().parseFromString(text, 'image/svg+xml').documentElement;
        if (root.getAttribute('data-swarf-units') !== 'none') return 0;
        return /Adobe Illustrator/i.test(text.slice(0, 2000)) ? 72 : 96;
    } catch (e) { return 0; }
}

// the card says what size the drawing comes in, before the parts are made
function svgSizeLine(text, ppi = 0) {
    try {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const poly of file_load.SVG.parse(text, { flat: true, soup: false })) for (const p of poly.points) {
            x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x);
            y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
        }
        if (!(x1 > x0)) return '';
        const k = ppi > 0 ? 25.4 / ppi : 1;
        const L = self.SwarfLength, say = v => L ? L.say(v * k) : `${+(v * k).toFixed(1)} mm`;
        const root = new DOMParser().parseFromString(text, 'image/svg+xml').documentElement;
        const real = /(in|mm|cm|pt|pc)\s*$/.test(root.getAttribute('width') || '') && root.getAttribute('data-swarf-units') !== 'none';
        const how = ppi === 72 ? '72 to the inch, as Illustrator means' : `${ppi || 96} to the inch, as most programs mean`;
        return `It comes in at ${say(x1 - x0)} × ${say(y1 - y0)}.${real ? '' : ` It has no real units, so swarf reads ${how}: if that is wrong, change finer settings › pixels per inch.`}`;
    } catch (e) { return ''; }
}

// what a drawing's reading left out, in one strip: open lines (only closed shapes take a thickness),
// text, pictures, hidden shapes, copies of nothing, other objects; the pages after the first (an
// .ai's other artboards); a clipping mask, which is not read, so its shapes came in whole
const count = (k, one, many) => `${k} ${k > 1 ? many : one}`;
function leftOut(r) {
    const out = [
        r.open && count(r.open, 'open line', 'open lines'),
        r.text && count(r.text, 'text object', 'text objects'),
        r.images && count(r.images, 'picture', 'pictures'),
        r.hidden && count(r.hidden, 'hidden shape', 'hidden shapes'),
        r.missing && count(r.missing, 'empty copy', 'empty copies'),
        r.other && `${count(r.other, 'other object', 'other objects')} (${(r.otherKinds || []).join(', ').toLowerCase()})`
    ].filter(Boolean);
    const say = [
        r.pages > 1 ? `Page 1 of ${r.pages} read: save each page as its own file.` : '',
        out.length ? `Left out: ${out.join(', ')}.${r.text ? ' Turn text into outlines to cut it.' : ''}` : '',
        r.clipped ? `${count(r.clipped, 'clipping mask', 'clipping masks')} not read: the shapes came in whole.` : ''
    ].filter(Boolean).join(' ');
    if (say) api.show.alert(say, 30);
}
// nothing came in: say what the drawing had instead
function nothingIn(r) {
    const of = r.pages > 1 ? ` (page 1 of ${r.pages})` : '';
    if (r.open) return `${count(r.open, 'open line', 'open lines')} and no closed shape${of}: only closed shapes can be given a thickness.`;
    if (r.text) return `Only text in that drawing${of}: turn it into outlines first.`;
    if (r.images) return `Only a picture in that drawing${of}: swarf reads lines and curves.`;
    if (r.hidden) return `Only hidden shapes in that drawing${of}.`;
    return `No closed shapes in that drawing${of}.`;
}

// a DXF's size on the card; k scales it to the units picked
function dxfSizeLine(w, h, k, ask) {
    const L = self.SwarfLength, say = v => L ? L.say(v * k) : `${+(v * k).toFixed(1)} mm`;
    return `It comes in at ${say(w)} × ${say(h)}.${ask ? ' The file does not say its units: pick them below.' : ''}`;
}

// units (a DXF that does not say its own): { start: 'mm' | 'inch', size: u => the size line in those units }
function loadSVGDialog(doit, cancel = () => {}, size = '', ppi = 0, units = null) {
    // swarf: the dialog speaks SHAPE's words, and starts at
    // the last thickness SHAPE used, so a drawing and a shape come out alike
    const t = lastThickness();
    const opt = {pre: [
        "<div class='f-col a-center swarf-import'>",
        "  <h3>make parts from a drawing</h3>",
        "  <p class='t-just' style='width:320px;line-height:1.5em'>",
        "  Each closed outline becomes a part this thick.",
        "  Turn text into outlines first (Illustrator: Type › Create Outlines).",
        "  </p>",
        ...(size ? [`  <p class='t-just swarf-import-size' style='width:320px;line-height:1.5em;margin-top:0'>${size}</p>`] : []),
        "  <div class='f-row t-right'><table>",
        `  <tr><th>thickness</th><td><input id='svg-depth' value='${depthShow(t)}' size='6' inputmode='text'> ${depthUnit()}</td></tr>`,
        ...(units ? [`  <tr><th title='change it if parts are 25× off'>units</th><td><select id='svg-units'>${['mm', 'inch'].map(u => `<option value='${u}'${u === units.start ? ' selected' : ''}>${u === 'mm' ? 'millimeters' : 'inches'}</option>`).join('')}</select></td></tr>`] : []),
        "  <tr><th title='an outline inside another is cut out of it, as a hole'>holes stay holes</th><td><input id='svg-nest' value='1' type='checkbox' checked></td></tr>",
        "  </table></div>",
        "  <details style='width:320px'><summary>finer settings</summary><table>",
        "  <tr><th title='more points follow a curve more closely; 0.5 is accepted'>points per mm on a curve</th><td><input id='svg-arcs' value='1' size='3'></td></tr>",
        "  <tr><th title='so a small circle stays round'>fewest points on a curve</th><td><input id='svg-marc' value='10' size='3'></td></tr>",
        `  <tr><th title='a drawing with no units: 0 reads 1 unit as 1 mm'>pixels per inch</th><td><input id='svg-dpi' value='${ppi}' size='3'></td></tr>`,
        "  </table></details>",
        "</div>"
    ]};
    const asked = api.uc.confirm(undefined, {'make parts':true, cancel:false}, undefined, opt);
    // the dialog is written by now: the size line follows the units picked
    const pick = units && $('svg-units'), sizeLine = document.querySelector('#dialog .swarf-import-size');
    if (pick && sizeLine) pick.onchange = () => { sizeLine.textContent = units.size(pick.value); };
    asked.then((ok) => {
        if (!ok) return cancel();
        let depth = depthRead($('svg-depth').value);
        if (!(depth > 0)) return cancel();
        let arcs = Math.max(0.01, parseFloat($('svg-arcs').value));
        let marc = Math.max(1, parseInt($('svg-marc').value));
        let sdpi = Math.max(0, parseInt($('svg-dpi').value));
        let soup = $('svg-nest').checked;
        ok && doit({ soup, resolution: arcs, segmin: marc, depth, dpi: sdpi, units: pick ? pick.value : undefined });
    });
}

// swarf: an OBJ is read Y up (Rhino and Blender's habit, obj.js), so one saved
// Z up comes in on its edge. This card says the part's size in shop units and which
// face is up, and its toggle turns the part in place: Z up is a quarter turn about X from Y up
// ((x,-z,y) back to (x,y,z)). Each flip is one undo. The part stays as it is when the card closes.
// the reading of an STL's numbers ('mm', 'in' or 'm') for this machine's bed, and how sure (stl.js stlUnitsWhy)
function stlReading(v) {
    const dev = current().device || {};
    return stlUnitsWhy(v, { bedWidth: dev.bedWidth, bedDepth: dev.bedDepth, inch: api.view.unit_scale() === 25.4 });
}

// what each STL was read as, whether that is a guess, its size each way, and one press to switch
// that file (an undo step); every STL of one drop on one card. A guessed file comes in at the
// guess but must be picked (the guess counts once pressed): until each is, done is off and the
// card stays up (the modal hold refuses Esc, the close box and any other modal)
// STLs of a drop still being read: the card waits for them (a few seconds at most)
let stlWaiting = [], stlWaitT = 0, stlLoading = 0, stlCardsDue = 0, stlWaitSince = 0;
function stlUnitsCard(w, name, read) {
    if (!w) return;
    stlWaiting.push({ w, name, now: read.reading, read });
    if (!stlWaitT) { stlWaitSince = Date.now(); stlWaitT = setTimeout(stlUnitsFlush, 0); }
}
function stlUnitsFlush() {
    stlWaitT = 0;
    if (api.modal && api.modal.visible && api.modal.visible()) { stlWaitT = setTimeout(stlUnitsFlush, 400); return; }
    if ((stlLoading > 0 || stlCardsDue > 0) && Date.now() - stlWaitSince < 5000) { stlWaitT = setTimeout(stlUnitsFlush, 150); return; }
    const list = stlWaiting.filter(r => api.widgets.all().includes(r.w));
    stlWaiting = [];
    if (!list.length || !api.modal) return;
    const rnd = Date.now().toString(36);
    const L = self.SwarfLength, say = v => L ? L.say(v) : `${+v.toFixed(1)} mm`;
    const size = (w, k) => { const b = w.getBoundingBox(), s = b.getSize(new THREE.Vector3()).multiplyScalar(k); return `${say(s.x)} × ${say(s.y)} × ${say(s.z)}`; };
    const many = list.length > 1;
    for (const r of list) r.picked = !r.read.guess;
    const asks = list.filter(r => !r.picked).length;
    const host = $('mod-any');
    host.innerHTML = [
        `<div class="image-convert-dialog f-col a-center swarf-import swarf-stl-units">`,
        `  <h3 class="image-convert-title">${many ? `${list.length} files` : esc(list[0].name)}: which units?</h3>`,
        `  <p class="image-convert-copy t-just">an STL has no units: ${asks ? (many ? 'pick one where asked' : 'pick one') : 'check each size'}.</p>`,
        `  <div class="swarf-stl-files">`,
        ...list.map((r, i) => [
            `  <div class="swarf-stl-file${r.picked ? '' : ' swarf-stl-ask'}" id="stl-f${i}-${rnd}">`,
            many ? `    <h4>${esc(r.name)}</h4>` : '',
            r.picked || !many ? '' : `    <p class="swarf-stl-askline">? pick one</p>`,
            `    <p class="image-convert-copy t-just">${esc(stlUnitsSay(r.read))}</p>`,
            ...['mm', 'in', 'm'].map(u => `    <label><input type="radio" name="stl-u${i}-${rnd}" value="${u}"> ${STL_NAMES[u]}: <span data-u="${u}"></span></label><br>`),
            `  </div>`
        ].join('')),
        `  </div>`,
        `  <div class="f-row j-end image-convert-actions"><button id="stl-ok-${rnd}">done</button></div>`,
        `</div>`
    ].join('');
    const ok = $(`stl-ok-${rnd}`);
    const owed = () => list.filter(r => !r.picked && api.widgets.all().includes(r.w));
    const ready = () => {
        ok.disabled = owed().length > 0;
        ok.title = ok.disabled ? 'pick units for each file marked ?' : '';
    };
    list.forEach((r, i) => {
        const box = $(`stl-f${i}-${rnd}`);
        const pick = () => {
            if (r.picked) return;
            r.picked = true;
            box.classList.remove('swarf-stl-ask', 'swarf-stl-nudge');
            box.querySelector('.swarf-stl-askline')?.remove();
            ready();
        };
        const radios = [...box.querySelectorAll('input')];
        const show = () => {
            if (!box.isConnected) return;
            for (const x of radios) x.checked = x.value === r.now;
            for (const sp of box.querySelectorAll('span[data-u]')) sp.textContent = size(r.w, STL_UNITS[sp.dataset.u] / STL_UNITS[r.now]);
        };
        const apply = to => {
            const k = STL_UNITS[to] / STL_UNITS[r.now];
            if (api.widgets.all().includes(r.w)) r.w.scale(k, k, k);
            r.now = to;
            update_bounds();
            if (api.selection && api.selection.update_info) api.selection.update_info();
            api.space.auto_save();
            space.update();
            show();
        };
        const set = to => {
            if (to === r.now) return show();
            const from = r.now;
            apply(to);
            if (api.doit && api.doit.push) api.doit.push(() => apply(from), () => apply(to), {
                undo: `${r.name} read as ${STL_NAMES[from]} again`, redo: `${r.name} read as ${STL_NAMES[to]} again`
            });
        };
        // click, not change: pressing the reading already shown is a pick too
        for (const x of radios) x.onclick = () => { if (x.checked) { pick(); set(x.value); } };
        show();
    });
    ready();
    ok.onclick = () => { if (!owed().length) { api.modal.hold(); api.modal.hide(); } };
    api.modal.show('any');
    // once the units are settled: a file whose pieces sit at different heights becomes a part per piece
    const settle = () => {
        if (api.modal.visible && api.modal.visible()) { setTimeout(settle, 300); return; }
        for (const r of list) try { api.selection.level(r.w); } catch (e) { /* left as one part */ }
    };
    setTimeout(settle, 300);
    if (owed().length) api.modal.hold(() => owed().length > 0, () => {
        for (const [i, r] of list.entries()) {
            const box = $(`stl-f${i}-${rnd}`);
            if (!box || r.picked) continue;
            box.classList.remove('swarf-stl-nudge');
            void box.offsetWidth;
            box.classList.add('swarf-stl-nudge');
        }
    });
}

const OBJ_TURN = { z: -Math.PI / 2, y: Math.PI / 2 };   // from the other reading to this one
// OBJs waiting for their card: one card for every OBJ in a drop, and never over another import's
// dialog (replacing a pending DXF dialog would make its watcher quit that load)
let objWaiting = [], objWaitT = 0;
function objUpCard(made, name) {
    objWaiting.push(...(made || []).filter(Boolean));
    if (!objWaitT) objWaitT = setTimeout(objUpFlush, 0);
}
function objUpFlush() {
    objWaitT = 0;
    if (api.modal && api.modal.visible && api.modal.visible()) { objWaitT = setTimeout(objUpFlush, 400); return; }
    const made = objWaiting.filter(w => api.widgets.all().includes(w));
    objWaiting = [];
    if (!made.length || !api.modal) return;
    const rnd = Date.now().toString(36);
    const L = self.SwarfLength, say = v => L ? L.say(v) : `${+v.toFixed(1)} mm`;
    const parts = () => made.filter(w => api.widgets.all().includes(w));
    const turn = up => {
        const seen = new Set();
        for (const w of parts()) {
            const g = w.group || [w];
            if (seen.has(g)) continue;
            seen.add(g);
            w.rotate(OBJ_TURN[up], 0, 0);
            for (const m of g) m.meta.objUp = up;
        }
        if (api.selection && api.selection.update_bounds) api.selection.update_bounds();
        update_bounds();
        api.space.auto_save();
        if (api.selection && api.selection.update_info) api.selection.update_info();
        space.update();
    };
    const sizeLine = () => {
        const b = new THREE.Box3();
        for (const w of parts()) {
            const wb = w.getBoundingBox().clone(), p = w.track.pos;
            b.union(wb.translate(new THREE.Vector3(p.x, p.y, 0)));
        }
        if (b.isEmpty()) return '';
        const s = b.getSize(new THREE.Vector3());
        return `comes in at ${say(s.x)} × ${say(s.y)}, ${say(s.z)} tall. the ${say(s.x)} × ${say(s.y)} face is up.`;
    };
    const host = $('mod-any');
    host.innerHTML = [
        `<div class="image-convert-dialog f-col a-center swarf-import swarf-obj-up">`,
        `  <h3 class="image-convert-title">which way is up</h3>`,
        `  <p class="image-convert-copy t-just swarf-import-size" id="obj-size-${rnd}">${sizeLine()}</p>`,
        `  <p class="image-convert-copy t-just">on its edge? the file was saved Z up: switch below.</p>`,
        `  <div class="f-row t-right image-convert-fields"><table>`,
        `  <tr><th title="how the file was saved; switching turns the part in place">saved</th><td>`,
        `    <label title="Rhino and Blender save this way"><input type="radio" name="obj-up-${rnd}" id="obj-up-y-${rnd}" value="y" checked> Y up (Rhino, Blender)</label><br>`,
        `    <label title="as STL is read"><input type="radio" name="obj-up-${rnd}" id="obj-up-z-${rnd}" value="z"> Z up</label>`,
        `  </td></tr>`,
        `  </table></div>`,
        `  <div class="f-row j-end image-convert-actions">`,
        `    <button id="obj-up-ok-${rnd}">done</button>`,
        `  </div>`,
        `</div>`
    ].join('');
    const ry = $(`obj-up-y-${rnd}`), rz = $(`obj-up-z-${rnd}`), size = $(`obj-size-${rnd}`);
    let up = 'y';
    const show = () => {
        // the card may be closed by now (an undo later): only touch it if it is still this one
        if (ry && ry.isConnected) { ry.checked = up === 'y'; rz.checked = up === 'z'; size.textContent = sizeLine(); }
    };
    const set = (to, push) => {
        if (to === up || !parts().length) return show();
        const from = up;
        up = to;
        turn(to);
        show();
        if (push && api.doit && api.doit.push) api.doit.push(() => set(from, false), () => set(to, false), {
            undo: `the part is read ${from.toUpperCase()} up again`, redo: `the part is read ${to.toUpperCase()} up again`
        });
    };
    ry.onchange = () => ry.checked && set('y', true);
    rz.onchange = () => rz.checked && set('z', true);
    $(`obj-up-ok-${rnd}`).onclick = () => api.modal.hide();
    api.modal.show('any');
}

/**
 * Expand platform bed depth to fit widgets (belt mode only).
 * Finds maximum Y dimension of all widgets and expands bed if needed.
 * Adds 10mm padding. Saves original bed depth.
 * @returns {boolean} True if bed was expanded
 */
function fit() {
    let maxy = 0;
    api.widgets.each(widget => {
        let wb = widget.mesh.getBoundingBox().clone();
        maxy = Math.max(maxy, wb.max.y - wb.min.y);
    });
    const { device } = current();
    if (maxy > device.bedDepth) {
        device.bedDepthSave = device.bedDepth;
        device.bedDepth = maxy + 10;
        space.platform.setSize(
            parseInt(device.bedWidth),
            parseInt(device.bedDepth),
            parseFloat(device.bedHeight),
            parseFloat(device.maxHeight)
        );
        space.platform.update();
        return true;
    }
}

// extend API (api.platform)
export const platform = {
    part_name: partName,
    fit,
    add,
    changed,
    delete: platformDelete,
    layout: layout,
    group,
    group_done,
    load,
    load_stl,
    load_url,
    load_files,
    load_verts,
    load_svg,
    edge_problem,
    deselect,
    select,
    select_all,
    selected_count,
    set_bounds,
    set_cut,
    update_origin,
    update_bounds,
    update_size,
    update_top_z,
    update_selected,
    update: space.platform.update,
    set_font: space.platform.setFont,
    show_axes: space.platform.showAxes,
    show_volume: space.platform.showVolume,
    top_z() { return topZ },
    clear() { api.space.clear(); api.space.save(true)  }
};
