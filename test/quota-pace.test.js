'use strict';

// The pace and time-to-limit math, bridge/quota-pace.js, on its own.
//
// Everything here is arithmetic on percentages and unix seconds, and every way it
// goes wrong is quiet: a sign flipped tells somebody they are behind when they
// are about to run out, and a reading from the last window dragged into this one
// forecasts a limit that already reset. So each case below states the numbers.

const assert = require('assert');

const { paceOf, PaceRing, slope, MIN_SPAN_SECS } = require('../bridge/quota-pace');

const H = 3600;
const FIVE = 5 * H;
const WEEK = 7 * 24 * H;
const T0 = 1_800_000_000;   // a window start, in unix seconds

let n = 0;
function test(name, fn) {
    fn();
    n++;
    console.log(`  ok  ${name}`);
}

console.log('quota-pace');

test('even burn: on pace at the halfway mark is 0 ahead', () => {
    const now = T0 + 2.5 * H;
    const p = paceOf([{ pct: 50, at: now }], { windowSecs: FIVE, resetsAt: T0 + FIVE, now });
    assert.strictEqual(p.expectedPercent, 50);
    assert.strictEqual(p.aheadBy, 0);
    assert.strictEqual(p.basis, 'window');
    assert.strictEqual(p.estimate, true);
    // 50% in 2.5h is 20%/h, which lands on 100% exactly at the reset: not before.
    assert.strictEqual(p.ratePerHour, 20);
    assert.strictEqual(p.hitsLimitAt, null);
    assert.strictEqual(p.atResetPercent, 100);
});

test('ahead of pace: a hit before the reset, at the right minute', () => {
    const now = T0 + 1 * H;
    const p = paceOf([{ pct: 40, at: now }], { windowSecs: FIVE, resetsAt: T0 + FIVE, now });
    assert.strictEqual(p.expectedPercent, 20);
    assert.strictEqual(p.aheadBy, 20);
    // 40%/h from 40% at 1h reaches 100% at 2.5h.
    assert.strictEqual(p.hitsLimitAt, T0 + 2.5 * H);
});

test('behind pace: will not run out, and says where the reset leaves it', () => {
    const now = T0 + 3 * 24 * H;   // three days into a week
    const p = paceOf([{ pct: 15, at: now }], { windowSecs: WEEK, resetsAt: T0 + WEEK, now });
    assert.ok(p.aheadBy < 0, 'behind is negative');
    assert.strictEqual(p.hitsLimitAt, null);
    assert.strictEqual(p.atResetPercent, 35);   // 5%/day for seven days
});

test('recent readings are smoothed by a least-squares slope', () => {
    // 10%/h with noise of ±1 around the line, over an hour.
    const rs = [0, 15, 30, 45, 60].map((m, i) => ({
        at: T0 + H + m * 60, pct: 20 + (m / 60) * 10 + (i % 2 ? 1 : -1) * 0.5,
    }));
    const now = rs[rs.length - 1].at;
    const p = paceOf(rs, { windowSecs: FIVE, resetsAt: T0 + FIVE, now });
    assert.strictEqual(p.basis, 'recent');
    assert.ok(Math.abs(p.ratePerHour - 10) < 1.5, `rate ${p.ratePerHour} ≈ 10`);
    assert.strictEqual(p.readings, 5);
});

test('readings too close together fall back to the window average', () => {
    const now = T0 + 2 * H;
    const rs = [{ at: now - 120, pct: 20 }, { at: now, pct: 21 }];   // two minutes, 30%/h if trusted
    assert.strictEqual(slope(rs), null);
    const p = paceOf(rs, { windowSecs: FIVE, resetsAt: T0 + FIVE, now });
    assert.strictEqual(p.basis, 'window');
    assert.strictEqual(p.ratePerHour, 10.5);
});

test('a flat rate never reaches the limit', () => {
    const rs = [0, 20, 40].map(m => ({ at: T0 + H + m * 60, pct: 30 }));
    const now = rs[2].at;
    const p = paceOf(rs, { windowSecs: FIVE, resetsAt: T0 + FIVE, now });
    assert.strictEqual(p.basis, 'recent');
    assert.strictEqual(p.ratePerHour, 0);
    assert.strictEqual(p.hitsLimitAt, null);
    assert.strictEqual(p.atResetPercent, 30);
});

test('a rate of exactly 0 from the window average says nothing about a limit', () => {
    const now = T0 + 2 * H;
    const p = paceOf([{ at: now, pct: 0 }], { windowSecs: FIVE, resetsAt: T0 + FIVE, now });
    assert.strictEqual(p.ratePerHour, 0);
    assert.strictEqual(p.hitsLimitAt, null);
    assert.strictEqual(p.atResetPercent, 0);
    assert.strictEqual(p.aheadBy, -40);
});

test('a falling slope is not extrapolated: the window average stands in', () => {
    const rs = [{ at: T0 + H, pct: 40 }, { at: T0 + H + MIN_SPAN_SECS + 60, pct: 35 }];
    const now = rs[1].at;
    const p = paceOf(rs, { windowSecs: FIVE, resetsAt: T0 + FIVE, now });
    assert.strictEqual(p.basis, 'window');
    assert.ok(p.ratePerHour > 0);
});

test('the ring drops earlier readings a newer one contradicts', () => {
    // A stale 34% from one source arriving between fresher readings from another
    // made the slope negative and the forecast "never" on a window at 72% and
    // climbing — seen on the demo bridge.
    const ring = new PaceRing();
    const reset = T0 + FIVE;
    ring.observe('k', { pct: 52, at: T0 + H, resetsAt: reset });
    ring.observe('k', { pct: 61, at: T0 + H + 1200, resetsAt: reset });
    ring.observe('k', { pct: 72, at: T0 + H + 2400, resetsAt: reset });
    let list = ring.observe('k', { pct: 34, at: T0 + H + 1800, resetsAt: reset });
    assert.deepStrictEqual(list.map(r => r.pct), [34, 72], 'the readings above the stale one before it go');
    // And a newer reading lower than everything keeps only itself.
    list = ring.observe('k', { pct: 20, at: T0 + H + 3000, resetsAt: reset });
    assert.deepStrictEqual(list.map(r => r.pct), [20]);
});

test('the first 5% of a window says nothing', () => {
    const early = T0 + 0.04 * FIVE;
    assert.strictEqual(paceOf([{ pct: 3, at: early }], { windowSecs: FIVE, resetsAt: T0 + FIVE, now: early }), null);
    const later = T0 + 0.06 * FIVE;
    assert.ok(paceOf([{ pct: 3, at: later }], { windowSecs: FIVE, resetsAt: T0 + FIVE, now: later }));
});

test('nothing to say: unknown length, no reset, past reset, spent, rejected, stale reading', () => {
    const now = T0 + 2 * H;
    const r = [{ pct: 30, at: now }];
    assert.strictEqual(paceOf(r, { windowSecs: null, resetsAt: T0 + FIVE, now }), null);
    assert.strictEqual(paceOf(r, { windowSecs: FIVE, resetsAt: null, now }), null);
    assert.strictEqual(paceOf(r, { windowSecs: FIVE, resetsAt: now - 1, now }), null);
    assert.strictEqual(paceOf([{ pct: 100, at: now }], { windowSecs: FIVE, resetsAt: T0 + FIVE, now }), null);
    assert.strictEqual(paceOf(r, { windowSecs: FIVE, resetsAt: T0 + FIVE, now, status: 'rejected' }), null);
    // A reading taken before this window began is about the last window.
    assert.strictEqual(paceOf([{ pct: 80, at: T0 - 60 }], { windowSecs: FIVE, resetsAt: T0 + FIVE, now }), null);
    assert.strictEqual(paceOf([], { windowSecs: FIVE, resetsAt: T0 + FIVE, now }), null);
});

test('the ring dedupes, orders, and caps', () => {
    const ring = new PaceRing(3);
    const reset = T0 + FIVE;
    ring.observe('k', { pct: 10, at: T0 + 100, resetsAt: reset });
    ring.observe('k', { pct: 10, at: T0 + 100, resetsAt: reset });
    assert.strictEqual(ring.observe('k', { pct: 9, at: T0 + 50, resetsAt: reset }).length, 2, 'an older reading goes in order');
    ring.observe('k', { pct: 12, at: T0 + 200, resetsAt: reset });
    const list = ring.observe('k', { pct: 13, at: T0 + 300, resetsAt: reset });
    assert.deepStrictEqual(list.map(r => r.at), [T0 + 100, T0 + 200, T0 + 300]);
    // A second source at the same moment replaces rather than doubles.
    assert.strictEqual(ring.observe('k', { pct: 14, at: T0 + 300, resetsAt: reset }).length, 3);
    // A null reading adds nothing.
    assert.strictEqual(ring.observe('k', { pct: null, at: T0 + 400, resetsAt: reset }).length, 3);
});

test('a reset mid-ring starts the ring again instead of dragging the old window in', () => {
    const ring = new PaceRing();
    const reset1 = T0 + FIVE;
    ring.observe('k', { pct: 70, at: T0 + 3 * H, resetsAt: reset1 });
    ring.observe('k', { pct: 90, at: T0 + 4 * H, resetsAt: reset1 });
    // A jitter of a second from the other source is the same window.
    assert.strictEqual(ring.observe('k', { pct: 92, at: T0 + 4.2 * H, resetsAt: reset1 + 1 }).length, 3);
    const reset2 = reset1 + FIVE;
    const list = ring.observe('k', { pct: 5, at: reset1 + 0.5 * H, resetsAt: reset2 });
    assert.deepStrictEqual(list, [{ pct: 5, at: reset1 + 0.5 * H }]);
    // And the pace is about the new window alone: 5% in half an hour.
    const p = ring.paceFor('k', { usedPercent: 5, usedPercentAt: reset1 + 0.5 * H, resetsAt: reset2,
        windowSecs: FIVE, status: 'allowed' }, reset1 + 0.5 * H);
    assert.strictEqual(p.basis, 'window');
    assert.strictEqual(p.ratePerHour, 10);
});

test('readings older than the window start are left out of the slope even if the ring has them', () => {
    // A ring fed without a reset time (null) cannot tell windows apart; paceOf can.
    const rs = [{ pct: 95, at: T0 - H }, { pct: 10, at: T0 + H }, { pct: 20, at: T0 + 2 * H }];
    const now = T0 + 2 * H;
    const p = paceOf(rs, { windowSecs: FIVE, resetsAt: T0 + FIVE, now });
    assert.strictEqual(p.readings, 2);
    assert.strictEqual(p.ratePerHour, 10);
});

test('a Codex window paces from windowDurationMins', () => {
    const { windowsOf } = require('../bridge/codex/quota');
    const at = T0 + 10 * 24 * H;
    const [w] = windowsOf({ primary: { usedPercent: 60, windowDurationMins: 30 * 24 * 60, resetsAt: T0 + 30 * 24 * H } },
        at, at);
    assert.strictEqual(w.windowSecs, 30 * 24 * H);
    const p = new PaceRing().paceFor('codex:primary', w, at);
    // 60% in ten days of thirty: 6%/day, 100% on day 16.67, before the reset.
    assert.ok(p.aheadBy > 26 && p.aheadBy < 27);
    assert.ok(p.hitsLimitAt > T0 + 16 * 24 * H && p.hitsLimitAt < T0 + 17 * 24 * H);
});

test('Claude windows carry their length; overage has none', () => {
    const { WINDOW_SECS } = require('../bridge/usage');
    assert.strictEqual(WINDOW_SECS.five_hour, FIVE);
    assert.strictEqual(WINDOW_SECS.seven_day, WEEK);
    assert.strictEqual(WINDOW_SECS.overage, undefined);
});

console.log(`quota-pace: ${n} passed`);
