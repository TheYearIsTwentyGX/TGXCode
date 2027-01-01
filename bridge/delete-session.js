'use strict';

// Everything that goes when a session is hard-deleted.
//
// The body of `DELETE /api/sessions/:id`, moved here so that a temporary chat
// expiring (bridge/temp-chats.js) deletes exactly what a person pressing Delete
// does. Whether it *may* be deleted — a turn running, a read-only runtime — is
// the caller's to have asked first.

const changes = require('./changes');
const checkpoints = require('./checkpoints');
const orchestration = require('./orchestration');
const sessionNotes = require('./session-notes');
const { broadcast } = require('./events');
const { laterPayload } = require('./routes/later');

let index = null;
let later = null;
let pool = null;
let standing = null;
let terminals = null;

function init(deps) {
    ({ index, later, pool, standing, terminals } = deps);
}

/**
 * @param {string} sessionId
 * @param {{reason?: string|null, stopped?: () => Promise<void>}} [opts]
 *   `reason` goes on `session-deleted` when the app did this by itself;
 *   `stopped` is awaited between stopping the process and unlinking its files.
 * @returns {Promise<{file, dir}|null>} null if there was no transcript to delete
 */
async function deleteSession(sessionId, { reason = null, stopped = null } = {}) {
    const summary = index.summary(sessionId);
    await pool.forget(sessionId);
    if (stopped) await stopped();
    // The shell was opened on this session's directory and belongs to
    // it; with the session gone there is nothing left to reattach to.
    terminals.closeSession(sessionId);
    // Derived from transcripts that are about to be unlinked, so it goes
    // when they do — the same rule the suggestion cards follow.
    changes.forget(sessionId);
    // Its file checkpoints: the refs in its repository, and the manifest.
    await checkpoints.forgetSession(sessionId).catch(() => 0);

    const removed = index.remove(sessionId);
    if (!removed && !reason) return null;

    // Nothing left to deliver them to. The same rule the changes above
    // follow: what was about this session goes when the session does.
    if (later.forget(sessionId)) broadcast('later-changed', laterPayload());
    if (standing) standing.forget(sessionId);
    orchestration.forget(sessionId);
    sessionNotes.forget(sessionId);

    // Two events: one for windows showing this conversation, which have
    // to leave it, and the ordinary list refresh for everybody else.
    broadcast('session-deleted', { sessionId, title: summary ? summary.title : null,
        ...(reason ? { reason } : {}) });
    broadcast('sessions-changed', { at: Date.now() });
    return removed;
}

module.exports = { init, deleteSession };
