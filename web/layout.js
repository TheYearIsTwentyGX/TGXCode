// The window's arrangement — `appearance.layout` in bridge/prefs.js.
//
// Two layouts over one DOM. `classic` (Layout A) is what index.html says: the
// views along a top bar, the panes' segmented control in the conversation's
// header. `activity` (Layout B) is that page with `data-layout="activity"` on
// `.app`, which the stylesheets turn into a 60px column of the same view
// buttons down the left edge, a breadcrumb strip over the conversation and a
// side panel on its right.
//
// Most of B is CSS. What CSS cannot do is put an element in another parent, so
// the four that change parent are moved here — the same nodes, ids and
// listeners, the way paintToolbar() moves the bar's buttons:
//
//   - the search box, from the bar into the rail's head;
//   - the panes' segmented control (#conv-seg), from the header into the side
//     panel's head;
//   - the Changes list (#changes), from the transcript's row into the side
//     panel's body. Out of #conv-body it is no longer one of the columns
//     syncPaneInsets() insets the composer for, which is right: the side panel
//     runs the full height beside the composer rather than above it;
//   - the header's actions (the orchestrator switch and ⋯), from beside the
//     title into the end of the breadcrumb strip, the title being part of the
//     breadcrumb there.
//
// The bridge stamps the attribute on `.app` as it serves the page (layoutHtml
// in bridge/prefs.js), so the grid is right at the first paint. The moves run
// when this module does, a frame or so later; until then B's stylesheet hides
// the box that has not moved yet rather than showing it in the wrong place.
//
// Imports from app.js, which imports this: safe because nothing here reads an
// app.js binding at module top level, only when a function is called.

import { BOOT_PREFS } from './boot.js';
import { dom, toast } from './dom.js';
import { state } from './state.js';
import * as keys from './keys.js';
import { togglePalette } from './palette.js';
import { showServers } from './servers-pill.js';
import { hasPreviewPages, openPreviewPages, renderRail } from './app.js';

const app = document.querySelector('.app');

// Where each moved node lives in the classic layout: its parent and the sibling
// it sits before. Taken once, from the page as served, before anything moved.
const home = new Map();
function remember(node) {
    if (!home.has(node)) home.set(node, { parent: node.parentNode, before: node.nextSibling });
}

/** Whether the window is in the activity layout (Layout B). */
export const isActivity = () => app.dataset.layout === 'activity';

/**
 * Lay the window out as `appearance.layout` says: the attribute on `.app`, and
 * the four nodes into their places. Safe to call again; it moves only what is
 * not already where it belongs. The caller repaints the bar (paintToolbar),
 * which is what sorts the state pills between the column and the rail.
 */
export function applyLayout() {
    const want = BOOT_PREFS.appearance && BOOT_PREFS.appearance.layout === 'activity' ? 'activity' : 'classic';
    const was = app.dataset.layout || 'classic';
    if (want === 'activity') app.dataset.layout = 'activity';
    else delete app.dataset.layout;

    const b = want === 'activity';
    place(dom.searchWrap, b ? { parent: dom.railSearchSlot, before: null } : null);
    place(dom.convSeg, b ? { parent: dom.sideHead, before: null } : null);
    place(dom.changes, b ? { parent: dom.sideBody, before: dom.sideEmpty } : null);
    place(dom.convActions, b ? { parent: dom.convSubRow, before: null } : null);
    paintCrumbKey();
    if (want !== was) renderRail();
}

function place(node, where) {
    remember(node);
    const to = where || home.get(node);
    if (node.parentNode === to.parent && node.nextSibling === to.before) return;
    // A sibling remembered from the served page that has itself moved since
    // is no anchor any more; the end of the parent is the honest fallback.
    const before = to.before && to.before.parentNode === to.parent ? to.before : null;
    to.parent.insertBefore(node, before);
}

/** The palette's chord on the breadcrumb strip's pill — rebound in Settings, it follows. */
export function paintCrumbKey() {
    const chord = keys.label('palette.open');
    dom.crumbKKbd.textContent = chord || 'Palette';
    dom.crumbK.title = chord ? `Command palette (${chord})` : 'Command palette';
}

/**
 * The rail's chips (activity layout only): every session, the ones waiting on
 * you, the ones running. Counted by web/rail.js as it draws; this only keeps
 * which one is chosen. Not saved — it is a glance, like the search box.
 */
function chooseChip(chip) {
    state.railChip = chip;
    for (const b of dom.railChips.querySelectorAll('.rail-chip')) {
        b.setAttribute('aria-pressed', String(b.dataset.chip === chip));
    }
    renderRail();
}

/**
 * The Preview tab. The preview is a whole-window panel with pages of its own,
 * so there is nothing for a tab to hold: it brings those pages up if there are
 * any, and otherwise opens the servers pill, which is where a port is chosen.
 */
function openPreviewTab() {
    if (hasPreviewPages()) { openPreviewPages(); return; }
    if (!dom.srvWrap.hidden) { showServers(true); return; }
    toast('Nothing to preview yet. Once this session serves a port, it shows in the servers pill.', 'info');
}

export function wireLayout() {
    state.railChip = 'all';
    for (const b of dom.railChips.querySelectorAll('.rail-chip')) {
        b.addEventListener('click', () => chooseChip(b.dataset.chip));
    }
    dom.btnPreviewTab.addEventListener('click', (e) => {
        // The servers pill closes on any click outside it, this one included.
        e.stopPropagation();
        openPreviewTab();
    });
    dom.crumbK.addEventListener('click', () => togglePalette());
    applyLayout();
}
