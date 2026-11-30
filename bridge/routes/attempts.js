'use strict';

// `/api/attempts`: the groups of sessions started on one prompt several ways,
// side by side, and keeping one. Starting a group is `POST /api/sessions` with
// `attempts` (routes/sessions.js); the store is bridge/attempts.js.
//
// **Keep is the ordinary archive, applied to the others.** Each losing attempt
// gets `flags.set(id, {archived: true})` and `archiveStoppedRuns`, which is
// what the rail's Archive button does, so anything else that archives (a person
// by hand, an auto-settle pass) leaves the same state behind and nothing here
// fights it. A loser still mid-turn is stopped first, softly, the way the Stop
// button does: you have decided its answer is not the one, and every further
// token is spent on nothing.
//
// **Removing their worktrees is the janitor's decision, not this route's.** With
// `removeWorktrees`, each loser goes through `removeArchivedWorktree` — Archive
// with worktree — whose janitor re-checks everything at the moment of removal.
// The one rule that differs for an attempt is in bridge/worktrees.js: a
// superseded attempt need not be pushed or have a PR, because its branch is
// never deleted. Uncommitted work still refuses, and the answer says so per
// attempt. Refused remotely, like every worktree removal.
//
// Reading is open to a remote caller: it is the same facts the session list and
// the changes panel already give one.

const fs = require('fs');
const path = require('path');

const git = require('../git');
const { broadcast } = require('../events');
const { NEXT, readJson, send } = require('../http');
const { archiveStoppedRuns } = require('./session-workspace');
const { removeArchivedWorktree } = require('./session');

let attempts = null;
let flags = null;
let index = null;
let pool = null;
let spend = null;

function init(deps) { ({ attempts, flags, index, pool, spend } = deps); }

/** working | needs-you | idle | stopped | gone — what the compare view badges. */
function stateOf(summary, st) {
    if (!summary) return 'gone';
    if (st && st.pendingPermission) return 'needs-you';
    if (st && (st.state === 'busy' || st.state === 'starting')) return 'working';
    if (st && st.state === 'error') return 'error';
    if (st && st.state === 'idle') return 'idle';
    return 'stopped';
}

/** The compare payload's row for one attempt. */
async function attemptRow(group, a, statuses) {
    const summary = index.summary(a.sessionId);
    const st = statuses[a.sessionId] || null;
    const wtPath = (a.worktree && a.worktree.path) || (summary && summary.worktree && summary.worktree.path) || null;
    const exists = !!wtPath && fs.existsSync(wtPath);
    let diff = null;
    if (exists && a.worktree && a.worktree.base) {
        const d = await git.diffstatSince(wtPath, a.worktree.base);
        if (d.ok) {
            const { ok, ...rest } = d;
            diff = rest;
        }
    }
    let cost = null;
    if (summary && spend) {
        try {
            const out = await spend.refreshSession(index, a.sessionId);
            if (out && out.totals) {
                cost = out.priced
                    ? { basis: 'api-eq', costUsd: out.totals.costUsd || 0, tokens: out.totals.tokens || 0 }
                    : { basis: 'tokens', tokens: out.totals.tokens || 0 };
            }
        } catch { cost = null; }
    }
    return {
        sessionId: a.sessionId,
        index: a.index,
        label: a.label,
        runtime: a.runtime,
        model: a.model,
        kept: group.keptId ? group.keptId === a.sessionId : null,
        title: summary ? summary.title : null,
        archived: summary ? !!summary.archived : false,
        state: stateOf(summary, st),
        activity: st ? st.activity || null : null,
        turns: summary
            ? { user: summary.userMessages || 0, assistant: summary.assistantMessages || 0, tools: summary.toolCalls || 0 }
            : null,
        spend: cost,
        diff,
        worktree: a.worktree ? { ...a.worktree, path: wtPath, exists } : (wtPath ? { path: wtPath, branch: null, base: null, exists } : null),
        lastTs: summary ? summary.lastTs || null : null,
    };
}

/** The group's own fields, without its attempts. */
function groupHead(g) {
    return {
        id: g.id, name: g.name, cwd: g.cwd, prompt: g.prompt, base: g.base, test: g.test,
        createdAt: g.createdAt, keptId: g.keptId, keptAt: g.keptAt, of: g.attempts.length,
    };
}

async function handle(req, res, url, pathname, seg, who) {
    if (seg[1] !== 'attempts') return NEXT;

    // Every group, newest first — the compare view's switcher. `?cwd=` narrows
    // it to one project's. Test groups only on a bridge that lists test sessions.
    if (seg.length === 2 && req.method === 'GET') {
        const cwd = url.searchParams.get('cwd');
        const withTest = require('../config').IS_DEV;
        const groups = attempts.list()
            .filter(g => withTest || !g.test)
            .filter(g => !cwd || path.resolve(g.cwd) === path.resolve(cwd))
            .sort((a, b) => b.createdAt - a.createdAt)
            .map(g => ({ ...groupHead(g), attempts: g.attempts.map(a => ({ sessionId: a.sessionId, index: a.index, label: a.label })) }));
        return send(res, 200, { groups });
    }

    const id = seg[2];
    if (seg.length === 3 && req.method === 'GET') {
        const g = attempts.get(id);
        if (!g) return send(res, 404, { error: 'no such attempt group' });
        const statuses = pool.statuses();
        const rows = await Promise.all(g.attempts.map(a => attemptRow(g, a, statuses)));
        return send(res, 200, { group: groupHead(g), attempts: rows });
    }

    if (seg.length === 4 && seg[3] === 'keep' && req.method === 'POST') {
        const body = await readJson(req);
        const keepId = typeof body.sessionId === 'string' ? body.sessionId : '';
        const wantRemove = body.removeWorktrees === true;
        if (body.removeWorktrees !== undefined && typeof body.removeWorktrees !== 'boolean') {
            return send(res, 400, { error: 'removeWorktrees must be true or false' });
        }
        // Removing a directory is never a remote caller's call; refused before
        // anything is decided, as Archive with worktree is.
        if (wantRemove && who.remote) {
            return send(res, 403, { error: 'worktrees can only be removed at the machine they live on', remote: true });
        }
        let kept;
        try {
            kept = attempts.keep(id, keepId);
        } catch (err) {
            if (err.code === 'not-found') return send(res, 404, { error: err.message });
            return send(res, 400, { error: err.message, code: err.code });
        }
        const { plan, group } = kept;

        // The one kept comes back out of the archive if it was in it: keeping it
        // is a statement that it is the live one.
        const keptSummary = index.summary(plan.keep);
        if (keptSummary && keptSummary.archived) flags.set(plan.keep, { archived: false });

        const stopped = [];
        const archived = [];
        for (const sid of plan.archive) {
            const r = pool.get(sid);
            if (r && (r.state === 'busy' || r.state === 'starting' || r.pendingPermission)) {
                try {
                    await r.stop({ hard: false });
                    stopped.push(sid);
                } catch { /* a stop that failed leaves it running; removal will say live-session */ }
            }
            const summary = index.summary(sid);
            if (!summary) continue;
            flags.set(sid, { archived: true });
            archiveStoppedRuns(summary);
            archived.push(sid);
        }

        let worktrees;
        if (wantRemove) {
            worktrees = [];
            for (const sid of plan.archive) {
                const a = group.attempts.find(x => x.sessionId === sid);
                const summary = index.summary(sid);
                if (!summary) {
                    worktrees.push({ sessionId: sid, path: a && a.worktree ? a.worktree.path : null,
                        removed: false, code: 'not-found', error: 'session not found' });
                    continue;
                }
                // The worktree the group recorded, when the transcript has not
                // said where it ran yet.
                const withTree = summary.worktree && summary.worktree.path ? summary
                    : (a && a.worktree ? { ...summary, worktree: { path: a.worktree.path } } : summary);
                const out = await removeArchivedWorktree(withTree);
                worktrees.push({ sessionId: sid, ...out });
            }
        }

        broadcast('sessions-changed', { at: Date.now() });
        broadcast('attempts-changed', { at: Date.now(), groupId: group.id });
        return send(res, 200, {
            ok: true, groupId: group.id, keptId: plan.keep, archived, stopped,
            ...(worktrees ? { worktrees } : {}),
        });
    }

    return NEXT;
}

module.exports = { init, handle, stateOf };
