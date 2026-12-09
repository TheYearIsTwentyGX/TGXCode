'use strict';

// notify_user (bridge/mcp.js), spoken to over stdio as `claude` would, against a
// stub bridge that records what it was asked; then the route it calls
// (bridge/routes/notifications.js) driven directly, over a real
// bridge/requested.js. No bridge, no `claude`.
//
// What is pinned: the tool says it is for when the user explicitly asked and
// how to wait for a long job; it puts `{sessionId, title, message, when}` on
// `POST /api/notify/requested` with this session's id unless told another; and
// what the model reads back is the truth about delivery — where it went, that it
// went nowhere, that it was a duplicate or rate-limited and must not be retried.
//
// **Its own XDG_DATA_HOME**, set before any require that reads bridge/config.js,
// so the token is a throwaway one and the armed file is in a temp directory.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Readable } = require('stream');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-notify-user-'));
fs.mkdirSync(path.join(home, 'tgxcode'), { recursive: true });
fs.writeFileSync(path.join(home, 'tgxcode', 'token'), 'test-token\n');
process.env.XDG_DATA_HOME = home;
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));

const requestedMod = require('../bridge/requested');
const { NotificationLog } = require('../bridge/notifications');
const route = require('../bridge/routes/notifications');

assert.ok(requestedMod.ARMED_FILE.startsWith(home), 'refusing to run: ARMED_FILE is outside the temp home');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

// --- the stub bridge ------------------------------------------------------------
let answer = { status: 200, body: {} };
const seen = [];
const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null });
        res.writeHead(answer.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(answer.body));
    });
});

function startMcp(port) {
    const child = spawn(process.execPath, [
        path.join(__dirname, '..', 'bridge', 'mcp.js'), '--port', String(port), '--session', 'me',
    ], { env: { ...process.env, XDG_DATA_HOME: home }, stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '';
    const waiting = new Map();
    child.stdout.on('data', (c) => {
        buf += c;
        let i;
        while ((i = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            if (!line.trim()) continue;
            const msg = JSON.parse(line);
            const w = waiting.get(msg.id);
            if (w) { waiting.delete(msg.id); w(msg); }
        }
    });
    let next = 1;
    const rpc = (method, params) => new Promise((resolve) => {
        const id = next++;
        waiting.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    const call = async (name, args) => {
        seen.length = 0;
        const r = await rpc('tools/call', { name, arguments: args });
        return { text: r.result.content[0].text, isError: !!r.result.isError };
    };
    return { child, rpc, call };
}

// --- the route, over a real requested.js --------------------------------------------
const LOCAL = { remote: false, peer: 'test', host: null };
const PHONE = { remote: true, peer: 'phone', host: null };

async function hit(method, pathname, body = null, who = LOCAL) {
    const req = Readable.from(body == null ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    let status = 0;
    let payload = '';
    const res = { writeHead(s) { status = s; }, setHeader() {}, end(b) { payload = b ? b.toString() : ''; } };
    const url = new URL(`http://127.0.0.1${pathname}`);
    await route.handle(req, res, url, url.pathname, url.pathname.split('/').filter(Boolean), who);
    return { status, body: payload ? JSON.parse(payload) : null };
}

(async () => {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const mcp = startMcp(server.address().port);
    try {
        // --- the description ---------------------------------------------------------
        {
            const list = await mcp.rpc('tools/list', {});
            const t = list.result.tools.find(x => x.name === 'notify_user');
            assert.ok(t, 'listed');
            assert.match(t.description, /ONLY when the\s+user explicitly asked/);
            assert.match(t.description, /wake_me_up/, 'the waiting pattern names wake_me_up');
            assert.match(t.description, /turn_end/);
            assert.match(t.description, /do not retry/);
            assert.deepStrictEqual(t.inputSchema.required, ['title', 'message']);
            assert.deepStrictEqual(t.inputSchema.properties.when.enum, ['now', 'turn_end']);
            ok('notify_user is listed, says it is only for an explicit ask, and how to wait for a long job');
        }

        // --- the wire ------------------------------------------------------------------
        {
            answer = { status: 200, body: { ok: true, id: 'n1', delivered: { push: 1, windows: 2 } } };
            let r = await mcp.call('notify_user', { title: 'Done', message: 'run-42 finished' });
            assert.strictEqual(r.isError, false);
            assert.strictEqual(seen.length, 1);
            assert.strictEqual(seen[0].method, 'POST');
            assert.strictEqual(seen[0].url, '/api/notify/requested');
            assert.strictEqual(seen[0].headers.authorization, 'Bearer test-token');
            assert.strictEqual(seen[0].headers['x-tgxcode-client'], '1');
            assert.deepStrictEqual(seen[0].body, { sessionId: 'me', title: 'Done', message: 'run-42 finished', when: 'now' });
            assert.match(r.text, /Sent to 1 phone push endpoint and 2 open TGXCode windows/);

            answer = { status: 200, body: { ok: true, armed: { title: 'Done', message: 'm', armedAt: 1 },
                replaced: false, delivered: { windows: 0 } } };
            r = await mcp.call('notify_user', { title: 'Done', message: 'm', when: 'turn_end', session_id: 'worker-1' });
            assert.deepStrictEqual(seen[0].body, { sessionId: 'worker-1', title: 'Done', message: 'm', when: 'turn-end' });
            assert.match(r.text, /^Armed: "Done" will be sent when/);
            assert.match(r.text, /No TGXCode window currently shows requested notifications/);

            r = await mcp.call('notify_user', { title: 'x', message: 'y', when: 'tomorrow' });
            assert.strictEqual(r.isError, true);
            assert.strictEqual(seen.length, 0, 'a bad when never reaches the bridge');
            ok('it posts {sessionId, title, message, when} for this session or one named, and turn_end becomes turn-end');
        }

        // --- the truth about delivery ------------------------------------------------
        {
            answer = { status: 200, body: { ok: true, id: 'n2', delivered: { push: 0, windows: 0 } } };
            let r = await mcp.call('notify_user', { title: 'Done', message: 'm' });
            assert.match(r.text, /reached nothing else/);
            assert.match(r.text, /could not be delivered/);

            answer = { status: 409, body: { error: 'the same notification was already sent', duplicate: true } };
            r = await mcp.call('notify_user', { title: 'Done', message: 'm' });
            assert.strictEqual(r.isError, true);
            assert.match(r.text, /do not retry/);

            answer = { status: 429, body: { error: 'at most 3 requested notifications per session', retryAfterMs: 240_000 } };
            r = await mcp.call('notify_user', { title: 'Done', message: 'm' });
            assert.strictEqual(r.isError, true);
            assert.match(r.text, /Not sent\. The next one is allowed in about 4 min/);
            ok('it says when nothing took it, and a duplicate or a rate limit is an error not to retry');
        }
    } finally {
        mcp.child.kill();
        server.close();
    }

    // --- the route --------------------------------------------------------------------
    {
        const sessions = new Set(['s1']);
        const log = new NotificationLog({ describe: () => ({ title: 'S1' }) });
        const filedRows = [];
        const requested = requestedMod.createRequested({
            notifications: log, filed: (row) => { filedRows.push(row); return 0; },
            windows: () => 1, exists: (id) => sessions.has(id),
        });
        route.init({ notifications: log, reads: null, attentionPayload: () => ({}), index: null, requested });

        assert.strictEqual((await hit('POST', '/api/notify/requested', {})).status, 400);
        assert.strictEqual((await hit('POST', '/api/notify/requested',
            { sessionId: 'gone', title: 't', message: 'm' })).status, 404);

        let r = await hit('POST', '/api/notify/requested', { sessionId: 's1', title: 'Done', message: 'm' }, PHONE);
        assert.strictEqual(r.status, 200, 'a remote caller may send one');
        assert.deepStrictEqual(r.body.delivered, { push: 0, windows: 1 });
        assert.strictEqual(filedRows[0].type, 'requested');
        assert.strictEqual(log.list({ scope: 'notable', type: 'requested' })[0].id, r.body.id, 'in History');

        r = await hit('POST', '/api/notify/requested', { sessionId: 's1', title: 'Done', message: 'm' });
        assert.strictEqual(r.status, 409);
        assert.strictEqual(r.body.duplicate, true);

        r = await hit('POST', '/api/notify/requested', { sessionId: 's1', title: 'Done', message: 'when', when: 'turn-end' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.armed.message, 'when');
        r = await hit('GET', '/api/notify/requested?sessionId=s1');
        assert.strictEqual(r.body.armed.message, 'when');
        assert.strictEqual((await hit('DELETE', '/api/notify/requested')).status, 400);
        r = await hit('DELETE', '/api/notify/requested?sessionId=s1', null, PHONE);
        assert.deepStrictEqual(r.body, { ok: true, cancelled: true });
        r = await hit('GET', '/api/notify/requested?sessionId=s1');
        assert.strictEqual(r.body.armed, null);

        // A duplicate is not counted; the send, the arm and this one are three.
        r = await hit('POST', '/api/notify/requested', { sessionId: 's1', title: 'Done', message: 'third' });
        assert.strictEqual(r.status, 200);
        r = await hit('POST', '/api/notify/requested', { sessionId: 's1', title: 'Done', message: 'fourth' });
        assert.strictEqual(r.status, 429, 'the fourth call in ten minutes');
        assert.ok(r.body.retryAfterMs > 0);
        assert.strictEqual((await hit('PUT', '/api/notify/requested')).status, 405);
        ok('the route: 400, 404, a History row, 409 for the same again, arm, 429, DELETE, open to a phone');
    }

    console.log(`\n${pass} groups passed`);
})().catch((err) => { console.error(err); process.exit(1); });
