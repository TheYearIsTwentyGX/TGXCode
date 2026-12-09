'use strict';

// Push: one HTTP POST to a phone when something wants you, and nothing more.
//
// Until this existed, the only way to hear about an ask away from the desk was
// to be connected when it happened. The Android app held a foreground service
// with an SSE socket open for that, which costs battery, or polled. And with
// nobody connected the runner denied an ask on the spot, because nothing could
// fetch anybody. This is the thing that can fetch somebody, and that changes
// the runner too: while a push could bring somebody, an unattended ask is held
// rather than denied (`holdMs`, read through the pool as `askHoldMs`; see
// bridge/runner.js §The one clock there is).
//
// **No Firebase, and no dependencies.** Two kinds of endpoint, both plain POSTs:
//
//   ntfy         a topic URL on ntfy.sh or a self-hosted server. The body is
//                the line to show, `Title`/`Tags`/`Priority` are headers, and
//                any phone or browser subscribed to the topic shows it. That
//                includes an iPhone with only the ntfy app, which is the point.
//   unifiedpush  an endpoint the Android app got from its UnifiedPush
//                distributor. The body is JSON for the app to render, and when
//                the app gave its Web Push keys it is encrypted to them
//                (RFC 8291, aes128gcm, all `node:crypto`), so the distributor
//                carries bytes it cannot read. No VAPID: the distributors the
//                app is used with (ntfy, NextPush) do not ask for it, and it
//                would be a signing key to keep for no reader.
//
// **What leaves the machine is the setting `push.content`**, minimal by default:
// what kind of thing happened, the session id, and a fixed headline ("Approval
// waiting"). `titles` adds the session's title and project; `full` adds the
// notification row's own one-line summary, which for an ask names the tool and
// the first line of its command. Never the row's `detail`, never transcript
// text. A topic on ntfy.sh is readable by anybody who knows its name, which is
// why the default says nothing a stranger could use.
//
// **No buttons.** An ntfy `http` action would have to carry the bridge's URL
// and a credential, stored on the ntfy server and handed to every subscriber of
// the topic. Allow is never safe to put there: the token never expires and
// grants everything, and even an ask-scoped one would approve a command the
// person tapping it — under minimal content — cannot see. Deny with an
// ask-scoped, single-use capability would be safe, and is left for when the
// bridge knows its own public URL. docs/remote.md §Push says the same.
//
// **Failures are quiet.** A failed POST backs the endpoint off (30 s doubling
// to 30 min, or the server's Retry-After), and what arrives meanwhile is
// dropped rather than queued: an "approval waiting" an hour late is worse than
// none. A UnifiedPush endpoint answering 404/410 has been unregistered and is
// marked gone. One console line per change of health, not per event.
//
// **Who may point it where.** A remote caller may register an endpoint — the
// phone registers its own — but only an https URL on a public host, and every
// connection to one is made through a lookup that refuses a private address, so
// DNS cannot be used to aim the bridge back at this machine or its network. A
// local caller may name anything: a LAN ntfy is the ordinary self-hosted case.
//
// **The store** is `STATE_DIR/push.json`, mode 0600, re-read on mtime because
// the everyday bridge and a dev bridge share it. A dev bridge pushes nothing
// unless `TGXCODE_PUSH_ON_DEV=1`, and then only for test sessions — the
// schedules rule (`TGXCODE_SCHEDULE_ON_DEV`), so a probe never buzzes the phone
// about the user's own work twice, or about a probe at all, by accident.
//
// **The notification categories gate it too** (bridge/notify-rules.js): a row
// filed under a category that is off, a muted project or a worker turn routed to
// its orchestrator is filed quiet, and only loud rows are pushed, so the phone
// follows the same settings as the desktop without rules of its own here. The
// `asks`/`failed`/`finished` switches below stay a second, phone-only filter. The
// one place this file asks the categories itself is the hold (`askAllowed`): an
// ask no push will be sent for is not held waiting for one.
//
// **For other modules: `push.notify({kind, sessionId, title?, summary?, key?})`.**
// The server routes notification rows here (`fromRow`), an orchestrator's new
// decisions, and PR autopilot's wakes (kind `pr`). A module with something new
// worth a push calls `notify` with a kind of its own; any kind this file does
// not gate by name — `pr` included — is gated by `push.other`. `key`
// de-duplicates.
//
// **`requested`** is the one kind that ignores the categories: a notification
// an agent was asked to send (bridge/requested.js). Gated only by `push.requested`,
// sent at priority 5, and built at `full` for an endpoint whose pushes are
// encrypted (a UnifiedPush endpoint with keys), because there the content level
// protects nothing and the text is the whole point. Every other endpoint gets it
// at the configured level: who wrote the text does not change who can read an
// ntfy topic.

const crypto = require('crypto');
const dns = require('dns');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');

const MAX_ENDPOINTS = 8;
const MAX_URL = 2048;
const MAX_LABEL = 80;
const MAX_INSTANCE = 128;
const MAX_TOKEN = 512;
const TIMEOUT_MS = 10_000;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 30 * 60_000;
// ntfy.sh lets an anonymous publisher burst to 60 and then one every 5 s. This
// keeps a burst of workers finishing at once well inside that.
const PER_MINUTE = 20;
const TEST_EVERY_MS = 5_000;
const SEEN_KEYS = 500;
// RFC 8291 §4 ("a single record"); 4096 is what every push service accepts.
const RECORD_SIZE = 4096;

const TYPES = ['ntfy', 'unifiedpush'];
const CONTENT = ['minimal', 'titles', 'full'];
const HOLD_WHEN = ['endpoint', 'always', 'never'];

// The setting that gates each kind of push. Anything else is `other`.
const KIND_GATE = { ask: 'asks', failed: 'failed', finished: 'finished', decision: 'decisions',
    requested: 'requested' };

// What a notification row (bridge/notifications.js) becomes. Rows of types not
// here — a peer message, a handoff, a subagent finishing — are not pushed.
const ROW_KIND = { permission: 'ask', plan: 'ask', question: 'ask',
    failed: 'failed', stalled: 'failed', finished: 'finished', 'autopilot-stopped': 'pr',
    // Stopped work, so the failures setting gates it. See bridge/budget.js.
    budget: 'failed', external: 'other', requested: 'requested' };

// Fixed, ASCII, and all minimal content says. ASCII because ntfy reads the
// title from a header and Node refuses a header it cannot write as latin1.
const HEADLINE = {
    permission: 'Approval waiting',
    plan: 'A plan to approve',
    question: 'A question for you',
    failed: 'A turn failed',
    stalled: 'A turn may be stuck',
    finished: 'A turn finished',
    decision: 'A decision is needed',
    'pr-wake': 'A PR needs attention',
    'autopilot-stopped': 'Auto-fix stopped on a PR',
    budget: 'A budget was spent',
    external: 'TGXCode notification',
    requested: 'Requested notification',
    test: 'TGXCode test notification',
};

const DEFAULT_SETTINGS = Object.freeze({
    content: 'minimal', holdMinutes: 10, holdWhen: 'endpoint',
    asks: true, failed: true, finished: true, decisions: true, other: true, requested: true,
});

/** Pushes to it are encrypted end to end (RFC 8291), so content levels protect nothing there. */
const encrypted = (ep) => ep.type === 'unifiedpush' && !!ep.keys;

const priorityOf = (kind) => (kind === 'requested' ? '5' : kind === 'ask' || kind === 'decision' ? '4' : '3');
const urgent = (kind) => kind === 'ask' || kind === 'decision' || kind === 'requested';

const clip = (s, n) => {
    const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n - 1) + '…' : t;
};
const b64u = (s) => Buffer.from(String(s), 'base64url');

// --- addresses ---------------------------------------------------------------

/** Loopback, private, link-local, CGNAT, multicast or unspecified: not the internet. */
function isPrivateAddress(ip) {
    const kind = net.isIP(ip);
    if (kind === 4) {
        const [a, b] = ip.split('.').map(Number);
        return a === 0 || a === 10 || a === 127 || a >= 224
            || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
            || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
    }
    if (kind === 6) {
        const v = ip.toLowerCase();
        const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
        if (mapped) return isPrivateAddress(mapped[1]);
        return v === '::' || v === '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || /^ff/.test(v);
    }
    return true;   // not an address at all: refuse rather than guess
}

/**
 * dns.lookup, refusing an answer that points inside. Passed to http(s).request
 * as `lookup` for a remotely registered endpoint, so the check is on the
 * address the socket actually connects to — a name that resolved publicly at
 * registration and privately now (rebinding) is caught here.
 */
function guardedLookup(lookup = dns.lookup) {
    return (host, opts, cb) => {
        if (typeof opts === 'function') { cb = opts; opts = {}; }
        lookup(host, opts, (err, address, family) => {
            if (err) return cb(err);
            const list = Array.isArray(address) ? address : [{ address, family }];
            if (!list.length || list.some(a => isPrivateAddress(a.address))) {
                const e = new Error(`${host} resolves to a private address`);
                e.code = 'EPRIVATE';
                return cb(e);
            }
            cb(null, address, family);
        });
    };
}

/** Why a URL may not be registered by this caller, or null. */
function urlProblem(raw, { remote }) {
    if (typeof raw !== 'string' || !raw.trim()) return 'url is required';
    if (raw.length > MAX_URL) return `url is longer than ${MAX_URL} characters`;
    let u;
    try { u = new URL(raw.trim()); } catch { return 'url is not a URL'; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return 'url must be http or https';
    if (u.username || u.password) return 'url may not carry a user or password — use token';
    if (!remote) return null;
    if (u.protocol !== 'https:') return 'a remote caller may register only an https url';
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (net.isIP(host)) return 'a remote caller may not register an IP address';
    if (!host.includes('.') || host === 'localhost' || /\.(localhost|local|internal|lan|home\.arpa)$/.test(host)) {
        return 'a remote caller may register only a public host';
    }
    return null;
}

// --- RFC 8291 ----------------------------------------------------------------

/**
 * Encrypt a push message to a user agent's keys: RFC 8291 over RFC 8188's
 * aes128gcm, one record. `salt` and `asPrivate` are for the RFC's own test
 * vector; left out, both are fresh, which is the only safe way to send.
 *
 * @param {Buffer} plaintext
 * @param {{p256dh: string, auth: string}} keys base64url, as the app sends them
 * @returns {Buffer} header (salt, rs, idlen, as_public) followed by the record
 */
function encrypt(plaintext, keys, { salt = crypto.randomBytes(16), asPrivate = null } = {}) {
    const uaPublic = b64u(keys.p256dh);
    const authSecret = b64u(keys.auth);
    const ecdh = crypto.createECDH('prime256v1');
    if (asPrivate) ecdh.setPrivateKey(asPrivate);
    else ecdh.generateKeys();
    const asPublic = ecdh.getPublicKey();
    const ecdhSecret = ecdh.computeSecret(uaPublic);
    const hkdf = (s, ikm, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, info, len));
    const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
    const ikm = hkdf(authSecret, ecdhSecret, keyInfo, 32);
    const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
    const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
    const header = Buffer.alloc(21);
    salt.copy(header, 0);
    header.writeUInt32BE(RECORD_SIZE, 16);
    header.writeUInt8(asPublic.length, 20);
    const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
    // 0x02: the last (here the only) record, with no padding after it.
    const body = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(),
        cipher.getAuthTag()]);
    return Buffer.concat([header, asPublic, body]);
}

/** Do the app's keys look like a P-256 public key and a 16-byte secret? */
function keysProblem(keys) {
    if (keys == null) return null;
    if (typeof keys !== 'object' || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') {
        return 'keys must be {p256dh, auth}, both base64url';
    }
    const pub = b64u(keys.p256dh);
    if (pub.length !== 65 || pub[0] !== 4) return 'keys.p256dh must be an uncompressed P-256 public key';
    if (b64u(keys.auth).length !== 16) return 'keys.auth must be 16 bytes';
    // A key off the curve would fail at every send; say so at registration.
    try {
        const e = crypto.createECDH('prime256v1');
        e.generateKeys();
        e.computeSecret(pub);
    } catch { return 'keys.p256dh is not a point on P-256'; }
    return null;
}

// --- the store and the sender ------------------------------------------------

class Push {
    /**
     * @param {object} opts
     * @param {string} opts.file
     * @param {() => object} [opts.settings] the `push` prefs section, as in force
     * @param {(id: string) => boolean} [opts.isTest]
     * @param {(id: string) => boolean} [opts.delegated] asks an orchestrator answers
     * @param {(id: string, kind: string) => boolean} [opts.askAllowed] whether the
     *   notification categories let an ask of this kind say anything at all
     * @param {(id: string) => ({title?: string, projectName?: string}|null)} [opts.describe]
     * @param {boolean} [opts.isDev] and [opts.onDev]: see the header
     * @param {Function} [opts.lookup] dns.lookup, replaced by tests
     */
    constructor({ file, settings, isTest, delegated, askAllowed, describe, isDev = false, onDev = false,
        now = Date.now, lookup = dns.lookup, log = console } = {}) {
        this.file = file;
        this.settingsOf = settings || (() => DEFAULT_SETTINGS);
        this.isTest = isTest || (() => false);
        this.delegated = delegated || (() => false);
        this.askAllowed = askAllowed || (() => true);
        this.describe = describe || (() => null);
        this.isDev = isDev;
        this.onDev = onDev;
        this.now = now;
        this.lookup = guardedLookup(lookup);
        this.log = log;
        this._stamp = null;
        this._endpoints = [];
        /** id → {lastOkAt, lastError, lastErrorAt, failures, retryAt, gone, sent[], testedAt} */
        this.health = new Map();
        this._seen = new Set();
    }

    // -- settings -----------------------------------------------------------

    settings() {
        let s = null;
        try { s = this.settingsOf(); } catch { /* defaults */ }
        return { ...DEFAULT_SETTINGS, ...(s && typeof s === 'object' ? s : {}) };
    }

    /** Would this bridge push for this session at all? The dev/test rule in the header. */
    pushesFor(sessionId) {
        if (!this.isDev) return !(sessionId && this.isTest(sessionId));
        return this.onDev && !!sessionId && this.isTest(sessionId);
    }

    /**
     * How long an ask nobody is attached to should wait, in ms; 0 is "deny it
     * now", which is what the app did before push. See bridge/runner.js.
     */
    holdMs(sessionId, kind = null) {
        const s = this.settings();
        const minutes = Number.isInteger(s.holdMinutes) && s.holdMinutes >= 1 && s.holdMinutes <= 120
            ? s.holdMinutes : DEFAULT_SETTINGS.holdMinutes;
        if (s.holdWhen === 'always') return minutes * 60_000;
        if (s.holdWhen !== 'endpoint') return 0;
        if (!s.asks || !this.pushesFor(sessionId)) return 0;
        // The category rules (bridge/notify-rules.js) say no word of this ask
        // goes anywhere — a muted project, questions turned off — so no push is
        // coming to bring anybody, and holding would only delay the denial.
        if (kind && !this.askAllowed(sessionId, kind)) return 0;
        return this.endpoints().some(e => !this._health(e.id).gone) ? minutes * 60_000 : 0;
    }

    // -- store --------------------------------------------------------------

    endpoints() {
        let st;
        try { st = fs.statSync(this.file); } catch { this._endpoints = []; this._stamp = null; return []; }
        const stamp = `${st.mtimeMs}:${st.size}`;
        if (stamp !== this._stamp) {
            this._stamp = stamp;
            try {
                const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
                this._endpoints = Array.isArray(data.endpoints) ? data.endpoints.filter(e => e && e.id && e.url) : [];
            } catch (err) {
                this.log.error(`[tgxcode] could not read ${this.file}: ${err.message}`);
                this._endpoints = [];
            }
        }
        return this._endpoints;
    }

    _save(endpoints) {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, endpoints }, null, 2) + '\n', { mode: 0o600 });
        fs.renameSync(tmp, this.file);
        this._stamp = null;
    }

    /**
     * Register an endpoint. Throws `{status, message}` for a request that cannot
     * be right. Same `instance` as an existing entry replaces it: how a phone
     * whose distributor handed it a new endpoint re-registers.
     *
     * @returns {{endpoint: object, replaced: boolean}}
     */
    add(body, { remote = false } = {}) {
        const refuse = (status, message) => { throw Object.assign(new Error(message), { status }); };
        const b = body && typeof body === 'object' ? body : {};
        const type = b.type == null ? 'ntfy' : b.type;
        if (!TYPES.includes(type)) refuse(400, `type must be one of ${TYPES.join(', ')}`);
        const bad = urlProblem(b.url, { remote });
        if (bad) refuse(400, bad);
        if (b.label != null && typeof b.label !== 'string') refuse(400, 'label must be a string');
        if (b.instance != null && (typeof b.instance !== 'string' || !b.instance.trim()
            || b.instance.length > MAX_INSTANCE)) refuse(400, `instance must be a string of 1–${MAX_INSTANCE} characters`);
        if (b.token != null && (typeof b.token !== 'string' || b.token.length > MAX_TOKEN
            || /[\r\n]/.test(b.token))) refuse(400, 'token must be a single-line string');
        if (b.keys != null && type !== 'unifiedpush') refuse(400, 'keys are for a unifiedpush endpoint');
        const kp = keysProblem(b.keys);
        if (kp) refuse(400, kp);

        const list = this.endpoints().slice();
        const url = b.url.trim();
        const instance = b.instance ? b.instance.trim() : null;
        const i = list.findIndex(e => (instance && e.instance === instance) || e.url === url);
        if (i < 0 && list.length >= MAX_ENDPOINTS) refuse(409, `at most ${MAX_ENDPOINTS} endpoints`);
        const endpoint = {
            id: i >= 0 ? list[i].id : crypto.randomUUID(),
            type, url,
            label: clip(b.label || '', MAX_LABEL) || null,
            instance,
            token: b.token || null,
            keys: b.keys ? { p256dh: b.keys.p256dh, auth: b.keys.auth } : null,
            addedAt: this.now(),
            addedBy: remote ? 'remote' : 'local',
        };
        if (i >= 0) list[i] = endpoint; else list.push(endpoint);
        this._save(list);
        // A replaced endpoint is a new address: whatever its predecessor's
        // health was says nothing about it.
        this.health.delete(endpoint.id);
        return { endpoint, replaced: i >= 0 };
    }

    remove(id) {
        const list = this.endpoints();
        const next = list.filter(e => e.id !== id);
        if (next.length === list.length) return false;
        this._save(next);
        this.health.delete(id);
        return true;
    }

    /**
     * The list as a client sees it: never the token, and for a remote caller
     * the URL masked, since an ntfy topic URL is the right to read the topic.
     */
    list({ remote = false } = {}) {
        return this.endpoints().map(e => ({
            id: e.id, type: e.type, label: e.label || null,
            url: remote ? maskUrl(e.url) : e.url,
            instance: e.instance || null,
            hasToken: !!e.token, hasKeys: !!e.keys,
            addedAt: e.addedAt || null, addedBy: e.addedBy || 'local',
            health: this.publicHealth(e.id),
        }));
    }

    _health(id) {
        let h = this.health.get(id);
        if (!h) {
            h = { lastOkAt: null, lastError: null, lastErrorAt: null, failures: 0, retryAt: null,
                gone: false, sent: [], testedAt: 0 };
            this.health.set(id, h);
        }
        return h;
    }

    publicHealth(id) {
        const h = this._health(id);
        return { lastOkAt: h.lastOkAt, lastError: h.lastError, lastErrorAt: h.lastErrorAt,
            failures: h.failures, retryAt: h.retryAt && h.retryAt > this.now() ? h.retryAt : null, gone: h.gone };
    }

    // -- what gets sent -----------------------------------------------------

    /**
     * A notification row, as filed by bridge/notifications.js. Only `loud` ones,
     * which is the existing rule for what interrupts somebody: every ask and
     * failure, and a finished turn only past half a minute.
     */
    fromRow(row, { holdUntil = null, personal = false, count = false } = {}) {
        const none = count ? 0 : false;
        if (!row || !row.loud) return none;
        const kind = ROW_KIND[row.type];
        if (!kind) return none;
        const requested = kind === 'requested';
        const sent = this._send({
            kind, event: row.type, sessionId: row.sessionId, requestId: row.requestId || null,
            notificationId: row.id || null,
            // A requested row's title is the agent's, not the session's, so the
            // session is described afresh and the agent's words ride separately.
            title: requested ? null : row.title, project: row.project, summary: row.summary,
            ...(requested && { requested: { title: row.title, message: row.summary } }),
            key: row.requestId ? `ask:${row.requestId}` : `row:${row.id}`, holdUntil,
            ...(personal && { personal: true }),
        });
        return count ? sent : sent > 0;
    }

    /**
     * Push something, if the settings, the session and the endpoints allow. The
     * entry point for every other module; see the header. Never throws and never
     * waits: the sends run on their own.
     *
     * @returns {boolean} whether anything was sent
     */
    notify(n) {
        return this._send(n) > 0;
    }

    /** notify(), counting the endpoints it went to. */
    _send(n) {
        if (!n || !n.kind) return 0;
        const s = this.settings();
        if (!s[KIND_GATE[n.kind] || 'other']) return 0;
        if (!this.pushesFor(n.sessionId || null)) return 0;
        // An orchestrator answers its workers' asks; buzzing you for each is noise.
        // Not an MCP form (`personal`), which only the person can fill in.
        if (n.kind === 'ask' && !n.personal && n.sessionId && this.delegated(n.sessionId)) return 0;
        if (n.key) {
            if (this._seen.has(n.key)) return 0;
            this._seen.add(n.key);
            if (this._seen.size > SEEN_KEYS) this._seen.delete(this._seen.values().next().value);
        }
        const targets = this.endpoints();
        if (!targets.length) return 0;
        const msg = this.message(n, s.content);
        // A requested push is built at `full` for an encrypted endpoint; see the header.
        const sealed = n.kind === 'requested' && s.content !== 'full' ? this.message(n, 'full') : msg;
        let sent = 0;
        for (const ep of targets) {
            const h = this._health(ep.id);
            if (h.gone) continue;
            const now = this.now();
            if (h.retryAt && h.retryAt > now) continue;
            h.sent = h.sent.filter(t => t > now - 60_000);
            if (h.sent.length >= PER_MINUTE) continue;
            h.sent.push(now);
            sent++;
            this.deliver(ep, encrypted(ep) ? sealed : msg).catch(() => { /* recorded in health */ });
        }
        return sent;
    }

    /**
     * What a push says, at a content level. The one place that decides what
     * leaves the machine, so it is also what the tests read.
     */
    message(n, content = 'minimal') {
        const event = n.event || n.kind;
        const headline = HEADLINE[event] || HEADLINE[n.kind] || clip(n.headline, 80) || 'TGXCode';
        let session = null;
        let line = null;
        if (content === 'titles' || content === 'full') {
            const d = (!n.title && n.sessionId && this.describe(n.sessionId)) || {};
            const title = clip(n.title || d.title || '', 120) || null;
            const project = clip(n.project || d.projectName || '', 80) || null;
            if (title || project) session = { title, project };
        }
        if (content === 'full' && n.summary) line = clip(n.summary, 200);
        // A requested one: the agent's title from `titles` up, its message at `full`.
        let requested = null;
        if (n.kind === 'requested' && n.requested) {
            const rt = content === 'titles' || content === 'full' ? clip(n.requested.title, 80) || null : null;
            const rm = content === 'full' ? clip(n.requested.message, 200) || null : null;
            requested = { title: rt, message: rm };
            line = null;
        }
        const bodyText = (requested
            ? [requested.title, requested.message,
                session && [session.title, session.project].filter(Boolean).join(' · ')]
            : [session && [session.title, session.project].filter(Boolean).join(' · '), line])
            .filter(Boolean).join('\n') || null;
        return {
            v: 1,
            kind: n.kind,
            event,
            sessionId: n.sessionId || null,
            requestId: n.requestId || null,
            notificationId: n.notificationId || null,
            title: headline,
            body: bodyText,
            ...(session && { session }),
            ...(requested && { requested }),
            at: this.now(),
            holdUntil: n.holdUntil || null,
        };
    }

    /** The request for one endpoint: headers and body bytes. */
    request(ep, msg) {
        const headers = { 'User-Agent': 'TGXCode' };
        let body;
        if (ep.type === 'unifiedpush') {
            const plain = Buffer.from(JSON.stringify(msg));
            headers.TTL = '3600';
            headers.Urgency = urgent(msg.kind) ? 'high' : 'normal';
            if (ep.keys) {
                body = encrypt(plain, ep.keys);
                headers['Content-Encoding'] = 'aes128gcm';
                headers['Content-Type'] = 'application/octet-stream';
            } else {
                body = plain;
                headers['Content-Type'] = 'application/json';
            }
        } else {
            // ntfy: the body is what the notification says. Minimal content has no
            // body of its own, and ntfy shows "triggered" for an empty one, so it
            // says which session — the id, which is no more than the URL a click
            // would open.
            const text = msg.body || (msg.sessionId ? `Session ${msg.sessionId.slice(0, 8)}` : 'Open TGXCode');
            body = Buffer.from(text);
            headers['Content-Type'] = 'text/plain; charset=utf-8';
            headers.Title = msg.title;
            // `bell` is an ntfy emoji shortcode: the notification shows 🔔.
            headers.Tags = ['tgxcode', msg.kind, ...(msg.kind === 'requested' ? ['bell'] : [])].join(',');
            headers.Priority = priorityOf(msg.kind);
        }
        if (ep.token) headers.Authorization = `Bearer ${ep.token}`;
        headers['Content-Length'] = String(body.length);
        return { headers, body };
    }

    /** POST one message to one endpoint and record how it went. */
    async deliver(ep, msg) {
        const h = this._health(ep.id);
        let out;
        try {
            const { headers, body } = this.request(ep, msg);
            out = await this._post(ep, headers, body);
        } catch (err) {
            out = { status: null, error: err.message || String(err) };
        }
        const now = this.now();
        if (out.status >= 200 && out.status < 300) {
            if (h.failures || h.lastError) this.log.log(`[tgxcode] push to ${describeEp(ep)} works again`);
            Object.assign(h, { lastOkAt: now, lastError: null, failures: 0, retryAt: null });
            return { ok: true, status: out.status, error: null };
        }
        const error = out.error || `HTTP ${out.status}`;
        const wasFailing = !!h.failures;
        h.failures++;
        h.lastError = error;
        h.lastErrorAt = now;
        if (ep.type === 'unifiedpush' && (out.status === 404 || out.status === 410)) {
            h.gone = true;
            this.log.warn(`[tgxcode] push endpoint ${describeEp(ep)} is gone (${error}); not sending to it again`);
        } else {
            const back = Math.min(BACKOFF_BASE_MS * 2 ** (h.failures - 1), BACKOFF_MAX_MS);
            const after = out.status === 429 && out.retryAfter ? out.retryAfter * 1000 : back;
            h.retryAt = now + after;
            if (!wasFailing) this.log.warn(`[tgxcode] push to ${describeEp(ep)} failed (${error}); backing off`);
        }
        return { ok: false, status: out.status, error };
    }

    /**
     * Send a test now, whatever the backoff says — the button exists to find
     * out whether an endpoint works. Limited to one every five seconds each.
     */
    async test(id) {
        const ep = this.endpoints().find(e => e.id === id);
        if (!ep) return null;
        const h = this._health(id);
        const now = this.now();
        if (now - h.testedAt < TEST_EVERY_MS) return { ok: false, limited: true, status: null, error: 'too soon' };
        h.testedAt = now;
        h.gone = false;
        h.retryAt = null;
        const msg = this.message({ kind: 'test', event: 'test', sessionId: null }, 'minimal');
        msg.body = 'If you can read this, TGXCode can reach you here.';
        return this.deliver(ep, msg);
    }

    _post(ep, headers, body) {
        return new Promise((resolve) => {
            let u;
            try { u = new URL(ep.url); } catch { return resolve({ status: null, error: 'bad url' }); }
            const mod = u.protocol === 'https:' ? https : http;
            const opts = { method: 'POST', headers, timeout: TIMEOUT_MS };
            if (ep.addedBy === 'remote') opts.lookup = this.lookup;
            let done = false;
            const finish = (v) => { if (!done) { done = true; resolve(v); } };
            const req = mod.request(u, opts, (res) => {
                const ra = Number(res.headers['retry-after']);
                res.resume();
                res.on('end', () => finish({ status: res.statusCode,
                    retryAfter: Number.isFinite(ra) && ra > 0 ? Math.min(ra, 3600) : null }));
                res.on('error', (err) => finish({ status: res.statusCode, error: err.message }));
            });
            req.on('timeout', () => req.destroy(new Error('timed out')));
            req.on('error', (err) => finish({ status: null, error: err.code === 'EPRIVATE' ? err.message
                : (err.code || err.message) }));
            req.end(body);
        });
    }
}

function maskUrl(raw) {
    try {
        const u = new URL(raw);
        const rest = `${u.pathname}${u.search}`;
        return `${u.protocol}//${u.host}/…${rest.slice(-4)}`;
    } catch { return '…'; }
}

function describeEp(ep) {
    try { return `${ep.label || ep.type} (${new URL(ep.url).host})`; } catch { return ep.label || ep.type; }
}

module.exports = {
    Push, encrypt, isPrivateAddress, guardedLookup, urlProblem, maskUrl,
    DEFAULT_SETTINGS, TYPES, CONTENT, HOLD_WHEN, HEADLINE, MAX_ENDPOINTS, PER_MINUTE,
};
