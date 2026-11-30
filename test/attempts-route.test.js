'use strict';

// One prompt run several ways, end to end below the HTTP server:
// `POST /api/sessions` with `attempts`, `GET /api/attempts/:id` and
// `POST /api/attempts/:id/keep`, against real git in a throwaway repository and a
// stub pool, so nothing spawns `claude` or `codex`.
//
// What it pins:
//   * the refusals, every one before anything is made — a 409 for a clash on the
//     third worktree leaves no first or second;
//   * every attempt branched from one commit, in `<name>-<i>`, grouped under the
//     id the runtime chose (a Codex placeholder followed to its minted id);
//   * a failed attempt is reported beside the ones that started;
//   * keep archives the others through the ordinary flags, stops a busy one,
//     removes a clean loser's worktree **and keeps its branch**, and refuses a
//     dirty one for being dirty — never for being unpushed or PR-less.
//
// **Every shared path before the first require**: STATE_DIR (flags, attempts,
// ports) and the allowed roots are read once, at load.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { execFileSync } = require('child_process');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-attempts-route-')));
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* gone */ } });
Object.assign(process.env, {
    XDG_DATA_HOME: path.join(TMP, 'data'),
    XDG_CACHE_HOME: path.join(TMP, 'cache'),
    TGXCODE_ROOTS: TMP,
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
    GIT_CONFIG_NOSYSTEM: '1',
});

const cfg = require('../bridge/config');
const { Flags, STATE_FILE: FLAGS_FILE } = require('../bridge/flags');
const { Attempts, STATE_FILE } = require('../bridge/attempts');
const sessionsRoute = require('../bridge/routes/sessions');
const sessionRoute = require('../bridge/routes/session');
const workspaceRoute = require('../bridge/routes/session-workspace');
const attemptsRoute = require('../bridge/routes/attempts');
const worktrees = require('../bridge/worktrees');

for (const f of [STATE_FILE, FLAGS_FILE, cfg.STATE_DIR]) {
    assert.ok(f.startsWith(TMP), `refusing to run: ${f} is outside the throwaway ${TMP}`);
}

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

const gitIn = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
const REPO = path.join(TMP, 'repo');
fs.mkdirSync(REPO);
gitIn(REPO, 'init', '-q', '-b', 'main');
fs.writeFileSync(path.join(REPO, 'a.txt'), 'one\n');
gitIn(REPO, 'add', '.');
gitIn(REPO, 'commit', '-qm', 'first');
const BASE = gitIn(REPO, 'rev-parse', 'HEAD');

// ── stubs ────────────────────────────────────────────────────────────────
const flags = new Flags();
const attempts = new Attempts();
const summaries = new Map();
const runners = new Map();
let creates = 0;
let budget = Infinity;
let failRuntime = null;
let minted = 0;

class StubRunner extends EventEmitter {
    constructor(opts) {
        super();
        Object.assign(this, { sessionId: opts.sessionId, cwd: opts.cwd, runtime: opts.runtime,
            state: 'idle', queue: [], pendingPermission: null, hasBackground: false, stops: 0,
            adapter: { product: opts.runtime } });
    }
    status() { return { state: this.state, activity: null, cwd: this.cwd }; }
    async stop() { this.stops++; this.state = 'idle'; return { ok: true, how: 'soft', dropped: [] }; }
}

const pool = {
    created: [],
    create(opts) {
        const r = new StubRunner(opts);
        runners.set(opts.sessionId, r);
        this.created.push(opts);
        if (opts.runtime === 'codex') {
            setImmediate(() => {
                if (failRuntime === 'codex') r.emit('failed', { message: 'codex would not start', kind: 'spawn' });
                else {
                    const to = `thread-${++minted}`;
                    // Re-keyed, as the real pool does on `minted`.
                    runners.delete(opts.sessionId);
                    runners.set(to, r);
                    r.sessionId = to;
                    r.emit('minted', { from: opts.sessionId, to });
                }
            });
        }
        return { sessionId: opts.sessionId, status: r.status() };
    },
    get(id) { return runners.get(id) || null; },
    statuses() {
        const out = {};
        for (const [id, r] of runners) out[id] = { ...r.status(), pendingPermission: r.pendingPermission };
        return out;
    },
    _evict(id) { runners.delete(id); },
};

/** A summary as the index would give it once the transcript exists. */
function noteSummary(id) {
    const r = runners.get(id);
    const f = flags.get(id);
    summaries.set(id, {
        sessionId: id, cwd: r ? r.cwd : REPO, projectCwd: REPO, title: f.title, archived: f.archived,
        worktree: r ? { path: r.cwd, name: path.basename(r.cwd) } : null,
        userMessages: 2, assistantMessages: 3, toolCalls: 4, lastTs: '2026-11-30T10:00:00Z', mtimeMs: 0, live: null,
    });
}
const index = {
    note(id) { noteSummary(id); },
    summary(id) {
        const s = summaries.get(id);
        return s ? { ...s, archived: flags.get(id).archived } : null;
    },
    list() { return [...summaries.keys()].map(id => this.summary(id)); },
};

const deps = {
    CREATE_LIMIT: { max: 8 },
    attempts, flags, index, pool,
    drafts: { remove: () => false },
    modeRefusal: () => null,
    normalizeMode: (m) => m || 'auto',
    sessionCwd: () => null,
    slashCommands: null,
    tooManyCreates: ({ peek = false, reserve = 0 } = {}) => {
        if (creates + reserve >= budget) return true;
        if (!peek) creates++;
        return false;
    },
    runs: { forWorkspace: () => [], stopWorkspace: () => 0 },
    spend: null,
};
for (const r of [sessionsRoute, sessionRoute, workspaceRoute, attemptsRoute]) r.init(deps);

const LOCAL = { remote: false, peer: 'test', host: null };
const REMOTE = { remote: true, peer: 'phone', host: null };

async function call(route, method, pathname, body, who = LOCAL) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = method;
    let status = 0;
    let payload = '';
    const res = { writeHead(s) { status = s; }, end(b) { payload = b ? b.toString() : ''; } };
    const url = new URL(`http://127.0.0.1${pathname}`);
    const seg = url.pathname.split('/').filter(Boolean);
    await route.handle(req, res, url, url.pathname, seg, who);
    return { status, body: payload ? JSON.parse(payload) : null };
}
const start = (body, who) => call(sessionsRoute, 'POST', '/api/sessions',
    { cwd: REPO, prompt: 'Make the export faster', test: true, ...body }, who);
const wtDir = (name) => path.join(REPO, '.claude', 'worktrees', name);
const TWO = [{ runtime: 'claude', model: 'opus' }, { runtime: 'claude', model: 'sonnet' }];

(async () => {
    // ── refusals, none of which makes anything ───────────────────────────
    for (const [attemptsList, why] of [
        [[{ runtime: 'claude' }], 'one'],
        [[{}, {}, {}, {}, {}], 'five'],
        ['two', 'not a list'],
        [[{ runtime: 'claude' }, { runtime: 'nonsense' }], 'an unknown runtime'],
        [[{ runtime: 'claude' }, { model: 7 }], 'a model that is not a string'],
    ]) {
        const r = await start({ attempts: attemptsList, worktree: { name: 'bad' } });
        assert.strictEqual(r.status, 400, `${why}: ${JSON.stringify(r.body)}`);
    }
    {
        const r = await start({ attempts: TWO });
        assert.strictEqual(r.status, 400);
        assert.match(r.body.error, /worktree/);
        const o = await start({ attempts: TWO, worktree: { name: 'orch' }, orchestrator: true });
        assert.strictEqual(o.status, 400);
        const b = await start({ attempts: TWO, worktree: { name: 'nobase', base: 'no-such-ref' } });
        assert.strictEqual(b.status, 400);
        assert.strictEqual(b.body.code, 'bad-base');
    }
    {
        const r = await start({ attempts: TWO, worktree: { name: 'phone' } }, REMOTE);
        assert.strictEqual(r.status, 403);
        assert.strictEqual(r.body.remote, true);
    }
    assert.ok(!fs.existsSync(path.join(REPO, '.claude')), 'no refusal made a directory');
    assert.strictEqual(pool.created.length, 0, 'and none started a process');
    assert.strictEqual(creates, 0, 'nor spent the create budget');
    ok('2–4 attempts, a worktree, no orchestrator, a real base, local only: refused before anything is made');

    {
        // The third name clashes: nothing at all is made, not even the first.
        gitIn(REPO, 'branch', 'worktree-clash-3');
        const r = await start({ attempts: [...TWO, { runtime: 'claude' }], worktree: { name: 'clash' } });
        assert.strictEqual(r.status, 409, JSON.stringify(r.body));
        assert.strictEqual(r.body.branch, 'worktree-clash-3');
        assert.ok(!fs.existsSync(wtDir('clash-1')) && !fs.existsSync(wtDir('clash-2')));
        assert.strictEqual(pool.created.length, 0);
        ok('a clash on any planned worktree is a 409 that leaves no other worktree behind');
    }
    {
        budget = 2;
        const r = await start({ attempts: [...TWO, { runtime: 'claude' }], worktree: { name: 'budget' } });
        assert.strictEqual(r.status, 429);
        assert.ok(!fs.existsSync(wtDir('budget-1')));
        assert.strictEqual(creates, 0, 'a refused group spends nothing');
        budget = Infinity;
        ok('a group the create budget cannot hold whole is refused whole');
    }

    // ── a three-way start ────────────────────────────────────────────────
    // A commit after the base would show up if any attempt branched from HEAD
    // instead of the resolved base.
    let group;
    {
        const r = await start({
            title: 'Faster export',
            attempts: [{ runtime: 'claude', model: 'opus' }, { runtime: 'claude', model: 'sonnet' }, { runtime: 'codex' }],
            worktree: { name: 'fast', base: BASE },
        });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(creates, 3, 'three creates charged');
        assert.strictEqual(r.body.name, 'Faster export');
        assert.strictEqual(r.body.base, BASE);
        assert.deepStrictEqual(r.body.failed, []);
        assert.strictEqual(r.body.sessions.length, 3);
        assert.deepStrictEqual(r.body.sessions.map(s => s.label), ['Claude · Opus', 'Claude · Sonnet', 'Codex · default']);
        assert.match(r.body.sessions[2].sessionId, /^thread-/, 'the Codex attempt answers with the id it minted');
        assert.strictEqual(r.body.sessionId, r.body.sessions[0].sessionId);
        for (const [i, s] of r.body.sessions.entries()) {
            assert.strictEqual(s.worktree.path, wtDir(`fast-${i + 1}`));
            assert.strictEqual(s.worktree.branch, `worktree-fast-${i + 1}`);
            assert.strictEqual(gitIn(s.worktree.path, 'rev-parse', 'HEAD'), BASE, 'every attempt starts at the base');
            const f = flags.get(s.sessionId);
            assert.strictEqual(f.test, true);
            assert.strictEqual(f.title, `Faster export · ${s.label}`);
        }
        assert.deepStrictEqual(pool.created.slice(-3).map(c => [c.runtime, c.model]),
            [['claude', 'opus'], ['claude', 'sonnet'], ['codex', null]]);
        group = attempts.get(r.body.groupId);
        assert.deepStrictEqual(group.attempts.map(a => a.sessionId), r.body.sessions.map(s => s.sessionId),
            'grouped under the real ids, the Codex placeholder followed');
        assert.strictEqual(attempts.forSession(r.body.sessions[2].sessionId).of, 3);
        ok('three attempts: three worktrees from one base, labelled, titled, grouped under their real ids');
    }

    {
        failRuntime = 'codex';
        const r = await start({ attempts: [{ runtime: 'claude' }, { runtime: 'codex' }], worktree: { name: 'half' } });
        failRuntime = null;
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.sessions.length, 1);
        assert.strictEqual(r.body.failed.length, 1);
        assert.strictEqual(r.body.failed[0].index, 2);
        assert.match(r.body.failed[0].error, /codex would not start/);
        assert.strictEqual(attempts.get(r.body.groupId).attempts.length, 1, 'the one that failed left the group');
        ok('an attempt that fails to start is reported beside the one that did');
    }

    // ── compare ──────────────────────────────────────────────────────────
    const [one, two, three] = group.attempts.map(a => a.sessionId);
    // Attempt 1 commits; attempt 3 leaves work uncommitted; attempt 2 changes nothing.
    fs.writeFileSync(path.join(wtDir('fast-1'), 'a.txt'), 'one\ntwo\nthree\n');
    gitIn(wtDir('fast-1'), 'commit', '-qam', 'attempt one');
    fs.writeFileSync(path.join(wtDir('fast-3'), 'new.txt'), 'draft\n');
    runners.get(three).state = 'busy';
    {
        const r = await call(attemptsRoute, 'GET', `/api/attempts/${group.id}`, undefined, REMOTE);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.group.name, 'Faster export');
        const [a, b, c] = r.body.attempts;
        assert.deepStrictEqual([a.state, b.state, c.state], ['idle', 'idle', 'working']);
        assert.deepStrictEqual(a.diff, { files: 1, added: 2, deleted: 0, untracked: 0, commits: 1, dirty: false, uncommitted: 0 });
        assert.deepStrictEqual(b.diff, { files: 0, added: 0, deleted: 0, untracked: 0, commits: 0, dirty: false, uncommitted: 0 });
        assert.strictEqual(c.diff.untracked, 1);
        assert.strictEqual(c.diff.dirty, true);
        assert.deepStrictEqual(a.turns, { user: 2, assistant: 3, tools: 4 });
        assert.strictEqual(a.kept, null);
        const missing = await call(attemptsRoute, 'GET', '/api/attempts/nope');
        assert.strictEqual(missing.status, 404);
        ok('compare: state, a diffstat against the base (commits and untracked counted), turns; open to a remote reader');
    }
    {
        const r = await call(attemptsRoute, 'GET', '/api/attempts');
        // Test groups are listed only where test sessions are, as /api/sessions does.
        assert.strictEqual(r.body.groups.some(g => g.id === group.id), cfg.IS_DEV,
            'a test group is listed by a dev bridge and nowhere else');
        const scoped = await call(attemptsRoute, 'GET', `/api/attempts?cwd=${encodeURIComponent('/elsewhere')}`);
        assert.deepStrictEqual(scoped.body.groups, []);
        ok('the group list leaves test groups to a dev bridge, and narrows by project');
    }

    // ── keep ─────────────────────────────────────────────────────────────
    {
        const remote = await call(attemptsRoute, 'POST', `/api/attempts/${group.id}/keep`,
            { sessionId: two, removeWorktrees: true }, REMOTE);
        assert.strictEqual(remote.status, 403, 'removing worktrees is local only');
        assert.strictEqual(attempts.get(group.id).keptId, null, 'and nothing was decided');
        const stranger = await call(attemptsRoute, 'POST', `/api/attempts/${group.id}/keep`, { sessionId: 'nope' });
        assert.strictEqual(stranger.status, 400);
        ok('keep refuses a remote removal and a session from outside the group, deciding nothing');
    }
    {
        // The janitor before a decision: an unpushed, PR-less attempt is not removable.
        const before = await worktrees.survey(REPO, { repo: null, sessions: index.list(), runners: {},
            waive: (p) => attempts.waives(p) });
        const row1 = before.worktrees.find(w => w.path === wtDir('fast-1'));
        assert.ok(!row1.safe && row1.reasons.includes('unpushed'));
        assert.strictEqual(row1.superseded, false);
    }
    {
        const r = await call(attemptsRoute, 'POST', `/api/attempts/${group.id}/keep`,
            { sessionId: two, removeWorktrees: true });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.keptId, two);
        assert.deepStrictEqual(r.body.archived.sort(), [one, three].sort());
        assert.deepStrictEqual(r.body.stopped, [three], 'the busy loser was stopped');
        assert.strictEqual(flags.get(one).archived, true);
        assert.strictEqual(flags.get(three).archived, true);
        assert.strictEqual(flags.get(two).archived, false);

        const w1 = r.body.worktrees.find(w => w.sessionId === one);
        assert.strictEqual(w1.removed, true, JSON.stringify(w1));
        assert.strictEqual(w1.branchKept, true);
        assert.ok(!fs.existsSync(wtDir('fast-1')), 'the clean loser’s worktree is gone');
        assert.ok(gitIn(REPO, 'rev-parse', '--verify', '-q', 'refs/heads/worktree-fast-1'), 'its branch is still there');
        assert.strictEqual(gitIn(REPO, 'log', '-1', '--format=%s', 'worktree-fast-1'), 'attempt one',
            'with the commit it made');

        const w3 = r.body.worktrees.find(w => w.sessionId === three);
        assert.strictEqual(w3.removed, false);
        assert.deepStrictEqual(w3.reasons, ['dirty'], 'refused for its uncommitted file, and nothing else');
        assert.ok(fs.existsSync(path.join(wtDir('fast-3'), 'new.txt')), 'which is still there');
        assert.ok(fs.existsSync(wtDir('fast-2')), 'the kept one is untouched');
        ok('keep: losers archived, the busy one stopped, the clean one removed with its branch kept, the dirty one refused as dirty');
    }
    {
        // Changing your mind: the new choice comes out of the archive, the old one goes in.
        const r = await call(attemptsRoute, 'POST', `/api/attempts/${group.id}/keep`, { sessionId: three });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(flags.get(three).archived, false);
        assert.strictEqual(flags.get(two).archived, true);
        assert.strictEqual(r.body.worktrees, undefined, 'no removal unless asked');
        assert.strictEqual(attempts.forSession(three).kept, true);
        assert.strictEqual(attempts.forSession(two).kept, false);
        ok('keeping another one later swaps which is archived');
    }
    {
        // The janitor's own classify: superseded waives exactly four reasons.
        const base = { main: false, self: false, locked: false, dirty: false, unreadable: false, pushed: false,
            prState: 'none', sessions: { live: false }, superseded: true };
        assert.deepStrictEqual(worktrees.classify(base).reasons, []);
        assert.deepStrictEqual(worktrees.classify({ ...base, prState: 'unknown' }).reasons, []);
        assert.deepStrictEqual(worktrees.classify({ ...base, prState: 'closed' }).reasons, []);
        assert.deepStrictEqual(worktrees.classify({ ...base, prState: 'open' }).reasons, ['pr-open']);
        assert.deepStrictEqual(worktrees.classify({ ...base, dirty: true }).reasons, ['dirty']);
        assert.deepStrictEqual(worktrees.classify({ ...base, locked: true }).reasons, ['locked']);
        assert.deepStrictEqual(worktrees.classify({ ...base, sessions: { live: true } }).reasons, ['live-session']);
        assert.deepStrictEqual(worktrees.classify({ ...base, main: true }).reasons.includes('main'), true);
        assert.deepStrictEqual(worktrees.classify({ ...base, superseded: false }).reasons, ['unpushed', 'pr-none']);
        ok('classify: a superseded attempt waives unpushed and pr-none/unknown/closed, and nothing else');
    }

    attempts.flush();
    console.log(`\n${pass} groups passed`);
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
