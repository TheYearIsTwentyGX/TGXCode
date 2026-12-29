'use strict';

// Orchestrator sessions, in motion: the half of the feature that acts. The store
// — who is an orchestrator, who works for whom, what is in the inbox — is
// bridge/orchestrators.js, and is deliberately inert; this is what moves things
// between it and the runner pool.
//
// Six jobs, each small:
//
//   **Roles at spawn.** `roleOf` tells a starting `claude` whether it is an
//   orchestrator or a worker, which decides the MCP tools it lists and the
//   brief appended to its system prompt (with the user's addendum from
//   Settings). See RunnerPool#recycle for why a role change waits for a restart.
//
//   **Filing.** A worker's turn ending, a worker's report, and a worker's ask —
//   a plan, a question, a permission prompt — become inbox items instead of
//   reaching the orchestrator's conversation. A worker's asks are *also* still
//   pending on its runner exactly as before, so a window can answer them too;
//   the first answer wins, as between two windows.
//
//   **Nudging.** The one thing that does reach the orchestrator's conversation:
//   a single line saying how many items are waiting, sent only while it is idle
//   (`shouldNudge`), debounced so a burst of reports is one nudge, and not again
//   until something newer arrives. Never mid-turn, which is the whole point.
//
//   **The cap.** At most `maxRunning` workers mid-turn at once. A spawn over it
//   is queued and started when a worker's turn ends.
//
//   **The cutoff.** Past a usage threshold every busy worker and the
//   orchestrator itself are soft-stopped, and the orchestrator is paused — no
//   nudges, no spawns — until somebody presses Resume. Usage is account-wide,
//   and an orchestrator is the one thing in this app that can spend it with
//   nobody watching.
//
//   **Tasks.** A draft, or the Start dialog as it stood, handed to an
//   orchestrator as a `task` inbox item — filed and nudged like anything else,
//   so the orchestrator decides how it fits its plan rather than having a worker
//   appear behind its back. `spawn_worker({task})` is what starts one, and the
//   bridge fills in the user's settings from the item rather than trusting the
//   model to copy them. Nothing is lost on the way: Take back, or the
//   orchestrator going away, turns an unstarted task back into a draft.
//
// **Only this bridge's pool is acted on.** The store is shared with every other
// bridge on the machine; a dev bridge's orchestrator is in the everyday
// bridge's file too. Nothing here starts or stops a session unless the event
// came from this pool or the runner is in it.

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const cfg = require('./config');
const { broadcast } = require('./events');
const { resolveWorkdir } = require('./runner');
const { createWorktree } = require('./worktree');
const worktreePrep = require('./worktree-prep');
const {
    shouldNudge, usageTrips, resumeAtFor, describeCounts, cleanSettings, DEFAULT_SETTINGS,
    spawnOptsFromTask, isOpenTask, resolveWorkerModel, resolveWorkerAccount, CHOOSE,
} = require('./orchestrators');
const models = require('./models');
const codeMode = require('./code-mode');
const runtimes = require('./runtimes');
const codexModels = require('./codex/models');
const { CODEX_WINDOW_PREFIX } = require('./orchestrators');
const workerRead = require('./worker-read');
const { settled } = require('./minted');
const budget = require('./budget');
const { inTemp } = require('./sessions');
const pulls = require('./pulls');
const prStore = require('./pr-store');
const {
    orchestratorInboxEnvelope, orchestratorMessageEnvelope, isOrchestratorMessage, parseOrchestratorMessage,
} = require('./transcript');

// Handed over by server.js.
let store = null;
let pool = null;
let index = null;
let flags = null;
let prefs = null;
let usage = null;
// Codex's quota (bridge/codex/quota.js), for the cutoff of an orchestration that
// runs anything on Codex. Optional so the tests can leave it out.
let codexQuota = null;
let normalizeMode = null;
let sessionCwd = null;
let tooManyCreates = null;
// bridge/budget.js's store; null in tests that do not give one.
let budgets = null;
// bridge/account-quota.js, and `(sessionId, runtime) => id` for the account a session
// spends, null when that one was removed. Left out by most tests: every session is then
// on its runtime's own.
let quotas = null;
let accountInUse = null;
// The drafts store, and a function that tells the windows it changed — for a
// task going back to being a draft. Optional so the tests can leave them out.
let drafts = null;
let draftsChanged = () => {};
// Told of each decision a brief asks for that it did not ask for before —
// `(orchId, decisions)`. The server points it at bridge/push.js, so a question
// put to you reaches the phone; nothing else listens.
let onNewDecisions = () => {};

const NUDGE_DEBOUNCE_MS = 2000;
const nudgeTimers = new Map();
// Request ids an orchestrator answered through `answer_worker`, so the resolve
// that follows can say who answered it.
const answeredByOrchestrator = new Set();

// How long after a window's reset a paused orchestrator wakes. A minute, so the
// first turn after it lands on the new window rather than racing the reset.
let resumeGraceMs = 60_000;

function init(deps) {
    ({ store, pool, index, flags, prefs, usage, normalizeMode, sessionCwd, tooManyCreates } = deps);
    budgets = deps.budgets || null;
    drafts = deps.drafts || null;
    draftsChanged = deps.draftsChanged || (() => {});
    onNewDecisions = deps.onNewDecisions || (() => {});
    codexQuota = deps.codexQuota || null;
    quotas = deps.quotas || null;
    accountInUse = deps.accountInUse || null;
    if (Number.isFinite(deps.resumeGraceMs)) resumeGraceMs = deps.resumeGraceMs;
    pool.roleOf = roleOf;
    pool.delegateFor = (id) => store.roleOf(id) === 'worker';
    // A Codex worker is spawned under a placeholder id, which Codex replaces at
    // `thread/start`. Re-keyed here, as the pool re-keys its runner and in the
    // same tick, so the status, turn and report that follow find their worker.
    //
    // An orchestrator on Codex is the same case one level up: it is marked under
    // the create route's placeholder, because its role decides its first start,
    // and Codex names the thread in that start. Its record moves too, and the
    // placeholder is remembered for a few minutes for the one reader that can still
    // ask by it: mcp.js's `tools/list`, which Codex sends with no thread id
    // (measured on 0.172.0) and which reads the settings spawn_worker describes.
    if (typeof pool.on === 'function') {
        pool.on('minted', ({ from, to }) => {
            if (store.rekeyWorker(from, to)) {
                const o = store.orchestratorOf(to);
                if (o) emit(o.id);
            }
            if (store.rekeyOrchestrator(from, to)) {
                noteAlias(from, to);
                emit(to);
            }
        });
    }
    pool.settingsFor = ownModel;
    // A queue waits only for a move that will be made when the turn ends — not
    // for one that is itself waiting on background work, which can take hours.
    pool.holdFor = (id, r) => {
        const mv = store.pendingMove(id);
        return !!mv && (mv.force || !r.hasBackground);
    };
}

// Placeholder -> minted id, for a Codex orchestrator re-keyed a moment ago. Memory
// only and short-lived: the one caller is a `tools/list` sent as the process starts,
// so an alias older than this is one nobody will ask for. A bridge restart loses
// them, and a process it adopts listed its tools long before.
const ALIAS_MS = 10 * 60_000;
const aliases = new Map();

function noteAlias(from, to) {
    const now = Date.now();
    for (const [k, v] of aliases) if (now - v.at > ALIAS_MS) aliases.delete(k);
    aliases.set(from, { to, at: now });
}

/** The id an orchestrator is known by now, given one it may have been started under. */
function resolveId(id) {
    if (store.get(id)) return id;
    const a = aliases.get(id);
    return a && Date.now() - a.at <= ALIAS_MS && store.get(a.to) ? a.to : id;
}

/**
 * Which runtime a session runs on: its live runner's, the one the pool was asked
 * to start it on (a placeholder the index has not seen yet), or the index's.
 */
function runtimeOfSession(id) {
    const r = pool.get(id);
    if (r && r.runtime) return r.runtime;
    const asked = pool._runtimeOf && pool._runtimeOf.get(id);
    if (asked) return asked;
    const s = index.summary(id);
    return (s && s.runtime) || runtimes.DEFAULT;
}

/** The runtimes an orchestration spends: its own and its open workers', deduplicated. */
function runtimesInPlay(o) {
    const out = new Set([runtimeOfSession(o.id)]);
    for (const w of o.workers) if (!w.closedAt) out.add(w.runtime || runtimeOfSession(w.id));
    return [...out];
}

// ── accounts ───────────────────────────────────────────────────────────────

/** Every account a worker could run on: `{id, runtime, label, plan, signedIn, isDefault}` and more. */
const accountList = () => (quotas ? quotas.list() : Object.keys(runtimes.RUNTIMES)
    .map(r => ({ id: r, runtime: r, label: 'Main', plan: null, signedIn: null, isDefault: true })));

/** The account a session spends, or null when it has been removed. */
const accountOf = (id, runtime = runtimeOfSession(id)) => (accountInUse ? accountInUse(id, runtime) : runtime);

/** Runtimes with more than one account, which is when it is worth naming one. */
function namedRuntimes(list = accountList()) {
    return new Set(list.filter((a, i) => list.some((b, j) => j !== i && b.runtime === a.runtime)).map(a => a.runtime));
}

/** The accounts by name, for a list of workers. `only`: the one there is of its provider. */
function accountNames() {
    const list = accountList();
    const many = namedRuntimes(list);
    return list.map(a => ({ id: a.id, runtime: a.runtime, label: a.label, only: !many.has(a.runtime) }));
}

/** `{id, runtime}` of every account an orchestration spends: its own and its open workers'. */
function accountsInPlay(o) {
    const out = new Map([[accountOf(o.id), runtimeOfSession(o.id)]]);
    for (const w of o.workers) {
        if (w.closedAt) continue;
        const runtime = w.runtime || runtimeOfSession(w.id);
        out.set(accountOf(w.id, runtime), runtime);
    }
    out.delete(null);
    return [...out].map(([id, runtime]) => ({ id, runtime }));
}

/** The user's say on which account workers run on; `choose` if it cannot be read. */
function accountPolicy() {
    try { return prefs.forCwd().accounts.workers === 'own' ? 'own' : 'choose'; } catch { return 'choose'; }
}

function userPrefs() {
    try { return prefs.forCwd().orchestrator || {}; } catch { return {}; }
}

/** The user's Code Mode policy for workers (bridge/code-mode.js); the default if it cannot be read. */
function codeModePolicy() {
    try {
        const v = prefs.forCwd().codeMode;
        return codeMode.isPolicy(v && v.workers) ? v.workers : codeMode.DEFAULT_POLICY;
    } catch { return codeMode.DEFAULT_POLICY; }
}

/** The settings a new orchestrator starts with: the user's defaults from Settings. */
function defaultSettings() {
    const p = userPrefs();
    return cleanSettings({
        maxRunning: p.maxRunning,
        worktree: p.worktree,
        // '' in Settings is null here: "not set".
        orchestratorModel: p.orchestratorModel || null, orchestratorEffort: p.orchestratorEffort || null,
        workerModel: p.workerModel, workerEffort: p.workerEffort,
        workerDefaultModel: p.workerDefaultModel || null, workerDefaultEffort: p.workerDefaultEffort || null,
        usageStop: {
            enabled: p.usageStopEnabled, percent: p.usageStopPercent, window: p.usageStopWindow,
            limits: { five_hour: p.usageStopAllFiveHour, seven_day: p.usageStopAllWeekly },
            autoResume: p.usageStopAutoResume,
        },
    }, DEFAULT_SETTINGS);
}

/**
 * The model and effort an orchestrator's own process must run with, or null when
 * its settings leave that to the composer. The pool's `settingsFor`, so every
 * start of its process — a send, a nudge, a recycle — reads it.
 */
function ownModel(id) {
    const o = store.get(id);
    if (!o) return null;
    // Claude aliases, from bridge/models.js. A Codex orchestrator runs on whatever
    // its composer's picker says — Codex's own `model/list` — and forcing a Claude
    // name onto it would start a turn Codex refuses at the end of it.
    if (runtimeOfSession(id) !== runtimes.DEFAULT) return null;
    const { orchestratorModel: model, orchestratorEffort: effort } = o.settings;
    return model || effort ? { model: model || null, effort: effort || null } : null;
}

/**
 * Put a changed own-model setting into effect: now when the orchestrator is idle,
 * when its turn ends when it is not — the replace a composer model change does.
 * `'now'`, `'after-turn'`, or null when nothing needed to change (no process, or
 * it already runs with it; the next start reads the setting either way).
 */
function applyOwnModel(id) {
    const r = pool.get(id);
    const f = ownModel(id);
    if (!r || !f) return null;
    if ((f.model || r.model) === r.model && (f.effort || r.effort) === r.effort) return null;
    return pool.recycle(id) ? 'now' : 'after-turn';
}

/** The model lines of the brief: the list, how to choose, and what the policy is. */
function modelBrief(settings, ownRuntime = runtimes.DEFAULT) {
    const s = settings || DEFAULT_SETTINGS;
    const fixed = (v, word) => (v && v !== CHOOSE ? `fixed by the user to ${v} — every worker runs at it `
        + `whatever you pass, and spawn_worker says when it overrode you` : `yours to choose per worker${word}`);
    return [
        `- spawn_worker takes runtime: ${runtimes.orList(Object.keys(runtimes.RUNTIMES)
            .map(n => `"${n}" (${runtimes.agentOf(n).product})`))}. Left out, a worker runs on`,
        `  ${runtimes.agentOf(ownRuntime).product}, as you do. A task the user handed you keeps the runtime they picked.`,
        ...codexModelLines(),
        '- spawn_worker takes model and effort. The Claude models you may name:',
        ...models.guideLines().map(l => `  ${l}`),
        `  Efforts: ${models.EFFORTS.join(', ')}. Match the model to the work: a cheaper,`,
        '  faster one for mechanical work, the strongest for design, security or hard',
        '  debugging. An unknown name is refused.',
        `  Model: ${fixed(s.workerModel, s.workerDefaultModel ? ` (left out: ${s.workerDefaultModel})` : ' (left out: the default)')}.`,
        `  Effort: ${fixed(s.workerEffort, s.workerDefaultEffort ? ` (left out: ${s.workerDefaultEffort})` : ' (left out: the default)')}.`,
        '  A task the user handed you keeps the model and effort they picked.',
        '  These settings and names are Claude\'s; a Codex worker takes Codex\'s.',
    ];
}

/** The accounts, once there is more than one of a provider to choose between. */
function accountBrief(id) {
    const list = accountList();
    const many = namedRuntimes(list);
    if (!many.size) return [];
    const own = accountOf(id);
    const rows = list.filter(a => many.has(a.runtime)).map(a => `  - "${a.label}" (${runtimes.agentOf(a.runtime).name}${
        [a.id === own && 'yours', a.isDefault && 'the default', a.signedIn === false && 'signed out'].filter(Boolean).map(t => `, ${t}`).join('')})`);
    return [
        '- There is more than one account, each with a quota of its own:',
        ...rows,
        ...(accountPolicy() === 'own'
            ? ['  The user has fixed every worker to your account: passing another is overridden.']
            : ['  spawn_worker takes account, one of those names. Left out, a worker runs on yours.',
                '  get_usage shows what each has left: use another when yours is running low.']),
        '  A task the user handed you keeps the account they picked.',
    ];
}

/** What the brief says about a Codex worker's model: Codex's own list, never ours. */
function codexModelLines() {
    const list = codexModels.cached();
    const ids = list && list.models.length ? list.models.map(m => `${m.id}${m.default ? ' (default)' : ''}`) : null;
    return [
        '- A Codex worker\'s model is one of Codex\'s own: '
            + (ids ? `${ids.join(', ')}.` : 'leave it out for Codex\'s default.')
            + ' Its effort is low, medium or high (some models offer more).',
    ];
}

// ---------------------------------------------------------------------------
// Roles and briefs
// ---------------------------------------------------------------------------

function orchestratorBrief(id) {
    const add = String(userPrefs().addendum || '').trim();
    const o = store.get(id);
    const rt = runtimeOfSession(id);
    // A runtime that names its own sessions starts this one under a placeholder,
    // so the id is said only once it is the real one. Nothing needs it said: the
    // tools learn it from each call (`--session-from-call`).
    const known = !runtimes.mintsId(rt) || !!index.summary(id);
    const move = rt === runtimes.DEFAULT
        ? ['- move_session moves you to another working directory when this turn ends:',
            '  when the user asks, or when you find you are stuck in a worker\'s worktree. A',
            '  `cd` there is what strands you, so read a worker\'s files by absolute path.']
        : ['- move_session moves you to another working directory when this turn ends,',
            '  when the user asks. Read a worker\'s files by absolute path.'];
    return [
        '# You are an orchestrator',
        '',
        `You are an orchestrator session in TGXCode (${known ? `session id ${id}`
            : 'your session id is the thread id Codex gave you'}). You coordinate`,
        'worker sessions rather than doing the work yourself: break the task down, start',
        'workers with spawn_worker (each gets its own git worktree by default), and steer',
        'them to done.',
        '',
        'Workers do not talk to you directly. Everything they produce — reports, plans',
        'waiting for approval, permission prompts, questions, and the final message of',
        'each turn they finish — goes into your inbox. TGXCode tells you when items are',
        'waiting with a one-line message, only while you are idle. Then call next_message',
        '(pass max to take several), deal with each item, and end your turn. Do not poll',
        'in a loop: when nothing is waiting, finish your turn and you will be told.',
        '',
        '- Items of kind plan, permission and ask mean a worker is blocked until somebody',
        '  answers. Answer them with answer_worker. Approve a plan only if it does what you',
        '  asked; deny with feedback to send it back. The user may answer one first — you',
        '  will be told.',
        '- send_to_worker gives a worker more instructions or an answer to its question.',
        '- read_worker shows a worker\'s transcript. Start with mode digest; use tail or',
        '  full only when you need detail, and ask to have the worker summarise itself.',
        '- At most a few workers run at once; extra spawns are queued, not refused.',
        ...modelBrief(o && o.settings, rt),
        ...codeMode.briefLines(codeModePolicy()),
        ...accountBrief(id),
        '- get_usage shows the account\'s quota. If it passes the configured cutoff,',
        '  TGXCode stops everything: you and your workers mid-turn. Depending on the',
        '  settings it waits for the user, or wakes you once the window resets with a',
        '  note listing the workers that were cut off — tell those to carry on.',
        '  set_auto_resume switches that for you alone, when the user asks you to carry',
        '  on (or not) by yourself; they see that you did, and why. Claude\'s windows count',
        '  while anything here runs on Claude, Codex\'s while anything runs on Codex.',
        '- close_worker when a worker is finished with, so it stops counting.',
        ...move,
        '- Items of kind task are work the user handed you, from a draft or the Start',
        '  dialog: a prompt plus the settings they chose. Fit it into your plan, brief and',
        '  merge order. Start it with spawn_worker passing task: <itemId> — its directory,',
        '  model, effort, permission mode and test flag carry over, and you may add context',
        '  with prompt, keeping the user\'s words. Or fold it into a running worker with',
        '  send_to_worker passing task. If you will not do it, say why as a decision in',
        '  set_summary; the user can take it back.',
        '',
        'Keep a brief for the user with set_summary: one or two short paragraphs on',
        'what has been done, what is in flight, and anything waiting on them. Rewrite it',
        'after each batch of inbox items you handle and whenever you spawn or close a',
        'worker. It is what the user reads to catch up — keep it current rather than',
        'complete. Markdown is supported in it, in goal and in decision questions (bold, `code`,',
        'links, lists); the page renders it. Its structured fields are drawn on the orchestrator page, so fill them:',
        '- goal: the overall task in one line.',
        '- decisions: every question you need the user to answer, as a list — not asked',
        '  in prose, where it scrolls away unanswered. Give options when there are a few',
        '  obvious answers, and worker when it is about one worker. The user\'s answer',
        '  arrives as a message starting "Re: <question>"; act on it, then leave that',
        '  question out of the next set_summary.',
        '- mergeOrder: the PR numbers in the order they should land, once there are any.',
        ...(add ? ['', '## From the user', '', add] : []),
    ].join('\n');
}

function workerBrief(orchId, origin = null) {
    const add = String(userPrefs().workerAddendum || '').trim();
    const from = origin
        ? ['', `This work began as the user's ${origin.from === 'draft' ? 'draft' : 'request'}`
            + `${origin.title ? ` "${origin.title}"` : ''}, handed to your orchestrator.`]
        : [];
    return [
        '# You are a worker',
        '',
        `You were started by an orchestrator session (${orchId}) in TGXCode, which`,
        'hands you work and reads what you report. It is a model, not the user.',
        '',
        '- The final message of every turn you finish is forwarded to it automatically,',
        '  so end each turn by saying plainly where things stand.',
        '- report_to_orchestrator files something in its inbox: kind "question" when you',
        '  are blocked on a decision (then end your turn — the answer comes as a message),',
        '  "update" for progress worth knowing mid-turn, "done" when the work is finished,',
        '  with what you did and where it is (branch, PR).',
        '- Your plans and permission prompts go to the orchestrator for approval.',
        '- Messages from it arrive wrapped in <orchestrator-message>.',
        ...from,
        ...(add ? ['', '## From the user', '', add] : []),
    ].join('\n');
}

function roleOf(sessionId) {
    const role = store.roleOf(sessionId);
    if (role === 'orchestrator') return { role, brief: orchestratorBrief(sessionId) };
    if (role === 'worker') {
        const o = store.orchestratorOf(sessionId);
        const w = o.workers.find(x => x.id === sessionId);
        return { role, brief: workerBrief(o.id, w && w.origin) };
    }
    return null;
}

// ---------------------------------------------------------------------------
// Read side
// ---------------------------------------------------------------------------

function workerRow(w) {
    const r = pool.get(w.id);
    const st = r ? r.status() : null;
    const s = index.summary(w.id);
    return {
        id: w.id,
        title: (s && s.title) || w.title,
        cwd: w.cwd,
        worktree: w.worktree,
        spawnedAt: w.spawnedAt,
        closedAt: w.closedAt,
        state: st ? st.state : 'stopped',
        pending: st && st.pendingPermission ? st.pendingPermission.kind : null,
        // The live process's when there is one — the user may have changed it
        // from the composer since — else what it was started with. Null: inherit.
        model: r ? r.model || null : w.model || null,
        effort: r ? r.effort || null : w.effort || null,
        modelSource: w.modelSource || null,
        pr: workerPr(s),
        origin: w.origin || null,
        runtime: w.runtime || runtimeOfSession(w.id),
        account: accountOf(w.id, w.runtime || undefined),
        accountSource: w.accountSource || null,
    };
}

/**
 * An open task as the payload carries it: the item's settings without its
 * prompt, which can be long — `text` is the first 8000 characters of it.
 */
function taskRow(i) {
    const { prompt, ...rest } = i.task || {};
    return { id: i.id, at: i.at, status: i.status, text: i.text, ...rest };
}

/**
 * The newest pull request a worker's transcript links, with its status where
 * pr-store already has one. Memory only, as pr-owners is: the payload is built
 * on every filing, and a `gh` call there would put GitHub between a worker
 * reporting and the window hearing about it. A PR the store has not seen yet
 * comes back `status: "unknown"` with its number and url, which is still
 * something to link to.
 */
function workerPr(s) {
    const list = (s && s.prs) || [];
    const last = list[list.length - 1];
    if (!last || last.number == null) return null;
    const [r] = pulls.resolveBatch([last], prStore.lookup);
    return {
        number: last.number, url: last.url || null, repo: r.repo || null,
        title: r.title || null, status: r.status, label: r.label || null,
    };
}

/** Everything a client draws an orchestrator from. Also the `orchestrator` event. */
function payload(id) {
    const o = store.get(id);
    if (!o) return { orchestratorId: id, enabled: false };
    const inbox = o.inbox.slice(-100).reverse();
    return {
        orchestratorId: id,
        enabled: true,
        // The agent it runs on, and every agent this orchestration spends — which
        // decides whose usage windows its cutoff watches (`windowsFor`).
        runtime: runtimeOfSession(id),
        runtimes: runtimesInPlay(o),
        // The accounts it spends, whose windows the cutoff watches.
        accounts: accountsInPlay(o).map(a => a.id),
        settings: o.settings,
        paused: o.paused,
        summary: o.summary,
        workers: o.workers.map(workerRow),
        // A spawn being started — its worktree still being made — is on neither
        // list in the store: off the queue, not yet a worker. Shown at the end
        // of the queue, so a look in that window does not lose it.
        pendingSpawns: [
            ...o.pendingSpawns.map(p => ({ id: p.id, title: p.title, at: p.at, origin: p.origin || null })),
            ...[...(launching.get(id) || new Map()).values()].map(p => ({ ...p, starting: true })),
        ],
        // Separate from `inbox`, which is only the newest hundred: a task the
        // orchestrator has ignored for a day must not fall off the page.
        openTasks: store.openTasks(id).map(taskRow),
        unread: o.inbox.filter(i => i.status === 'new').length,
        inbox,
        location: location(id),
    };
}

/**
 * Where the orchestrator is: `{cwd, projectCwd, inWorktree, override, pending}`, or null
 * for a session the index has not seen yet. `cwd` is the live process's
 * directory when there is one and otherwise where the next message would start
 * it — the two differ only for a process started before a move, which the move
 * itself replaces. `override` is the move still in force, `{cwd, from, at}`;
 * `pending` the one waiting for the turn to end, `{cwd, from, force, at}`.
 */
function location(id) {
    const s = index.summary(id);
    if (!s) return null;
    const r = pool.get(id);
    const cwd = r ? r.cwd : sessionCwd(s);
    const home = s.projectCwd || null;
    const rec = index.get(id);
    return {
        cwd,
        projectCwd: home,
        inWorktree: inWorktreeOf(cwd, home),
        override: store.cwdOverride(id, rec && rec.meta),
        pending: store.pendingMove(id),
    };
}

function inWorktreeOf(cwd, home) {
    if (!cwd || !home || cwd === home) return false;
    const base = path.join(home, '.claude', 'worktrees') + path.sep;
    return cwd.startsWith(base);
}

// A burst of filings — six workers finishing at once — is one broadcast per
// orchestrator and one `sessions-changed`, not one each: that event makes every
// window and phone refetch the whole session list.
const EMIT_DEBOUNCE_MS = 250;
const emitTimers = new Map();
let listTimer = null;

function emit(id) {
    if (emitTimers.has(id)) return;
    const t = setTimeout(() => {
        emitTimers.delete(id);
        broadcast('orchestrator', payload(id));
    }, EMIT_DEBOUNCE_MS);
    t.unref();
    emitTimers.set(id, t);
    if (!listTimer) {
        listTimer = setTimeout(() => {
            listTimer = null;
            broadcast('sessions-changed', { at: Date.now() });
        }, EMIT_DEBOUNCE_MS);
        listTimer.unref();
    }
}

// ---------------------------------------------------------------------------
// Nudging
// ---------------------------------------------------------------------------

function scheduleNudge(orchId) {
    if (!store.get(orchId) || nudgeTimers.has(orchId)) return;
    const t = setTimeout(() => { nudgeTimers.delete(orchId); nudge(orchId); }, NUDGE_DEBOUNCE_MS);
    t.unref();
    nudgeTimers.set(orchId, t);
}

function nudge(orchId) {
    const o = store.get(orchId);
    const r = pool.get(orchId);
    if (!shouldNudge(o, r ? r.status() : null)) return false;
    const summary = index.summary(orchId);
    if (!summary) return false;
    const unread = store.unread(orchId);
    const counts = {};
    for (const i of unread) counts[i.kind] = (counts[i.kind] || 0) + 1;
    const text = orchestratorInboxEnvelope({
        count: unread.length, counts, summary: describeCounts(unread),
    });
    const runner = r || pool.ensure(orchId, {
        cwd: sessionCwd(summary), permissionMode: normalizeMode(summary.permissionMode),
    });
    runner.send(text, [], { origin: 'orchestrator-inbox' });
    store.noteNudged(orchId, Math.max(...unread.map(i => i.seq)));
    return true;
}

// ---------------------------------------------------------------------------
// Filing
// ---------------------------------------------------------------------------

function file(orchId, item) {
    const row = store.push(orchId, item);
    if (!row) return null;
    emit(orchId);
    scheduleNudge(orchId);
    return row;
}

/**
 * The orchestrator turned its own auto-resume on or off. Filed for the user's
 * sake — it is on the page's Activity and in the history — and filed read, so
 * the orchestrator is not nudged about something it just did.
 */
function noteAutoResume(orchId) {
    const o = store.get(orchId);
    if (!o) return null;
    const u = o.settings.usageStop;
    const why = u.autoResumeBy && u.autoResumeBy.reason;
    const row = store.push(orchId, {
        kind: 'note',
        text: `Auto-resume turned ${u.autoResume ? 'on' : 'off'} by the orchestrator${why ? `: ${why}` : '.'}`,
    });
    if (row) store.settle(orchId, row.id, { status: 'read', by: 'agent' });
    return row;
}

/** A worker's report, from `report_to_orchestrator`. */
function report(workerId, kind, text) {
    const o = store.orchestratorOf(workerId);
    if (!o) return null;
    if (kind === 'done') store.noteDone(workerId, true);
    return file(o.id, { workerId, kind, text });
}

function askText(p) {
    const input = p.input || {};
    if (p.kind === 'plan') return String(input.plan || '');
    if (p.kind === 'question') {
        return (input.questions || []).map((q) => {
            const opts = (q.options || []).map(o => `  - ${o.label}${o.description ? `: ${o.description}` : ''}`);
            return [`${q.question}${q.multiSelect ? ' (pick any)' : ''}`, ...opts].join('\n');
        }).join('\n\n');
    }
    const detail = p.description || (input.command ? `$ ${input.command}` : JSON.stringify(input).slice(0, 2000));
    return `${p.displayName || p.tool}: ${detail}`;
}

function onPermissionRequest(p) {
    const o = store.orchestratorOf(p.sessionId);
    if (!o) return;
    // An MCP server's form is the person's to fill in, never a model's: the
    // orchestrator is told the worker is waiting on them, with nothing to answer.
    if (p.kind === 'elicitation') {
        const i = p.input || {};
        file(o.id, {
            workerId: p.sessionId, kind: 'update',
            text: `Waiting on the person: the MCP server ${i.server || ''} asked them for input`
                + `${i.message ? ` ("${String(i.message).slice(0, 200)}")` : ''}. Only they can answer it.`,
        });
        return;
    }
    file(o.id, {
        workerId: p.sessionId,
        kind: p.kind === 'plan' ? 'plan' : p.kind === 'question' ? 'ask' : 'permission',
        text: askText(p),
        requestId: p.requestId,
        ask: { kind: p.kind, tool: p.tool, displayName: p.displayName, input: p.input },
    });
}

const STALE_OUTCOMES = new Set(['superseded', 'abandoned', 'stopped', 'auto-denied']);

function onPermissionResolved(p) {
    const o = store.orchestratorOf(p.sessionId);
    if (!o) return;
    const item = store.byRequest(p.sessionId, p.requestId);
    if (!item || item.status === 'resolved' || item.status === 'stale') {
        answeredByOrchestrator.delete(p.requestId);
        return;
    }
    const byOrch = answeredByOrchestrator.delete(p.requestId);
    const wasRead = item.status === 'read';
    store.settle(o.id, item.id, {
        status: STALE_OUTCOMES.has(p.outcome) ? 'stale' : 'resolved',
        outcome: p.outcome, by: byOrch ? 'orchestrator' : 'user',
    });
    // The orchestrator has seen this one and may be about to answer it; tell it
    // somebody else did. An unread one just leaves the inbox quietly.
    if (!byOrch && wasRead && !STALE_OUTCOMES.has(p.outcome)) {
        const w = store.worker(o.id, p.sessionId);
        file(o.id, {
            workerId: p.sessionId, kind: 'note',
            text: `The user answered ${w && w.title ? `"${w.title}"` : 'a worker'}'s ${item.kind} `
                + `(${p.outcome}) before you did — there is nothing left to answer there.`,
        });
    } else {
        emit(o.id);
    }
}

function onTurnComplete(res) {
    const id = res.sessionId;
    if (store.get(id)) {
        checkUsage();
        scheduleNudge(id);
        return;
    }
    const o = store.orchestratorOf(id);
    if (!o) return;
    const w = store.worker(o.id, id);
    if (w && !w.closedAt) {
        if (w.reportedDone) {
            store.noteDone(id, false);
            emit(o.id);
        } else {
            const r = pool.get(id);
            const text = (r && r.lastResultText) || '(the turn ended without a final message)';
            file(o.id, { workerId: id, kind: 'turn', text: res.isError ? `[ended with an error] ${text}` : text });
        }
    }
    drainSpawns(o.id);
    checkUsage();
}

/** The orchestrator going idle by any route — a stop, an answered ask — is a chance to nudge. */
function onStatus(s) {
    if (!s || !s.sessionId) return;
    if (store.pendingMove(s.sessionId)) scheduleSettle(s.sessionId);
    if (store.get(s.sessionId) && s.state === 'idle') scheduleNudge(s.sessionId);
    else noteWorkerStatus(s);
}

// What each worker last looked like in a payload, so a status tick that changed
// neither its state nor what it waits on — most of them: `status` also moves on
// every busySince and mode — does not rebroadcast the whole orchestrator.
const workerSeen = new Map();

/** A worker's state moving is a change to its orchestrator's payload; say so. */
function noteWorkerStatus(s) {
    const o = store.orchestratorOf(s.sessionId);
    if (!o) return;
    const sig = `${s.state}|${s.pendingPermission ? s.pendingPermission.kind : ''}`;
    if (workerSeen.get(s.sessionId) === sig) return;
    workerSeen.set(s.sessionId, sig);
    emit(o.id);
}

// ---------------------------------------------------------------------------
// Workers
// ---------------------------------------------------------------------------

// Starts in progress, per orchestrator. A worker has no runner — and so does
// not count as running — until its worktree exists, which is an await; without
// these a drain or a batch of parallel spawn_worker calls all saw the same
// headroom and started every one of them.
const starting = new Map();

function reserve(orchId) {
    starting.set(orchId, (starting.get(orchId) || 0) + 1);
}

function release(orchId) {
    const n = (starting.get(orchId) || 1) - 1;
    if (n > 0) starting.set(orchId, n);
    else starting.delete(orchId);
}

// The same starts by name, for the payload: `{id, title, at, origin}` per
// sessionId, from before the worktree is made until the worker is filed.
const launching = new Map();

function noteLaunching(orchId, sessionId, row) {
    if (!launching.has(orchId)) launching.set(orchId, new Map());
    launching.get(orchId).set(sessionId, row);
}

function doneLaunching(orchId, sessionId) {
    const m = launching.get(orchId);
    if (!m) return;
    m.delete(sessionId);
    if (!m.size) launching.delete(orchId);
}

function running(orchId) {
    return (starting.get(orchId) || 0) + store.openWorkers(orchId).filter((w) => {
        const r = pool.get(w.id);
        return r && (r.state === 'busy' || r.state === 'starting');
    }).length;
}

function slug(s) {
    return String(s || 'worker').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
        .slice(0, 32) || 'worker';
}

function refuse(status, message) {
    const err = new Error(message);
    err.status = status;
    return err;
}

/**
 * Start a worker, or queue it when the cap is reached. `opts` is what
 * `spawn_worker` takes: {prompt, title, cwd, worktree, permissionMode, model, effort}.
 */
async function spawn(orchId, opts) {
    const o = store.get(orchId);
    if (!o) throw refuse(404, 'that session is not an orchestrator');
    if (o.paused) {
        throw refuse(409, `this orchestrator is paused (${o.paused.reason}) — nothing new starts `
            + 'until the user resumes it');
    }
    // Checked before a task is claimed, so a typo does not use one up. Only
    // what the orchestrator named: a task's own model is the user's pick.
    const asked = { model: opts.model || null, effort: opts.effort || null };
    // Which agent the worker runs on. A task's is the user's pick and wins, as its
    // model does; otherwise what spawn_worker said, otherwise the orchestrator's own.
    const taskItem = opts.task ? store.item(orchId, String(opts.task)) : null;
    // What spawn_worker said about Code Mode, read before a task's settings replace `opts`.
    const askedAccount = opts.account || null;
    const askedCodeMode = typeof opts.codeMode === 'boolean' ? opts.codeMode : null;
    const taskRuntime = taskItem && taskItem.task ? taskItem.task.runtime || runtimes.DEFAULT : null;
    const runtime = taskRuntime || (opts.runtime ? String(opts.runtime) : runtimeOfSession(orchId));
    if (!runtimes.known(runtime)) {
        throw refuse(400, `unknown runtime "${runtime}" — use ${runtimes.orList(Object.keys(runtimes.RUNTIMES))}, or leave it out`);
    }
    // Another runtime's models are its own (Codex's `model/list`), so Settings'
    // worker model, which names Claude's, does not apply to it. Such a task keeps
    // the user's pick, as before; anything else is checked against that runtime's
    // list (its `models` in bridge/runtimes/index.js), and when the list cannot be
    // had, or the runtime has none, the name is passed on for the runtime to judge.
    const claudeWorker = runtime === runtimes.DEFAULT;
    if (!claudeWorker && taskRuntime) { asked.model = null; asked.effort = null; }
    if (!claudeWorker && (asked.model || asked.effort)) {
        const provider = runtimes.lookup(runtime).models;
        const list = (provider ? await provider({}) : null) || {};
        const ids = (list.models || []).map(m => m.id);
        const name = runtimes.agentOf(runtime).name;
        if (asked.model && ids.length && !ids.includes(asked.model)) {
            throw refuse(400, `unknown ${name} model "${asked.model}" — use one of: ${ids.join(', ')}, `
                + `or leave it out for ${name}'s default`);
        }
        const efforts = list.efforts && list.efforts.length ? list.efforts : null;
        if (asked.effort && efforts && !efforts.includes(asked.effort)) {
            throw refuse(400, `unknown ${name} effort "${asked.effort}" — use one of: ${efforts.join(', ')}, `
                + 'or leave it out');
        }
    }
    if (claudeWorker && asked.model && !models.isModel(asked.model)) {
        throw refuse(400, `unknown model "${asked.model}" — use one of: ${models.MODEL_IDS.join(', ')}, `
            + 'or leave it out');
    }
    if (claudeWorker && asked.effort && !models.isEffort(asked.effort)) {
        throw refuse(400, `unknown effort "${asked.effort}" — use one of: ${models.EFFORTS.join(', ')}, `
            + 'or leave it out');
    }
    // The await above is the last one before the claim, so two calls naming the
    // same task still cannot both start it: whichever resumes first claims it.
    if (!store.get(orchId)) throw refuse(404, 'that session is not an orchestrator');
    // A task: the user's settings, filled in from the item. Claimed before the
    // first await so two calls naming the same task cannot both start it, and
    // given back if the start fails, so a worktree that could not be made does
    // not lose what the user wrote.
    const item = opts.task ? openTask(orchId, opts.task) : null;
    if (item) opts = spawnOptsFromTask(item.task, opts);
    opts = { ...opts, runtime };
    // Decided now rather than at start, so a queued spawn's reply can say it too.
    const chosen = !claudeWorker
        ? resolveWorkerModel({ ...o.settings, workerModel: CHOOSE, workerEffort: CHOOSE,
            workerDefaultModel: null, workerDefaultEffort: null }, asked, item ? item.task : null)
        : resolveWorkerModel(o.settings, asked, item ? item.task : null);
    opts = { ...opts, model: chosen.model, effort: chosen.effort, modelSource: chosen.source };
    const said = { model: chosen.model, effort: chosen.effort, modelSource: chosen.source,
        overridden: chosen.overridden, ...(!claudeWorker ? { runtime } : {}) };
    if (!opts.prompt || !String(opts.prompt).trim()) throw refuse(400, 'prompt is required');
    // Code Mode: the user's policy against what the orchestrator asked. Decided
    // here, on the model it will run with, so a task and a plain spawn agree and
    // a queued spawn's reply can say it. Refused before the task is settled.
    const cm = codeMode.resolveWorkerCodeMode({ policy: codeModePolicy(), asked: askedCodeMode,
        runtime, model: chosen.model });
    if (cm.refusal) throw refuse(400, cm.refusal);
    opts = { ...opts, codeMode: cm.on };
    said.codeMode = { on: cm.on, setting: cm.setting, asked: cm.asked, overridden: cm.overridden,
        support: cm.support, text: codeMode.describeCodeMode(cm, { model: chosen.model }) };
    // The account: the user's setting and the user's pick against what was asked. One
    // already past the cutoff is refused, because a worker on it would stop everything.
    const acct = resolveWorkerAccount({ policy: accountPolicy(), asked: askedAccount, task: item ? item.task.account : null,
        runtime, own: { id: accountOf(orchId), runtime: runtimeOfSession(orchId) }, accounts: accountList() });
    if (acct.refusal) throw refuse(400, acct.refusal);
    refuseSpent(o, acct.account);
    opts = { ...opts, account: acct.account.id, accountSource: acct.source === 'inherit' ? null : acct.source };
    said.account = { id: acct.account.id, label: acct.account.label, source: acct.source, overridden: acct.overridden,
        only: !namedRuntimes().has(runtime) };
    // The orchestrator may tighten its workers' budget, never loosen the user's.
    const capped = budget.tighter(opts.budget || null, o.settings.workerBudget || null);
    const unfit = budget.fitsRuntime(opts.budget || null, runtime);
    if (unfit) throw refuse(400, unfit);
    opts = { ...opts, budget: budget.limitFor(capped, runtime) };
    if (item) store.settle(orchId, item.id, { status: 'resolved', outcome: 'spawned', by: 'orchestrator' });
    if (running(orchId) >= o.settings.maxRunning) {
        const row = store.queueSpawn(orchId, {
            prompt: String(opts.prompt), title: opts.title || null, opts, origin: opts.origin || null,
        });
        emit(orchId);
        return { queued: true, id: row.id, position: store.get(orchId).pendingSpawns.length,
            running: running(orchId), maxRunning: o.settings.maxRunning, ...said };
    }
    try {
        return { queued: false, ...(await startWorker(orchId, opts)), ...said };
    } catch (err) {
        if (item) { store.reopen(orchId, item.id); emit(orchId); }
        throw err;
    }
}

/** A task item this orchestrator can still act on, or a refusal saying why not. */
function openTask(orchId, itemId) {
    const item = store.item(orchId, String(itemId));
    if (!item || item.kind !== 'task' || !item.task) {
        throw refuse(404, 'no task with that itemId in your inbox — see next_message');
    }
    if (!isOpenTask(item)) {
        throw refuse(409, item.outcome === 'withdrawn'
            ? 'the user took that task back — do not start it'
            : `that task was already handled (${item.outcome || item.status})`);
    }
    return item;
}

/**
 * Start one worker, holding a slot for it from the first line.
 *
 * The reservation is taken here rather than by each caller: an async function
 * runs synchronously up to its first await, so this still happens before any
 * other spawn or drain can look — and there is no second call site to forget.
 * It is given back the moment the worker's runner exists (from then on the
 * runner itself counts), or when the start fails — and a failure lets the
 * queue move, since nothing else would: a queue only drains when a running
 * worker's turn ends, and the one that failed never had one.
 */
async function startWorker(orchId, opts) {
    reserve(orchId);
    let held = true;
    const free = () => {
        if (!held) return;
        held = false;
        release(orchId);
    };
    try {
        return await launch(orchId, opts, free);
    } catch (err) {
        free();
        drainSpawns(orchId);
        throw err;
    } finally {
        free();
    }
}

async function launch(orchId, opts, free) {
    const o = store.get(orchId);
    const summary = index.summary(orchId);
    const base = opts.cwd || (summary ? sessionCwd(summary) : null);
    if (!base) throw refuse(400, 'cwd is required — the orchestrator\'s own directory is not known yet');
    // Again for one that was queued: its account may be gone by now, or used up.
    if (opts.account) {
        const account = accountList().find(a => a.id === opts.account);
        if (!account) throw refuse(409, 'the account it was to run on has been removed');
        refuseSpent(o, account);
    }
    if (tooManyCreates()) throw refuse(429, 'too many sessions started in the last minute — try again shortly');

    const title = String(opts.title || '').trim() || String(opts.prompt).split('\n')[0].slice(0, 60);
    const sessionId = randomUUID();
    const wantTree = opts.worktree === undefined || opts.worktree === null
        ? o.settings.worktree : opts.worktree !== false;

    noteLaunching(orchId, sessionId, { id: sessionId, title, at: Date.now(), origin: opts.origin || null });
    emit(orchId);
    try {
        return await place(orchId, opts, free, { o, base, title, sessionId, wantTree });
    } finally {
        doneLaunching(orchId, sessionId);
        emit(orchId);
    }
}

async function place(orchId, opts, free, { o, base, title, sessionId, wantTree }) {
    let worktree = null;
    let startIn = base;
    if (wantTree) {
        const repo = resolveWorkdir(base);
        const name = typeof opts.worktree === 'string' && opts.worktree.trim()
            ? opts.worktree.trim() : `${slug(title)}-${sessionId.slice(0, 6)}`;
        try {
            const wt = await createWorktree(repo, name, opts.worktreeBase || undefined,
                { allow: (p) => cfg.withinRoots(p) });
            worktree = { path: wt.path, branch: wt.branch };
            startIn = wt.path;
            // Its .worktreeinclude files, a port block, and setup if approved —
            // the worker's first message waits for setup (bridge/worktree-prep.js).
            // Never `setup: true`: approving a command is a person's act.
            const prep = await worktreePrep.prepare(wt.path, { sessionId });
            worktree.prep = {
                ports: prep.ports,
                copied: prep.include ? prep.include.copied.length : 0,
                setup: prep.setup ? prep.setup.state : null,
            };
        } catch (err) {
            throw refuse(err.code === 'worktree-exists' ? 409 : 400,
                `could not make a worktree: ${err.message}. Pass worktree: false to start in ${base} instead.`);
        }
    }

    // Filed before the spawn: the role is read off the store as `claude` starts.
    const runtime = opts.runtime || 'claude';
    store.addWorker(orchId, { id: sessionId, title, cwd: startIn, worktree, origin: opts.origin || null,
        model: opts.model || null, effort: opts.effort || null, modelSource: opts.modelSource || null,
        runtime, accountSource: opts.accountSource || null });
    // Code Mode, only when spawn_worker asked for it, and only on Claude.
    // Marked before the start, which is where `claude` pins it.
    if (opts.codeMode === true && runtime === 'claude') flags.set(sessionId, { codeMode: true });
    try {
        pool.create({
            sessionId, cwd: startIn, prompt: String(opts.prompt),
            model: opts.model || null, effort: opts.effort || null,
            permissionMode: normalizeMode(opts.permissionMode || 'auto'),
            runtime, account: opts.account || null, origin: 'orchestrator-spawn',
        });
    } catch (err) {
        store.closeWorker(orchId, sessionId);
        worktreePrep.abandon(sessionId);
        throw refuse(400, err.message);
    }
    // The runner counts now; the reservation would count it twice.
    free();
    // A Codex worker's id is Codex's: the `minted` handler in init() has moved
    // the row by the time this resolves, and the label and the reply want the
    // id the worker will be known by.
    let id = sessionId;
    const got = await settled(pool, { sessionId }, runtime);
    if (got.error) {
        store.closeWorker(orchId, sessionId);
        emit(orchId);
        throw refuse(502, `the worker did not start: ${got.error}`);
    }
    id = got.out.sessionId;
    if (budgets && opts.budget) {
        budgets.set(id, opts.budget, { source: { kind: 'worker', id, title, orchId } });
    }
    const parentFlags = flags.get(orchId);
    // A test orchestrator's workers are test sessions, and so is a test draft's.
    flags.set(id, { title, ...(parentFlags.test || opts.test ? { test: true } : {}) });
    index.note(id);
    emit(orchId);
    return { sessionId: id, title, cwd: startIn, worktree, ...(runtime !== 'claude' ? { runtime } : {}) };
}

function drainSpawns(orchId) {
    const o = store.get(orchId);
    if (!o || o.paused) return;
    while (o.pendingSpawns.length && running(orchId) < o.settings.maxRunning) {
        const next = store.takeSpawn(orchId);
        startWorker(orchId, { ...next.opts, prompt: next.prompt, title: next.title }).catch((err) => {
            file(orchId, { kind: 'note', text: `A queued worker "${next.title || 'untitled'}" could `
                + `not be started: ${err.message}\n\nIts prompt, to start it again with:\n${next.prompt}` });
        });
    }
}

function ownWorker(orchId, workerId) {
    if (!store.get(orchId)) throw refuse(404, 'that session is not an orchestrator');
    const w = store.worker(orchId, workerId);
    if (!w) throw refuse(404, 'no worker with that id belongs to this orchestrator — see list_workers');
    return w;
}

function runnerFor(w) {
    const r = pool.get(w.id);
    if (r) return r;
    const s = index.summary(w.id);
    return pool.ensure(w.id, {
        cwd: s ? sessionCwd(s) : w.cwd,
        permissionMode: normalizeMode(s ? s.permissionMode : 'auto'),
    });
}

function envelope(orchId, text) {
    const s = index.summary(orchId);
    return orchestratorMessageEnvelope({ from: orchId, fromTitle: s && s.title, text });
}

function sendTo(orchId, workerId, text, { task = null } = {}) {
    const w = ownWorker(orchId, workerId);
    if (w.closedAt) throw refuse(409, 'that worker is closed');
    // Folding a task into a worker that is already on something close to it.
    // With no text of its own, the task's prompt is what is sent.
    const item = task ? openTask(orchId, task) : null;
    if (item && !String(text || '').trim()) text = item.task.prompt;
    if (!String(text || '').trim()) throw refuse(400, 'text is required');
    const r = runnerFor(w);
    const entry = r.send(envelope(orchId, text), [], { origin: 'orchestrator-message' });
    if (item) {
        store.settle(orchId, item.id, { status: 'resolved', outcome: 'sent-to-worker', by: 'orchestrator' });
        emit(orchId);
    }
    const st = r.status();
    return { ok: true, queued: st.queue.some(q => q.id === entry.id), state: st.state };
}

const ASK_PROMPT = 'Your orchestrator asks for a summary of where you are: in 200 words or fewer, '
    + 'what you have done, what is left, and anything you are blocked on. Reply with that and '
    + 'nothing else — do not carry on with the work in this turn.';

async function read(orchId, workerId, { mode = 'digest', turns, offset } = {}) {
    const w = ownWorker(orchId, workerId);
    if (mode === 'ask') {
        sendTo(orchId, workerId, ASK_PROMPT);
        return { text: 'Asked. The worker\'s summary will arrive in your inbox as its next turn report.' };
    }
    const rec = index.get(workerId);
    if (!rec || !rec.file) {
        const text = 'That worker has no transcript yet — it may still be starting. Try again in a few seconds.';
        // A digest keeps its shape with nothing to read, so a page drawing
        // `fields` gets null rather than a missing key.
        return mode === 'digest' ? { text, headline: null, fields: null } : { text };
    }
    if (mode === 'tail') return workerRead.tail(rec.file, Number(turns) || 3);
    if (mode === 'full') return workerRead.full(rec.file, Number(offset) || 0);
    const r = pool.get(workerId);
    const s = index.summary(workerId);
    return workerRead.digest(rec.file, {
        cwd: (s && s.cwd) || w.cwd, status: r ? r.status() : null, lastResult: r ? r.lastResultText : null,
        model: r ? r.model : w.model, effort: r ? r.effort : w.effort,
    });
}

function answer(orchId, itemId, decision, extra = {}) {
    if (!store.get(orchId)) throw refuse(404, 'that session is not an orchestrator');
    const item = store.item(orchId, itemId);
    if (!item) throw refuse(404, 'no inbox item with that id');
    if (!item.requestId) throw refuse(400, `a ${item.kind} item has nothing to answer — use send_to_worker`);
    if (item.status === 'resolved' || item.status === 'stale') {
        throw refuse(409, `already ${item.status}${item.by ? ` by the ${item.by}` : ''}`
            + `${item.outcome ? ` (${item.outcome})` : ''}`);
    }
    const r = pool.get(item.workerId);
    const pending = r && r.pendingPermission;
    if (!pending || pending.id !== item.requestId) {
        store.settle(orchId, itemId, { status: 'stale', outcome: 'gone' });
        emit(orchId);
        throw refuse(409, 'that worker is no longer waiting on this — it was answered, stopped or restarted');
    }
    // A plan approved without a mode would leave the worker in plan mode, where
    // the work it was just told to do is refused.
    const mode = extra.mode || (item.kind === 'plan' && decision !== 'deny' ? 'auto' : null);
    answeredByOrchestrator.add(item.requestId);
    const out = r.answerPermission(item.requestId, decision === 'allow-always' ? 'allow-always' : decision, {
        answers: extra.answers || null, feedback: extra.feedback || '', mode,
        updatedInput: null,
    });
    if (!out.ok) {
        answeredByOrchestrator.delete(item.requestId);
        throw refuse(409, out.error);
    }
    return { ok: true };
}

/**
 * Stop a session's turn on the bridge's own initiative, without losing what was
 * queued on it. `stop()` returns the queue and drops it; this gives each message
 * back to whoever wrote it. An instruction the orchestrator sent comes back to
 * the orchestrator's inbox as a note — it assumed delivery, and a composer on a
 * page nobody is looking at would be the worst place for it. Anything else was
 * typed by a person, and goes back as a `send-failed`, the way the Stop button
 * hands it to the composer.
 */
function stopKeeping(r, why, opts = {}) {
    if (store.orchestratorOf(r.sessionId)) {
        const mine = r.queue.filter(q => isOrchestratorMessage(q.text));
        if (mine.length) {
            r.queue = r.queue.filter(q => !mine.includes(q));
            noteUndelivered(r.sessionId, mine.map(q => q.text), why);
        }
    }
    r.handOverQueue(why);
    return r.stop(opts);
}

/**
 * Messages an orchestrator sent a worker that will not arrive after all: back to
 * the orchestrator's inbox as a note, since it assumed delivery. `texts` are the
 * queue entries' text: an `<orchestrator-message>` envelope is unwrapped, and
 * anything else (a worker's first prompt) is quoted as it is. Shared by
 * stopKeeping and the pool's `internal-dropped` (a Stop, a death or a retire that
 * found one still queued). Null when there is nothing to say or nobody to say it to.
 */
function noteUndelivered(sessionId, texts, why) {
    const owner = store.orchestratorOf(sessionId);
    const said = (texts || []).filter(Boolean).map((t) => {
        const m = parseOrchestratorMessage(t);
        return m ? m.text : String(t);
    });
    if (!owner || !said.length) return null;
    const w = store.worker(owner.id, sessionId);
    return file(owner.id, {
        workerId: sessionId, kind: 'note',
        text: `Not delivered to ${w && w.title ? `"${w.title}"` : 'that worker'} — ${why} `
            + `Send again once it is running if it still applies:\n\n`
            + said.join('\n\n---\n\n'),
    });
}

/**
 * The user steered a worker (Runner#_steer): what they said went to it ahead of
 * anything queued, and may well change what it is doing. The orchestrator hears
 * it as a note, so its picture of that worker stays true. A session that is not
 * a worker is left alone.
 */
function noteSteer(sessionId, text) {
    const o = store.orchestratorOf(sessionId);
    if (!o || !text) return null;
    // An orchestrator's own message promoted from the queue is its own words.
    if (isOrchestratorMessage(text)) return null;
    const w = store.worker(o.id, sessionId);
    const said = text.length > 600 ? `${text.slice(0, 600)}…` : text;
    return file(o.id, { workerId: sessionId, kind: 'note',
        text: `The user steered ${w && w.title ? `"${w.title}"` : 'a worker'} directly, interrupting `
            + `what it was doing to say:\n\n${said}\n\nAnything you had queued for it is still queued behind this.` });
}

/** Is a move waiting for this session's turn to end? For status()'s `held`. */
function movePending(sessionId) {
    return !!store.pendingMove(sessionId);
}

/**
 * A worker passed its budget (bridge/budget.js): its orchestrator hears it as a
 * note, so it does not wait on a report that is not coming. A session that is
 * not a worker is left alone.
 */
function noteBudget(sessionId, text) {
    const o = store.orchestratorOf(sessionId);
    if (!o) return null;
    return file(o.id, { workerId: sessionId, kind: 'note',
        text: `${text}, so the bridge stopped it. Do not send it more work unless the user raises `
            + 'its budget; report what it got done instead.' });
}

async function stopWorker(orchId, workerId, { hard = false } = {}) {
    const w = ownWorker(orchId, workerId);
    const r = pool.get(w.id);
    if (!r) return { ok: true, how: null };
    const out = await stopKeeping(r, 'it was stopped before these were sent.', { hard });
    return { ok: true, how: out.how };
}

async function closeWorker(orchId, workerId, { archive = true } = {}) {
    const w = ownWorker(orchId, workerId);
    const r = pool.get(w.id);
    if (r && r.state === 'busy') {
        await stopKeeping(r, 'it was closed before these were sent.');
    }
    store.closeWorker(orchId, workerId);
    if (archive) flags.set(workerId, { archived: true });
    emit(orchId);
    drainSpawns(orchId);
    return { ok: true, worktree: w.worktree };
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

/**
 * One account's windows, as the cutoff reads them. With others of its provider about,
 * each carries whose it is (`accountLabel`), so a reason can name it.
 */
function windowsOfAccount({ id, runtime }) {
    const own = id === runtime || !quotas;
    const raw = runtime === 'codex' ? codexTyped(own ? codexWindows() : quotas.windowsOf(id))
        : runtime === runtimes.DEFAULT ? (own ? claudeWindows() : quotas.windowsOf(id)) : [];
    const list = accountList();
    const label = namedRuntimes(list).has(runtime) ? (list.find(a => a.id === id) || {}).label : null;
    return label ? raw.map(w => ({ ...w, accountId: id, accountLabel: label })) : raw;
}

/** A 409 when an account is already past this orchestrator's cutoff. */
function refuseSpent(o, account) {
    const trips = usageTrips(o.settings, windowsOfAccount(account));
    if (!trips.length) return;
    throw refuse(409, `${trips.map(tripReason).join('; ')}. A worker on it would stop everything here, so it was not `
        + `started. ${!namedRuntimes().has(account.runtime) ? 'Wait'
            : accountPolicy() === 'own' ? 'The user has fixed which account workers run on, so wait'
                : 'Name an account with more left, or wait'} for the window to reset.`);
}

function claudeWindows() {
    try { return usage.snapshot().windows || []; } catch { return []; }
}

/** The built-in Codex account's. Empty when there is no reading: not installed, or signed out. */
function codexWindows() {
    try { return (codexQuota && codexQuota.snapshot().windows) || []; } catch { return []; }
}

/**
 * Codex's windows, typed `codex:primary` / `codex:secondary` so they are never
 * read as Claude's, each with its label ("30-day"), `resetsAt` in unix seconds as
 * Claude's are.
 */
function codexTyped(windows) {
    return windows.map(w => ({ ...w, type: `${CODEX_WINDOW_PREFIX}${w.type}`,
        label: `Codex ${w.label || 'usage'}`.trim() }));
}

/**
 * The usage windows this orchestration's cutoff is judged against: those of every
 * account it spends, Claude's first. An account nothing here runs on is left out,
 * whatever it is at: it may not pause what does not spend it.
 */
function windowsFor(o) {
    if (!o) return claudeWindows();
    const inPlay = accountsInPlay(o);
    return [...inPlay.filter(a => a.runtime === runtimes.DEFAULT), ...inPlay.filter(a => a.runtime !== runtimes.DEFAULT)]
        .flatMap(windowsOfAccount);
}

const windowOut = (w) => ({ type: w.type, usedPercent: w.usedPercent, usedPercentAt: w.usedPercentAt,
    resetsAt: w.resetsAt, status: w.status, ...(w.label ? { label: w.label } : {}),
    ...(w.accountId ? { account: w.accountId } : {}) });

function usageFor(orchId) {
    const o = store.get(orchId);
    const own = accountOf(orchId);
    const inPlay = new Set(o ? accountsInPlay(o).map(a => a.id) : []);
    return {
        windows: windowsFor(o).map(windowOut),
        // Every account a worker could be given, in play or not: what to choose from.
        accounts: accountList().map(a => ({ id: a.id, runtime: a.runtime, label: a.label,
            plan: a.plan, signedIn: a.signedIn, isDefault: a.isDefault, own: a.id === own, inUse: inPlay.has(a.id),
            windows: windowsOfAccount(a).map(windowOut) })),
        workerAccounts: accountPolicy(),
        cutoff: o ? o.settings.usageStop : null,
        paused: o ? o.paused : null,
        // Whose windows those are: the cutoff's Claude half only counts when
        // `claude` is here, its Codex half when `codex` is.
        runtimes: o ? runtimesInPlay(o) : [runtimes.DEFAULT],
    };
}

/** Does this bridge run anything of this orchestrator's? */
function ours(o) {
    return !!pool.get(o.id) || o.workers.some(w => pool.get(w.id));
}

/**
 * Pause any orchestrator past its cutoff. On the clock and on quota events only
 * the ones this bridge runs something of are considered — the store is shared
 * with every other bridge. `onlyId` is a settings change made here: that one is
 * checked whether or not anything of it is running yet, so a cutoff lowered
 * just after a restart still takes effect before its next spawn.
 */
function checkUsage(onlyId = null) {
    for (const o of store.byId.values()) {
        if (o.paused) continue;
        if (onlyId ? o.id !== onlyId : !ours(o)) continue;
        const trips = usageTrips(o.settings, windowsFor(o));
        if (trips.length) pause(o.id, trips);
    }
}

function tripReason(trip) {
    return `${trip.label || trip.window.replace(/_/g, '-')} usage${trip.account ? ` on ${trip.account}` : ''} at ${Math.round(trip.usedPercent)}%, `
        + `past the ${trip.percent}% cutoff`;
}

/** "4:00 PM (in 45m)" — when a pause lifts, for a notice and a note. */
function whenText(ms) {
    const mins = Math.max(1, Math.round((ms - Date.now()) / 60_000));
    const span = mins < 90 ? `${mins}m` : `${Math.round(mins / 60)}h`;
    return `${new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} (in ${span})`;
}

/**
 * When this pause would lift by itself: the latest reset among the tripped
 * windows plus the grace, or null — auto-resume off, or a tripped window with no
 * reset time to wait for.
 */
function wakeAt(o, trips) {
    if (!o.settings.usageStop.autoResume) return null;
    const at = resumeAtFor(trips);
    return at === null ? null : at + resumeGraceMs;
}

function pause(orchId, trips) {
    const o = store.get(orchId);
    const reason = trips.map(tripReason).join('; ');
    const interrupted = [];
    for (const id of [orchId, ...o.workers.filter(w => !w.closedAt).map(w => w.id)]) {
        const r = pool.get(id);
        if (r && r.state === 'busy') {
            interrupted.push(id);
            stopKeeping(r, 'the usage cutoff stopped it before these were sent.')
                .catch(() => { /* already gone */ });
        }
    }
    const resumeAt = wakeAt(o, trips);
    store.setPaused(orchId, { reason, resumeAt, by: cfg.PORT, interrupted });
    armWake(orchId);
    const then = resumeAt ? ` It carries on by itself at ${whenText(resumeAt)}, after the window resets.`
        : o.settings.usageStop.autoResume ? ' No reset time is known for that window, so it waits for Resume.'
        : ' Resume it when you are ready.';
    broadcast('notice', { sessionId: orchId, level: 'warn', kind: 'orchestrator_paused',
        text: `Orchestrator paused: ${reason}. Every running worker was stopped.${then}` });
    emit(orchId);
}

// ---------------------------------------------------------------------------
// Waking up after a reset
// ---------------------------------------------------------------------------
//
// A paused orchestrator cannot set a timer of its own — every turn it had was
// stopped — so the bridge keeps it: `paused.resumeAt`, in the store so it
// survives a restart, armed here as a timeout and checked again on the
// minute's tick in case the timeout was lost. Only the bridge that paused it
// (`paused.by`) wakes it; the store is shared with every other bridge.

const wakeTimers = new Map();
// setTimeout's ceiling. A weekly window can reset further off than that; the
// minute's tick picks it up when it is due.
const MAX_TIMER_MS = 2 ** 31 - 1;

function armWake(orchId) {
    clearTimeout(wakeTimers.get(orchId));
    wakeTimers.delete(orchId);
    const o = store.get(orchId);
    const p = o && o.paused;
    if (!p || !p.resumeAt || p.by !== cfg.PORT) return;
    const ms = Math.max(0, p.resumeAt - Date.now());
    if (ms > MAX_TIMER_MS) return;
    const t = setTimeout(() => { wakeTimers.delete(orchId); wake(orchId); }, ms);
    t.unref();
    wakeTimers.set(orchId, t);
}

/** Every pause due to lift, from the minute's tick. */
function checkWakes() {
    for (const o of store.byId.values()) {
        const p = o.paused;
        if (p && p.resumeAt && p.by === cfg.PORT && p.resumeAt <= Date.now()) wake(o.id);
    }
}

/**
 * The window should have reset: carry on, or — when another window is still
 * over, or the reading has not moved — pause again until that one resets.
 */
function wake(orchId) {
    const o = store.get(orchId);
    const p = o && o.paused;
    if (!p || !p.resumeAt || p.by !== cfg.PORT) return false;
    if (!o.settings.usageStop.autoResume) return false;
    const trips = usageTrips(o.settings, windowsFor(o));
    if (trips.length) {
        const resumeAt = wakeAt(o, trips);
        store.setPaused(orchId, { ...p, reason: trips.map(tripReason).join('; '), resumeAt });
        armWake(orchId);
        broadcast('notice', { sessionId: orchId, level: 'warn', kind: 'orchestrator_paused',
            text: `Orchestrator still paused: ${trips.map(tripReason).join('; ')}.${resumeAt
                ? ` Trying again at ${whenText(resumeAt)}.` : ' Waiting for Resume.'}` });
        emit(orchId);
        return false;
    }
    lift(orchId, 'auto');
    return true;
}

/**
 * Take the pause off and get going again: queued spawns start, and the
 * orchestrator is told — in its inbox, so the nudge wakes it — what happened
 * and which sessions the cutoff stopped mid-turn, since nothing else will tell
 * those workers to carry on.
 */
function lift(orchId, how) {
    const o = store.get(orchId);
    const p = o.paused;
    store.setPaused(orchId, null);
    armWake(orchId);
    const stopped = (p && p.interrupted || [])
        .filter(id => id !== orchId)
        .map((id) => {
            const w = store.worker(orchId, id);
            return w && !w.closedAt ? `- "${w.title || 'untitled'}" (worker ${id})` : null;
        })
        .filter(Boolean);
    const lines = [
        how === 'auto'
            ? `You were paused by the usage cutoff (${p ? p.reason : 'over the limit'}). The window has `
                + 'reset, so TGXCode lifted the pause and you can carry on.'
            : `The user resumed you after the usage cutoff paused you (${p ? p.reason : 'over the limit'}).`,
    ];
    if (stopped.length) {
        lines.push('', 'These workers were stopped mid-turn and are waiting. Tell each to carry on with '
            + 'send_to_worker if its work still applies:', ...stopped);
    }
    if (p && p.interrupted && p.interrupted.includes(orchId)) {
        lines.push('', 'Your own turn was stopped too; pick up where you left off.');
    }
    if (how === 'auto' || stopped.length || (p && p.interrupted && p.interrupted.length)) {
        file(orchId, { kind: 'note', text: lines.join('\n') });
    }
    emit(orchId);
    drainSpawns(orchId);
    scheduleNudge(orchId);
}

/**
 * The pause's wake time, recomputed after the settings changed: turning
 * auto-resume on while paused should start the clock, and turning it off should
 * stop it.
 */
function rearmPause(orchId) {
    const o = store.get(orchId);
    if (!o || !o.paused) return;
    const trips = usageTrips(o.settings, windowsFor(o));
    const resumeAt = trips.length ? wakeAt(o, trips) : (o.settings.usageStop.autoResume ? Date.now() : null);
    store.setPaused(orchId, { ...o.paused, resumeAt, by: o.paused.by || cfg.PORT });
    armWake(orchId);
}

function resume(orchId) {
    const o = store.get(orchId);
    if (!o) throw refuse(404, 'that session is not an orchestrator');
    // Resuming while still over the line would start the queued workers and
    // nudge the orchestrator, only for the next reading to stop them again a
    // minute later — turns spent on work that is cut off before it gets anywhere.
    const trips = usageTrips(o.settings, windowsFor(o));
    if (trips.length) {
        throw refuse(409, `still over the cutoff (${trips.map(tripReason).join('; ')}). Raise or turn `
            + 'off the cutoff in this orchestrator\u2019s settings, or wait for the window to reset.');
    }
    if (o.paused) lift(orchId, 'user');
    return payload(orchId);
}

// ---------------------------------------------------------------------------
// Moving it
// ---------------------------------------------------------------------------

/** Mid-turn, or waiting on a card: never a moment to replace the process at. */
const turnRunning = (r) => !!r && (r.state === 'busy' || r.state === 'starting' || !!r.pendingPermission);

function backgroundRefusal(r) {
    const n = r.background.size;
    const err = refuse(409, `${n} background task${n === 1 ? ' is' : 's are'} still running in it, `
        + 'and moving it ends its process, which stops them. Send force to move it anyway.');
    err.extra = { background: n };
    return err;
}

/**
 * Whether `claude --resume <id>` would find this session's transcript, which
 * is the whole of what a move needs from Claude Code. Measured rather than
 * assumed, on 2.1.304: `--resume` looks for `<id>.jsonl` in every directory
 * under ~/.claude/projects, not only the one named after the cwd it starts in.
 * From the same directory, a subdirectory, a worktree of the same repository,
 * the parent, a sibling and an unrelated repository, it resumed the one
 * conversation with its history, and appended every turn to the original file
 * — no second copy. An unknown id is "No conversation found with session ID".
 *
 * So where a session is moved to does not decide this; where its transcript is
 * does. The same search the CLI makes, then: one directory deep under
 * PROJECTS_DIR. A transcript the bridge indexes from anywhere else is one the
 * CLI would not find, and the move is refused rather than leave a session that
 * fails on its next message.
 */
function resumeFinds(id) {
    // A Codex thread is resumed by id, wherever it is going: `thread/resume
    // {threadId, cwd}` moved the thread to the directory it was given — its
    // commands ran there, its writes landed there and the rollout's next
    // `turn_context` names it (measured on 0.172.0, docs/plans/23-codex.md). What it
    // needs is the rollout, which is the record `thread/resume` reads.
    if (runtimeOfSession(id) !== runtimes.DEFAULT) {
        const rec = index.get(id);
        return !!(rec && rec.file && fs.existsSync(rec.file));
    }
    const name = `${id}.jsonl`;
    let dirs;
    try { dirs = fs.readdirSync(cfg.PROJECTS_DIR, { withFileTypes: true }); } catch { return false; }
    return dirs.some(d => d.isDirectory() && fs.existsSync(path.join(cfg.PROJECTS_DIR, d.name, name)));
}

/**
 * Where a move goes. No `cwd` is the project's main checkout — Move to main
 * checkout, the case this began as. Otherwise an absolute path (`~` allowed)
 * that exists, is a directory and is inside the allowed roots: what
 * `resolveWorkdir` asks of any session's directory, since the next message
 * starts one there.
 */
function moveTarget(s, cwd) {
    if (cwd == null || cwd === '') {
        const home = s.projectCwd;
        if (!home || !fs.existsSync(home)) {
            throw refuse(409, 'its main checkout is not on disk any more, so there is nowhere to move it');
        }
        return home;
    }
    if (typeof cwd !== 'string') throw refuse(400, '`cwd` must be a path');
    const dir = cfg.expandHome(cwd.trim());
    if (!path.isAbsolute(dir)) throw refuse(400, `give the directory as an absolute path, not ${cwd}`);
    try {
        return path.resolve(resolveWorkdir(path.resolve(dir)));
    } catch (err) {
        throw refuse(400, err.message);
    }
}

/**
 * Move an orchestrator to another directory: its main checkout when no `cwd`
 * is given, or anywhere a session could be started. For one that got into a
 * worktree without EnterWorktree — a `cd` the bridge then took as where it
 * lives — and so cannot leave: the transcript keeps voting for the worktree,
 * ExitWorktree has nothing to exit, and a `cd` does not outlive the call. The
 * answer is kept in the store (setCwdOverride) rather than written into the
 * transcript, which is Claude Code's file.
 *
 * Idle, it moves now. Mid-turn — which is always the case when it asks for the
 * move itself, through `move_session` — it is queued as `pendingMove` and made
 * the moment the turn ends (settleMove), with anything sent meanwhile held back
 * and carried across. A second request replaces a queued one; asking for where
 * it already is cancels it. Background work refuses unless `force`, because
 * ending the process ends it. Whatever it leaves is left exactly as it is.
 */
function moveTo(orchId, { cwd = null, force = false } = {}) {
    if (!store.get(orchId)) throw refuse(404, 'that session is not an orchestrator');
    const s = index.summary(orchId);
    if (!s) throw refuse(404, 'session not found');
    const target = moveTarget(s, cwd);
    if (!resumeFinds(orchId)) {
        throw refuse(409, runtimeOfSession(orchId) !== runtimes.DEFAULT
            ? 'its Codex rollout is not on disk, so it could not be resumed anywhere. Nothing was changed.'
            : `its transcript is not under ${cfg.PROJECTS_DIR}, where claude --resume looks, `
                + 'so it could not be started again anywhere. Nothing was changed.');
    }
    const r = pool.get(orchId);
    const here = location(orchId);
    const pending = store.pendingMove(orchId);
    if (sessionCwd(s) === target && (!r || r.cwd === target)) {
        if (pending) return { ...cancelMove(orchId), cancelled: pending };
        throw refuse(409, target === s.projectCwd && !cwd ? 'it already runs in its main checkout'
            : `it already runs in ${target}`);
    }
    if (r && r.hasBackground && !force) throw backgroundRefusal(r);
    if (turnRunning(r)) {
        store.setPendingMove(orchId, { cwd: target, from: here.cwd, force });
        emit(orchId);
        return { ...payload(orchId), queued: store.pendingMove(orchId) };
    }
    if (pending) store.setPendingMove(orchId, null);
    const moved = applyMove(orchId, target, here.cwd);
    return { ...payload(orchId), moved };
}

/** Kept for `move-to-checkout`, which is `moveTo` with no directory. */
function moveToCheckout(orchId, { force = false } = {}) {
    return moveTo(orchId, { force });
}

function applyMove(orchId, to, from) {
    store.setCwdOverride(orchId, { cwd: to, from });
    const restarted = pool.relocate(orchId, to);
    emit(orchId);
    return { from, to, restarted };
}

/** Drop a queued move, and let anything it was holding back go. */
function cancelMove(orchId) {
    if (!store.get(orchId)) throw refuse(404, 'that session is not an orchestrator');
    const was = store.pendingMove(orchId);
    if (was) {
        store.setPendingMove(orchId, null);
        pool.release(orchId);
        emit(orchId);
    }
    return { ...payload(orchId), cancelled: was };
}

/**
 * Make a queued move, if now is the moment: no turn running, no card waiting,
 * and no background work unless the move was forced. Asked on every status
 * change of an orchestrator with a move queued (onStatus) — the turn ending is
 * one, background work draining is another — and once at startup, for a move
 * queued before a restart. The directory is checked again here, since a turn
 * is long enough for it to go away; if it has, the move is dropped, the queue
 * let go, and the session told why.
 */
function settleMove(orchId) {
    const mv = store.pendingMove(orchId);
    if (!mv) return null;
    const r = pool.get(orchId);
    if (turnRunning(r)) return null;
    if (r && r.hasBackground && !mv.force) return null;
    store.setPendingMove(orchId, null);
    let to;
    try {
        to = path.resolve(resolveWorkdir(mv.cwd));
    } catch (err) {
        pool.release(orchId);
        emit(orchId);
        pool.emit('notice', { sessionId: orchId, level: 'warn', kind: 'move_failed',
            text: `It was not moved to ${mv.cwd}: ${err.message}` });
        return null;
    }
    const moved = applyMove(orchId, to, (r && r.cwd) || mv.from);
    pool.emit('notice', { sessionId: orchId, level: 'info', kind: 'session_moved',
        text: `Moved to ${to}. Its next turn runs there.` });
    return moved;
}

// One settle per orchestrator in flight: a turn ending emits several statuses.
const settling = new Set();

/**
 * After the event that asked, never inside it: a status is emitted from inside
 * the runner's own handlers, and replacing the runner there would leave the
 * rest of that handler running on one that has been retired.
 */
function scheduleSettle(orchId) {
    if (settling.has(orchId)) return;
    settling.add(orchId);
    setImmediate(() => {
        settling.delete(orchId);
        settleMove(orchId);
    });
}

// ---------------------------------------------------------------------------
// Turning it on and off
// ---------------------------------------------------------------------------

function enable(sessionId, settings) {
    const base = defaultSettings();
    store.enable(sessionId, { settings: settings ? cleanSettings(settings, base) : base });
    const now = pool.recycle(sessionId);
    emit(sessionId);
    return { ...payload(sessionId), restarted: now ? 'now' : 'after-turn' };
}

/**
 * Deny whatever this orchestrator's workers are blocked on. Called as the
 * orchestrator goes away, and unconditionally: "a window is open" means a
 * window on *any* session, not one looking at this worker, and with the inbox
 * gone nothing would point anybody at it — the worker would wait, silently,
 * until somebody happened to open its page. Denied, it carries on with its own
 * judgement and says so in its reply.
 */
function releaseAsks(orchId) {
    for (const w of store.openWorkers(orchId)) {
        const r = pool.get(w.id);
        if (r && r.pendingPermission) {
            r.denyPending('Its orchestrator went away before answering this, so it was denied. '
                + 'Use your own judgement, or ask the user.');
        }
    }
}

function disable(sessionId) {
    releaseAsks(sessionId);
    releaseTasks(sessionId);
    store.disable(sessionId);
    pool.recycle(sessionId);
    emit(sessionId);
    return payload(sessionId);
}

/**
 * A session deleted. An orchestrator stops being one; a worker leaves its
 * orchestrator's list. Its inbox items stay — what it said still happened.
 */
function forget(sessionId) {
    if (store.get(sessionId)) {
        releaseAsks(sessionId);
        releaseTasks(sessionId);
        store.disable(sessionId);
        return;
    }
    const o = store.orchestratorOf(sessionId);
    if (o && store.removeWorker(o.id, sessionId)) emit(o.id);
}

// ---------------------------------------------------------------------------
// Tasks from the user
// ---------------------------------------------------------------------------

/**
 * Hand an orchestrator a task. `task` is already validated — the route runs it
 * through drafts' `draftFields`. The cutoff is checked first, so an orchestrator
 * already over it is paused before the nudge could start a turn; a paused one
 * still takes the task, and sees it when it is resumed (`lift` nudges).
 */
function fileTask(orchId, task) {
    if (!store.get(orchId)) throw refuse(404, 'that session is not an orchestrator');
    checkUsage(orchId);
    let row;
    try {
        row = store.pushTask(orchId, task);
    } catch (err) {
        throw refuse(err.refusal ? 409 : 400, err.message);
    }
    emit(orchId);
    scheduleNudge(orchId);
    return { item: row, paused: !!store.get(orchId).paused };
}

/** A task's fields as a draft — what Take back and a vanishing orchestrator write. */
function draftFromTask(t) {
    return {
        cwd: t.cwd, prompt: t.prompt,
        title: t.title || (t.origin && t.origin.title) || null,
        model: t.model, effort: t.effort, permissionMode: t.permissionMode, test: t.test,
        runtime: t.runtime || 'claude',
        account: t.account || null,
    };
}

/**
 * Which draft it was, for `Drafts#create` to restore: the id it was handed over
 * under, and when it was first written. Null for a task from the Start dialog,
 * which was never a draft — that one gets a new id.
 */
function draftRestore(t) {
    const o = t.origin;
    return o && o.from === 'draft' && o.draftId ? { id: o.draftId, createdAt: o.draftCreatedAt } : null;
}

/**
 * The user taking a task back before it started: it becomes a draft again, and
 * the item goes stale. An orchestrator that has already read it is told, as it
 * is when the user answers an ask first — it may be about to start it.
 */
function withdrawTask(orchId, itemId) {
    if (!store.get(orchId)) throw refuse(404, 'that session is not an orchestrator');
    const item = store.item(orchId, String(itemId));
    if (!item || item.kind !== 'task' || !item.task) throw refuse(404, 'no task with that id');
    if (!isOpenTask(item)) {
        throw refuse(409, item.status === 'resolved'
            ? 'the orchestrator has already started that task'
            : 'that task is no longer waiting');
    }
    if (!drafts) throw refuse(500, 'no drafts store');
    const draft = drafts.create(draftFromTask(item.task), draftRestore(item.task));
    if (!draft) throw refuse(409, 'the drafts are full — delete some before taking this back');
    const wasRead = item.status === 'read';
    store.settle(orchId, item.id, { status: 'stale', outcome: 'withdrawn', by: 'user' });
    if (wasRead) {
        file(orchId, { kind: 'note', text: `The user took back the task${item.task.title
            ? ` "${item.task.title}"` : ''} before it started. Do not start it; leave it out of your brief.` });
    } else {
        emit(orchId);
    }
    draftsChanged();
    return { draft };
}

/**
 * The orchestrator is going away with tasks it never started: each goes back to
 * Drafts, which is where it came from (or the nearest thing to the dialog it
 * came from). The inbox is discarded with the role, so this is the last chance.
 */
function releaseTasks(orchId) {
    const open = store.openTasks(orchId);
    if (!open.length || !drafts) return;
    const lost = [];
    for (const i of open) {
        if (!drafts.create(draftFromTask(i.task), draftRestore(i.task))) {
            lost.push(i.task.title || i.text.split('\n')[0].slice(0, 60));
        }
    }
    draftsChanged();
    if (lost.length) {
        broadcast('notice', { sessionId: orchId, level: 'warn', kind: 'tasks_lost',
            text: `The drafts are full, so ${lost.length} task${lost.length === 1 ? '' : 's'} this `
                + `orchestrator had not started could not be put back: ${lost.join('; ')}` });
    }
}

/**
 * The orchestrators a task can be sent to, for the picker: live ones first —
 * a runner in this pool that is not stopped — then by newest activity.
 *
 * Left out: archived ones, test ones off a dev bridge, and ones in /tmp — the
 * last two exactly as `/api/sessions` leaves them out. /tmp because an
 * orchestrator there is an agent's probe, not somebody's plan (it cannot even
 * make a worktree), and the rail does not show it, so a task handed to it would
 * go somewhere you cannot follow. This list is the only answer to "is there an
 * orchestrator": the picker draws it and the Ctrl+K row asks it, so the two
 * cannot disagree.
 */
function list({ includeTest = cfg.IS_DEV } = {}) {
    const rows = [];
    for (const id of store.ids()) {
        const o = store.get(id);
        const s = index.summary(id);
        if (!o || !s || s.archived || (s.test && !includeTest) || inTemp(s)) continue;
        const r = pool.get(id);
        const st = r ? r.status() : null;
        const state = st ? st.state : 'stopped';
        rows.push({
            orchestratorId: id,
            title: s.title || null,
            cwd: s.cwd || null,
            projectName: s.projectName || null,
            live: !!st && state !== 'stopped' && state !== 'error',
            state,
            paused: o.paused ? { reason: o.paused.reason, resumeAt: o.paused.resumeAt } : null,
            running: running(id),
            maxRunning: o.settings.maxRunning,
            queued: o.pendingSpawns.length,
            openTasks: store.openTasks(id).length,
            workers: store.openWorkers(id).length,
            unread: o.inbox.filter(i => i.status === 'new').length,
            lastActivity: Math.round(Math.max(o.updatedAt || 0, Number(s.mtimeMs) || 0)),
            test: !!s.test,
        });
    }
    return rows.sort((a, b) => (b.live - a.live) || (b.lastActivity - a.lastActivity));
}

function setSummary(orchId, text, fields) {
    const had = store.get(orchId);
    const before = new Set(((had && had.summary && had.summary.decisions) || []).map(d => d.id));
    if (!store.setSummary(orchId, text, fields)) throw refuse(404, 'that session is not an orchestrator');
    emit(orchId);
    const summary = store.get(orchId).summary;
    // Only the new ones: a brief is rewritten on every report, and a question
    // that was already standing was already announced.
    const fresh = ((summary && summary.decisions) || []).filter(d => !before.has(d.id) && !d.answer);
    if (fresh.length) {
        try { onNewDecisions(orchId, fresh); } catch { /* a listener's problem, not the brief's */ }
    }
    return summary;
}

/** The user answered one of the brief's decisions — recorded, not delivered. */
function answerDecision(orchId, decisionId, text) {
    if (!store.get(orchId)) throw refuse(404, 'that session is not an orchestrator');
    if (!String(text || '').trim()) throw refuse(400, 'text is required');
    const d = store.answerDecision(orchId, decisionId, text);
    if (!d) throw refuse(404, 'no such decision — the orchestrator may have dropped it');
    emit(orchId);
    return d;
}

// What each orchestrator's workers' pull requests looked like at the last
// look, so a PR pass that moved somebody else's PR does not rebroadcast this one.
const prSeen = new Map();

/**
 * A PR pass moved something. Nothing about a worker changed, so nothing else
 * would tell its orchestrator's page that the PR it shows went from open to
 * approved — re-broadcast every orchestrator whose workers' PRs read differently.
 */
function onPrsChanged() {
    for (const id of store.ids()) {
        const o = store.get(id);
        const sig = o.workers.map(w => {
            const pr = workerPr(index.summary(w.id));
            return pr ? `${pr.number}:${pr.status}` : '';
        }).join('|');
        if (prSeen.get(id) === sig) continue;
        const first = !prSeen.has(id);
        prSeen.set(id, sig);
        if (!first) emit(id);
    }
}

module.exports = {
    init, payload, roleOf, resolveId, runtimeOfSession, runtimesInPlay, windowsFor, resumeFinds, ownModel, applyOwnModel, modelBrief, enable, disable, spawn, sendTo, read, answer, stopWorker, closeWorker,
    fileTask, withdrawTask, list, accountNames,
    report, noteAutoResume, resume, drainSpawns, moveTo, moveToCheckout, cancelMove, settleMove, usageFor, setSummary, answerDecision, onPrsChanged, checkUsage, checkWakes, rearmPause, armWake, forget, nudge, scheduleNudge, emit, defaultSettings,
    onPermissionRequest, onPermissionResolved, onTurnComplete, onStatus, stopKeeping, noteBudget,
    noteSteer, noteUndelivered, movePending,
};
