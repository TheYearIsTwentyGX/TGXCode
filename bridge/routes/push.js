'use strict';

// `/api/push`: the push endpoints a phone (or ntfy) is reached at, and a test
// send. The sender and the store are bridge/push.js; what is pushed, and when,
// is the wiring in server.js. The settings — how much a push says, how long an
// ask is held — are the `push` section of prefs, written through `PUT /api/prefs`
// like every other setting, and so desk-only.
//
// **Remote callers may use all four routes**, because the phone registers its
// own UnifiedPush endpoint and has to be able to take it back and test it. What
// keeps that from being a lever: a remote registration must be https on a
// public host, and is connected to through a lookup that refuses a private
// address (bridge/push.js §Who may point it where); and the list masks each URL
// for a remote caller, because an ntfy topic URL is the right to read the
// topic. docs/remote.md has the reasoning.
//
// One of the route modules server.js's `api()` asks in turn — see the note above
// ROUTES there.

const { NEXT, readJson, send } = require('../http');

// Handed over by server.js — see the note above ROUTES there.
let push = null;

function init(deps) {
    ({ push } = deps);
}

function payload(who) {
    const s = push.settings();
    return {
        endpoints: push.list({ remote: !!who.remote }),
        settings: { content: s.content, holdMinutes: s.holdMinutes, holdWhen: s.holdWhen,
            kinds: { asks: s.asks, failed: s.failed, finished: s.finished, decisions: s.decisions, other: s.other,
                requested: s.requested } },
        // Whether this bridge pushes at all: false on a dev bridge without
        // TGXCODE_PUSH_ON_DEV. Session-independent, so it is the everyday answer.
        active: push.isDev ? push.onDev : true,
    };
}

async function handle(req, res, url, pathname, seg, who) {
    if (seg[1] !== 'push') return NEXT;

    if (pathname === '/api/push' && req.method === 'GET') {
        return send(res, 200, payload(who));
    }

    if (pathname === '/api/push/endpoints' && req.method === 'POST') {
        const body = await readJson(req);
        try {
            const { endpoint, replaced } = push.add(body, { remote: !!who.remote });
            const shown = push.list({ remote: !!who.remote }).find(e => e.id === endpoint.id);
            return send(res, replaced ? 200 : 201, { endpoint: shown, replaced });
        } catch (err) {
            if (err.status) return send(res, err.status, { error: err.message });
            throw err;
        }
    }

    const m = pathname.match(/^\/api\/push\/endpoints\/([^/]+)(\/test)?$/);
    if (m && !m[2] && req.method === 'DELETE') {
        if (!push.remove(m[1])) return send(res, 404, { error: 'no such endpoint' });
        return send(res, 200, { ok: true });
    }
    if (m && m[2] && req.method === 'POST') {
        const out = await push.test(m[1]);
        if (!out) return send(res, 404, { error: 'no such endpoint' });
        if (out.limited) return send(res, 429, { error: 'one test every five seconds' });
        return send(res, 200, { ok: out.ok, status: out.status, error: out.error });
    }

    return NEXT;
}

module.exports = { init, handle };
