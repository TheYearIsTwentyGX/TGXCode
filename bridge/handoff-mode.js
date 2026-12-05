'use strict';

// Which permission mode a handoff leaves its recipient in, and why.
//
// `message_session` resumes another session and starts a turn there that nobody
// typed. Until this file it always asked for `plan`, so a woken session came back
// with a plan rather than editing a checkout nobody was watching. That was right
// for a session the handoff *wakes* and wrong for one somebody is working in:
// switching a session the user has in acceptEdits over to plan, because another
// agent had something to say, takes their mode away from under them.
//
// So the mode is now three people's say, in this order:
//
//   * **The user's setting** (`handoff` in bridge/prefs.js), which picks a policy:
//     the sender chooses, plan is forced, or the mode is never touched. There is a
//     default and an override per recipient type, so "wake idle sessions in plan,
//     leave the ones I am in alone, never touch an orchestrator" is expressible.
//   * **The sender's choice**, `permissionMode` on the request, honoured only
//     under the `sender` policy. Absent is `inherit`: leave the mode as it is. The
//     property that matters for an unwatched session (it wakes in plan) comes
//     from the Inactive policy, not from the sender remembering to ask.
//   * **The cap**, which the setting cannot loosen. A sender choosing another
//     session's mode is a privilege-escalation path: an agent in acceptEdits could
//     otherwise put a second session into `dontAsk` and have it do what it may not.
//     So a sender may not set a mode above its own (MODE_RANK), and nothing may
//     set `bypassPermissions` by message. A request over the cap is **not clamped**
//     to the sender's own mode — that would be a mode nobody asked for — the
//     recipient's mode is simply left alone, the message is still delivered, and
//     both ends are told.
//
// Pure: no pool, no index, no clock. The route in bridge/routes/session.js reads
// the state this needs and applies the answer through `pool.ensure`.

// Least to most permissive, ranked by what runs with no person approving it:
// plan writes nothing; manual asks for everything; acceptEdits lets file edits
// through; auto lets a reviewer approve most things; dontAsk never stops to ask
// (Codex maps it to `approvalPolicy: never`, and the app refuses it remotely
// alongside bypassPermissions); bypassPermissions skips every check.
const MODE_RANK = {
    plan: 0, manual: 1, acceptEdits: 2, auto: 3, dontAsk: 4, bypassPermissions: 5,
};
const MODES = Object.keys(MODE_RANK);

/** What a sender may put in `permissionMode`. Absent means the first. */
const REQUESTS = ['inherit', ...MODES];

/** What `handoff.default` may say, and what each override may say besides `default`. */
const POLICIES = ['sender', 'plan', 'never'];
const OVERRIDES = ['default', ...POLICIES];
const RECIPIENTS = ['orchestrator', 'active', 'inactive'];

/** The shipped setting: the user's own example. */
const DEFAULT_POLICY = { default: 'sender', orchestrator: 'never', active: 'sender', inactive: 'plan' };

const LABEL = {
    orchestrator: 'Orchestrator', active: 'Currently active', inactive: 'Inactive',
};

const rank = (m) => (Object.prototype.hasOwnProperty.call(MODE_RANK, m) ? MODE_RANK[m] : null);

/**
 * Which of the three a recipient is. An orchestrator is one whatever else is
 * true, so its override wins over active and inactive.
 *
 * Active means this bridge holds a process for it — idle, starting or busy.
 * Inactive means there is none, or the one there was has stopped or failed, so
 * the handoff resumes it. That is exactly bridge/handoff.js `wakes()`, which is
 * what the sender's `woke` flag reports, so the two cannot disagree.
 *
 * @param {{orchestrator?: object|null}|null} summary from the session index
 * @param {{state: string}|null} runner from `pool.statuses()`, if we hold one
 */
function recipientKind(summary, runner) {
    if (summary && summary.orchestrator) return 'orchestrator';
    const woke = !runner || runner.state === 'stopped' || runner.state === 'error';
    return woke ? 'inactive' : 'active';
}

/** The policy in force for one recipient type, from a (possibly partial) setting. */
function policyFor(setting, recipient) {
    const s = { ...DEFAULT_POLICY, ...(setting || {}) };
    const own = OVERRIDES.includes(s[recipient]) ? s[recipient] : DEFAULT_POLICY[recipient];
    if (own !== 'default') return own;
    return POLICIES.includes(s.default) ? s.default : DEFAULT_POLICY.default;
}

/**
 * Decide.
 *
 * @param {object} o
 * @param {object} [o.setting]   `prefs.handoff`
 * @param {'orchestrator'|'active'|'inactive'} o.recipient
 * @param {string} o.current     the recipient's mode now
 * @param {string} [o.requested] the sender's `permissionMode`; absent is `inherit`
 * @param {string|null} [o.senderMode] the sender's own mode; null when the sender
 *   is unknown, which caps it at `plan` — no provenance, no privilege to borrow
 * @param {boolean} [o.busy]     the recipient is mid-turn, so its mode is not
 *   changed under that turn (see `pool.ensure`, which leaves a busy runner be)
 * @returns {{recipient: string, policy: string, requested: string, before: string,
 *   after: string, changed: boolean, reason: string, wanted: string|null,
 *   sender: string}}
 */
function resolve({ setting, recipient, current, requested = 'inherit', senderMode = null, busy = false }) {
    const before = current;
    const policy = policyFor(setting, recipient);
    const sender = rank(senderMode) === null ? 'plan' : senderMode;
    let after = before;
    let reason;
    if (policy === 'never') {
        reason = 'policy-never';
    } else if (policy === 'plan') {
        after = 'plan';
        reason = 'policy-plan';
    } else if (requested === 'inherit') {
        reason = 'inherit';
    } else if (requested === 'bypassPermissions') {
        reason = 'cap-bypass';
    } else if (rank(requested) > rank(sender)) {
        reason = 'cap-sender';
    } else {
        after = requested;
        reason = 'sender';
    }
    // The one case `pool.ensure` decides for us: a turn in flight is not
    // restarted or switched for a queued message, so the message runs in the mode
    // the turn has. Said rather than pretended.
    let wanted = null;
    if (busy && after !== before) {
        wanted = after;
        after = before;
        reason = 'busy';
    }
    return {
        recipient, policy, requested, before, after,
        changed: after !== before, reason, wanted, sender,
    };
}

/**
 * One sentence for both ends: the sender's tool result and the recipient's card.
 * Written by the bridge, never by a model, and free of quotes and angle brackets
 * because it travels in a tag attribute (bridge/envelopes.js).
 */
function noteFor(d) {
    const who = LABEL[d.recipient] || d.recipient;
    const asked = d.requested === 'inherit' ? null : d.requested;
    switch (d.reason) {
    case 'policy-plan':
        return d.changed
            ? `Put in plan mode by the ${who} setting for messages between sessions.`
            : `Left in plan mode, which the ${who} setting for messages between sessions asks for.`;
    case 'policy-never':
        return `Permission mode left as ${d.after}: the ${who} setting never changes it`
            + (asked ? ` (the sender asked for ${asked}).` : '.');
    case 'inherit':
        return `Permission mode left as ${d.after}, as the sender asked.`;
    case 'sender':
        return d.changed
            ? `Put in ${d.after} mode, as the sender asked.`
            : `Left in ${d.after} mode, which the sender asked for.`;
    case 'cap-bypass':
        return `Permission mode left as ${d.after} (the sender asked for bypassPermissions, `
            + 'which a message may not set).';
    case 'cap-sender':
        return `Permission mode left as ${d.after} (the sender asked for ${asked}, which is more `
            + `permissive than its own ${d.sender} mode).`;
    case 'busy':
        return `Permission mode left as ${d.after}: a turn was running, and its mode is not changed `
            + `under it. The ${d.wanted} mode was not applied — this message and the ones after it `
            + `run in ${d.after} until someone changes it.`;
    default:
        return `Permission mode is ${d.after}.`;
    }
}

module.exports = {
    MODE_RANK, MODES, REQUESTS, POLICIES, OVERRIDES, RECIPIENTS, DEFAULT_POLICY,
    rank, recipientKind, policyFor, resolve, noteFor,
};
