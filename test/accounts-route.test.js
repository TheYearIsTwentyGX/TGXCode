'use strict';

// `/api/accounts`, `account` on a new session, and switching one, against a real
// bridge: the wiring in server.js between the list, the flags and the pool is what
// this covers and test/accounts.test.js cannot.
//
//   node test/accounts-route.test.js
//
// It starts its own bridge with its own state, its own Claude and Codex homes and a
// stub `claude`, because accounts.json is shared by every bridge on the machine.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { freePort } = require('./free-port');

const ROOT = path.join(__dirname, '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-accounts-api-')));
const bin = path.join(tmp, 'bin');
const claudeHome = path.join(tmp, 'claude');
const projects = path.join(claudeHome, 'projects');
const state = path.join(tmp, 'data', 'tgxcode');
const LOG = path.join(tmp, 'starts.log');
const W = 'aaaa11112222';
const X = 'bbbb11112222';
for (const d of [bin, projects, state]) fs.mkdirSync(d, { recursive: true });

// Records which config directory each start had, and writes enough of a transcript
// for the bridge to list the session. SLOW holds its turn open.
fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
'use strict';
const fs = require('fs'), path = require('path');
const argv = process.argv.slice(2);
const at = (f) => { const i = argv.indexOf(f); return i < 0 ? null : argv[i + 1]; };
if (!argv.includes('--input-format')) process.exit(0);
const from = at('--session-id') || at('--resume');
const sid = argv.includes('--fork-session') ? require('crypto').randomUUID() : from;
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
// Without an id it is the bridge asking for the quota, and not a session.
if (from) fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ sid, dir: process.env.CLAUDE_CONFIG_DIR }) + '\\n');
const dir = path.join(${JSON.stringify(projects)}, process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: 'stub', tools: [], slash_commands: [] });
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const m = JSON.parse(line);
    if (m.type === 'control_request') {
        const used = { utilization: 41, resets_at: new Date(Date.now() + 3600e3).toISOString() };
        out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id,
            response: m.request.subtype === 'get_usage' ? { rate_limits_available: true, rate_limits: { seven_day: used } } : {} } });
        return;
    }
    if (m.type !== 'user') return;
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, sid + '.jsonl'), JSON.stringify({ type: 'user', uuid: require('crypto').randomUUID(),
        parentUuid: null, sessionId: sid, cwd: process.cwd(), timestamp: new Date().toISOString(), message: m.message }) + '\\n');
    // Each account's own number: 90% on the built-in one, 30% on any other.
    const info = { status: 'allowed_warning', rateLimitType: 'five_hour', resetsAt: Math.round(Date.now() / 1000) + 3600,
        utilization: process.env.CLAUDE_CONFIG_DIR !== ${JSON.stringify(claudeHome)} ? 0.3 : JSON.stringify(m).includes('SLOW') ? 0.95 : 0.9 };
    setTimeout(() => { out({ type: 'rate_limit_event', rate_limit_info: info }); out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', num_turns: 1, session_id: sid }); },
        JSON.stringify(m).includes('SLOW') ? 1500 : 0);
});
`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
fs.writeFileSync(path.join(state, 'accounts.json'), JSON.stringify({ version: 1, defaults: {}, accounts: [
    { id: W, runtime: 'claude', label: 'Work', createdAt: 1, signedIn: true,
        identity: { email: 'who@example.com', org: "who@example.com's Organization", plan: 'max' } },
    { id: X, runtime: 'codex', label: 'Other', createdAt: 2 }] }));

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
let PORT = 0;
let TOKEN = '';
const LOCAL = () => ({ authorization: `Bearer ${TOKEN}`, 'X-TGXCode-Client': '1', 'content-type': 'application/json' });
const PHONE = () => ({ ...LOCAL(), 'x-forwarded-for': '100.88.1.2', 'x-forwarded-proto': 'https',
    'x-forwarded-host': 'phone.example.ts.net' });
function call(method, p, body, headers = LOCAL()) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method, headers }, (res) => {
            let t = '';
            res.on('data', x => { t += x; });
            res.on('end', () => { let j = null; try { j = JSON.parse(t); } catch { /* not json */ } resolve({ status: res.statusCode, body: j, text: t }); });
        });
        req.on('error', reject);
        if (body !== undefined) req.write(JSON.stringify(body));
        req.end();
    });
}
async function until(fn, what, ms = 15_000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 100)); }
    throw new Error(`timed out waiting for ${what}`);
}
const starts = (sid) => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [])
    .filter(s => s.sid === sid).map(s => s.dir);
// One at a time and not from the list, which leaves out anything under the temp directory.
const row = async (id) => {
    const { status, body } = await call('GET', `/api/sessions/${id}`);
    return status === 200 && body.summary ? { ...body.summary, runner: body.runner } : null;
};

let bridge = null;
(async () => {
    PORT = await freePort();
    bridge = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], { cwd: ROOT, stdio: process.env.DEBUG_BRIDGE ? 'inherit' : 'ignore',
        env: { ...process.env, XDG_DATA_HOME: path.join(tmp, 'data'), XDG_CACHE_HOME: path.join(tmp, 'cache'),
            TGXCODE_PREFS_DIR: path.join(tmp, 'prefs'), CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: path.join(tmp, 'codex'),
            TGXCODE_PROJECTS_DIR: projects, TGXCODE_REGISTRY_DIR: path.join(claudeHome, 'sessions'),
            TGXCODE_TASKS_DIR: path.join(claudeHome, 'tasks'), TGXCODE_ROOTS: tmp,
            TGXCODE_PORT: String(PORT), TGXCODE_NO_HOST: '1',
            TGXCODE_CLAUDE_BIN: path.join(bin, 'claude'), PATH: `${bin}:${process.env.PATH}` } });
    await until(async () => { try { return (await call('GET', '/api/health', undefined, {})).status === 200; } catch { return false; } }, 'the bridge');
    TOKEN = fs.readFileSync(path.join(state, 'token'), 'utf8').trim();
    const home = path.join(state, 'accounts', 'claude', W);

    let r = await call('GET', '/api/accounts');
    assert.deepStrictEqual(r.body.accounts.map(a => [a.id, a.builtin, a.isDefault]),
        [['claude', true, true], [W, false, false], ['codex', true, true], [X, false, false]]);
    assert.strictEqual(r.body.accounts[1].email, 'who@example.com');
    r = await call('GET', '/api/accounts', undefined, PHONE());
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.accounts[1].plan, 'max');
    assert.ok(!r.text.includes('who@'), 'no email, and no organisation named after one');
    for (const [m, b] of [['PATCH', { label: 'x' }], ['DELETE', undefined]]) {
        assert.strictEqual((await call(m, `/api/accounts/${W}`, b, PHONE())).status, 403);
    }
    for (const [m, p] of [['GET', 'login'], ['POST', 'login'], ['GET', 'login/x'], ['POST', 'login/x/answer'], ['DELETE', 'login/x'], ['POST', `${W}/check`]]) {
        assert.strictEqual((await call(m, `/api/accounts/${p}`, m === 'POST' ? {} : undefined, PHONE())).status, 403, `${m} ${p}`);
    }
    assert.strictEqual((await call('GET', '/api/accounts/login')).status, 200);
    assert.strictEqual((await call('POST', '/api/accounts/login', { runtime: 'claude', method: 'device' })).status, 400);
    ok('a phone can list accounts, without whose they are, and neither change one nor sign in');

    assert.strictEqual((await call('PATCH', `/api/accounts/${W}`, { color: 'red' })).status, 400);
    assert.strictEqual((await call('PATCH', '/api/accounts/nope', { label: 'x' })).status, 404);
    r = await call('PATCH', `/api/accounts/${W}`, { label: 'Job', isDefault: true });
    assert.deepStrictEqual([r.body.account.label, r.body.account.isDefault], ['Job', true]);
    ok('an account is renamed and made the default');

    const draft = { cwd: tmp, prompt: 'later', test: true };
    assert.strictEqual((await call('POST', '/api/drafts', { ...draft, account: X })).status, 400);
    r = await call('POST', '/api/drafts', { ...draft, account: W });
    const kept = r.body.draft;
    assert.strictEqual(kept.account, W);
    r = await call('PATCH', `/api/drafts/${kept.id}`, { runtime: 'codex' });
    assert.strictEqual(r.body.draft.account, null, 'the other runtime has no such account');
    assert.strictEqual((await call('PATCH', `/api/drafts/${kept.id}`, { account: W })).status, 400);
    r = await call('PATCH', `/api/drafts/${kept.id}`, { runtime: 'claude', account: W });
    assert.strictEqual(r.body.draft.account, W);
    const sched = { ...draft, cron: '0 2 * * *', enabled: false };
    assert.strictEqual((await call('POST', '/api/schedules', { ...sched, account: X })).status, 400);
    r = await call('POST', '/api/schedules', { ...sched, account: W });
    assert.strictEqual(r.body.schedule.account, W, r.text);
    const when = r.body.schedule.id;
    ok('a draft and a schedule keep an account of their own runtime');

    assert.strictEqual((await call('POST', '/api/templates', { name: 'T', account: X })).status, 400, 'a template is Claude\'s');
    r = await call('POST', '/api/templates', { name: 'T', prompt: 'p', account: W });
    assert.strictEqual(r.body.template.account, W, r.text);
    const tpl = r.body.template.id;
    assert.strictEqual((await call('POST', `/api/templates/${tpl}/resolve`, {})).body.fields.account, W);
    r = await call('PATCH', `/api/templates/${tpl}`, { account: null });
    assert.strictEqual(r.body.template.account, null);
    ok('so does a template');

    const start = (extra) => call('POST', '/api/sessions', { cwd: tmp, prompt: 'hi', test: true, ...extra });
    r = await start({ account: 'nope' });
    assert.deepStrictEqual([r.status, r.body.code], [400, 'unknown-account']);
    r = await start({ account: X });
    assert.deepStrictEqual([r.status, r.body.code], [400, 'account-runtime']);
    assert.ok(!fs.existsSync(LOG), 'and nothing started');

    r = await start({});
    const s1 = r.body.sessionId;
    assert.strictEqual(r.body.account, W);
    r = await start({ account: 'claude' });
    const s2 = r.body.sessionId;
    assert.strictEqual(r.body.account, 'claude');
    await until(() => starts(s1).length && starts(s2).length, 'two starts');
    assert.deepStrictEqual([starts(s1), starts(s2)], [[home], [claudeHome]]);
    assert.strictEqual((await until(() => row(s1), 'the first row')).account, W);
    assert.strictEqual((await until(() => row(s2), 'the second row')).account, 'claude');
    ok('a session runs on the default or the one named, and its row says which');

    const quota = async (who) => (await call('GET', '/api/quota', undefined, who)).body;
    const used = (p, id) => { const w = p.accounts.find(a => a.id === id).windows.find(x => x.type === 'five_hour'); return w ? w.usedPercent : null; };
    let p = await until(async () => { const x = await quota(); return used(x, 'claude') && used(x, W) && x; }, 'both accounts\' readings');
    assert.deepStrictEqual([used(p, 'claude'), used(p, W)], [90, 30]);
    assert.deepStrictEqual(p.windows, p.accounts[0].windows, 'the fields there always were are the built-in account\'s');
    assert.strictEqual(p.accounts.find(a => a.id === W).label, 'Job');
    assert.ok(!JSON.stringify(p).includes('who@'));
    r = await call('POST', `/api/quota/refresh?account=${W}`);
    assert.strictEqual(r.body.ok, true, r.text);
    assert.deepStrictEqual(r.body.quota.accounts.find(a => a.id === W).windows.map(w => [w.type, w.usedPercent]), [['five_hour', 30], ['seven_day', 41]]);
    assert.strictEqual((await call('POST', '/api/quota/refresh?account=nope')).status, 404);
    ok('each account has its own usage, and is asked for it by itself');

    r = await call('POST', `/api/sessions/${s2}/account`, { account: X });
    assert.strictEqual(r.status, 400);
    r = await call('POST', `/api/sessions/${s2}/send`, { text: 'SLOW' });
    assert.strictEqual(r.status, 200, r.text);
    // Not before the turn is running: until then the message is only queued, and moves across.
    await until(async () => { const s = await row(s2); return s && s.runner && s.runner.state === 'busy'; }, 'the slow turn');
    r = await call('POST', `/api/sessions/${s2}/account`, { account: W }, PHONE());
    assert.deepStrictEqual([r.status, r.body.applied], [200, 'after-turn'], r.text);
    const idle = async (id) => until(async () => { const s = await row(id); return s && (!s.runner || s.runner.state === 'idle' || s.runner.state === 'stopped'); }, 'idle');
    await until(async () => { const q = await call('POST', `/api/sessions/${s2}/account`, { account: W }); return q.body.applied === 'now'; }, 'the turn to end');
    await idle(s2);
    p = await quota();
    assert.deepStrictEqual([used(p, 'claude'), used(p, W)], [95, 30], 'the turn is counted where it ran, though its chat had moved');
    await call('POST', `/api/sessions/${s2}/send`, { text: 'next' });
    await until(() => starts(s2).length === 2, 'the restart');
    assert.strictEqual(starts(s2)[1], home);
    ok('switching mid-turn waits for the turn, then the next start is on the other account');

    await idle(s2);
    assert.strictEqual((await call('PUT', `/api/sessions/${s2}/orchestrator`, { enabled: true, settings: { worktree: false, usageStop: { enabled: false } } })).status, 200);
    const spawned = async (o) => {
        const w = await call('POST', `/api/sessions/${s2}/orchestrator/spawn`, { prompt: 'work', cwd: tmp, ...o });
        assert.strictEqual(w.status, 200, w.text);
        return until(() => starts(w.body.sessionId)[0], 'the worker');
    };
    assert.strictEqual(await spawned({}), home, 'its orchestrator\'s, which is not the default it would have had');
    assert.strictEqual(await spawned({ account: 'main' }), claudeHome);
    r = await call('POST', `/api/sessions/${s2}/orchestrator/tasks`, { fields: { cwd: tmp, prompt: 'theirs', account: X } });
    assert.strictEqual(r.status, 400, r.text);
    assert.strictEqual((await call('PUT', '/api/prefs', { scope: 'user', patch: { accounts: { workers: 'own' } } })).status, 200);
    r = await call('POST', `/api/sessions/${s2}/orchestrator/tasks`, { fields: { cwd: tmp, prompt: 'theirs', account: 'claude' } });
    assert.strictEqual(await spawned({ task: r.body.item ? r.body.item.id : r.body.id }), claudeHome, 'the user\'s pick on a task holds');
    assert.strictEqual(await spawned({ account: 'main' }), home, 'and theirs does not, once it is fixed');
    r = await call('PUT', `/api/sessions/${s2}/orchestrator`, { enabled: false });
    assert.strictEqual(r.status, 200, r.text);
    ok('a worker\'s process starts on the account that was decided');

    await idle(s2);
    r = await call('POST', `/api/sessions/${s2}/send`, { text: 'copy', fork: true });
    assert.strictEqual(r.status, 200, r.text);
    const all = () => fs.readFileSync(LOG, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const copy = await until(() => all().find(s => s.sid !== s1 && s.sid !== s2), 'the fork');
    assert.strictEqual(copy.dir, home);
    assert.strictEqual((await until(() => row(copy.sid), 'its row')).account, W);
    ok('a fork stays on the original\'s account');

    await idle(copy.sid);
    r = await call('POST', `/api/sessions/${s2}/send`, { text: 'SLOW again' });
    await until(async () => { const s = await row(s2); return s.runner && s.runner.state === 'busy'; }, 'another slow turn');
    r = await call('DELETE', `/api/accounts/${W}`);
    assert.deepStrictEqual([r.status, r.body.code], [409, 'in-use']);
    await idle(s2);
    assert.strictEqual((await call('DELETE', '/api/accounts/claude')).status, 400);
    // Once the workers above have finished theirs.
    r = await until(async () => { const x = await call('DELETE', `/api/accounts/${W}`); return x.body.code !== 'in-use' && x; }, 'the last turn on it');
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.defaultId, 'claude');
    assert.ok(!fs.existsSync(home) && fs.existsSync(projects));
    assert.ok(!(await quota()).accounts.some(a => a.id === W));
    assert.deepStrictEqual(fs.readdirSync(path.join(state, 'quota')).filter(f => f.startsWith(W)), []);
    ok('an account with a turn running is not removed; idle processes on it are closed and it goes');

    const n = all().length;
    r = await call('POST', `/api/drafts/${kept.id}/start`, {});
    assert.deepStrictEqual([r.status, /removed/.test(r.body.error)], [400, true], r.text);
    r = await call('POST', `/api/schedules/${when}/run`, {});
    assert.ok(/removed/.test(r.text), r.text);
    assert.strictEqual(all().length, n, 'neither ran on another login');
    r = await call('POST', `/api/sessions/${s1}/send`, { text: 'hello?' });
    assert.deepStrictEqual([r.status, r.body.code], [409, 'account-missing'], r.text);
    r = await call('POST', `/api/sessions/${s1}/account`, { account: 'claude' });
    assert.strictEqual(r.body.applied, 'now');
    assert.strictEqual(all().length, n);
    r = await call('POST', `/api/sessions/${s1}/send`, { text: 'hello' });
    assert.strictEqual(r.status, 200, r.text);
    await until(() => starts(s1).length === 2, 'it to carry on');
    assert.strictEqual(starts(s1)[1], claudeHome);
    ok('a session whose account is gone refuses a message until another is picked');

    console.log(`\n${pass} passed`);
})().then(() => 0, (err) => { console.error(err); return 1; }).then(async (status) => {
    if (bridge && bridge.exitCode === null) { bridge.kill('SIGTERM'); await new Promise(r => { bridge.once('exit', r); setTimeout(r, 4000).unref(); }); }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* still closing */ }
    process.exit(status);
});
