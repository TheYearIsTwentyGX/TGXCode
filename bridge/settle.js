'use strict';

// Finished sessions getting out of the way on their own: auto-settle and snooze.
//
// **Settling is archiving, done by the app, with a reason.** There is no third
// state beside "in the rail" and "archived". When every pull request a session
// raised is merged or closed, or (if switched on) it has sat idle for N days,
// the app archives it and records why — `settled {reason, at, pr?}` beside the
// flag in bridge/flags.js. Archive already means "done, still searchable, still
// reachable", which is all a settled session needs to be. The record adds two
// things an ordinary archive does not have:
//
//   * **It comes back on a new message.** Only the app's own decision is ever
//     undone by the app. A session *you* archived stays archived whatever
//     arrives in it, because that was your call; one the app archived returns
//     the moment somebody — you in a terminal, an orchestrator, a wake-up —
//     sends it a message.
//   * **It says why**, as a system row in the conversation (bridge/session-notes.js)
//     and on the row's tooltip.
//
// Hide finished (web/rail.js) is left as it is: a view filter over the same
// "every PR is done" test, which works before, without, and alongside this.
//
// **Snooze is new state**, because nothing existing meant "hidden until X, then
// back". `snoozed {until, at}`: `until` is epoch ms or null for "until something
// happens". A snoozed session is off the rail's cards, the live board and the
// taskboard, and wakes early on an ask (a permission, a plan, a question, a
// sudo or secret ask), an error, or a new user message — so a snooze can never
// hide something that is waiting on you.
//
// **Not a backlog sweep.** The first tick stamps `settleSince` in flags.json, and
// a PR counts only if it settled after that, and an idle clock only starts then.
// A session that came out of an archive (restored by hand, pinned, or woken by a
// message) restarts both clocks from that moment, so restoring something is not
// undone thirty seconds later by the same merged PR.
//
// **Which bridge settles.** Auto-settle archives real sessions in a store every
// bridge shares, so only the everyday bridge does it — the scheduler's rule. A
// dev bridge does it only with TGXCODE_SETTLE_ON_DEV=1 *and* a STATE_DIR that is
// not the real one (an isolated XDG_DATA_HOME or HOME, as the screenshot harness
// uses), so a probe can never archive the user's sessions. Snooze expiry and
// wakes run everywhere: they are idempotent, and the bridge running a session is
// the one that sees its asks.
//
// No IO of its own beyond the note files: everything is handed in, so the test
// drives it with stubs.

const fs = require('fs');
const os = require('os');
const path = require('path');

const DAY_MS = 86_400_000;

/** The words after "Back from snooze: ". */
const WAKE_WORDS = {
    time: 'its time came',
    message: 'a new message',
    ask: 'an approval is waiting',
    question: 'a question is waiting',
    plan: 'a plan is waiting',
    error: 'it hit an error',
    manual: 'woken by hand',
};

/** An ask's kind, as a wake reason. */
function askReason(kind) {
    // An MCP server's form is a question in all but who asks; the reasons are a
    // documented list (docs/api.md, `session-settle`), so it is not a new one.
    if (kind === 'question' || kind === 'elicitation') return 'question';
    if (kind === 'plan') return 'plan';
    return 'ask';
}

const pad = (n) => String(n).padStart(2, '0');
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "Mon 09:00", or with a date when it is more than six days off. Local time. */
function whenWords(ms, now = Date.now()) {
    const d = new Date(ms);
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (ms - now > 6 * DAY_MS) return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
    return `${DAYS[d.getDay()]} ${hm}`;
}

function snoozeWords(until, now) {
    return until ? `Snoozed until ${whenWords(until, now)}` : 'Snoozed until something happens';
}

function settleWords(settled, idleDays) {
    if (settled.reason === 'idle') return `Idle for ${idleDays} day${idleDays === 1 ? '' : 's'}, so the app archived it. A new message brings it back.`;
    const pr = settled.pr ? `PR #${settled.pr.number}` : 'its pull request';
    const verb = settled.reason === 'pr-merged' ? 'merged' : 'closed';
    return `${pr} ${verb}, so the app archived it. A new message brings it back.`;
}

const tsMs = (t) => (t ? Date.parse(t) || 0 : 0);

/** Is this bridge allowed to auto-settle? See the header. */
function mayAutoSettle({ isDev, settleOnDev, stateDir, realStateDir }) {
    if (!isDev) return true;
    return !!settleOnDev && path.resolve(stateDir) !== path.resolve(realStateDir);
}

/** Where the real STATE_DIR would be for the account running this, not for $HOME. */
function realStateDir() {
    let home;
    try { home = os.userInfo().homedir; } catch { home = os.homedir(); }
    return path.join(home, '.local', 'share', 'tgxcode');
}

class Settler {
    /**
     * @param {object} deps
     * @param {import('./flags').Flags} deps.flags
     * @param {{summary(id): object|null, get(id): {file: string}|null, list(o): object[]}} deps.index
     * @param {{statuses(): object}} deps.pool
     * @param {() => {onPr: boolean, idleDays: number}} deps.prefs
     * @param {(sessions: object[]) => Promise<Map<string, object[]>>} deps.prsFor
     *   resolved PRs (`{number, repo, status, updatedAt}`) per session id
     * @param {{record(id, event, opts): object|null}} deps.notes
     * @param {(name: string, payload: object) => void} deps.broadcast
     * @param {(id: string, rows: object[]) => void} [deps.pushTail]
     * @param {boolean} deps.canSettle
     */
    constructor(deps) {
        this.d = deps;
    }

    // --- the marker, and telling everybody ---------------------------------

    _offset(sessionId) {
        const rec = this.d.index.get(sessionId);
        try { return rec ? fs.statSync(rec.file).size : 0; } catch { return 0; }
    }

    /**
     * The system row. `subtype` is the row's label in the transcript
     * (web/transcript/rows.js renderSystem): settled, snoozed, woke, restored.
     */
    _mark(sessionId, id, subtype, text, now) {
        const row = this.d.notes.record(sessionId,
            { id, subtype, text, ts: new Date(now).toISOString() },
            { offset: this._offset(sessionId) });
        if (row && this.d.pushTail) this.d.pushTail(sessionId, [row]);
        return row;
    }

    _tell(payload) {
        this.d.broadcast('session-settle', payload);
        this.d.broadcast('sessions-changed', { at: payload.at });
    }

    // --- by hand ------------------------------------------------------------

    /** Snooze from a menu. `until` is epoch ms or null. */
    snooze(sessionId, until, now = Date.now()) {
        const out = this.d.flags.snooze(sessionId, { until }, now);
        this._mark(sessionId, `snooze-${now}`, 'snoozed', `${snoozeWords(until, now)}.`, now);
        this._tell({ sessionId, action: 'snoozed', reason: 'manual', at: now, until: until || null });
        return out;
    }

    /** Wake from a menu, or an Undo. Quiet when it was not snoozed. */
    wakeByHand(sessionId, now = Date.now()) {
        return this.wake(sessionId, 'manual', now);
    }

    // --- coming back ----------------------------------------------------------

    /** End a snooze. Returns whether there was one. */
    wake(sessionId, reason, now = Date.now()) {
        const sn = this.d.flags.get(sessionId).snoozed;
        if (!sn) return false;
        this.d.flags.snooze(sessionId, null, now);
        // Keyed by the snooze, so two bridges waking the same one write one row.
        this._mark(sessionId, `wake-${sn.at}`, 'woke', `Back from snooze: ${WAKE_WORDS[reason] || reason}.`, now);
        this._tell({ sessionId, action: 'woke', reason, at: now });
        return true;
    }

    /** Take back the app's own archive. Returns whether it was the app's. */
    reactivate(sessionId, reason, now = Date.now()) {
        const st = this.d.flags.get(sessionId).settled;
        if (!st) return false;
        if (!this.d.flags.unsettle(sessionId)) return false;
        this._mark(sessionId, `unsettle-${st.at}`, 'restored', `Back from settled: ${WAKE_WORDS[reason] || reason}.`, now);
        this._tell({ sessionId, action: 'restored', reason, at: now });
        return true;
    }

    /** Both, for an event that should bring a session back whichever way it went. */
    rouse(sessionId, reason, now = Date.now()) {
        const a = this.wake(sessionId, reason, now);
        const b = this.reactivate(sessionId, reason, now);
        return a || b;
    }

    // --- events, wired in server.js ------------------------------------------

    /** Any ask: a permission, plan, question, sudo or secret. */
    onAsk(p) {
        if (p && p.sessionId) this.rouse(p.sessionId, askReason(p.kind));
    }

    /** A turn that ended badly. */
    onTurn(r) {
        if (r && r.sessionId && r.isError) this.rouse(r.sessionId, 'error');
    }

    /** A send that never became a turn. */
    onFailed(f) {
        if (f && f.sessionId) this.rouse(f.sessionId, 'error');
    }

    /**
     * A turn starting here means a message was sent to it after it was put
     * aside — `busySince` later than the snooze or the settle.
     */
    onStatus(s) {
        if (!s || !s.sessionId || !s.busySince) return;
        if (s.state !== 'busy' && s.state !== 'starting') return;
        const f = this.d.flags.get(s.sessionId);
        if (f.snoozed && s.busySince > f.snoozed.at) this.wake(s.sessionId, 'message');
        if (f.settled && s.busySince > f.settled.at) this.reactivate(s.sessionId, 'message');
    }

    // --- the clock ------------------------------------------------------------

    /**
     * Every SCHEDULE_MS. Expire snoozes, notice messages that arrived from
     * somewhere this bridge did not send them, and (where allowed) settle.
     *
     * @returns {Promise<{woke: string[], restored: string[], settled: string[]}>}
     */
    async tick(now = Date.now()) {
        const out = { woke: [], restored: [], settled: [] };
        const { flags, index } = this.d;

        for (const [id, sn] of flags.snoozes()) {
            const s = index.summary(id);
            if (sn.until && sn.until <= now) {
                if (this.wake(id, 'time', now)) out.woke.push(id);
            } else if (s && tsMs(s.lastUserTs) > sn.at) {
                if (this.wake(id, 'message', now)) out.woke.push(id);
            }
        }
        for (const [id, st] of flags.settlements()) {
            const s = index.summary(id);
            if (s && tsMs(s.lastUserTs) > st.at && this.reactivate(id, 'message', now)) out.restored.push(id);
        }

        if (!this.d.canSettle) return out;
        const prefs = this.d.prefs() || {};
        const onPr = prefs.onPr !== false;
        const idleDays = Number.isInteger(prefs.idleDays) ? prefs.idleDays : 0;
        if (!onPr && !idleDays) return out;

        const since = flags.since(now);
        const statuses = this.d.pool.statuses() || {};
        const candidates = index.list({ limit: Infinity, includeTest: false })
            .filter(s => settleable(s, statuses[s.sessionId] || null, flags));

        let prs = new Map();
        if (onPr) {
            const withPrs = candidates.filter(s => s.prs && s.prs.length);
            if (withPrs.length) prs = await this.d.prsFor(withPrs);
        }

        for (const s of candidates) {
            // From whichever is latest: the first run, or the last time it came
            // out of an archive. See the header.
            const floor = Math.max(since, flags.backAt(s.sessionId));
            const decision = decide(s, prs.get(s.sessionId) || null, { onPr, idleDays, floor, now });
            if (!decision) continue;
            flags.settle(s.sessionId, { ...decision, at: now });
            this._mark(s.sessionId, `settle-${now}`, 'settled', settleWords(decision, idleDays), now);
            this._tell({ sessionId: s.sessionId, action: 'settled', reason: decision.reason, at: now });
            out.settled.push(s.sessionId);
        }
        return out;
    }
}

/**
 * Could the app archive this session at all? Everything a person would be
 * surprised to see vanish: pinned, an orchestrator, a test, anything running,
 * queued, holding an ask or live in a terminal, an undecided attempt, and the
 * per-session Never.
 */
function settleable(s, runner, flags) {
    if (!s || s.archived || s.pinned || s.test || s.orchestrator) return false;
    if (s.autoSettle === 'never') return false;
    // One attempt of a prompt run several ways, while nobody has kept one: it is
    // idle because it is waiting to be compared (docs/api.md §Attempts).
    if (s.attempt && s.attempt.kept === null) return false;
    if (s.live && s.live.running) return false;
    if (runner) {
        if (runner.state === 'busy' || runner.state === 'starting' || runner.state === 'error') return false;
        if (runner.queued || runner.pendingPermission || runner.pending || runner.sudoAsk || runner.secretAsk || runner.secretUseAsk || runner.projectAsk) return false;
    }
    return true;
}

/**
 * Settle this one, and why — `{reason, pr?}` — or null.
 *
 * PRs: every one merged or closed (an `unknown` is not done, it is unasked),
 * and the latest of them moved after `floor`. `updatedAt` is the time: on a
 * settled PR it is the merge or the close, or something later, which errs
 * toward settling only PRs that are recent.
 *
 * Idle: no activity for `idleDays`, counted from `floor` at the earliest.
 */
function decide(s, prs, { onPr, idleDays, floor, now }) {
    if (onPr && prs && prs.length) {
        const done = prs.every(p => p.status === 'merged' || p.status === 'closed');
        if (done) {
            const latest = prs.reduce((a, b) => (tsMs(b.updatedAt) > tsMs(a.updatedAt) ? b : a));
            const at = tsMs(latest.updatedAt) || tsMs(s.lastTs);
            if (at > floor) {
                const merged = prs.some(p => p.status === 'merged');
                return {
                    reason: merged ? 'pr-merged' : 'pr-closed',
                    pr: { repo: latest.repo || null, number: latest.number },
                };
            }
        }
    }
    if (idleDays > 0) {
        const from = Math.max(tsMs(s.lastTs) || s.mtimeMs || 0, floor);
        if (now - from >= idleDays * DAY_MS) return { reason: 'idle' };
    }
    return null;
}

module.exports = {
    Settler, settleable, decide, mayAutoSettle, realStateDir, whenWords, askReason,
    WAKE_WORDS, DAY_MS,
};
