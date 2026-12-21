'use strict';

// A saved sudo password, held so that the bridge alone cannot open it.
//
// bridge/sudo.js is how a `sudo -A` reaches a card. This is what lets that card
// be "approve or deny" instead of "type your password": the password is kept,
// encrypted, and handed to the waiting helper when a device that holds its key
// approves. The design turns on one fact about this machine:
//
// **Agents run as you.** Anything the bridge can read, they can read: the state
// directory, the bridge token, a key file however it is permissioned, a keyring
// the session can reach over D-Bus, DPAPI through `powershell.exe`. Encryption
// whose key sits anywhere this user can read protects nothing from them — and a
// stored password they can decrypt is worse than none, because today they would
// at least have to wait for you to type it. And because they can read the token,
// an approve route that took only the token would let any agent turn its own
// `sudo -A` into root without you.
//
// So the key is not here. Each approving device — a desktop window, a linked
// phone — gets its own random 32-byte key when it is set up, once, in the
// response that creates it, and the bridge keeps only what that key encrypts:
// `AES-256-GCM(key, password)`, with the entry's id as associated data so two
// entries cannot swap ciphertexts. To approve, the device sends its key back
// (`X-TGXCode-Sudo-Device: <id>.<key>`); the bridge decrypts, hands the password
// to the one helper the ask belongs to, and drops the plaintext. A window keeps
// its key in page memory, never in storage, so a reload loses it; a phone keeps
// it in its keystore.
//
// What is on disk (`devices-<port>.json`, 0600 in a 0700 directory, per port so a
// development bridge never shares the everyday one's) is ciphertext under random
// keys. Nothing derived from the password is stored — a hash or a key stretched
// from it could be guessed offline by anything that can read the file, which is
// every agent. An agent that edits the file can delete entries or plant one under
// a key of its own, but a planted entry can only hold a password the agent
// already knows: the only effect is a wrong password handed to sudo, which sudo
// rejects.
//
// `gen` marks copies of one verified password: a phone linked from a window
// inherits the window's, and a fresh save starts a new one. When sudo rejects a
// password that came from here, every entry of that `gen` is dropped at once, so
// a changed password costs one failed sudo attempt, not one per device. It is a
// random id; it says nothing about the password.
//
// docs/manual.md §Approving sudo has the threat model in full, including what this
// does not protect against.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const MAX_WINDOWS = 4;
const MAX_PHONES = 4;
const WINDOW_IDLE_MS = 30 * 24 * 60 * 60 * 1000;
const LINK_MS = 5 * 60 * 1000;
const LINK_WRONG_MAX = 5;
const MAX_PASSWORD = 4096;
const MAX_LABEL = 60;
// Crockford's base32, less the letters people misread (I, L, O, U).
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Why a password cannot be used, or null. Never echoes it. */
function passwordProblem(password) {
    // A newline would end the line sudo reads early: anything after it would be
    // thrown away and the password it did read would be wrong.
    if (typeof password !== 'string' || !password.length || password.length > MAX_PASSWORD
        || /[\r\n\0]/.test(password)) {
        return 'password must be one line of text';
    }
    return null;
}

/** A label a person gave a device: one line, printable, short. */
function cleanLabel(label, fallback) {
    const s = typeof label === 'string'
        ? label.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL)
        : '';
    return s || fallback;
}

const aad = (id) => Buffer.from(`tgxcode-sudo:${id}`);

function seal(id, key, password) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(aad(id));
    const plain = Buffer.from(password, 'utf8');
    const ct = Buffer.concat([c.update(plain), c.final()]);
    plain.fill(0);
    return { iv: iv.toString('base64'), ct: ct.toString('base64'), tag: c.getAuthTag().toString('base64') };
}

/** The plaintext as a Buffer the caller zeroes, or null when the key does not open it. */
function unseal(entry, key) {
    try {
        const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(entry.iv, 'base64'));
        d.setAAD(aad(entry.id));
        d.setAuthTag(Buffer.from(entry.tag, 'base64'));
        return Buffer.concat([d.update(Buffer.from(entry.ct, 'base64')), d.final()]);
    } catch {
        return null;
    }
}

/** `<id>.<key>` from the header, or null. The key is 32 bytes, base64url. */
function parseDeviceHeader(value) {
    if (typeof value !== 'string' || value.length > 200) return null;
    const dot = value.indexOf('.');
    if (dot <= 0) return null;
    const id = value.slice(0, dot);
    const key = Buffer.from(value.slice(dot + 1), 'base64url');
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || key.length !== 32) return null;
    return { id, key };
}

const normaliseCode = (code) => (typeof code === 'string'
    ? code.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0')
    : '');

function newCode() {
    let s = '';
    for (const b of crypto.randomBytes(8)) s += CODE_ALPHABET[b & 31];
    return s;
}

// ── the store ─────────────────────────────────────────────────────────────

/**
 * Emits `changed` with nothing when the device list changes — an entry added,
 * dropped or locked — so the server can broadcast the public list.
 */
class SudoVault extends EventEmitter {
    /**
     * @param {{file: string, now?: () => number}} opts
     */
    constructor({ file, now = Date.now }) {
        super();
        this.file = file;
        this.now = now;
        /** @type {object[]} */
        this.entries = this._load();
        // In memory only: a pending phone link holds the phone's key until it is
        // claimed, and a key never goes to disk.
        /** @type {Map<string, {entry: object, key: Buffer, expiresAt: number}>} */
        this.links = new Map();
        this.linkWrong = 0;
        // What `GET /api/sudo` and `sudo-devices` carry as `version`, so a client
        // holding two snapshots can tell which is newer. Raised by every notify():
        // to now, or one past itself when now has not moved on. Starting it at
        // the clock rather than 0 is what keeps it rising across a restart — a
        // phone that held the last bridge's version must not drop the new one's
        // first snapshot as older. It is an ordering, not a count.
        this.version = this.now();
    }

    _load() {
        let st;
        try { st = fs.lstatSync(this.file); } catch { return []; }
        // A link could point anywhere, and writing through it would put the
        // ciphertext there.
        if (!st.isFile()) return [];
        if (st.mode & 0o077) { try { fs.chmodSync(this.file, 0o600); } catch { /* read it anyway */ } }
        try {
            const doc = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            const list = Array.isArray(doc && doc.devices) ? doc.devices : [];
            return list.filter(e => e && typeof e.id === 'string' && typeof e.iv === 'string'
                && typeof e.ct === 'string' && typeof e.tag === 'string'
                && (e.kind === 'window' || e.kind === 'phone'));
        } catch {
            return [];
        }
    }

    /**
     * Written the way bridge/secrets.js writes: a temporary file *created* 0600 in
     * a 0700 directory, then renamed over the old one.
     */
    _save() {
        const dir = path.dirname(this.file);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const st = fs.lstatSync(dir);
        if (!st.isDirectory()) throw new Error(`${dir} is not a directory`);
        if ((st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
        const tmp = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        const fd = fs.openSync(tmp, 'wx', 0o600);
        try {
            fs.writeSync(fd, `${JSON.stringify({ version: 1, devices: this.entries }, null, 2)}\n`);
            fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        try {
            fs.renameSync(tmp, this.file);
        } catch (err) {
            try { fs.unlinkSync(tmp); } catch { /* never made */ }
            throw err;
        }
    }

    _changed() {
        this._save();
        this.notify();
    }

    /**
     * Announce a change to what `vaultState()` reports: the entries, a lock, a
     * pending link. Every `changed` goes through here, so no snapshot is sent
     * under a version an earlier, different one already had.
     */
    notify() {
        this.version = Math.max(this.version + 1, this.now());
        this.emit('changed');
    }

    /** Whether any device can approve. */
    get saved() { return this.entries.length > 0; }

    /** The public form of one entry: never `iv`, `ct`, `tag` or `gen`. */
    publicDevice(e) {
        return { id: e.id, kind: e.kind, label: e.label, createdAt: e.createdAt,
            lastUsedAt: e.lastUsedAt || null };
    }

    list() { return this.entries.map(e => this.publicDevice(e)); }

    get(id) { return this.entries.find(e => e.id === id) || null; }

    /** Drop windows that have not approved anything in a month. */
    _expire() {
        const cutoff = this.now() - WINDOW_IDLE_MS;
        const before = this.entries.length;
        this.entries = this.entries.filter(e => e.kind !== 'window'
            || (e.lastUsedAt || e.createdAt) >= cutoff);
        return before !== this.entries.length;
    }

    _make(kind, label, password, gen) {
        const id = crypto.randomBytes(9).toString('base64url');
        const key = crypto.randomBytes(32);
        const at = this.now();
        const entry = { id, kind, label, gen, createdAt: at, lastUsedAt: null, ...seal(id, key, password) };
        return { entry, key };
    }

    /**
     * Save a password for a new window. The caller has already had sudo accept
     * it. Returns the public device, and the key — the only time it exists
     * outside the device it was made for.
     */
    addWindow(password, label) {
        const p = passwordProblem(password);
        if (p) throw Object.assign(new Error(p), { status: 400 });
        this._expire();
        // Least recently used first: a window reloaded a week ago lost its key
        // with the page, and its entry is the dead one.
        const windows = this.entries.filter(e => e.kind === 'window')
            .sort((a, b) => (a.lastUsedAt || a.createdAt) - (b.lastUsedAt || b.createdAt));
        while (windows.length >= MAX_WINDOWS) {
            const old = windows.shift();
            this.entries = this.entries.filter(e => e !== old);
        }
        const { entry, key } = this._make('window', cleanLabel(label, 'This computer'), password,
            crypto.randomBytes(9).toString('base64url'));
        this.entries.push(entry);
        this._changed();
        return { device: this.publicDevice(entry), gen: entry.gen, key: key.toString('base64url') };
    }

    /**
     * Open an entry with the key a device sent. `{password: Buffer, gen, kind}`,
     * the Buffer for the caller to zero, or null when there is no such entry or the
     * key does not open it — the two are not told apart.
     */
    open(id, key) {
        const entry = this.get(id);
        if (!entry || !Buffer.isBuffer(key) || key.length !== 32) return null;
        const password = unseal(entry, key);
        if (!password) return null;
        return { password, gen: entry.gen, kind: entry.kind };
    }

    /**
     * Whether this key opens this entry, and nothing else: the plaintext GCM
     * produces to check its tag is zeroed before this returns, and is never
     * returned, logged or kept. No entry and a wrong key are not told apart,
     * as in open(). `lastUsedAt` is not touched — checking is not using.
     */
    check(id, key) {
        const opened = this.open(id, key);
        if (!opened) return false;
        opened.password.fill(0);
        return true;
    }

    /** Note that an entry approved something. */
    touch(id) {
        const entry = this.get(id);
        if (!entry) return;
        entry.lastUsedAt = this.now();
        try { this._save(); } catch (err) { console.error(`[tgxcode] sudo: could not record a use: ${err.message}`); }
    }

    drop(id) {
        const before = this.entries.length;
        this.entries = this.entries.filter(e => e.id !== id);
        if (this.entries.length === before) return false;
        this._changed();
        return true;
    }

    /** Every copy of one password — sudo has said it is wrong. */
    dropGen(gen) {
        if (!gen) return 0;
        const before = this.entries.length;
        this.entries = this.entries.filter(e => e.gen !== gen);
        for (const [code, l] of this.links) if (l.entry.gen === gen) this._dropLink(code);
        const n = before - this.entries.length;
        if (n) this._changed();
        return n;
    }

    dropAll() {
        const n = this.entries.length;
        this.entries = [];
        for (const code of [...this.links.keys()]) this._dropLink(code);
        this._changed();
        return n;
    }

    // ── linking a phone ───────────────────────────────────────────────────

    _dropLink(code) {
        const l = this.links.get(code);
        if (l) l.key.fill(0);
        this.links.delete(code);
    }

    _sweepLinks() {
        const now = this.now();
        for (const [code, l] of this.links) if (l.expiresAt <= now) this._dropLink(code);
    }

    /**
     * Start linking a phone from a window: decrypt the window's entry with its key,
     * seal a copy under a new key for the phone, and hold both in memory behind a
     * one-time code. Nothing reaches disk until the phone claims it. One pending
     * link at a time; a new one replaces it.
     *
     * @returns {{code: string, expiresAt: number}|null} null when the key does not
     *   open that entry
     */
    startLink(fromId, fromKey) {
        const opened = this.open(fromId, fromKey);
        if (!opened) return null;
        if (this.entries.filter(e => e.kind === 'phone').length >= MAX_PHONES) {
            opened.password.fill(0);
            throw Object.assign(new Error(`${MAX_PHONES} phones are linked already; forget one first`),
                { status: 409 });
        }
        for (const code of [...this.links.keys()]) this._dropLink(code);
        const password = opened.password.toString('utf8');
        opened.password.fill(0);
        const { entry, key } = this._make('phone', 'Phone', password, opened.gen);
        const code = newCode();
        const expiresAt = this.now() + LINK_MS;
        this.links.set(code, { entry, key, expiresAt });
        this.linkWrong = 0;
        return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt };
    }

    /**
     * The phone redeeming its code. `{device, key}`, or throws with a status: a
     * wrong or expired code is 403, and the fifth wrong code voids every pending
     * one — guessing 40 bits five times is hopeless, and a sixth try is a sign.
     */
    claim(code, label) {
        this._sweepLinks();
        const want = normaliseCode(code);
        const l = want.length === 8 ? this.links.get(want) : null;
        if (!l) {
            this.linkWrong++;
            if (this.linkWrong >= LINK_WRONG_MAX) {
                for (const c of [...this.links.keys()]) this._dropLink(c);
                this.linkWrong = 0;
                throw Object.assign(new Error('too many wrong codes: start linking again on the computer'),
                    { status: 403, locked: true });
            }
            throw Object.assign(new Error('that code is wrong or has expired'), { status: 403 });
        }
        this.links.delete(want);
        const entry = { ...l.entry, label: cleanLabel(label, 'Phone') };
        const key = l.key.toString('base64url');
        l.key.fill(0);
        this.entries.push(entry);
        this._changed();
        return { device: this.publicDevice(entry), key };
    }

    /** Whether a link is waiting, and until when. Never the code. */
    linkPending() {
        this._sweepLinks();
        const l = [...this.links.values()][0];
        return l ? { expiresAt: l.expiresAt } : null;
    }
}

// ── asking sudo whether a password is right ───────────────────────────────

/** The sudo to ask: TGXCODE_SUDO_BIN (tests), else the system's, else PATH's. */
function sudoBin() {
    if (process.env.TGXCODE_SUDO_BIN) return process.env.TGXCODE_SUDO_BIN;
    for (const p of ['/usr/bin/sudo', '/bin/sudo', '/usr/local/bin/sudo']) {
        try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* next */ }
    }
    return 'sudo';
}

function run(bin, args, input, timeoutMs) {
    return new Promise((resolve) => {
        // A small, known environment: no SUDO_ASKPASS for sudo to wander off to,
        // and C messages. The password goes on stdin and nowhere else — never
        // argv, which every process on the machine can read, never the env.
        const env = { PATH: process.env.PATH || '/usr/bin:/bin', LC_ALL: 'C' };
        for (const k of ['HOME', 'USER', 'LOGNAME']) if (process.env[k]) env[k] = process.env[k];
        let child;
        try {
            child = spawn(bin, args, { env, stdio: ['pipe', 'ignore', 'ignore'] });
        } catch {
            return resolve({ code: null, missing: true });
        }
        let done = false;
        const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } finish({ code: null, timedOut: true }); }, timeoutMs);
        child.on('error', (err) => finish({ code: null, missing: err.code === 'ENOENT' }));
        child.on('close', (code) => finish({ code }));
        child.stdin.on('error', () => { /* sudo did not need to read it */ });
        child.stdin.end(input == null ? '' : `${input}\n`);
    });
}

/**
 * Does sudo accept this password? `'ok'`, `'wrong'`, `'unavailable'` (no sudo)
 * or `'timeout'`.
 *
 * `sudo -S -k -p '' -v`: read the password from stdin, ignore any cached
 * credential, print no prompt, and run nothing. Then `sudo -k`, so the check
 * leaves no credential cached for this bridge's process. With no terminal, both
 * sudos key that cache on the parent process, and nothing else is a child of the
 * bridge that runs sudo — but there is no reason to leave one lying about.
 */
async function verifyPassword(password, { bin = sudoBin(), timeoutMs = 20_000 } = {}) {
    const r = await run(bin, ['-S', '-k', '-p', '', '-v'], password, timeoutMs);
    if (r.missing) return 'unavailable';
    if (r.timedOut) return 'timeout';
    if (r.code !== 0) return 'wrong';
    await run(bin, ['-k'], null, 5000);
    return 'ok';
}

// ── counting refusals ─────────────────────────────────────────────────────

/**
 * Failures in a sliding window, per key. `fail(k)` records one and says how many
 * there have been; `blocked(k)` is when the key may try again, or 0.
 *
 * Used twice: sudo's verdict on a typed password (three wrong in five minutes,
 * so a run of typos does not trip pam_faillock), and a device key that does not
 * open its entry (five in ten minutes locks that device for the rest of the
 * window). A 256-bit key is not going to be guessed either way; the point of the
 * second is that trying is loud — counted, logged, shown in Settings.
 */
class Refusals {
    constructor({ max, windowMs, now = Date.now }) {
        this.max = max;
        this.windowMs = windowMs;
        this.now = now;
        /** @type {Map<string, number[]>} */
        this.hits = new Map();
    }

    _recent(k) {
        const cutoff = this.now() - this.windowMs;
        const list = (this.hits.get(k) || []).filter(t => t > cutoff);
        if (list.length) this.hits.set(k, list); else this.hits.delete(k);
        return list;
    }

    fail(k) {
        const list = this._recent(k);
        list.push(this.now());
        this.hits.set(k, list);
        return list.length;
    }

    count(k) { return this._recent(k).length; }

    blocked(k) {
        const list = this._recent(k);
        return list.length >= this.max ? list[list.length - this.max] + this.windowMs : 0;
    }

    clear(k) { this.hits.delete(k); }
}

module.exports = {
    SudoVault, Refusals, verifyPassword, sudoBin, parseDeviceHeader, passwordProblem, cleanLabel,
    normaliseCode, MAX_PASSWORD, LINK_MS,
};
