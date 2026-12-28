'use strict';

// Which sites a secret may be typed into, in the browser preview.
//
// `browser_fill_secret` (bridge/preview-mcp.js) types a stored secret into a field
// of the page an agent is driving. The value never reaches the agent, but it does
// reach the page, so the question that matters is *which page*: an agent that has
// been talked into opening a look-alike sign-in must not be able to hand it a
// password. So nothing is allowed until you say so, per secret and per site:
//
//   - **Always** — `previewOrigins` on the secret itself (bridge/secrets.js), added
//     from the card or edited in Settings › Secrets. An exact origin, or, from
//     Settings only, a wildcard such as `https://*.myworkdayjobs.com`.
//   - **In this session** — held here, in memory, for one session, one secret and
//     one origin. A bridge restart forgets it, which costs one more card.
//   - **Denied** — remembered for DENY_MS, so an agent that retries in a loop
//     cannot turn the card into a nag.
//
// This is not the approval to *open* a site (app/preview-grants.js). Letting an
// agent look at a page is a much smaller yes than letting it type your password
// there, and one does not imply the other. Loopback gets no free pass either: an
// agent can serve a page of its own.
//
// The origin is the one Chromium reports for the page's frame; the agent never
// names it. It has to be https, or loopback.
//
// The ask is shaped like a secret ask (SecretAsks): held open with no timeout,
// answered from a card, and `publicAsk` is built field by field with no field a
// value could ride in. Its kind is its own, `secret-use`, because a client that
// knows only `secret` would draw a box to type a value into.

const crypto = require('crypto');
const { EventEmitter } = require('events');

const secrets = require('./secrets');

const DENY_MS = 10 * 60_000;
const MAX_SITES = 50;
/** Shorter than this cannot be redacted from a page without redacting half the page. */
const MIN_VALUE = 8;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const WILDCARD = /^https:\/\/\*\.((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*)(:\d{1,5})?$/;

/** `https://example.com` when a secret could ever be typed there: https, or loopback. Else null. */
function cleanOrigin(s) {
    if (typeof s !== 'string' || s.length > 300) return null;
    let u;
    try { u = new URL(s); } catch { return null; }
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) return null;
    return u.origin;
}

/** One entry of a secret's list of sites, as it is stored, or null when it is not one. */
function cleanSite(s) {
    if (typeof s !== 'string') return null;
    const t = s.trim().toLowerCase().replace(/\/$/, '');
    if (t.includes('*')) return t.length <= 300 && WILDCARD.test(t) ? t : null;
    const o = cleanOrigin(t);
    return o === t ? o : null;
}

/** Whether `origin` (already clean) is covered by one stored entry. */
function siteCovers(site, origin) {
    if (site === origin) return true;
    const m = WILDCARD.exec(site);
    if (!m) return false;
    const u = new URL(origin);
    // A default port is '' on both sides: `:443` in a pattern is dropped here.
    const port = m[2] && m[2] !== ':443' ? m[2].slice(1) : '';
    return u.protocol === 'https:' && u.port === port && u.hostname.endsWith(`.${m[1]}`);
}

/** Why this value cannot be typed into a page, or null. Never echoes it. */
function valueUnsuitable(name, value) {
    if (value.length < MIN_VALUE) {
        return `${name} is shorter than ${MIN_VALUE} characters, too short to keep out of what the page sends back`;
    }
    // A field drops or rewrites these, and what it then holds is not what is redacted.
    if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(value)) return `${name} contains a line break or a tab, which a field would change`;
    if (value !== value.trim()) return `${name} starts or ends with a space, which a field may drop`;
    return null;
}

const keyOf = (...parts) => parts.join('\0');

/**
 * Emits `ask` (public form) and `resolved` `{id, requestId, sessionId, name,
 * origin, outcome, scope?, reason?}`, `outcome` being `allowed`, `denied` or
 * `cancelled`.
 */
class SecretUses extends EventEmitter {
    constructor({ now = Date.now } = {}) {
        super();
        this.now = now;
        this.asks = new Map();
        this.session = new Set();   // root, name, origin, sessionId
        this.denied = new Map();    // the same key -> when
    }

    /**
     * Whether a session may type a secret at an origin: `{ok: true}`, or
     * `{ok: false, code, error}` with `code` one of `missing`, `value`, `origin`,
     * `denied` and `ask`. Only `ask` is one the user can still say yes to.
     */
    check({ root, name, origin, sessionId }) {
        const no = (code, error) => ({ ok: false, code, error });
        const value = secrets.get(root, name);
        if (value === null) return no('missing', `${name} is not set for this project. Ask for it with request_secret`);
        const bad = valueUnsuitable(name, value);
        if (bad) return no('value', bad);
        const o = cleanOrigin(origin);
        if (!o) return no('origin', 'a secret is only typed into an https page, or one on this machine');
        if (secrets.previewOrigins(root, name).some(s => siteCovers(s, o))) return { ok: true, origin: o };
        const key = keyOf(root, name, o, sessionId);
        if (this.session.has(key)) return { ok: true, origin: o };
        const at = this.denied.get(key);
        if (at !== undefined && this.now() - at < DENY_MS) return no('denied', `the user did not allow ${name} on ${o}`);
        this.denied.delete(key);
        return no('ask', `the user has not allowed ${name} on ${o}`);
    }

    /** @param {{sessionId: string, name: string, origin: string, field: 'password'|'text', cwd: string, root: string}} info */
    open(info, reply) {
        const id = crypto.randomBytes(9).toString('base64url');
        const ask = { id, ...info, origin: cleanOrigin(info.origin), askedAt: this.now(), reply };
        this.asks.set(id, ask);
        this.emit('ask', this.publicAsk(ask));
        return ask;
    }

    publicAsk(ask) {
        return {
            id: ask.id,
            requestId: ask.id,
            kind: 'secret-use',
            tool: 'secret-use',
            displayName: 'Secret in the preview',
            sessionId: ask.sessionId,
            name: ask.name,
            origin: ask.origin,
            field: ask.field,
            cwd: ask.cwd,
            project: ask.root,
            askedAt: ask.askedAt,
        };
    }

    get(id) { return this.asks.get(id) || null; }

    forSession(sessionId) {
        for (const a of this.asks.values()) if (a.sessionId === sessionId) return this.publicAsk(a);
        return null;
    }

    list() { return [...this.asks.values()].map(a => this.publicAsk(a)); }

    _settle(ask, outcome, result, extra = {}) {
        if (!this.asks.delete(ask.id)) return;
        try { ask.reply(result); } catch { /* the tool hung up */ }
        this.emit('resolved', { id: ask.id, requestId: ask.id, sessionId: ask.sessionId, name: ask.name,
            origin: ask.origin, outcome, ...extra });
    }

    /** The user's yes. Throws, settling nothing, if `always` cannot be saved. */
    allow(id, scope) {
        const ask = this.asks.get(id);
        if (!ask) return false;
        if (scope === 'always') {
            const sites = secrets.previewOrigins(ask.root, ask.name);
            if (!sites.includes(ask.origin)) secrets.setPreviewOrigins(ask.root, ask.name, checkSites([...sites, ask.origin]));
        } else this.session.add(keyOf(ask.root, ask.name, ask.origin, ask.sessionId));
        // Two calls made at once raise two cards for one question.
        for (const a of [...this.asks.values()]) {
            if (a === ask || (a.root === ask.root && this.check(a).ok)) this._settle(a, 'allowed', { allowed: true, scope }, { scope });
        }
        return true;
    }

    deny(id, reason = 'denied') {
        const ask = this.asks.get(id);
        if (!ask) return false;
        const key = (a) => keyOf(a.root, a.name, a.origin, a.sessionId);
        this.denied.set(key(ask), this.now());
        for (const a of [...this.asks.values()]) {
            if (key(a) === key(ask)) this._settle(a, 'denied', { denied: true, reason }, { reason });
        }
        return true;
    }

    cancel(id, reason) {
        const ask = this.asks.get(id);
        if (!ask) return false;
        this._settle(ask, 'cancelled', { denied: true, reason }, { reason });
        return true;
    }

    /** The bridge is going. The tool asks the next one. */
    close() { this.asks.clear(); }
}

/** A list of sites as Settings sends it, cleaned. Throws a 400 naming the first that is not one. */
function checkSites(list) {
    const bad = (m) => Object.assign(new Error(m), { status: 400 });
    if (!Array.isArray(list)) throw bad('origins must be a list');
    const out = [];
    for (const s of list) {
        const c = cleanSite(s);
        if (!c) {
            throw bad(`${JSON.stringify(String(s).slice(0, 100))} is not a site: use https://example.com, or `
                + 'https://*.example.com for every subdomain of it');
        }
        if (!out.includes(c)) out.push(c);
    }
    if (out.length > MAX_SITES) throw bad(`at most ${MAX_SITES} sites`);
    return out;
}

module.exports = { SecretUses, cleanOrigin, cleanSite, siteCovers, checkSites, valueUnsuitable, MIN_VALUE, DENY_MS, MAX_SITES };
