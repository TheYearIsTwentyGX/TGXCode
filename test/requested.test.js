'use strict';

// Requested notifications — bridge/requested.js, and what bridge/push.js does
// with one. No bridge.
//
// What is pinned: a requested row is loud at `always` whatever the categories,
// a muted project or worker routing say, because it never asks them; it is pushed
// with every other kind switched off, and `push.requested: false` is the one push
// switch that stops it; ntfy gets priority 5; an encrypted UnifiedPush endpoint
// gets the text while a minimal ntfy topic does not; the same call twice is a
// duplicate and a loop runs into the per-session and bridge-wide limits; a
// turn-end one survives a restart, fires once however many bridges share the
// file, carries the error when the turn failed, and is cancelled by a `now`.
//
// XDG_DATA_HOME is set before any require that reads bridge/config.js.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-requested-'));
process.env.XDG_DATA_HOME = home;
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));

const requestedMod = require('../bridge/requested');
const { createRules } = require('../bridge/notify-rules');
const { NotificationLog, LOG_FILE } = require('../bridge/notifications');
const push = require('../bridge/push');

assert.ok(LOG_FILE.startsWith(home), `refusing to run: LOG_FILE is outside ${home}`);
assert.ok(requestedMod.ARMED_FILE.startsWith(home), 'refusing to run: ARMED_FILE is outside the temp home');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const quiet = { log() {}, warn() {}, error() {} };

async function until(fn, ms, what) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (fn()) return; await sleep(10); }
    assert.fail(`timed out waiting for ${what}`);
}

/** Throws with a status; returns it. */
function refusedWith(fn) {
    try { fn(); } catch (err) { return err; }
    assert.fail('expected a refusal');
}

// The user agent's half of RFC 8291, to read what an encrypted push carried.
function decrypt(buf, uaPrivate, auth) {
    const salt = buf.subarray(0, 16);
    const idlen = buf[20];
    const asPublic = buf.subarray(21, 21 + idlen);
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(uaPrivate);
    const uaPublic = ecdh.getPublicKey();
    const secret = ecdh.computeSecret(asPublic);
    const hk = (s, ikm, info, n) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, info, n));
    const ikm = hk(auth, secret, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32);
    const cek = hk(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
    const nonce = hk(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
    const rec = buf.subarray(21 + idlen);
    const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
    d.setAuthTag(rec.subarray(rec.length - 16));
    const plain = Buffer.concat([d.update(rec.subarray(0, rec.length - 16)), d.final()]);
    return plain.subarray(0, plain.length - 1);
}

// --- a stub that is ntfy and a distributor at once --------------------------
const got = [];
const stub = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
        got.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
        res.writeHead(200);
        res.end();
    });
});

(async () => {
    await new Promise(r => stub.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${stub.address().port}`;

    let clock = 10_000_000;
    const now = () => clock;
    const log = new NotificationLog({ describe: (id) => ({ title: `Session ${id}`, projectName: 'Alpha' }) });
    const sent = [];
    let pushCount = 1;
    let windows = 2;
    const sessions = new Set(['s1', 's2', 's3', 'muted', 'w1']);
    const file = path.join(home, 'armed.json');
    const make = () => requestedMod.createRequested({
        notifications: log,
        filed: (row) => { sent.push(row); return pushCount; },
        windows: () => windows,
        exists: (id) => sessions.has(id),
        file, now, log: quiet,
    });
    const req = make();

    // --- validation -----------------------------------------------------------
    {
        assert.strictEqual(refusedWith(() => req.request({})).status, 400);
        assert.strictEqual(refusedWith(() => req.request({ sessionId: 's1', title: 'x' })).status, 400, 'no message');
        assert.strictEqual(refusedWith(() => req.request({ sessionId: 's1', message: 'x' })).status, 400, 'no title');
        assert.strictEqual(refusedWith(() => req.request({ sessionId: 's1', title: 'x'.repeat(81), message: 'm' })).status, 400);
        assert.strictEqual(refusedWith(() => req.request({ sessionId: 's1', title: 't', message: 'm'.repeat(201) })).status, 400);
        assert.strictEqual(refusedWith(() => req.request({ sessionId: 's1', title: 't', message: 'm', when: 'later' })).status, 400);
        assert.strictEqual(refusedWith(() => req.request({ sessionId: 'nope', title: 't', message: 'm' })).status, 404);
        assert.strictEqual(sent.length, 0, 'nothing was filed for a refused call');
        ok('a missing or long title or message, a bad when, and an unknown session are refused');
    }

    // --- a send, and where it went ---------------------------------------------
    {
        const out = req.request({ sessionId: 's1', title: ' Training  finished ', message: 'run-42 done, loss 0.23' });
        assert.deepStrictEqual(out.delivered, { push: 1, windows: 2 });
        const row = sent.pop();
        assert.strictEqual(out.id, row.id);
        assert.strictEqual(row.type, 'requested');
        assert.strictEqual(row.title, 'Training finished', 'whitespace is collapsed');
        assert.strictEqual(row.summary, 'run-42 done, loss 0.23');
        assert.strictEqual(row.loud, true);
        assert.strictEqual(row.notify, 'always');
        assert.strictEqual(row.project, 'Alpha');
        ok('a send files a loud `requested` row at `always` and says how many endpoints and windows took it');
    }

    // --- duplicates and the limits ----------------------------------------------
    {
        const dup = refusedWith(() => req.request({ sessionId: 's1', title: 'Training finished', message: 'run-42 done, loss 0.23' }));
        assert.strictEqual(dup.status, 409);
        assert.strictEqual(dup.body.duplicate, true);
        // Two more for s1 fill its three.
        req.request({ sessionId: 's1', title: 'a', message: 'one' });
        req.request({ sessionId: 's1', title: 'a', message: 'two' });
        const lim = refusedWith(() => req.request({ sessionId: 's1', title: 'a', message: 'three' }));
        assert.strictEqual(lim.status, 429);
        assert.ok(lim.body.retryAfterMs > 0 && lim.body.retryAfterMs <= requestedMod.WINDOW_MS);
        // Another session is not held up by s1's loop.
        req.request({ sessionId: 's2', title: 'b', message: 'one' });
        // The window passes.
        clock += requestedMod.WINDOW_MS + 1;
        req.request({ sessionId: 's1', title: 'a', message: 'three' });
        // Fifteen minutes: the duplicate rule outlasts the rate window.
        assert.strictEqual(refusedWith(() => req.request({ sessionId: 's1', title: 'a', message: 'one' })).status, 409);
        clock += requestedMod.DUP_MS;
        req.request({ sessionId: 's1', title: 'a', message: 'one' });
        ok('the same call twice is a 409; a fourth in ten minutes is a 429 with a wait; both lapse');
    }
    {
        clock += requestedMod.WINDOW_MS + 1;
        const fresh = make();
        let n = 0;
        let refused = null;
        for (let i = 0; i < 20 && !refused; i++) {
            try { fresh.request({ sessionId: ['s1', 's2', 's3', 'muted', 'w1'][i % 5], title: 't', message: `m${i}` }); n++; }
            catch (err) { refused = err; }
        }
        assert.strictEqual(n, requestedMod.ALL_MAX, 'twelve across the bridge');
        assert.strictEqual(refused.status, 429);
        assert.match(refused.body.error, /across TGXCode/);
        ok(`at most ${requestedMod.ALL_MAX} in ten minutes across the bridge, whichever sessions send them`);
    }

    // --- turn end -----------------------------------------------------------------
    {
        clock += requestedMod.WINDOW_MS + 1;
        sent.length = 0;
        const a = req.request({ sessionId: 's3', title: 'Build done', message: 'first', when: 'turn-end' });
        assert.strictEqual(a.armed.title, 'Build done');
        assert.strictEqual(a.replaced, false);
        assert.strictEqual(sent.length, 0, 'arming sends nothing');
        const b = req.request({ sessionId: 's3', title: 'Build done', message: 'second', when: 'turn-end' });
        assert.strictEqual(b.replaced, true, 'one per session; the second replaces the first');
        assert.strictEqual(req.armed('s3').message, 'second');
        assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).armed.s3, 'kept on disk');

        // Another session's turn ending is not this one's.
        assert.strictEqual(req.onTurnComplete({ sessionId: 's1' }), null);

        // A restart: a new instance reads the file. Two bridges sharing it fire once.
        const after = make();
        const other = make();
        const fired = after.onTurnComplete({ sessionId: 's3', isError: false });
        assert.ok(fired && fired.row.summary === 'second');
        assert.strictEqual(other.onTurnComplete({ sessionId: 's3' }), null, 'the other bridge finds it gone');
        assert.strictEqual(after.onTurnComplete({ sessionId: 's3' }), null, 'and the next turn says nothing');
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0].type, 'requested');
        ok('turn-end arms one per session on disk, survives a restart, and fires once across bridges');
    }
    {
        sent.length = 0;
        req.request({ sessionId: 's2', title: 'Tests', message: 'the suite finished', when: 'turn-end' });
        const fired = req.onTurnComplete({ sessionId: 's2', isError: true });
        assert.strictEqual(fired.row.summary, `the suite finished${requestedMod.ERROR_SUFFIX}`);
        ok('a turn that failed still fires it, saying so');
    }
    {
        clock += requestedMod.WINDOW_MS + 1;
        req.request({ sessionId: 's2', title: 'Deploy', message: 'armed', when: 'turn-end' });
        const out = req.request({ sessionId: 's2', title: 'Deploy', message: 'done early' });
        assert.strictEqual(out.disarmed, true, 'a now call cancels the armed one');
        assert.strictEqual(req.armed('s2'), null);
        req.request({ sessionId: 's2', title: 'Deploy', message: 'armed again', when: 'turn-end' });
        assert.strictEqual(req.disarm('s2'), true);
        assert.strictEqual(req.disarm('s2'), false, 'nothing left to cancel');
        assert.strictEqual(req.onTurnComplete({ sessionId: 's2' }), null);
        ok('a now call and DELETE both cancel a pending turn-end one');
    }

    // --- the categories do not apply ----------------------------------------------
    {
        // Every category off, a muted project, workers routed to their orchestrator.
        const rules = createRules({
            settings: () => ({ turnFinished: 'never', failures: false, permissions: false, questions: false,
                workerTurns: 'orchestrator', mutedProjects: ['Alpha'] }),
            isWorker: (id) => id === 'w1',
            projectOf: () => 'Alpha',
        });
        assert.strictEqual(rules.verdict({ event: 'turn', sessionId: 'muted' }).level, 'never', 'everything else is silent');
        clock += requestedMod.WINDOW_MS + 1;
        sent.length = 0;
        req.request({ sessionId: 'muted', title: 'Asked for', message: 'from a muted project' });
        req.request({ sessionId: 'w1', title: 'Asked for', message: 'from a routed worker' });
        assert.ok(sent.every(r => r.loud && r.notify === 'always' && r.type === 'requested'));
        assert.strictEqual(sent.length, 2);
        ok('with every category off, the project muted and worker turns routed, a requested row is still loud');
    }

    // --- push ------------------------------------------------------------------------
    {
        const ua = crypto.createECDH('prime256v1');
        ua.generateKeys();
        const auth = crypto.randomBytes(16);
        // Every other kind off.
        const settings = { ...push.DEFAULT_SETTINGS, asks: false, failed: false, finished: false,
            decisions: false, other: false, content: 'minimal' };
        const p = new push.Push({
            file: path.join(home, 'push.json'),
            settings: () => settings,
            describe: (id) => ({ title: `Session ${id}`, projectName: 'Alpha' }),
            isTest: (id) => id === 'probe',
            log: quiet,
        });
        p.add({ type: 'ntfy', url: `${base}/topic`, label: 'ntfy' });
        p.add({ type: 'unifiedpush', url: `${base}/up`, label: 'phone',
            keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } });

        const row = log.record({ type: 'requested', sessionId: 's1', title: 'Training finished',
            summary: 'run-42 done, loss 0.23', loud: true, notify: 'always' });
        assert.strictEqual(p.fromRow(row, { count: true }), 2, 'both endpoints, with every other kind off');
        await until(() => got.length === 2, 3000, 'two pushes');
        const ntfy = got.find(g => g.url === '/topic');
        const up = got.find(g => g.url === '/up');
        assert.strictEqual(ntfy.headers.priority, '5');
        assert.strictEqual(ntfy.headers.title, 'Requested notification');
        assert.strictEqual(ntfy.headers.tags, 'tgxcode,requested,bell');
        assert.strictEqual(ntfy.body.toString(), 'Session s1', 'minimal: no text on a topic anyone may read');
        assert.strictEqual(up.headers.urgency, 'high');
        const msg = JSON.parse(decrypt(up.body, ua.getPrivateKey(), auth).toString());
        assert.strictEqual(msg.kind, 'requested');
        assert.strictEqual(msg.event, 'requested');
        assert.strictEqual(msg.notificationId, row.id);
        assert.deepStrictEqual(msg.requested, { title: 'Training finished', message: 'run-42 done, loss 0.23' });
        assert.deepStrictEqual(msg.session, { title: 'Session s1', project: 'Alpha' });
        assert.match(msg.body, /^Training finished\nrun-42 done, loss 0\.23\nSession s1 · Alpha$/);
        ok('pushed with every other kind off: ntfy at priority 5 and minimal, the encrypted phone gets the text');

        // `titles` on ntfy: the agent's title, not its message.
        got.length = 0;
        settings.content = 'titles';
        const row2 = log.record({ type: 'requested', sessionId: 's1', title: 'Second', summary: 'secret detail',
            loud: true, notify: 'always' });
        p.fromRow(row2);
        await until(() => got.length === 2, 3000, 'two more pushes');
        const t = got.find(g => g.url === '/topic').body.toString();
        assert.ok(t.includes('Second') && !t.includes('secret detail'), t);
        ok('at titles an ntfy topic gets the agent\'s title and not its message');

        // Its own switch is the one that stops it.
        got.length = 0;
        settings.requested = false;
        const row3 = log.record({ type: 'requested', sessionId: 's1', title: 'Off', summary: 'x', loud: true });
        assert.strictEqual(p.fromRow(row3, { count: true }), 0);
        settings.requested = true;
        // A test session on the everyday bridge is quiet, as every push is.
        const row4 = log.record({ type: 'requested', sessionId: 'probe', title: 'Probe', summary: 'x', loud: true });
        assert.strictEqual(p.fromRow(row4, { count: true }), 0);
        await sleep(50);
        assert.strictEqual(got.length, 0);
        ok('push.requested: false sends nothing, and a test session is not pushed');

        // An ordinary row still says nothing more than it did.
        assert.strictEqual(p.message({ kind: 'finished', sessionId: 's1' }, 'minimal').requested, undefined);
    }

    stub.close();
    console.log(`\n${pass} groups passed`);
})().catch((err) => { console.error(err); process.exit(1); });
