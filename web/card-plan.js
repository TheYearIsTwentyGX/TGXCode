// How the card layout's row shares its width — pure, so test/card-plan.test.js
// can pin it without a browser. web/cards.js measures the row, asks this, and
// writes the answer onto `.main` as attributes; web/css/cards.css turns those
// into flex rules, and flexbox does the arithmetic inside each answer (equal
// shares, the floors). This decides only what CSS cannot: which of a handful of
// arrangements the row is in.
//
// The row, left to right: the orchestrator's Overview (a card, a 56px strip, or
// nothing), the conversation, the side cards, and the Live Board pinned last at
// 300px. The rail is not in it; it is a column of the window's own grid.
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

/** The gap between cards (--sp-5). */
export const GAP = 10;
/** The conversation beside something, and the floor it shrinks to. */
export const CONV = 600;
export const CONV_MIN = 520;
/** The least a side card is ever drawn at, in a row or a stack. */
export const SIDE_MIN = 240;
/** The Live Board, pinned last. */
export const LIVE = 300;
/** The Overview: the least it is drawn at as a card, and its strip. */
export const OVER_MIN = 320;
export const STRIP = 56;

/**
 * @param {object} o
 * @param {number} o.width   the row's width, in CSS pixels
 * @param {number} o.sides   how many side cards are open
 * @param {boolean} o.live   whether the Live Board is docked in the row
 * @param {'none'|'auto'|'open'} o.over  no Overview; one that may collapse; one
 *                           the user expanded, which does not
 * @returns {{over: 'none'|'card'|'strip', side: 'none'|'row'|'stack', conv: 'fill'|'fixed'|'floor'}}
 *   `conv`: `fill` takes the row's remainder, `fixed` is 600 shrinking to 520,
 *   `floor` is 520 beside a stack (and less only if even that does not fit).
 */
export function planRow({ width, sides, live, over }) {
    const avail = width - (live ? LIVE + GAP : 0);
    const n = Math.max(0, sides | 0);
    const row = n * SIDE_MIN + (n - 1) * GAP;
    // How wide the row has to be for a conversation of `conv`, an Overview of
    // `overW` (0: none) and the side cards side by side or stacked.
    const need = (conv, overW, stacked) => conv
        + (overW ? overW + GAP : 0)
        + (n ? GAP + (stacked ? SIDE_MIN : row) : 0);

    let o = 'none';
    if (over === 'open') o = 'card';
    else if (over === 'auto') o = need(CONV, OVER_MIN, false) <= avail ? 'card' : 'strip';

    if (!n) return { over: o, side: 'none', conv: o === 'card' ? 'fixed' : 'fill' };

    const overW = o === 'card' ? OVER_MIN : o === 'strip' ? STRIP : 0;
    const stack = need(CONV_MIN, overW, false) > avail;
    return { over: o, side: stack ? 'stack' : 'row', conv: stack ? 'floor' : 'fixed' };
}
