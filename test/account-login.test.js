'use strict';

// Signing in to an account — bridge/account-login.js — against a stub `claude` and a
// stub `codex` that listen on localhost for the browser, as the real ones do. And which
// view a sign-in is shown in, app/login-view.js.
//
// What it is for: the answer must reach only the sign-in it belongs to, a sign-in that
// did not finish must leave nothing behind, and no address, code or state may be in an
// event or on the console.
//
// **Every shared path before the first require**, as in test/accounts.test.js.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-login-')));
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* gone */ } });
const CLAUDE = path.join(TMP, 'claude-home');
Object.assign(process.env, {
    XDG_DATA_HOME: path.join(TMP, 'data'), XDG_CACHE_HOME: path.join(TMP, 'cache'), TGXCODE_PREFS_DIR: path.join(TMP, 'prefs'),
    CLAUDE_CONFIG_DIR: CLAUDE, CODEX_HOME: path.join(TMP, 'codex-home'), TGXCODE_NO_HOST: '1',
    TGXCODE_PROJECTS_DIR: path.join(CLAUDE, 'projects'), TGXCODE_REGISTRY_DIR: path.join(CLAUDE, 'sessions'),
    TGXCODE_TASKS_DIR: path.join(CLAUDE, 'tasks'),
    TGXCODE_CLAUDE_BIN: path.join(TMP, 'claude'), TGXCODE_CODEX_BIN: path.join(TMP, 'codex'),
});

// Both write whoever the code names into a login file in their own directory.
const STATE = 'state-SECRET-1234567890';
fs.writeFileSync(process.env.TGXCODE_CLAUDE_BIN, `#!${process.execPath}
const fs = require('fs'), path = require('path');
const file = path.join(process.env.CLAUDE_CONFIG_DIR, '.credentials.json');
if (process.argv[2] === 'auth') {
    let who = null; try { who = fs.readFileSync(file, 'utf8'); } catch {}
    console.log(JSON.stringify(who ? { loggedIn: true, email: who, orgName: null, subscriptionType: 'max' } : { loggedIn: false }));
    process.exit(who ? 0 : 1);
}
const out = (id, ok, v) => console.log(JSON.stringify({ type: 'control_response', response: ok
    ? { subtype: 'success', request_id: id, response: v } : { subtype: 'error', request_id: id, error: v } }));
let waiting = null;
const take = (code) => { if (code === 'bad') return out(waiting, false, 'That code was not accepted.');
    fs.writeFileSync(file, code); out(waiting, true, {}); };
const srv = require('http').createServer((q, r) => { const u = new URL(q.url, 'http://x'); r.end('ok'); take(u.searchParams.get('code')); });
srv.listen(0, '127.0.0.1', () => require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
    const m = JSON.parse(l), id = m.request_id, r = m.request;
    if (r.subtype === 'initialize') out(id, true, {});
    if (r.subtype === 'claude_authenticate') {
        const at = (to) => 'https://claude.example/authorize?state=${STATE}&redirect_uri=' + encodeURIComponent(to);
        out(id, true, { automaticUrl: at('http://localhost:' + srv.address().port + '/callback'), manualUrl: at('https://platform.example/cb') });
    }
    if (r.subtype === 'claude_oauth_wait_for_completion') waiting = id;
    if (r.subtype === 'claude_oauth_callback') { out(id, true, {}); take(r.authorizationCode); }
}).on('close', () => process.exit(0)));
`, { mode: 0o755 });
fs.writeFileSync(process.env.TGXCODE_CODEX_BIN, `#!${process.execPath}
const fs = require('fs'), path = require('path');
const file = path.join(process.env.CODEX_HOME, 'auth.json');
const say = (o) => console.log(JSON.stringify(o));
const done = (who) => { fs.writeFileSync(file, who); say({ method: 'account/login/completed', params: { loginId: 'L', success: true, error: null } }); };
const srv = require('http').createServer((q, r) => { r.end('ok'); done(new URL(q.url, 'http://x').searchParams.get('code')); });
require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
    const m = JSON.parse(l);
    if (m.method === 'initialize') say({ id: m.id, result: {} });
    if (m.method === 'account/read') { let who = null; try { who = fs.readFileSync(file, 'utf8'); } catch {}
        say({ id: m.id, result: { account: who ? { type: 'chatgpt', email: who, planType: 'plus' } : null } }); }
    if (m.method === 'account/login/cancel') say({ id: m.id, result: {} });
    if (m.method === 'account/login/start' && m.params.type === 'chatgptDeviceCode') {
        say({ id: m.id, result: { loginId: 'L', verificationUrl: 'https://openai.example/device', userCode: 'ABCD-1234' } });
        setTimeout(() => done('device@example.com'), 300);
    } else if (m.method === 'account/login/start') srv.listen(0, '127.0.0.1', () => say({ id: m.id, result: { loginId: 'L',
        authUrl: 'https://openai.example/auth?state=${STATE}&redirect_uri=' + encodeURIComponent('http://localhost:' + srv.address().port + '/auth/callback') } }));
}).on('close', () => process.exit(0));
`, { mode: 0o755 });

const cfg = require('../bridge/config');
const { Accounts, STATE_FILE } = require('../bridge/accounts');
const homes = require('../bridge/account-homes');
const { AccountLogins, readAnswer, MARK } = require('../bridge/account-login');
const { isLoginPartition, mayGo } = require('../app/login-view');

for (const p of [STATE_FILE, homes.ROOT, cfg.CLAUDE_CONFIG_HOME, cfg.CLAUDE_JSON, cfg.CODEX_HOME, cfg.PROJECTS_DIR]) {
    assert.ok(p.startsWith(TMP), `refusing to run: ${p} is outside the throwaway ${TMP}`);
}
fs.mkdirSync(CLAUDE, { recursive: true });

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const code = (c) => (err) => err.code === c;
const said = [];
for (const k of ['log', 'error', 'warn']) { const f = console[k]; console[k] = (...a) => { said.push(a.join(' ')); f(...a); }; }
const until = async (fn, what) => {
    for (let i = 0; i < 160; i++) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 50)); }
    throw new Error(`timed out waiting for ${what}`);
};
const dirs = (rt) => { try { return fs.readdirSync(path.join(homes.ROOT, rt)); } catch { return []; } };

(async () => {
    const accounts = new Accounts();
    const logins = new AccountLogins({ accounts });
    const events = [];
    logins.on('changed', a => events.push({ id: a.id, state: a.state, error: a.error, code: a.code }));
    const over = (id) => until(() => { const a = logins.get(id); return ['done', 'failed', 'cancelled'].includes(a.state) && a; }, 'the end');
    const redirect = (a) => new URL(new URL(a.url).searchParams.get('redirect_uri'));

    // ── the ordinary way: the browser reaches the CLI by itself ───────────
    let a = await logins.start({ runtime: 'claude' });
    assert.strictEqual(a.state, 'waiting');
    assert.strictEqual(accounts.list('claude').length, 1, 'not an account until it is signed in');
    await assert.rejects(logins.start({ runtime: 'claude' }), code('login-running'));
    await new Promise(r => http.get(`${redirect(a).href}?code=one@example.com&state=${STATE}`, (x) => { x.resume(); x.on('end', r); }));
    a = await over(a.id);
    assert.deepStrictEqual([a.state, a.url, a.manualUrl], ['done', null, null]);
    const one = accounts.get(a.accountId);
    assert.deepStrictEqual([one.label, one.signedIn, one.identity.plan], ['one@example.com', true, 'max']);
    assert.ok(one.color && !fs.existsSync(path.join(homes.homeOf(one), MARK)));
    assert.ok(!fs.existsSync(path.join(CLAUDE, '.credentials.json')), 'the built-in login is untouched');
    ok('a sign-in that comes back by itself makes an account, named by who it is');

    // ── the address handed over, and what is refused ──────────────────────
    a = await logins.start({ runtime: 'claude' });
    const port = redirect(a).port;
    for (const [text, c] of [
        [`http://localhost:${port}/callback?code=x&state=other`, 'wrong-state'],
        [`http://localhost:${Number(port) + 1}/callback?code=x&state=${STATE}`, 'bad-answer'],
        [`http://localhost:${port}/other?code=x&state=${STATE}`, 'bad-answer'],
        [`http://169.254.169.254/callback?code=x&state=${STATE}`, 'bad-answer'],
        ['x#other', 'wrong-state'], ['', 'bad-answer'], ['two words', 'bad-answer'],
    ]) await assert.rejects(logins.submit(a.id, text), code(c), text);
    assert.strictEqual(logins.get(a.id).state, 'waiting', 'a wrong paste ends nothing');
    assert.strictEqual(readAnswer(`http://127.0.0.1:${port}/callback?state=${STATE}&error=no`, a).replay,
        `http://localhost:${port}/callback?state=${STATE}&error=no`);
    await logins.submit(a.id, `http://localhost:${port}/callback?code=two@example.com&state=${STATE}`);
    assert.strictEqual((await over(a.id)).state, 'done');
    a = await logins.start({ runtime: 'claude', label: 'Third' });
    await logins.submit(a.id, `three@example.com#${STATE}`);
    a = await over(a.id);
    assert.strictEqual(accounts.get(a.accountId).label, 'Third');
    a = await logins.start({ runtime: 'claude' });
    await logins.submit(a.id, `https://platform.example/cb?code=four@example.com&state=${STATE}`);
    assert.strictEqual((await over(a.id)).state, 'done');
    ok('the last page\'s address or its code finishes the one it belongs to, and nothing else');

    // ── nothing left behind ───────────────────────────────────────────────
    const before = dirs('claude').length;
    a = await logins.start({ runtime: 'claude' });
    await logins.submit(a.id, 'bad');
    a = await over(a.id);
    assert.deepStrictEqual([a.state, a.error], ['failed', 'That code was not accepted.']);
    a = await logins.start({ runtime: 'claude' });
    assert.strictEqual((await logins.cancel(a.id)).state, 'cancelled');
    a = await logins.start({ runtime: 'claude' });
    await logins.submit(a.id, 'one@example.com');
    a = await over(a.id);
    assert.deepStrictEqual([a.code, a.accountId], ['duplicate', one.id]);
    await until(() => dirs('claude').length === before, 'the directories to go');
    assert.strictEqual(accounts.list('claude').length, 5);
    ok('refused, cancelled or already here: no account and no directory');

    const stale = { id: 'dead00000000', runtime: 'claude' };
    const other = { id: 'beef00000000', runtime: 'claude' };
    for (const x of [stale, other]) homes.ensure(x);
    fs.writeFileSync(path.join(homes.homeOf(stale), MARK), '');
    fs.utimesSync(path.join(homes.homeOf(stale), MARK), 1, 1);
    a = await logins.start({ runtime: 'claude' });
    assert.ok(!dirs('claude').includes(stale.id) && dirs('claude').includes(other.id));
    await logins.cancel(a.id);
    ok('a sign-in a dead bridge left is swept; a directory without its mark is not');

    // ── again, and on the built-in account ────────────────────────────────
    fs.unlinkSync(path.join(homes.homeOf(one), '.credentials.json'));
    let row = await logins.check(one.id);
    assert.deepStrictEqual([row.signedIn, row.identity.email], [false, 'one@example.com']);
    a = await logins.start({ runtime: 'claude', accountId: one.id });
    await logins.cancel(a.id);
    assert.ok(fs.existsSync(homes.homeOf(one)), 'giving up on signing in again keeps the account');
    a = await logins.start({ runtime: 'claude', accountId: one.id });
    await logins.submit(a.id, 'one@example.com');
    await over(a.id);
    row = accounts.get(one.id);
    assert.deepStrictEqual([row.signedIn, row.label], [true, 'one@example.com']);
    a = await logins.start({ runtime: 'claude', accountId: 'claude' });
    await logins.submit(a.id, 'own@example.com');
    await over(a.id);
    assert.strictEqual(fs.readFileSync(path.join(CLAUDE, '.credentials.json'), 'utf8'), 'own@example.com');
    assert.strictEqual(accounts.get('claude').identity.email, 'own@example.com');
    ok('signing in again keeps the account, and works for the built-in one');

    // ── Codex ─────────────────────────────────────────────────────────────
    a = await logins.start({ runtime: 'codex' });
    await assert.rejects(logins.submit(a.id, 'justacode'), code('bad-answer'));
    await logins.submit(a.id, `${redirect(a).href}?code=cx@example.com&state=${STATE}`);
    a = await over(a.id);
    assert.deepStrictEqual([a.state, accounts.get(a.accountId).identity.plan], ['done', 'plus']);
    a = await logins.start({ runtime: 'codex', method: 'device' });
    assert.deepStrictEqual([a.userCode, a.url], ['ABCD-1234', 'https://openai.example/device']);
    a = await over(a.id);
    assert.deepStrictEqual([a.state, a.userCode], ['done', null]);
    ok('Codex signs in through the browser or with a code to type');

    // ── running out of time ───────────────────────────────────────────────
    const quick = new AccountLogins({ accounts, ttlMs: 200 });
    a = await quick.start({ runtime: 'claude' });
    await until(() => quick.get(a.id).state === 'failed', 'the time to run out');
    assert.strictEqual(quick.get(a.id).code, 'timeout');
    ok('a sign-in nobody finishes ends');

    const heard = JSON.stringify(events) + said.join('\n');
    for (const secret of [STATE, 'redirect_uri', 'ABCD-1234']) assert.ok(!heard.includes(secret), `${secret} was said`);
    ok('no address, state or code is in an event or on the console');

    // ── the view ──────────────────────────────────────────────────────────
    assert.ok(isLoginPartition(`tgx-login-${a.id}`));
    for (const p of [`persist:tgx-login-${a.id}`, 'persist:preview', 'tgx-login-', 'tgx-login-../x', null]) assert.ok(!isLoginPartition(p), String(p));
    for (const u of ['https://claude.com/x', 'http://localhost:1455/auth/callback', 'http://127.0.0.1:9/']) assert.ok(mayGo(u), u);
    for (const u of ['http://example.com/', 'file:///etc/passwd', 'javascript:1', 'claude://x', '']) assert.ok(!mayGo(u), u);
    ok('a sign-in\'s view has a partition of its own, in memory, and leaves https only for this machine');

    console.log(`\n${pass} passed`);
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
