'use strict';

// Per-session flags the user sets: pinned, archived, test, and a title.
//
// This is the only state the app owns. Everything else it shows is derived from
// Claude Code's own transcripts, which we never write to — so these live in
// their own file under XDG_DATA_HOME rather than the cache, because losing them
// would lose a real decision the user made.
//
// Archiving never deletes anything. An archived session keeps its transcript and
// stays reachable; it just moves out of the way.
//
// `restored` is the answer for a session that is archived by somebody else: a
// Codex thread filed with `codex archive` is shown as archived (SessionIndex),
// and taking it out of the archive here must not move Codex's file. So the
// restore is remembered instead, and forgotten once Codex itself un-archives it.
//
// `test` is the odd one out: not a decision about a conversation so much as a
// label saying it was never meant to be read. An agent working on this codebase
// starts sessions to see whether the UI does what it claims, and those used to
// pile up in the everyday window alongside real work. A test session is listed
// by the development bridge only, so the everyday instance never shows it — see
// SessionIndex#list.
//
// `title` is a name given from the rail. It is kept here rather than appended to
// the transcript as a `custom-title` entry, and not only because of the rule
// above: a running `claude` holds its own title in memory and writes it back, so
// a line appended under it can be silently outvoted. Clearing it hands the
// session back to whatever the transcript calls it.
//
// **Every bridge on this machine shares this file**, the everyday one and each
// development one alike, and each holds it in memory. It used to be read once at
// startup and written back whole, so the last bridge to save won: a dev bridge
// labelled a session `test`, the everyday bridge then pinned something or spawned
// a worker and wrote its own copy — which had never heard of that session — over
// it, and the label was gone. The everyday bridge, never re-reading, showed every
// test session made since it started; and a dev bridge's stale copy reverted pins,
// archives and names the user had set in the everyday window. So now:
//
//   * **A write is a list of changes, not a snapshot.** `set` and `prune` record
//     what they changed; `save` re-reads the file, replays those changes onto it
//     and writes the result. Two bridges' writes both survive, unless they land
//     in the same few milliseconds — there is no lock, and that window is not
//     worth one.
//   * **A read sees the other bridges' writes.** `refresh` stats the file at most
//     once a second and reloads it when it changed, so a list of hundreds of rows
//     costs one `stat`, not one per row.
//   * **A prune spares what is new.** Another bridge's session can carry a flag
//     before its transcript exists, and this bridge's `pending` reprieve
//     (SessionIndex#note) does not know about it. `added` stamps when an id last
//     gained a flag, and an id stamped in the last few minutes is not pruned.

// `codeMode` is not a decision about how a conversation is filed but about how
// its process starts: `claude` pins Code Mode (experimental) to a session when
// it is created, and refuses to resume one without the opt-in it started with.
// So the opt-in is kept with the session and passed on every start, resume and
// fork — see codeModeOf in bridge/server.js, which also believes the
// transcript's own `repl-mode` marker for a session started somewhere else.
// Set when the session is made; the UI shows it read-only after that.

// `snoozed`, `settled`, `never`, `back` and `settleSince` belong to auto-settle
// and snooze — bridge/settle.js says what they mean. They are here rather than in
// a store of their own because they are the same kind of thing (a decision about
// one conversation that every bridge must see) and need the same merge-on-write,
// and because `settled` is only meaningful beside `archived`: the rules that keep
// the two straight (a manual archive takes over from the app's) are ops below.

// `account` is the same kind of thing: which login the session's process starts on
// (bridge/accounts.js), kept with the session so that changing the default for new
// ones moves none that exist. No entry is the login that was there before accounts.

const fs = require('fs');
const path = require('path');

const { STATE_DIR } = require('./config');

const STATE_FILE = path.join(STATE_DIR, 'flags.json');
const VERSION = 1;

/** How often a read may stat the file for another bridge's write. */
const REFRESH_MS = 1000;
/** How long a newly flagged id is spared by prune — SessionIndex's PENDING_TTL_MS. */
const FRESH_MS = 5 * 60_000;

/** An empty state: the kinds of flag and when each id last gained one. */
function emptyState() {
    return { pinned: new Set(), archived: new Set(), test: new Set(), restored: new Set(),
        codeMode: new Set(),
        // The account a session runs on, where it is not the built-in one: id → account id.
        account: new Map(),
        titles: new Map(), added: new Map(),
        // Settling and snoozing — see bridge/settle.js for what they mean.
        snoozed: new Map(), settled: new Map(), never: new Set(), settleSince: null,
        // When each id last came out of an archive, by hand or by a message.
        back: new Map() };
}

/** A snooze as stored: `{until: ms|null, at: ms}`, or null when it is not one. */
function cleanSnooze(v) {
    if (!v || typeof v !== 'object' || !Number.isFinite(v.at)) return null;
    return { until: Number.isFinite(v.until) ? v.until : null, at: v.at };
}

const SETTLE_REASONS = new Set(['pr-merged', 'pr-closed', 'idle']);

/** Why the app archived a session: `{reason, at, pr?}`, or null. */
function cleanSettled(v) {
    if (!v || typeof v !== 'object' || !SETTLE_REASONS.has(v.reason) || !Number.isFinite(v.at)) return null;
    const out = { reason: v.reason, at: v.at };
    if (v.pr && typeof v.pr === 'object' && Number.isFinite(v.pr.number)) {
        out.pr = { repo: typeof v.pr.repo === 'string' ? v.pr.repo : null, number: v.pr.number };
    }
    return out;
}

/** Parse the file's text into a state. Throws on bad JSON; null for a foreign version. */
function parseState(raw) {
    // Tolerate a BOM: this file is plain enough that somebody may edit it.
    const data = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (data.version !== VERSION) return null;
    const st = emptyState();
    st.pinned = new Set(Array.isArray(data.pinned) ? data.pinned : []);
    st.archived = new Set(Array.isArray(data.archived) ? data.archived : []);
    // Added after the first version of this file shipped. Absent is
    // empty, which is why it did not need a version bump — bumping
    // would have thrown away everybody's pins to gain nothing.
    st.test = new Set(Array.isArray(data.test) ? data.test : []);
    st.restored = new Set(Array.isArray(data.restored) ? data.restored : []);
    st.codeMode = new Set(Array.isArray(data.codeMode) ? data.codeMode : []);
    // Absent is empty here too. The value is checked against the accounts there are
    // when it is used (bridge/accounts.js), not here.
    if (data.account && typeof data.account === 'object') {
        for (const [id, a] of Object.entries(data.account)) if (typeof a === 'string' && a) st.account.set(id, a);
    }
    // The same again for `titles`: an object of id → name.
    if (data.titles && typeof data.titles === 'object') {
        for (const [id, t] of Object.entries(data.titles)) {
            const clean = cleanTitle(t);
            if (clean) st.titles.set(id, clean);
        }
    }
    // And for `added`: id → epoch ms. An id without one is old, and prunable.
    if (data.added && typeof data.added === 'object') {
        for (const [id, at] of Object.entries(data.added)) {
            if (Number.isFinite(at)) st.added.set(id, at);
        }
    }
    // Snoozes, the app's own archives, and the per-session Never — absent is
    // empty, as above.
    if (data.snoozed && typeof data.snoozed === 'object') {
        for (const [id, v] of Object.entries(data.snoozed)) {
            const clean = cleanSnooze(v);
            if (clean) st.snoozed.set(id, clean);
        }
    }
    if (data.settled && typeof data.settled === 'object') {
        for (const [id, v] of Object.entries(data.settled)) {
            const clean = cleanSettled(v);
            if (clean) st.settled.set(id, clean);
        }
    }
    st.never = new Set(Array.isArray(data.never) ? data.never : []);
    if (data.back && typeof data.back === 'object') {
        for (const [id, at] of Object.entries(data.back)) if (Number.isFinite(at)) st.back.set(id, at);
    }
    st.settleSince = Number.isFinite(data.settleSince) ? data.settleSince : null;
    return st;
}

/**
 * Apply one recorded change to a state. The same function runs when the change
 * is made and again when it is replayed onto a fresh read of the file, so the
 * rules — pinning un-archives, and the reverse — hold in both.
 */
/** Every per-id collection, for forget and prune. */
const perId = (st) => [st.pinned, st.archived, st.test, st.restored, st.codeMode, st.account, st.titles, st.added,
    st.snoozed, st.settled, st.never, st.back];

function applyOp(st, op) {
    const { id } = op;
    switch (op.kind) {
        case 'pinned':
            // Pinning un-archives, and so takes back an archive the app made.
            // A snooze is kept: pinned-and-snoozed is "this matters, not now".
            if (op.on) {
                if (st.archived.has(id) && Number.isFinite(op.at)) st.back.set(id, op.at);
                st.pinned.add(id); st.archived.delete(id); st.settled.delete(id);
            } else st.pinned.delete(id);
            break;
        case 'archived':
            // Archiving by hand, either way, is your decision and replaces the
            // app's: `settled` goes, so a later message does not undo it.
            if (op.on) { st.archived.add(id); st.pinned.delete(id); st.restored.delete(id); }
            else {
                st.archived.delete(id); st.restored.add(id);
                if (Number.isFinite(op.at)) st.back.set(id, op.at);
            }
            st.settled.delete(id);
            st.snoozed.delete(id);
            break;
        case 'settle':
            // The app's archive. The same as yours, plus the reason.
            st.archived.add(id); st.pinned.delete(id); st.restored.delete(id);
            st.snoozed.delete(id);
            st.settled.set(id, op.settled);
            break;
        case 'unsettle':
            // The app taking its own archive back. Only if it is still the app's.
            if (st.settled.has(id)) {
                st.settled.delete(id); st.archived.delete(id); st.restored.add(id);
                if (Number.isFinite(op.at)) st.back.set(id, op.at);
            }
            break;
        case 'snooze':
            if (op.snooze) st.snoozed.set(id, op.snooze); else st.snoozed.delete(id);
            break;
        case 'never':
            if (op.on) st.never.add(id); else st.never.delete(id);
            break;
        case 'since':
            // First stamp wins: two bridges stamping at once keep the earlier.
            if (st.settleSince === null || op.at < st.settleSince) st.settleSince = op.at;
            break;
        case 'unrestore':
            st.restored.delete(id);
            break;
        case 'test':
            if (op.on) st.test.add(id); else st.test.delete(id);
            break;
        case 'codeMode':
            if (op.on) st.codeMode.add(id); else st.codeMode.delete(id);
            break;
        case 'account':
            if (op.account) st.account.set(id, op.account); else st.account.delete(id);
            break;
        case 'title':
            if (op.title) st.titles.set(id, op.title); else st.titles.delete(id);
            break;
        case 'added':
            st.added.set(id, op.at);
            break;
        case 'forget':
            for (const set of perId(st)) set.delete(id);
            break;
    }
}

class Flags {
    constructor() {
        Object.assign(this, emptyState());
        this._saveTimer = null;
        /** Changes made here and not yet written. Replayed over any reload. */
        this._ops = [];
        /** The file as last read or written: `mtimeMs:size`, or null if absent. */
        this._seen = null;
        this._checkedAt = 0;
        this.load();
    }

    load() {
        let raw, stat;
        try {
            stat = fs.statSync(STATE_FILE);
            raw = fs.readFileSync(STATE_FILE, 'utf8');
        } catch { return; }
        this._seen = `${stat.mtimeMs}:${stat.size}`;
        try {
            const st = parseState(raw);
            if (!st) return;
            for (const op of this._ops) applyOp(st, op);
            Object.assign(this, st);
        } catch (err) {
            console.error(`[tgxcode] ignoring unreadable ${STATE_FILE}: ${err.message}`);
        }
    }

    /**
     * Pick up another bridge's write. Throttled by time rather than by caller, so
     * the per-row `get` in a session list costs one `stat` per second at most.
     */
    refresh() {
        const now = Date.now();
        if (now - this._checkedAt < REFRESH_MS) return;
        this._checkedAt = now;
        let seen = null;
        try {
            const s = fs.statSync(STATE_FILE);
            seen = `${s.mtimeMs}:${s.size}`;
        } catch { /* absent: nothing to pick up */ }
        if (seen && seen !== this._seen) this.load();
    }

    _record(op) {
        applyOp(this, op);
        this._ops.push(op);
    }

    /** Debounced atomic write — flag toggles arrive in bursts when tidying up. */
    save() {
        if (this._saveTimer) return;
        this._saveTimer = setTimeout(() => {
            this._saveTimer = null;
            this._write();
        }, 400);
        this._saveTimer.unref();
    }

    /** Re-read, replay this bridge's changes on top, write. See the header. */
    _write() {
        try {
            this._checkedAt = 0;
            this._seen = null;
            this.load();
            fs.mkdirSync(STATE_DIR, { recursive: true });
            // Per process: two bridges saving at once must not share a temp file.
            const tmp = `${STATE_FILE}.${process.pid}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify({
                version: VERSION,
                pinned: [...this.pinned],
                archived: [...this.archived],
                test: [...this.test],
                ...(this.restored.size && { restored: [...this.restored] }),
                ...(this.codeMode.size && { codeMode: [...this.codeMode] }),
                ...(this.account.size && { account: Object.fromEntries(this.account) }),
                titles: Object.fromEntries(this.titles),
                added: Object.fromEntries(this.added),
                ...(this.snoozed.size && { snoozed: Object.fromEntries(this.snoozed) }),
                ...(this.settled.size && { settled: Object.fromEntries(this.settled) }),
                ...(this.never.size && { never: [...this.never] }),
                ...(this.back.size && { back: Object.fromEntries(this.back) }),
                ...(this.settleSince !== null && { settleSince: this.settleSince }),
            }, null, 2));
            fs.renameSync(tmp, STATE_FILE);
            this._ops = [];
            const s = fs.statSync(STATE_FILE);
            this._seen = `${s.mtimeMs}:${s.size}`;
        } catch (err) {
            console.error(`[tgxcode] could not save flags: ${err.message}`);
        }
    }

    get(sessionId) {
        this.refresh();
        return {
            pinned: this.pinned.has(sessionId),
            archived: this.archived.has(sessionId),
            test: this.test.has(sessionId),
            codeMode: this.codeMode.has(sessionId),
            account: this.account.get(sessionId) || null,
            title: this.titles.get(sessionId) || null,
            snoozed: this.snoozed.get(sessionId) || null,
            settled: this.settled.get(sessionId) || null,
            autoSettle: this.never.has(sessionId) ? 'never' : null,
        };
    }

    /** Every snoozed id and its snooze, for the settle tick. */
    snoozes() {
        this.refresh();
        return new Map(this.snoozed);
    }

    /** Every id the app archived, and why. */
    settlements() {
        this.refresh();
        return new Map(this.settled);
    }

    /**
     * Snooze, or wake with `null`. `snooze` is `{until: ms|null}`; the moment it
     * was asked for is stamped here, because that is what a wake compares with.
     */
    snooze(sessionId, snooze, now = Date.now()) {
        this.refresh();
        const id = sessionId;
        if (snooze) {
            const v = { until: Number.isFinite(snooze.until) ? snooze.until : null, at: now };
            this._record({ kind: 'snooze', id, snooze: v });
            this._record({ kind: 'added', id, at: now });
        } else {
            if (!this.snoozed.has(id)) return this.get(id);
            this._record({ kind: 'snooze', id, snooze: null });
        }
        this.save();
        return this.get(id);
    }

    /** The app archives a session, saying why: `{reason, at, pr?}`. */
    settle(sessionId, settled) {
        this.refresh();
        const clean = cleanSettled(settled);
        if (!clean) throw new Error('bad settle record');
        this._record({ kind: 'settle', id: sessionId, settled: clean });
        this._record({ kind: 'added', id: sessionId, at: clean.at });
        this.save();
        return this.get(sessionId);
    }

    /** Take back the app's own archive. A no-op on one you made. */
    unsettle(sessionId) {
        this.refresh();
        if (!this.settled.has(sessionId)) return false;
        this._record({ kind: 'unsettle', id: sessionId, at: Date.now() });
        this.save();
        return true;
    }

    /** `'never'` keeps a session out of auto-settle; null lets it back in. */
    setAutoSettle(sessionId, value) {
        this.refresh();
        const on = value === 'never';
        this._record({ kind: 'never', id: sessionId, on });
        if (on) this._record({ kind: 'added', id: sessionId, at: Date.now() });
        this.save();
        return this.get(sessionId);
    }

    /** When this session last came out of an archive, or 0. */
    backAt(sessionId) {
        this.refresh();
        return this.back.get(sessionId) || 0;
    }

    /** When auto-settle first ran on this machine; stamped once. */
    since(now = Date.now()) {
        this.refresh();
        if (this.settleSince === null) {
            this._record({ kind: 'since', at: now });
            this.save();
        }
        return this.settleSince;
    }

    /** The one flag a list filters on; cheaper than get() for every row. */
    isTest(sessionId) {
        this.refresh();
        return this.test.has(sessionId);
    }

    /** Was this session taken out of an archive somebody else put it in? See the header. */
    isRestored(sessionId) {
        this.refresh();
        return this.restored.has(sessionId);
    }

    /** The other archive let go of it, so a later one there counts again. */
    clearRestored(sessionId) {
        if (!this.restored.has(sessionId)) return;
        this._record({ kind: 'unrestore', id: sessionId });
        this.save();
    }

    /**
     * Apply a partial change. Pinning something archived un-archives it: asking
     * for a session to sit at the top and be tucked away at once is a
     * contradiction, and pinning is the more deliberate of the two.
     */
    set(sessionId, { pinned, archived, test, codeMode, account, title } = {}) {
        this.refresh();
        const id = sessionId;
        let gained = false;
        if (typeof pinned === 'boolean') { this._record({ kind: 'pinned', id, on: pinned, at: Date.now() }); gained ||= pinned; }
        if (typeof archived === 'boolean') { this._record({ kind: 'archived', id, on: archived, at: Date.now() }); gained ||= archived; }
        // Not in tension with the other two: a test session can still be pinned
        // while it is being worked on. It just is not the everyday window's
        // business either way.
        if (typeof test === 'boolean') { this._record({ kind: 'test', id, on: test }); gained ||= test; }
        if (typeof codeMode === 'boolean') { this._record({ kind: 'codeMode', id, on: codeMode }); gained ||= codeMode; }
        // An account's id, or null for the built-in one.
        if (account !== undefined) { this._record({ kind: 'account', id, account }); gained ||= !!account; }
        // A string names it; `null` or a blank string clears the name, and
        // absence leaves it alone.
        if (title !== undefined) {
            const clean = cleanTitle(title);
            this._record({ kind: 'title', id, title: clean });
            gained ||= !!clean;
        }
        if (gained) this._record({ kind: 'added', id, at: Date.now() });
        // An account is written now and not in 400ms: a process is about to start on it,
        // and one that outlived a bridge which never wrote this down would be moved back.
        if (account !== undefined) this._write(); else this.save();
        return this.get(sessionId);
    }

    /** Drop every flag on one id now, stamp or not: its transcript was deleted on purpose. */
    forget(sessionId) {
        this.refresh();
        this._record({ kind: 'forget', id: sessionId });
        this.save();
    }

    /**
     * Forget flags for transcripts that no longer exist — except ids flagged in
     * the last `freshMs`, which may be another bridge's session that has not
     * written its first line yet.
     */
    prune(liveIds, freshMs = FRESH_MS) {
        this.refresh();
        const cutoff = Date.now() - freshMs;
        const ids = new Set();
        for (const set of perId(this)) {
            for (const id of set.keys()) if (!liveIds.has(id)) ids.add(id);
        }
        let changed = false;
        for (const id of ids) {
            if ((this.added.get(id) || 0) > cutoff) continue;
            this._record({ kind: 'forget', id });
            changed = true;
        }
        if (changed) this.save();
        return changed;
    }
}

/** Longest name kept. Long enough for a sentence; short enough for a row. */
const TITLE_MAX = 200;

/** A usable name, or null. Collapses whitespace so a pasted newline is not a row break. */
function cleanTitle(t) {
    if (typeof t !== 'string') return null;
    const clean = t.replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX).trim();
    return clean || null;
}

module.exports = { Flags, STATE_FILE, cleanTitle, cleanSettled, TITLE_MAX, REFRESH_MS, FRESH_MS };
