'use strict';

// bridge/preview-proxy.js: a dev server opened on the phone as
// `https://<port>.<domain>`. Every rule it keeps, against a real upstream — an
// HTTP server and a WebSocket echo on loopback — and a front server that routes
// by Host exactly as bridge/server.js does. The full bridge is in
// test/preview-proxy-live.test.js.
//
// Isolated: its own XDG_DATA_HOME, so the token it mints is not yours.

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-proxy-'));
process.env.XDG_DATA_HOME = tmp;
delete process.env.TGXCODE_PORT;
delete process.env.CLAUDE_SESSIONS_PORT;

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const net = require('net');

const cfg = require('../bridge/config');
assert.ok(cfg.STATE_DIR.startsWith(tmp), 'the state directory is the temporary one');
const auth = require('../bridge/auth');
const TOKEN = auth.ensureToken();
const proxy = require('../bridge/preview-proxy');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

const SUFFIX = 'tgxcode.test';
let on = true;
let clock = Date.now();
let devList = [];
let runList = [];
let held = new Map();
let refreshed = null;

function initProxy(extra = {}) {
    proxy.init({
        prefs: { forCwd: () => ({ preview: { remoteProxy: on } }) },
        runs: { live: () => runList },
        index: {},
        overview: {
            liveDevServers: () => devList,
            refreshDevServers: async (_index, ids) => { refreshed = ids; if (extra.onRefresh) extra.onRefresh(); },
        },
        heldPorts: async () => held,
        stateDir: cfg.STATE_DIR,
        suffixes: [SUFFIX],
        token: () => TOKEN,
        now: () => clock,
        ...extra,
    });
}

// --- the upstream: echoes what it was sent, and a few awkward answers ------
const seen = [];
const upstream = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    if (req.url === '/redirect') {
        res.writeHead(302, { location: `http://localhost:${UP}/landed?x=1` });
        return res.end();
    }
    if (req.url === '/elsewhere') {
        res.writeHead(302, { location: 'http://localhost:1/x' });
        return res.end();
    }
    if (req.url === '/cookies') {
        res.writeHead(200, { 'set-cookie': ['sid=abc; Domain=localhost; Path=/; HttpOnly',
            `${auth.COOKIE}=evil; Path=/`, `${proxy.COOKIE}=evil; Path=/; Secure`] });
        return res.end('ok');
    }
    if (req.url === '/cached.js') {
        res.writeHead(200, { 'cache-control': 'public, max-age=31536000, immutable',
            'cdn-cache-control': 'max-age=9999', 'cloudflare-cdn-cache-control': 'max-age=9999',
            'surrogate-control': 'max-age=9999', expires: 'Thu, 01 Jan 2099 00:00:00 GMT',
            'content-type': 'text/javascript' });
        return res.end('export {}');
    }
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ url: req.url, method: req.method, headers: req.headers, body }));
    });
});
upstream.on('upgrade', (req, socket) => {
    seen.push({ url: req.url, headers: req.headers, upgrade: true });
    const accept = crypto.createHash('sha1')
        .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.pipe(socket);   // an echo: whatever bytes arrive go back
});

// --- the front: Host-routed, like server.js -------------------------------
const front = http.createServer(async (req, res) => {
    const target = proxy.match(req);
    if (!target) { res.writeHead(418); return res.end('bridge'); }
    await proxy.handle(req, res, target);
});
front.on('upgrade', (req, socket, head) => {
    const target = proxy.match(req);
    if (!target) return socket.destroy();
    proxy.upgrade(req, socket, head, target);
});

let UP = 0;
let FRONT = 0;
const listen = (srv) => new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

function call(p, { host, headers = {}, method = 'GET', body } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: FRONT, path: p, method,
            headers: { host: host || `${UP}.${SUFFIX}`, ...headers } }, (res) => {
            const c = [];
            res.on('data', x => c.push(x));
            res.on('end', () => {
                const text = Buffer.concat(c).toString('utf8');
                let json = null;
                try { json = JSON.parse(text); } catch { /* a page */ }
                resolve({ status: res.statusCode, headers: res.headers, text, json });
            });
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

/** A raw upgrade: the response head, then whatever bytes come back after `send`. */
function wsUpgrade(headers, send) {
    return new Promise((resolve, reject) => {
        const s = net.connect({ host: '127.0.0.1', port: FRONT });
        let buf = Buffer.alloc(0);
        let head = null;
        s.on('data', (d) => {
            buf = Buffer.concat([buf, d]);
            if (!head) {
                const i = buf.indexOf('\r\n\r\n');
                if (i < 0) return;
                head = buf.slice(0, i).toString('utf8');
                buf = buf.slice(i + 4);
                if (!/^HTTP\/1\.1 101/.test(head)) { s.destroy(); return resolve({ head, echo: null }); }
                s.write(send);
            }
            if (head && buf.length >= send.length) { s.destroy(); resolve({ head, echo: buf.toString('utf8') }); }
        });
        s.on('error', reject);
        s.on('close', () => resolve({ head, echo: buf.toString('utf8') }));
        const lines = ['GET /hmr HTTP/1.1', 'Connection: Upgrade', 'Upgrade: websocket',
            'Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`];
        for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
        s.write(lines.join('\r\n') + '\r\n\r\n');
    });
}

(async () => {
    UP = await listen(upstream);
    FRONT = await listen(front);
    initProxy();

    // --- hosts ------------------------------------------------------------
    assert.deepStrictEqual(proxy.parseHost(`5173.${SUFFIX}`), { port: 5173, host: `5173.${SUFFIX}`, suffix: SUFFIX });
    assert.strictEqual(proxy.parseHost(`5173.${SUFFIX}:443`).port, 5173, 'a port on the Host is ignored');
    assert.strictEqual(proxy.parseHost(`5173.TGXCODE.test`).port, 5173, 'case-insensitive');
    for (const bad of [`a.5173.${SUFFIX}`, `5173.a.${SUFFIX}`, `app.${SUFFIX}`, `05173.${SUFFIX}`, `80.${SUFFIX}`,
        `999.${SUFFIX}`, `70000.${SUFFIX}`, '5173.evil.test', SUFFIX, `5173.${SUFFIX}.evil.com`,
        `5173-${SUFFIX}`, '', 'localhost:45888', `x5173.${SUFFIX}`]) {
        assert.strictEqual(proxy.parseHost(bad), null, `${bad} was taken for a proxy host`);
    }
    const r0 = await call('/', { host: `${UP}.other.test` });
    assert.strictEqual(r0.status, 418, 'another domain falls through to the bridge');
    const r1 = await call('/', { host: `x.${UP}.${SUFFIX}` });
    assert.strictEqual(r1.status, 418, 'two levels deep falls through');
    ok('only <port>.<configured suffix>, one level deep, is a proxy host');

    // A suffix comes from configuration: with none, nothing matches.
    initProxy({ suffixes: [] });
    assert.strictEqual(proxy.match({ headers: { host: `${UP}.${SUFFIX}` } }), null);
    const t503 = await proxy.ticket({ port: UP });
    assert.strictEqual(t503.status, 503);
    initProxy();
    ok('with no suffix configured nothing is proxied and no ticket is issued');

    // --- which ports ------------------------------------------------------
    fs.writeFileSync(path.join(cfg.STATE_DIR, 'preview-agent-45899.json'),
        JSON.stringify({ endpoint: `http://127.0.0.1:47123/${'a'.repeat(32)}` }));
    held = new Map([[46001, { protectedBy: 'a TGXCode bridge' }], [46002, { protectedBy: 'a TGXCode preview relay' }]]);
    devList = [
        { sessionId: 's1', port: UP, http: true, title: 'web' },
        { sessionId: 's1', port: 5432, http: true },        // denylisted (postgres)
        { sessionId: 's1', port: 6380, http: false },       // a session's database: not HTTP
        { sessionId: 's2', port: 45888, http: true },       // the everyday bridge
        { sessionId: 's2', port: 45905, http: true },       // a dev bridge
        { sessionId: 's2', port: 46001, http: true },       // held by a bridge
        { sessionId: 's2', port: 46002, http: true },       // held by the CDP relay
        { sessionId: 's2', port: 47123, http: true },       // the shell's CDP endpoint
        { sessionId: 's2', port: 45777, http: true },       // DevBrowser
    ];
    runList = [
        { port: 4100, web: true, label: 'Web' },
        { port: 4101, web: false, label: 'API' },            // not declared a web app
        { port: 45910, web: true, label: 'Bridge' },         // a dev bridge, declared web anyway
    ];
    const reach = await proxy.reachable();
    assert.deepStrictEqual([...reach.keys()].sort((a, b) => a - b), [4100, UP].sort((a, b) => a - b));
    assert.strictEqual(reach.get(4100).source, 'command');
    assert.strictEqual(reach.get(UP).source, 'session');
    assert.strictEqual(reach.get(UP).sessionId, 's1');
    assert.strictEqual(proxy.refusedReason(cfg.PORT), 'a TGXCode bridge');
    assert.strictEqual(proxy.refusedReason(45888), 'a TGXCode bridge');
    assert.ok(proxy.refusedReason(45899) && proxy.refusedReason(45918));
    assert.strictEqual(proxy.refusedReason(45919), null);
    assert.ok(proxy.refusedReason(45777));
    assert.ok(proxy.refusedReason(47123, new Map(), new Set([47123])));
    assert.strictEqual(proxy.refusedReason(46002, held), 'a TGXCode preview relay');
    ok('a port is reachable only as a session’s HTTP dev server or a web command, never a bridge, CDP or denylisted port');

    const devservers = require('../bridge/devservers');
    assert.strictEqual(devservers.protectedAs(['node', '/x/bridge/preview-mcp.js', '--port', '45899'].join('\0')), 'a TGXCode preview relay');
    ok('the preview relay is a protected process');

    // --- tickets ------------------------------------------------------------
    let t = proxy.issueTicket(5000);
    assert.strictEqual(proxy.consumeTicket(t.ticket, 5000), true);
    assert.strictEqual(proxy.consumeTicket(t.ticket, 5000), false, 'a ticket works once');
    t = proxy.issueTicket(5000);
    assert.strictEqual(proxy.consumeTicket(t.ticket, 5001), false, 'a ticket is for one port');
    assert.strictEqual(proxy.consumeTicket(t.ticket, 5000), false, 'and the wrong port spent it');
    t = proxy.issueTicket(5000);
    clock += proxy.TICKET_MS + 1;
    assert.strictEqual(proxy.consumeTicket(t.ticket, 5000), false, 'a ticket expires');
    assert.strictEqual(proxy.consumeTicket('', 5000), false);
    assert.strictEqual(proxy.consumeTicket(undefined, 5000), false);
    const many = Array.from({ length: 70 }, () => proxy.issueTicket(5000));
    assert.strictEqual(proxy.consumeTicket(many[0].ticket, 5000), false, 'outstanding tickets are capped');
    assert.strictEqual(proxy.consumeTicket(many[69].ticket, 5000), true);
    ok('tickets are single-use, port-bound, expire, and are capped');

    // --- the cookie ---------------------------------------------------------
    const host = `${UP}.${SUFFIX}`;
    const target = { port: UP, host };
    const value = proxy.signCookie(host, UP);
    assert.ok(proxy.validCookie(value, target));
    assert.ok(!proxy.validCookie(value, { port: UP, host: `${UP}.other.test` }), 'bound to the host');
    assert.ok(!proxy.validCookie(proxy.signCookie(`4100.${SUFFIX}`, 4100), target), 'bound to the port');
    assert.ok(!proxy.validCookie(value.replace(/.$/, c => (c === 'A' ? 'B' : 'A')), target), 'tampered');
    assert.ok(!proxy.validCookie(`v1.${UP}.9999999999.${'A'.repeat(43)}`, target), 'forged');
    const old = proxy.signCookie(host, UP, Math.floor(clock / 1000) - 1);
    assert.ok(!proxy.validCookie(old, target), 'expired');
    initProxy({ token: () => 'another-token-entirely' });
    assert.ok(!proxy.validCookie(value, target), 'a rotated token revokes every cookie');
    initProxy();
    const sc = proxy.setCookieHeader(value);
    assert.ok(sc.startsWith('__Host-tgx_proxy='));
    for (const attr of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax', `Max-Age=${proxy.COOKIE_MAX_AGE}`]) {
        assert.ok(sc.split('; ').includes(attr), `cookie lacks ${attr}`);
    }
    assert.ok(!/domain=/i.test(sc), 'host-only: no Domain');
    ok('the cookie is signed for one host and port, expires, dies with the token, and is __Host- and host-only');

    // --- through the front --------------------------------------------------
    const cookie = `${proxy.COOKIE}=${proxy.signCookie(host, UP)}`;
    const noStore = (r, what) => {
        assert.strictEqual(r.headers['cache-control'], 'private, no-store', `${what}: cache-control`);
        assert.strictEqual(r.headers['cdn-cache-control'], 'no-store', `${what}: cdn-cache-control`);
        assert.strictEqual(r.headers['cloudflare-cdn-cache-control'], 'no-store', `${what}: cloudflare`);
    };

    let r = await call('/');
    assert.strictEqual(r.status, 401);
    noStore(r, '401');
    r = await call('/', { headers: { cookie: `${proxy.COOKIE}=garbage` } });
    assert.strictEqual(r.status, 401);
    r = await call('/', { host: `4100.${SUFFIX}`, headers: { cookie } });
    assert.strictEqual(r.status, 401, 'a cookie for one port does not open another');
    ok('no valid cookie is a 401, and the 401 is not cacheable');

    const before = seen.length;
    for (const headers of [{ authorization: `Bearer ${TOKEN}`, cookie }, { cookie: `${cookie}; tgx_token=${TOKEN}` },
        { cookie: `${cookie}; cs_token=${TOKEN}` }]) {
        r = await call('/', { headers });
        assert.strictEqual(r.status, 400, `the bridge token was let through: ${JSON.stringify(headers).slice(0, 40)}`);
    }
    r = await call(`/?token=${TOKEN}`, { headers: { cookie } });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(seen.length, before, 'nothing carrying the bridge token reached the dev server');
    ok('a request carrying the bridge token anywhere is refused, never forwarded');

    r = await call('/__tgx/enter?t=nope');
    assert.strictEqual(r.status, 401);
    const issued = await proxy.ticket({ port: UP });
    assert.strictEqual(issued.status, 200);
    assert.strictEqual(issued.body.url, `https://${UP}.${SUFFIX}/__tgx/enter?t=${issued.body.ticket}`);
    r = await call(`/__tgx/enter?t=${issued.body.ticket}`);
    assert.strictEqual(r.status, 302);
    assert.strictEqual(r.headers.location, '/');
    assert.strictEqual(r.headers['referrer-policy'], 'no-referrer');
    noStore(r, 'enter');
    const jar = r.headers['set-cookie'][0];
    assert.ok(jar.startsWith(`${proxy.COOKIE}=`) && /; Secure/.test(jar) && !/domain=/i.test(jar));
    const fromTicket = jar.split(';')[0];
    r = await call(`/__tgx/enter?t=${issued.body.ticket}`);
    assert.strictEqual(r.status, 401, 'the ticket was used');
    r = await call('/', { headers: { cookie: fromTicket } });
    assert.strictEqual(r.status, 200, 'the cookie from the ticket opens the page');
    const other = await proxy.ticket({ port: 4100 });
    r = await call(`/__tgx/enter?t=${other.body.ticket}`);
    assert.strictEqual(r.status, 401, 'a ticket for another port is refused here');
    ok('ticket -> /__tgx/enter -> cookie -> page; a ticket is good once and for its own port');

    r = await call('/some/path?q=1', { method: 'POST', body: 'hi', headers: { cookie: `a=1; ${cookie}; b=2`,
        origin: `https://${host}`, referer: `https://${host}/from?x`,
        'x-forwarded-for': '1.2.3.4', 'x-forwarded-proto': 'https', 'x-forwarded-host': host,
        forwarded: 'for=1.2.3.4', 'cf-connecting-ip': '1.2.3.4', 'cf-ray': 'abc', 'x-real-ip': '1.2.3.4',
        'content-type': 'text/plain', 'x-app': 'kept' } });
    assert.strictEqual(r.status, 200);
    noStore(r, 'proxied');
    const h = r.json.headers;
    assert.strictEqual(r.json.url, '/some/path?q=1');
    assert.strictEqual(r.json.body, 'hi');
    assert.strictEqual(h.host, `localhost:${UP}`);
    assert.strictEqual(h.origin, `http://localhost:${UP}`);
    assert.strictEqual(h.referer, `http://localhost:${UP}/from?x`);
    assert.strictEqual(h.cookie, 'a=1; b=2', 'our cookie stripped, the app’s kept');
    assert.strictEqual(h['x-app'], 'kept');
    for (const k of Object.keys(h)) {
        assert.ok(!/^(x-forwarded-|cf-)/.test(k) && !['forwarded', 'x-real-ip'].includes(k), `${k} reached the dev server`);
    }
    r = await call('/', { headers: { cookie } });
    assert.ok(!('cookie' in r.json.headers), 'a Cookie header with only ours is dropped');
    ok('Host and Origin are localhost:<port>, forwarding headers and our cookie are dropped');

    r = await call('/api/sessions', { headers: { cookie } });
    assert.strictEqual(r.json.url, '/api/sessions', 'the bridge’s paths are the dev server’s here');
    r = await call('/__tgx/anything', { headers: { cookie } });
    assert.strictEqual(r.status, 404);
    ok('every path on a proxy host is the dev server’s, but /__tgx/');

    r = await call('/redirect', { headers: { cookie } });
    assert.strictEqual(r.headers.location, `https://${host}/landed?x=1`);
    r = await call('/elsewhere', { headers: { cookie } });
    assert.strictEqual(r.headers.location, 'http://localhost:1/x', 'another port is left alone');
    r = await call('/cookies', { headers: { cookie } });
    assert.deepStrictEqual(r.headers['set-cookie'], ['sid=abc; Path=/; HttpOnly'],
        'Domain dropped, and the bridge’s and our cookie names refused');
    r = await call('/cached.js', { headers: { cookie } });
    noStore(r, 'an immutable asset');
    assert.ok(!('surrogate-control' in r.headers) && !('expires' in r.headers));
    assert.strictEqual(proxy.rewriteLocation(`http://127.0.0.1:${UP}/a`, target), `https://${host}/a`);
    assert.strictEqual(proxy.rewriteLocation('/relative', target), '/relative');
    assert.strictEqual(proxy.rewriteLocation(`ws://localhost:${UP}/hmr`, target), `wss://${host}/hmr`);
    assert.strictEqual(proxy.rewriteLocation(`https://example.com:${UP}/`, target), `https://example.com:${UP}/`);
    ok('Location and Set-Cookie point back at the subdomain, and nothing leaves cacheable');

    devList = devList.filter(d => d.port !== UP);
    clock += 5000;
    r = await call('/', { headers: { cookie } });
    assert.strictEqual(r.status, 404, 'a port that stopped being a dev server is closed, cookie or not');
    const dbCookie = `${proxy.COOKIE}=${proxy.signCookie(`6380.${SUFFIX}`, 6380)}`;
    r = await call('/', { host: `6380.${SUFFIX}`, headers: { cookie: dbCookie } });
    assert.strictEqual(r.status, 404, 'a non-HTTP port a session holds is not reachable');
    const bridgeCookie = `${proxy.COOKIE}=${proxy.signCookie(`45888.${SUFFIX}`, 45888)}`;
    r = await call('/', { host: `45888.${SUFFIX}`, headers: { cookie: bridgeCookie } });
    assert.strictEqual(r.status, 404, 'the everyday bridge is never reachable, even with a cookie for it');
    for (const port of [45905, 46001, 46002, 47123, 45777]) {
        const c = `${proxy.COOKIE}=${proxy.signCookie(`${port}.${SUFFIX}`, port)}`;
        r = await call('/', { host: `${port}.${SUFFIX}`, headers: { cookie: c } });
        assert.strictEqual(r.status, 404, `${port} was reachable`);
    }
    assert.strictEqual((await proxy.ticket({ port: 45888 })).status, 404);
    assert.strictEqual((await proxy.ticket({ port: 6380 })).status, 404);
    assert.strictEqual((await proxy.ticket({ port: 'x' })).status, 400);
    ok('refused and unknown ports answer 404 to the cookie and the ticket alike');

    // A cold bridge: the session's ports are looked at when the ticket asks.
    refreshed = null;
    initProxy({ onRefresh: () => devList.push({ sessionId: 's9', port: UP, http: true }) });
    const cold = await proxy.ticket({ port: UP, sessionId: 's9' });
    assert.deepStrictEqual(refreshed, ['s9']);
    assert.strictEqual(cold.status, 200);
    ok('a ticket for a session refreshes that session’s dev servers first');

    on = false;
    r = await call('/', { headers: { cookie } });
    assert.strictEqual(r.status, 403);
    noStore(r, '403');
    const off = await proxy.ticket({ port: UP });
    assert.strictEqual(off.status, 403);
    assert.strictEqual(off.body.off, true);
    r = await call(`/__tgx/enter?t=${cold.body.ticket}`);
    assert.strictEqual(r.status, 403, 'an outstanding ticket does not get past the switch');
    let ws = await wsUpgrade({ host, cookie }, 'x');
    assert.ok(/^HTTP\/1\.1 403/.test(ws.head));
    on = true;
    ok('the pref off answers 403 to pages, tickets and sockets');

    const st = await proxy.status();
    assert.strictEqual(st.enabled, true);
    assert.strictEqual(st.suffix, SUFFIX);
    assert.deepStrictEqual(st.ports.map(p => p.port).sort((a, b) => a - b), [4100, UP].sort((a, b) => a - b));
    assert.ok(st.ports.every(p => p.url === `https://${p.port}.${SUFFIX}`));
    ok('status lists exactly the reachable ports');

    // --- WebSockets ---------------------------------------------------------
    ws = await wsUpgrade({ host }, 'hello');
    assert.ok(/^HTTP\/1\.1 401/.test(ws.head), 'an upgrade without the cookie is refused');
    ws = await wsUpgrade({ host, cookie, authorization: `Bearer ${TOKEN}` }, 'hello');
    assert.ok(/^HTTP\/1\.1 400/.test(ws.head), 'an upgrade with the bridge token is refused');
    const upgradesBefore = seen.filter(s => s.upgrade).length;
    assert.strictEqual(upgradesBefore, 0, 'no refused upgrade reached the dev server');
    ws = await wsUpgrade({ host, cookie: `${cookie}; app=1`, origin: `https://${host}`, 'x-forwarded-for': '1.2.3.4' }, 'hello');
    assert.ok(/^HTTP\/1\.1 101/.test(ws.head), `upgrade answered ${ws.head}`);
    assert.ok(/cache-control: private, no-store/i.test(ws.head));
    assert.strictEqual(ws.echo, 'hello', 'bytes go both ways');
    const up = seen.filter(s => s.upgrade).pop();
    assert.strictEqual(up.headers.host, `localhost:${UP}`);
    assert.strictEqual(up.headers.origin, `http://localhost:${UP}`);
    assert.strictEqual(up.headers.cookie, 'app=1');
    assert.ok(!('x-forwarded-for' in up.headers));
    ok('WebSocket upgrades are proxied under the same cookie, with the same rewriting');

    upstream.close();
    front.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(`\n${pass} preview-proxy checks passed`);
    process.exit(0);
})().catch((err) => {
    console.error(err);
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(1);
});
