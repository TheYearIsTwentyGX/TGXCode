'use strict';

// The view a sign-in page is shown in: which guest is one, and where it may go.
//
// It is a <webview> like the preview's, from the same page (web/account-login.js), and
// differs in the two ways that matter for a login (docs/plans/29-accounts.md):
//
//   - **A cookie jar of its own, in memory.** The preview keeps its cookies, so adding
//     a second account there would quietly be signed in as the first. A partition
//     with no `persist:` is gone with the app, and main.js clears it with the view.
//   - **Out of an agent's reach.** The endpoint an agent drives lists the guests of the
//     preview's partition (agentGuests below). This one is never in it, and
//     never announced to it.
//
// Each attempt has its own partition, named by its id. Only these names are let
// through; any other guest is put in the preview's partition, as before.

const PARTITION_RE = /^tgx-login-[0-9a-f]{16}$/;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

const isLoginPartition = (name) => typeof name === 'string' && PARTITION_RE.test(name);

/**
 * May the top level of a sign-in go here? Any https site, because a company's own
 * sign-in can be anywhere, and plain http only to this machine, which is where both
 * CLIs listen for the browser to come back.
 */
function mayGo(url) {
    let u;
    try { u = new URL(url); } catch { return false; }
    return u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK.has(u.hostname));
}

/**
 * The guests an agent's endpoint may list, the one on screen first: the ones in the
 * preview's own session. Everything an agent does to a page, typing a secret into it
 * included, goes to a guest from this list, so it is the whole of what keeps a sign-in
 * out of reach. By session and not by exclusion, so a new kind of guest is out as well.
 */
function agentGuests(all, previewSession, activeId = null) {
    return all
        .filter(wc => !wc.isDestroyed() && wc.getType() === 'webview' && wc.session === previewSession)
        .sort((a, b) => (b.id === activeId) - (a.id === activeId));
}

module.exports = { isLoginPartition, mayGo, agentGuests };
