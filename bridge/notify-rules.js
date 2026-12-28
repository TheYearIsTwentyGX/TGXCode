'use strict';

// Whether something is worth interrupting somebody for, by category.
//
// The rules used to be fixed and split across two places: the page decided
// toasts (web/notifications.js, `turnWorthSaying`) and the bridge decided what
// the History log calls loud (bridge/notifications.js, MIN_TURN_MS), which is
// also what bridge/push.js sends to the phone. Both said: an ask always, a
// failure always, a finished turn past half a minute, never the session you are
// looking at. That stays the default. What this adds is the `notifications`
// block of the settings file (bridge/prefs.js), read here and nowhere else, so
// the toast, the log and the phone cannot disagree about a category:
//
//   turnFinished  'never' | 'background' | 'always'
//   failures      a failed turn, a send that never ran, a turn gone silent,
//                 a session stopped by its budget (bridge/budget.js)
//   permissions   a tool, a plan, sudo, a secret, a new project
//   questions     a question
//   workerTurns   'notify' | 'orchestrator' — a live worker's finished (or
//                 failed) turn says nothing itself; the inbox item its
//                 orchestrator already gets (bridge/orchestration.js) is the
//                 notification. Its asks are unaffected. The Warp pattern.
//   mutedProjects project names; everything from them is `never`, asks included
//
// **The verdict is a level, not a yes/no**, because one half of the decision can
// only be made in the page: whether you are looking at that session in a
// focused window. `background` is today's rule for the event, which the page
// finishes; `always` skips the watching test and the half-minute; `never` is
// silence, chime included. The bridge stamps the level on the broadcast
// (`notify`) and on the log row, and files the row as loud only when it is not
// `never` — which is how push follows without a rule of its own.

const LEVELS = ['never', 'background', 'always'];

// The event names this answers for, and the category each falls under.
const CATEGORY = {
    turn: 'turnFinished',
    failed: 'failures',
    'send-failed': 'failures',
    stalled: 'failures',
    budget: 'failures',
    ask: null,   // by ask kind, below
};

const ASK_CATEGORY = {
    tool: 'permissions', plan: 'permissions', sudo: 'permissions', secret: 'permissions',
    'secret-use': 'permissions', project: 'permissions',
    // An MCP server's form is a question for you, whoever asks it.
    question: 'questions', elicitation: 'questions',
};

const DEFAULTS = Object.freeze({
    turnFinished: 'background', failures: true, permissions: true, questions: true,
    workerTurns: 'notify', mutedProjects: [],
});

/**
 * @param {object} deps
 * @param {() => object} deps.settings  the `notifications` prefs block, read fresh
 * @param {(id: string) => boolean} [deps.isWorker]  a live worker of an orchestrator
 * @param {(id: string) => string|null} [deps.projectOf]  the session's project name
 */
function createRules({ settings, isWorker, projectOf } = {}) {
    const read = () => {
        let s = {};
        try { s = (settings && settings()) || {}; } catch { /* the defaults */ }
        return { ...DEFAULTS, ...s };
    };
    const worker = isWorker || (() => false);
    const project = projectOf || (() => null);

    /**
     * @param {{event: string, sessionId?: string|null, askKind?: string}} e
     * @returns {{level: 'never'|'background'|'always', category: string|null,
     *   routed: 'orchestrator'|null, muted: boolean}}
     */
    function verdict({ event, sessionId = null, askKind = 'tool' } = {}) {
        const s = read();
        const category = event === 'ask' ? (ASK_CATEGORY[askKind] || 'permissions') : (CATEGORY[event] || null);
        const out = { level: 'background', category, routed: null, muted: false };

        const name = sessionId ? project(sessionId) : null;
        if (name && Array.isArray(s.mutedProjects) && s.mutedProjects.includes(name)) {
            return { ...out, level: 'never', muted: true };
        }
        if ((event === 'turn' || event === 'failed') && sessionId
            && s.workerTurns === 'orchestrator' && worker(sessionId)) {
            return { ...out, level: 'never', routed: 'orchestrator' };
        }
        if (category === 'turnFinished') {
            out.level = LEVELS.includes(s.turnFinished) ? s.turnFinished : 'background';
        } else if (category) {
            out.level = s[category] === false ? 'never' : 'background';
        }
        return out;
    }

    return { verdict, settings: read };
}

module.exports = { createRules, LEVELS, DEFAULTS, ASK_CATEGORY };
