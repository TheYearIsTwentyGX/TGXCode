'use strict';

// Whether an orchestrator's worker starts in Claude Code's experimental Code Mode.
//
// `prefs.codeMode.workers` is the user's policy; `spawn_worker`'s `codeMode` is
// what the orchestrator asked for. `resolveWorkerCodeMode` is the one place the
// two meet, so a plain spawn and a spawn that names a task cannot disagree.
// Pure, so the whole matrix is a test (test/code-mode-workers.test.js).
//
// Decided:
//
// - **Claude only.** Codex has no Code Mode, so a Codex worker is never put in
//   it and the resolver only says the ask was ignored.
// - **`agent` refuses rather than guesses.** An orchestrator that has not said
//   true or false gets an error telling it to choose, because the user asked to
//   be sure each worker's mode was somebody's decision.
// - **An old model degrades, it does not fail.** Code Mode needs a 5.5 model or
//   later. When the *setting* turned it on and the model is known to be older,
//   the worker starts normally and the result says why; failing would make
//   `always-on` a way to lose a worker. Where the model cannot be told (the
//   CLI's own default, or a family whose numbering we do not know) the result
//   says that instead. An orchestrator that explicitly asked is not second-
//   guessed: it was told in the tool description that a 5.5 model is needed.
//
// No requires, on purpose: bridge/mcp.js loads this to word a result.

const POLICIES = Object.freeze(['default-off', 'default-on', 'agent', 'always-on', 'always-off']);
const DEFAULT_POLICY = 'default-off';
const isPolicy = (v) => POLICIES.includes(v);

// The setting as the orchestrator is told it, and as a result line quotes it.
const POLICY_WORDS = Object.freeze({
    'default-off': 'default off',
    'default-on': 'default on',
    'agent': 'you choose',
    'always-on': 'always on',
    'always-off': 'always off',
});

const MIN_MAJOR = 5;
const MIN_MINOR = 5;

/**
 * Whether `model` is a Claude model Code Mode runs on: true, false, or null
 * when that cannot be told.
 *
 * - `opus`, `sonnet`, `haiku` (bridge/models.js aliases) follow the CLI to the
 *   current model of that name, which is a 5.5 or later — true.
 * - A full id names its family and version: `claude-opus-5-5[1m]` is true,
 *   `claude-opus-4-8` and `claude-3-5-sonnet-20241022` are false.
 * - `fable`, anything else, and no model at all (the CLI picks) are null: Fable
 *   is numbered on its own, and a model nobody named is not one we know.
 */
function supportsCodeMode(model) {
    const m = String(model || '').trim().toLowerCase().replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '');
    if (!m) return null;
    if (m === 'opus' || m === 'sonnet' || m === 'haiku') return true;
    const cur = /^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-|$)/.exec(m);
    if (cur) return atLeast(Number(cur[2]), cur[3] === undefined ? 0 : Number(cur[3]));
    // The old order: claude-3-5-sonnet, claude-3-haiku.
    const old = /^claude-(\d+)(?:-(\d{1,2}))?-(opus|sonnet|haiku)(?:-|$)/.exec(m);
    if (old) return atLeast(Number(old[1]), old[2] === undefined ? 0 : Number(old[2]));
    return null;
}

function atLeast(major, minor) {
    return major > MIN_MAJOR || (major === MIN_MAJOR && minor >= MIN_MINOR);
}

/**
 * What a spawn does about Code Mode.
 *
 *   policy   one of POLICIES (anything else is the default)
 *   asked    what spawn_worker passed: true, false, or anything else for "said nothing"
 *   runtime  'claude' or another runtime's name
 *   model    the worker's resolved model, or null when the CLI picks
 *
 * Returns `{on, refusal, asked, setting, overridden, support, runtime}`:
 *   on          start the worker in Code Mode — always false off Claude
 *   refusal     a sentence for a tool error, or null; when set, nothing starts
 *   asked       true, false or null — what the orchestrator said
 *   setting     the policy actually applied
 *   overridden  the setting decided against what was asked
 *   support     'older' | 'unknown' | null — set when the setting wanted it on and the
 *               model could not take it, or could not be told
 *   runtime     echoed, so the reply can say a Codex ask was ignored
 */
function resolveWorkerCodeMode({ policy, asked, runtime = 'claude', model = null } = {}) {
    const setting = isPolicy(policy) ? policy : DEFAULT_POLICY;
    const said = typeof asked === 'boolean' ? asked : null;
    const out = { on: false, refusal: null, asked: said, setting, overridden: false, support: null, runtime };
    // Codex: never, whatever the setting, and not worth refusing over.
    if (runtime !== 'claude') return out;

    if (setting === 'agent' && said === null) {
        out.refusal = 'the user has set Code Mode for workers to "agent chooses": pass codeMode: true or '
            + 'codeMode: false on every Claude worker you start. true runs it in Claude Code\'s '
            + 'experimental Code Mode (it writes JavaScript that calls its tools; needs a 5.5 model or '
            + 'later), false runs it as an ordinary session.';
        return out;
    }

    let want;
    if (setting === 'always-on') want = true;
    else if (setting === 'always-off') want = false;
    else if (setting === 'default-on') want = said === null ? true : said;
    else if (setting === 'agent') want = said;
    else want = said === true;
    out.overridden = said !== null && want !== said
        && (setting === 'always-on' || setting === 'always-off');

    // Only a choice the setting made is second-guessed; see the header.
    const bySetting = want && (setting === 'always-on' || (setting === 'default-on' && said === null));
    if (bySetting) {
        const ok = supportsCodeMode(model);
        if (ok === false) { out.support = 'older'; want = false; }
        else if (ok === null) out.support = 'unknown';
    }
    out.on = want;
    return out;
}

/** The result line for a spawn: what happened, and which setting made it so. */
function describeCodeMode(r, { model = null } = {}) {
    if (!r) return null;
    if (r.runtime !== 'claude') {
        return r.asked === null ? null
            : 'NOTE: you passed codeMode, which a Codex worker ignores: Codex has no Code Mode.';
    }
    const word = POLICY_WORDS[r.setting] || r.setting;
    const state = r.on ? 'on' : 'off';
    const parts = [];
    if (r.setting === 'agent') parts.push(`you chose ${r.asked ? 'on' : 'off'}`);
    else if (r.overridden) parts.push(`you asked for ${r.asked ? 'on' : 'off'}`);
    else if (r.asked !== null && (r.setting === 'default-off' || r.setting === 'default-on')) {
        parts.push(`you asked for ${r.asked ? 'on' : 'off'}`);
    }
    const why = `the user's setting: ${word}${parts.length ? `; ${parts.join('; ')}` : ''}`;
    let line = `Code Mode ${state} (${why})`;
    if (r.overridden) line = `NOTE: ${line} — the setting overrode your codeMode.`;
    if (r.support === 'older') {
        line += `. NOTE: the setting asked for Code Mode, but model ${model} is older than 5.5, which `
            + 'Code Mode needs, so this worker runs as an ordinary session';
    } else if (r.support === 'unknown') {
        line += `. NOTE: could not tell whether the worker's model${model ? ` (${model})` : ' (the CLI\'s default)'}`
            + ' is 5.5 or later, which Code Mode needs; if it is not, the worker will say so'
            + ' when it starts';
    }
    return line;
}

/** What the orchestrator's brief says about spawn_worker's codeMode under this policy. */
function briefLines(policy) {
    const p = isPolicy(policy) ? policy : DEFAULT_POLICY;
    const first = '- spawn_worker takes codeMode: Claude Code\'s experimental Code Mode, where a Claude worker '
        + 'writes JavaScript that calls its tools. It needs a 5.5 model or later and is kept for the life of '
        + 'the worker. A Codex worker ignores it.';
    const rule = {
        'default-off': '  The user\'s setting: off unless you pass codeMode: true.',
        'default-on': '  The user\'s setting: on unless you pass codeMode: false.',
        'agent': '  The user\'s setting: YOU CHOOSE. Pass codeMode: true or codeMode: false on every Claude '
            + 'worker you start; a Claude spawn without it is refused.',
        'always-on': '  The user\'s setting: always on. Every Claude worker starts in Code Mode and your '
            + 'codeMode is ignored (spawn_worker says so). On a model older than 5.5 it starts as an '
            + 'ordinary session, and says so.',
        'always-off': '  The user\'s setting: always off. No worker starts in Code Mode and your codeMode is '
            + 'ignored (spawn_worker says so).',
    }[p];
    return [first, rule];
}

module.exports = {
    POLICIES, DEFAULT_POLICY, POLICY_WORDS, isPolicy, supportsCodeMode,
    resolveWorkerCodeMode, describeCodeMode, briefLines,
};
