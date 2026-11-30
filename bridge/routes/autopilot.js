'use strict';

// PR autopilot's routes. The policy is bridge/pr-autopilot.js; this only reads
// the request and answers.
//
//   GET  /api/autopilot          — every PR ever configured, `{prs: {key: entry}}`
//   POST /api/autopilot          — turn Auto-fix on or off for one PR
//   POST /api/autopilot/merge    — `gh pr merge --auto` for one PR
//
// The merge is refused to a remote caller in server.js's remoteRefusal(), before
// it gets here: it writes to GitHub as the user and a phone cannot take it back.
// The toggle is not, for docs/remote.md's reason — a phone can already tell the
// session the same thing through `/send`, the wake goes out in the session's own
// mode, and the attempt cap bounds it.

const autopilot = require('../pr-autopilot');
const prStore = require('../pr-store');
const { tickPrs } = require('../pr-refresh');
const { NEXT, readJson, send } = require('../http');

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const METHODS = new Set(['repo', 'squash', 'merge', 'rebase']);

/** `{repo, number}` off a body, or null when either is malformed. */
function prOf(body) {
    const n = Number(body && body.number);
    const repo = body && body.repo;
    if (typeof repo !== 'string' || !REPO_RE.test(repo) || !Number.isInteger(n) || n <= 0) return null;
    return { repo, number: n };
}

async function handle(req, res, url, pathname) {
    if (pathname === '/api/autopilot' && req.method === 'GET') {
        return send(res, 200, autopilot.payload());
    }

    if (pathname === '/api/autopilot' && req.method === 'POST') {
        const body = await readJson(req);
        const pr = prOf(body);
        if (!pr) return send(res, 400, { error: 'repo (owner/name) and number are required' });
        if (typeof body.on !== 'boolean') return send(res, 400, { error: 'on must be true or false' });
        if (body.sessionId != null && typeof body.sessionId !== 'string') {
            return send(res, 400, { error: 'sessionId must be a string' });
        }
        let max = null;
        if (body.maxAttempts != null) {
            max = Number(body.maxAttempts);
            if (!Number.isInteger(max) || max < 1 || max > autopilot.MAX_MAX_ATTEMPTS) {
                return send(res, 400, { error: `maxAttempts must be a whole number from 1 to ${autopilot.MAX_MAX_ATTEMPTS}` });
            }
        }
        const out = await autopilot.setArmed({ ...pr, on: body.on, sessionId: body.sessionId || null, maxAttempts: max });
        // Armed: list the repository now rather than at its next turn, so the PR
        // as it stands is looked at within seconds. The pass runs at the end of it.
        if (out.status === 200 && body.on) {
            prStore.invalidate(pr.repo);
            tickPrs().catch(err => console.error(`[tgxcode] autopilot first pass failed: ${err.message}`));
        }
        return send(res, out.status, out.body);
    }

    if (pathname === '/api/autopilot/merge' && req.method === 'POST') {
        const body = await readJson(req);
        const pr = prOf(body);
        if (!pr) return send(res, 400, { error: 'repo (owner/name) and number are required' });
        const method = body.method == null ? 'repo' : body.method;
        if (!METHODS.has(method)) return send(res, 400, { error: 'method must be repo, squash, merge or rebase' });
        const out = await autopilot.mergeWhenReady({ ...pr, method });
        return send(res, out.status, out.body);
    }

    return NEXT;
}

module.exports = { handle };
