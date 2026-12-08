'use strict';

// A new project an agent was asked to make: the create_project tool's ask, the
// card's answer, and a dry run of the path rules. The design is in
// bridge/projects.js.
//
//   POST /api/projects/ask              the tool. Checked, then held open until the
//                                       card is answered. This machine only.
//   GET  /api/projects/asks             what is waiting, with file contents
//   POST /api/projects/asks/:id/approve make it. From a phone too, unless it makes
//                                       a public GitHub repository
//   POST /api/projects/asks/:id/deny    from anywhere: refusing makes nothing
//   GET  /api/projects/check?path=&allowNested=1
//                                       the path rules, touching nothing. This
//                                       machine only
//   POST /api/projects/new              a person, not an agent: one new project
//                                       folder, and git if asked. From a phone
//                                       too, unless projects.fromPhone is off
//
// Not `GET /api/projects`, which is the Start dialog's list of directories
// (bridge/routes/sessions.js) and is matched exactly, before this module.
//
// **Who may approve from a phone.** Deny always. Approve when nothing is made
// public: the card shows the folder, every seed file's text, the session and its
// mode, and a private repository receives exactly those seed files and nothing
// else on the machine — which is the difference from POST /api/github/publish,
// refused remotely because a phone cannot see what it would push. A public
// repository is approved at the desk. The session's mode is held to
// `modeRefusal` with the approver's `who`, so a phone cannot approve a session it
// could not start. docs/remote.md has the reasoning.

const fs = require('fs');
const { randomUUID, randomBytes } = require('crypto');

const { NEXT, readJson, send } = require('../http');
const projects = require('../projects');
const sessionNotes = require('../session-notes');
const runtimes = require('../runtimes');
const { cleanTitle } = require('../flags');
const { Refusal } = require('../github');
const sessionsRoutes = require('./sessions');

let pool = null;
let index = null;
let flags = null;
let prefs = null;
let projectAsks = null;
let modeRefusal = null;
let tooManyCreates = null;
let pushTail = null;

function init(deps) {
    ({ pool, index, flags, prefs, projectAsks, modeRefusal, tooManyCreates } = deps);
    pushTail = deps.pushTail || null;
}

/** The user's `projects.fromPhone`; on unless it says `false`. */
function fromPhone() {
    try { return (prefs.forCwd().projects || {}).fromPhone !== false; } catch { return true; }
}

/**
 * A new project a person asked for directly — the phone's Start a session ›
 * New project. Nothing but a folder and, unless `git: false`, `git init -b main`:
 * no GitHub, no seed files, no session (the client starts that next, through
 * POST /api/sessions, with every rule that route applies). So there is no card:
 * the person tapping Start is the approval.
 *
 * Open to a phone, which /api/fs/mkdir is not, because it is strictly less than
 * what a phone can already do by starting a session in an existing folder — and
 * the path rules are create_project's, which are stricter than mkdir's: new or
 * empty, not inside another repository, realpath'd inside the roots. The desk
 * can switch it off with `projects.fromPhone`.
 */
async function createNew(req, res, who) {
    if (who.remote && !fromPhone()) {
        return send(res, 403, {
            error: 'creating projects from the phone is switched off — turn it on in Settings › New projects on the desktop',
            remote: true,
        });
    }
    const body = await readJson(req);
    const dest = await projects.checkTarget(body.path);
    if (dest.problem) return send(res, dest.status, { error: dest.problem, path: dest.path });
    const p = {
        path: dest.path, creates: dest.creates, existing: dest.existing, nested: null,
        allowNested: false, git: body.git !== false, branch: 'main', github: null, files: [],
    };
    try {
        const result = await projects.create(p);
        const made = result.steps.some(s => s.step === 'create folder' && s.ok);
        return send(res, made ? 200 : 409, made ? result : { ...result, error: projects.firstFailure(result) });
    } catch (err) {
        if (err instanceof Refusal) return send(res, err.status, { error: err.message });
        throw err;
    }
}

/** The user's `projects.autoApproveUnder`; empty when it cannot be read. */
function autoApproveUnder() {
    try {
        const list = (prefs.forCwd().projects || {}).autoApproveUnder;
        return Array.isArray(list) ? list : [];
    } catch { return []; }
}

async function body(req, res) {
    try { return (await readJson(req)) || {}; } catch (err) { send(res, 400, { error: err.message }); return null; }
}

function titleOf(sessionId) {
    try {
        const s = index.summary(sessionId);
        return (s && s.title) || null;
    } catch { return null; }
}

/** Where a row added to `sessionId` now goes: the end of its transcript. */
function offsetOf(sessionId) {
    try {
        const rec = index.get(sessionId);
        return rec ? fs.statSync(rec.file).size : 0;
    } catch { return 0; }
}

/** A system row in a session, laid in now and sent to whoever is following it. */
function note(sessionId, event, offset) {
    const row = sessionNotes.record(sessionId, event, { offset });
    if (row && pushTail) { try { pushTail(sessionId, [row]); } catch { /* nobody following */ } }
    return row;
}

/**
 * Start the project's session, as POST /api/sessions would. A Codex prompt that
 * starts with `/` needs Codex's skills for that directory cached first: the
 * process looks a skill up synchronously (bridge/codex/skills.js), and a name
 * it does not know is sent as text.
 */
async function startSession(s, { test }) {
    if (s.runtime === 'codex' && s.prompt.startsWith('/')) {
        try { await require('../codex/skills').list(s.cwd); } catch { /* sent as text, then */ }
    }
    const got = await sessionsRoutes.startOne({
        sessionId: randomUUID(), startIn: s.cwd, worktree: null, prompt: s.prompt, files: [],
        model: s.model, effort: null, mode: s.permissionMode, runtime: s.runtime,
        orchestrator: false, title: s.title, test,
    });
    if (!got.ok) return { ok: false, error: (got.body && got.body.error) || 'could not start it' };
    return { ok: true, sessionId: got.out.sessionId };
}

/**
 * Make what an ask describes, start its session, and leave a row in both
 * sessions saying so. `ask` is `{id, plan, createdBy, sessionId, test, auto?}`.
 */
async function make(ask) {
    // Before the spawn, so the row sorts above the session's first message.
    const ts = new Date(Date.now() - 1).toISOString();
    let result;
    try {
        result = await projects.create(ask.plan, { startSession: (s) => startSession(s, { test: ask.test }) });
    } catch (err) {
        result = { ok: false, path: ask.plan.path, repo: null, sessionId: null,
            steps: [{ step: 'create', ok: false, detail: err.message }] };
    }
    if (result.sessionId) {
        sessionNotes.record(result.sessionId, projects.createdNote(ask, result, ts), { offset: 0 });
    }
    const failed = result.steps.find(s => !s.ok);
    note(ask.sessionId, {
        id: `project-made:${ask.id}`,
        subtype: 'project_created',
        isError: !result.ok,
        to: result.sessionId || null,
        text: `${ask.auto ? 'Created without a card (Settings › New projects)' : 'Created'}: ${ask.plan.path}`
            + `${result.repo ? ` · ${result.repo.url} (${result.repo.visibility})` : ''}`
            + `${result.sessionId ? ` · new session ${result.sessionId}` : ''}`
            + `${failed ? `\n\n${failed.step} failed: ${failed.detail || ''}` : ''}`,
    }, offsetOf(ask.sessionId));
    return result;
}

/** The tool asking. Held until the card is answered, or the tool hangs up. */
async function ask(req, res, who) {
    if (who.remote) return send(res, 403, { error: 'a project can only be asked for on this machine', remote: true });
    const b = await body(req, res);
    if (!b) return;
    const sessionId = typeof b.sessionId === 'string' && b.sessionId ? b.sessionId : null;
    if (!sessionId) return send(res, 400, { error: 'sessionId is required' });

    const runner = pool.get && pool.get(sessionId);
    let p;
    try {
        p = await projects.plan(b, {
            creatorMode: runner ? runner.permissionMode : null,
            knownRuntime: (r) => runtimes.known(r),
            cleanTitle,
        });
    } catch (err) {
        if (err instanceof Refusal) return send(res, err.status, { error: err.message });
        throw err;
    }
    if (tooManyCreates({ peek: true })) {
        return send(res, 429, { error: 'too many sessions started in the last minute — try again shortly' });
    }

    const info = {
        sessionId,
        createdBy: { sessionId, title: titleOf(sessionId) },
        plan: p,
        test: !!(flags && flags.get(sessionId).test),
    };

    // The one relaxation, which only the user can set (`projects` is user-only).
    if (projects.autoApproved(p, autoApproveUnder())) {
        if (tooManyCreates()) return send(res, 429, { error: 'too many sessions started in the last minute — try again shortly' });
        const result = await make({ id: randomBytes(9).toString('base64url'), ...info, auto: true });
        return send(res, 200, { approved: true, auto: true, ...result });
    }

    // Nobody to ask: denied now, unless a push may yet bring somebody — the
    // rule every other ask follows (bridge/push.js holdMs).
    let holdUntil = null;
    if (pool.hasViewer && !pool.hasViewer(sessionId)) {
        const ms = Number(pool.askHoldMs ? pool.askHoldMs(sessionId) : 0) || 0;
        if (!(ms > 0)) return send(res, 200, { denied: true, reason: 'nobody is watching TGXCode to approve it' });
        holdUntil = Date.now() + ms;
    }

    let settled = false;
    const a = projectAsks.open({ ...info, holdUntil }, (result) => {
        settled = true;
        if (!res.writableEnded && !res.destroyed) send(res, 200, result);
    });
    res.on('close', () => { if (!settled) projectAsks.cancel(a.id, 'the agent stopped waiting'); });
}

async function handle(req, res, url, pathname, seg, who) {
    if (seg[1] !== 'projects' || seg.length < 3) return NEXT;

    if (pathname === '/api/projects/ask' && req.method === 'POST') return ask(req, res, who);

    if (pathname === '/api/projects/new' && req.method === 'POST') return createNew(req, res, who);

    if (pathname === '/api/projects/asks' && req.method === 'GET') {
        return send(res, 200, { asks: projectAsks.list(), autoApproveUnder: autoApproveUnder() });
    }

    if (pathname === '/api/projects/check' && req.method === 'GET') {
        const c = await projects.checkTarget(url.searchParams.get('path') || '',
            { allowNested: url.searchParams.get('allowNested') === '1' });
        return send(res, 200, c);
    }

    if (seg[2] === 'asks' && seg.length === 5 && req.method === 'POST') {
        const id = seg[3];
        const verb = seg[4];
        const gone = 'that project ask was already answered or has gone';

        if (verb === 'deny') {
            const a = projectAsks.get(id);
            if (!a) return send(res, 409, { error: gone });
            if (a.busy) return send(res, 409, { error: 'that project is already being created' });
            projectAsks.deny(id, 'denied');
            return send(res, 200, { ok: true });
        }

        if (verb === 'approve') {
            const a = projectAsks.get(id);
            if (!a) return send(res, 409, { error: gone });
            if (who.remote && a.plan.github && a.plan.github.visibility === 'public') {
                return send(res, 403, { error: 'a public GitHub repository can only be approved at the desk', remote: true });
            }
            const refusal = modeRefusal(a.plan.session.permissionMode, who);
            if (refusal) return send(res, 403, { error: refusal, remote: true });
            if (tooManyCreates({ peek: true })) {
                return send(res, 429, { error: 'too many sessions started in the last minute — try again shortly' });
            }
            const claimed = projectAsks.approve(id);
            if (!claimed) return send(res, 409, { error: 'that project is already being created' });
            tooManyCreates();
            const result = await make(claimed);
            projectAsks.finish(id, result);
            return send(res, 200, result);
        }
    }

    return NEXT;
}

module.exports = { init, handle, autoApproveUnder };
