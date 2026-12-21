'use strict';

// A ceiling on what one session may spend, for work nobody is watching.
//
// A schedule fires at 2 AM, an orchestrator spawns a worker, an attempt runs
// beside three others: none of them has a person reading along who would notice
// a loop. This is the brake. A session given a budget is soft-stopped (the
// interrupt a Stop press sends, never a kill) once it has spent that much, and a
// loud notification says so.
//
// **The unit is per session, and that rules out a quota percentage.** The
// five-hour and seven-day windows are account-wide: every session and every
// claude.ai tab draws on them, and the runner deliberately forwards `quota`
// without a sessionId because which session saw it says nothing. A budget of
// "10% of the window" would trip on somebody else's work and miss its own. The
// account-wide brake already exists as the orchestrator's usage cutoff
// (`usageStop` in bridge/orchestrators.js). What exists per session is
// bridge/spend-index.js's figure, so that is the unit:
//
//   Claude   `{usd}`, **API-equivalent** dollars — list price, not a bill. The
//            bridge cannot tell a subscription from an API key, so every place a
//            budget is shown says so.
//   Codex    `{tokens}`, because spend-index never prices Codex.
//
// Which one a runtime takes is its `budgetUnit` in bridge/runtimes/index.js; a
// runtime without one takes no budget.
//
// **Watched as it changes, not polled.** The authoritative check rides on the
// `spend.refreshSession` server.js already runs at every turn's end. A turn can
// run for an hour, so a check only there would cap nothing: for budgeted
// sessions only, a runner status event also prompts a refresh, at most once per
// CHECK_EVERY_MS each. refreshSession reads only the bytes written since the last
// read, and a session without a budget costs nothing at all.
//
// **One notice per trip.** Once a session is over, `trippedAt` is set and the
// notice filed. After that its send queue is **held** (`isHeld`, wired into the
// pool's `holdFor` in server.js): an orchestrator's nudge or a message you type
// waits on the composer instead of starting a turn. Raising or clearing the
// budget re-arms it and lets the queue go.
//
// Held rather than started and then interrupted. An interrupt that reaches the
// CLI before it has picked up the turn's message can leave the turn wedged, and
// a turn that starts costs money before it can be stopped. For the same reason
// the mid-turn check waits until a turn is a few seconds old.
//
// Stored beside the other state, read-merged on write, because the everyday and a
// development bridge share STATE_DIR. Only the bridge that runs a session acts on
// it; the store just remembers the limit.

const fs = require('fs');
const path = require('path');

const { STATE_DIR } = require('./config');
const runtimes = require('./runtimes');

const FILE = path.join(STATE_DIR, 'budgets.json');
const VERSION = 1;
const CHECK_EVERY_MS = 30_000;
// A turn younger than this is not measured mid-turn (see the header).
const SETTLE_MS = 5_000;
const MAX_USD = 10_000;
const MAX_TOKENS = 10_000_000_000;
// A finished session's entry is kept this long, then dropped on the next save.
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

const HINT = 'API-equivalent: on a Claude plan this is a list-price estimate, not a charge.';

/**
 * A budget from the wire: `{usd?, tokens?}`, or null for none.
 * @returns {{budget: object|null} | {error: string}}
 */
function parseBudget(raw) {
    if (raw === null || raw === undefined || raw === '') return { budget: null };
    if (typeof raw !== 'object' || Array.isArray(raw)) {
        return { error: 'budget must be an object, {usd} or {tokens}, or null' };
    }
    const out = {};
    if (raw.usd !== undefined && raw.usd !== null) {
        const v = Number(raw.usd);
        if (!Number.isFinite(v) || v <= 0 || v > MAX_USD) {
            return { error: `budget.usd must be a number above 0 and at most ${MAX_USD}` };
        }
        out.usd = Math.round(v * 100) / 100 || 0.01;
    }
    if (raw.tokens !== undefined && raw.tokens !== null) {
        const v = Number(raw.tokens);
        if (!Number.isInteger(v) || v <= 0 || v > MAX_TOKENS) {
            return { error: `budget.tokens must be a whole number above 0 and at most ${MAX_TOKENS}` };
        }
        out.tokens = v;
    }
    if (!('usd' in out) && !('tokens' in out)) return { error: 'budget needs usd or tokens' };
    return { budget: out };
}

/**
 * The part of a budget that applies to a runtime, in its unit: `{usd}` for
 * Claude, `{tokens}` for Codex. Null when the budget has none of that unit, or
 * the runtime takes no budget.
 */
function limitFor(budget, runtime) {
    if (!budget) return null;
    const unit = runtimes.budgetUnitOf(runtime);
    if (unit === 'tokens') return budget.tokens ? { tokens: budget.tokens } : null;
    if (unit === 'usd') return budget.usd ? { usd: budget.usd } : null;
    return null;
}

/** A refusal when a budget has nothing for this runtime, else null. */
function fitsRuntime(budget, runtime) {
    if (!budget || limitFor(budget, runtime)) return null;
    const unit = runtimes.budgetUnitOf(runtime);
    const who = runtimes.readable(runtime || runtimes.DEFAULT) ? runtimes.agentOf(runtime).name : String(runtime);
    if (unit === 'tokens') return `a ${who} budget is in tokens: give budget.tokens`;
    if (unit === 'usd') return `a ${who} budget is in API-equivalent dollars: give budget.usd`;
    return `a ${who} session takes no budget`;
}

/** The lower of two budgets, key by key; either may be null. */
function tighter(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    const out = {};
    for (const k of ['usd', 'tokens']) {
        const xs = [a[k], b[k]].filter(v => Number.isFinite(v));
        if (xs.length) out[k] = Math.min(...xs);
    }
    return out;
}

/** What a spend-index result counts against a limit. */
function spentOf(totals, limit) {
    if (!totals || !limit) return 0;
    return limit.usd !== undefined ? Number(totals.costUsd) || 0 : Number(totals.tokens) || 0;
}

/** "$5.00 API-equivalent" or "2,000,000-token". */
function describeLimit(limit) {
    if (!limit) return '';
    return limit.usd !== undefined
        ? `$${limit.usd.toFixed(2)} API-equivalent`
        : `${limit.tokens.toLocaleString('en-US')}-token`;
}

const WHO = { worker: 'Worker', schedule: 'Schedule', attempt: 'Attempt', session: 'Session' };

/** `Worker "X" hit its $5.00 API-equivalent budget`. */
function tripText(entry) {
    const src = entry.source || {};
    const who = WHO[src.kind] || 'Session';
    return `${who}${src.title ? ` "${src.title}"` : ''} hit its ${describeLimit(entry.limit)} budget`;
}

/**
 * Pure: is this entry over, given a spend-index result? `spent` is what counts
 * against the limit, net of the baseline.
 */
function check(entry, out) {
    if (!entry || !entry.limit || !out) return { over: false, spent: 0 };
    const spent = Math.max(0, spentOf(out.totals, entry.limit) - (entry.baseline || 0));
    const cap = entry.limit.usd !== undefined ? entry.limit.usd : entry.limit.tokens;
    return { over: spent >= cap, spent };
}

class Budgets {
    /**
     * @param {object} o
     * @param {string} [o.file]
     * @param {(id: string) => Promise<object|null>} [o.refresh] spend-index's refreshSession for one id
     * @param {(id: string, entry: object, info: {first: boolean, spent: number}) => void} [o.onTrip]
     */
    constructor({ file = FILE, now = Date.now, refresh = null, onTrip = null, everyMs = CHECK_EVERY_MS } = {}) {
        this.file = file;
        this.now = now;
        this.refresh = refresh;
        this.onTrip = onTrip || (() => {});
        this.everyMs = everyMs;
        this.entries = new Map();
        this._stamp = null;
        this._lastCheck = new Map();
        this._checking = new Set();
    }

    _read() {
        try {
            const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            return raw && raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {};
        } catch { return {}; }
    }

    _load() {
        let st;
        try { st = fs.statSync(this.file); } catch { return; }
        const stamp = `${st.mtimeMs}:${st.size}`;
        if (stamp === this._stamp) return;
        this._stamp = stamp;
        for (const [id, e] of Object.entries(this._read())) {
            const mine = this.entries.get(id);
            if (!mine || (e.updatedAt || 0) > (mine.updatedAt || 0)) this.entries.set(id, e);
        }
    }

    _save() {
        // Merge what another bridge wrote since, newest entry wins.
        const disk = this._read();
        for (const [id, e] of Object.entries(disk)) {
            const mine = this.entries.get(id);
            if (!mine || (e.updatedAt || 0) > (mine.updatedAt || 0)) this.entries.set(id, e);
        }
        const cutoff = this.now() - KEEP_MS;
        for (const [id, e] of this.entries) {
            if ((e.updatedAt || 0) < cutoff) this.entries.delete(id);
        }
        const out = { version: VERSION, sessions: Object.fromEntries(this.entries) };
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            const tmp = `${this.file}.${process.pid}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(out, null, 2));
            fs.renameSync(tmp, this.file);
            const st = fs.statSync(this.file);
            this._stamp = `${st.mtimeMs}:${st.size}`;
        } catch { /* the next save tries again */ }
    }

    get(sessionId) {
        this._load();
        const e = this.entries.get(sessionId);
        return e && !e.cleared ? e : null;
    }

    /**
     * Set, change or clear (`limit` null) a session's budget. A change re-arms a
     * tripped one. `baseline` is what the session had already spent, in the
     * limit's unit; kept from the existing entry on a change, so raising $5 to
     * $10 means $10 in all, not $10 more.
     */
    set(sessionId, limit, { source = null, baseline = 0 } = {}) {
        this._load();
        const prev = this.get(sessionId);
        if (!limit) {
            if (!prev) return null;
            // A tombstone, not a delete: the merge in _save would bring the
            // entry back from disk otherwise.
            this.entries.set(sessionId, { cleared: true, updatedAt: this.now() });
            this._lastCheck.delete(sessionId);
            this._save();
            return null;
        }
        const sameUnit = prev && prev.limit && (('usd' in prev.limit) === ('usd' in limit));
        const entry = {
            limit,
            source: source || (prev && prev.source) || { kind: 'session' },
            baseline: sameUnit ? prev.baseline || 0 : baseline,
            trippedAt: null,
            createdAt: prev ? prev.createdAt : this.now(),
            updatedAt: this.now(),
        };
        this.entries.set(sessionId, entry);
        this._lastCheck.delete(sessionId);
        this._save();
        return entry;
    }

    /** A Codex session's id was minted after the budget was set under a placeholder. */
    rekey(from, to) {
        this._load();
        const e = this.get(from);
        if (!e) return false;
        this.entries.set(from, { cleared: true, updatedAt: this.now() });
        this.entries.set(to, { ...e, updatedAt: this.now() });
        this._save();
        return true;
    }

    /** `{limit, spent, trippedAt, basis, source, hint}` for a client, or null. */
    status(sessionId, out) {
        const e = this.get(sessionId);
        if (!e) return null;
        const usd = e.limit.usd !== undefined;
        return {
            limit: e.limit,
            spent: out ? check(e, out).spent : null,
            trippedAt: e.trippedAt || null,
            basis: usd ? 'api-equivalent' : 'tokens',
            source: e.source || null,
            ...(usd ? { hint: HINT } : {}),
        };
    }

    /**
     * Judge a fresh spend-index result. Over, the session is tripped: the first
     * time with a notice (`first`), after that quietly.
     * @returns {{over: boolean, spent: number, first?: boolean}|null}
     */
    onSpend(sessionId, out) {
        const e = this.get(sessionId);
        if (!e || !out) return null;
        const res = check(e, out);
        this._lastCheck.set(sessionId, this.now());
        if (!res.over) return res;
        const first = !e.trippedAt;
        if (first) {
            e.trippedAt = this.now();
            e.updatedAt = e.trippedAt;
            this._save();
        }
        this.onTrip(sessionId, e, { first, spent: res.spent });
        return { ...res, first };
    }

    /** Is this session's queue held, its budget spent? */
    isHeld(sessionId) {
        const e = this.get(sessionId);
        return !!(e && e.trippedAt);
    }

    /**
     * A runner status, from pool 'status'. Cheap for a session with no budget.
     * An armed busy one is re-measured at most every `everyMs`, once its turn is
     * SETTLE_MS old. A tripped one is left to the hold.
     */
    onStatus(s) {
        if (!s || !s.sessionId || s.state !== 'busy') return;
        const e = this.get(s.sessionId);
        if (!e || e.trippedAt) return;
        if (Number.isFinite(s.busySince) && this.now() - s.busySince < SETTLE_MS) return;
        const last = this._lastCheck.get(s.sessionId) || 0;
        if (this.now() - last < this.everyMs || !this.refresh) return;
        if (this._checking.has(s.sessionId)) return;
        this._lastCheck.set(s.sessionId, this.now());
        this._checking.add(s.sessionId);
        Promise.resolve(this.refresh(s.sessionId))
            .then(out => this.onSpend(s.sessionId, out))
            .catch(() => { /* the turn's end catches up */ })
            .finally(() => this._checking.delete(s.sessionId));
    }
}

module.exports = {
    Budgets, parseBudget, limitFor, fitsRuntime, tighter, spentOf, describeLimit, tripText, check,
    FILE, HINT, CHECK_EVERY_MS, SETTLE_MS,
};
