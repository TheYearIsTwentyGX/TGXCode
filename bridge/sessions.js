'use strict';

// An index over every transcript under ~/.claude/projects, and every Codex
// rollout under $CODEX_HOME/sessions and $CODEX_HOME/archived_sessions.
//
// There are ~700 files totalling a few hundred MB here, so a full rescan on
// every request is not viable. Metadata is cached keyed by (path, size, mtime) and
// persisted to disk, making a warm start instant and a cold start a one-off
// few-second scan. Directory watches keep the index fresh afterwards.
//
// **Codex sessions are read, never run** (docs/plans/23-codex.md, Phase 2). A
// rollout is indexed by the same rules as a transcript — cached by size and
// mtime, watched, placed in a project by its `session_meta.cwd` — and its record's
// meta says `runtime: "codex"`, which is what every read below dispatches on to
// pick bridge/runtimes/codex/transcript.js instead of Claude's reader. Its title is
// the thread's name from `session_index.jsonl` when it has one. Its summary says
// what it can do through `capabilities`, and for Codex today that is nothing that
// starts a process: see bridge/runtimes/index.js.
//
// A thread Codex has archived is a session like any other whose summary says
// `archived`, so it sits where an archived Claude session does. Restoring it here
// does not move Codex's file; see `restored` in bridge/flags.js.

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const { PROJECTS_DIR, CACHE_DIR, TEMP_CHATS_DIR, CODEX_SESSIONS_DIR, CODEX_SESSION_INDEX,
    CODEX_ARCHIVED_DIR } = require('./config');
const { scanMeta, parseLines, buildEvents, readSubagentIndex, branchPoint,
    readSubagentTranscript, lastActivity, toolResultImage, placeOf } = require('./transcript');
const codex = require('./runtimes/codex/transcript');
const hookLog = require('./codex/hook-log');
const sessionNotes = require('./session-notes');
const givenAnswers = require('./given-answers');
const codexItems = require('./codex/items');
const runtimes = require('./runtimes');
const { TurnIndex } = require('./turn-index');
const { SkillRunIndex } = require('./skill-runs');
const { ImageIndex } = require('./image-index');
const { SearchIndex } = require('./search-index');
const taskDeps = require('./task-deps');
const { isTempChatPath } = require('./temp-chats');

const CACHE_FILE = path.join(CACHE_DIR, 'index.json');
// Bump whenever scanMeta's output shape or derivation changes, so a stale cache
// is discarded rather than silently serving metadata from the old rules.
const CACHE_VERSION = 19;

// A transcript touched this recently is treated as live.
const ACTIVE_WINDOW_MS = 90_000;

// How long a session created here is allowed to exist without a transcript
// before the state attached to it is treated as orphaned. See note().
const PENDING_TTL_MS = 5 * 60_000;

// How often, and for how long, the index looks for the transcript of a session
// this bridge just started. See _probePending().
const PROBE_MS = 200;
const PROBE_LIMIT_MS = 60_000;

// What a client that knows nothing of temporary chats files them under.
const TEMP_CHATS_NAME = 'Temporary chats';

// How deep under the Codex sessions directory rollouts are looked for. Codex files
// them as YYYY/MM/DD; one more level is slack for a layout change, not a promise.
const CODEX_DEPTH = 4;

/** Whether `dir` is Codex's archive, or inside it. */
function inCodexArchive(dir) {
    return !!CODEX_ARCHIVED_DIR
        && (dir === CODEX_ARCHIVED_DIR || dir.startsWith(CODEX_ARCHIVED_DIR + path.sep));
}

/**
 * Whether a session is shown as archived: filed here, or by `codex archive` and
 * not since pinned or restored here.
 */
function isArchived(flags, meta, set) {
    if (set.archived) return true;
    if (!meta.threadArchived || set.pinned) return false;
    return !(flags && flags.isRestored(meta.sessionId));
}

/** Which runtime wrote a record's file: its meta says, and a Claude transcript's says nothing. */
const runtimeOf = (rec) => (rec && rec.meta && rec.meta.runtime) || runtimes.DEFAULT;

/** Whether a record is a Codex rollout's. */
const isCodex = (rec) => !!rec && runtimeOf(rec) === 'codex';

/**
 * Whether a record is a Claude transcript's. Every read below takes Codex's
 * branch, then Claude's, and gives null for a record of any other runtime, so
 * that a runtime the index learns to list before it learns to read is shown as
 * empty rather than parsed as Claude's (docs/plans/27-gemini.md, D1).
 */
const isClaude = (rec) => !!rec && runtimeOf(rec) === runtimes.DEFAULT;

/**
 * A thread's name per id, from Codex's `session_index.jsonl`: append-only, one
 * `{id, thread_name, updated_at}` per rename, last line wins. Re-read only when the
 * file's size or mtime moves.
 */
class CodexNames {
    constructor(file) {
        this.file = file;
        this.stamp = null;
        this.names = new Map();
    }

    /** Re-read if the file changed. Returns true when it did. */
    refresh() {
        if (!this.file) return false;
        let st = null;
        try { st = fs.statSync(this.file); } catch { /* none yet */ }
        const stamp = st ? `${st.size}:${st.mtimeMs}` : null;
        if (stamp === this.stamp) return false;
        this.stamp = stamp;
        const names = new Map();
        if (st) {
            let text = '';
            try { text = fs.readFileSync(this.file, 'utf8'); } catch { /* raced a rewrite */ }
            for (const line of text.split('\n')) {
                if (!line) continue;
                let o;
                try { o = JSON.parse(line); } catch { continue; }
                if (!o || typeof o.id !== 'string') continue;
                const name = typeof o.thread_name === 'string' ? o.thread_name.trim() : '';
                if (name) names.set(o.id.toLowerCase(), name);
                else names.delete(o.id.toLowerCase());
            }
        }
        this.names = names;
        return true;
    }

    get(id) {
        return this.names.get(String(id || '').toLowerCase()) || null;
    }
}

/** The two orchestration fields of a summary, both always present. */
function orchestration(store, sessionId) {
    const part = store ? store.forSummary(sessionId) : {};
    return { orchestrator: part.orchestrator || null, worker: part.worker || null };
}

class SessionIndex extends EventEmitter {
    /** @param {import('./flags').Flags} [flags] user pin/archive state */
    constructor(flags = null) {
        super();
        this.flags = flags;
        /** Where each turn starts, so a long transcript can be opened from its end. */
        this.turnIndex = new TurnIndex();
        this.skillRunIndex = new SkillRunIndex();
        /** Every image in each conversation, deduplicated. See bridge/image-index.js. */
        this.imageIndex = new ImageIndex();
        /** What every transcript says, for `/api/search`. See bridge/search-index.js. */
        this.searchIndex = new SearchIndex();
        /**
         * Which sessions are actually running, when we have it. Set from
         * server.js rather than constructed here: the index is about files on
         * disk, and a registry that is missing or unreadable has to leave it
         * working exactly as before.
         * @type {import('./registry').SessionRegistry|null}
         */
        this.registry = null;
        /**
         * What was done about each suggested follow-up. Set from server.js for
         * the same reason as the registry: this is a store the index does not
         * need to work, and one that is absent must change nothing.
         * @type {import('./suggestions').Suggestions|null}
         */
        this.suggestions = null;
        /**
         * The schedules, so a session can say which one started it. Set from
         * server.js for the same reason as the two above: a store the index does
         * not need to work, and one that is absent must change nothing — every
         * session simply reports `schedule: null`.
         * @type {import('./schedule').Schedules|null}
         */
        this.schedules = null;
        /**
         * Messages waiting on a clock, so a rail row can say that something is due
         * overnight. Set from server.js for the reason the three above are, and with
         * the same guarantee: absent, every session reports `later: null`.
         * @type {import('./later').Later|null}
         */
        this.later = null;
        /**
         * The one-line "where this session stands", written after a turn the
         * bridge ran. Set from server.js; absent, every session reports
         * `standing: null`.
         * @type {import('./standing').Standing|null}
         */
        this.standing = null;
        /**
         * The temporary chats. Set from server.js; absent, every session reports
         * `temp: null`.
         * @type {import('./temp-chats').TempChats|null}
         */
        this.tempChats = null;
        /** @type {Map<string, {file, dir, size, mtimeMs, meta}>} keyed by sessionId */
        this.sessions = new Map();
        /**
         * The same records keyed by path. A session id can name a file in more
         * than one project directory, so the path is what a parse is actually
         * about; keying the parse cache by id re-parses the copy that lost.
         * @type {Map<string, {file, dir, size, mtimeMs, meta}>}
         */
        this.byFile = new Map();
        /**
         * Sessions created through this bridge whose transcript has not appeared
         * yet, as id -> when. See note() for what goes wrong without it.
         * @type {Map<string, number>}
         */
        this.pending = new Map();
        /** Codex thread names. See CodexNames. */
        this.codexNames = new CodexNames(CODEX_SESSION_INDEX);
        /**
         * Codex threads that are a spawned agent of another (`parent_thread_id`),
         * by their own id. Not sessions: they are read as the parent's subagents,
         * the way Claude's `subagents/` files are, and never listed.
         * @type {Map<string, {file, dir, size, mtimeMs, meta}>}
         */
        this.codexAgents = new Map();
        /** One watcher per watched directory, keyed by path. See _watchDir(). */
        this.watchers = new Map();
        this._watching = false;
        this._probe = null;
        this.ready = false;
        this._saveTimer = null;
        this._rescanTimer = null;
    }

    // -- lifecycle ---------------------------------------------------------

    async start() {
        this._loadCache();
        await this.rescan();
        this.ready = true;
        this._watch();
    }

    stop() {
        this._watching = false;
        for (const w of this.watchers.values()) { try { w.close(); } catch { /* already gone */ } }
        this.watchers.clear();
        if (this._saveTimer) clearTimeout(this._saveTimer);
        if (this._rescanTimer) clearTimeout(this._rescanTimer);
        if (this._poll) clearInterval(this._poll);
        if (this._probe) clearInterval(this._probe);
        this._probe = null;
    }

    // -- scanning ----------------------------------------------------------

    /** Re-stat every transcript, parsing only the ones whose bytes changed. */
    async rescan() {
        let projectDirs;
        try {
            projectDirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })
                .filter(e => e.isDirectory())
                .map(e => path.join(PROJECTS_DIR, e.name));
        } catch {
            projectDirs = null;
        }
        const codexDirs = this._codexDirs();
        if (!projectDirs && !codexDirs.length) return { scanned: 0, changed: 0 };
        projectDirs = projectDirs || [];

        // Built fresh rather than mutated in place, because which file a session
        // resolves to depends on every candidate for it having been seen — an
        // answer that only exists once the pass is over.
        const byFile = new Map();
        const chosen = new Map();
        let parsed = 0;
        let scanned = 0;

        for (const dir of projectDirs) {
            // Before the readdir, so a file written between the two is either
            // listed here or announced by the watch — never neither.
            if (this._watching) this._watchDir(dir);
            let files;
            try { files = fs.readdirSync(dir); } catch { continue; }
            for (const f of files) {
                if (!f.endsWith('.jsonl')) continue;
                const file = path.join(dir, f);
                let st;
                try { st = fs.statSync(file); } catch { continue; }
                if (!st.isFile() || st.size === 0) continue;

                const id = f.slice(0, -'.jsonl'.length);
                scanned++;

                let rec = this.byFile.get(file);
                if (!rec || rec.size !== st.size || rec.mtimeMs !== st.mtimeMs) {
                    const meta = scanMeta(file);
                    if (!meta) continue;
                    rec = { file, dir, size: st.size, mtimeMs: st.mtimeMs, meta };
                    parsed++;
                    // Yield periodically so a cold scan doesn't stall the event loop.
                    if (parsed % 25 === 0) await new Promise(r => setImmediate(r));
                }
                byFile.set(file, rec);
                chosen.set(id, conversationRecord(chosen.get(id), rec));
            }
        }

        // Codex rollouts. The id is the thread's, out of session_meta (the file's
        // name carries it too, and is the fallback). A thread is one file, so
        // there is no second copy to choose between — but a rollout and its
        // `.zst` can both exist for a moment while Codex compresses one, and
        // conversationRecord picks between those the same way.
        const named = this.codexNames.refresh();
        const agents = new Map();
        for (const dir of codexDirs) {
            if (this._watching) this._watchDir(dir);
            let files;
            try { files = fs.readdirSync(dir); } catch { continue; }
            for (const f of files) {
                if (!codex.ROLLOUT_RE.test(f)) continue;
                const file = path.join(dir, f);
                let st;
                try { st = fs.statSync(file); } catch { continue; }
                if (!st.isFile() || st.size === 0) continue;
                scanned++;
                let rec = this.byFile.get(file);
                if (!rec || rec.size !== st.size || rec.mtimeMs !== st.mtimeMs) {
                    const meta = codex.scanMeta(file);
                    if (!meta || !meta.sessionId) continue;
                    rec = { file, dir, size: st.size, mtimeMs: st.mtimeMs, meta };
                    parsed++;
                    if (parsed % 25 === 0) await new Promise(r => setImmediate(r));
                }
                // A spawned agent's thread belongs to the one that spawned it.
                if (rec.meta.parentThreadId) {
                    byFile.set(file, rec);
                    agents.set(rec.meta.sessionId, conversationRecord(agents.get(rec.meta.sessionId), rec));
                    continue;
                }
                // The thread's name, laid over the prompt-derived title. Done on
                // every pass rather than in scanMeta, because the name lives in
                // another file and can change while the rollout does not.
                const name = this.codexNames.get(rec.meta.sessionId);
                if (name) { rec.meta.title = name; rec.meta.titleSource = 'thread-name'; }
                // Which of Codex's two directories it is in now, set on every
                // pass: `codex archive` moves the file and rewrites nothing.
                rec.meta.threadArchived = inCodexArchive(dir);
                byFile.set(file, rec);
                chosen.set(rec.meta.sessionId, conversationRecord(chosen.get(rec.meta.sessionId), rec));
            }
        }
        if (this.flags) {
            for (const [id, rec] of chosen) {
                if (isCodex(rec) && !rec.meta.threadArchived) this.flags.clearRestored(id);
            }
        }

        let changed = 0;
        // Messages that arrived from another session since the last pass.
        //
        // Detected here rather than anywhere nicer because this is the only
        // place that holds both the old metadata and the new. A peer message is
        // not a runner event — it can land in a session running in somebody's
        // terminal, with no process of ours anywhere near it — so the transcript
        // is the only thing that knows, and the count scanMeta already keeps is
        // the cheapest way to ask.
        const arrived = [];
        // And handoffs, which this bridge delivered itself. Noticed the same way
        // rather than at the route that sent them, because the route knows a
        // message was *queued* and this knows it reached the transcript — and
        // because a handoff is worth announcing in whichever window is open, not
        // only to whoever happened to be posting.
        const handed = [];
        for (const [id, rec] of chosen) {
            const prev = this.sessions.get(id);
            if (!prev || prev.file !== rec.file || prev.size !== rec.size
                || prev.mtimeMs !== rec.mtimeMs) changed++;
            // A session seen for the first time says nothing: a cold start would
            // otherwise announce every message this machine has ever received.
            if (prev && rec.meta.peerMessages > (prev.meta.peerMessages || 0)) {
                arrived.push({
                    sessionId: id,
                    from: rec.meta.lastPeerFrom,
                    at: rec.meta.lastPeerTs,
                    count: rec.meta.peerMessages - (prev.meta.peerMessages || 0),
                });
            }
            if (prev && (rec.meta.handoffs || 0) > (prev.meta.handoffs || 0)) {
                handed.push({
                    sessionId: id,
                    from: rec.meta.lastHandoffFrom,
                    at: rec.meta.lastHandoffTs,
                    count: (rec.meta.handoffs || 0) - (prev.meta.handoffs || 0),
                });
            }
        }
        // Sessions whose files disappeared.
        for (const id of this.sessions.keys()) if (!chosen.has(id)) changed++;
        // A Codex thread renamed: nothing about its rollout moved.
        if (named) changed++;

        this.sessions = chosen;
        this.byFile = byFile;
        this.codexAgents = agents;
        // Don't accumulate pins and archives for transcripts that are long gone —
        // but knownIds(), not the index alone, or a session created a moment ago
        // loses its flags before it has written anything. See note().
        const known = this.knownIds();
        if (this.flags) this.flags.prune(known);
        if (this.suggestions) this.suggestions.prune(known);
        if (this.attempts) this.attempts.prune(known);

        if (changed) { this._scheduleSave(); this.emit('changed'); }
        // After the index is in place, so a listener asking for the summary of
        // the session that was messaged gets the current one.
        for (const a of arrived) this.emit('peer-message', a);
        for (const h of handed) this.emit('handoff', h);
        return { scanned, changed };
    }

    /**
     * Watch the projects directory and every project directory in it — including
     * the ones that appear later.
     *
     * Only the directories present at start used to be watched. A project
     * directory is born the first time `claude` runs in a new cwd — every
     * worktree, every fresh probe directory — and its creation fires a rescan on
     * the parent; but nothing ever watched the new directory itself, so every
     * write into it after that waited for the 30-second poll. On a quiet machine
     * that was a new session missing the page's 25-second deadline to open it,
     * and a second DELETE of a session whose exiting `claude` had written its
     * transcript back (see CLAUDE.md) answering 404 for half a minute. On a busy
     * one it hid: any write to a watched directory rescans everything.
     *
     * So rescan() now adds a watch for any directory it has not got one for, and
     * the projects directory's own watch is what makes it run when one appears.
     */
    _watch() {
        this._watching = true;
        this._watchDir(PROJECTS_DIR);
        // The Codex trees, every level of them: a new day's directory is created by
        // the first rollout of that day, and its parent's watch is what notices.
        for (const dir of this._codexDirs()) this._watchDir(dir);
        try {
            for (const e of fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })) {
                if (e.isDirectory()) this._watchDir(path.join(PROJECTS_DIR, e.name));
            }
        } catch { /* nothing to watch yet */ }

        // A slow safety net: watches miss events under some filesystems.
        this._poll = setInterval(() => this.rescan(), 30_000);
        this._poll.unref();
    }

    /**
     * Every directory under the Codex sessions and archive directories,
     * themselves included, to CODEX_DEPTH. All of them rather than today's: a resumed thread appends to
     * the rollout it was born in, which is filed under the day it began.
     */
    _codexDirs() {
        if (!CODEX_SESSIONS_DIR) return [];
        const out = [];
        const walk = (dir, depth) => {
            let ents;
            try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
            out.push(dir);
            if (depth >= CODEX_DEPTH) return;
            for (const e of ents) if (e.isDirectory()) walk(path.join(dir, e.name), depth + 1);
        };
        walk(CODEX_SESSIONS_DIR, 0);
        if (CODEX_ARCHIVED_DIR) walk(CODEX_ARCHIVED_DIR, 0);
        return out;
    }

    _watchDir(dir) {
        if (this.watchers.has(dir)) return;
        try {
            const w = fs.watch(dir, { persistent: false }, () => this._scheduleRescan());
            // A directory removed: forget the watch, so one made again under the
            // same name gets a new one.
            w.on('error', () => {
                try { w.close(); } catch { /* already gone */ }
                if (this.watchers.get(dir) === w) this.watchers.delete(dir);
            });
            this.watchers.set(dir, w);
        } catch { /* unwatchable directory, polling rescan still covers it */ }
    }

    _scheduleRescan() {
        if (this._rescanTimer) return;
        this._rescanTimer = setTimeout(() => {
            this._rescanTimer = null;
            this.rescan();
        }, 500);
    }

    // -- cache -------------------------------------------------------------

    _loadCache() {
        try {
            const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
            if (raw.version !== CACHE_VERSION) return;
            for (const rec of raw.sessions) {
                this.sessions.set(rec.meta.sessionId, rec);
                // So the first rescan re-parses only what changed on disk. The
                // cache holds one file per session; a session with a second copy
                // pays for it once, on the pass that first sees the other.
                if (rec.file) this.byFile.set(rec.file, rec);
            }
        } catch { /* no cache yet, or unreadable: a full scan rebuilds it */ }
    }

    _scheduleSave() {
        if (this._saveTimer) return;
        this._saveTimer = setTimeout(() => {
            this._saveTimer = null;
            try {
                fs.mkdirSync(CACHE_DIR, { recursive: true });
                const tmp = CACHE_FILE + '.tmp';
                fs.writeFileSync(tmp, JSON.stringify({
                    version: CACHE_VERSION,
                    sessions: [...this.sessions.values()],
                }));
                fs.renameSync(tmp, CACHE_FILE);
            } catch { /* cache is an optimisation; losing it is survivable */ }
        }, 2000);
        this._saveTimer.unref();
    }

    // -- queries -----------------------------------------------------------

    /**
     * Session summaries for the list, newest activity first.
     *
     * `includeTest` is the everyday window's protection from the development
     * one: sessions an agent started to try something out are labelled, and only
     * the development bridge passes true. The transcripts are all in the same
     * place — the two instances read the same directory — so this is the only
     * thing keeping scratch work out of a list of real conversations.
     *
     * `includeTemp` lists temporary chats (bridge/temp-chats.js). Left out unless
     * asked for, so that a board or a pass over every session does not file, rank
     * or settle something about to delete itself. The rail and the live board ask.
     */
    list({ query = '', project = null, limit = 500, includeTest = false, includeTemp = false } = {}) {
        const now = Date.now();
        const q = query.trim().toLowerCase();
        const out = [];

        for (const rec of this.sessions.values()) {
            const m = rec.meta;
            if (project && projectOf(this.orchestrators, m) !== project) continue;
            if (inTemp(m)) continue;
            if (isTempChat(this.tempChats, m) && (!includeTemp || this.tempChats?.isDeleting(m.sessionId))) continue;
            if (!includeTest && this.flags && this.flags.isTest(m.sessionId)) continue;
            if (q) {
                // The schedule's name too, or filtering on the name shown in
                // the rail would fail to find the very rows showing it — the
                // title is composed in `_summary` and is not on `meta`. A name
                // given in the rail is the same case.
                const sched = this.schedules
                    ? this.schedules.forSession({
                        sessionId: m.sessionId, cwd: m.cwd, firstPrompt: m.firstPrompt,
                    })
                    : null;
                const wt = worktreeOf(this.orchestrators, m);
                const hay = [m.title, m.firstPrompt, m.lastPrompt, m.cwd,
                    wt && wt.name, m.sessionId, sched && sched.title,
                    this.flags && this.flags.get(m.sessionId).title]
                    .filter(Boolean).join(' ').toLowerCase();
                if (!hay.includes(q)) continue;
            }
            out.push(this._summary(rec, now));
        }

        // Ordered by when the user last spoke, not by file activity. Sorting on
        // activity meant a working agent kept bumping its session to the top and
        // shuffling everything else beneath the cursor.
        out.sort((a, b) => sortKey(b) - sortKey(a));
        return out.slice(0, limit);
    }

    /**
     * What `/api/search` walks: the sessions list() would show, in its order,
     * each with the file the transcript is read from. The same filters, so a
     * search can never surface a temporary session or, on the everyday bridge,
     * a test one.
     */
    searchCandidates({ project = null, includeTest = false } = {}) {
        return this.list({ project, includeTest, limit: Infinity })
            .map(summary => {
                const rec = this.sessions.get(summary.sessionId);
                return rec ? { sessionId: summary.sessionId, file: rec.file, summary } : null;
            })
            .filter(Boolean);
    }

    /**
     * Every suggested follow-up on this machine, newest first.
     *
     * The offers come off `meta.suggestions`, which scanMeta collected on the
     * pass that reads every transcript; the decision beside each one comes off
     * the store, which has always been keyed session-then-tool-use for exactly
     * this join. So this route needs no transcript read of its own, and a task
     * is answerable without the conversation it was raised in being open.
     *
     * **Named listSuggestions rather than suggestions** because
     * `index.suggestions` is the decision store, injected above.
     *
     * A task from an *archived* session is still returned, carrying
     * `archived: true` so a caller can group or dim it. Dismiss is already the
     * gesture for "not this"; if archiving hid tasks there would be two ways to
     * dismiss, one of them invisible — and an outstanding task is exactly the
     * loose end you still want to find after filing a conversation away. Temp
     * and test sessions are filtered as in list(), for the same reasons.
     *
     * Each row also carries what it waits on — `blockers`, `waitingOn`,
     * `blocked`, `cycle` — worked out over every task, and `ready` keeps only
     * the open ones with nothing left to wait on. See bridge/task-deps.js.
     */
    listSuggestions({ session = null, project = null, status = null, q = null,
        limit = 500, includeTest = false, ready = false } = {}) {
        const wanted = status
            ? new Set(String(status).split(',').map(v => v.trim()).filter(Boolean))
            : null;
        // Every word somewhere in the task or the title of the conversation it
        // came from — the task board's search box (`tbMatches` in web/app.js),
        // here so an agent can ask the same question without fetching the lot.
        const words = q ? String(q).toLowerCase().split(/\s+/).filter(Boolean) : [];

        // Every task first, filters after. A blocker has to answer for its
        // dependents whatever the caller asked for — a task in another session,
        // in an archived or a test one, or with a status filtered out of this
        // page — so readiness is worked out over the whole set and only then
        // narrowed (bridge/task-deps.js).
        const all = [];
        for (const rec of this.sessions.values()) {
            const m = rec.meta;
            if (!m.suggestions || !m.suggestions.length) continue;
            const flags = this.flags
                ? this.flags.get(m.sessionId)
                : { pinned: false, archived: false, test: false, title: null };

            const acted = this.suggestions ? this.suggestions.forSession(m.sessionId) : {};
            for (const s of m.suggestions) {
                const decision = acted[s.id] || null;
                all.push({
                    row: {
                        ...s,
                        // A cached row scanned before these existed has neither.
                        // No CACHE_VERSION bump for them: a call carrying them
                        // can only be in a transcript that changed since, and a
                        // changed transcript is scanned again in full anyway.
                        acceptance: s.acceptance || [],
                        blockedBy: s.blockedBy || [],
                        sessionId: m.sessionId,
                        status: decision ? decision.status : 'open',
                        startedId: decision ? decision.startedId : null,
                        via: decision ? (decision.via || null) : null,
                        note: decision ? (decision.note || null) : null,
                        at: decision ? decision.at : 0,
                        archived: isArchived(this.flags, m, flags),
                        // Enough to say where a task came from without a second
                        // call. Not the whole summary: this list is read whole and
                        // the fields a board labels a row with are these.
                        session: {
                            title: flags.title || m.title,
                            projectName: projectName(projectOf(this.orchestrators, m) || m.cwd),
                            projectCwd: projectOf(this.orchestrators, m),
                            worktree: worktreeOf(this.orchestrators, m),
                            test: flags.test,
                        },
                    },
                    m, flags,
                    // When it was raised, resolved for the sort. A transcript
                    // entry has always carried a timestamp, but the file's mtime
                    // is a truthful fallback rather than sorting it to 1970.
                    sortAt: tsMs(s.ts) || rec.mtimeMs,
                });
            }
        }
        taskDeps.annotate(all.map(x => x.row));

        const out = [];
        for (const { row, m, flags, sortAt } of all) {
            if (session && m.sessionId !== session) continue;
            if (project && projectOf(this.orchestrators, m) !== project) continue;
            if (inTemp(m) || isTempChat(this.tempChats, m)) continue;
            if (!includeTest && flags.test) continue;
            // Ready: offered, and nothing it waits on is unfinished. It names
            // its own status, so it takes the place of `status` rather than
            // narrowing it.
            if (ready) {
                if (row.status !== 'open' || row.blocked) continue;
            } else if (wanted && !wanted.has(row.status)) continue;
            if (words.length) {
                const hay = [row.title, row.prompt, row.why, m.title, flags.title]
                    .filter(Boolean).join('\n').toLowerCase();
                if (!words.every(w => hay.includes(w))) continue;
            }
            out.push({ row, sortAt });
        }

        out.sort((a, b) => b.sortAt - a.sortAt);
        return out.slice(0, limit).map(x => x.row);
    }

    _summary(rec, now = Date.now()) {
        const m = rec.meta;
        const flags = this.flags
            ? this.flags.get(m.sessionId)
            : { pinned: false, archived: false, test: false, title: null };
        const live = this.registry ? this.registry.for(m.sessionId) : null;
        const schedule = this.schedules
            ? this.schedules.forSession({
                sessionId: m.sessionId, cwd: m.cwd, firstPrompt: m.firstPrompt,
            })
            : null;
        // Three sources, in order. A schedule's name beats a prompt-derived
        // title but not one somebody chose — scheduledTitle is where that rule
        // lives. The registry's label is only for a session with no title at all.
        const named = (m.titleSource === 'none' && live && live.name)
            ? { title: live.name, source: 'registry' }
            : { title: m.title, source: m.titleSource };
        // A name given in the rail beats all three, schedule included — the same
        // rule scheduledTitle applies to `custom-title`, one level further out.
        const fromSchedule = flags.title ? null : scheduledTitle(m, schedule);
        // An orchestrator moved somewhere by the bridge resumes where it was
        // moved to, whatever the transcript's trail says. See movedPlace.
        const moved = movedPlace(this.orchestrators, m);
        const title = flags.title || fromSchedule || named.title;
        const titleSource = flags.title ? 'user' : fromSchedule ? 'schedule' : named.source;
        const runtime = m.runtime || runtimes.DEFAULT;
        const tempChat = isTempChat(this.tempChats, m);
        return {
            sessionId: m.sessionId,
            // Which CLI wrote this conversation, and what a client may offer on
            // it. On every row, not only on a live runner's, because a Codex
            // session never has one of ours and still has to say it cannot take
            // a message. See bridge/runtimes/index.js and docs/api.md.
            runtime,
            capabilities: runtimes.capabilitiesOf(runtime),
            // The permission modes it offers, only when not all six.
            ...(runtimes.modesOf(runtime) && { modes: runtimes.modesOf(runtime) }),
            agent: runtimes.agentOf(runtime),
            pinned: flags.pinned,
            archived: isArchived(this.flags, m, flags),
            test: flags.test,
            // `{expiry, minutes, clock, expiresAt}` on a chat that deletes itself,
            // else null. See bridge/temp-chats.js.
            temp: this.tempChats ? this.tempChats.forSummary(m.sessionId) : null,
            // Started in Code Mode (experimental), and so resumed with it — the
            // flag set when it was made here, or the transcript's own marker.
            // No CACHE_VERSION bump for `meta.codeMode`: a cached row from before
            // it has none, which is right for every transcript written before
            // Code Mode existed, and one written since was scanned since.
            codeMode: !!(flags.codeMode || m.codeMode),
            // The account it runs on. A built-in one's id is the runtime's name. See
            // bridge/accounts.js, which is also what knows whether this one still exists.
            account: flags.account || runtime,
            // Put aside until a time or an event — `{until, at}` — and why the
            // app archived it, if it did — `{reason, at, pr?}`. `autoSettle` is
            // `'never'` for a session kept out of auto-settle. bridge/settle.js.
            snoozed: flags.snoozed || null,
            settled: flags.settled || null,
            autoSettle: flags.autoSettle || null,
            // `registry` is the live process's own label, for a session whose
            // transcript produced no title at all — scanMeta falls back to
            // "Untitled session", and a name Claude Code derived beats that.
            title,
            titleSource,
            // The schedule that started this session, if one did — `{id, title}`
            // with the title already resolved, since a schedule's own `title` is
            // nullable. Null for everything else, which is nearly everything.
            schedule,
            // Messages written for this session and waiting on a clock —
            // `{pending, nextAt}`, or null when nothing is. The rail draws it so
            // that "something arrives here at 2am" is answerable without opening
            // the session, which is the one thing nobody is going to do at 2am.
            later: this.later ? this.later.pendingFor(m.sessionId) : null,
            // Its part in an orchestration, if it has one. `orchestrator` is
            // `{inbox, workers, paused}` on a session marked as one; `worker` is
            // `{orchestratorId, title, closed}` on a session one started. Null on
            // everything else. See bridge/orchestrators.js.
            ...orchestration(this.orchestrators, m.sessionId),
            // `{text, source, at}` — a line about where the last turn left things,
            // or null. See bridge/standing.js for where it comes from.
            standing: this.standing ? this.standing.forSession(m.sessionId) : null,
            // One of several attempts at the same prompt, if it is:
            // `{groupId, name, index, of, label, kept}`, `kept` null while the
            // group is undecided. Null on everything else. See bridge/attempts.js.
            attempt: this.attempts ? this.attempts.forSession(m.sessionId) : null,
            cwd: moved ? moved.cwd : m.cwd,
            // Every temporary chat under one heading, rather than each as a
            // project named after its session id.
            projectCwd: tempChat ? TEMP_CHATS_DIR : moved ? moved.projectCwd : m.projectCwd,
            projectName: tempChat ? TEMP_CHATS_NAME
                : projectName(moved ? moved.projectCwd : (m.projectCwd || m.cwd)),
            // Moved, it is where it was moved to: the worktree it left is not
            // where it is, and its branch is not the one it is on. The worktree it
            // came from is still in the orchestrator payload's `location.override.from`.
            gitBranch: moved ? moved.gitBranch : m.gitBranch,
            worktree: moved ? moved.worktree : m.worktree,
            prs: m.prs,
            model: m.model,
            // How full the context window is, where the transcript says (Codex's
            // does): `{usedTokens, windowTokens}`. Absent otherwise.
            ...(m.context && { context: m.context }),
            // What the composer should open on for a session with no process of
            // its own — the mode it was last seen running in, not the app default.
            permissionMode: m.permissionMode,
            version: m.version,
            sessionKind: m.sessionKind,
            userMessages: m.userMessages,
            assistantMessages: m.assistantMessages,
            toolCalls: m.toolCalls,
            // How many handoffs this session has been sent, and by whom last.
            // Beside the turn counts rather than in them: a handoff is work
            // arriving, not a turn the user took. See HANDOFF_TAG in
            // transcript.js for why that distinction has to be made twice.
            handoffs: m.handoffs || 0,
            lastHandoffFrom: m.lastHandoffFrom || null,
            lastHandoffTs: m.lastHandoffTs || null,
            firstTs: m.firstTs,
            lastTs: m.lastTs,
            lastUserTs: m.lastUserTs,
            lastPrompt: m.lastPrompt || m.firstPrompt,
            bytes: rec.size,
            mtimeMs: rec.mtimeMs,
            // Two different questions, deliberately kept apart.
            //
            // `live` is the registry: is there a process, right now. It is the
            // one to believe when it is there.
            //
            // `active` is the file: has the transcript been written to lately.
            // It is wrong in both directions — a session thinking for two
            // minutes looks dead, one that finished eighty seconds ago looks
            // alive — but it is all there is for a Claude Code old enough to
            // write no registry entry, so it stays as the fallback.
            live,
            active: (now - rec.mtimeMs) < ACTIVE_WINDOW_MS,
        };
    }

    /** Distinct projects, ordered by most recent activity. */
    projects() {
        const byCwd = new Map();
        for (const rec of this.sessions.values()) {
            if (inTemp(rec.meta) || isTempChat(this.tempChats, rec.meta)) continue;
            const cwd = projectOf(this.orchestrators, rec.meta) || rec.meta.cwd;
            if (!cwd) continue;
            const cur = byCwd.get(cwd) || {
                cwd, name: projectName(cwd), sessions: 0, mtimeMs: 0, active: 0,
            };
            cur.sessions++;
            cur.mtimeMs = Math.max(cur.mtimeMs, rec.mtimeMs);
            if (Date.now() - rec.mtimeMs < ACTIVE_WINDOW_MS) cur.active++;
            byCwd.set(cwd, cur);
        }
        return [...byCwd.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
    }

    get(sessionId) {
        return this.sessions.get(sessionId) || null;
    }

    /** Every transcript on disk under this id, wherever it is filed. Looks, rather than trusting the last scan. */
    filesOf(sessionId) {
        const files = new Set([...this.byFile.keys()].filter(f => path.basename(f, '.jsonl') === sessionId
            && fs.existsSync(f)));
        const found = this._findTranscript(sessionId);
        if (found) files.add(found);
        return [...files];
    }

    summary(sessionId) {
        const rec = this.sessions.get(sessionId) || this._adoptPending(sessionId);
        return rec ? this._summary(rec) : null;
    }

    /**
     * Full transcript for the conversation view.
     * Returns {summary, events, offset} — `offset` is the byte position the
     * caller should tail from to receive subsequent appends.
     */
    read(sessionId) {
        const rec = this.sessions.get(sessionId);
        if (!rec) return null;
        if (isCodex(rec)) return this._readCodex(rec, 0, null);
        if (!isClaude(rec)) return null;

        let buf;
        try { buf = fs.readFileSync(rec.file); } catch { return null; }
        const { entries, consumed } = parseLines(buf);

        const sessionDir = path.join(rec.dir, sessionId);
        const subagentsByToolUse = readSubagentIndex(sessionDir);
        const events = givenAnswers.merge(buildEvents(entries, { subagentsByToolUse }).events, sessionId);

        // Rows of the bridge's own — a worktree's setup result (bridge/session-notes.js).
        return { summary: this._summary(rec), events: sessionNotes.merge(events, sessionId, 0, null), offset: consumed };
    }

    /**
     * A Codex session's bytes [from, to) as {summary, events, offset}, the shape
     * read() and readWindow() return.
     *
     * Read whole rather than by range, because a `.zst` rollout has to be: its
     * offsets are into the decompressed bytes. A window that starts at 0 is the
     * start of the conversation, so a fork's inherited history comes first — the
     * child's own file does not hold it (see `inherited` in the Codex reader).
     */
    _readCodex(rec, from, to) {
        const buf = codex.readFile(rec.file);
        if (!buf) return null;
        const end = to === null ? buf.length : Math.min(to, buf.length);
        const { entries, consumed } = parseLines(buf.subarray(from, Math.max(from, end)));
        const before = from === 0
            ? codex.inherited(entries, { locate: (id) => this._codexFile(id) }) : [];
        const { events } = codex.buildEvents([...before, ...entries], this._codexCtx());
        // Hook failures, which the rollout does not hold — bridge/codex/hook-log.js.
        // A window that runs to the end takes the ones noted at its end too.
        return { summary: this._summary(rec),
            events: sessionNotes.merge(hookLog.merge(events, rec.meta.sessionId, from, to === null ? null : end),
                rec.meta.sessionId, from, to === null ? null : end),
            offset: from + consumed };
    }

    /** The rollout of the Codex thread with this id, if the index has it. */
    _codexFile(threadId) {
        const rec = this.sessions.get(threadId);
        return isCodex(rec) ? rec.file : null;
    }

    /** What the Codex reader is told about spawned agents: which have a rollout. */
    _codexCtx() {
        return {
            hasAgent: (id) => this.codexAgents.has(id),
            agentNickname: (id) => {
                const a = this.codexAgents.get(id);
                return (a && a.meta.agentNickname) || null;
            },
        };
    }

    /**
     * Where a branch from your message `id` cuts a session, `{parent, last}` or
     * null, read by the session's own runtime: `branchPoint` over a Claude
     * transcript, `codexBranchPoint` over a Codex history. Null for a runtime
     * with no way to branch.
     */
    branchPointOf(sessionId, id) {
        const rec = this.sessions.get(sessionId);
        if (isCodex(rec)) return this.codexBranchPoint(sessionId, id);
        if (!isClaude(rec) || !rec.file) return null;
        return branchPoint(rec.file, id);
    }

    /**
     * A session's messages from the person, `[{id, parent}]`, where its runtime
     * needs them to place a file checkpoint (Codex: `codexUserTurns`), else null,
     * which bridge/checkpoints.js reads as "the checkpoint says its own turn".
     */
    userTurnsOf(sessionId) {
        const rec = this.sessions.get(sessionId);
        return isCodex(rec) ? this.codexUserTurns(sessionId) : null;
    }

    /**
     * Where a branch from your message `id` cuts a Codex session — `{parent,
     * last}` or null — read over the whole history, a fork's inherited part
     * included. The Claude reader's `branchPoint` takes a file; a Codex fork's
     * history is in more than one.
     */
    codexBranchPoint(sessionId, id) {
        const rec = this.sessions.get(sessionId);
        if (!isCodex(rec)) return null;
        const buf = codex.readFile(rec.file);
        if (!buf) return null;
        const { entries } = parseLines(buf);
        const before = codex.inherited(entries, { locate: (t) => this._codexFile(t) });
        return codex.branchPoint([...before, ...entries], id);
    }

    /**
     * A Codex session's messages from the person, `[{id, parent}]` in order, or
     * null for any other session. bridge/checkpoints.js finds the turn a file
     * checkpoint belongs to through `parent`, the Codex turn the message is in.
     */
    codexUserTurns(sessionId) {
        const rec = this.sessions.get(sessionId);
        if (!isCodex(rec)) return null;
        const buf = codex.readFile(rec.file);
        if (!buf) return [];
        const { entries } = parseLines(buf);
        return codex.buildEvents(entries).events.filter(ev => ev.kind === 'user')
            .map(ev => ({ id: ev.id, parent: ev.parent === undefined ? null : ev.parent }));
    }

    /** Every thread spawned under a Codex session, at any depth: id -> `{file}`. */
    _codexDescendants(sessionId) {
        const out = new Map();
        const parents = [sessionId];
        for (let i = 0; i < parents.length; i++) {
            for (const [id, a] of this.codexAgents) {
                if (out.has(id) || a.meta.parentThreadId !== parents[i]) continue;
                out.set(id, { file: a.file });
                parents.push(id);
            }
        }
        return out;
    }

    /** A Codex session's spawned agents, in `subagents()`'s shape. */
    _codexSubagents(sessionId) {
        const now = Date.now();
        const out = [];
        for (const a of this.codexAgents.values()) {
            if (a.meta.parentThreadId !== sessionId) continue;
            out.push({
                toolUseId: a.meta.sessionId,
                agentId: a.meta.sessionId,
                agentType: a.meta.agentNickname || null,
                description: codexItems.taskNameOf(a.meta.agentPath),
                spawnDepth: codexItems.depthOf(a.meta.agentPath),
                bytes: a.size,
                mtimeMs: a.mtimeMs,
                updatedAt: a.mtimeMs ? new Date(a.mtimeMs).toISOString() : null,
                warm: a.mtimeMs > 0 && (now - a.mtimeMs) < ACTIVE_WINDOW_MS,
                activity: null,
                activityTs: null,
            });
        }
        out.sort((x, y) => x.mtimeMs - y.mtimeMs);
        return out;
    }

    /**
     * One spawned agent's transcript, addressed by its thread id (the `id` of its
     * `Agent` row), from `offset` on — subagent()'s contract. From 0 it is the
     * agent's own lines only: its rollout opens with a copy of the parent's
     * history, which the parent's view already shows.
     */
    _codexSubagent(sessionId, threadId, offset) {
        const a = this.codexAgents.get(String(threadId || '').toLowerCase());
        if (!a || a.meta.parentThreadId !== sessionId) return null;
        const info = this._codexSubagents(sessionId).find(x => x.toolUseId === a.meta.sessionId) || {};
        const buf = codex.readFile(a.file);
        if (!buf) return { ...info, events: [], offset: 0, reset: false };
        if (buf.length < offset) return { ...info, events: [], offset: 0, reset: true };
        const { entries, consumed } = parseLines(buf.subarray(offset));
        const mine = offset === 0 ? codex.ownLines(entries) : entries;
        const { events } = codex.buildEvents(mine, this._codexCtx());
        return { ...info, events, offset: offset + consumed, reset: false };
    }

    /**
     * The turn index for a session, brought up to date with its file. See
     * bridge/turn-index.js. Null for a session we do not know.
     */
    turns(sessionId) {
        const rec = this.sessions.get(sessionId);
        if (!rec) return null;
        return this.turnIndex.update(sessionId, rec.file, { runtime: runtimeOf(rec) });
    }

    /**
     * Every skill, slash command and subagent the session ran, brought up to
     * date with its file: `{idx, mtimeMs}`. See bridge/skill-runs.js. Null for
     * a session we do not know.
     */
    skillRuns(sessionId) {
        const rec = this.sessions.get(sessionId);
        if (!rec || !(isClaude(rec) || isCodex(rec))) return null;
        return this.skillRunIndex.update(sessionId, rec.file);
    }

    /**
     * The events in bytes [from, to) of the transcript — `to` defaulting to the
     * end. Both must be line starts, which is what the turn index's offsets are.
     * Returns {summary, events, offset} like read(), `offset` being where this
     * window stopped reading, so a window that runs to the end can be tailed.
     */
    readWindow(sessionId, from, to = null) {
        const rec = this.sessions.get(sessionId);
        if (!rec) return null;
        if (isCodex(rec)) return this._readCodex(rec, from, to);
        if (!isClaude(rec)) return null;
        let buf;
        try {
            const size = fs.statSync(rec.file).size;
            const end = to === null ? size : Math.min(to, size);
            const len = Math.max(0, end - from);
            buf = Buffer.alloc(len);
            if (len) {
                const fd = fs.openSync(rec.file, 'r');
                try { fs.readSync(fd, buf, 0, len, from); } finally { fs.closeSync(fd); }
            }
        } catch { return null; }
        const { entries, consumed } = parseLines(buf);
        const sessionDir = path.join(rec.dir, sessionId);
        const subagentsByToolUse = readSubagentIndex(sessionDir);
        const events = givenAnswers.merge(buildEvents(entries, { subagentsByToolUse }).events, sessionId);
        return { summary: this._summary(rec),
            events: sessionNotes.merge(events, sessionId, from, to === null ? null : from + buf.length),
            offset: from + consumed };
    }

    /**
     * What the live tail remembers of a Code Mode session's scripts between
     * chunks: which eval number is which script, and the last one. See
     * `ctx.scripts` in buildEvents. Only for sessions that have had one.
     */
    _scriptMemory(sessionId) {
        if (!this._scripts) this._scripts = new Map();
        let m = this._scripts.get(sessionId);
        if (!m) {
            m = { evals: new Map(), last: null };
            this._scripts.set(sessionId, m);
            // A few dozen sessions tailed in a day; the oldest goes first.
            if (this._scripts.size > 64) this._scripts.delete(this._scripts.keys().next().value);
        }
        return m;
    }

    /** Events appended since `offset`. Used by the live tail. */
    readSince(sessionId, offset) {
        const rec = this.sessions.get(sessionId);
        if (!rec) return null;
        if (isCodex(rec)) {
            const buf = codex.readFile(rec.file);
            if (!buf) return null;
            if (buf.length < offset) return { reset: true, offset: 0, events: [] };
            if (buf.length === offset) return { reset: false, offset, events: [] };
            const { entries, consumed } = parseLines(buf.subarray(offset));
            const { events } = codex.buildEvents(entries, this._codexCtx());
            return { reset: false, offset: offset + consumed,
                events: sessionNotes.merge(hookLog.merge(events, sessionId, offset), sessionId, offset) };
        }
        if (!isClaude(rec)) return null;

        let st;
        try { st = fs.statSync(rec.file); } catch { return null; }
        // A shrinking file means the transcript was replaced; ask for a full reload.
        if (st.size < offset) return { reset: true, offset: 0, events: [] };
        if (st.size === offset) return { reset: false, offset, events: [] };

        let buf;
        try {
            const fd = fs.openSync(rec.file, 'r');
            const len = st.size - offset;
            buf = Buffer.alloc(len);
            fs.readSync(fd, buf, 0, len, offset);
            fs.closeSync(fd);
        } catch { return null; }

        const { entries, consumed } = parseLines(buf);
        const sessionDir = path.join(rec.dir, sessionId);
        const subagentsByToolUse = readSubagentIndex(sessionDir);
        const events = givenAnswers.merge(
            buildEvents(entries, { subagentsByToolUse, scripts: this._scriptMemory(sessionId) }).events, sessionId);

        return { reset: false, offset: offset + consumed, events: sessionNotes.merge(events, sessionId, offset) };
    }

    /**
     * Every subagent this session spawned.
     *
     * Deliberately does not say whether an agent succeeded: that is written in
     * the *parent* transcript, as the result of the tool call that spawned it,
     * and the client already has those events rendered. What only the bridge can
     * see is the agent's own file — how recently it was written to, and the last
     * thing in it — so that is what this adds.
     */
    subagents(sessionId) {
        const rec = this.sessions.get(sessionId);
        if (!rec) return null;
        if (isCodex(rec)) return this._codexSubagents(sessionId);
        if (!isClaude(rec)) return [];
        const idx = readSubagentIndex(path.join(rec.dir, sessionId));
        const now = Date.now();
        const out = [];
        for (const entry of idx.values()) {
            const { file, ...rest } = entry;
            const activity = entry.bytes ? lastActivity(file) : null;
            out.push({
                ...rest,
                updatedAt: entry.mtimeMs ? new Date(entry.mtimeMs).toISOString() : null,
                // Same 90s window the session rail treats as live, for the same
                // reason: a file nobody has touched in a minute and a half is not
                // being worked on.
                warm: entry.mtimeMs > 0 && (now - entry.mtimeMs) < ACTIVE_WINDOW_MS,
                activity: activity ? activity.text : null,
                activityTs: activity ? activity.ts : null,
            });
        }
        out.sort((a, b) => a.mtimeMs - b.mtimeMs);
        return out;
    }

    /**
     * One subagent's transcript, addressed by the tool_use id that spawned it.
     * `offset` follows the same contract as readSince: pass back what you were
     * given to receive only what has been appended since.
     */
    subagent(sessionId, toolUseId, offset = 0) {
        const rec = this.sessions.get(sessionId);
        if (!rec) return null;
        if (isCodex(rec)) return this._codexSubagent(sessionId, toolUseId, offset);
        if (!isClaude(rec)) return null;
        const sessionDir = path.join(rec.dir, sessionId);
        const idx = readSubagentIndex(sessionDir);
        const entry = idx.get(toolUseId);
        if (!entry) return null;
        // Passing the index through means a subagent that spawned its own
        // subagents renders them as links too, rather than as bare tool calls.
        const chunk = readSubagentTranscript(entry.file, offset, { subagentsByToolUse: idx });
        if (!chunk) {
            // The meta file exists but the transcript does not yet — an agent
            // that has just started. An empty transcript is the honest answer.
            return { ...entry, file: undefined, events: [], offset: 0, reset: false };
        }
        return { ...entry, file: undefined, ...chunk };
    }

    /**
     * An image a tool result carried, from the session's transcript or, failing
     * that, from one of its subagents'. Searched rather than addressed, so a
     * client rendering a subagent's Read — peeked inline or opened — asks the
     * same question it would for the parent's.
     */
    toolImage(sessionId, toolUseId, n = 0) {
        const rec = this.sessions.get(sessionId);
        if (!rec || !rec.file) return null;
        // A rollout's tool images are found through the image index, which is
        // what knows which call each one came out of.
        if (isCodex(rec)) {
            const idx = this._imageIdx(sessionId);
            return idx ? this.imageIndex.toolBytes(idx, toolUseId, n) : null;
        }
        if (!isClaude(rec)) return null;
        const found = toolResultImage(rec.file, toolUseId, n);
        if (found) return found;
        for (const entry of readSubagentIndex(path.join(rec.dir, sessionId)).values()) {
            const sub = toolResultImage(entry.file, toolUseId, n);
            if (sub) return sub;
        }
        return null;
    }

    /**
     * Every image in the conversation — yours and the tools', the session's and
     * its subagents' — once each, newest first. Null for a session we do not
     * know. See bridge/image-index.js.
     */
    images(sessionId, urlFor) {
        const idx = this._imageIdx(sessionId);
        return idx ? this.imageIndex.list(idx, urlFor) : null;
    }

    /** The bytes behind one of images()'s keys: `{mediaType, data}` or null. */
    imageBytes(sessionId, key) {
        const idx = this._imageIdx(sessionId);
        return idx ? this.imageIndex.bytes(idx, key) : null;
    }

    _imageIdx(sessionId) {
        const rec = this.sessions.get(sessionId);
        if (!rec || !rec.file || !(isClaude(rec) || isCodex(rec))) return null;
        const agents = isCodex(rec) ? this._codexDescendants(sessionId)
            : readSubagentIndex(path.join(rec.dir, sessionId));
        return this.imageIndex.update(sessionId, rec.file, agents);
    }

    /** Tool output that was too large to inline, read from its spill file. */
    persistedOutput(sessionId, filePath) {
        const rec = this.sessions.get(sessionId);
        if (!rec) return null;
        // Only ever read from inside this session's own directory.
        const root = path.resolve(rec.dir, sessionId);
        const resolved = path.resolve(filePath);
        if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
        try {
            const st = fs.statSync(resolved);
            const MAX = 2 * 1024 * 1024;
            if (st.size <= MAX) return { text: fs.readFileSync(resolved, 'utf8'), truncated: false };
            const fd = fs.openSync(resolved, 'r');
            const buf = Buffer.alloc(MAX);
            fs.readSync(fd, buf, 0, MAX, 0);
            fs.closeSync(fd);
            return { text: buf.toString('utf8'), truncated: true, size: st.size };
        } catch { return null; }
    }

    /**
     * Register a session created outside a rescan so it appears immediately.
     *
     * It also has to be held against pruning, and that is not a nicety. A
     * session is created, flagged — `test: true` is the one that matters — and
     * only *then* does `claude` write its first line, seconds later. The rescan
     * this schedules therefore runs while the transcript does not exist, and
     * prune() concluded the flags belonged to a session that was gone and threw
     * them away. Every test session an agent started has been arriving in the
     * everyday window ever since, which is the exact opposite of what the label
     * is for.
     */
    note(sessionId) {
        if (sessionId) this.pending.set(sessionId, Date.now());
        this._scheduleRescan();
        if (sessionId && !this._probe) {
            this._probe = setInterval(() => this._probePending(), PROBE_MS);
            // Never what keeps the process alive: the bridge exits when it is told
            // to, whether or not a session it started ever wrote a line.
            this._probe.unref();
        }
    }

    /**
     * Look for the transcripts of sessions this bridge just started, by name.
     *
     * The bridge knows the id of every session it starts before `claude` has
     * written anything, so it need not wait to be told by a watch or a poll that
     * the file exists: it asks, a few times a second, until it does. That is a
     * stat per project directory per id — dozens, not the full rescan — and the
     * rescan runs only once there is something to find. It stops when nothing is
     * waiting, and gives up on an id after a minute: a `claude` that has not
     * written by then failed to start, and the 30-second poll is still there.
     */
    _probePending() {
        const cutoff = Date.now() - PROBE_LIMIT_MS;
        let waiting = 0;
        let found = false;
        for (const [id, at] of this.pending) {
            if (this.sessions.has(id) || at < cutoff) continue;
            waiting++;
            if (!found && this._findTranscript(id)) found = true;
        }
        if (!waiting) {
            clearInterval(this._probe);
            this._probe = null;
        } else if (found && !this._probing) {
            this._probing = true;
            this.rescan().finally(() => { this._probing = false; });
        }
    }

    /** `<projects>/<any>/<id>.jsonl` if one exists with something in it. */
    _findTranscript(sessionId) {
        if (!/^[\w-]+$/.test(sessionId)) return null;
        let dirs;
        try { dirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }); } catch { return null; }
        for (const e of dirs) {
            if (!e.isDirectory()) continue;
            const file = path.join(PROJECTS_DIR, e.name, sessionId + '.jsonl');
            try { if (fs.statSync(file).size > 0) return file; } catch { /* not this one */ }
        }
        return null;
    }

    /**
     * Index a just-started session's transcript now, if it has one, rather than
     * on the next pass. For the routes that would otherwise answer 404 about a
     * session the caller was handed the id of moments ago — DELETE above all,
     * where a 404 used to leave the transcript on disk and its process running.
     * Only ever for an id in `pending`, so an unknown id costs a map lookup.
     */
    _adoptPending(sessionId) {
        if (!this.pending.has(sessionId)) return null;
        const file = this._findTranscript(sessionId);
        if (!file) return null;
        let st;
        try { st = fs.statSync(file); } catch { return null; }
        const meta = scanMeta(file);
        if (!meta) return null;
        const rec = { file, dir: path.dirname(file), size: st.size, mtimeMs: st.mtimeMs, meta };
        this.byFile.set(file, rec);
        this.sessions.set(sessionId, conversationRecord(this.sessions.get(sessionId), rec));
        this._scheduleSave();
        this.emit('changed');
        return this.sessions.get(sessionId);
    }

    /**
     * Ids that exist as far as anything owning per-session state is concerned:
     * everything indexed, plus everything created in the last few minutes that
     * has not shown up on disk yet.
     *
     * The window matters in both directions. Too short and the race above comes
     * back on a busy machine; too long and a session that never wrote anything —
     * `claude` failed to start, the directory was wrong — keeps its flags
     * forever. A few minutes is far longer than a first line takes and far
     * shorter than anyone would notice.
     */
    knownIds() {
        const ids = new Set(this.sessions.keys());
        const cutoff = Date.now() - PENDING_TTL_MS;
        for (const [id, at] of this.pending) {
            if (ids.has(id) || at < cutoff) this.pending.delete(id);
            else ids.add(id);
        }
        return ids;
    }

    /**
     * Delete a transcript and everything filed under it. Irreversible.
     *
     * This is the only thing the app ever removes from ~/.claude, so it is
     * deliberately narrow. What goes is the `.jsonl` this index recorded for the
     * session and the sibling directory of the same name, which is where Claude
     * Code keeps that session's subagent transcripts and spilled tool output —
     * leaving it behind would orphan tens of megabytes with nothing left to
     * reach it by.
     *
     * Both paths come from the record's own `file`, never from the id. A record
     * loaded from cache is keyed by whatever `sessionId` the transcript claimed,
     * which is not ours to trust: joining `..` onto the project directory
     * resolves to the projects directory itself, and this method would then
     * recursively delete every transcript on the machine. The sidecar is always
     * the transcript's path minus its extension, and it has to sit strictly
     * below the project directory or it is not removed at all.
     *
     * @returns {{file: string, dir: string|null}|null} null if the session is
     *   unknown, or if its recorded path does not resolve where it should.
     */
    remove(sessionId) {
        const rec = this.sessions.get(sessionId) || this._adoptPending(sessionId);
        if (!rec) return null;

        const removed = this._removeFile(rec);
        if (!removed) return null;

        // A session that crossed into a worktree has a second transcript, under
        // that worktree's project directory. Leaving it behind would leave the
        // row in the list too, now holding whatever bookkeeping that copy has and
        // none of the conversation: a session the user deleted, apparently
        // emptied instead. The id comes from each file's own name, as above.
        for (const other of [...this.byFile.values()]) {
            if (other.file === rec.file) continue;
            if (path.basename(other.file, '.jsonl') !== sessionId) continue;
            this._removeFile(other);
        }

        this.sessions.delete(sessionId);
        this.turnIndex.forget(sessionId);
        this.skillRunIndex.forget(sessionId);
        this.imageIndex.forget(sessionId);
        this.searchIndex.forget(sessionId);
        // Deleting is deliberate, so it takes the reprieve with it: a session
        // removed on purpose must not be held alive by having been recent.
        this.pending.delete(sessionId);
        const left = this.knownIds();
        // By id first: a stamp spares a fresh flag from prune, not from a delete.
        if (this.flags) { this.flags.forget(sessionId); this.flags.prune(left); }
        if (this.suggestions) this.suggestions.prune(left);
        if (this.attempts) this.attempts.forget(sessionId);
        this._scheduleSave();
        this.emit('changed');
        return removed;
    }

    /** One transcript and its sidecar directory. Path rules per remove(). */
    _removeFile(rec) {
        const root = path.resolve(PROJECTS_DIR);
        const projectDir = path.resolve(rec.dir);
        const file = path.resolve(rec.file);
        if (file === root || !file.startsWith(root + path.sep)) return null;
        if (!file.endsWith('.jsonl')) return null;

        const dir = file.slice(0, -'.jsonl'.length);
        const sidecar = dir.startsWith(projectDir + path.sep) ? dir : null;

        // The transcript first: with it gone the session is off the list even if
        // clearing the directory fails, which is the outcome the user asked for.
        fs.rmSync(file, { force: true });
        let removedDir = null;
        try {
            if (sidecar && fs.statSync(sidecar).isDirectory()) {
                fs.rmSync(sidecar, { recursive: true, force: true });
                removedDir = sidecar;
            }
        } catch { /* most sessions never spawn an agent, so there is no directory */ }

        this.byFile.delete(rec.file);
        return { file, dir: removedDir };
    }
}

/**
 * Where an orchestrator the bridge moved is — `placeOf` its override, so
 * `{cwd, projectCwd, worktree, gitBranch}` — or null for every session that
 * was not moved, which is nearly all of them. The transcript's trail is not
 * consulted: it is what pinned the session where it was to begin with, and
 * every line the moved process writes would otherwise be a vote to put it back.
 * See Orchestrators#cwdOverride.
 */
function movedPlace(orchestrators, m) {
    const moved = orchestrators ? orchestrators.cwdOverride(m.sessionId, m) : null;
    return moved ? placeOf(moved.cwd) : null;
}

/**
 * The worktree a session is in, as the summary reports it: for a moved
 * orchestrator, only the one it was moved into, whatever the transcript says.
 */
function worktreeOf(orchestrators, m) {
    const moved = movedPlace(orchestrators, m);
    return moved ? moved.worktree : m.worktree;
}

/** The project a session is filed under, as the summary reports it. */
function projectOf(orchestrators, m) {
    const moved = movedPlace(orchestrators, m);
    return moved ? moved.projectCwd : m.projectCwd;
}

/**
 * Which of two files claiming one session id holds the session.
 *
 * A session that crosses into a worktree ends up with two transcripts, because
 * Claude Code files one under the directory it is running in and a worktree is
 * a project directory of its own. One copy holds the conversation and the other
 * holds only bookkeeping — a title, a mode, the worktree state — and which is
 * which goes either way: a session that moved into a worktree mid-conversation
 * keeps its turns in the project it started from, while one launched straight
 * into a worktree keeps them there. Both cases are on this machine.
 *
 * Nothing used to choose. The index was keyed by session id alone and set
 * unconditionally, so the copy scanned last won and the order `readdir` happened
 * to return project directories in decided whether a session showed its history
 * or showed nothing at all — one session on disk got each answer.
 */
function conversationRecord(a, b) {
    if (!a) return b;
    if (!b) return a;
    const turns = (r) => r.meta.userMessages + r.meta.assistantMessages;
    if (turns(a) !== turns(b)) return turns(a) > turns(b) ? a : b;
    // Equal conversation: the longer file holds more of everything else. Falling
    // back to mtime keeps this deterministic rather than order-dependent, which
    // is the whole point.
    if (a.size !== b.size) return a.size > b.size ? a : b;
    return a.mtimeMs >= b.mtimeMs ? a : b;
}

/**
 * Position in the session list: the user's last message, falling back to the
 * transcript's own timestamps for sessions that somehow have no user turn.
 */
/** A transcript timestamp as ms, or 0 for anything unparseable. */
function tsMs(ts) {
    const n = ts ? Date.parse(ts) : NaN;
    return Number.isFinite(n) ? n : 0;
}

function sortKey(s) {
    const ts = s.lastUserTs || s.firstTs || s.lastTs;
    return ts ? Date.parse(ts) : s.mtimeMs;
}

/**
 * What to call a session a schedule started, or null to leave the title alone.
 *
 * A headless scheduled run gets none of Claude Code's own title entries — no
 * `custom-title`, no `agent-name`, and usually no `ai-title` either — so it
 * falls all the way through to the first line of its prompt. That prompt is a
 * slash command, which is why these read as `/adversarial-reviewer --diff …`:
 * true, but the same for every run, so a fortnight of them is a wall of
 * identical rows. The schedule's name and the date it ran are what tell them
 * apart, which is what the rail's Scheduled section is for.
 *
 * **A title you set by hand wins.** `custom-title` is a decision about this one
 * conversation and outranks a name derived from where it came from; `agent-name`
 * is likewise a name something else chose deliberately. Everything below that —
 * the generated `ai-title`, the prompt, nothing at all — is a fallback, and this
 * is a better one.
 *
 * The date is formatted here rather than in a client so the rail, the header and
 * the phone cannot disagree about it, and by hand rather than through
 * `toLocaleDateString` because that gives a four-digit year and moves with the
 * host's locale.
 */
function scheduledTitle(m, schedule) {
    if (!schedule) return null;
    if (m.titleSource === 'custom-title' || m.titleSource === 'agent-name') return null;
    const at = m.firstTs ? new Date(m.firstTs) : null;
    if (!at || Number.isNaN(at.getTime())) return schedule.title;
    const yy = String(at.getFullYear() % 100).padStart(2, '0');
    return `${schedule.title} - ${at.getMonth() + 1}/${at.getDate()}/${yy}`;
}

/** A readable label for a project directory. */
function projectName(cwd) {
    if (!cwd) return 'unknown';
    const parts = String(cwd).split('/').filter(Boolean);
    return parts[parts.length - 1] || cwd;
}

/**
 * Scratch space is not work.
 *
 * Agents run in /tmp constantly — a probe, a scratchpad a hook made, one of the
 * per-session /tmp/claude-<uid>/… directories — and every one of them arrived in
 * the rail as a project of its own, sitting beside real checkouts. Worse, they
 * are by definition recent, so the newest of them became the directory the new
 * session dialog offered first.
 *
 * The transcripts stay indexed and reachable by id; this decides only what the
 * *lists* offer, exactly as the `test` flag does.
 *
 * /tmp itself counts and /tmp/anything counts; /tmpfoo does not, which is why
 * the separator is spelled out rather than left to startsWith.
 *
 * Deliberately the literal path and not os.tmpdir(): that reads TMPDIR from the
 * environment the *bridge* was launched in, not the one the session ran in, so
 * two bridges over the same ~/.claude/projects could disagree about the same
 * transcript.
 */
const TEMP_ROOT = '/tmp';

function isTemp(p) {
    return !!p && (p === TEMP_ROOT || p.startsWith(`${TEMP_ROOT}/`));
}

/**
 * Does this session live in scratch space, by either path it carries?
 *
 * Both, because the two differ for a worktree session and each one is what some
 * surface shows: `cwd` is the rail's label and what the dashboard groups by,
 * `projectCwd` is what projects() keys on. It does not catch a session that
 * merely started in /tmp and walked into a checkout — trailCheckout() resolves
 * projectCwd to the checkout and cwd follows it, so neither field is /tmp.
 */
function inTemp(meta) {
    return isTemp(meta.projectCwd) || isTemp(meta.cwd);
}

/**
 * A temporary chat, by its record or by where it runs. Both: one that wandered
 * into a checkout is filed there, and one whose record is gone is still not a
 * project.
 */
function isTempChat(tempChats, m) {
    return (!!tempChats && tempChats.has(m.sessionId))
        || isTempChatPath(m.projectCwd) || isTempChatPath(m.cwd);
}

module.exports = {
    SessionIndex, projectName, isTemp, inTemp, ACTIVE_WINDOW_MS,
    // Exported for test/titles.test.js: which title wins is a rule, not a
    // formatting detail, and it is not reachable from a request without a
    // transcript and a schedule that matches it.
    scheduledTitle,
};
