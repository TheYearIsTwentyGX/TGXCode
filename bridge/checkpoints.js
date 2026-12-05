'use strict';

// File checkpoints: what a session's repository looked like before each turn,
// and putting it back.
//
// Edit and branch can take a *conversation* back to an earlier turn; this takes
// the *files* back. Before every turn this bridge starts, and after it ends, the
// working tree is snapshotted into a commit that hangs off a hidden ref,
// `refs/tgxcode/checkpoints/<sessionId>/<id>`. A restore writes one of them back
// over the working tree, after taking one more checkpoint of the tree as it is,
// so that the restore itself is undone with one click.
//
// **Why not Claude Code's own `/rewind` snapshots.** They exist, but not for us,
// and not in a form worth depending on. Measured against 2.1.333 on this machine:
//
//   * Under `claude -p --input-format stream-json`, which is how every session
//     here runs, file checkpointing is off unless CLAUDE_CODE_ENABLE_SDK_FILE_
//     CHECKPOINTING is set. Not one transcript in ~/.claude/projects had a
//     snapshot entry.
//   * With the variable set, a turn writes a `file-history-snapshot` entry per
//     message (`{messageId, snapshot: {trackedFileBackups: {}, timestamp}}`) and
//     a `file-history-delta` per edited file (`{trackingPath, backup:
//     {backupFileName: "<16 hex>@v<n>", version, backupTime, realParentDir}}`),
//     with the file's prior bytes in ~/.claude/file-history/<sessionId>/<name>.
//     The delta entry is new; the format is still moving, and is documented
//     nowhere.
//   * It backs up only what Edit and Write touched. A `sed -i`, a codegen step,
//     an `npm install` rewriting the lockfile, another process, and every Codex
//     session are invisible to it. It is also deleted with cleanupPeriodDays.
//
// So the checkpoint is ours, taken with git, and works the same for any runtime.
//
// **What it never touches.** The user's index, HEAD, any branch, the stash, and
// any file git ignores. Every git call that writes runs with GIT_INDEX_FILE set
// to a file of our own:
//
//   1. copy the real index to a temp file (read only; it gives `add` the stat
//      cache, so only changed files are re-hashed — the cure for a repository
//      where a cold `git add -A` takes minutes);
//   2. `git add -A` into that temp index, `git write-tree` → the tree;
//   3. `git commit-tree <tree> [-p HEAD]` → a commit no branch points at
//      (commit-tree runs no hooks);
//   4. `git update-ref refs/tgxcode/checkpoints/<sessionId>/<id> <commit>`.
//
// A restore reads the checkpoint's tree into another temp index and writes it
// out with `git checkout-index -f`, and unlinks, with lstat and a containment
// check, the files the checkpoint does not have. No `reset`, no `checkout
// <branch>`, no `stash`, no `clean`. Staging is left alone, so afterwards
// `git status` shows the restored content as what it is: unstaged changes.
//
// **Skipping rather than half-doing.** A repository with more than MAX_FILES
// files, or untracked files past MAX_BYTES (or one past MAX_FILE_BYTES), or one
// whose snapshot does not finish in time, gets no checkpoint, and the record
// says why. Leaving the one big file out instead would make a later restore
// *delete* it.
//
// **Where they show.** Refs outside refs/heads and refs/tags are not pushed by
// `git push`, `push --all`, `push --tags` or any default refspec, and are not
// fetched by a clone; `push --mirror` or an explicit `refs/*` refspec would send
// them, and nothing here installs a hook to stop that. `git log --all` and graph
// views do show them, as side commits off the HEAD they were taken on; `git log
// --exclude='refs/tgxcode/*' --all` hides them. While a ref lives, gc keeps its
// objects; once pruned they are unreachable and go at the next gc after
// gc.pruneExpire. Pruning: the last KEEP_TURN_ENTRIES before/after checkpoints
// and KEEP_UNDO undo checkpoints per session; all of a session's when it is
// deleted; all of a worktree's when it is removed. Refs live in the repository's
// common directory, shared by its worktrees, so the last of those matters.
//
// The refs hold the objects. Which turn a checkpoint belongs to is in a manifest
// per session, STATE_DIR/checkpoints/<sessionId>.json.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const cfg = require('./config');

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const limits = () => ({
    // How long a checkpoint taken before a turn may hold that turn back. Past
    // it the turn goes anyway, and the turn says it has no checkpoint.
    beforeMs: num(process.env.TGXCODE_CHECKPOINT_BEFORE_MS, 2500),
    // Every other snapshot: after a turn, before a restore, a preview's probe.
    timeoutMs: num(process.env.TGXCODE_CHECKPOINT_TIMEOUT_MS, 15_000),
    maxFiles: num(process.env.TGXCODE_CHECKPOINT_MAX_FILES, 100_000),
    maxBytes: num(process.env.TGXCODE_CHECKPOINT_MAX_BYTES, 100 * 1024 * 1024),
    maxFileBytes: num(process.env.TGXCODE_CHECKPOINT_MAX_FILE_BYTES, 25 * 1024 * 1024),
});

const KEEP_TURN_ENTRIES = 100;  // before + after: about fifty turns
const KEEP_UNDO = 10;
const PATCH_CAP = 2 * 1024 * 1024;
const REF_ROOT = 'refs/tgxcode/checkpoints';
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const CP_ID_RE = /^[0-9]{1,6}-(before|after|undo)$/;
const IN_PROGRESS_NAME = { MERGE_HEAD: 'merge', CHERRY_PICK_HEAD: 'cherry-pick', REVERT_HEAD: 'revert',
    'rebase-merge': 'rebase', 'rebase-apply': 'rebase' };
const IN_PROGRESS = Object.keys(IN_PROGRESS_NAME);

const dir = () => path.join(cfg.STATE_DIR, 'checkpoints');
const tmpDir = () => path.join(dir(), 'tmp');
const manifestFile = (sessionId) => path.join(dir(), `${sessionId}.json`);

/** An Error with a `code` and an HTTP `status`, which the route passes on. */
function refusal(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

// What this bridge inherited must not steer git somewhere else.
function baseEnv(extra = {}) {
    const env = { ...process.env };
    for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
        'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete env[k];
    return Object.assign(env, {
        GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
        // commit-tree refuses without an identity, and this machine may have none.
        GIT_AUTHOR_NAME: 'TGXCode', GIT_AUTHOR_EMAIL: 'tgxcode@localhost',
        GIT_COMMITTER_NAME: 'TGXCode', GIT_COMMITTER_EMAIL: 'tgxcode@localhost',
    }, extra);
}

/**
 * Run git without a shell. Always resolves: `{ok, out, err, timedOut}`. `input`
 * is written to stdin; `deadline` (epoch ms) bounds it.
 */
function git(args, { cwd, env, deadline, input, maxBuffer = 64 * 1024 * 1024, encoding = 'utf8' } = {}) {
    const timeout = deadline ? Math.max(1, deadline - Date.now()) : limits().timeoutMs;
    return new Promise((resolve) => {
        const child = execFile('git', args, { cwd, env: env || baseEnv(), timeout, maxBuffer, encoding },
            (err, stdout, stderr) => resolve({
                ok: !err,
                out: stdout,
                err: String(stderr || (err && err.message) || ''),
                timedOut: !!(err && (err.killed || err.signal === 'SIGTERM')),
            }));
        if (input != null) child.stdin.end(input);
    });
}

const firstLine = (s) => String(s || '').trim().split('\n')[0] || '';

/**
 * The repository a directory is in: `{top, gitDir, commonDir, index}`, or null
 * when it is not in a working tree.
 */
async function repoOf(cwd, deadline) {
    if (!cwd || !fs.existsSync(cwd)) return null;
    const r = await git(['rev-parse', '--is-inside-work-tree', '--show-toplevel',
        '--absolute-git-dir', '--git-common-dir', '--git-path', 'index'], { cwd, deadline });
    if (!r.ok) return null;
    const [inside, top, gitDir, common, index] = r.out.split('\n');
    if (inside !== 'true' || !top) return null;
    return {
        top, gitDir,
        commonDir: path.resolve(cwd, common),
        index: path.resolve(cwd, index),
    };
}

/** How many entries an index file holds, from its header. 0 for none. */
function indexEntries(file) {
    try {
        const fd = fs.openSync(file, 'r');
        try {
            const b = Buffer.alloc(12);
            if (fs.readSync(fd, b, 0, 12, 0) < 12 || b.toString('latin1', 0, 4) !== 'DIRC') return 0;
            return b.readUInt32BE(8);
        } finally { fs.closeSync(fd); }
    } catch { return 0; }
}

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

const chains = new Map();  // top -> the last snapshot or restore queued there

/** Run `fn` after everything already queued on this repository. */
function serial(top, fn) {
    const prev = chains.get(top) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tail = next.catch(() => {});
    chains.set(top, tail);
    tail.then(() => { if (chains.get(top) === tail) chains.delete(top); });
    return next;
}

function tempIndex() {
    fs.mkdirSync(tmpDir(), { recursive: true });
    return path.join(tmpDir(), `idx-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
}

function removeTemp(file) {
    for (const f of [file, `${file}.lock`]) { try { fs.unlinkSync(f); } catch { /* gone */ } }
}

/**
 * Why this working tree is too big to snapshot, or null. Counts the index's
 * entries from its header and stats the untracked files, stopping at the first
 * limit crossed.
 */
async function sizeProblem(repo, deadline) {
    const lim = limits();
    const tracked = indexEntries(repo.index);
    if (tracked > lim.maxFiles) {
        return { reason: 'too-many-files', detail: `${tracked} tracked files (limit ${lim.maxFiles})` };
    }
    const r = await git(['ls-files', '-o', '--exclude-standard', '-z'], { cwd: repo.top, deadline });
    if (!r.ok) return r.timedOut ? { reason: 'timeout', detail: 'listing untracked files took too long' }
        : { reason: 'git-failed', detail: firstLine(r.err) };
    const files = r.out.split('\0').filter(Boolean);
    if (tracked + files.length > lim.maxFiles) {
        return { reason: 'too-many-files',
            detail: `${tracked + files.length} files (limit ${lim.maxFiles})` };
    }
    let total = 0;
    for (const rel of files) {
        let st;
        try { st = fs.lstatSync(path.join(repo.top, rel)); } catch { continue; }
        if (!st.isFile()) continue;
        if (st.size > lim.maxFileBytes) {
            return { reason: 'too-large', detail: `${rel} is ${mb(st.size)} (limit ${mb(lim.maxFileBytes)} a file)` };
        }
        total += st.size;
        if (total > lim.maxBytes) {
            return { reason: 'too-large', detail: `untracked files pass ${mb(lim.maxBytes)}` };
        }
    }
    return null;
}

const mb = (n) => `${Math.round(n / 1024 / 1024 * 10) / 10} MB`;

/**
 * The working tree as a tree object, written through a temp index. `{tree}` or
 * `{skipped: {reason, detail}}`. Writes objects into the repository and nothing
 * else.
 */
async function treeOf(repo, deadline) {
    const big = await sizeProblem(repo, deadline);
    if (big) return { skipped: big };
    const idx = tempIndex();
    try {
        try {
            fs.copyFileSync(repo.index, idx);
            // With the original's times, not the copy's. Git trusts an entry's
            // stat data only when the entry is older than the index file; a copy
            // made now would vouch for a same-size edit made in the same second
            // as the last commit, and that edit would be left out.
            const st = fs.statSync(repo.index);
            fs.utimesSync(idx, st.atime, st.mtime);
        } catch { removeTemp(idx); /* unborn, or no index yet */ }
        const env = baseEnv({ GIT_INDEX_FILE: idx });
        let r = await git(['add', '-A'], { cwd: repo.top, env, deadline });
        if (!r.ok && !r.timedOut) {
            // A copied index git cannot use as its own (a split index, say):
            // start from HEAD instead, which only costs the stat cache.
            removeTemp(idx);
            const head = await git(['read-tree', 'HEAD'], { cwd: repo.top, env, deadline });
            if (!head.ok) removeTemp(idx);
            r = await git(['add', '-A'], { cwd: repo.top, env, deadline });
        }
        if (!r.ok) {
            return { skipped: r.timedOut ? { reason: 'timeout', detail: 'git add took too long' }
                : { reason: 'git-failed', detail: firstLine(r.err) } };
        }
        const w = await git(['write-tree'], { cwd: repo.top, env, deadline });
        if (!w.ok) {
            return { skipped: w.timedOut ? { reason: 'timeout', detail: 'git write-tree took too long' }
                : { reason: 'git-failed', detail: firstLine(w.err) } };
        }
        return { tree: w.out.trim() };
    } finally {
        removeTemp(idx);
    }
}

async function headCommit(repo, deadline) {
    const r = await git(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], { cwd: repo.top, deadline });
    return r.ok ? r.out.trim() : null;
}

// ---------------------------------------------------------------------------
// The manifest
// ---------------------------------------------------------------------------

function readManifest(sessionId) {
    try {
        const v = JSON.parse(fs.readFileSync(manifestFile(sessionId), 'utf8'));
        return Array.isArray(v.entries) ? v : { seq: 0, entries: [] };
    } catch { return { seq: 0, entries: [] }; }
}

function writeManifest(sessionId, m) {
    fs.mkdirSync(dir(), { recursive: true });
    const file = manifestFile(sessionId);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(m, null, 1));
    fs.renameSync(tmp, file);
}

// Per session, so two snapshots of one session never interleave their writes.
const manifestLocks = new Map();
function withManifest(sessionId, fn) {
    const prev = manifestLocks.get(sessionId) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tail = next.catch(() => {});
    manifestLocks.set(sessionId, tail);
    tail.then(() => { if (manifestLocks.get(sessionId) === tail) manifestLocks.delete(sessionId); });
    return next;
}

function assertId(sessionId) {
    if (typeof sessionId !== 'string' || !ID_RE.test(sessionId)) throw new Error('bad session id');
}

/**
 * Take a checkpoint of the repository `cwd` is in, for `sessionId`.
 *
 * @param {object} o
 * @param {'before'|'after'|'undo'} o.kind
 * @param {string} [o.uuid]   the message the turn was started with (before/after)
 * @param {number} [o.deadline] epoch ms; default now + the snapshot timeout
 * @param {() => boolean} [o.stale] asked just before the ref is written: true
 *   drops the checkpoint (the tree may have moved under it)
 * @returns {Promise<object>} the manifest entry, `skipped` set when none was taken
 */
async function take(sessionId, cwd, { kind, uuid = null, deadline, stale, onTree = null } = {}) {
    assertId(sessionId);
    const at = Date.now();
    deadline = deadline || at + limits().timeoutMs;
    const repo = await repoOf(cwd, deadline);
    if (!repo) {
        return record(sessionId, { kind, uuid, at, top: cwd || null,
            skipped: { reason: 'not-git', detail: 'not inside a git working tree' } });
    }
    return serial(repo.top, async () => {
        if (Date.now() >= deadline) {
            return record(sessionId, { kind, uuid, at, top: repo.top, commonDir: repo.commonDir,
                skipped: { reason: 'timeout', detail: 'waited too long for another snapshot' } });
        }
        const t = await treeOf(repo, deadline);
        // The tree is the snapshot: its objects are written, and nothing the turn
        // does from here can change what it holds. The commit, the ref and the
        // manifest are bookkeeping, and a caller holding a turn back for this
        // (the gate in wire) need not wait for them.
        if (onTree) { try { onTree(); } catch { /* the caller's */ } }
        if (t.skipped) return record(sessionId, { kind, uuid, at, top: repo.top, commonDir: repo.commonDir, skipped: t.skipped });
        return withManifest(sessionId, async () => {
            const m = readManifest(sessionId);
            // The same tree as the last checkpoint of this repository: point at
            // that commit rather than making another one.
            const last = [...m.entries].reverse().find(e => e.commit && e.top === repo.top);
            let commit = last && last.tree === t.tree ? last.commit : null;
            if (!commit) {
                const head = await headCommit(repo, deadline);
                const n = m.seq + 1;
                const msg = `TGXCode checkpoint: ${kind} ${uuid ? `turn ${uuid}` : `#${n}`} of session ${sessionId}`;
                const c = await git(['commit-tree', t.tree, ...(head ? ['-p', head] : []), '-m', msg],
                    { cwd: repo.top, deadline });
                if (!c.ok) {
                    return addEntry(m, sessionId, { kind, uuid, at, top: repo.top, commonDir: repo.commonDir,
                        skipped: c.timedOut ? { reason: 'timeout', detail: 'git commit-tree took too long' }
                            : { reason: 'git-failed', detail: firstLine(c.err) } });
                }
                commit = c.out.trim();
            }
            if (stale && stale()) {
                return addEntry(m, sessionId, { kind, uuid, at, top: repo.top, commonDir: repo.commonDir,
                    skipped: { reason: 'overlapped', detail: 'the next turn started before it finished' } });
            }
            const id = `${m.seq + 1}-${kind}`;
            const ref = `${REF_ROOT}/${sessionId}/${id}`;
            const u = await git(['update-ref', ref, commit], { cwd: repo.top });
            if (!u.ok) {
                return addEntry(m, sessionId, { kind, uuid, at, top: repo.top, commonDir: repo.commonDir,
                    skipped: { reason: 'git-failed', detail: firstLine(u.err) } });
            }
            const entry = addEntry(m, sessionId, { kind, uuid, at, top: repo.top, commonDir: repo.commonDir,
                ref, commit, tree: t.tree });
            await prune(sessionId);
            return entry;
        });
    });
}

/** Add an entry under the manifest lock. */
function record(sessionId, fields) {
    return withManifest(sessionId, () => addEntry(readManifest(sessionId), sessionId, fields));
}

/** Add an entry to a manifest already read under the lock, and write it. */
function addEntry(m, sessionId, fields) {
    m.seq += 1;
    const entry = { id: `${m.seq}-${fields.kind}`, seq: m.seq, codexTurn: null, ref: null,
        commit: null, tree: null, skipped: null, ...fields };
    m.entries.push(entry);
    writeManifest(sessionId, m);
    return entry;
}

/** A Codex turn id, learned once the turn has started, for the checkpoint taken before it. */
function noteCodexTurn(sessionId, uuid, turnId) {
    if (!uuid || !turnId) return Promise.resolve(false);
    try { assertId(sessionId); } catch { return Promise.resolve(false); }
    return withManifest(sessionId, () => {
        const m = readManifest(sessionId);
        let hit = false;
        for (const e of m.entries) if (e.uuid === uuid && !e.codexTurn) { e.codexTurn = turnId; hit = true; }
        if (hit) writeManifest(sessionId, m);
        return hit;
    });
}

// ---------------------------------------------------------------------------
// Pruning
// ---------------------------------------------------------------------------

/** Delete refs, grouped by the repository they live in. Best effort. */
async function deleteRefs(entries) {
    const byRepo = new Map();
    for (const e of entries) {
        if (!e.ref) continue;
        const key = e.commonDir || e.top;
        if (!key) continue;
        if (!byRepo.has(key)) byRepo.set(key, []);
        byRepo.get(key).push(e.ref);
    }
    for (const [repoDir, refs] of byRepo) {
        // --git-dir rather than a cwd: the worktree it was taken in may be gone,
        // and the refs live in the common directory either way.
        const gitDir = fs.existsSync(path.join(repoDir, 'HEAD')) ? repoDir : null;
        const args = gitDir ? ['--git-dir', gitDir] : [];
        const cwd = gitDir ? os.tmpdir() : repoDir;
        if (!fs.existsSync(cwd)) continue;
        // Only ours, whatever the manifest says.
        const lines = [...new Set(refs)].filter(r => r.startsWith(`${REF_ROOT}/`))
            .map(r => `delete ${r}\n`).join('');
        if (lines) await git([...args, 'update-ref', '--stdin'], { cwd, input: lines });
    }
}

/** Keep the newest of each kind; drop the rest and their refs. */
async function prune(sessionId) {
    const m = readManifest(sessionId);
    const turnish = m.entries.filter(e => e.kind !== 'undo');
    const undo = m.entries.filter(e => e.kind === 'undo');
    const drop = new Set([
        ...turnish.slice(0, Math.max(0, turnish.length - KEEP_TURN_ENTRIES)),
        ...undo.slice(0, Math.max(0, undo.length - KEEP_UNDO)),
    ]);
    if (!drop.size) return 0;
    m.entries = m.entries.filter(e => !drop.has(e));
    writeManifest(sessionId, m);
    await deleteRefs([...drop]);
    return drop.size;
}

/** Every checkpoint of a session goes: it was deleted. */
async function forgetSession(sessionId) {
    try { assertId(sessionId); } catch { return 0; }
    return withManifest(sessionId, async () => {
        const m = readManifest(sessionId);
        await deleteRefs(m.entries);
        // Refs the manifest lost track of, in the repositories it knew.
        for (const repoDir of new Set(m.entries.map(e => e.commonDir).filter(Boolean))) {
            if (!fs.existsSync(repoDir)) continue;
            const r = await git(['--git-dir', repoDir, 'for-each-ref', '--format=%(refname)',
                `${REF_ROOT}/${sessionId}/`], { cwd: os.tmpdir() });
            const left = r.ok ? r.out.split('\n').filter(Boolean) : [];
            if (left.length) await deleteRefs(left.map(ref => ({ ref, commonDir: repoDir })));
        }
        try { fs.unlinkSync(manifestFile(sessionId)); } catch { /* none */ }
        return m.entries.length;
    });
}

function manifests() {
    try {
        return fs.readdirSync(dir()).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5))
            .filter(id => ID_RE.test(id));
    } catch { return []; }
}

/** Every checkpoint taken in `top` goes: that worktree was removed. */
async function forgetTop(top) {
    if (!top) return 0;
    const norm = path.resolve(top);
    let n = 0;
    for (const sessionId of manifests()) {
        n += await withManifest(sessionId, async () => {
            const m = readManifest(sessionId);
            const gone = m.entries.filter(e => e.top && path.resolve(e.top) === norm);
            if (!gone.length) return 0;
            m.entries = m.entries.filter(e => !gone.includes(e));
            await deleteRefs(gone);
            if (m.entries.length) writeManifest(sessionId, m);
            else { try { fs.unlinkSync(manifestFile(sessionId)); } catch { /* none */ } }
            return gone.length;
        });
    }
    return n;
}

/** At start-up: drop the checkpoints of sessions `known` no longer has. */
async function sweep(known) {
    let n = 0;
    // A day old at least: a session's first checkpoint is taken before its
    // transcript exists, and so before the index can know it.
    const old = Date.now() - 24 * 3600 * 1000;
    for (const sessionId of manifests()) {
        if (known(sessionId)) continue;
        let st;
        try { st = fs.statSync(manifestFile(sessionId)); } catch { continue; }
        if (st.mtimeMs > old) continue;
        await forgetSession(sessionId);
        n++;
    }
    try { for (const f of fs.readdirSync(tmpDir())) removeTemp(path.join(tmpDir(), f)); } catch { /* none */ }
    return n;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** A session's checkpoints, oldest first, as the manifest has them. */
function list(sessionId) {
    try { assertId(sessionId); } catch { return []; }
    return readManifest(sessionId).entries;
}

function find(sessionId, id) {
    if (typeof id !== 'string' || !CP_ID_RE.test(id)) return null;
    return list(sessionId).find(e => e.id === id) || null;
}

/** Whether the ref still names the commit (pruned or deleted by hand: gone). */
async function alive(entry) {
    if (!entry || !entry.ref || !entry.top || !fs.existsSync(entry.top)) return false;
    const r = await git(['rev-parse', '-q', '--verify', `${entry.ref}^{commit}`], { cwd: entry.top });
    return r.ok && r.out.trim() === entry.commit;
}

/** `:old new oldsha newsha status\0path\0` from diff-tree --raw -z. */
function parseRaw(out) {
    const parts = out.split('\0');
    const files = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
        const head = parts[i];
        if (!head.startsWith(':')) { i -= 1; continue; }
        const [oldMode, newMode, , , status] = head.slice(1).split(' ');
        files.push({ path: parts[i + 1], oldMode, newMode, status: status[0] });
    }
    return files;
}

function parseNumstat(out) {
    const counts = new Map();
    for (const rec of out.split('\0')) {
        const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(rec.replace(/^\n/, ''));
        if (!m) continue;
        const binary = m[1] === '-';
        counts.set(m[3], { additions: binary ? null : +m[1], deletions: binary ? null : +m[2], binary });
    }
    return counts;
}

const CHANGE = { A: 'create', D: 'delete', M: 'modify', T: 'type' };
const GITLINK = '160000';

/** What writing `to` over a tree `from` would do, file by file. */
async function changesBetween(top, from, to, deadline) {
    const raw = await git(['diff-tree', '-r', '-z', '--no-renames', '--raw', from, to], { cwd: top, deadline });
    if (!raw.ok) throw refusal(500, 'git-failed', firstLine(raw.err) || 'git diff-tree failed');
    const ns = await git(['diff-tree', '-r', '-z', '--no-renames', '--numstat', from, to], { cwd: top, deadline });
    const counts = ns.ok ? parseNumstat(ns.out) : new Map();
    return parseRaw(raw.out)
        // A submodule is a commit id, not files; nothing here moves one.
        .filter(f => f.oldMode !== GITLINK && f.newMode !== GITLINK)
        .map(f => ({
            path: f.path, change: CHANGE[f.status] || 'modify',
            ...(counts.get(f.path) || { additions: null, deletions: null, binary: false }),
        }));
}

async function usable(sessionId, id) {
    const entry = find(sessionId, id);
    if (!entry) throw refusal(404, 'not-found', 'no checkpoint with that id in this session');
    if (entry.skipped || !entry.commit) {
        throw refusal(410, 'skipped', `no checkpoint was taken then: ${entry.skipped ? entry.skipped.detail : 'unknown'}`);
    }
    if (!(await alive(entry))) throw refusal(410, 'gone', 'that checkpoint is gone (pruned, or its directory was removed)');
    return entry;
}

/**
 * Files that differ between the tree as this session last left it and the tree
 * now: its latest `after`, or the tree a restore left, whichever is newer.
 */
async function outsideOf(sessionId, top, current, deadline) {
    const m = readManifest(sessionId);
    const after = [...m.entries].reverse().find(e => e.kind === 'after' && e.tree && e.top === top);
    const restored = m.baseline && m.baseline.top === top ? m.baseline : null;
    const since = restored && (!after || restored.at > after.at) ? restored : after;
    if (!since) return new Set();
    const r = await git(['diff-tree', '-r', '-z', '--no-renames', '--name-only', since.tree, current],
        { cwd: top, deadline });
    return new Set(r.ok ? r.out.split('\0').filter(Boolean) : []);
}

/**
 * What restoring checkpoint `id` would change: `{checkpoint, base, files, patch,
 * truncated}`. `base` is the tree the working tree is now; hand it back to
 * restore, which refuses if the files have moved on since.
 */
async function preview(sessionId, id) {
    const entry = await usable(sessionId, id);
    const deadline = Date.now() + limits().timeoutMs;
    const repo = await repoOf(entry.top, deadline);
    if (!repo) throw refusal(410, 'gone', 'the checkpoint’s directory is no longer a git working tree');
    const now = await serial(repo.top, () => treeOf(repo, deadline));
    if (now.skipped) throw refusal(409, 'no-safety', `cannot read the working tree as it is now: ${now.skipped.detail}`);
    const files = await changesBetween(repo.top, now.tree, entry.tree, deadline);
    const outside = await outsideOf(sessionId, repo.top, now.tree, deadline);
    let patch = '';
    let truncated = false;
    if (files.length) {
        const p = await git(['diff-tree', '-p', '--no-renames', '--no-color', now.tree, entry.tree],
            { cwd: repo.top, deadline, maxBuffer: 64 * 1024 * 1024 });
        if (p.ok) {
            truncated = p.out.length > PATCH_CAP;
            patch = truncated ? p.out.slice(0, p.out.lastIndexOf('\ndiff --git ', PATCH_CAP) + 1 || PATCH_CAP) : p.out;
        } else truncated = true;
    }
    return {
        checkpoint: publicEntry(entry),
        base: now.tree,
        files: files.map(f => ({ ...f, outside: outside.has(f.path) })),
        patch, truncated,
    };
}

/** True when `rel` is a plain relative path inside the tree and not under .git. */
function safeRel(rel) {
    if (typeof rel !== 'string' || !rel || rel.includes('\0') || path.isAbsolute(rel)) return false;
    const parts = rel.split('/');
    if (parts.some(p => p === '' || p === '.' || p === '..')) return false;
    return parts[0].toLowerCase() !== '.git';
}

function inside(top, p) {
    const rel = path.relative(top, p);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Unlink a file the checkpoint does not have, never following a link out. */
function unlinkInside(top, rel) {
    const full = path.join(top, rel);
    let realTop;
    let parent;
    try { realTop = fs.realpathSync(top); parent = fs.realpathSync(path.dirname(full)); } catch { return false; }
    if (!inside(realTop, parent)) return false;
    let st;
    try { st = fs.lstatSync(path.join(parent, path.basename(full))); } catch { return true; }
    if (st.isDirectory()) return false;
    fs.unlinkSync(path.join(parent, path.basename(full)));
    // Directories the deletion left empty, up to the top.
    let d = path.dirname(full);
    while (inside(top, d) && path.resolve(d) !== path.resolve(top)) {
        try { fs.rmdirSync(d); } catch { break; }
        d = path.dirname(d);
    }
    return true;
}

/**
 * Write checkpoint `id` back over the working tree.
 *
 * @param {object} o
 * @param {string} o.base  the `base` a preview returned
 * @param {string[]} [o.paths] only these (each must be one the preview listed)
 * @returns {Promise<{restored: number, files: object[], undo: {id: string}, skipped: string[]}>}
 */
async function restore(sessionId, id, { base, paths } = {}) {
    if (typeof base !== 'string' || !/^[0-9a-f]{40,64}$/.test(base)) {
        throw refusal(400, 'bad-request', 'base must be the tree id a preview returned');
    }
    if (paths != null && (!Array.isArray(paths) || !paths.every(p => typeof p === 'string'))) {
        throw refusal(400, 'bad-request', 'paths must be an array of strings');
    }
    const entry = await usable(sessionId, id);
    const repo = await repoOf(entry.top);
    if (!repo) throw refusal(410, 'gone', 'the checkpoint’s directory is no longer a git working tree');
    for (const f of IN_PROGRESS) {
        if (fs.existsSync(path.join(repo.gitDir, f))) {
            throw refusal(409, 'in-progress', `a ${IN_PROGRESS_NAME[f]} is in progress in ${repo.top}; finish or abort it first`);
        }
    }
    // The way back, before anything is written.
    const undo = await take(sessionId, repo.top, { kind: 'undo' });
    if (undo.skipped) {
        throw refusal(409, 'no-safety', `could not checkpoint the files as they are now, so nothing was restored: ${undo.skipped.detail}`);
    }
    return serial(repo.top, async () => {
        if (undo.tree !== base) {
            throw refusal(409, 'stale', 'the files changed since the preview; look again before restoring');
        }
        const all = await changesBetween(repo.top, undo.tree, entry.tree);
        const want = paths ? new Set(paths) : null;
        if (want) {
            const known = new Set(all.map(f => f.path));
            const unknown = paths.find(p => !known.has(p));
            if (unknown) throw refusal(400, 'bad-request', `${unknown} is not among the files this restore changes`);
        }
        const files = all.filter(f => (!want || want.has(f.path)) && safeRel(f.path));
        const skipped = [];
        // Deletions first: a file where the checkpoint has a directory has to
        // go before the directory's files can be written.
        for (const f of files.filter(f => f.change === 'delete')) {
            if (!unlinkInside(repo.top, f.path)) skipped.push(f.path);
        }
        const write = files.filter(f => f.change !== 'delete').map(f => f.path);
        if (write.length) {
            const idx = tempIndex();
            try {
                const env = baseEnv({ GIT_INDEX_FILE: idx });
                const rt = await git(['read-tree', entry.tree], { cwd: repo.top, env });
                if (!rt.ok) throw refusal(500, 'git-failed', firstLine(rt.err));
                // A file being replaced by a link, or a link by a file: checkout-index
                // -f replaces either. A directory in the way stays, and is reported.
                const co = await git(['checkout-index', '-f', '-z', '--stdin'],
                    { cwd: repo.top, env, input: write.join('\0') + '\0' });
                if (!co.ok) {
                    throw refusal(500, 'git-failed', `${firstLine(co.err)} (undo checkpoint ${undo.id} has the files as they were)`);
                }
            } finally { removeTemp(idx); }
        }
        try { require('./git').clearCache(repo.top); } catch { /* not loaded */ }
        // What the restore left is what this session's files are now, so a later
        // preview does not call them changed by something else. A tree only, no
        // ref: if it is collected the flag is simply not drawn.
        const left = await treeOf(repo, Date.now() + limits().timeoutMs);
        if (left.tree) {
            await withManifest(sessionId, () => {
                const m = readManifest(sessionId);
                m.baseline = { top: repo.top, tree: left.tree, at: Date.now() };
                writeManifest(sessionId, m);
            });
        }
        return {
            restored: files.length - skipped.length,
            files: files.filter(f => !skipped.includes(f.path)),
            skipped,
            undo: { id: undo.id },
        };
    });
}

/** What a client is told about a checkpoint: no commit ids, no ref paths. */
function publicEntry(e) {
    return {
        id: e.id, kind: e.kind, turn: e.turn || null, at: e.at, top: e.top || null,
        skipped: e.skipped ? { reason: e.skipped.reason, detail: e.skipped.detail } : null,
    };
}

/**
 * `turn` on each entry: the id of the `user` event it belongs to. Claude's is
 * the uuid the runner wrote the message with. A Codex message has its own id,
 * so it is found by the Codex turn it started (`parent` on the event), and the
 * conversation's first message — whose `parent` is null by design — by being the
 * first.
 *
 * @param {object[]} entries
 * @param {{id: string, parent?: string|null}[]|null} codexTurns
 */
function resolveTurns(entries, codexTurns) {
    const turnOf = new Map();  // uuid -> user event id
    if (!codexTurns) {
        for (const e of entries) if (e.uuid) turnOf.set(e.uuid, e.uuid);
    } else {
        const byParent = new Map();
        for (const t of codexTurns) if (t.parent && !byParent.has(t.parent)) byParent.set(t.parent, t.id);
        const first = codexTurns.find(t => t.parent === null);
        const befores = entries.filter(e => e.kind === 'before' && e.uuid);
        for (const e of befores) {
            if (e.codexTurn && byParent.has(e.codexTurn)) turnOf.set(e.uuid, byParent.get(e.codexTurn));
        }
        // The first message's turn id is nowhere on its event. It is ours only if
        // our first `before` names a turn that no later message is in.
        const b = befores[0];
        if (first && b && b.codexTurn && !turnOf.has(b.uuid)) turnOf.set(b.uuid, first.id);
    }
    return entries.map(e => ({ ...e, turn: (e.uuid && turnOf.get(e.uuid)) || null }));
}

// ---------------------------------------------------------------------------
// When checkpoints are taken
// ---------------------------------------------------------------------------

/**
 * Hook checkpoints into the runner pool, without touching the runner's queue.
 *
 * **Before a turn** rides `pool.prepareFor`: the runner asks it just before it
 * writes the next queued message, while nothing is in flight and once every
 * hold (`pool.holdFor`: a budget, a setup step, a move) has let it go. A `true`
 * leaves the message where it is. The snapshot is taken then, and the turn let
 * go (`pool.release`) as soon as the tree is written — the commit and ref after
 * it are bookkeeping that need not hold anybody up — or when `beforeMs` runs
 * out, in which case the turn goes anyway and its record says it has no
 * checkpoint. The previous turn's `after` is usually the same tree, and then no
 * new commit is made.
 *
 * **Not `holdFor`**, which it rode until the fix for every message flashing
 * through the queue. A held message is a chip with a reason; one waiting on a
 * snapshot was sent, and status() reports it so (Runner#prepareTurn). On
 * `holdFor` every message, an orchestrator's nudge included, sat on the queue
 * as a chip for the length of a snapshot, and a Stop in that moment handed the
 * nudge to the user's composer.
 *
 * **After a turn**, on `turn-complete`, nothing waits. If the next turn is let
 * go while it is still reading the tree, the result is thrown away: it may hold
 * some of that turn's edits.
 *
 * @param {object} pool  a RunnerPool
 * @param {object} o
 * @param {(cwd: string) => boolean} o.enabled  the `checkpoints.enabled` setting
 * @param {(sessionId: string) => void} [o.changed]  a checkpoint was recorded
 */
function wire(pool, { enabled, changed = () => {} }) {
    const pending = new Set();  // uuids being checkpointed now
    const done = new Set();     // uuids whose turn may go
    const gen = new Map();      // sessionId -> turns let go, for `stale`
    const current = new Map();  // sessionId -> uuid of the turn let go last
    const mark = (uuid) => {
        done.add(uuid);
        if (done.size > 5000) done.delete(done.values().next().value);
    };
    const on = (cwd) => { try { return !!enabled(cwd); } catch { return false; } };

    const prev = pool.prepareFor || (() => false);
    pool.prepareFor = (id, r) => {
        if (prev(id, r)) return true;
        const entry = r && r.queue && r.queue[0];
        if (!entry || !entry.uuid || done.has(entry.uuid)) return false;
        if (pending.has(entry.uuid)) return true;
        if (!r.cwd || !ID_RE.test(String(id)) || !on(r.cwd)) { mark(entry.uuid); return false; }
        pending.add(entry.uuid);
        const ms = limits().beforeMs;
        let treeDone;
        const tree = new Promise((resolve) => { treeDone = resolve; });
        const taking = take(id, r.cwd, { kind: 'before', uuid: entry.uuid, deadline: Date.now() + ms,
            onTree: () => treeDone() })
            .then(() => changed(id), (err) => console.warn(`[tgxcode] checkpoint before ${entry.uuid}: ${err.message}`));
        let timer;
        const cap = new Promise((resolve) => { timer = setTimeout(resolve, ms + 250); });
        Promise.race([taking, tree, cap]).then(() => {
            clearTimeout(timer);
            pending.delete(entry.uuid);
            mark(entry.uuid);
            const sid = r.sessionId || id;
            gen.set(sid, (gen.get(sid) || 0) + 1);
            current.set(sid, entry.uuid);
            pool.release(sid);
        });
        return true;
    };

    pool.on('turn-complete', (res) => {
        const id = res && res.sessionId;
        const r = id && pool.get(id);
        if (!r || !r.cwd || !ID_RE.test(String(id)) || !on(r.cwd)) return;
        const started = gen.get(id) || 0;
        take(id, r.cwd, { kind: 'after', uuid: current.get(id) || null,
            stale: () => (gen.get(id) || 0) !== started })
            .then(() => changed(id), (err) => console.warn(`[tgxcode] checkpoint after a turn of ${id}: ${err.message}`));
    });

    pool.on('turn-id', ({ sessionId, uuid, turnId }) => {
        noteCodexTurn(sessionId, uuid, turnId).then((hit) => { if (hit) changed(sessionId); }, () => {});
    });
}

module.exports = {
    wire,
    take, preview, restore, list, find, noteCodexTurn, prune, forgetSession, forgetTop, sweep,
    publicEntry, resolveTurns, limits, repoOf, treeOf, REF_ROOT,
    _safeRel: safeRel,
};
