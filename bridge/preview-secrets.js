'use strict';

// Typing a secret into the browser preview, and keeping it out of what comes back.
//
// bridge/preview-mcp.js sits on both sides of Playwright MCP: the session's tool
// calls go through it on stdio, and Playwright's CDP connection goes through its
// relay. This module is what it does there with a secret.
//
// **On the way in**, `browser_fill_secret({target, name})` becomes Playwright's own
// `browser_type` with a one-use placeholder for the text. Playwright finds the
// element, focuses it, selects what is in it and sends `Input.insertText` with the
// placeholder; the relay stops that one message, looks at what has the focus and on
// which site, asks the bridge for the value, and puts it in. So Playwright, its
// logs and the "Ran Playwright code" it prints only ever hold the placeholder.
//
// **On the way back**, every message from the page is redacted *before Playwright
// sees it*, which is also before it writes a snapshot, a console log or a network
// body to a file the agent can Read. A second pass over the tool result is there
// for whatever Playwright puts together itself.
//
// Things that shaped it, measured on @playwright/mcp 0.0.88:
//
//  - **A refused keystroke is answered as if it had worked.** An error on
//    Input.insertText makes Playwright retry the whole fill until its 5 s timeout
//    and then report only the timeout. So nothing is typed, Playwright is told
//    nothing, and the tool's answer comes from what the relay recorded.
//  - **Playwright's snapshot includes the value of a password input.** Redacting at
//    CDP is not a precaution; without it the next browser_snapshot has the password.
//  - **Request bodies arrive as base64**, which Playwright decodes. A label put into
//    the middle of base64 decodes to noise, so those are decoded, redacted and
//    encoded again (BASE64_FIELDS).
//
// **What this does not do**, as in bridge/secrets.js: stop an agent that sets out
// to get the value. browser_evaluate can return it reversed or send it away, a page
// can draw it on a canvas, and neither is recognised here. A site you allow has
// been given the password. docs/manual.md §Secrets says so where a person reads it.

const crypto = require('crypto');

const { formsOf } = require('./secret-exec');

const WORLD = 'tgxcode-secret';
const PLACEHOLDER = /^tgxcode-secret-[0-9a-f]{32}$/;
/** The types of <input> a secret may go in; with <textarea>, and nothing else. */
const TEXT_TYPES = ['password', 'text', 'email', 'tel', 'url', 'search'];
/** The relay's own commands are numbered from here, far above Playwright's. */
const OWN_ID = 2 ** 40;
const OWN_TIMEOUT_MS = 4000;

const label = (name) => `[secret:${name}]`;

// ── redaction ────────────────────────────────────────────────────────────

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const utf8 = (s) => Buffer.from(s, 'utf8').toString('latin1');
const anyCase = (hex) => hex.replace(/[a-f]/g, c => `[${c}${c.toUpperCase()}]`);
const percent = (bytes) => [...bytes].map(b => `%${anyCase(b.toString(16).padStart(2, '0'))}`).join('');
const ENTITY = { '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": 'apos' };

/**
 * A pattern for a value however a page escaped it, character by character: percent
 * encoding (which characters, which case and which charset all vary by who did it),
 * a form's `+`, JSON's backslashes however deeply nested, HTML's entities. A list of
 * whole encoded strings was tried first and missed a page in windows-1252, whose
 * forms send `ö` as `%F6`.
 *
 * `bytes` is for text that is UTF-8 read a byte at a time.
 */
function loosely(value, bytes) {
    const one = (c) => {
        if (/\s/.test(c)) return '(?:\\s+|\\+|%20|&nbsp;)';
        const code = c.codePointAt(0);
        const units = [...Array(c.length).keys()].map(i => `\\\\+u${anyCase(c.charCodeAt(i).toString(16).padStart(4, '0'))}`).join('');
        const alts = [percent(Buffer.from(c, 'utf8')), units, `&#0*${code};`, `&#[xX]0*${anyCase(code.toString(16))};`];
        if (code > 0x7f && code <= 0xff) alts.push(percent([code]));
        if (ENTITY[c]) alts.push(`&${ENTITY[c]};`);
        alts.push(bytes ? escapeRe(utf8(c)) : escapeRe(c));
        if (bytes && code > 0x7f && code <= 0xff) alts.push(escapeRe(c));
        return `${'"\\/\''.includes(c) ? '\\\\*' : ''}(?:${alts.join('|')})`;
    };
    return [...value].map(one).join('');
}

/** The pattern for everything that stands for a value in what a page sends back. */
function pagePattern(value, { bytes = false } = {}) {
    const coded = formsOf(value).map(b => b.toString('latin1')).filter(f => /^[\w+/=-]+$/.test(f));
    // Base64 and hex come from the wrapper's list; base64 in JSON may escape its slashes.
    const literal = [...new Set(coded)].filter(f => f !== value).sort((a, b) => b.length - a.length)
        .map(f => escapeRe(f).replace(/\//g, '\\\\*/'));
    return [loosely(value, bytes), ...literal].join('|');
}

/** The fields of a CDP message that hold base64 of something a secret can be in. */
function base64Fields(o) {
    if (typeof o.bytes === 'string') return ['bytes'];                                   // postDataEntries
    if (o.base64Encoded === true) return ['body', 'data'].filter(k => typeof o[k] === 'string');
    if (o.opcode === 2 && typeof o.payloadData === 'string') return ['payloadData'];     // a binary WebSocket frame
    return [];
}

/** Values that may be on the page, and their removal from strings and messages. */
class PageRedactor {
    /** @param {(name: string) => string} [labelOf]  what stands in for a value */
    constructor(labelOf = label) {
        this.labelOf = labelOf;
        this.values = new Map();    // name -> Set of values: an old one may still be on a page
        this.re = null;
    }

    get armed() { return this.values.size > 0; }

    add(name, value) { this.addAll(name, [value]); }

    addAll(name, values) {
        const set = this.values.get(name) || new Set();
        const fresh = values.filter(v => typeof v === 'string' && v && !set.has(v));
        if (!fresh.length) return;
        for (const v of fresh) set.add(v);
        this.values.set(name, set);
        // Longest first: a value that contains another is replaced whole.
        const every = [...this.values].flatMap(([n, vs]) => [...vs].map(v => [v, this.labelOf(n)]))
            .sort((a, b) => b[0].length - a[0].length);
        this.exact = new Map(every);
        this.labels = every.map(([, l]) => l);
        const any = (bytes) => new RegExp(every.map(([v]) => `(${pagePattern(v, { bytes })})`).join('|'), 'g');
        this.re = any(false);
        this.byteRe = any(true);
    }

    _replace(s, re) {
        return s.replace(re, (m, ...groups) => this.labels[groups.findIndex(g => g !== undefined)]);
    }

    string(s) { return this.re ? this._replace(s, this.re) : s; }

    base64(s) {
        const raw = Buffer.from(s, 'base64').toString('latin1');
        const out = this._replace(raw, this.byteRe);
        return out === raw ? s : Buffer.from(out, 'latin1').toString('base64');
    }

    /** A copy of `v` with every string in it redacted, or `v` itself when nothing was. */
    deep(v) {
        if (!this.re) return v;
        if (typeof v === 'string') return this.string(v);
        // A value of digits alone comes back from an evaluate as a number.
        if (typeof v === 'number') return this.exact.get(String(v)) || v;
        if (Array.isArray(v)) {
            const out = v.map(x => this.deep(x));
            return out.some((x, i) => x !== v[i]) ? out : v;
        }
        if (v && typeof v === 'object') {
            const b64 = base64Fields(v);
            let changed = false;
            const out = {};
            for (const [k, x] of Object.entries(v)) {
                const key = this.string(k);
                out[key] = b64.includes(k) ? this.base64(x) : this.deep(x);
                if (key !== k || out[key] !== x) changed = true;
            }
            return changed ? out : v;
        }
        return v;
    }

    /** The names whose value can be read in `text`, whatever case or spacing CSS gave it. */
    seenIn(text) {
        const flat = (s) => s.replace(/\s+/g, ' ').toLowerCase();
        const t = flat(String(text));
        return [...this.values].filter(([, vs]) => [...vs].some(v => t.includes(flat(v)))).map(([n]) => n);
    }
}

// ── what runs in the page ────────────────────────────────────────────────
//
// In an isolated world: the page's scripts cannot see it or replace what it calls.
// The DOM is shared, though, and `<img name="activeElement">` shadows the property
// on `document`, so the getters are taken from the prototype.

const PAGE_LIB = `(() => {
    if (globalThis.__tgx) return;
    const getter = (proto, name) => { const g = Object.getOwnPropertyDescriptor(proto, name).get; return (o) => g.call(o); };
    const activeOf = getter(Document.prototype, 'activeElement');
    const activeIn = getter(ShadowRoot.prototype, 'activeElement');
    const bodyOf = getter(Document.prototype, 'body');
    const TYPES = ${JSON.stringify(TEXT_TYPES)};
    const isField = (e) => e.tagName === 'TEXTAREA' || (e.tagName === 'INPUT' && TYPES.includes(e.type));
    const focused = () => {
        let e = activeOf(document);
        for (;;) {
            if (!e) return null;
            if (e.tagName === 'IFRAME' || e.tagName === 'FRAME') {
                const d = e.contentDocument;
                if (!d) return e;
                e = activeOf(d);
            } else if (e.shadowRoot) {
                const inner = activeIn(e.shadowRoot);
                if (!inner) return e;
                e = inner;
            } else return e;
        }
    };
    const roots = (root, out = []) => {
        out.push(root);
        for (const e of root.querySelectorAll('*')) {
            if (e.shadowRoot) roots(e.shadowRoot, out);
            else if ((e.tagName === 'IFRAME' || e.tagName === 'FRAME') && e.contentDocument) roots(e.contentDocument, out);
        }
        return out;
    };
    let shown = [];
    let masked = [];
    globalThis.__tgx = {
        target() {
            const e = focused();
            if (!e) return { problem: 'nothing has the focus' };
            if (e.tagName === 'IFRAME' || e.tagName === 'FRAME') return { problem: 'the field is in a frame from another site' };
            if (!isField(e)) return { problem: 'the element is a <' + e.tagName.toLowerCase() + (e.tagName === 'INPUT' ? ' type=' + e.type : '') + '>' };
            return { field: e.type === 'password' ? 'password' : 'text', max: e.maxLength };
        },
        value() { const e = focused(); return e && isField(e) ? e.value : null; },
        scan() {
            const all = roots(document);
            shown = all.flatMap(r => [...r.querySelectorAll('input, textarea')]).filter(e => e.type !== 'password' && e.type !== 'hidden');
            const text = all.map(r => (r.nodeType === 9 ? [bodyOf(r)] : [...r.children]).map(e => (e && e.innerText) || '').join('\\n'));
            return { text: text.join('\\n'), fields: shown.map(e => String(e.value)) };
        },
        mask(which) {
            const P = '-webkit-text-security';
            for (const i of which) {
                const e = shown[i];
                masked.push([e, e.style.getPropertyValue(P), e.style.getPropertyPriority(P), e.hasAttribute('style')]);
                e.style.setProperty(P, 'disc', 'important');
            }
            return which.every(i => shown[i].isConnected && getComputedStyle(shown[i]).getPropertyValue(P) === 'disc');
        },
        unmask() {
            for (const [e, v, p, had] of masked.splice(0).reverse()) {
                if (v) e.style.setProperty('-webkit-text-security', v, p);
                else e.style.removeProperty('-webkit-text-security');
                if (!had && !e.getAttribute('style')) e.removeAttribute('style');
            }
        },
    };
})()`;

// ── WebSocket frames, either direction ───────────────────────────────────
// app/preview-cdp.js has a reader for a server's side only, and it ships in the
// desktop app, so it is not changed for this.

/** Feeds bytes in, calls back with (opcode, whole payload) per message. */
class Frames {
    constructor(onMessage) {
        this.buf = Buffer.alloc(0);
        this.parts = [];
        this.op = 0;
        this.onMessage = onMessage;
    }

    push(chunk) {
        // Joined only when there is enough for the frame that is waiting: a
        // screenshot arrives in thousands of pieces.
        (this.chunks ||= []).push(chunk);
        this.held = (this.held || 0) + chunk.length;
        if (this.buf.length + this.held < (this.need || 0)) return;
        this.buf = Buffer.concat([this.buf, ...this.chunks]);
        this.chunks = [];
        this.held = 0;
        this.need = 0;
        for (;;) {
            const b = this.buf;
            if (b.length < 2) return;
            let len = b[1] & 0x7f;
            let off = 2;
            if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
            else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
            const masked = (b[1] & 0x80) !== 0;
            const start = off + (masked ? 4 : 0);
            if (b.length < start + len) { this.need = start + len; return; }
            const payload = Buffer.from(b.subarray(start, start + len));
            if (masked) { for (let i = 0; i < len; i++) payload[i] ^= b[off + (i & 3)]; }
            this.buf = b.subarray(start + len);
            const op = b[0] & 0x0f;
            if (op >= 0x8) { this.onMessage(op, payload); continue; }
            if (op) { this.op = op; this.parts = []; }
            this.parts.push(payload);
            if (b[0] & 0x80) {
                const whole = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
                this.parts = [];
                this.onMessage(this.op, whole);
            }
        }
    }
}

/** One frame. A client's frames are masked, a server's are not. */
function frame(op, payload, mask) {
    const len = payload.length;
    const head = Buffer.alloc(len < 126 ? 2 : len < 65536 ? 4 : 10);
    head[0] = 0x80 | op;
    head[1] = (mask ? 0x80 : 0) | (len < 126 ? len : len < 65536 ? 126 : 127);
    if (head.length === 4) head.writeUInt16BE(len, 2);
    if (head.length === 10) head.writeBigUInt64BE(BigInt(len), 2);
    if (!mask) return Buffer.concat([head, payload]);
    const key = crypto.randomBytes(4);
    const out = Buffer.from(payload);
    for (let i = 0; i < len; i++) out[i] ^= key[i & 3];
    return Buffer.concat([head, key, out]);
}

// ── one CDP connection ───────────────────────────────────────────────────

/** Commands that draw the page, and what is refused about each. */
const CAPTURES = new Set(['Page.captureScreenshot', 'Page.printToPDF']);
// Frames of a recording cannot be checked one by one, and an archive of the page is
// quoted-printable, which breaks a value across lines.
const NO_CAPTURE = new Set(['Page.startScreencast', 'Page.captureSnapshot']);

/**
 * What the relay does to one connection between Playwright and the shell.
 *
 * @param {object} o
 * @param {PageRedactor} o.redactor     shared by every connection of this process
 * @param {Passwords} o.passwords       the same, for what the user types (preview-passwords.js)
 * @param {typeof PasswordWatch} o.Watch
 * @param {Map<string, object>} o.pending  placeholder -> the fill waiting on it
 * @param {(fill: object, target: {origin: string, field: string}) =>
 *   Promise<{value: string} | {code: string, error: string}>} o.resolve
 * @param {(msg: object|Buffer) => void} o.toPage
 * @param {(msg: object|Buffer) => void} o.toClient
 */
class Connection {
    constructor(o) {
        this.o = o;
        this.nextId = OWN_ID;
        this.own = new Map();       // our command's id -> {resolve, reject, timer}
        this.watch = new o.Watch({
            passwords: o.passwords,
            send: (...a) => this._send(...a),
            release: (raw) => this.fromPage(raw),
        });
    }

    /** A message from Playwright, as it arrived and parsed. */
    fromClient(raw) {
        let msg = null;
        try { msg = JSON.parse(raw.toString('utf8')); } catch { /* passed on as it is */ }
        const method = msg && msg.method;
        if (msg) this.watch.fromClient(msg);
        if (method === 'Input.insertText' && msg.params && PLACEHOLDER.test(msg.params.text)) {
            this._type(msg).catch(() => {}).then(() => this._answer(msg, { result: {} }));
            return;
        }
        if (this.o.redactor.armed && NO_CAPTURE.has(method)) {
            this._answer(msg, { error: { code: -32000, message: `TGXCode: ${method} is not available while a secret is in use in the preview` } });
            return;
        }
        if ((this.o.redactor.armed || this.o.passwords.any) && CAPTURES.has(method)) {
            // One at a time: two at once would uncover each other's fields.
            this.capturing = Promise.resolve(this.capturing).then(() => this._capture(msg));
            return;
        }
        this.o.toPage(raw);
    }

    /** A message from the page. */
    fromPage(raw) {
        let msg;
        try { msg = JSON.parse(raw.toString('utf8')); } catch { this.o.toClient(raw); return; }
        if (typeof msg.id === 'number' && msg.id >= OWN_ID) {
            const w = this.own.get(msg.id);
            if (!w) return;
            this.own.delete(msg.id);
            clearTimeout(w.timer);
            if (msg.error) w.reject(new Error(String(msg.error.message))); else w.resolve(msg.result || {});
            return;
        }
        // Our world is no business of Playwright's.
        if (msg.method === 'Runtime.executionContextCreated' && msg.params && msg.params.context
            && msg.params.context.name === WORLD) return;
        if (this.watch.fromPage(msg, raw)) return;
        const { redactor, passwords } = this.o;
        if (!redactor.armed && !passwords.any) { this.o.toClient(raw); return; }
        if (redactor.armed && msg.method === 'Page.screencastFrame') return;
        const { id, ...rest } = msg;
        // Secrets first: one typed into a password field keeps its name.
        const out = passwords.deep(redactor.deep(rest));
        this.o.toClient(out === rest ? raw : { ...(id === undefined ? {} : { id }), ...out });
    }

    close() {
        this.watch.close();
        for (const w of this.own.values()) { clearTimeout(w.timer); w.reject(new Error('the preview went away')); }
        this.own.clear();
    }

    _answer(msg, body) {
        this.o.toClient({ id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), ...body });
    }

    /** A command of our own on a page's session. */
    _send(sessionId, method, params = {}) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { this.own.delete(id); reject(new Error('the page did not answer')); }, OWN_TIMEOUT_MS);
            this.own.set(id, { resolve, reject, timer });
            this.o.toPage({ id, method, params, sessionId });
        });
    }

    /** The page's top document: its origin as Chromium has it, and calls into our world there. */
    async _page(sessionId) {
        const { frameTree } = await this._send(sessionId, 'Page.getFrameTree');
        const top = frameTree.frame;
        if (top.parentId) throw new Error('not the page itself');
        const { executionContextId: contextId } = await this._send(sessionId, 'Page.createIsolatedWorld',
            { frameId: top.id, worldName: WORLD });
        const evaluate = async (expression) => {
            const r = await this._send(sessionId, 'Runtime.evaluate', { expression, contextId, returnByValue: true });
            if (r.exceptionDetails) throw new Error('the page could not be read');
            return r.result && r.result.value;
        };
        await evaluate(PAGE_LIB);
        return { origin: top.securityOrigin, evaluate };
    }

    /**
     * Put the value where the placeholder was going, or do not, and record which on
     * the fill. Between the look at the page and the typing there are a few
     * milliseconds in which it could move the focus; it is a site you allowed.
     */
    async _type(msg) {
        const { pending, redactor, resolve } = this.o;
        const fill = pending.get(msg.params.text);
        pending.delete(msg.params.text);        // one use
        if (!fill) return;
        const no = (code, error, extra) => { fill.outcome = { code, error, ...extra }; };
        no('page', 'the page could not be read');
        const page = await this._page(msg.sessionId);
        const t = await page.evaluate('__tgx.target()');
        if (!t || t.problem) {
            return no('field', `${(t && t.problem) || 'the field could not be checked'}. A secret goes only into a `
                + 'password or text input, or a textarea, in the page itself');
        }
        const target = { origin: page.origin, field: t.field };
        const r = await resolve(fill, target);
        if (typeof r.value !== 'string') return no(r.code, r.error, target);
        if (t.max >= 0 && t.max < r.value.length) return no('field', `the field takes at most ${t.max} characters, and ${fill.name} is longer`);
        if (fill.over) return;                  // Playwright gave up waiting, and so has the tool
        // Before it is typed: the page can answer faster than the next line runs.
        redactor.add(fill.name, r.value);
        await this._send(msg.sessionId, 'Input.insertText', { text: r.value });
        fill.outcome = { typed: true, ...target };
        // A page that reformats what is typed holds something redaction has not met.
        const now = await page.evaluate('__tgx.value()').catch(() => null);
        if (now !== r.value) {
            fill.outcome.changed = true;
            if (typeof now === 'string' && now.length >= 8) redactor.add(fill.name, now);
        }
    }

    /**
     * A screenshot or a PDF, with a secret or a password possibly on the page. A
     * password input draws dots by itself. Any other field holding one is made to do
     * the same for as long as the capture takes. A secret that is written out in the
     * page's own text cannot be covered reliably, so that capture is refused; not so
     * for a password the user typed, which can be a word that is on every page.
     */
    async _capture(msg) {
        let answer = null;
        const refuse = (why) => { answer = { error: { code: -32000, message: `TGXCode: not captured. ${why}` } }; };
        let page;
        let hidden = false;
        try {
            page = await this._page(msg.sessionId);
            const { text, fields } = await page.evaluate('__tgx.scan()');
            const { redactor, passwords } = this.o;
            const seen = redactor.seenIn(text);
            if (seen.length) {
                refuse(`The page shows the value of ${seen.join(', ')} as text. Use browser_snapshot, which redacts it, or leave this page first.`);
                return;
            }
            const which = fields.flatMap((v, i) => (redactor.seenIn(v).length || passwords.has(v) ? [i] : []));
            if (which.length) {
                hidden = true;
                if (!await page.evaluate(`__tgx.mask(${JSON.stringify(which)})`)) {
                    refuse('A field shows a secret or a password and could not be covered. Clear the field, or use browser_snapshot, which redacts it.');
                    return;
                }
            }
            const own = { ...msg };
            delete own.id;
            answer = await this._captured(own);
        } catch {
            refuse('A secret or a password is in use in the preview and the page could not be checked for it. Use browser_snapshot, which redacts it.');
        } finally {
            // Uncovered before the answer goes: the next thing asked of the page finds it as it was.
            if (hidden) await page.evaluate('__tgx.unmask()').catch(() => { /* gone with its page */ });
            this._answer(msg, answer);
        }
    }

    /** Send a capture as our own command and wait for it, with no short timeout: a full page takes a while. */
    _captured(cmd) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.own.set(id, {
                timer: null,
                resolve: (result) => resolve({ result }),
                reject: (err) => (err.message === 'the preview went away' ? reject(err)
                    : resolve({ error: { code: -32000, message: this.o.redactor.string(err.message) } })),
            });
            this.o.toPage({ ...cmd, id });
        });
    }
}

const newPlaceholder = () => `tgxcode-secret-${crypto.randomBytes(16).toString('hex')}`;

module.exports = {
    PageRedactor, Connection, Frames, frame, newPlaceholder, pagePattern, label, PLACEHOLDER, TEXT_TYPES, WORLD,
};
