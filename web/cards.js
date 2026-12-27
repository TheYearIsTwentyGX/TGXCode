// The card layout's row: which side cards are open beside the conversation, and
// how the row shares its width between them, the conversation, an
// orchestrator's Overview and the Live Board. `appearance.layout: "classic"`
// (Layout A); web/css/cards.css is the look, and this is the arithmetic.
//
// **The side cards are the conversation's panes, not copies.** Changes,
// Reviews, Suggested, Checklist, Images, the terminal and the preview are the
// same nodes, ids, listeners and renderers they are in the activity layout.
// web/layout.js moves them into `#side-cards` in one fixed order; each pane's
// own render still decides whether it is up (`hidden`, or `.gone` on its way
// out, see slidePane in transcript/layout.js). Nothing here opens one. That is
// why the order never changes when another card opens: it is the order of the
// children, not the order of the clicks.
//
// **Watched, not called.** Seven renderers, the board, the window and the
// Overview can each change what the row holds, so rather than have every one of
// them remember to call in, an observer on the cards' `hidden` and `class` and
// one on the row's size schedule one repaint a frame. The repaint asks
// web/card-plan.js (pure) which arrangement the row is in and writes it onto
// `.main` as `data-side`, `data-conv` and `data-over`; the CSS turns those into
// flex rules, and flexbox does the shares and the 240px floors.
//
// **The user's widths.** The handles in the gaps (web/card-resize.js) change
// `sizes` below, which the repaint hands the planner as asks; the planner
// answers with a width for every card but the one that fills the row, written
// as `--conv-w`, `--over-w` and `--live-w` on `.main`, `--rail-user` on `.app`
// and a `--card-weight` on each side card. They are kept in localStorage, one
// key per card, beside the orchestrator page's splitter width: how this window
// is arranged is the window's furniture, like which drawers are shut, not a
// setting to carry to another machine, and the two instances on two ports are
// two origins, so a dev window dragged about leaves the everyday one alone.
//
// **The header's toggles.** The panes' buttons are the icon toggles beside the
// conversation's title in this layout. paintToggles() gives each its count, an
// aria-label with the count ("Changes, 5") and a tooltip saying what a click
// does ("Hide Changes (5)"). It runs after renderHeaderActions(), which writes
// the activity layout's titles over the same buttons.
//
// Imports nothing from app.js, so it is outside the app.js import cycle and safe
// to read at load.

import { dom } from './dom.js';
import { state } from './state.js';
import * as keys from './keys.js';
import { planRow, railWidth } from './card-plan.js';
import { isUp } from './motion.js';

const app = document.querySelector('.app');

/** Whether the window wears the card layout — every layout but the activity one. */
export const cardsOn = () => !!app && app.dataset.layout !== 'activity';

/**
 * The side cards, by `dom` key, in the one order they sit in: the work so far
 * (what changed, what the reviews said, what is suggested next, the agent's
 * own list, its images), then the tools (a shell, a page).
 */
export const SIDE_ORDER = ['changes', 'reviews', 'tasks', 'checklist', 'images', 'termPane', 'preview'];

/** The cards that are in the row now: not hidden, and not on their way out. */
export function openSideCards() {
    return [...dom.sideCards.children].filter(n => !n.hidden && !n.classList.contains('gone'));
}

// ── what the user dragged ────────────────────────────────────────────────

const KEY = (k) => `tgx.card.${k}`;
function readNum(k) {
    try {
        const v = Number(localStorage.getItem(KEY(k)));
        return Number.isFinite(v) && v > 0 ? v : null;
    } catch { return null; }
}
function readWeights() {
    try {
        const o = JSON.parse(localStorage.getItem(KEY('sides')) || '{}');
        return o && typeof o === 'object' ? o : {};
    } catch { return {}; }
}

/**
 * The widths the handles set, in pixels, or null for the default; `overFold`
 * is an Overview folded to its strip by hand; `sides` the side cards' weights
 * by element id, 1 when missing. web/card-resize.js writes these and calls
 * saveSizes() when a drag or key press ends.
 */
export const sizes = {
    rail: readNum('rail'),
    conv: readNum('conv'),
    over: readNum('over'),
    live: readNum('live'),
    overFold: (() => { try { return localStorage.getItem(KEY('overFold')) === '1'; } catch { return false; } })(),
    sides: readWeights(),
};

export function saveSizes() {
    try {
        for (const k of ['rail', 'conv', 'over', 'live']) {
            if (sizes[k] == null) localStorage.removeItem(KEY(k));
            else localStorage.setItem(KEY(k), String(Math.round(sizes[k])));
        }
        if (sizes.overFold) localStorage.setItem(KEY('overFold'), '1');
        else localStorage.removeItem(KEY('overFold'));
        const w = Object.entries(sizes.sides).filter(([, v]) => Number.isFinite(v) && v > 0 && Math.abs(v - 1) > 1e-3);
        if (w.length) localStorage.setItem(KEY('sides'), JSON.stringify(Object.fromEntries(w.map(([k, v]) => [k, +v.toFixed(3)]))));
        else localStorage.removeItem(KEY('sides'));
    } catch { /* private window: the sizes last as long as the window does */ }
}

// ── the row ──────────────────────────────────────────────────────────────

/** What the Overview wants: set by web/orchestrator-page.js, read each repaint. */
let overWant = () => 'none';
export function setOverviewWant(fn) { overWant = fn; layoutCards(); }

// The strip clicked: the page opens even where the row has no room for it, and
// stays open until the row changes — another card opened or closed, the board,
// another session. Kept as the row it was asked for in, so nothing has to
// remember to reset it.
let insisted = '';
const rowKey = (open, live) => `${state.current ? state.current.sessionId : ''}|${open.map(n => n.id).join(',')}|${live ? 1 : 0}`;
export const liveDocked = () => !dom.live.hidden && dom.live.dataset.mode === 'dock';

/** Open the Overview in this row whether or not it has room: a click on the strip, or a drag out of it. */
export function insistOverview() {
    insisted = rowKey(openSideCards(), liveDocked());
}

/** Forget that: the Overview folded by hand folds in this row too. */
export function foldOverview() {
    insisted = '';
}

/** Open the Overview from its strip, and take focus to it if the strip had it. */
export function expandOverview() {
    const had = document.activeElement === dom.overStrip;
    insistOverview();
    layoutCards();
    if (had) {
        requestAnimationFrame(() => requestAnimationFrame(() => {
            if (dom.orchPage.hidden) return;
            dom.orchPage.tabIndex = -1;
            dom.orchPage.focus({ preventScroll: true });
        }));
    }
}

const convHead = dom.conv ? dom.conv.querySelector('.conv-head') : null;

let frame = 0;
/** Repaint the row on the next frame; any number of calls in one frame are one. */
export function layoutCards() {
    if (frame) return;
    frame = requestAnimationFrame(() => { frame = 0; paintRow(); });
}

/** Repaint the row now — for a drag, which is already inside its frame. */
export function paintNow() {
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
    paintRow();
}

/** The last arrangement written, so an unchanged answer writes nothing. */
let painted = '';
/** The last plan, for the handles: which card fills the row, and in what arrangement. */
export let rowPlan = null;

/** Called after every repaint, with the plan (null outside the card layout): the handles. */
let afterPaint = () => {};
export function onRowPainted(fn) { afterPaint = fn; }

const WIDTHS = ['over', 'conv', 'live'];

function paintRow() {
    const main = dom.main;
    if (!main || !dom.sideCards) return;
    if (!cardsOn()) {
        if (painted) {
            painted = '';
            for (const k of ['side', 'conv', 'over', 'fill']) delete main.dataset[k];
            main.style.removeProperty('--side-n');
            for (const k of WIDTHS) main.style.removeProperty(`--${k}-w`);
            app.style.removeProperty('--rail-user');
        }
        dom.sideCards.hidden = true;
        rowPlan = null;
        afterPaint(null);
        return;
    }
    const open = openSideCards();
    const conv = !dom.conv.hidden;
    const live = liveDocked();
    dom.sideCards.hidden = !open.length;
    // How tall the conversation's header is, for a narrow window, where the
    // side cards lie over the conversation below it (cards.css).
    if (conv && convHead) main.style.setProperty('--conv-head-h', `${convHead.offsetHeight}px`);

    let plan;
    if (conv) {
        let over = overWant();
        if (over === 'auto' && sizes.overFold) over = 'fold';
        if (over !== 'none' && insisted && insisted === rowKey(open, live)) over = 'open';
        plan = planRow({ width: main.clientWidth, sides: open.length, live, over, sizes });
    } else {
        // No conversation on screen — a preview opened with no session, or
        // made the whole window. What is open takes the row.
        plan = { over: 'none', side: open.length ? 'fill' : 'none', conv: 'fill', fill: 'sides', w: {} };
    }
    const rail = railWidth(sizes.rail, window.innerWidth);
    const weights = open.map(n => sizes.sides[n.id] || 1);
    const key = `${plan.side}/${plan.conv}/${plan.over}/${plan.fill}/${open.length}/`
        + `${WIDTHS.map(k => plan.w[k] ?? '').join(',')}/${rail ?? ''}/${open.map((n, i) => `${n.id}:${weights[i]}`).join(',')}`;
    rowPlan = plan;
    if (key !== painted) {
        painted = key;
        main.dataset.side = plan.side;
        main.dataset.conv = plan.conv;
        main.dataset.over = plan.over;
        main.dataset.fill = plan.fill;
        main.style.setProperty('--side-n', String(open.length));
        for (const k of WIDTHS) {
            if (plan.w[k] != null) main.style.setProperty(`--${k}-w`, `${plan.w[k]}px`);
            else main.style.removeProperty(`--${k}-w`);
        }
        if (rail != null) app.style.setProperty('--rail-user', `${rail}px`);
        else app.style.removeProperty('--rail-user');
        open.forEach((n, i) => n.style.setProperty('--card-weight', String(weights[i])));
    }
    afterPaint(plan);
}

// ── the header's toggles ─────────────────────────────────────────────────

const TOGGLES = [
    { btn: 'btnChanges', name: 'Changes', count: 'changesTabCount', on: () => !!state.changes.on },
    { btn: 'btnReviews', name: 'Reviews', count: 'reviewsTabCount', on: () => !!state.reviews.on },
    { btn: 'btnSuggested', name: 'Suggested', count: 'tasksTabCount', on: () => !!state.suggestedCard },
    { btn: 'btnTerm', name: 'Terminal', key: 'terminal.toggle', on: () => isUp(dom.termPane) },
    { btn: 'btnPreviewTab', name: 'Preview', on: () => !!state.preview.open },
];

/**
 * Name, count, pressed state and tooltip for each of the header's card
 * toggles. Only in this layout: the activity layout's buttons keep the titles
 * renderHeaderActions() gives them.
 */
export function paintToggles() {
    const cards = cardsOn();
    dom.btnSuggested.hidden = !cards;
    if (!cards) return;
    for (const t of TOGGLES) {
        const b = dom[t.btn];
        if (!b) continue;
        const c = t.count ? dom[t.count] : null;
        const n = c && !c.hidden ? c.textContent.trim() : '';
        const on = t.on();
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', String(on));
        b.setAttribute('aria-label', n ? `${t.name}, ${n}` : t.name);
        const tip = `${on ? 'Hide' : 'Show'} ${t.name}${n ? ` (${n})` : ''}`;
        b.title = t.key ? keys.hint(tip, t.key) : tip;
    }
}

// ── wiring ───────────────────────────────────────────────────────────────

export function wireCards() {
    const watch = new MutationObserver(layoutCards);
    const attrs = { attributes: true, attributeFilter: ['hidden', 'class'] };
    watch.observe(dom.sideCards, { childList: true });
    for (const k of SIDE_ORDER) if (dom[k]) watch.observe(dom[k], attrs);
    watch.observe(dom.conv, { attributes: true, attributeFilter: ['hidden'] });
    watch.observe(dom.live, { attributes: true, attributeFilter: ['hidden', 'data-mode'] });
    if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(layoutCards);
        ro.observe(dom.main);
        if (convHead) ro.observe(convHead);
    }
    else window.addEventListener('resize', layoutCards);

    // A count changing is a label changing.
    const counts = new MutationObserver(paintToggles);
    for (const k of ['changesTabCount', 'reviewsTabCount', 'tasksTabCount']) {
        if (dom[k]) counts.observe(dom[k], { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
    }
    paintToggles();
    layoutCards();
}
