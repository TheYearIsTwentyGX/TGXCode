// The window's arrangement — `appearance.layout` in bridge/prefs.js.
//
// Two layouts over one DOM, and in both every section of the window is a card
// (web/cards.js, web/css/cards.css). `classic` has the views along a bar across
// the top. `activity` (Layout B) has `data-layout="activity"` on `.app`, which
// the stylesheets turn into a 60px column of the same view buttons down the left
// edge, and a breadcrumb strip at the top of the conversation's card.
//
// Most of that is CSS. What CSS cannot do is put an element in another parent,
// so the ones that change parent are moved here — the same nodes, ids and
// listeners, the way paintToolbar() moves the bar's buttons.
//
// In both layouts:
//
//   - the conversation's panes — Changes, Reviews, Suggested, Checklist,
//     Images, the terminal and the preview — into `#side-cards`, in that order,
//     which is the order the cards sit in whatever order they were opened in.
//     Out of #conv-body they are no longer columns syncPaneInsets() insets the
//     composer for, which is right: each is a card of its own beside the
//     conversation's;
//   - an orchestrator's Overview, to a card of its own before the conversation,
//     and its switch, to the first of the header's toggles.
//
// In the activity layout only:
//
//   - the search box, from the bar into the rail's head;
//   - the header's actions (the card toggles and ⋯), from beside the title into
//     the end of the breadcrumb strip, the title being part of the breadcrumb
//     there.
//
// Only what is out of place is moved: a moved <iframe> reloads, and the
// preview's pages are iframes.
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
import { hasPreviewPages, openPreviewPages, renderRail, showPreview } from './app.js';
import { SIDE_ORDER, layoutCards, loadSizes, paintToggles } from './cards.js';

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
 * the nodes into their places. Safe to call again; it moves only what is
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
    place(dom.convActions, b ? { parent: dom.convSubRow, before: null } : null);
    place(dom.orchPage, { parent: dom.main, before: dom.conv });
    place(dom.orchSeg, { parent: dom.convSeg, before: dom.btnChanges });
    arrange(dom.sideCards, SIDE_ORDER.map(k => dom[k]));
    unshut();
    // A side card is named the way its toggle is.
    dom.changes.querySelector('.tasks-title').textContent = 'Changes';
    for (const n of [dom.changesCollapse, dom.reviewsCollapse, dom.imagesCollapse, dom.checklistCollapse,
        dom.tasksCollapse, dom.termClose]) {
        n.setAttribute('aria-label', 'Close');
    }
    paintCrumbKey();
    paintToggles();
    // Each layout has widths of its own (web/cards.js).
    if (want !== was) loadSizes();
    layoutCards();
    if (want !== was) renderRail();
}

/** `nodes`, in order, as the last children of `parent`, moving only what is out of place. */
function arrange(parent, nodes) {
    let ref = null;
    for (let i = nodes.length - 1; i >= 0; i--) {
        const n = nodes[i];
        if (n.parentNode !== parent || n.nextSibling !== ref) parent.insertBefore(n, ref);
        ref = n;
    }
}

/**
 * A side card is open or closed; it has no strip. A pane saved as "collapsed to
 * its strip", from before the panes were cards, opens.
 */
function unshut() {
    for (const k of ['changes', 'reviews', 'images', 'checklist']) {
        if (state[k] && state[k].shut) state[k].shut = false;
    }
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
 * The Preview toggle. It closes the preview's card if that is open, brings its
 * pages up if there are any, and otherwise opens the servers pill, which is
 * where a port is chosen.
 */
function openPreviewTab() {
    if (state.preview.open) { showPreview(false); return; }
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
