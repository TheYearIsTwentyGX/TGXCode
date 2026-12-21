// The top bar's layout — which buttons it carries and where, and the More menu —
// and the Toolbar settings group that edits it. Moved out of app.js as it was.
//
// Imports from app.js, which imports this — safe because nothing here reads an
// app.js binding while the module evaluates, only when a function is called.
// Keep it that way: a module-level `const` built from an app.js `const` throws,
// because every module under web/settings/ evaluates before app.js's body runs.

import { BOOT_PREFS } from '../boot.js';
import { html, useRef, useState } from '../vendor/preact.js';
import { dom } from '../dom.js';
import { icon } from '../boards/parts.js';
import { showCv, showQuota } from '../quota.js';
import { dockPhoneInstalls, showPhoneInstalls } from '../phone-installs.js';
import { devBrowserShown } from '../app.js';
import { showNewMenu } from '../new-session/recent.js';
import { saveSetting } from './index.js';
import * as keys from '../keys.js';
import { isUp, present } from '../motion.js';
import { inGroups, planBar, resolveLayout } from '../bar-fit.js';
import { isActivity } from '../layout.js';

// ── the top bar's layout ─────────────────────────────────────────────────
//
// Which buttons the bar carries, in what order, which of them live in its More
// menu and which show their text — `toolbar.items` in the settings file, see
// bridge/prefs.js. The page draws none of these buttons: they are all in
// web/index.html with their listeners and badges already attached, and
// paintToolbar() only *moves* them. That is the whole trick, and the reason it
// is safe — a button in the More menu is the same node with the same id, so
// paintPanels() still lights it, its badge still counts, and the focus-mode CSS
// that hides `#btn-dash` by id still finds it.
//
// `places` is the rule bridge/prefs.js enforces as TOOLBAR_PINNED, repeated
// because a hand-edited file reaches this page before anybody has saved it:
// Settings is the way back from everything else here, so it is never hidden,
// and the quota pill is a popover anchor with Restart bridge in it, so it never
// leaves the bar. Hiding a view removes its button and nothing else — the
// shortcut on the Ctrl ladder still opens it.
const TOOLBAR = [
    { id: 'tasks', node: 'btnTaskboard', name: 'Tasks', icon: true },
    { id: 'live', node: 'btnLive', name: 'Live', icon: true },
    { id: 'dashboard', node: 'btnDash', name: 'Dashboard', icon: true },
    // Analytics, History and Drafts start in More (Layout A): the bar's views
    // are the four you watch, with their words, and these three are places you
    // go now and then. Their counts still show, added up on More's own badge.
    { id: 'analytics', node: 'btnAnalytics', name: 'Analytics', icon: true, start: 'more' },
    { id: 'history', node: 'btnNotes', name: 'History', icon: true, start: 'more' },
    { id: 'drafts', node: 'btnDrafts', name: 'Drafts', icon: true, start: 'more' },
    { id: 'schedules', node: 'btnSched', name: 'Schedules', icon: true },
    // In the More menu until somebody moves it: configuration you visit, not a
    // board you watch, and the bar is already full. `start` is where a layout
    // that has never mentioned it puts it — see toolbarLayout().
    { id: 'hooks', node: 'btnHooks', name: 'Hooks', icon: true, start: 'more' },
    // Beside Hooks, for Hooks' reason: files you visit to configure.
    // `startActivity`: where the activity layout's column puts it instead,
    // which has the height to spare that the bar has not the width for.
    { id: 'skills', node: 'btnSkills', name: 'Skills', icon: true, start: 'more', startActivity: 'bar' },
    // And the MCP servers and subagents both runtimes load, for the same reason.
    { id: 'mcp', node: 'btnMcp', name: 'MCP servers', icon: true, start: 'more', startActivity: 'bar' },
    { id: 'subagents', node: 'btnSubagents', name: 'Subagents', icon: true, start: 'more' },
    // Icon-only until somebody says otherwise, which is how it has always been
    // drawn: the one view that is not about work earns a place and not a word.
    { id: 'settings', node: 'btnSettings', name: 'Settings', icon: true, label: false,
        places: ['bar', 'more'],
        why: 'Settings can go in More, but not away — it is where hidden buttons come back from.' },
    // Absent until something went to the phone in the last day — in the More
    // menu too, where it is a row only while it has a list to open. A layout
    // saved before it existed puts it where it always sat: `before` anchors it
    // to the quota pill rather than to whatever happens to precede it here.
    // No label toggle: its text is a status, not a name.
    { id: 'phoneInstalls', node: 'piWrap', name: 'Phone installs', before: 'quota',
        note: 'Only appears while something was sent to the phone in the last day.' },
    { id: 'quota', node: 'quotaWrap', name: 'Quota',
        places: ['bar'], why: 'Always on the bar — its popover holds Restart bridge.' },
    { id: 'devbrowser', node: 'dbStatus', name: 'DevBrowser' },
];
const TOOLBAR_PLACES = [['bar', 'Bar'], ['more', 'More menu'], ['hidden', 'Hidden']];

/**
 * The saved list, resolved against the catalogue — resolveLayout() in
 * web/bar-fit.js, pure so a test can pin where a new button lands.
 *
 * @returns {Array<{def, place, label}>}
 */
function toolbarLayout() {
    const catalogue = isActivity()
        ? TOOLBAR.map(d => (d.startActivity ? { ...d, start: d.startActivity } : d)) : TOOLBAR;
    return resolveLayout(catalogue, BOOT_PREFS.toolbar && BOOT_PREFS.toolbar.items);
}

/** The layout as the settings file spells it. */
const toolbarItems = (layout) => layout.map(o => ({ id: o.def.id, place: o.place, label: o.label }));

export function paintToolbar() {
    // The chord that focuses the search box, on its right edge — rebound or
    // unbound in the keyboard settings, which repaint the toolbar on save.
    const chord = keys.label('rail.filter');
    dom.searchKbd.textContent = chord;
    dom.searchKbd.hidden = !chord;
    fit.prev = null;
    place([]);
    fitBar();
    paintConvToolbar();
}

/**
 * Put every button where the layout says, with `spill` (ids) moved into the
 * More menu ahead of whatever Settings put there.
 *
 * Moves a node only when it is not already where it belongs, so a refit that
 * lands on the same answer touches nothing — no focus lost, no mutation for
 * paintBarMore()'s observer, no box changing size for fitBar()'s.
 */
function place(spill) {
    const activity = isActivity();
    const onBar = [];
    const inMenu = [];
    const spilled = [];
    for (const { def, place: placed, label } of toolbarLayout()) {
        const node = dom[def.node];
        // Settings → DevBrowser → Show, which outranks where the pill was put:
        // off means no DevBrowser anywhere, the More menu included.
        const where = def.id === 'devbrowser' && !devBrowserShown() ? 'hidden' : placed;
        const out = where === 'bar' && spill.includes(def.id);
        if (out) spilled.push(node);
        else if (where === 'more') inMenu.push(node);
        else onBar.push(node);
        // The version badge is not in the catalogue: it is an indicator that is
        // absent unless something is behind, not a button anybody places. It
        // rides beside the quota pill, which is always on the bar, rather than
        // being left wherever the moves above happened to strand it.
        // Ahead of the phone pill when that sits right before quota, which is
        // the order the two had before the phone pill could be placed.
        if (def.id === 'quota') {
            const at = onBar.length - 1;
            onBar.splice(onBar[at - 1] === dom.piWrap ? at - 1 : at, 0, dom.cvWrap, dom.cxvWrap);
        }
        // An attribute of our own rather than `hidden`, which the quota pill
        // already uses to mean "no data yet" and must keep meaning.
        node.toggleAttribute('data-bar-hidden', where === 'hidden');
        node.toggleAttribute('data-bar-spill', out);
        if (def.icon) {
            node.classList.toggle('icon-only', !label);
            // With the text gone the title is all that is left of a name, and a
            // title is not one a screen reader reliably reads. The activity
            // layout's column is icons whatever the setting says.
            if (label && !activity) node.removeAttribute('aria-label');
            else node.setAttribute('aria-label', def.name);
        }
    }
    // Two groups on the bar (Layout A): the views as one segmented control,
    // and after the spacer the window-state pills with Settings at the end.
    // Order is kept within each; across them it no longer means anything,
    // since a view and a pill do not share a row to be ordered on.
    const views = onBar.filter(n => !isState(n) && n !== dom.btnSettings);
    const states = onBar.filter(n => isState(n));
    if (onBar.includes(dom.btnSettings)) states.push(dom.btnSettings);
    arrange(dom.barNav, views, dom.barMoreWrap);
    // The activity layout's column keeps the quota ring and Settings at its
    // foot; the pills that are words (the versions, phone installs,
    // DevBrowser) have no room in 60px and sit at the foot of the rail.
    const column = activity ? states.filter(n => n === dom.quotaWrap || n === dom.btnSettings) : states;
    arrange(dom.barState, column, null);
    arrange(dom.railState, activity ? states.filter(n => !column.includes(n)) : [], null);
    arrange(dom.barMoreMenu, [...spilled, ...inMenu], null);
    dockPhoneInstalls();
    paintBarMore();
}

/** `nodes`, in order, directly before `before` (null: at the end). */
function arrange(parent, nodes, before) {
    let ref = before;
    for (let i = nodes.length - 1; i >= 0; i--) {
        const n = nodes[i];
        if (n.parentNode !== parent || n.nextElementSibling !== ref) parent.insertBefore(n, ref);
        ref = n;
    }
}

// ── the conversation header's row ────────────────────────────────────────
//
// The buttons at the top right of an open conversation — `toolbar.conversation`
// in the settings file. The same arrangement as the top bar, smaller: the
// buttons are all in web/index.html and are only moved and marked here, so
// every painter that lights one or hides it (Restart without a process, the
// orchestrator button on a worker) goes on finding it by id.
//
// Two places, shown and hidden. Hidden is `data-bar-hidden` rather than
// `hidden`, which those painters own — and which the palette reads, so a hidden
// button's entry is still offered whenever the button would have been.
//
// Shown means one of two spots (Layout A): Changes and Terminal, the panes you
// flip between while reading, are a segmented control beside the title
// (CONV_SEG), and every other button is a row of the ⋯ menu after it. `group`
// is which of the menu's three runs a row sits in; a button moves within its
// run and not out of it, and a run with nothing showing takes its divider with
// it (transcript.css).
const CONV_TOOLBAR = [
    { id: 'orchestrator', node: 'btnOrch', name: 'Orchestrator', group: 0,
        note: 'Not on a worker, which cannot be one.' },
    { id: 'pin', node: 'btnPin', name: 'Pin', group: 0 },
    { id: 'restart', node: 'btnRestartProc', name: 'Restart process', group: 0,
        note: 'Only while the session has a live process.' },
    { id: 'checklist', node: 'btnChecklist', name: 'Checklist', group: 1 },
    { id: 'changes', node: 'btnChanges', name: 'Changes', group: 1 },
    { id: 'reviews', node: 'btnReviews', name: 'Reviews', group: 1 },
    { id: 'images', node: 'btnImages', name: 'Images', group: 1 },
    { id: 'folder', node: 'btnFolder', name: 'Open folder', group: 1 },
    { id: 'terminal', node: 'btnTerm', name: 'Terminal', group: 1, shortcut: 'terminal.toggle' },
    { id: 'archive', node: 'btnArchive', name: 'Archive', group: 2 },
    { id: 'delete', node: 'btnDelete', name: 'Delete', group: 2 },
].map(d => ({ ...d, places: ['bar', 'hidden'] }));

function convLayout() {
    return inGroups(resolveLayout(CONV_TOOLBAR, BOOT_PREFS.toolbar && BOOT_PREFS.toolbar.conversation));
}

const CONV_SEG = new Set(['changes', 'terminal']);
// The card layout's toggles (web/cards.js), one per side card the header opens,
// in the order the cards sit in — not the layout's order, which a card never
// jumps out of. Suggested and Preview are not placed buttons; the rest can still
// be hidden from Settings like any other.
const CARD_SEG = ['btnChanges', 'btnReviews', 'btnSuggested', 'btnTerm', 'btnPreviewTab'];
const CARD_SEG_IDS = new Set(['changes', 'reviews', 'terminal']);

function paintConvToolbar() {
    const groups = dom.convMoreMenu.querySelectorAll(':scope > .conv-act-group');
    const layout = convLayout();
    const cards = !isActivity();
    const inSeg = cards ? CARD_SEG_IDS : CONV_SEG;
    // Preview is not a placed button: it opens a panel rather than a pane, and
    // has nowhere else to be put, so it is always the control's last tab.
    arrange(dom.convSeg, cards ? CARD_SEG.map(k => dom[k])
        : [...layout.filter(o => CONV_SEG.has(o.def.id)).map(o => dom[o.def.node]), dom.btnPreviewTab], null);
    groups.forEach((g, n) => arrange(g, layout.filter(o => !inSeg.has(o.def.id) && o.def.group === n)
        .map(o => dom[o.def.node]), null));
    for (const { def, place: where } of layout) dom[def.node].toggleAttribute('data-bar-hidden', where === 'hidden');
    paintConvMore();
}

// The ⋯ menu's rows: what is in it and showing. Restart and the orchestrator
// button come and go with the session, so this is asked again on every change.
const convMoreRows = () => [...dom.convMoreMenu.querySelectorAll('.conv-act-group > button')]
    .filter(n => !n.hidden && !n.hasAttribute('data-bar-hidden'));

function paintConvMore() {
    const rows = convMoreRows();
    dom.convMoreWrap.hidden = !rows.length;
    if (!rows.length && !dom.convMoreMenu.hidden) showConvMore(false);
    // Lit while something it holds is (the checklist or images pane open).
    dom.convMore.classList.toggle('on', rows.some(n => n.classList.contains('on')
        && n !== dom.btnPin && n !== dom.btnArchive && n !== dom.btnOrch));
}

export function showConvMore(on) {
    if (on && dom.convMoreWrap.hidden) return;
    if (on === isUp(dom.convMoreMenu)) return;
    present(dom.convMoreMenu, on, { as: 'menu' });
    dom.convMore.setAttribute('aria-expanded', String(on));
}

function wireConvMore() {
    dom.convMore.addEventListener('click', (e) => {
        e.stopPropagation();
        showConvMore(!isUp(dom.convMoreMenu));
    });
    dom.convMore.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        e.preventDefault();
        showConvMore(true);
        const rows = convMoreRows();
        (e.key === 'ArrowDown' ? rows[0] : rows[rows.length - 1])?.focus();
    });
    dom.convMoreWrap.addEventListener('keydown', (e) => {
        if (dom.convMoreMenu.hidden) return;
        const rows = convMoreRows();
        const i = rows.indexOf(document.activeElement);
        const go = (n) => { e.preventDefault(); rows[((n % rows.length) + rows.length) % rows.length].focus(); };
        if (e.key === 'Escape') { e.stopPropagation(); showConvMore(false); dom.convMore.focus(); }
        else if (i < 0) return;
        else if (e.key === 'ArrowDown') go(i + 1);
        else if (e.key === 'ArrowUp') go(i - 1);
        else if (e.key === 'Home') go(0);
        else if (e.key === 'End') go(-1);
        else if (e.key === 'Tab') showConvMore(false);
    });
    // Choosing a row closes the menu; its own listener has already run.
    dom.convMoreMenu.addEventListener('click', (e) => {
        if (e.target.closest('button')) showConvMore(false);
    });
    document.addEventListener('click', (e) => {
        if (!dom.convMoreMenu.hidden && !e.target.closest('.conv-more-wrap')) showConvMore(false);
    });
    new MutationObserver(paintConvMore).observe(dom.convMoreMenu, {
        subtree: true, attributes: true, attributeFilter: ['hidden', 'class', 'data-bar-hidden'],
    });
}

// ── fitting the bar to the window ────────────────────────────────────────
//
// The bar's buttons do not shrink (`flex: none` in base.css): a pill squeezed
// below its content is a clipped capsule, which is what the Settings button
// was at 1440px. What gives instead is decided by planBar() in web/bar-fit.js
// — the words go first, then buttons go into More from the end — and done
// here. It is layout, not an event, so nothing animates and nothing is saved:
// Settings still says where each button lives, and a wider window puts it back.
//
// Measured with everything on the bar and full width, so a window of a given
// size always measures the same and a refit cannot feed on its own result.
// The ResizeObserver watches the bar (the window) and each item (a badge that
// grows), and runs at most once a frame.
//
// Not while More is open. A spilled button there is one somebody may be
// reaching for, and pulling it back to the bar under the pointer — because the
// menu's opening resized it — would be the worst time to tidy up. The menu
// closing asks for the fit it skipped.

const SLACK = 24;
const fit = { prev: null, prevAvail: undefined, frame: 0, pending: false };

// The window-state pills: what the machine is doing, not a place to go. They
// keep a ground of their own and stand a little apart from the view buttons.
const isState = (n) => n === dom.quotaWrap || n === dom.cvWrap || n === dom.cxvWrap
    || n === dom.piWrap || n === dom.dbStatus;

function fitBar() {
    // `hidden`, not isUp(): a menu playing its exit is still on screen.
    if (!dom.barMoreMenu.hidden) { fit.pending = true; return; }
    fit.pending = false;
    const bar = barOf();
    const focused = document.activeElement;

    if (isActivity()) { fitColumn(bar, focused); return; }
    place([]);
    bar.classList.remove('compact');
    const full = measure(bar);
    bar.classList.add('compact');
    const compact = measure(bar);

    const next = planBar({
        avail: full.avail,
        fixed: full.fixed,
        fixedCompact: compact.fixed,
        reserve: full.reserve,
        items: full.items.map(i => ({ ...i, compact: compact.items.find(c => c.id === i.id).full })),
        more: full.more,
        moreShown: !dom.barMoreWrap.hidden,
        prev: fit.prev,
        prevAvail: fit.prevAvail,
        slack: SLACK,
    });
    bar.classList.toggle('compact', next.compact);
    place(next.spill);
    fit.prev = next;
    fit.prevAvail = full.avail;
    if (focused && focused !== document.activeElement && focused.isConnected) focused.focus();
}

/**
 * fitBar() for the activity layout's column: the same plan, in heights. The
 * column has no words to give up, so there is no compact step — only buttons
 * going into More from the end when a short window runs out of height.
 */
function fitColumn(bar, focused) {
    place([]);
    bar.classList.remove('compact');
    const cs = getComputedStyle(bar);
    const gap = parseFloat(cs.rowGap) || 0;
    const avail = bar.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    const byNode = new Map(TOOLBAR.map(d => [dom[d.node], d]));
    const h = (n) => n.getBoundingClientRect().height + gap;
    let fixed = 0;
    const items = [];
    let more = 0;
    for (const n of bar.children) {
        if (!n.getClientRects().length) continue;
        const st = getComputedStyle(n);
        if (st.position === 'absolute' || st.position === 'fixed' || n.classList.contains('bar-spacer')) continue;
        if (n !== dom.barNav) { fixed += h(n); continue; }
        const inner = parseFloat(getComputedStyle(n).rowGap) || 0;
        for (const k of n.children) {
            if (!k.getClientRects().length) continue;
            const w = k.getBoundingClientRect().height + inner;
            const def = byNode.get(k);
            if (k === dom.barMoreWrap) more = w;
            else if (def) items.push({ id: def.id, full: w, compact: w, spillable: !def.places || def.places.includes('more') });
            else fixed += w;
        }
        fixed += gap;
    }
    if (!more) more = 50;
    const next = planBar({
        avail, fixed, fixedCompact: fixed, items, more,
        moreShown: !dom.barMoreWrap.hidden, prev: fit.prev, prevAvail: fit.prevAvail, slack: SLACK,
    });
    place(next.spill);
    fit.prev = next;
    fit.prevAvail = avail;
    if (focused && focused !== document.activeElement && focused.isConnected) focused.focus();
}

function scheduleFit() {
    if (fit.frame) return;
    fit.frame = requestAnimationFrame(() => { fit.frame = 0; fitBar(); });
}

const barOf = () => dom.barNav.closest('.bar');

/**
 * Widths of everything on the bar, as planBar() wants them.
 *
 * The bar holds two groups (.bar-group: the views' segmented control and the
 * state pills), and an item's cost is its width plus the gap after it in
 * whichever row it sits. A group costs its own chrome — padding, border,
 * margins and the bar's gap after it — less the one inner gap its last child
 * does not have.
 */
function measure(bar) {
    const cs = getComputedStyle(bar);
    const avail = bar.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const byNode = new Map(TOOLBAR.map(d => [dom[d.node], d]));
    const items = [];
    let fixed = 0;
    let more = 0;
    let reserve = 0;
    const px = (st, ...k) => k.reduce((n, p) => n + (parseFloat(st[p]) || 0), 0);
    const walk = (row, gap) => {
        let shown = 0;
        for (const n of row.children) {
            if (!n.getClientRects().length) continue;
            const st = getComputedStyle(n);
            // Out of flow (the sr-only live region) takes no room and no gap.
            if (st.position === 'absolute' || st.position === 'fixed') continue;
            shown++;
            // The spacer is the titlebar's drag strip (web/titlebar.js): its floor
            // is reserved rather than measured, since it grows into whatever is
            // left and its width is otherwise only the slack of this layout.
            if (n.classList.contains('bar-spacer')) {
                reserve = (parseFloat(st.minWidth) || 0) + gap;
                continue;
            }
            const margins = px(st, 'marginLeft', 'marginRight');
            if (n.classList.contains('bar-group')) {
                const inner = parseFloat(st.columnGap) || 0;
                const inside = walk(n, inner);
                fixed += margins + gap + (inside ? -inner : 0)
                    + px(st, 'paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth');
                continue;
            }
            // The search box grows into whatever is left, so it costs only what it
            // will not shrink below.
            const w = (n.classList.contains('bar-search') ? parseFloat(st.minWidth) || 0 : n.getBoundingClientRect().width)
                + margins + gap;
            const def = byNode.get(n);
            if (n === dom.barMoreWrap) more = w;
            else if (def) items.push({ id: def.id, full: w, spillable: !def.places || def.places.includes('more') });
            else fixed += w;
        }
        return shown;
    };
    const barGap = parseFloat(cs.columnGap) || 0;
    const shown = walk(bar, barGap);
    // The More button is measured only while it shows; otherwise its label's
    // width, about what "More ▾" takes, with the views' gap.
    if (!more) more = 72 + (parseFloat(getComputedStyle(dom.barNav).columnGap) || 0);
    return { avail: avail + (shown ? barGap : 0), fixed, items, more, reserve };
}

/**
 * The More button's own state, read off what is inside it.
 *
 * Its badge adds up the counts it is hiding, so putting Dashboard away does not
 * also put away the fact that something is waiting there — and it is urgent if
 * any of them is. It is lit when the open view is one of its own.
 */
function paintBarMore() {
    const inside = barMoreRows();
    dom.barMoreWrap.hidden = !inside.length;
    if (!inside.length && !dom.barMoreMenu.hidden) showBarMore(false);

    let sum = 0;
    let urgent = false;
    const parts = [];
    for (const node of inside) {
        const badge = node.querySelector('.bar-badge');
        if (!badge || badge.hidden) continue;
        const n = Number(badge.textContent) || 0;
        sum += n;
        urgent = urgent || badge.classList.contains('urgent');
        const def = TOOLBAR.find(d => dom[d.node] === node);
        if (n && def) parts.push(`${n} in ${def.name}`);
    }
    dom.barMoreBadge.hidden = !sum;
    dom.barMoreBadge.textContent = String(sum);
    dom.barMoreBadge.classList.toggle('urgent', urgent);
    dom.barMore.title = parts.length ? `More — ${parts.join(', ')}` : 'More';
    dom.barMore.classList.toggle('on', inside.some(n => n.classList.contains('on')));
}

export function showBarMore(on) {
    if (on && dom.barMoreWrap.hidden) return;
    present(dom.barMoreMenu, on, { as: 'menu' });
    dom.barMore.setAttribute('aria-expanded', String(on));
    if (on) { showQuota(false); showNewMenu(false); showCv(false); showPhoneInstalls(false); }
    // The menu keeps `hidden` off until its exit has played, so this waits a
    // frame at a time for it to go.
    else if (fit.pending) waitForClose();
}

function waitForClose() {
    if (isUp(dom.barMoreMenu)) return;   // opened again: its next close asks
    if (!dom.barMoreMenu.hidden) { requestAnimationFrame(waitForClose); return; }
    scheduleFit();
}

// `hidden` as well: the phone pill is in the menu only while it has something
// to show, and an empty one is not a row to arrow onto or a reason for ⋯.
function barMoreRows() {
    return [...dom.barMoreMenu.children].filter(n => !n.hidden && !n.hasAttribute('data-bar-hidden'));
}

// The bar's own listeners, and its first paint. A function rather than top-level
// statements so they still run where this section used to sit in app.js —
// after everything above it there has been defined — and not at import time.
export function wireToolbar() {
    dom.barMore.addEventListener('click', (e) => {
        e.stopPropagation();
        showBarMore(!isUp(dom.barMoreMenu));
    });

    dom.barMore.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        e.preventDefault();
        showBarMore(true);
        const rows = barMoreRows();
        (e.key === 'ArrowDown' ? rows[0] : rows[rows.length - 1])?.focus();
    });

    // A ring, like #new-menu. Escape is on the central ladder with the others.
    dom.barMoreMenu.addEventListener('keydown', (e) => {
        const rows = barMoreRows();
        if (!rows.length) return;
        const i = rows.indexOf(document.activeElement);
        const go = (n) => { e.preventDefault(); rows[((n % rows.length) + rows.length) % rows.length].focus(); };
        if (e.key === 'ArrowDown') go(i + 1);
        else if (e.key === 'ArrowUp') go(i - 1);
        else if (e.key === 'Home') go(0);
        else if (e.key === 'End') go(-1);
        else if (e.key === 'Tab') showBarMore(false);
    });

    // Choosing something closes the menu. The button's own listener has already run
    // by the time this bubbles here, so the view it opened is up underneath.
    dom.barMoreMenu.addEventListener('click', () => showBarMore(false));

    document.addEventListener('click', (e) => {
        if (!dom.barMoreMenu.hidden && !e.target.closest('.bar-more-wrap')) showBarMore(false);
    });

    // Every badge and every `.on` inside the menu is set by code that has never heard
    // of it — renderLive, paintPanels and the rest write to their own button — so
    // the menu watches its contents rather than asking six painters to call it.
    new MutationObserver(paintBarMore).observe(dom.barMoreMenu, {
        subtree: true, childList: true, characterData: true,
        attributes: true, attributeFilter: ['hidden', 'class', 'data-bar-hidden'],
    });

    wireConvMore();
    paintToolbar();

    const ro = new ResizeObserver(scheduleFit);
    ro.observe(barOf());
    for (const def of TOOLBAR) ro.observe(dom[def.node]);
    ro.observe(dom.cvWrap);
    ro.observe(dom.cxvWrap);
}

// ── the Toolbar settings group ───────────────────────────────────────────
//
// One row per button, in bar order: dragged or stepped into place, sent to the
// bar, the More menu or nowhere, and with its text on or off. Every change
// saves the whole list, because `toolbar.items` is one key — see the note on
// saveBinding() for why a map, or here a list, goes over whole.
//
// A Preact component inside the Toolbar card (see general.js). **The order
// during a drag is the component's, not the DOM's.** The hand-built list let a
// drag move rows with `insertBefore` and read the order back out of the DOM,
// which cannot be done to nodes Preact owns: it diffs against its last render
// and would put them back. So a drag holds an order of ids, draws from it, and
// saves it on release — the snippet editor's arrangement (web/snippets/
// settings.js), smaller. The held order is let go of once its save is over,
// success or not, so what is drawn after that is what the file says.

/** The Toolbar group's list, as a vnode for settingsCard(). */
export function renderToolbarSettings(locked) {
    return html`<${ToolbarSettings} key="toolbar" locked=${locked} />`;
}

function ToolbarSettings({ locked }) {
    // `{ id, order }` while a drag is live (`id` is the row in the air) or while
    // the save it ended in is running (`id` is null). A ref, because dragover
    // and dragend read it faster than a render lands; `redraw` draws it.
    const drag = useRef(null);
    const [, redraw] = useState(0);
    const hold = (next) => { drag.current = next; redraw(n => n + 1); };

    const saved = toolbarLayout();
    const layout = drag.current ? heldLayout(saved, drag.current.order) : saved;
    const commit = (next) => saveSetting('toolbar', 'items', toolbarItems(next));

    const onDragStart = (e, id) => {
        hold({ id, order: layout.map(o => o.def.id) });
        e.dataTransfer.effectAllowed = 'move';
        // Firefox will not start a drag without something on the transfer.
        e.dataTransfer.setData('text/plain', id);
    };

    // The row under the cursor moves as the drag goes — the snippet list's idiom.
    // Where it lands is measured off the rows on screen (reading the DOM is fine;
    // writing it is what is not), and a redraw happens only when that changed.
    const onDragOver = (e) => {
        const d = drag.current;
        if (!d || !d.id) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        const after = [...e.currentTarget.querySelectorAll('.settings-bar-row')]
            .filter(n => n.dataset.id !== d.id)
            .find((n) => {
                const box = n.getBoundingClientRect();
                return e.clientY < box.top + box.height / 2;
            });
        const order = d.order.filter(x => x !== d.id);
        const at = after ? order.indexOf(after.dataset.id) : order.length;
        order.splice(at < 0 ? order.length : at, 0, d.id);
        if (order.join() === d.order.join()) return;
        hold({ ...d, order });
    };

    // Save the order the drag ended on, if it changed. Held (with no row in the
    // air) until the save is over, so the list does not flick back to the old
    // order between the release and the file answering.
    const onDragEnd = () => {
        const d = drag.current;
        if (!d) return;
        if (d.order.join() === saved.map(o => o.def.id).join()) { hold(null); return; }
        hold({ id: null, order: d.order });
        commit(heldLayout(saved, d.order)).finally(() => hold(null));
    };

    const hasSaved = (BOOT_PREFS.toolbar.items || []).length > 0;
    return html`<div>
        <div class="settings-bar" onDragOver=${onDragOver} onDrop=${(e) => e.preventDefault()}>
            ${layout.map((o, i) => toolbarRow(o, i, layout, locked, {
                commit, onDragStart, onDragEnd,
                dragging: !!(drag.current && drag.current.id === o.def.id),
            }))}
        </div>
        ${hasSaved ? html`<div class="settings-bar-foot">
            <button class="linkish" type="button" disabled=${locked}
                onClick=${() => saveSetting('toolbar', 'items', null)}>Reset to default</button>
        </div>` : null}
    </div>`;
}

/**
 * A held order of ids, laid over the layout the file gives. Anything the held
 * order does not name goes on the end, so a row cannot vanish while held.
 */
function heldLayout(saved, order) {
    const byId = new Map(saved.map(o => [o.def.id, o]));
    const out = order.map(id => byId.get(id)).filter(Boolean);
    for (const o of saved) if (!out.includes(o)) out.push(o);
    return out;
}

/**
 * The button's own icon, copied out of the bar as a vnode — the same glyph the
 * bar shows, without a second copy of every icon here. DevBrowser's pill
 * carries a light rather than an icon; the blank keeps its name in the same
 * column as the rest.
 */
function barGlyph(def) {
    const svg = dom[def.node].querySelector('svg');
    if (!svg) return html`<span class="settings-bar-noglyph"></span>`;
    const attrs = {};
    for (const a of svg.attributes) attrs[a.name] = a.value;
    return html`<svg ...${attrs} dangerouslySetInnerHTML=${{ __html: svg.innerHTML }}></svg>`;
}

function toolbarRow(o, i, layout, locked, { commit, onDragStart, onDragEnd, dragging }) {
    const { def } = o;
    const places = def.places || TOOLBAR_PLACES.map(([v]) => v);
    const edit = (change) => {
        const next = layout.map(x => ({ ...x }));
        Object.assign(next[i], change);
        commit(next);
    };
    const move = (step) => {
        const j = i + step;
        if (j < 0 || j >= layout.length) return;
        const next = layout.slice();
        [next[i], next[j]] = [next[j], next[i]];
        commit(next);
    };

    return html`<div key=${def.id} class=${dragging ? 'settings-bar-row dragging' : 'settings-bar-row'}
        data-id=${def.id} data-place=${o.place}
        draggable=${locked ? undefined : 'true'}
        onDragStart=${(e) => onDragStart(e, def.id)}
        onDragEnd=${onDragEnd}>
        <span class="snip-grip" title="Drag to reorder">${icon('grip', 14)}</span>
        <span class="settings-bar-name">${barGlyph(def)}<span>${def.name}${def.note
            ? html`<span class="settings-bar-note">${def.note}</span>` : null}</span></span>
        ${def.icon
            ? html`<label class="settings-check settings-bar-label">
                <input type="checkbox" checked=${o.label} disabled=${locked}
                    onChange=${(e) => edit({ label: e.target.checked })} />
                <span class="settings-box"></span>
                <span>Show label</span>
            </label>`
            : html`<span class="settings-bar-label"></span>`}
        ${places.length > 1
            ? html`<select class="settings-select settings-bar-place" disabled=${locked}
                aria-label=${`Where ${def.name} goes`} title=${def.why || undefined}
                value=${o.place}
                onChange=${(e) => edit({ place: e.target.value })}>
                ${TOOLBAR_PLACES.filter(([v]) => places.includes(v)).map(([v, text]) =>
                    html`<option key=${v} value=${v}>${text}</option>`)}
            </select>`
            : html`<span class="settings-bar-fixed" title=${def.why || undefined}>Always on the bar</span>`}
        ${[-1, 1].map(step => html`<button key=${step} class="snip-move" type="button"
            disabled=${locked || (step < 0 ? i === 0 : i === layout.length - 1)}
            aria-label=${`Move ${def.name} ${step < 0 ? 'earlier' : 'later'}`}
            title=${step < 0 ? 'Earlier in the bar' : 'Later in the bar'}
            onClick=${() => move(step)}>${step < 0 ? '↑' : '↓'}</button>`)}
    </div>`;
}

// ── the Conversation toolbar settings group ──────────────────────────────
//
// One row per button, in its run: shown or hidden, and stepped up or down
// within the run. No drag — eleven rows in three runs are two clicks apart at
// most, and a drag that may not cross a run is a drag that mostly refuses.

export function renderConvToolbarSettings(locked) {
    return html`<${ConvToolbarSettings} key="conv-toolbar" locked=${locked} />`;
}

function ConvToolbarSettings({ locked }) {
    const layout = convLayout();
    const commit = (next) => saveSetting('toolbar', 'conversation',
        next.map(o => ({ id: o.def.id, place: o.place })));
    const hasSaved = (BOOT_PREFS.toolbar.conversation || []).length > 0;
    return html`<div>
        <div class="settings-bar">
            ${layout.map((o, i) => convToolbarRow(o, i, layout, locked, commit))}
        </div>
        ${hasSaved ? html`<div class="settings-bar-foot">
            <button class="linkish" type="button" disabled=${locked}
                onClick=${() => saveSetting('toolbar', 'conversation', null)}>Reset to default</button>
        </div>` : null}
    </div>`;
}

function convToolbarRow(o, i, layout, locked, commit) {
    const { def } = o;
    const sameRun = (j) => j >= 0 && j < layout.length && layout[j].def.group === def.group;
    const move = (step) => {
        if (!sameRun(i + step)) return;
        const next = layout.slice();
        [next[i], next[i + step]] = [next[i + step], next[i]];
        commit(next);
    };
    const set = (where) => commit(layout.map((x, j) => (j === i ? { ...x, place: where } : x)));
    const combo = def.shortcut && keys.label(def.shortcut);
    // The group's note says once that a hidden button stays in the palette; a
    // row adds only what is its own: where it applies, and a shortcut.
    const note = [def.note, combo ? `Also on ${combo}.` : null].filter(Boolean).join(' ');
    const start = i > 0 && layout[i - 1].def.group !== def.group;

    return html`<div key=${def.id} class=${start ? 'settings-bar-row group-start' : 'settings-bar-row'}
        data-id=${def.id} data-place=${o.place}>
        <span class="settings-bar-name">${barGlyph(def)}<span>${def.name}${note
            ? html`<span class="settings-bar-note">${note}</span>` : null}</span></span>
        <select class="settings-select settings-bar-place" disabled=${locked}
            aria-label=${`Whether ${def.name} shows`} value=${o.place}
            onChange=${(e) => set(e.target.value)}>
            <option value="bar">Shown</option>
            <option value="hidden">Hidden</option>
        </select>
        ${[-1, 1].map(step => html`<button key=${step} class="snip-move" type="button"
            disabled=${locked || !sameRun(i + step)}
            aria-label=${`Move ${def.name} ${step < 0 ? 'earlier' : 'later'}`}
            title=${step < 0 ? 'Earlier in its group' : 'Later in its group'}
            onClick=${() => move(step)}>${step < 0 ? '↑' : '↓'}</button>`)}
    </div>`;
}
