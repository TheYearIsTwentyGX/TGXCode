// The card layout's resize handles: one in each gap between two cards that sit
// side by side (or one above the other, when the side cards are stacked), the
// top bar excepted. Drag one, or focus it and use the arrow keys; double-click
// it or press Enter to put that boundary back.
//
// **Where they are.** Not in the row. `.main` is a flex row with a 10px `gap`,
// and its children are the panes themselves; a handle among them would take a
// gap of its own and be counted as a card by everything that reads the row's
// children. So the handles are one layer of `position: fixed` strips, laid over
// the gaps after every repaint of the row (onRowPainted in web/cards.js), from
// the cards' own rectangles.
//
// **What a drag changes.** The two cards either side, within their floors:
// movePair() in web/card-plan.js. Of those two, the one that fills the row
// (web/card-plan.js's `fill`) keeps no width of its own; the other's is stored
// in `sizes` as an ask for the planner. The Overview snaps to its strip below
// its minimum and opens again when the strip is dragged out (overDrag). Side
// cards dragged among themselves store weights, not widths (moveSplit). The
// rail is a column of the window's grid, `--rail-user`.
//
// **Like the orchestrator page's splitter** (web/orchestrator-page.js), which
// came first: pointer capture, one write a frame, the transcript's pane
// observer held for the drag, 16px a key press and 64 with Shift, Home and End,
// Enter and double-click to reset, and localStorage. While a drag lasts a veil
// lies over the window so that the terminal's xterm and the preview's frame,
// which would each take the pointer for their own, never see it; the terminal
// is refitted once it ends.
//
// At 980px and narrower only the rail has a handle: the side cards lie over the
// conversation there as one drawer (cards.css), and there is no row to share.

import { dom } from './dom.js';
import {
    CONV_MIN, GAP, LIVE_MAX, LIVE_MIN, OVER_MIN, RAIL_MAX, RAIL_MIN, SIDE_MIN, SIDE_MIN_H, STRIP,
    movePair, moveSplit, overDrag,
} from './card-plan.js';
import { cardsOn, foldOverview, insistOverview, liveDocked, onRowPainted, openSideCards, paintNow, rowPlan, saveSizes, sizes } from './cards.js';
import { holdPaneInsets, releasePaneInsets } from './transcript/layout.js';

const app = document.querySelector('.app');
/** The rail's card: `nav.rail`, not `#rail`, which is the list inside it. */
const railCard = app.querySelector(':scope > .rail');
const narrow = window.matchMedia('(max-width: 980px)');
const STEP = 16;
const BIG_STEP = 64;

/** What each card is called in a handle's label. */
const NAMES = {
    rail: 'Sessions', 'over-strip': 'Overview', 'orch-page': 'Overview', conv: 'Conversation', live: 'Live Board',
    changes: 'Changes', reviews: 'Reviews', tasks: 'Suggested', checklist: 'Checklist', images: 'Images',
    'term-pane': 'Terminal', preview: 'Preview',
};
const nameOf = (el) => NAMES[el.id] || el.getAttribute('aria-label') || 'card';

let layer = null;
let veil = null;
/** The handles on screen, by boundary key; each keeps its element so focus survives a repaint. */
const handles = new Map();
/** The drag or key press under way, if any. */
let active = null;

const shown = (el) => el && !el.hidden && el.getClientRects().length > 0;

// ── the row's boundaries ─────────────────────────────────────────────────

/**
 * One item of the row, as a handle sees it: the element whose edge it sits on,
 * the element it is sized by (the side cards are one group in the row), which
 * of `sizes` it is kept in, and its floor and ceiling.
 */
function item(kind, el, extra = {}) {
    return { kind, el, box: el, key: null, min: 0, max: Infinity, ...extra };
}

function rowItems(plan) {
    const items = [];
    const strip = dom.overStrip;
    if (shown(strip)) items.push(item('over', strip, { key: 'over', min: OVER_MIN }));
    else if (shown(dom.orchPage)) items.push(item('over', dom.orchPage, { key: 'over', min: OVER_MIN }));
    items.push(item('conv', dom.conv, { key: 'conv', min: CONV_MIN }));
    const open = openSideCards().filter(shown);
    if (open.length && shown(dom.sideCards)) {
        const n = open.length;
        items.push(item('sides', open[0], {
            box: dom.sideCards, last: open[n - 1], key: null,
            min: plan.side === 'stack' ? SIDE_MIN : n * SIDE_MIN + (n - 1) * GAP,
        }));
    }
    if (liveDocked() && shown(dom.live)) items.push(item('live', dom.live, { key: 'live', min: LIVE_MIN, max: LIVE_MAX }));
    return items;
}

/** Every boundary that gets a handle now, with where it is drawn. */
function boundaries(plan) {
    const out = [];
    const rail = railCard;
    if (shown(rail) && shown(dom.main)) {
        const r = rail.getBoundingClientRect();
        const m = dom.main.getBoundingClientRect();
        out.push({
            id: 'rail', kind: 'rail', dir: 'x', label: `Resize ${NAMES.rail} and the cards beside it`,
            rect: { left: r.right, top: r.top, width: m.left - r.right, height: r.height },
        });
    }
    if (!plan || narrow.matches || !shown(dom.conv)) return out;

    const main = dom.main.getBoundingClientRect();
    const items = rowItems(plan);
    for (let i = 0; i + 1 < items.length; i++) {
        const a = items[i];
        const b = items[i + 1];
        const ar = a.box.getBoundingClientRect();
        const br = b.box.getBoundingClientRect();
        const kind = a.kind === 'over' ? 'over' : b.kind === 'live' ? 'live' : 'conv';
        const nameA = nameOf(a.last || a.el);
        out.push({
            id: kind, kind, dir: 'x', a, b, label: `Resize ${nameA} and ${nameOf(b.el)}`,
            rect: { left: ar.right, top: main.top, width: br.left - ar.right, height: main.height },
        });
    }

    // Between the side cards themselves.
    const open = openSideCards().filter(shown);
    const dir = plan.side === 'stack' ? 'y' : 'x';
    for (let i = 0; i + 1 < open.length; i++) {
        const a = open[i];
        const b = open[i + 1];
        const ar = a.getBoundingClientRect();
        const br = b.getBoundingClientRect();
        const rect = dir === 'x'
            ? { left: ar.right, top: ar.top, width: br.left - ar.right, height: ar.height }
            : { left: ar.left, top: ar.bottom, width: ar.width, height: br.top - ar.bottom };
        out.push({ id: `split:${a.id}:${b.id}`, kind: 'split', dir, index: i, cards: open, label: `Resize ${nameOf(a)} and ${nameOf(b)}`, rect });
    }
    return out;
}

// ── drawing the handles ──────────────────────────────────────────────────

function ensureLayer() {
    if (layer) return;
    layer = document.createElement('div');
    layer.className = 'card-handles';
    app.append(layer);
    veil = document.createElement('div');
    veil.className = 'card-veil';
    veil.hidden = true;
    app.append(veil);
}

function placeHandles(plan) {
    const list = cardsOn() && plan !== null ? boundaries(plan) : [];
    const seen = new Set();
    for (const b of list) {
        seen.add(b.id);
        let h = handles.get(b.id);
        if (!h) {
            const el = document.createElement('div');
            el.className = 'card-handle';
            el.setAttribute('role', 'separator');
            el.tabIndex = 0;
            h = { el, b };
            wireHandle(h);
            handles.set(b.id, h);
            layer.append(el);
        }
        h.b = b;
        paintHandle(h);
    }
    for (const [id, h] of handles) {
        if (seen.has(id)) continue;
        if (active && active.h === h) endDrag(null);
        h.el.remove();
        handles.delete(id);
    }
}

function paintHandle(h) {
    const { el, b } = h;
    // A gap that something squeezed shut still gets a strip to hold.
    const across = b.dir === 'x' ? 'width' : 'height';
    const at = b.dir === 'x' ? 'left' : 'top';
    let start = b.rect[at];
    let size = b.rect[across];
    if (!(size >= 4)) { start += size / 2 - GAP / 2; size = GAP; }
    const r = { ...b.rect, [at]: start, [across]: size };
    el.style.left = `${Math.round(r.left)}px`;
    el.style.top = `${Math.round(r.top)}px`;
    el.style.width = `${Math.round(r.width)}px`;
    el.style.height = `${Math.round(r.height)}px`;
    // A vertical line between cards side by side, a horizontal one between
    // stacked cards: the orientation is the line's, not the movement's.
    el.setAttribute('aria-orientation', b.dir === 'x' ? 'vertical' : 'horizontal');
    el.dataset.dir = b.dir;
    el.setAttribute('aria-label', b.label);
    const v = range(b);
    el.setAttribute('aria-valuemin', String(Math.round(v.min)));
    el.setAttribute('aria-valuemax', String(Math.round(Math.max(v.min, v.max))));
    el.setAttribute('aria-valuenow', String(Math.round(v.now)));
    el.setAttribute('aria-valuetext', `${v.name} ${Math.round(v.now)} pixels ${b.dir === 'x' ? 'wide' : 'tall'}`);
}

const len = (el, dir) => {
    const r = el.getBoundingClientRect();
    return dir === 'x' ? r.width : r.height;
};

const railMax = () => Math.max(RAIL_MIN, Math.min(RAIL_MAX, window.innerWidth - 3 * GAP - CONV_MIN));

/** The value a handle reports: the size of the card before it, and how far that can go. */
function range(b) {
    if (b.kind === 'rail') return { name: NAMES.rail, now: len(railCard, 'x'), min: RAIL_MIN, max: railMax() };
    if (b.kind === 'split') {
        const a = b.cards[b.index];
        const c = b.cards[b.index + 1];
        const min = b.dir === 'x' ? SIDE_MIN : SIDE_MIN_H;
        const at = len(a, b.dir);
        return { name: nameOf(a), now: at, min, max: at + len(c, b.dir) - min };
    }
    const a = len(b.a.box, 'x');
    const c = len(b.b.box, 'x');
    const lo = Math.max(b.a.kind === 'over' ? STRIP : b.a.min, a + c - b.b.max);
    return { name: nameOf(b.a.last || b.a.el), now: a, min: lo, max: Math.min(b.a.max, a + c - b.b.min) };
}

// ── changing sizes ───────────────────────────────────────────────────────

/** Whether this item is the card that fills the row, and so keeps no width. */
const fills = (it) => !rowPlan || it.kind === 'sides' || rowPlan.fill === it.kind;

/**
 * Start a change to boundary `b`: take the sizes everything is drawn at now,
 * which every step of it measures from. An Overview beside side cards that was
 * never dragged is drawn at a share that follows the conversation; pinned here
 * at what it shows, so moving the conversation's edge moves only that edge.
 */
function begin(h) {
    const b = h.b;
    const s = { h, b, d: 0 };
    if (b.kind === 'rail') s.a0 = len(railCard, 'x');
    else if (b.kind === 'split') {
        s.a0 = len(b.cards[b.index], b.dir);
        s.b0 = len(b.cards[b.index + 1], b.dir);
        s.weights = b.cards.map(n => sizes.sides[n.id] || 1);
    } else {
        s.a0 = len(b.a.box, 'x');
        s.b0 = len(b.b.box, 'x');
        s.strip = b.a.el === dom.overStrip;
        s.fromStrip = s.strip;
        const over = rowItems(rowPlan).find(it => it.kind === 'over' && it.el === dom.orchPage);
        if (over && !fills(over) && sizes.over == null) sizes.over = Math.round(len(over.box, 'x'));
    }
    return s;
}

/** Move the boundary `d` pixels from where it started, and repaint. */
function apply(s, d) {
    s.d = d;
    const b = s.b;
    if (b.kind === 'rail') {
        sizes.rail = Math.round(Math.min(Math.max(s.a0 + d, RAIL_MIN), railMax()));
    } else if (b.kind === 'split') {
        const w = moveSplit(s.weights, b.index, { a: s.a0, b: s.b0, d, min: b.dir === 'x' ? SIDE_MIN : SIDE_MIN_H });
        b.cards.forEach((n, i) => { sizes.sides[n.id] = w[i]; });
    } else if (b.kind === 'over') {
        const r = overDrag(s.a0 + d, s.fromStrip);
        if (r.strip) {
            sizes.overFold = true;
            foldOverview();
            s.strip = true;
        } else {
            if (s.strip) {
                // Out of the strip: open in this row whatever room it has,
                // which is what a click on the strip does.
                sizes.overFold = false;
                insistOverview();
                s.strip = false;
            }
            const m = movePair({ a: s.a0, b: s.b0, d: r.w - s.a0, minA: OVER_MIN, minB: b.b.min });
            if (rowPlan && rowPlan.fill !== 'over') sizes.over = Math.round(Math.max(m.a, OVER_MIN));
            if (!fills(b.b)) sizes.conv = Math.round(m.b);
        }
    } else {
        const m = movePair({ a: s.a0, b: s.b0, d, minA: b.a.min, minB: b.b.min, maxA: b.a.max, maxB: b.b.max });
        if (!fills(b.a) && b.a.key) sizes[b.a.key] = Math.round(m.a);
        if (!fills(b.b) && b.b.key) sizes[b.b.key] = Math.round(m.b);
    }
    paintNow();
}

/** Put a boundary back: the cards either side of it forget what they were dragged to. */
function reset(h) {
    const b = h.b;
    if (b.kind === 'rail') sizes.rail = null;
    else if (b.kind === 'split') {
        const a = b.cards[b.index].id;
        const c = b.cards[b.index + 1].id;
        const mean = ((sizes.sides[a] || 1) + (sizes.sides[c] || 1)) / 2;
        sizes.sides[a] = mean;
        sizes.sides[c] = mean;
    } else {
        if (b.kind === 'over') {
            sizes.over = null;
            sizes.overFold = false;
        }
        for (const it of [b.a, b.b]) if (it.key && !fills(it)) sizes[it.key] = null;
    }
    saveSizes();
    paintNow();
}

// ── the pointer and the keys ─────────────────────────────────────────────

function wireHandle(h) {
    const el = h.el;
    el.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || active) return;
        e.preventDefault();
        el.setPointerCapture(e.pointerId);
        const s = begin(h);
        s.dragging = true;
        s.x0 = h.b.dir === 'x' ? e.clientX : e.clientY;
        s.pointer = e.pointerId;
        active = s;
        el.dataset.dragging = '1';
        document.body.classList.add('cards-resizing');
        veil.dataset.dir = h.b.dir;
        veil.hidden = false;
        holdPaneInsets();
        el.focus({ preventScroll: true });

        s.move = (ev) => {
            s.at = (h.b.dir === 'x' ? ev.clientX : ev.clientY) - s.x0;
            if (!s.frame) s.frame = requestAnimationFrame(() => { s.frame = 0; apply(s, s.at); });
        };
        s.up = (ev) => endDrag(ev);
        el.addEventListener('pointermove', s.move);
        el.addEventListener('pointerup', s.up);
        el.addEventListener('pointercancel', s.up);
        // The handle going away mid-drag (a session switch, a card closing)
        // ends it with neither of those.
        el.addEventListener('lostpointercapture', s.up);
    });
    el.addEventListener('dblclick', () => reset(h));
    el.addEventListener('keydown', (e) => {
        const b = h.b;
        const step = e.shiftKey ? BIG_STEP : STEP;
        const fwd = b.dir === 'x' ? 'ArrowRight' : 'ArrowDown';
        const back = b.dir === 'x' ? 'ArrowLeft' : 'ArrowUp';
        if (e.key === 'Enter') { e.preventDefault(); reset(h); return; }
        const v = range(b);
        let d = { [fwd]: step, [back]: -step, Home: v.min - v.now, End: v.max - v.now }[e.key];
        if (d == null) return;
        e.preventDefault();
        const s = begin(h);
        // Home on the Overview's handle folds it to the strip, which is its
        // minimum. The strip, stepped outward, opens at once at the least a
        // card is: a step at a time it would never get past OPEN_AT.
        if (s.strip && d > 0) d = Math.max(d, OVER_MIN - STRIP);
        apply(s, d);
        saveSizes();
    });
}

function endDrag(ev) {
    const s = active;
    if (!s) return;
    active = null;
    const el = s.h.el;
    el.removeEventListener('pointermove', s.move);
    el.removeEventListener('pointerup', s.up);
    el.removeEventListener('pointercancel', s.up);
    el.removeEventListener('lostpointercapture', s.up);
    if (s.frame) cancelAnimationFrame(s.frame);
    // The release is where it ends, whether or not a move for that spot made
    // it out first; a cancel or a lost capture has no position worth reading.
    if (ev && ev.type === 'pointerup') s.at = (s.h.b.dir === 'x' ? ev.clientX : ev.clientY) - s.x0;
    if (s.at != null) apply(s, s.at);
    delete el.dataset.dragging;
    document.body.classList.remove('cards-resizing');
    veil.hidden = true;
    saveSizes();
    releasePaneInsets();
    // The terminal follows its card through a ResizeObserver; once more here,
    // against the size it ended at, in case the last frame of the drag and the
    // observer crossed.
    if (shown(dom.termPane)) import('./term-pane.js').then(m => m.termPane.refit()).catch(() => {});
}

export function wireCardResize() {
    ensureLayer();
    onRowPainted(placeHandles);
    paintNow();
}
