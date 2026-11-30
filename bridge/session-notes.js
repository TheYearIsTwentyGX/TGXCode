'use strict';

// Rows the bridge adds to a conversation that the CLI's transcript does not hold.
//
// The first is a worktree's setup step (bridge/worktree-prep.js). A session
// started in a new worktree has its first message held until setup ends, and the
// conversation should say how setup ended — ran, failed, timed out — at the top,
// where somebody reading back finds out why the first turn began when it did.
// Neither CLI has any way to be told that, so the row is ours: one small
// JSON-lines file per session under STATE_DIR, laid back among the transcript's
// own events by bridge/sessions.js on every read, the way bridge/codex/hook-log.js
// keeps Codex's hook failures.
//
//   - **Placed by byte offset.** A note records how long the transcript was when
//     it arrived, so a windowed read (a turn range, the live tail) carries only
//     the notes inside it. A setup note is written before the first message, at
//     offset 0, so it is in every read from the top and in no tail after it.
//   - **Once, by id.** Recording the same id twice is a no-op.
//   - **Bounded.** A session collects a handful at most; the cap is for a bug.

const fs = require('fs');
const path = require('path');

const { STATE_DIR } = require('./config');

const DIR = () => path.join(STATE_DIR, 'session-notes');
const MAX_NOTES = 50;
const MAX_TEXT = 4000;

// Session ids are UUIDs; anything else is not a file name we will make.
const fileFor = (sessionId) => (/^[0-9a-f-]{8,64}$/i.test(String(sessionId || ''))
    ? path.join(DIR(), `${String(sessionId).toLowerCase()}.jsonl`) : null);

const cache = new Map();    // file -> {stamp, notes}

/** A session's notes, oldest first: `[{offset, event}]`. */
function list(sessionId) {
    const file = fileFor(sessionId);
    if (!file) return [];
    let st;
    try { st = fs.statSync(file); } catch { return []; }
    const stamp = `${st.mtimeMs}:${st.size}`;
    const hit = cache.get(file);
    if (hit && hit.stamp === stamp) return hit.notes;
    const notes = [];
    try {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
            if (!line) continue;
            try {
                const n = JSON.parse(line);
                if (n && n.event && n.event.id) notes.push(n);
            } catch { /* a torn line */ }
        }
    } catch { return []; }
    cache.set(file, { stamp, notes });
    return notes;
}

/**
 * Add a `system` row to a session. `event` needs an `id`; `kind` is forced to
 * `system`. Returns the row, or null when it was not written.
 */
function record(sessionId, event, { offset = 0 } = {}) {
    const file = fileFor(sessionId);
    if (!file || !event || !event.id) return null;
    const row = {
        ts: new Date().toISOString(),
        ...event,
        kind: 'system',
        text: String(event.text || '').slice(0, MAX_TEXT),
    };
    const notes = list(sessionId);
    if (notes.length >= MAX_NOTES || notes.some(n => n.event.id === row.id)) return null;
    try {
        fs.mkdirSync(DIR(), { recursive: true, mode: 0o700 });
        fs.appendFileSync(file, `${JSON.stringify({ offset, event: row })}\n`, { mode: 0o600 });
        cache.delete(file);
    } catch (err) {
        console.error(`[tgxcode] could not note on ${sessionId}: ${err.message}`);
        return null;
    }
    return row;
}

/**
 * `events` (a read of bytes `from` to `to` of the transcript, `to` null for the
 * end) with the session's notes from that stretch laid in by time.
 */
function merge(events, sessionId, from = 0, to = null) {
    const here = list(sessionId).filter(n => n.offset >= from && (to === null || n.offset < to));
    if (!here.length) return events;
    const out = events.slice();
    for (const { event } of here) {
        if (out.some(e => e.id === event.id)) continue;
        const at = out.findIndex(e => e.ts && e.ts > event.ts);
        if (at < 0) out.push(event); else out.splice(at, 0, event);
    }
    return out;
}

/** Forget a session's notes — its transcript was deleted. */
function forget(sessionId) {
    const file = fileFor(sessionId);
    if (!file) return;
    try { fs.unlinkSync(file); } catch { /* none */ }
    cache.delete(file);
}

module.exports = { record, list, merge, forget, MAX_NOTES };
