'use strict';

// The worktree janitor: `/api/worktrees*`. The work is in bridge/worktrees.js.
// This file validates the directory the way every directory-taking route does
// (allowed roots, exists), gathers the sessions and runners the safety test
// needs, and turns a refusal into a per-path result.
//
// The GET only reads and stays open to remote callers. The removal is refused to
// them twice. server.js's `remoteRefusal` refuses the exact path, and so does the
// `who.remote` test below. A removal deletes a directory on this machine, and
// nobody off it is looking at that directory.
//
// One of the route modules server.js's `api()` asks in turn — see the note above
// ROUTES there for the contract.

const cfg = require('../config');
const pulls = require('../pulls');
const worktrees = require('../worktrees');
const worktreePrep = require('../worktree-prep');
const git = require('../git');
const { mainTop } = require('../worktree');
const { NEXT, send, readJson } = require('../http');
const { resolveWorkdir } = require('../runner');

let index = null;
let pool = null;
let runs = null;
let attempts = null;

function init(deps) { ({ index, pool, runs, attempts } = deps); }

// A cap on one bulk removal, so a malformed body cannot keep git busy for an hour.
const MAX_PATHS = 100;

function ctx(extra = {}) {
    return {
        sessions: index.list({ includeTest: true, limit: 100_000 }),
        runners: pool.statuses(),
        allow: (p) => cfg.withinRoots(p),
        stopRuns: (p) => { if (runs) runs.stopWorkspace(p); },
        // A losing attempt of a decided group (bridge/attempts.js): the one
        // case where unpushed and PR-less is not a reason to keep it.
        waive: (p) => !!attempts && attempts.waives(p),
        ...extra,
    };
}

async function handle(req, res, url, pathname, seg, who) {
    if (pathname !== '/api/worktrees' && !pathname.startsWith('/api/worktrees/')) return NEXT;

    if (pathname === '/api/worktrees' && req.method === 'GET') {
        let dir;
        try { dir = resolveWorkdir(url.searchParams.get('cwd')); } catch (err) {
            return send(res, 400, { error: err.message });
        }
        if (url.searchParams.get('refresh') === '1') {
            const repo = await pulls.repoOf(dir);
            if (repo) worktrees.forgetPulls(repo);
        }
        // `except` leaves one session out of the live-session test: the archive
        // dialog asks whether a worktree would be safe once that session is
        // archived (Archive with worktree).
        const except = url.searchParams.get('except') || null;
        try {
            const survey = await worktrees.survey(dir, ctx({ except }));
            // What a setup or cleanup step printed is a terminal's output, and
            // terminals are not remote (docs/remote.md). Its state stays.
            if (who.remote) {
                for (const w of survey.worktrees) {
                    if (!w.prep) continue;
                    for (const k of ['setup', 'cleanup']) if (w.prep[k]) w.prep[k] = { ...w.prep[k], tail: undefined };
                }
            }
            return send(res, 200, survey);
        } catch (err) {
            return send(res, 400, { error: err.message, code: err.code || null });
        }
    }

    if (pathname === '/api/worktrees/remove' && req.method === 'POST') {
        if (who.remote) {
            return send(res, 403, { error: 'worktrees can only be removed at the machine they live on', remote: true });
        }
        const body = await readJson(req);
        let dir;
        try { dir = resolveWorkdir(body.cwd); } catch (err) {
            return send(res, 400, { error: err.message });
        }
        const paths = Array.isArray(body.paths) ? body.paths : [];
        if (!paths.length || paths.length > MAX_PATHS || !paths.every(p => typeof p === 'string' && p)) {
            return send(res, 400, { error: `paths must be 1–${MAX_PATHS} worktree paths` });
        }
        // `approveCleanup`: the confirm showed the cleanup command, and pressing
        // Remove approves it (bridge/worktree-prep.js). Local only, like the route.
        const c = ctx({ approveCleanup: body.approveCleanup === true });
        const results = [];
        // One at a time: each removal changes `git worktree list`, and the next
        // check should see the repository as it now is.
        for (const p of paths) {
            try {
                results.push(await worktrees.removeWorktree(dir, p, c));
            } catch (err) {
                results.push({
                    path: p, removed: false, branchDeleted: false, branchKept: false,
                    error: err.message, code: err.code || 'failed', reasons: err.reasons || [],
                    ...(err.cleanup ? { cleanup: err.cleanup } : {}),
                });
            }
        }
        return send(res, 200, { results });
    }

    // One directory's worktree prep and what its project declares — the
    // new-session dialog's "Run setup" box and a held session's banner. Cheap,
    // unlike the GET above, which asks gh about every pull request. A read, so
    // open remotely, without the step's output (see above).
    if (pathname === '/api/worktrees/prep' && req.method === 'GET') {
        let dir;
        try { dir = resolveWorkdir(url.searchParams.get('cwd')); } catch (err) {
            return send(res, 400, { error: err.message });
        }
        let top;
        let own;
        try {
            top = await mainTop(dir);
            const r = await git.run('git', ['-C', dir, 'rev-parse', '--show-toplevel']);
            own = r.ok ? r.stdout.trim() : top;
        } catch (err) {
            return send(res, 400, { error: err.message, code: err.code || null });
        }
        const wt = own && !git.samePath(own, top) ? own : null;
        const prep = wt ? worktreePrep.prepPayload(wt) : null;
        if (prep && who.remote) {
            for (const k of ['setup', 'cleanup']) if (prep[k]) prep[k] = { ...prep[k], tail: undefined };
        }
        return send(res, 200, { top, path: wt, prep, config: worktreePrep.configPayload(wt || top, top) });
    }

    // Run a worktree's setup step now: the panel's Run / Rerun setup. Pressing it
    // approves the command it shows (bridge/worktree-prep.js), so it is refused
    // to a remote caller twice, like removal.
    if (pathname === '/api/worktrees/setup' && req.method === 'POST') {
        if (who.remote) {
            return send(res, 403, { error: 'a worktree’s setup can only be run at the machine it lives on', remote: true });
        }
        const body = await readJson(req);
        let dir;
        try { dir = resolveWorkdir(body.cwd); } catch (err) {
            return send(res, 400, { error: err.message });
        }
        let target;
        try { target = resolveWorkdir(body.path); } catch (err) {
            return send(res, 400, { error: err.message });
        }
        // Only a worktree of the repository `cwd` names, and never the main
        // checkout, which nothing here prepares.
        let survey;
        try { survey = await worktrees.survey(dir, ctx()); } catch (err) {
            return send(res, 400, { error: err.message, code: err.code || null });
        }
        const row = survey.worktrees.find(w => w.path === target);
        if (!row || row.main || row.missing) {
            return send(res, 400, { error: `${target} is not a worktree of ${survey.top}`, code: 'not-a-worktree' });
        }
        const got = await worktreePrep.rerunSetup(row.path);
        if (!got.started) {
            return send(res, got.status || 400, { error: got.reason, state: got.state, prep: got.prep });
        }
        return send(res, 200, { run: got.run.info(), prep: got.prep });
    }

    return NEXT;
}

module.exports = { init, handle };
