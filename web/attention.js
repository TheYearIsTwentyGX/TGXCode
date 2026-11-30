// Next needing you: where the key goes, from the bridge's `attention` lists.
//
// The lists are bridge/attention.js's — asks first, then unread turns, each
// oldest first — and this is only the walk, pure so test/unread.test.js can pin
// it. It goes to the first entry after the session on screen and wraps, so
// pressing it again moves on: an unread session stops being unread when it is
// opened and drops out, and an ask stays until it is answered, so a run of asks
// is walked in turn rather than the key sticking on the first.

/** The lists as one walk order, each session once. */
export function walkOrder(attention) {
    const a = attention || {};
    const order = [...(a.asks || []), ...(a.unread || [])].map(e => e.sessionId);
    return order.filter((id, i) => order.indexOf(id) === i);
}

/**
 * The session to open next, or null when nothing but `current` is waiting.
 *
 * `before` is the walk order as it was at the last press. The session that
 * press opened was read by opening it and has left the lists, so `current` is
 * no longer in them — and without the old order to place it, the walk would
 * start again from the first ask every time, and never get past a run of asks
 * to the unread turns behind them.
 */
export function nextNeedingYou(attention, current = null, before = null) {
    const list = walkOrder(attention);
    if (!list.length) return null;
    if (current && !list.includes(current) && Array.isArray(before) && before.includes(current)) {
        const rest = before.slice(before.indexOf(current) + 1);
        const hit = rest.find(id => list.includes(id) && id !== current);
        if (hit) return hit;
    }
    const at = current ? list.indexOf(current) : -1;
    for (let i = 1; i <= list.length; i++) {
        const id = list[(at + i) % list.length];
        if (id !== current) return id;
    }
    return null;
}

/**
 * The lists without the unread turns of snoozed sessions (bridge/settle.js).
 * A snooze says "not now", so the key does not take you there; the session
 * stays unread, dot and all, and is back in the walk when the snooze ends. Asks
 * are kept: an ask wakes a snooze anyway, and is never something to skip.
 */
export function awake(attention, isSnoozed) {
    const a = attention || {};
    return { ...a, unread: (a.unread || []).filter(e => !isSnoozed(e.sessionId)) };
}

/** Whether a session has an unread turn, by the bridge's list. */
export function isUnread(attention, sessionId) {
    return !!(attention && attention.unread && attention.unread.some(e => e.sessionId === sessionId));
}
