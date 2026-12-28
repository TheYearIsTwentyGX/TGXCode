'use strict';

// `permissionMode: "keep"` on `POST /api/sessions/:id/send` — bridge/routes/session.js.
//
// The route module with a stub index and pool, the way test/steer-route.test.js
// drives one: nothing spawns `claude`. What is checked is what a client is
// promised in docs/api.md: "keep" sends in the mode the session is in now (the
// live process's, else the transcript's, else `auto`); absent still means
// `auto`; and a remote caller may not keep a mode it could not have set, which is
// the rule a mode sent by name already follows. Also that a scheduled message
// refuses "keep" by name rather than quietly reading it as `auto`.
//
// **XDG_DATA_HOME before the require**: bridge/config.js builds STATE_DIR at load.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-send-keep-'));
process.env.XDG_DATA_HOME = home;
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));

const sessionRoute = require('../bridge/routes/session');
const laterRoute = require('../bridge/routes/later');
const { PERMISSION_MODES } = require('../bridge/runner');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

const ID = '11111111-2222-4333-8444-555555555555';
const NONE = '11111111-2222-4333-8444-000000000000';

// server.js's two, restated: the route takes them as dependencies, and the
// thing under test is what the route does with their answers.
const FORBIDDEN = new Set(['bypassPermissions', 'dontAsk']);
const modeRefusal = (mode, who) => (who.remote && FORBIDDEN.has(mode) ? `${mode} refused` : null);
const normalizeMode = (m) => (PERMISSION_MODES.includes(m) ? m : 'auto');

// What the session looks like: the transcript's mode, and the live process's.
let summaryMode = null;
let liveMode = null;
const ensured = [];
const runner = {
    queue: [],
    send(text) { return { id: `m${ensured.length}`, text }; },
    status() { return { state: 'idle', queue: [], permissionMode: liveMode }; },
};

sessionRoute.init({
    index: {
        summary: (id) => (id === ID ? { sessionId: id, cwd: home, permissionMode: summaryMode } : null),
        get: () => null,
    },
    pool: {
        accountIdOf: () => 'claude',
        ensure: (id, opts) => { ensured.push(opts.permissionMode); return runner; },
        get: () => (liveMode ? runner : null),
        statuses: () => (liveMode ? { [ID]: { permissionMode: liveMode } } : {}),
    },
    sessionCwd: () => home,
    modeRefusal,
    normalizeMode,
    prefs: { forCwd: () => ({}) },
});
laterRoute.init({ later: {}, modeRefusal, normalizeMode });

const LOCAL = { remote: false, peer: 'test', host: null };
const PHONE = { remote: true, peer: 'phone', host: 'x.ts.net', secure: true };

async function call(pathname, body, who = LOCAL) {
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
    await sessionRoute.handle(req, res, new URL(`http://127.0.0.1${pathname}`), pathname,
        pathname.split('/').filter(Boolean), who);
    return { status, body: payload ? JSON.parse(payload) : null };
}

const sendTo = (id, mode, who) => call(`/api/sessions/${id}/send`,
    mode === undefined ? { text: 'x' } : { text: 'x', permissionMode: mode }, who);

(async () => {
    {
        summaryMode = 'plan'; liveMode = 'acceptEdits';
        const r = await sendTo(ID, 'keep');
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(ensured.pop(), 'acceptEdits');
        ok('keep sends in the live process\'s mode, ahead of the transcript\'s');
    }
    {
        summaryMode = 'plan'; liveMode = null;
        const r = await sendTo(ID, 'keep');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(ensured.pop(), 'plan');
        ok('with no process, keep sends in the transcript\'s mode');
    }
    {
        summaryMode = null; liveMode = null;
        const r = await sendTo(ID, 'keep');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(ensured.pop(), 'auto');
        ok('with no mode known anywhere, keep is auto');
    }
    {
        summaryMode = 'plan'; liveMode = 'plan';
        for (const absent of [undefined, null, '', 'Keep', 'nonsense']) {
            const r = await sendTo(ID, absent);
            assert.strictEqual(r.status, 200);
            assert.strictEqual(ensured.pop(), 'auto', `${JSON.stringify(absent)} is still auto`);
        }
        ok('absent, null, empty and unknown values still mean auto — only the exact word keeps');
    }
    {
        summaryMode = 'acceptEdits'; liveMode = 'bypassPermissions';
        const local = await sendTo(ID, 'keep');
        assert.strictEqual(local.status, 200);
        assert.strictEqual(ensured.pop(), 'bypassPermissions');
        const phone = await sendTo(ID, 'keep', PHONE);
        assert.strictEqual(phone.status, 403);
        assert.strictEqual(phone.body.remote, true);
        assert.match(phone.body.error, /bypassPermissions/);
        assert.strictEqual(ensured.length, 0, 'nothing was sent');
        liveMode = 'dontAsk';
        assert.strictEqual((await sendTo(ID, 'keep', PHONE)).status, 403);
        liveMode = null; summaryMode = 'dontAsk';
        assert.strictEqual((await sendTo(ID, 'keep', PHONE)).status, 403, 'the transcript\'s mode counts too');
        ok('a remote keep of bypassPermissions or dontAsk is a 403, as naming them is; local keeps them');
    }
    {
        summaryMode = 'plan'; liveMode = 'acceptEdits';
        const r = await sendTo(ID, 'keep', PHONE);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(ensured.pop(), 'acceptEdits');
        ok('a remote keep of any other mode goes through');
    }
    {
        const r = await sendTo(NONE, 'keep', PHONE);
        assert.strictEqual(r.status, 404, 'an unknown id is a 404, never a keep refusal');
        const named = await sendTo(NONE, 'bypassPermissions', PHONE);
        assert.strictEqual(named.status, 403, 'a mode sent by name is still refused before the lookup');
        ok('keep is resolved after the lookup; a named mode is still refused before it');
    }
    {
        const v = laterRoute.laterFields({ text: 'x', permissionMode: 'keep', at: Date.now() + 60_000 },
            LOCAL, { partial: false });
        assert.strictEqual(v.status, 400);
        assert.match(v.error, /keep/);
        const patch = laterRoute.laterFields({ permissionMode: 'keep' }, LOCAL, { partial: true });
        assert.strictEqual(patch.status, 400, 'and on an edit');
        ok('a scheduled message refuses keep by name rather than reading it as auto');
    }
    console.log(`send-keep: ${pass} passed`);
})().catch((err) => { console.error(err); process.exit(1); });
