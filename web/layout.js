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
// The card layout (classic, Layout A — web/cards.js, web/css/cards.css) moves
// nodes too, from the same served page:
//
//   - the conversation's panes — Changes, Reviews, Suggested, Checklist,
//     Images, the terminal and the preview — into `#side-cards`, in that order,
//     which is the order the cards sit in whatever order they were opened in.
//     Out of #conv-body they are no longer columns syncPaneInsets() insets the
//     composer for, which is right: each is a card of its own beside the
//     conversation's.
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
import { SIDE_ORDER, cardsOn, layoutCards, paintToggles } from './cards.js';
import { paintOrchPage } from './orchestrator-page.js';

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
    place(dom.convActions, b ? { parent: dom.convSubRow, before: null } : null);
    // An orchestrator's Overview is a card of its own before the conversation,
    // and its switch is the first of the header's toggles.
    place(dom.orchPage, b ? null : { parent: dom.main, before: dom.conv });
    place(dom.orchSeg, b ? null : { parent: dom.convSeg, before: dom.btnChanges });
    if (b) {
        for (const k of SIDE_ORDER) place(dom[k], null);
        place(dom.changes, { parent: dom.sideBody, before: dom.sideEmpty });
    } else {
        for (const k of SIDE_ORDER) remember(dom[k]);
        arrange(dom.sideCards, SIDE_ORDER.map(k => dom[k]));
        unshut();
    }
    // The drawer's own word in each layout: a side card is named the way its
    // toggle is, the activity layout's panel says what the list holds.
    dom.changes.querySelector('.tasks-title').textContent = b ? 'Changed' : 'Changes';
    for (const n of [dom.changesCollapse, dom.reviewsCollapse, dom.imagesCollapse, dom.checklistCollapse,
        dom.tasksCollapse, dom.termClose]) {
        if (b) n.removeAttribute('aria-label');
        else n.setAttribute('aria-label', 'Close');
    }
    paintCrumbKey();
    paintToggles();
    // The Overview's switch is a segmented control in one layout and a toggle
    // in the other, and only this one has a strip.
    if (want !== was) paintOrchPage();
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
 * A side card is open or closed; it has no strip. The activity layout's
 * "collapsed to its strip" is left as it was saved, and only this window's copy
 * of it is cleared, so switching back finds the strips where they were.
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
 * The Preview tab. The preview is a whole-window panel with pages of its own,
 * so there is nothing for a tab to hold: it brings those pages up if there are
 * any, and otherwise opens the servers pill, which is where a port is chosen.
 */
function openPreviewTab() {
    // A side card in the card layout, so the button closes it as well.
    if (cardsOn() && state.preview.open) { showPreview(false); return; }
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
