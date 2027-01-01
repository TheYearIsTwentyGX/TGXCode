'use strict';

// Everything the live board draws, for every session at once.
//
// The app is built around one open conversation — /api/subscribe deliberately
// drops every follow but the current one, so that nobody is polling transcripts
// nobody is looking at. That is the right default and this does not change it.
// What the board needs is not the content of N transcripts, it is *state* about
// them, and state is much smaller: a line of activity, a task count, the last
// few headlines. One payload, one timer, no watcher per session.
//
// Where each piece comes from, and what it costs:
//
//   * the runner pool         — free, already in memory, for sessions we started
//   * the registry            — free, already in memory, for everything else
//   * the index summary       — free, already parsed
//   * headlines               — one bounded tail read per session (~0.5ms even
//                               on a 40MB transcript); see recentActivity
//   * task progress           — a handful of small files, cached ~3s
//   * dev servers             — port probes and a DevBrowser round trip, so
//                               strictly on its own slow cycle behind a cache
//
// The expensive one is last for a reason: at one build a second, folding dev
// servers into the same pass would mean probing ports sixty times a minute per
// session. It refreshes on its own ~15s cycle and every build in between reads
// whatever that last left behind. It covers every session the board draws,
// idle ones and an orchestrator's folded workers included: a server usually
// outlives the turn that started it.

const fs = require('fs');
const { recentActivity } = require('./transcript');
const { cached, keepOnly } = require('./memo');
const tasks = require('./tasks');
const devservers = require('./devservers');
const devbrowser = require('./devbrowser');

// How many headlines a card shows. Three is enough to see the shape of what an
// agent is doing without the card becoming a transcript.
const HEADLINES = 3;

// Dev servers cost real IO, and a port that came up ten seconds ago is not news.
const DEVSERVER_TTL_MS = 15_000;

// How many idle sessions one dev-server pass may read a whole transcript for.
// See refreshDevServers.
const IDLE_FIRST_FOLDS = 1;

// A ceiling on the board, so that a machine with fifty live sessions draws a
// screen rather than hanging. What falls off is reported rather than dropped
// quietly — a board that silently truncates reads as "this is everything".
const MAX_CARDS = 24;

// A second, smaller ceiling, for the recent-activity group alone. Separate from
// MAX_CARDS on purpose: a day with thirty sessions behind it must not be able to
// push the ones that are actually running off the strip. It is a cost ceiling as
// well — every card is a tail read, and this is built once a second whether or
// not the window looking at it draws the group.
const MAX_RECENT = 12;

// How long a worker's ask waits on its orchestrator before it is the user's.
// The orchestrator page's rule — `STUCK_MS` and `needsYou` in
// web/orchestrator-model.js, which the bridge cannot import; the test asserts
// the two numbers agree. See `hostWorkers`.
const STUCK_MS = 180_000;

// What a session is blocked on: the CLI's own ask, or a `sudo -A` waiting on a
// password (bridge/sudo.js). A board treats the two alike; the card says which.
const askOf = (runner) => (runner && (runner.pendingPermission || runner.sudoAsk || runner.secretAsk || runner.secretUseAsk || runner.projectAsk)) || null;

// A worker with one of these is doing something, or blocked on somebody — the
// reasons that would have given it a card of its own.
const ACTIVE = new Set(['ask', 'here', 'error', 'elsewhere']);

/** @type {Map<string, {value?: any, pending?: Promise<any>, at: number}>} */
const devCache = new Map();
/**
 * The last good answer per session, held separately from the cache.
 *
 * `cached` replaces an entry's value with a pending promise while it refreshes,
 * so reading the cache directly made every chip disappear for the duration of
 * each pass and come back — a card that blinks its dev servers off every few
 * seconds looks like a server going up and down.
 * @type {Map<string, any>}
 */
const devLast = new Map();

/**
 * Who the last build drew, for the dev-server pass: `busy` are the cards in
 * `sessions`, `idle` the recent ones and the workers folded into a host.
 */
let drawn = { busy: [], idle: [] };

/**
 * The board.
 *
 * @param {import('./sessions').SessionIndex} index
 * @param {import('./runner').RunnerPool} pool
 * @param {import('./registry').SessionRegistry} registry
 * @param {{includeTest?: boolean}} opts
 */
function build(index, pool, registry, { includeTest = false, now = Date.now() } = {}) {
    const statuses = pool.statuses();
    const summaries = index.list({ limit: 100_000, includeTest, includeTemp: true });

    const reasons = new Map(summaries.map(s => [s.sessionId, why(s, statuses[s.sessionId] || null)]));
    const orchs = index.orchestrators ? [...index.orchestrators.byId.values()] : [];
    const crew = hostWorkers({ summaries, reasons, orchs, statuses, now });

    // Everything the board has a reason for, and everything it has none for —
    // the pool the recent group is drawn from. Split here rather than filtered
    // again afterwards, which also makes the two groups disjoint by
    // construction: a session with a reason never reaches the pool, so nothing
    // can appear twice. An orchestrator its workers put on the board has a
    // reason, and so is not in the pool.
    const since = recentSince();
    const placed = [];
    const idle = [];
    for (const s of summaries) {
        const host = crew.hosts.get(s.sessionId);
        const reason = host ? host.reason : reasons.get(s.sessionId);
        // A snoozed session is off the board until it wakes. An ask or an error
        // wakes it (bridge/settle.js), so those are kept regardless: the board
        // must never be the one place a blocked session cannot be seen.
        if (s.snoozed && reason !== 'ask' && reason !== 'error') continue;
        if (reason) placed.push([s, reason]);
        else if (!s.archived && activityAt(s) >= since) idle.push(s);
    }

    // A quiet worker — idle, or closed — is drawn inside its orchestrator's
    // card whenever that orchestrator is on the board at all, in either group,
    // and nowhere else. Decided before either group is capped, so that the cap
    // cutting an orchestrator hides its crew with it (one unit in
    // `recentHidden`) rather than dropping them back out as cards of their own.
    // An orchestrator that is not on the board leaves its workers as ordinary
    // cards, so nothing disappears.
    const present = new Set([...placed.map(([s]) => s.sessionId), ...idle.map(s => s.sessionId)]);
    const nested = new Set();
    for (const [orchId, q] of crew.quiet) {
        if (!present.has(orchId)) continue;
        for (const id of q.all) nested.add(id);
    }

    const cards = placed.filter(([s]) => !nested.has(s.sessionId))
        .map(([s, reason]) => card(index, s, statuses[s.sessionId] || null, reason, crew, present));
    foldWorkerSigs(cards);

    cards.sort(order);
    const shown = capUnits(cards, MAX_CARDS);

    const warm = idle.filter(s => !nested.has(s.sessionId))
        .sort((a, b) => activityAt(b) - activityAt(a));
    // With the runner this bridge holds, not null. A session whose turn has just
    // ended is idle but still has its `claude` process, so the registry reports
    // it running; a card carrying `live.running` and no runner is exactly what
    // every client reads as "running somewhere that is not us", and the board
    // told the user their own session was in another TGXCode window.
    const recent = warm.slice(0, MAX_RECENT)
        .map(s => card(index, s, statuses[s.sessionId] || null, 'recent', crew, present));

    // Only the sessions actually on screen keep their caches alive — both
    // groups of them. Left at `shown` alone, every recent card's task progress
    // was thrown away and re-read on every pass.
    const ids = new Set([...shown, ...recent].map(c => c.sessionId));
    tasks.keepOnly(ids);

    // The dev-server caches also cover the workers drawn only inside a host's
    // card, or their servers would be dropped a second after being found.
    const busy = shown.map(c => c.sessionId);
    const idleIds = new Set(recent.map(c => c.sessionId));
    for (const c of [...shown, ...recent]) {
        if (c.workers) for (const id of crewIds(crew, c.sessionId, present)) idleIds.add(id);
    }
    for (const id of busy) idleIds.delete(id);
    drawn = { busy, idle: [...idleIds] };
    const probed = new Set([...busy, ...idleIds]);
    keepOnly(devCache, probed);
    keepOnly(devLast, probed);
    keepOnly(devFold, probed);

    return {
        at: Date.now(),
        ready: index.ready,
        sessions: shown,
        // Beside `sessions` rather than mixed into it, so that every client which
        // already reads this payload keeps meaning what it meant: the phone's
        // "needs you" list is `sessions`, and it must not fill up with sessions
        // that are merely warm.
        recent,
        hidden: cards.length - shown.length,
        recentHidden: warm.length - recent.length,
        // What the button in the header counts. A worker's ask its orchestrator
        // is still handling is not yet waiting on you; see `hostWorkers`.
        waiting: shown.filter(c => c.ask && c.askFor === 'you').length,
        // Sessions doing work. An orchestrator that is only here for its
        // workers is not one — they are.
        running: shown.filter(c => (c.reason === 'here' || c.reason === 'elsewhere')
            && !(c.workers && !c.workers.own)).length,
    };
}

/**
 * Which orchestrators carry their workers on the board, and on what terms.
 *
 * The rail nests an orchestrator's workers under it; the board does the same,
 * which means an orchestrator has to be *on* the board whenever its workers
 * are — including the usual case, where it has handed out the work and is
 * sitting idle until somebody reports. So an orchestrator **hosts** when any
 * open worker of its own has a reason to be on the board (busy, asking, failed,
 * running elsewhere) or a spawn is queued behind the cap, and a host gets a card
 * whatever its own state. Idle and closed workers are its `quiet` ones
 * (`quietWorkers`): listed on its card behind a fold, and kept out of both
 * groups whenever it is on the board at all.
 *
 * Its `reason` is the stronger of its own and the one its workers lend it. The
 * lent one is `ask` only for an ask that is the user's (below), `error` for a
 * failed worker, and `here` otherwise. No new reason values: a client that
 * knows the five it was told about keeps sorting correctly.
 *
 * **Whose ask is it.** A worker's ask is filed in its orchestrator's inbox, and
 * the orchestrator answers most of them itself; the orchestrator page counts
 * one as the user's only once it is *stuck* — the orchestrator paused, or not
 * working and the ask `STUCK_MS` old (`needsYou` in web/orchestrator-model.js).
 * This applies the same rule, so `askFor` is `orchestrator` until then and
 * `you` after. It moves with the clock; the board is rebuilt every second, so
 * the card's fingerprint moves with it.
 *
 * A worker whose orchestrator is gone, archived or not in this list (test
 * sessions on the everyday bridge) is not hosted, and is an ordinary card.
 *
 * Pure: everything it reads is handed in.
 *
 * @returns {{hosts: Map<string, {reason: string, workers: object}>,
 *            workerOf: Map<string, string>, askFor: Map<string, string>}}
 */
function hostWorkers({ summaries, reasons, orchs, statuses, now = Date.now() }) {
    const byId = new Map(summaries.map(s => [s.sessionId, s]));
    const hosts = new Map();
    const workerOf = new Map();
    const askFor = new Map();

    const quiet = new Map();
    const orchById = new Map(orchs.map(o => [o.id, o]));

    for (const o of orchs) {
        const self = byId.get(o.id);
        if (!self || self.archived) continue;
        const q = quietWorkers(o, byId, reasons);
        if (q.all.length) quiet.set(o.id, q);
        const orchRunner = statuses[o.id] || null;
        const working = !!orchRunner && (orchRunner.state === 'busy' || orchRunner.state === 'starting')
            && !orchRunner.pendingPermission;

        const active = [];
        for (const w of o.workers || []) {
            if (w.closedAt) continue;
            const r = reasons.get(w.id) || null;
            if (!ACTIVE.has(r)) continue;
            active.push({ w, r, ask: askOf(statuses[w.id]) });
        }
        const queued = (o.pendingSpawns || [])
            .map(p => ({ id: p.id, title: p.title || null, at: p.at || 0 }));
        if (!active.length && !queued.length) continue;

        let yours = false;
        let failed = false;
        for (const a of active) {
            workerOf.set(a.w.id, o.id);
            if (a.ask) {
                // A sudo password or a secret is never the orchestrator's to give.
                const stuck = !!o.paused || a.ask.kind === 'sudo' || a.ask.kind === 'secret' || a.ask.kind === 'secret-use'
                    || a.ask.kind === 'project'
                    || (!working && now - (a.ask.askedAt || now) >= STUCK_MS);
                a.who = stuck ? 'you' : 'orchestrator';
                askFor.set(a.w.id, a.who);
                if (stuck) yours = true;
            }
            if (a.r === 'error') failed = true;
        }
        const lent = yours ? 'ask' : failed ? 'error' : 'here';
        const own = reasons.get(o.id);
        const mine = own && own !== 'pinned' ? own : null;
        const reason = mine && RANK[mine] <= RANK[lent] ? mine : lent;

        // What needs somebody first, so the rows above a "+N more" are the ones
        // worth seeing; otherwise the order they were started in, which never
        // moves a row under the pointer.
        const need = (a) => (a.who === 'you' ? 0 : a.r === 'error' ? 1 : a.ask ? 2 : 3);
        active.sort((x, y) => need(x) - need(y) || (x.w.spawnedAt || 0) - (y.w.spawnedAt || 0));

        hosts.set(o.id, {
            reason,
            workers: {
                ids: active.map(a => a.w.id),
                queued,
                idle: q.idle,
                finished: q.finished,
                own: !!mine,
                paused: !!o.paused,
            },
        });
    }
    return { hosts, workerOf, askFor, quiet, orchs: orchById };
}

// How many quiet workers an orchestrator's card lists. The counts beside the
// list stay totals, so a client can say "+N older" for the rest.
const MAX_QUIET = 20;

/**
 * An orchestrator's quiet workers: open ones with nothing to show, and closed
 * ones, which between them are the "6 idle" its card used to count while the
 * same sessions sat in the recent group as cards of their own.
 *
 * A *pinned* worker is not one of them. The user chose to keep that session in
 * view, so it keeps its card in Pinned, and is neither listed here nor counted
 * in `idle`/`finished` — otherwise the fold would promise a row it does not
 * draw. Neither is a worker whose session is missing (deleted, or a test
 * session on the everyday bridge); there is nothing to open. An *archived* one
 * is kept: `close_worker` archives the session by default, so leaving those
 * out would leave out nearly every finished worker, and an archived session is
 * on the board nowhere else.
 *
 * `all` is every id, uncapped, which is what `build` keeps out of the groups;
 * `rows` is what the card lists — idle first, then finished, newest first in
 * each, at most MAX_QUIET.
 */
function quietWorkers(o, byId, reasons) {
    const idle = [];
    const finished = [];
    for (const w of o.workers || []) {
        const r = reasons.get(w.id) || null;
        if (!w.closedAt && ACTIVE.has(r)) continue;
        if (r === 'pinned') continue;
        const s = byId.get(w.id);
        if (!s) continue;
        const row = {
            id: w.id,
            title: s.title || w.title || null,
            state: w.closedAt ? 'finished' : 'idle',
            at: activityAt(s) || null,
            standing: (s.standing && s.standing.text) || null,
        };
        (w.closedAt ? finished : idle).push(row);
    }
    const newest = (a, b) => (b.at || 0) - (a.at || 0);
    idle.sort(newest);
    finished.sort(newest);
    const all = [...idle, ...finished];
    return {
        all: all.map(r => r.id),
        rows: all.slice(0, MAX_QUIET),
        idle: idle.length,
        finished: finished.length,
    };
}

/**
 * What a card says about its workers: the host's record with its quiet list,
 * or, for an orchestrator on the board for itself with only quiet workers, the
 * same shape with nothing active. Null for everything else.
 */
function crewOf(crew, id, present) {
    if (!crew) return null;
    const host = crew.hosts.get(id);
    const q = present && present.has(id) ? crew.quiet.get(id) : null;
    if (host) return { ...host.workers, quiet: q ? q.rows : [] };
    if (!q) return null;
    const o = crew.orchs && crew.orchs.get(id);
    return {
        ids: [], queued: [], idle: q.idle, finished: q.finished,
        own: true, paused: !!(o && o.paused), quiet: q.rows,
    };
}

/** Every worker an orchestrator's card carries, active and folded away. */
function crewIds(crew, id, present) {
    if (!crew) return [];
    const host = crew.hosts.get(id);
    const q = present && present.has(id) ? crew.quiet.get(id) : null;
    return [...(host ? host.workers.ids : []), ...(q ? q.all : [])];
}

/**
 * A card's dev-server chips: its own, then, on an orchestrator's card, its
 * workers', each naming the worker in `sessionId`. A worker folded into the card
 * has nowhere else to show one. The lists are joined here and never stored, so
 * liveDevServers still names every server under its one owner.
 */
function cardServers(id, workerIds) {
    const own = devLast.get(id) || null;
    const out = [...(own || [])];
    const seen = new Set(out.map(d => d.port));
    for (const w of workerIds) {
        for (const d of devLast.get(w) || []) {
            if (seen.has(d.port)) continue;
            seen.add(d.port);
            out.push({ ...d, sessionId: w });
        }
    }
    return out.length ? out : own;
}

/**
 * A host's fingerprint covers its workers' too, so that a worker moving
 * re-renders the card it is drawn inside. Each worker's own card keeps its own.
 */
function foldWorkerSigs(cards) {
    const sigOf = new Map(cards.map(c => [c.sessionId, c.sig]));
    for (const c of cards) {
        if (!c.workers) continue;
        c.sig = fingerprint({ own: c.sig, workers: c.workers.ids.map(id => sigOf.get(id) || '') });
    }
}

/**
 * The board's ceiling, counted in what the board draws: a host and the workers
 * drawn inside it are one card, so a worker is never cut while its host stays,
 * or kept while its host is cut. `cards` is already in rank order; the hosted
 * workers keep their own places in it.
 */
function capUnits(cards, max) {
    const hosts = new Set(cards.filter(c => c.workers).map(c => c.sessionId));
    const nested = (c) => !!c.orchestratorId && hosts.has(c.orchestratorId);
    const chosen = new Set();
    for (const c of cards) {
        if (nested(c)) continue;
        if (chosen.size >= max) break;
        chosen.add(c.sessionId);
    }
    return cards.filter(c => chosen.has(c.sessionId) || (nested(c) && chosen.has(c.orchestratorId)));
}

/**
 * How far back "recent activity" reaches, as ms since the epoch.
 *
 * A fixed rolling window is wrong at both ends of a day: eight hours back at 9am
 * is the middle of the night, and the sessions wanted then are yesterday
 * afternoon's. So the morning reaches back into the previous afternoon and the
 * afternoon does not — by lunchtime today is its own context. Monday reaches
 * across the weekend to Friday lunchtime, which is the same rule counted in
 * working days rather than calendar ones.
 *
 * Local time, deliberately: this is a question about the user's morning, not
 * about UTC. Going through setHours/setDate rather than arithmetic on the
 * timestamp is what carries it over a DST boundary — one of these "days" is 23
 * hours long twice a year.
 */
function recentSince(at = new Date()) {
    const noon = new Date(at);
    noon.setHours(12, 0, 0, 0);

    if (at.getTime() >= noon.getTime()) {
        const midnight = new Date(at);
        midnight.setHours(0, 0, 0, 0);
        return midnight.getTime();
    }

    const back = new Date(noon);
    back.setDate(back.getDate() - (at.getDay() === 1 ? 3 : 1));
    return back.getTime();
}

/**
 * When a session was last touched by anyone.
 *
 * `lastTs` rather than `lastUserTs`, which is what the rail sorts on: an agent
 * that worked until 2am on something asked for at 4pm is work from last night,
 * and the point of the group is to find it again. `mtimeMs` covers a transcript
 * too old to carry timestamps.
 */
function activityAt(s) {
    const ts = s.lastTs ? Date.parse(s.lastTs) : NaN;
    return Number.isNaN(ts) ? s.mtimeMs : ts;
}

/**
 * Whether a session belongs on the board, and why it is there.
 *
 * "Running now, plus pinned" — with anything blocked on an answer and anything
 * that just failed kept as well, because those are the two states where the
 * session has stopped and is waiting for a person.
 *
 * A session this says nothing about may still be recent; that is a separate
 * question, asked by `recentSince` over what is left, and answered in its own
 * array. Keeping it out of here is what stops an idle session from ever counting
 * as running.
 */
function why(s, runner) {
    if (askOf(runner)) return 'ask';
    if (runner && (runner.state === 'busy' || runner.state === 'starting')) return 'here';
    if (runner && runner.state === 'error') return 'error';
    // Messages waiting behind a turn that is no longer running are work that
    // will never go out on its own; worth a card rather than being hidden until
    // somebody opens the session.
    if (runner && runner.queued) return 'here';
    // "Elsewhere" is specifically *not us* — a terminal, VS Code, a background
    // agent. A process this bridge started is never that, however idle it is,
    // and calling it that told the user their own session was running in
    // another window.
    if (!runner && s.live && s.live.running) return 'elsewhere';
    if (s.pinned) return 'pinned';
    return null;
}

const RANK = { ask: 0, error: 1, here: 2, elsewhere: 3, pinned: 4 };

/**
 * Needs-you first. That ordering is the whole point of the view: the question it
 * answers is "who is blocked on me", and the answer has to be at the top rather
 * than somewhere in a grid.
 */
function order(a, b) {
    const r = RANK[a.reason] - RANK[b.reason];
    if (r) return r;
    // Within a band, whatever moved most recently.
    return (b.lastTs ? Date.parse(b.lastTs) : 0) - (a.lastTs ? Date.parse(a.lastTs) : 0);
}

function card(index, s, runner, reason, crew = null, present = null) {
    const rec = index.get(s.sessionId);
    const file = rec ? rec.file : null;

    const c = {
        sessionId: s.sessionId,
        reason,
        title: s.title,
        projectName: s.projectName,
        cwd: s.cwd,
        worktree: s.worktree,
        // `{number, url, repo}[]`, as on the summary. Status is not here: it
        // moves on GitHub's clock rather than the session's, and arrives on
        // `prs-changed` instead — the card only needs to know there is a PR.
        prs: s.prs || [],
        pinned: s.pinned,
        test: s.test,
        model: s.model,
        // The mode a message sent from this card has to carry.
        //
        // `pool.ensure` compares the mode it is given against the mode the live
        // process is in, and replaces the process when they differ. The send
        // route defaults a missing one to `auto`, so a card that said nothing
        // would quietly restart every session running in acceptEdits or plan.
        // Same precedence the composer's own selector uses: the live process
        // first, then the mode the transcript was last seen in.
        permissionMode: (runner && runner.permissionMode) || s.permissionMode || null,
        lastTs: s.lastTs,
        lastUserTs: s.lastUserTs,
        toolCalls: s.toolCalls,
        userMessages: s.userMessages,

        // State about the turn, which is the one thing the runner is allowed to
        // be the source of. Trimmed to what a card draws: the queue's contents
        // and the last result's cost belong to the conversation view.
        runner: runner ? {
            state: runner.state,
            activity: runner.activity,
            queued: runner.queued,
            busySince: runner.busySince,
            retry: runner.retry,
            error: runner.error,
            errorKind: runner.errorKind,
            // A boolean, not lastActivityAt: the card's fingerprint hashes this,
            // and a timestamp would change it on every line.
            stalled: runner.stalled,
        } : null,

        // Whether there is a process, and whose. `live` covers the sessions the
        // pool knows nothing about — anything running in a terminal.
        live: s.live,

        // What it is blocked on, if anything. The whole ask, because a tool ask
        // is answered from the card and needs its request id and its input.
        ask: askOf(runner),
        // Whose that ask is: `you`, or `orchestrator` for a worker's ask its
        // orchestrator is still handling. Null with no ask. See `hostWorkers`.
        askFor: null,
        // The orchestrator this card is drawn inside, when that orchestrator
        // is on the board as its host; null otherwise.
        orchestratorId: (crew && crew.workerOf.get(s.sessionId)) || null,
        // On a host: the workers it carries. See `hostWorkers`.
        workers: crewOf(crew, s.sessionId, present),

        // Content, and therefore from the transcript — never from the runner's
        // stream. See the constraint in ROADMAP.md.
        headlines: file ? recentActivity(file, HEADLINES) : [],
        tasks: tasks.progress(s.sessionId, file),

        // Whatever the last dev-server pass left; null until the first one runs.
        devservers: cardServers(s.sessionId, crewIds(crew, s.sessionId, present)),

        // Where the last turn left things — `{text, source, at}` or null, exactly
        // as on the session summary; see bridge/standing.js. Hashed by the
        // fingerprint like the rest, so a new line redraws the card.
        standing: s.standing || null,
    };

    if (c.ask) c.askFor = (crew && crew.askFor.get(s.sessionId)) || 'you';
    c.sig = fingerprint(c);
    return c;
}

/**
 * A card's contents, as one short string.
 *
 * The board is pushed once a second and almost every card in it is identical to
 * the one before — an agent working moves one card's activity line and leaves
 * the other thirty-five alone. Without this the client has no way to know that,
 * so it tears down and rebuilds every card on every push. This is what lets it
 * keep the nodes it already has; see `renderLive` in web/app.js.
 *
 * Nothing here needs the exclusion `signature` makes for `at`. Every field on a
 * card is a fact that stays put until something happens — timestamps out of the
 * transcript, a fixed `busySince` the UI counts up from itself — so a card only
 * differs when the session did something. `busySince` in particular has to stay
 * in: a queued message starting a second turn moves it without the runner state
 * ever leaving `busy`, and a card that ignored that would count the new turn
 * from the old turn's start.
 *
 * FNV-1a rather than a crypto hash: this runs 36 times a second forever, the
 * strings are a kilobyte or two, and nothing here is adversarial — a collision
 * costs one stale card until the next thing that session does.
 */
function fingerprint(card) {
    const json = JSON.stringify(card);
    let h = 0x811c9dc5;
    for (let i = 0; i < json.length; i++) {
        h ^= json.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36);
}

/**
 * The port fold per session: where in its transcript we have read to, and what
 * had been found by then. See `foldPorts`.
 * @type {Map<string, {offset: number, found: Map<number, object>}>}
 */
const devFold = new Map();

/**
 * How far back before the last offset each pass re-reads.
 *
 * A tool call and its result are consecutive lines, but an append can land
 * between them — `buildEvents` says so itself, "this happens on every live
 * tail" — and a result read on its own is a patch with no command attached, so
 * a server banner in it would be attributed to nothing. Overlapping the window
 * puts the pair back together. `detect` folds monotonically, so re-reading the
 * same lines cannot change the answer; the only cost is the bytes.
 */
const FOLD_LOOKBACK = 64 * 1024;

/**
 * Every port this session has mentioned, folded from wherever we left off.
 *
 * The first pass reads the transcript whole, because a server started an hour
 * ago and still listening is only visible in the part that has already been
 * written. Every pass after that reads the bytes appended since — which while
 * an agent works is a few kilobytes, against tens of megabytes for the file.
 *
 * That difference is the whole point. This used to call `index.read` on every
 * session on the board every fifteen seconds, and `index.read` is a synchronous
 * read-and-parse of the entire transcript: measured at ~200ms and ~150MB of
 * garbage for one 48MB session on this machine, with the board's own pinned
 * card guaranteeing that session was in the list whether or not it was running.
 * Each of those was one uninterruptible block on the bridge's only thread, so
 * every turn, every tail and every request waited behind it.
 *
 * A transcript that shrank has been replaced; `readSince` reports that, and the
 * fold starts again rather than carrying ports from a file that no longer says
 * so.
 */
function foldPorts(index, sessionId) {
    const prev = devFold.get(sessionId);
    if (prev) {
        const from = Math.max(0, prev.offset - FOLD_LOOKBACK);
        const delta = index.readSince(sessionId, from);
        if (delta && !delta.reset) {
            const found = devservers.detect(delta.events, prev.found);
            devFold.set(sessionId, { offset: delta.offset, found });
            return found;
        }
        if (!delta) return null;
    }

    const data = index.read(sessionId);
    if (!data) return null;
    const found = devservers.detect(data.events);
    devFold.set(sessionId, { offset: data.offset, found });
    return found;
}

/**
 * Refresh the dev-server chips, on its own slow cycle.
 *
 * Separate from `build` and deliberately not awaited by it: this probes ports
 * and asks DevBrowser for its tab names, which is far too much to do at the rate
 * the board redraws. Call it on a timer; `build` picks up whatever it last left.
 *
 * One session at a time, with the loop given a chance to breathe between them —
 * still worth doing now that `foldPorts` reads only the appended bytes, because
 * the first pass over a session is a whole transcript and the port probes and
 * DevBrowser round trip are still real IO. The socket table is read once and
 * shared.
 *
 * `idle` sessions are asked the same question, but there can be dozens of them
 * and none is in a hurry, so only IDLE_FIRST_FOLDS of those never read before
 * get their whole transcript read in one pass. The rest are matched against the
 * socket table alone until their turn comes, which already finds every server a
 * session's own processes hold. The workers of any orchestrator named are added
 * to `idle`, so that asking about an orchestrator covers its card.
 *
 * An idle session also needs more than its old word to gain a chip. A port with
 * no process on this side (`unverified`, a Windows-side server) is claimed on
 * the transcript alone, and one from a worker closed last week may by now be
 * anything that answers there — which the phone proxy would then open. So an
 * idle card keeps such a chip it already had, and takes no new one.
 */
async function refreshDevServers(index, ids, { idle = [] } = {}) {
    const busy = new Set(ids);
    const rest = new Set(idle);
    for (const id of ids) {
        const o = index.orchestrators && index.orchestrators.get(id);
        for (const w of (o && o.workers) || []) rest.add(w.id);
    }
    for (const id of busy) rest.delete(id);
    if (!busy.size && !rest.size) return false;

    let titles = {};
    try { titles = await devbrowser.titles(); } catch { /* not running; ports still probe */ }

    let sweep = null;
    let firstFolds = IDLE_FIRST_FOLDS;
    let moved = false;
    for (const sessionId of [...busy, ...rest]) {
        await breathe();
        const before = JSON.stringify(devLast.get(sessionId) || null);
        try {
            const next = await cached(devCache, sessionId, DEVSERVER_TTL_MS, async () => {
                const summary = index.summary(sessionId);
                if (!summary) return null;
                const read = busy.has(sessionId) || devFold.has(sessionId) || firstFolds-- > 0;
                const ports = read ? foldPorts(index, sessionId) : new Map();
                if (!ports) return null;
                if (!sweep) sweep = devservers.heldPorts();
                const found = await devservers.enrich(
                    [...ports.values()], titles, {
                        id: sessionId,
                        workspace: workingDir(summary),
                        worktreeName: summary.worktree && summary.worktree.name,
                        projectName: summary.projectName,
                        lastTs: summary.lastTs,
                    }, { held: await sweep });
                // Only the ports something is actually answering on. `enrich`
                // also returns a few recently-dead ones, which are useful
                // context in the conversation view and noise on a card.
                const had = new Set((devLast.get(sessionId) || []).map(d => d.port));
                return found.ports
                    .filter(d => d.listening && (busy.has(sessionId) || !d.unverified || had.has(d.port)))
                    .map(d => ({ port: d.port, title: d.title, owned: d.owned, http: d.http === true }));
            });
            devLast.set(sessionId, next || null);
            if (JSON.stringify(next || null) !== before) moved = true;
        } catch { /* a transcript that vanished mid-read; the next pass retries */ }
    }
    return moved;
}

/** The pass over everything the last `build` drew. */
function refreshDrawn(index) {
    return refreshDevServers(index, drawn.busy, { idle: drawn.idle });
}

/**
 * Every listening dev server the last pass found, as `{sessionId, port, title,
 * http}`, under the session it belongs to. What bridge/preview-proxy.js may
 * reach: the chips a phone sees on its board, and nothing the pass has not
 * looked at.
 */
function liveDevServers() {
    const out = [];
    for (const [sessionId, list] of devLast) {
        for (const d of list || []) out.push({ sessionId, port: d.port, title: d.title || null, http: d.http === true });
    }
    return out;
}

/** The directory a session works in, as bridge/routes/session-workspace.js reads it. */
function workingDir(summary) {
    return [summary.cwd, summary.worktree && summary.worktree.path, summary.projectCwd]
        .find(d => d && fs.existsSync(d)) || null;
}

/** Yield to the event loop, so a long pass is not one long block. */
const breathe = () => new Promise(resolve => setImmediate(resolve));

module.exports = {
    build, refreshDevServers, refreshDrawn, liveDevServers, recentSince, activityAt, hostWorkers, capUnits, foldWorkerSigs, why,
    DEVSERVER_TTL_MS, STUCK_MS, MAX_CARDS, MAX_RECENT, MAX_QUIET,
};
