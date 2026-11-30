'use strict';

// Auto-settle and snooze (bridge/settle.js), and the flags they live in, with no
// bridge and no `claude`.
//
// The bugs worth catching here do not show at a glance: a backlog of merged
// sessions archived the first time the feature runs, a session restored by hand
// archived again thirty seconds later by the same merged PR, a manual archive
// undone by a message, a snooze written by one bridge lost to another's save.
//
// **XDG_DATA_HOME is set before the require**, for standing.test.js's reason:
// bridge/config.js builds STATE_DIR at require time.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-settle-'));
process.env.XDG_DATA_HOME = home;
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));

const { Flags, STATE_FILE } = require('../bridge/flags');
const notes = require('../bridge/session-notes');
const { Settler, decide, settleable, mayAutoSettle, DAY_MS } = require('../bridge/settle');

assert.ok(STATE_FILE.startsWith(home), 'refusing to run: STATE_FILE is not under the temp dir');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

const ID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const iso = (ms) => new Date(ms).toISOString();

/** A Flags whose debounced write happens now. */
function flagsNow() {
    const f = new Flags();
    f.save = () => f._write();
    return f;
}

function reset() {
    try { fs.unlinkSync(STATE_FILE); } catch { /* none */ }
    fs.rmSync(path.join(home, 'tgxcode', 'session-notes'), { recursive: true, force: true });
}

/** A settler over stub index/pool, with summaries built from `rows`. */
function rig({ rows = [], statuses = {}, prs = {}, prefs = { onPr: true, idleDays: 0 }, canSettle = true } = {}) {
    const flags = flagsNow();
    const told = [];
    const byId = new Map(rows.map(r => [r.sessionId, r]));
    const summary = (id) => {
        const r = byId.get(id);
        if (!r) return null;
        const f = flags.get(id);
        return { pinned: false, test: false, prs: [], ...r, ...f, archived: f.archived,
            pinned: f.pinned || !!r.pinned };
    };
    const index = {
        summary,
        get: () => null,
        list: () => rows.map(r => summary(r.sessionId)).filter(s => !s.test),
    };
    const s = new Settler({
        flags, index,
        pool: { statuses: () => statuses },
        prefs: () => prefs,
        prsFor: async (list) => new Map(list.map(x => [x.sessionId, prs[x.sessionId] || []])),
        notes,
        broadcast: (name, p) => told.push([name, p]),
        canSettle,
    });
    return { flags, settle: s, told, byId };
}

(async () => {
    // --- the store ----------------------------------------------------------

    {
        reset();
        const a = flagsNow();
        const b = flagsNow();
        a.snooze(ID(1), { until: Date.now() + 3600_000 });
        b.settle(ID(2), { reason: 'pr-merged', at: Date.now(), pr: { repo: 'o/r', number: 7 } });
        b.setAutoSettle(ID(3), 'never');
        const c = flagsNow();
        assert.ok(c.get(ID(1)).snoozed, 'a snooze from one bridge survives another bridge saving');
        assert.strictEqual(c.get(ID(2)).settled.pr.number, 7);
        assert.strictEqual(c.get(ID(2)).archived, true, 'settling archives');
        assert.strictEqual(c.get(ID(3)).autoSettle, 'never');
        ok('snooze, settle and Never from two bridges merge on write');
    }

    {
        reset();
        const f = flagsNow();
        f.snooze(ID(1), { until: null });
        f.set(ID(1), { archived: true });
        assert.strictEqual(f.get(ID(1)).snoozed, null, 'archiving ends a snooze');
        f.settle(ID(2), { reason: 'idle', at: 1 });
        f.set(ID(2), { archived: true });
        assert.strictEqual(f.get(ID(2)).settled, null, 'archiving by hand makes the archive yours');
        assert.strictEqual(f.unsettle(ID(2)), false, 'and the app cannot take back what is yours');
        assert.strictEqual(f.get(ID(2)).archived, true);
        f.snooze(ID(3), { until: null });
        f.set(ID(3), { pinned: true });
        assert.ok(f.get(ID(3)).snoozed, 'pinning keeps a snooze');
        f.settle(ID(4), { reason: 'idle', at: 1 });
        f.set(ID(4), { pinned: true });
        assert.strictEqual(f.get(ID(4)).archived, false);
        assert.ok(f.backAt(ID(4)) > 0, 'pinning out of an archive stamps when it came back');
        f.forget(ID(3));
        assert.strictEqual(f.get(ID(3)).snoozed, null, 'forget drops the snooze');
        f.snooze(ID(5), { until: null });
        f.prune(new Set(), 0);
        assert.strictEqual(f.get(ID(5)).snoozed, null, 'prune covers snoozes');
        ok('archive, pin, forget and prune keep the new fields straight');
    }

    {
        reset();
        const f = flagsNow();
        assert.strictEqual(f.since(1000), 1000);
        assert.strictEqual(f.since(5000), 1000, 'stamped once');
        const g = flagsNow();
        assert.strictEqual(g.settleSince, 1000, 'and persisted');
        ok('settleSince is stamped once and kept');
    }

    // --- the decision ---------------------------------------------------------

    {
        const floor = Date.parse('2026-11-01T00:00:00Z');
        const now = floor + 30 * DAY_MS;
        const merged = (n, at) => ({ number: n, repo: 'o/r', status: 'merged', updatedAt: iso(at) });
        const opts = { onPr: true, idleDays: 0, floor, now };
        assert.deepStrictEqual(decide({}, [merged(3, floor + 1000)], opts),
            { reason: 'pr-merged', pr: { repo: 'o/r', number: 3 } });
        assert.strictEqual(decide({}, [merged(3, floor - 1000)], opts), null,
            'a PR merged before the feature first ran is left to Hide finished');
        assert.strictEqual(decide({}, [merged(3, floor + 1000), { number: 4, status: 'open' }], opts), null,
            'one PR still open keeps it');
        assert.strictEqual(decide({}, [{ number: 4, status: 'unknown' }], opts), null, 'unknown is not done');
        assert.strictEqual(decide({}, [{ number: 4, repo: 'o/r', status: 'closed', updatedAt: iso(floor + 5) }], opts).reason,
            'pr-closed');
        assert.strictEqual(decide({}, [merged(3, floor + 5)], { ...opts, onPr: false }), null, 'onPr off');

        const idle = { ...opts, onPr: false, idleDays: 14 };
        assert.strictEqual(decide({ lastTs: iso(now - 20 * DAY_MS) }, null, idle).reason, 'idle');
        assert.strictEqual(decide({ lastTs: iso(now - 10 * DAY_MS) }, null, idle), null);
        assert.strictEqual(decide({ lastTs: iso(floor - 90 * DAY_MS) }, null, { ...idle, now: floor + DAY_MS }), null,
            'the idle clock starts at the first run, not at the last message');
        ok('decide: PRs after the floor, every PR done, idle counted from the floor');
    }

    {
        const plain = { sessionId: ID(1) };
        const flags = { };
        assert.ok(settleable(plain, null, flags));
        for (const [why, s, r] of [
            ['pinned', { pinned: true }],
            ['archived', { archived: true }],
            ['test', { test: true }],
            ['orchestrator', { orchestrator: { inbox: 0 } }],
            ['Never', { autoSettle: 'never' }],
            ['undecided attempt', { attempt: { groupId: 'g', kept: null } }],
            ['live elsewhere', { live: { running: true } }],
            ['busy', {}, { state: 'busy' }],
            ['queued', {}, { state: 'idle', queued: 1 }],
            ['ask', {}, { state: 'idle', pendingPermission: { id: 1 } }],
        ]) assert.ok(!settleable({ ...plain, ...s }, r || null, flags), why);
        assert.ok(settleable({ ...plain, attempt: { groupId: 'g', kept: true } }, null, flags),
            'a decided attempt follows the ordinary rules');
        ok('settleable skips pinned, orchestrators, tests, Never, undecided attempts and anything running or asking');
    }

    {
        assert.strictEqual(mayAutoSettle({ isDev: false }), true);
        assert.strictEqual(mayAutoSettle({ isDev: true, settleOnDev: false, stateDir: '/a', realStateDir: '/b' }), false);
        assert.strictEqual(mayAutoSettle({ isDev: true, settleOnDev: true, stateDir: '/b', realStateDir: '/b' }), false,
            'a dev bridge never settles in the real store');
        assert.strictEqual(mayAutoSettle({ isDev: true, settleOnDev: true, stateDir: '/a', realStateDir: '/b' }), true);
        ok('only the everyday bridge, or an isolated dev one that asked, settles');
    }

    // --- the clock ------------------------------------------------------------

    {
        reset();
        const now = Date.now();
        const rows = [
            { sessionId: ID(1), lastTs: iso(now - 1000), prs: [{ number: 9 }] },
            { sessionId: ID(2), lastTs: iso(now - 1000), prs: [{ number: 10 }], autoSettle: undefined },
        ];
        const prs = {
            [ID(1)]: [{ number: 9, repo: 'o/r', status: 'merged', updatedAt: iso(now - 500) }],
            [ID(2)]: [{ number: 10, repo: 'o/r', status: 'merged', updatedAt: iso(now - 500) }],
        };
        const { flags, settle, told } = rig({ rows, prs });
        flags.since(now - 1000);
        flags.setAutoSettle(ID(2), 'never');
        const out = await settle.tick(now + 20);
        assert.deepStrictEqual(out.settled, [ID(1)], 'settles the merged one, not the Never one');
        assert.strictEqual(flags.get(ID(1)).settled.reason, 'pr-merged');
        assert.ok(told.some(([n, p]) => n === 'session-settle' && p.action === 'settled'));
        const rowsNoted = notes.list(ID(1));
        assert.strictEqual(rowsNoted.length, 1);
        assert.match(rowsNoted[0].event.text, /PR #9 merged/);
        assert.strictEqual(rowsNoted[0].event.kind, 'system');

        // Restored by hand: the same merged PR does not settle it again.
        flags.set(ID(1), { archived: false });
        const again = await settle.tick(now + 60_000);
        assert.deepStrictEqual(again.settled, [], 'a restore is not undone by the PR that settled it');
        ok('tick settles on a merged PR, writes one marker, and respects a restore');
    }

    {
        reset();
        const now = Date.now();
        const rows = [{ sessionId: ID(1), lastTs: iso(now) }];
        const { flags, settle } = rig({ rows, canSettle: false,
            prs: { [ID(1)]: [{ number: 1, status: 'merged', updatedAt: iso(now + 5) }] } });
        const out = await settle.tick(now + 10);
        assert.deepStrictEqual(out.settled, []);
        assert.strictEqual(flags.settleSince, null, 'a bridge that may not settle does not even stamp');
        ok('canSettle off: nothing is archived');
    }

    {
        reset();
        const now = Date.now();
        const rows = [{ sessionId: ID(1), lastUserTs: iso(now - 5000) }, { sessionId: ID(2), lastUserTs: iso(now - 5000) }];
        const { flags, settle, byId } = rig({ rows, canSettle: false });
        flags.snooze(ID(1), { until: now + 1000 }, now);
        flags.snooze(ID(2), { until: null }, now);
        let out = await settle.tick(now + 500);
        assert.deepStrictEqual(out.woke, [], 'not yet');
        out = await settle.tick(now + 1500);
        assert.deepStrictEqual(out.woke, [ID(1)], 'its time came');
        assert.match(notes.list(ID(1)).at(-1).event.text, /its time came/);
        byId.get(ID(2)).lastUserTs = iso(now + 2000);
        out = await settle.tick(now + 2500);
        assert.deepStrictEqual(out.woke, [ID(2)], 'a message from somewhere else wakes it');
        ok('tick ends snoozes on time and on a message it did not send');
    }

    {
        reset();
        const now = Date.now();
        const rows = [1, 2, 3, 4, 5].map(n => ({ sessionId: ID(n) }));
        const { flags, settle } = rig({ rows, canSettle: false });
        for (const n of [1, 2, 3, 4]) flags.snooze(ID(n), { until: null }, now);
        settle.onAsk({ sessionId: ID(1), kind: 'question' });
        assert.strictEqual(flags.get(ID(1)).snoozed, null);
        assert.match(notes.list(ID(1)).at(-1).event.text, /question is waiting/);
        settle.onTurn({ sessionId: ID(2), isError: false });
        assert.ok(flags.get(ID(2)).snoozed, 'a turn ending well does not wake it');
        settle.onTurn({ sessionId: ID(2), isError: true });
        assert.strictEqual(flags.get(ID(2)).snoozed, null, 'an error does');
        settle.onStatus({ sessionId: ID(3), state: 'busy', busySince: now - 10 });
        assert.ok(flags.get(ID(3)).snoozed, 'a turn already running when it was snoozed does not wake it');
        settle.onStatus({ sessionId: ID(3), state: 'busy', busySince: now + 10 });
        assert.strictEqual(flags.get(ID(3)).snoozed, null, 'a new turn does');
        settle.onFailed({ sessionId: ID(4) });
        assert.strictEqual(flags.get(ID(4)).snoozed, null);

        // The app's archive comes back on a message; yours does not.
        flags.settle(ID(5), { reason: 'idle', at: now });
        settle.onStatus({ sessionId: ID(5), state: 'busy', busySince: now + 10 });
        assert.strictEqual(flags.get(ID(5)).archived, false, 'an auto-settled session reactivates');
        flags.set(ID(5), { archived: true });
        settle.onStatus({ sessionId: ID(5), state: 'busy', busySince: Date.now() + 10_000 });
        assert.strictEqual(flags.get(ID(5)).archived, true, 'a manual archive stays');
        ok('asks, errors and new turns wake; only the app\'s own archive is reversed');
    }

    {
        reset();
        const now = Date.now();
        const { flags, settle } = rig({ rows: [{ sessionId: ID(1) }], canSettle: false });
        flags.snooze(ID(1), { until: null }, now);
        settle.wake(ID(1), 'time', now);
        settle.wake(ID(1), 'time', now);
        assert.strictEqual(notes.list(ID(1)).length, 1, 'one marker per wake');
        ok('a marker is written once');
    }

    console.log(`settle: ${pass} passed`);
})().catch((err) => { console.error(err); process.exit(1); });
