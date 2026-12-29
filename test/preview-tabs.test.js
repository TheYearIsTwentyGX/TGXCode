'use strict';

// Several preview pages for one agent (bridge/preview-tabs.js), through the real
// bridge/preview-mcp.js and the real shell endpoint (app/preview-cdp.js) over fake guests.
// Playwright is a stub that does the three things the real one gets wrong here, each seen
// with @playwright/mcp 0.0.88: it opens a page of its own when it has none, it needs a
// moment to notice one that has just opened, and it never comes back from a close.
//
// **Its own XDG_DATA_HOME**, so the token and the endpoint file are throwaways.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-preview-tabs-'));
process.env.XDG_DATA_HOME = TMP;
fs.mkdirSync(path.join(TMP, 'tgxcode'), { recursive: true });
fs.writeFileSync(path.join(TMP, 'tgxcode', 'token'), 'test-token\n');

const cfg = require('../bridge/config');
assert.ok(cfg.STATE_DIR.startsWith(TMP), `refusing to run: ${cfg.STATE_DIR}`);
const previewAgent = require('../bridge/preview-agent');
const T = require('../bridge/preview-tabs');
const { PreviewCdp } = require('../app/preview-cdp');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const later = (ms) => new Promise(r => setTimeout(r, ms));

const STUB = path.join(TMP, 'stub-playwright.js');
fs.writeFileSync(STUB, `
const fs = require('fs'); const http = require('http');
const log = (s) => fs.appendFileSync(${JSON.stringify(path.join(TMP, 'seen.log'))}, s + '\\n');
let ws = null, n = 0, tabs = [], current = null; const wait = new Map();
const get = (u) => new Promise((r) => http.get(u, (x) => { let b = ''; x.on('data', c => b += c); x.on('end', () => r(JSON.parse(b))); }));
const send = (method, params, sessionId) => new Promise((r) => { const id = ++n; wait.set(id, r); ws.send(JSON.stringify({ id, method, params, sessionId })); });
async function connect() {
  if (ws) return;
  tabs = []; current = null;
  ws = new WebSocket((await get(process.env.PLAYWRIGHT_MCP_CDP_ENDPOINT + '/json/version')).webSocketDebuggerUrl);
  let first = true;
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data), p = m.params || {};
    if (wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); }
    const add = () => { tabs.push({ s: p.sessionId, url: p.targetInfo.url, title: p.targetInfo.title }); current = current || tabs.at(-1); };
    if (m.method === 'Target.attachedToTarget') first ? add() : setTimeout(add, 300);
    if (m.method === 'Target.detachedFromTarget') { tabs = tabs.filter(t => t.s !== p.sessionId); if (current && current.s === p.sessionId) current = tabs[0] || null; }
  };
  ws.onclose = () => { ws = null; };
  await new Promise(r => { ws.onopen = r; });
  await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  first = false;
}
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
const text = (t, isError) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) });
const list = () => '### Result\\n' + tabs.map((t, i) => '- ' + i + ': ' + (t === current ? '(current) ' : '') + '[' + t.title + '](' + t.url + ')').join('\\n');
require('readline').createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line); log(line);
  if (m.method === 'tools/list') return reply(m.id, { tools: [{ name: 'browser_tabs', description: 'x', inputSchema: { type: 'object' } }] });
  if (m.method !== 'tools/call') return m.id && reply(m.id, {});
  const a = m.params.arguments, name = m.params.name;
  try {
    if (name === 'drop') { if (ws) ws.close(); await new Promise(r => setTimeout(r, 50)); return reply(m.id, text('dropped')); }
    await connect();
    if (name === 'browser_tabs' && a.action === 'close') return;
    if (name === 'browser_tabs' && a.action === 'select') { current = tabs[a.index]; return reply(m.id, text(list())); }
    if (!current) {
      const r = await send('Target.createTarget', { url: 'about:blank' });
      throw new Error('browserBackend.callTool: Protocol error (Target.createTarget): ' + (r.error ? r.error.message : 'IT WAS ALLOWED'));
    }
    if (name === 'fail') throw new Error('Error: Protocol error (Target.createTarget): TGXCode: said by the page');
    reply(m.id, text(name === 'browser_tabs' ? list() : 'on ' + current.url));
  } catch (e) { reply(m.id, text('### Error\\nError: ' + e.message, true)); }
});
`);

(async () => {
    // ── reading what Playwright lists ────────────────────────────────────
    {
        const r = (text, isError) => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) });
        assert.deepStrictEqual(T.parseTabs(r('### Result\n- 0: [A [b](c)](https://a.test/x)\n- 1: (current) [](https://b.test/(y))\n'
            + '### Open tabs\n- 0: [A](https://a.test/x)\n### Page\n- Page URL: https://b.test/')),
        [{ index: 0, url: 'https://a.test/x' }, { index: 1, url: 'https://b.test/(y)' }]);
        assert.deepStrictEqual(T.parseTabs(undefined), []);
        const refusal = 'Protocol error (Target.createTarget): TGXCode: an agent cannot open a page here.';
        assert.ok(T.refusedNewPage(r(refusal, true)));
        assert.ok(!T.refusedNewPage(r(refusal)), 'a page that only says so is not a refusal');
        ok('the tabs are read out of what browser_tabs says');
    }

    const guests = [];
    let nextId = 0;
    const cdp = new PreviewCdp({ guests: () => guests, navigationRefusal: () => null, product: 'Chrome/126', sendKey() {} });
    const open = async (url, title = 'Page') => {
        const id = ++nextId;
        const dbg = new EventEmitter();
        let attached = false;
        Object.assign(dbg, {
            attach() { attached = true; }, detach() { attached = false; }, isAttached: () => attached,
            sendCommand: async (m) => (m === 'Target.getTargetInfo' ? { targetInfo: { targetId: `REAL-${id}` } } : {}),
        });
        const g = { id, url, debugger: dbg, getURL: () => g.url, getTitle: () => title, isDestroyed: () => false };
        guests.unshift(g);
        await cdp.guestChanged(g);
        return g;
    };
    const close = (g) => { guests.splice(guests.indexOf(g), 1); cdp.guestGone(g); };

    // The bridge: nothing to redact but one secret, and /api/preview/open as told.
    const asked = [];
    let onOpen = null;
    const bridge = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', async () => {
            let out = { status: 200, body: { values: { SITE_KEY: 'hunter2hunter2' } } };
            if (req.url === '/api/preview/open') { asked.push(JSON.parse(raw)); out = await onOpen(asked.at(-1)); }
            res.writeHead(out.status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(out.body));
        });
    });
    await new Promise(r => bridge.listen(0, '127.0.0.1', r));
    const port = bridge.address().port;
    previewAgent.register(await cdp.start(), { port });

    const child = spawn(process.execPath, [path.join(__dirname, '..', 'bridge', 'preview-mcp.js'), '--port', String(port), '--session', 'me'],
        { cwd: TMP, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, TGXCODE_PLAYWRIGHT_MCP: STUB } });
    const waiting = new Map();
    let n = 0;
    require('readline').createInterface({ input: child.stdout }).on('line', (line) => {
        const m = JSON.parse(line);
        if (waiting.has(m.id)) { waiting.get(m.id)(m.result); waiting.delete(m.id); }
    });
    const rpc = (method, params) => new Promise((r) => {
        waiting.set(++n, r);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`);
    });
    const call = async (name, args = {}) => {
        const r = await rpc('tools/call', { name, arguments: args });
        return { text: r.content.map(c => c.text).join('\n'), isError: Boolean(r.isError) };
    };
    const list = () => call('browser_tabs', { action: 'list' });
    const seen = () => fs.readFileSync(path.join(TMP, 'seen.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
        .filter(m => m.method === 'tools/call').map(m => m.params);

    {
        const { tools } = await rpc('tools/list', {});
        assert.strictEqual(tools[0].description, T.TABS_DESCRIPTION);
        assert.deepStrictEqual(await list(), { text: T.NO_PAGES, isError: false });
        assert.deepStrictEqual(await call('browser_snapshot'), { text: T.NO_PAGES, isError: true });
        ok('with no page, a list says so and anything else is an error that says so');
    }

    const a = await open('https://a.test/form', 'A');
    {
        // Playwright has not noticed it yet.
        const r = await list();
        assert.deepStrictEqual(r, { text: '### Result\n- 0: (current) [A](https://a.test/form)', isError: false });
        await open('https://b.test/form', 'B');
        await later(350);
        assert.match((await list()).text, /0: \(current\) \[A\].*\n- 1: \[B\]\(https:\/\/b\.test\/form\)$/);
        ok('a call sent before Playwright has the new page is sent again, and both pages are listed');
    }

    {
        const before = seen().length;
        assert.match((await call('fail')).text, /said by the page/);
        assert.strictEqual(seen().length, before + 1, 'sent once: only the relay can say a page was refused');
        ok('a page\'s own words cannot have a call run twice');
    }

    {
        const before = seen().length;
        assert.deepStrictEqual(await call('browser_tabs', { action: 'close', index: 0 }), { text: T.NO_CLOSE, isError: true });
        assert.strictEqual(seen().length, before, 'Playwright never hears of it');
        ok('close is refused at once');
    }

    // ── new ──────────────────────────────────────────────────────────────
    {
        assert.deepStrictEqual(await call('browser_tabs', { action: 'new' }), { text: T.NEW_NEEDS_URL, isError: true });
        assert.deepStrictEqual(await call('browser_tabs', { action: 'new', url: 'https://c.test/', isolatedContext: 'x' }),
            { text: T.NO_ISOLATED, isError: true });
        assert.strictEqual(asked.length, 0);

        onOpen = async () => ({ status: 202, body: { ok: false, outcome: 'waiting', error: 'Waiting for the user to approve c.test.' } });
        assert.deepStrictEqual(await call('browser_tabs', { action: 'new', url: 'https://c.test/' }),
            { text: 'Waiting for the user to approve c.test.', isError: false });
        assert.strictEqual(asked[0].url, 'https://c.test/');
        assert.strictEqual(asked[0].sessionId, 'me');
        onOpen = async () => ({ status: 403, body: { ok: false, outcome: 'denied', error: 'Not opened: the user denied c.test for agent control.' } });
        assert.deepStrictEqual(await call('browser_tabs', { action: 'new', url: 'https://c.test/' }),
            { text: 'Not opened: the user denied c.test for agent control.', isError: true });
        assert.strictEqual(guests.length, 2);

        // Allowed, and the site sent it on somewhere else.
        onOpen = async () => { await open('https://c.test/welcome', 'C'); return { status: 200, body: { ok: true, outcome: 'opened', url: 'https://c.test/welcome' } }; };
        const r = await call('browser_tabs', { action: 'new', url: 'https://c.test/' });
        assert.match(r.text, /- 2: \(current\) \[C\]\(https:\/\/c\.test\/welcome\)/);
        assert.ok(!seen().some(c => c.name === 'browser_tabs' && c.arguments.action === 'new'));
        ok('new goes through the user\'s approval, and selects the page once it is there');
    }

    // ── pages that go ────────────────────────────────────────────────────
    {
        await call('drop');
        assert.doesNotMatch((await list()).text, /Closed in the preview/, 'a new connection finds the same pages');

        await call('drop');
        close(a);
        const gone = await list();
        assert.match(gone.text, /Closed in the preview since your last call:\n- https:\/\/a\.test\/form\nAnything typed there is lost/,
            'one that went while nobody was connected');
        assert.doesNotMatch((await list()).text, /Closed in the preview/, 'said once');

        guests[0].debugger.emit('message', {}, 'Page.frameNavigated', { frame: { id: 'REAL-3', loaderId: 'L', url: 'https://c.test/apply?k=hunter2hunter2' } });
        await later(30);
        for (const g of [...guests]) close(g);
        await later(30);
        const r = await list();
        assert.ok(!r.isError);
        assert.ok(r.text.startsWith(T.NO_PAGES));
        assert.match(r.text, /- https:\/\/b\.test\/form\n/);
        assert.match(r.text, /- https:\/\/c\.test\/apply\?k=\[secret:SITE_KEY\]\n/, 'where it had got to, with a secret kept out');
        ok('a page that closed is reported once, with where it was, and a reconnection is not a close');
    }

    child.kill();
    await cdp.stop();
    bridge.close();
    fs.rmSync(TMP, { recursive: true, force: true });
    console.log(`\n${pass} preview-tabs checks passed`);
    process.exit(0);
})().catch((err) => { console.error(err); fs.rmSync(TMP, { recursive: true, force: true }); process.exit(1); });
