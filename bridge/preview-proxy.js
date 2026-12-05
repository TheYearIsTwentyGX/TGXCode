'use strict';

// A dev server on this machine, opened on the phone: `https://5173.tgxcode.com/…`
// arrives through the Cloudflare tunnel like every other request, and the Host
// says which local port it is for. This file answers those Hosts, and nothing
// else in the bridge ever sees them.
//
// It is the first thing in the bridge that relays requests to somebody else's
// code on behalf of a caller off this machine, so most of it is rules about what
// may be relayed. Each one closes a specific hole:
//
// **Only dev servers.** A port is reachable while the board shows it as a
// session's dev server *and* it answered as HTTP (bridge/overview.js
// liveDevServers, the same chips the phone draws), or while a project command
// that declares `web: true` is running on it. Everything else on the machine —
// a database a session happens to hold, an admin port, DevBrowser — is not, and
// some ports are refused even if they get on that list: this bridge and every
// development bridge, the desktop preview's CDP endpoint, and anything held by a
// process devservers.js protects (a bridge, `claude`, the preview relay). A port
// that is not reachable answers 404 to a caller with a cookie for it.
//
// **Its own credential, never the bridge's.** A page on a dev server is code
// the phone's user did not write line by line, running in a WebView. It must
// not be handed the bridge token, so the bridge token is not what gets in: the
// phone trades it once for a ticket (POST /api/preview/proxy/ticket, one use,
// a minute), opens `/__tgx/enter?t=…` on the subdomain, and gets back a cookie
// that names that one host and port and nothing else. The cookie is
// `__Host-`-prefixed, so a page on a *sibling* subdomain cannot plant one with a
// Domain attribute, and its key is derived from the bridge token, so rotating
// the token revokes every one. A request that carries the bridge token anyway
// is refused outright rather than stripped: nothing legitimate sends it here.
//
// **No shared cache.** Cloudflare caches by extension and ignores cookies in
// its key, so an authenticated `/src/main.js` could be served to anyone who asks
// for the same URL. Every response leaves here `Cache-Control: private,
// no-store`, whatever the dev server said, and the CDN-specific headers a dev
// server could use to override that are overwritten too. docs/remote.md has the
// Cache Rule that is the second layer.
//
// **What the dev server sees** is a request for `localhost:<port>`, because Vite
// and Next refuse a Host they do not recognise, and nothing about the phone: the
// forwarding headers and Cloudflare's are dropped, and so are this file's cookie
// and the bridge's. Redirects and cookies coming back are pointed at the
// subdomain. Bodies are not rewritten; a page that hard-codes `localhost:5173`
// for its HMR socket loses live reload and still works.
//
// **WebSockets** go through upgrade(), under the same gate.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');

const cfg = require('./config');
const auth = require('./auth');
const devservers = require('./devservers');
const previewAgent = require('./preview-agent');

const COOKIE = '__Host-tgx_proxy';
const COOKIE_MAX_AGE = 12 * 60 * 60;
const TICKET_MS = 60_000;
const MAX_TICKETS = 64;
const ALLOW_CACHE_MS = 3000;
const ENTER = '/__tgx/enter';
const RESERVED = '/__tgx/';
// `npm run dev` and the Dev instance button pick from these (CLAUDE.md).
const DEV_BRIDGE_RANGE = [45899, 45918];
const LOCAL_NAMES = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1']);
// Never passed to the dev server. Hop-by-hop headers are the transport's own;
// the rest say who the phone is and which proxies it came through.
const DROP_REQUEST = new Set(['host', 'connection', 'keep-alive', 'proxy-connection',
    'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
    'forwarded', 'x-real-ip', 'true-client-ip', 'cdn-loop']);
const DROP_RESPONSE = new Set(['connection', 'keep-alive', 'proxy-connection',
    'transfer-encoding', 'trailer', 'upgrade', 'surrogate-control', 'expires']);
const NO_STORE = {
    'cache-control': 'private, no-store',
    'cdn-cache-control': 'no-store',
    'cloudflare-cdn-cache-control': 'no-store',
};

let deps = {};

/**
 * @param {object} d
 *   prefs, runs, index, overview — the bridge's own; the rest are for tests:
 *   suffixes, heldPorts, stateDir, token, now.
 */
function init(d) {
    deps = { ...d };
    reset();
}

const now = () => (deps.now ? deps.now() : Date.now());
const suffixes = () => deps.suffixes || cfg.PREVIEW_PROXY_SUFFIXES;

// ---------------------------------------------------------------------------
// Which requests are ours
// ---------------------------------------------------------------------------

/**
 * `5173.tgxcode.com` -> {port: 5173, host, suffix}, or null.
 *
 * Exactly one label of digits above a configured suffix: a deeper name would
 * need a certificate Cloudflare's free one does not cover, and accepting it
 * would only be a second spelling of the same port. No leading zero, so a port
 * has one name.
 */
function parseHost(raw) {
    const host = String(raw || '').trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
    const m = /^([1-9]\d{3,4})\.(.+)$/.exec(host);
    if (!m) return null;
    const port = Number(m[1]);
    if (port < 1024 || port > 65535) return null;
    if (!suffixes().includes(m[2])) return null;
    return { port, host, suffix: m[2] };
}

/** The proxy target this request is addressed to, or null when it is the bridge's. */
function match(req) {
    if (!suffixes().length) return null;
    return parseHost(auth.effectiveHost(req));
}

/** The pref. On unless somebody turned it off; see bridge/prefs.js. */
function enabled() {
    try { return deps.prefs.forCwd().preview.remoteProxy !== false; } catch { return true; }
}

// ---------------------------------------------------------------------------
// Which ports
// ---------------------------------------------------------------------------

/** Ports the desktop preview's CDP endpoints listen on, for every bridge here. */
function cdpPorts() {
    const dir = deps.stateDir || cfg.STATE_DIR;
    const out = new Set();
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return out; }
    for (const name of names) {
        if (!/^preview-agent-\d+\.json$/.test(name)) continue;
        try {
            const raw = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
            const ep = previewAgent.parseEndpoint(raw && raw.endpoint);
            if (ep) out.add(ep.port);
        } catch { /* half-written or gone */ }
    }
    return out;
}

/**
 * Why a port is never proxied, whatever lists it — or null.
 * @param {number} port
 * @param {Map} held   devservers.heldPorts()
 * @param {Set} cdp    cdpPorts()
 */
function refusedReason(port, held = new Map(), cdp = new Set()) {
    if (port === cfg.PORT || port === cfg.DEFAULT_PORT) return 'a TGXCode bridge';
    if (port >= DEV_BRIDGE_RANGE[0] && port <= DEV_BRIDGE_RANGE[1]) return 'a TGXCode development bridge';
    if (cfg.PORT_DENYLIST.has(port)) return 'not a dev server';
    if (cdp.has(port)) return 'the browser preview’s control endpoint';
    const h = held.get(port);
    if (h && h.protectedBy) return h.protectedBy;
    return null;
}

let reachCache = null;   // {at, map}

/**
 * Every port a phone may open right now: port -> {port, source, sessionId,
 * title, label}. Cached briefly, because a page load is dozens of requests and
 * each one asks.
 */
async function reachable() {
    if (reachCache && now() - reachCache.at < ALLOW_CACHE_MS) return reachCache.map;
    const held = await (deps.heldPorts || devservers.heldPorts)().catch(() => new Map());
    const cdp = cdpPorts();
    const map = new Map();
    const add = (entry) => {
        if (!Number.isInteger(entry.port) || map.has(entry.port)) return;
        if (refusedReason(entry.port, held, cdp)) return;
        map.set(entry.port, entry);
    };
    // A command that says it is a web app is taken at its word; that is what
    // `web: true` is for. Its port came from this bridge's own allocation.
    try {
        for (const r of deps.runs ? deps.runs.live() : []) {
            if (r.web && r.port) {
                add({ port: r.port, source: 'command', sessionId: null, title: null, label: r.label || null });
            }
        }
    } catch { /* no pool */ }
    // A session's port only if it answered as HTTP: a session can hold a
    // database or a debugger port too, and those are not pages.
    try {
        const ov = deps.overview || require('./overview');
        for (const d of ov.liveDevServers()) {
            if (d.http !== true) continue;
            add({ port: d.port, source: 'session', sessionId: d.sessionId, title: d.title, label: null });
        }
    } catch { /* no board yet */ }
    reachCache = { at: now(), map };
    return map;
}

async function allow(port) {
    return (await reachable()).get(port) || null;
}

// ---------------------------------------------------------------------------
// Tickets and the cookie
// ---------------------------------------------------------------------------

const tickets = new Map();   // ticket -> {port, exp}

function issueTicket(port) {
    const t = now();
    for (const [k, v] of tickets) if (v.exp <= t) tickets.delete(k);
    while (tickets.size >= MAX_TICKETS) tickets.delete(tickets.keys().next().value);
    const ticket = crypto.randomBytes(32).toString('base64url');
    const exp = t + TICKET_MS;
    tickets.set(ticket, { port, exp });
    return { ticket, expiresAt: exp };
}

/** Spends the ticket whatever the answer: a wrong port burns it too. */
function consumeTicket(ticket, port) {
    if (typeof ticket !== 'string' || !ticket) return false;
    const rec = tickets.get(ticket);
    tickets.delete(ticket);
    return Boolean(rec && rec.exp > now() && rec.port === port);
}

function cookieKey() {
    const token = deps.token ? deps.token() : auth.current();
    if (!token) return null;
    return crypto.createHmac('sha256', token).update('tgxcode preview-proxy cookie v1').digest();
}

function mac(key, host, port, exp) {
    return crypto.createHmac('sha256', key).update(`v1|${host}|${port}|${exp}`).digest('base64url');
}

/** The cookie's value for this host, good for COOKIE_MAX_AGE. */
function signCookie(host, port, exp = Math.floor(now() / 1000) + COOKIE_MAX_AGE) {
    const key = cookieKey();
    if (!key) return null;
    return `v1.${port}.${exp}.${mac(key, host, port, exp)}`;
}

function validCookie(value, target) {
    const m = /^v1\.(\d+)\.(\d+)\.([A-Za-z0-9_-]+)$/.exec(String(value || ''));
    if (!m) return false;
    const port = Number(m[1]);
    const exp = Number(m[2]);
    if (port !== target.port || exp <= Math.floor(now() / 1000)) return false;
    const key = cookieKey();
    if (!key) return false;
    const want = Buffer.from(mac(key, target.host, port, exp));
    const got = Buffer.from(m[3]);
    return want.length === got.length && crypto.timingSafeEqual(want, got);
}

/** Does any value of our cookie in this request open this host? */
function hasCookie(req, target) {
    return auth.cookieValues(req, COOKIE).some(v => validCookie(v, target));
}

function setCookieHeader(value) {
    return `${COOKIE}=${value}; Path=/; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; Secure; SameSite=Lax`;
}

// ---------------------------------------------------------------------------
// Rewriting
// ---------------------------------------------------------------------------

/** The Cookie header without our cookie or the bridge's, or null if nothing is left. */
function strippedCookies(raw) {
    if (!raw) return null;
    const drop = new Set([COOKIE, auth.COOKIE, auth.LEGACY_COOKIE]);
    const kept = String(raw).split(';').map(s => s.trim()).filter((part) => {
        const eq = part.indexOf('=');
        const name = (eq < 0 ? part : part.slice(0, eq)).trim();
        return part && !drop.has(name);
    });
    return kept.length ? kept.join('; ') : null;
}

/** Headers for the dev server, from the phone's. */
function forwardHeaders(req, target) {
    const local = `localhost:${target.port}`;
    const pub = `https://${target.host}`;
    const out = {};
    for (const [k, v] of Object.entries(req.headers)) {
        if (DROP_REQUEST.has(k) || k.startsWith('x-forwarded-') || k.startsWith('cf-')) continue;
        if (k === 'cookie' || k === 'origin' || k === 'referer') continue;
        out[k] = v;
    }
    out.host = local;
    if (req.headers.origin) out.origin = `http://${local}`;
    const ref = req.headers.referer;
    if (ref) {
        out.referer = ref === pub || ref.startsWith(`${pub}/`) ? `http://${local}${ref.slice(pub.length)}` : ref;
    }
    const cookie = strippedCookies(req.headers.cookie);
    if (cookie) out.cookie = cookie;
    return out;
}

/** A Location pointing at the dev server's own address, pointed at the subdomain. */
function rewriteLocation(loc, target) {
    let u;
    try { u = new URL(loc); } catch { return loc; }   // relative: already right
    if (!/^(https?|wss?):$/.test(u.protocol)) return loc;
    const dflt = /^(https|wss):$/.test(u.protocol) ? 443 : 80;
    const port = u.port ? Number(u.port) : dflt;
    if (!LOCAL_NAMES.has(u.hostname) || port !== target.port) return loc;
    const scheme = /^wss?:$/.test(u.protocol) ? 'wss' : 'https';
    return `${scheme}://${target.host}${u.pathname}${u.search}${u.hash}`;
}

/**
 * A dev server's cookie, made host-only on the subdomain — or null to drop it.
 * Without a Domain a cookie belongs to exactly the host that set it, which is
 * narrower than naming the subdomain. One that would overwrite our cookie or
 * the bridge's is dropped.
 */
function rewriteSetCookie(line) {
    const parts = String(line).split(';');
    const eq = parts[0].indexOf('=');
    const name = (eq < 0 ? parts[0] : parts[0].slice(0, eq)).trim();
    if ([COOKIE, auth.COOKIE, auth.LEGACY_COOKIE].includes(name)) return null;
    return parts.filter((p, i) => i === 0 || !/^\s*domain\s*=/i.test(p)).map(p => p.trim()).join('; ');
}

/** Headers for the phone, from the dev server's. */
function responseHeaders(headers, target) {
    const out = {};
    for (const [k, v] of Object.entries(headers || {})) {
        if (DROP_RESPONSE.has(k) || k in NO_STORE) continue;
        if (k === 'location') { out[k] = rewriteLocation(String(v), target); continue; }
        if (k === 'set-cookie') {
            const list = (Array.isArray(v) ? v : [v]).map(rewriteSetCookie).filter(Boolean);
            if (list.length) out[k] = list;
            continue;
        }
        out[k] = v;
    }
    return { ...out, ...NO_STORE };
}

// ---------------------------------------------------------------------------
// Serving
// ---------------------------------------------------------------------------

const esc = (s) => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

function pageHeaders(extra = {}) {
    return {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        ...NO_STORE,
        ...extra,
    };
}

function pageBody(title, text) {
    return Buffer.from(`<!DOCTYPE html><html><head><meta charset="utf-8">`
        + `<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>`
        + `<style>body{font:16px system-ui,sans-serif;margin:2rem;max-width:32rem;color:#222}</style></head>`
        + `<body><h1>${esc(title)}</h1><p>${esc(text)}</p></body></html>`);
}

function page(res, status, title, text, extra) {
    const body = pageBody(title, text);
    res.writeHead(status, pageHeaders({ 'content-length': body.length, ...extra }));
    res.end(body);
}

const REFUSALS = {
    off: [403, 'Phone access is off', 'Opening dev servers from the phone is turned off. It can be '
        + 'turned back on at the computer, in Settings → Browser preview.'],
    token: [400, 'Not sent here', 'This request carried the TGXCode access token, which is never '
        + 'sent to a dev server. Open the preview from the app instead.'],
    cookie: [401, 'Open this from the app', 'This dev server is only reachable from the TGXCode app. '
        + 'Open the preview again from the session.'],
    port: [404, 'No such dev server', 'Nothing TGXCode knows as a dev server is running on this port.'],
    reserved: [404, 'Not found', 'Not found.'],
    ticket: [401, 'This link has expired', 'Preview links work once, for a minute. Open the preview '
        + 'again from the app.'],
    upstream: [502, 'The dev server did not answer', 'TGXCode could not reach the dev server on this port. '
        + 'It may have stopped.'],
};

/**
 * The checks every proxied request and upgrade passes, in order. Resolves with
 * the port's entry, or with a REFUSALS key.
 */
async function gate(req, target) {
    if (!enabled()) return { refuse: 'off' };
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith(RESERVED)) return { refuse: 'reserved' };
    if (auth.authenticate(req, url)) return { refuse: 'token' };
    if (!hasCookie(req, target)) return { refuse: 'cookie' };
    const entry = await allow(target.port);
    if (!entry) return { refuse: 'port' };
    return { entry };
}

/** The address a dev server answers on: 127.0.0.1, or ::1 for one bound there only. */
const family = new Map();   // port -> {at, host}
function addressOf(port) {
    const c = family.get(port);
    if (c && now() - c.at < 30_000) return Promise.resolve(c.host);
    const tryHost = (host) => new Promise((resolve) => {
        const s = net.connect({ host, port });
        const done = (okay) => { s.destroy(); resolve(okay); };
        s.setTimeout(1000, () => done(false));
        s.once('connect', () => done(true));
        s.once('error', () => done(false));
    });
    return tryHost('127.0.0.1').then(async (v4) => {
        const host = v4 ? '127.0.0.1' : (await tryHost('::1')) ? '::1' : '127.0.0.1';
        family.set(port, { at: now(), host });
        return host;
    });
}

async function enter(req, res, target) {
    if (!enabled()) return page(res, ...REFUSALS.off);
    if (req.method !== 'GET') return page(res, 405, 'Not allowed', 'Not allowed.');
    const url = new URL(req.url, 'http://x');
    if (!consumeTicket(url.searchParams.get('t'), target.port)) return page(res, ...REFUSALS.ticket);
    if (!(await allow(target.port))) return page(res, ...REFUSALS.port);
    const value = signCookie(target.host, target.port);
    if (!value) return page(res, ...REFUSALS.upstream);
    res.writeHead(302, pageHeaders({ location: '/', 'set-cookie': setCookieHeader(value), 'content-length': 0 }));
    res.end();
}

/** Handle a request already known to be for a proxy host. */
async function handle(req, res, target) {
    const pathname = new URL(req.url, 'http://x').pathname;
    if (pathname === ENTER) return enter(req, res, target);
    const g = await gate(req, target);
    if (g.refuse) {
        req.resume();
        return page(res, ...REFUSALS[g.refuse]);
    }
    const host = await addressOf(target.port);
    const up = http.request({
        host, port: target.port, method: req.method, path: req.url,
        headers: forwardHeaders(req, target),
    }, (ur) => {
        res.writeHead(ur.statusCode, ur.statusMessage, responseHeaders(ur.headers, target));
        ur.pipe(res);
    });
    up.on('error', () => {
        if (!res.headersSent) page(res, ...REFUSALS.upstream);
        else res.destroy();
    });
    res.on('close', () => { if (!res.writableFinished) up.destroy(); });
    req.pipe(up);
}

function rawResponse(socket, status, message, headers, body = Buffer.alloc(0)) {
    const lines = [`HTTP/1.1 ${status} ${message}`];
    for (const [k, v] of Object.entries(headers)) {
        for (const one of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${one}`);
    }
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    if (body.length) socket.write(body);
}

function refuseSocket(socket, key) {
    const [status, title, text] = REFUSALS[key];
    const body = pageBody(title, text);
    rawResponse(socket, status, title, pageHeaders({ 'content-length': body.length, connection: 'close' }), body);
    socket.end();
}

/**
 * A WebSocket (or any) upgrade for a proxy host — HMR, mostly. Same gate as a
 * request; the 101 and its headers are relayed, then the two sockets are piped.
 */
async function upgrade(req, socket, head, target) {
    socket.on('error', () => socket.destroy());
    const g = await gate(req, target);
    if (g.refuse) return refuseSocket(socket, g.refuse);
    const host = await addressOf(target.port);
    const headers = forwardHeaders(req, target);
    headers.connection = 'Upgrade';
    headers.upgrade = req.headers.upgrade;
    const up = http.request({ host, port: target.port, method: req.method, path: req.url, headers });
    up.on('upgrade', (ur, upSock, upHead) => {
        const h = {};
        for (let i = 0; i < ur.rawHeaders.length; i += 2) {
            const k = ur.rawHeaders[i].toLowerCase();
            const v = ur.rawHeaders[i + 1];
            if (k === 'set-cookie') {
                const c = rewriteSetCookie(v);
                if (c) (h[k] = h[k] || []).push(c);
            } else if (!(k in NO_STORE)) (h[k] = h[k] || []).push(v);
        }
        rawResponse(socket, 101, ur.statusMessage || 'Switching Protocols', { ...h, ...NO_STORE });
        if (upHead && upHead.length) socket.write(upHead);
        if (head && head.length) upSock.write(head);
        upSock.on('error', () => socket.destroy());
        socket.on('close', () => upSock.destroy());
        upSock.on('close', () => socket.destroy());
        upSock.pipe(socket);
        socket.pipe(upSock);
    });
    up.on('response', (ur) => {
        const chunks = [];
        let size = 0;
        ur.on('data', (c) => { size += c.length; if (size <= 1 << 20) chunks.push(c); });
        ur.on('end', () => {
            const body = Buffer.concat(chunks);
            const h = responseHeaders(ur.headers, target);
            delete h['content-length'];
            rawResponse(socket, ur.statusCode, ur.statusMessage || '',
                { ...h, 'content-length': body.length, connection: 'close' }, body);
            socket.end();
        });
    });
    up.on('error', () => refuseSocket(socket, 'upstream'));
    up.end();
}

// ---------------------------------------------------------------------------
// For the routes
// ---------------------------------------------------------------------------

const urlFor = (port, suffix = suffixes()[0]) => `https://${port}.${suffix}`;

/** GET /api/preview/proxy — what Settings shows. Local only. */
async function status() {
    const list = suffixes();
    const ports = list.length
        ? [...(await reachable()).values()].sort((a, b) => a.port - b.port)
            .map(e => ({ ...e, url: urlFor(e.port) }))
        : [];
    return { enabled: enabled(), suffix: list[0] || null, suffixes: list, ports };
}

/** POST /api/preview/proxy/ticket {port, sessionId?} -> {status, body}. */
async function ticket(body) {
    if (!suffixes().length) {
        return { status: 503, body: { error: 'no proxy hostname is configured on this computer — '
            + 'see docs/remote.md, “Dev servers on the phone”' } };
    }
    if (!enabled()) {
        return { status: 403, body: { error: 'opening dev servers from the phone is turned off in '
            + 'Settings → Browser preview', off: true } };
    }
    const port = Number(body && body.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        return { status: 400, body: { error: 'port must be an integer between 1024 and 65535' } };
    }
    let entry = await allow(port);
    const sessionId = body && typeof body.sessionId === 'string' ? body.sessionId.slice(0, 80) : null;
    // A bridge that has not looked at this session's ports yet — just
    // restarted, nobody watching the board — looks now rather than refusing.
    if (!entry && sessionId && deps.index) {
        try {
            const ov = deps.overview || require('./overview');
            await ov.refreshDevServers(deps.index, [sessionId]);
        } catch { /* the answer below stands */ }
        reachCache = null;
        entry = await allow(port);
    }
    if (!entry) {
        return { status: 404, body: { error: `port ${port} is not a dev server TGXCode can open from the phone` } };
    }
    const t = issueTicket(port);
    return { status: 200, body: {
        port, ticket: t.ticket, expiresAt: t.expiresAt,
        url: `${urlFor(port)}${ENTER}?t=${t.ticket}`,
    } };
}

function reset() {
    tickets.clear();
    family.clear();
    reachCache = null;
}

module.exports = {
    init, match, handle, upgrade, status, ticket,
    // For tests.
    COOKIE, COOKIE_MAX_AGE, TICKET_MS, ENTER,
    parseHost, enabled, refusedReason, reachable, allow,
    issueTicket, consumeTicket, signCookie, validCookie, hasCookie, setCookieHeader,
    forwardHeaders, responseHeaders, rewriteLocation, rewriteSetCookie, strippedCookies,
    reset,
};
