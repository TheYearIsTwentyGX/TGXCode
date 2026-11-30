'use strict';

// Everything in the bridge that asks git a question about a directory.
//
// It started life inside `bridge/dashboard.js`, which needed "is there
// uncommitted work in this worktree" for a board of every project at once. The
// session changes panel needs the same answer about one directory, plus the
// per-file line counts, and two modules shelling out to git independently would
// mean two `git status` runs over the same worktree a second apart — so the
// primitives moved here and the cache moved with them. A panel and the board
// asking about the same directory now share one answer.
//
// Three rules, all inherited from the dashboard and all still load-bearing:
//
//   * `execFile`, never a shell, always with `cwd` and a timeout. These
//     directories are named by transcripts and may hold anything.
//   * Every failure is an answer, not an error. Half of what this is asked
//     about is somebody else's repository, and "that is not a checkout any
//     more" is a fact the UI wants to draw rather than an exception.
//   * The full file list is what gets cached, and callers cap it on the way
//     out. The board wants ten files per workspace across every project; the
//     panel wants all of one directory's. Capping before the cache would have
//     made those two different queries.

const fs = require('fs');
const { execFile } = require('child_process');

const { cached } = require('./memo');

// Working trees are local and cheap; a board left on screen re-reads them every
// fifteen seconds.
const STATUS_TTL_MS = 15_000;
const GIT_TIMEOUT_MS = 10_000;

const cache = {
    /** @type {Map<string, {value?: any, pending?: Promise<any>, at: number}>} dir -> working state */
    status: new Map(),
    /** @type {Map<string, {value?: any, pending?: Promise<any>, at: number}>} "dir\0path" -> ignore answer */
    ignored: new Map(),
};

// Whether a path is ignored changes when somebody edits an ignore file, which
// is not something that happens while a settings page is open. A minute is long
// enough to make the answer free on a page that redraws per keystroke, and
// short enough that adding the missing line shows up without a restart.
const IGNORE_TTL_MS = 60_000;

// ---------------------------------------------------------------------------
// Plumbing
// ---------------------------------------------------------------------------

/**
 * Run a command and always resolve. A dashboard is a report on other people's
 * repositories: half of what it asks for is allowed to fail, and a directory
 * that has stopped being a checkout is an answer rather than an error.
 *
 * `env` is undefined for every caller here, which leaves execFile inheriting
 * ours. bridge/restart.js is the one that passes it, to shut off git's terminal
 * prompt — see the comment there for why that matters.
 *
 * `maxBuffer` is an option rather than the constant it used to be because of
 * `diffText`. Everything else here reads a status or a count and 8MB is more
 * than any of them will ever produce; a diff of a generated file goes past it,
 * and when it does execFile errors with the output it had *silently truncated*
 * in `stdout`. A caller that took that would render a partial diff as a whole
 * one. `err.code` is a string for that failure rather than an exit status, which
 * is how `diffText` tells it apart.
 */
function run(cmd, args, { cwd, timeout = GIT_TIMEOUT_MS, env, maxBuffer = 8 * 1024 * 1024 } = {}) {
    return new Promise((resolve) => {
        execFile(cmd, args, { cwd, timeout, env, maxBuffer },
            (err, stdout, stderr) => resolve({
                ok: !err,
                stdout: String(stdout || ''),
                stderr: String(stderr || (err && err.message) || ''),
                code: err ? (err.code ?? 1) : 0,
            }));
    });
}

const firstLine = (s) => String(s || '').trim().split('\n')[0] || '';

/** Two paths naming the same directory, through symlinks. */
function samePath(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; }
}

/** Everything past the first `n` space-separated fields, spaces in it intact. */
function afterFields(line, n) {
    let at = 0;
    for (let i = 0; i < n; i++) {
        at = line.indexOf(' ', at);
        if (at === -1) return '';
        at++;
    }
    return line.slice(at);
}

// ---------------------------------------------------------------------------
// Working trees
// ---------------------------------------------------------------------------

/**
 * What `git status` says about one directory.
 *
 * The directory has to be a checkout root of its own, and that test is the whole
 * reason this asks git twice. A worktree that was removed leaves its directory
 * behind whenever anything untracked was in it — `node_modules`, a build cache —
 * and because those directories sit *inside* the project (`.claude/worktrees/…`)
 * git happily answers about the parent repository instead. Taking that answer
 * would report the main checkout's modified files against every dead worktree
 * on disk.
 */
async function workingState(dir) {
    const top = await run('git', ['-C', dir, 'rev-parse', '--show-toplevel']);
    if (!top.ok) return { ok: false, reason: 'not-a-repo', error: firstLine(top.stderr) };

    const root = top.stdout.trim();
    if (!samePath(root, dir)) return { ok: false, reason: 'left-behind', root };

    const st = await run('git', [
        // Paths relative to the repository root rather than to the cwd, so a
        // sample line reads the same wherever the directory happens to be.
        '-c', 'status.relativePaths=false',
        '-C', dir, 'status', '--porcelain=v2', '--branch', '--untracked-files=normal',
    ]);
    if (!st.ok) return { ok: false, reason: 'status-failed', error: firstLine(st.stderr) };
    return { ...parseStatus(st.stdout), root };
}

/**
 * `git status --porcelain=v2` as counts and a file list.
 *
 * `entries` is every file, uncapped — `statusOf` is what decides how many of
 * them a caller sees. `files` stays a count, because that is what it has always
 * been in this payload and the dashboard's UI reads it as one.
 */
function parseStatus(text) {
    const out = {
        ok: true, branch: null, upstream: null, ahead: 0, behind: 0,
        staged: 0, unstaged: 0, untracked: 0, conflicts: 0, files: 0,
        entries: [], detached: false,
    };

    for (const line of text.split('\n')) {
        if (!line) continue;

        if (line.startsWith('# ')) {
            const sp = line.indexOf(' ', 2);
            const key = sp === -1 ? line.slice(2) : line.slice(2, sp);
            const value = sp === -1 ? '' : line.slice(sp + 1);
            if (key === 'branch.head') {
                if (value === '(detached)') out.detached = true;
                else out.branch = value;
            } else if (key === 'branch.upstream') {
                out.upstream = value;
            } else if (key === 'branch.ab') {
                const m = /^\+(\d+) -(\d+)$/.exec(value);
                if (m) { out.ahead = Number(m[1]); out.behind = Number(m[2]); }
            }
            continue;
        }

        const kind = line[0];
        let entry = null;

        if (kind === '1' || kind === '2') {
            // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
            // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\t<orig>
            const skip = kind === '1' ? 8 : 9;
            const xy = line.split(' ', 2)[1] || '..';
            const rest = afterFields(line, skip);
            if (xy[0] !== '.') out.staged++;
            if (xy[1] !== '.') out.unstaged++;
            entry = { path: rest.split('\t')[0], status: xy };
        } else if (kind === 'u') {
            // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
            out.conflicts++;
            entry = { path: afterFields(line, 10), status: 'UU' };
        } else if (kind === '?') {
            out.untracked++;
            entry = { path: line.slice(2), status: '??' };
        }

        if (!entry) continue;
        out.files++;
        out.entries.push(entry);
    }

    out.dirty = out.files > 0;
    return out;
}

/**
 * How many lines each changed file gained and lost, against HEAD.
 *
 * Renames are deliberately switched off. `--numstat` would otherwise print
 * `a/{b => c}/d` for one, and this map exists to be looked up by the paths
 * `git status` reports — a form neither side would agree on is worse than a
 * rename showing up as an add and a delete.
 *
 * Untracked files are not in `git diff` at all and so get no counts. That is an
 * answer rather than a gap: the UI already calls them new.
 *
 * @returns {Promise<Map<string, {added:number, deleted:number, binary:boolean}>>}
 */
async function numstat(dir) {
    const out = new Map();
    // A repository with no commit yet has no HEAD to diff against; everything in
    // it is staged or nothing, so ask about the index instead of failing.
    const hasHead = (await run('git', ['-C', dir, 'rev-parse', '--verify', '-q', 'HEAD'])).ok;
    const r = await run('git', [
        '-C', dir, 'diff', '--numstat', '--no-renames',
        ...(hasHead ? ['HEAD'] : ['--cached']),
    ]);
    if (!r.ok) return out;

    for (const line of r.stdout.split('\n')) {
        if (!line) continue;
        const [added, deleted, ...rest] = line.split('\t');
        const file = rest.join('\t');
        if (!file) continue;
        // `-` in both columns is git's way of saying binary.
        const binary = added === '-' || deleted === '-';
        out.set(file, {
            added: binary ? 0 : Number(added) || 0,
            deleted: binary ? 0 : Number(deleted) || 0,
            binary,
        });
    }
    return out;
}

/**
 * What a checkout changed since `base`: committed and uncommitted together,
 * the way an attempt at a prompt is compared with its siblings (bridge/attempts.js).
 *
 * `git diff --numstat <base>` compares the working tree with the commit every
 * attempt branched from, so a commit the agent made and an edit it left
 * uncommitted both count, once. Untracked files are not in a diff; they are
 * counted beside it, as `untracked`, and their lines are not. `commits` is how
 * many commits the checkout has made on top of `base`.
 *
 * @returns {Promise<{ok: true, files, added, deleted, untracked, commits, dirty, uncommitted}
 *   | {ok: false, reason, error?}>}
 */
async function diffstatSince(dir, base) {
    if (!base || /^-|\s/.test(base)) return { ok: false, reason: 'no-base' };
    // Read fresh, not through statusOf's cache: the diff beside it is never
    // cached, and a status a few seconds older than it disagrees with it about
    // the file an attempt has just written. The caller is debounced.
    const st = await workingState(dir);
    if (!st || !st.ok) return { ok: false, reason: (st && st.reason) || 'status-failed', error: st && st.error };
    const d = await run('git', ['-C', dir, 'diff', '--numstat', '--no-renames', base]);
    if (!d.ok) return { ok: false, reason: 'diff-failed', error: firstLine(d.stderr) };
    let files = 0, added = 0, deleted = 0;
    for (const line of d.stdout.split('\n')) {
        if (!line) continue;
        const [a, del] = line.split('\t');
        files++;
        if (a !== '-') added += Number(a) || 0;
        if (del !== '-') deleted += Number(del) || 0;
    }
    const c = await run('git', ['-C', dir, 'rev-list', '--count', `${base}..HEAD`]);
    return {
        ok: true, files: files + st.untracked, added, deleted, untracked: st.untracked,
        commits: c.ok ? Number(c.stdout.trim()) || 0 : 0,
        dirty: !!st.dirty, uncommitted: st.files,
    };
}

// ---------------------------------------------------------------------------
// One file's diff
// ---------------------------------------------------------------------------

// A diff is the one thing here that can be arbitrarily large, so it gets its own
// two numbers. The read cap is what execFile is allowed to buffer; the send cap
// is what a client is allowed to receive. They are different because a diff that
// is too big to *send* is still worth truncating honestly, and a diff too big to
// *read* is a failure we have to name.
const DIFF_READ_MAX = 24 * 1024 * 1024;
const DIFF_BYTE_CAP = 2 * 1024 * 1024;
const DIFF_TIMEOUT_MS = 20_000;

// Config a user's ~/.gitconfig can set that would change the *shape* of the
// output, not just its content — every one of these has been seen in the wild
// and each breaks a unified-diff parser in its own way. `diff.noprefix` and
// `mnemonicPrefix` rename or drop the `a/`…`b/` prefixes, so a parser keeps the
// first path segment as part of the filename. `diff.external` replaces the diff
// with some other program's output entirely. `core.quotePath` renders a
// non-ASCII filename as `\303\251` escapes. Forced here rather than trusted,
// because the person whose config it is never asked for this diff.
const DIFF_CONFIG = [
    '-c', 'core.quotePath=false',
    '-c', 'diff.noprefix=false',
    '-c', 'diff.mnemonicPrefix=false',
    '-c', 'diff.external=',
];

/**
 * The unified diff of one file, as text a client can render.
 *
 * `mode` picks which of the three questions "what changed" can mean:
 *   worktree — everything uncommitted, staged and not, against HEAD. The default,
 *              and what the row beside it in the changes drawer is counting.
 *   staged   — the index against HEAD.
 *   unstaged — the working tree against the index.
 *
 * An untracked file is not in `git diff` at any of those, so it is asked about
 * with `--no-index` against /dev/null, which renders the whole file as additions.
 *
 * @param {string} dir repository root
 * @param {string} rel path relative to it
 * @param {{mode?: string, context?: number, untracked?: boolean}} opts
 * @returns {Promise<{ok: boolean, diff?: string, bytes?: number, truncated?: number,
 *                    reason?: string, error?: string}>}
 */
async function diffText(dir, rel, { mode = 'worktree', context = 3, untracked = false } = {}) {
    // `Number(context)` and not `context || 3`: a caller asking for zero context
    // means it, and 0 is falsy. Anything that is not a number at all — an absent
    // query parameter arrives as `Number(null)`, which is 0, so the caller has to
    // pass undefined rather than the parsed value — falls back to git's own 3.
    const lines = Number.isFinite(context) ? Math.max(0, Math.min(25, Math.trunc(context))) : 3;
    const shared = [
        '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames',
        `--unified=${lines}`,
    ];

    let args;
    if (untracked) {
        // `--no-index` works outside the index entirely, so it takes paths rather
        // than a pathspec and wants them in that order: the empty side first, so
        // the file reads as added rather than deleted.
        args = ['-C', dir, ...DIFF_CONFIG, '--no-pager', 'diff', '--no-index', ...shared,
            '--', '/dev/null', rel];
    } else if (mode === 'unstaged') {
        args = ['-C', dir, ...DIFF_CONFIG, '--no-pager', 'diff', ...shared, '--', rel];
    } else if (mode === 'staged') {
        args = ['-C', dir, ...DIFF_CONFIG, '--no-pager', 'diff', '--cached', ...shared, '--', rel];
    } else {
        // A repository with no commit yet has no HEAD to diff against — the same
        // fallback `numstat` takes, and for the same reason.
        const hasHead = (await run('git', ['-C', dir, 'rev-parse', '--verify', '-q', 'HEAD'])).ok;
        args = ['-C', dir, ...DIFF_CONFIG, '--no-pager', 'diff',
            ...(hasHead ? ['HEAD'] : ['--cached']), ...shared, '--', rel];
    }

    const r = await run('git', args, { timeout: DIFF_TIMEOUT_MS, maxBuffer: DIFF_READ_MAX });

    // `git diff --no-index` exits 1 whenever the two files differ, which for an
    // untracked file is *every successful run*. `run` reports that as `ok: false`
    // because it reports any non-zero exit that way, so the exit code has to be
    // read here rather than the flag. Getting this wrong makes every new file
    // look like it has no diff, which is the quietest possible failure.
    const wentWrong = !r.ok && !(r.code === 1 && r.stdout);
    if (wentWrong) {
        if (r.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            return { ok: false, reason: 'diff-failed',
                error: 'that diff is larger than the bridge will read' };
        }
        return { ok: false, reason: 'diff-failed', error: firstLine(r.stderr) };
    }

    const full = Buffer.from(r.stdout, 'utf8');
    const bytes = full.length;
    if (bytes <= DIFF_BYTE_CAP) {
        return { ok: true, diff: r.stdout, bytes, truncated: 0 };
    }

    // Cut in the Buffer rather than the string. The cap is a promise about the
    // bytes a client receives, and `String.prototype.slice` counts UTF-16 code
    // units — so slicing the string would let a diff full of CJK or emoji come
    // back at up to three times the cap.
    let cut = full.subarray(0, DIFF_BYTE_CAP);

    // Back up to a line boundary: half a line reaching a unified-diff parser is
    // worse than a diff that admits it stops early. It also lands the cut on a
    // UTF-8 boundary for free, because every byte of a multi-byte sequence is
    // >= 0x80 and so 0x0A can never be inside one.
    const nl = cut.lastIndexOf(0x0A);
    if (nl >= 0) {
        cut = cut.subarray(0, nl + 1);
    } else {
        // One line longer than the whole cap — a minified bundle. There is no
        // boundary to find, so walk off any trailing continuation bytes by hand
        // rather than handing back a split codepoint as U+FFFD.
        let end = cut.length;
        while (end > 0 && (cut[end - 1] & 0xc0) === 0x80) end--;
        if (end > 0 && (cut[end - 1] & 0x80) !== 0) end--;   // and its lead byte
        cut = cut.subarray(0, end);
    }

    return { ok: true, diff: cut.toString('utf8'), bytes: cut.length,
        truncated: bytes - cut.length };
}

/**
 * The cached working state of a directory, with its file list capped.
 *
 * The cap is per call rather than per cache entry, so that the board's ten files
 * and the panel's several hundred come out of one `git status`.
 *
 * @param {string} dir
 * @param {{limit?: number}} opts `limit` omitted means every file.
 */
async function statusOf(dir, { limit } = {}) {
    const state = await cached(cache.status, dir, STATUS_TTL_MS, () => workingState(dir));
    if (!state || !state.ok) return state;

    const { entries, ...rest } = state;
    const shown = limit == null ? entries : entries.slice(0, limit);
    return { ...rest, sample: shown, truncated: Math.max(0, entries.length - shown.length) };
}

// ---------------------------------------------------------------------------
// Commit ranges
// ---------------------------------------------------------------------------

// How many subjects a caller gets. A scheduled review puts these in a prompt, so
// the cap is about what is useful to read rather than about memory: past a few
// dozen commits the list stops being a summary and the range itself is the
// better description.
const SUBJECT_CAP = 50;

/**
 * What has landed on `ref` since `sinceSha` — the question a schedule asks.
 *
 * Not cached, unlike everything above it. The two callers are a schedule about
 * to decide whether to spawn a session and a person pressing Run now, and both
 * want the answer as it is at that instant: a cached "nothing new" would mean a
 * 2 AM run silently skipping commits that arrived while the entry was warm.
 *
 * **A failed fetch is not a failed call.** Offline at 2 AM, the remote-tracking
 * ref is simply stale, so the range comes back empty and the caller skips — the
 * right outcome, and one that fixes itself on the next run. Treating it as an
 * error instead would take the marker with it and turn one missed night into a
 * re-review of everything. The failure is reported in `fetchError` for the log
 * without changing the verdict.
 *
 * `count` is `null`, not `0`, when there is no usable marker. The two mean
 * opposite things to a caller — "nothing to review" versus "I have no idea what
 * you have already seen" — and a schedule's first run is the second one.
 *
 * @param {string} dir a checkout
 * @param {string} ref anything `rev-parse` accepts: `origin/main`, a branch, a tag
 * @param {string|null} sinceSha the commit last reviewed
 * @param {{fetch?: boolean}} [opts] fetch the ref's remote first
 * @returns {Promise<{ok: boolean, head?: string, count?: number|null,
 *   subjects?: string[], truncated?: number, staleMarker?: boolean,
 *   fetchError?: string|null, error?: string, reason?: string}>}
 */
async function commitRange(dir, ref, sinceSha, { fetch = false } = {}) {
    const inside = await run('git', ['-C', dir, 'rev-parse', '--git-dir']);
    if (!inside.ok) {
        return { ok: false, reason: 'not-a-repo', error: firstLine(inside.stderr) };
    }

    let fetchError = null;
    if (fetch) {
        // Only ever the one remote the ref names, and only when it really is a
        // remote. `git fetch --all` on a repository with a dozen worktrees is
        // slow enough to matter on a timer, and a local branch needs no fetch at
        // all — asking for one would just be a network round trip that cannot
        // change the answer.
        const remote = String(ref || '').split('/')[0];
        if (remote) {
            const remotes = await run('git', ['-C', dir, 'remote']);
            const known = remotes.stdout.split('\n').map(s => s.trim()).filter(Boolean);
            if (known.includes(remote)) {
                // Tags are deliberately left alone: --tags on a busy repository
                // fetches far more than the one ref anybody asked about.
                const got = await run(
                    'git', ['-C', dir, 'fetch', '--quiet', '--no-tags', remote],
                    { timeout: 60_000 });
                if (!got.ok) fetchError = firstLine(got.stderr);
            }
        }
    }

    // `^{commit}` rather than the bare ref, so a tag resolves to what it points
    // at instead of to the tag object — a range against a tag object is an error
    // several steps later, where it reads as a git bug rather than as this.
    const head = await run('git', ['-C', dir, 'rev-parse', '--verify', `${ref}^{commit}`]);
    if (!head.ok) {
        return {
            ok: false, reason: 'no-such-ref', fetchError,
            error: `cannot resolve ${ref} in ${dir}`,
        };
    }
    const headSha = head.stdout.trim();

    // A marker can stop existing: a force-push, a rebase, or a gc after the
    // branch it was on went away. Reported rather than repaired, because the two
    // sensible responses differ — a schedule wants to start again from here, and
    // a person pressing Run now wants to be told why the range looks wrong.
    let staleMarker = false;
    if (sinceSha) {
        const has = await run(
            'git', ['-C', dir, 'rev-parse', '--verify', `${sinceSha}^{commit}`]);
        if (!has.ok) staleMarker = true;
    }

    if (!sinceSha || staleMarker) {
        return {
            ok: true, head: headSha, count: null, subjects: [], truncated: 0,
            staleMarker, fetchError,
        };
    }

    const range = `${sinceSha}..${headSha}`;
    const log = await run('git', ['-C', dir, 'log', '--no-merges', '--format=%h %s', range]);
    if (!log.ok) {
        return {
            ok: false, reason: 'bad-range', fetchError,
            error: firstLine(log.stderr) || `cannot read ${range}`,
        };
    }
    const lines = log.stdout.split('\n').map(s => s.trim()).filter(Boolean);
    return {
        ok: true,
        head: headSha,
        count: lines.length,
        subjects: lines.slice(0, SUBJECT_CAP),
        truncated: Math.max(0, lines.length - SUBJECT_CAP),
        staleMarker: false,
        fetchError,
    };
}

/**
 * Is this path ignored, and by which rule?
 *
 * `check-ignore` is the only honest way to ask. Reading the repository's own
 * ignore file is not: on this machine `.claude/settings.local.json` is ignored
 * by `~/.config/git/ignore`, a global excludes file no amount of looking inside
 * the repository would reveal — so a check that grepped the checked-in file
 * would report "not ignored" about a file that is, and the sentence built on
 * that answer would be wrong in the reassuring direction.
 *
 * `source` is what makes the answer useful rather than merely true: a file
 * ignored by a *global* rule is a file a colleague who clones the repository
 * has no protection for at all.
 *
 * **A directory that is not a checkout answers `false`, not `true`.** This is a
 * claim about whether something stays private, so the safe direction to guess
 * in is the one that warns.
 *
 * @param {string} cwd a directory inside the repository
 * @param {string} relPath repository-relative, forward slashes
 * @returns {Promise<{ignored: boolean, source: string|null}>} `source` is
 *   `<file>:<line>` naming the rule that matched, or null
 */
function ignored(cwd, relPath) {
    return cached(cache.ignored, `${cwd}\0${relPath}`, IGNORE_TTL_MS, async () => {
        // `-v` names the rule. `--no-index` so a file somebody has already
        // committed by accident still reports the pattern that was meant to
        // keep it out, which is the honest answer to "is this meant to be
        // private?". `--` because a path may begin with a dash.
        const r = await run('git', ['check-ignore', '-v', '--no-index', '--', relPath], { cwd });
        // 0 means ignored, 1 means not, anything else means it could not answer
        // — not a checkout, no binary on PATH, a timeout.
        if (r.code !== 0) return { ignored: false, source: null };
        // `<file>:<line>:<pattern>\t<path>`, and both a file name and a path may
        // contain a colon, so take two fields from the left rather than
        // splitting the whole line.
        const m = /^(.*?):(\d+):/.exec(firstLine(r.stdout));
        return { ignored: true, source: m ? `${m[1]}:${m[2]}` : null };
    });
}

/**
 * Forget cached working trees — what a Refresh button means.
 *
 * With a directory, only that one. The panel's Refresh is about the checkout in
 * front of you and has no business emptying the board's answers for forty other
 * worktrees; the board's Refresh is about all of them and passes nothing.
 */
function clearCache(dir) {
    if (dir) {
        cache.status.delete(dir);
        for (const key of cache.ignored.keys()) {
            if (key.startsWith(`${dir}\0`)) cache.ignored.delete(key);
        }
    } else {
        cache.status.clear();
        cache.ignored.clear();
    }
}

module.exports = {
    run, firstLine, samePath, afterFields,
    parseStatus, workingState, numstat, statusOf, diffstatSince, diffText, commitRange, ignored, clearCache,
    DIFF_BYTE_CAP,
};
