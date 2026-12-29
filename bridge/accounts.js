'use strict';

// The Claude and Codex accounts sessions can run on, and which one each does.
//
// docs/plans/29-accounts.md has the design. In short: an account is a config
// directory (bridge/account-homes.js), chosen by environment variable when a
// session's process starts. This is the list of them, in `accounts.json`.
//
// **No token is ever in here**, or anywhere else this bridge reads. The CLIs keep
// their own credentials inside the account's directory. What this holds is a name, a
// colour, and what the CLI said about who is signed in.
//
// **Every runtime has a built-in account**, whose id is the runtime's name. It is the
// login you already had: `~/.claude` and `~/.codex`, used with no variable set at all.
// It is stored once it has been renamed or asked who it is, and never removed.
//
// **Which account a session is on is a flag** (bridge/flags.js), written when the
// session is made. No flag means the built-in one, so every session from before this
// existed, and every one started in a terminal, is on the login it always was, and
// changing the default for new sessions moves none that exist. A flag naming an
// account that is gone is an error and not a reason to use another: the alternative
// is spending somebody's other subscription without saying so.
//
// Shared by every bridge on the machine, like flags.json, and so written the same
// way: a write is a list of changes replayed onto a fresh read, and a read stats the
// file for another bridge's write. Written at once rather than debounced, because it
// changes a few times a year and a login that is not recorded is lost.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const cfg = require('./config');
const runtimes = require('./runtimes');

const STATE_FILE = path.join(cfg.STATE_DIR, 'accounts.json');
const VERSION = 1;
const REFRESH_MS = 1000;
const MAX_LABEL = 60;
const MAX_ACCOUNTS = 20;
/** A stored id becomes a directory name, so nothing else is ever accepted as one. */
const ID_RE = /^[a-z0-9]{4,32}$/;
const COLOR_RE = /^#[0-9a-f]{6}$/i;

/** What an added account is drawn in until somebody picks: told apart on light and dark. */
const COLORS = ['#d97757', '#3f8fd2', '#4c9f70', '#a06cd5', '#c98a1b', '#d0568b'];

const RUNTIMES = Object.keys(runtimes.RUNTIMES);
const isBuiltin = (id) => RUNTIMES.includes(id);
/** The built-in account of a runtime: its id is the runtime's own name. */
const builtinId = (runtime) => runtime || runtimes.DEFAULT;

const str = (v, max = 200) => (typeof v === 'string' && v.trim()
    ? v.replace(/\s+/g, ' ').trim().slice(0, max) : null);

function refuse(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

function cleanIdentity(v) {
    const o = v && typeof v === 'object' ? v : {};
    return { email: str(o.email), org: str(o.org), plan: str(o.plan, 60) };
}

/** A row as stored, or null when it is not one. Field by field, so nothing rides along. */
function clean(row) {
    if (!row || typeof row !== 'object' || !RUNTIMES.includes(row.runtime)) return null;
    const builtin = row.id === row.runtime;
    if (!builtin && (typeof row.id !== 'string' || !ID_RE.test(row.id) || isBuiltin(row.id))) return null;
    return {
        id: row.id,
        runtime: row.runtime,
        label: str(row.label, MAX_LABEL) || 'Main',
        color: typeof row.color === 'string' && COLOR_RE.test(row.color) ? row.color.toLowerCase() : null,
        createdAt: Number.isFinite(row.createdAt) ? row.createdAt : 0,
        // Null until the CLI has been asked.
        signedIn: typeof row.signedIn === 'boolean' ? row.signedIn : null,
        checkedAt: Number.isFinite(row.checkedAt) ? row.checkedAt : null,
        identity: cleanIdentity(row.identity),
    };
}

const emptyState = () => ({ rows: new Map(), defaults: {} });

function parse(raw) {
    const data = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (data.version !== VERSION) return null;
    const st = emptyState();
    for (const r of Array.isArray(data.accounts) ? data.accounts : []) {
        const row = clean(r);
        if (row) st.rows.set(row.id, row);
    }
    const d = data.defaults && typeof data.defaults === 'object' ? data.defaults : {};
    for (const rt of RUNTIMES) if (typeof d[rt] === 'string') st.defaults[rt] = d[rt];
    return st;
}

const builtinRow = (runtime) => clean({ id: runtime, runtime });

/** One change, applied when it is made and again when it is replayed. See flags.js. */
function applyOp(st, op) {
    switch (op.kind) {
        case 'put':
            st.rows.set(op.row.id, op.row);
            break;
        case 'patch': {
            const row = st.rows.get(op.id) || (isBuiltin(op.id) ? builtinRow(op.id) : null);
            const next = row && clean({ ...row, ...op.patch });
            if (next) st.rows.set(op.id, next);
            break;
        }
        case 'remove':
            st.rows.delete(op.id);
            for (const rt of RUNTIMES) if (st.defaults[rt] === op.id) delete st.defaults[rt];
            break;
        case 'default':
            if (op.id === op.runtime) delete st.defaults[op.runtime];
            else st.defaults[op.runtime] = op.id;
            break;
    }
}

class Accounts {
    constructor(file = STATE_FILE) {
        this.file = file;
        Object.assign(this, emptyState());
        this._seen = null;
        this._checkedAt = 0;
        // Set when the file is there and cannot be used. Writing then would replace
        // the only record of which directories hold logins with an empty one.
        this.broken = null;
        this.load();
    }

    load(ops = []) {
        let raw, stat;
        try {
            stat = fs.statSync(this.file);
            raw = fs.readFileSync(this.file, 'utf8');
        } catch (err) {
            if (err.code !== 'ENOENT') { this.broken = err.message; return; }
            raw = null;
        }
        try {
            const st = raw === null ? emptyState() : parse(raw);
            if (!st) throw new Error('it was written by another version');
            for (const op of ops) applyOp(st, op);
            Object.assign(this, st);
            this._seen = stat ? `${stat.mtimeMs}:${stat.size}` : null;
            this.broken = null;
        } catch (err) {
            if (!this.broken) console.error(`[tgxcode] cannot use ${this.file}: ${err.message}`);
            this.broken = err.message;
        }
    }

    /** Pick up another bridge's write, one `stat` a second at most. */
    refresh() {
        const now = Date.now();
        if (now - this._checkedAt < REFRESH_MS) return;
        this._checkedAt = now;
        let seen = null;
        try { const s = fs.statSync(this.file); seen = `${s.mtimeMs}:${s.size}`; } catch { /* absent */ }
        if (seen !== this._seen) this.load();
    }

    _commit(...ops) {
        this.load(ops);
        if (this.broken) throw refuse(500, 'accounts-unreadable', `${this.file} cannot be used: ${this.broken}`);
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify({
            version: VERSION, defaults: this.defaults, accounts: [...this.rows.values()],
        }, null, 2)}\n`, { mode: 0o600 });
        fs.renameSync(tmp, this.file);
        const s = fs.statSync(this.file);
        this._seen = `${s.mtimeMs}:${s.size}`;
    }

    /** One account, built-in ones included, or null. */
    get(id) {
        this.refresh();
        return this.rows.get(id) || (isBuiltin(id) ? builtinRow(id) : null);
    }

    /** Built-in first, then in the order they were added. */
    list(runtime = null) {
        this.refresh();
        const out = [];
        for (const rt of runtime ? [runtime] : RUNTIMES) {
            out.push(this.get(rt));
            out.push(...[...this.rows.values()].filter(r => r.runtime === rt && r.id !== rt)
                .sort((a, b) => a.createdAt - b.createdAt));
        }
        return out;
    }

    /** The account a new session of this runtime starts on when nobody picks one. */
    defaultFor(runtime = runtimes.DEFAULT) {
        this.refresh();
        const row = this.rows.get(this.defaults[runtime]);
        return row && row.runtime === runtime ? row : this.get(builtinId(runtime));
    }

    /** `id` checked for a runtime: the account, or a 400 saying what is wrong. */
    require(id, runtime) {
        const row = typeof id === 'string' ? this.get(id) : null;
        if (!row) throw refuse(400, 'unknown-account', 'No such account. It may have been removed; pick another.');
        if (row.runtime !== runtime) {
            throw refuse(400, 'account-runtime', `${row.label} is a ${row.runtime} account, not a ${runtime} one`);
        }
        return row;
    }

    /**
     * The `account` of something stored to be started later, a draft or a schedule,
     * made to fit its runtime. `fields` is the write and `before` the row it changes.
     * Moving the row to the other runtime drops an account it was not given again.
     * @returns {string|null} what is wrong with the pick, for a 400
     */
    fitPick(fields, before = {}) {
        const runtime = fields.runtime || before.runtime || runtimes.DEFAULT;
        if (fields.account) {
            try { this.require(fields.account, runtime); } catch (err) { return err.message; }
        } else if (fields.account === undefined && before.account && runtime !== before.runtime) {
            fields.account = null;
        }
        return null;
    }

    /**
     * The account a session runs on, from its flag. Throws `account-missing` when the
     * flag names one that is gone; see the header.
     */
    forSession(flag, runtime = runtimes.DEFAULT) {
        const row = this.get(flag || builtinId(runtime));
        if (row && row.runtime === runtime) return row;
        throw refuse(409, 'account-missing',
            'The account this session ran on has been removed. Pick an account for it to carry on.');
    }

    /** An id for an account not on the list yet: its directory comes first. */
    newId() { return crypto.randomBytes(6).toString('hex'); }

    /** Throws when one more cannot be added, so a sign-in is not begun for nothing. */
    checkRoom(runtime) {
        if (!RUNTIMES.includes(runtime)) throw refuse(400, 'unknown-runtime', `unknown runtime: ${runtime}`);
        if (this.list().length >= MAX_ACCOUNTS) throw refuse(409, 'too-many', `at most ${MAX_ACCOUNTS} accounts`);
        if (this.broken) throw refuse(500, 'accounts-unreadable', `${this.file} cannot be used: ${this.broken}`);
    }

    /** The next of COLORS nobody of this runtime has. */
    freeColor(runtime) {
        const used = new Set(this.list(runtime).map(r => r.color));
        return COLORS.find(c => !used.has(c)) || COLORS[this.list(runtime).length % COLORS.length];
    }

    add({ id, runtime, label, color, identity, signedIn, checkedAt }) {
        this.checkRoom(runtime);
        const row = clean({ id: id || this.newId(), runtime,
            label: str(label, MAX_LABEL) || `Account ${this.list(runtime).length + 1}`,
            color: color || this.freeColor(runtime), identity, signedIn, checkedAt, createdAt: Date.now() });
        this._commit({ kind: 'put', row });
        return this.get(row.id);
    }

    /** Change a name, a colour, or what the CLI said about the login. */
    update(id, patch) {
        if (!this.get(id)) throw refuse(404, 'unknown-account', 'no such account');
        const p = {};
        for (const k of ['label', 'color', 'signedIn', 'checkedAt', 'identity']) if (k in patch) p[k] = patch[k];
        this._commit({ kind: 'patch', id, patch: p });
        return this.get(id);
    }

    setDefault(id) {
        const row = this.get(id);
        if (!row) throw refuse(404, 'unknown-account', 'no such account');
        this._commit({ kind: 'default', runtime: row.runtime, id });
        return row;
    }

    /** Forget an account. Its directory is bridge/account-homes.js's to delete. */
    remove(id) {
        if (isBuiltin(id)) throw refuse(400, 'builtin', 'the built-in account cannot be removed');
        if (!this.get(id)) throw refuse(404, 'unknown-account', 'no such account');
        this._commit({ kind: 'remove', id });
    }
}

module.exports = { Accounts, STATE_FILE, ID_RE, COLOR_RE, MAX_LABEL, builtinId, isBuiltin };
