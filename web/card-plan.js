// How the row of cards shares its width, in both layouts — pure, so test/card-plan.test.js
// can pin it without a browser. web/cards.js measures the row, asks this, and
// writes the answer onto `.main` as attributes and widths; web/css/cards.css
// turns those into flex rules, and flexbox does what is left (the side cards'
// shares among themselves, the floors). This decides which of a handful of
// arrangements the row is in, and how wide each card but one is.
//
// The row, left to right: the orchestrator's Overview (a card, a 56px strip, or
// nothing), the conversation, the side cards, and the Live Board pinned last at
// 300px. The rail is not in it; it is a column of the window's own grid, and so
// is the activity layout's 60px column of views before the rail. So the row is
// planned the same way in both layouts, and only what stands left of it differs
// (LEAD).
//
// What gives way when the row is short, in order:
//
//   1. the Overview collapses to its strip — unless the user expanded it, by a
//      click on the strip or the header's Overview button (`over: 'open'`);
//   2. the conversation shrinks from 600px toward its 520px floor;
//   3. the side cards stack top and bottom in one column, and the
//      conversation sits at its floor beside them.
//
// With nothing open beside it — no side card, no expanded Overview — the
// conversation fills the row, and the Live Board (if it is up) is 300px of it.
//
// **The user's widths** (web/card-resize.js, from the handles in the gaps) are
// asks, not orders. One card in the row is the *filler* and takes what is left:
// the side cards if any are open, else an Overview card, else the conversation.
// Every other card asks for a width — the one it was dragged to, or its
// default — and gets it while the row has room. When the row is short the asks
// give back first, down to each card's floor, in proportion; only then do the
// rules above fire. Deciding strip and stack, a card the user widened counts at
// its default, so widening something never folds or stacks the row, and one
// they narrowed counts at its narrower width. An Overview dragged under its
// minimum is folded to the strip (`over: 'fold'`) until it is dragged or
// clicked open again.

/** The gap between cards (--sp-5). */
export const GAP = 10;
/** The conversation beside something, and the floor it shrinks to. */
export const CONV = 600;
export const CONV_MIN = 520;
/** The least a side card is drawn at, wide in a row; and tall in a stack, by hand. */
export const SIDE_MIN = 240;
export const SIDE_MIN_H = 120;
/** The Live Board, pinned last, and how far it can be dragged either way. */
export const LIVE = 300;
export const LIVE_MIN = 240;
export const LIVE_MAX = 640;
/** The Overview: the least it is drawn at as a card, and its strip. */
export const OVER_MIN = 320;
export const STRIP = 56;
/** How far past its own width the strip has to be dragged to open. */
export const OPEN_AT = 64;
/** The rail, a column of the window's grid rather than a card in the row. */
export const RAIL_MIN = 220;
export const RAIL_MAX = 480;
/** The activity layout's column of views, before the rail. Never resized. */
export const COLUMN = 60;
/** What stands left of the rail in each layout, its gap included. */
export const LEAD = { classic: 0, activity: COLUMN + GAP };

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));
/** A stored width worth using: a positive finite number, else null. */
const asked = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

/**
 * @param {object} o
 * @param {number} o.width   the row's width, in CSS pixels
 * @param {number} o.sides   how many side cards are open
 * @param {boolean} o.live   whether the Live Board is docked in the row
 * @param {'none'|'auto'|'open'|'fold'} o.over  no Overview; one that may
 *                           collapse; one the user expanded, which does not; one
 *                           they folded to its strip by dragging
 * @param {{conv?: number, over?: number, live?: number}} [o.sizes]  widths the
 *                           user dragged cards to; a missing one is the default
 * @returns {{over: 'none'|'card'|'strip', side: 'none'|'row'|'stack',
 *            conv: 'fill'|'fixed'|'floor', fill: 'sides'|'over'|'conv',
 *            w: {over?: number, conv?: number, live?: number}}}
 *   `conv`: `fill` takes the row's remainder, `fixed` is 600 shrinking to 520,
 *   `floor` is 520 beside a stack (and less only if even that does not fit).
 *   `fill` names the card that takes what is left; `w` is the width of every
 *   other card in the row, whole pixels. The strip is always STRIP.
 */
export function planRow({ width, sides, live, over, sizes = {} }) {
    const n = Math.max(0, sides | 0);
    const want = { conv: asked(sizes.conv), over: asked(sizes.over), live: asked(sizes.live) };
    const liveW = live ? clamp(want.live ?? LIVE, LIVE_MIN, LIVE_MAX) : 0;
    const convW = (beside) => clamp(want.conv ?? beside, CONV_MIN, Infinity);

    // ── which arrangement ──
    // Widths widened by hand count at their defaults here, narrowed ones as
    // they are.
    const avail = width - (live ? Math.min(liveW, LIVE) + GAP : 0);
    const row = n * SIDE_MIN + (n - 1) * GAP;
    // How wide the row has to be for a conversation of `conv`, an Overview of
    // `overW` (0: none) and the side cards side by side or stacked.
    const need = (conv, overW, stacked) => conv
        + (overW ? overW + GAP : 0)
        + (n ? GAP + (stacked ? SIDE_MIN : row) : 0);

    let o = 'none';
    if (over === 'open') o = 'card';
    else if (over === 'fold') o = 'strip';
    else if (over === 'auto') o = need(Math.min(convW(CONV), CONV), OVER_MIN, false) <= avail ? 'card' : 'strip';

    const overW = o === 'card' ? OVER_MIN : o === 'strip' ? STRIP : 0;
    const stack = n > 0 && need(CONV_MIN, overW, false) > avail;
    const side = !n ? 'none' : stack ? 'stack' : 'row';
    const conv = n ? (stack ? 'floor' : 'fixed') : o === 'card' ? 'fixed' : 'fill';
    const fill = n ? 'sides' : o === 'card' ? 'over' : 'conv';

    // ── how wide ──
    // Each card but the filler asks for a width, has a base (its default, or
    // less if it was dragged narrower) and a floor. The filler keeps its floor.
    // What the row has over the filler and the bases goes to the asks above
    // their bases, all of it while there is enough and in proportion when
    // there is not; so what was widened by hand gives back first. Short of the
    // bases, they give back toward their floors the way the CSS always had
    // them: the conversation 600 to 520, an Overview beside side cards to its
    // minimum, and the Live Board not at all.
    const asks = [];
    if (o === 'card' && fill !== 'over') {
        // Unasked, an Overview beside side cards takes the share flexbox gave
        // it before there were handles: one part to the side cards' one each.
        const room = width - (live ? liveW + GAP : 0) - convW(stack ? CONV_MIN : CONV)
            - 2 * GAP - (stack ? 0 : (n - 1) * GAP);
        const share = Math.max(Math.floor(room / (stack ? 2 : n + 1)), OVER_MIN);
        const ask = Math.max(want.over ?? share, OVER_MIN);
        asks.push(['over', OVER_MIN, Math.min(ask, share), ask]);
    }
    if (fill !== 'conv') {
        const ask = convW(stack ? CONV_MIN : CONV);
        asks.push(['conv', CONV_MIN, Math.min(ask, stack ? CONV_MIN : CONV), ask]);
    }
    if (live) asks.push(['live', Math.min(liveW, LIVE), Math.min(liveW, LIVE), liveW]);

    const fillMin = fill === 'sides' ? (stack ? SIDE_MIN : row) : fill === 'over' ? OVER_MIN : CONV_MIN;
    const cards = 1 + asks.length + (o === 'strip' ? 1 : 0);
    const space = width - (cards - 1) * GAP - (o === 'strip' ? STRIP : 0) - fillMin;
    const sum = (f) => asks.reduce((t, x) => t + f(x), 0);
    const w = {};
    const spare = space - sum(([, , base]) => base);
    if (spare >= 0) {
        const wanted = sum(([, , base, ask]) => ask - base);
        const k = wanted > 0 ? clamp(spare / wanted, 0, 1) : 0;
        for (const [key, , base, ask] of asks) w[key] = Math.floor(base + (ask - base) * k);
    } else {
        const wanted = sum(([, floor, base]) => base - floor);
        const k = wanted > 0 ? clamp((space - sum(([, floor]) => floor)) / wanted, 0, 1) : 0;
        for (const [key, floor, base] of asks) w[key] = Math.floor(floor + (base - floor) * k);
    }
    return { over: o, side, conv, fill, w };
}

/**
 * The widest the rail can be in a window `windowWidth` wide: RAIL_MAX, or less
 * where that would leave the conversation under its floor, and never under
 * RAIL_MIN. `lead` is what stands left of it (LEAD).
 */
export function railMax(windowWidth, lead = 0) {
    return clamp(windowWidth - lead - 3 * GAP - CONV_MIN, RAIL_MIN, RAIL_MAX);
}

/**
 * The rail's width, from the one the user dragged it to (`null`: never dragged,
 * so the stylesheet's own --rail).
 */
export function railWidth(want, windowWidth, lead = 0) {
    const w = asked(want);
    if (w == null) return null;
    return Math.round(clamp(w, RAIL_MIN, railMax(windowWidth, lead)));
}

/**
 * One boundary dragged by `d` (right or down is positive). The cards either
 * side of it, `a` before and `b` after, share what they had between them, each
 * kept within its own floor and ceiling. Where those cannot both hold, nothing
 * moves.
 */
export function movePair({ a, b, d, minA, minB, maxA = Infinity, maxB = Infinity }) {
    const total = a + b;
    const lo = Math.max(minA, total - maxB);
    const hi = Math.min(maxA, total - minB);
    const na = hi < lo ? a : Math.min(Math.max(a + d, lo), hi);
    return { a: na, b: total - na };
}

/**
 * The Overview's edge dragged to `raw` pixels from its left. One line for each
 * way of starting, never two, so nothing flickers: a drag that began on a card
 * folds it to the strip while the edge is under OVER_MIN and opens it again
 * past that, the edge under the pointer throughout; a drag that began on the
 * strip opens it once pulled OPEN_AT past itself, as a card of at least
 * OVER_MIN, and folds it again back inside that.
 */
export function overDrag(raw, fromStrip) {
    if (fromStrip ? raw < STRIP + OPEN_AT : raw < OVER_MIN) return { strip: true, w: STRIP };
    return { strip: false, w: Math.max(raw, OVER_MIN) };
}

/**
 * Side cards resized among themselves keep proportions, not widths: `weights`
 * are their flex-grow, 1 each until dragged. The boundary between cards `i` and
 * `i + 1`, drawn `a` and `b` pixels long, moved by `d`: the pair's weights
 * change so their shares follow the boundary, and their sum is kept, so every
 * other card keeps its share and a card opened later, at 1, gets an even one.
 */
export function moveSplit(weights, i, { a, b, d, min }) {
    const { a: na } = movePair({ a, b, d, minA: min, minB: min });
    const out = weights.slice();
    const t = out[i] + out[i + 1];
    out[i] = t * na / (a + b);
    out[i + 1] = t - out[i];
    return out;
}
