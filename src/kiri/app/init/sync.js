/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { $ } from '../../../moto/webui.js';
import { api } from '../api.js';
import { beta, version } from '../../../moto/license.js';
import { fileOps } from '../file-ops.js';
import { local as sdb } from '../../../data/local.js';
import { preferences } from '../preferences.js';
import { settings as set_ctrl } from '../conf/manager.js';
import { settingsOps } from '../conf/settings.js';
import { conf } from '../conf/defaults.js';
import { space } from '../../../moto/space.js';
import { THREE } from '../../../ext/three.js';
import { VIEWS } from '../consts.js';
import * as view_tools from '../face-tool.js';
import { env as camEnv, opAdd as camOpAdd, opRender as camOpRender } from '../../mode/cam/app/init-ui.js';

const { SETUP, LOCAL } = api.const;
const { catalog, client, platform, selection, stats, ui } = api;

const DOC = self.document;
const WIN = self.window;
const LANG = api.language.current;
const STARTMODE = SETUP.sm && SETUP.sm.length === 1 ? SETUP.sm[0] : null;

// SECOND STAGE INIT AFTER UI RESTORED
export async function init_sync() {
    const proto = location.protocol;

    api.event.emit('init.two');

    // swarf: bring a stored profile's tool library up to the default one.
    // Runs after conf.restore() so it edits the real profile, not the
    // template. Adds default tools the profile lacks, takes each default's
    // T number, and replaces the vee 1/8 record if it still carries the
    // upstream 0.125 mm defect (inch numbers under metric: true). Tools the
    // student added (ids from Date.now()) are untouched, as are ops.
    try {
        const s = api.conf.get();
        if (s && Array.isArray(s.tools)) {
            let changed = false;
            for (const def of conf.template.tools) {
                const i = s.tools.findIndex(t => t.id == def.id);
                if (i < 0) {
                    s.tools.push(Object.clone(def));
                    changed = true;
                    continue;
                }
                const t = s.tools[i];
                if (def.id === 1003 && t.metric && t.flute_diam < 1) {
                    s.tools[i] = Object.clone(def);
                    changed = true;
                } else if (t.number !== def.number) {
                    t.number = def.number;
                    changed = true;
                }
            }
            // a student-added tool keeps its T number unless a default now holds it
            const defNums = new Set(conf.template.tools.map(t => t.number));
            const defIds = new Set(conf.template.tools.map(t => t.id));
            let next = Math.max(...s.tools.map(t => t.number || 0)) + 1;
            for (const t of s.tools) {
                if (!defIds.has(t.id) && defNums.has(t.number)) {
                    t.number = next++;
                    changed = true;
                }
            }
            if (changed) api.conf.save();
        }
    } catch (e) { console.warn('swarf: tool library migration failed', e); }

    // load script extensions
    if (SETUP.s) SETUP.s.forEach(function(lib) {
        let scr = DOC.createElement('script');
        scr.setAttribute('async', true);
        scr.setAttribute('defer', true);
        scr.setAttribute('src',`/code/${lib}.js`);
        DOC.body.appendChild(scr);
        stats.add('load_'+lib);
        api.event.emit('load.lib', lib);
    });

    // override stored settings
    if (SETUP.v) SETUP.v.forEach(function(kv) {
        kv = kv.split('=');
        sdb.setItem(kv[0],kv[1]);
    });

    // import octoprint settings
    if (SETUP.ophost) {
        let ohost = api.const.OCTO = {
            host: SETUP.ophost[0],
            apik: SETUP.opkey ? SETUP.opkey[0] : ''
        };
        sdb['octo-host'] = ohost.host;
        sdb['octo-apik'] = ohost.apik;
        console.log({octoprint:ohost});
    }

    // One-time migration: Initialize model.opacity from existing ghosting state
    if (api.local.getFloat('model.opacity') === null) {
        const wireframeOpacity = api.local.getFloat('model.wireframe.opacity');
        const wireframe = api.local.getBoolean('model.wireframe', false);

        // If ghosting was enabled (wireframe off, opacity < 1), preserve it
        if (!wireframe && wireframeOpacity !== null && wireframeOpacity < 1) {
            api.local.set('model.opacity', wireframeOpacity);
        } else {
            api.local.set('model.opacity', 1.0);
        }
    }

    // load workspace from url
    if (SETUP.wrk) {
        set_ctrl.import_url(`${proto}//${SETUP.wrk[0]}`, false);
    }

    // load an object from url
    if (SETUP.load) {
        console.log({load:SETUP});
        api.platform.load_url(`${proto}//${SETUP.load[0]}`);
    }

    // bind this to UI so main can call it on settings import
    ui.sync = ui_sync;
    ui_sync();

    // clear alerts as they build up
    setInterval(api.event.alerts, 1000);

    // add hide-alerts-on-alert-click
    ui.alert.dialog.onclick = function() {
        api.event.alerts(true);
    };

    if (!SETUP.s) console.log(`kiri | init main | ${version}`);

    // send init-done event
    api.event.emit('init-done', stats);

    // swarf: no cookie banner (swarf sets no cookies; its markup is not in the page)

    // warn of degraded functionality when SharedArrayBuffers are missing
    // swarf: one plain sentence, and none on a first visit, whose one reload (swarf-sw.js, index.html)
    // brings the shared memory (live 086 in Firefox: three broken lines flashed before that reload)
    const swReload = 'serviceWorker' in navigator && location.protocol !== 'file:' && (WIN.__swarfCoiTries || 0) < 2;
    if (api.feature.work_alerts && !window.SharedArrayBuffer && !swReload) {
        api.alerts.show("This window has no shared memory, so simulate and some steps won't run. Reload swarf. Still none: use a normal (not private) window in Chrome, or Safari 15.2 or newer.", 12);
    }

    // add keyboard focus handler (must use for iframes)
    WIN.addEventListener('load', function () {
        WIN.focus();
        DOC.body.addEventListener('click', function() {
            WIN.focus();
        },false);
    });

    // Setup navigation button bindings
    setup_keybd_nav();

    // show topline separator when iframed
    if (WIN.self !== WIN.top) {
        $('menubar').classList.add('top');
    }

    // warn users they are running a beta release
    if (beta && beta > 0 && sdb.kiri_beta != beta) {
        api.show.alert('caution: beta code ahead', 10);
        sdb.kiri_beta = beta;
    }

    // warn users they are using a development server
    let devwarn = sdb.kiri_dev;
    if (location.host === 'dev.grid.space' && devwarn !== version) {
        api.alerts.show('this is a development server', 10);
        api.alerts.show('use grid.space/kiri for production', 10);
        sdb.kiri_dev = version;
    }

    // hide url params but preserve version root (when present)
    let wlp = WIN.location.pathname;
    let kio = wlp.indexOf('/kiri/');
    if (kio >= 0) {
        history.replaceState({}, '', wlp.substring(0,kio + 6));
    }

    // upon restore, seed presets
    api.event.emitDefer('preset', api.conf.get());

    // lift curtain. swarf: a first visit (or a hard reload) loads once more through the service
    // worker for shared memory (index.html); the curtain stays up until that load, so a press on the
    // page about to go is never lost. A page that loads no further (isolated already, no service
    // worker, a reload already tried before this page) lifts it now, and any page within 5 s.
    const lift = () => { $('curtain').style.display = 'none'; };
    const reloadDue = () => {
        if (WIN.crossOriginIsolated !== false || !('serviceWorker' in navigator) || location.protocol === 'file:') return false;
        // this page is index.html's second try and still has none: this browser cannot share it, and
        // index.html does not try again
        return (WIN.__swarfCoiTries || 0) < 2;
    };
    if (!reloadDue()) lift();
    else {
        const t0 = Date.now();
        const wait = setInterval(() => { if (!reloadDue() || Date.now() - t0 > 5000) { clearInterval(wait); lift(); } }, 100);
    }
}

function ui_sync() {
    const current = api.conf.get();
    const control = current.controller;

    if (!control.devel) {
        // TODO: hide thin type 3 during development
        api.const.LISTS.thin.length = 3;
    }

    platform.deselect();
    catalog.addFileListener(fileOps.updateCatalog);
    space.view.setZoom(control.reverseZoom, control.zoomSpeed);
    space.platform.setGridZOff(undefined);
    space.platform.setZOff(0.05);
    space.view.setProjection(control.ortho ? 'orthographic' : 'perspective');

    // restore UI state from settings
    ui.antiAlias.checked = control.antiAlias;
    ui.assembly.checked = control.assembly;
    ui.autoLayout.checked = control.autoLayout;
    ui.autoSave.checked = control.autoSave;
    ui.devel.checked = control.devel;
    ui.freeLayout.checked = control.freeLayout;
    ui.healMesh.checked = control.healMesh;
    ui.manifold.checked = control.manifold;
    ui.ortho.checked = control.ortho;
    ui.reverseZoom.checked = control.reverseZoom;
    ui.showOrigin.checked = control.showOrigin;
    ui.showRulers.checked = control.showRulers;
    ui.showSpeeds.checked = control.showSpeeds;
    ui.spaceRandoX.checked = control.spaceRandoX;
    // ui.threaded.checked = setThreaded(control.threaded);
    ui.webGPU.checked = control.webGPU;

    preferences.setThreaded(true);
    preferences.lineTypeSave();
    preferences.detailSave();
    api.visuals.update_stats();

    // optional set-and-lock mode (hides mode menu)
    let SETMODE = SETUP.mode ? SETUP.mode[0] : null;

    // optional set-and-lock device (hides device menu)
    let DEVNAME = SETUP.dev ? SETUP.dev[0] : null;

    // setup default mode and enable mode locking, if set
    api.mode.set(SETMODE || STARTMODE || current.mode, SETMODE);

    // fill device list
    api.devices.refresh();

    // update ui fields from settings
    api.conf.update_fields();

    // default to ARRANGE view mode
    api.view.set(VIEWS.ARRANGE);

    // add ability to override (todo: restore?)
    // api.show.controls(api.feature.controls);

    // update everything dependent on the platform size
    platform.update_size();

    // load wasm if indicated
    client.wasm(control.assembly === true);
}

function setup_keybd_nav() {
    const panelPosKeys = {
        'panel-move': 'win.move',
        'panel-rotate': 'win.roate',
        'panel-scale': 'win.scale'
    };

    function parsePanelPos(key) {
        if (!key) return null;
        const raw = api.local.get(key);
        if (!raw) return null;
        if (typeof raw === 'object' && raw.left !== undefined && raw.top !== undefined) {
            return raw;
        }
        if (typeof raw === 'string') {
            try {
                const parsed = JSON.parse(raw);
                if (parsed && parsed.left !== undefined && parsed.top !== undefined) {
                    return parsed;
                }
            } catch (e) {
                // ignore malformed stored values
            }
        }
        return null;
    }

    function placePanel(panel, pos) {
        if (!panel || !pos) return;
        panel.style.left = `${Math.round(pos.left)}px`;
        panel.style.top = `${Math.round(pos.top)}px`;
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
    }

    function placePanelDefault(panel) {
        if (!panel) return;
        const rect = panel.getBoundingClientRect();
        const width = rect.width || 260;
        const modeToolsRect = $('mode-tools')?.getBoundingClientRect();
        const baseTop = modeToolsRect ? (modeToolsRect.bottom + 10) : 92;
        const minPad = 8;
        const maxLeft = Math.max(minPad, window.innerWidth - width - minPad);
        const left = Math.min(maxLeft, Math.max(minPad, (window.innerWidth - width) / 2));
        placePanel(panel, { left, top: baseTop });
    }

    function showSelectionPanel(pid) {
        const panel = $(pid);
        if (!panel) return;
        panel.classList.remove('hide');
        const key = panelPosKeys[pid];
        const saved = parsePanelPos(key);
        if (saved) {
            placePanel(panel, saved);
        } else {
            placePanelDefault(panel);
        }
    }

    function hideSelectionPanel(pid) {
        const panel = $(pid);
        if (!panel) return;
        panel.classList.add('hide');
    }

    function toggleSelectionPanel(pid) {
        const el = $(pid);
        if (!el) return;
        if (el.classList.contains('hide')) {
            showSelectionPanel(pid);
        } else {
            hideSelectionPanel(pid);
        }
    }

    function makePanelDraggable(panelId, handleId, storageKey) {
        const panel = $(panelId);
        const handle = $(handleId);
        if (!panel || !handle) return;
        let sx = 0, sy = 0, px = 0, py = 0, dragging = false;
        handle.onmousedown = (ev) => {
            if (ev.button !== 0) return;
            dragging = true;
            sx = ev.clientX;
            sy = ev.clientY;
            const rect = panel.getBoundingClientRect();
            px = rect.left;
            py = rect.top;
            ev.preventDefault();
            ev.stopPropagation();
        };
        document.addEventListener('mousemove', (ev) => {
            if (!dragging) return;
            const nx = px + (ev.clientX - sx);
            const ny = py + (ev.clientY - sy);
            panel.style.left = `${Math.round(nx)}px`;
            panel.style.top = `${Math.round(ny)}px`;
            panel.style.right = 'auto';
            panel.style.bottom = 'auto';
        });
        document.addEventListener('mouseup', () => {
            if (dragging && storageKey) {
                const rect = panel.getBoundingClientRect();
                api.local.set(storageKey, JSON.stringify({
                    left: Math.round(rect.left),
                    top: Math.round(rect.top)
                }));
            }
            dragging = false;
        });
    }

    // bind interface action elements
    ui.acct.help.onclick = (ev) => { ev.stopPropagation(); api.help.show() };
    // swarf: 'donate' menu item removed; skip binding (Kiri had a GridSpace patreon link)
    if (ui.acct.don8) ui.acct.don8.onclick = (ev) => { ev.stopPropagation(); api.modal.show('don8') };
    if (ui.acct.export) {
        ui.acct.export.onclick = (ev) => { ev.stopPropagation(); settingsOps.export_profile() };
        // swarf: the menu item's own title says what a .kmz is (menu.js); Kiri's "make a backup of your
        // device" must not write over it
    }
    // prevent modal input from propagating to parents
    ui.modalBox.onclick = (ev) => { ev.stopPropagation() };

    $('export-support-a').onclick = (ev) => { ev.stopPropagation(); api.modal.show('don8') };
    // swarf: mode menu removed — these buttons no longer exist in the DOM
    $('set-device').onclick = (ev) => { ev.stopPropagation(); api.show.devices() };
    $('set-tools').onclick = (ev) => { ev.stopPropagation(); api.show.tools() };
    $('set-prefs').onclick = (ev) => { ev.stopPropagation(); api.modal.show('prefs') };
    // swarf: Help menu — Search / Concordance / About
    const helpSearch = $('swarf-help-search');
    // help floats beside the work: the search card below opens it
    if (helpSearch) helpSearch.onclick = (ev) => { ev.stopPropagation(); document.body.click(); if (window.__swarfHelp) window.__swarfHelp.open(); };
    // the videos about swarf, one place for the link: the about card and help › swarf videos
    const VIDEOS = 'https://www.youtube.com/watch?v=PLagAIp6MCY&list=PLNPXIo7F2Cm0';
    const helpVid = $('swarf-videos');
    if (helpVid) helpVid.onclick = (ev) => { ev.stopPropagation(); window.open(VIDEOS, '_blank', 'noopener'); };
    const helpConc = $('swarf-concordance');
    if (helpConc) helpConc.onclick = (ev) => { ev.stopPropagation(); api.modal.show('swarf-concordance'); };
    const helpReset = $('swarf-reset-profile');
    if (helpReset) helpReset.onclick = (ev) => {
        ev.stopPropagation();
        // a reload mid-job would leave the machine running blind
        const R = window.__swarfRun;
        if (window.__swarfRunBusy === true || (R && R.state && R.state.machine && R.state.machine.state && R.state.machine.state.running)) {
            document.body.click();
            api.show.alert('A job is running in control. Let it finish, or stop it, then start over.', 8);
            return;
        }
        // asked in swarf's own card, not the browser's
        document.body.click();
        const pre = ["<div class='f-col a-center swarf-shape'><h3>Start swarf over?</h3>",
            "<p class='swarf-shape-why' style='color:inherit;max-width:340px'>Every setting, bit and part on this computer goes, and swarf reloads as new. A project saved as a .swarf file is kept: open it again after.</p></div>"];
        api.uc.confirm(undefined, { 'keep everything': false, 'start over': 'reset' }, undefined, { pre }).then(v => {
            if (v === 'reset' && window.__swarfResetProfile) window.__swarfResetProfile();
        });
    };
    // swarf: reparent #panel-left and #panel-right out of #mid so fixed positioning
    // actually pins to the viewport. Some ancestor in Kiri's flow has a containing block
    // that was trapping fixed descendants.
    (function(){
        const reparent = (id) => {
            const el = document.getElementById(id);
            if (el && el.parentNode !== document.body) document.body.appendChild(el);
        };
        reparent('panel-left');
        reparent('panel-right');
        // advanced's own panels (machine profile, stock, limits,
        // origin, expert) never sit over the right rail, see-through. They are a column of their own
        // beside toolpaths, below the notice line, scrolling if they run long.
        const left = document.getElementById('panel-left'), tp = document.getElementById('panel-right');
        if (!left || !tp) return;
        const dock = () => {
            const r = tp.getBoundingClientRect();
            if (!left.offsetParent || r.height < 4) return;
            const top = 136;
            const set = (k, v) => left.style.setProperty(k, v, 'important');
            set('top', top + 'px'); set('left', Math.round(r.right + 10) + 'px'); set('right', 'auto'); set('bottom', 'auto');
            set('width', '280px'); set('max-height', Math.max(160, innerHeight - top - 100) + 'px');
        };
        if (window.ResizeObserver) { new ResizeObserver(dock).observe(tp); new ResizeObserver(dock).observe(left); }
        window.addEventListener('resize', dock);
        new MutationObserver(() => setTimeout(dock, 0)).observe(document.body, { attributes: true, attributeFilter: ['class'] });
        setTimeout(dock, 0);
    })();

    // swarf: click-to-open menus (kill Kiri's hover-to-open, like a real app)
    (function(){
        const menus = document.querySelectorAll('#menubar .top-menu > span');
        const close = () => {
            menus.forEach(m => m.classList.remove('swarf-open'));
            document.body.classList.remove('swarf-menu-open');
        };
        menus.forEach(m => {
            if (!m.querySelector(':scope > .pop, :scope > .top-menu-drop')) return; // only menus with a dropdown
            m.addEventListener('click', (ev) => {
                ev.stopPropagation();
                const wasOpen = m.classList.contains('swarf-open');
                close();
                if (!wasOpen) {
                    m.classList.add('swarf-open');
                    document.body.classList.add('swarf-menu-open');
                }
            });
        });
        document.addEventListener('click', close);
        document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') close(); });
        // swarf: the menu bar and the mode row take Tab. Enter or
        // Space presses a step or opens a menu (its first item takes the focus); arrows walk the
        // open menu's items; Esc closes it. One focus ring per skin (swarf.css).
        const press = (el, ev) => { ev.preventDefault(); ev.stopPropagation(); el.click(); };
        const items = m => [...m.querySelectorAll('.top-menu-drop .content > div')].filter(d => d.offsetParent && !d.classList.contains('hide'));
        menus.forEach(m => {
            if (!m.querySelector(':scope > .top-menu-drop')) return;
            m.tabIndex = 0;
            m.setAttribute('role', 'button');
            m.setAttribute('aria-haspopup', 'menu');
            for (const d of m.querySelectorAll('.top-menu-drop .content > div')) { d.tabIndex = -1; d.setAttribute('role', 'menuitem'); }
            m.addEventListener('keydown', ev => {
                const list = items(m), at = list.indexOf(document.activeElement);
                if ((ev.key === 'Enter' || ev.key === ' ') && at >= 0) return press(list[at], ev);
                if (ev.key === 'Enter' || ev.key === ' ' || (ev.key === 'ArrowDown' && !m.classList.contains('swarf-open'))) {
                    press(m, ev);
                    setTimeout(() => { const f = items(m)[0]; if (f) f.focus(); }, 0);
                    return;
                }
                if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
                    ev.preventDefault();
                    const n = list[(at + (ev.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length];
                    if (n) n.focus();
                }
                if (ev.key === 'Escape') { close(); m.focus(); }
            });
        });
        const steps = () => document.querySelectorAll('#mode-tools > .swarf-step');
        const stepKeys = () => steps().forEach(s => {
            if (s.dataset.swarfTab) return;
            s.dataset.swarfTab = '1';
            s.tabIndex = 0;
            s.setAttribute('role', 'button');
            s.addEventListener('keydown', ev => { if ((ev.key === 'Enter' || ev.key === ' ') && !ev.repeat) press(s, ev); });
        });
        stepKeys();
        setTimeout(stepKeys, 1500);
    })();

    // swarf: one camera rule. The view frames all the parts with one
    // margin, and moves only when it has to: a part arrives off screen or onto an empty
    // bed, or a project loads. Deleting, duplicating beside, or redrawing in place leaves
    // the camera where the student put it; an emptied bed goes home.
    (function(){
        const FILL = 1.0;            // space.view.fit padding: the parts span about a third of the view
        const meshes = () => (api.widgets.all() || []).map(w => w.mesh).filter(Boolean);
        // the parts' box in the scene, bounds rebuilt first (a part made a moment ago)
        const boxOf = list => {
            const box = new THREE.Box3();
            for (const m of list) { try { m.geometry && m.geometry.computeBoundingBox(); } catch (e) {} box.expandByObject(m); }
            return box;
        };
        // every corner of the parts' box inside the window (lim of the half-width), in front of
        // the camera, and the camera not inside the box (a wall of orange)
        const inView = (list, lim = 0.9) => {
            const cam = space.internals && space.internals().camera;
            if (!cam) return false;
            cam.updateMatrixWorld();
            const box = boxOf(list);
            if (box.isEmpty()) return true;
            if (box.containsPoint(cam.position)) return false;
            const v = new THREE.Vector3();
            for (let i = 0; i < 8; i++) {
                v.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).project(cam);
                if (Math.abs(v.x) > lim || Math.abs(v.y) > lim || v.z > 1 || v.z < -1) return false;
            }
            return true;
        };
        // the camera under the bed (scene y is the bed's up): nobody looks at a part from there
        const below = list => {
            const cam = space.internals && space.internals().camera;
            const box = boxOf(list);
            return !!cam && !box.isEmpty() && cam.position.y < box.min.y;
        };
        // One fit at a time. space.view.fit tweens the zoom as a ratio of where the camera is when
        // it starts, so two fits a few ms apart (DRAW's done: widget.add at 60 ms and done at 120)
        // would multiply into each other and leave the camera inside the part. Calls in
        // a burst become one fit, made two frames later when the rebuilt meshes have their bounds;
        // a call during a tween waits for it to land. Once landed, the fit is checked: a corner off
        // screen, the camera in the parts' box or under the bed, and it fits again at once.
        let queued = false, busy = false, again = false, guard = 0;
        let only = null;     // this fit is for these meshes alone (a part too small to see), not all of them
        // simulate's board while it is on screen (view 4 = ANIMATE)
        const simBoard = () => {
            const st = window.__swarfSimStock;
            return st && st.parent && api.view.get && api.view.get() === 4 ? st : null;
        };
        // the window's clear part, in pixels: right of the panels, under the menus, over the bar
        const freeArea = () => {
            const W = innerWidth, H = innerHeight, a = { l: 0, r: W, t: 0, b: H };
            const rect = id => {
                const e = document.getElementById(id);
                if (!e) return null;
                const s = getComputedStyle(e);
                if (s.display === 'none' || s.visibility === 'hidden') return null;
                const b = e.getBoundingClientRect();
                return b.width < 20 || b.height < 16 ? null : b;
            };
            for (const id of ['panel-left', 'panel-right', 'swarf-right-rail']) {
                const b = rect(id);
                if (!b) continue;
                if (b.left < W / 2) a.l = Math.max(a.l, b.right); else a.r = Math.min(a.r, b.left);
            }
            for (const id of ['menubar', 'mode-tools']) { const b = rect(id); if (b && b.top < H / 2) a.t = Math.max(a.t, b.bottom); }
            const bar = rect('layer-animate');
            if (bar && bar.top > H / 2) a.b = Math.min(a.b, bar.top);
            return a.r - a.l > 200 && a.b - a.t > 150 ? a : { l: 0, r: W, t: 0, b: H };
        };
        // where the camera goes so all of this object's box sits in the clear part, seen from the
        // angle swarf starts with (45° down, from the front), and as large as fits. In the camera's
        // axes a corner lands at (x - sx) / ((D + z) tan) on screen, so for a distance D each corner
        // bounds the sideways shift sx; D is the nearest where every corner's bounds still meet.
        const freePlace = obj => {
            const { camera: cam, renderer } = space.internals();
            if (!cam || !cam.isPerspectiveCamera) return null;
            obj.updateMatrixWorld(true);
            const box = new THREE.Box3().setFromObject(obj);
            if (box.isEmpty()) return null;
            const left = 0, up = Math.PI / 4;
            const toCam = new THREE.Vector3(Math.sin(up) * Math.sin(left), Math.cos(up), Math.sin(up) * Math.cos(left));
            const R = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), toCam).normalize();
            const U = new THREE.Vector3().crossVectors(toCam, R);
            const C = box.getCenter(new THREE.Vector3()), pts = [];
            for (let i = 0; i < 8; i++) {
                const v = new THREE.Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).sub(C);
                pts.push({ x: v.dot(R), y: v.dot(U), z: v.dot(toCam) });
            }
            const c = renderer.domElement.getBoundingClientRect(), f = freeArea();
            const mx = (f.r - f.l) * 0.06, my = (f.b - f.t) * 0.06;
            const x0 = (f.l + mx - c.left) / c.width * 2 - 1, x1 = (f.r - mx - c.left) / c.width * 2 - 1;
            const y1 = 1 - (f.t + my - c.top) / c.height * 2, y0 = 1 - (f.b - my - c.top) / c.height * 2;
            const tanV = Math.tan(cam.fov * Math.PI / 360), tanH = tanV * c.width / c.height;
            const bounds = D => {
                let lo = -Infinity, hi = Infinity, ylo = -Infinity, yhi = Infinity;
                for (const p of pts) {
                    const w = D - p.z;      // how far in front of the camera
                    if (w <= 1) return null;
                    lo = Math.max(lo, p.x - x1 * w * tanH); hi = Math.min(hi, p.x - x0 * w * tanH);
                    ylo = Math.max(ylo, p.y - y1 * w * tanV); yhi = Math.min(yhi, p.y - y0 * w * tanV);
                }
                return lo <= hi && ylo <= yhi ? { sx: (lo + hi) / 2, sy: (ylo + yhi) / 2 } : null;
            };
            let D1 = box.getSize(new THREE.Vector3()).length() + 10, n = 0;
            while (!bounds(D1) && n++ < 40) D1 *= 1.5;
            let D0 = 1;
            for (let i = 0; i < 40; i++) { const m = (D0 + D1) / 2; if (bounds(m)) D1 = m; else D0 = m; }
            const s = bounds(D1);
            if (!s) return null;
            const T = C.clone().addScaledVector(R, s.sx).addScaledVector(U, s.sy);
            return { left, up, panX: T.x, panY: T.y, panZ: T.z, distance: D1 };
        };
        const fitNow = (then, tween) => {
            try { space.event.onResize(); } catch (e) {}
            try { api.platform.update_bounds(); } catch (e) {}
            const board = simBoard();
            if (board) {
                const place = space.view.place && freePlace(board);
                if (place) space.view.place(then, { ...place, tween: !!tween });
                else space.view.fit(then, { padding: FILL * 1.35, objects: [board], visibleOnly: false, tween: !!tween });
                return;
            }
            const all = only && only.length ? only : meshes();
            for (const m of all) { try { m.geometry && m.geometry.computeBoundingBox(); } catch (e) {} }
            if (!(space.view.fit && all.length)) { bed(); then && then(); return; }
            const opts = { padding: FILL, visibleOnly: true, objects: all };
            if (below(all)) opts.up = Math.PI / 4;       // looking up from under the bed: back over it
            if (!tween) opts.tween = false;
            space.view.fit(then, opts);
        };
        const settle = () => {
            // a tween lands near its place, its zoom being a ratio: simulate's board is put exactly
            if (simBoard()) { try { fitNow(null, false); } catch (e) {} return; }
            const all = only && only.length ? only : meshes();
            if (!all.length || (inView(all, 0.95) && !below(all))) return;
            try { fitNow(null, false); } catch (e) {}
        };
        const landed = () => {
            clearTimeout(guard);
            // a slow tween outlasted the guard (the page is busy starting simulate): its end is
            // only near the place, so simulate's board is put exactly now
            if (!busy) { if (simBoard()) settle(); return; }
            busy = false;
            if (again) { again = false; frame(); return; }
            settle();
        };
        // list: frame these meshes alone. No list (or a timer's or a frame's argument): all the parts.
        const frame = list => {
            only = Array.isArray(list) ? list : null;
            if (queued) return;
            queued = true;
            requestAnimationFrame(() => requestAnimationFrame(() => {
                queued = false;
                if (busy) { again = true; return; }
                busy = true;
                guard = setTimeout(landed, 900);   // a tween that never calls back
                try { fitNow(landed, true); } catch (e) { landed(); }
            }));
        };
        // an empty bed: the home angle, framing the whole bed
        const bed = () => {
            const plat = space.internals && space.internals().platform;
            space.view.home();
            if (plat && space.view.fit) setTimeout(() => { try { if (!meshes().length) space.view.fit(undefined, { padding: 0.75, objects: [plat] }); } catch (e) {} }, 380);
        };
        api.frame_bed = bed;
        // simulate frames the board it carves, not the part: the stock is wider and ran under the
        // toolpaths panel, the view on its corner;
        // it goes through frame, the one fit at a time, and frame puts the board in the
        // clear part of the window. Waits up to a minute: stale toolpaths are made again first.
        let simWait = 0;
        api.event.on('function.animate', () => {
            window.__swarfSimStock = null;
            let n = 0;
            clearInterval(simWait);
            simWait = setInterval(() => {
                if (!simBoard() && ++n < 1200) return;
                clearInterval(simWait);
                if (simBoard()) setTimeout(frame, 80);    // its place on the bed follows the mesh by a message
            }, 50);
        });
        // how much of the window these meshes span, the larger of across and up, 0 to 1
        const spanOf = list => {
            const cam = space.internals && space.internals().camera;
            if (!cam) return 1;
            cam.updateMatrixWorld();
            const box = boxOf(list);
            if (box.isEmpty()) return 1;
            let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
            const v = new THREE.Vector3();
            for (let i = 0; i < 8; i++) {
                v.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).project(cam);
                x0 = Math.min(x0, v.x); x1 = Math.max(x1, v.x); y0 = Math.min(y0, v.y); y1 = Math.max(y1, v.y);
            }
            return Math.max(x1 - x0, y1 - y0) / 2;
        };
        // a part left under a fifth of the view is framed, or it lands as a dot
        const SMALL = 0.2;
        let sized = 0;
        api.event.on('selection.scale', () => {
            clearTimeout(sized);
            sized = setTimeout(() => {
                if (!api.view.is_arrange()) return;
                const list = api.selection.widgets().map(w => w.mesh).filter(Boolean);
                if (list.length && spanOf(list) < SMALL) frame(list);
            }, 150);
        });
        // a duplicate beside its part leaves the camera alone (the rule above)
        const copied = new Set();
        api.event.on('widget.duplicate', w => { copied.add(w); setTimeout(() => copied.delete(w), 1000); });
        const always = () => { requestAnimationFrame(frame); setTimeout(frame, 250); };
        let wasEmpty = true;
        const added = payload => {
            const empty = wasEmpty;
            // a copy, an undo or a redraw, known only at this moment
            const notNew = window.__swarfCopying || window.__swarfRestoring || (api.doit.quiet && api.doit.quiet()) || document.body.classList.contains('swarf-draw-open') || document.body.classList.contains('swarf-tex-open');
            setTimeout(() => {
                const list = (Array.isArray(payload) ? payload : [payload]).map(w => w && w.mesh).filter(Boolean);
                wasEmpty = !meshes().length;
                if (empty || !inView(list.length ? list : meshes())) { frame(); return; }
                // arrived too small to see: an import, or a shape, not a copy, an undo or a redraw
                const given = (Array.isArray(payload) ? payload : [payload]).filter(Boolean);
                if (notNew || given.some(w => copied.has(w))) return;
                setTimeout(() => { if (api.view.is_arrange() && list.every(m => m.parent) && list.length && spanOf(list) < SMALL) frame(list); }, 200);    // after swarf-place has moved it
            }, 60);
        };
        api.event.on('widget.add', added);
        api.event.on('widget.delete', () => setTimeout(() => { if (!meshes().length) { wasEmpty = true; frame(); } }, 60));
        // a deleted part's toolpaths leave the bed with it (no ring left drawn beside
        // the next part until toolpaths is pressed again); the steps stay, the paths are made again
        api.event.on('widget.delete', w => { if (Array.isArray(w) && !w.length) return; if (api.view && !api.view.is_arrange()) api.view.set_arrange(); });
        api.event.on('widgets.loaded', () => { wasEmpty = !meshes().length; always(); });
        api.event.on('load.url', always);
        api.event.on('device.select', () => setTimeout(() => { if (!meshes().length) bed(); }, 300));
        api.frame = frame;
        // frame only if these parts are not all in view (the same rule, for code that moved parts)
        api.reveal = list => { if (!inView((list && list.length ? list : api.widgets.all()).map(w => w.mesh).filter(Boolean))) frame(); };

        // swarf: force-select newly-added widgets after a short delay so
        // drag-to-move works on first import. platform.add calls platform.select
        // but the initial select is sometimes swallowed if the view hasn't
        // settled into ARRANGE yet. Re-running select later closes that window.
        const selectNew = (payload) => {
            const widgets = Array.isArray(payload) ? payload : (payload ? [payload] : []);
            setTimeout(() => {
                try {
                    if (!api.view.is_arrange?.()) return;
                    const ws = widgets.length ? widgets : api.widgets.all();
                    if (!ws.length) return;
                    // if nothing is already selected, select the first one.
                    if (api.selection.count() === 0) api.platform.select(ws[0], false);
                } catch (e) {}
            }, 300);
        };
        api.event.on('widget.add', selectNew);
        api.event.on('load.url', selectNew);
    })();

    // swarf: lower-left renato.design watermark
    (function(){
        if (document.getElementById('swarf-watermark')) return;
        const wm = document.createElement('a');
        wm.id = 'swarf-watermark';
        wm.href = 'https://renato.design';
        wm.target = '_blank';
        wm.rel = 'noopener';
        wm.textContent = 'renato.design';
        document.body.appendChild(wm);
    })();

    // swarf: Expert toggle — flips body.swarf-expert, persists in localStorage
    (function(){
        const key = 'swarf-expert';
        const apply = (on) => {
            document.body.classList.toggle('swarf-expert', !!on);
            const item = document.getElementById('swarf-expert-toggle');
            if (item) item.classList.toggle('selected', !!on);
        };
        let was = null; try { was = localStorage.getItem(key); } catch (e) { /* storage blocked */ }
        apply(was === '1');
        const tog = $('swarf-expert-toggle');
        if (tog) tog.onclick = (ev) => {
            ev.stopPropagation();
            const next = document.body.classList.contains('swarf-expert') ? 0 : 1;
            try { localStorage.setItem(key, String(next)); } catch (e) { /* storage blocked */ }
            apply(next);
        };
    })();
    // swarf: Concerns drawer — bottom-bar count badge,
    // click opens a list of rule-based warnings. Starter ruleset: stepover too wide
    // on finishing, plunge rate same as feed rate, depth-of-cut > 1× tool diameter.
    // Op records name these fields `rate` and `down` (see cl-ops.js createPopOp) —
    // reading `feed`/`depth` here made rules 2 and 3 unfireable.
    // More rules land during the coaching pass.
    (function(){
        if (document.getElementById('swarf-concerns')) return;
        const wrap = document.createElement('div');
        wrap.id = 'swarf-concerns';
        wrap.innerHTML = `
            <div id="swarf-concerns-tab" title="what could go wrong with this setup: click to open">
                <span>concerns</span>
                <span id="swarf-concerns-count">0</span>
            </div>
            <div id="swarf-concerns-body"></div>
        `;
        document.body.appendChild(wrap);
        const tab = wrap.querySelector('#swarf-concerns-tab');
        const body = wrap.querySelector('#swarf-concerns-body');
        const count = wrap.querySelector('#swarf-concerns-count');
        // a disclosure button for a keyboard and a screen reader: its count and
        // whether it is open are said; Enter or Space opens it like a click
        tab.setAttribute('role', 'button');
        tab.setAttribute('tabindex', '0');
        tab.setAttribute('aria-controls', 'swarf-concerns-body');
        const expanded = () => {
            const n = count.textContent.trim();
            tab.setAttribute('aria-expanded', wrap.classList.contains('open') ? 'true' : 'false');
            tab.setAttribute('aria-label', `concerns: ${n === '0' ? 'none' : n}`);
        };
        // open on a short screen: the concerns take the size strip's place instead of
        // covering half of it, and closing gives focus back to where it was
        let was = false, back = null;
        const placed = () => {
            const on = wrap.classList.contains('open');
            if (on === was) return;
            was = on;
            if (on) back = document.activeElement !== document.body && !wrap.contains(document.activeElement) ? document.activeElement : back;
            document.body.classList.toggle('swarf-concerns-up', on);
            if (!on && back && back.isConnected && (wrap.contains(document.activeElement) || document.activeElement === document.body)) {
                try { back.focus({ preventScroll: true }); } catch (e) { /* gone */ }
            }
            if (!on) back = null;   // never handed to a later opening
        };
        new MutationObserver(placed).observe(wrap, { attributes: true, attributeFilter: ['class'] });
        // Escape closes the concerns and nothing else: Kiri's own Escape runs on keyup (blur, deselect),
        // so that keyup is swallowed, and the part stays picked
        let eatEsc = false;
        wrap.addEventListener('keydown', e => { if (e.key === 'Escape' && wrap.classList.contains('open')) { e.stopPropagation(); eatEsc = true; wrap.classList.remove('open'); } });
        window.addEventListener('keyup', e => { if (eatEsc && e.key === 'Escape') { eatEsc = false; e.stopImmediatePropagation(); e.preventDefault(); } }, true);
        // a keyup that never came (the window lost focus first) must not eat a later Escape
        window.addEventListener('blur', () => { eatEsc = false; });
        window.addEventListener('keydown', e => { if (e.key !== 'Escape') eatEsc = false; }, true);
        new MutationObserver(expanded).observe(wrap, { attributes: true, attributeFilter: ['class'] });
        new MutationObserver(expanded).observe(count, { childList: true, characterData: true, subtree: true });
        expanded();
        tab.addEventListener('click', (e) => {
            e.stopPropagation();
            wrap.classList.toggle('open');
        });
        tab.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault(); e.stopPropagation();
            wrap.classList.toggle('open');
        });
        document.addEventListener('click', (e) => {
            // help beside the list is part of reading it
            if (!wrap.contains(e.target) && !(e.target.closest && e.target.closest('#swarf-help-float'))) wrap.classList.remove('open');
        });
        // the fix is here too, and the panel closes off what it points at
        body.addEventListener('click', e => {
            if (e.target.closest('.swarf-concerns-x')) { wrap.classList.remove('open'); return; }
            const btn = e.target.closest('.swarf-concern-fix');
            if (btn) {
                const w = lastConcerns[+btn.dataset.i], F = w && FIXES[w.fix];
                if (!F) return;
                wrap.classList.remove('open');
                let said = null;
                try { said = F.run(w.arg || [], w); } catch (err) { console.warn('swarf concern fix', err); }
                try { api.show.alert(said || 'nothing changed: the concern says where to fix it', 6); } catch (err) { /* no alerts yet */ }
                evaluate();
            }
        });
        // one press, only where one press is always right: each concern names its fix by
        // id and says what it acts on (arg: parts, steps). Every fix is one step of undo; the rest of
        // the concerns keep pointing at where to fix them, since they need a value the student chooses
        const partsOf = ids => api.widgets.all().filter(w => ids.includes(w.id));
        const nameOf = w => (w.meta && w.meta.file || 'a part').replace(/\.[^.]+$/, '');
        const tabsFix = (ids, holes) => {
            const ws = partsOf(ids), r = window.__swarfAutoTabs && window.__swarfAutoTabs.fix(ws, holes);
            if (!r) return 'tabs go on in cam, on a flat board';
            const who = ws.length === 1 ? nameOf(ws[0]) : `${ws.length} parts`;
            if (!r.placed) return `no tab fit on ${who}: place them by hand with tabs › +`;
            if (holes && !r.held) return `${r.placed} tabs placed on ${who}, none fit inside: place one by hand with tabs › +`;
            return `${r.placed} tab${r.placed === 1 ? '' : 's'} placed on ${who}${holes ? `, ${r.held} holding inside pieces` : ''}. Undo takes them back`;
        };
        const FIXES = {
            tabs: { verb: 'auto tabs', title: 'place a starting set of tabs on this part', run: ids => tabsFix(ids, false) },
            holes: { verb: 'hold inside pieces', title: 'tabs in its holes too, so cut-out pieces stay put', run: ids => tabsFix(ids, true) },
            // a step that cuts nothing as set: turned off, the file is the same
            leave: { verb: 'leave it out', title: 'turn this step off: as set, it cuts nothing', run: ops => {
                const proc = api.conf.get().process || {};
                const on = ops.filter(o => o && !o.disabled && (proc.ops || []).includes(o));
                if (!on.length) return null;
                const put = off => { for (const o of on) o.disabled = off; api.conf.save(); api.event.emit('cam.op.render'); };
                put(true);
                const what = on.length === 1 ? `the ${on[0].type} step` : `${on.length} steps`;
                api.doit.push(() => put(false), () => put(true), { undo: `${what}: back in`, redo: `${what}: left out` });
                return `${what} left out: it cut nothing. Undo puts it back`;
            } },
            // rapids under the machine's floor: back to swarf's own clearance (swarf-sky.js), never lower
            zclear: { verb: 'raise them', title: "back to swarf's clearance for this machine", run: ([to]) => {
                const proc = api.conf.get().process, was = proc.camZClearance;
                if (!(to > was)) return null;
                const put = v => { proc.camZClearance = v; try { api.conf.update_fields(); } catch (e) { /* no fields */ } api.conf.save(); api.event.emit('cam.op.render'); };
                put(to);
                api.doit.push(() => put(was), () => put(to), { undo: 'z clearance: undone', redo: 'z clearance: back' });
                const say = window.SwarfLength ? window.SwarfLength.say(to) : `${to} mm`;
                return `rapids now ${say} above the board (limits › z clearance). Undo puts it back`;
            } },
            // the least slide back onto the bed, offered only where it lands clear of the other parts
            bed: { verb: 'move onto the bed', title: 'slide it the shortest way back onto the bed', run: ([id]) => {
                const w = partsOf([id])[0];
                if (!w) return null;
                if (!api.view.is_arrange()) api.view.set_arrange();
                // worked out again now (a turn after the list was drawn makes the old slide wrong)
                evaluate();
                const now = lastConcerns.find(c => c.fix === 'bed' && c.arg && c.arg[0] === id);
                if (!now) return `${nameOf(w)}: no clear spot on the bed from here; drag it on`;
                const [, dx, dy] = now.arg;
                const mv = (x, y) => { if (!api.view.is_arrange()) api.view.set_arrange(); w.move(x, y, 0); try { api.platform.update_bounds(); api.space.auto_save(); } catch (e) { /* no bounds */ } space.update(); evaluate(); };
                mv(dx, dy);
                api.doit.push(() => mv(-dx, -dy), () => mv(dx, dy), { undo: `${nameOf(w)}: back where it was`, redo: `${nameOf(w)}: on the bed` });
                return `${nameOf(w)} moved onto the bed. Undo puts it back`;
            } },
            // a shaped edge needs a contour step: one goes in before the first outline (that cuts the part free)
            contour: { verb: 'add contour', title: 'add a contour step that shapes the edge', run: () => {
                const proc = camEnv.current && camEnv.current.process;
                if (!proc || !camEnv.isCamMode || !camEnv.popOp || !camEnv.popOp.contour) return null;
                if ((proc.ops || []).some(o => o && o.type === 'contour' && !o.disabled)) return null;
                const rec = camEnv.popOp.contour.new();
                rec.axis = 'X';
                const put = () => {
                    if (camEnv.current.process.ops.includes(rec)) return;
                    // one undo step, this fix's own (it also knows the step's place before the outline)
                    api.doit.quietly(() => camOpAdd(rec));
                    // read again: a save can hand the process a new list
                    const ops = camEnv.current.process.ops;
                    const at = ops.findIndex(o => o && o.type === 'outline'), was = ops.indexOf(rec);
                    if (at >= 0 && at < was) { ops.splice(was, 1); ops.splice(at, 0, rec); api.conf.save(); camOpRender(); }
                };
                const take = () => {
                    const ops = camEnv.current.process.ops, at = ops.indexOf(rec);
                    if (at < 0) return;
                    ops.splice(at, 1);
                    api.conf.save();
                    camOpRender();
                };
                put();
                api.doit.push(take, put, { undo: 'the contour step: taken out', redo: 'the contour step: back in' });
                return `a contour step was added${camEnv.current.process.ops.some(o => o && o.type === 'outline') ? ' before the outline' : ''}: it shapes the edge. Undo takes it out`;
            } },
        };
        // the pill docks under the right rail, never inside its panels: its top
        // follows the rail's bottom as panels open, close and scroll; with no rail it keeps its corner.
        // Where that would put it on the size card (a wide card in a narrow window) it goes up to the
        // menu bar's free end instead (.up, swarf.css)
        let sizeSeen = false;
        const dock = () => {
            const rail = document.getElementById('swarf-right-rail');
            const r = rail && rail.offsetParent !== null ? rail.getBoundingClientRect() : null;
            // its list is open up there (a short window hides the size card meanwhile): it stays put
            if (wrap.classList.contains('open') && wrap.classList.contains('up')) return;
            wrap.classList.remove('up');
            if (r && r.height > 4) { wrap.style.top = Math.round(r.bottom + 8) + 'px'; wrap.style.bottom = 'auto'; }
            else { wrap.style.top = ''; wrap.style.bottom = ''; }
            const size = document.getElementById('swarf-size');
            if (!size) return;
            if (!sizeSeen && window.ResizeObserver) { sizeSeen = true; new ResizeObserver(dock).observe(size); }
            if (!size.classList.contains('on')) return;
            const c = size.getBoundingClientRect(), t = tab.getBoundingClientRect();
            if (t.left < c.right && c.left < t.right && t.top < c.bottom && c.top < t.bottom) wrap.classList.add('up');
        };
        const rail = document.getElementById('swarf-right-rail');
        if (rail && window.ResizeObserver) new ResizeObserver(dock).observe(rail);
        window.addEventListener('resize', dock);
        new MutationObserver(dock).observe(document.body, { attributes: true, attributeFilter: ['class'] });
        setTimeout(dock, 0);
        // a rail cut at the window's foot says there is more below it (at 720
        // the auto tabs panel runs past the fold).
        // advanced's panel column and the tex card scroll too, and say so the same way.
        const watched = new WeakSet();
        const moreBelow = box => {
            if (!box || watched.has(box)) return;
            watched.add(box);
            let rq = 0;
            const more = () => { rq = 0; box.classList.toggle('swarf-more', box.scrollHeight - box.clientHeight - box.scrollTop > 6); };
            const soon = () => { if (!rq) rq = requestAnimationFrame(more); };
            box.addEventListener('scroll', soon, { passive: true });
            window.addEventListener('resize', soon);
            if (window.ResizeObserver) new ResizeObserver(soon).observe(box);
            new MutationObserver(soon).observe(box, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'open'] });
            setTimeout(soon, 0);
        };
        moreBelow(rail);
        moreBelow(document.getElementById('panel-left'));
        // the tex card is built when tex opens
        new MutationObserver(() => moreBelow(document.getElementById('tx-card'))).observe(document.body, { attributes: true, attributeFilter: ['class'] });

        // a part's mesh box, measured again only when its vertices change (a drag only moves track.pos)
        const boxes = new WeakMap();
        const geoBox = w => {
            const g = w.mesh.geometry, at = g.attributes.position, had = boxes.get(g);
            if (had && had.at === at && had.version === at.version) return had.box;
            g.computeBoundingBox();
            const box = g.boundingBox.clone();
            boxes.set(g, { at, version: at.version, box });
            return box;
        };

        // rule engine: pull current settings + ops, evaluate each rule, render warnings
        const tabsOpened = new Set();
        function evaluate() {
            const warnings = [];
            // a concern's numbers follow mm | in too
            const inch = !!window.SwarfLength && window.SwarfLength.unit() === 'in';
            // in inches a sentence says the nearest 16th, as a tape measure reads
            const len = (v, dp = 1) => inch ? window.SwarfLength.prose(v, 'in') : `${(+v).toFixed(dp)} mm`;
            const pair = (a, b) => inch ? `${+(a / 25.4).toFixed(1)} × ${+(b / 25.4).toFixed(1)} in` : `${a.toFixed(0)} × ${b.toFixed(0)} mm`;
            const rate = v => inch ? `${+(v / 25.4).toFixed(1)} in/min` : `${v} mm/min`;
            try {
                const settings = api.conf.get();
                const proc = settings.process || {};
                const ops = (proc.ops || proc.ops2 || []).filter(Boolean);
                const tools = settings.tools || [];
                for (const op of ops) {
                    if (op.disabled) continue;   // left out: it is not in the file
                    // op.tool holds a tool id; the library stores imperial
                    // tools in inches, and every op field here is mm.
                    const tool = tools.find(t => t.id == op.tool);
                    if (!tool && op.tool != null && op.tool !== '' && tools.length) warnings.push({
                        title: `the ${op.type} step's bit is missing`,
                        body: 'its bit is no longer in the bit library, so the file would cut with another bit.',
                        hint: 'pick a bit for this step' });
                    const td = tool
                        ? (tool.flute_diam || 0) * (tool.metric ? 1 : 25.4)
                        : 3.175;
                    // rule 1 — stepover > 50% on a finishing pass
                    if ((op.type === 'contour' || op.type === 'finish') && op.step != null) {
                        if (op.step > 0.5) {
                            warnings.push({
                                title: `wide stepover on ${op.type}`,
                                body: `${(op.step*100).toFixed(0)}% of tool diameter on a finishing pass leaves a coarser surface than typical (5–15%).`,
                                hint: 'finer stepover = smoother finish + slower run'
                            });
                        }
                    }
                    // rule 2 — plunge faster than the 30–40% of feed the palette holds
                    if (op.rate && op.plunge && op.plunge > op.rate * 0.5) {
                        warnings.push({
                            title: `plunge rate near feed rate`,
                            body: `plunging at ${rate(op.plunge)} vs feed ${rate(op.rate)}: swarf's presets plunge at 30–40% of feed.`,
                            hint: 'too fast a plunge snaps end-mills'
                        });
                    }
                    // swarf: values that make a dangerous cut (each one said)
                    if (op.down != null && ['rough', 'outline', 'pocket', 'contour', 'texture', 'pierce', 'inlay', 'vcarve', 'engrave'].includes(op.type) && !(op.down > 0)) {
                        warnings.push({
                            title: `${op.type} step-down is ${op.down}`,
                            body: 'a step-down of zero or less cuts the whole depth in one pass, or nothing at all.',
                            hint: 'about half the bit\'s width or less, for example 3 mm for a 1/4 in bit' });
                    }
                    if (op.ov_botz != null && op.ov_botz !== 0 && proc.camStockZ !== undefined) {
                        const thick = Math.max(0, ...api.widgets.all().filter(w => !w.track.synth).map(w => (w.track.box || {}).d || 0));
                        if (op.ov_botz < -2 || (thick && op.ov_botz > thick)) warnings.push({
                            title: `${op.type} bottom is ${len(op.ov_botz)}`,
                            body: op.ov_botz < -2 ? `that is ${len(-op.ov_botz)} below the bottom of the board: into the spoilboard or the table.` : 'that is above the top of the board: the step cuts nothing.',
                            hint: 'leave the override at 0 to cut to the part\'s own bottom',
                            ...(op.ov_botz < -2 ? {} : { fix: 'leave', arg: [op] }) });
                    }
                    // rule 3: step-down past half the tool diameter, the palette's start, or past the
                    // depth the speed control's ceiling allows for this bit's cutter when that is deeper
                    const mat0 = window.__swarfMaterial;
                    const cutter = tool && tool.swarf && tool.swarf.cutter === 'carbide' ? 'carbide' : 'hss';
                    const topRec = mat0 && mat0.top && mat0.top[cutter];
                    const deepest = Math.max(0.5, topRec && topRec.down > 0 ? topRec.down : 0);
                    if (op.down && td && op.down > td * deepest + 0.01) {
                        warnings.push({
                            title: `step-down over ${deepest > 0.5 ? 'what the bit takes' : 'half the tool diameter'}`,
                            body: `a ${len(op.down, 2)} step-down on a ${len(td, 2)} bit: swarf's presets stay under ${len(td * deepest, 2)}.`,
                            hint: 'split into shallower passes for safer cutting'
                        });
                    }
                    // a feed far outside what this bit takes in this material, from swarf's own speed
                    // range (safest to fastest), judged as chip a tooth when the step names its rpm:
                    // too fast breaks the bit, too slow rubs and burns
                    const atS = window.__swarfAtSpeed, limOf = window.__swarfLimits;
                    if (mat0 && atS && limOf && tool && td > 0 && op.feed > 0 && op.type !== 'drill') {
                        const lim = limOf(api.conf.get()), lo = atS(mat0, td, lim, tool, 0), hi = atS(mat0, td, lim, tool, 99);
                        const chip = (f, n) => n > 0 ? f / n : f;
                        const mine = chip(op.feed, op.spindle), slow = lo && chip(lo.feed, op.spindle > 0 ? lo.spindle : 0), fast = hi && chip(hi.feed, op.spindle > 0 ? hi.spindle : 0);
                        const unit = v => `${Math.round(v)} mm/min`;
                        if (fast > 0 && mine > fast * 1.6) warnings.push({
                            title: `${op.type} feed is fast for this bit`,
                            body: `${unit(op.feed)} on ${tool.name || 'this bit'} in ${mat0.name || 'this material'}: swarf's fastest is about ${unit(hi.feed)}${op.spindle > 0 ? ` at ${hi.spindle} rpm` : ''}. The bit can break.`,
                            hint: 'use the speed row, or type a slower feed' });
                        else if (slow > 0 && mine < slow * 0.4) warnings.push({
                            title: `${op.type} feed is slow for this bit`,
                            body: `${unit(op.feed)} on ${tool.name || 'this bit'} in ${mat0.name || 'this material'}: swarf starts at about ${unit(lo.feed)}. Too slow rubs and burns.`,
                            hint: 'use the speed row, or type a faster feed' });
                    }
                    // deeper a pass than the flutes reach: the shank rubs and the bit breaks (any machine)
                    const fluteLen = tool && tool.flute_len > 0 ? tool.flute_len * (tool.metric ? 1 : 25.4) : 0;
                    if (op.down && fluteLen && op.down > fluteLen + 0.01) {
                        warnings.push({
                            title: `step-down deeper than the flutes`,
                            body: `a ${len(op.down, 2)} step-down on ${tool.name || 'a bit'} whose flutes reach ${len(fluteLen, 2)}: the shank rubs and the bit can break.`,
                            hint: `a step-down under ${len(fluteLen, 2)}, better under half the bit's width`
                        });
                    }
                    // rule 4 — cutting speed past the material's HSS figure: the
                    // machine's spindle floor (ShopBot 9000) or a hand-typed rpm
                    // not on the ShopBot: its router turns 10,000 rpm at its slowest and takes
                    // carbide bits, so this would fire on every default setup
                    // the allowance is the ceiling's cutting speed for the bit's cutter when the material has one
                    const mat = window.__swarfMaterial;
                    const vcTop = topRec && topRec.vc > 0 ? topRec.vc : 0;
                    const vcMax = mat && mat.cut && mat.cut.vc;
                    const allow = vcMax ? Math.max(vcMax * 1.5, vcTop) : 0;
                    const router = /shopbot/i.test((settings.device && settings.device.deviceName) || '');
                    if (allow && op.spindle && td && !router) {
                        const vc = Math.PI * td * op.spindle / 1000;
                        if (vc > allow + 1) {
                            const carb = cutter === 'carbide';
                            warnings.push({
                                title: `spindle too fast for a ${carb ? 'carbide' : 'steel'} bit in ${mat.name}`,
                                body: `${vc.toFixed(0)} m/min cutting speed at ${op.spindle} rpm on a ${len(td, 2)} tool — a ${carb ? 'carbide' : 'high-speed steel (HSS)'} bit in ${mat.name} takes up to about ${Math.round(allow)}.`,
                                hint: carb ? 'a smaller tool, or a slower spindle' : 'carbide, a smaller tool, or a slower spindle'
                            });
                        }
                    }
                    // a mill spindle loses power as it slows: under about 800 rpm in metal it can stall
                    if (mat && mat.metal && op.spindle > 0 && op.spindle < 800 && !router) {
                        warnings.push({
                            title: `spindle slow for ${mat.name}: ${op.spindle} rpm`,
                            body: `under about 800 rpm the spindle has little power left and can stall in the cut.`,
                            hint: 'a smaller bit (it turns faster), a lighter cut, and listen on the first pass'
                        });
                    }
                }
                // rapids skim the board: z clearance is how far above its top they travel. The ShopBot
                // gets 5 mm (swarf-sky.js); under 3 mm there (screws, clamps, a board not flat over a
                // sheet) or 0.5 mm on the MR-1's plate, it is a concern (never on 1 mm)
                const zc = proc.camZClearance;
                const sb = /shopbot/i.test((settings.device && settings.device.deviceName) || '');
                const zsay = v => window.SwarfLength ? window.SwarfLength.say(v) : `${(+v).toFixed(1)} mm`;
                if (zc != null && zc < (sb ? 3 : 0.5)) warnings.push({
                    title: `rapids only ${zsay(zc)} above the board`,
                    body: zc <= 0 ? 'with z clearance at or under 0, every rapid move runs at or into the board at full speed.' : 'moves between cuts barely clear the board and catch on a screw, a clamp or a high spot.',
                    hint: `limits › z clearance: ${sb ? '5 mm (0.2 in)' : 'at least 1 mm'}`,
                    fix: 'zclear', arg: [sb ? 5.08 : 1] });
            } catch (e) { /* swallow until ops shape is finalised */ }
            // the bed is a limit on both machines: a part bigger than the bed,
            // or hanging off it, is a concern in cam, not only a blocked file in control
            try {
                const dev = api.conf.get().device || {}, bw = dev.bedWidth, bd = dev.bedDepth;
                const mach = (dev.deviceName || 'machine').replace(/\./g, ' ').replace(/^(\w+) Basic$/, '$1');
                const soft = /shopbot/i.test(dev.deviceName || '');
                for (const w of api.widgets.all()) {
                    const b = geoBox(w), p = w.track.pos, name = api.platform.part_name(w);
                    const sx = b.max.x - b.min.x, sy = b.max.y - b.min.y, sz = b.max.z - b.min.z;
                    // block: toolpaths and export refuse while it stands (function.js, export.js)
                    if (bw && bd && (sx > bw + 0.5 || sy > bd + 0.5)) warnings.push({
                        title: `${name} is bigger than the ${mach}'s bed`,
                        body: `${pair(sx, sy)}; the bed is ${pair(bw, bd)}. The machine cannot cut it as it is.`,
                        hint: sy <= bw + 0.5 && sx <= bd + 0.5 ? 'turn it a quarter turn: it fits that way' : 'make it smaller, or choose the other machine (setup › machine)',
                        block: !w.meta.disabled });
                    else if (bw && bd && (p.x + b.min.x < -bw / 2 - 0.5 || p.x + b.max.x > bw / 2 + 0.5 || p.y + b.min.y < -bd / 2 - 0.5 || p.y + b.max.y > bd / 2 + 0.5)) {
                        // the least slide that puts it on the bed; offered only for a part on its own that
                        // lands clear of every other part (a slide onto another part is not always right)
                        const into = (lo, hi, half) => lo < -half ? -half - lo : hi > half ? half - hi : 0;
                        const dx = into(p.x + b.min.x, p.x + b.max.x, bw / 2), dy = into(p.y + b.min.y, p.y + b.max.y, bd / 2);
                        const box = w => { const q = geoBox(w), s = w.track.pos; return [s.x + q.min.x, s.y + q.min.y, s.x + q.max.x, s.y + q.max.y]; };
                        const to = [p.x + b.min.x + dx, p.y + b.min.y + dy, p.x + b.max.x + dx, p.y + b.max.y + dy];
                        const clear = (w.group || [w]).length <= 1 && !api.widgets.all().some(o => o !== w && !o.track.synth && (([x0, y0, x1, y1]) => x0 < to[2] - 0.01 && x1 > to[0] + 0.01 && y0 < to[3] - 0.01 && y1 > to[1] + 0.01)(box(o)));
                        warnings.push({
                            title: `${name} hangs off the bed`,
                            body: `part of it sits outside the ${mach}'s ${pair(bw, bd)} bed.`,
                            hint: 'drag it back onto the bed',
                            ...(clear ? { fix: 'bed', arg: [w.id, dx, dy] } : {}) });
                    }
                    // the shop's ShopBot rule (KCAD guidelines): boards from 1/4 to 2 1/2 in; thinner goes to the laser
                    if (soft && (sz < 6.35 - 0.05 || sz > 63.5 + 0.05)) warnings.push({
                        title: `${name} is ${len(sz)} thick`,
                        body: sz < 6.35 ? 'the ShopBot takes boards from 1/4 in (6.35 mm) up. Thinner sheet goes to the laser.' : 'the ShopBot takes boards up to 2 1/2 in (63.5 mm) thick.',
                        hint: sz < 6.35 ? 'use the laser for thin sheet' : 'ask the technician about thicker stock' });
                }
            } catch (e) { /* no device yet */ }
            // the board size under material: the parts,
            // centred in it, must fit across, back to front, and in its thickness
            try {
                const proc = api.conf.get().process, bo = api.conf.get().bounds;
                const parts = api.widgets.all().filter(w => !w.meta.disabled);
                if (proc.swarfBoardOn && proc.swarfBoardX > 0 && proc.swarfBoardY > 0 && proc.swarfBoardZ > 0 && parts.length && bo && !bo.isEmpty()) {
                    const bx = proc.swarfBoardX, by = proc.swarfBoardY, bz = proc.swarfBoardZ;
                    const sx = bo.max.x - bo.min.x, sy = bo.max.y - bo.min.y;
                    if (sx > bx + 0.05 || sy > by + 0.05) warnings.push({
                        title: parts.length > 1 ? 'the parts do not fit the board' : `${api.platform.part_name(parts[0])} does not fit the board`,
                        body: `${pair(sx, sy)} of parts; the board is ${pair(bx, by)}.`,
                        hint: 'make the board size bigger, or the parts smaller or closer' });
                    for (const w of parts) {
                        const b = w.getBoundingBox(), sz = b.max.z - b.min.z;
                        if (sz > bz + 0.05) warnings.push({
                            title: `${api.platform.part_name(w)} is thicker than the board`,
                            body: `${len(sz)} thick; the board is ${len(bz)}.`,
                            hint: 'set the board thickness, or make the part thinner' });
                    }
                }
            } catch (e) { /* no board */ }
            // cut free with nothing holding it (anything that could fly off the
            // machine: a cut that goes all the way through without tabs is flagged):
            // an outline cut through the board leaves the part, and every piece inside a hole it
            // cuts, loose on the last pass, where the spinning bit can throw it
            try {
                const proc = api.conf.get().process || {};
                const outl = (proc.ops || []).filter(o => o && (o.type === 'outline' || o.type === 'rough') && !o.disabled);
                const through = !(proc.camZBottom > 0) && !proc.camStockIndexed;
                const audit = window.__swarfAutoTabs && window.__swarfAutoTabs.audit;
                if (outl.length && through && audit) {
                    // a rough down to the part's bottom frees it as an outline does (a rough-only circle).
                    // Inside a hole a rough clears the whole piece to chips: only an outline cuts it loose,
                    // and only when no rough before it has cleared the hole already
                    const outer = outl.some(o => !o.inside);
                    const cutsHoles = o => o.type === 'outline' && !o.omitthru && !o.omitvoid;
                    const firstCut = outl.findIndex(cutsHoles);
                    const holes = firstCut >= 0 && !outl.slice(0, firstCut).some(o => o.type === 'rough' && !o.omitthru);
                    for (const w of api.widgets.all()) {
                        if (w.track.synth) continue;
                        const name = api.platform.part_name(w);
                        const a = audit(w);
                        // the first time a part is cut free with no tabs, the tabs drawer opens on its
                        // auto tabs button: the hint names it, so it should be in sight
                        if (outer && a.outerTabs === 0 && !tabsOpened.has(w.id)) {
                            tabsOpened.add(w.id);
                            setTimeout(() => { const hd = document.querySelector('#cam-tabs .set-header'), row = document.querySelector('#cam-tabs .swarf-autotabs-row'); if (hd && row && row.classList.contains('hide')) hd.click(); }, 0);
                        }
                        if (outer && a.outerTabs === 0) warnings.push({
                            title: `${name} is cut free with no tabs`,
                            body: `the ${outl.some(o => o.type === 'outline') ? 'outline' : 'rough'} cuts all the way around it: on the last pass it comes loose and the bit can throw it.`,
                            hint: 'tabs › auto tabs holds it, or screw it down clear of the bit',
                            fix: 'tabs', arg: [w.id] });
                        const loose = holes ? a.loose.filter(h => h.tabs === 0) : [];
                        if (loose.length) {
                            const big = Math.max(...loose.map(h => h.across));
                            const say = inch ? len(big) : window.SwarfLength ? window.SwarfLength.say(big) : `${big} mm`;
                            warnings.push({
                                title: `${loose.length} loose piece${loose.length === 1 ? '' : 's'} inside ${name}`,
                                body: `${loose.length === 1 ? 'a hole leaves' : `${loose.length} holes leave`} a piece cut free (${loose.length === 1 ? '' : 'the widest '}${say} across) with no tab. It can fly when it comes loose.`,
                                hint: 'tabs › auto tabs with "hold inside pieces" on, or a pocket that clears the hole instead',
                                fix: 'holes', arg: [w.id] });
                        }
                    }
                }
            } catch (e) { /* tabs not ready yet */ }
            // a chamfer or round top edge (shape card, draw) is cut only by a contour step:
            // outline and rough cut straight down, so with no contour the edge stays square
            try {
                const ops = (api.conf.get().process.ops || []).filter(o => o && !o.disabled);
                if (!ops.some(o => o.type === 'contour')) for (const w of api.widgets.all()) {
                    const e = w.meta && w.meta.edge;
                    if (w.track.synth || w.meta.disabled || !e || e.kind === 'straight') continue;
                    warnings.push({
                        title: `${api.platform.part_name(w)} has a ${e.kind} edge and no contour step: it stays square`,
                        body: 'outline and rough cut straight down. Only a contour step shapes the edge.',
                        hint: 'add a step › contour',
                        fix: 'contour', arg: [w.id] });
                }
            } catch (e) { /* no process yet */ }
            // an outline only goes where its bit fits: a smaller hole is left out of the file
            try {
                const proc = api.conf.get().process || {}, audit = window.__swarfAutoTabs && window.__swarfAutoTabs.audit;
                const outl = (proc.ops || []).filter(o => o && o.type === 'outline' && !o.disabled && !o.omitthru && !o.omitvoid);
                const tools = api.conf.get().tools || [], dia = o => { const t = tools.find(x => x.id == o.tool); return t ? (t.metric ? t.flute_diam : t.flute_diam * 25.4) : 0; };
                const least = outl.length ? Math.min(...outl.map(dia).filter(d => d > 0)) : 0;
                if (least > 0 && audit) for (const w of api.widgets.all()) {
                    if (w.track.synth || w.meta.disabled) continue;
                    const small = (audit(w).holes || []).filter(h => h < least);
                    // a hole a drill step drills is not left out of the file
                    const H = window.__swarfHoles, bits = (proc.ops || []).filter(o => o && o.type === 'drill' && !o.disabled).map(dia);
                    if (H && bits.length) for (const r of H.of(w).holes) {
                        if (!bits.some(b => H.fit(r.d, b) === 'fits')) continue;
                        const i = small.findIndex(h => Math.abs(h - r.d) < 0.3);
                        if (i >= 0) small.splice(i, 1);
                    }
                    if (!small.length) continue;
                    const name = (w.meta && w.meta.file || 'a part').replace(/\.[^.]+$/, ''), say = window.SwarfLength ? window.SwarfLength.say : (v => `${v} mm`);
                    warnings.push({
                        title: `${small.length} hole${small.length === 1 ? '' : 's'} in ${name} too small for the bit`,
                        body: `${small.length === 1 ? 'a hole' : `${small.length} holes`} ${say(Math.min(...small))}${small.length === 1 ? '' : ' or more'} across: the ${say(least)} bit does not fit, so the file leaves ${small.length === 1 ? 'it' : 'them'} out.`,
                        hint: `pick a bit under ${say(Math.min(...small))} for the outline, or make the hole bigger` });
                }
            } catch (e) { /* tabs not ready yet */ }
            // deeper than a router bit reaches: the shop's bits reach about 1 in (index.html: the shop's bits)
            try {
                const { process: proc, tools } = api.conf.get();
                const thick = Math.max(0, ...api.widgets.all().filter(w => !w.track.synth && !w.meta.disabled).map(w => { const b = w.getBoundingBox(); return b.max.z - b.min.z; }));
                for (const o of (proc.ops || [])) {
                    if (!o || o.disabled || (o.type !== 'outline' && o.type !== 'rough' && o.type !== 'drill')) continue;
                    const t = (tools || []).find(x => x.id == o.tool);
                    if (!t) continue;
                    const flute = (t.flute_len || 0) * (t.metric ? 1 : 25.4), reach = Math.max(25.4, flute), say = window.SwarfLength ? window.SwarfLength.say : (v => `${v} mm`);
                    if (thick > reach + 0.5) warnings.push({
                        title: `the board is deeper than ${t.name || 'the bit'} reaches`,
                        body: `the ${o.type} goes ${say(thick)} down; this bit reaches about ${say(reach)} before its shank rubs.`,
                        hint: 'use a longer bit, or a thinner board' });
                }
            } catch (e) { /* no tools yet */ }
            // a contour rolls half a bit past the part's edge and down to its bottom there (topo3.js).
            // With no rough or cut-out outline before it, the wood beside the part is still whole, and
            // that is one pass at the board's full depth
            try {
                const { process: proc, tools } = api.conf.get();
                const ops = (proc.ops || []).filter(o => o && !o.disabled && o.type && o.type !== '|');
                const parts = api.widgets.all().filter(w => !w.track.synth && !w.meta.disabled);
                const thick = Math.max(0, ...parts.map(w => { const b = w.getBoundingBox(); return b.max.z - b.min.z; }));
                // a part that fills the board has no wood beside it
                const bo = api.conf.get().bounds;
                const fills = proc.swarfBoardOn && bo && !bo.isEmpty() && bo.max.x - bo.min.x > proc.swarfBoardX - 1 && bo.max.y - bo.min.y > proc.swarfBoardY - 1;
                ops.forEach((o, i) => {
                    if (o.type !== 'contour' || o.inside || fills) return;
                    if (ops.slice(0, i).some(q => q.type === 'rough' || (q.type === 'outline' && (q.outside || !q.inside)))) return;
                    const t = (tools || []).find(x => x.id == o.tool);
                    const deep = thick - (o.bottom && proc.camZBottom > 0 ? proc.camZBottom : 0);
                    if (!t || !(deep > t.flute_diam * (t.metric ? 1 : 25.4))) return;
                    warnings.push({
                        title: `the contour goes ${len(deep)} deep beside the part in one pass`,
                        body: 'no step before it clears the wood round the part, and a contour runs down the part\'s side to its bottom.',
                        hint: 'put rough before the contour (it clears round the part), or tick inside only on the contour',
                        help: 'why rough before contour' });
                });
            } catch (e) { /* no tools yet */ }
            // flip's own moves are not in the file: turning the part is the student's
            try {
                if ((api.conf.get().process.ops || []).some(o => o && o.type === 'flip' && !o.disabled)) warnings.push({
                    title: 'a flip step does not turn the board',
                    body: 'the file holds no stop for it, and both sides are cut as the part lies now.',
                    hint: 'for a second side, export this side, then right-click › turn it over and make a second file' });
            } catch (e) { /* no process yet */ }
            // a drill step: what it finds, and what it leaves. Where it has no holes it cuts nothing
            try {
                const { process: proc, tools } = api.conf.get(), H = window.__swarfHoles;
                const say = window.SwarfLength ? window.SwarfLength.say : (v => `${v} mm`);
                const parts = api.widgets.all().filter(w => !w.track.synth && !w.meta.disabled);
                const drills = (proc.ops || []).filter(o => o && o.type === 'drill' && !o.disabled);
                const width = t => t.flute_diam * (t.metric ? 1 : 25.4);
                // an outline already cuts a bigger hole, if its bit fits
                const outl = (proc.ops || []).filter(o => o && o.type === 'outline' && !o.disabled && !o.omitthru && !o.omitvoid);
                const outlineBit = outl.length ? Math.min(...outl.map(o => { const t = (tools || []).find(x => x.id == o.tool); return t ? width(t) : Infinity; })) : Infinity;
                if (H && parts.length) for (const o of drills) {
                    const t = (tools || []).find(x => x.id == o.tool);
                    if (!t) continue;
                    const bit = width(t), bigger = new Map(), smaller = new Map();
                    let some = false, any = false, hand = false;
                    for (const w of parts) {
                        const picked = o.drills && o.drills[w.id];
                        if (picked) { hand = true; some = some || picked.some(d => d.selected); continue; }
                        const name = (w.meta && w.meta.file || 'a part').replace(/\.[^.]+$/, '');
                        for (const h of H.of(w).holes) {
                            any = true;
                            const fit = H.fit(h.d, bit);
                            if (fit === 'fits') some = true;
                            else if (fit === 'smaller') smaller.set(name, [...(smaller.get(name) || []), h.d]);
                            else if (h.d <= outlineBit) bigger.set(name, [...(bigger.get(name) || []), h.d]);
                        }
                    }
                    const across = l => { const a = Math.min(...l), b = Math.max(...l); return b - a < 0.05 ? say(a) : `${say(a)} to ${say(b)}`; };
                    const bitNamed = l => { const d = l[0], y = (tools || []).filter(x => x !== t && H.fit(d, width(x)) === 'fits').sort((p, q) => (q.type === 'drill') - (p.type === 'drill'))[0]; return y ? `, or the ${y.name} bit` : ''; };
                    for (const [name, l] of bigger) warnings.push({
                        title: `${l.length} hole${l.length === 1 ? '' : 's'} in ${name} bigger than the ${t.name || 'bit'}`,
                        body: `${l.length === 1 ? 'a hole' : `${l.length} holes`} ${across(l)} across: a drill plunges its own width, ${say(bit)}, so the file does not drill ${l.length === 1 ? 'it' : 'them'}.`,
                        hint: `the hole needs an outline or a pocket${bitNamed(l)}` });
                    for (const [name, l] of smaller) warnings.push({
                        title: `${l.length} hole${l.length === 1 ? '' : 's'} in ${name} smaller than the ${t.name || 'bit'}`,
                        body: `${l.length === 1 ? 'a hole' : `${l.length} holes`} ${across(l)} across: this ${say(bit)} bit would make ${l.length === 1 ? 'it' : 'them'} bigger than drawn, so the file does not drill ${l.length === 1 ? 'it' : 'them'}.`,
                        hint: `use a smaller bit${bitNamed(l)}` });
                    if (!some && !bigger.size && !smaller.size) warnings.push({
                        title: 'a drill step has no holes to drill',
                        body: hand ? 'none of the holes shown on the part is picked, so this step cuts nothing.' : any ? 'the holes in the parts are bigger than this bit and the outline cuts them, so this step cuts nothing.' : 'there are no round holes in the parts, so this step cuts nothing.',
                        hint: hand ? 'pick a hole on the part, or remove the step' : any ? 'remove the step' : 'draw › ellipse inside the part, with shift for a circle, or remove the step',
                        fix: 'leave', arg: [o] });
                }
            } catch (e) { /* no tools yet */ }
            // a last pass skims the edge of what the first passes left: with no tabs that is a loose part
            try {
                const proc = api.conf.get().process || {}, audit = window.__swarfAutoTabs && window.__swarfAutoTabs.audit;
                const skims = (proc.ops || []).some(o => o && o.type === 'outline' && !o.disabled && o.lastpass && !o.inside);
                if (skims && audit && !(proc.camZBottom > 0)) for (const w of api.widgets.all()) {
                    if (w.track.synth || w.meta.disabled || audit(w).outerTabs) continue;
                    warnings.push({
                        title: `a last pass would skim ${(w.meta && w.meta.file || 'a part').replace(/\.[^.]+$/, '')} loose`,
                        body: 'the first passes cut it free, so with no tabs it can move before the last pass reaches it.',
                        hint: 'tabs › auto tabs: tabs stay in both passes',
                        fix: 'tabs', arg: [w.id] });
                }
            } catch (e) { /* tabs not ready yet */ }
            // a pocket with no floor picked makes no moves, and must not look done
            try {
                for (const o of (api.conf.get().process.ops || [])) {
                    if (!o || o.type !== 'pocket' || o.disabled) continue;
                    if (!Object.values(o.surfaces || {}).some(l => l && l.length)) warnings.push({
                        title: 'a pocket has nothing to clear',
                        body: 'no floor is picked, so this step cuts nothing.',
                        hint: 'open the pocket step, pick the floor face on the part, or remove the step',
                        fix: 'leave', arg: [o] });
                }
            } catch (e) { /* no process yet */ }
            // TEX's marks: what each cannot do as set, in TEX's words (web/kiri/swarf-tex.js)
            try { if (window.__swarfTex) warnings.push(...window.__swarfTex.concerns()); } catch (e) { /* tex not ready */ }
            render(warnings);
        }
        // export asks for them fresh
        window.__swarfConcernsNow = () => { evaluate(); return lastConcerns; };
        let lastConcerns = [];
        function render(warnings) {
            // a repeat folds into the first, and so does what its fix acts on (two empty pockets: one press, both)
            const seen = new Map();
            warnings = warnings.filter(w => {
                const k = w.title + '|' + w.body, was = seen.get(k);
                if (!was) { seen.set(k, w); return true; }
                if (was.fix && was.fix === w.fix && was.fix !== 'zclear' && was.fix !== 'bed') was.arg = was.arg.concat(w.arg.filter(a => !was.arg.includes(a)));
                return false;
            });
            // one line a part, not one a letter: "RENATO-2 is cut free" folds into RENATO
            const folded = new Map();
            warnings = warnings.filter(w => {
                const m = /^(.+?)(?:-\d+| piece \d+) (is cut free with no tabs)$/.exec(w.title) || /^(.+?) (is cut free with no tabs)$/.exec(w.title);
                if (!m) return true;
                const k = m[1];
                if (folded.has(k)) { const f = folded.get(k); f.n++; if (f.fix === 'tabs' && w.fix === 'tabs') f.arg = f.arg.concat(w.arg); return false; }
                folded.set(k, Object.assign(w, { n: 1, stem: k, words: m[2] }));
                return true;
            });
            for (const w of folded.values()) if (w.n > 1) w.title = `${w.stem}: ${w.n} pieces are cut free with no tabs`;
            lastConcerns = warnings;
            count.textContent = String(warnings.length);
            tab.classList.toggle('has-warnings', warnings.length > 0);
            if (warnings.length === 0) {
                body.innerHTML = '<div class="swarf-empty">no concerns in what swarf checks.</div>';
                return;
            }
            // a concern's title carries a file name: text, never markup
            const esc = t => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
            // its help entry opens in the floating help, the concern list stays
            const helpBtn = w => { const n = window.__swarfHelp && window.__swarfHelp.forConcern(w); return n ? `<button type="button" class="swarf-concern-help" data-swarf-help="${esc(n)}" title="help on ${esc(n)}">help</button>` : ''; };
            body.innerHTML = warnings.map((w, i) =>
                `<div class="swarf-concern"><strong>${esc(w.title)}</strong>${esc(w.body)}<em>${esc(w.hint)}</em>${FIXES[w.fix] ? `<button type="button" class="swarf-concern-fix" data-fix="${esc(w.fix)}" data-i="${i}" title="${esc(FIXES[w.fix].title)}">${esc(FIXES[w.fix].verb)}</button>` : ''}${helpBtn(w)}</div>`
            ).join('') + '<button type="button" class="swarf-concerns-x" title="close" aria-label="close concerns">×</button>';
        }
        evaluate();
        // re-evaluate on settings + op changes
        // conf.save emits settings.saved on every op add/edit; the material
        // system emits cam.op.render after a re-derive
        ['settings','settings.saved','cam.op.render','widget.add','widget.delete','device.selected','selection.scale','selection.rotate','widget.mirror','platform.layout','slice.end','units.set','mouse.drag.done']
            .forEach(ev => api.event.on(ev, evaluate));
        // moves come once per pointer event while dragging: checked at most once a frame, and again when the drag ends
        let moveRq = 0;
        const evaluateSoon = () => { if (!moveRq) moveRq = requestAnimationFrame(() => { moveRq = 0; evaluate(); }); };
        ['selection.move','selection.drag'].forEach(ev => api.event.on(ev, evaluateSoon));
        window.addEventListener('swarf.material.change', evaluate);
    })();

    // swarf: clicking the TOOLPATHS step bar opens the operation list details
    // panel + scrolls to it, so the red toolpaths bar at top
    // always leads to the toolpaths.
    (function(){
        const tpDetails = $('swarf-toolpaths-details');
        const tpStep = $('view-arrange');
        if (tpStep && tpDetails) {
            tpStep.addEventListener('click', () => {
                tpDetails.open = true;
                try { tpDetails.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) {}
            });
            // open by default on boot so students see there's an op list ready to use
            tpDetails.open = true;
        }
    })();

    // swarf: tool-library opener inside the toolpaths panel, where the
    // machining tools are looked for. Opens Kiri's tool editor modal.
    (function(){
        const b = $('swarf-open-tools');
        // api.show.tools fills the list first; showing the modal alone leaves it empty
        // swarf's own list, which leaves the menus free; Kiri's editor stays behind
        // its edit in tool library, for advanced
        if (b) {
            b.title = 'the bits this machine has, and adding one';
            b.onclick = (ev) => { ev.stopPropagation(); if (window.__swarfBits) window.__swarfBits.toggle(); else api.show.tools(); };
        }
    })();

    // swarf: Searchable Help — index of every named thing in swarf with a
    // short explanation. Real-time filter against the user's query. Index
    // expands during the coaching pass.
    (function(){
        const input = document.getElementById('swarf-search-input');
        const results = document.getElementById('swarf-search-results');
        if (!input || !results) return;
        const INDEX = [
            { kind:'app', name:'videos', body:'help › swarf videos opens the videos about swarf on YouTube in a new tab; the about card (help › about swarf) links them too.', tags:'videos video youtube watch tutorial how to learn demo' },
            { kind:'shop', name:'ShopBot quick start', body:'help › ShopBot quick start walks from a drawing to a cut part in ten steps, as on the shop poster, with a show me on the steps swarf can open for you.', tags:'quick start tutorial first time poster steps shopbot how to' },
            { kind:'shop', name:'permission', body:"the ShopBot runs with a faculty member or the technician's say-so. ask before you start.", tags:'permission faculty technician rules kcad shop' },
            { kind:'shop', name:'your board', body:'bring your own board, flat and labeled with your name, with extra for a test cut. 1/4 to 2 1/2 in thick, up to 4 × 8 ft; thinner sheet goes to the laser.', tags:'board material thickness size laser kcad' },
            { kind:'shop', name:'your drawing', body:'closed outlines only, and no doubled lines on top of each other: swarf cuts every line it is given.', tags:'closed paths duplicate lines drawing kcad' },
            { kind:'shop', name:'protection', body:'safety glasses and hearing protection on, dust collection on, hair and sleeves back.', tags:'safety glasses hearing dust kcad' },
            { kind:'shop', name:'the floor e-stop', body:'the red button on the floor, pressed with your foot. in an emergency, step on it and keep clear until everything has stopped.', tags:'e-stop emergency stop floor foot kcad' },
            { kind:'shop', name:'hours', body:'the ShopBot runs when the woodshop is open; check its hours.', tags:'hours woodshop open kcad' },
            { kind:'run', name:'control', body:'drives the ShopBot or the MR-1 from swarf over its USB cable, in Chrome or Edge only. jog, zero, trace, air cut, cut. the top row says what the buttons move: the practice simulator, the machine, or no machine. the jog panel says the next thing to do.', tags:'control shopbot usb run machine chrome edge' },
            { kind:'run', name:'trace / air cut / cut', body:'each one opens a checklist first. trace runs the bit around the rectangle the cut fills, raised, router off; an air cut runs the whole file above the board; cut starts the router. trace and air cut are there to check first, not required: cut without a trace asks for one more tick, that you checked the clamps and the zero yourself. cut with X Y or Z not zeroed in swarf says the file runs from the zero the machine already has and asks for a tick too. a waiting button says what it still needs. zero is needed once, and again only when swarf says it was lost. a file that feeds the bit into the board with the router off is refused, whichever software made it: export it again.', tags:'trace air cut run checklist rectangle router off refused blocked' },
            { kind:'run', name:'jog', body:'opens on continuous at 2500 mm/min (100 in/min): hold an arrow or a button and it moves until you let go; the ShopBot has no end stops, so let go in time. pick a step and each press moves that far. the buttons never move; beside jog, moving or idle (the green dot means connected). go-to buttons and home ask first. space or esc stops; while a job runs, any key pauses it.', tags:'jog move step continuous hold speed keys arrows' },
            { kind:'run', name:'table corners', body:"the ShopBot has no home switches: put the bit over the table's front-left corner once and swarf learns it until the page reloads or the machine reconnects. then zero at, or go to, the front-left or front-right corner.", tags:'table corner absolute zero front left right' },
            { kind:'run', name:'board thickness', body:"after the z plate touches, its card asks (if you like) for your board's thickness as you measured it with calipers. the machine cannot tell: it knows the top of the board, not the spoilboard. more than 0.2 mm from the job's thickness and the card says so, and what follows: the cut still goes through (an outline goes 0.3 mm into the spoilboard), stops short, or goes deeper into the spoilboard. it never stops you and never moves the machine.", tags:'board thickness measured calipers spoilboard stops short too thick too thin check job plate' },
            { kind:'run', name:'z plate', body:'finds the top of the board by touching the bit to a metal plate. put the plate and its clip away before you cut.', tags:'z plate touch off zero height' },
            { kind:'run', name:'raise the bit', body:'paused on the shopbot, raise the bit lifts it straight up an inch and a half with the router off, so you can look at the cut or put on the dust skirt. resume starts the router up there, brings the bit back down to where it stopped, then carries on cutting.', tags:'raise lift bit up pause paused look inspect check part dust skirt shoe collection resume' },
            { kind:'run', name:'swarf dial', body:'a small jog dial that plugs in by usb, for jogging, zeroing, the z plate, pause and stop from beside the bit. turn it: 0.01, 0.1 and 1 move one exact step a click; slow, med and fast keep moving while you turn and stop when you stop. a click the other way, or a press, stops. while a job runs: press the dial to pause, hold it 2 s to resume (the router comes on), tap STOP on its glass to stop. in control, press connect dial and pick Swarf Dial in the box under the address bar. arrows on the dial show which way each turn moves.', tags:'dial swarf dial jog knob pendant wheel usb connect dial' },
            { kind:'run', name:'router', body:'Porter-Cable 7518. swarf only switches it on and off; set its speed on its dial, 1 (10,000 rpm) to 5 (21,000).', tags:'router spindle porter cable dial rpm' },
            { kind:'run', name:'test cut', body:'learn the machine on scrap plywood. the square and the circle: a groove you measure with calipers. cut out a square: a part held by tabs.', tags:'test cut training lesson calibrate measure' },
            { kind:'draw', name:'draw', body:'the bed seen from above. pen, rectangle, ellipse, text; move points; give it a thickness and a top edge. done or switching mode keeps your changes; cancel drops them.', tags:'draw pen rectangle ellipse text points' },
            { kind:'draw', name:'holes', body:"in draw, an outline drawn wholly inside a part is a hole in it. the card's inside or over a part makes the next outline add to the part, cut from it, or a part of its own instead.", tags:'hole holes add cut subtract join inside draw' },
            { kind:'draw', name:'regions', body:"draw › regions (G): overlapping outlines split into every region they make. click a region to fill or empty it; apply, done or another tool makes the filled regions the parts.", tags:'regions region fill empty overlap boolean shapereason draw' },
            { kind:'draw', name:'pencil', body:"draw › pencil (N): drag freehand and it becomes a few smooth points that move like the pen's. points in the card fits it again: fewer is smoother. end near the start to close it.", tags:'pencil freehand sketch points smooth draw' },
            { kind:'draw', name:'engrave', body:"draw a line over a part (the pencil, or the pen: click its last point again), give it an engrave depth, press done: an engrave step cuts along the line, the bit's center on it, that deep from the part's top.", tags:'engrave engraved line groove carve depth trace draw' },
            { kind:'tex', name:'tex', body:"the mode for marking a part and texturing the mark (draw makes shapes; tex marks them). pick a part, mark it, then pick a pattern in the card. done adds a texture step for each mark, before the cut-out; cancel drops them.", tags:'tex texture mark marking surface finish pattern carve decorate mode' },
            { kind:'tex', name:'clear marks', body:"tex › clear removes every mark on the picked part, or on all parts when none is picked. undo brings them back.", tags:'clear marks remove all erase tex undo' },
            { kind:'tex', name:'sliders', body:"every number in tex's card has a slider beside it: drag it, or type a value in its field.", tags:'slider sliders number field value density tex card' },
            { kind:'tex', name:'direction', body:"tex › direction turns the pattern on the mark.", tags:'direction angle turn rotate pattern tex' },
            { kind:'tex', name:'relief', body:"tex › relief: cut in carves the pattern into the top; stands up cuts the ground around it away and leaves the pattern standing.", tags:'relief invert raise stands up cut in raised sunk tex' },
            { kind:'tex', name:'edge', body:"tex's card keeps falloff and border under edge. on a short window the fold is shape and edge, with direction and relief inside it too.", tags:'edge shape and edge fold card short window tex' },
            { kind:'tex', name:'falloff', body:"edge › falloff shapes the soft edge: smooth, a straight ramp, round (steep at the edge) or cove (gentle at the edge).", tags:'falloff curve soft edge ramp round cove smooth tex' },
            { kind:'tex', name:'border', body:"edge › border runs a band along the mark's edge: a round groove, a V groove, a round bead, a row of beads, a step down, a chamfer, a roundover, a cove, or a plain rim the texture stops short of.", tags:'border band bead beads groove step chamfer roundover cove rim tex' },
            { kind:'tex', name:'border sizes', body:"a border's width, depth and in from edge (how far in it starts) are yours; bead spacing sets the gap in a row of beads. along: where the paint reaches the part's edge, the border can follow it too.", tags:'border width depth in from edge bead spacing along tex' },
            { kind:'tex', name:'floor', body:"more › floor sinks the whole mark first, and the texture is cut on its floor. floor, border and falloff all cut with the raster.", tags:'floor sink sunk recess more tex' },
            { kind:'tex', name:'finish', body:"tex › finish sets how close the raster passes run: smooth and fine take longer, standard leaves ridges sanding takes off, ridged and bold leave the passes showing on purpose.", tags:'finish smooth fine standard ridged bold stepover ridges coarse tex' },
            { kind:'tex', name:'brush', body:"tex › brush paints a mark on a part; hold option (alt) or use erase to take it away. the slider beside it (or [ and ]) makes the brush smaller or larger. the soft edge in the card fades the texture to nothing at the mark's edge.", tags:'brush paint erase eraser mark tex soft edge size' },
            { kind:'tex', name:'mark', body:"in tex, the area of a part to texture. paint it, drag a rectangle (R) or an ellipse (E), or click a region (G): the part's whole top less its holes. a mark moves, turns, scales and copies with its part and is saved with it. arrows slide the picked mark; delete removes it.", tags:'mark region area rectangle ellipse tex move copy saved' },
            { kind:'tex', name:'points', body:"tex › points (H): the picked mark's edge as points on a smooth curve. drag a point and the mark follows it; click the edge to add one; pick points (or drag across them) and press delete to remove them; fewer and more fit it again. painting afterwards fits it again.", tags:'points curve edge handles reshape outline tex mark' },
            { kind:'tex', name:'make it a part', body:"tex › make it a part / make it a hole: the picked mark's outline goes to draw as a new part beside its own (the board's thickness), or is cut through its part (inside: a hole; across the edge: a notch). press done in draw to make it, and the mark goes; cancel and the mark stays.", tags:'make part hole outline mark tex draw cut through notch' },
            { kind:'tex', name:'save as a mesh', body:"tex › save as a mesh: the part with its marks as a closed solid in mm, for rendering (Rendre, Unreason, Blender): its top textured, its pierce cuts through. as designed is each pattern's own surface; as cut is what the bits leave, as simulate shows it. STL, OBJ (smooth normals) or GLB (glTF, in meters); the walls follow the true outline and cuts, and detail sets the grid on the top; the card says how many triangles.", tags:'mesh export stl obj render rendering solid watertight as cut as designed tex' },
            { kind:'tex', name:'pierce', body:"advanced mode: tex's fill can be pierce instead of texture. kerfs: cuts along the bend line at the spacing for the bend radius asked (leave a skin, or right through with bridges); holes: round holes right through on a grid or hex. its own step, after texture and before the outline; auto tabs keep clear of it. every number is a starting point: cut a test strip first. save for the laser writes an svg.", tags:'pierce kerf kerfs bend bendy plywood living hinge holes lattice through laser svg tex advanced' },
            { kind:'tex', name:'inlay', body:"tex › fill › inlay: the mark sinks as a flat pocket, depth deep, and on done its plug comes onto the bed as a part of its own, left out of this run, to cut from another wood. a flat bit cannot cut a sharp inside corner, so both pieces are rounded to the bit's radius and still fit; fit gap is how much smaller the plug is all round (0.1 mm presses in with glue); stands proud is how much thicker the plug is, to sand flush once glued. cut the plug with the same bit or a thinner one. change the mark and the plug changes with it.", tags:'inlay inlays plug pocket insert another wood contrast fit gap proud flush glue marquetry' },
            { kind:'tex', name:'on its side', body:"tex marks whatever face of a part is on top: a board stood on its edge gets its edge painted. each mark stays with its face: turn the part another way and the mark waits, turned back it is where it was, and its step cuts only while its face is up. lay it flat (in tex's card) turns a part on its side back the way it last lay flat.", tags:'side edge face top tipped tilted on its side lay flat rotate flip upside down' },
            { kind:'draw', name:'clear', body:"draw › clear takes away what was drawn here, on the picked part or on every part when none is picked: parts drawn in draw and lines engraved there go, and a part made elsewhere (a shape, an import) goes back to its own outline. delete on a part made elsewhere does the same; to delete that part itself, use delete in cam. undo brings it all back.", tags:'clear delete remove erase undo drawn draw imported shape outline hole' },
            { kind:'app', name:'right-click', body:"right-click a part on the bed (or hold a finger on it) for what you can do with it: turn left or right 90°, turn it over, lay it flat or rotate on its side, mirror, duplicate, leave it out of this run, separate the parts, edit in draw, carve words, pocket a shape, texture an area, delete. right-click the empty bed to make a shape, draw, open a file, select all, or look from above, the front or around. in simulate it plays or pauses, starts over, and looks. a right-drag still moves the view. shift+F10 opens it for the picked parts.", tags:'right click context menu long press rotate turn 90 quarter flip over upside down side mirror copy duplicate delete menu play pause start over simulate' },
            { kind:'app', name:'machining time', body:"after toolpaths, each step shows how long it takes on the ShopBot, and simulate's bar the whole job: about 14 min, then the time left as it plays. export says the same number. it is worked out the way control runs the file: the bit speeding up and slowing at bends, rapids at the jog speed, the router's spin-up. a bit change is counted, not timed: it takes as long as you do. only ticked parts and the steps that run count.", tags:'time estimate how long minutes duration machining run time eta left remaining' },
            { kind:'app', name:'leave a part out', body:"objects: the tick beside each part says whether this run cuts it. untick one and it stays on the bed, see-through, left out of the toolpaths, the stock and its zero; tick it to cut it again. it is kept with the part and in the .swarf file. an inlay's plug arrives unticked: to cut it, untick the board and tick the plug.", tags:'ignore skip exclude leave out disable part run objects tick checkbox plug which parts' },
            { kind:'tex', name:'blobtex', body:"tex › blobtex: circles of every size that melt into each other. dish carves them in, pillow leaves them raised; puff span is how far in from a blob's edge it takes to reach full depth, so wide blobs puff more than small ones.", tags:'blobtex blob blobs metaball metaballs merge puff pillow dish inflate bubbles organic' },
            { kind:'tex', name:'reaction', body:"tex › reaction grows a reaction-diffusion pattern: spots, maze, worms, coral or cells. growth runs from the first blobs to the whole area; detail is how wide each stripe or spot is; crisp edges sharpens it.", tags:'reaction diffusion turing gray scott spots maze worms coral cells growth detail organic biological' },
            { kind:'tex', name:'picture', body:"tex › picture: carve a picture of your own (a photo, a scan, a texture swatch). press picture… or drop a PNG, JPEG or WebP on the card. it repeats across the mark: one that already tiles is kept, one that does not has its edges blended so the copies meet. the tile is sized for the bit, and smoothed when its detail is finer than the bit cuts; fit to bit does that again after you change the bit. deepest picks whether dark or light cuts deep; lighting even out takes a photo's light and shade out; distort bends the repeat so it is harder to see. for very fine detail (fur, grain) a 60° V-bit about 0.8 mm deep follows it closely, slower.", tags:'picture image photo own import upload drop texture tile seamless seam fit bit distort fur tex' },
            { kind:'tex', name:'patterns', body:"tex's textures: polka dots, dashes & dots, Morse (your words), flutes, knurl, noise, reaction, blobtex, ocean waves, stone wall, basket weave, step & repeat, memphis (an 80s print), quilted, and a picture of your own. scale and turn change any of them; depth sets how deep.", tags:'pattern patterns texture reaction diffusion blobtex blob metaball dots morse flutes knurl noise perlin waves stone weave repeat motif memphis 80s quilted picture image photo tex' },
            { kind:'tex', name:'soft edge', body:"tex › soft edge: how far in from a mark's edge the texture takes to reach its full depth, so it fades out instead of stopping at a wall.", tags:'soft edge fade feather falloff tex' },
            { kind:'tex', name:'texture step', body:"one step per tex mark, before the outline. the bit never goes below the mark's depth or the board, and concerns say when a bit cannot make the pattern. its card (edit ▾) tunes it as any step: the bit, path, finish and stepover are the mark's, the same as in tex, with the step's own step-down, feed and plunge; a stepover typed there makes the finish custom.", tags:'texture step raster tex concerns depth' },
            { kind:'tex', name:'texture bit', body:"a ball bit leaves smooth hollows, a V-bit sharp grooves. each pattern starts with the bit that makes it best: a 90° V-bit for knurl, step & repeat and memphis, the 1/8 in ball for a picture, the 1/4 in ball for the rest. a bit you pick stays.", tags:'texture bit ball v-bit vbit tex' },
            { kind:'tex', name:'texture path', body:"a texture step's path: raster passes, cross-hatch, one plunge per dot, or along each groove's center. each pattern starts with the path that suits it best, unless you pick one.", tags:'path raster crosshatch cross-hatch plunge centerline texture tex' },
            { kind:'draw', name:'fonts', body:"draw › text › font: the built-in Russo One, this computer's fonts (Chrome and Edge ask first), or a .ttf or .otf file. each word keeps its own font.", tags:'font fonts text typeface system local draw' },
            { kind:'app', name:'new', body:'file › new starts a new job: it asks first, then every part, step and toolpath comes off the bed. your bits, the material and the machine stay. not while the machine runs or toolpaths are being made. save the project first to keep the job.', tags:'new job start over clear scene empty bed file blank' },
            { kind:'app', name:'carve, pocket or texture', body:"three jobs, three places: words carved into a board are draw's text tool; a pocket is a step, or tex's inlay when the part is flat; a texture is tex. right-click the part and pick carve words, pocket a shape or texture an area: the right one opens with the part picked. carve words is there for a drawn or 2D part (draw can only carve into those). pocket a shape adds a pocket step when the part has a floor to pick (then open its card, press select, click the floor); a flat part opens tex to drag the shape and type its depth.", tags:'carve words pocket a shape texture an area right click which mode where do i letters sign recess hollow inlay tex draw' },
            { kind:'draw', name:'carving words', body:"to carve words or any closed drawing into a board: draw › text, type the words, click on the board. the card reads carve into and the board's name; pick the 90° V-bit or the 60° V-bit by name, and press done. a v-carve step is added, before the outline when there is one; with no outline, add one to cut the board out, or leave it as a board. the words stay words: open draw again to change them. a word can also be a hole, joined, cut, or a part of its own, in the same card. the pen, pencil, rectangle and ellipse carve the same way: pick carve into the part before you draw.", tags:'carve carving v-carve vcarve v carve letters words name sign text engrave engraving lettering carve into' },
            { kind:'tex', name:'v-carve', body:"a V-bit follows the middle of the shape, going as deep as the shape is wide: depth is the distance to the outline over the tangent of half the bit's angle, so the corners come out sharp. the 90° V-bit is wider and shallower, the 60° narrower and deeper. it never goes deeper than the bit's cone, the flat depth you type, or the board; past that the floor is flat, and takes longer to clear. made in draw (carve into a part) or in tex (fill › v-carve on anything painted). cut a test first: the feeds are the material's, for the bit's width at one pass.", tags:'v-carve vcarve v carve v-bit vbit flat depth medial axis letters sharp corners 60 90 tex draw' },
            { kind:'app', name:'shape', body:'a circle, rectangle, ring, polygon, star or slot, with a thickness.', tags:'shape circle rectangle ring polygon star slot' },
            { kind:'app', name:'modes', body:'cam, draw, tex and control. cam makes the steps, draw makes shapes, tex marks and textures them, control runs the machine. in draw, tex or control the step row folds to those four.', tags:'modes mode cam draw tex control' },
            { kind:'app', name:'size card', body:'pick a part and the size card shows its width, length and thickness. if they do not match your drawing, type the right size in the card.', tags:'size card width length height thickness scale resize dimensions' },
            { kind:'app', name:'steps', body:'the steps panel on the left: the material, the bits, then each step in the order it cuts. click a step to change its numbers.', tags:'steps step list panel left operations ops toolpaths' },
            { kind:'app', name:'add a step', body:'steps › add a step puts rough, contour, outline, pocket or drill at the end of the list. advanced adds level and trace.', tags:'add a step new step operation rough contour outline pocket drill' },
            { kind:'app', name:'bits', body:'steps › bits lists the bits this machine has: name, width, kind and part number, with the V-bits first, marked for carving. the list only reads: add a bit at its foot gives the list a new flat, ball or drill bit. with view › advanced on, edit in tool library changes or removes one, and adds a V-bit.', tags:'bits bit tool library tools endmills end mills cutters v-bit part number add a bit for carving' },
            { kind:'app', name:'toolpaths', body:'toolpaths, in the step row, makes the paths the bit will follow for every step and draws them on the bed. with no step yet it adds a rough step and says so. check them, then simulate.', tags:'toolpaths toolpath paths make generate preview step row' },
            { kind:'app', name:'clear', body:'clear, in the step row, wipes the toolpaths and the simulation off the bed. the parts and steps stay; press toolpaths to make the paths again. file › new takes everything off.', tags:'clear wipe reset paths simulation step row' },
            { kind:'app', name:'concerns', body:'the concerns tab, with its count, flags setup problems before you cut, each with what to do about it. click it to open the list. where one press is always right, a concern has its own button: auto tabs or hold inside pieces for a part or piece cut free, leave it out for a step that cuts nothing, raise them for rapids too close to the board, move onto the bed for a part hanging off it (when it lands clear of the others). each is one undo. the rest need a number or a choice that is yours (a bit, a depth, a board), so they say where to change it. a concern\'s help button opens its entry in help, beside the list.', tags:'concerns warning warnings problems check setup fix button leave it out move onto the bed raise' },
            { kind:'app', name:'help', body:'help › search help opens this card beside the work: keep it open while you pick and move parts, the bed still takes clicks. drag its top bar to move it; this browser keeps it where you left it. type a control name or a question. × or escape (in the card) closes it.', tags:'help search find question panel card move drag close escape' },
            { kind:'app', name:'advanced', body:'view › advanced shows tools still in alpha: more steps (level, trace), stock size, machine limits and more fields on each step. most jobs never need it.', tags:'advanced expert alpha more tools options' },
            { kind:'app', name:'reset profile', body:'help › reset profile starts swarf over on this computer: every setting, bit and part goes, and it reloads as new. a project saved as a .swarf file is kept.', tags:'reset profile start over clear settings fresh reload' },
            { kind:'app', name:'version', body:'the build number sits at the bottom right, always. tap it to update to the latest build: swarf clears its cache and reloads.', tags:'version build number update latest reload badge' },
            { kind:'app', name:'zero at', body:'where X 0, Y 0 sits on the stock: its front-left corner (the default), or its center for something round. you put the bit on that spot before you cut.', tags:'zero origin corner center center round x0 y0' },
            { kind:'app', name:'skin', body:'view › skin: wet plastic (default), classic, swarf.', tags:'skin theme look glass classic' },
            { kind:'op', name:'auto tabs', body:'tabs › auto tabs: a starting set of tabs sized for the material, the bit, the board and the machine. how many: fewer to more; size: smaller to larger. the press places them at once, as ordinary tabs: there is no apply. click a tab to move, resize or delete it; undo or remove all takes them back. the line above the button says how many tabs are on the part now: 0 in amber means none yet, whatever the numbers below say.', tags:'auto tabs bridges hold parts cutout outline' },
            { kind:'op', name:'move a tab', body:'click a tab to pick it: drag it along the edge, press delete to remove it, or change its length, height and reach in its card. a tab you moved or resized stays as you set it when auto tabs are placed again (reset defaults lets go); where you deleted one stays empty. remove all starts over. undo takes back each change.', tags:'move tab drag tab delete tab remove tab resize tab pick tab single tab pinned back to automatic reset defaults no tab here' },
            { kind:'op', name:'tab settings', body:'tabs: every number is a field — length, height, reach, count, from corners, hold inside pieces, holes from, in each hole. empty = automatic (gray); type a value to pin it. tabs follow their part: change a field, scale the part, or change the material, bit or machine, and they are placed again. reset defaults empties them.', tags:'tab settings length height reach how many count corners holes pinned automatic parametric tab size reset defaults all automatic' },
            { kind:'op', name:'loose pieces', body:'an outline that cuts through frees the part, and the piece inside every hole it cuts. with no tab it can catch the bit and fly. concerns and the cut checklist name each one; auto tabs hold them (hold inside pieces, also a button on the concern), or screw them down where the bit does not go. never reach in while the router turns.', tags:'loose pieces cut free through no tabs fly thrown slug hole inside piece retain hold down screw' },
            { kind:'run', name:'windows', body:'control runs in Chrome or Edge on Windows too. quit ShopBot 3 first: the box takes one program at a time. press disconnect (or close the tab) before going back to ShopBot 3. if Chrome lists no port for the box, check the box is on and its cable in, quit ShopBot 3, and press connect again.', tags:'windows pc com port com3 shopbot 3 chrome edge one program driver' },
            { kind:'run', name:'windows laptop', body:'your own Windows laptop (no ShopBot software): give the box a driver once with Zadig (zadig.akeo.ie): Options › List All Devices, pick V204ShopBot (USB ID 10C4 83C4), set WinUSB, Replace Driver. never on a PC that runs ShopBot 3.', tags:'windows laptop zadig winusb driver student usb' },
            { kind:'run', name:'disconnect', body:'lets go of the box (outputs off), so another program can use it. connect again and swarf offers to keep your zero.', tags:'disconnect release box com port shopbot 3 reconnect' },
            { kind:'run', name:'e-stop', body:'the red floor button. swarf stops the machine at once, switches the router off and lets go of it; press connect when the machine is safe. machine setup\'s that\'s the e-stop sets which input it is on.', tags:'e-stop emergency stop red button floor input disconnect safety' },
            { kind:'run', name:'router test', body:'the small router button in the jog pad: asks first, sounds a warning, then runs the router until you press it again, any key, the e-stop or 60 s. nothing moves while it runs.', tags:'router test spindle on off button red' },
            { kind:'run', name:'air cut speed', body:'while an air cut runs: a slider from 50 to 400 %. 100 % is the speed it will cut at. corners still slow down and the machine\'s speed limits hold. each air cut starts at 75 %, quieter on the machine.', tags:'air cut speed faster slower slider accelerator rate fast forward test run' },
            { kind:'run', name:'feed override', body:'while a job runs: −5% / +5% from 50 to 150 %, on cutting moves only, never past the machine\'s top speed. each job starts at 100 %.', tags:'feed override speed faster slower percent 5' },
            { kind:'app', name:'inches', body:'mm | in at the top left (or setup › preferences › units) switches every number swarf shows, control\'s jog step, speed and position too. type 3/4, 1 1/2\", 0.75 in or 19 mm in any length field. control runs .sbp files written in inches. a fraction with no unit is inches even in mm (3/4 is 19.05 mm), and swarf says so; for part of a millimeter type 0.75 or 3/4 mm.', tags:'inches inch mm units fraction convert' },
            { kind:'app', name:'save project (.swarf)', body:'file › save project (.swarf), or ⌘S: one file with the parts, drawings, tex marks, tabs, steps, board, material, bits, machine and units. the machine zero never goes in it: a reopened job asks for its zero.', tags:'save project swarf file keep everything cmd-s' },
            { kind:'app', name:'import a part', body:'import, or drop a file on the bed. STL is read Z up, as drawn. an STL has no units: a card shows the likeliest reading already picked and the size each way; press done, or pick another. OBJ is read Y up, as Rhino and Blender write it, so the part lies flat. a card then says its size and which face is up: on its edge, pick Z up and it turns in place (undo turns it back). a drawing (DXF, SVG, AI, PDF) lies flat on the bed, whatever height a DXF was drawn at; curves at several heights are projected flat. a shape drawn twice comes in once, and a file of several objects comes in grouped. type its thickness, then make parts.', tags:'import open file stl obj dxf svg ai pdf rhino blender y up z up on its edge which way up flat floating elevation heights projected curves thickness' },
            { kind:'app', name:'open project', body:'drop a .swarf file on the bed, use file › open project, or double-click it once swarf is installed. a bit or machine this computer lacks is added, and swarf says so.', tags:'open project swarf file another computer drag drop double-click' },
            { kind:'app', name:'.swarf or .kmz', body:'.swarf keeps everything; .kmz opens in Kiri:Moto. file › save for Kiri:Moto (.kmz) writes the parts, machine and steps as Kiri:Moto reads them, less the tex steps (Kiri:Moto has no texture step). a skin, sounds and other choices of this computer stay on it, in both.', tags:'kmz kiri moto export workspace swarf file which' },
            { kind:'app', name:'the shop\'s bits', body:'1/4 straight 48-005, 1/4 up-cut 52-910, 1/4 down-cut 57-910, 1/2 straight 48-072, in bits. in wood they cut with the shop\'s own numbers (120 in/min, 1/8 in a pass, 12,000 rpm).', tags:'bits tools shop upcut downcut straight part number feeds' },
            { kind:'run', name:'keep the zero', body:'a zero you set stays with the board. toolpaths made again in cam keep it with no press if they zero at the same place (corner or center) on the same bit. after another file, a test cut, a reconnect or a reload, one press of use the zero from (with the day and time it was set) brings it back. it is never offered for another place, or after 12 hours; Z is dropped after a bit change, the whole zero after a box restart. a kept zero is swarf assuming the board and the bit have not moved: if either did, press the board moved or the bit was changed or reseated under the program, and zero that again.', tags:'zero keep reuse reload reconnect moved reseated' },
            { kind:'run', name:'search down', body:'on the z plate card: how far the bit comes down looking for the plate, 150 mm unless you lower it (10 to 150 mm).', tags:'z plate search down distance touch off' },
            { kind:'app', name:'undo', body:'edit › undo, or ⌘Z (Ctrl+Z): takes back the last change to the parts (a move, turn, resize, mirror, copy, delete, or leaving one out of the run), the tabs, the steps (added, deleted or a number typed) or the material. deleted parts come back for the last 8 deletes, fewer when the parts are very big. a new part laid out with the others, a .swarf opened and file › new start it over. edit › redo, or ⇧⌘Z, puts it back.', tags:'undo redo take back cmd-z ctrl-z mistake edit menu' },
            { kind:'app', name:'select all', body:'edit › select all, or ⌘A: picks every part on the bed, to move, size or delete them together. edit › delete, or the delete key, removes the picked parts (undo brings them back); with nothing picked it does nothing.', tags:'select all pick every part delete edit menu cmd-a' },
            { kind:'app', name:'export', body:'export (in the row, or file › export the machine file) makes the file the machine runs: name it, read how long it takes, how big it is, which bit and which material, and press save name.sbp. save the project too (.swarf) keeps the parts and steps to open again, and leaves the card open for the machine file. the file carries the concerns still open when it was saved, and control shows them when it is opened on its own.', tags:'export save sbp file machine file gcode shopbot file' },
            { kind:'app', name:'simulate', body:'watch the bit cut the board before the machine does. space plays and pauses; speed is times the real cut: 10× plays a 10 min cut in 1 min, max as fast as this computer draws. the lit one is playing, and this computer remembers it. done says how much of the cut has run. the view frames the board beside the steps panel, looking down; F frames it again.', tags:'simulate simulator simulation play pause speed done preview real time how fast too fast slow seconds frame max 10x 50x' },
            { kind:'app', name:'board size', body:'off unless setup › preferences › board size is ticked (on this computer). then under material, board size: the width, depth and thickness of the board you have. the board shows on the bed, the parts sit in its middle on its bottom, and the paths cut from its top: the top is cut down to the parts, and X 0, Y 0 is the front-left corner of the board. a concern says when the parts do not fit. on / off keeps the numbers, the x removes them.', tags:'board size stock blank material size block fit width depth thickness sheet' },
            { kind:'app', name:'separate the parts', body:"one file can bring several parts at once: an STL holding several solids comes in as one part, and a file's objects can come in grouped. right-click it › separate the parts: each solid becomes its own part where it sat (named -1, -2, ...), or the grouped parts move on their own. then pick, move, cut or delete each alone. a hollow inside a solid stays with that solid. solids side by side at different heights (a standing file laid flat, a plate raised a little) are separated without asking, each onto the bed, on import or after a turn: cut as one part they would not reach their bottoms. one undo puts it back as it was.", tags:'separate the parts ungroup split explode several parts one file stl solids bodies pieces group isolate delete one heights level raised tabs below bed lay flat' },
            { kind:'app', name:'copies', body:'edit › copies, or right-click a part › copies: how many across, how many back, and the gap between them (12 mm to start). the count includes the part you have. they stay on the bed: the card says if they run off it or land on another part, and make waits until they fit. tabs and marks come with each copy. one undo takes them all back.', tags:'copies copy rows columns grid array nest sheet of parts many repeat across back gap duplicate' },
            { kind:'app', name:'fit to part', body:'view › fit to part, or F: brings the parts into view (in simulate, the board). a part sized or brought in so small that it would be under a fifth of the view is framed by itself.', tags:'fit frame zoom to part view small dot lost where is my part' },
            { kind:'app', name:'step boxes', body:'in simulate, the checkbox beside each step shows or hides that step\'s paths.', tags:'step boxes checkbox checkboxes show hide paths each step simulate simulator' },
            { kind:'app', name:'machine view', body:'simulate › machine shows the ShopBot around the board as it cuts. bed slides on: the bed slides under the gantry, as on the shop\'s ShopBot; off: the bed holds still and the gantry moves.', tags:'machine view bed slides gantry shopbot simulate simulator' },
            { kind:'app', name:'chips', body:'simulate › chips throws chips off the bit as it cuts and leaves them on the bed, tinted by the material. the swarf skin only (view › skin).', tags:'chips dust sawdust simulate simulator' },
            { kind:'app', name:'lightstreams', body:'simulate › lightstreams draws a ribbon behind the bit, so you can see where it has been: red light in the swarf skin, a glass tube in wet plastic, a barber pole in classic.', tags:'lightstreams lightstream ribbon trail red glass barber pole path simulate simulator' },
            { kind:'app', name:'view', body:'cam: F fits the parts in view. drag turns the view, shift-drag (or right-drag) pans, and the wheel zooms toward the cursor.', tags:'view fit zoom pan orbit turn rotate mouse wheel camera f key' },
            { kind:'app', name:'keys', body:'⌘Z undo, ⇧⌘Z redo, ⌘A select all, ⌘S save project, delete removes the picked parts, F fits them in view. tab walks the menus and the step row; enter or space presses. in draw and tex, hover a tool to see its key.', tags:'keys keyboard shortcuts tab focus enter space' },
            { kind:'op', name:'rough', body:'the first pass: it clears most of the wood in flat layers above the part, fast and deep, and leaves a little for contour to finish.', tags:'roughing clearing bulk first pass' },
            { kind:'op', name:'contour', body:'a smooth pass over a curved top after rough, following the surface at a fine stepover: 5–15 % of the bit\'s width is typical. pattern on its card: lines (at the angle you type), cross (lines both ways) or perimeter (rings from the edge in). it is also the step that shapes a chamfer or round top edge.', tags:'contouring finishing surface curved pattern lines cross perimeter rings angle chamfer round edge' },
            { kind:'op', name:'outline', body:"cuts the part free from the board along its outside edge. usually the last step. add tabs so the part doesn't fly out. it goes 0.3 mm past the board's bottom into the spoilboard (top & bottom › through), so a board a little thicker than typed is still cut free. every pass is full width: the feed on its card is the speed the file runs.", tags:'outline cutout silhouette through spoilboard skin feed' },
            { kind:'op', name:'engrave faces', body:'add the engrave step (it starts with the 60° V-bit), then click faces on the part: a click takes the whole face under it, a second click drops it. with a v-bit the faces are v-carved: sharp corners, never deeper than a recess floor. with a straight or ball bit the faces are cleared down to. done picking, or esc, ends picking; change faces picks again.', tags:'engrave v-bit vbit v carve recess faces pick select surface letters logo sign' },
            { kind:'op', name:'pocket', body:'clears flat-bottomed hollows: trays, recesses, a sunk hole. adding the step starts picking: click the floor of the recess and swarf clears down to it, inside its walls. pick floor on the card picks again. a flat part has no floor to pick: the card\'s pocket in tex button opens tex with inlay picked, where you drag the shape and type the depth.', tags:'pocket cavity tray depth recess flat inlay' },
            { kind:'param', name:'stepover', body:'how far the bit moves sideways between passes, as a share of its width: the step card says 40 % of bit. swarf starts wood, foam and plastic at 30–45 %. wider cuts faster and works the bit harder.', tags:'stepover sideways pass spacing percent of bit' },
            { kind:'param', name:'step-down', body:'how deep each pass cuts, in mm or inches as mm | in says (type 1/8 or 3 mm). swarf keeps every preset under half the bit\'s width, which is careful for wood. deeper than the bit is wide and its flutes cannot clear the chips.', tags:'depth of cut step down stepdown doc layer pass' },
            { kind:'param', name:'clear faces', body:'on rough\'s card, ticked unless you untick it: rough adds a pass on every flat floor between its step-downs, so a shallow engraved line or a step in the top is cut, not left standing.', tags:'clear faces flats flat floor engraving engraved line shallow rough misses skipped' },
            { kind:'param', name:'feed rate', body:'how fast the bit moves through the wood: mm/min, or in/min when mm | in says in. when in doubt: slower is safer.', tags:'feed feedrate mm/min in/min cutting speed' },
            { kind:'param', name:'plunge rate', body:'how fast the tool drives down into material. usually 30–50% of feed rate. too fast snaps end-mills.', tags:'plunge plungerate descent' },
            { kind:'param', name:'speed', body:'under the material: start is the safe numbers every step begins with; ¼, ½ and ¾ to max and max move rpm, feed, plunge and step-down together toward the most swarf works out for the bit and the machine, never past the machine. the line under it shows the numbers the steps of each bit get. go up one step at a time and listen. tick carbide beside the bit of a step, or in the bits list: a carbide bit starts faster and goes higher. its flutes are in the bits list; on the MR-1 an end mill counts as 4-flute unless it says. the project keeps the speed; the fields of each step can still be typed after: such a step is custom, keeps its numbers when the speed changes, and use the speed sets it back.', tags:'speed faster ceiling max start ramp carbide hss flutes' },
            { kind:'param', name:'spindle speed', body:'RPM of the cutter. it follows the material and the tool width, not a fixed number — a wider tool at the same RPM cuts faster at its edge, so it has to slow down. the MR-1 tops out at 8000. on the ShopBot the router is set by hand on its dial, 1 (10,000 rpm) to 5 (21,000); the cut card names the setting the file asks for.', tags:'spindle rpm cutter speed' },
            { kind:'param', name:'ease down', body:'ramp into the cut at an angle instead of plunging straight down. easier on the tool, especially for end-mills with no center cut. on by default, and the material sets the angle: a shallow one for hard wood, up to 10 degrees for foam.', tags:'ease down ramp helix descent' },
            { kind:'param', name:'depth first', body:'advanced: cut each area to its full depth before moving to the next, instead of one layer across every area at a time.', tags:'depth first order strategy advanced' },
            { kind:'param', name:'tab', body:"small uncut bridge of stock that holds the part during the outline cut so it doesn't shift or fly out. break/sand off after.", tags:'tab tabs holding bridge' },
            { kind:'param', name:'material', body:'what you are cutting. the material row at the top of steps sets the feed, plunge, speed, step-down, stepover and ramp angle for every step, and tints the board and chips. its numbers are careful starting points.', tags:'material stock feeds speeds preset palette' },
            { kind:'param', name:'stock', body:'the board on the machine\'s bed. swarf sizes it to the parts; advanced lets you size it yourself.', tags:'stock material block bed' },
            { kind:'param', name:'z top / z bottom', body:'advanced: the top and bottom heights the steps cut between.', tags:'z top bottom bounds height advanced' },
            { kind:'param', name:'z clearance', body:'advanced: how high the bit lifts above the board between cuts. high enough to clear screws and clamps; low enough not to waste time.', tags:'z clearance retract rapid lift advanced' },
            { kind:'tool', name:'end-mill', body:'a flat-bottomed bit, the workhorse (the step card calls it end, as in end 1/4). fewer flutes clear chips better in wood and plastic; the shop\'s ShopBot bits are 2-flute.', tags:'endmill flat cutter mill flutes' },
            { kind:'tool', name:'ball-end', body:'spherical tip. for 3D contour finishing on curved surfaces. leaves a cusp pattern proportional to stepover.', tags:'ballend spherical 3d finishing' },
            { kind:'tool', name:'v-bit', body:'conical cutter for engraving and chamfering. depth controls the line width.', tags:'vbit cone engraving chamfer' },
            { kind:'tool', name:'drill', body:'plunges straight down to make holes.', tags:'drill bit hole plunge' },
            { kind:'op', name:'drill step', body:"add a step › drill finds the round holes in the parts, drawn or modeled, that are the bit's size (up to 0.4 mm under it comes out the bit's size), and pecks down to the bottom of the board with the router on. a hole bigger than the bit is not drilled, and concerns says so: it needs an outline or a pocket. no round holes: concerns says that too. advanced can pick holes by hand.", tags:'drill peck holes circle round drawn bigger than the bit' },
            { kind:'op', name:'leave', body:'on an outline step: wood the first passes leave on the part. 0 leaves none. with a last pass it comes off at the end; without one the part stays that much oversize.', tags:'leave allowance oversize outline finish' },
            { kind:'op', name:'last pass', body:'on an outline step: one more time round at the whole depth, at the true size, for a clean edge. leave about 1/2 mm for it. tabs stay in both passes, so the part is still held: a part with no tabs would be skimmed loose.', tags:'last pass finish skim allowance outline tabs clean edge' },
            { kind:'coach', name:'why rough before contour', body:"rough clears the easy bulk first at a deep stepdown. then contour finishes the surface at a fine stepover. one operation can't do both jobs efficiently.", tags:'order strategy rough contour finishing' },
            { kind:'coach', name:'why stepover matters', body:'stepover sets surface finish. wide stepover = scallops between passes (rough texture). narrow stepover = smoother but slower.', tags:'stepover finish quality scallop' },
            { kind:'coach', name:'feeds and speeds', body:'rule of thumb: chip load × flutes × rpm = feed rate. use a chip load chart for your material/diameter or err slow.', tags:'feeds speeds chip load rpm' },
            { kind:'coach', name:'how to keep the part in place', body:'add tabs in the outline operation, or use double-sided tape, vacuum hold-down, or screw clamps for soft sheet stock.', tags:'workholding tabs clamping fixture' }
        ];
        function render(query) {
            const raw = (query || '').trim().toLowerCase();
            // the small words of a question ("how deep", "what bit") are dropped before matching
            const STOP = new Set(['my', 'the', 'a', 'an', 'to', 'is', 'it', 'of', 'in', 'on', 'how', 'do', 'does', 'i', 'why', 'what', 'all', 'and', 'or', 'mm', 'for', 'with', 'can', 'cant', "can't", 'wont', "won't"]);
            const kept = raw.split(/\s+/).filter(w => w && !STOP.has(w.replace(/[^a-z0-9'-]/g, ''))).join(' ');
            const q = kept || raw;
            // the phrase as typed counts too, for a name with a small word in it ("add a step")
            const phrases = kept && kept !== raw ? [raw, kept] : [q];
            // what students also ask an entry as, in their own words
            const ASKED = { 'carving words': 'text words letters sign', 'material': 'plywood wood mdf acrylic',
                'import a part': 'too big wrong size 25.4 tiny huge', 'inches': 'too big wrong size 25.4',
                'feeds and speeds': 'burn burns burning burnt tearout tear-out grain fuzzy', 'right-click': 'two sides flip turn over back side',
                'bits': 'broken snapped dull', 'step-down': 'deep', 'contour': 'rings' };
            const askedOf = e => ` ${ASKED[e.name] || ''} `;
            // a name match beats an also-asked match beats a tag match beats a body match ("tex" never lists
            // draw first, "tab" table corners); whole words before parts of words; ties keep the index's order.
            // An advanced-only entry gives way to a student's tag match ("first"
            // gives the quick start before depth first) unless its name is the whole query
            const wordIn = (s, w) => ` ${s.replace(/[^a-z0-9.'-]+/g, ' ')} `.includes(` ${w} `);
            const score = e => Math.max(...phrases.map(p => scoreAs(e, p)));
            const scoreAs = (e, q) => {
                const n = e.name.toLowerCase();
                if (n === q || n === q + 's') return 100;
                const adv = e.body.startsWith('advanced') ? 45 : 0;
                if (wordIn(n, q)) return (n.startsWith(q) ? 85 : 75) - adv;
                if (askedOf(e).includes(` ${q} `)) return 70;
                if (n.startsWith(q)) return 60 - adv;
                if (n.includes(q)) return 50 - adv;
                const t = ` ${e.tags.toLowerCase()} `;
                if (t.includes(` ${q} `)) return 40;
                if (t.includes(q)) return 20;
                const b = e.body.toLowerCase();
                return wordIn(b, q) ? 2 : b.includes(q) ? 1 : 0;
            };
            // a student's own words ("my part moved", "stuck", "mm to inches" find
            // something): when the phrase is in no entry, each word counts, read as the app says it
            const SAY = { moved: 'move', moving: 'move', drag: 'move', dragged: 'move', stuck: 'pause', frozen: 'pause', jammed: 'reset',
                inches: 'units', inch: 'units', millimeters: 'units', convert: 'units', metric: 'units', imperial: 'units',
                undo: 'undo', back: 'undo', clamp: 'tabs', hold: 'tabs', loose: 'tabs', fly: 'tabs', speed: 'feed', fast: 'feed', slow: 'feed',
                deep: 'depth', depth: 'step-down', zero: 'zero', origin: 'zero', start: 'zero', save: 'save', bend: 'pierce', kerf: 'pierce', plug: 'inlay', ignore: 'leave a part out', skip: 'leave a part out', exclude: 'leave a part out',
                pattern: 'texture', carve: 'carve', engrave: 'engrave', text: 'text', letters: 'text', bit: 'bit', router: 'router', estop: 'e-stop' };
            const words = raw.split(/[^a-z0-9.-]+/).filter(w => w.length > 1 && !STOP.has(w)).map(w => SAY[w] || w);
            const scoreAll = e => score(e) || (words.length > 1 || words[0] !== q ? words.reduce((t, w) => t + (q === w ? 0 : scoreWord(e, w)), 0) : 0);
            // whole words first: a word in the name, then also-asked, then the tags, then the parts of words
            const scoreWord = (e, w) => {
                const n = e.name.toLowerCase(), t = e.tags.toLowerCase(), b = e.body.toLowerCase();
                return wordIn(n, w) ? 30 : askedOf(e).includes(` ${w} `) ? 25 : wordIn(t, w) ? 20 : n.includes(w) ? 12 : t.includes(w) ? 8 : wordIn(b, w) ? 2 : b.includes(w) ? 1 : 0;
            };
            const matches = !q ? INDEX : INDEX.map((e, i) => ({ e, i, s: scoreAll(e) })).filter(x => x.s > 0)
                .sort((a, b) => b.s - a.s || a.i - b.i).map(x => x.e);
            if (matches.length === 0) {
                results.innerHTML = '<div class="swarf-help-empty"><p>no matches.</p><p>try a control name, a parameter, or a phrase like &ldquo;why rough&rdquo;.</p></div>';
                return;
            }
            results.innerHTML = matches.map(e =>
                `<div class="swarf-result"><span class="swarf-result-kind ${e.kind}">${({ app: 'swarf', run: 'control', op: 'step', param: 'setting', coach: 'how to', tool: 'bit' })[e.kind] || e.kind}</span><strong>${e.name}</strong><p>${e.body}</p></div>`
            ).join('');
        }
        // only a changed search redraws: the keyup of the Enter that opened help on an entry kept its mark
        let shown = '';
        const show = v => { if (v === shown) return; shown = v; render(v); };
        input.addEventListener('keyup', () => show(input.value));
        input.addEventListener('input', () => show(input.value));
        render('');

        // help floats beside the work (no modal over the work):
        // a non-modal card the student keeps open while picking parts on the bed. Dragged by its
        // top bar, kept where it was put (per browser), kept on screen, closed by × or Escape.
        const card = document.getElementById('swarf-help-float');
        const grip = document.getElementById('swarf-help-grip');
        const shut = document.getElementById('swarf-help-close');
        if (!card || !grip) return;
        const POS = 'swarf.help.pos';
        const saved = () => { try { const p = JSON.parse(localStorage.getItem(POS) || 'null'); return p && isFinite(p.left) && isFinite(p.top) ? p : null; } catch (e) { return null; } };
        const keep = () => { try { localStorage.setItem(POS, JSON.stringify({ left: Math.round(card.offsetLeft), top: Math.round(card.offsetTop) })); } catch (e) { /* private window: not kept */ } };
        // on screen whatever the window does: it goes where it was put (at least 240 px of it below its
        // top) and its list grows down only as far as the window's foot
        const place = (left, top) => {
            const w = card.offsetWidth || 380, pad = 8;
            const L = Math.max(pad, Math.min(left, window.innerWidth - w - pad));
            const T = Math.max(pad, Math.min(top, window.innerHeight - 240 - pad));
            card.style.left = Math.round(L) + 'px';
            card.style.top = Math.round(T) + 'px';
            card.style.maxHeight = Math.round(Math.max(120, Math.min(window.innerHeight * 0.72, window.innerHeight - T - pad))) + 'px';
        };
        // first time: at the right edge under the right rail and the concerns pill, off the bed's middle
        // where parts land (the steps column has the left); on a short window, under the step bar
        const first = () => {
            const box = id => { const e = document.getElementById(id); return e && e.offsetParent !== null ? e.getBoundingClientRect() : null; };
            const mt = box('mode-tools'), bar = mt ? mt.bottom + 10 : 92;
            const under = Math.max(bar, ...[box('swarf-right-rail'), box('swarf-concerns')].filter(r => r && r.height > 4).map(r => r.bottom + 8));
            return { left: window.innerWidth - (card.offsetWidth || 380) - 16, top: window.innerHeight - under >= 240 ? under : bar };
        };
        let back = null, eatEsc = false;
        const isOpen = () => !card.hidden;
        function close() {
            if (!isOpen()) return;
            const inside = card.contains(document.activeElement);
            card.hidden = true;
            if (back && back.isConnected && (inside || document.activeElement === document.body)) {
                try { back.focus({ preventScroll: true }); } catch (e) { /* gone */ }
            }
            back = null;
        }
        // open(name): with an entry's name it lands on that entry, its search in the field
        function open(name) {
            const was = isOpen();
            const a = document.activeElement;
            if (!was) back = a && a !== document.body && !card.contains(a) ? a : null;
            card.hidden = false;
            if (!was) { const p = saved() || first(); place(p.left, p.top); }
            const q = typeof name === 'string' ? name : '';
            if (q || !was) { input.value = shown = q; render(q); }
            results.scrollTop = 0;
            const hit = q && [...results.querySelectorAll('.swarf-result')].find(r => (r.querySelector('strong')?.textContent || '').toLowerCase() === q.toLowerCase());
            results.querySelectorAll('.swarf-result-hit').forEach(r => r.classList.remove('swarf-result-hit'));
            if (hit) { hit.classList.add('swarf-result-hit'); hit.scrollIntoView({ block: 'nearest' }); }
            try { input.focus({ preventScroll: true }); if (!q) input.select(); } catch (e) { /* hidden */ }
        }
        shut.addEventListener('click', ev => { ev.stopPropagation(); close(); });
        // drag by the top bar, mouse or touch (pointer events); the close button is not a handle
        let drag = null;
        grip.addEventListener('pointerdown', ev => {
            if (ev.button !== 0 || ev.target.closest('#swarf-help-close')) return;
            drag = { x: ev.clientX - card.offsetLeft, y: ev.clientY - card.offsetTop, id: ev.pointerId };
            try { grip.setPointerCapture(ev.pointerId); } catch (e) { /* no capture */ }
            card.classList.add('swarf-help-moving');
            ev.preventDefault();
        });
        grip.addEventListener('pointermove', ev => { if (drag && ev.pointerId === drag.id) place(ev.clientX - drag.x, ev.clientY - drag.y); });
        const drop = ev => {
            if (!drag || ev.pointerId !== drag.id) return;
            drag = null;
            card.classList.remove('swarf-help-moving');
            keep();
        };
        grip.addEventListener('pointerup', drop);
        grip.addEventListener('pointercancel', drop);
        window.addEventListener('resize', () => { if (isOpen()) place(card.offsetLeft, card.offsetTop); });
        // keys inside help stay in help: Escape closes it (Kiri's own Escape runs on keyup and would
        // deselect the part, so that keyup is eaten), Delete and ⌘A never reach the bed's part
        // with control open nothing is held back (help over a running cut must not eat the
        // Escape and Delete that pause it); control's own keys come first, help still closes on Escape
        card.addEventListener('keydown', ev => {
            const ctl = document.body.classList.contains('swarf-run-open');
            if (ev.key === 'Escape') { if (!ctl) { ev.stopPropagation(); ev.preventDefault(); eatEsc = true; } close(); return; }
            if (!ctl && (ev.key === 'Delete' || ev.key === 'Backspace' || ((ev.metaKey || ev.ctrlKey) && (ev.key === 'a' || ev.key === 'A')))) ev.stopPropagation();
        });
        window.addEventListener('keyup', ev => { if (eatEsc && ev.key === 'Escape') { eatEsc = false; ev.stopImmediatePropagation(); ev.preventDefault(); } }, true);
        window.addEventListener('blur', () => { eatEsc = false; });
        window.addEventListener('keydown', ev => { if (ev.key !== 'Escape') eatEsc = false; }, true);
        // any [data-swarf-help="entry"] in swarf (a concern's help button, a card's help link) opens it
        document.addEventListener('click', ev => {
            const a = ev.target.closest && ev.target.closest('[data-swarf-help]');
            if (!a) return;
            ev.preventDefault(); ev.stopPropagation();
            open(a.getAttribute('data-swarf-help'));
        });
        // which entry answers a concern, read from its title (the concerns list carries a help button)
        const FOR = [[/cut free with no tabs/, 'auto tabs'], [/loose piece/, 'loose pieces'], [/stepover/, 'stepover'], [/plunge/, 'plunge rate'],
            [/step-down/, 'step-down'], [/ bottom is /, 'z top / z bottom'], [/spindle/, 'spindle speed'], [/^rapids/, 'z clearance'],
            [/ thick$/, 'your board'], [/deeper than/, 'board thickness'], [/drill step|hole/, 'drill step'], [/last pass/, 'last pass'],
            [/pocket/, 'pocket'], [/bed$/, 'size card'], [/no contour step/, 'contour']];
        const forConcern = w => { const t = String(w && w.title || ''); const f = FOR.find(([re]) => re.test(t)); return f && INDEX.some(e => e.name === f[1]) ? f[1] : (w && w.help) || ''; };
        window.__swarfHelp = { open, close, isOpen, forConcern };
        // the concerns drew before help was here: again, with their help buttons
        try { if (window.__swarfConcernsNow) window.__swarfConcernsNow(); } catch (e) { /* not yet */ }
    })();

    $('file-new').onclick = (ev) => { ev.stopPropagation(); settingsOps.new_workspace() };
    // swarf: .swarf projects (web/kiri/swarf-file.js), loaded here too when a page's own index lacks the tag
    if (!self.SwarfFile && !document.querySelector('script[src*="swarf-file.js"]')) {
        const s = document.createElement('script'); s.src = 'swarf-file.js'; document.body.appendChild(s);
    }
    $('file-recent').onclick = () => { api.modal.show('files') };
    $('file-import').onclick = (ev) => { api.event.import(ev); };
    $('view-top').onclick = space.view.top;
    $('view-home').onclick = space.view.home;

    $('unrotate').onclick = () => {
        api.widgets.for(w => w.unrotate());
        selection.update_info();
    };

    // attach button handlers to support targets
    for (let btn of ["don8pt","don8gh","don8pp"]) {
        $(btn).onclick = (ev) => {
            window.open(ev.target.children[0].href);
        }
    }

    // rotation buttons
    let d = (Math.PI / 180);
    $('rot_x_lt').onclick = () => { selection.rotate(-d * $('rot_x').value,0,0) };
    $('rot_x_gt').onclick = () => { selection.rotate( d * $('rot_x').value,0,0) };
    $('rot_y_lt').onclick = () => { selection.rotate(0,-d * $('rot_y').value,0) };
    $('rot_y_gt').onclick = () => { selection.rotate(0, d * $('rot_y').value,0) };
    $('rot_z_lt').onclick = () => { selection.rotate(0,0, d * $('rot_z').value) };
    $('rot_z_gt').onclick = () => { selection.rotate(0,0,-d * $('rot_z').value) };

    // rendering options
    $('render-edges').onclick = () => {
        api.view.set_edges({ toggle: true });
        api.conf.save()
    };
    $('render-ghost').onclick = () => {
        const opacity = api.view.is_arrange() ? 0.4 : 0.25;
        api.view.set_wireframe(false);
        api.visuals.set_opacity(opacity);
        // Also save to old key for backwards compatibility
        api.local.set('model.wireframe.opacity', opacity);
        api.conf.save();
    };
    $('render-wire').onclick = () => {
        api.view.set_wireframe(true, 0, api.space.is_dark() ? 0.25 : 0.5);
        api.visuals.set_opacity(0.25);
        api.conf.save();
    };
    $('render-solid').onclick = () => {
        api.view.set_wireframe(false);
        api.visuals.set_opacity(1.0);
        // Also save to old key for backwards compatibility
        api.local.set('model.wireframe.opacity', 1.0);
        api.conf.save();
    };
    $('mesh-export-stl').onclick = () => { settingsOps.export_objects('stl') };
    $('mesh-export-obj').onclick = () => { settingsOps.export_objects('obj') };
    $('mesh-merge').onclick = selection.merge;
    $('mesh-split').onclick = selection.isolateBodies;
    $('context-duplicate').onclick = selection.duplicate;
    $('context-mirror').onclick = selection.mirror;
    // swarf: move panel wiring. Mirrors rotate-panel: chevrons translate
    // by the value in the input; 'center' zeros XY so the widget snaps to
    // platform center. Move defaults to 10mm per click (vs rotate's 90°).
    if ($('context-move-panel')) {
        $('context-move-panel').onclick = () => toggleSelectionPanel('panel-move');
        $('panel-move-close').onmousedown = (ev) => { ev.stopPropagation(); };
        $('panel-move-close').onclick = (ev) => { ev.stopPropagation(); hideSelectionPanel('panel-move'); };
        // the step is a length in the cam units (3/4, 1/2 in, 10 mm); it keeps its length
        // when the units change; one swarf cannot read, or past the bed, moves nothing
        const movL = self.SwarfLength;
        const movMm = id => {
            const el = $(id), mm = movL ? movL.parse(el.value) : parseFloat(el.value);
            const dev = api.conf.get().device || {}, top = Math.max(dev.bedWidth || 0, dev.bedDepth || 0) || Infinity;
            if (!(mm > 0 && mm <= top)) {
                api.show.alert(`A move step is a length above 0${top < Infinity ? `, up to ${movL ? movL.say(top) : top + ' mm'}` : ''}, like 1/2 in or 10 mm.`, 5);
                if (el.dataset.mm) el.value = movL ? movL.show(+el.dataset.mm) : el.dataset.mm;
                return 0;
            }
            el.dataset.mm = mm;
            return mm;
        };
        for (const id of ['mov_x', 'mov_y']) {
            const el = $(id);
            el.dataset.mm = 10;
            el.title = `${id === 'mov_x' ? 'X' : 'Y'} step: a length like 1/2 in or 10 mm`;
            el.addEventListener('keydown', ev => ev.stopPropagation());
            el.addEventListener('change', () => movMm(id));
        }
        api.event.on('units.set', () => { for (const id of ['mov_x', 'mov_y']) { const el = $(id); if (el && movL) el.value = movL.show(+el.dataset.mm || 10); } });
        if (movL && movL.unit() === 'in') for (const id of ['mov_x', 'mov_y']) $(id).value = movL.show(10);
        $('mov_x_lt').onclick = () => { selection.move(-movMm('mov_x'), 0, 0); };
        $('mov_x_gt').onclick = () => { selection.move( movMm('mov_x'), 0, 0); };
        $('mov_y_lt').onclick = () => { selection.move(0, -movMm('mov_y'), 0); };
        $('mov_y_gt').onclick = () => { selection.move(0,  movMm('mov_y'), 0); };
        $('mov_center').onclick = () => {
            // absolute move to platform origin (0,0,0). widget.move with abs=true
            // places the widget AT that world position rather than adding.
            try {
                const widgets = api.selection.widgets(true);
                if (widgets.length) {
                    const w = widgets[0];
                    selection.move(-w.track.pos.x, -w.track.pos.y, 0);
                }
            } catch (e) {}
        };
    }
    $('context-rotate-panel').onclick = () => toggleSelectionPanel('panel-rotate');
    $('context-scale-panel').onclick = () => toggleSelectionPanel('panel-scale');
    $('panel-rotate-close').onmousedown = (ev) => { ev.stopPropagation(); };
    $('panel-scale-close').onmousedown = (ev) => { ev.stopPropagation(); };
    $('panel-rotate-close').onclick = (ev) => { ev.stopPropagation(); hideSelectionPanel('panel-rotate'); };
    $('panel-scale-close').onclick = (ev) => { ev.stopPropagation(); hideSelectionPanel('panel-scale'); };
    $('context-layflat').onclick = view_tools.startLayFlat;
    $('context-lefty').onclick = view_tools.startLeftAlign;
    $('context-setfocus').onclick = () => {
        view_tools.startFocus(ev => api.space.set_focus(undefined, ev.object.point));
    };
    // $('context-contents').onclick = api.const.SPACE.view.fit;
    $('view-fit').onclick = () => (api.frame ? api.frame() : api.const.SPACE.view.fit());
    // swarf: 'wassup'/'suppopp' GridSpace support-dev element removed from mod-help; skip binding

    if ($('panel-move')) makePanelDraggable('panel-move', 'panel-move-head', 'win.move');
    makePanelDraggable('panel-rotate', 'panel-rotate-head', 'win.roate');
    makePanelDraggable('panel-scale', 'panel-scale-head', 'win.scale');

    // enable modal hiding
    $('mod-x').onclick = api.modal.hide;


    // fix file input on iOS
    try {
        if (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
            (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
                $('load-file').removeAttribute('accept');
            }
    } catch (e) {
        console.log('iOS remediation fail', e);
    }
}
