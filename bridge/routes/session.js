'use strict';

// One session's conversation: `/api/sessions/:id` itself (read, delete), and what
// is sent to it and read out of it — `send`, `later`, `handoff`, `stop`,
// `queue`, `permission`, `flags`, attachments, suggestions, tasks, subagents,
// and the images in it.
// The routes about the *directory* it works in are session-workspace.js.
//
// **The split is by `tail`, and nothing else.** Both modules open with the same
// `seg[1] === 'sessions' && seg[2]` guard the one block used to, and every branch
// under it names a different `tail`, so no request can match in both and the
// order between the two files changes nothing.
//
// Refused to a remote caller before it gets here, by remoteRefusal(): `POST
// handoff` and both attachment routes. `send` asks modeRefusal() itself.
// `handoffLimit` is here because the handoff route is its only user; it is one
// per bridge, as it was.
//
// One of the route modules server.js's `api()` asks in turn — see the note above
// ROUTES there for the contract: `handle` returns `NEXT` for a request that is
// not one of its own, and the branches below were moved out of `api()` verbatim,
// so their order, their fall-through and their status codes are what they were.

const changes = require('../changes');
const checkpoints = require('../checkpoints');
const orchestration = require('../orchestration');
const { broadcast, clients, sseSend } = require('../events');
const { openFile } = require('../explorer');
const { HandoffLimit, stateOf: handoffState, wakeFailure, wakes } = require('../handoff');
const handoffMode = require('../handoff-mode');
const { NEXT, readJson, send } = require('../http');
const { MAX_PER_SESSION: MAX_LATER_PER_SESSION } = require('../later');
const { PERMISSION_MODES } = require('../runner');
const runtimes = require('../runtimes');
const { STATUSES: SUGGESTION_STATUSES } = require('../suggestions');
const { blockedBody } = require('./suggestions');
const tasks = require('../tasks');
// Written here, read back by transcript.js. One format, and the two halves of it
// live in one file so they cannot drift apart.
const { handoffEnvelope } = require('../transcript');
const { boundaries } = require('../turn-index');
const {
    attachmentPath, attachmentRefused, receiveAttachment, resolveAttachments,
} = require('./files');
const { laterFields, laterOut, laterPayload } = require('./later');
const { armNext } = require('../later-delivery');
const wakeUps = require('../wakes');
const { archiveStoppedRuns } = require('./session-workspace');
const worktrees = require('../worktrees');
const sessionNotes = require('../session-notes');
const worktreePrep = require('../worktree-prep');
const cfg = require('../config');
const budget = require('../budget');

// What a transcript entry's id looks like. `fromUuid` is spliced into an argv as
// `--resume-session-at=…`'s neighbour, so nothing else gets that far.
// `permissionMode` on `/send` that means "the mode the session is in now".
// Absent still means `auto`, so a client from before this changes nothing.
const KEEP_MODE = 'keep';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// What `/tool-image` will serve. The API accepts these four and nothing else.
const TOOL_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
// An image's key: the sha256 of its bytes, as bridge/image-index.js writes it.
const IMAGE_KEY_RE = /^[0-9a-f]{64}$/;

// Handed over by server.js — see the note above ROUTES there.
let accounts = null;
let flags = null;
let index = null;
let later = null;
let modeRefusal = null;
let normalizeMode = null;
let pool = null;
let prefs = null;
let sessionCwd = null;
let suggestions = null;
let terminals = null;
let standing = null;
let runs = null;
let attempts = null;
let settle = null;
let budgets = null;
let spend = null;

function init(deps) {
    ({
        accounts, flags, index, later, modeRefusal, normalizeMode, pool, prefs, sessionCwd, suggestions, terminals,
        standing, runs, attempts, settle,
    } = deps);
    budgets = deps.budgets || null;
    spend = deps.spend || null;
}

/**
 * What a Steer now came to, for the wire: `steered` is how (`interrupted`,
 * `killed`, `denied`, `queued` or `sent`), `merged` whether it joined a steering
 * message already waiting, and `held` why the queue cannot go yet (or null).
 */
function steeredOut(steered, status) {
    return { steered: steered.how, merged: !!steered.merged,
        held: status.queue.some(q => q.id === steered.entry.id) ? (status.held || null) : null };
}

/** A session's budget for the wire (bridge/budget.js), from spend-index's cache: no IO. */
function budgetOf(sessionId) {
    if (!budgets) return null;
    let out = null;
    try { out = spend ? spend.forSession(index, sessionId) : null; } catch { out = null; }
    return budgets.status(sessionId, out);
}

// The brake on handoffs. One per bridge; see bridge/handoff.js for the two
// windows it keeps and why a loop guard is needed at all.
const handoffLimit = new HandoffLimit();

/**
 * `GET /api/sessions/:id?turns=K`: the last K turns of the transcript, and the
 * index of every turn so the rail can be drawn whole.
 *
 * The point is what this does *not* do: read the rest of the file. A long
 * transcript is megabytes, and parsing and drawing all of it is the lag on
 * opening one. The earlier turns come from `/range` when they are asked for.
 */
/**
 * `{runtime, capabilities}` for a session, which `GET /api/sessions/:id` carries
 * whether or not a process is live. From the runner when there is one; otherwise
 * from the index's summary, which knows a Codex rollout from a Claude transcript.
 */
function runtimeFields(st, summary = null) {
    const runtime = (st && st.runtime) || (summary && summary.runtime) || runtimes.DEFAULT;
    const modes = runtimes.modesOf(runtime);
    return { runtime, capabilities: runtimes.capabilitiesOf(runtime), ...(modes && { modes }),
        agent: runtimes.agentOf(runtime) };
}

/**
 * Refuse a write a session's runtime cannot take: true when it answered the
 * request, false to go ahead.
 *
 * By capability, never by runtime name (D4): `flag` is the capability the route
 * needs, and a runtime that says false for it gets a 409 naming the flag, so a
 * client can tell "this session cannot" from "this request was wrong". A session
 * the index does not know is left to the route, which has its own 404.
 */
function readOnly(res, sessionId, flag) {
    const summary = index.summary(sessionId);
    if (!summary || !summary.capabilities || summary.capabilities[flag] !== false) return false;
    send(res, 409, {
        error: `this ${summary.runtime} session is read-only here; continue it in a terminal`,
        capability: flag, runtime: summary.runtime,
    });
    // True once answered — `send` itself returns nothing, so the caller's
    // `if (readOnly(…)) return` must not lean on what it returns.
    return true;
}

/**
 * A session started in a new worktree and waiting for its setup step, so with
 * nothing written yet (bridge/worktree-prep.js). Answered with what is known
 * rather than a 404, so the window that started it can show the queued message
 * and why it waits. `offset: 0`: the live tail picks the transcript up from its
 * first line. Null for any session that is not held.
 */
function heldPayload(sessionId) {
    const pre = worktreePrep.heldSummary(sessionId);
    if (!pre) return null;
    const held = pool.statuses()[sessionId] || null;
    const rt = runtimeFields(held, null);
    const f = flags.get(sessionId);
    const first = held && held.queue && held.queue[0] && held.queue[0].text;
    return {
        summary: { ...pre, ...rt, ...f,
            title: f.title || (first ? first.split('\n')[0].slice(0, 80) : 'New session'),
            titleSource: f.title ? 'user' : 'none' },
        events: [], offset: 0, ...rt,
        turns: [], window: { start: 0, startTurn: 0 },
        runner: held, suggestions: suggestions.forSession(sessionId), prefs: prefs.forCwd(pre.cwd),
    };
}

function sendWindowed(res, url, sessionId) {
    const idx = index.turns(sessionId);
    if (!idx) {
        const pre = heldPayload(sessionId);
        return pre ? send(res, 200, pre) : send(res, 404, { error: 'session not found' });
    }
    const k = Math.max(1, Math.floor(Number(url.searchParams.get('turns'))) || 1);
    const turns = idx.marks.filter(m => m.kind === 'turn');
    const startTurn = Math.max(0, turns.length - k);
    const start = startTurn > 0 ? turns[startTurn].offset : 0;
    const data = index.readWindow(sessionId, start);
    if (!data) return send(res, 404, { error: 'session not found' });
    const st = pool.statuses()[sessionId];
    return send(res, 200, {
        ...data,
        ...runtimeFields(st, data.summary),
        turns: idx.marks,
        window: { start, startTurn },
        runner: st || null,
        suggestions: suggestions.forSession(sessionId),
        prefs: prefs.forCwd(data.summary && data.summary.cwd),
    });
}

/**
 * The second half of Archive with worktree: remove the worktree the session was
 * in, if the janitor judges it safe with this session left out of the "somebody
 * is in it" test (bridge/worktrees.js). Its cleanup command runs first. A
 * session still mid-turn, waiting on an answer or running background work is
 * not on its way out, so that refuses as `live-session`.
 *
 * @returns {Promise<{path, removed, branchDeleted?, cleanup?, code?, reasons?, error?}>}
 */
async function removeArchivedWorktree(summary) {
    const wt = summary.worktree && summary.worktree.path;
    if (!wt) return { path: null, removed: false, code: 'not-a-worktree', error: 'this session is not in a worktree' };
    const r = pool.get(summary.sessionId);
    if (r && (r.state === 'busy' || r.state === 'starting' || r.hasBackground || r.pendingPermission
        || r.queue.length)) {
        return { path: wt, removed: false, code: 'not-safe', reasons: ['live-session'],
            error: 'the session is still working' };
    }
    // An idle process has nothing to lose, and its directory is about to go.
    if (r) pool._evict(summary.sessionId, r, 'archived');
    try {
        return await worktrees.removeWorktree(summary.projectCwd || wt, wt, {
            sessions: index.list({ includeTest: true, limit: 100_000 }),
            runners: pool.statuses(),
            allow: (p) => cfg.withinRoots(p),
            stopRuns: (p) => runs.stopWorkspace(p),
            except: summary.sessionId,
            // A losing attempt's worktree, once its group has kept another:
            // the janitor's one exception (bridge/attempts.js).
            waive: (p) => !!attempts && attempts.waives(p),
        });
    } catch (err) {
        return { path: wt, removed: false, code: err.code || 'failed', error: err.message,
            reasons: err.reasons || [], ...(err.cleanup ? { cleanup: err.cleanup } : {}) };
    }
}

async function handle(req, res, url, pathname, seg, who) {
    // /api/sessions/:id[/...]
    if (seg[1] === 'sessions' && seg[2]) {
        const sessionId = seg[2];
        const tail = seg[3];

        if (!tail && req.method === 'GET' && url.searchParams.get('turns') !== null) {
            return sendWindowed(res, url, sessionId);
        }

        if (!tail && req.method === 'GET') {
            const data = index.read(sessionId);
            if (!data) {
                const pre = heldPayload(sessionId);
                return pre ? send(res, 200, pre) : send(res, 404, { error: 'session not found' });
            }
            const st = pool.statuses()[sessionId];

            // `?tail=N` sends only the last N events, and says how many it left
            // behind so a client can offer to go and get them.
            //
            // For the desktop this would be pointless — it is on loopback and wants
            // the whole conversation anyway. For a phone it is the difference
            // between opening a long session and not: a 60-turn transcript is
            // ~1,800 events and half a megabyte of JSON, over a relay, before
            // anything appears. Slicing here rather than in the client is the whole
            // point; serializing all of it and then throwing most away would save
            // nothing. `offset` is deliberately left as-is — it is a byte position
            // in the file, so the live tail still resumes correctly from it.
            // What was already done about each suggested follow-up in here.
            // Sent whole rather than per event: it is a handful of keys, and a
            // card that arrives on the live tail — after this payload — still
            // needs to know whether it was acted on in another window.
            const acted = suggestions.forSession(sessionId);

            // The settings in force *for this conversation's directory*. The
            // page was served with the user-level answer before it knew which
            // session it was about to show, and a project may override it — so
            // the answer travels with the transcript it applies to, and lands
            // in the same await the client already does before it draws
            // anything. Fetching it separately would be a race the big payload
            // usually wins and sometimes does not.
            const settings = prefs.forCwd(data.summary && data.summary.cwd);

            // `tail=0` is not "no limit", it is "none of them": everything above
            // without the transcript. That is what a polling client wants for the
            // liveness it cannot get from a stream — runner state, the pending ask,
            // the offset to ask `/since` from — at a few hundred bytes rather than
            // half a megabyte. Spelled out rather than relying on `slice(-0)`,
            // which returns the whole array and would make `tail=0` the most
            // expensive call on this route instead of the cheapest.
            // Read as a string first, because `Number(null)` is 0 and the param
            // being absent must not read as "send none of them" — that is the
            // desktop's call, and it wants the whole conversation.
            const asked = url.searchParams.get('tail');
            const want = asked === null ? null : Number(asked);
            if (want !== null && Number.isFinite(want) && want >= 0
                && data.events.length > want) {
                const dropped = data.events.length - want;
                return send(res, 200, {
                    ...data,
                    ...runtimeFields(st, data.summary),
                    events: want === 0 ? [] : data.events.slice(-want),
                    truncated: { dropped, total: data.events.length },
                    runner: st || null,
                    suggestions: acted,
                    prefs: settings,
                    budget: budgetOf(sessionId),
                });
            }
            return send(res, 200, {
                ...data, ...runtimeFields(st, data.summary), runner: st || null, suggestions: acted,
                prefs: settings, budget: budgetOf(sessionId) });
        }

        // Hard delete. Everywhere else in this app "remove" means archive; this
        // is the one place that means it, so it refuses to guess: a session with
        // a turn in flight is not deleted out from under the turn, because the
        // process would keep writing to an unlinked file and the work would be
        // gone with no transcript to show what happened.
        if (!tail && req.method === 'DELETE') {
            const summary = index.summary(sessionId);
            if (!summary) return send(res, 404, { error: 'session not found' });
            if (readOnly(res, sessionId, 'delete')) return;

            const r = pool.get(sessionId);
            if (r && (r.state === 'busy' || r.state === 'starting')) {
                return send(res, 409, {
                    error: 'a turn is still running — stop it first, then delete',
                });
            }
            await pool.forget(sessionId);
            // The shell was opened on this session's directory and belongs to
            // it; with the session gone there is nothing left to reattach to.
            terminals.closeSession(sessionId);
            // Derived from transcripts that are about to be unlinked, so it goes
            // when they do — the same rule the suggestion cards follow.
            changes.forget(sessionId);
            // Its file checkpoints: the refs in its repository, and the manifest.
            await checkpoints.forgetSession(sessionId).catch(() => 0);

            let removed;
            try { removed = index.remove(sessionId); }
            catch (err) { return send(res, 500, { error: `could not delete: ${err.message}` }); }
            if (!removed) return send(res, 404, { error: 'session not found' });

            // Nothing left to deliver them to. The same rule the changes above
            // follow: what was about this session goes when the session does.
            if (later.forget(sessionId)) broadcast('later-changed', laterPayload());
            if (standing) standing.forget(sessionId);
            orchestration.forget(sessionId);
            sessionNotes.forget(sessionId);

            // Two events: one for windows showing this conversation, which have
            // to leave it, and the ordinary list refresh for everybody else.
            broadcast('session-deleted', { sessionId, title: summary.title });
            broadcast('sessions-changed', { at: Date.now() });
            return send(res, 200, { ok: true, sessionId, ...removed });
        }

        // An earlier stretch of a transcript opened with `?turns=K`. Both ends
        // must be offsets the turn index handed out, so a window never begins
        // halfway through a line — or halfway through a turn.
        if (tail === 'range' && req.method === 'GET') {
            const idx = index.turns(sessionId);
            if (!idx) return send(res, 404, { error: 'session not found' });
            const from = Number(url.searchParams.get('from'));
            const to = Number(url.searchParams.get('to'));
            const ok = boundaries(idx);
            if (!Number.isInteger(from) || !Number.isInteger(to) || from > to
                || !ok.has(from) || !ok.has(to)) {
                return send(res, 400, { error: 'from and to must be turn offsets' });
            }
            const data = index.readWindow(sessionId, from, to);
            if (!data) return send(res, 404, { error: 'session not found' });
            return send(res, 200, { events: data.events, from, to });
        }

        if (tail === 'since' && req.method === 'GET') {
            const delta = index.readSince(sessionId, Number(url.searchParams.get('offset')) || 0);
            if (!delta) return send(res, 404, { error: 'session not found' });
            return send(res, 200, delta);
        }

        // The session's own task list, items and all.
        //
        // The panel is fed by the `task-list` event on the transcript follow, so
        // this route is not what the desktop uses. It is here because SSE is
        // best-effort and polling is the guaranteed path — a Cloudflare quick
        // tunnel delivers zero event bytes in 75 seconds, measured — and a
        // feature reachable only over SSE is a feature a client behind one
        // cannot have. It is also what makes this answerable with curl.
        //
        // Read-only over the user's own files with nothing shelled out, so no
        // remote refusal rule: the same classification as `changes` below.
        if (tail === 'tasks' && req.method === 'GET') {
            const summary = index.summary(sessionId);
            if (!summary) return send(res, 404, { error: 'session not found' });
            const rec = index.get(sessionId);
            // Always 200, even with nothing in it. A session that kept no list
            // and a session that does not exist are different things, and only
            // the second is a 404.
            return send(res, 200, {
                sessionId,
                ...tasks.items(sessionId, rec ? rec.file : null),
            });
        }

        if (tail === 'subagents' && req.method === 'GET') {
            const agents = index.subagents(sessionId);
            if (!agents) return send(res, 404, { error: 'session not found' });
            return send(res, 200, { agents });
        }

        if (tail === 'subagent' && req.method === 'GET') {
            const toolUseId = url.searchParams.get('toolUseId');
            const from = Number(url.searchParams.get('offset')) || 0;
            const data = index.subagent(sessionId, toolUseId, from);
            if (!data) return send(res, 404, { error: 'subagent transcript not found' });
            return send(res, 200, data);
        }

        if (tail === 'output' && req.method === 'GET') {
            const p = url.searchParams.get('path');
            const data = index.persistedOutput(sessionId, p);
            if (!data) return send(res, 404, { error: 'output not available' });
            return send(res, 200, data);
        }

        // An image a tool result carried, as bytes — the event only describes it
        // (`result.images`). Raster types only: an SVG is a document that can
        // run script, and this is served from the app's own origin.
        // Every image in the conversation, deduplicated by content — the Images
        // pane. A list, never the bytes: each entry's `url` is the route below.
        // Open to remote callers like tool-image beside it. See
        // bridge/image-index.js for what counts and docs/api.md for the shape.
        if (tail === 'images' && !seg[4] && req.method === 'GET') {
            const base = `/api/sessions/${encodeURIComponent(sessionId)}/images/`;
            const images = index.images(sessionId, key => base + key);
            if (!images) return send(res, 404, { error: 'session not found' });
            return send(res, 200, { sessionId, images });
        }
        if (tail === 'images' && seg[4] && !seg[5] && req.method === 'GET') {
            const key = seg[4];
            const img = IMAGE_KEY_RE.test(key) ? index.imageBytes(sessionId, key) : null;
            if (!img || !TOOL_IMAGE_TYPES.has(img.mediaType)) {
                return send(res, 404, { error: 'image not available' });
            }
            res.writeHead(200, {
                'Content-Type': img.mediaType,
                'Content-Length': img.data.length,
                'X-Content-Type-Options': 'nosniff',
                // Addressed by its own hash, so the bytes behind a URL can never change.
                'Cache-Control': 'private, max-age=31536000, immutable',
            });
            return res.end(img.data);
        }

        if (tail === 'tool-image' && req.method === 'GET') {
            const n = Number(url.searchParams.get('n') || 0);
            const img = index.toolImage(sessionId, url.searchParams.get('toolUseId'), n);
            if (!img || !TOOL_IMAGE_TYPES.has(img.mediaType)) {
                return send(res, 404, { error: 'image not available' });
            }
            res.writeHead(200, {
                'Content-Type': img.mediaType,
                'Content-Length': img.data.length,
                'X-Content-Type-Options': 'nosniff',
                // A transcript entry is never rewritten, so the bytes behind an
                // id do not change. Private: it is behind the token.
                'Cache-Control': 'private, max-age=86400',
            });
            return res.end(img.data);
        }

        if (tail === 'send' && req.method === 'POST') {
            const body = await readJson(req);
            const text = body.text ? String(body.text).trim() : '';
            // A screenshot with nothing typed under it is a real message — "look at
            // this" is the whole content — so an attachment satisfies this on its own.
            if (!text && !(Array.isArray(body.attachments) && body.attachments.length)) {
                return send(res, 400, { error: 'text or an attachment is required' });
            }

            // Sending is also how a mode changes, so the same refusal applies here
            // as on creation — otherwise a phone could start a session in `auto` and
            // escalate it to bypassPermissions with the next message.
            //
            // Checked before the session is looked up, so that the answer does not
            // depend on whether the session exists: a refusal that 404s for an
            // unknown id and 403s for a real one is a way to ask which ids are real.
            //
            // `"keep"` is the exception: it asks for the mode the session is in now,
            // which cannot be known before the lookup, so it is resolved and refused
            // below it. That answer does depend on the id, but only as `200` does: a
            // keep refused for a session in bypassPermissions is a fact about a
            // session the caller can already see, not a probe for which ids exist.
            const keepMode = body.permissionMode === KEEP_MODE;
            let sendMode = keepMode ? null : normalizeMode(body.permissionMode);
            const sendRefusal = keepMode ? null : modeRefusal(sendMode, who);
            if (sendRefusal) return send(res, 403, { error: sendRefusal, remote: true });

            // Branching from one of your earlier turns. Only ever with `fork`: a
            // cut applied in place would rewrite the history of the transcript the
            // user is looking at, which is exactly what forking exists to avoid.
            // Shape-checked here, before the lookup, for the same reason as the
            // mode above — and because it ends up on an argv.
            const fromUuid = body.fromUuid == null ? null : body.fromUuid;
            if (fromUuid !== null) {
                if (!body.fork) {
                    return send(res, 400, { error: 'fromUuid is only accepted with fork: true' });
                }
                if (typeof fromUuid !== 'string' || !UUID_RE.test(fromUuid)) {
                    return send(res, 400, { error: 'fromUuid must be a uuid' });
                }
            }

            // Steer now (Runner#steer): interrupt the running turn and make this
            // the next one. It acts on the live conversation, so it means nothing
            // alongside a copy — and a fork with it would interrupt the original
            // for a message sent somewhere else.
            const steer = body.steer === true;
            if (steer && (body.fork || fromUuid)) {
                return send(res, 400, { error: 'steer cannot be combined with fork or fromUuid' });
            }

            const summary = index.summary(sessionId);
            if (!summary) return send(res, 404, { error: 'session not found' });
            if (keepMode) {
                // The mode the session is in, read the way /wake reads it: the live
                // process first (it moves when a plan is approved), then the
                // transcript. Held to the same remote rule as a mode sent by name,
                // because keeping bypassPermissions is running a remote turn in it —
                // a phone may not keep what it could not have set.
                const st = pool.statuses()[sessionId];
                sendMode = normalizeMode((st && st.permissionMode) || summary.permissionMode);
                const keepRefusal = modeRefusal(sendMode, who);
                if (keepRefusal) {
                    return send(res, 403, {
                        error: `this session runs in ${sendMode}, which cannot be kept from off this `
                            + 'machine — continue it at the machine itself',
                        remote: true,
                    });
                }
            }
            if (readOnly(res, sessionId, 'send')) return;
            // A copy, or a copy cut at a turn, is a capability of its own: a
            // runtime that can take a message need not be able to branch.
            if (body.fork && readOnly(res, sessionId, 'fork')) return;
            if (fromUuid && readOnly(res, sessionId, 'branchFromTurn')) return;
            // Its account was removed. Said here, before the message is taken, so it
            // stays in the composer while another is picked. A process still running
            // on it is not asked: it is already where it is.
            const running = pool.get(sessionId);
            if (!(running && running.proc)) {
                try { pool.accountIdOf(sessionId, summary.runtime); } catch (err) {
                    if (err.code !== 'account-missing') throw err;
                    return send(res, 409, { error: err.message, code: err.code });
                }
            }
            const cwd = sessionCwd(summary);

            // Where the copy is cut, worked out here rather than taken from the
            // client — see branchPoint. Turn 1 has nothing before it to keep, so a
            // branch from it is a new session, and the web starts one; the bridge
            // says so rather than guessing that that is what was meant.
            let branch = null;
            if (fromUuid) {
                // Read by the session's own runtime (bridge/sessions.js). A Codex
                // fork's history is spread over its parents' rollouts, and its
                // `parent` is then the turn to fork before, not a chain entry.
                const at = index.branchPointOf(sessionId, fromUuid);
                if (!at) {
                    return send(res, 400, { error: 'no turn of yours with that id in this session' });
                }
                if (!at.parent) {
                    return send(res, 400, {
                        error: 'that is the first turn, so there is nothing to keep — start a new session instead',
                    });
                }
                // A turn in progress in this bridge would be retired by the fork
                // below — or, worse, the edited text would queue behind it and be
                // sent to the original as an ordinary message.
                const live = pool.get(sessionId);
                if (live && (live.state === 'busy' || live.state === 'starting')) {
                    return send(res, 409, { error: 'this session is working; stop it or wait before branching' });
                }
                branch = { fromUuid, parent: at.parent, guard: at.last };
            }

            // The client is telling us paths it was told a moment ago; this is what
            // makes that safe. Anything that is not in this session's own attachments
            // directory, or is no longer on disk, is dropped rather than refused —
            // losing the whole message because one staged file was tidied away would
            // be the wrong trade.
            let files;
            try {
                files = resolveAttachments(cwd, body.attachments);
            } catch (err) {
                return send(res, 400, { error: err.message });
            }

            const r = pool.ensure(sessionId, {
                cwd,
                model: body.model || null,
                // Passed as sent: absent keeps the process's effort and null
                // clears it, which `pool.ensure` tells apart.
                effort: body.effort,
                permissionMode: sendMode,
                fork: !!body.fork,
                branch,
            });
            // Awaited when steering: the interrupt is a round trip, and what it
            // came to (`steered`) is the answer.
            const steered = steer ? await r.steer(text, files) : null;
            const entry = steered ? steered.entry : r.send(text, files);
            // Which of the two happened matters to the caller: a message that is
            // still queued is safe on this side and will be handed back if the
            // process dies, so the UI only has to hold on to one that went out.
            const status = r.status();
            return send(res, 200, {
                ok: true, id: entry.id, cwd, fork: !!body.fork, status,
                queued: status.queue.some(q => q.id === entry.id),
                ...(steered && steeredOut(steered, status)),
            });
        }

        // --- the same message, later ---------------------------------------
        // The create half of /api/later, here because a scheduled message is
        // written *against a session* — everything after this is about one
        // message and needs no session in the path. See bridge/later.js.
        if (tail === 'later' && req.method === 'GET') {
            return send(res, 200, { messages: later.forSession(sessionId).map(laterOut) });
        }

        if (tail === 'later' && req.method === 'POST') {
            const body = await readJson(req);
            // Before the session is looked up, so a refused mode does not depend on
            // whether the id is real — `/send`'s order, two routes up.
            const v = laterFields(body, who, { partial: false });
            if (v.error) {
                return send(res, v.status,
                    v.remote ? { error: v.error, remote: true } : { error: v.error });
            }

            const summary = index.summary(sessionId);
            if (!summary) return send(res, 404, { error: 'session not found' });
            if (readOnly(res, sessionId, 'send')) return;

            const row = later.create({
                ...v.fields,
                sessionId,
                cwd: sessionCwd(summary),
                // Copied off the session rather than asked for. It decides which
                // bridge delivers this, and a test session's messages belong to the
                // dev bridge for the same reason the session itself does.
                test: !!summary.test,
            });
            if (!row) {
                return send(res, 409, {
                    error: `that session already has ${MAX_LATER_PER_SESSION} messages `
                        + 'waiting — send or cancel some before scheduling another',
                });
            }
            broadcast('later-changed', laterPayload());
            armNext();
            return send(res, 200, { message: laterOut(row) });
        }

        // --- wake-ups ------------------------------------------------------
        // A session resuming itself later — `wake_me_up` in bridge/mcp.js. Rows in
        // the same store as the messages above (bridge/wakes.js says why), so the
        // chip, the rail badge and `DELETE /api/later/:id` all cover them too;
        // these three are the session-shaped view an agent needs.
        if (tail === 'wake' && !seg[4] && req.method === 'GET') {
            return send(res, 200, { wakes: wakeUps.listWakes(sessionId).map(laterOut) });
        }

        if (tail === 'wake' && !seg[4] && req.method === 'POST') {
            const body = await readJson(req);
            // The wake resumes the session in the mode it runs in, so a remote
            // caller is held to the rule a remote /send is: no starting a
            // bypassPermissions turn from off the machine.
            const st = pool.statuses()[sessionId];
            const summary = index.summary(sessionId);
            const refusal = modeRefusal(normalizeMode((st && st.permissionMode)
                || (summary && summary.permissionMode)), who);
            if (refusal) return send(res, 403, { error: refusal, remote: true });
            if (readOnly(res, sessionId, 'send')) return;
            const out = wakeUps.setWake(sessionId, {
                at: body.at, in: body.in, prompt: body.prompt, reason: body.reason,
            });
            if (out.error) return send(res, out.status, { error: out.error });
            return send(res, 200, { wake: laterOut(out.wake) });
        }

        // Resume at reset: the limit wake bridge/wakes.js sets by itself when
        // `quota.resumeAfterLimit` is on, asked for by hand — the button under a
        // turn that stopped on the usage limit. Replaces the session's one limit
        // wake, so pressing it twice is one wake. The remote rule is /wake's: the
        // wake resumes the session in the mode it runs in.
        if (tail === 'resume-at-reset' && req.method === 'POST') {
            const st = pool.statuses()[sessionId];
            const summary = index.summary(sessionId);
            if (!summary) return send(res, 404, { error: 'session not found' });
            const refusal = modeRefusal(normalizeMode((st && st.permissionMode)
                || (summary && summary.permissionMode)), who);
            if (refusal) return send(res, 403, { error: refusal, remote: true });
            if (readOnly(res, sessionId, 'send')) return;
            const r = pool.get(sessionId);
            const usageLimit = r && r.lastResult && r.lastResult.usageLimit;
            if (!usageLimit) {
                return send(res, 409, { error: 'the last turn here did not stop on the usage limit' });
            }
            const out = wakeUps.setLimitWake(sessionId, usageLimit, { manual: true });
            // setLimitWake broadcasts `later-changed` and re-arms the clock.
            if (out.error) return send(res, out.status, { error: out.error });
            return send(res, 200, { wake: laterOut(out.wake) });
        }

        // One by id, or every one this session has. Only this session's: an id
        // that belongs to another session is a 404 here, not a cancel.
        if (tail === 'wake' && req.method === 'DELETE') {
            const n = wakeUps.cancelWakes(sessionId, seg[4] || null);
            if (seg[4] && !n) return send(res, 404, { error: 'no pending wake-up with that id on this session' });
            return send(res, 200, { ok: true, cancelled: n });
        }

        // --- handoff -------------------------------------------------------
        // One session telling another something it needs to know, and waking it
        // to deal with it. Reached by `message_session` in bridge/mcp.js.
        //
        // **The wake needed no new machinery.** `pool.ensure` already spawns
        // `claude --resume` when there is no process, so /send has been able to
        // do this since it existed; what was missing was an address an agent
        // could use, since Claude Code's peer names only exist while a process
        // does. So this is /send with four differences, and each is the reason it
        // is not a flag on /send:
        //
        //   * the mode is the user's setting first and the caller's second.
        //     `handoff` in prefs picks a policy per recipient type — the sender
        //     chooses, plan is forced, or the mode is never touched — and the
        //     sender's `permissionMode` (absent: `inherit`) counts only under
        //     the first, capped at its own mode and never `bypassPermissions`.
        //     Shipped so that a woken session still comes back with a plan
        //     rather than editing a checkout nobody is watching. See
        //     bridge/handoff-mode.js.
        //   * refusals a person would never hit. Handing work to yourself, and
        //     handing it to a session running in a terminal, which /send only
        //     discovers by failing a spawn.
        //   * a rate limit, because the sender is a model and the recipient can
        //     send back. See bridge/handoff.js.
        //   * the message is wrapped, so it renders as work arriving rather than
        //     as something the user typed. See handoffEnvelope in transcript.js.
        //
        // Local callers only — see remoteRefusal.
        if (tail === 'handoff' && req.method === 'POST') {
            const body = await readJson(req);
            const text = body.text ? String(body.text).trim() : '';
            const from = body.from ? String(body.from) : null;
            if (!text) {
                return send(res, 400, {
                    error: 'text is required — say what the other session needs to know.',
                });
            }
            const requested = body.permissionMode == null || body.permissionMode === ''
                ? 'inherit' : String(body.permissionMode);
            if (!handoffMode.REQUESTS.includes(requested)) {
                return send(res, 400, {
                    error: `permissionMode must be one of ${handoffMode.REQUESTS.join(', ')} — `
                        + 'or leave it out, which is inherit: the other session keeps its mode.',
                });
            }

            // Before the lookup, as on /send: an answer that depends on whether
            // the session exists is a way to ask which ids are real.
            if (from && from === sessionId) {
                return send(res, 400, {
                    error: 'that is this session. A handoff is for telling another session '
                        + 'something; write it in your own reply instead.',
                });
            }

            const summary = index.summary(sessionId);
            if (!summary) {
                return send(res, 404, {
                    error: 'no session with that id. Use list_sessions to get one — the id '
                        + 'has to come from there, not from a name or a title.',
                });
            }
            if (readOnly(res, sessionId, 'send')) return;

            // A session held by a terminal, VS Code, or a background agent. Said
            // here rather than left to the spawn, which would fail with the same
            // reason a few seconds later and after a process had been started.
            const st = pool.statuses()[sessionId] || null;
            if (handoffState(summary, st) === 'elsewhere') {
                return send(res, 409, {
                    error: 'that session is running somewhere else — a terminal, or a '
                        + 'background agent — so it cannot be resumed from here. Two writers '
                        + 'cannot append to one transcript. Pick another session, or say what '
                        + 'you found in your reply.',
                });
            }

            const refusal = handoffLimit.refuse(from, sessionId);
            if (refusal) return send(res, 429, { error: refusal });

            const sender = from ? index.summary(from) : null;
            const cwd = sessionCwd(summary);
            // Read before ensure(), which is about to change the answer.
            const woke = wakes(st);

            // The sender's own mode is its ceiling: its live process's if it has
            // one — it is mid-turn, calling the tool — else the one it was last
            // seen in. Neither, and the ceiling is plan (handoff-mode.js).
            const senderSt = from ? pool.statuses()[from] || null : null;
            const senderMode = (senderSt && senderSt.permissionMode)
                || (sender && sender.permissionMode) || null;
            // What it runs in now, as wakes.js reads it for a wake. Passed to
            // ensure() explicitly even when nothing changes, because a session with
            // no runner and no mode given would start in `auto`.
            const current = normalizeMode((st && st.permissionMode) || summary.permissionMode);
            const decision = handoffMode.resolve({
                setting: prefs.forCwd().handoff,
                recipient: handoffMode.recipientKind(summary, st),
                current, requested, senderMode,
                // `busy` exactly as pool.ensure reads it: the one state in which
                // it leaves the runner as it is and queues the message.
                busy: !!(st && st.state === 'busy'),
            });
            const note = handoffMode.noteFor(decision);
            // A backstop: this route is local-only already (server.js), so the
            // remote pair never reaches here, and the cap keeps bypass out.
            const modeRefused = decision.changed ? modeRefusal(decision.after, who) : null;
            if (modeRefused) return send(res, 403, { error: modeRefused, remote: true });

            const r = pool.ensure(sessionId, { cwd, permissionMode: decision.after });
            const entry = r.send(handoffEnvelope({
                text,
                // Provenance, not authority. The id is whatever the sending
                // session was started as, so a session that later forked reports
                // the one it began with — which is why nothing downstream trusts
                // this to find a session, and why an unknown `from` is carried
                // through rather than refused.
                fromId: from,
                fromTitle: sender ? sender.title : null,
                fromProject: sender ? sender.projectName : null,
                title: body.title ? String(body.title).trim() : null,
                mode: decision.after,
                modeNote: note,
            }), [], { origin: 'handoff' });
            // A handoff that never landed must not be reported as delivered. The
            // sender is about to finish its turn and tell the user it passed the
            // work on; there is nobody to hand the message back to. So when the
            // send is what started the process, wait briefly to see whether it
            // started. See wakeFailure.
            if (woke) {
                const failure = await wakeFailure(r);
                if (failure) {
                    return send(res, 502, {
                        error: `that session could not be resumed, so nothing was delivered. `
                            + `${failure.message} Say what you found in your reply instead, and `
                            + 'mention that the handoff did not go through.',
                    });
                }
            }

            const status = r.status();
            return send(res, 200, {
                ok: true, id: entry.id, sessionId, cwd, woke, status,
                queued: status.queue.some(q => q.id === entry.id),
                mode: {
                    recipient: decision.recipient, policy: decision.policy,
                    requested: decision.requested, before: decision.before,
                    after: decision.after, changed: decision.changed,
                    reason: decision.reason, note,
                },
            });
        }

        // --- attachments ---------------------------------------------------
        // A file pasted or dropped onto the composer. Written before the message is
        // sent rather than with it: the strip shows real files with real names, the
        // send stays a small JSON POST, and a staged file survives a reload because
        // it is already on disk. See bridge/attachments.js for where it lands.
        //
        // The session in the path is only ever a way of naming a working directory —
        // that is the whole of what decides where the file goes. POST /api/attachments
        // is the same route for a composer that has no session to name yet, and the
        // two share everything from the cwd onward.
        if (tail === 'attachments' && !seg[4] && req.method === 'POST') {
            const name = url.searchParams.get('name');
            if (attachmentRefused(req, res, name, who)) return;

            const summary = index.summary(sessionId);
            if (!summary) return send(res, 404, { error: 'session not found' });
            if (readOnly(res, sessionId, 'send')) return;

            return receiveAttachment(req, res, sessionCwd(summary), name, who);
        }

        // Open a staged or sent attachment in whatever Windows opens that kind of
        // file with. The path comes from the client, so it is re-derived against this
        // session's own attachments directory before anything is launched — this is
        // the one route here that hands a path to another program.
        if (tail === 'attachments' && seg[4] === 'open' && req.method === 'POST') {
            const summary = index.summary(sessionId);
            if (!summary) return send(res, 404, { error: 'session not found' });
            const cwd = sessionCwd(summary);
            const body = await readJson(req);

            const file = attachmentPath(cwd, body.path);
            if (!file) {
                return send(res, 404, {
                    error: 'that file is not one of this session\'s attachments',
                });
            }
            const out = await openFile(file);
            return send(res, out.ok ? 200 : 502, { ...out, file });
        }

        // --- open: bring the desktop window to this session ---------------------
        // What `tgx open <id>` asks for. Sent only to desktop windows (`shell=1`
        // on /api/events), which raise themselves and open the conversation.
        // `delivered` is how many there were; 0 leaves the caller to open the
        // page some other way. Local only: from a phone it would raise a window
        // nobody is in front of.
        if (tail === 'open' && req.method === 'POST') {
            if (who.remote) {
                return send(res, 403, { error: 'opening a desktop window is only for this machine', remote: true });
            }
            if (!index.summary(sessionId)) return send(res, 404, { error: 'session not found' });
            let delivered = 0;
            for (const c of clients.values()) {
                if (!c.shell) continue;
                sseSend(c, 'open-session', { sessionId });
                delivered++;
            }
            return send(res, 200, { sessionId, delivered, url: `/#/session/${sessionId}` });
        }

        // --- budget ------------------------------------------------------------
        // Set, raise or clear what this session may spend (bridge/budget.js).
        // A change re-arms a tripped budget. Open to a remote caller, as send
        // and stop are: a phone that may start turns may also cap them.
        if (tail === 'budget' && req.method === 'PUT') {
            if (!budgets) return send(res, 503, { error: 'budgets are not available' });
            const summary = index.summary(sessionId);
            if (!summary) return send(res, 404, { error: 'session not found' });
            const body = await readJson(req);
            if (!body || typeof body !== 'object' || !('budget' in body)) {
                return send(res, 400, { error: 'send {budget: {usd} | {tokens} | null}' });
            }
            const v = budget.parseBudget(body.budget);
            if (v.error) return send(res, 400, { error: v.error });
            const runtime = summary.runtime || runtimes.DEFAULT;
            const unfit = budget.fitsRuntime(v.budget, runtime);
            if (unfit) return send(res, 400, { error: unfit });
            const limit = budget.limitFor(v.budget, runtime);
            let out = null;
            if (limit && spend) {
                try { out = await spend.refreshSession(index, sessionId); } catch { out = null; }
            }
            budgets.set(sessionId, limit, {
                source: { kind: 'session', id: sessionId, title: summary.title || null },
                // What it had already spent does not count against a new budget.
                baseline: out ? budget.spentOf(out.totals, limit) : 0,
            });
            const status = budgets.status(sessionId, out);
            // Re-armed or cleared: whatever was held for the budget can go now.
            if (!budgets.isHeld(sessionId)) pool.release(sessionId);
            broadcast('session-budget', { sessionId, budget: status });
            return send(res, 200, { sessionId, budget: status });
        }

        if (tail === 'stop' && req.method === 'POST') {
            const r = pool.get(sessionId);
            if (!r) return send(res, 404, { error: 'no live process for this session' });
            const body = await readJson(req);
            // Soft by default: ask the turn to stop rather than killing it, so
            // the session stays resumable. `hard` is the escalation, and the
            // answer says which one actually happened because the outcomes
            // differ enough for the user to care. `spareBackground` leaves
            // background subagents and commands running, for a client that
            // offers their own stop (`background/stop` below); a client that
            // does not send it keeps the stop it always had, which ends them.
            const out = await r.stop({ hard: !!body.hard, spareBackground: body.spareBackground === true });
            // Whatever was still queued never reached the process, so it goes
            // back to the composer rather than into the bin.
            return send(res, 200, { ...out, dropped: out.dropped.map(q => q.text) });
        }

        // --- move a script's subagent to the background ----------------------
        // A Code Mode script that awaits a subagent holds the turn until it
        // ends; this is Ctrl+B for it (Runner#moveToBackground). Open to a
        // remote caller, as Stop is, and gentler: nothing ends.
        // --- stop background tasks ------------------------------------------
        // The per-task stop that lets Stop and Steer now spare them
        // (Runner#stopBackground): every background task, or the one `taskId`
        // names. Open to a remote caller, as Stop is.
        if (tail === 'background' && seg[4] === 'stop' && req.method === 'POST') {
            const r = pool.get(sessionId);
            if (!r) return send(res, 404, { error: 'no live process for this session' });
            if (typeof r.adapter.stopTask !== 'function') {
                return send(res, 409, { error: 'this runtime cannot stop a background task' });
            }
            const body = await readJson(req);
            const taskId = body && typeof body.taskId === 'string' ? body.taskId : null;
            if (![...r.background.keys()].some(id => !taskId || id === taskId)) {
                return send(res, 409, { error: taskId ? 'no such background task is running'
                    : 'no background task is running' });
            }
            const stopped = await r.stopBackground({ taskId });
            return send(res, 200, { stopped });
        }

        if (tail === 'background' && !seg[4] && req.method === 'POST') {
            const r = pool.get(sessionId);
            if (!r) return send(res, 404, { error: 'no live process for this session' });
            if (typeof r.adapter.background !== 'function') {
                return send(res, 409, { error: 'this runtime cannot move a task to the background' });
            }
            const body = await readJson(req);
            const taskId = body && typeof body.taskId === 'string' ? body.taskId : null;
            if (!r.foregroundAgents().some(([id]) => !taskId || id === taskId)) {
                return send(res, 409, { error: taskId ? 'no such subagent is waiting in the foreground'
                    : 'no subagent is waiting in the foreground' });
            }
            const moved = await r.moveToBackground({ taskId, why: 'user' });
            return send(res, 200, { moved });
        }

        // --- the account it runs on ----------------------------------------
        // Kept with the session and used from its next start. A live process is
        // replaced as for a model change: now if it is free, otherwise when its turn
        // and its background work have ended. The conversation carries on, because the
        // accounts share their transcripts. Open to a remote caller, like the model.
        if (tail === 'account' && req.method === 'POST') {
            const body = await readJson(req);
            const summary = index.summary(sessionId);
            if (!summary) return send(res, 404, { error: 'session not found' });
            const runtime = summary.runtime || runtimes.DEFAULT;
            let account;
            try { account = accounts.require(body.account, runtime); } catch (err) {
                return send(res, 400, { error: err.message, code: err.code });
            }
            flags.set(sessionId, { account: account.id === runtime ? null : account.id });
            const live = pool.get(sessionId);
            let applied = 'now';
            const there = live && live.proc && live.account === account.id;
            if (!there && !pool.recycle(sessionId)) applied = 'after-turn';
            broadcast('sessions-changed', { at: Date.now() });
            return send(res, 200, { sessionId, account: account.id, applied });
        }

        // --- restart the process -------------------------------------------
        // A fresh `claude --resume` in place of the live one, so a session
        // picks up tools TGXCode gained since it started — see pool.restart.
        // The refusals are moveToCheckout's: a turn or a pending card is never
        // cut short, and background work only with `force`. Open to a remote
        // caller, as Resume is: it starts nothing that was not already running.
        if (tail === 'restart' && req.method === 'POST') {
            const body = await readJson(req);
            const summary = index.summary(sessionId);
            if (!summary) return send(res, 404, { error: 'session not found' });
            const r = pool.get(sessionId);
            if (!r || !r.proc) {
                return send(res, 200, { ok: true, restarted: false, status: r ? r.status() : null });
            }
            if (r.state === 'busy' || r.state === 'starting' || r.pendingPermission) {
                return send(res, 409, {
                    error: 'it is in the middle of a turn — wait for the turn to finish, or stop it first',
                    busy: true,
                });
            }
            if (r.hasBackground && !body.force) {
                const n = r.background.size;
                return send(res, 409, {
                    error: `${n} background task${n === 1 ? ' is' : 's are'} still running in it, `
                        + 'and restarting ends its process, which stops them. Send force to restart it anyway.',
                    background: n,
                });
            }
            const fresh = pool.restart(sessionId, sessionCwd(summary));
            return send(res, 200, { ok: true, restarted: true, status: fresh.status() });
        }

        // --- the send queue ------------------------------------------------
        // Messages waiting behind the turn in flight. They live in the runner, so
        // there is nothing to read when no process is live — that is an empty
        // queue, not an error.
        if (tail === 'queue') {
            const r = pool.get(sessionId);
            const qid = seg[4];

            if (req.method === 'GET') {
                const st = r && r.status();
                return send(res, 200, { queue: st ? st.queue : [], status: st || null });
            }

            if (req.method === 'DELETE' && qid) {
                if (!r) return send(res, 404, { error: 'nothing is queued for this session' });
                // Awaited: a message already handed to the running turn is taken
                // back from the CLI's own queue, which is a round trip.
                const removed = await r.dequeue(qid);
                // Already read by the turn, or written as one: it cannot be taken
                // back, and saying so beats silently doing nothing.
                if (!removed) return send(res, 409, { error: 'that message has already been sent' });
                return send(res, 200, { ok: true, removed, status: r.status() });
            }

            if (req.method === 'DELETE') {
                if (!r) return send(res, 200, { ok: true, dropped: [] });
                const dropped = await r.clearQueue();
                return send(res, 200, { ok: true, dropped, status: r.status() });
            }

            // Steer now with a message that is already waiting: the chip's action.
            // Open to a remote caller, as sending is; it changes no mode.
            if (req.method === 'POST' && qid && seg[5] === 'steer') {
                if (!r) return send(res, 404, { error: 'nothing is queued for this session' });
                if (readOnly(res, sessionId, 'send')) return;
                if (!r.queue.some(q => q.id === qid)) {
                    return send(res, 404, { error: 'no waiting message with that id' });
                }
                const steered = await r.promote(qid);
                // Handed to the running turn, and read before the CLI would give
                // it back: there is nothing left to move.
                if (!steered) return send(res, 409, { error: 'that message has already been sent' });
                const status = r.status();
                return send(res, 200, {
                    ok: true, id: steered.entry.id, status,
                    queued: status.queue.some(q => q.id === steered.entry.id),
                    ...steeredOut(steered, status),
                });
            }

            if (req.method === 'POST' && qid === 'reorder') {
                if (!r) return send(res, 404, { error: 'nothing is queued for this session' });
                const body = await readJson(req);
                if (!Array.isArray(body.ids)) return send(res, 400, { error: 'ids must be an array' });
                r.reorder(body.ids.map(String));
                return send(res, 200, { ok: true, status: r.status() });
            }
        }

        // Answer a pending approval. The runner owns the reply channel, so all
        // this does is hand the decision over and let it write.
        if (tail === 'permission' && req.method === 'POST') {
            const r = pool.get(sessionId);
            if (!r) return send(res, 404, { error: 'no live process for this session' });
            const body = await readJson(req);
            // `choice` names one of the ask's own `decisions` (a runtime that
            // offers a list, rather than allow and deny) and says the decision by
            // itself; `decision` is still required without one, and still works
            // with one of those asks — the runner maps it onto the list.
            const choice = typeof body.choice === 'string' && body.choice ? body.choice : null;
            const decision = String(body.decision || '');
            if (!choice && !['allow', 'allow-always', 'deny'].includes(decision)) {
                return send(res, 400, { error: 'decision must be allow, allow-always or deny' });
            }
            // A plan and a question answer over the same route: the extras are
            // what make them more than yes or no — which mode an approved plan
            // continues in, what to tell the model when it is turned down, and
            // the answers themselves.
            const out = r.answerPermission(String(body.requestId || ''), choice ? null : decision, {
                choice,
                updatedInput: body.updatedInput && typeof body.updatedInput === 'object'
                    ? body.updatedInput : null,
                answers: body.answers && typeof body.answers === 'object' ? body.answers : null,
                feedback: typeof body.feedback === 'string' ? body.feedback : '',
                mode: PERMISSION_MODES.includes(body.mode) ? body.mode : null,
                // An elicitation's form values, checked against its fields by the
                // runner, and `cancel` for "put it away without choosing".
                content: body.content && typeof body.content === 'object' && !Array.isArray(body.content)
                    ? body.content : undefined,
                action: body.action === 'cancel' || body.action === 'decline' ? body.action : undefined,
            });
            // 409 rather than 500: losing the race with another window is an
            // ordinary outcome, not a failure. 400 for an answer the ask could
            // never take — a choice it did not offer, or a decision with no
            // equivalent in its list.
            return send(res, out.ok ? 200 : out.invalid ? 400 : 409, out);
        }

        if (tail === 'flags' && req.method === 'POST') {
            const body = await readJson(req);
            // **Archive with worktree.** Removing a directory is the janitor's
            // decision and never a remote caller's (`POST /api/worktrees/remove`),
            // so asking for it here is refused remotely before anything is
            // archived. Only alongside `archived: true`.
            const wantRemove = body.removeWorktree === true;
            if (wantRemove && who.remote) {
                return send(res, 403, { error: 'worktrees can only be removed at the machine they live on', remote: true });
            }
            if (wantRemove && body.archived !== true) {
                return send(res, 400, { error: 'removeWorktree goes with archived: true' });
            }
            const summary = index.summary(sessionId);
            if (!summary) return send(res, 404, { error: 'session not found' });
            // Snooze: `{until: ms|null}` puts it aside, `null` wakes it. Checked
            // before anything is written, so a bad one changes nothing.
            const snoozeAsked = body.snooze !== undefined;
            if (snoozeAsked && body.snooze !== null) {
                const until = body.snooze && typeof body.snooze === 'object' ? body.snooze.until : undefined;
                if (!(until === null || (Number.isFinite(until) && until > Date.now()))) {
                    return send(res, 400, { error: 'snooze.until must be a time in the future (epoch ms) or null' });
                }
                const archivedAfter = typeof body.archived === 'boolean' ? body.archived : summary.archived;
                if (archivedAfter) return send(res, 409, { error: 'an archived session cannot be snoozed' });
            }
            if (body.autoSettle !== undefined && body.autoSettle !== null && body.autoSettle !== 'never') {
                return send(res, 400, { error: "autoSettle is 'never' or null" });
            }
            const next = flags.set(sessionId, {
                pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
                archived: typeof body.archived === 'boolean' ? body.archived : undefined,
                test: typeof body.test === 'boolean' ? body.test : undefined,
                // A string names the session and `null` or `""` clears the name.
                title: (typeof body.title === 'string' || body.title === null) ? body.title : undefined,
            });
            if (body.autoSettle !== undefined) flags.setAutoSettle(sessionId, body.autoSettle);
            if (snoozeAsked) {
                if (body.snooze === null) settle.wakeByHand(sessionId);
                else settle.snooze(sessionId, body.snooze.until);
            }
            const stopped = next.archived ? archiveStoppedRuns(summary) : 0;
            const removed = wantRemove ? await removeArchivedWorktree(summary) : undefined;
            broadcast('sessions-changed', { at: Date.now() });
            // `title` is the name the session now shows, not the flag: with the
            // name cleared, that is whatever the transcript or schedule calls it,
            // which the caller has no other cheap way to learn.
            const after = index.summary(sessionId) || summary;
            return send(res, 200, {
                ok: true, sessionId, ...next,
                // As the row now shows it: a Codex thread Codex archived is
                // archived with no flag of ours saying so.
                archived: after.archived,
                title: after.title, titleSource: after.titleSource,
                snoozed: after.snoozed || null, settled: after.settled || null,
                autoSettle: after.autoSettle || null,
                runsStopped: stopped,
                ...(removed !== undefined ? { worktree: removed } : {}),
            });
        }

        // Just the decisions, for a client that has the conversation already and
        // only needs to know what moved. Refetching the whole transcript to
        // learn that one card was dismissed would be megabytes for two fields.
        if (tail === 'suggestions' && !seg[4] && req.method === 'GET') {
            if (!index.summary(sessionId)) return send(res, 404, { error: 'session not found' });
            return send(res, 200, { sessionId, suggestions: suggestions.forSession(sessionId) });
        }

        // What you did about one suggested follow-up.
        //
        // The suggestion itself is never written here — it is a tool call in the
        // transcript and stays the only copy. This records the *decision*, which
        // is the one part of it that is yours: `started`, with the session it
        // produced so the card can become a link, or `dismissed`. Posting with no
        // status takes the decision back and the card offers itself again, which
        // matters because dismiss is the easy one to hit by accident.
        //
        // Broadcast, so a second window showing the same conversation stops
        // offering something that has already been started.
        if (tail === 'suggestions' && seg[4] && req.method === 'POST') {
            const summary = index.summary(sessionId);
            if (!summary) return send(res, 404, { error: 'session not found' });
            const toolUseId = seg[4];
            const body = await readJson(req);
            const status = body.status == null ? null : String(body.status);

            if (status === null) {
                suggestions.clear(sessionId, toolUseId);
                broadcast('suggestion-changed', { at: Date.now(), sessionId, toolUseId });
                return send(res, 200, { ok: true, sessionId, toolUseId, status: null });
            }
            if (!SUGGESTION_STATUSES.has(status)) {
                return send(res, 400, {
                    error: `status must be one of ${[...SUGGESTION_STATUSES].join(', ')}, `
                        + 'or absent to undo',
                });
            }
            // `ifOpen` makes this a claim rather than an overwrite: refused when
            // a decision is already recorded. It is how an agent takes a task up
            // inside its own session (`start_task` as a subagent) without the
            // read-then-write gap in which a second run takes it too.
            const prior = suggestions.forSession(sessionId)[toolUseId];
            if (body.ifOpen && prior) {
                return send(res, 409, {
                    error: `that task is already ${prior.status}`
                        + (prior.startedId ? ` (session ${prior.startedId})` : ''),
                    status: prior.status,
                    startedId: prior.startedId,
                });
            }
            // A claim on a task that waits on unfinished work is refused too,
            // naming it, unless `force` — the start route's guard, here for
            // `start_task` as a subagent. Only on a claim: a person setting a
            // status from the card is not taking the task up.
            if (body.ifOpen && status === 'started' && !body.force) {
                const task = index.listSuggestions({ session: sessionId, includeTest: true })
                    .find(t => t.id === toolUseId);
                if (task && task.blocked) return send(res, 409, blockedBody(task));
            }
            const next = suggestions.set(sessionId, toolUseId, {
                status,
                startedId: typeof body.startedId === 'string' ? body.startedId : null,
                via: typeof body.via === 'string' ? body.via : null,
                note: typeof body.note === 'string' ? body.note : null,
            });
            broadcast('suggestion-changed', { at: Date.now(), sessionId, toolUseId });
            return send(res, 200, { ok: true, sessionId, toolUseId, ...next });
        }
    }

    return NEXT;
}

module.exports = { init, handle, removeArchivedWorktree };
