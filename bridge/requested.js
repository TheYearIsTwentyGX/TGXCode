'use strict';

// Requested notifications: the ones you asked an agent to send.
//
// "Tell me when the training run finishes" had no good answer. `tgx notify`
// files an `external` row that pushes under `other` and raises no desktop toast,
// and every other row goes through switches built for ambient noise: the
// categories, a muted project, a worker's turns routed to its orchestrator, push
// at minimal. Somebody who turned desktop notifications off, sensibly, could not
// get the one notification they had asked for.
//
// So a requested notification is a kind of its own (`type: 'requested'` in the
// History log, `kind: 'requested'` on a push), and its rules differ from the
// others' in three ways:
//
//   * **It bypasses the categories, muted projects and worker routing.** Those
//     are about noise you did not ask for, and this row exists only because you
//     asked for it, in that session. It is filed loud at the `always` level. Its
//     own switches are the only ones that turn it off: `push.requested` for the
//     phone (bridge/push.js) and a per-browser `notifyRequested` for the desktop
//     (web/notifications.js).
//   * **It is loud.** ntfy priority 5, UnifiedPush `Urgency: high`, a toast that
//     stays up, and a chime of its own.
//   * **It is rationed per call, here.** An agent in a loop can call a tool a
//     thousand times, so the same title and message for one session within
//     DUP_MS is refused as a duplicate, and there are at most SESSION_MAX per
//     session and ALL_MAX across the bridge in each WINDOW_MS. `POST /api/notify`
//     keeps its own, looser cap: that route is for scripts.
//
// **Turn end.** `when: 'turn-end'` arms one notification per session that fires
// when the session's next turn ends, however it ends, which is what you want when
// the job *is* the turn: a crash still tells you. It is kept on disk
// (`STATE_DIR/requested-armed.json`) rather than in memory, because a turn worth
// waiting on outlasts the midnight restart, and an adopted turn still emits
// `turn-complete`. Every bridge on the machine shares the file, so a write
// re-reads it and changes only its own key, and firing deletes the key on disk
// *before* sending, so two bridges cannot both fire it. A `now` from the same
// session disarms its pending one: it has just told you.
//
// Created by server.js with what it needs handed in, so the tests can drive it
// without a bridge.

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');

const { STATE_DIR } = require('./config');

const ARMED_FILE = path.join(STATE_DIR, 'requested-armed.json');

const TITLE_MAX = 80;
const MESSAGE_MAX = 200;
const DUP_MS = 15 * 60_000;
const WINDOW_MS = 10 * 60_000;
const SESSION_MAX = 3;
const ALL_MAX = 12;
// An armed notification older than this is from a turn that is long over on a
// bridge that never saw it end. Dropped rather than fired at some random later turn.
const ARMED_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const ERROR_SUFFIX = ' (the turn ended with an error)';

const clip = (s, n) => {
    const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

/** A refusal with a status, for the route to pass on. */
function refusal(status, error, extra = {}) {
    return Object.assign(new Error(error), { status, body: { error, ...extra } });
}

/**
 * @param {object} deps
 * @param {object} deps.notifications  bridge/notifications.js's NotificationLog
 * @param {(row: object) => number} deps.filed  files the row everywhere; returns how
 *   many push endpoints it was sent to
 * @param {() => number} [deps.windows]  open windows that will show it
 * @param {(id: string) => boolean} [deps.exists]
 * @param {string} [deps.file]
 * @param {() => number} [deps.now]
 */
function createRequested({ notifications, filed, windows, exists, file = ARMED_FILE, now = Date.now,
    log = console } = {}) {
    const countWindows = windows || (() => 0);
    const known = exists || (() => true);
    /** key -> when it was last sent, for the duplicate rule */
    const recent = new Map();
    /** when each send happened, per session and overall */
    const times = { all: [], bySession: new Map() };

    // -- the armed store ------------------------------------------------------

    function readArmed() {
        let data;
        try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
        const out = {};
        const cutoff = now() - ARMED_MAX_AGE_MS;
        for (const [id, a] of Object.entries((data && data.armed) || {})) {
            if (a && typeof a.title === 'string' && typeof a.message === 'string'
                && Number.isFinite(a.armedAt) && a.armedAt >= cutoff) out[id] = a;
        }
        return out;
    }

    /** Re-read, change one key, write. Another bridge's keys survive. */
    function writeArmed(sessionId, value) {
        const armed = readArmed();
        if (value) armed[sessionId] = value;
        else if (armed[sessionId]) delete armed[sessionId];
        else return false;
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            const tmp = `${file}.${process.pid}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify({ version: 1, armed }, null, 2) + '\n');
            fs.renameSync(tmp, file);
        } catch (err) {
            log.error(`[tgxcode] could not write ${file}: ${err.message}`);
        }
        return true;
    }

    // -- the rules ------------------------------------------------------------

    /** The body, cleaned, or a refusal. */
    function validate(body) {
        const b = body && typeof body === 'object' ? body : {};
        const sessionId = typeof b.sessionId === 'string' ? b.sessionId.trim() : '';
        if (!sessionId) throw refusal(400, 'sessionId is required');
        const title = typeof b.title === 'string' ? b.title.replace(/\s+/g, ' ').trim() : '';
        const message = typeof b.message === 'string' ? b.message.replace(/\s+/g, ' ').trim() : '';
        if (!title) throw refusal(400, 'title is required');
        if (!message) throw refusal(400, 'message is required');
        if (title.length > TITLE_MAX) throw refusal(400, `title is at most ${TITLE_MAX} characters`);
        if (message.length > MESSAGE_MAX) throw refusal(400, `message is at most ${MESSAGE_MAX} characters`);
        const when = b.when == null ? 'now' : b.when;
        if (when !== 'now' && when !== 'turn-end') throw refusal(400, 'when must be "now" or "turn-end"');
        if (!known(sessionId)) throw refusal(404, 'session not found');
        return { sessionId, title, message, when };
    }

    const keyOf = (sessionId, title, message) =>
        createHash('sha256').update(`${sessionId}\0${title}\0${message}`).digest('hex').slice(0, 32);

    /** Throws 409 or 429; otherwise counts the call. */
    function admit(sessionId, title, message) {
        const t = now();
        for (const [k, at] of recent) if (at <= t - DUP_MS) recent.delete(k);
        const key = keyOf(sessionId, title, message);
        if (recent.has(key)) {
            throw refusal(409, 'the same notification was already sent for this session in the last '
                + `${DUP_MS / 60_000} minutes`, { duplicate: true });
        }
        const prune = (list) => { while (list.length && list[0] <= t - WINDOW_MS) list.shift(); return list; };
        const mine = prune(times.bySession.get(sessionId) || []);
        prune(times.all);
        const wait = (list) => Math.max(1000, list[0] + WINDOW_MS - t);
        if (mine.length >= SESSION_MAX) {
            throw refusal(429, `at most ${SESSION_MAX} requested notifications per session every `
                + `${WINDOW_MS / 60_000} minutes`, { retryAfterMs: wait(mine) });
        }
        if (times.all.length >= ALL_MAX) {
            throw refusal(429, `at most ${ALL_MAX} requested notifications every ${WINDOW_MS / 60_000} `
                + 'minutes across TGXCode', { retryAfterMs: wait(times.all) });
        }
        recent.set(key, t);
        mine.push(t);
        times.bySession.set(sessionId, mine);
        times.all.push(t);
    }

    /** File the row and say where it went. */
    function deliver(sessionId, title, message) {
        const row = notifications.record({
            type: 'requested', sessionId, title, summary: message, loud: true, notify: 'always',
        });
        const push = Number(filed(row)) || 0;
        return { row, delivered: { push, windows: Number(countWindows()) || 0 } };
    }

    // -- the verbs ------------------------------------------------------------

    /**
     * `POST /api/notify/requested`. Returns `{id, delivered}` for a send and
     * `{armed, replaced, delivered}` for an arm, where `delivered` is where it
     * would go right now. Throws a refusal.
     */
    function request(body) {
        const { sessionId, title, message, when } = validate(body);
        admit(sessionId, title, message);
        if (when === 'turn-end') {
            const replaced = !!readArmed()[sessionId];
            const armed = { title, message, armedAt: now() };
            writeArmed(sessionId, armed);
            return { armed, replaced, delivered: { windows: Number(countWindows()) || 0 } };
        }
        // It has just told you; a turn-end one now would say it twice.
        const disarmed = writeArmed(sessionId, null);
        const { row, delivered } = deliver(sessionId, title, message);
        return { id: row.id, delivered, disarmed };
    }

    /** `DELETE /api/notify/requested?sessionId=`. */
    function disarm(sessionId) {
        return writeArmed(sessionId, null);
    }

    function armed(sessionId) {
        return readArmed()[sessionId] || null;
    }

    /**
     * A turn ended (the pool's `turn-complete`). Fires the session's armed
     * notification if it has one, deleting it on disk first. Not rationed: it
     * was counted when it was armed.
     */
    function onTurnComplete(r) {
        if (!r || !r.sessionId) return null;
        const a = readArmed()[r.sessionId];
        if (!a) return null;
        if (!writeArmed(r.sessionId, null)) return null;
        const message = r.isError
            ? clip(a.message, MESSAGE_MAX - ERROR_SUFFIX.length) + ERROR_SUFFIX
            : a.message;
        return deliver(r.sessionId, a.title, message);
    }

    return { request, disarm, armed, onTurnComplete, validate };
}

module.exports = {
    createRequested, ARMED_FILE, TITLE_MAX, MESSAGE_MAX, DUP_MS, WINDOW_MS, SESSION_MAX, ALL_MAX,
    ERROR_SUFFIX,
};
