'use strict';

// Keeping a password the user typed into a preview page out of what the agent reads.
//
// bridge/preview-secrets.js does this for a stored secret, whose value the bridge
// knows. A password field can hold anything, so it is recognised by being one. The
// relay (bridge/preview-mcp.js) does two things about it:
//
//  1. **Playwright reads `[password]` where a password field has a value.** Its
//     snapshot takes `element.value` in an isolated world of its own, and in that
//     world only, the relay replaces the getter. An empty field still reads empty.
//     Nothing has to be timed or matched, so this holds for `1234` too. The page, and
//     a browser_evaluate, run in the page's world and have the real value.
//
//  2. **The value is looked for in everything else the page sends** (console, network,
//     addresses, what a script returned) and replaced before Playwright sees it. The
//     script in (1) reports what password fields hold over a binding that exists only
//     in that world. A script that uses the value works as ever; only what it returns
//     to the agent is replaced.
//
// The second is by value, so it leaves short values and plain words alone (see
// `findable`): replacing every "admin" or "password" in a page, its scripts and CDP's
// own messages would break the preview for a value that hides nothing.
//
// A field stays a password field once it was seen as one, whatever a "show password"
// button makes of its type; and `autocomplete="current-password"` or `new-password`
// says so of one that was never seen before. docs/manual.md §Letting an agent drive it
// lists what is not covered.

const crypto = require('crypto');

const { PageRedactor } = require('./preview-secrets');

const MASK = '[password]';
/** Bindings of ours, this relay's or another's on the same page. */
const BINDING = 'tgxcodePassword_';
/** How many values are kept: a page can hold any number of fields. */
const KEEP = 64;
const MAX_LENGTH = 512;
/** How long console messages from before the first look at the page wait for it. */
const HOLD_MS = 1500;

/** Whether a value can be told from the rest of a page's text. */
const findable = (v) => v.length >= 8 && !/^\p{L}+$/u.test(v);

/** What password fields have held, for one session's process. In memory only. */
class Passwords {
    constructor() {
        this.values = new Map();    // field, or a value it was left with -> value; oldest first
        this.redactor = null;
    }

    get any() { return this.values.size > 0; }

    /** `field` now holds `value`; `done` when the user has finished with it. */
    note(field, value, done) {
        const put = (key, v) => { this.values.delete(key); this.values.set(key, v); };
        this.values.delete(field);      // what was half typed is not worth looking for
        if (value) {
            put(field, value);
            if (done) put(`=${value}`, value);
        }
        while (this.values.size > KEEP) this.values.delete(this.values.keys().next().value);
        this.redactor = null;
    }

    /** Whether a field showing exactly this is showing a password. */
    has(value) { return value !== '' && [...this.values.values()].includes(value); }

    deep(v) {
        if (!this.any) return v;
        if (!this.redactor) {
            this.redactor = new PageRedactor(() => MASK);
            this.redactor.addAll('password', [...this.values.values()].filter(findable));
        }
        return this.redactor.deep(v);
    }
}

/**
 * What runs in Playwright's world, once per document. `report(field, value, done)`
 * goes to the relay; a null field says the first look is over.
 */
function inPlaywrightsWorld(binding, key, MASK, MAX_LENGTH) {
    if (globalThis.__tgxPasswords) return;
    globalThis.__tgxPasswords = true;
    const send = globalThis[binding];
    const report = (...a) => { if (send) send(JSON.stringify(a)); };
    const own = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    const was = new WeakSet();
    const ids = new WeakMap();
    let n = 0;
    const isPassword = (e) => {
        if (e.type === 'password') was.add(e);
        return was.has(e) || /(^|\s)(current|new)-password(\s|$)/i.test(e.getAttribute('autocomplete') || '');
    };
    const look = (e, done) => {
        if (!(e instanceof HTMLInputElement) || !isPassword(e)) return;
        const value = own.get.call(e);
        if (value.length > MAX_LENGTH) return;
        if (!ids.has(e)) ids.set(e, `${key}.${++n}`);
        report(ids.get(e), value, done);
    };
    Object.defineProperty(HTMLInputElement.prototype, 'value', {
        ...own,
        get() { const v = own.get.call(this); return v && isPassword(this) ? MASK : v; },
    });
    addEventListener('input', (ev) => look(ev.composedPath()[0], false), true);
    addEventListener('change', (ev) => look(ev.composedPath()[0], true), true);
    // For one that is shown before anything is typed into it.
    new MutationObserver((records) => {
        for (const r of records) if (/^password$/i.test(r.oldValue || '')) was.add(r.target);
    }).observe(document, { subtree: true, attributeFilter: ['type'], attributeOldValue: true });
    const walk = (root) => {
        for (const e of root.querySelectorAll('*')) {
            look(e, true);
            if (e.shadowRoot) walk(e.shadowRoot);
        }
    };
    walk(document);
    report(null);
}

/**
 * The same for one connection: which worlds are Playwright's, and a script in each.
 *
 * @param {object} o
 * @param {Passwords} o.passwords
 * @param {(sessionId: string, method: string, params: object) => Promise} o.send
 * @param {(raw: Buffer) => void} o.release  a held message, to be looked at again
 */
class PasswordWatch {
    constructor(o) {
        this.o = o;
        this.worlds = new Map();    // `${sessionId} ${world name}` -> its binding
        this.held = new Map();      // sessionId -> {messages, timer} until its page was looked at
        this.looked = new Set();
        this.n = 0;
    }

    /** Every message from Playwright, before it goes to the page. */
    fromClient({ method, params, sessionId }) {
        const world = params && params.worldName;
        if (world && (method === 'Page.createIsolatedWorld' || method === 'Page.addScriptToEvaluateOnNewDocument')) {
            const k = `${sessionId} ${world}`;
            if (this.worlds.has(k)) return;
            // A name of its own each time: Chromium ignores a second binding with the
            // same name, and two sessions' worlds can be on one page.
            const name = BINDING + crypto.randomBytes(8).toString('hex');
            this.worlds.set(k, name);
            this._quietly(sessionId, 'Runtime.addBinding', { name, executionContextName: world });
        }
        // These replay what the page logged earlier, before there is a world to look from.
        if ((method === 'Runtime.enable' || method === 'Log.enable') && !this.looked.has(sessionId) && !this.held.has(sessionId)) {
            this.held.set(sessionId, { messages: [], timer: setTimeout(() => this._release(sessionId), HOLD_MS) });
        }
    }

    /** Every message from the page. True when it is ours, or is being held. */
    fromPage(msg, raw) {
        const { method, params, sessionId } = msg;
        if (method === 'Runtime.bindingCalled' && String(params.name).startsWith(BINDING)) {
            let report;
            try { report = JSON.parse(params.payload); } catch { return true; }
            const [field, value, done] = report;
            if (field === null) this._release(sessionId); else this.o.passwords.note(field, value, done);
            return true;
        }
        if (method === 'Runtime.executionContextCreated') {
            const binding = this.worlds.get(`${sessionId} ${params.context.name}`);
            // Sent before Playwright hears of the world, so it runs before anything of Playwright's.
            if (binding) {
                const args = [binding, `${binding}.${++this.n}`, MASK, MAX_LENGTH].map(a => JSON.stringify(a)).join(', ');
                this._quietly(sessionId, 'Runtime.evaluate',
                    { expression: `(${inPlaywrightsWorld})(${args})`, contextId: params.context.id });
            }
            return false;
        }
        const hold = (method === 'Runtime.consoleAPICalled' || method === 'Log.entryAdded') && this.held.get(sessionId);
        if (hold) hold.messages.push(raw);
        return !!hold;
    }

    close() {
        for (const h of this.held.values()) clearTimeout(h.timer);
        this.held.clear();
    }

    _release(sessionId) {
        this.looked.add(sessionId);
        const h = this.held.get(sessionId);
        if (!h) return;
        clearTimeout(h.timer);
        this.held.delete(sessionId);
        for (const raw of h.messages) this.o.release(raw);
    }

    /** The page may be gone by the time it arrives, and then there is nothing to mask. */
    _quietly(...a) { this.o.send(...a).catch(() => {}); }
}

module.exports = { Passwords, PasswordWatch, MASK, BINDING, findable };
