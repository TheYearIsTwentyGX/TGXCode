'use strict';

// Sessions as a collection: the list, `/api/projects`, who an agent could hand
// work to (`/api/sessions/addressable`), starting one (`POST /api/sessions`), and
// `/api/slash-commands` and `/api/file-search` for the composer. One session's own routes are
// session.js and session-workspace.js.
//
// **Asked before session.js, and that order is load-bearing.**
// `/api/sessions/addressable` would otherwise be read as a session id. It is the
// one pair of routes in the API that overlap; see the note above ROUTES.
//
// Starting a session is open to a remote caller, but not in every mode:
// modeRefusal() is asked beside the route, before the create limit is charged.
// Nor with a `worktree`, which creates a directory and a branch — the reason
// `/api/fs/mkdir` is refused remotely.
//
// One of the route modules server.js's `api()` asks in turn — see the note above
// ROUTES there for the contract: `handle` returns `NEXT` for a request that is
// not one of its own, and the branches below were moved out of `api()` verbatim,
// so their order, their fall-through and their status codes are what they were.

const path = require('path');
const { randomUUID } = require('crypto');
const cfg = require('../config');
const orchestration = require('../orchestration');
const { broadcast } = require('../events');
const { stateOf: handoffState } = require('../handoff');
const { NEXT, readJson, send } = require('../http');
const { resolveWorkdir, rowStatus } = require('../runner');
const { draftsPayload } = require('./drafts');
const { resolveAttachments } = require('./files');
const fs = require('fs');
const git = require('../git');
const { createWorktree, planWorktree } = require('../worktree');
const { MIN_ATTEMPTS, MAX_ATTEMPTS, labelFor, nameFor } = require('../attempts');
const worktreePrep = require('../worktree-prep');
const { cleanTitle } = require('../flags');
const fileSearch = require('../file-search');
const runtimes = require('../runtimes');
const { MINT_WAIT_MS, mintedId } = require('../minted');
const budget = require('../budget');
const { resolveOptions } = require('../temp-chats');

// Handed over by server.js — see the note above ROUTES there.
let CREATE_LIMIT = null;
let accounts = null;
let attempts = null;
let budgets = null;
let drafts = null;
let flags = null;
let index = null;
let modeRefusal = null;
let normalizeMode = null;
let pool = null;
let sessionCwd = null;
let slashCommands = null;
let tooManyCreates = null;
let tempChats = null;
let prefs = null;

function init(deps) {
    ({
        CREATE_LIMIT, accounts, attempts, drafts, flags, index, modeRefusal, normalizeMode, pool, sessionCwd, slashCommands, tooManyCreates,
    } = deps);
    budgets = deps.budgets || null;
    tempChats = deps.tempChats || null;
    prefs = deps.prefs || null;
}

// What a temporary chat has none of. Refused rather than ignored, so a client
// that sent one learns it did nothing.
const NOT_FOR_TEMP = ['cwd', 'worktree', 'setup', 'attempts', 'orchestrator', 'codeMode', 'attachments', 'fromDraft'];

/**
 * `POST /api/sessions` with `temp`: a chat that deletes itself, in a directory
 * the bridge makes for it. See bridge/temp-chats.js.
 *
 * Open to a remote caller, unlike a `worktree`: nothing about where it runs is
 * the caller's to say. The mode is refused by the same rule as any other start.
 */
async function startTempChat(res, body, who) {
    const settings = prefs.forCwd().tempChats;
    if (!settings.enabled) {
        return send(res, 403, { error: 'temporary chats are turned off in Settings', code: 'temp-chats-off' });
    }
    const options = resolveOptions(body.temp, settings);
    if (typeof options === 'string') return send(res, 400, { error: options });
    const extra = NOT_FOR_TEMP.find(k => body[k] != null && body[k] !== false);
    if (extra) return send(res, 400, { error: `a temporary chat takes no ${extra}` });
    const prompt = body.prompt && String(body.prompt).trim();
    if (!prompt) return send(res, 400, { error: 'prompt is required' });
    if (body.title != null && typeof body.title !== 'string') {
        return send(res, 400, { error: 'title must be a string' });
    }
    const runtime = body.runtime || runtimes.DEFAULT;
    // Only a runtime whose transcripts are ours to delete can promise this.
    if (!runtimes.known(runtime)) return send(res, 400, { error: `unknown runtime: ${runtime}` });
    if (!runtimes.capabilitiesOf(runtime).delete) {
        return send(res, 400, { error: `a ${runtime} session cannot be deleted from here, so it cannot be temporary` });
    }
    if (body.account != null) {
        try { accounts.require(body.account, runtime); } catch (err) {
            return send(res, 400, { error: err.message, code: err.code });
        }
    }
    const mode = normalizeMode(body.permissionMode);
    const refusal = modeRefusal(mode, who);
    if (refusal) return send(res, 403, { error: refusal, remote: true });
    if (tooManyCreates()) {
        return send(res, 429, { error: `more than ${CREATE_LIMIT.max} sessions started in a minute — slow down` });
    }

    const sessionId = randomUUID();
    let startIn;
    try { startIn = tempChats.create(sessionId, options, { test: !!body.test }); } catch (err) {
        return send(res, 500, { error: `could not make a place for it: ${err.message}` });
    }
    const got = await startOne({
        sessionId, startIn, worktree: null, prompt, files: [],
        model: body.model || null, effort: body.effort || null, mode, runtime,
        orchestrator: false, title: cleanTitle(body.title), test: !!body.test, account: body.account || null,
    });
    if (!got.ok) {
        tempChats.abandon(sessionId);
        return send(res, got.status, got.body);
    }
    return send(res, 200, { ...got.out, test: !!body.test, orchestrator: false, codeMode: false,
        account: flags.get(sessionId).account || runtime, temp: tempChats.forSummary(sessionId) });
}

/** A bounded `?limit=`, so one caller cannot ask for the whole index. */
function limitOf(url, fallback, max) {
    const n = Number(url.searchParams.get('limit'));
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.min(Math.floor(n), max);
}

/**
 * Start one session: its worktree's preparation, the process, the id a minting
 * runtime chose, and its labels. The body of `POST /api/sessions` from the
 * worktree on, moved here so that several attempts at one prompt
 * (startAttempts) start exactly the way one session does.
 *
 * Two halves, because an attempt group wants the second run in parallel: a
 * Codex attempt waits up to MINT_WAIT_MS for its thread id, and four of them
 * one after another would be minutes. `startOne` is both halves in order, which
 * is the single-session path unchanged.
 *
 * @returns {Promise<{ok: true, out: {sessionId, status}} | {ok: false, status: number, body: object}>}
 */
async function launchOne({ sessionId, startIn, worktree, setup, prompt, files, model, effort, mode, runtime,
    orchestrator, codeMode = false, account = null }) {
    // **Ready to build.** The worktree's local files, its port block, and its
    // setup step — which runs on while this answers, with the session's first
    // message held until it ends. See bridge/worktree-prep.js. Before
    // pool.create, so the session's environment carries the block and the
    // hold is in place before the queue first flushes. `setup` is only ever
    // `true` from a local caller: a remote one never reaches this branch.
    if (worktree) {
        worktree.prep = await worktreePrep.prepare(worktree.path, { setup, sessionId });
    }
    try {
        if (orchestrator) orchestration.enable(sessionId, null);
        // Code Mode is decided by the argv, and pinned to the session by the
        // first one, so it is marked before the process starts — and kept, so
        // every resume after passes it too (codeModeOf in bridge/server.js).
        // Claude only: Codex has no such mode.
        if (codeMode && (runtime || runtimes.DEFAULT) === runtimes.DEFAULT) {
            flags.set(sessionId, { codeMode: true });
        }
        const out = pool.create({
            sessionId,
            cwd: startIn,
            prompt,
            model,
            effort,
            permissionMode: mode,
            attachments: files,
            runtime,
            account,
        });
        return { ok: true, out };
    } catch (err) {
        return failOne(err, { sessionId, worktree, orchestrator });
    }
}

/**
 * A start that threw. A worktree made for it is left where it is: it is on disk
 * under a name the caller chose, so a retry gets a 409 that names it rather
 * than a second copy — and removing one is never this route's call. An
 * orchestrator marked for a session that never started is not.
 */
function failOne(err, { sessionId, worktree, orchestrator }) {
    if (orchestrator) orchestration.disable(sessionId);
    if (flags.get(sessionId).codeMode) flags.set(sessionId, { codeMode: false });
    if (flags.get(sessionId).account) flags.set(sessionId, { account: null });
    worktreePrep.abandon(sessionId);
    return { ok: false, status: 400, body: { error: err.message, ...(worktree ? { worktree } : {}) } };
}

async function settleOne(launched, { sessionId, worktree, runtime, orchestrator, title, test }) {
    if (!launched.ok) return launched;
    const { out } = launched;
    try {
        // A runtime that names its own sessions (Codex mints the thread id at
        // `thread/start`) was started under a placeholder. Answer with the id
        // it chose, so the caller can navigate to it, label it and send to it;
        // the placeholder would 404 for ever.
        if (runtimes.mintsId(runtime)) {
            const r = pool.get(out.sessionId);
            const got = await mintedId(r, MINT_WAIT_MS);
            if (got.error) {
                return { ok: false, status: 502, body: { error: got.error, kind: got.kind || 'unknown',
                    unsent: got.unsent || [], ...(worktree ? { worktree } : {}) } };
            }
            out.sessionId = got.id;
            out.status = r.status();
        }
        // Label it before it exists on disk, so it is never briefly visible
        // in the everyday window while the first rescan catches up. The name
        // is the same flag a rename from the rail writes, so a later rename
        // replaces it and clearing that hands the session back to its own.
        if (test || title) {
            flags.set(out.sessionId, { title: title || undefined, test: test ? true : undefined });
        }
        index.note(out.sessionId);
        return { ok: true, out };
    } catch (err) {
        return failOne(err, { sessionId, worktree, orchestrator });
    }
}

async function startOne(opts) {
    return settleOne(await launchOne(opts), opts);
}

/** Consume the draft a start came from, if it names one. See the route. */
function consumeDraft(body) {
    const from = typeof body.fromDraft === 'string' ? body.fromDraft : null;
    if (from && drafts.remove(from)) broadcast('drafts-changed', draftsPayload());
}

/** `{runtime, model, effort, account}` for one requested attempt, or a string saying what is wrong. */
function attemptSpec(a, i) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) return `attempts[${i}] must be an object {runtime?, model?, effort?, account?}`;
    const runtime = a.runtime == null || a.runtime === '' ? runtimes.DEFAULT : String(a.runtime);
    if (!runtimes.known(runtime)) return `unknown runtime: ${runtime}`;
    for (const k of ['model', 'effort']) {
        if (a[k] != null && typeof a[k] !== 'string') return `attempts[${i}].${k} must be a string`;
    }
    if (a.account != null) {
        try { accounts.require(a.account, runtime); } catch (err) { return `attempts[${i}]: ${err.message}`; }
    }
    return { runtime, model: a.model || null, effort: a.effort || null, account: a.account || null };
}

/** Does `refs/heads/<branch>` exist in `top`? */
async function branchExists(top, branch) {
    const r = await git.run('git', ['-C', top, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`]);
    return r.ok;
}

/**
 * `POST /api/sessions` with `attempts`: one prompt run two to four ways, each in
 * a worktree of its own, all branched from one commit, recorded as one group.
 *
 * All-or-nothing up to the first spawn: every runtime is checked, every
 * worktree name planned and checked for a clash, and the base resolved to a
 * commit, before anything is made — so a 409 or a 400 leaves no directory and
 * no branch. After that, an attempt that fails to start is reported in
 * `failed` beside the ones that did; it is not a reason to stop the others,
 * which are already running.
 */
async function startAttempts(req, res, body, { cwd, prompt, files, title, mode, who }) {
    // A worktree per attempt, which a remote caller may not make. Asked first so
    // that what it is told is the real reason, not a missing field.
    if (who.remote) {
        return send(res, 403, {
            error: 'attempts each need a worktree, which cannot be created remotely — start them at the machine itself',
            remote: true,
        });
    }
    const list = body.attempts;
    if (!Array.isArray(list) || list.length < MIN_ATTEMPTS || list.length > MAX_ATTEMPTS) {
        return send(res, 400, {
            error: `attempts must be a list of ${MIN_ATTEMPTS} to ${MAX_ATTEMPTS} {runtime?, model?, effort?, account?}`,
        });
    }
    const specs = [];
    for (let i = 0; i < list.length; i++) {
        const spec = attemptSpec(list[i], i);
        if (typeof spec === 'string') return send(res, 400, { error: spec });
        specs.push(spec);
    }
    if (body.orchestrator === true) {
        return send(res, 400, { error: 'attempts cannot start as orchestrators' });
    }
    // One budget for each attempt, in the unit its runtime is measured in — a
    // group mixing Claude and Codex needs both. See bridge/budget.js.
    const cap = budget.parseBudget(body.budget);
    if (cap.error) return send(res, 400, { error: cap.error });
    for (const spec of specs) {
        const unfit = budget.fitsRuntime(cap.budget, spec.runtime || 'claude');
        if (unfit) return send(res, 400, { error: `attempt ${specs.indexOf(spec) + 1}: ${unfit}` });
    }
    const wt = body.worktree;
    if (!wt || typeof wt !== 'object' || Array.isArray(wt) || typeof wt.name !== 'string') {
        return send(res, 400, {
            error: 'attempts need worktree {name, base?}: each one runs in a worktree of its own, <name>-1, <name>-2, …',
        });
    }
    const baseRef = wt.base == null || wt.base === '' ? 'HEAD' : String(wt.base);
    if (baseRef.startsWith('-') || /\s/.test(baseRef)) {
        return send(res, 400, { error: 'worktree base must be a branch, tag or commit', code: 'bad-base' });
    }

    // Every attempt costs a create. Asked without spending first, so a group the
    // budget cannot hold whole is refused whole rather than started in part.
    const n = specs.length;
    if (tooManyCreates({ peek: true, reserve: n - 1 })) {
        return send(res, 429, {
            error: `starting ${n} attempts would pass ${CREATE_LIMIT.max} sessions in a minute — wait a moment`,
        });
    }

    let repo;
    try {
        repo = resolveWorkdir(cwd);
    } catch (err) {
        return send(res, 400, { error: err.message });
    }
    // Plan every worktree before making any.
    const plans = [];
    try {
        for (let i = 0; i < n; i++) plans.push(await planWorktree(repo, `${wt.name}-${i + 1}`));
    } catch (err) {
        return send(res, 400, { error: err.message, code: err.code || 'git-failed' });
    }
    for (const plan of plans) {
        if (fs.existsSync(plan.path) || await branchExists(plan.top, plan.branch)) {
            return send(res, 409, {
                error: 'worktree-exists', message: `${plan.path} or its branch ${plan.branch} already exists`,
                path: plan.path, branch: plan.branch,
            });
        }
        if (!cfg.withinRoots(plan.path)) {
            return send(res, 400, { error: `${plan.path} is outside the allowed roots`, code: 'outside-roots' });
        }
    }
    // One commit for all of them, so they start level and their diffs have one
    // reference. A branch name would do for the first and drift for the rest if
    // somebody committed to it in between.
    const top = plans[0].top;
    const rev = await git.run('git', ['-C', top, 'rev-parse', '--verify', '-q', `${baseRef}^{commit}`]);
    if (!rev.ok || !rev.stdout.trim()) {
        return send(res, 400, { error: `${baseRef} is not a commit in ${top}`, code: 'bad-base' });
    }
    const base = rev.stdout.trim();

    for (let i = 0; i < n; i++) tooManyCreates();

    // Made one at a time: git takes a lock on the repository's worktree list.
    const made = [];
    for (let i = 0; i < n; i++) {
        try {
            const w = await createWorktree(repo, `${wt.name}-${i + 1}`, base, { allow: (p) => cfg.withinRoots(p) });
            made.push({ ...w, base });
        } catch (err) {
            // Checked a moment ago, so this is a race or git itself failing. The
            // ones already made stay, as a single start's does; nothing has
            // started in them, and they are named in the answer.
            return send(res, err.code === 'worktree-exists' ? 409 : 400, {
                error: err.code === 'worktree-exists' ? 'worktree-exists' : err.message,
                message: err.message, code: err.code || 'git-failed', path: err.path, branch: err.branch,
                worktrees: made,
            });
        }
    }

    const name = nameFor(title, prompt);
    const rows = specs.map((spec, i) => ({
        ...spec, index: i + 1, sessionId: randomUUID(), label: labelFor(spec.runtime, spec.model),
        worktree: { path: made[i].path, branch: made[i].branch, base },
    }));
    // Recorded before any process starts, under the ids minted here, so a
    // Claude attempt is grouped in the rail from its first appearance. A Codex
    // one is moved to the id it chose below.
    const group = attempts.create({
        name, cwd, prompt: prompt || '', base, test: !!body.test,
        attempts: rows.map(({ sessionId, index: at, runtime, model, effort, label, worktree }) =>
            ({ sessionId, index: at, runtime, model, effort, label, worktree })),
    });

    // Launched one at a time (each worktree's preparation allocates ports),
    // then settled together.
    const launched = [];
    for (const [i, row] of rows.entries()) {
        const opts = {
            sessionId: row.sessionId, startIn: made[i].path, worktree: made[i], setup: body.setup, prompt, files,
            model: row.model, effort: row.effort, mode, runtime: row.runtime, orchestrator: false,
            title: `${name} · ${row.label}`, test: !!body.test,
            // Each Claude attempt; a Codex one has no Code Mode and ignores it.
            codeMode: body.codeMode === true, account: row.account,
        };
        launched.push([opts, await launchOne(opts)]);
    }
    const settled = await Promise.all(launched.map(([opts, l]) => settleOne(l, opts)));

    const sessions = [];
    const failed = [];
    for (const [i, got] of settled.entries()) {
        const row = rows[i];
        if (got.ok) {
            attempts.setSessionId(row.sessionId, got.out.sessionId);
            const limit = budget.limitFor(cap.budget, row.runtime || 'claude');
            if (budgets && limit) {
                budgets.set(got.out.sessionId, limit, { source: { kind: 'attempt', id: group.id,
                    title: `${name} · ${row.label}` } });
            }
            sessions.push({
                sessionId: got.out.sessionId, status: got.out.status, index: row.index,
                runtime: row.runtime, model: row.model, label: row.label, worktree: made[i],
            });
        } else {
            attempts.dropAttempt(group.id, row.sessionId);
            failed.push({
                index: row.index, runtime: row.runtime, model: row.model, label: row.label,
                status: got.status, error: got.body.error, ...(got.body.kind ? { kind: got.body.kind } : {}),
                worktree: made[i],
            });
        }
    }
    if (!sessions.length) {
        return send(res, failed[0].status || 400, {
            error: `no attempt started: ${failed[0].error}`, groupId: null, failed,
        });
    }
    consumeDraft(body);
    broadcast('attempts-changed', { at: Date.now(), groupId: group.id });
    return send(res, 200, {
        groupId: group.id, name, base,
        sessionId: sessions[0].sessionId, sessions, failed, test: !!body.test,
    });
}

async function handle(req, res, url, pathname, seg, who) {
    // --- projects & sessions ----------------------------------------------
    if (pathname === '/api/projects' && req.method === 'GET') {
        return send(res, 200, { projects: index.projects() });
    }

    if (pathname === '/api/sessions' && req.method === 'GET') {
        const sessions = index.list({
            query: url.searchParams.get('q') || '',
            project: url.searchParams.get('project') || null,
            limit: Number(url.searchParams.get('limit')) || 500,
            // Scratch sessions an agent started to try something out belong to
            // the instance that started them, not to the window the user leaves
            // open with real work in it.
            includeTest: cfg.IS_DEV,
            // In the rail, in a section of their own. No other list asks.
            includeTemp: true,
        });
        const statuses = pool.statuses();
        for (const s of sessions) {
            const st = statuses[s.sessionId];
            // `queued` rides along so the rail can say a session has work waiting
            // even while you are looking at a different one, and `detail` so a
            // row too narrow for the whole label can show the half that matters.
            // `stalled` so a window opened onto a wedged turn badges it at once,
            // rather than only after the next transition event.
            if (st) s.runner = rowStatus(st);
        }
        return send(res, 200, { sessions, ready: index.ready });
    }

    // Who an agent could hand work to. Registered above /api/sessions/:id, or
    // "addressable" would be read as a session id.
    //
    // **The counterpart to /api/peers, and the difference is the whole point.**
    // That route answers "who can receive a message right now", which means live
    // processes with an inbox, because Claude Code's own peer transport needs
    // one. This answers "who could be *given* work", which is nearly everybody:
    // a handoff goes through `pool.ensure`, so an idle session is resumed rather
    // than unreachable. Since MAX_LIVE is 4 and a runner is evicted after
    // fifteen idle minutes, having no process is the normal state of a session
    // and this list is mostly sessions /api/peers cannot see at all.
    //
    // Archived sessions are left out. Filing one away is a statement that it is
    // done, and an agent trawling for somewhere to send work should not reopen
    // it. The route below does not re-check that: an id had to come from
    // somewhere, and refusing one the user named themselves would be worse.
    if (pathname === '/api/sessions/addressable' && req.method === 'GET') {
        const from = url.searchParams.get('from');
        const statuses = pool.statuses();
        const rows = [];
        for (const s of index.list({
            query: url.searchParams.get('q') || '',
            project: url.searchParams.get('project') || null,
            limit: 100_000,
            includeTest: cfg.IS_DEV,
        })) {
            if (s.archived) continue;
            rows.push({
                sessionId: s.sessionId,
                title: s.title,
                cwd: s.cwd,
                projectName: s.projectName,
                // The worktree's short name, not the whole `worktree` object the
                // summary carries — this is a label a model prints in a line, and
                // the rest of that object is about paths it has no use for.
                branch: (s.worktree && s.worktree.name) || s.gitBranch || null,
                lastActive: s.lastTs || null,
                // idle | working | elsewhere — what a handoff would run into, and
                // three answers rather than the taskboard's two. See handoff.js.
                state: handoffState(s, statuses[s.sessionId] || null),
                self: !!from && s.sessionId === from,
            });
        }
        return send(res, 200, {
            sessions: rows.slice(0, limitOf(url, 30, 200)),
            ready: index.ready,
        });
    }

    if (pathname === '/api/sessions' && req.method === 'POST') {
        const body = await readJson(req);
        if (body.temp != null) return startTempChat(res, body, who);
        const cwd = body.cwd && String(body.cwd);
        const prompt = body.prompt && String(body.prompt).trim();
        if (!cwd) return send(res, 400, { error: 'cwd is required' });
        // A screenshot with nothing typed is a message, exactly as it is on the send
        // route. Asked of the request rather than of the resolved list, also as it is
        // there: a file that has been tidied away since it was staged should not turn
        // into "prompt is required", which is advice about the wrong field.
        if (!prompt && !(Array.isArray(body.attachments) && body.attachments.length)) {
            return send(res, 400, { error: 'prompt is required' });
        }

        // Staged by POST /api/attachments a moment ago, and re-derived here against
        // the directory they claim to be in — the same guard the send route uses, and
        // for the same reason: the client is handing back a path we gave it, which is
        // not the same thing as a path we are willing to act on.
        let files = [];
        if (Array.isArray(body.attachments) && body.attachments.length) {
            let dir;
            try {
                dir = resolveWorkdir(cwd);
            } catch (err) {
                return send(res, 400, { error: err.message });
            }
            try {
                files = resolveAttachments(dir, body.attachments);
            } catch (err) {
                return send(res, 400, { error: err.message });
            }
        }

        // The dialog's Name box, if it was filled. Checked before anything is
        // charged or made, so a malformed one costs nothing; an empty or all-space
        // one is no name at all, and the session names itself as it always has.
        if (body.title != null && typeof body.title !== 'string') {
            return send(res, 400, { error: 'title must be a string' });
        }
        const title = cleanTitle(body.title);

        // Which CLI to run it on. Absent is Claude, as it always was.
        const runtime = body.runtime == null || body.runtime === '' ? runtimes.DEFAULT : String(body.runtime);
        if (!runtimes.known(runtime)) {
            return send(res, 400, { error: `unknown runtime: ${runtime}` });
        }
        // An orchestrator's role decides its argv before the process starts, so it
        // is marked under the id this route mints below. On a runtime that names its
        // own sessions (Codex) that id is a placeholder, and bridge/orchestration.js
        // moves the record to the real one when the runner says `minted` — before
        // this route answers, which waits for the same event.

        // Code Mode (experimental): a boolean, and Claude's alone. Refused here
        // rather than ignored, so a client that offered it on Codex learns why.
        if (body.codeMode !== undefined && typeof body.codeMode !== 'boolean') {
            return send(res, 400, { error: 'codeMode must be true or false' });
        }
        if (body.codeMode === true && runtime !== runtimes.DEFAULT && body.attempts == null) {
            return send(res, 400, { error: `Code Mode is a Claude Code mode; ${runtime} has none` });
        }

        // Which account it runs on; absent is the default for its runtime. Checked here
        // so that a name that means nothing makes no worktree. An attempt has its own.
        if (body.account != null) {
            if (body.attempts != null) {
                return send(res, 400, { error: 'with attempts, account goes on each attempt' });
            }
            try { accounts.require(body.account, runtime); } catch (err) {
                return send(res, 400, { error: err.message, code: err.code });
            }
        }

        const mode = normalizeMode(body.permissionMode);
        const refusal = modeRefusal(mode, who);
        if (refusal) return send(res, 403, { error: refusal, remote: true });

        // Checked beside the mode, before the create limit is charged, and for the
        // same kind of reason: stricter than starting a session is. A worktree is
        // a directory and a branch, which is `POST /api/fs/mkdir`'s reason for
        // being refused remotely — see docs/remote.md.
        if (body.setup !== undefined && typeof body.setup !== 'boolean') {
            return send(res, 400, { error: 'setup must be true or false' });
        }
        if (body.worktree != null && who.remote) {
            return send(res, 403, {
                error: 'a worktree cannot be created remotely — start it at the machine itself',
                remote: true,
            });
        }

        // Several ways at once: its own path from here, because it makes several
        // worktrees and several sessions and answers with a group. Everything
        // above — the prompt, attachments, the name, the mode — is checked once
        // and shared. See startAttempts below and bridge/attempts.js.
        if (body.attempts != null) {
            return startAttempts(req, res, body, { cwd, prompt, files, title, mode, who });
        }

        if (tooManyCreates()) {
            return send(res, 429, {
                error: `more than ${CREATE_LIMIT.max} sessions started in a minute — `
                    + 'slow down, or start the rest from the machine itself',
            });
        }

        // **A worktree to start in, made here and not by `claude`.** See
        // bridge/worktree.js for why the bridge runs git itself. Made after every
        // other refusal and before the spawn, so a request refused for its mode or
        // its rate leaves no directory and no branch behind; and a git failure is
        // a 400 with no session, rather than a session started in the main
        // checkout that was asked to be somewhere else. (A remote caller never
        // gets this far; see above.)
        let worktree = null;
        let startIn = cwd;
        if (body.worktree != null) {
            const wt = body.worktree;
            if (typeof wt !== 'object' || Array.isArray(wt)) {
                return send(res, 400, { error: 'worktree must be an object {name, base?}' });
            }
            let repo;
            try {
                repo = resolveWorkdir(cwd);
            } catch (err) {
                return send(res, 400, { error: err.message });
            }
            try {
                worktree = await createWorktree(repo, wt.name, wt.base,
                    { allow: (p) => cfg.withinRoots(p) });
            } catch (err) {
                if (err.code === 'worktree-exists') {
                    return send(res, 409, {
                        error: 'worktree-exists', message: err.message, path: err.path, branch: err.branch,
                    });
                }
                return send(res, 400, { error: err.message, code: err.code || 'git-failed' });
            }
            startIn = worktree.path;
        }

        // An orchestrator is marked before its process starts, because the role
        // decides the argv — its tools and its brief. See bridge/orchestration.js.
        const sessionId = randomUUID();

        const got = await startOne({
            sessionId, startIn, worktree, setup: body.setup, prompt, files,
            model: body.model || null, effort: body.effort || null, mode, runtime,
            orchestrator: body.orchestrator === true, title, test: !!body.test,
            codeMode: body.codeMode === true, account: body.account || null,
        });
        if (!got.ok) return send(res, got.status, got.body);
        const out = got.out;

        // **The draft this was started from, consumed here rather than by
        // the caller.**
        //
        // Pressing Start in the dialog you opened a draft in is the same act
        // as pressing Start on its card, so it has to leave the board the
        // same way. It did not: the card's button is
        // `POST /api/drafts/:id/start` and this route had never heard of
        // drafts, so editing a draft and starting it from the dialog spawned
        // the session and left the card sitting there to be started again.
        //
        // A field on this call rather than a `DELETE /api/drafts/:id` the
        // caller sends afterwards — the argument `POST /api/schedules` makes
        // about the same field. As two calls, each client has to decide for
        // itself what a failed second one means once the first has already
        // started a process, and there are three of them to decide it three
        // ways. Here the order *is* the answer.
        //
        // After `pool.create` and only if it returned: until then the draft
        // is the only copy of what was typed, so a directory moved since you
        // saved it costs you the press and nothing else. The rule
        // `/api/drafts/:id/start` states, for the reason it gives.
        //
        // Nothing is re-validated on the way through, unlike that route,
        // because nothing off the draft is used to spawn — `cwd`, `prompt`
        // and the mode all came off this request and are already past
        // `resolveWorkdir`, `normalizeMode` and `modeRefusal`. Consuming one
        // is a delete, which a remote caller may already do.
        //
        // An id naming no draft is not an error. The session started, which
        // is what was asked for, and an id goes missing for two innocent
        // reasons: it was already deleted, or it belongs to a bridge with
        // another state directory.
        consumeDraft(body);

        return send(res, 200, {
            ...out, test: !!body.test, orchestrator: body.orchestrator === true,
            codeMode: body.codeMode === true, account: flags.get(out.sessionId).account || runtime,
            ...(worktree ? { worktree } : {}),
        });
    }

    // --- slash commands (composer completion) ------------------------------
    //
    // Not /api/commands: that is the project's own declared commands, a
    // different feature with a different payload. See bridge/slash-commands.js.
    //
    // Addressed by session or by directory, because both callers exist: the
    // composer knows a session id and nothing else, while a dialog that has not
    // started one yet knows only a path. Answering both here keeps the cwd
    // resolution — which needs the filesystem — on this side.
    if (pathname === '/api/slash-commands' && req.method === 'GET') {
        const session = url.searchParams.get('session');
        let cwd;
        // Which CLI's commands: a session's own runtime, or `runtime` beside a
        // `cwd` for a dialog that has not started one. Codex's palette is its
        // skills, asked of Codex (bridge/codex/skills.js).
        let runtime = url.searchParams.get('runtime') || null;

        if (session) {
            const summary = index.summary(session);
            if (!summary) return send(res, 404, { error: 'session not found' });
            cwd = sessionCwd(summary);
            runtime = summary.runtime || null;
        } else {
            cwd = cfg.expandHome(url.searchParams.get('cwd') || '');
            if (!cwd) return send(res, 400, { error: 'session or cwd is required' });
            // Same rule as /api/fs: a directory a session could not be started in
            // is one whose commands are not this caller's business either.
            if (!cfg.withinRoots(cwd)) {
                return send(res, 403, {
                    error: 'that directory is outside the allowed roots',
                    path: path.resolve(cwd),
                    roots: cfg.ALLOWED_ROOTS,
                });
            }
        }

        // Never a 404 for "nothing recorded yet": an empty list is a real answer,
        // and it lets the menu say so quietly instead of raising an error at
        // somebody who only pressed a key.
        // Each runtime's own palette (`palette` in bridge/runtimes/index.js); one
        // without a palette has nothing to offer, which is the same empty answer.
        const rt = runtimes.lookup(runtime || runtimes.DEFAULT);
        if (!rt || typeof rt.palette !== 'function') return send(res, 200, []);
        return send(res, 200, await rt.palette(cwd, { slashCommands }));
    }

    // --- file search (composer `@` completion) ------------------------------
    //
    // Same addressing as slash-commands, for the same two callers. A read, and
    // open to a remote caller like the listing beside /api/fs: it names files
    // under the allowed roots and reads none of them. The session form is checked
    // against the roots too — a session whose directory has since moved outside
    // them is not somewhere to enumerate. Bounded in bridge/file-search.js.
    if (pathname === '/api/file-search' && req.method === 'GET') {
        const session = url.searchParams.get('session');
        let cwd;
        if (session) {
            const summary = index.summary(session);
            if (!summary) return send(res, 404, { error: 'session not found' });
            cwd = sessionCwd(summary);
        } else {
            cwd = cfg.expandHome(url.searchParams.get('cwd') || '');
            if (!cwd) return send(res, 400, { error: 'session or cwd is required' });
        }
        if (!cfg.withinRoots(cwd)) {
            return send(res, 403, {
                error: 'that directory is outside the allowed roots',
                path: path.resolve(cwd),
                roots: cfg.ALLOWED_ROOTS,
            });
        }
        cwd = path.resolve(cwd);
        try {
            const r = await fileSearch.search(cwd, url.searchParams.get('q') || '', limitOf(url, 50, 100));
            return send(res, 200, { cwd, ...r });
        } catch {
            // Gone, or not a directory: a menu has nothing to say about it.
            return send(res, 404, { error: 'directory not found', path: cwd });
        }
    }

    return NEXT;
}


// `startOne` is also how bridge/routes/projects.js starts a new project's session,
// so that one starts exactly as this route's would.
module.exports = { init, handle, startOne };
