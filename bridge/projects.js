'use strict';

// A new project, made because an agent was asked to: a folder, git, optionally a
// GitHub repository, a few seed files, and a session started in it. The
// create_project tool (bridge/mcp.js) asks; the user approves a card listing every
// effect; only then is anything made. bridge/routes/projects.js is the wire.
//
// Decided here, and worth knowing before changing any of it:
//
//   * **Nothing is made before the card is answered.** Everything that can be
//     refused is refused when the ask arrives — the path, the seed files, the repo
//     name, the mode — so the agent gets a sentence it can fix and the user never
//     sees a card that would fail. The path is checked again right before mkdir,
//     because the card may have been up for minutes and a folder may have appeared.
//   * **The path is one string, checked as one.** An agent says
//     `~/Projects/Teach/photosynthesis`, so this is `mkdir -p` and not the
//     `{parent, name}` pair /api/fs/mkdir takes. To keep that safe: `~` is the only
//     expansion, a `.` or `..` segment is refused rather than normalised away, every
//     folder to be made passes clone's `folderProblem`, and the deepest folder that
//     already exists is realpath'd and must still be inside the allowed roots — a
//     symlink on the way in cannot lead out of them.
//   * **New, or an empty folder, and not inside another repository** unless the
//     caller said `allowNested` (and the card then says so). The same three rules
//     as Clone from GitHub, for the same reasons (bridge/github-clone.js).
//   * **GitHub is bridge/github.js's `publish`, unchanged.** It already does
//     `git init -b`, the first commit, `gh repo create --source --remote origin
//     --push` and reports each step; a second copy here would drift.
//   * **A failure after mkdir leaves what was made, and says so.** Nothing here
//     deletes a folder or a repository: a half-made project is the user's to
//     look at, and a GitHub repository that exists cannot be un-created by a
//     bridge that may be wrong about why the push failed.
//   * **The card is a consent guard, not a sandbox.** An agent with Bash can
//     already `mkdir` and `gh repo create`. What this guarantees is that *this
//     tool* never makes anything, and never makes anything public, without the
//     user having seen exactly what.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const cfg = require('./config');
const git = require('./git');
const github = require('./github');
const { folderProblem } = require('./github-clone');
const { MODE_RANK } = require('./handoff-mode');
const runtimes = require('./runtimes');

const { Refusal } = github;

const MAX_FILES = 20;
const MAX_FILE_BYTES = 16 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024;
const MAX_PROMPT = 20_000;
const MAX_DESCRIPTION = 350;
const MAX_MODEL = 100;
const VISIBILITIES = ['private', 'public'];
const BRANCH_RE = /^[A-Za-z0-9._][A-Za-z0-9._/-]{0,99}$/;
const COMMIT_MESSAGE = 'Initial commit';
const QUIET_ENV = github.QUIET_ENV;

// ---------------------------------------------------------------------------
// The path
// ---------------------------------------------------------------------------

function lstatOrNull(p) {
    try { return fs.lstatSync(p); } catch (err) {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
        throw err;
    }
}

function isEmptyDir(p) {
    try { return fs.readdirSync(p).length === 0; } catch { return false; }
}

/** The root of the working tree `dir` is inside, or null. `dir` must exist. */
async function enclosingRepo(dir) {
    const top = await git.run('git', ['-C', dir, 'rev-parse', '--show-toplevel']);
    return top.ok ? top.stdout.trim() : null;
}

/**
 * Check where a project would go, touching nothing.
 *
 * Resolves with `{path, problem, status, creates, existing, nested}`: `problem`
 * is the sentence to show (null when it may go ahead) and `status` the HTTP
 * status for it; `creates` the folders mkdir would make, outermost first;
 * `existing` is `'none'` or `'empty'`; `nested` the repository the target would
 * be inside, set even when `allowNested` lets it through.
 */
async function checkTarget(raw, { allowNested = false } = {}) {
    const out = { path: null, problem: null, status: 400, creates: [], existing: 'none', nested: null };
    const given = typeof raw === 'string' ? raw.trim() : '';
    if (!given) return { ...out, problem: 'path is required' };
    if (given.includes('\0')) return { ...out, problem: 'a path cannot contain a NUL' };
    // Refused rather than normalised: `~/Projects/../../etc` is a caller that
    // meant something other than what path.resolve would make of it.
    if (given.split(/[\\/]+/).some(s => s === '.' || s === '..')) {
        return { ...out, problem: 'a path cannot contain "." or ".." segments — give the full path' };
    }
    const expanded = cfg.expandHome(given);
    if (!path.isAbsolute(expanded)) {
        return { ...out, problem: 'path must be absolute, or start with ~/' };
    }
    const target = path.resolve(expanded);
    out.path = target;
    if (!cfg.withinRoots(target)) {
        return { ...out, status: 403, problem: `${target} is outside the allowed roots (${cfg.ALLOWED_ROOTS.join(', ')})` };
    }
    if (cfg.ALLOWED_ROOTS.includes(target)) {
        return { ...out, status: 409, problem: `${target} is an allowed root itself — name a folder inside it` };
    }

    // The deepest part of the path that exists, and the folders below it to make.
    let head = target;
    const creates = [];
    let st = lstatOrNull(head);
    while (!st) {
        creates.unshift(head);
        const up = path.dirname(head);
        if (up === head) return { ...out, problem: 'nothing on that path exists' };
        head = up;
        st = lstatOrNull(head);
    }
    out.creates = creates;
    for (const dir of creates) {
        const bad = folderProblem(path.basename(dir));
        if (bad) return { ...out, problem: `"${path.basename(dir)}": ${bad}` };
    }

    if (head === target) {
        if (st.isSymbolicLink()) return { ...out, status: 409, problem: `${target} already exists and is a link` };
        if (!st.isDirectory()) return { ...out, status: 409, problem: `${target} already exists and is not a folder` };
        if (!isEmptyDir(target)) return { ...out, status: 409, problem: `${target} already exists and is not empty` };
        out.existing = 'empty';
    } else {
        // A symlinked ancestor is ordinary (a symlinked home); one that is a file,
        // or that leads out of the roots, is not.
        let ok = false;
        try { ok = fs.statSync(head).isDirectory(); } catch { /* reported below */ }
        if (!ok) return { ...out, status: 409, problem: `${head} is not a folder` };
    }

    let real = null;
    try { real = fs.realpathSync(head); } catch { /* reported below */ }
    if (!real || !cfg.withinRoots(real)) {
        return { ...out, status: 403, problem: `${head} leads outside the allowed roots` };
    }

    out.nested = await enclosingRepo(head);
    if (out.nested && !allowNested) {
        return { ...out, status: 409,
            problem: `${target} would be inside the repository at ${out.nested}. Choose a path outside it, `
                + 'or pass allow_nested if the user asked for a project nested there.' };
    }
    return out;
}

// ---------------------------------------------------------------------------
// Seed files
// ---------------------------------------------------------------------------

/** Why this seed file path is not one to write, or null. */
function seedPathProblem(p) {
    if (typeof p !== 'string' || !p.trim()) return 'a file needs a path';
    if (p.includes('\0') || p.includes('\\')) return `${JSON.stringify(p)}: use / as the separator`;
    if (p.startsWith('/') || p.startsWith('~')) return `${p}: seed file paths are relative to the project`;
    const parts = p.split('/');
    if (parts.some(s => s === '' || s === '.' || s === '..')) return `${p}: no empty, "." or ".." segments`;
    if (parts[0].toLowerCase() === '.git') return `${p}: nothing may be written into .git`;
    if (parts.some(s => /[<>:"|?*]/.test(s))) return `${p}: a name cannot contain < > : " | ? *`;
    if (parts.some(s => Buffer.byteLength(s) > 255)) return `${p}: a name is too long`;
    return null;
}

/** `{files, problem}`: the seed files as `[{path, content, bytes}]`, or why not. */
function checkFiles(input) {
    if (input == null) return { files: [], problem: null };
    if (!Array.isArray(input)) return { files: [], problem: 'files must be a list of {path, content}' };
    if (input.length > MAX_FILES) return { files: [], problem: `at most ${MAX_FILES} seed files` };
    const files = [];
    const seen = new Set();
    let total = 0;
    for (const f of input) {
        if (!f || typeof f !== 'object') return { files: [], problem: 'each file must be {path, content}' };
        const bad = seedPathProblem(f.path);
        if (bad) return { files: [], problem: bad };
        if (typeof f.content !== 'string') return { files: [], problem: `${f.path}: content must be a string` };
        const key = f.path.toLowerCase();
        if (seen.has(key)) return { files: [], problem: `${f.path} is listed twice` };
        seen.add(key);
        const bytes = Buffer.byteLength(f.content);
        if (bytes > MAX_FILE_BYTES) return { files: [], problem: `${f.path} is over ${MAX_FILE_BYTES / 1024} KiB` };
        total += bytes;
        files.push({ path: f.path, content: f.content, bytes });
    }
    if (total > MAX_TOTAL_BYTES) return { files: [], problem: `seed files total over ${MAX_TOTAL_BYTES / 1024} KiB` };
    // A file and a folder of the same name cannot both be written.
    for (const f of files) {
        if (files.some(g => g !== f && g.path.toLowerCase().startsWith(`${f.path.toLowerCase()}/`))) {
            return { files: [], problem: `${f.path} is both a file and a folder` };
        }
    }
    return { files, problem: null };
}

// ---------------------------------------------------------------------------
// The whole request
// ---------------------------------------------------------------------------

const str = (v) => (typeof v === 'string' ? v.trim() : '');

/**
 * Check an ask and turn it into a plan. Throws a `Refusal` for anything wrong.
 *
 * `ctx`: `{creatorMode, account, knownRuntime, nameTaken, cleanTitle}` — the
 * last four default to the real ones, and are there so a test can say who gh is.
 */
async function plan(body = {}, ctx = {}) {
    const account = ctx.account || github.account;
    const nameTaken = ctx.nameTaken || github.nameTaken;
    const knownRuntime = ctx.knownRuntime || runtimes.known;
    const cleanTitle = ctx.cleanTitle || ((t) => (str(t) ? str(t).slice(0, 120) : null));

    const allowNested = body.allowNested === true || body.allow_nested === true;
    const dest = await checkTarget(body.path, { allowNested });
    if (dest.problem) throw new Refusal(dest.status, dest.problem);

    const gitOn = body.git !== false;
    const branch = str(body.branch) || 'main';
    if (!BRANCH_RE.test(branch) || branch.includes('..') || branch.endsWith('/') || branch.endsWith('.lock')) {
        throw new Refusal(400, `${JSON.stringify(branch)} is not a branch name`);
    }

    const seeds = checkFiles(body.files);
    if (seeds.problem) throw new Refusal(400, seeds.problem);

    let gh = null;
    if (body.github != null && body.github !== false) {
        const g = body.github === true ? {} : body.github;
        if (typeof g !== 'object' || Array.isArray(g)) throw new Refusal(400, 'github must be null or {name?, visibility, description?}');
        if (!gitOn) throw new Refusal(400, 'a GitHub repository needs git — drop git: false, or drop github');
        if (dest.nested) throw new Refusal(409, `a project inside the repository at ${dest.nested} cannot be its own GitHub repository`);
        const visibility = str(g.visibility) || 'private';
        if (!VISIBILITIES.includes(visibility)) throw new Refusal(400, 'github.visibility must be "private" or "public"');
        const name = str(g.name) || github.suggestName(path.basename(dest.path));
        const bad = github.repoNameProblem(name);
        if (bad) throw new Refusal(400, `github.name: ${bad}`);
        const description = str(g.description).replace(/\s+/g, ' ');
        if (description.length > MAX_DESCRIPTION) throw new Refusal(400, `github.description is at most ${MAX_DESCRIPTION} characters`);
        const who = await account();
        if (!who.authed) throw new Refusal(400, who.error || 'gh is not logged in — the user has to run `gh auth login`');
        const owner = str(g.owner) || who.login;
        if (owner !== who.login && !(who.orgs || []).includes(owner)) {
            throw new Refusal(400, `${owner} is not the logged-in GitHub account (${who.login}) or one of its organisations`);
        }
        if (await nameTaken(owner, name) === true) throw new Refusal(409, `${owner}/${name} already exists on GitHub`);
        gh = { owner, name, fullName: `${owner}/${name}`, visibility, description };
    }

    const prompt = str(body.prompt);
    if (!prompt) throw new Refusal(400, 'prompt is required: the first message the new session gets (a /skill invocation is fine)');
    if (prompt.length > MAX_PROMPT) throw new Refusal(400, `prompt is at most ${MAX_PROMPT} characters`);
    const runtime = str(body.runtime) || 'claude';
    if (!knownRuntime(runtime)) throw new Refusal(400, `unknown runtime: ${runtime}`);
    const model = str(body.model) || null;
    if (model && (model.length > MAX_MODEL || !/^[\w.:[\]/-]+$/.test(model))) throw new Refusal(400, 'that is not a model name');

    // The mode cap: never above the asking session's own, never bypass. Not
    // clamped — a mode nobody asked for is worse than a sentence saying why.
    const creatorMode = Object.prototype.hasOwnProperty.call(MODE_RANK, ctx.creatorMode) ? ctx.creatorMode : 'auto';
    const asked = str(body.permissionMode || body.permission_mode);
    const mode = asked || (creatorMode === 'bypassPermissions' ? 'auto' : creatorMode);
    if (!Object.prototype.hasOwnProperty.call(MODE_RANK, mode)) {
        throw new Refusal(400, `permission_mode must be one of ${Object.keys(MODE_RANK).filter(m => m !== 'bypassPermissions').join(', ')}`);
    }
    if (mode === 'bypassPermissions') throw new Refusal(400, 'a project session cannot be started in bypassPermissions');
    if (MODE_RANK[mode] > MODE_RANK[creatorMode]) {
        throw new Refusal(400, `${mode} is more permissive than your own mode (${creatorMode}); ask for ${creatorMode} or less`);
    }

    return {
        path: dest.path,
        creates: dest.creates,
        existing: dest.existing,
        nested: dest.nested,
        allowNested,
        git: gitOn,
        branch,
        github: gh,
        files: seeds.files,
        session: { prompt, runtime, model, permissionMode: mode, title: cleanTitle(body.title) || null },
    };
}

// ---------------------------------------------------------------------------
// Making it
// ---------------------------------------------------------------------------

/** One create per target at a time. An approve pressed twice must not run git twice. */
const inFlight = new Set();

/**
 * Make the project `p` (from `plan`) and start its session.
 *
 * `startSession({cwd, prompt, runtime, model, permissionMode, title})` resolves
 * with `{ok, sessionId}` or `{ok: false, error}`. Resolves with
 * `{ok, path, steps, repo, sessionId}`; each step is `{step, ok, skipped?,
 * detail}`. The session is started whenever the folder was made, even after a
 * git or GitHub step failed: the folder exists now, so a retry could not make
 * it again, and the user approved a session there.
 */
async function create(p, { startSession = null } = {}) {
    const steps = [];
    const out = (extra = {}) => ({
        ok: steps.every(s => s.ok), path: p.path, steps, repo: null, sessionId: null, ...extra,
    });

    if (inFlight.has(p.path)) throw new Refusal(409, `${p.path} is already being created`);
    inFlight.add(p.path);
    try {
        // Again: the card may have been up a while.
        const again = await checkTarget(p.path, { allowNested: p.allowNested });
        if (again.problem) {
            steps.push({ step: 'check folder', ok: false, detail: again.problem });
            return out();
        }

        try {
            fs.mkdirSync(p.path, { recursive: true });
            steps.push({ step: 'create folder', ok: true,
                detail: again.existing === 'empty' ? `${p.path} (it was already there, empty)` : p.path });
        } catch (err) {
            steps.push({ step: 'create folder', ok: false, detail: err.message });
            return out();
        }

        if (p.files.length) {
            try {
                for (const f of p.files) {
                    const file = path.join(p.path, ...f.path.split('/'));
                    fs.mkdirSync(path.dirname(file), { recursive: true });
                    fs.writeFileSync(file, f.content, { flag: 'wx' });
                }
                steps.push({ step: 'write files', ok: true, detail: p.files.map(f => f.path).join(', ') });
            } catch (err) {
                steps.push({ step: 'write files', ok: false, detail: err.code === 'EEXIST' ? `${err.path} appeared meanwhile` : err.message });
            }
        }

        let repo = null;
        const filesOk = steps.every(s => s.ok);
        if (p.github && filesOk) {
            const r = await github.publish(p.path, {
                owner: p.github.owner, name: p.github.name, visibility: p.github.visibility,
                description: p.github.description, branch: p.branch, commit: true, push: true,
                commitMessage: COMMIT_MESSAGE,
            }).catch(err => ({ ok: false, steps: [{ step: 'create repository', ok: false, detail: err.message }], url: null }));
            steps.push(...r.steps);
            if (r.url) repo = { fullName: p.github.fullName, url: r.url, visibility: p.github.visibility };
        } else if (p.git && filesOk) {
            await initRepo(p, steps);
        }

        let sessionId = null;
        if (startSession) {
            let s;
            try { s = await startSession({ cwd: p.path, ...p.session }); } catch (err) { s = { ok: false, error: err.message }; }
            if (s && s.ok) {
                sessionId = s.sessionId;
                steps.push({ step: 'start session', ok: true, detail: sessionId });
            } else {
                steps.push({ step: 'start session', ok: false, detail: (s && s.error) || 'could not start it' });
            }
        }
        return out({ repo, sessionId });
    } finally {
        inFlight.delete(p.path);
        git.clearCache(p.path);
    }
}

async function initRepo(p, steps) {
    const env = QUIET_ENV();
    const g = (args, timeout) => git.run('git', ['-C', p.path, ...args], { env, timeout });
    const init = await g(['init', '-b', p.branch]);
    steps.push({ step: 'git init', ok: init.ok, detail: init.ok ? `on ${p.branch}` : git.firstLine(init.stderr) });
    if (!init.ok) return;
    if (!p.files.length) {
        steps.push({ step: 'commit', ok: true, skipped: true, detail: 'no seed files to commit' });
        return;
    }
    const add = await g(['add', '-A'], 60_000);
    if (!add.ok) {
        steps.push({ step: 'commit', ok: false, detail: git.firstLine(add.stderr) });
        return;
    }
    const c = await g(['commit', '-q', '-m', COMMIT_MESSAGE], 60_000);
    steps.push({ step: 'commit', ok: c.ok, detail: c.ok ? COMMIT_MESSAGE : git.firstLine(c.stderr) });
}

// ---------------------------------------------------------------------------
// Auto-approval
// ---------------------------------------------------------------------------

/**
 * Whether `p` may be made without a card under `parents` (the user's
 * `projects.autoApproveUnder`). Only a project with no GitHub repository, not
 * nested in another repository, strictly inside one of the listed folders.
 * Lexical on purpose: checkTarget has already resolved the existing part.
 */
function autoApproved(p, parents) {
    if (!Array.isArray(parents) || !parents.length) return false;
    if (p.github || p.nested) return false;
    return parents.some(dir => typeof dir === 'string' && path.isAbsolute(dir)
        && p.path.startsWith(path.resolve(dir) + path.sep));
}

// ---------------------------------------------------------------------------
// The asks
// ---------------------------------------------------------------------------

const PREVIEW_CHARS = 4000;

/**
 * Projects asked for and not yet answered, keyed by id. Emits `ask` (the public
 * form, with file contents) and `resolved` `{id, requestId, sessionId, outcome,
 * path, newSessionId?, reason?}`, `outcome` being `created`, `failed`, `denied`
 * or `cancelled`. `approve` hands back the plan and marks the ask busy; `finish`
 * settles it with what `create` said.
 */
class ProjectAsks extends EventEmitter {
    /**
     * `hasViewer(sessionId)` is the pool's: a window open, or a polling phone's
     * lease. Asked when a hold runs out, as Runner._holdExpired asks it.
     * @param {{now?: () => number, hasViewer?: (sessionId: string) => boolean}} [opts]
     */
    constructor({ now = Date.now, hasViewer = () => false } = {}) {
        super();
        this.now = now;
        this.hasViewer = hasViewer;
        this.asks = new Map();
    }

    /**
     * @param {{sessionId: string, createdBy: {sessionId, title}, plan: object, holdUntil?: number}} info
     * @param {(result: object) => void} reply
     */
    open(info, reply) {
        const id = crypto.randomBytes(9).toString('base64url');
        const ask = { id, ...info, askedAt: this.now(), reply, busy: false, timer: null };
        this.asks.set(id, ask);
        if (info.holdUntil) {
            ask.timer = setTimeout(() => this._holdExpired(id), Math.max(0, info.holdUntil - this.now()));
            if (ask.timer.unref) ask.timer.unref();
        }
        this.emit('ask', this.publicAsk(ask));
        return ask;
    }

    /**
     * What every client sees. `full: false` (the runner status, sent often)
     * leaves the file contents out; the card asks GET /api/projects/asks for them.
     */
    publicAsk(ask, { full = true } = {}) {
        const p = ask.plan;
        return {
            id: ask.id,
            requestId: ask.id,
            kind: 'project',
            tool: 'project',
            displayName: 'New project',
            sessionId: ask.sessionId,
            createdBy: ask.createdBy,
            path: p.path,
            creates: p.creates,
            existing: p.existing,
            nested: p.nested,
            git: p.git,
            branch: p.branch,
            github: p.github ? { fullName: p.github.fullName, visibility: p.github.visibility,
                description: p.github.description || null } : null,
            files: p.files.map(f => (full
                ? { path: f.path, bytes: f.bytes, content: f.content.slice(0, PREVIEW_CHARS),
                    truncated: f.content.length > PREVIEW_CHARS }
                : { path: f.path, bytes: f.bytes })),
            session: { ...p.session },
            askedAt: ask.askedAt,
            holdUntil: ask.holdUntil || null,
            busy: ask.busy,
            // Public repositories are approved at the desk: bridge/routes/projects.js.
            remoteApprove: !(p.github && p.github.visibility === 'public'),
        };
    }

    /**
     * A hold ran out. Denied, unless somebody turned up meanwhile — the runner's
     * rule for its own asks (bridge/runner.js _holdExpired): the card is then
     * somebody's to read, and it waits as long as they do, with the deadline
     * taken off so no client shows one. `changed` says so; the server re-sends
     * the runner status, which carries the ask.
     */
    _holdExpired(id) {
        const ask = this.asks.get(id);
        if (!ask || ask.busy || !ask.holdUntil) return;
        ask.timer = null;
        let watched = false;
        try { watched = !!this.hasViewer(ask.sessionId); } catch { /* nobody, then */ }
        if (!watched) { this.deny(id, 'nobody answered the card in time'); return; }
        delete ask.holdUntil;
        this.emit('changed', this.publicAsk(ask));
    }

    get(id) { return this.asks.get(id) || null; }

    forSession(sessionId) {
        for (const a of this.asks.values()) if (a.sessionId === sessionId) return this.publicAsk(a, { full: false });
        return null;
    }

    list() { return [...this.asks.values()].map(a => this.publicAsk(a)); }

    /** Claim an ask for creating. Null when it is gone or already being created. */
    approve(id) {
        const ask = this.asks.get(id);
        if (!ask || ask.busy) return null;
        ask.busy = true;
        if (ask.timer) { clearTimeout(ask.timer); ask.timer = null; }
        return ask;
    }

    /** Settle an approved ask with what `create` returned. */
    finish(id, result) {
        const ok = !!(result && result.ok);
        return this._settle(id, ok ? 'created' : 'failed', { approved: true, ...result },
            ok ? null : firstFailure(result));
    }

    _settle(id, outcome, result, reason) {
        const ask = this.asks.get(id);
        if (!ask) return false;
        this.asks.delete(id);
        if (ask.timer) clearTimeout(ask.timer);
        try { ask.reply(result); } catch { /* the tool hung up */ }
        this.emit('resolved', {
            id, requestId: id, sessionId: ask.sessionId, outcome, path: ask.plan.path,
            ...(result && result.sessionId ? { newSessionId: result.sessionId } : {}),
            ...(reason ? { reason } : {}),
        });
        return true;
    }

    deny(id, reason = 'denied') {
        const ask = this.asks.get(id);
        if (!ask || ask.busy) return false;
        return this._settle(id, 'denied', { denied: true, reason }, reason);
    }

    cancel(id, reason) {
        const ask = this.asks.get(id);
        if (!ask || ask.busy) return false;
        return this._settle(id, 'cancelled', { denied: true, reason }, reason);
    }

    cancelSession(sessionId, reason) {
        for (const a of [...this.asks.values()]) if (a.sessionId === sessionId) this.cancel(a.id, reason);
    }

    /** The bridge is going. The tool's connection closes with it, and it asks the next bridge. */
    close() {
        for (const a of this.asks.values()) if (a.timer) clearTimeout(a.timer);
        this.asks.clear();
    }
}

function firstFailure(result) {
    const s = result && Array.isArray(result.steps) && result.steps.find(x => !x.ok);
    return s ? `${s.step}: ${s.detail || 'failed'}` : 'failed';
}

/** The new session's first row: who made it, and what was made. */
function createdNote(ask, result, ts) {
    const p = ask.plan;
    const by = ask.createdBy || {};
    const who = by.title ? `"${by.title}"` : 'another session';
    const bits = [`git ${p.git ? `on ${p.branch}` : 'no'}`];
    if (result.repo) bits.push(`GitHub ${result.repo.fullName} (${result.repo.visibility})`);
    else if (p.github) bits.push(`GitHub ${p.github.fullName} was not created`);
    if (p.files.length) bits.push(`${p.files.length} seed file${p.files.length === 1 ? '' : 's'}`);
    const how = ask.auto ? 'without a card, because it is under a folder in Settings › New projects' : 'at your request';
    return {
        id: `project-created:${ask.id}`,
        subtype: 'project_created',
        ts,
        from: by.sessionId || null,
        fromTitle: by.title || null,
        text: `Created ${p.path} for session ${who} (${by.sessionId || 'unknown'}), ${how}. ${bits.join(' · ')}.`,
    };
}

module.exports = {
    MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES, MAX_PROMPT, VISIBILITIES,
    checkTarget, seedPathProblem, checkFiles, plan, create, autoApproved, createdNote, firstFailure,
    ProjectAsks,
};
