'use strict';

// `/api/accounts`: the Claude and Codex accounts sessions can run on, and signing in to
// one. The list is bridge/accounts.js, each one's directory bridge/account-homes.js, and
// the sign-in bridge/account-login.js.
//
// **The GET is open to a remote caller and says less to it.** Picking the account a
// chat runs on is as fair from a phone as picking its model. Whose email it is is not
// something the pick needs, so `email` and `org` (which by default is named after the
// email) are left out. The writes are refused remotely, in remoteRefusal() in server.js.
//
// One of the route modules server.js's `api()` asks in turn — see the note above
// ROUTES there for the contract.

const fs = require('fs');

const homes = require('../account-homes');
const runtimes = require('../runtimes');
const { COLOR_RE, isBuiltin } = require('../accounts');
const { broadcast } = require('../events');
const { NEXT, readJson, send } = require('../http');

/** How long an idle process gets to exit before the account counts as in use. */
const VACATE_MS = 5000;

let accounts = null;
let pool = null;
let logins = null;

function init(deps) {
    ({ accounts, pool, logins } = deps);
}

/** An account as it goes out. Built field by field, so nothing else can ride along. */
function accountOut(a, who) {
    return {
        id: a.id,
        runtime: a.runtime,
        label: a.label,
        color: a.color,
        builtin: isBuiltin(a.id),
        isDefault: accounts.defaultFor(a.runtime).id === a.id,
        signedIn: a.signedIn,
        checkedAt: a.checkedAt,
        plan: a.identity.plan,
        ...(who.remote ? {} : { email: a.identity.email, org: a.identity.org }),
        createdAt: a.createdAt || null,
    };
}

const payload = (who) => ({ accounts: accounts.list().map(a => accountOut(a, who)) });

/**
 * Is any process on this machine running as this account? Asked of /proc as well as of
 * this bridge's own sessions, because another bridge's, one the session host holds and
 * a `claude` typed in a terminal pane all count, and each has the directory in its
 * environment. Where there is no /proc, only this bridge's own are known.
 */
function inUse(account) {
    if ([...pool.runners.values()].some(r => r.proc && r.account === account.id)) return true;
    const home = Buffer.from(`=${homes.homeOf(account)}\0`);
    let pids = [];
    try { pids = fs.readdirSync('/proc').filter(n => /^\d+$/.test(n)); } catch { /* no /proc */ }
    return pids.some((pid) => {
        try { return fs.readFileSync(`/proc/${pid}/environ`).includes(home); } catch { return false; }
    });
}

/**
 * Close the processes that are only waiting for a message on this account, and give
 * them a moment to go. False when something is still running on it: a turn, background
 * work, a terminal, or another bridge's session, none of which is ours to end.
 */
async function vacate(account) {
    const on = [...pool.runners.values()].filter(r => r.proc && r.account === account.id);
    if (on.some(r => r.state !== 'idle' || r.hasBackground || r.pendingPermission || r.queue.length)) return false;
    for (const r of on) pool.recycle(r.sessionId);
    for (const until = Date.now() + VACATE_MS; inUse(account);) {
        if (Date.now() > until) return false;
        await new Promise(done => setTimeout(done, 100));
    }
    return true;
}

/** `/api/accounts/login…`: refused to a remote caller, all of it, in remoteRefusal(). */
async function login(req, res, seg) {
    if (!seg[3]) {
        if (req.method === 'GET') return send(res, 200, { logins: logins.list() });
        if (req.method !== 'POST') return NEXT;
        const body = await readJson(req);
        const runtime = body.runtime == null ? runtimes.DEFAULT : body.runtime;
        const method = body.method == null ? 'browser' : body.method;
        if (typeof runtime !== 'string' || !runtimes.known(runtime)) return send(res, 400, { error: `unknown runtime: ${runtime}` });
        if (method !== 'browser' && !(method === 'device' && runtime === 'codex')) {
            return send(res, 400, { error: 'method must be "browser", or "device" for Codex' });
        }
        if (body.label != null && typeof body.label !== 'string') return send(res, 400, { error: 'label must be a string' });
        try {
            return send(res, 200, { login: await logins.start({ runtime, method,
                accountId: body.account || null, label: body.label || null }) });
        } catch (err) {
            if (err.attempt) return send(res, 409, { error: err.message, code: err.code, login: err.attempt });
            throw err;
        }
    }
    if (seg[4] === 'answer' && !seg[5] && req.method === 'POST') {
        const body = await readJson(req);
        return send(res, 200, { login: await logins.submit(seg[3], body.answer) });
    }
    if (seg[4]) return NEXT;
    if (req.method === 'GET') {
        const one = logins.get(seg[3]);
        return one ? send(res, 200, { login: one }) : send(res, 404, { error: 'no such sign-in', code: 'unknown-login' });
    }
    if (req.method === 'DELETE') return send(res, 200, { login: await logins.cancel(seg[3]) });
    return NEXT;
}

async function handle(req, res, url, pathname, seg, who) {
    if (seg[1] !== 'accounts') return NEXT;
    try {
        if (seg[2] === 'login') return await login(req, res, seg);
        if (seg[3] === 'check' && !seg[4] && req.method === 'POST') {
            try { return send(res, 200, { account: accountOut(await logins.check(seg[2]), who) }); } catch (err) {
                if (err.status) throw err;
                // The CLI is missing or would not say. Nothing about the account changed.
                return send(res, 502, { error: err.message, code: 'check-failed' });
            }
        }
        if (seg.length > 3) return NEXT;
        if (!seg[2]) {
            if (req.method !== 'GET') return NEXT;
            return send(res, 200, payload(who));
        }
        const account = accounts.get(seg[2]);

        if (req.method === 'PATCH') {
            const body = await readJson(req);
            if (!account) return send(res, 404, { error: 'no such account', code: 'unknown-account' });
            const patch = {};
            if (body.label !== undefined) {
                if (typeof body.label !== 'string' || !body.label.trim()) {
                    return send(res, 400, { error: 'label must be a name' });
                }
                patch.label = body.label;
            }
            if (body.color !== undefined) {
                if (body.color !== null && !(typeof body.color === 'string' && COLOR_RE.test(body.color))) {
                    return send(res, 400, { error: 'color must be #rrggbb or null' });
                }
                patch.color = body.color;
            }
            if (body.isDefault !== undefined && body.isDefault !== true) {
                return send(res, 400, { error: 'isDefault can only be set to true; make another account the default instead' });
            }
            if (Object.keys(patch).length) accounts.update(account.id, patch);
            if (body.isDefault) accounts.setDefault(account.id);
            broadcast('accounts-changed', { at: Date.now() });
            return send(res, 200, { account: accountOut(accounts.get(account.id), who) });
        }

        if (req.method === 'DELETE') {
            if (!account) return send(res, 404, { error: 'no such account', code: 'unknown-account' });
            if (isBuiltin(account.id)) {
                return send(res, 400, { error: 'the built-in account cannot be removed', code: 'builtin' });
            }
            if (!await vacate(account)) {
                return send(res, 409, { code: 'in-use',
                    error: `something is still running on ${account.label}. Stop its sessions and close their terminals first.` });
            }
            // Off the list first: if the delete then fails there is a stray directory,
            // where the other order could leave an account with no login in it.
            accounts.remove(account.id);
            homes.removeHome(account);
            broadcast('accounts-changed', { at: Date.now() });
            return send(res, 200, { removed: account.id, defaultId: accounts.defaultFor(account.runtime).id });
        }
    } catch (err) {
        if (err.status) return send(res, err.status, { error: err.message, code: err.code });
        throw err;
    }
    return NEXT;
}

module.exports = { init, handle, accountOut };
