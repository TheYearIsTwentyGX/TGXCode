'use strict';

// The account an orchestrator's worker runs on: who decides, what is refused, what the
// cutoff watches, and what the orchestrator reads about it.
//
//   node test/worker-accounts.test.js
//
// No bridge. HOME and XDG_DATA_HOME are set before any require, as in
// orchestrator-models.test.js: orchestrators.json is shared by every bridge.

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-worker-acct-')));
Object.assign(process.env, { HOME: home, XDG_DATA_HOME: path.join(home, 'data'), TGXCODE_ROOTS: home,
    TGXCODE_PROJECTS_DIR: path.join(home, 'projects'), TGXCODE_PREFS_DIR: path.join(home, 'prefs') });
assert.ok(require('../bridge/config').STATE_DIR.startsWith(home), 'state is under the temp home');

const { Orchestrators, resolveWorkerAccount, usageTrips, cleanSettings } = require('../bridge/orchestrators');
const orchestration = require('../bridge/orchestration');
const { Prefs, USER_ONLY } = require('../bridge/prefs');

let pass = 0;
const ok = (what) => { pass++; console.log(`  ok  ${what}`); };
const soon = Math.floor(Date.now() / 1000) + 3600;
const five = (usedPercent) => [{ type: 'five_hour', usedPercent, resetsAt: soon, status: null }];
const LIST = () => [
    { id: 'claude', runtime: 'claude', label: 'Main', plan: 'max', signedIn: true, isDefault: true },
    { id: 'aaaa1111', runtime: 'claude', label: 'Work', plan: 'pro', signedIn: true, isDefault: false },
    { id: 'aaaa2222', runtime: 'claude', label: 'Old', plan: null, signedIn: false, isDefault: false },
    { id: 'codex', runtime: 'codex', label: 'Main', plan: null, signedIn: null, isDefault: false },
    { id: 'bbbb1111', runtime: 'codex', label: 'Lab', plan: 'plus', signedIn: true, isDefault: true },
];

// --- who decides -------------------------------------------------------------------
{
    const on = (o) => resolveWorkerAccount({ policy: 'choose', runtime: 'claude', own: { id: 'aaaa1111', runtime: 'claude' }, accounts: LIST(), ...o });
    const got = (o) => { const r = on(o); assert.strictEqual(r.refusal, null, r.refusal); return [r.account.id, r.source, r.overridden]; };

    assert.deepStrictEqual(got({}), ['aaaa1111', 'inherit', null], 'its own when nothing is said, not the default');
    assert.deepStrictEqual(got({ asked: 'main' }), ['claude', 'orchestrator', null], 'by name, in any case, within the runtime');
    assert.deepStrictEqual(got({ asked: 'claude' }), ['claude', 'orchestrator', null], 'by id');
    assert.deepStrictEqual(got({ policy: 'own', asked: 'Main' }), ['aaaa1111', 'fixed', 'Main']);
    assert.deepStrictEqual(got({ policy: 'own', asked: 'work' }), ['aaaa1111', 'fixed', null], 'asking for the fixed one is no override');
    for (const policy of ['choose', 'own']) {
        assert.deepStrictEqual(got({ policy, asked: 'Work', task: 'claude' }), ['claude', 'user', null], `the user's pick on a task, under ${policy}`);
    }
    assert.deepStrictEqual(got({ runtime: 'codex' }), ['bbbb1111', 'inherit', null], 'the other provider: its default');
    assert.deepStrictEqual(got({ runtime: 'codex', policy: 'own', asked: 'Main' }), ['bbbb1111', 'fixed', 'Main']);
    ok('the user\'s task, then the setting, then the orchestrator, then its own account');

    const no = (o, re) => { const r = on(o); assert.strictEqual(r.account, null); assert.match(r.refusal, re); assert.match(r.refusal, /accounts: "/); };
    no({ asked: 'Nope' }, /no claude account "Nope".*"Main", "Work"\./);
    no({ asked: 'Old' }, /"Old" is signed out/);
    no({ asked: 'Lab' }, /"Lab" is a codex account, and this worker runs on claude/);
    no({ task: 'gone1234' }, /picked for this task has been removed/);
    no({ own: { id: null, runtime: 'claude' } }, /account this orchestrator ran on has been removed/);
    no({ asked: 'Main', accounts: LIST().map(a => ({ ...a, label: 'Main' })) }, /More than one claude account.*id/);
    ok('an account that is unknown, signed out, removed or the other provider\'s is refused with the names there are');
}

// --- the setting --------------------------------------------------------------------
{
    const prefs = new Prefs();
    assert.strictEqual(prefs.forCwd().accounts.workers, 'choose');
    const project = path.join(home, 'p');
    fs.mkdirSync(path.join(project, '.tgxcode'), { recursive: true });
    fs.writeFileSync(path.join(project, '.tgxcode', 'settings.json'), JSON.stringify({ accounts: { workers: 'own' } }));
    assert.ok(USER_ONLY.has('accounts'));
    assert.strictEqual(prefs.forCwd(project).accounts.workers, 'choose', 'a project\'s file does not set it');
    prefs.save({ scope: 'user', patch: { accounts: { workers: 'own' } } });
    assert.strictEqual(prefs.forCwd().accounts.workers, 'own');
    assert.ok(!('workerAccounts' in cleanSettings({ workerAccounts: 'choose', accounts: { workers: 'choose' } })),
        'nor do an orchestrator\'s own settings, which its tools can write to');
    ok('the setting is the user\'s alone');
}

// --- spawn, against a fake pool ------------------------------------------------------
function harness(name, { windows = {}, policy = 'choose', accounts = LIST(), own = 'claude' } = {}) {
    const created = [];
    const runners = new Map();
    const on = new Map([['O', own]]);
    const runner = (id, runtime = 'claude') => ({ sessionId: id, runtime, state: 'busy', queue: [],
        status() { return { state: this.state, queue: [], queued: 0, pendingPermission: null }; },
        handOverQueue: () => [], stop() { this.state = 'idle'; return Promise.resolve(); }, send: () => ({ id: 'q' }) });
    const pool = { get: (id) => runners.get(id) || null, recycle: () => true, emit: () => {},
        ensure: (id) => { if (!runners.has(id)) runners.set(id, runner(id)); return runners.get(id); },
        create: (a) => { created.push(a); on.set(a.sessionId, a.account); runners.set(a.sessionId, runner(a.sessionId, a.runtime)); return { sessionId: a.sessionId }; } };
    const store = new Orchestrators({ file: path.join(home, `orch-${name}.json`) });
    const state = { windows, policy, accounts };
    orchestration.init({ store, pool,
        index: { summary: (id) => ({ sessionId: id, cwd: home, title: id, permissionMode: 'auto' }), get: () => null, note: () => {} },
        flags: { get: () => ({}), set: () => {} },
        prefs: { forCwd: () => ({ orchestrator: {}, accounts: { workers: state.policy } }) },
        usage: { snapshot: () => ({ windows: state.windows.claude || [] }) },
        codexQuota: { snapshot: () => ({ windows: state.windows.codex || [] }) },
        quotas: { list: () => state.accounts, windowsOf: (id) => state.windows[id] || [] },
        accountInUse: (id, runtime) => on.get(id) || runtime,
        normalizeMode: (m) => m || 'auto', sessionCwd: (s) => s.cwd, tooManyCreates: () => false });
    orchestration.enable('O', { worktree: false, maxRunning: 5 });
    pool.ensure('O');
    return { created, store, pool, state, spawn: (o) => orchestration.spawn('O', { prompt: 'x', worktree: false, ...o }) };
}
const refused = (p, status, re) => assert.rejects(p, (e) => { assert.strictEqual(e.status, status, e.message); assert.match(e.message, re); return true; });

(async () => {
    {
        const h = harness('choose', { own: 'aaaa1111' });
        let r = await h.spawn({});
        assert.deepStrictEqual([h.created[0].account, r.account.source], ['aaaa1111', 'inherit']);
        r = await h.spawn({ account: 'Main' });
        assert.strictEqual(h.created[1].account, 'claude');
        assert.deepStrictEqual(orchestration.payload('O').workers.map(w => [w.account, w.accountSource]), [['aaaa1111', null], ['claude', 'orchestrator']]);
        assert.deepStrictEqual(orchestration.payload('O').accounts, ['aaaa1111', 'claude']);
        await refused(h.spawn({ account: 'Lab' }), 400, /codex account/);
        const task = orchestration.fileTask('O', { prompt: 'theirs', cwd: home, account: 'claude' });
        await refused(h.spawn({ task: task.item.id, runtime: 'claude', model: 'nonsense' }), 400, /unknown model/);
        h.state.policy = 'own';
        r = await h.spawn({ task: task.item.id, account: 'Work' });
        assert.deepStrictEqual([h.created[2].account, r.account.source], ['claude', 'user']);
        r = await h.spawn({ account: 'Main' });
        assert.deepStrictEqual([h.created[3].account, r.account.source, r.account.overridden], ['aaaa1111', 'fixed', 'Main']);
        const gone = orchestration.fileTask('O', { prompt: 'theirs', cwd: home, account: 'gone1234' });
        await refused(h.spawn({ task: gone.item.id }), 400, /ask them/);
        assert.notStrictEqual(h.store.item('O', gone.item.id).status, 'resolved', 'and the task is still there');
        assert.strictEqual(h.created.length, 4);
        ok('a spawn starts on what was decided, and its row says which and why');
    }
    {
        const h = harness('cutoff', { windows: { claude: five(20), aaaa1111: five(50), codex: [{ type: 'primary', label: '5-hour', usedPercent: 99, resetsAt: soon }] } });
        await h.spawn({ account: 'Work' });
        orchestration.checkUsage();
        assert.strictEqual(h.store.get('O').paused, null, 'an account nothing runs on does not count');
        const u = orchestration.usageFor('O');
        assert.deepStrictEqual(u.windows.map(w => [w.account, w.usedPercent]), [['claude', 20], ['aaaa1111', 50]]);
        assert.deepStrictEqual(u.accounts.map(a => [a.label, a.own, a.inUse, a.windows.length]),
            [['Main', true, true, 1], ['Work', false, true, 1], ['Old', false, false, 0], ['Main', false, false, 1], ['Lab', false, false, 0]]);
        assert.strictEqual(u.workerAccounts, 'choose');

        await refused(h.spawn({ runtime: 'codex', account: 'codex' }), 409, /Codex 5-hour usage on Main at 99%/);
        assert.strictEqual(h.created.length, 1, 'none is started on an account already past the line');

        h.state.windows.aaaa1111 = five(93);
        orchestration.checkUsage();
        assert.match(h.store.get('O').paused.reason, /^five-hour usage on Work at 93%, past the 90% cutoff$/);
        assert.ok([...h.store.get('O').paused.interrupted].length === 2, 'the whole orchestration stops, as ever');
        const both = usageTrips(cleanSettings({}), [{ ...five(95)[0], accountLabel: 'A' }, { ...five(99)[0], accountLabel: 'B' }]);
        assert.deepStrictEqual(both.map(t => t.account), ['A', 'B'], 'two accounts\' windows of one type are both looked at');
        ok('the cutoff watches every account in use and names the one that passed it');
    }
    {
        const h = harness('queue');
        h.store.setSettings('O', { maxRunning: 1 });
        await h.spawn({});
        const q = await h.spawn({ account: 'Work', prompt: 'words worth keeping' });
        assert.deepStrictEqual([q.queued, q.account.label], [true, 'Work']);
        h.state.accounts = LIST().filter(a => a.label !== 'Work');
        h.pool.get(h.created[0].sessionId).state = 'idle';
        orchestration.drainSpawns('O');
        await new Promise(r => setTimeout(r, 30));
        assert.strictEqual(h.created.length, 1, 'not on another account');
        assert.match(h.store.get('O').inbox.at(-1).text, /account it was to run on has been removed[^]*words worth keeping/);
        ok('a queued worker whose account is gone is not started on another');
    }
    {
        const h = harness('brief');
        const brief = () => orchestration.roleOf('O').brief;
        assert.match(brief(), /- "Main" \(Claude, yours, the default\)\n {2}- "Work" \(Claude\)\n {2}- "Old" \(Claude, signed out\)/);
        assert.match(brief(), /spawn_worker takes account/);
        h.state.policy = 'own';
        assert.match(brief(), /fixed every worker to your account/);
        h.state.accounts = LIST().filter(a => a.id === a.runtime);
        h.state.accounts.forEach((a) => { a.isDefault = true; });
        assert.ok(!/account, one of those|more than one account/.test(brief()), 'one of each: nothing about accounts');
        const r = await h.spawn({});
        assert.strictEqual(r.account.only, true);
        h.state.windows.claude = five(95);
        orchestration.checkUsage();
        assert.match(h.store.get('O').paused.reason, /^five-hour usage at 95%/, 'nor in the reason');
        ok('the brief names the accounts and the setting, and says nothing with one of each');
    }
    {
        // The real tools, against a stub bridge.
        const { TOKEN_FILE } = require('../bridge/config');
        fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
        fs.writeFileSync(TOKEN_FILE, 'test-token', { mode: 0o600 });
        const w = (n) => [{ type: 'five_hour', usedPercent: n, resetsAt: null }];
        const one = { id: 'claude', runtime: 'claude', label: 'Main', plan: 'max', signedIn: true, isDefault: true, own: true, inUse: true, windows: w(80) };
        const usage = { windows: w(80), cutoff: null, runtimes: ['claude'], workerAccounts: 'choose',
            accounts: [one, { ...one, id: 'aaaa1111', label: 'Work', plan: null, isDefault: false, own: false, inUse: false, windows: w(5) }] };
        let sent = null;
        const answer = { spawn: { sessionId: 'S', title: 'T', cwd: '/w', model: null, effort: null,
            account: { id: 'claude', label: 'Main', source: 'fixed', overridden: 'Work', only: false } }, usage,
        workers: { workers: [{ id: 'S', title: 'T', state: 'idle', cwd: '/w', account: 'aaaa1111' }], maxRunning: 3, accounts: [{ id: 'aaaa1111', label: 'Work', only: false }] } };
        const server = http.createServer((req, res) => {
            let body = '';
            req.on('data', d => { body += d; }).on('end', () => {
                const what = req.url.split('/').pop();
                if (what === 'spawn') sent = JSON.parse(body);
                res.setHeader('content-type', 'application/json');
                res.end(JSON.stringify(answer[what] || {}));
            });
        });
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        const child = spawn(process.execPath, [path.join(__dirname, '..', 'bridge', 'mcp.js'), '--port', String(server.address().port),
            '--session', 'O', '--role', 'orchestrator'], { stdio: ['pipe', 'pipe', 'inherit'], env: process.env });
        const waiting = new Map();
        require('readline').createInterface({ input: child.stdout }).on('line', (l) => { const m = JSON.parse(l); if (waiting.has(m.id)) waiting.get(m.id)(m.result); });
        let n = 0;
        const ask = (method, params) => new Promise((resolve, reject) => {
            waiting.set(++n, resolve);
            setTimeout(() => reject(new Error(`${method}: no answer`)), 10_000).unref();
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`);
        });
        const tool = async (name, args = {}) => (await ask('tools/call', { name, arguments: args })).content[0].text;
        const { tools } = await ask('tools/list', {});
        assert.strictEqual(tools.find(t => t.name === 'spawn_worker').inputSchema.properties.account.type, 'string');
        let text = await tool('spawn_worker', { prompt: 'x', account: 'Work' });
        assert.strictEqual(sent.account, 'Work');
        assert.match(text, /account: Main \(fixed by the user\)/);
        assert.match(text, /NOTE: you asked for account Work/);
        assert.match(await tool('list_workers'), /account: Work/);
        text = await tool('get_usage');
        assert.match(text, /Main \(Claude max, yours, the default\), id claude:\n {2}five_hour: 80% used\nWork \(Claude\), id aaaa1111:\n {2}five_hour: 5% used/);
        usage.accounts = [one];
        text = await tool('get_usage');
        assert.match(text, /^five_hour: 80% used/, 'one account reads as it always did');
        child.kill();
        server.close();
        ok('spawn_worker, list_workers and get_usage name the accounts');
    }
})().then(() => {
    fs.rmSync(home, { recursive: true, force: true });
    console.log(`\n${pass} worker account checks passed`);
    process.exit(0);
}).catch((err) => { console.error(err && err.stack || err); process.exit(1); });
