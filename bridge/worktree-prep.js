'use strict';

// Making a new worktree ready to build: its gitignored local files, a block of
// ports, and the project's setup command, before the session in it starts work.
//
// A worktree is a fresh checkout. Without this, a worker's first minutes, or its
// first failure, went on discovering there is no `.env`, no `node_modules` and
// no free port. Every place the bridge creates a worktree (POST /api/sessions,
// an orchestrator's worker, "Fix this" on a review) calls prepare() after the
// worktree exists and before the session is started in it:
//
//   1. **Include.** What `.worktreeinclude` names is copied from the main
//      checkout (bridge/worktree-include.js).
//   2. **Ports.** The worktree gets a block of ten (ports.allocateBlock), which
//      its setup, runs, terminals and session see as TGXCODE_WORKTREE_PORT and
//      TGXCODE_WORKTREE_PORT_COUNT.
//   3. **Setup.** `.tgxcode/worktree.json` may declare `setup: {run, timeout,
//      env}`. It runs in the worktree as a run (bridge/runs.js), so its output
//      is a terminal tab like any project command's.
//
// What it decided:
//
//   * **The session starts at once; its first message waits for setup.** The
//     request that made the worktree returns as it always has, because an MCP
//     tool call or a phone would time out long before a thirty-minute
//     `npm ci`. The first message sits in the runner's queue, visible and
//     cancellable, held by the pool's `holdFor` — the same gate an
//     orchestrator's move uses — and is released when setup succeeds, fails or
//     times out. So the agent's first `npm test` never races `npm ci`, and a
//     failure blocks nothing: the session gets a system row saying what
//     happened, and starts anyway, as Copilot's setup steps do.
//   * **Approved by text, like direnv.** Project commands never start on their
//     own (bridge/commands.js). Setup does, so it is gated: a command runs
//     unattended only after somebody at this machine approved that exact text,
//     by running it from the worktree panel or ticking it in the new-session
//     dialog. The approval is a hash of `{run, env, timeout}` per main
//     checkout, so a `git pull` that changes the command makes it unapproved
//     again. Nothing remote can approve or start it.
//   * **A separate file, not commands.json.** The Settings editor rewrites that
//     file as `{version, commands}`, which would delete a sibling key, and a
//     `setup` command would also become a button. `worktree.json` also holds
//     `cleanup`, which runs before the worktree is removed.
//   * **The record lives in the worktree's own git admin directory**
//     (`.git/worktrees/<name>/tgxcode-prep.json`), so it survives a restart and
//     goes when the worktree does, with no pruning and no file shared between
//     bridges.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const cfg = require('./config');
const commands = require('./commands');
const jsonfile = require('./jsonfile');
const ports = require('./ports');
const sessionNotes = require('./session-notes');
const { broadcast } = require('./events');
const { copyIncluded } = require('./worktree-include');
const { mainTop } = require('./worktree');

const CONFIG_FILE = 'worktree.json';
const RECORD_FILE = 'tgxcode-prep.json';
const APPROVALS_FILE = () => path.join(cfg.STATE_DIR, 'worktree-approvals.json');
const LIMITS = {
    setup: { def: 300, max: 1800, label: 'Setup', id: '.setup' },
    cleanup: { def: 120, max: 600, label: 'Cleanup', id: '.cleanup' },
};
const TAIL_LINES = 40;
const TAIL_CHARS = 300;
const MAX_LISTED = 200;
// A held runner is idle as far as the pool can tell, and its idle sweep would
// retire it — handing the held message back — after fifteen minutes. Touched
// more often than that while held.
const KEEPALIVE_MS = 60_000;

let runs = null;
let pool = null;
/**
 * @type {Map<string, {path, top, branch, command, runId, startedAt}>} session id ->
 *   the worktree whose setup its first message is waiting for
 */
const held = new Map();
/** @type {Map<string, string>} placeholder id -> the id the runtime minted */
const renamed = new Map();
/** @type {Map<string, object>} worktree path -> the live setup/cleanup state */
const live = new Map();
let keepalive = null;

/**
 * Wire in the run pool and the session pool. Called after orchestration.init,
 * because that replaces `pool.holdFor` and this wraps whatever is there.
 */
function init(deps) {
    ({ runs, pool } = deps);
    if (pool) {
        const prev = pool.holdFor || (() => false);
        pool.holdFor = (id, r) => held.has(id) || prev(id, r);
        // A runtime that names its own sessions re-keys the runner; the hold
        // follows it.
        pool.on('minted', ({ from, to }) => {
            if (!held.has(from)) return;
            held.set(to, held.get(from));
            held.delete(from);
            renamed.set(from, to);
        });
    }
}

// ---------------------------------------------------------------------------
// The declaration
// ---------------------------------------------------------------------------

/** One `setup`/`cleanup` entry, checked. `{entry, problem}`. */
function validEntry(raw, kind) {
    const lim = LIMITS[kind];
    if (raw === undefined || raw === null) return { entry: null, problem: null };
    if (typeof raw !== 'object' || Array.isArray(raw)) return { entry: null, problem: `${kind} must be an object` };
    if (typeof raw.run !== 'string' || !raw.run.trim()) return { entry: null, problem: `${kind}.run must be a non-empty string` };
    if (raw.run.length > commands.MAX_RUN_CHARS) {
        return { entry: null, problem: `${kind}.run is longer than ${commands.MAX_RUN_CHARS} characters` };
    }
    if (raw.run.includes('\0')) return { entry: null, problem: `${kind}.run contains a NUL byte` };
    let timeout = lim.def;
    if (raw.timeout !== undefined) {
        if (!Number.isInteger(raw.timeout) || raw.timeout < 1 || raw.timeout > lim.max) {
            return { entry: null, problem: `${kind}.timeout must be whole seconds, 1–${lim.max}` };
        }
        timeout = raw.timeout;
    }
    const env = {};
    if (raw.env !== undefined) {
        if (!raw.env || typeof raw.env !== 'object' || Array.isArray(raw.env)) {
            return { entry: null, problem: `${kind}.env must be an object` };
        }
        const keys = Object.keys(raw.env);
        if (keys.length > commands.MAX_ENV_KEYS) return { entry: null, problem: `${kind}.env has more than ${commands.MAX_ENV_KEYS} keys` };
        for (const k of keys.sort()) {
            if (!commands.ENV_KEY_RE.test(k)) return { entry: null, problem: `${kind}.env name ${JSON.stringify(k)} is not a shell variable name` };
            if (typeof raw.env[k] !== 'string') return { entry: null, problem: `${kind}.env.${k} must be a string` };
            env[k] = raw.env[k];
        }
    }
    return { entry: { run: raw.run, timeout, env }, problem: null };
}

/**
 * What `.tgxcode/worktree.json` declares for `dir`: the worktree's own copy, or
 * the main checkout's when it has none — a worktree branched before the file
 * existed should still be set up.
 *
 * @returns {{file: string|null, top: string, setup: object|null, cleanup: object|null, problem: string|null}}
 */
function readConfig(dir, top) {
    const own = path.join(dir, cfg.TGX_DIR, CONFIG_FILE);
    const main = path.join(top, cfg.TGX_DIR, CONFIG_FILE);
    let file = own;
    let got = jsonfile.readJson(own, { maxBytes: 64 * 1024 });
    if (!got.data && !got.problem && main !== own) {
        file = main;
        got = jsonfile.readJson(main, { maxBytes: 64 * 1024 });
    }
    const out = { file: null, top, setup: null, cleanup: null, problem: null };
    if (got.problem) return { ...out, file, problem: got.problem.message || String(got.problem) };
    if (!got.data) return out;
    out.file = file;
    if (got.data.version !== 1) return { ...out, problem: `unknown version ${JSON.stringify(got.data.version)} — expected 1` };
    const problems = [];
    for (const kind of ['setup', 'cleanup']) {
        const { entry, problem } = validEntry(got.data[kind], kind);
        if (problem) problems.push(problem);
        out[kind] = entry;
    }
    out.problem = problems.length ? problems.join('; ') : null;
    return out;
}

// ---------------------------------------------------------------------------
// Approval
// ---------------------------------------------------------------------------

const hashOf = (entry) => crypto.createHash('sha256')
    .update(JSON.stringify({ run: entry.run, env: entry.env || {}, timeout: entry.timeout })).digest('hex');

function readApprovals() {
    const got = jsonfile.readJson(APPROVALS_FILE());
    const data = got.data && got.data.version === 1 && got.data.approved && typeof got.data.approved === 'object'
        ? got.data.approved : {};
    return data;
}

// Several texts per project, newest last: a branch that changes the command and
// is approved in its worktree must not un-approve the main checkout's.
const MAX_APPROVED = 20;
const hashesOf = (v) => (Array.isArray(v) ? v : typeof v === 'string' ? [v] : []);

/** `{approved, changed}` for one entry: changed means other texts were approved, not this one. */
function approvalOf(top, kind, entry) {
    if (!entry) return { approved: false, changed: false };
    const had = hashesOf((readApprovals()[top] || {})[kind]);
    const approved = had.includes(hashOf(entry));
    return { approved, changed: !approved && had.length > 0 };
}

/** Record that somebody at this machine approved this exact entry. */
function approve(top, kind, entry) {
    if (!entry) return;
    const all = readApprovals();
    const h = hashOf(entry);
    const list = hashesOf((all[top] || {})[kind]).filter(x => x !== h).concat(h).slice(-MAX_APPROVED);
    all[top] = { ...(all[top] || {}), [kind]: list };
    try {
        jsonfile.writeAtomic(APPROVALS_FILE(), JSON.stringify({ version: 1, approved: all }, null, 2), { mode: 0o600 });
    } catch (err) {
        console.error(`[tgxcode] could not save a worktree approval: ${err.message}`);
    }
}

/** The declaration as the API serves it, with each entry's approval. */
function configPayload(dir, top) {
    const c = readConfig(dir, top);
    const one = (kind) => (c[kind] ? {
        run: c[kind].run, timeout: c[kind].timeout, env: Object.keys(c[kind].env),
        ...approvalOf(top, kind, c[kind]),
    } : null);
    return { file: c.file, setup: one('setup'), cleanup: one('cleanup'), problem: c.problem };
}

// ---------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------

/**
 * The worktree's git admin directory, read from its `.git` file rather than by
 * asking git: the panel asks for every worktree of a project at once.
 */
function adminDir(wtPath) {
    try {
        const text = fs.readFileSync(path.join(wtPath, '.git'), 'utf8');
        const m = /^gitdir:\s*(.+)\s*$/m.exec(text);
        if (!m) return null;
        const dir = path.resolve(wtPath, m[1].trim());
        return fs.statSync(dir).isDirectory() ? dir : null;
    } catch {
        // A directory `.git` is a main checkout, which is never prepared.
        return null;
    }
}

function readRecord(wtPath) {
    const dir = adminDir(wtPath);
    if (!dir) return {};
    const got = jsonfile.readJson(path.join(dir, RECORD_FILE));
    return got.data && typeof got.data === 'object' ? got.data : {};
}

function writeRecord(wtPath, patch) {
    const dir = adminDir(wtPath);
    if (!dir) return;
    const next = { ...readRecord(wtPath), ...patch };
    try {
        jsonfile.writeAtomic(path.join(dir, RECORD_FILE), JSON.stringify(next, null, 2));
    } catch (err) {
        console.error(`[tgxcode] could not record worktree prep for ${wtPath}: ${err.message}`);
    }
}

/**
 * What the panel shows about one worktree: `{ports, include, setup, cleanup}`,
 * each null when there is nothing to say. A step running now is reported from
 * memory, with its run id so a window can open its output.
 */
function prepPayload(wtPath) {
    const rec = readRecord(wtPath);
    const block = ports.blockFor(wtPath);
    const own = block && path.resolve(wtPath) === block.dir ? { base: block.base, count: block.count } : null;
    const now = live.get(path.resolve(wtPath)) || {};
    return {
        ports: own,
        include: rec.include || null,
        setup: now.setup || rec.setup || null,
        cleanup: now.cleanup || rec.cleanup || null,
    };
}

/**
 * Tell every window a worktree's prep moved. Without the steps' output: this
 * channel reaches a paired phone, and what a setup printed is a terminal's
 * output, which is local-only. A desktop window reads it from
 * GET /api/worktrees/prep when it wants it.
 */
function emit(wtPath, top) {
    const prep = prepPayload(wtPath);
    for (const k of ['setup', 'cleanup']) if (prep[k] && prep[k].tail) prep[k] = { ...prep[k], tail: undefined };
    try { broadcast('worktree-prep', { path: wtPath, top: top || null, prep }); }
    catch { /* nobody listening */ }
}

// ---------------------------------------------------------------------------
// Running a step
// ---------------------------------------------------------------------------

/** The last lines a run printed, without the escapes that repainted them. */
function tailOf(logFile) {
    let text = '';
    try {
        const st = fs.statSync(logFile);
        const len = Math.min(st.size, 64 * 1024);
        const buf = Buffer.alloc(len);
        const fd = fs.openSync(logFile, 'r');
        try { fs.readSync(fd, buf, 0, len, st.size - len); } finally { fs.closeSync(fd); }
        text = buf.toString('utf8');
    } catch { return []; }
    return text
        // eslint-disable-next-line no-control-regex
        .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)|\x1b[()][A-Z0-9]/g, '')
        .split('\n')
        .map(l => l.split('\r').filter(Boolean).pop() || '')
        .map(l => l.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trimEnd().slice(0, TAIL_CHARS))
        .filter(Boolean)
        // `script` echoes the shell's own `exit` as the run ends.
        .filter((l, i, all) => !(i === all.length - 1 && l === 'exit'))
        .slice(-TAIL_LINES);
}

/** How a finished step ended: `ok`, `failed`, `timeout` or `stopped`. */
function outcome(run) {
    if (run.timedOut) return 'timeout';
    if (run.asked) return 'stopped';
    return run.exit && run.exit.code === 0 ? 'ok' : 'failed';
}

/**
 * Start `kind` in the worktree. Resolves `{started: true, run, done}` or
 * `{started: false, state, reason, status}`. `approve` records approval first,
 * and is only ever passed for a person at this machine.
 */
async function startStep(wtPath, kind, { top = null, approve: approveIt = false } = {}) {
    const dir = path.resolve(wtPath);
    const root = top || await mainTop(dir);
    const c = readConfig(dir, root);
    const entry = c[kind];
    if (!entry) return { started: false, state: 'none', reason: c.problem || `no ${kind} declared`, status: 404 };
    if (approveIt) approve(root, kind, entry);
    const { approved, changed } = approvalOf(root, kind, entry);
    if (!approved) {
        const rec = { state: 'unapproved', command: entry.run, changed, at: Date.now() };
        writeRecord(dir, { [kind]: rec });
        emit(dir, root);
        return { started: false, state: 'unapproved', reason: changed
            ? `the ${kind} command changed since it was approved` : `the ${kind} command has not been approved here`,
        status: 403 };
    }
    const cur = live.get(dir);
    if (cur && cur[kind] && cur[kind].state === 'running') {
        return { started: false, state: 'running', reason: `${kind} is already running`, status: 409 };
    }
    if (!runs) return { started: false, state: 'skipped', reason: 'no run pool', status: 500 };

    const lim = LIMITS[kind];
    const got = runs.startPrepared({
        id: lim.id,
        label: lim.label,
        run: entry.run,
        cwd: dir,
        workspace: dir,
        env: { ...entry.env, TGXCODE_WORKTREE_SOURCE: root },
    }, { timeoutMs: entry.timeout * 1000 });
    if (got.error) {
        const rec = { state: 'skipped', command: entry.run, reason: got.error, at: Date.now() };
        writeRecord(dir, { [kind]: rec });
        emit(dir, root);
        return { started: false, state: 'skipped', reason: got.error, status: got.status || 409 };
    }

    const run = got.run;
    const state = { state: 'running', command: entry.run, timeout: entry.timeout,
        startedAt: run.startedAt, runId: run.id };
    live.set(dir, { ...(live.get(dir) || {}), [kind]: state });
    emit(dir, root);

    const done = run.done.then((r) => {
        const result = {
            state: outcome(r),
            command: entry.run,
            timeout: entry.timeout,
            exit: r.exit ? r.exit.code : null,
            signal: r.exit ? r.exit.signal || null : null,
            timedOut: r.timedOut,
            startedAt: r.startedAt,
            endedAt: r.exitedAt,
            durationMs: r.exitedAt - r.startedAt,
            runId: r.id,
            tail: tailOf(r.logFile),
        };
        const mine = live.get(dir) || {};
        delete mine[kind];
        if (Object.keys(mine).length) live.set(dir, mine); else live.delete(dir);
        writeRecord(dir, { [kind]: result });
        emit(dir, root);
        if (result.state === 'failed' || result.state === 'timeout') {
            try {
                broadcast('notice', { level: 'warn', kind: `worktree-${kind}`, text:
                    `${lim.label} in ${path.basename(dir)} ${result.state === 'timeout'
                        ? `timed out after ${entry.timeout}s` : `failed (exit ${result.exit})`}` });
            } catch { /* nobody listening */ }
        }
        return result;
    });
    return { started: true, run, done };
}

// ---------------------------------------------------------------------------
// The hold on a session's first message
// ---------------------------------------------------------------------------

function holdSession(sessionId, info) {
    held.set(sessionId, info);
    if (!keepalive) {
        keepalive = setInterval(() => {
            for (const id of held.keys()) {
                const r = pool && pool.get(id);
                if (r) r.lastUsedAt = Date.now();
            }
            if (!held.size) { clearInterval(keepalive); keepalive = null; }
        }, KEEPALIVE_MS);
        keepalive.unref();
    }
}

/** Let a session's first message go, with a note saying why it waited. */
function releaseSession(sessionId, note = null) {
    // Follow a re-key that happened while it was held.
    let id = sessionId;
    while (renamed.has(id)) { const next = renamed.get(id); renamed.delete(id); id = next; }
    held.delete(id);
    if (note) sessionNotes.record(id, note);
    if (pool) pool.release(id);
}

/** The note a session gets about the setup it waited for. */
function setupNote(result, wtPath) {
    const secs = Math.max(1, Math.round((result.durationMs || 0) / 1000));
    const cmd = `\`${result.command}\``;
    const name = path.basename(wtPath);
    let text;
    if (result.state === 'ok') {
        text = `Worktree setup finished in ${secs}s (${cmd} in ${name}). The first message waited for it.`;
    } else if (result.state === 'timeout') {
        text = `Worktree setup timed out after ${result.timeout}s (${cmd} in ${name}) and was stopped. `
            + 'The first message was sent anyway.';
    } else if (result.state === 'stopped') {
        text = `Worktree setup was stopped (${cmd} in ${name}). The first message was sent anyway.`;
    } else {
        text = `Worktree setup failed with exit ${result.exit} after ${secs}s (${cmd} in ${name}). `
            + 'The first message was sent anyway.';
    }
    if (result.state !== 'ok' && result.tail && result.tail.length) {
        text += `\n\n\`\`\`\n${result.tail.slice(-12).join('\n')}\n\`\`\``;
    }
    return {
        id: `worktree-setup:${result.runId}`,
        subtype: 'worktree_setup',
        isError: result.state !== 'ok',
        text,
    };
}

// ---------------------------------------------------------------------------
// The whole step
// ---------------------------------------------------------------------------

/**
 * Prepare a worktree the bridge has just made. Never throws: a worktree that
 * could not be prepared is still a worktree, and the session is started in it.
 *
 * `setup`: true approves and runs the declared command (a person at this
 * machine ticked it), false skips it, undefined runs it only if approved.
 * `sessionId`, when given, is the session about to start here: if setup runs,
 * its first message is held until setup ends. Call before pool.create, and call
 * `abandon(sessionId)` if the session then fails to start.
 *
 * @returns {Promise<{include, ports, setup}>} setup is `{state, …}`; `running`
 *   when it is under way
 */
async function prepare(wtPath, { top = null, setup = undefined, sessionId = null } = {}) {
    const dir = path.resolve(wtPath);
    let root = top;
    try { root = root || await mainTop(dir); } catch { return { include: null, ports: null, setup: null }; }

    let include = null;
    try {
        const r = await copyIncluded(root, dir);
        if (r.declared) {
            include = {
                declared: true, files: r.files, bytes: r.bytes, ms: r.ms, at: Date.now(),
                copied: r.copied.slice(0, MAX_LISTED), skipped: r.skipped.slice(0, MAX_LISTED),
            };
            writeRecord(dir, { include });
        }
    } catch (err) {
        include = { declared: true, error: err.message, copied: [], skipped: [], at: Date.now() };
        writeRecord(dir, { include });
    }

    let block = null;
    try { block = await ports.allocateBlock(dir); } catch { block = null; }

    let state = null;
    const c = readConfig(dir, root);
    if (c.setup) {
        if (setup === false) {
            state = { state: 'skipped', command: c.setup.run, reason: 'skipped when the worktree was made', at: Date.now() };
            writeRecord(dir, { setup: state });
        } else {
            const got = await startStep(dir, 'setup', { top: root, approve: setup === true });
            if (got.started) {
                state = live.get(dir).setup;
                if (sessionId) {
                    holdSession(sessionId, { path: dir, top: root, branch: branchOf(dir),
                        command: state.command, runId: state.runId, startedAt: state.startedAt });
                    got.done.then(result => releaseSession(sessionId, setupNote(result, dir)));
                }
            } else {
                state = readRecord(dir).setup || { state: got.state, reason: got.reason };
                if (sessionId && got.state === 'unapproved') {
                    // Said once, at the top of the conversation, so nobody wonders
                    // why a worktree that declares setup was not set up.
                    sessionNotes.record(sessionId, {
                        id: `worktree-setup:unapproved:${sessionId}`, subtype: 'worktree_setup', isError: false,
                        text: `Worktree setup was not run: \`${c.setup.run}\` ${got.reason.replace(/^the setup command /, '')}. `
                            + 'Run it from the worktree panel to approve it.',
                    });
                }
            }
        }
    }
    emit(dir, root);
    return {
        include,
        ports: block ? { base: block.base, count: block.count } : null,
        setup: state,
    };
}

/** The session the hold was for did not start after all. */
function abandon(sessionId) { held.delete(sessionId); }

/** Re-run setup for a person at this machine: approves it, allocates a block if missing. */
async function rerunSetup(wtPath) {
    const dir = path.resolve(wtPath);
    const root = await mainTop(dir);
    if (!ports.blockFor(dir) || ports.blockFor(dir).dir !== dir) {
        try { await ports.allocateBlock(dir); } catch { /* the run goes ahead without one */ }
    }
    const got = await startStep(dir, 'setup', { top: root, approve: true });
    return { ...got, prep: prepPayload(dir) };
}

/**
 * Run the approved cleanup command before a worktree is removed, and wait for
 * it. Resolves null when none is declared, `{state: 'unapproved'}` when it is not
 * approved (and it is not run), or the finished result.
 */
async function runCleanup(wtPath, { top = null } = {}) {
    const dir = path.resolve(wtPath);
    const root = top || await mainTop(dir);
    if (!readConfig(dir, root).cleanup) return null;
    const got = await startStep(dir, 'cleanup', { top: root });
    if (!got.started) return { state: got.state, reason: got.reason };
    return got.done;
}

/** Is a session's first message being held for setup? */
const isHeld = (sessionId) => held.has(sessionId);

/** The branch a worktree has checked out, from its HEAD file, or null. */
function branchOf(wtPath) {
    const dir = adminDir(wtPath);
    if (!dir) return null;
    try {
        const m = /^ref: refs\/heads\/(.+)$/m.exec(fs.readFileSync(path.join(dir, 'HEAD'), 'utf8'));
        return m ? m[1].trim() : null;
    } catch { return null; }
}

/**
 * What a held session is, before its transcript exists. A session whose first
 * message is waiting for setup has written nothing, so the index has never
 * heard of it — but it was started, its id was handed back, and a window opens
 * it at once. This is enough of a summary for that window to show the session,
 * its queued message and why it is waiting, until the first line is written and
 * the real one takes over. Null for any session that is not held.
 */
function heldSummary(sessionId) {
    const h = held.get(sessionId);
    if (!h) return null;
    return {
        sessionId,
        title: null,
        titleSource: 'none',
        cwd: h.path,
        projectCwd: h.top,
        projectName: path.basename(h.top),
        gitBranch: h.branch,
        worktree: { name: path.basename(h.path), branch: h.branch, path: h.path, originalCwd: h.top },
        pinned: false,
        archived: false,
        userMessages: 0,
        preparing: { path: h.path, command: h.command, runId: h.runId, startedAt: h.startedAt },
    };
}

module.exports = {
    init, prepare, abandon, rerunSetup, runCleanup, prepPayload, configPayload, readConfig,
    approve, approvalOf, isHeld, heldSummary, adminDir, tailOf, setupNote, CONFIG_FILE, RECORD_FILE, LIMITS,
};
