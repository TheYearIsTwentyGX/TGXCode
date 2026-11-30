'use strict';

// Dependencies between suggested tasks: what is ready, what a cycle looks like,
// and what a started task is told (bridge/task-deps.js), and the same rules seen
// through the joined list (`SessionIndex.listSuggestions`) with a stand-in index,
// as test/suggestions.test.js drives it.
//
// **XDG_DATA_HOME before the require**: bridge/config.js builds STATE_DIR once,
// at load, and the real suggestions.json is the user's.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-task-deps-'));
process.env.XDG_DATA_HOME = home;

const deps = require('../bridge/task-deps');
const { parseSuggestion } = require('../bridge/mcp-calls');
const { Suggestions, STATE_FILE } = require('../bridge/suggestions');
const { SessionIndex } = require('../bridge/sessions');

assert.ok(STATE_FILE.startsWith(home),
    `refusing to run: STATE_FILE is ${STATE_FILE}, outside the throwaway ${home}`);

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

const row = (sessionId, id, status, blockedBy = [], extra = {}) =>
    ({ sessionId, id, title: id.toUpperCase(), status, blockedBy, ...extra });
const byId = (rows) => Object.fromEntries(rows.map(r => [r.id, r]));

{
    assert.strictEqual(deps.resolveRef('toolu_1', 'src'), 'src:toolu_1', 'bare means same session');
    assert.strictEqual(deps.resolveRef(' other:toolu_2 ', 'src'), 'other:toolu_2', 'full passes through');
    assert.strictEqual(deps.resolveRef('', 'src'), null);
    assert.strictEqual(deps.resolveRef('toolu_1', null), null, 'bare with no session cannot resolve');
    ok('refs: a bare tool-use id is the same session, a full ref is itself');
}

{
    const rows = deps.annotate([
        row('s', 'done', 'completed'),
        row('s', 'started', 'started'),
        row('s', 'dismissed', 'dismissed'),
        row('s', 'a', 'open', ['done']),
        row('s', 'b', 'open', ['started']),
        row('s', 'c', 'open', ['dismissed']),
        row('s', 'd', 'open', ['s:gone']),
        row('s', 'e', 'open', ['done', 'started']),
        row('s', 'f', 'open', ['other:x']),
        row('other', 'x', 'completed'),
        row('s', 'free', 'open'),
    ]);
    const t = byId(rows);
    assert.strictEqual(t.a.blocked, false, 'completed resolves');
    assert.strictEqual(t.b.blocked, true, 'started does not');
    assert.strictEqual(t.c.blocked, true, 'dismissed does not');
    assert.strictEqual(t.d.blocked, true, 'missing does not');
    assert.deepStrictEqual(t.d.blockers, [{ task: 's:gone', title: null, status: 'missing', note: null }]);
    assert.deepStrictEqual(t.e.waitingOn, ['s:started'], 'only the unfinished ones are waited on');
    assert.strictEqual(t.f.blocked, false, 'a blocker in another session resolves');
    assert.strictEqual(t.free.blocked, false);
    assert.deepStrictEqual(t.free.blockers, []);
    assert.strictEqual(t.a.cycle, null);
    ok('readiness: only completed clears a blocker; started, dismissed and missing keep it waiting');

    assert.match(deps.blockedWords(t.c), /waiting on "DISMISSED" \(s:dismissed, dismissed\)/);
    assert.match(deps.blockedWords(t.d), /a task TGXCode cannot find \(s:gone\)/);
    assert.match(deps.blockedWords(t.b), /force: true/);
    ok('the refusal names each blocker, its ref and its status');
}

{
    const rows = deps.annotate([
        row('s', 'a', 'open', ['b']),
        row('s', 'b', 'open', ['a']),
        row('s', 'self', 'open', ['self']),
        row('s', 'down', 'open', ['a']),
        row('s', 'x', 'open', ['y']),
        row('s', 'y', 'open', ['z']),
        row('s', 'z', 'open', ['x']),
    ]);
    const t = byId(rows);
    assert.deepStrictEqual(new Set(t.a.cycle), new Set(['s:a', 's:b']), 'a two-cycle');
    assert.deepStrictEqual(t.a.cycle, t.b.cycle, 'both members name the same cycle');
    assert.ok(t.a.blocked && t.b.blocked, 'cycle members are blocked');
    assert.deepStrictEqual(t.self.cycle, ['s:self'], 'a task naming itself');
    assert.strictEqual(t.down.cycle, null, 'downstream of a cycle is not on it');
    assert.strictEqual(t.down.blocked, true, '…but waits on it');
    assert.strictEqual(t.x.cycle.length, 3, 'a three-cycle');
    assert.match(deps.blockedWords(t.self), /dependency cycle \(s:self → s:self\)/);

    // A long chain does not run the stack out.
    const chain = [];
    for (let i = 0; i < 20000; i++) chain.push(row('s', `n${i}`, 'open', i ? [`n${i - 1}`] : []));
    deps.annotate(chain);
    assert.strictEqual(chain[19999].cycle, null);
    ok('cycles: two, three and self, shown on every member and not on what waits on them');
}

{
    const block = (input) => ({ type: 'tool_use', id: 'toolu_9', name: 'mcp__tgxcode__suggest_session', input });
    const s = parseSuggestion(block({
        prompt: 'Do it',
        acceptance: ['  tests pass ', '', 7, 'x'.repeat(500), ...Array(30).fill('more')],
        blockedBy: ['toolu_1', ' s:toolu_2 ', null],
    }), { timestamp: 't', cwd: '/p' });
    assert.strictEqual(s.acceptance[0], 'tests pass');
    assert.strictEqual(s.acceptance[1].length, deps.MAX_CRITERION);
    assert.strictEqual(s.acceptance.length, deps.MAX_ITEMS);
    assert.deepStrictEqual(s.blockedBy, ['toolu_1', 's:toolu_2']);
    const plain = parseSuggestion(block({ prompt: 'Do it' }), {});
    assert.deepStrictEqual([plain.acceptance, plain.blockedBy], [[], []], 'always arrays');
    ok('parseSuggestion carries acceptance and blockedBy, trimmed and capped');
}

{
    const out = deps.taskPrompt({
        prompt: 'Build the thing.',
        blockers: [{ task: 's:a', title: 'Add schema', status: 'completed', note: 'https://x/pr/1' }],
        acceptance: ['npm test passes', 'docs/api.md says so'],
    }, '  Open a PR.  ');
    const at = (s) => out.indexOf(s);
    assert.ok(at('Build the thing.') === 0);
    assert.ok(at('## Depends on') > 0);
    assert.ok(at('- Add schema — completed: https://x/pr/1') > at('## Depends on'));
    assert.ok(at('## Acceptance criteria') > at('## Depends on'));
    assert.ok(at('- [ ] npm test passes') > at('## Acceptance criteria'));
    assert.ok(at('- [ ] docs/api.md says so') > at('- [ ] npm test passes'));
    assert.ok(at('---\n\nOpen a PR.') > at('docs/api.md says so'), 'extra last, under a rule');
    assert.strictEqual(deps.taskPrompt({ prompt: 'Just this.' }), 'Just this.', 'nothing added to a plain task');
    assert.strictEqual(deps.taskPrompt({ prompt: 'P' }, 'E'), 'P\n\n---\n\nE', 'the old shape, unchanged');
    ok('taskPrompt: the prompt, then Depends on, then the acceptance checklist, then extra');
}

{
    try { fs.unlinkSync(STATE_FILE); } catch { /* first run */ }
    const store = new Suggestions();
    const meta = (id, title, suggestions, extra = {}) => ({
        meta: { sessionId: id, title, projectCwd: '/p', cwd: '/p', suggestions, ...extra },
        mtimeMs: 1,
    });
    const fake = {
        sessions: new Map([
            ['a', meta('a', 'Orchestrator', [
                { id: 't1', title: 'Schema', prompt: 'p1', ts: '2026-09-23T15:30:00Z' },
                { id: 't2', title: 'API', prompt: 'p2', blockedBy: ['t1'],
                    acceptance: ['route exists'], ts: '2026-09-23T15:31:00Z' },
                { id: 't3', title: 'UI', prompt: 'p3', blockedBy: ['t2', 'b:tb'],
                    ts: '2026-09-23T15:32:00Z' },
            ])],
            // An archived (settled) session and a test one: their tasks still
            // answer for their dependents, whatever the page filters out.
            ['b', meta('b', 'Settled', [
                { id: 'tb', title: 'Prereq', prompt: 'pb', ts: '2026-09-23T15:00:00Z' },
            ])],
        ]),
        flags: { get: (id) => ({ pinned: false, archived: id === 'b', test: id === 'b' }) },
        suggestions: store,
    };
    const list = (opts) => SessionIndex.prototype.listSuggestions.call(fake, opts);

    assert.deepStrictEqual(list({ ready: true }).map(t => t.id), ['t1'], 'only t1 is ready');
    const t3 = list({ session: 'a' }).find(t => t.id === 't3');
    assert.deepStrictEqual(t3.waitingOn, ['a:t2', 'b:tb'],
        'a blocker in a test session the page leaves out still counts');
    assert.strictEqual(t3.blockers[1].title, 'Prereq');

    store.set('a', 't1', { status: 'completed', note: 'PR #1' });
    assert.deepStrictEqual(list({ ready: true }).map(t => t.id), ['t2'], 'finishing t1 readies t2');
    const t2 = list({ session: 'a' }).find(t => t.id === 't2');
    assert.deepStrictEqual(t2.acceptance, ['route exists']);
    assert.deepStrictEqual(t2.blockers, [{ task: 'a:t1', title: 'Schema', status: 'completed', note: 'PR #1' }]);

    store.set('a', 't2', { status: 'completed' });
    store.set('b', 'tb', { status: 'completed' });
    assert.deepStrictEqual(list({ ready: true }).map(t => t.id), ['t3'],
        'an archived session\'s task resolves by its status');
    assert.deepStrictEqual(list({ ready: true, status: 'completed' }).map(t => t.id), ['t3'],
        'ready means open, whatever status says');

    // A row cached before these fields existed reads as having none.
    fake.sessions.set('c', meta('c', 'Old', [{ id: 'old', prompt: 'from an old cache', ts: '2026-01-01T00:00:00Z' }]));
    const old = list({ session: 'c' })[0];
    assert.deepStrictEqual([old.acceptance, old.blockedBy, old.blocked], [[], [], false]);
    ok('listSuggestions: ready, cross-session and archived blockers, and old cached rows');
}

fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} groups passed`);
