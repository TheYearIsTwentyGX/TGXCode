'use strict';

// The `preview` MCP server: Playwright MCP, pointed at the browser preview in
// the user's window instead of at a browser of its own.
//
// bridge/runner.js lists this file in a session's `--mcp-config` when
// `preview.agentControl` is on. It does five things:
//
//  1. **Starts Playwright MCP** — `npx -y @playwright/mcp@latest`, which is what
//     the user's own Playwright plugin runs — and passes MCP messages between it
//     and the session line by line, as they are but for (3) and (5). The package
//     can be overridden with TGXCODE_PLAYWRIGHT_MCP (a package spec, or a path to
//     a cli.js) for a pinned or offline copy.
//
//  2. **Relays its CDP connection** to the shell's endpoint (app/preview-cdp.js),
//     through a listener of our own on loopback. Playwright MCP reads its CDP
//     endpoint once, at start, and the shell's endpoint changes every time the
//     app starts or the setting is switched back on; a session that outlives
//     either would otherwise be holding a dead URL. The relay looks the endpoint
//     up again on every connection, in the file bridge/preview-agent.js keeps.
//
//  3. **Types secrets.** It adds one tool to Playwright's, `browser_fill_secret`,
//     which types a stored secret into a field without the agent seeing it, on a
//     site the user allowed. Being on both sides of Playwright is what makes that
//     possible: bridge/preview-secrets.js has how, and what is redacted on the way
//     back; bridge/secret-uses.js has which sites. A connection is refused when the
//     bridge cannot say what to redact, since the page may be holding a password an
//     earlier session typed.
//
//  4. **Masks password fields.** What the user types into one reaches Playwright as
//     `[password]`: bridge/preview-passwords.js.
//
//  5. **Keeps an agent's tabs straight.** `browser_tabs new` goes through the approval
//     open_in_preview has, and an agent with no page, or one that has lost a page, is
//     told so: bridge/preview-tabs.js.
//
// **No token is on a command line.** The relay's URL carries a token minted
// here, and it reaches Playwright MCP in its environment
// (PLAYWRIGHT_MCP_CDP_ENDPOINT), which only this user can read; the shell's token
// stays in the 0600 file. Neither is in the `--mcp-config` blob that `ps` shows.
// Nor is the endpoint set in the *session's* environment: the user's own
// Playwright server reads the same variable and would follow it into the preview.
//
// **When there is no preview to drive** — the setting is on but no desktop window
// has registered, or the window has closed — the relay still answers, as a
// browser that refuses every command with a sentence saying why. Playwright then
// fails with that sentence ("Protocol error (Browser.getVersion): …") rather than
// with "Unexpected status 503", which an agent can do nothing with.

require('./legacy-env');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');

const cfg = require('./config');
const previewAgent = require('./preview-agent');
const { PageRedactor, Connection, Frames, frame, newPlaceholder, label } = require('./preview-secrets');
const { Passwords, PasswordWatch, MASK } = require('./preview-passwords');
const { PageLog, refusedNewPage, parseTabs, ...TABS } = require('./preview-tabs');
const { nameProblem } = require('./secrets');
const { npxCommand } = require('./npx');
const { FrameReader, encodeFrame } = require('../app/preview-cdp');

function flag(name) {
    const i = process.argv.indexOf(`--${name}`);
    return i === -1 ? null : (process.argv[i + 1] || null);
}

const BRIDGE_PORT = Number(flag('port')) || 0;
const TOKEN = crypto.randomBytes(24).toString('hex');
// Whose session this is, for the card. Codex says so on each call instead
// (`--session-from-call`), for the reason bridge/mcp.js gives.
let SESSION_ID = flag('session') || null;
const SESSION_FROM_CALL = process.argv.includes('--session-from-call');

const UNAVAILABLE = 'TGXCode: there is no browser preview to drive. Agent control is on, but no '
    + 'TGXCode desktop window has it running — the app may be closed, or built before this '
    + 'existed. Tell the user; do not retry in a loop.';

const CANNOT_REDACT = 'TGXCode: the preview is not available right now. The app could not be asked which '
    + 'secrets to keep out of what the page sends back; it may be restarting. Try again in a moment.';

// ── the bridge ───────────────────────────────────────────────────────────

/** POST to the bridge: `{status, body}`, status 0 when it did not answer. */
function post(route, body, signal) {
    return new Promise((resolve) => {
        let token;
        try { token = fs.readFileSync(cfg.TOKEN_FILE, 'utf8').trim(); } catch { resolve({ status: 0, body: {} }); return; }
        const payload = Buffer.from(JSON.stringify({ cwd: process.cwd(), sessionId: SESSION_ID, ...body }));
        const gone = () => resolve({ status: 0, body: {} });
        const req = http.request({
            host: '127.0.0.1', port: BRIDGE_PORT, method: 'POST', path: route, signal,
            headers: {
                Authorization: `Bearer ${token}`, 'X-TGXCode-Client': '1',
                'Content-Type': 'application/json', 'Content-Length': payload.length,
            },
        }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('error', gone);
            res.on('end', () => {
                let parsed = {};
                try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) || {}; } catch { /* the status says it */ }
                resolve({ status: res.statusCode, body: parsed });
            });
        });
        req.on('error', gone);
        req.end(payload);
    });
}

const later = (ms) => new Promise(r => setTimeout(r, ms));

/** The same, waiting out a bridge that is restarting. */
async function postPatiently(route, body, ms, signal) {
    const started = Date.now();
    for (;;) {
        const r = await post(route, body, signal);
        if (r.status !== 0 || Date.now() - started > ms || (signal && signal.aborted)) return r;
        await later(Math.min(1000, ms / 4));
    }
}

const redactor = new PageRedactor();
const passwords = new Passwords();
const pages = new PageLog();
const pending = new Map();      // placeholder -> the fill it stands for
const ARM_WAIT_MS = Number(process.env.TGXCODE_PREVIEW_ARM_WAIT_MS) || 10_000;

/** Learn what must not come back from a page. False when the bridge cannot be asked. */
async function arm() {
    const r = await postPatiently('/api/secrets/preview/armed', {}, ARM_WAIT_MS);
    // A bridge from before this existed has typed nothing anywhere.
    if (r.status === 400 || r.status === 404) return true;
    if (r.status !== 200 || !r.body.values) return false;
    for (const [name, value] of Object.entries(r.body.values)) redactor.add(name, value);
    return true;
}

/** The value for one fill, on the site the relay found it going to. */
async function resolveFill(fill, { origin }) {
    const r = await post('/api/secrets/preview/resolve', { name: fill.name, origin });
    if (r.status === 200 && typeof r.body.value === 'string') return { value: r.body.value };
    if (r.status === 0) return { code: 'bridge', error: 'TGXCode did not answer; it may be restarting. Try again in a moment' };
    return { code: r.body.code || 'refused', error: r.body.error || `TGXCode refused it (HTTP ${r.status})` };
}

/** The shell's endpoint, or null. */
function shellEndpoint() {
    return BRIDGE_PORT ? previewAgent.read({ port: BRIDGE_PORT }) : null;
}

function authorised(req) {
    if (req.headers.origin) return false;
    const seg = String(req.url || '').split('?')[0].split('/')[1] || '';
    const a = Buffer.from(seg);
    const b = Buffer.from(TOKEN);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function rest(req) {
    return '/' + String(req.url || '').split('?')[0].split('/').slice(2).join('/');
}

/** GET a path on the shell's endpoint. Resolves with the parsed body, or null. */
function shellGet(ep, p) {
    return new Promise((resolve) => {
        const req = http.get({ host: ep.host, port: ep.port, path: `/${ep.token}${p}`, timeout: 3000 }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                if (res.statusCode !== 200) return resolve(null);
                try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { resolve(null); }
            });
        });
        req.on('timeout', () => { req.destroy(); resolve(null); });
        req.on('error', () => resolve(null));
    });
}

// ── the relay ────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
    const reply = (code, body) => {
        res.writeHead(code, { 'Content-Type': 'application/json; charset=UTF-8' });
        res.end(JSON.stringify(body));
    };
    if (!authorised(req)) return reply(403, { error: 'forbidden' });
    const p = rest(req).replace(/\/+$/, '');
    const ws = `ws://127.0.0.1:${server.address().port}/${TOKEN}/devtools/browser/tgxcode-preview`;
    if (p === '/json/version') {
        const ep = shellEndpoint();
        const v = ep && await shellGet(ep, '/json/version');
        // Either way the WebSocket comes back through here, so the endpoint is
        // looked up again at the moment Playwright connects.
        return reply(200, { ...(v || { Browser: 'TGXCode preview (unavailable)', 'Protocol-Version': '1.3' }), webSocketDebuggerUrl: ws });
    }
    if (p === '/json' || p === '/json/list') {
        const ep = shellEndpoint();
        return reply(200, (ep && await arm() && passwords.deep(redactor.deep(await shellGet(ep, '/json/list')))) || []);
    }
    return reply(404, { error: 'not found' });
});

server.on('upgrade', async (req, socket, head) => {
    if (!authorised(req) || !/^\/devtools\/browser(\/|$)/.test(rest(req))) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
    }
    socket.on('error', () => socket.destroy());
    if (!shellEndpoint()) return refuseAsBrowser(req, socket, UNAVAILABLE);
    if (!await arm()) return refuseAsBrowser(req, socket, CANNOT_REDACT);
    const ep = shellEndpoint();
    if (!ep) return refuseAsBrowser(req, socket, UNAVAILABLE);
    const upstream = net.connect({ host: ep.host, port: ep.port });
    let linked = false;
    upstream.once('connect', () => {
        linked = true;
        // The request line and Host are the shell's; the rest of the handshake —
        // the key, the version — is Playwright's own, passed through untouched.
        const lines = [`GET /${ep.token}/devtools/browser/tgxcode-preview HTTP/1.1`, `Host: 127.0.0.1:${ep.port}`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
            const k = req.rawHeaders[i];
            if (/^(host|origin)$/i.test(k)) continue;
            lines.push(`${k}: ${req.rawHeaders[i + 1]}`);
        }
        upstream.write(lines.join('\r\n') + '\r\n\r\n');
        const conn = join(socket, upstream, head);
        socket.on('close', () => { conn.close(); upstream.destroy(); });
        socket.on('end', () => upstream.end());
        upstream.on('close', () => { conn.close(); socket.destroy(); });
        upstream.on('end', () => socket.end());
    });
    // Never connected: the file names a window that is not there any more.
    upstream.once('error', () => {
        if (linked) socket.destroy();
        else if (!socket.destroyed) refuseAsBrowser(req, socket, UNAVAILABLE);
    });
    socket.on('error', () => upstream.destroy());
});

/**
 * Carry the WebSocket between Playwright (`socket`) and the shell (`upstream`), a
 * message at a time, through a Connection. The shell's answer to the handshake
 * goes back as it is.
 */
function join(socket, upstream, head) {
    const bytes = (m) => (Buffer.isBuffer(m) ? m : Buffer.from(JSON.stringify(m)));
    const conn = new Connection({
        redactor, passwords, Watch: PasswordWatch, pending, resolve: resolveFill,
        toPage: (m) => { if (upstream.writable) upstream.write(frame(0x1, bytes(m), true)); },
        toClient: (m) => { if (socket.writable) socket.write(frame(0x1, bytes(m), false)); },
    });
    const guard = (reader) => (chunk) => { try { reader.push(chunk); } catch { socket.destroy(); upstream.destroy(); } };
    const fromClient = guard(new Frames((op, payload) => {
        if (op === 0x1) { pages.fromClient(payload); conn.fromClient(payload); }
        else if (upstream.writable) upstream.write(frame(op, payload, true));
    }));
    const fromPage = guard(new Frames((op, payload) => {
        if (op === 0x1) { pages.fromPage(payload); conn.fromPage(payload); }
        else if (socket.writable) socket.write(frame(op, payload, false));
    }));
    pages.connected();
    let hello = Buffer.alloc(0);
    upstream.on('data', (chunk) => {
        if (!hello) return fromPage(chunk);
        hello = Buffer.concat([hello, chunk]);
        const end = hello.indexOf('\r\n\r\n');
        if (end === -1) return;
        socket.write(hello.subarray(0, end + 4));
        const rest = hello.subarray(end + 4);
        hello = null;
        if (rest.length) fromPage(rest);
    });
    if (head && head.length) fromClient(head);
    socket.on('data', fromClient);
    return conn;
}

/** Accept the WebSocket and answer every command with `why`. See the header. */
function refuseAsBrowser(req, socket, why) {
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const reader = new FrameReader((op, payload) => {
        if (op === 0x8) { socket.end(); return; }
        if (op !== 0x1) return;
        let msg;
        try { msg = JSON.parse(payload.toString('utf8')); } catch { return; }
        if (typeof msg.id !== 'number') return;
        const out = { id: msg.id, error: { code: -32000, message: why } };
        if (msg.sessionId) out.sessionId = msg.sessionId;
        socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(out))));
    });
    socket.on('data', (c) => { try { reader.push(c); } catch { socket.destroy(); } });
    socket.on('error', () => socket.destroy());
}

/** A tool's result that is a sentence. */
const say = (text, isError = false) => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) });

// ── browser_tabs ─────────────────────────────────────────────────────────

const ATTACH_MS = 3000;     // how long Playwright may take to attach to a page that has just opened

/** The shell's list of the preview's pages, the one on screen first, or null when it did not say. */
async function openPages() {
    const ep = shellEndpoint();
    const list = ep && await shellGet(ep, '/json/list');
    return Array.isArray(list) ? list : null;
}

/**
 * browser_tabs `new`: open_in_preview by another name, so that the user is asked just the
 * same, and then the page is selected. `tabs(args)` runs Playwright's browser_tabs.
 */
async function newTab(args, tabs, signal) {
    const url = typeof args.url === 'string' ? args.url.trim() : '';
    if (!url) return say(TABS.NEW_NEEDS_URL, true);
    if (args.isolatedContext && args.isolatedContext !== 'default') return say(TABS.NO_ISOLATED, true);
    const r = await post('/api/preview/open', { url }, signal);
    if (r.status === 0) return say('Not opened: TGXCode did not answer; it may be restarting. Try again in a moment.', true);
    if (r.body.outcome === 'waiting') return say(r.body.error || 'Waiting for the user to answer.');
    if (!r.body.ok) return say(r.body.error || `Not opened (HTTP ${r.status}).`, true);

    const until = Date.now() + ATTACH_MS;
    for (;;) {
        const listed = parseTabs(await tabs({ action: 'list' }));
        const on = ((await openPages()) || [])[0];
        const at = (want) => want && listed.filter(t => t.url === want).at(-1);
        const tab = at(r.body.url) || at(url) || at(on && passwords.deep(redactor.deep(on.url)));
        if (tab) return tabs({ action: 'select', index: tab.index });
        if (Date.now() > until || (signal && signal.aborted)) break;
        await later(200);
    }
    return say(`Opened ${r.body.url || url} in the user's preview. It is not listed yet: use browser_tabs to list the pages, then select it.`);
}

// ── browser_fill_secret ──────────────────────────────────────────────────

const FILL = 'browser_fill_secret';
const ASK_RETRY_MS = 90_000;
const TYPE_ONLY = ['text', 'submit', 'slowly'];

/** Our tool, made from Playwright's browser_type so it names an element the same way. */
function fillTool(type) {
    const schema = type.inputSchema || {};
    const properties = Object.fromEntries(Object.entries(schema.properties || {}).filter(([k]) => !TYPE_ONLY.includes(k)));
    return {
        name: FILL,
        title: 'Type a secret',
        description: 'Type one of this project\'s secrets (request_secret, list_secrets) into a field without '
            + 'seeing it. Use this for a password; never put one in browser_type. Works on a password or text '
            + 'input or a textarea, replaces what is in it, and does not press Enter. The first time on each site '
            + 'the user is asked, and this waits for their answer. The page\'s answers have the value replaced '
            + `with [secret:NAME], or ${MASK} in a password field; do not try to read it back.`,
        inputSchema: {
            ...schema,
            properties: { ...properties, name: { type: 'string', description: 'The secret\'s name, e.g. SITE_PASSWORD' } },
            required: [...(schema.required || []).filter(k => !TYPE_ONLY.includes(k)), 'name'],
        },
        ...(type.annotations ? { annotations: { ...type.annotations, title: 'Type a secret' } } : {}),
    };
}

/**
 * One call of it. `type(args)` runs Playwright's browser_type and resolves with its
 * result. Returns the tool's result.
 */
async function fillSecret(args, type, signal) {
    const { name, ...rest } = args || {};
    const problem = nameProblem(name);
    if (problem) return say(problem, true);
    if (!SESSION_ID) return say('this session does not know its own id, so the user cannot be asked', true);
    for (const k of TYPE_ONLY) delete rest[k];

    for (let asked = false; ; asked = true) {
        const placeholder = newPlaceholder();
        const fill = { name, outcome: null, over: false };
        pending.set(placeholder, fill);
        let result;
        try { result = await type({ ...rest, text: placeholder }); } finally {
            fill.over = true;
            pending.delete(placeholder);
        }
        const o = fill.outcome;
        if (!o) {
            // Playwright never got as far as typing: no such element, or not editable.
            const why = ((result && result.content) || []).map(c => c.text || '').join('\n').replaceAll(placeholder, label(name));
            return say(result && result.isError ? why
                : `${name} was not typed: Playwright did not type into that element. Check what the field holds before going on.`, true);
        }
        if (o.typed) {
            return say(`Typed ${name} into the ${o.field} field on ${o.origin}.${o.changed
                ? ' The page changed what was typed, so the field does not hold exactly the secret. Check whether the page says why.' : ''}`);
        }
        if (o.code !== 'ask' || asked) return say(`${name} was not typed: ${o.error}.`, true);
        const r = await postPatiently('/api/secrets/preview/ask', { name, origin: o.origin, field: o.field }, ASK_RETRY_MS, signal);
        if (!r.body.allowed) {
            return say(`${name} was not typed into ${o.origin}: ${r.body.reason || r.body.error || 'TGXCode did not answer'}. `
                + 'Do not ask again unless the user says to.', true);
        }
    }
}

/**
 * MCP between the session and Playwright, a line at a time. Everything passes
 * through unchanged except: our own tool and two actions of browser_tabs, which
 * Playwright never hears of; a call that failed for want of a page
 * (bridge/preview-tabs.js); and a secret's value, which should not be in an answer by
 * now and is looked for again.
 */
function proxyMcp(child, input = process.stdin, output = process.stdout) {
    const lists = new Set();        // ids of tools/list requests
    const ours = new Map();         // id of a call we made ourselves -> its resolve
    const answering = new Map();    // id of a call answered here -> AbortController
    const calls = new Map();        // id of a call passed on -> {line, name, args, at, refusals}
    let n = 0;
    const write = (line) => { if (child.stdin.writable) child.stdin.write(`${line}\n`); };
    const toSession = (m) => output.write(`${JSON.stringify(redactor.deep(m))}\n`);
    child.stdin.on('error', () => { /* it exited; its exit is ours */ });

    /** Run one of Playwright's own tools, and resolve with its result. */
    const playwright = (name, args) => new Promise((resolve) => {
        const id = `tgxcode-${++n}`;
        ours.set(id, (m) => resolve(m.result
            || say(String((m.error && m.error.message) || 'Playwright refused it'), true)));
        write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }));
    });

    /** A tool's result, with what closed since the last one. */
    const withLost = (m) => {
        const lost = m.result && Array.isArray(m.result.content) && pages.takeLost();
        if (!lost) return m;
        return { ...m, result: { ...m.result, content: [...m.result.content, { type: 'text', text: passwords.deep(lost) }] } };
    };

    /** Answer a call here. `run(signal)` resolves with the result. */
    const answer = (id, run) => {
        const stop = new AbortController();
        answering.set(id, stop);
        run(stop.signal)
            .catch(err => say(`Not done: ${err.message}`, true))
            .then((result) => { if (answering.delete(id)) toSession(withLost({ jsonrpc: '2.0', id, result })); });
    };

    const send = (id, call) => {
        call.refusals = pages.refusals;
        calls.set(id, call);
        write(call.line);
    };

    /**
     * A call that Playwright failed because it had no page and could not open one. It did
     * nothing else first, so it can be sent again once there is a page. Not
     * browser_run_code_unsafe, whose own code may have asked for the page half way through.
     */
    const wantedPage = (call, m) => refusedNewPage(m.result) && pages.refusals > call.refusals
        && call.name !== 'browser_run_code_unsafe';

    const withoutPage = async (id, call, m) => {
        calls.set(id, call);        // still going, so that it can be cancelled
        const open = await openPages();
        const wait = open && open.length > 0;
        if (wait && Date.now() - call.at < ATTACH_MS) {
            await later(200);
            if (calls.has(id)) send(id, call);
            return;
        }
        if (!calls.delete(id)) return;
        const listing = call.name === 'browser_tabs' && call.args.action === 'list';
        toSession(withLost(open ? { ...m, result: say(wait ? TABS.NOT_READY : TABS.NO_PAGES, wait || !listing) } : m));
    };

    readline.createInterface({ input }).on('line', (line) => {
        let m = null;
        try { m = JSON.parse(line); } catch { /* Playwright's to answer */ }
        const p = (m && m.params) || {};
        if (m && m.method === 'tools/list') lists.add(m.id);
        if (m && m.method === 'tools/call') {
            if (SESSION_FROM_CALL && p._meta && typeof p._meta.threadId === 'string' && p._meta.threadId) SESSION_ID = p._meta.threadId;
            const args = p.arguments || {};
            if (p.name === FILL) return answer(m.id, (signal) => fillSecret(args, (a) => playwright('browser_type', a), signal));
            if (p.name === 'browser_tabs' && args.action === 'close') return answer(m.id, async () => say(TABS.NO_CLOSE, true));
            if (p.name === 'browser_tabs' && args.action === 'new') {
                return answer(m.id, (signal) => newTab(args, (a) => playwright('browser_tabs', a), signal));
            }
            return send(m.id, { line, name: p.name, args, at: Date.now() });
        }
        if (m && m.method === 'notifications/cancelled') {
            calls.delete(p.requestId);
            if (answering.has(p.requestId)) {
                // The card goes with the request, and a cancelled call gets no answer.
                answering.get(p.requestId).abort();
                answering.delete(p.requestId);
                return;
            }
        }
        write(line);
    }).on('close', () => child.stdin.end());

    readline.createInterface({ input: child.stdout }).on('line', (line) => {
        let m;
        try { m = JSON.parse(line); } catch { output.write(`${redactor.string(line)}\n`); return; }
        const isAnswer = m.method === undefined;
        if (isAnswer && ours.has(m.id)) { ours.get(m.id)(m); ours.delete(m.id); return; }
        if (isAnswer && lists.delete(m.id) && m.result && Array.isArray(m.result.tools)) {
            const tool = (name) => m.result.tools.find(x => x.name === name);
            const t = tool('browser_type');
            if (t) m.result.tools.push(fillTool(t));
            const snap = tool('browser_snapshot');
            if (snap) snap.description = `${snap.description || ''}. A password field that is filled reads ${MASK}`.replace(/^\. /, '');
            const tabs = tool('browser_tabs');
            if (tabs) tabs.description = TABS.TABS_DESCRIPTION;
            toSession(m);
            return;
        }
        const call = isAnswer && calls.get(m.id);
        if (call) {
            calls.delete(m.id);
            if (wantedPage(call, m)) { withoutPage(m.id, call, m); return; }
        }
        const full = call ? withLost(m) : m;
        const out = redactor.deep(full);
        output.write(out === m ? `${line}\n` : `${JSON.stringify(out)}\n`);
    });
}

// ── Playwright MCP ───────────────────────────────────────────────────────

/** [command, args, env] for Playwright MCP. */
function playwrightCommand(env = process.env) {
    const spec = env.TGXCODE_PLAYWRIGHT_MCP || '@playwright/mcp@latest';
    if (/\.(c|m)?js$/.test(spec)) return [process.execPath, [spec], env];
    // npx beside the node running us: a login shell has none on PATH (bridge/launch.sh).
    const beside = path.join(path.dirname(process.execPath), process.platform === 'win32' ? 'npx.cmd' : 'npx');
    // From a bundle, the npx that shipped with it: bridge/npx.js.
    const run = npxCommand(['-y', spec], { env, fallback: fs.existsSync(beside) ? beside : 'npx' });
    return [run.cmd, run.args, run.env];
}

/** The environment Playwright MCP gets: ours, minus its own settings, plus the relay. */
function playwrightEnv(endpoint, env = process.env) {
    const out = {};
    for (const [k, v] of Object.entries(env)) {
        // Headless, a user data dir, an extension: all about a browser of its own,
        // and some of them would make it launch one instead of connecting.
        if (!k.startsWith('PLAYWRIGHT_MCP_')) out[k] = v;
    }
    out.PLAYWRIGHT_MCP_CDP_ENDPOINT = endpoint;
    return out;
}

function main() {
    server.listen(0, '127.0.0.1', () => {
        const endpoint = `http://127.0.0.1:${server.address().port}/${TOKEN}`;
        const [cmd, args, env] = playwrightCommand();
        const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'inherit'], env: playwrightEnv(endpoint, env) });
        if (child.stdout) proxyMcp(child);
        child.on('error', (err) => {
            process.stderr.write(`[preview] could not start Playwright MCP (${cmd}): ${err.message}\n`);
            process.exit(1);
        });
        const done = (code, signal) => process.exit(code == null ? (signal ? 1 : 0) : code);
        // 'close' comes once its last answers have been passed on. A process it left
        // behind holding the pipe would keep that from ever coming.
        child.on('close', done);
        child.on('exit', (code, signal) => setTimeout(done, 1000, code, signal));
        for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
            process.on(sig, () => { try { child.kill(sig); } catch { /* gone */ } });
        }
    });
}

if (require.main === module) main();

module.exports = { playwrightCommand, playwrightEnv, server, TOKEN, UNAVAILABLE, CANNOT_REDACT, fillTool };
