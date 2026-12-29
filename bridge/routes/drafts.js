'use strict';

// `/api/drafts`: a session set up but not started — everything `POST /api/sessions`
// takes, held in a file until you press Start. The store is bridge/drafts.js.
//
// `draftOut`, `draftsPayload` and `draftFields` came with the routes.
// `draftsPayload` is lent to sessions.js and schedules.js, which both consume a
// draft and have to tell the windows it went — and to orchestrators.js, which
// consumes one by handing it to an orchestrator as a task, and gives one back. `draftFields` asks modeRefusal()
// at *write* time, so a phone cannot stash a draft it would not be allowed to start.
//
// One of the route modules server.js's `api()` asks in turn — see the note above
// ROUTES there for the contract: `handle` returns `NEXT` for a request that is
// not one of its own, and the branches below were moved out of `api()` verbatim,
// so their order, their fall-through and their status codes are what they were.

const { MAX_DRAFTS } = require('../drafts');
const { broadcast } = require('../events');
const { NEXT, readJson, send } = require('../http');
const { resolveWorkdir } = require('../runner');
const { projectName } = require('../sessions');
const runtimes = require('../runtimes');
const { settled } = require('../minted');

// Handed over by server.js — see the note above ROUTES there.
let CREATE_LIMIT = null;
let accounts = null;
let drafts = null;
let flags = null;
let index = null;
let modeRefusal = null;
let normalizeMode = null;
let pool = null;
let tooManyCreates = null;

function init(deps) {
    ({
        CREATE_LIMIT, accounts, drafts, flags, index, modeRefusal, normalizeMode, pool, tooManyCreates,
    } = deps);
}

/**
 * A draft as it goes out on the wire: the stored row plus the project label.
 *
 * Derived here rather than in the store and rather than in each client, so that
 * the desktop, the phone and the Android app cannot come to three different
 * answers about which project a directory belongs to. It is the same
 * `projectName` the rail and the session list use.
 */
function draftOut(draft) {
    return { ...draft, projectName: projectName(draft.cwd) };
}

/** The whole list, which is both the GET body and the SSE payload. */
function draftsPayload() {
    const rows = drafts.list().map(draftOut);
    return { at: Date.now(), drafts: rows, counts: { total: rows.length } };
}

/**
 * Validate what a draft write is asking for, exactly as a create would.
 *
 * The point of checking at *write* time is that a draft you cannot start is
 * worse than a refused save: it sits on the board looking ready and fails every
 * time you press Start. So the directory has to exist and be inside the roots
 * here too — `resolveWorkdir` is the same function `pool.create` calls, so the
 * two cannot disagree — and a remote caller is refused the two modes it is
 * refused on creation, or a phone could stash a `bypassPermissions` draft it is
 * not allowed to run.
 *
 * `partial` is PATCH: a field absent from the body is left alone rather than
 * validated as missing. `cwd` comes back expanded, which is what gets stored, so
 * a `~` typed into the dialog means the same thing a shell would make of it.
 *
 * `requireCwd` and `requirePrompt` are for bridge/routes/templates.js, whose rows
 * may leave either blank — a template for "any project" has no directory, and one
 * that only sets a model and a mode has no message. Both default to true, so a
 * draft is checked exactly as it always was. Left out, `cwd` is stored as null
 * and `prompt` as ''.
 *
 * @returns {{fields: object} | {error: string, status: number, remote?: boolean}}
 */
function draftFields(body, who, { partial, requireCwd = true, requirePrompt = true }) {
    const fields = {};

    if (!partial || body.cwd !== undefined) {
        if (!body.cwd) {
            if (requireCwd) return { error: 'cwd is required', status: 400 };
            fields.cwd = null;
        } else try {
            fields.cwd = resolveWorkdir(String(body.cwd));
        } catch (err) {
            return { error: err.message, status: 400 };
        }
    }

    if (!partial || body.prompt !== undefined) {
        const prompt = body.prompt && String(body.prompt).trim();
        if (!prompt && requirePrompt) return { error: 'prompt is required', status: 400 };
        fields.prompt = prompt || '';
    }

    if (!partial || body.permissionMode !== undefined) {
        const mode = normalizeMode(body.permissionMode);
        const refusal = modeRefusal(mode, who);
        if (refusal) return { error: refusal, status: 403, remote: true };
        fields.permissionMode = mode;
    }

    // Which CLI to start it on, refused here as `POST /api/sessions` refuses it, so
    // a draft cannot be saved for a runtime it could never be started on. Absent
    // is Claude, as it always was.
    if (!partial || body.runtime !== undefined) {
        const runtime = body.runtime == null || body.runtime === '' ? runtimes.DEFAULT : String(body.runtime);
        if (!runtimes.known(runtime)) return { error: `unknown runtime: ${runtime}`, status: 400 };
        fields.runtime = runtime;
    }

    // The account it starts on. Absent or empty is the runtime's default on the day;
    // whether it fits the runtime is asked where both are known (Accounts#fitPick).
    if (!partial || body.account !== undefined) {
        if (body.account != null && typeof body.account !== 'string') return { error: 'account must be an id', status: 400 };
        fields.account = body.account || null;
    }

    // The two that mean "no choice made" when empty, rather than being invalid.
    if (!partial || body.model !== undefined) fields.model = body.model || null;
    if (!partial || body.effort !== undefined) fields.effort = body.effort || null;
    if (!partial || body.title !== undefined) fields.title = body.title || null;
    if (!partial || body.test !== undefined) fields.test = !!body.test;

    return { fields };
}

async function handle(req, res, url, pathname, seg, who) {
    // ── drafts ───────────────────────────────────────────────────────────
    //
    // A session set up but not started. Everything `POST /api/sessions` takes,
    // held in a file until you press Start — see bridge/drafts.js.
    //
    // All five in one block rather than split between the reading and writing
    // halves of this file: it is a small, self-contained surface and the write
    // routes are only interesting next to the read one.
    if (seg[1] === 'drafts') {
        if (!seg[2] && req.method === 'GET') {
            return send(res, 200, draftsPayload());
        }

        if (!seg[2] && req.method === 'POST') {
            const body = await readJson(req);
            const v = draftFields(body, who, { partial: false });
            if (v.error) {
                return send(res, v.status,
                    v.remote ? { error: v.error, remote: true } : { error: v.error });
            }
            const unfit = accounts.fitPick(v.fields);
            if (unfit) return send(res, 400, { error: unfit });
            const draft = drafts.create(v.fields);
            // The store says no by returning null rather than by throwing, so
            // the cap is a 409 and not a 500.
            if (!draft) {
                return send(res, 409, {
                    error: `there are already ${MAX_DRAFTS} drafts — start or delete `
                        + 'some before saving another',
                });
            }
            broadcast('drafts-changed', draftsPayload());
            return send(res, 200, { draft: draftOut(draft) });
        }

        if (seg[2] && !seg[3] && req.method === 'PATCH') {
            const body = await readJson(req);
            // Validated *before* the draft is looked up, so a refused mode is a
            // 403 whether or not the id exists. That is the order
            // `POST /api/sessions/:id/send` uses and the reason is the same: the
            // refusal is about what this caller may ask for, not about what it
            // aimed at, so it must not depend on the target being real. Checking
            // existence first made a phone's attempt to escalate an unknown draft
            // a 404, which reads as "wrong id" rather than "not allowed".
            const v = draftFields(body, who, { partial: true });
            if (v.error) {
                return send(res, v.status,
                    v.remote ? { error: v.error, remote: true } : { error: v.error });
            }
            const unfit = accounts.fitPick(v.fields, drafts.get(seg[2]) || {});
            if (unfit) return send(res, 400, { error: unfit });
            const draft = drafts.update(seg[2], v.fields);
            if (!draft) return send(res, 404, { error: 'draft not found' });
            broadcast('drafts-changed', draftsPayload());
            return send(res, 200, { draft: draftOut(draft) });
        }

        if (seg[2] && !seg[3] && req.method === 'DELETE') {
            if (!drafts.remove(seg[2])) return send(res, 404, { error: 'draft not found' });
            broadcast('drafts-changed', draftsPayload());
            return send(res, 200, { ok: true, id: seg[2] });
        }

        // Start it, and only then forget it.
        //
        // A server route rather than the client doing create-then-delete,
        // because there are three clients of this API and one of them cannot
        // read this code — the sequence below is not something each should have
        // to get right. It is deliberately the same sequence `POST /api/sessions`
        // runs, including the rate limit, because it *is* that route with its
        // arguments read off a file.
        if (seg[2] && seg[3] === 'start' && req.method === 'POST') {
            const draft = drafts.get(seg[2]);
            if (!draft) return send(res, 404, { error: 'draft not found' });

            // Re-checked at the moment of spawning, not trusted from write time.
            // The roots are configuration and the mode is the caller's: a draft
            // saved locally must not become a way for a phone to start
            // bypassPermissions, and a directory can be moved after it is saved.
            // Normalised on the way out as well as on the way in. The draft was
            // written through `draftFields`, so its mode is already one of the
            // six — but this file is hand-editable and a draft outlives the
            // process that wrote it, so the value reaching `--permission-mode`
            // should not be taken on trust from JSON on disk.
            const mode = normalizeMode(draft.permissionMode);
            const refusal = modeRefusal(mode, who);
            if (refusal) return send(res, 403, { error: refusal, remote: true });

            if (tooManyCreates()) {
                return send(res, 429, {
                    error: `more than ${CREATE_LIMIT.max} sessions started in a minute — `
                        + 'slow down, or start the rest from the machine itself',
                });
            }

            const runtime = draft.runtime || runtimes.DEFAULT;
            if (!runtimes.known(runtime)) return send(res, 400, { error: `unknown runtime: ${runtime}` });

            let out;
            try {
                out = pool.create({
                    cwd: draft.cwd,
                    prompt: draft.prompt,
                    model: draft.model,
                    effort: draft.effort,
                    permissionMode: mode,
                    runtime,
                    account: draft.account,
                });
            } catch (err) {
                // The draft is still there, which is the point of doing this in
                // this order: a directory that has been moved since you saved it
                // should cost you the press, not the message you wrote.
                return send(res, 400, { error: err.message });
            }
            // A Codex draft's session is named by Codex; label and answer with
            // that id, as POST /api/sessions does (bridge/minted.js). A start that
            // failed keeps the draft, for the reason above.
            const got = await settled(pool, out, runtime);
            if (got.error) {
                return send(res, 502, { error: got.error, kind: got.kind, unsent: got.unsent });
            }
            out = got.out;

            // The draft's name becomes the session's, as Start in the dialog
            // does with the same box — see POST /api/sessions.
            if (draft.test || draft.title) {
                flags.set(out.sessionId, { title: draft.title || undefined, test: draft.test ? true : undefined });
            }
            index.note(out.sessionId);
            drafts.remove(seg[2]);
            broadcast('drafts-changed', draftsPayload());
            return send(res, 200, { ...out, test: !!draft.test });
        }
    }

    return NEXT;
}

module.exports = { init, handle, draftsPayload, draftFields, draftOut };
