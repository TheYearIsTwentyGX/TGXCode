'use strict';

// The notification history: `GET /api/notifications`, marking it read, and
// clearing it. And the unread half of it that is about conversations rather
// than rows: `GET /api/attention` (bridge/attention.js) and Mark unread. The log and the read watermarks are bridge/notifications.js;
// what is filed, and when, is decided by the wiring in server.js.
//
// One of the route modules server.js's `api()` asks in turn — see the note above
// ROUTES there for the contract: `handle` returns `NEXT` for a request that is
// not one of its own, and the branches below were moved out of `api()` verbatim,
// so their order, their fall-through and their status codes are what they were.

const cfg = require('../config');
const { broadcast } = require('../events');
const { NEXT, readJson, send } = require('../http');

// Handed over by server.js — see the note above ROUTES there.
let notifications = null;
let reads = null;
let attentionPayload = null;
let index = null;
let attentionChanged = () => {};
let filed = null;
let requested = null;

function init(deps) {
    ({ notifications, reads, attentionPayload, index } = deps);
    attentionChanged = deps.attentionChanged || (() => {});
    filed = deps.filed || null;
    requested = deps.requested || null;
}

// `POST /api/notify`: a notification from outside, for `tgx notify` and scripts.
// Capped because a script in a loop would otherwise buzz a phone without end;
// one window for the bridge, since a flood is a flood whoever sends it.
const NOTIFY_MAX = 30;
const NOTIFY_WINDOW_MS = 60_000;
const NOTIFY_TEXT = 500;
const NOTIFY_TITLE = 100;
const notifyTimes = [];

function notifyLimited(now = Date.now()) {
    while (notifyTimes.length && notifyTimes[0] <= now - NOTIFY_WINDOW_MS) notifyTimes.shift();
    if (notifyTimes.length >= NOTIFY_MAX) return true;
    notifyTimes.push(now);
    return false;
}

async function handle(req, res, url, pathname, seg, who) {
    // --- a notification somebody asked an agent for ---------------------------
    // notify_user (bridge/mcp.js), and the phone's "tell me when this turn
    // ends". bridge/requested.js has the rules; allowed remotely, as
    // /api/notify is — see docs/remote.md.
    if (pathname === '/api/notify/requested' && requested) {
        if (req.method === 'POST') {
            const body = await readJson(req);
            let out;
            try {
                out = requested.request(body);
            } catch (err) {
                if (err.status) return send(res, err.status, err.body);
                throw err;
            }
            return send(res, 200, { ok: true, ...out });
        }
        if (req.method === 'DELETE') {
            const sessionId = url.searchParams.get('sessionId') || '';
            if (!sessionId) return send(res, 400, { error: 'sessionId is required' });
            return send(res, 200, { ok: true, cancelled: requested.disarm(sessionId) });
        }
        if (req.method === 'GET') {
            const sessionId = url.searchParams.get('sessionId') || '';
            if (!sessionId) return send(res, 400, { error: 'sessionId is required' });
            return send(res, 200, { armed: requested.armed(sessionId) });
        }
        return send(res, 405, { error: 'method not allowed' });
    }

    // --- a notification from outside ------------------------------------------
    // Filed as a loud `external` row, so it is in History, reaches every window
    // and pushes like any other. Allowed remotely — see docs/remote.md.
    if (pathname === '/api/notify' && req.method === 'POST') {
        const body = await readJson(req);
        const text = body && typeof body.text === 'string' ? body.text.trim() : '';
        if (!text) return send(res, 400, { error: 'text is required' });
        if (text.length > NOTIFY_TEXT) {
            return send(res, 400, { error: `text is at most ${NOTIFY_TEXT} characters` });
        }
        const title = typeof body.title === 'string' && body.title.trim()
            ? body.title.trim().slice(0, NOTIFY_TITLE) : null;
        const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim()
            ? body.sessionId.trim() : null;
        if (sessionId && index && !index.summary(sessionId)) {
            return send(res, 404, { error: 'session not found' });
        }
        if (notifyLimited()) {
            return send(res, 429, { error: `at most ${NOTIFY_MAX} notifications a minute — wait a moment` });
        }
        const row = notifications.record({
            type: 'external', sessionId, loud: true, summary: text,
            title: title || (sessionId ? null : 'TGXCode'),
        });
        if (filed) filed(row);
        return send(res, 200, { ok: true, id: row.id });
    }

    // --- notification history ---------------------------------------------
    if (pathname === '/api/notifications' && req.method === 'GET') {
        return send(res, 200, {
            // Counted over the whole log rather than over the page below it.
            // The badge used to be worked out client-side from whatever had been
            // fetched, so it quietly saturated at the fetch limit — a number
            // that stops being true when it gets large is worse than no number.
            unread: notifications.countUnread(r => reads.isRead(r), { includeTest: cfg.IS_DEV }),
            read: reads.get(),
            notifications: notifications.list({
                limit: Math.min(Number(url.searchParams.get('limit')) || 200, 1000),
                // 'notable' is the default view: the entries that cleared the bar
                // for interrupting somebody. 'all' also has the quiet ones — a
                // six-second turn, a subagent finishing — which nothing ever
                // notified about but which answer "what has been going on".
                scope: url.searchParams.get('scope') === 'all' ? 'all' : 'notable',
                type: url.searchParams.get('type') || null,
                sessionId: url.searchParams.get('sessionId') || null,
                // Same rule as /api/sessions: a scratch session belongs to the
                // instance that started it.
                includeTest: cfg.IS_DEV,
            // `read` is derived per caller rather than stored on the row: the
            // row is one thing that happened, and whether it is news is a
            // question about the reader. Stamped here so a client need not
            // reimplement the watermark comparison to render a list.
            }).map(row => ({ ...row, read: reads.isRead(row) })),
        });
    }

    if (pathname === '/api/notifications/read' && req.method === 'POST') {
        const body = await readJson(req);
        // `all` and a session id are two different gestures, not one with a flag:
        // opening History says "I have seen everything", opening a chat says "I
        // have seen this conversation". Neither is not a third gesture, so it is
        // refused rather than treated as a no-op — a client that meant to send
        // one and sent nothing should hear about it.
        const wantsAll = body.all === true || Number.isFinite(body.all);
        const sessionId = wantsAll ? null : String(body.sessionId || '');
        if (sessionId === '') {
            return send(res, 400, { error: 'send either {all:true} or {sessionId}' });
        }
        // `all` may name the instant instead of meaning "now", which is what a
        // client migrating an older watermark of its own needs — it knows when it
        // last looked and that is not now. Clamped, because a mark in the future
        // would silence everything filed between here and then, and no honest
        // caller wants that.
        const now = Date.now();
        const at = Number.isFinite(body.all) ? Math.min(Number(body.all), now) : now;
        // `moved` is whether the badge changed, not whether a timestamp did.
        // Every repeat of this call advances the watermark by however long it has
        // been, so a timestamp almost always moves and says nothing; a loud row
        // going from unread to read is the only thing another window would have
        // to repaint for. Every navigation in the UI comes through here, so the
        // difference is a broadcast per rail click against a broadcast per thing
        // actually dealt with.
        const count = () =>
            notifications.countUnread(r => reads.isRead(r), { includeTest: cfg.IS_DEV });
        const before = count();
        if (sessionId === null) reads.markAll(at);
        else reads.markSession(sessionId, at);
        const unread = count();
        const moved = unread !== before;
        if (moved) broadcast('notification-read', { sessionId, at, unread });
        // Opening a conversation also clears its unread turn, which is the
        // `attention` event's business, not this one's. Debounced, and silent
        // when the lists did not move.
        if (sessionId !== null) attentionChanged();
        return send(res, 200, { ok: true, moved, unread, read: reads.get() });
    }

    // Mark unread: the conversation reads as unread — a dot on its rail row, a
    // stop for Next needing you — until it is next opened. Not the History
    // badge, which counts rows rather than conversations.
    if (pathname === '/api/notifications/unread' && req.method === 'POST') {
        const body = await readJson(req);
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
        if (!sessionId) return send(res, 400, { error: 'sessionId is required' });
        if (!index.summary(sessionId)) return send(res, 404, { error: 'session not found' });
        const moved = reads.markUnread(sessionId);
        attentionChanged();
        return send(res, 200, { ok: true, moved, attention: attentionPayload() });
    }

    // Who is waiting on you: every session with a pending ask, then every one
    // with an unread turn, each oldest first. bridge/attention.js has the rules.
    if (pathname === '/api/attention' && req.method === 'GET') {
        return send(res, 200, attentionPayload());
    }

    if (pathname === '/api/notifications' && req.method === 'DELETE') {
        notifications.clear();
        broadcast('notifications-cleared', { at: Date.now() });
        return send(res, 200, { ok: true });
    }

    return NEXT;
}

module.exports = { init, handle };
