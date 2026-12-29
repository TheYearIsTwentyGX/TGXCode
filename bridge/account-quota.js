'use strict';

// What is left of each account's quota.
//
// The built-in accounts keep the meters they always had: bridge/usage.js with its
// status line and beacon, and bridge/codex/quota.js. This adds one of the same kind
// for every account signed in to since, and files each reading under the account it
// came from. The rest of the bridge asks here by account id.
//
// **A reading belongs to the account the process was started on**, not the one its
// session is on now: a chat moved to another account mid-turn finishes the turn on
// the old one. bridge/runner.js passes that id along. A reading from an account that
// is no longer on the list is dropped, and never given to another.
//
// **An added Claude account is asked, not harvested.** `get_usage` answers without a
// turn (bridge/runtimes/claude/client.js). Its fields are the ones the Agent SDK's types
// describe, percentages 0-100 and ISO times; that answer has not been seen from a real
// signed-in account, so windowsFrom() takes only what it recognises. When it says
// nothing the beacon is tried, where the user has turned that on. Its terminal can meet
// a trust prompt the account has never answered, so one failure stops the automatic
// tries until somebody presses Refresh.
//
// Files: `quota/<account id>.json` in the state directory, percentages and times only.

const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');

const { STATE_DIR } = require('./config');
const homes = require('./account-homes');
const { isBuiltin } = require('./accounts');
const { Beacon } = require('./beacon');
const { CodexQuota, askAppServer } = require('./codex/quota');
const { childEnv, openClaude } = require('./runtimes/claude/client');
const { Usage } = require('./usage');

const DIR = path.join(STATE_DIR, 'quota');
const STALE_MS = 10 * 60_000;
const ASK_MS = 30_000;
/** The windows of a `get_usage` answer that are the same as the ones a turn reports. */
const ASKED = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'];

const filesOf = (id) => ({ stateFile: path.join(DIR, `${id}.json`), statuslineFile: path.join(DIR, `${id}-statusline.json`) });

/** `{type: {usedPercent, resetsAt}}` from a `get_usage` answer, or null when it holds none. */
function windowsFrom(answer) {
    const limits = answer && answer.rate_limits;
    if (!limits || typeof limits !== 'object') return null;
    const out = {};
    for (const type of ASKED) {
        const pct = limits[type] && limits[type].utilization;
        if (typeof pct !== 'number' || !(pct >= 0 && pct <= 100)) continue;
        const at = typeof limits[type].resets_at === 'string' ? Date.parse(limits[type].resets_at) : NaN;
        out[type] = { usedPercent: pct, resetsAt: Number.isFinite(at) ? Math.round(at / 1000) : null };
    }
    return Object.keys(out).length ? out : null;
}

async function askClaude(account) {
    const c = openClaude(account);
    let timer;
    try {
        return await Promise.race([
            // Without skip_behaviors it reads a week of transcripts to answer.
            c.ask({ subtype: 'initialize' }).then(() => c.ask({ subtype: 'get_usage', skip_behaviors: true })),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Claude Code took too long to answer')), ASK_MS); }),
        ]);
    } finally {
        clearTimeout(timer);
        c.stop();
    }
}

/** Emits `changed` when a reading moved. */
class AccountQuotas extends EventEmitter {
    /**
     * @param {object} o
     * @param {import('./accounts').Accounts} o.accounts
     * @param {Usage} o.usage  the built-in Claude account's
     * @param {CodexQuota} o.codexQuota  the built-in Codex account's
     * @param {() => object} o.quotaPrefs  the user's `quota` settings
     * @param {() => Promise<boolean>} o.codexInstalled
     */
    constructor({ accounts, usage, codexQuota, quotaPrefs, codexInstalled, ask = askClaude, beacon = new Beacon(), now = Date.now }) {
        super();
        Object.assign(this, { accounts, quotaPrefs, codexInstalled, ask, beacon, now });
        this.builtin = { claude: usage, codex: codexQuota };
        this.added = new Map();   // account id -> {meter, askedAt, error, beaconFailed, inflight}
    }

    _of(account) {
        let e = this.added.get(account.id);
        if (!e) {
            const meter = account.runtime === 'codex'
                ? new CodexQuota({ installed: this.codexInstalled, ask: () => askAppServer({ env: childEnv(account) }) })
                : new Usage(filesOf(account.id));
            if (account.runtime === 'codex') meter.on('changed', () => this.emit('changed'));
            e = { meter, askedAt: 0, error: null, beaconFailed: false, inflight: null };
            this.added.set(account.id, e);
        }
        return e;
    }

    /** The meter of an account of this runtime, or null when there is none to give it to. */
    _meter(id, runtime) {
        const account = this.accounts.get(id);
        if (!account || account.runtime !== runtime) return null;
        return isBuiltin(id) ? this.builtin[id] : this._of(account).meter;
    }

    /** A Claude process's `rate_limit_info`. True when it moved what a client would see. */
    noteRateLimit(id, info) {
        const m = this._meter(id, 'claude');
        return m ? m.noteRateLimitEvent(info) : false;
    }

    /** A Codex process's pushed windows. Its meter says by itself when they moved. */
    noteLimits(id, limits) {
        const m = this._meter(id, 'codex');
        if (m) m.notePush(limits);
    }

    /** An account's usage windows, for whatever has to decide on them. */
    windowsOf(id) {
        const account = this.accounts.get(id);
        const snap = account && this._meter(id, account.runtime).snapshot();
        return (snap && snap.windows) || [];
    }

    /**
     * Every account with its windows, in the list's order, for `accounts` on
     * `GET /api/quota`. `known` is the built-in ones' windows by id, already read, so
     * that both places in the payload carry the same ones.
     */
    list(known = {}) {
        const all = this.accounts.list();
        for (const id of this.added.keys()) if (!all.some(a => a.id === id)) this.added.delete(id);
        return all.map((a) => {
            const e = isBuiltin(a.id) ? null : this._of(a);
            const snap = e && e.meter.snapshot();
            const windows = e ? (snap && snap.windows) || [] : known[a.id] || [];
            const seen = windows.map(w => w.usedPercentAt).filter(Number.isFinite);
            const codex = a.runtime === 'codex' ? (e ? e.meter : this.builtin.codex) : null;
            return {
                id: a.id, runtime: a.runtime, label: a.label, color: a.color, builtin: !e,
                isDefault: this.accounts.defaultFor(a.runtime).id === a.id,
                plan: a.identity.plan || (codex && codex.account && codex.account.planType) || null,
                signedIn: codex && codex.signedIn !== null ? codex.signedIn : a.signedIn,
                windows,
                capturedAt: seen.length ? Math.max(...seen) : null,
                refreshing: !!(e && e.inflight),
                error: e ? e.error || (codex && codex.error) || null : null,
            };
        });
    }

    /** Ask an added account now. True when it said something. Never rejects. */
    refresh(id, { auto = false } = {}) {
        const account = this.accounts.get(id);
        if (!account || isBuiltin(id)) return Promise.resolve(false);
        const e = this._of(account);
        if (account.runtime === 'codex') return auto ? e.meter.refreshIfStale() : e.meter.refresh();
        if (!e.inflight) {
            e.askedAt = this.now();
            e.inflight = this._refreshClaude(account, e, auto).catch((err) => { e.error = err.message; return false; })
                .finally(() => { e.inflight = null; this.emit('changed'); });
        }
        return e.inflight;
    }

    async _refreshClaude(account, e, auto) {
        try {
            const windows = windowsFrom(await this.ask(account));
            if (windows) {
                e.meter.noteAsked(windows);
                e.error = null;
                return true;
            }
            e.error = 'Claude Code reported no usage for this account.';
        } catch (err) {
            e.error = `Claude Code could not be asked: ${err.message}`;
        }
        const q = this.quotaPrefs();
        if (!q.beaconDir || this.beacon.busy) return false;
        if (auto && (!q.beacon || e.beaconFailed)) return false;
        const last = e.meter.beaconRanAt();
        if (auto && last && this.now() - last * 1000 < Math.max(1, q.beaconEveryMinutes || 20) * 60_000) return false;
        e.meter.noteBeaconRun(Math.floor(this.now() / 1000));
        const out = await this.beacon.run(q.beaconDir, homes.envFor(account));
        e.beaconFailed = !out.ok;
        e.error = out.ok ? null : `${e.error} The beacon did not help: ${out.reason}.`;
        return out.ok;
    }

    /** Ask every added account whose last reading is old. For the bridge's own clock. */
    async tick() {
        for (const a of this.accounts.list()) {
            if (isBuiltin(a.id) || a.signedIn === false) continue;
            const e = this._of(a);
            if (a.runtime !== 'codex') {
                if (this.now() - e.askedAt < STALE_MS) continue;
                const seen = Math.max(0, ...e.meter.snapshot().windows.map(w => w.usedPercentAt || 0));
                if (this.now() - seen * 1000 < STALE_MS) continue;
            }
            // One at a time: each is a process.
            await this.refresh(a.id, { auto: true });
        }
    }

    /** An account was removed: its readings go with it. */
    forget(id) {
        const e = this.added.get(id);
        this.added.delete(id);
        if (isBuiltin(id)) return;
        if (e && e.meter instanceof Usage) e.meter.stop();
        for (const f of Object.values(filesOf(id))) fs.rmSync(f, { force: true });
    }

    shutdown() { this.beacon.shutdown(); }
}

module.exports = { AccountQuotas, windowsFrom, DIR };
