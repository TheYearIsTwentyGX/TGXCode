'use strict';

// The saved sudo password — bridge/sudo-vault.js and the routes that use it.
//
// What is pinned here is what fails quietly:
//   - a password that reaches the disk, an event, a log line or a response
//     in any encoding, or a device key that reaches anything but the one
//     response that made it;
//   - an approve that works with the bridge token alone, which is what every
//     agent holds (the whole reason the key lives on the device);
//   - a stale password that is handed out again, or not dropped from every
//     device that holds a copy;
//   - a phone that can approve without being linked from the computer, or send
//     a password at all;
//   - wrong keys and wrong passwords that are neither limited nor counted.
//
// No real sudo, password or keyring: sudo is a stub that knows only the hash of
// a test password, /proc is a fake tree (as in test/sudo.test.js), and the
// helper is the real bridge/sudo-askpass talking to a real HTTP server running
// the real routes. Everything lands under one temporary directory, which the last
// check searches.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-sudo-vault-'));
process.env.XDG_DATA_HOME = path.join(TMP, 'data');
process.env.TGXCODE_PREFS_DIR = path.join(TMP, 'prefs');

const PASSWORD = 'tr0ub4dor & 3 · ünïcode';
const WRONG = 'not the password';

// The stub sudo. It knows the password only by hash, records its argv (never
// its stdin), accepts `-S -k -p '' -v` with the right line on stdin, and `-k`.
const BIN = path.join(TMP, 'bin');
fs.mkdirSync(BIN);
const CALLS = path.join(TMP, 'sudo-calls.log');
const WANT = crypto.createHash('sha256').update(PASSWORD).digest('hex');
fs.writeFileSync(path.join(BIN, 'sudo.js'), `
const fs = require('fs');
const crypto = require('crypto');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(CALLS)}, JSON.stringify(args) + '\\n');
if (!args.includes('-v')) process.exit(0);
const chunks = [];
process.stdin.on('data', c => chunks.push(c));
process.stdin.on('end', () => {
    const line = Buffer.concat(chunks).toString('utf8').split('\\n')[0];
    process.exit(crypto.createHash('sha256').update(line).digest('hex') === ${JSON.stringify(WANT)} ? 0 : 1);
});
`);
fs.writeFileSync(path.join(BIN, 'sudo'),
    `#!/bin/sh\nexec '${process.execPath}' '${path.join(BIN, 'sudo.js')}' "$@"\n`, { mode: 0o755 });
process.env.TGXCODE_SUDO_BIN = path.join(BIN, 'sudo');

const auth = require('../bridge/auth');
const sudo = require('../bridge/sudo');
const vaultMod = require('../bridge/sudo-vault');
const routes = require('../bridge/routes/sudo');
const { Prefs } = require('../bridge/prefs');
const { NotificationLog } = require('../bridge/notifications');

const { SudoVault } = vaultMod;

let pass = 0;
const ok = (name) => { pass++; process.stdout.write(`  ok  ${name}\n`); };

const said = [];
for (const k of ['log', 'warn', 'error', 'info']) {
    const orig = console[k];
    console[k] = (...a) => { said.push(a.map(String).join(' ')); if (k === 'error') orig(...a); };
}

// The password in every form it could be written down in.
const FORMS = [PASSWORD, ...['base64', 'base64url', 'hex'].map(e => Buffer.from(PASSWORD).toString(e)),
    JSON.stringify(PASSWORD).slice(1, -1)];
const hasPassword = (text) => FORMS.some(f => text.includes(f));
const keyBuf = (k) => Buffer.from(k, 'base64url');

let clock = Date.parse('2026-12-20T12:00:00Z');
const now = () => clock;

// ── the store, on its own ─────────────────────────────────────────────────

{
    const file = path.join(TMP, 'unit', 'sudo', 'devices-1.json');
    const v = new SudoVault({ file, now });
    assert.strictEqual(v.saved, false);
    const a = v.addWindow(PASSWORD, 'Desk');
    assert.strictEqual(v.saved, true);
    assert.strictEqual(keyBuf(a.key).length, 32);
    assert.deepStrictEqual(Object.keys(a.device).sort(), ['createdAt', 'id', 'kind', 'label', 'lastUsedAt']);

    const opened = v.open(a.device.id, keyBuf(a.key));
    assert.strictEqual(opened.password.toString('utf8'), PASSWORD);
    assert.strictEqual(v.open(a.device.id, crypto.randomBytes(32)), null, 'a wrong key');
    assert.strictEqual(v.open('nope', keyBuf(a.key)), null, 'an unknown id');
    assert.strictEqual(v.open(a.device.id, keyBuf(a.key).subarray(0, 31)), null, 'a short key');

    // Tampered ciphertext fails its tag.
    const entry = v.get(a.device.id);
    const ct = Buffer.from(entry.ct, 'base64');
    ct[0] ^= 1;
    const tampered = { ...entry, ct: ct.toString('base64') };
    v.entries.push({ ...tampered, id: 'tampered' });
    assert.strictEqual(v.open('tampered', keyBuf(a.key)), null, 'a flipped bit');
    // A's ciphertext moved under another id fails the associated data, key and all.
    v.entries.push({ ...entry, id: 'moved' });
    assert.strictEqual(v.open('moved', keyBuf(a.key)), null, 'ciphertext moved to another entry');
    v.entries = v.entries.filter(e => e.id !== 'tampered' && e.id !== 'moved');

    // On disk: 0600 in 0700, and nothing that opens it.
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(!hasPassword(raw), 'no password, in any encoding');
    assert.ok(!raw.includes(a.key) && !raw.includes(keyBuf(a.key).toString('base64')), 'no key');

    // A restarted bridge reads the same file, and the device's key still opens it.
    const again = new SudoVault({ file, now });
    assert.strictEqual(again.open(a.device.id, keyBuf(a.key)).password.toString(), PASSWORD);

    // Four windows at most; the least recently used goes.
    clock += 1000;
    const more = [1, 2, 3, 4].map(i => { clock += 1000; return v.addWindow(PASSWORD, `W${i}`); });
    assert.strictEqual(v.entries.filter(e => e.kind === 'window').length, 4);
    assert.strictEqual(v.get(a.device.id), null, 'the oldest window was evicted');
    // A month idle and a window is gone at the next save.
    clock += 31 * 24 * 60 * 60 * 1000;
    v.addWindow(PASSWORD, 'Fresh');
    assert.deepStrictEqual(v.list().map(d => d.label), ['Fresh']);
    assert.ok(more.every(m => v.open(m.device.id, keyBuf(m.key)) === null));

    // Linking: the copy is made from a window's entry, sits in memory behind a
    // one-time code, and reaches disk only when claimed.
    const w = v.addWindow(PASSWORD, 'Desk');
    assert.strictEqual(v.startLink(w.device.id, crypto.randomBytes(32)), null, 'a wrong key links nothing');
    const link = v.startLink(w.device.id, keyBuf(w.key));
    assert.match(link.code, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    assert.ok(!fs.readFileSync(file, 'utf8').includes('"phone"'), 'nothing on disk before the claim');
    const phone = v.claim(link.code.toLowerCase(), 'Pixel');
    assert.strictEqual(phone.device.kind, 'phone');
    assert.strictEqual(v.open(phone.device.id, keyBuf(phone.key)).password.toString(), PASSWORD);
    assert.throws(() => v.claim(link.code, 'again'), (e) => e.status === 403, 'once only');
    // Expiry.
    const late = v.startLink(w.device.id, keyBuf(w.key));
    clock += vaultMod.LINK_MS + 1;
    assert.throws(() => v.claim(late.code, 'late'), (e) => e.status === 403, 'expired');
    // Five wrong codes void the pending one, right code and all.
    const guessed = v.startLink(w.device.id, keyBuf(w.key));
    for (let i = 1; i <= 5; i++) {
        assert.throws(() => v.claim(`ZZZZ-ZZZ${i}`, 'x'), (e) => e.status === 403 && (i < 5 || e.locked));
    }
    assert.throws(() => v.claim(guessed.code, 'x'), (e) => e.status === 403, 'voided');

    // A rejected password takes every copy of it with it, the phone's included.
    const other = v.addWindow(PASSWORD, 'Other');
    assert.strictEqual(v.dropGen(w.gen), 2);
    assert.deepStrictEqual(v.list().map(d => d.label), ['Fresh', 'Other'], 'the window and its phone went');
    ok('the vault: keys open only their own entry, nothing on disk opens it, linking is one-time');
}

// ── checking a key, and the version, on the store ─────────────────────────

{
    const file = path.join(TMP, 'unit-check', 'sudo', 'devices-1.json');
    const v = new SudoVault({ file, now });
    const v0 = v.version;
    assert.strictEqual(typeof v0, 'number');
    const a = v.addWindow(PASSWORD, 'Desk');
    assert.ok(v.version > v0, 'a save raises it');
    const v1 = v.version;
    let heard = 0;
    v.on('changed', () => { heard++; });
    assert.strictEqual(v.check(a.device.id, keyBuf(a.key)), true);
    assert.strictEqual(v.check(a.device.id, crypto.randomBytes(32)), false);
    assert.strictEqual(v.check('nope', keyBuf(a.key)), false);
    assert.strictEqual(v.get(a.device.id).lastUsedAt, null, 'checking is not using');
    assert.deepStrictEqual([v.version, heard], [v1, 0], 'and is no change');
    v.notify();
    v.notify();
    assert.ok(v.version > v1 + 1, 'every notify raises it, within one millisecond too');
    // A restart: the next bridge's vault starts above the last one's.
    clock += 1000;
    assert.ok(new SudoVault({ file, now }).version > v.version, 'and it keeps rising across a restart');
    ok('check opens nothing and changes nothing; the version rises on every change and across restarts');
}

// ── a fake /proc, as in test/sudo.test.js ─────────────────────────────────

const UID = process.getuid();
const PROC = path.join(TMP, 'proc');
fs.mkdirSync(PROC);

function fakeProc(pid, { name, ppid, uid = UID, euid = uid, argv = [], env = {}, cwd = null, start = '123' }) {
    const d = path.join(PROC, String(pid));
    fs.rmSync(d, { recursive: true, force: true });
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'status'),
        `Name:\t${name}\nPPid:\t${ppid}\nUid:\t${uid}\t${euid}\t${euid}\t${euid}\n`);
    fs.writeFileSync(path.join(d, 'cmdline'), argv.map(a => a + '\0').join(''));
    fs.writeFileSync(path.join(d, 'environ'), Object.entries(env).map(([k, val]) => `${k}=${val}\0`).join(''));
    fs.writeFileSync(path.join(d, 'stat'), `${pid} (${name}) S ${ppid} 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${start} 0`);
    if (cwd) fs.symlinkSync(cwd, path.join(d, 'cwd'));
}

function sudoTree(helperPid, sudoPid, key) {
    fakeProc(sudoPid - 1, { name: 'bash', ppid: 1, argv: ['/bin/bash', '-c', "x && eval 'sudo -A apt update' < /dev/null"] });
    fakeProc(sudoPid, { name: 'sudo', ppid: sudoPid - 1, euid: 0, argv: ['sudo', '-A', 'apt', 'update'] });
    fakeProc(helperPid, { name: 'node', ppid: sudoPid, env: { TGXCODE_SUDO_KEY: key }, cwd: '/srv/app' });
}

// ── the routes ────────────────────────────────────────────────────────────

(async () => {
    auth.ensureToken();
    const prefs = new Prefs();
    prefs.save({ scope: 'user', patch: { sudo: { enabled: true } } });
    const vault = new SudoVault({ file: path.join(process.env.XDG_DATA_HOME, 'tgxcode', 'sudo', 'devices-1.json'), now });
    const asks = new sudo.SudoAsks({ procRoot: PROC, sweepMs: 0,
        allowRemote: () => routes.settings().allowRemote, saved: () => vault.saved });
    const broadcasts = [];
    const notes = new NotificationLog();
    asks.on('ask', (p) => { broadcasts.push(['sudo-ask', p]); notes.ask(p); });
    asks.on('resolved', (p) => { broadcasts.push(['sudo-resolved', p]); notes.resolve(p.requestId, p.outcome); });
    // As server.js wires it.
    asks.on('saved-failed', ({ gen }) => vault.dropGen(gen));
    vault.on('changed', () => broadcasts.push(['sudo-devices', routes.vaultState()]));
    routes.init({ prefs, pool: { hasViewer: () => true }, sudoAsks: asks, sudoVault: vault, sudoProcRoot: PROC, now });

    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://x');
        const who = { remote: req.headers['x-test-remote'] === '1', secure: req.headers['x-test-secure'] === '1',
            ok: true };
        if (url.pathname === '/api/sudo/ask') return routes.helperAsk(req, res, who);
        const seg = url.pathname.split('/').filter(Boolean);
        const out = await routes.handle(req, res, url, url.pathname, seg, who);
        if (out !== undefined) { res.writeHead(404); res.end(); }
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    // Every response, so the last check can search them. `mints` marks the ones
    // allowed to carry a key: the response that made it.
    const responses = [];
    const keys = [];
    const call = (method, p, body, headers = {}, { mints = false } = {}) => new Promise((resolve, reject) => {
        const data = body === undefined ? '' : JSON.stringify(body);
        const req = http.request({ host: '127.0.0.1', port, method, path: p,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers } },
        (res) => {
            const c = []; res.on('data', d => c.push(d));
            res.on('end', () => {
                const text = Buffer.concat(c).toString();
                const out = { status: res.statusCode, body: JSON.parse(text || '{}') };
                if (out.body.key) keys.push(out.body.key);
                responses.push({ text, mints: mints && !!out.body.key });
                resolve(out);
            });
        });
        req.on('error', reject);
        req.end(data);
    });
    // A phone through the tunnel, which arrives `secure`; and one on plain http://.
    const remote = { 'X-Test-Remote': '1', 'X-Test-Secure': '1' };
    const plain = { 'X-Test-Remote': '1' };
    const dev = (d, key) => ({ 'X-TGXCode-Sudo-Device': `${d.id}.${key}` });

    const sessionKey = sudo.sessionKey(auth.current(), 'sess-vault');
    let nextSudo = 7001;
    function helper({ sudoPid = null } = {}) {
        const child = spawn(sudo.HELPER, ['[sudo] password: '], {
            env: { PATH: process.env.PATH, TGXCODE_SUDO_KEY: sessionKey, TGXCODE_SUDO_PORT: String(port),
                TGXCODE_SUDO_NODE: process.execPath },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        const pid = sudoPid || nextSudo;
        if (!sudoPid) nextSudo += 10;
        sudoTree(child.pid, pid, sessionKey);
        const out = { stdout: '', stderr: '', sudoPid: pid, child };
        child.stdout.on('data', d => { out.stdout += d; });
        child.stderr.on('data', d => { out.stderr += d; });
        out.done = new Promise(r => child.on('exit', (code) => r(code)));
        return out;
    }
    const nextAsk = () => new Promise(r => asks.once('ask', r));
    const raise = async (opts) => { const shown = nextAsk(); const h = helper(opts); return { h, ask: await shown }; };

    // ── saving ────────────────────────────────────────────────────────────
    let desk;
    {
        let g = (await call('GET', '/api/sudo')).body;
        assert.deepStrictEqual([g.saved, g.devices], [false, []]);
        assert.strictEqual((await call('POST', '/api/sudo/devices', { password: PASSWORD }, remote)).status, 403,
            'a password is never taken from off this machine');
        assert.strictEqual((await call('POST', '/api/sudo/devices', { password: 'a\nb' })).status, 400);
        for (let i = 0; i < 3; i++) {
            const r = await call('POST', '/api/sudo/devices', { password: WRONG });
            assert.deepStrictEqual([r.status, r.body.wrong], [422, true]);
        }
        const limited = await call('POST', '/api/sudo/devices', { password: PASSWORD });
        assert.strictEqual(limited.status, 429, 'three wrong in five minutes, and even the right one waits');
        clock += 5 * 60_000 + 1;
        const r = await call('POST', '/api/sudo/devices', { password: PASSWORD, label: 'Desktop app' }, {}, { mints: true });
        assert.strictEqual(r.status, 201);
        assert.strictEqual(keyBuf(r.body.key).length, 32);
        desk = { device: r.body.device, key: r.body.key };
        g = (await call('GET', '/api/sudo')).body;
        assert.strictEqual(g.saved, true);
        assert.deepStrictEqual(g.devices.map(d => [d.label, d.kind]), [['Desktop app', 'window']]);
        // sudo was asked properly: the password on stdin, never argv, then -k.
        const calls = fs.readFileSync(CALLS, 'utf8').trim().split('\n').map(l => JSON.parse(l));
        assert.ok(calls.every(a => !hasPassword(a.join(' ')) && !a.join(' ').includes(WRONG)), 'never in argv');
        assert.deepStrictEqual(calls[0], ['-S', '-k', '-p', '', '-v']);
        assert.deepStrictEqual(calls[calls.length - 1], ['-k'], 'and the check leaves nothing cached');
        ok('saving: local only, checked by sudo on stdin, three wrong then a pause');
    }

    // ── approving ─────────────────────────────────────────────────────────
    {
        const { h, ask } = await raise();
        assert.deepStrictEqual([ask.saved, ask.savedFailed, ask.remoteAnswer, ask.remoteApprove],
            [true, false, false, false]);
        // The token is all an agent has. It is not enough.
        const bare = await call('POST', `/api/sudo/${ask.id}/approve`, {});
        assert.deepStrictEqual([bare.status, bare.body.device], [401, 'missing']);
        const guess = await call('POST', `/api/sudo/${ask.id}/approve`, {},
            dev(desk.device, crypto.randomBytes(32).toString('base64url')));
        assert.deepStrictEqual([guess.status, guess.body.device], [401, 'unknown']);
        assert.strictEqual((await call('POST', `/api/sudo/${ask.id}/approve`, {}, { ...dev(desk.device, desk.key), ...remote })).status,
            403, 'remote, with phone approval off');
        assert.ok(asks.get(ask.id), 'still waiting after every refusal');
        const r = await call('POST', `/api/sudo/${ask.id}/approve`, {}, dev(desk.device, desk.key));
        assert.strictEqual(r.status, 200);
        assert.strictEqual(await h.done, 0);
        assert.strictEqual(h.stdout, `${PASSWORD}\n`, 'the helper got the saved password, once');
        assert.ok((await call('GET', '/api/sudo')).body.devices[0].lastUsedAt, 'and its use is recorded');
        ok('approving needs the device key, not the token; with it, the helper gets the password');
    }

    // ── wrong keys are limited, counted and logged — never the key ─────────
    {
        clock += 10 * 60_000 + 1;   // past the guess above
        const { h, ask } = await raise();
        for (let i = 1; i <= 5; i++) {
            const r = await call('POST', `/api/sudo/${ask.id}/approve`, {},
                dev(desk.device, crypto.randomBytes(32).toString('base64url')));
            assert.strictEqual(r.status, 401);
        }
        const locked = await call('POST', `/api/sudo/${ask.id}/approve`, {}, dev(desk.device, desk.key));
        assert.deepStrictEqual([locked.status, locked.body.device], [429, 'locked'], 'locked, right key and all');
        const g = (await call('GET', '/api/sudo')).body;
        assert.strictEqual(g.devices[0].refusedKeys, 5);
        assert.ok(g.devices[0].lockedUntil > clock);
        assert.ok(said.some(l => l.includes(`refused a device key for ${desk.device.id} (5 in ten minutes)`)));
        assert.ok(said.some(l => l.includes(`device ${desk.device.id} locked`)));
        clock += 10 * 60_000 + 1;
        assert.strictEqual((await call('POST', `/api/sudo/${ask.id}/approve`, {}, dev(desk.device, desk.key))).status, 200);
        assert.strictEqual(await h.done, 0);
        ok('five wrong keys lock the device for ten minutes, counted in /api/sudo and the log');
    }

    // ── a stale password: dropped everywhere, never handed out again ──────
    {
        // A second window and a phone, both copies of the same password.
        prefs.save({ scope: 'user', patch: { sudo: { allowRemote: true } } });
        const link = await call('POST', '/api/sudo/devices/link', {}, dev(desk.device, desk.key));
        assert.strictEqual(link.status, 200);
        const claimed = await call('POST', '/api/sudo/devices/claim', { code: link.body.code, label: 'Pixel' },
            remote, { mints: true });
        assert.strictEqual(claimed.status, 201);
        assert.strictEqual(vault.list().length, 2);

        // The user changed their password: sudo turns the saved one down, and the
        // same sudo asks again.
        const first = await raise();
        assert.strictEqual((await call('POST', `/api/sudo/${first.ask.id}/approve`, {}, dev(desk.device, desk.key))).status, 200);
        await first.h.done;
        const second = await raise({ sudoPid: first.h.sudoPid });
        assert.strictEqual(second.ask.attempt, 2);
        assert.strictEqual(second.ask.savedFailed, true);
        assert.strictEqual(second.ask.saved, false, 'every copy of it went before the ask was shown');
        assert.deepStrictEqual(vault.list(), []);
        const old = await call('POST', `/api/sudo/${second.ask.id}/approve`, {}, dev(desk.device, desk.key));
        assert.deepStrictEqual([old.status, old.body.device], [401, 'unknown'], 'the old key opens nothing');
        const phoneOld = await call('POST', `/api/sudo/${second.ask.id}/approve`, {},
            { ...dev(claimed.body.device, claimed.body.key), ...remote });
        assert.strictEqual(phoneOld.status, 401, 'nor does the phone\'s');
        assert.ok(asks.get(second.ask.id), 'nothing was released: the ask waits for someone to type');
        assert.ok(broadcasts.some(([e, p]) => e === 'sudo-devices' && p.saved === false), 'and the change was announced');

        // Typed, with Remember: checked by sudo first, so a wrong one costs the
        // waiting sudo nothing and the ask stays up.
        const wrong = await call('POST', `/api/sudo/${second.ask.id}/answer`, { password: WRONG, remember: true });
        assert.strictEqual(wrong.status, 422);
        assert.ok(asks.get(second.ask.id), 'still waiting');
        assert.strictEqual(second.h.stdout, '', 'and nothing was printed for sudo');
        const right = await call('POST', `/api/sudo/${second.ask.id}/answer`,
            { password: PASSWORD, remember: true, label: 'Desktop app' }, {}, { mints: true });
        assert.strictEqual(right.status, 200);
        assert.strictEqual(right.body.device.kind, 'window');
        assert.strictEqual(await second.h.done, 0);
        assert.strictEqual(second.h.stdout, `${PASSWORD}\n`);
        desk = { device: right.body.device, key: right.body.key };
        assert.strictEqual(vault.list().length, 1);
        ok('a rejected saved password is dropped from every device, and only typing brings it back');
    }

    // ── the phone ─────────────────────────────────────────────────────────
    {
        // A password is never taken from a remote caller, switch or no switch.
        const { h, ask } = await raise();
        assert.strictEqual(ask.remoteApprove, true);
        const typed = await call('POST', `/api/sudo/${ask.id}/answer`, { password: PASSWORD }, remote);
        assert.deepStrictEqual([typed.status, typed.body.remote], [403, true]);

        // Linking starts at the computer, from a window that holds a key.
        assert.strictEqual((await call('POST', '/api/sudo/devices/link', {}, { ...dev(desk.device, desk.key), ...remote })).status,
            403, 'not from a phone');
        assert.strictEqual((await call('POST', '/api/sudo/devices/link', {})).status, 401, 'not with the token alone');
        assert.strictEqual((await call('POST', '/api/sudo/devices/link', {},
            dev(desk.device, crypto.randomBytes(32).toString('base64url')))).status, 401, 'not with a guessed key');
        const link = await call('POST', '/api/sudo/devices/link', {}, dev(desk.device, desk.key));
        assert.match(link.body.code, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
        assert.ok((await call('GET', '/api/sudo')).body.linkPending, 'pending, without the code');
        assert.ok(!JSON.stringify((await call('GET', '/api/sudo')).body).includes(link.body.code.replace('-', '')));
        assert.strictEqual((await call('POST', '/api/sudo/devices/claim', { code: 'AAAA-AAAA' }, remote)).status, 403);
        const phone = await call('POST', '/api/sudo/devices/claim', { code: link.body.code, label: 'Pixel' },
            remote, { mints: true });
        assert.strictEqual(phone.status, 201);
        assert.strictEqual(phone.body.device.kind, 'phone');

        const r = await call('POST', `/api/sudo/${ask.id}/approve`, {}, { ...dev(phone.body.device, phone.body.key), ...remote });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(await h.done, 0);
        assert.strictEqual(h.stdout, `${PASSWORD}\n`);

        // Switch off: the phone can neither approve nor be linked.
        prefs.save({ scope: 'user', patch: { sudo: { allowRemote: null } } });
        const next = await raise();
        assert.strictEqual(next.ask.remoteApprove, false);
        assert.strictEqual((await call('POST', `/api/sudo/${next.ask.id}/approve`, {},
            { ...dev(phone.body.device, phone.body.key), ...remote })).status, 403);
        assert.strictEqual((await call('POST', '/api/sudo/devices/link', {}, dev(desk.device, desk.key))).status, 403);
        assert.strictEqual((await call('POST', '/api/sudo/devices/claim', { code: link.body.code }, remote)).status, 403);
        // A deny still works from anywhere.
        assert.strictEqual((await call('POST', `/api/sudo/${next.ask.id}/deny`, {}, remote)).status, 200);
        assert.strictEqual(await next.h.done, 1);
        ok('a phone approves only once linked from the computer, only while allowed, and never sends a password');
    }

    // ── claiming over plain HTTP, the version, and checking a key ─────────
    {
        prefs.save({ scope: 'user', patch: { sudo: { allowRemote: true } } });
        const start = (await call('GET', '/api/sudo')).body.version;
        const link = await call('POST', '/api/sudo/devices/link', {}, dev(desk.device, desk.key));
        assert.strictEqual(link.status, 200);
        const count = vault.list().length;
        const bare = await call('POST', '/api/sudo/devices/claim', { code: link.body.code, label: 'Plain' }, plain);
        assert.deepStrictEqual([bare.status, bare.body.remote, bare.body.secure], [403, true, false]);
        assert.ok(!bare.body.key, 'no key');
        assert.strictEqual(vault.list().length, count, 'nothing was linked');
        assert.ok((await call('GET', '/api/sudo')).body.linkPending, 'and the code was not spent');
        const phone = await call('POST', '/api/sudo/devices/claim', { code: link.body.code, label: 'Tunnel' },
            remote, { mints: true });
        assert.strictEqual(phone.status, 201, 'the same code, over HTTPS');
        // Loopback is not remote, so it is not asked whether it is encrypted.
        const link2 = await call('POST', '/api/sudo/devices/link', {}, dev(desk.device, desk.key));
        const local = await call('POST', '/api/sudo/devices/claim', { code: link2.body.code, label: 'Here' },
            {}, { mints: true });
        assert.strictEqual(local.status, 201, 'loopback over http is allowed');
        ok('a remote claim over plain HTTP is refused before the code is spent; HTTPS and loopback are not');

        // Every snapshot carries a version, and each change raises it.
        const g = (await call('GET', '/api/sudo')).body;
        assert.ok(g.version > start, 'the links and claims raised it');
        const events = broadcasts.filter(([e]) => e === 'sudo-devices').map(([, p]) => p);
        assert.ok(events.every(p => typeof p.version === 'number'));
        for (let i = 1; i < events.length; i++) {
            assert.ok(events[i].version > events[i - 1].version, 'strictly rising, event by event');
        }
        assert.strictEqual(events[events.length - 1].version, g.version, 'a GET after the last event has its version');
        ok('GET /api/sudo and sudo-devices carry a version that rises with every change');

        // Check: the key opens its device, and nothing happens.
        const pd = phone.body.device;
        const pkey = phone.body.key;
        const quiet = broadcasts.length;
        const good = await call('POST', `/api/sudo/devices/${pd.id}/check`, undefined, { ...dev(pd, pkey), ...remote });
        assert.deepStrictEqual([good.status, good.body], [200, { ok: true }]);
        assert.strictEqual(broadcasts.length, quiet, 'no event');
        assert.strictEqual(vault.get(pd.id).lastUsedAt, null, 'not recorded as a use');
        assert.strictEqual((await call('GET', '/api/sudo')).body.version, g.version, 'no change');
        assert.strictEqual((await call('POST', `/api/sudo/devices/${pd.id}/check`, undefined, remote)).body.device,
            'missing');
        const mismatch = await call('POST', `/api/sudo/devices/${desk.device.id}/check`, undefined, dev(pd, pkey));
        assert.deepStrictEqual([mismatch.status, mismatch.body.device], [400, 'mismatch']);

        // A wrong key is counted on the lock approve counts on: three checks and
        // two approves are five, and the right key is then refused by both.
        clock += 10 * 60_000 + 1;
        const wrong = () => ({ ...dev(pd, crypto.randomBytes(32).toString('base64url')), ...remote });
        for (let i = 0; i < 3; i++) {
            const r = await call('POST', `/api/sudo/devices/${pd.id}/check`, undefined, wrong());
            assert.deepStrictEqual([r.status, r.body.device], [401, 'unknown']);
        }
        const { h, ask } = await raise();
        for (let i = 0; i < 2; i++) {
            assert.strictEqual((await call('POST', `/api/sudo/${ask.id}/approve`, {}, wrong())).status, 401);
        }
        const lockedCheck = await call('POST', `/api/sudo/devices/${pd.id}/check`, undefined, { ...dev(pd, pkey), ...remote });
        assert.deepStrictEqual([lockedCheck.status, lockedCheck.body.device], [429, 'locked']);
        assert.strictEqual((await call('POST', `/api/sudo/${ask.id}/approve`, {}, { ...dev(pd, pkey), ...remote })).status,
            429, 'approve is locked by the checks too');
        assert.strictEqual(routes.vaultState().devices.find(d => d.id === pd.id).refusedKeys, 5);
        assert.strictEqual(h.stdout, '', 'nothing was released');
        clock += 10 * 60_000 + 1;
        assert.strictEqual((await call('POST', `/api/sudo/devices/${pd.id}/check`, undefined,
            { ...dev(pd, pkey), ...remote })).status, 200, 'and the window passes');
        assert.strictEqual(h.stdout, '', 'a good check releases nothing to a waiting ask either');

        // The gate is approve's: off, a phone may not check; the desk still may.
        prefs.save({ scope: 'user', patch: { sudo: { allowRemote: null } } });
        const off = await call('POST', `/api/sudo/devices/${pd.id}/check`, undefined, { ...dev(pd, pkey), ...remote });
        assert.deepStrictEqual([off.status, off.body.remote], [403, true]);
        assert.strictEqual((await call('POST', `/api/sudo/devices/${desk.device.id}/check`, undefined,
            dev(desk.device, desk.key))).status, 200);
        assert.strictEqual((await call('POST', `/api/sudo/${ask.id}/deny`, {})).status, 200);
        assert.strictEqual(await h.done, 1);
        ok('check: 200 for the right key and no side effect; wrong keys share approve\'s lock; approve\'s gate');
    }

    // ── forgetting ────────────────────────────────────────────────────────
    {
        const g = (await call('GET', '/api/sudo')).body;
        const phone = g.devices.find(d => d.kind === 'phone');
        assert.strictEqual((await call('DELETE', `/api/sudo/devices/${phone.id}`, undefined, remote)).status, 200,
            'forgetting grants nothing, so a phone may forget itself');
        assert.strictEqual((await call('DELETE', '/api/sudo/devices/nope')).status, 404);
        const left = vault.list().length;
        const all = await call('DELETE', '/api/sudo/devices');
        assert.deepStrictEqual([all.status, all.body.dropped], [200, left]);
        assert.strictEqual((await call('GET', '/api/sudo')).body.saved, false);
        ok('one device or all can be forgotten');
    }

    // ── where the password and the keys went ──────────────────────────────
    {
        assert.ok(keys.length >= 4, 'keys were minted');
        const loud = JSON.stringify(broadcasts) + JSON.stringify(notes.rows) + said.join('\n');
        assert.ok(broadcasts.some(([e]) => e === 'sudo-devices') && broadcasts.some(([e]) => e === 'sudo-ask'));
        assert.ok(!hasPassword(loud), 'no event, notification row or log line has the password');
        for (const k of keys) assert.ok(!loud.includes(k), 'nor a device key');
        for (const r of responses) {
            assert.ok(!hasPassword(r.text), 'no response has the password');
            if (!r.mints) for (const k of keys) assert.ok(!r.text.includes(k), 'only the minting response has a key');
        }
        const files = [];
        const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, f.name);
            if (f.isDirectory()) walk(p); else if (f.isFile()) files.push(p);
        } };
        walk(TMP);
        assert.ok(files.some(f => /devices-1\.json$/.test(f)), 'the vault file was among them');
        for (const f of files) {
            const text = fs.readFileSync(f, 'utf8');
            assert.ok(!hasPassword(text), `no password in ${f}`);
            for (const k of keys) {
                assert.ok(!text.includes(k) && !text.includes(keyBuf(k).toString('base64'))
                    && !text.includes(keyBuf(k).toString('hex')), `no key in ${f}`);
            }
        }
        ok('the password is in no event, response, log line or file; a key only in the response that made it');
    }

    server.close();
    asks.close();
    fs.rmSync(TMP, { recursive: true, force: true });
    process.stdout.write(`sudo-vault: ${pass} passed\n`);
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
