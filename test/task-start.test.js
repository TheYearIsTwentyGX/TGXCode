'use strict';

// Starting a task that waits on unfinished work: the bridge's two ways in.
//
//   POST /api/suggestions/:sessionId/:toolUseId/start   (Start, start_task as a session)
//   POST /api/sessions/:id/suggestions/:toolUseId        with ifOpen (start_task as a subagent)
//
// Both refuse a blocked task with a 409 naming what it waits on, and both let
// `force` through. The start route's session gets the prompt with its acceptance
// checklist under it. Driven through each route module's `handle()` with stub
// deps — what is under test is the guard and the prompt, not a real `claude`.
//
// **XDG_DATA_HOME before the require**, so the decisions store is a throwaway.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-task-start-'));
process.env.XDG_DATA_HOME = home;

const { Suggestions, STATE_FILE } = require('../bridge/suggestions');
const { SessionIndex } = require('../bridge/sessions');
const suggestionRoutes = require('../bridge/routes/suggestions');
const sessionRoutes = require('../bridge/routes/session');

assert.ok(STATE_FILE.startsWith(home),
    `refusing to run: STATE_FILE is ${STATE_FILE}, outside the throwaway ${home}`);

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

// Not under /tmp: the list leaves temp sessions out.
const repo = path.join(__dirname, '..');
const store = new Suggestions();
const fake = {
    sessions: new Map([['src', {
        meta: { sessionId: 'src', title: 'Orchestrator', projectCwd: repo, cwd: repo, suggestions: [
            { id: 't1', title: 'Add the schema', prompt: 'Schema.', cwd: repo, ts: '2026-09-23T15:30:00Z' },
            { id: 't2', title: 'Build the API', prompt: 'API.', cwd: repo, blockedBy: ['t1'],
                acceptance: ['the route answers 200', 'docs/api.md documents it'],
                ts: '2026-09-23T15:31:00Z' },
            { id: 't3', title: 'Also waits', prompt: 'More.', cwd: repo, blockedBy: ['t1'],
                ts: '2026-09-23T15:32:00Z' },
        ] },
        mtimeMs: 1,
    }]]),
    flags: { get: () => ({ pinned: false, archived: false, test: false, title: null }) },
    suggestions: store,
};
const index = {
    listSuggestions: (o) => SessionIndex.prototype.listSuggestions.call(fake, o),
    summary: (id) => (id === 'src' ? { sessionId: 'src' } : null),
    note: () => {},
    ready: true,
};
const created = [];
const pool = {
    create: (opts) => { created.push(opts); return { sessionId: `new-${created.length}` }; },
    statuses: () => ({}),
};
const flagStore = { get: () => ({ test: false }), set: () => {} };
const deps = {
    CREATE_LIMIT: { max: 100 }, flags: flagStore, index, modeRefusal: () => null,
    normalizeMode: (m) => m, pool, suggestions: store, tooManyCreates: () => false,
};
suggestionRoutes.init(deps);
sessionRoutes.init(deps);

/** One request through a route module, as server.js would hand it over. */
async function call(mod, method, route, body) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = method;
    const url = new URL(`http://127.0.0.1${route}`);
    const seg = url.pathname.split('/').filter(Boolean);
    let status = 0;
    let raw = '';
    const res = {
        writeHead: (s) => { status = s; },
        end: (b) => { raw = b ? b.toString() : ''; },
    };
    await mod.handle(req, res, url, url.pathname, seg, { local: true });
    return { status, body: raw ? JSON.parse(raw) : null };
}

(async () => {
    // The start route.
    let r = await call(suggestionRoutes, 'POST', '/api/suggestions/src/t2/start', {});
    assert.strictEqual(r.status, 409);
    assert.strictEqual(r.body.blocked, true);
    assert.match(r.body.error, /waiting on "Add the schema" \(src:t1, open\)/);
    assert.match(r.body.error, /force: true/);
    assert.deepStrictEqual(r.body.waitingOn, [{ task: 'src:t1', title: 'Add the schema', status: 'open' }]);
    assert.strictEqual(r.body.cycle, null);
    assert.strictEqual(created.length, 0, 'nothing was started');
    assert.strictEqual(store.forSession('src').t2, undefined, 'nothing was recorded');
    ok('start route: a blocked task is refused with 409, naming the blocker');

    r = await call(suggestionRoutes, 'POST', '/api/suggestions/src/t2/start', { force: true, extra: 'Open a PR.' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(store.forSession('src').t2.status, 'started');
    const prompt = created[0].prompt;
    assert.ok(prompt.startsWith('API.'));
    assert.match(prompt, /## Depends on[\s\S]*- Add the schema — open/);
    assert.match(prompt, /## Acceptance criteria[\s\S]*- \[ \] the route answers 200\n- \[ \] docs\/api\.md documents it/);
    assert.ok(prompt.endsWith('---\n\nOpen a PR.'), 'extra still comes last');
    ok('start route: force starts it, and the prompt carries Depends on and the acceptance checklist');

    // Ready once its blocker is completed.
    store.set('src', 't1', { status: 'completed', note: 'https://x/pr/1' });
    r = await call(suggestionRoutes, 'GET', '/api/suggestions?ready=1');
    assert.deepStrictEqual(r.body.suggestions.map(t => t.id), ['t3']);
    assert.strictEqual(r.body.ready, true, 'the top-level ready is still the index');
    store.clear('src', 't1');

    // The claim: start_task as a subagent.
    r = await call(sessionRoutes, 'POST', '/api/sessions/src/suggestions/t3',
        { status: 'started', startedId: 'me', via: 'subagent', ifOpen: true });
    assert.strictEqual(r.status, 409);
    assert.match(r.body.error, /waiting on "Add the schema"/);
    assert.strictEqual(store.forSession('src').t3, undefined);
    ok('claim: an ifOpen start on a blocked task is refused, naming the blocker');

    r = await call(sessionRoutes, 'POST', '/api/sessions/src/suggestions/t3',
        { status: 'dismissed' });
    assert.strictEqual(r.status, 200, 'a plain decision is not a claim, and is not refused');
    store.clear('src', 't3');

    r = await call(sessionRoutes, 'POST', '/api/sessions/src/suggestions/t3',
        { status: 'started', startedId: 'me', via: 'subagent', ifOpen: true, force: true });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(store.forSession('src').t3.status, 'started');
    ok('claim: force lets it through, and a plain decision is never refused');

    clearTimeout(store._saveTimer);
    fs.rmSync(home, { recursive: true, force: true });
    console.log(`\n${pass} groups passed`);
})().catch((err) => { console.error(err); process.exit(1); });
