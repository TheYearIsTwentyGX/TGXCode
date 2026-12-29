'use strict';

// Typing a secret into the browser preview: bridge/preview-secrets.js,
// bridge/secret-uses.js, their routes, and bridge/preview-mcp.js between them.
//
// What is worth pinning is what fails without a sound: a value that comes back in
// a form the redaction did not know, a site that was never allowed, a keystroke
// that went in although the tool said it did not, and a redaction that quietly
// breaks ordinary preview traffic.
//
// The pieces are real but for the ends: a stub Playwright MCP, which writes down
// everything it is ever told, and a fake page behind the real PreviewCdp. What the
// script in the page reports (PAGE_LIB) is therefore not covered here; it was
// checked by hand against Chromium and @playwright/mcp 0.0.88.
//
// **Its own XDG_DATA_HOME and secrets directory**, and every value is made up.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-preview-secrets-')));
process.env.XDG_DATA_HOME = path.join(TMP, 'data');
process.env.TGXCODE_SECRETS_DIR = path.join(TMP, 'store');
fs.mkdirSync(path.join(TMP, 'data', 'tgxcode'), { recursive: true });
fs.writeFileSync(path.join(TMP, 'data', 'tgxcode', 'token'), 'test-token\n');

const secrets = require('../bridge/secrets');
const routes = require('../bridge/routes/secrets');
const previewAgent = require('../bridge/preview-agent');
const { SecretUses, cleanSite, siteCovers, cleanOrigin, DENY_MS } = require('../bridge/secret-uses');
const { PageRedactor, Frames, frame, pagePattern } = require('../bridge/preview-secrets');
const { PreviewCdp } = require('../app/preview-cdp');
const cfg = require('../bridge/config');

assert.ok(secrets.storeDir().startsWith(TMP), `refusing to run: ${secrets.storeDir()}`);
assert.ok(cfg.STATE_DIR.startsWith(TMP), `refusing to run: ${cfg.STATE_DIR}`);

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const later = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (f, what) => {
    for (let i = 0; i < 200; i++) { const v = f(); if (v) return v; await later(20); }
    throw new Error(`timed out waiting for ${what}`);
};

const VALUE = 'Fake&"wörd dAy/9+x';
const CWD = path.join(TMP, 'proj');
fs.mkdirSync(CWD);

// ── a stub Playwright MCP ────────────────────────────────────────────────
// `browser_type` sends what the real one sends; `cdp` sends anything. Every
// message it receives from the page goes in seen.log.
const STUB = path.join(TMP, 'stub-playwright.js');
fs.writeFileSync(STUB, `
const fs = require('fs'); const http = require('http');
const log = (s) => fs.appendFileSync(${JSON.stringify(path.join(TMP, 'seen.log'))}, s + '\\n');
let ws = null; let n = 0; const wait = new Map(); let session;
const get = (u) => new Promise((r) => http.get(u, (x) => { let b = ''; x.on('data', c => b += c); x.on('end', () => r(JSON.parse(b))); }));
const send = (method, params, sessionId) => new Promise((r) => { const id = ++n; wait.set(id, r); ws.send(JSON.stringify({ id, method, params, sessionId })); });
async function connect() {
  if (ws) return;
  const v = await get(process.env.PLAYWRIGHT_MCP_CDP_ENDPOINT + '/json/version');
  ws = new WebSocket(v.webSocketDebuggerUrl);
  ws.onmessage = (e) => { log(e.data); const m = JSON.parse(e.data); if (wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); } };
  ws.onclose = () => { ws = null; };
  await new Promise(r => { ws.onopen = r; });
  const t = await send('Target.getTargets', {});
  if (t.error) { ws.close(); ws = null; throw new Error(t.error.message); }
  session = (await send('Target.attachToTarget', { targetId: t.result.targetInfos[0].targetId, flatten: true })).result.sessionId;
}
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
const text = (t, isError) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) });
require('readline').createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line); log('MCP ' + line);
  if (m.method === 'tools/list') return reply(m.id, { tools: [{ name: 'browser_type', description: 'x', inputSchema: { type: 'object',
    properties: { element: { type: 'string' }, target: { type: 'string' }, text: { type: 'string' }, submit: { type: 'boolean' }, slowly: { type: 'boolean' } },
    required: ['target', 'text'], additionalProperties: false } }, { name: 'browser_snapshot', description: 'A snapshot', inputSchema: { type: 'object' } }] });
  if (m.method !== 'tools/call') return m.id && reply(m.id, {});
  const a = m.params.arguments;
  try {
    await connect();
    if (m.params.name === 'cdp') { const r = await send(a.method, a.params, session); return reply(m.id, text(JSON.stringify(r.error || r.result), !!r.error)); }
    if (m.params.name === 'raw') return reply(m.id, text(a.text));
    if (a.target === '#missing') return reply(m.id, text('no element for ' + a.text, true));
    if (a.target !== '#silent') await send('Input.insertText', { text: a.text }, session);
    reply(m.id, text("await page.fill('" + a.text + "')"));
  } catch (e) { reply(m.id, text(String(e.message), true)); }
});
`);

(async () => {
    // ── sites ────────────────────────────────────────────────────────────
    {
        for (const [s, want] of [
            ['https://acme.wd5.myworkdayjobs.com', 'https://acme.wd5.myworkdayjobs.com'],
            ['https://Example.com/', 'https://example.com'],
            ['http://localhost:5173', 'http://localhost:5173'],
            ['https://*.myworkdayjobs.com', 'https://*.myworkdayjobs.com'],
            ['https://*.example.com:8443', 'https://*.example.com:8443'],
        ]) assert.strictEqual(cleanSite(s), want, s);
        for (const s of ['http://example.com', 'https://*.com', 'https://*', '*', 'https://a.*.com', 'http://*.example.com',
            'https://example.com/login', 'https://u:p@example.com', 'example.com', 'https://*.1.2.3', '', null]) {
            assert.strictEqual(cleanSite(s), null, String(s));
        }
        const w = 'https://*.example.com';
        for (const o of ['https://a.example.com', 'https://a.b.example.com']) assert.ok(siteCovers(w, o), o);
        for (const o of ['https://example.com', 'https://evilexample.com', 'https://a.example.com.evil.net',
            'https://a.example.com:8443', 'http://localhost']) assert.ok(!siteCovers(w, o), o);
        assert.ok(!siteCovers('https://example.com', 'https://a.example.com'));
        for (const o of ['http://example.com', 'null', '://', 'about:blank', 'file:///x', undefined]) assert.strictEqual(cleanOrigin(o), null, String(o));
        ok('a site is an exact https origin or loopback, and a wildcard covers subdomains only');
    }

    // ── who may type what, where ─────────────────────────────────────────
    {
        const root = path.join(TMP, 'rules');
        let now = 1e12;
        const u = new SecretUses({ now: () => now });
        const events = [];
        u.on('resolved', e => events.push(e));
        secrets.set(root, 'PW', VALUE);
        for (const [name, value] of [['SHORT', 'abc1234'], ['LINES', 'line one\nline two'], ['SPACED', ' padded-value']]) {
            secrets.set(root, name, value);
            const c = u.check({ root, name, origin: 'https://a.test', sessionId: 's1' });
            assert.strictEqual(c.code, 'value', name);
            assert.ok(!c.error.includes(value.trim()));
        }
        const at = (o, extra = {}) => ({ root, name: 'PW', origin: o, sessionId: 's1', field: 'password', cwd: root, ...extra });
        assert.strictEqual(u.check(at('https://a.test', { name: 'NOPE' })).code, 'missing');
        assert.strictEqual(u.check(at('http://a.test')).code, 'origin');
        assert.strictEqual(u.check(at('http://localhost:3000')).code, 'ask', 'loopback asks like any other');
        assert.strictEqual(u.check(at('https://a.test')).code, 'ask');

        const got = [];
        const a = u.open(at('https://a.test'), r => got.push(r));
        const twin = u.open(at('https://a.test'), r => got.push(r));
        const other = u.open(at('https://b.test'), r => got.push(r));
        assert.deepStrictEqual(Object.keys(u.publicAsk(a)).sort(), ['askedAt', 'cwd', 'displayName', 'field', 'id', 'kind',
            'name', 'origin', 'project', 'requestId', 'sessionId', 'tool']);
        assert.ok(u.allow(a.id, 'session'));
        assert.strictEqual(got.length, 2, 'the same question asked twice is answered once');
        assert.ok(!u.get(twin.id) && u.get(other.id), 'and another site is still waiting');
        assert.ok(u.check(at('https://a.test')).ok);
        assert.strictEqual(u.check(at('https://a.test', { sessionId: 's2' })).code, 'ask', 'one session only');
        assert.deepStrictEqual(secrets.previewOrigins(root, 'PW'), [], 'and nothing is written down');

        assert.ok(u.deny(other.id));
        assert.strictEqual(u.check(at('https://b.test')).code, 'denied');
        now += DENY_MS;
        assert.strictEqual(u.check(at('https://b.test')).code, 'ask', 'asked again after ten minutes');

        u.allow(u.open(at('https://c.test'), () => {}).id, 'always');
        assert.deepStrictEqual(secrets.previewOrigins(root, 'PW'), ['https://c.test']);
        assert.ok(new SecretUses().check(at('https://c.test', { sessionId: 'later' })).ok, 'always outlives the bridge');
        secrets.set(root, 'PW', `${VALUE}2`);
        assert.deepStrictEqual(secrets.previewOrigins(root, 'PW'), ['https://c.test'], 'and a new value');
        secrets.remove(root, 'PW');
        secrets.set(root, 'PW', VALUE);
        assert.deepStrictEqual(secrets.previewOrigins(root, 'PW'), [], 'but not a delete');
        assert.ok(!JSON.stringify(events).includes(VALUE));
        ok('nothing is allowed until the user says so, for this session or always, and a no is not asked again');
    }

    // ── redaction ────────────────────────────────────────────────────────
    {
        const r = new PageRedactor();
        assert.ok(!r.armed);
        const plain = { a: ['x', 1, null, { b: true }] };
        assert.strictEqual(r.deep(plain), plain);
        r.add('PW', VALUE);
        const L = '[secret:PW]';
        const json = JSON.stringify(VALUE).slice(1, -1);
        for (const s of [VALUE, json, JSON.stringify(json).slice(1, -1), encodeURIComponent(VALUE),
            encodeURIComponent(VALUE).toLowerCase().replace('fake', 'Fake').replace('day', 'dAy'), encodeURI(VALUE),
            new URLSearchParams({ v: VALUE }).toString().slice(2), 'Fake%26%22w%F6rd+dAy%2F9%2Bx',
            VALUE.replace('&', '&amp;').replace('"', '&quot;'), VALUE.replace('ö', '\\u00f6'), VALUE.replace(' ', '\n   '),
            Buffer.from(VALUE).toString('hex')]) {
            assert.strictEqual(r.string(`<${s}>`), `<${L}>`, s);
        }
        for (const pre of ['', 'u:', 'us:']) {
            const b = Buffer.from(pre + VALUE).toString('base64');
            assert.ok(r.string(b).includes(L), b);
        }
        const body = (s) => Buffer.from(s).toString('base64');
        const read = (s) => Buffer.from(s, 'base64').toString();
        const post = r.deep({ request: { postDataEntries: [{ bytes: body(`{"pw":"${json}","é":1}`) }] } });
        assert.strictEqual(read(post.request.postDataEntries[0].bytes), `{"pw":"${L}","é":1}`, 'a base64 body still decodes');
        assert.strictEqual(read(r.deep({ body: body(VALUE), base64Encoded: true }).body), L);
        assert.deepStrictEqual(r.deep({ [VALUE]: VALUE }), { [L]: L });
        const same = { deep: [{ body: body('nothing here'), base64Encoded: true }, 'Fake word'] };
        assert.strictEqual(r.deep(same), same, 'and what has none in it is the same object');
        r.add('PIN', '1234567890');
        assert.deepStrictEqual(r.deep([1234567890, 123]), ['[secret:PIN]', 123]);
        r.add('LONGER', `${VALUE}-and-more`);
        assert.strictEqual(r.string(`${VALUE}-and-more ${VALUE}`), `[secret:LONGER] ${L}`, 'the longest first');
        r.add('PW', 'a-newer-value');
        assert.strictEqual(r.string(`${VALUE} a-newer-value`), `${L} ${L}`, 'an old value may still be on a page');
        assert.deepStrictEqual(r.seenIn('FAKE&"WÖRD  day/9+X'), ['PW'], 'whatever case CSS drew it in');
        assert.doesNotThrow(() => new RegExp(pagePattern('.*+?^${}()|[]\\/-#&;%')));
        ok('a value is replaced however a page escaped it, base64 bodies still decode, and the rest is untouched');
    }

    // ── frames ───────────────────────────────────────────────────────────
    {
        for (const mask of [true, false]) {
            const got = [];
            const f = new Frames((op, p) => got.push([op, p.toString()]));
            const big = 'x'.repeat(70000);
            const all = Buffer.concat([frame(1, Buffer.from('hi'), mask), frame(9, Buffer.alloc(0), mask),
                frame(1, Buffer.from('y'.repeat(300)), mask), frame(1, Buffer.from(big), mask)]);
            for (let i = 0; i < all.length; i += 777) f.push(all.subarray(i, i + 777));
            assert.deepStrictEqual(got, [[1, 'hi'], [9, ''], [1, 'y'.repeat(300)], [1, big]]);
        }
        ok('WebSocket frames survive being cut up, masked or not, at every length');
    }

    // ── the whole way through ────────────────────────────────────────────
    const uses = new SecretUses();
    const events = [];
    uses.on('ask', p => events.push(['ask', p]));
    uses.on('resolved', p => events.push(['resolved', p]));
    let viewer = true;
    routes.init({ pool: { hasViewer: () => viewer }, secretAsks: { list: () => [] }, secretUses: uses, prefs: { forCwd: () => ({}) } });
    let down = false;
    const bridge = http.createServer((req, res) => {
        if (down) { req.socket.destroy(); return; }
        assert.strictEqual(req.headers.authorization, 'Bearer test-token');
        const url = new URL(req.url, 'http://x');
        const phone = req.headers['x-phone'] === '1';
        routes.handle(req, res, url, url.pathname, url.pathname.split('/').filter(Boolean), { remote: phone, secure: true });
    });
    await new Promise(r => bridge.listen(0, '127.0.0.1', r));
    const port = bridge.address().port;
    const logged = [];
    const realLog = console.log;
    console.log = (...a) => { logged.push(a.join(' ')); if (!String(a[0]).startsWith('[tgxcode]')) realLog(...a); };

    // The page: what it says about itself is set by each check below.
    const page = { origin: 'https://jobs.test', target: { field: 'password', max: -1 }, held: null, typed: [], calls: [],
        text: '', fields: [], maskWorks: true };
    const dbg = new EventEmitter();
    let attached = false;
    Object.assign(dbg, {
        attach() { attached = true; }, detach() { attached = false; }, isAttached: () => attached,
        sendCommand: async (method, params) => {
            page.calls.push(method);
            if (method === 'Runtime.addBinding') page.binding = params.name;
            if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'T1' } };
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'T1', securityOrigin: page.origin } } };
            if (method === 'Page.createIsolatedWorld') {
                assert.strictEqual(params.worldName, 'tgxcode-secret');
                dbg.emit('message', {}, 'Runtime.executionContextCreated', { context: { id: 7, name: params.worldName } });
                return { executionContextId: 7 };
            }
            if (method === 'Runtime.evaluate' && params.contextId === 7) {
                const e = params.expression;
                if (e === '__tgx.target()') return { result: { value: page.target } };
                if (e === '__tgx.value()') return { result: { value: page.held } };
                if (e === '__tgx.scan()') return { result: { value: { text: page.text, fields: page.fields } } };
                if (e.startsWith('__tgx.mask')) { page.calls.push(e); return { result: { value: page.maskWorks } }; }
                if (e.startsWith('__tgx.')) page.calls.push(e);
                return { result: {} };
            }
            if (method === 'Page.captureScreenshot') return { data: 'aW1hZ2U=' };
            if (method === 'Echo') return { echo: page.held, url: `https://jobs.test/?p=${encodeURIComponent(page.held)}` };
            if (method === 'Plain') return { echo: params };
            return {};
        },
    });
    const guest = { id: 1, debugger: dbg, getURL: () => 'https://jobs.test/', getTitle: () => 'Jobs', isDestroyed: () => false,
        insertText: async (t) => { page.typed.push(t); page.held = page.reformat ? page.reformat(t) : t; } };
    const cdp = new PreviewCdp({ guests: () => [guest], navigationRefusal: () => null, product: 'Chrome/126', sendKey() {} });
    previewAgent.register(await cdp.start(), { port });

    const raw = [];
    const start = (extra = []) => {
        const child = spawn(process.execPath, [path.join(__dirname, '..', 'bridge', 'preview-mcp.js'), '--port', String(port), ...extra],
            { cwd: CWD, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, TGXCODE_PLAYWRIGHT_MCP: STUB, TGXCODE_PREVIEW_ARM_WAIT_MS: '400' } });
        let buf = ''; let n = 0;
        const wait = new Map();
        child.stderr.on('data', c => raw.push(String(c)));
        child.stdout.on('data', (c) => {
            raw.push(String(c));
            buf += c;
            for (let i; (i = buf.indexOf('\n')) !== -1;) {
                const m = JSON.parse(buf.slice(0, i));
                buf = buf.slice(i + 1);
                if (wait.has(m.id)) { wait.get(m.id)(m.result); wait.delete(m.id); }
            }
        });
        const notify = (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
        const rpc = (method, params) => new Promise((r) => {
            const id = ++n; wait.set(id, r);
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });
        const call = async (name, args, meta) => {
            const r = await rpc('tools/call', { name, arguments: args, ...(meta ? { _meta: meta } : {}) });
            return { text: r.content[0].text, isError: !!r.isError };
        };
        const stop = () => new Promise((r) => { child.on('close', r); child.stdin.end(); child.kill(); });
        return { rpc, call, notify, stop, lastId: () => n };
    };
    const api = async (method, p, body, headers = {}) => {
        const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { Authorization: 'Bearer test-token', ...headers },
            body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json() };
    };
    const FILL = (extra = {}) => ['browser_fill_secret', { target: '#p', element: 'the password', name: 'SITE_PASSWORD', ...extra }];
    const waiting = () => until(() => uses.list()[0], 'an ask');

    const m = start(['--session', 'sess-1']);
    {
        const { tools } = await m.rpc('tools/list', {});
        assert.deepStrictEqual(tools.map(t => t.name), ['browser_type', 'browser_snapshot', 'browser_fill_secret']);
        assert.match(tools[1].description, /^A snapshot\. A password field that is filled reads \[password\]$/);
        assert.deepStrictEqual(Object.keys(tools[2].inputSchema.properties), ['element', 'target', 'name']);
        assert.deepStrictEqual(tools[2].inputSchema.required, ['target', 'name']);
        const big = { list: Array(50).fill({ s: 'ordinary “text”', n: 1.5 }) };
        assert.deepStrictEqual(JSON.parse((await m.call('cdp', { method: 'Plain', params: big })).text), { echo: big });
        await m.call('browser_type', { target: '#p', text: 'an ordinary word' });
        assert.deepStrictEqual(page.typed.splice(0), ['an ordinary word']);
        ok('the tool is listed beside Playwright\'s, and ordinary traffic passes through as it was');
    }

    // Refused, and nothing typed.
    {
        const refused = async (re, extra) => {
            const r = await m.call(...FILL(extra));
            assert.ok(r.isError, r.text);
            assert.match(r.text, re);
            assert.deepStrictEqual(page.typed, []);
        };
        await refused(/upper-case letters/, { name: 'nope' });
        await refused(/SITE_PASSWORD is not set for this project/);
        secrets.set(secrets.projectRoot(CWD), 'SITE_PASSWORD', VALUE);
        page.target = { problem: 'the element is a <input type=number>' };
        await refused(/type=number>\. A secret goes only into/);
        page.target = { problem: 'the field is in a frame from another site' };
        await refused(/frame from another site/);
        page.target = null;
        await refused(/could not be checked/);
        page.target = { field: 'password', max: -1 };
        page.origin = 'http://jobs.test';
        await refused(/only typed into an https page/);
        page.origin = '://';
        await refused(/only typed into an https page/);
        page.origin = 'https://jobs.test';
        await refused(/no element for \[secret:SITE_PASSWORD\]/, { target: '#missing' });
        await refused(/Playwright did not type into that element/, { target: '#silent' });
        viewer = false;
        await refused(/nobody is watching TGXCode/);
        viewer = true;
        assert.strictEqual(uses.list().length, 0);
        assert.strictEqual(events.length, 0, 'and none of those raised a card');
        ok('an unset name, a wrong field, an http page and an unattended run are each refused with nothing typed');
    }

    // The card, and the answer.
    {
        let r = m.call(...FILL());
        const ask = await waiting();
        assert.deepStrictEqual([ask.kind, ask.name, ask.origin, ask.field, ask.sessionId, ask.project],
            ['secret-use', 'SITE_PASSWORD', 'https://jobs.test', 'password', 'sess-1', CWD]);
        assert.deepStrictEqual(page.typed, [], 'nothing typed while it waits');
        const phone = { 'X-Phone': '1' };
        for (const [method, p, body] of [['POST', `/api/secrets/uses/${ask.id}/allow`, { scope: 'session' }],
            ['POST', `/api/secrets/uses/${ask.id}/deny`, {}], ['POST', '/api/secrets/preview/armed', { cwd: CWD }],
            ['POST', '/api/secrets/preview/resolve', { cwd: CWD, sessionId: 'sess-1', name: 'SITE_PASSWORD', origin: 'https://jobs.test' }],
            ['POST', '/api/secrets/preview/ask', { cwd: CWD, sessionId: 'sess-1', name: 'SITE_PASSWORD', origin: 'https://jobs.test' }],
            ['PUT', '/api/secrets/SITE_PASSWORD/origins', { cwd: CWD, origins: ['https://jobs.test'] }]]) {
            assert.strictEqual((await api(method, p, body, phone)).status, 403, p);
        }
        assert.strictEqual((await api('POST', `/api/secrets/uses/${ask.id}/allow`, { scope: 'forever' })).status, 400);
        assert.strictEqual((await api('POST', `/api/secrets/uses/${ask.id}/allow`, { scope: 'session' })).status, 200);
        r = await r;
        assert.deepStrictEqual(r, { text: 'Typed SITE_PASSWORD into the password field on https://jobs.test.', isError: false });
        assert.deepStrictEqual(page.typed.splice(0), [VALUE], 'the exact value, once');
        assert.strictEqual((await api('POST', `/api/secrets/uses/${ask.id}/allow`, { scope: 'session' })).status, 409);
        page.target = { field: 'text', max: 100 };
        assert.match((await m.call(...FILL())).text, /into the text field on/);
        assert.deepStrictEqual(page.typed.splice(0), [VALUE], 'and no second card in this session');
        page.target = { field: 'text', max: 10 };
        assert.match((await m.call(...FILL())).text, /takes at most 10 characters/);
        assert.deepStrictEqual(page.typed, []);
        page.target = { field: 'password', max: -1 };
        ok('the card names the site and the field, only the desk may answer, and then the value is typed');
    }

    // Reading it back.
    {
        const r = JSON.parse((await m.call('cdp', { method: 'Echo' })).text);
        assert.deepStrictEqual(r, { echo: '[secret:SITE_PASSWORD]', url: 'https://jobs.test/?p=[secret:SITE_PASSWORD]' });
        assert.strictEqual((await m.call('raw', { text: `x ${VALUE}` })).text, 'x [secret:SITE_PASSWORD]', 'the second pass');
        page.reformat = (t) => t.replace(/[^\w]/g, '-');
        assert.match((await m.call(...FILL())).text, /The page changed what was typed/);
        page.typed.length = 0;
        assert.strictEqual(JSON.parse((await m.call('cdp', { method: 'Echo' })).text).echo, '[secret:SITE_PASSWORD]', 'what the page made of it, too');
        page.reformat = null;
        page.held = VALUE;
        ok('what the page sends back is redacted before Playwright sees it');
    }

    // A password the user typed: bridge/preview-passwords.js, whose own test has the rest.
    {
        await m.call('cdp', { method: 'Page.addScriptToEvaluateOnNewDocument', params: { source: '', worldName: 'pw-world' } });
        dbg.emit('message', {}, 'Runtime.bindingCalled', { name: page.binding, payload: JSON.stringify(['f1', 'Users-own-1', true]) });
        page.held = 'Users-own-1';
        assert.strictEqual(JSON.parse((await m.call('cdp', { method: 'Echo' })).text).echo, '[password]');
        assert.match((await m.call('browser_type', { target: '#p', text: 'Users-own-1' })).text, /fill\('Users-own-1'\)/,
            'an agent\'s own typing reaches the page and its own answer unchanged');
        assert.deepStrictEqual(page.typed.splice(0), ['Users-own-1']);
        page.held = VALUE;
        assert.ok(!fs.readFileSync(path.join(TMP, 'seen.log'), 'utf8').includes('tgxcodePassword_'));
        ok('a password the user typed is masked for Playwright, and what the agent types itself is not');
    }

    // Pictures.
    {
        const shoot = (method = 'Page.captureScreenshot') => { page.calls.length = 0; return m.call('cdp', { method, params: {} }); };
        assert.deepStrictEqual(await shoot(), { text: '{"data":"aW1hZ2U="}', isError: false });
        assert.ok(!page.calls.some(c => c.startsWith('__tgx.mask')));
        page.fields = ['a name', VALUE, ''];
        assert.strictEqual((await shoot()).isError, false);
        assert.deepStrictEqual(page.calls.filter(c => /^__tgx|capture/.test(c)), ['__tgx.mask([1])', 'Page.captureScreenshot', '__tgx.unmask()']);
        page.maskWorks = false;
        assert.match((await shoot()).text, /could not be covered/);
        assert.ok(!page.calls.includes('Page.captureScreenshot') && page.calls.includes('__tgx.unmask()'));
        page.fields = [];
        page.text = `You typed ${VALUE.toUpperCase()}`;
        for (const method of ['Page.captureScreenshot', 'Page.printToPDF']) {
            assert.match((await shoot(method)).text, /not captured\. The page shows the value of SITE_PASSWORD/);
            assert.ok(!page.calls.includes(method));
        }
        page.text = '';
        for (const method of ['Page.startScreencast', 'Page.captureSnapshot']) {
            assert.match((await shoot(method)).text, /not available while a secret is in use/);
            assert.deepStrictEqual(page.calls, []);
        }
        ok('a field showing a secret is covered for a picture, and a page showing one as text is not captured');
    }

    // No, and a call taken back.
    {
        page.origin = 'https://jobs.test.evil.example';
        let r = m.call(...FILL());
        await api('POST', `/api/secrets/uses/${(await waiting()).id}/deny`, {});
        assert.match((await r).text, /was not typed into https:\/\/jobs\.test\.evil\.example: denied\. Do not ask again/);
        r = await m.call(...FILL());
        assert.match(r.text, /the user did not allow SITE_PASSWORD on/);
        assert.strictEqual(uses.list().length, 0, 'not asked twice');
        page.origin = 'https://other.test';
        m.call(...FILL());
        await waiting();
        m.notify('notifications/cancelled', { requestId: m.lastId() });
        await until(() => !uses.list().length, 'the card to go with the call');
        assert.strictEqual(events.at(-1)[1].outcome, 'cancelled');
        assert.deepStrictEqual(page.typed, []);
        page.origin = 'https://jobs.test';
        ok('a look-alike site is another site; a no holds; and a cancelled call takes its card down');
    }
    await m.stop();

    // Another process, the same page. Codex, which says whose call it is as it goes.
    {
        const c = start(['--session-from-call']);
        assert.strictEqual(JSON.parse((await c.call('cdp', { method: 'Echo' })).text).echo, '[secret:SITE_PASSWORD]',
            'a page still holding it is redacted for a process that never typed it');
        let r = c.call(...FILL(), { threadId: 'thread-9' });
        const ask = await waiting();
        assert.strictEqual(ask.sessionId, 'thread-9');
        await api('POST', `/api/secrets/uses/${ask.id}/allow`, { scope: 'always' });
        assert.ok(!(await r).isError);
        assert.deepStrictEqual(page.typed.splice(0), [VALUE]);
        const q = `/api/secrets?cwd=${encodeURIComponent(CWD)}`;
        assert.deepStrictEqual((await api('GET', q)).body.secrets[0].previewOrigins, ['https://jobs.test']);
        assert.ok(!('previewOrigins' in (await api('GET', q, null, { 'X-Phone': '1' })).body.secrets[0]), 'the desk\'s alone');
        const put = (origins) => api('PUT', '/api/secrets/SITE_PASSWORD/origins', { cwd: CWD, origins });
        assert.match((await put(['https://ok.test', 'https://*.com'])).body.error, /"https:\/\/\*\.com" is not a site/);
        assert.deepStrictEqual((await put(['https://*.jobs.test', 'https://*.jobs.test'])).body.previewOrigins, ['https://*.jobs.test']);
        page.origin = 'https://acme.jobs.test';
        r = await c.call(...FILL());
        assert.match(r.text, /^Typed SITE_PASSWORD .* on https:\/\/acme\.jobs\.test/);
        page.typed.length = 0;
        await c.stop();
        ok('a new process redacts what an old one typed, and Always and Settings allow without a card');
    }

    // The bridge cannot be asked what to redact.
    {
        down = true;
        const c = start(['--session', 'sess-2']);
        assert.match((await c.call('cdp', { method: 'Echo' })).text, /could not be asked which secrets/);
        down = false;
        assert.strictEqual(JSON.parse((await c.call('cdp', { method: 'Echo' })).text).echo, '[secret:SITE_PASSWORD]');
        await c.stop();
        ok('without the bridge the preview is refused rather than read unredacted, and works once it is back');
    }

    // ── nothing leaked ───────────────────────────────────────────────────
    {
        console.log = realLog;
        const re = new RegExp(pagePattern(VALUE));
        const seen = fs.readFileSync(path.join(TMP, 'seen.log'), 'utf8');
        assert.ok(seen.includes('tgxcode-secret-'), 'Playwright was given the placeholder');
        assert.ok(!seen.includes('"name":"tgxcode-secret"'), 'and never heard of our world in the page');
        // The one line that has it is the "second pass" check's own input.
        const lines = seen.split('\n').filter(l => re.test(l) && !l.includes('"name":"raw"'));
        assert.deepStrictEqual(lines, [], 'nothing Playwright saw has the value');
        assert.ok(!re.test(raw.join('')), 'nor anything the session was sent');
        assert.ok(!re.test(JSON.stringify(events)), 'nor any event');
        assert.ok(logged.some(l => /secret SITE_PASSWORD typed into https:\/\/jobs\.test by session sess-1/.test(l)));
        assert.ok(!logged.some(l => re.test(l)), 'nor the log, which says it was used');
        ok('the value is nowhere but the store and the page');
    }

    await cdp.stop();
    bridge.close();
    fs.rmSync(TMP, { recursive: true, force: true });
    console.log(`\n${pass} preview-secrets checks passed`);
    process.exit(0);
})().catch((err) => {
    process.stderr.write(`${err.stack || err}\n`);
    fs.rmSync(TMP, { recursive: true, force: true });
    process.exit(1);
});
