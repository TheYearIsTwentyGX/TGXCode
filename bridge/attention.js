'use strict';

// Who is waiting on you: `GET /api/attention` and the `attention` event.
//
// Two lists, in the order Next needing you walks them (Alt+N in the window;
// the walk itself is web/attention.js):
//
//   asks    a session blocked on you — a permission, a plan, a question, sudo,
//           a secret. Oldest first: the one that has waited longest has cost
//           the most, and an ask that is held for a push is on a clock.
//   unread  a session whose newest turn finished after you last looked at it,
//           or that you marked unread (bridge/notifications.js, ReadState).
//           Oldest first, for the same reason.
//
// A session with an ask is left out of `unread`: it is already first in line,
// and listing it twice would make the key stop on it twice.
//
// Assembled from what already exists — the runners' pending asks, the sudo and
// secret ask stores, the log's newest turn per session and the read watermarks —
// so there is no store here to drift from them. It is cheap enough to compute on
// every request: a few dozen map lookups.

/**
 * @param {object} src
 * @param {Array<{sessionId, kind, since}>} src.asks  every pending ask, any order
 * @param {Map<string, number>} src.lastTurn  sessionId -> newest turn's `at`
 * @param {Set<string>|string[]} [src.marked]  sessions with a Mark unread outstanding
 * @param {(id: string, lastTurnAt: number) => boolean} src.isUnread
 * @param {(id: string) => number} [src.markedAt]  when it was marked, for the order
 * @param {(id: string) => boolean} src.include  false for a deleted or foreign test session
 * @returns {{asks: Array<{sessionId, kind, since}>, unread: Array<{sessionId, at}>}}
 */
function compute({ asks = [], lastTurn = new Map(), marked = [], isUnread, markedAt = () => 0, include = () => true }) {
    const firstAsk = new Map();
    for (const a of asks) {
        if (!a || !a.sessionId || !include(a.sessionId)) continue;
        const since = Number(a.since) || 0;
        const prev = firstAsk.get(a.sessionId);
        // One entry per session, its oldest ask: a session is the place you go.
        if (!prev || since < prev.since) firstAsk.set(a.sessionId, { sessionId: a.sessionId, kind: a.kind || 'tool', since });
    }
    const outAsks = [...firstAsk.values()].sort((a, b) => a.since - b.since || a.sessionId.localeCompare(b.sessionId));

    const ids = new Set([...lastTurn.keys(), ...marked]);
    const unread = [];
    for (const id of ids) {
        if (firstAsk.has(id) || !include(id)) continue;
        const at = lastTurn.get(id) || 0;
        if (!isUnread(id, at)) continue;
        unread.push({ sessionId: id, at: Math.max(at, markedAt(id) || 0) });
    }
    unread.sort((a, b) => a.at - b.at || a.sessionId.localeCompare(b.sessionId));
    return { asks: outAsks, unread };
}

module.exports = { compute };
