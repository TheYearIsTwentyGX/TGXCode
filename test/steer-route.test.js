'use strict';

// The wire half of Steer now: `steer: true` on `POST /api/sessions/:id/send` and
// `POST /api/sessions/:id/queue/:qid/steer` — bridge/routes/session.js.
//
// The route module itself, with a stub index and pool, the way
// test/settle-route.test.js drives one: nothing spawns `claude`. What the runner
// does with a steer is test/steer.test.js's; this is what a client is told —
// the refusals, the status codes, and the shape of `steered`, `merged` and
// `held`, which docs/api.md promises the phone.
//
// **XDG_DATA_HOME before the require**: bridge/config.js builds STATE_DIR at load.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-steer-route-'));
process.env.XDG_DATA_HOME = home;
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));

const sessionRoute = require('../bridge/routes/session');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

const ID = '11111111-2222-4333-8444-555555555555';
const NONE = '11111111-2222-4333-8444-000000000000';

// A runner as far as the route can tell: the queue it reports, and what steer
// and promote answer. Each case sets `next` to the outcome it wants.
const fake = {
    queue: [],
    held: null,
    next: null,
    calls: [],
    status() {
        return { state: 'busy', held: this.held, queue: this.queue.map(q => ({ id: q.id, text: q.text, steer: !!q.steer })) };
    },
    async steer(text, files) { this.calls.push(['steer', text, files.length]); return this.next(text); },
    async promote(id) { this.calls.push(['promote', id]); return this.next(id); },
    send() { throw new Error('a steer must not go through send'); },
};
let live = fake;

const index = {
    summary: (id) => (id === ID ? { sessionId: id, cwd: home, title: 'Demo' } : null),
    get: () => null,
};
sessionRoute.init({
    index,
    pool: { accountIdOf: () => 'claude', ensure: () => live, get: () => live, statuses: () => ({}) },
    sessionCwd: () => home,
    modeRefusal: () => null,
    normalizeMode: (m) => m || null,
    prefs: { forCwd: () => ({}) },
});

const LOCAL = { remote: false, peer: 'test', host: null };

async function call(method, pathname, body = {}) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    let status = 0;
    let payload = '';
    const res = {
        writeHead(s) { status = s; },
        setHeader() {},
        end(b) { payload = b ? b.toString() : ''; },
    };
    await sessionRoute.handle(req, res, new URL(`http://127.0.0.1${pathname}`), pathname,
        pathname.split('/').filter(Boolean), LOCAL);
    return { status, body: payload ? JSON.parse(payload) : null };
}

(async () => {
    // --- send with steer --------------------------------------------------------------
    {
        const r = await call('POST', `/api/sessions/${ID}/send`, { text: 'x', steer: true, fork: true });
        assert.strictEqual(r.status, 400);
        assert.match(r.body.error, /steer cannot be combined/);
        const r2 = await call('POST', `/api/sessions/${ID}/send`,
            { text: 'x', steer: true, fork: true, fromUuid: '11111111-2222-4333-8444-555555555555' });
        assert.strictEqual(r2.status, 400);
        const r3 = await call('POST', `/api/sessions/${NONE}/send`, { text: 'x', steer: true, fork: true });
        assert.strictEqual(r3.status, 400, 'refused before the lookup, so the answer says nothing about the id');
        assert.deepStrictEqual(fake.calls, []);
        ok('steer with fork or fromUuid is a 400, before the session is looked up');
    }
    {
        fake.queue = [{ id: 'q1', text: 'now', steer: true }, { id: 'q2', text: 'later' }];
        fake.next = () => ({ entry: fake.queue[0], how: 'interrupted', merged: false });
        const r = await call('POST', `/api/sessions/${ID}/send`, { text: '  now  ', steer: true });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual(fake.calls.pop(), ['steer', 'now', 0], 'trimmed, and through steer');
        assert.strictEqual(r.body.id, 'q1');
        assert.strictEqual(r.body.steered, 'interrupted');
        assert.strictEqual(r.body.merged, false);
        assert.strictEqual(r.body.held, null);
        assert.strictEqual(r.body.queued, true, 'waiting for the interrupted turn to end');
        assert.strictEqual(r.body.status.queue[0].steer, true);
        ok('send with steer answers steered, merged, held and queued');
    }
    {
        fake.held = 'budget';
        fake.next = () => ({ entry: fake.queue[0], how: 'queued', merged: true });
        const r = await call('POST', `/api/sessions/${ID}/send`, { text: 'more', steer: true });
        assert.strictEqual(r.body.steered, 'queued');
        assert.strictEqual(r.body.merged, true);
        assert.strictEqual(r.body.held, 'budget', 'and says why it waits');
        fake.held = null;
        ok('a held steer says why it waits');
    }
    {
        fake.next = (text) => ({ entry: { id: 'q9', text }, how: 'denied', merged: false });
        const r = await call('POST', `/api/sessions/${ID}/send`, { text: 'no, y', steer: true });
        assert.strictEqual(r.body.steered, 'denied');
        assert.strictEqual(r.body.queued, false, 'answered a card; nothing waits');
        assert.strictEqual(r.body.held, null);
        ok('a steer that answered a card is not queued');
    }

    // --- promote a chip -----------------------------------------------------------------
    {
        live = null;
        const r = await call('POST', `/api/sessions/${ID}/queue/q2/steer`);
        assert.strictEqual(r.status, 404);
        live = fake;
        const r2 = await call('POST', `/api/sessions/${ID}/queue/q-gone/steer`);
        assert.strictEqual(r2.status, 404);
        assert.match(r2.body.error, /no waiting message/);
        ok('promoting with no runner, or an id that is not waiting, is a 404');
    }
    {
        fake.next = () => null;
        const r = await call('POST', `/api/sessions/${ID}/queue/q2/steer`);
        assert.strictEqual(r.status, 409);
        assert.match(r.body.error, /already been sent/);
        ok('promoting a message the running turn already read is a 409');
    }
    {
        fake.next = (id) => {
            const e = fake.queue.find(q => q.id === id);
            fake.queue = [{ ...e, steer: true }, ...fake.queue.filter(q => q !== e)];
            return { entry: e, how: 'interrupted', merged: false };
        };
        const r = await call('POST', `/api/sessions/${ID}/queue/q2/steer`);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual(fake.calls.pop(), ['promote', 'q2']);
        assert.strictEqual(r.body.id, 'q2');
        assert.strictEqual(r.body.steered, 'interrupted');
        assert.strictEqual(r.body.queued, true);
        assert.strictEqual(r.body.status.queue[0].id, 'q2');
        ok('promoting a chip answers the same shape as a steer');
    }

    console.log(`\n${pass} steer-route checks passed`);
})().catch((err) => {
    console.error(err && err.stack || err);
    process.exit(1);
});
