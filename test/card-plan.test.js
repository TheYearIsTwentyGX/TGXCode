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
    const m = await import('../web/card-plan.js');
    const { CONV, CONV_MIN, GAP, LIVE, LIVE_MAX, LIVE_MIN, OVER_MIN, OPEN_AT, RAIL_MAX, RAIL_MIN, SIDE_MIN, STRIP } = m;
    // The arrangement only, for the checks written before there were widths.
    const planRow = (o) => { const p = m.planRow(o); return { over: p.over, side: p.side, conv: p.conv }; };
    const full = m.planRow;
    const { COLUMN, LEAD, movePair, moveSplit, overDrag, railMax, railWidth } = m;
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


    // ── the user's widths ──

    // With nothing dragged, the widths are the defaults the CSS had.
    let p = full({ width: 1300, sides: 1, live: true, over: 'none' });
    assert.deepStrictEqual(p.w, { conv: CONV, live: LIVE });
    assert.strictEqual(p.fill, 'sides');
    // At 1106 there is not room for 600 + 240 + 300: the conversation gives.
    p = full({ width: W, sides: 1, live: true, over: 'none' });
    assert.deepStrictEqual(p.w, { conv: W - 2 * GAP - SIDE_MIN - LIVE, live: LIVE });
    ok('nothing dragged: conversation 600 toward 520, Live Board 300, the side card fills');

    // An Overview beside side cards, never dragged, takes the share flexbox
    // gave it: one part to the side cards' one each.
    p = full({ width: 1600, sides: 1, live: false, over: 'auto' });
    assert.strictEqual(p.over, 'card');
    assert.strictEqual(p.w.over, Math.floor((1600 - CONV - 2 * GAP) / 2));
    ok('an undragged Overview beside a side card halves what the conversation leaves');

    // A dragged conversation is drawn at its width while the side cards keep
    // their floor; past that it gives back, never under 520.
    p = full({ width: W, sides: 1, live: false, over: 'none', sizes: { conv: 700 } });
    assert.strictEqual(p.w.conv, 700);
    p = full({ width: W, sides: 1, live: false, over: 'none', sizes: { conv: 2000 } });
    assert.strictEqual(p.w.conv, W - GAP - SIDE_MIN);
    p = full({ width: 800, sides: 1, live: false, over: 'none', sizes: { conv: 2000 } });
    assert.strictEqual(p.side, 'row');
    assert.strictEqual(p.w.conv, 800 - GAP - SIDE_MIN);
    ok('a dragged conversation gets its width up to what leaves the side cards their floor');

    p = full({ width: W, sides: 1, live: false, over: 'none', sizes: { conv: 100 } });
    assert.strictEqual(p.w.conv, CONV_MIN);
    ok('a stored width under the floor is drawn at the floor');

    // Widening never stacks: a conversation dragged to 900 counts at 600 when
    // deciding, so the same row stacks exactly where it did with no drag.
    assert.strictEqual(full({ width: three, sides: 3, live: false, over: 'none', sizes: { conv: 900 } }).side, 'row');
    assert.strictEqual(full({ width: three - 1, sides: 3, live: false, over: 'none', sizes: { conv: 900 } }).side, 'stack');
    ok('a widened conversation does not make the side cards stack sooner');

    // ...and does not fold the Overview: it still decides at 600.
    assert.strictEqual(full({ width: edge, sides: 1, live: false, over: 'auto', sizes: { conv: 900 } }).over, 'card');
    // A narrowed one gives the Overview room it did not have.
    assert.strictEqual(full({ width: edge - 50, sides: 1, live: false, over: 'auto', sizes: { conv: CONV - 50 } }).over, 'card');
    ok('a widened conversation does not fold the Overview; a narrowed one keeps it open longer');

    // A wide Live Board gives back before the side cards stack.
    const fits = CONV_MIN + GAP + 2 * SIDE_MIN + GAP + GAP + LIVE;
    p = full({ width: fits, sides: 2, live: true, over: 'none', sizes: { live: 500 } });
    assert.strictEqual(p.side, 'row');
    assert.strictEqual(p.w.live, LIVE);
    assert.strictEqual(p.w.conv + p.w.live + 2 * SIDE_MIN + 3 * GAP, fits);
    ok('a widened Live Board gives its width back rather than stacking the side cards');

    // A narrowed Live Board counts as narrow: room for a row that 300 would stack.
    assert.strictEqual(full({ width: fits - 40, sides: 2, live: true, over: 'none' }).side, 'stack');
    assert.strictEqual(full({ width: fits - 40, sides: 2, live: true, over: 'none', sizes: { live: 250 } }).side, 'row');
    ok('a narrowed Live Board leaves room for the side cards in a row');

    // The Live Board's own limits.
    assert.strictEqual(full({ width: 3000, sides: 0, live: true, over: 'none', sizes: { live: 9999 } }).w.live, LIVE_MAX);
    assert.strictEqual(full({ width: 3000, sides: 0, live: true, over: 'none', sizes: { live: 10 } }).w.live, LIVE_MIN);
    ok('the Live Board stays between its minimum and maximum');

    // When the window is too short for the asks, each gives back in
    // proportion to how far it asked above its floor, and the filler keeps its.
    // Both widened by 200; the row has 140 over the defaults, so 70 each.
    p = full({ width: 1300, sides: 1, live: true, over: 'none', sizes: { conv: 800, live: 500 } });
    assert.deepStrictEqual(p.w, { conv: CONV + 70, live: LIVE + 70 });
    ok('short of room, what was widened gives back in proportion and the filler keeps its floor');

    // Shorter than the defaults, it is the conversation that gives, 600 toward
    // 520, as it always did; the Live Board keeps its 300.
    p = full({ width: 1106, sides: 1, live: true, over: 'none', sizes: { conv: 800, live: 500 } });
    assert.strictEqual(p.side, 'row');
    assert.deepStrictEqual(p.w, { conv: 1106 - 2 * GAP - SIDE_MIN - LIVE, live: LIVE });
    ok('short of the defaults, the conversation gives toward 520 and the Live Board keeps 300');

    // The Overview dragged under its minimum is folded, and stays so on any
    // width until opened; opened by hand it is a card again.
    assert.strictEqual(full({ width: 3000, sides: 0, live: false, over: 'fold' }).over, 'strip');
    assert.strictEqual(full({ width: 3000, sides: 0, live: false, over: 'open' }).over, 'card');
    ok('a folded Overview stays a strip however wide the row');

    // The Overview's asked width, beside side cards; it fills the row on its own.
    p = full({ width: 1600, sides: 1, live: false, over: 'auto', sizes: { over: 400 } });
    assert.strictEqual(p.w.over, 400);
    p = full({ width: 1600, sides: 0, live: false, over: 'auto', sizes: { over: 400, conv: 700 } });
    assert.strictEqual(p.fill, 'over');
    assert.strictEqual(p.w.over, undefined);
    assert.strictEqual(p.w.conv, 700);
    ok('the Overview keeps its dragged width beside side cards, and fills the row without them');

    // ── the rail ──
    assert.strictEqual(railWidth(null, 1440), null);
    assert.strictEqual(railWidth(360, 1440), 360);
    assert.strictEqual(railWidth(9999, 1440), RAIL_MAX);
    assert.strictEqual(railWidth(10, 1440), RAIL_MIN);
    // A narrow window keeps the conversation its floor before the rail its width.
    assert.strictEqual(railWidth(RAIL_MAX, 900), 900 - 3 * GAP - CONV_MIN);
    ok('the rail stays between its limits, and gives way to the conversation in a narrow window');

    // ── a handle moved ──
    assert.deepStrictEqual(movePair({ a: 600, b: 300, d: 50, minA: 520, minB: 240 }), { a: 650, b: 250 });
    assert.deepStrictEqual(movePair({ a: 600, b: 300, d: 500, minA: 520, minB: 240 }), { a: 660, b: 240 });
    assert.deepStrictEqual(movePair({ a: 600, b: 300, d: -500, minA: 520, minB: 240 }), { a: 520, b: 380 });
    assert.deepStrictEqual(movePair({ a: 600, b: 300, d: -500, minA: 0, minB: 240, maxB: 400 }), { a: 500, b: 400 });
    // Already squeezed under both floors: nothing moves.
    assert.deepStrictEqual(movePair({ a: 400, b: 200, d: 30, minA: 520, minB: 240 }), { a: 400, b: 200 });
    ok('a handle moves both neighbours, within their floors and ceilings');

    // The Overview's edge: a card folds under its minimum; the strip opens
    // only once pulled OPEN_AT past itself, so it does not flicker at one line.
    assert.deepStrictEqual(overDrag(OVER_MIN, false), { strip: false, w: OVER_MIN });
    assert.deepStrictEqual(overDrag(OVER_MIN - 1, false), { strip: true, w: STRIP });
    assert.deepStrictEqual(overDrag(STRIP + OPEN_AT - 1, true), { strip: true, w: STRIP });
    assert.deepStrictEqual(overDrag(STRIP + OPEN_AT, true), { strip: false, w: OVER_MIN });
    assert.deepStrictEqual(overDrag(500, true), { strip: false, w: 500 });
    ok('the Overview snaps to its strip under its minimum, and opens when dragged out');

    // Side cards keep proportions: the pair's weights follow the boundary and
    // keep their sum, so the third card and a card opened later keep an even share.
    const w = moveSplit([1, 1, 1], 0, { a: 300, b: 300, d: 60, min: SIDE_MIN });
    assert.ok(Math.abs(w[0] - 1.2) < 1e-9 && Math.abs(w[1] - 0.8) < 1e-9 && w[2] === 1);
    assert.ok(Math.abs(w[0] + w[1] - 2) < 1e-9);
    const floor = moveSplit([1, 1], 0, { a: 300, b: 300, d: 200, min: SIDE_MIN });
    assert.ok(Math.abs(floor[1] * 600 / 2 - SIDE_MIN) < 1e-9);
    ok('side cards dragged among themselves keep proportions, within their floor');

    // ── the activity layout ─────────────────────────────────────────────
    // No top bar, so the row is as tall as the window less its inset, and a
    // 60px column of views stands before a 272px rail: at 1440 the row is
    // 1440 − 2×10 − (60 + 10) − 272 − 10 = 1068px, 38 less than under the bar.
    const RAIL_B = 272;
    const rowB = (win, rail = RAIL_B) => win - 2 * GAP - LEAD.activity - rail - GAP;
    assert.strictEqual(LEAD.classic, 0);
    assert.strictEqual(LEAD.activity, COLUMN + GAP);
    assert.strictEqual(rowB(1440), 1068);
    assert.strictEqual(rowB(1440), W - 38);
    ok('activity: the column and its gap come out of the row');

    p = full({ width: rowB(1440), sides: 0, live: false, over: 'auto' });
    assert.strictEqual(p.over, 'card');
    assert.strictEqual(p.w.conv, CONV);
    assert.ok(rowB(1440) - p.w.conv - GAP >= OVER_MIN);
    p = full({ width: rowB(1440), sides: 1, live: false, over: 'auto' });
    assert.deepStrictEqual([p.over, p.side, p.w.conv], ['strip', 'row', CONV]);
    ok('activity at 1440: Overview card alone, its strip beside a side card, conversation 600');

    // Two side cards still stand side by side, by taking from the conversation;
    // the Live Board with them stacks them.
    p = full({ width: rowB(1440), sides: 2, live: false, over: 'none' });
    assert.strictEqual(p.side, 'row');
    assert.ok(p.w.conv >= CONV_MIN && p.w.conv < CONV);
    assert.strictEqual(p.w.conv + 2 * SIDE_MIN + 2 * GAP, rowB(1440));
    assert.strictEqual(full({ width: rowB(1440), sides: 2, live: true, over: 'none' }).side, 'stack');
    ok('activity at 1440: two side cards at 240 each; with the Live Board they stack');

    // 1920: room for the lot. 1000 (its rail 232px): one card stacks beside the floor.
    p = full({ width: rowB(1920), sides: 2, live: true, over: 'none' });
    assert.deepStrictEqual([p.side, p.w.conv, p.w.live], ['row', CONV, LIVE]);
    p = full({ width: rowB(1000, 232), sides: 1, live: false, over: 'none' });
    assert.deepStrictEqual([p.side, p.conv], ['stack', 'floor']);
    ok('activity at 1920 and 1000: all in a row, and one card beside the floor');

    // The rail's ceiling leaves the conversation its floor after the column too.
    assert.strictEqual(railMax(1440, LEAD.activity), RAIL_MAX);
    const tight = 1000;
    assert.strictEqual(railMax(tight, LEAD.activity), railMax(tight) - LEAD.activity);
    assert.strictEqual(rowB(tight, railWidth(RAIL_MAX, tight, LEAD.activity)), CONV_MIN);
    assert.strictEqual(railMax(600, LEAD.activity), RAIL_MIN);
    assert.strictEqual(railWidth(null, tight, LEAD.activity), null);
    ok('activity: the rail stops 70px sooner, for the column before it');

    console.log(`\ncard-plan: ${pass} passed`);
})().catch((err) => { console.error(err); process.exit(1); });
