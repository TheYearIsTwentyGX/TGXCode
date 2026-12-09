'use strict';

// bridge/push.js: what a push says, where it may go, and how it fails.
//
// No bridge. A loopback HTTP server stands in for ntfy and for a UnifiedPush
// distributor, and the store is a file in a temp directory, so nothing here
// reaches ntfy.sh or the user's real push.json. The module reads no config at
// load; it is handed its file.
//
// The order of concern: what leaves the machine at each content level (minimal
// must carry no title), the RFC 8291 encryption against the RFC's own worked
// example, which callers may point the bridge where, and the quiet failure
// handling — backoff, Retry-After, a gone endpoint — that keeps a dead endpoint
// from costing anything.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const push = require('../bridge/push');
const { Push, encrypt, isPrivateAddress, guardedLookup, urlProblem } = push;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-test-'));
let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, ms, what) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (fn()) return; await sleep(10); }
    assert.fail(`timed out waiting for ${what}`);
}
const quiet = { log() {}, warn() {}, error() {} };

// RFC 8291 §5 / Appendix A.
const RFC = {
    plaintext: 'When I grow up, I want to be a watermelon',
    uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
    asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
    salt: 'DGv6ra1nlYgDCS1FRnbzlw',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    header: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
    body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

/** The user agent's half of RFC 8291, to read back what a push carried. */
function decrypt(buf, uaPrivate, auth) {
    const salt = buf.subarray(0, 16);
    const idlen = buf[20];
    const asPublic = buf.subarray(21, 21 + idlen);
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(uaPrivate, 'base64url'));
    const uaPublic = ecdh.getPublicKey();
    const secret = ecdh.computeSecret(asPublic);
    const hk = (s, ikm, info, n) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, info, n));
    const ikm = hk(Buffer.from(auth, 'base64url'), secret,
        Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32);
    const cek = hk(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
    const nonce = hk(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
    const rec = buf.subarray(21 + idlen);
    const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
    d.setAuthTag(rec.subarray(rec.length - 16));
    const plain = Buffer.concat([d.update(rec.subarray(0, rec.length - 16)), d.final()]);
    assert.strictEqual(plain[plain.length - 1], 2, 'the last-record delimiter');
    return plain.subarray(0, plain.length - 1);
}

// --- the stub: ntfy and a distributor in one -------------------------------
const got = [];
let answer = () => ({ status: 200 });
const stub = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
        got.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
        const a = answer(req);
        res.writeHead(a.status, a.headers || {});
        res.end();
    });
});

let clock = 1_000_000;
const settings = { ...push.DEFAULT_SETTINGS };
const test = new Set();
const delegated = new Set();
let dev = { isDev: false, onDev: false };
function make(name = 'p.json') {
    return new Push({
        file: path.join(dir, name),
        settings: () => settings,
        isTest: (id) => test.has(id),
        delegated: (id) => delegated.has(id),
        describe: (id) => ({ title: `Title of ${id}`, projectName: 'Proj' }),
        ...dev,
        now: () => clock,
        log: quiet,
    });
}

(async () => {
    await new Promise(r => stub.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${stub.address().port}`;

    // --- RFC 8291, against the RFC ------------------------------------------
    {
        const out = encrypt(Buffer.from(RFC.plaintext), { p256dh: RFC.uaPublic, auth: RFC.auth },
            { salt: Buffer.from(RFC.salt, 'base64url'), asPrivate: Buffer.from(RFC.asPrivate, 'base64url') });
        assert.strictEqual(out.subarray(0, 86).toString('base64url'), RFC.header, 'the 86-octet header');
        assert.strictEqual(out.toString('base64url'), RFC.body, 'the whole message, byte for byte');
        ok('RFC 8291 encryption reproduces the RFC’s worked example exactly');

        const fresh = encrypt(Buffer.from('hello'), { p256dh: RFC.uaPublic, auth: RFC.auth });
        assert.strictEqual(decrypt(fresh, RFC.uaPrivate, RFC.auth).toString(), 'hello');
        assert.notStrictEqual(fresh.subarray(0, 16).toString('hex'), RFC.salt, 'a fresh salt by default');
        ok('and a fresh message decrypts with the user agent’s key');
    }

    // --- what a push says --------------------------------------------------
    {
        const p = make('words.json');
        const n = { kind: 'ask', event: 'permission', sessionId: 'abcdef12-3456', requestId: 'r1',
            title: 'Fix the secret login bug', project: 'Payroll', summary: 'Bash: rm -rf build' };
        const min = p.message(n, 'minimal');
        assert.strictEqual(min.title, 'Approval waiting');
        assert.strictEqual(min.body, null);
        assert.strictEqual(min.session, undefined);
        const said = JSON.stringify(min);
        for (const word of ['secret login', 'Payroll', 'rm -rf']) assert.ok(!said.includes(word), `minimal leaks ${word}`);
        assert.deepStrictEqual(Object.keys(min).sort(),
            // notificationId is the History row's id, an opaque stamp: no content.
            ['at', 'body', 'event', 'holdUntil', 'kind', 'notificationId', 'requestId', 'sessionId', 'title', 'v']);
        const titles = p.message(n, 'titles');
        assert.deepStrictEqual(titles.session, { title: 'Fix the secret login bug', project: 'Payroll' });
        assert.ok(!JSON.stringify(titles).includes('rm -rf'), 'titles stops at the title');
        const full = p.message(n, 'full');
        assert.strictEqual(full.body, 'Fix the secret login bug · Payroll\nBash: rm -rf build');
        ok('minimal says the kind, the session id and a fixed headline, and nothing else');
        ok('titles adds the title and project; full adds the one-line summary');

        const nt = p.request({ type: 'ntfy', url: 'x', token: 'tk' }, min);
        assert.strictEqual(nt.headers.Title, 'Approval waiting');
        assert.strictEqual(nt.headers.Priority, '4');
        assert.strictEqual(nt.headers.Tags, 'tgxcode,ask');
        assert.strictEqual(nt.headers.Authorization, 'Bearer tk');
        assert.strictEqual(nt.body.toString(), 'Session abcdef12');
        assert.ok(!('Actions' in nt.headers), 'no action buttons, ever');
        const ntFull = p.request({ type: 'ntfy', url: 'x' }, full);
        assert.strictEqual(ntFull.body.toString(), full.body, 'a title goes in the body, not a header');
        ok('ntfy: headline and priority in headers, text in the body, no actions');

        const up = p.request({ type: 'unifiedpush', url: 'x' }, min);
        assert.strictEqual(up.headers['Content-Type'], 'application/json');
        assert.strictEqual(up.headers.Urgency, 'high');
        assert.deepStrictEqual(JSON.parse(up.body), min);
        const enc = p.request({ type: 'unifiedpush', url: 'x', keys: { p256dh: RFC.uaPublic, auth: RFC.auth } }, min);
        assert.strictEqual(enc.headers['Content-Encoding'], 'aes128gcm');
        assert.deepStrictEqual(JSON.parse(decrypt(enc.body, RFC.uaPrivate, RFC.auth)), min);
        ok('UnifiedPush: the message as JSON, encrypted to the app’s keys when it gave them');
    }

    // --- who may register what ---------------------------------------------
    {
        for (const u of ['http://ntfy.sh/x', 'https://localhost/x', 'https://127.0.0.1/x', 'https://10.0.0.5/x',
            'https://[::1]/x', 'https://printer.local/x', 'https://ntfy/x', 'https://a.internal/x']) {
            assert.ok(urlProblem(u, { remote: true }), `remote may not register ${u}`);
        }
        assert.strictEqual(urlProblem('https://ntfy.sh/topic', { remote: true }), null);
        assert.strictEqual(urlProblem('http://192.168.1.9:8080/topic', { remote: false }), null, 'a LAN ntfy, from the desk');
        assert.ok(urlProblem('https://u:p@ntfy.sh/x', { remote: false }), 'no credentials in the URL');
        assert.ok(urlProblem('ftp://x.y/z', { remote: false }));
        ok('a remote caller may register only https on a public host; the desk may name a LAN server');

        for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.0.1', '169.254.1.1', '100.100.1.1',
            '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
            assert.ok(isPrivateAddress(ip), `${ip} is inside`);
        }
        for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700::1111']) assert.ok(!isPrivateAddress(ip), `${ip} is out`);

        const rebind = guardedLookup((host, opts, cb) => (opts.all
            ? cb(null, [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }])
            : cb(null, '127.0.0.1', 4)));
        await new Promise((resolve) => rebind('push.example.com', {}, (err) => {
            assert.strictEqual(err && err.code, 'EPRIVATE'); resolve();
        }));
        await new Promise((resolve) => rebind('push.example.com', { all: true }, (err) => {
            assert.strictEqual(err && err.code, 'EPRIVATE', 'one private answer among several is enough'); resolve();
        }));
        const fine = guardedLookup((host, opts, cb) => cb(null, '93.184.216.34', 4));
        await new Promise((resolve) => fine('push.example.com', {}, (err, a) => {
            assert.ifError(err); assert.strictEqual(a, '93.184.216.34'); resolve();
        }));

        // End to end: a remote registration whose name now resolves inside never
        // gets a connection, so the stub hears nothing.
        const p = make('rebind.json');
        p.lookup = guardedLookup((host, opts, cb) => cb(null, '127.0.0.1', 4));
        const { endpoint } = p.add({ type: 'ntfy', url: `https://push.example.com:${stub.address().port}/t` },
            { remote: true });
        const before = got.length;
        const out = await p.deliver(p.endpoints()[0], p.message({ kind: 'test', event: 'test' }));
        assert.strictEqual(out.ok, false);
        assert.match(out.error, /private address/);
        assert.strictEqual(got.length, before, 'nothing reached the loopback server');
        assert.strictEqual(p.list({ remote: false })[0].addedBy, 'remote');
        p.remove(endpoint.id);
        ok('a remotely registered endpoint is never connected to a private address (rebinding)');
    }

    // --- the store -----------------------------------------------------------
    {
        const p = make('store.json');
        assert.throws(() => p.add({ type: 'apns', url: `${base}/t` }), /type must be/);
        assert.throws(() => p.add({ type: 'ntfy', url: `${base}/t`, keys: { p256dh: RFC.uaPublic, auth: RFC.auth } }),
            /keys are for a unifiedpush/);
        assert.throws(() => p.add({ type: 'unifiedpush', url: `${base}/u`, keys: { p256dh: 'AAAA', auth: RFC.auth } }),
            /p256dh/);
        assert.throws(() => p.add({ type: 'ntfy', url: `${base}/t`, token: 'a\nb' }), /single-line/);
        const a = p.add({ type: 'unifiedpush', url: `${base}/up/1`, instance: 'phone-1', label: 'Pixel',
            keys: { p256dh: RFC.uaPublic, auth: RFC.auth } });
        assert.strictEqual(a.replaced, false);
        const b = p.add({ type: 'unifiedpush', url: `${base}/up/2`, instance: 'phone-1', label: 'Pixel' });
        assert.strictEqual(b.replaced, true, 'the same instance replaces');
        assert.strictEqual(b.endpoint.id, a.endpoint.id, 'and keeps its id');
        assert.strictEqual(p.endpoints().length, 1);
        assert.strictEqual(p.endpoints()[0].url, `${base}/up/2`);
        assert.strictEqual((fs.statSync(path.join(dir, 'store.json')).mode & 0o777), 0o600, 'readable only by you');

        p.add({ type: 'ntfy', url: `${base}/secret-topic-name`, token: 'tok' });
        const remote = p.list({ remote: true });
        const local = p.list({ remote: false });
        assert.ok(!JSON.stringify(remote).includes('secret-topic'), 'a remote list masks the topic');
        assert.ok(remote[1].url.endsWith('name') && remote[1].url.includes('…'));
        assert.strictEqual(local[1].url, `${base}/secret-topic-name`, 'the desk sees it whole');
        assert.ok(!JSON.stringify(local).includes('tok"'), 'the token never leaves');
        assert.strictEqual(local[1].hasToken, true);

        for (let i = 0; i < push.MAX_ENDPOINTS - 2; i++) p.add({ type: 'ntfy', url: `${base}/t${i}` });
        assert.throws(() => p.add({ type: 'ntfy', url: `${base}/one-more` }), (e) => e.status === 409);
        // Another bridge sharing the file sees the change on its next read.
        const other = make('store.json');
        assert.strictEqual(other.endpoints().length, push.MAX_ENDPOINTS);
        assert.ok(p.remove(a.endpoint.id));
        assert.strictEqual(other.endpoints().length, push.MAX_ENDPOINTS - 1, 're-read on mtime');
        assert.strictEqual(p.remove('nope'), false);
        ok('endpoints: validated, replaced by instance, capped, 0600, masked remotely, shared by file');
    }

    // --- sending: gates, dedupe, rate -------------------------------------------
    {
        const p = make('send.json');
        p.add({ type: 'ntfy', url: `${base}/send` });
        got.length = 0;
        assert.strictEqual(p.fromRow({ id: 'x1', type: 'permission', loud: true, sessionId: 's1',
            requestId: 'req-1', title: 'T' }, { holdUntil: 123 }), true);
        await until(() => got.length === 1, 2000, 'the push');
        assert.strictEqual(got[0].url, '/send');
        assert.strictEqual(got[0].headers.title, 'Approval waiting');
        assert.strictEqual(p.fromRow({ id: 'x2', type: 'permission', loud: true, sessionId: 's1', requestId: 'req-1' }),
            false, 'one push per ask');
        assert.strictEqual(p.fromRow({ id: 'x3', type: 'finished', loud: false, sessionId: 's1' }), false,
            'a quiet row is not pushed');
        assert.strictEqual(p.fromRow({ id: 'x4', type: 'peer-message', loud: true, sessionId: 's1' }), false);
        assert.strictEqual(p.fromRow({ id: 'x5', type: 'stalled', loud: true, sessionId: 's1' }), true,
            'a stall is pushed as a failure');
        settings.failed = false;
        assert.strictEqual(p.fromRow({ id: 'x6', type: 'failed', loud: true, sessionId: 's1' }), false, 'kind switched off');
        settings.failed = true;
        assert.strictEqual(p.notify({ kind: 'pr', event: 'pr-wake', sessionId: 's1', key: 'pr:1' }), true,
            'a PR wake is "other"');
        assert.strictEqual(p.message({ kind: 'pr', event: 'pr-wake', sessionId: 's1', summary: 'a/b#7: checks failed' },
            'minimal').title, 'A PR needs attention');
        assert.strictEqual(p.message({ kind: 'pr', event: 'pr-wake', sessionId: 's1', summary: 'a/b#7: checks failed' },
            'minimal').body, null, 'and minimal does not name the PR');
        settings.other = false;
        assert.strictEqual(p.notify({ kind: 'pr', sessionId: 's1', key: 'pr:2' }), false);
        assert.strictEqual(p.fromRow({ id: 'x7', type: 'autopilot-stopped', loud: true, sessionId: 's1' }), false,
            'autopilot giving up is "other" too');
        settings.other = true;
        assert.strictEqual(p.fromRow({ id: 'x8', type: 'autopilot-stopped', loud: true, sessionId: 's1' }), true);
        settings.other = false;
        settings.other = true;
        delegated.add('w1');
        assert.strictEqual(p.notify({ kind: 'ask', sessionId: 'w1', key: 'ask:w' }), false, 'a worker’s ask is its orchestrator’s');
        test.add('t1');
        assert.strictEqual(p.notify({ kind: 'ask', sessionId: 't1', key: 'ask:t' }), false, 'a test session is quiet');
        await until(() => got.length === 4, 2000, 'the pushes');
        ok('only loud rows of enabled kinds, once per ask, never a worker’s ask or a test session');

        got.length = 0;
        let sent = 0;
        for (let i = 0; i < 30; i++) if (p.notify({ kind: 'finished', sessionId: 's1', key: `burst${i}` })) sent++;
        assert.strictEqual(sent, push.PER_MINUTE - 4, 'capped a minute, counting the four sent above');
        clock += 61_000;
        assert.strictEqual(p.notify({ kind: 'finished', sessionId: 's1', key: 'after' }), true, 'and free a minute on');
        await until(() => got.length === sent + 1, 3000, 'the burst');
        ok(`at most ${push.PER_MINUTE} pushes a minute per endpoint`);
    }

    // --- the dev bridge rule, and the hold ----------------------------------
    {
        dev = { isDev: true, onDev: false };
        let p = make('dev.json');
        p.add({ type: 'ntfy', url: `${base}/dev` });
        assert.strictEqual(p.pushesFor('real'), false);
        assert.strictEqual(p.pushesFor('t1'), false, 'not even a test session, without the flag');
        assert.strictEqual(p.holdMs('t1'), 0, 'and so nothing is held for one');
        dev = { isDev: true, onDev: true };
        p = make('dev.json');
        assert.strictEqual(p.pushesFor('real'), false, 'a dev bridge never pushes the user’s own sessions');
        assert.strictEqual(p.pushesFor('t1'), true);
        assert.strictEqual(p.holdMs('t1'), 10 * 60_000);
        dev = { isDev: false, onDev: false };
        ok('a dev bridge pushes only test sessions, and only with TGXCODE_PUSH_ON_DEV=1');

        const empty = make('none.json');
        assert.strictEqual(empty.holdMs('s1'), 0, 'no endpoint: no hold, which is today');
        settings.holdWhen = 'always';
        assert.strictEqual(empty.holdMs('s1'), 10 * 60_000, '"always" holds without one');
        settings.holdWhen = 'never';
        p = make('send.json');
        assert.strictEqual(p.holdMs('s1'), 0, '"never" denies at once even with one');
        settings.holdWhen = 'endpoint';
        settings.holdMinutes = 3;
        assert.strictEqual(p.holdMs('s1'), 3 * 60_000);
        assert.strictEqual(p.holdMs('t1'), 0, 'not for a session it would not push about');
        settings.asks = false;
        assert.strictEqual(p.holdMs('s1'), 0, 'nor when asks are not pushed');
        settings.asks = true;
        settings.holdMinutes = 10;
        ok('holdMs: only while a push could bring somebody, unless the setting says otherwise');
    }

    // --- failing quietly ---------------------------------------------------
    {
        const p = make('fail.json');
        const { endpoint } = p.add({ type: 'ntfy', url: `${base}/fail` });
        got.length = 0;
        answer = () => ({ status: 500 });
        p.notify({ kind: 'finished', sessionId: 's1', key: 'f1' });
        await until(() => p.publicHealth(endpoint.id).failures === 1, 2000, 'the failure');
        let h = p.publicHealth(endpoint.id);
        assert.strictEqual(h.lastError, 'HTTP 500');
        assert.strictEqual(h.retryAt, clock + 30_000);
        assert.strictEqual(p.notify({ kind: 'finished', sessionId: 's1', key: 'f2' }), false, 'dropped while backing off');
        assert.strictEqual(got.length, 1);
        clock += 30_001;
        p.notify({ kind: 'finished', sessionId: 's1', key: 'f3' });
        await until(() => p.publicHealth(endpoint.id).failures === 2, 2000, 'the second failure');
        assert.strictEqual(p.publicHealth(endpoint.id).retryAt, clock + 60_000, 'doubling');

        clock += 60_001;
        answer = () => ({ status: 429, headers: { 'Retry-After': '120' } });
        p.notify({ kind: 'finished', sessionId: 's1', key: 'f4' });
        await until(() => p.publicHealth(endpoint.id).failures === 3, 2000, 'the 429');
        assert.strictEqual(p.publicHealth(endpoint.id).retryAt, clock + 120_000, 'Retry-After wins');

        clock += 120_001;
        answer = () => ({ status: 200 });
        p.notify({ kind: 'finished', sessionId: 's1', key: 'f5' });
        await until(() => p.publicHealth(endpoint.id).failures === 0, 2000, 'the recovery');
        h = p.publicHealth(endpoint.id);
        assert.strictEqual(h.lastError, null);
        assert.strictEqual(h.retryAt, null);
        assert.strictEqual(h.lastOkAt, clock);
        ok('a failing endpoint backs off (30 s doubling, or Retry-After) and drops what arrives meanwhile');

        // A port that was just listening and is not now: refused, not filtered.
        const gone = http.createServer();
        await new Promise(r => gone.listen(0, '127.0.0.1', r));
        const closedPort = gone.address().port;
        await new Promise(r => gone.close(r));
        const dead = p.add({ type: 'ntfy', url: `http://127.0.0.1:${closedPort}/closed` }).endpoint;
        const out = await p.deliver(p.endpoints().find(e => e.id === dead.id), p.message({ kind: 'test' }));
        assert.strictEqual(out.ok, false);
        assert.strictEqual(out.error, 'ECONNREFUSED');
        ok('a refused connection is a failure like any other, not a throw');

        const up = p.add({ type: 'unifiedpush', url: `${base}/gone` }).endpoint;
        answer = (req) => ({ status: req.url === '/gone' ? 410 : 200 });
        p.notify({ kind: 'finished', sessionId: 's1', key: 'g1' });
        await until(() => p.publicHealth(up.id).gone, 2000, 'gone');
        assert.strictEqual(p.publicHealth(up.id).retryAt, null);
        const n = got.length;
        p.notify({ kind: 'finished', sessionId: 's1', key: 'g2' });
        await sleep(100);
        assert.ok(!got.slice(n).some(r => r.url === '/gone'), 'never sent to again');

        answer = () => ({ status: 200 });
        const t = await p.test(up.id);
        assert.strictEqual(t.ok, true, 'a test tries a gone endpoint anyway');
        assert.strictEqual(p.publicHealth(up.id).gone, false);
        const again = await p.test(up.id);
        assert.strictEqual(again.limited, true, 'one test every five seconds');
        assert.strictEqual(await p.test('nope'), null);
        assert.strictEqual(got[got.length - 1].url, '/gone');
        assert.match(got[got.length - 1].body.toString(), /TGXCode test notification/);
        ok('a UnifiedPush 410 marks the endpoint gone; Test reaches it anyway and clears that');
    }
})().then(() => done(0)).catch((err) => { console.error(err && err.stack || err); done(1); });

function done(code) {
    stub.close();
    fs.rmSync(dir, { recursive: true, force: true });
    if (!code) console.log(`\n${pass} push checks passed`);
    process.exit(code);
}
