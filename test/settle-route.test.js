'use strict';

// `POST /api/sessions/:id/flags` with `snooze` and `autoSettle`, and the boards
// leaving a snoozed session out — the wire half of bridge/settle.js.
//
// Driven the way test/session-title.test.js drives a route: the route module
// itself, with stub index and pool, so nothing spawns `claude` and nothing
// touches the shared flags.json. A live bridge would write snoozes into the
// user's real store, which is exactly what this feature must never do by
// accident.
//
// **XDG_DATA_HOME before the require**: bridge/config.js builds STATE_DIR at load.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-settle-route-'));
process.env.XDG_DATA_HOME = home;
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));

const { Flags, STATE_FILE } = require('../bridge/flags');
const notes = require('../bridge/session-notes');
const { Settler } = require('../bridge/settle');
const sessionRoute = require('../bridge/routes/session');
const workspaceRoute = require('../bridge/routes/session-workspace');
const taskboard = require('../bridge/taskboard');
const overview = require('../bridge/overview');

assert.ok(STATE_FILE.startsWith(home), `refusing to run: STATE_FILE is ${STATE_FILE}`);

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

const ID = '11111111-2222-4333-8444-555555555555';
const OTHER = '11111111-2222-4333-8444-666666666666';
const flags = new Flags();
const index = {
    summary: (id) => ([ID, OTHER].includes(id)
        ? { sessionId: id, cwd: home, title: 'Demo', prs: [], ...flags.get(id) } : null),
    get: () => null,
    list: () => [ID, OTHER].map(id => index.summary(id)),
};
const told = [];
const settle = new Settler({
    flags, index, pool: { statuses: () => ({}) }, prefs: () => ({}),
    prsFor: async () => new Map(), notes, broadcast: (n, p) => told.push([n, p]), canSettle: false,
});
const deps = {
    flags, index, settle, pool: { statuses: () => ({}), get: () => null },
    runs: { forWorkspace: () => [] },
    prefs: { forCwd: () => ({}) }, sessionCwd: () => home,
};
sessionRoute.init(deps);
if (workspaceRoute.init) workspaceRoute.init(deps);

const LOCAL = { remote: false, peer: 'test', host: null };

async function flagsCall(id, body) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    req.method = 'POST';
    req.headers = { 'content-type': 'application/json' };
    let status = 0;
    let payload = '';
    const res = {
        writeHead(s) { status = s; },
        setHeader() {},
        end(b) { payload = b ? b.toString() : ''; },
    };
    const pathname = `/api/sessions/${id}/flags`;
    await sessionRoute.handle(req, res, new URL(`http://127.0.0.1${pathname}`), pathname,
        pathname.split('/').filter(Boolean), LOCAL);
    return { status, body: payload ? JSON.parse(payload) : null };
}

(async () => {
    const until = Date.now() + 3600_000;

    {
        const r = await flagsCall(ID, { snooze: { until } });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.snoozed.until, until);
        assert.ok(Number.isFinite(r.body.snoozed.at));
        assert.strictEqual(r.body.settled, null);
        assert.strictEqual(r.body.autoSettle, null);
        assert.ok(told.some(([n, p]) => n === 'session-settle' && p.action === 'snoozed' && p.until === until));
        assert.match(notes.list(ID).at(-1).event.text, /^Snoozed until/);
        assert.strictEqual(notes.list(ID).at(-1).event.subtype, 'snoozed');
        assert.deepStrictEqual(index.summary(ID).snoozed, r.body.snoozed, 'the summary carries it');
        ok('snooze until a time: answered, broadcast, marked');
    }

    {
        const r = await flagsCall(ID, { snooze: null });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.snoozed, null);
        assert.ok(told.some(([n, p]) => n === 'session-settle' && p.action === 'woke' && p.reason === 'manual'));
        const r2 = await flagsCall(ID, { snooze: { until: null } });
        assert.strictEqual(r2.body.snoozed.until, null, 'until something happens');
        ok('null wakes it; until: null snoozes until something happens');
    }

    {
        for (const bad of [{ until: Date.now() - 1000 }, { until: 'tomorrow' }, {}, 5]) {
            const r = await flagsCall(OTHER, { snooze: bad });
            assert.strictEqual(r.status, 400, `refused ${JSON.stringify(bad)}`);
        }
        assert.strictEqual(flags.get(OTHER).snoozed, null, 'nothing written');
        const r = await flagsCall(OTHER, { autoSettle: 'sometimes' });
        assert.strictEqual(r.status, 400);
        ok('a past or malformed until, and a bad autoSettle, are 400s that change nothing');
    }

    {
        await flagsCall(OTHER, { archived: true });
        const r = await flagsCall(OTHER, { snooze: { until } });
        assert.strictEqual(r.status, 409);
        const r2 = await flagsCall(OTHER, { archived: false, snooze: { until } });
        assert.strictEqual(r2.status, 200, 'restoring and snoozing in one call is fine');
        assert.ok(r2.body.snoozed);
        const r3 = await flagsCall(OTHER, { archived: true });
        assert.strictEqual(r3.body.snoozed, null, 'archiving ends a snooze');
        ok('an archived session cannot be snoozed (409)');
    }

    {
        const r = await flagsCall(OTHER, { autoSettle: 'never' });
        assert.strictEqual(r.body.autoSettle, 'never');
        const r2 = await flagsCall(OTHER, { autoSettle: null });
        assert.strictEqual(r2.body.autoSettle, null);
        ok('autoSettle never and back');
    }

    {
        const sn = index.summary(ID);
        assert.ok(sn.snoozed);
        assert.strictEqual(taskboard.column(sn, null), null, 'off the taskboard');
        assert.strictEqual(taskboard.column(sn, { state: 'error' }), 'needs', 'an error still shows');
        assert.strictEqual(taskboard.column({ ...sn, snoozed: null }, null), 'idle');
        // Pinned, so the live board has a reason to draw it — and still does not.
        flags.set(ID, { pinned: true });
        assert.ok(flags.get(ID).snoozed, 'pinning kept the snooze');
        const board = (extra) => {
            const b = overview.build({ ...index, list: () => index.list().map(s => ({ ...s, ...extra })) },
                { statuses: () => ({}) }, null, {});
            return [...(b.sessions || []), ...(b.recent || [])].map(c => c.sessionId);
        };
        assert.ok(!board({}).includes(ID), 'off the live board');
        assert.ok(board({ snoozed: null }).includes(ID), 'and on it once awake');
        ok('a snoozed session is off the taskboard and the live board');
    }

    console.log(`settle-route: ${pass} passed`);
})().catch((err) => { console.error(err); process.exit(1); });
