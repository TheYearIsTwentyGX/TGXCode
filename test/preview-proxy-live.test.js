'use strict';

// The phone preview proxy end to end: a real bridge, a real project command
// declared `web: true` serving HTTP and a WebSocket echo, and requests that
// arrive the way the Cloudflare tunnel delivers them — on loopback, with
// x-forwarded-* set and `Host: <port>.<domain>`.
//
//   node test/preview-proxy-live.test.js
//
// **It starts its own bridge, isolated**: its own XDG_DATA_HOME (and so its own
// token), cache, prefs and allowed roots, so turning the switch off here writes
// nobody's settings. The domain comes from TGXCODE_ORIGINS, as on the user's
// machine, which also checks that the suffix is derived from it.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { freePort } = require('./free-port');

const ROOT = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-proxy-live-'));
const bin = path.join(tmp, 'bin');
const project = path.join(tmp, 'project');
fs.mkdirSync(bin);
fs.mkdirSync(path.join(project, '.tgxcode'), { recursive: true });
const DOMAIN = 'tgxcode.test';

// A `claude` that only answers --version, and a `gh` that knows nothing.
fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "0.0.0 (stub)"\n', { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

// The dev server: echoes each request as JSON, and each WebSocket's bytes.
fs.writeFileSync(path.join(project, 'server.js'), `
const http = require('http');
const crypto = require('crypto');
const srv = http.createServer((req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, { location: 'http://localhost:' + process.argv[2] + '/there' }); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=86400' });
    res.end(JSON.stringify({ url: req.url, headers: req.headers }));
});
srv.on('upgrade', (req, socket) => {
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nX-Seen-Host: ' + req.headers.host + '\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
    socket.pipe(socket);
});
srv.listen(Number(process.argv[2]), '127.0.0.1');
`);
// A plain TCP listener standing in for a database: a command that does not say
// it is a web app.
fs.writeFileSync(path.join(project, 'db.js'),
    'require("net").createServer(s => s.end("not http")).listen(Number(process.argv[2]), "127.0.0.1");\n');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

let PORT = 0;
let TOKEN = '';
const LOCAL = () => ({ authorization: `Bearer ${TOKEN}`, 'X-TGXCode-Client': '1', 'content-type': 'application/json' });
// What cloudflared hands the bridge for a request to https://tgxcode.test.
const PHONE = () => ({ ...LOCAL(), host: DOMAIN, 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https',
    'cf-connecting-ip': '203.0.113.9' });
// …and for one to https://<port>.tgxcode.test, from the WebView.
const VIEW = (port, extra = {}) => ({ host: `${port}.${DOMAIN}`, 'x-forwarded-for': '203.0.113.9',
    'x-forwarded-proto': 'https', 'cf-connecting-ip': '203.0.113.9', ...extra });

function call(method, p, body, headers = LOCAL()) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method, headers }, (res) => {
            const c = [];
            res.on('data', x => c.push(x));
            res.on('end', () => {
                const text = Buffer.concat(c).toString('utf8');
                let json = null;
                try { json = JSON.parse(text); } catch { /* a page */ }
                resolve({ status: res.statusCode, headers: res.headers, body: json, text });
            });
        });
        req.on('error', reject);
        if (body !== undefined) req.write(JSON.stringify(body));
        req.end();
    });
}

function wsUpgrade(headers, send) {
    return new Promise((resolve, reject) => {
        const s = net.connect({ host: '127.0.0.1', port: PORT });
        let buf = Buffer.alloc(0);
        let head = null;
        const timer = setTimeout(() => { s.destroy(); resolve({ head, echo: buf.toString('utf8') }); }, 5000);
        s.on('data', (d) => {
            buf = Buffer.concat([buf, d]);
            if (!head) {
                const i = buf.indexOf('\r\n\r\n');
                if (i < 0) return;
                head = buf.slice(0, i).toString('utf8');
                buf = buf.slice(i + 4);
                if (!/^HTTP\/1\.1 101/.test(head)) { clearTimeout(timer); s.destroy(); return resolve({ head, echo: null }); }
                s.write(send);
            }
            if (buf.length >= send.length) { clearTimeout(timer); s.destroy(); resolve({ head, echo: buf.toString('utf8') }); }
        });
        s.on('error', reject);
        const lines = ['GET /hmr HTTP/1.1', 'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13',
            `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`];
        for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
        s.write(lines.join('\r\n') + '\r\n\r\n');
    });
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, ms, what) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        const v = await fn();
        if (v) return v;
        await sleep(150);
    }
    throw new Error(`timed out waiting for ${what}`);
}

let bridge = null;
const runIds = [];

async function cleanup() {
    for (const id of runIds) {
        try { await call('POST', `/api/runs/${id}/stop`, {}); } catch { /* bridge gone */ }
    }
    if (bridge && bridge.exitCode === null) {
        bridge.kill('SIGTERM');
        await new Promise(r => { bridge.once('exit', r); setTimeout(r, 4000); });
    }
    fs.rmSync(tmp, { recursive: true, force: true });
}

(async () => {
    PORT = await freePort();
    const webPort = await freePort();
    const dbPort = await freePort();
    fs.writeFileSync(path.join(project, '.tgxcode', 'commands.json'), JSON.stringify({ version: 1, commands: [
        { id: 'web', label: 'Web', run: 'node server.js ${port}', port: { range: [webPort, webPort] }, web: true },
        { id: 'db', label: 'DB', run: 'node db.js ${port}', port: { range: [dbPort, dbPort] } },
    ] }));
    execFileSync('git', ['init', '-q', project]);

    const data = path.join(tmp, 'data');
    // The suffix is left to come from TGXCODE_ORIGINS, as on the user's machine.
    const inherited = { ...process.env };
    delete inherited.TGXCODE_PREVIEW_PROXY_SUFFIX;
    bridge = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
        cwd: ROOT,
        env: {
            ...inherited,
            XDG_DATA_HOME: data,
            XDG_CACHE_HOME: path.join(tmp, 'cache'),
            TGXCODE_PREFS_DIR: path.join(tmp, 'prefs'),
            CODEX_HOME: path.join(tmp, 'codex'),
            TGXCODE_ROOTS: tmp,
            TGXCODE_ORIGINS: `https://${DOMAIN}`,
            TGXCODE_PORT: String(PORT),
            TGXCODE_NO_HOST: '1',
            TGXCODE_CLAUDE_BIN: path.join(bin, 'claude'),
            PATH: `${bin}:${process.env.PATH}`,
        },
        stdio: process.env.DEBUG_BRIDGE ? 'inherit' : 'ignore',
    });
    await until(async () => {
        try { return (await call('GET', '/api/health', undefined, {})).status === 200; } catch { return false; }
    }, 15_000, 'the bridge');
    TOKEN = fs.readFileSync(path.join(data, 'tgxcode', 'token'), 'utf8').trim();

    const started = await call('POST', '/api/commands/run', { cwd: project, id: 'web' });
    assert.strictEqual(started.status, 200, JSON.stringify(started.body));
    runIds.push(started.body.run.id);
    assert.strictEqual(started.body.run.port, webPort);
    const db = await call('POST', '/api/commands/run', { cwd: project, id: 'db' });
    assert.strictEqual(db.status, 200, JSON.stringify(db.body));
    runIds.push(db.body.run.id);
    await until(async () => (await call('GET', `/api/runs/${started.body.run.id}`)).body.run.listeningAt, 15_000, 'the dev server');
    await until(async () => (await call('GET', `/api/runs/${db.body.run.id}`)).body.run.listeningAt, 15_000, 'the db');

    // --- status, local only ---------------------------------------------------
    const st = await call('GET', '/api/preview/proxy');
    assert.strictEqual(st.status, 200);
    assert.strictEqual(st.body.suffix, DOMAIN, 'the suffix comes from TGXCODE_ORIGINS');
    assert.deepStrictEqual(st.body.ports.map(p => p.port), [webPort], 'the web command, and not the db');
    assert.strictEqual((await call('GET', '/api/preview/proxy', undefined, PHONE())).status, 403);
    assert.strictEqual((await call('POST', '/api/preview/open', { url: 'http://localhost:1' }, PHONE())).status, 403);
    assert.strictEqual((await call('GET', '/api/preview/agent', undefined, PHONE())).status, 403);
    ok('the status lists the web command only, and every other /api/preview/ route stays local');

    // --- no cookie ------------------------------------------------------------
    let r = await call('GET', '/', undefined, VIEW(webPort));
    assert.strictEqual(r.status, 401);
    assert.strictEqual(r.headers['cache-control'], 'private, no-store');
    r = await call('GET', '/api/health', undefined, VIEW(webPort));
    assert.strictEqual(r.status, 401, 'the bridge’s own routes are not served on a proxy host');
    r = await call('GET', '/api/sessions', undefined, VIEW(webPort, { authorization: `Bearer ${TOKEN}` }));
    assert.strictEqual(r.status, 400, 'the bridge token is refused on a proxy host');
    ok('a proxy host without the cookie is a 401, and never the bridge');

    // --- the phone's ticket, remotely ------------------------------------------
    r = await call('POST', '/api/preview/proxy/ticket', { port: webPort }, PHONE());
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.url.startsWith(`https://${webPort}.${DOMAIN}/__tgx/enter?t=`));
    const enterPath = new URL(r.body.url).pathname + new URL(r.body.url).search;
    assert.strictEqual((await call('POST', '/api/preview/proxy/ticket', { port: webPort },
        { ...PHONE(), authorization: 'Bearer wrong' })).status, 401, 'a ticket needs the token');
    assert.strictEqual((await call('POST', '/api/preview/proxy/ticket', { port: PORT }, PHONE())).status, 404,
        'the bridge’s own port');
    assert.strictEqual((await call('POST', '/api/preview/proxy/ticket', { port: dbPort }, PHONE())).status, 404,
        'a command that is not a web app');
    assert.strictEqual((await call('POST', '/api/preview/proxy/ticket', { port: 45888 }, PHONE())).status, 404);
    ok('a paired phone gets a ticket for a web command, and none for the bridge or a non-web port');

    r = await call('GET', enterPath, undefined, VIEW(webPort));
    assert.strictEqual(r.status, 302);
    const cookie = r.headers['set-cookie'][0].split(';')[0];
    assert.ok(cookie.startsWith('__Host-tgx_proxy='));
    assert.ok(/; Secure/.test(r.headers['set-cookie'][0]) && /; HttpOnly/.test(r.headers['set-cookie'][0]));
    assert.strictEqual((await call('GET', enterPath, undefined, VIEW(webPort))).status, 401, 'used once');

    r = await call('GET', '/app?x=1', undefined, VIEW(webPort, { cookie: `${cookie}; theirs=1`, origin: `https://${webPort}.${DOMAIN}` }));
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.headers['cache-control'], 'private, no-store', 'the dev server’s max-age is overridden');
    assert.strictEqual(r.headers['cdn-cache-control'], 'no-store');
    const h = r.body.headers;
    assert.strictEqual(r.body.url, '/app?x=1');
    assert.strictEqual(h.host, `localhost:${webPort}`);
    assert.strictEqual(h.origin, `http://localhost:${webPort}`);
    assert.strictEqual(h.cookie, 'theirs=1');
    assert.ok(!Object.keys(h).some(k => /^(x-forwarded-|cf-)/.test(k)), Object.keys(h).join());
    r = await call('GET', '/api/sessions', undefined, VIEW(webPort, { cookie }));
    assert.strictEqual(r.body.url, '/api/sessions', '/api/ on a proxy host is the dev server’s');
    r = await call('GET', '/redirect', undefined, VIEW(webPort, { cookie }));
    assert.strictEqual(r.headers.location, `https://${webPort}.${DOMAIN}/there`);
    ok('ticket -> cookie -> the dev server, rewritten, with nothing cacheable');

    // --- a cookie for one port opens only that port ----------------------------
    r = await call('GET', '/', undefined, VIEW(dbPort, { cookie }));
    assert.strictEqual(r.status, 401);
    r = await call('GET', '/', undefined, VIEW(PORT, { cookie }));
    assert.strictEqual(r.status, 401);
    ok('the cookie is good on its own port only');

    // --- WebSockets -------------------------------------------------------------
    let ws = await wsUpgrade({ host: `${webPort}.${DOMAIN}` }, 'hi');
    assert.ok(/^HTTP\/1\.1 401/.test(ws.head), ws.head);
    ws = await wsUpgrade({ host: `${webPort}.${DOMAIN}`, cookie, 'x-forwarded-for': '203.0.113.9' }, 'hello hmr');
    assert.ok(/^HTTP\/1\.1 101/.test(ws.head), ws.head);
    assert.ok(new RegExp(`x-seen-host: localhost:${webPort}`, 'i').test(ws.head));
    assert.strictEqual(ws.echo, 'hello hmr');
    ws = await wsUpgrade({ host: `localhost:${PORT}` }, 'x');
    assert.strictEqual(ws.head, null, 'an upgrade for the bridge itself is closed, as before');
    ok('a WebSocket is proxied with the cookie and refused without it');

    // --- the switch -------------------------------------------------------------
    assert.strictEqual((await call('PUT', '/api/prefs', { scope: 'user', patch: { preview: { remoteProxy: false } } },
        PHONE())).status, 403, 'a phone cannot flip it');
    const off = await call('PUT', '/api/prefs', { scope: 'user', patch: { preview: { remoteProxy: false } } });
    assert.strictEqual(off.status, 200, JSON.stringify(off.body));
    r = await call('GET', '/', undefined, VIEW(webPort, { cookie }));
    assert.strictEqual(r.status, 403);
    r = await call('POST', '/api/preview/proxy/ticket', { port: webPort }, PHONE());
    assert.strictEqual(r.status, 403);
    ws = await wsUpgrade({ host: `${webPort}.${DOMAIN}`, cookie }, 'x');
    assert.ok(/^HTTP\/1\.1 403/.test(ws.head), ws.head);
    await call('PUT', '/api/prefs', { scope: 'user', patch: { preview: { remoteProxy: null } } });
    r = await call('GET', '/', undefined, VIEW(webPort, { cookie }));
    assert.strictEqual(r.status, 200, 'back on, the same cookie works again');
    ok('off answers 403 to pages, tickets and sockets, and only the desk can turn it off');

    // --- a stopped server closes ------------------------------------------------
    await call('POST', `/api/runs/${started.body.run.id}/stop`, {});
    await until(async () => (await call('GET', `/api/runs/${started.body.run.id}`)).body.run.exitedAt, 10_000, 'the stop');
    await sleep(3100);   // the allowlist's cache
    r = await call('GET', '/', undefined, VIEW(webPort, { cookie }));
    assert.strictEqual(r.status, 404);
    ok('a dev server that stops is no longer reachable');

    await cleanup();
    console.log(`\n${pass} preview-proxy live checks passed`);
    process.exit(0);
})().catch(async (err) => {
    console.error(err);
    await cleanup();
    process.exit(1);
});
