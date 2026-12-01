'use strict';

// Budgets for unattended work (bridge/budget.js), on their own — no bridge.
//
// The failure that matters is silent in both directions: a budget that never
// trips lets a loop run all night, and one that files a notice on every status
// event buzzes the phone a hundred times for one stop. So this pins the unit
// per runtime, the baseline, exactly one notice per trip, the quiet re-stop,
// re-arming on a change, and the throttle on the mid-turn check.
//
// XDG_DATA_HOME is set before the require: bridge/config.js builds STATE_DIR
// from it at load, and the store must not touch the user's real budgets.json.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-budget-'));
process.env.XDG_DATA_HOME = home;

const {
    Budgets, parseBudget, limitFor, fitsRuntime, tighter, describeLimit, tripText, check, FILE,
} = require('../bridge/budget');

assert.ok(FILE.startsWith(home), `budget store must be under the temp home, got ${FILE}`);

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

const claudeOut = (costUsd, tokens = 1000) => ({ priced: true, totals: { costUsd, tokens, messages: 1 } });
const codexOut = (tokens) => ({ priced: false, totals: { costUsd: 0, tokens, messages: 1 } });

// --- parsing --------------------------------------------------------------
assert.deepStrictEqual(parseBudget(null), { budget: null });
assert.deepStrictEqual(parseBudget(undefined), { budget: null });
assert.deepStrictEqual(parseBudget({ usd: 5 }), { budget: { usd: 5 } });
assert.deepStrictEqual(parseBudget({ usd: '2.499' }), { budget: { usd: 2.5 } });
assert.deepStrictEqual(parseBudget({ tokens: 2000000 }), { budget: { tokens: 2000000 } });
assert.deepStrictEqual(parseBudget({ usd: 1, tokens: 5 }), { budget: { usd: 1, tokens: 5 } });
for (const bad of [5, 'five', [], {}, { usd: 0 }, { usd: -1 }, { usd: 1e9 }, { tokens: 1.5 }, { tokens: 0 }]) {
    assert.ok(parseBudget(bad).error, `should refuse ${JSON.stringify(bad)}`);
}
ok('parseBudget takes {usd}/{tokens}, refuses the rest');

// --- unit per runtime -----------------------------------------------------
assert.deepStrictEqual(limitFor({ usd: 5, tokens: 9 }, 'claude'), { usd: 5 });
assert.deepStrictEqual(limitFor({ usd: 5, tokens: 9 }, 'codex'), { tokens: 9 });
assert.strictEqual(limitFor({ usd: 5 }, 'codex'), null);
assert.strictEqual(limitFor(null, 'claude'), null);
assert.strictEqual(fitsRuntime({ usd: 5 }, 'claude'), null);
assert.match(fitsRuntime({ usd: 5 }, 'codex'), /tokens/);
assert.match(fitsRuntime({ tokens: 5 }, 'claude'), /API-equivalent/);
assert.strictEqual(fitsRuntime(null, 'codex'), null);
ok('Claude is measured in API-equivalent dollars, Codex in tokens');

// --- tighter: an orchestrator may lower the user's cap, never raise it -----
assert.deepStrictEqual(tighter({ usd: 10 }, { usd: 5 }), { usd: 5 });
assert.deepStrictEqual(tighter({ usd: 3 }, { usd: 5 }), { usd: 3 });
assert.deepStrictEqual(tighter(null, { usd: 5 }), { usd: 5 });
assert.deepStrictEqual(tighter({ tokens: 7 }, null), { tokens: 7 });
assert.deepStrictEqual(tighter({ usd: 9 }, { usd: 5, tokens: 100 }), { usd: 5, tokens: 100 });
assert.strictEqual(tighter(null, null), null);
ok('tighter keeps the lower of each');

// --- wording --------------------------------------------------------------
assert.strictEqual(describeLimit({ usd: 5 }), '$5.00 API-equivalent');
assert.strictEqual(describeLimit({ tokens: 2000000 }), '2,000,000-token');
assert.strictEqual(tripText({ limit: { usd: 5 }, source: { kind: 'worker', title: 'X' } }),
    'Worker "X" hit its $5.00 API-equivalent budget');
assert.strictEqual(tripText({ limit: { tokens: 10 }, source: { kind: 'schedule' } }),
    'Schedule hit its 10-token budget');
ok('the notice says who, how much, and that dollars are API-equivalent');

// --- pure check, with a baseline -------------------------------------------
assert.deepStrictEqual(check({ limit: { usd: 5 }, baseline: 0 }, claudeOut(4.99)), { over: false, spent: 4.99 });
assert.strictEqual(check({ limit: { usd: 5 }, baseline: 0 }, claudeOut(5)).over, true);
// $3 spent before the budget was set: $7.50 in all is $4.50 against it.
assert.strictEqual(check({ limit: { usd: 5 }, baseline: 3 }, claudeOut(7.5)).over, false);
assert.strictEqual(check({ limit: { usd: 5 }, baseline: 3 }, claudeOut(8)).over, true);
assert.strictEqual(check({ limit: { tokens: 100 }, baseline: 0 }, codexOut(99)).over, false);
assert.strictEqual(check({ limit: { tokens: 100 }, baseline: 0 }, codexOut(100)).over, true);
assert.strictEqual(check(null, claudeOut(100)).over, false);
ok('check nets out the baseline, in the limit\'s unit');

// --- store: one notice per trip, then quiet re-stops ------------------------
function fresh(extra = {}) {
    try { fs.unlinkSync(FILE); } catch { /* none yet */ }
    const trips = [];
    let t = 1_000_000;
    const b = new Budgets({
        now: () => t,
        onTrip: (id, entry, info) => trips.push({ id, first: info.first, spent: info.spent }),
        ...extra,
    });
    return { b, trips, tick: (ms) => { t += ms; } };
}

{
    const { b, trips } = fresh();
    b.set('s1', { usd: 5 }, { source: { kind: 'schedule', id: 'r1', title: 'Nightly' } });
    assert.strictEqual(b.onSpend('s1', claudeOut(1)).over, false);
    assert.strictEqual(trips.length, 0);
    const r = b.onSpend('s1', claudeOut(5.2));
    assert.strictEqual(r.over, true);
    assert.strictEqual(r.first, true);
    assert.deepStrictEqual(trips.map(x => x.first), [true]);
    assert.ok(b.get('s1').trippedAt, 'tripped is recorded');
    // Its queue is held from now on.
    assert.strictEqual(b.isHeld('s1'), true);
    assert.strictEqual(b.isHeld('nobody'), false);
    // A later turn's end is judged again, quietly; a busy status is left to the hold.
    b.onSpend('s1', claudeOut(5.4));
    b.onStatus({ sessionId: 's1', state: 'busy' });
    assert.deepStrictEqual(trips.map(x => x.first), [true, false]);
    // No budget, no stop.
    b.onSpend('nobody', claudeOut(1000));
    b.onStatus({ sessionId: 'nobody', state: 'busy' });
    assert.strictEqual(trips.length, 2);
    ok('one notice per trip; after it the queue is held');
}

{
    const { b, trips } = fresh();
    b.set('s2', { usd: 5 }, { source: { kind: 'session' } });
    b.onSpend('s2', claudeOut(6));
    assert.strictEqual(trips.length, 1);
    // Raised to $10 in all, not $10 more: the baseline stays.
    assert.strictEqual(b.isHeld('s2'), true);
    const e = b.set('s2', { usd: 10 });
    assert.strictEqual(e.trippedAt, null, 'a change re-arms it');
    assert.strictEqual(b.isHeld('s2'), false, 'and lets the queue go');
    assert.strictEqual(e.baseline, 0);
    assert.strictEqual(e.source.kind, 'session', 'the source is kept');
    assert.strictEqual(b.onSpend('s2', claudeOut(8)).over, false);
    b.onStatus({ sessionId: 's2', state: 'busy' });
    assert.strictEqual(trips.length, 1, 'a re-armed budget does not stop on status alone');
    assert.strictEqual(b.onSpend('s2', claudeOut(10.5)).first, true);
    assert.strictEqual(trips.length, 2);
    // Cleared: nothing left to trip.
    assert.strictEqual(b.set('s2', null), null);
    assert.strictEqual(b.get('s2'), null);
    b.onSpend('s2', claudeOut(50));
    assert.strictEqual(trips.length, 2);
    ok('raising re-arms with the same baseline; clearing removes it');
}

{
    const { b, trips } = fresh();
    b.set('cx', { tokens: 1000 }, { source: { kind: 'worker', title: 'W' } });
    assert.strictEqual(b.onSpend('cx', codexOut(999)).over, false);
    assert.strictEqual(b.onSpend('cx', codexOut(1000)).over, true);
    assert.strictEqual(trips.length, 1);
    const st = b.status('cx', codexOut(1000));
    assert.strictEqual(st.basis, 'tokens');
    assert.strictEqual(st.hint, undefined, 'no dollar hint on a token budget');
    assert.strictEqual(b.status('nope', null), null);
    ok('a Codex budget counts tokens');
}

{
    const { b } = fresh();
    b.set('s3', { usd: 2 }, { baseline: 1.5 });
    const st = b.status('s3', claudeOut(2));
    assert.strictEqual(st.basis, 'api-equivalent');
    assert.match(st.hint, /not a charge/);
    assert.strictEqual(st.spent, 0.5);
    ok('status says API-equivalent, with the hint, net of the baseline');
}

// --- persistence and re-keying -------------------------------------------
{
    const { b } = fresh();
    b.set('tmp-id', { tokens: 50 }, { source: { kind: 'worker' } });
    assert.ok(b.rekey('tmp-id', 'real-id'));
    assert.strictEqual(b.get('tmp-id'), null);
    const again = new Budgets();
    assert.deepStrictEqual(again.get('real-id').limit, { tokens: 50 });
    assert.strictEqual(again.rekey('missing', 'x'), false);
    ok('saved to disk, read back by another instance, and re-keyed when Codex mints the id');
}

// --- the mid-turn check is throttled, and only for budgeted sessions -------
(async () => {
    const refreshed = [];
    let spent = 1;
    const { b, trips, tick } = fresh({
        everyMs: 30_000,
        refresh: async (id) => { refreshed.push(id); return claudeOut(spent); },
    });
    b.set('busy', { usd: 5 });
    // A turn a moment old is not measured: an interrupt then can wedge it.
    b.onStatus({ sessionId: 'busy', state: 'busy', busySince: 1_000_000 - 1000 });
    await new Promise(r => setImmediate(r));
    assert.deepStrictEqual(refreshed, [], 'not in a turn\'s first seconds');
    b.onStatus({ sessionId: 'busy', state: 'busy' });
    b.onStatus({ sessionId: 'busy', state: 'busy' });
    b.onStatus({ sessionId: 'other', state: 'busy' });
    await new Promise(r => setImmediate(r));
    assert.deepStrictEqual(refreshed, ['busy'], 'one refresh, and none for a session with no budget');
    tick(10_000);
    b.onStatus({ sessionId: 'busy', state: 'busy' });
    await new Promise(r => setImmediate(r));
    assert.strictEqual(refreshed.length, 1, 'not again within the interval');
    tick(25_000);
    spent = 6;
    b.onStatus({ sessionId: 'busy', state: 'busy' });
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    assert.strictEqual(refreshed.length, 2);
    assert.deepStrictEqual(trips.map(x => x.first), [true], 'tripped mid-turn, once');
    ok('the mid-turn refresh runs at most once per interval, for budgeted sessions only');

    fs.rmSync(home, { recursive: true, force: true });
    console.log(`\n${pass} groups passed`);
})().catch((err) => { console.error(err); process.exit(1); });
