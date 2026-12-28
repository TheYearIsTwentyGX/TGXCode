'use strict';

// The accounts list and their directories — bridge/accounts.js, bridge/account-homes.js
// — and a runner started on one. No bridge, and a stub `claude`.
//
// What it is for: a login is private to its account and everything else is one copy
// reached by link, so the ways to get this wrong are deleting through a link, writing
// one account's identity over another's, and running a session on a login it was not
// given.
//
// **Every shared path before the first require**, and asserted below: these modules
// write into the default Claude and Codex homes.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-accounts-')));
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* gone */ } });
const CLAUDE = path.join(TMP, 'claude-home');
const CODEX = path.join(TMP, 'codex-home');
const LOG = path.join(TMP, 'starts.ndjson');
const BIN = path.join(TMP, 'claude');
for (const k of ['TGXCODE_PROJECTS_DIR', 'TGXCODE_REGISTRY_DIR', 'TGXCODE_TASKS_DIR', 'CODEX_SQLITE_HOME']) delete process.env[k];
Object.assign(process.env, {
    XDG_DATA_HOME: path.join(TMP, 'data'), XDG_CACHE_HOME: path.join(TMP, 'cache'),
    TGXCODE_PREFS_DIR: path.join(TMP, 'prefs'),
    CLAUDE_CONFIG_DIR: CLAUDE, CODEX_HOME: CODEX, TGXCODE_CLAUDE_BIN: BIN, TGXCODE_NO_HOST: '1', TGXCODE_ROOTS: TMP,
    TGXCODE_PROJECTS_DIR: path.join(CLAUDE, 'projects'), TGXCODE_REGISTRY_DIR: path.join(CLAUDE, 'sessions'),
    TGXCODE_TASKS_DIR: path.join(CLAUDE, 'tasks'),
    // What an added account must not inherit.
    ANTHROPIC_API_KEY: 'inherited', OPENAI_API_KEY: 'inherited',
});
fs.writeFileSync(BIN, `#!${process.execPath}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const a = process.argv; const sid = a[Math.max(a.indexOf('--session-id'), a.indexOf('--resume')) + 1];
require('fs').appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ sid,
    dir: process.env.CLAUDE_CONFIG_DIR || null, key: process.env.ANTHROPIC_API_KEY || null }) + '\\n');
out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: 'stub', tools: [], slash_commands: [] });
require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
    const m = JSON.parse(l);
    if (m.type === 'user') out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', num_turns: 1, session_id: sid });
});
`, { mode: 0o755 });

const cfg = require('../bridge/config');
const { Accounts, STATE_FILE } = require('../bridge/accounts');
const homes = require('../bridge/account-homes');
const { RunnerPool } = require('../bridge/runner');
const { sessionSettings } = require('../bridge/runtimes/claude/process');

for (const p of [STATE_FILE, homes.ROOT, cfg.STATE_DIR, cfg.CLAUDE_CONFIG_HOME, cfg.CLAUDE_JSON, cfg.CODEX_HOME,
    cfg.PROJECTS_DIR, cfg.REGISTRY_DIR, cfg.TASKS_DIR]) {
    assert.ok(p.startsWith(TMP), `refusing to run: ${p} is outside the throwaway ${TMP}`);
}

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const code = (c) => (err) => err.code === c;
const isLink = (p) => fs.lstatSync(p).isSymbolicLink();
const json = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const until = async (fn, what) => {
    for (let i = 0; i < 100; i++) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 50)); }
    throw new Error(`timed out waiting for ${what}`);
};

(async () => {
    // ── the list ──────────────────────────────────────────────────────────
    const a = new Accounts();
    assert.deepStrictEqual(a.list().map(x => x.id), ['claude', 'codex']);
    assert.strictEqual(a.defaultFor('claude').id, 'claude');
    assert.strictEqual(a.forSession(null, 'codex').id, 'codex');
    assert.ok(!fs.existsSync(STATE_FILE));
    ok('with nothing added there is one account per runtime, and no file');

    const work = a.add({ runtime: 'claude', label: ' Work ', identity: { email: 'w@example.com', token: 'secret' } });
    const b = new Accounts();
    const cx = b.add({ runtime: 'codex' });
    a.update(work.id, { color: '#AABBCC' });
    assert.deepStrictEqual(new Accounts().list().map(x => x.id), ['claude', work.id, 'codex', cx.id]);
    assert.strictEqual(new Accounts().get(work.id).color, '#aabbcc');
    assert.strictEqual(fs.statSync(STATE_FILE).mode & 0o777, 0o600);
    assert.ok(!fs.readFileSync(STATE_FILE, 'utf8').includes('secret'));
    ok('two bridges adding accounts lose neither, and a field it does not know is not stored');

    assert.throws(() => a.require('nope', 'claude'), code('unknown-account'));
    assert.throws(() => a.require('../../x', 'claude'), code('unknown-account'));
    a._checkedAt = 0;
    assert.throws(() => a.require(cx.id, 'claude'), code('account-runtime'));
    assert.throws(() => a.remove('claude'), code('builtin'));
    a.setDefault(work.id);
    assert.strictEqual(a.defaultFor('claude').id, work.id);
    assert.strictEqual(a.forSession(null, 'claude').id, 'claude');
    ok('the default is for new sessions: one with no flag stays on the built-in account');

    // ── the directories ───────────────────────────────────────────────────
    fs.mkdirSync(path.join(CLAUDE, 'skills', 'mine'), { recursive: true });
    fs.writeFileSync(path.join(CLAUDE, 'skills', 'mine', 'SKILL.md'), 'keep me');
    fs.mkdirSync(CODEX, { recursive: true });
    fs.writeFileSync(cfg.CLAUDE_JSON, JSON.stringify({ oauthAccount: { emailAddress: 'default@example.com' },
        mcpServers: { one: { command: '1' }, two: { command: '2' } },
        projects: { '/p': { hasTrustDialogAccepted: true, mcpServers: { local: { command: 'l' } } } } }));
    const home = homes.homeOf(work);
    fs.mkdirSync(home, { recursive: true });
    const OWN = { oauthAccount: { emailAddress: 'w@example.com' }, hasCompletedOnboarding: true,
        mcpServers: { mine: { command: 'm' } }, projects: { '/p': { hasTrustDialogAccepted: false } } };
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify(OWN));

    const env = homes.envFor(work);
    assert.strictEqual(env.CLAUDE_CONFIG_DIR, home);
    assert.ok('ANTHROPIC_API_KEY' in env && env.ANTHROPIC_API_KEY === undefined);
    assert.deepStrictEqual(homes.envFor(a.get('claude')), {});
    assert.strictEqual(fs.statSync(home).mode & 0o777, 0o700);
    for (const [name, target, how] of homes.shared('claude')) {
        if (how === 'present' && !fs.existsSync(target)) continue;
        assert.strictEqual(fs.readlinkSync(path.join(home, name)), target, name);
        if (how === 'dir') assert.ok(fs.statSync(target).isDirectory(), name);
    }
    assert.ok(!fs.existsSync(path.join(home, '.credentials.json')));
    ok('an added account gets its own directory, the rest linked, and no inherited key');

    let got = json(path.join(home, '.claude.json'));
    assert.deepStrictEqual(Object.keys(got.mcpServers).sort(), ['mine', 'one', 'two']);
    assert.deepStrictEqual(got.projects['/p'], { hasTrustDialogAccepted: false, mcpServers: { local: { command: 'l' } } });
    assert.deepStrictEqual([got.oauthAccount, got.hasCompletedOnboarding], [OWN.oauthAccount, true]);
    const src = json(cfg.CLAUDE_JSON);
    delete src.mcpServers.two; delete src.projects['/p'].mcpServers;
    fs.writeFileSync(cfg.CLAUDE_JSON, JSON.stringify(src));
    homes.ensure(work);
    got = json(path.join(home, '.claude.json'));
    assert.deepStrictEqual(Object.keys(got.mcpServers).sort(), ['mine', 'one']);
    assert.deepStrictEqual(got.projects['/p'].mcpServers, {});
    assert.strictEqual(homes.mergeMcp(home), false);
    ok('MCP servers are carried over and taken away again; the login, onboarding and trust stay its own');

    fs.writeFileSync(cfg.CLAUDE_JSON, '{ half');
    homes.ensure(work);
    assert.deepStrictEqual(json(path.join(home, '.claude.json')), got);
    fs.writeFileSync(cfg.CLAUDE_JSON, JSON.stringify(src));
    ok('a source that cannot be read takes no server away');

    fs.unlinkSync(path.join(home, 'CLAUDE.md'));
    fs.writeFileSync(path.join(home, 'CLAUDE.md'), 'its own');
    fs.unlinkSync(path.join(home, 'plans'));
    fs.symlinkSync('/nowhere', path.join(home, 'plans'));
    fs.unlinkSync(path.join(home, 'agents'));
    fs.mkdirSync(path.join(home, 'agents'));
    assert.deepStrictEqual(homes.ensure(work).kept, ['CLAUDE.md']);
    assert.strictEqual(fs.readFileSync(path.join(home, 'CLAUDE.md'), 'utf8'), 'its own');
    assert.ok(isLink(path.join(home, 'agents')) && fs.readlinkSync(path.join(home, 'plans')) === path.join(CLAUDE, 'plans'));
    ok('a wrong link is put right, and a real file in the way is left alone');

    const cenv = homes.envFor(cx);
    assert.deepStrictEqual([cenv.CODEX_HOME, cenv.CODEX_SQLITE_HOME], [homes.homeOf(cx), CODEX]);
    assert.ok('OPENAI_API_KEY' in cenv && cenv.OPENAI_API_KEY === undefined);
    assert.ok(isLink(path.join(homes.homeOf(cx), 'sessions')) && !fs.existsSync(path.join(homes.homeOf(cx), 'auth.json')));
    ok('a Codex account shares its threads and database, not its login');

    // ── a bridge started inside an account's session ──────────────────────
    const seen = (extra) => JSON.parse(execFileSync(process.execPath, ['-e',
        'const c=require("./bridge/config");console.log(JSON.stringify([c.CLAUDE_CONFIG_HOME,c.CODEX_HOME]))'],
    { cwd: path.join(__dirname, '..'), env: { ...process.env, ...extra }, encoding: 'utf8' }));
    const inner = seen({ CLAUDE_CONFIG_DIR: home, CODEX_HOME: homes.homeOf(cx) });
    assert.ok(!inner[0].startsWith(homes.ROOT) && !inner[1].startsWith(homes.ROOT), String(inner));
    assert.deepStrictEqual(seen({}), [CLAUDE, CODEX]);
    ok('a bridge started inside an account ignores that account\'s home, and keeps one somebody chose');

    const deny = JSON.stringify(sessionSettings({}));
    assert.ok(deny.includes('.credentials.json') && deny.includes('auth.json'), 'login files are denied');
    ok('sessions are denied the login files');

    // ── a process on it ───────────────────────────────────────────────────
    const flagOf = new Map();
    const pool = new RunnerPool();
    pool.accountIdOf = (id, rt) => a.forSession(flagOf.get(id), rt).id;
    pool.accountOf = (id, rt) => { const x = a.forSession(flagOf.get(id), rt); return { id: x.id, env: homes.envFor(x) }; };
    pool.assignAccount = (id, rt, asked) => {
        const x = asked ? a.require(asked, rt) : a.defaultFor(rt);
        if (x.id !== rt) flagOf.set(id, x.id);
    };
    const starts = (sid) => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').map(JSON.parse) : [])
        .filter(s => s.sid === sid);
    const s1 = pool.create({ cwd: TMP, prompt: 'hi' }).sessionId;
    const s2 = pool.create({ cwd: TMP, prompt: 'hi', account: 'claude' }).sessionId;
    await until(() => starts(s1).length && starts(s2).length, 'both starts');
    assert.deepStrictEqual([starts(s1)[0].dir, starts(s1)[0].key], [home, null]);
    assert.deepStrictEqual([starts(s2)[0].dir, starts(s2)[0].key], [CLAUDE, 'inherited']);
    assert.throws(() => pool.create({ cwd: TMP, prompt: 'hi', account: cx.id }), code('account-runtime'));
    ok('a session starts on the default of the day or the one it was given');

    await until(() => pool.get(s1).state === 'idle' && pool.get(s2).state === 'idle', 'both idle');
    flagOf.set(s2, work.id);
    assert.strictEqual(pool.recycle(s2), true);
    pool.ensure(s2, { cwd: TMP }).send('again');
    await until(() => starts(s2).length === 2, 'the restart');
    assert.strictEqual(starts(s2)[1].dir, home);
    ok('a switched session carries on in a process on the other account');

    await until(() => pool.get(s1).state === 'idle' && pool.get(s2).state === 'idle', 'both idle again');
    a.remove(work.id);
    homes.removeHome(work);
    assert.ok(!fs.existsSync(home));
    assert.strictEqual(fs.readFileSync(path.join(CLAUDE, 'skills', 'mine', 'SKILL.md'), 'utf8'), 'keep me');
    assert.strictEqual(a.defaultFor('claude').id, 'claude');
    assert.throws(() => homes.removeHome({ id: 'claude', runtime: 'claude' }));
    ok('removing an account deletes its directory and nothing it links to');

    pool.recycle(s1);
    const failed = [];
    pool.on('failed', f => failed.push(f));
    const before = fs.readFileSync(LOG, 'utf8');
    const r = pool.ensure(s1, { cwd: TMP });
    r.send('not on another login');
    await until(() => r.state === 'error', 'the refusal');
    assert.strictEqual(r.errorKind, 'account-missing');
    assert.strictEqual(r.queue.length + r.inFlight.length, 0);
    assert.ok(JSON.stringify(failed).includes('not on another login'), 'the message is handed back');
    assert.strictEqual(fs.readFileSync(LOG, 'utf8'), before);
    ok('a session whose account is gone starts nothing and hands its message back');

    for (const x of pool.runners.values()) x.retire();

    // ── a file it cannot use ──────────────────────────────────────────────
    fs.writeFileSync(STATE_FILE, '{ half');
    const quiet = console.error; console.error = () => {};
    const broken = new Accounts();
    assert.throws(() => broken.add({ runtime: 'claude' }), code('accounts-unreadable'));
    console.error = quiet;
    assert.strictEqual(fs.readFileSync(STATE_FILE, 'utf8'), '{ half');
    ok('an unreadable list is never written over');

    console.log(`\n${pass} passed`);
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
