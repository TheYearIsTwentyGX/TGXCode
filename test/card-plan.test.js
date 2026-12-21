'use strict';

// How the card layout's row gives way — web/card-plan.js.
//
// No bridge needed. Pinned: the order things give up room in (the Overview's
// strip, then the conversation's 600 → 520, then the side cards stacking), that
// an Overview the user expanded never collapses, and the mockup's frames at
// 1440 wide, where the row is 1440 − 2×10 (window inset) − 304 (rail) − 10
// (gap) = 1106px.

const assert = require('assert');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

process.removeAllListeners('warning');

(async () => {
    const { planRow, CONV, CONV_MIN, GAP, LIVE, OVER_MIN, SIDE_MIN, STRIP } = await import('../web/card-plan.js');
    const W = 1440 - 2 * GAP - 304 - GAP;
    assert.strictEqual(W, 1106);

    // Frame 2: nothing beside the conversation, which fills the row.
    assert.deepStrictEqual(planRow({ width: W, sides: 0, live: false, over: 'none' }),
        { over: 'none', side: 'none', conv: 'fill' });
    ok('nothing open: the conversation fills the row');

    // Frame 1: an orchestrator with nothing else open — Overview card, conversation 600.
    assert.deepStrictEqual(planRow({ width: W, sides: 0, live: false, over: 'auto' }),
        { over: 'card', side: 'none', conv: 'fixed' });
    ok('an orchestrator: Overview card beside a 600px conversation');

    // Frames 3, 4, 6, 8: one or two side cards fit in a row at 240+.
    assert.deepStrictEqual(planRow({ width: W, sides: 1, live: false, over: 'none' }),
        { over: 'none', side: 'row', conv: 'fixed' });
    assert.deepStrictEqual(planRow({ width: W, sides: 2, live: false, over: 'none' }),
        { over: 'none', side: 'row', conv: 'fixed' });
    ok('one or two side cards sit in a row beside a 600px conversation');

    // Frame 5: the Live Board and two side cards — no room for 2×240 even at
    // 520, so they stack and the conversation sits at its floor.
    assert.deepStrictEqual(planRow({ width: W, sides: 2, live: true, over: 'none' }),
        { over: 'none', side: 'stack', conv: 'floor' });
    ok('Live Board plus two side cards: the side cards stack');

    // Frame 7: an orchestrator with Changes open — the Overview collapses first.
    assert.deepStrictEqual(planRow({ width: W, sides: 1, live: false, over: 'auto' }),
        { over: 'strip', side: 'row', conv: 'fixed' });
    ok('Overview collapses to its strip before anything else gives way');

    // ...unless the user expanded it: then the conversation shrinks and the
    // side cards stack around it instead.
    const open = planRow({ width: W, sides: 1, live: false, over: 'open' });
    assert.strictEqual(open.over, 'card');
    ok('an Overview the user expanded stays a card');

    // The conversation gives up 600 → 520 before the side cards stack: a row
    // exactly wide enough for 520 + three side cards is a row, not a stack.
    const three = CONV_MIN + GAP + 3 * SIDE_MIN + 2 * GAP;
    assert.strictEqual(planRow({ width: three, sides: 3, live: false, over: 'none' }).side, 'row');
    assert.strictEqual(planRow({ width: three - 1, sides: 3, live: false, over: 'none' }).side, 'stack');
    ok('the conversation shrinks to 520 before the side cards stack');

    // The Overview's threshold: exactly room for it at OVER_MIN.
    const edge = CONV + GAP + OVER_MIN + GAP + SIDE_MIN;
    assert.strictEqual(planRow({ width: edge, sides: 1, live: false, over: 'auto' }).over, 'card');
    assert.strictEqual(planRow({ width: edge - 1, sides: 1, live: false, over: 'auto' }).over, 'strip');
    ok('the Overview is a card exactly while it has OVER_MIN');

    // The Live Board's 300 and its gap come off the row first.
    assert.strictEqual(planRow({ width: edge + LIVE + GAP, sides: 1, live: true, over: 'auto' }).over, 'card');
    assert.strictEqual(planRow({ width: edge + LIVE + GAP - 1, sides: 1, live: true, over: 'auto' }).over, 'strip');
    ok('the Live Board is paid for before anything else is placed');

    // The strip's own width counts when deciding to stack.
    const withStrip = STRIP + GAP + CONV_MIN + GAP + 2 * SIDE_MIN + GAP;
    assert.strictEqual(planRow({ width: withStrip, sides: 2, live: false, over: 'auto' }).side, 'row');
    assert.strictEqual(planRow({ width: withStrip - 1, sides: 2, live: false, over: 'auto' }).side, 'stack');
    ok('the strip is counted when the side cards decide to stack');

    // Only the Live Board beside the conversation: it still fills the rest.
    assert.deepStrictEqual(planRow({ width: W, sides: 0, live: true, over: 'none' }),
        { over: 'none', side: 'none', conv: 'fill' });
    ok('the Live Board alone leaves the conversation filling the rest');

    console.log(`\ncard-plan: ${pass} passed`);
})().catch((err) => { console.error(err); process.exit(1); });
