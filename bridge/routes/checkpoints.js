'use strict';

// A session's file checkpoints, and restoring one: `/api/sessions/:id/checkpoints`.
// The mechanics, and everything they promise not to touch, are bridge/checkpoints.js.
//
//   GET  …/checkpoints                  the list, with the turn each belongs to
//   GET  …/checkpoints/:cid/preview     what a restore would change, as a diff
//   POST …/checkpoints/:cid/restore     do it, after taking an undo checkpoint
//
// The two reads are open to a remote caller, for the reason `GET …/diff` is:
// they are reads of the session's own repository, whose bytes a phone already
// sees in the tool results it renders. The restore rewrites files on this
// machine and is refused remotely by remoteRefusal() in server.js.
//
// Before `session` in ROUTES. That module guards on `/api/sessions/:id` too, and
// a `tail` it does not know would otherwise be its to answer.

const checkpoints = require('../checkpoints');
const { broadcast } = require('../events');
const { NEXT, readJson, send } = require('../http');

let index = null;
let pool = null;
let prefs = null;

function init(deps) {
    ({ index, pool, prefs } = deps);
}

/** The `checkpoints.enabled` setting for a directory; on when it cannot be read. */
function enabledFor(cwd) {
    try {
        const c = prefs.forCwd(cwd || undefined).checkpoints;
        return !c || c.enabled !== false;
    } catch { return true; }
}

function failed(res, err) {
    if (err && err.status) {
        return send(res, err.status, { error: err.message, ...(err.code ? { code: err.code } : {}) });
    }
    console.warn(`[tgxcode] checkpoints: ${err && err.stack}`);
    return send(res, 500, { error: (err && err.message) || 'failed' });
}

async function handle(req, res, url, pathname, seg) {
    if (seg[1] !== 'sessions' || !seg[2] || seg[3] !== 'checkpoints') return NEXT;
    const sessionId = seg[2];
    const cid = seg[4];
    const verb = seg[5];
    if (seg.length > 6 || (cid && !verb && seg.length > 4)) return send(res, 404, { error: 'not found' });

    const summary = index.summary(sessionId);
    if (!summary) return send(res, 404, { error: 'session not found' });

    if (!cid && req.method === 'GET') {
        const turns = summary.runtime === 'codex' ? index.codexUserTurns(sessionId) : null;
        const list = checkpoints.resolveTurns(checkpoints.list(sessionId), turns);
        return send(res, 200, {
            enabled: enabledFor(summary.cwd || summary.projectCwd),
            checkpoints: list.map(checkpoints.publicEntry),
        });
    }

    if (cid && verb === 'preview' && req.method === 'GET') {
        try { return send(res, 200, await checkpoints.preview(sessionId, cid)); }
        catch (err) { return failed(res, err); }
    }

    if (cid && verb === 'restore' && req.method === 'POST') {
        let body;
        try { body = await readJson(req); } catch { return send(res, 400, { error: 'invalid JSON' }); }
        const r = pool.get(sessionId);
        // A turn writing files while they are written back would leave neither.
        if (r && (r.state === 'busy' || r.state === 'starting')) {
            return send(res, 409, { error: 'this session is working; stop it or let the turn end first', code: 'busy' });
        }
        try {
            const out = await checkpoints.restore(sessionId, cid, { base: body.base, paths: body.paths });
            broadcast('checkpoints-changed', { sessionId });
            return send(res, 200, out);
        } catch (err) {
            // A refused restore may still have taken its undo checkpoint.
            broadcast('checkpoints-changed', { sessionId });
            return failed(res, err);
        }
    }

    return send(res, 405, { error: 'method not allowed' });
}

module.exports = { init, handle, enabledFor };
