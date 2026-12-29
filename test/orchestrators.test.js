'use strict';

// Orchestrator sessions — bridge/orchestrators.js (the store) and
// bridge/orchestration.js (what moves), with no bridge and no `claude`.
//
// The pool is a fake: a map of runners that are nothing but a `state`, a
// `status()` and a list of what was sent to them. Everything worth checking here
// is a decision the bridge makes — what goes in the inbox, in what order, when
// the orchestrator is told, when a spawn waits — and none of it needs a process.
//
// What it guards is the feature's one promise, which fails silently: **nothing
// a worker says reaches the orchestrator mid-turn.** A nudge sent while it is
// busy would not throw or log; it would be folded into its turn exactly like the
// interruption the inbox exists to prevent, and look like the feature working.
//
// XDG_DATA_HOME is set before any require, for later.test.js's reason: config.js
// builds STATE_DIR once, at load, and this must not touch the user's real one.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-orch-')));
process.env.XDG_DATA_HOME = home;
// The cap case makes real worktrees, which have to be inside the allowed roots,
// and commits, which need somebody to have made them.
process.env.TGXCODE_ROOTS = home;
// Where a move looks for the transcript `claude --resume` would find.
process.env.TGXCODE_PROJECTS_DIR = path.join(home, 'projects');
Object.assign(process.env, {
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
    GIT_CONFIG_NOSYSTEM: '1',
});
const { execFileSync } = require('child_process');

const {
    Orchestrators, sortInbox, shouldNudge, usageTrip, usageTrips, resumeAtFor, cleanSettings, describeCounts,
    DEFAULT_SETTINGS, decisionId, cleanMergeOrder, MAX_DECISIONS,
    cleanTask, spawnOptsFromTask, MAX_OPEN_TASKS,
} = require('../bridge/orchestrators');
const orchestration = require('../bridge/orchestration');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const fileOf = (n) => path.join(home, `orch-${n}.json`);

// --- pure ------------------------------------------------------------------

{
    const items = [
        { kind: 'turn', seq: 1 }, { kind: 'update', seq: 2 }, { kind: 'plan', seq: 3 },
        { kind: 'done', seq: 4 }, { kind: 'question', seq: 5 }, { kind: 'permission', seq: 6 },
    ];
    assert.deepStrictEqual(sortInbox(items).map(i => i.seq), [3, 5, 6, 1, 2, 4]);
    ok('the inbox puts what a worker is blocked on first, oldest first within each');
}

{
    const o = (inbox, extra = {}) => ({ inbox, lastNudgedSeq: 0, paused: null, ...extra });
    const fresh = [{ status: 'new', seq: 3 }];
    assert.strictEqual(shouldNudge(o(fresh), null), true, 'no process is idle');
    assert.strictEqual(shouldNudge(o(fresh), { state: 'idle', queued: 0 }), true);
    assert.strictEqual(shouldNudge(o(fresh), { state: 'busy', queued: 0 }), false, 'never mid-turn');
    assert.strictEqual(shouldNudge(o(fresh), { state: 'starting', queued: 0 }), false);
    assert.strictEqual(shouldNudge(o(fresh), { state: 'idle', queued: 1 }), false, 'not with a message waiting');
    assert.strictEqual(shouldNudge(o(fresh), { state: 'idle', queued: 0, pendingPermission: {} }), false);
    assert.strictEqual(shouldNudge(o(fresh, { paused: { reason: 'x' } }), null), false, 'not while paused');
    assert.strictEqual(shouldNudge(o(fresh, { lastNudgedSeq: 3 }), null), false, 'not twice for the same item');
    assert.strictEqual(shouldNudge(o([{ status: 'read', seq: 9 }]), null), false, 'nothing unread');
    ok('a nudge goes only to an idle, unpaused orchestrator with something new');
}

{
    const s = cleanSettings({ usageStop: { percent: 50 } });
    const ws = [{ type: 'five_hour', usedPercent: 49.9 }, { type: 'seven_day', usedPercent: 99 }];
    assert.strictEqual(usageTrip(s, ws), null);
    assert.deepStrictEqual(usageTrip(s, [{ type: 'five_hour', usedPercent: 50 }]),
        { window: 'five_hour', usedPercent: 50, percent: 50, resetsAt: null });
    assert.strictEqual(usageTrip(cleanSettings({ usageStop: { enabled: false, percent: 1 } }),
        [{ type: 'five_hour', usedPercent: 100 }]), null, 'off is off');
    assert.ok(usageTrip(cleanSettings({ usageStop: { window: 'seven_day', percent: 90 } }), ws));
    assert.strictEqual(usageTrip(s, [{ type: 'five_hour', usedPercent: null }]), null, 'no reading, no trip');
    const nowS = Math.floor(Date.now() / 1000);
    assert.strictEqual(usageTrip(s, [{ type: 'five_hour', usedPercent: 92, resetsAt: nowS - 60 }]), null,
        'a reading from before the window reset does not count');
    assert.ok(usageTrip(s, [{ type: 'five_hour', usedPercent: 92, resetsAt: nowS + 600 }]));
    ok('the usage cutoff trips at the threshold of the chosen window, and not when off');
}

{
    const s = cleanSettings({ maxRunning: 99, worktree: 'yes', usageStop: { percent: 0, window: 'nope' } });
    assert.deepStrictEqual(s, { ...DEFAULT_SETTINGS, usageStop: { ...DEFAULT_SETTINGS.usageStop } });
    assert.strictEqual(describeCounts([{ kind: 'turn' }, { kind: 'plan' }, { kind: 'turn' }]),
        '2 turn reports, 1 plan to approve');
    ok('bad settings fall back field by field; a nudge counts what is waiting');
}

{
    // "All limits": each window against its own threshold, any one trips it.
    const all = cleanSettings({ usageStop: { window: 'all', limits: { five_hour: 90, seven_day: 95 } } });
    const at = (fh, wk) => [{ type: 'five_hour', usedPercent: fh }, { type: 'seven_day', usedPercent: wk }];
    assert.deepStrictEqual(usageTrips(all, at(89, 94)), [], 'under both');
    assert.deepStrictEqual(usageTrips(all, at(91, 94)).map(t => t.window), ['five_hour'], 'five-hour alone');
    assert.deepStrictEqual(usageTrips(all, at(50, 96)).map(t => t.window), ['seven_day'], 'weekly alone');
    assert.deepStrictEqual(usageTrips(all, at(91, 96)).map(t => t.window), ['five_hour', 'seven_day']);
    const noWeekly = cleanSettings({ usageStop: { window: 'all', limits: { five_hour: 90, seven_day: null } } });
    assert.deepStrictEqual(usageTrips(noWeekly, at(50, 100)), [], 'a window left empty is ignored');
    assert.strictEqual(usageTrips(all, [{ type: 'five_hour', usedPercent: 99 }])[0].window, 'five_hour',
        'a window with no reading is skipped, not tripped');
    assert.strictEqual(cleanSettings({ usageStop: { window: 'nope' } }).usageStop.window, 'five_hour');
    assert.strictEqual(cleanSettings({ usageStop: { limits: { five_hour: 0 } } }).usageStop.limits.five_hour, 90,
        'a bad threshold keeps the old one');

    // When a pause can lift by itself: after the *last* tripped window resets.
    assert.strictEqual(resumeAtFor([{ resetsAt: 1000 }, { resetsAt: 5000 }]), 5000);
    assert.strictEqual(resumeAtFor([{ resetsAt: 1000 }, { resetsAt: null }]), null, 'one unknown: wait for Resume');
    assert.strictEqual(resumeAtFor([]), null);
    ok('"all limits" trips on any window past its own threshold; a pause waits for the last reset');
}

// --- the store ---------------------------------------------------------------

{
    const s = new Orchestrators({ file: fileOf('roles') });
    s.enable('O');
    s.addWorker('O', { id: 'W', title: 'w', cwd: '/x' });
    assert.strictEqual(s.roleOf('O'), 'orchestrator');
    assert.strictEqual(s.roleOf('W'), 'worker');
    assert.strictEqual(s.roleOf('Z'), null);
    assert.throws(() => s.enable('W'), /one level deep/, 'a worker cannot be an orchestrator');
    s.enable('O2');
    assert.throws(() => s.addWorker('O', { id: 'O2' }), /cannot be a worker/);
    s.closeWorker('O', 'W');
    assert.strictEqual(s.roleOf('W'), null, 'a closed worker has no role');
    assert.deepStrictEqual(s.forSummary('W').worker, { orchestratorId: 'O', title: 'w', closed: true });
    ok('roles are one level deep, and a closed worker loses its tools');
}

{
    const file = fileOf('persist');
    const s = new Orchestrators({ file });
    s.enable('O', { settings: { maxRunning: 2 } });
    s.addWorker('O', { id: 'W', title: 'w' });
    s.push('O', { workerId: 'W', kind: 'turn', text: 'hello' });
    s.setSummary('O', 'all good');
    s.flush();
    const again = new Orchestrators({ file });
    assert.strictEqual(again.get('O').settings.maxRunning, 2);
    assert.strictEqual(again.orchestratorOf('W').id, 'O');
    assert.strictEqual(again.unread('O')[0].text, 'hello');
    assert.strictEqual(again.get('O').summary.text, 'all good');

    // Another bridge's orchestrator survives this one's write, and this one's
    // removal is not undone by the copy on disk.
    const other = new Orchestrators({ file });
    other.enable('P');
    other.flush();
    again.disable('O');
    again.flush();
    const third = new Orchestrators({ file });
    assert.ok(third.get('P'), 'the other bridge\'s orchestrator is kept');
    assert.strictEqual(third.get('O'), null, 'and the removal sticks');
    ok('the store round-trips, merges with another bridge, and keeps a removal');
}

{
    const s = new Orchestrators({ file: fileOf('pull') });
    s.enable('O');
    s.push('O', { workerId: 'W', kind: 'turn', text: '1' });
    s.push('O', { workerId: 'W', kind: 'plan', text: '2', requestId: 'r1' });
    s.push('O', { workerId: 'W', kind: 'update', text: '3' });
    assert.deepStrictEqual(s.pull('O', 2).map(i => i.text), ['2', '1']);
    assert.deepStrictEqual(s.unread('O').map(i => i.text), ['3']);
    assert.strictEqual(s.byRequest('W', 'r1'), null, 'W is not a worker of O, so no lookup');
    assert.strictEqual(s.pull('O', 5).length, 1);
    assert.strictEqual(s.pull('O', 5).length, 0);
    ok('pull takes the most urgent first and marks what it took read');
}

{
    // The everyday bridge loaded X long ago and never touched it; a dev bridge
    // turned X off since. The everyday bridge writing for an unrelated reason
    // must not put X back.
    const file = fileOf('stale');
    const everyday = new Orchestrators({ file });
    everyday.enable('X');
    everyday.enable('Y');
    everyday.flush();
    const dev = new Orchestrators({ file });
    dev.disable('X');
    dev.flush();
    everyday.push('Y', { kind: 'note', text: 'unrelated' });
    everyday.flush();
    const after = new Orchestrators({ file });
    assert.strictEqual(after.get('X'), null, 'the disabled orchestrator stays disabled');
    assert.strictEqual(after.unread('Y').length, 1, 'and the unrelated write still landed');
    assert.strictEqual(everyday.get('X'), null, 'the writer adopts the removal too');
    ok('a bridge writes only what it changed, so another bridge\'s removal sticks');
}

{
    const s = new Orchestrators({ file: fileOf('trim') });
    s.enable('O');
    s.push('O', { workerId: 'W', kind: 'plan', text: 'the plan', requestId: 'r1' });
    s.pull('O', 1);   // read, not yet answered
    for (let i = 0; i < 305; i++) {
        const row = s.push('O', { workerId: 'W', kind: 'turn', text: `t${i}` });
        if (i % 2) s.settle('O', row.id);
    }
    assert.ok(s.get('O').inbox.some(i => i.requestId === 'r1'),
        'a read but unanswered plan is never trimmed');
    assert.ok(s.get('O').inbox.length <= 305);
    ok('trimming a full inbox drops settled items, never an ask still waiting');

    s.addWorker('O', { id: 'W' });
    s.closeWorker('O', 'W');
    assert.strictEqual(s.get('O').inbox.find(i => i.requestId === 'r1').status, 'stale',
        'closing a worker settles the asks it left behind');
    ok('a closed worker\'s unanswered asks go stale, so the inbox can be trimmed again');
}

{
    // A newer build, or a torn file: unreadable is not empty, and must not be
    // written over with only what this bridge just changed.
    const file = fileOf('newer');
    const s = new Orchestrators({ file });
    s.enable('A');
    s.flush();
    const theirs = JSON.stringify({ version: 2, orchestrators: { A: {}, B: {}, C: {} } });
    fs.writeFileSync(file, theirs);
    s.push('A', { kind: 'note', text: 'x' });
    s.flush();
    assert.strictEqual(fs.readFileSync(file, 'utf8'), theirs, 'the newer file is left alone');
    assert.ok(s.get('A'), 'and what this bridge holds is kept in memory');
    fs.writeFileSync(file, '{"version": 1, "orchestr');
    s.push('A', { kind: 'note', text: 'y' });
    s.flush();
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '{"version": 1, "orchestr', 'a torn file too');
    ok('an unreadable or newer-format file is never written over');
}

// --- orchestration, against a fake pool ---------------------------------------

class FakeRunner extends EventEmitter {
    constructor(id) {
        super();
        this.sessionId = id;
        this.state = 'idle';
        this.sent = [];
        this.queue = [];
        this.pendingPermission = null;
        this.lastResultText = null;
        this.answered = [];
        this.stopped = 0;
    }
    status() {
        return { sessionId: this.sessionId, state: this.state, queued: this.queue.length,
            queue: this.queue, pendingPermission: this.pendingPermission };
    }
    send(text) { this.sent.push(text); const e = { id: `q${this.sent.length}` }; return e; }
    answerPermission(requestId, decision, extra) {
        if (!this.pendingPermission || this.pendingPermission.id !== requestId) {
            return { ok: false, error: 'gone' };
        }
        this.answered.push({ requestId, decision, extra });
        this.pendingPermission = null;
        return { ok: true };
    }
    async stop() { this.stopped++; this.state = 'idle'; return { how: 'soft' }; }
    handOverQueue(why) { this.handedBack = { why, texts: this.queue.map(q => q.text) }; this.queue = []; }
    hasViewer() { return !!this.viewer; }
    denyPending(reason) { if (!this.pendingPermission) return false; this.denied = reason; this.pendingPermission = null; return true; }
}

function harness(name) {
    const runners = new Map();
    const created = [];
    const pool = {
        runners,
        get: (id) => runners.get(id) || null,
        ensure: (id) => { if (!runners.has(id)) runners.set(id, new FakeRunner(id)); return runners.get(id); },
        create: (args) => {
            const { sessionId } = args;
            const r = new FakeRunner(sessionId);
            r.state = 'busy';
            runners.set(sessionId, r);
            created.push(args);
            return { sessionId };
        },
        recycle: () => true,
        released: [],
        release: (id) => pool.released.push(id),
        notices: [],
        emit: (ev, x) => pool.notices.push([ev, x]),
    };
    const flagRows = new Map();
    const store = new Orchestrators({ file: fileOf(name) });
    let windows = [];
    const deps = {
        store, pool,
        index: { summary: (id) => ({ sessionId: id, cwd: home, title: id, permissionMode: 'auto' }),
            get: () => null, note: () => {} },
        flags: { get: (id) => flagRows.get(id) || { test: false }, set: (id, v) => flagRows.set(id, v) },
        prefs: { forCwd: () => ({ orchestrator: {} }) },
        usage: { snapshot: () => ({ windows }) },
        normalizeMode: (m) => m || 'auto',
        sessionCwd: (s) => s.cwd,
        tooManyCreates: () => false,
        // Wake the moment a window resets, so the cases need not wait a minute.
        resumeGraceMs: 0,
    };
    orchestration.init(deps);
    return { pool, runners, created, store, flagRows, deps, setWindows: (w) => { windows = w; } };
}

// --- the brief's structured half -------------------------------------------
//
// The orchestrator rewrites its whole brief on every set_summary, so what this
// guards is what survives a rewrite: a question it keeps asking keeps its id,
// its age and the user's answer; a field it leaves out keeps its value; and
// only an explicit null or empty clears one. Get the first wrong and an answered
// question comes back unanswered on the next brief; get the second wrong and a
// merge order disappears because the model mentioned only the goal.

{
    const s = new Orchestrators({ file: fileOf('brief') });
    s.enable('O');
    s.setSummary('O', 'first', {
        goal: '  Ship the autumn wave  ',
        decisions: ['Keep the hover card?', { text: 'Attach screenshots?', options: ['Yes', 'No', ''], worker: 'W1' }],
        mergeOrder: [212, '#213', '214', 'x', 212, -1],
    });
    let b = s.get('O').summary;
    assert.strictEqual(b.goal, 'Ship the autumn wave');
    assert.deepStrictEqual(b.mergeOrder, [212, 213, 214], 'numbers, # and strings read; junk and repeats dropped');
    assert.strictEqual(b.decisions.length, 2);
    assert.strictEqual(b.decisions[0].id, decisionId('Keep the hover card?'));
    assert.deepStrictEqual(b.decisions[1].options, ['Yes', 'No'], 'an empty option is no option');
    assert.strictEqual(b.decisions[1].workerId, 'W1');
    const firstAt = b.decisions[0].at;
    assert.ok(firstAt > 0);

    const answered = s.answerDecision('O', b.decisions[0].id, 'Keep it');
    assert.strictEqual(answered.answer, 'Keep it');
    assert.ok(answered.answeredAt >= firstAt);
    assert.strictEqual(s.answerDecision('O', 'nope', 'x'), null, 'an unknown decision is null');

    // A rewrite that only changes the prose keeps every structured field.
    s.setSummary('O', 'second');
    b = s.get('O').summary;
    assert.strictEqual(b.text, 'second');
    assert.strictEqual(b.goal, 'Ship the autumn wave');
    assert.deepStrictEqual(b.mergeOrder, [212, 213, 214]);
    assert.strictEqual(b.decisions[0].answer, 'Keep it');

    // Re-listing the same question (case aside) keeps its id, age and answer; a
    // question left out is gone; a new one is asked now.
    s.setSummary('O', 'third', { decisions: ['keep the hover card?', 'Merge now?'] });
    b = s.get('O').summary;
    assert.deepStrictEqual(b.decisions.map(d => d.text), ['keep the hover card?', 'Merge now?']);
    assert.strictEqual(b.decisions[0].at, firstAt);
    assert.strictEqual(b.decisions[0].answer, 'Keep it');
    assert.strictEqual(b.decisions[1].answer, null);

    // null and [] clear; the cap holds.
    s.setSummary('O', 'fourth', { goal: null, mergeOrder: [],
        decisions: Array.from({ length: 9 }, (_, i) => `Question ${i}?`) });
    b = s.get('O').summary;
    assert.strictEqual(b.goal, null);
    assert.deepStrictEqual(b.mergeOrder, []);
    assert.strictEqual(b.decisions.length, MAX_DECISIONS);
    assert.deepStrictEqual(cleanMergeOrder(Array.from({ length: 40 }, (_, i) => i + 1)).length, 30);

    // It all survives the file.
    s.flush();
    const again = new Orchestrators({ file: fileOf('brief') });
    assert.strictEqual(again.get('O').summary.decisions.length, MAX_DECISIONS);

    // Empty prose still clears the lot.
    s.setSummary('O', '   ', { goal: 'ignored' });
    assert.strictEqual(s.get('O').summary, null);
    ok('the brief\'s goal, decisions and merge order survive rewrites, and clear only when told');
}

{
    const s = new Orchestrators({ file: fileOf('settled') });
    s.enable('O');
    const row = s.push('O', { workerId: 'W', kind: 'plan', text: 'p', requestId: 'r' });
    assert.strictEqual(row.settledAt, null, 'open items have no settle time');
    const before = Date.now();
    s.settle('O', row.id, { outcome: 'allow', by: 'orchestrator' });
    assert.ok(s.item('O', row.id).settledAt >= before);
    s.flush();
    assert.ok(new Orchestrators({ file: fileOf('settled') }).item('O', row.id).settledAt >= before);
    ok('a settled inbox item records when');
}


// --- tasks: a draft handed to an orchestrator --------------------------------
//
// What these guard is the promise the feature makes the user: **what they chose
// in the dialog is what the worker gets**, whatever the orchestrator passes, and
// **what they wrote is never lost** — not to the inbox trim, not to a spawn that
// fails, not to the orchestrator going away.

{
    const t = cleanTask({
        prompt: 'Fix the thing', cwd: '/w', title: '', model: 'haiku', effort: 'low',
        permissionMode: 'plan', test: 1, worktree: { name: ' wt ', base: 'main' }, extra: 'x',
        origin: { from: 'draft', draftId: 'D1', title: 'Fix', junk: 1 },
    });
    assert.deepStrictEqual(t, {
        prompt: 'Fix the thing', cwd: '/w', title: null, model: 'haiku', effort: 'low',
        permissionMode: 'plan', runtime: 'claude', account: null, test: true, worktree: { name: 'wt', base: 'main' },
        origin: { from: 'draft', draftId: 'D1', draftCreatedAt: null, title: 'Fix' },
    }, 'only the known fields, cleaned');
    assert.strictEqual(cleanTask({ prompt: '', cwd: '/w' }), null, 'no prompt is no task');
    assert.strictEqual(cleanTask({ prompt: 'p' }), null, 'no directory is no task');
    assert.strictEqual(cleanTask({ prompt: 'p', cwd: '/w', origin: { from: 'phone' } }).origin, null,
        'an origin that is neither a draft nor the dialog is dropped');
    ok('a task payload keeps a draft\'s fields and nothing else');
}

{
    const task = { prompt: 'user words', cwd: '/w', title: 'Mine', model: 'haiku', effort: null,
        permissionMode: 'plan', test: true, worktree: { name: 'named', base: 'dev' },
        origin: { from: 'draft', draftId: 'D', title: 'Mine' } };
    const a = spawnOptsFromTask(task, {});
    assert.deepStrictEqual(a, { prompt: 'user words', title: 'Mine', cwd: '/w', model: 'haiku', effort: null,
        permissionMode: 'plan', worktree: 'named', worktreeBase: 'dev', test: true, origin: task.origin,
        runtime: 'claude', account: null, budget: null });
    const b = spawnOptsFromTask(task, { prompt: 'with context', title: 'Theirs', cwd: '/elsewhere',
        model: 'opus', effort: 'high', permissionMode: 'auto', worktree: false });
    assert.strictEqual(b.prompt, 'with context', 'the orchestrator may add context');
    assert.strictEqual(b.title, 'Theirs');
    assert.strictEqual(b.cwd, '/w', 'the user\'s directory wins');
    assert.strictEqual(b.model, 'haiku', 'the user\'s model wins');
    assert.strictEqual(b.effort, 'high', 'a gap the user left is the orchestrator\'s to fill');
    assert.strictEqual(b.permissionMode, 'plan', 'the user\'s mode wins');
    assert.strictEqual(b.worktree, false, 'the worktree is the orchestrator\'s call');
    assert.strictEqual(b.worktreeBase, null, 'and the hint\'s base goes with the hint');
    assert.strictEqual(spawnOptsFromTask({ ...task, worktree: null }, {}).worktree, null,
        'no hint: the orchestrator\'s setting decides');
    ok('a spawn from a task keeps the user\'s settings and lets the orchestrator fill gaps');
}

{
    assert.strictEqual(describeCounts([{ kind: 'task' }, { kind: 'task' }, { kind: 'turn' }]),
        '1 turn report, 2 tasks from the user');
    ok('a nudge names the tasks waiting');
}

{
    const s = new Orchestrators({ file: fileOf('tasks') });
    s.enable('O');
    const t = s.pushTask('O', { prompt: 'x'.repeat(9000), cwd: '/w', permissionMode: 'auto',
        origin: { from: 'dialog', title: 'Big' } });
    assert.strictEqual(t.kind, 'task');
    assert.strictEqual(t.text.length, 8000, 'the item text is capped');
    assert.strictEqual(t.task.prompt.length, 9000, 'the prompt itself is not');
    assert.throws(() => s.pushTask('O', { prompt: '', cwd: '/w' }), /prompt and a directory/);

    // Read but not started is still open, and never trimmed.
    s.pull('O', 1);
    assert.strictEqual(s.item('O', t.id).status, 'read');
    for (let n = 0; n < 320; n++) s.push('O', { kind: 'update', workerId: 'W', text: `u${n}` });
    s.pull('O', 50);
    for (let n = 0; n < 5; n++) s.push('O', { kind: 'update', workerId: 'W', text: `v${n}` });
    assert.ok(s.item('O', t.id), 'an open task survives the trim, read or not');
    assert.strictEqual(s.openTasks('O').length, 1);

    for (let n = 1; n < MAX_OPEN_TASKS; n++) s.pushTask('O', { prompt: `t${n}`, cwd: '/w' });
    assert.throws(() => s.pushTask('O', { prompt: 'one too many', cwd: '/w' }), (e) => e.refusal);
    s.settle('O', t.id, { outcome: 'spawned', by: 'orchestrator' });
    const room = s.pushTask('O', { prompt: 'room again', cwd: '/w' });
    assert.ok(room, 'a started task frees its slot');

    s.settle('O', room.id, { outcome: 'spawned', by: 'orchestrator' });
    s.reopen('O', room.id);
    assert.strictEqual(s.item('O', room.id).status, 'read', 'a failed start gives the task back');
    assert.strictEqual(s.item('O', room.id).settledAt, null);

    // Origin survives the file, on a worker and a queued spawn alike.
    const origin = { from: 'draft', draftId: 'D', draftCreatedAt: 42, title: 'From a draft' };
    s.addWorker('O', { id: 'W1', title: 'w', origin });
    s.queueSpawn('O', { prompt: 'later', title: 'q', opts: {}, origin });
    s.flush();
    const again = new Orchestrators({ file: fileOf('tasks') });
    assert.deepStrictEqual(again.worker('O', 'W1').origin, origin);
    assert.deepStrictEqual(again.get('O').pendingSpawns[0].origin, origin);
    assert.strictEqual(again.item('O', room.id).task.prompt, 'room again');
    ok('tasks are filed, capped, never trimmed while open, and their origin survives the file');
}

(async () => {
    {
        const h = harness('flow');
        orchestration.enable('O', null);
        const orch = h.pool.ensure('O');
        h.store.addWorker('O', { id: 'W', title: 'worker' });
        const w = h.pool.ensure('W');

        // Busy orchestrator: the turn report is filed, and nothing is sent.
        orch.state = 'busy';
        w.lastResultText = 'finished step one';
        orchestration.onTurnComplete({ sessionId: 'W' });
        assert.strictEqual(h.store.unread('O').length, 1);
        assert.strictEqual(h.store.unread('O')[0].kind, 'turn');
        await sleep(2200);
        assert.strictEqual(orch.sent.length, 0, 'nothing reaches a busy orchestrator');

        // Idle again: one nudge, naming what is waiting.
        orch.state = 'idle';
        orchestration.onStatus(orch.status());
        await sleep(2200);
        assert.strictEqual(orch.sent.length, 1);
        assert.match(orch.sent[0], /1 item waiting.*1 turn report/s);

        // Nothing newer: going idle again does not nudge again.
        orchestration.onStatus(orch.status());
        await sleep(2200);
        assert.strictEqual(orch.sent.length, 1, 'one nudge per arrival, not per idle');

        // A `done` report stands in for that turn's report.
        orchestration.report('W', 'done', 'all done, PR #12');
        orchestration.onTurnComplete({ sessionId: 'W' });
        const kinds = h.store.unread('O').map(i => i.kind);
        assert.deepStrictEqual(kinds, ['turn', 'done']);
        ok('turn reports and reports are filed, and the nudge waits for idle and fires once');
    }

    {
        const h = harness('asks');
        orchestration.enable('O', null);
        h.pool.ensure('O').state = 'busy';
        h.store.addWorker('O', { id: 'W', title: 'worker' });
        const w = h.pool.ensure('W');
        w.pendingPermission = { id: 'req1' };
        orchestration.onPermissionRequest({ sessionId: 'W', requestId: 'req1', kind: 'plan',
            tool: 'ExitPlanMode', input: { plan: '1. do it' } });
        const [item] = h.store.pull('O', 1);
        assert.strictEqual(item.kind, 'plan');
        assert.strictEqual(item.text, '1. do it');

        orchestration.answer('O', item.id, 'allow', {});
        assert.strictEqual(w.answered[0].extra.mode, 'auto', 'an approved plan leaves plan mode');
        orchestration.onPermissionResolved({ sessionId: 'W', requestId: 'req1', outcome: 'plan-approved' });
        assert.strictEqual(h.store.item('O', item.id).by, 'orchestrator');
        assert.throws(() => orchestration.answer('O', item.id, 'allow', {}), /already resolved/);

        // The user answers one the orchestrator has already read: it is told.
        w.pendingPermission = { id: 'req2' };
        orchestration.onPermissionRequest({ sessionId: 'W', requestId: 'req2', kind: 'tool',
            tool: 'Bash', displayName: 'Bash', input: { command: 'rm -rf build' } });
        const [p2] = h.store.pull('O', 1);
        assert.match(p2.text, /rm -rf build/);
        orchestration.onPermissionResolved({ sessionId: 'W', requestId: 'req2', outcome: 'allow' });
        assert.strictEqual(h.store.item('O', p2.id).by, 'user');
        assert.match(h.store.unread('O')[0].text, /user answered/);

        // A superseded ask goes stale, and answering it says so.
        w.pendingPermission = { id: 'req3' };
        orchestration.onPermissionRequest({ sessionId: 'W', requestId: 'req3', kind: 'tool', tool: 'Bash', input: {} });
        const p3 = h.store.unread('O').find(i => i.requestId === 'req3');
        w.pendingPermission = null;
        assert.throws(() => orchestration.answer('O', p3.id, 'allow', {}), /no longer waiting/);
        assert.strictEqual(h.store.item('O', p3.id).status, 'stale');
        ok('a worker\'s asks are filed, answered by the orchestrator, and settled whoever answers');
    }

    {
        // A test orchestrator's workers are test sessions without being asked to
        // be, or they land in the everyday window — the flag's whole purpose.
        const h = harness('test-inherit');
        orchestration.enable('O', { worktree: false });
        h.flagRows.set('O', { test: true });
        const w = await orchestration.spawn('O', { prompt: 'probe', title: 'W', worktree: false });
        assert.strictEqual(h.flagRows.get(w.sessionId).test, true, 'a test orchestrator makes test workers');
        h.flagRows.set('O', { test: false });
        const r = await orchestration.spawn('O', { prompt: 'real', title: 'R', worktree: false });
        assert.notStrictEqual(h.flagRows.get(r.sessionId).test, true, 'an ordinary one does not');
        ok('a worker inherits its orchestrator\'s test flag');
    }

    {
        const h = harness('cap');
        orchestration.enable('O', { maxRunning: 1, worktree: false });
        const a = await orchestration.spawn('O', { prompt: 'first', title: 'A', worktree: false });
        assert.strictEqual(a.queued, false);
        const b = await orchestration.spawn('O', { prompt: 'second', title: 'B', worktree: false });
        assert.strictEqual(b.queued, true, 'over the cap, it waits');
        assert.strictEqual(h.created.length, 1);
        assert.strictEqual(h.store.roleOf(a.sessionId), 'worker', 'filed before the spawn');

        h.runners.get(a.sessionId).state = 'idle';
        orchestration.onTurnComplete({ sessionId: a.sessionId });
        await sleep(20);
        assert.strictEqual(h.created.length, 2, 'and starts when a turn ends');
        assert.strictEqual(h.created[1].prompt, 'second');
        ok('spawns past the cap are queued and drained in order');
    }

    {
        const h = harness('cutoff');
        orchestration.enable('O', { usageStop: { enabled: true, percent: 80, window: 'five_hour' } });
        const orch = h.pool.ensure('O');
        orch.state = 'busy';
        h.store.addWorker('O', { id: 'W', title: 'w' });
        const w = h.pool.ensure('W');
        w.state = 'busy';
        h.setWindows([{ type: 'five_hour', usedPercent: 79 }]);
        orchestration.checkUsage();
        assert.strictEqual(h.store.get('O').paused, null);
        w.queue = [{ id: 'q1', text: 'carry on with the tests' },
            { id: 'q2', text: '<orchestrator-message from="O">\nalso fix the lint\n</orchestrator-message>' }];
        h.setWindows([{ type: 'five_hour', usedPercent: 81 }]);
        orchestration.checkUsage();
        assert.ok(h.store.get('O').paused, 'paused past the cutoff');
        assert.strictEqual(orch.stopped, 1);
        assert.strictEqual(w.stopped, 1);
        assert.deepStrictEqual(w.handedBack.texts, ['carry on with the tests'],
            'a queued message is handed back, not dropped');
        const bounced = h.store.unread('O').find(i => i.kind === 'note');
        assert.ok(bounced && /Not delivered/.test(bounced.text) && /also fix the lint/.test(bounced.text),
            'the orchestrator\'s own queued instruction comes back to its inbox');
        assert.ok(!/orchestrator-message/.test(bounced.text), 'without the envelope');
        orchestration.checkUsage();
        assert.strictEqual(w.stopped, 1, 'and not stopped again while paused');
        await assert.rejects(orchestration.spawn('O', { prompt: 'x', worktree: false }), /paused/);
        assert.throws(() => orchestration.resume('O'), /still over the cutoff/, 'no Resume while still over');
        assert.ok(h.store.get('O').paused);
        h.setWindows([{ type: 'five_hour', usedPercent: 10 }]);
        orchestration.resume('O');
        assert.strictEqual(h.store.get('O').paused, null);

        // A settings change checks that orchestrator even with nothing of it
        // running here — the state just after a bridge restart.
        h.runners.clear();
        h.store.setSettings('O', { usageStop: { window: 'seven_day_opus', percent: 50 } });
        h.setWindows([{ type: 'seven_day_opus', usedPercent: 60 }]);
        orchestration.checkUsage();
        assert.strictEqual(h.store.get('O').paused, null, 'the clock skips what this bridge does not run');
        orchestration.checkUsage('O');
        assert.match(h.store.get('O').paused.reason, /^seven-day-opus usage at 60%/);
        ok('the usage cutoff stops everything once, hands queued messages back, and Resume waits for it');
    }

    {
        const h = harness('briefs');
        orchestration.enable('O', null);
        h.store.addWorker('O', { id: 'W' });
        assert.match(orchestration.roleOf('O').brief, /You are an orchestrator/);
        assert.match(orchestration.roleOf('W').brief, /You are a worker/);
        assert.strictEqual(orchestration.roleOf('nobody'), null);
        ok('each role gets its own brief, and a session with none gets nothing');
    }

    {
        // 3:15, five-hour at 92% against 90, resetting shortly: stop everything,
        // wake at the reset, and tell the orchestrator who was cut off.
        const h = harness('wake');
        orchestration.enable('O', { usageStop: { window: 'all', limits: { five_hour: 90, seven_day: 95 },
            autoResume: true } });
        const orch = h.pool.ensure('O');
        orch.state = 'busy';
        h.store.addWorker('O', { id: 'W', title: 'tests' });
        const w = h.pool.ensure('W');
        w.state = 'busy';
        const reset = Date.now() + 800;
        h.setWindows([{ type: 'five_hour', usedPercent: 92, resetsAt: reset },
            { type: 'seven_day', usedPercent: 40, resetsAt: Date.now() + 86_400_000 }]);
        orchestration.checkUsage();
        const p = h.store.get('O').paused;
        assert.ok(p, 'paused');
        assert.strictEqual(p.resumeAt, reset, 'wakes when the five-hour window resets');
        assert.deepStrictEqual(p.interrupted.sort(), ['O', 'W'], 'and remembers who it stopped');
        await sleep(1200);
        assert.strictEqual(h.store.get('O').paused, null, 'the timer lifted the pause');
        const note = h.store.unread('O').find(i => i.kind === 'note');
        assert.ok(note && /window has reset/.test(note.text) && /"tests"/.test(note.text)
            && /own turn was stopped/.test(note.text), 'and the orchestrator is told what to pick up');
        ok('past the cutoff with auto-resume: stop everything, wake at the reset, say who was cut off');
    }

    {
        // Two windows over: it waits for the later reset, not the first.
        const h = harness('wake-two');
        orchestration.enable('O', { usageStop: { window: 'all', limits: { five_hour: 90, seven_day: 95 },
            autoResume: true } });
        h.pool.ensure('O');
        const fiveReset = Date.now() + 60_000;
        const weekReset = Date.now() + 3_600_000;
        h.setWindows([{ type: 'five_hour', usedPercent: 92, resetsAt: fiveReset },
            { type: 'seven_day', usedPercent: 97, resetsAt: weekReset }]);
        orchestration.checkUsage();
        assert.strictEqual(h.store.get('O').paused.resumeAt, weekReset);

        // No reset time for a tripped window: wait for Resume.
        const h2 = harness('wake-unknown');
        orchestration.enable('O2', { usageStop: { autoResume: true, percent: 50 } });
        h2.pool.ensure('O2');
        h2.setWindows([{ type: 'five_hour', usedPercent: 60 }]);
        orchestration.checkUsage();
        assert.strictEqual(h2.store.get('O2').paused.resumeAt, null);

        // Auto-resume off: no wake time; turning it on while paused starts one.
        const h3 = harness('wake-off');
        orchestration.enable('O3', { usageStop: { percent: 50 } });
        h3.pool.ensure('O3');
        const r3 = Date.now() + 120_000;
        h3.setWindows([{ type: 'five_hour', usedPercent: 60, resetsAt: r3 }]);
        orchestration.checkUsage();
        assert.strictEqual(h3.store.get('O3').paused.resumeAt, null, 'off: waits for Resume');
        h3.store.setSettings('O3', { usageStop: { autoResume: true } });
        orchestration.rearmPause('O3');
        assert.strictEqual(h3.store.get('O3').paused.resumeAt, r3, 'turned on while paused: the clock starts');
        h3.store.setSettings('O3', { usageStop: { autoResume: false } });
        orchestration.rearmPause('O3');
        assert.strictEqual(h3.store.get('O3').paused.resumeAt, null, 'and off again stops it');
        ok('a pause waits for the last reset, or for Resume when there is none to wait for');
    }

    {
        // set_auto_resume's half of the wire: the real PUT handler, stamping who
        // set it. The agent's change is noted for the user, read, so the
        // orchestrator is not nudged about its own act; the user's toggle
        // replaces the stamp; a client cannot forge one.
        const { Readable } = require('stream');
        const orchRoute = require('../bridge/routes/orchestrators');
        const put = async (id, body) => {
            const req = Readable.from([Buffer.from(JSON.stringify(body))]);
            req.method = 'PUT';
            let status = 0;
            let out = '';
            const res = { writeHead: (s) => { status = s; }, end: (b) => { out = String(b); } };
            await orchRoute.handle(req, res, null, `/api/sessions/${id}/orchestrator`,
                ['api', 'sessions', id, 'orchestrator'], { remote: false });
            return { status, body: JSON.parse(out) };
        };
        const h = harness('auto-resume-by');
        orchRoute.init({ orchestrators: h.store, index: h.deps.index, drafts: null,
            modeRefusal: () => null, normalizeMode: (m) => m || 'auto' });
        orchestration.enable('O', { usageStop: { percent: 50 } });
        h.pool.ensure('O');
        assert.strictEqual(h.store.get('O').settings.usageStop.autoResumeBy, null, 'the default carries no stamp');
        const r = Date.now() + 120_000;
        h.setWindows([{ type: 'five_hour', usedPercent: 60, resetsAt: r }]);
        orchestration.checkUsage();
        assert.strictEqual(h.store.get('O').paused.resumeAt, null);

        const before = Date.now();
        let res = await put('O', { settings: { usageStop: { autoResume: true } }, by: 'agent',
            reason: `  user away${' x'.repeat(200)}` });
        assert.strictEqual(res.status, 200);
        let u = res.body.settings.usageStop;
        assert.strictEqual(u.autoResume, true);
        assert.strictEqual(u.autoResumeBy.by, 'agent');
        assert.ok(u.autoResumeBy.at >= before);
        assert.ok(u.autoResumeBy.reason.startsWith('user away') && u.autoResumeBy.reason.length <= 200,
            'the reason is trimmed and capped');
        assert.strictEqual(res.body.paused.resumeAt, r, 'turned on while paused: the clock starts, live');
        const note = h.store.get('O').inbox.find(i => i.kind === 'note' && /Auto-resume turned on/.test(i.text));
        assert.ok(note && /by the orchestrator: user away/.test(note.text), 'the user is told');
        assert.strictEqual(note.status, 'read', 'and the orchestrator is not nudged about it');

        h.store.flush();
        const reloaded = new Orchestrators({ file: fileOf('auto-resume-by') });
        reloaded.load();
        assert.deepStrictEqual(reloaded.get('O').settings.usageStop.autoResumeBy, u.autoResumeBy,
            'the stamp survives a reload');

        res = await put('O', { settings: { usageStop: { autoResume: false,
            autoResumeBy: { by: 'agent', at: 1, reason: 'forged' } } } });
        u = res.body.settings.usageStop;
        assert.strictEqual(u.autoResume, false);
        assert.strictEqual(u.autoResumeBy.by, 'user', 'the popover is the user, and its toggle wins');
        assert.strictEqual(u.autoResumeBy.reason, null, 'a stamp the client sent is ignored');
        assert.strictEqual(res.body.paused.resumeAt, null, 'turned off: the clock stops');
        assert.strictEqual(h.store.get('O').inbox.filter(i => /Auto-resume/.test(i.text)).length, 1,
            'the user\'s own toggle files nothing');

        res = await put('O', { settings: { usageStop: { percent: 55, autoResumeBy: null } }, by: 'agent' });
        assert.strictEqual(res.body.settings.usageStop.autoResumeBy.by, 'user',
            'a save that leaves auto-resume alone leaves its stamp alone');
        ok('set_auto_resume\'s PUT stamps who set it, notes the agent\'s change, and the user\'s toggle wins');
    }

    {
        // Raising the cap in the popover used to leave the queue waiting for some
        // worker to end a turn: the settings PUT never drained it. The real
        // handler, so the phone's save and set_auto_resume are covered too.
        const { Readable } = require('stream');
        const orchRoute = require('../bridge/routes/orchestrators');
        const put = async (id, body) => {
            const req = Readable.from([Buffer.from(JSON.stringify(body))]);
            req.method = 'PUT';
            let out = '';
            const res = { writeHead: () => {}, end: (b) => { out = String(b); } };
            await orchRoute.handle(req, res, null, `/api/sessions/${id}/orchestrator`,
                ['api', 'sessions', id, 'orchestrator'], { remote: false });
            return JSON.parse(out);
        };
        const h = harness('raise-cap');
        orchRoute.init({ orchestrators: h.store, index: h.deps.index, drafts: null,
            modeRefusal: () => null, normalizeMode: (m) => m || 'auto' });
        orchestration.enable('O', { maxRunning: 1, worktree: false,
            usageStop: { enabled: true, percent: 80, window: 'five_hour' } });
        h.pool.ensure('O');
        await orchestration.spawn('O', { prompt: 'a', title: 'A', worktree: false });
        for (const t of ['B', 'C', 'D']) await orchestration.spawn('O', { prompt: t, title: t, worktree: false });
        assert.strictEqual(h.created.length, 1);

        await put('O', { settings: { maxRunning: 2 } });
        await sleep(20);
        assert.strictEqual(h.created.length, 2, 'a raised cap starts the next queued spawn now');
        assert.strictEqual(h.created[1].prompt, 'B');

        // Over the cutoff: the same save pauses it and the drain starts nothing.
        h.setWindows([{ type: 'five_hour', usedPercent: 85 }]);
        await put('O', { settings: { maxRunning: 4 } });
        await sleep(20);
        assert.ok(h.store.get('O').paused, 'the save over the line pauses it');
        assert.strictEqual(h.created.length, 2, 'and a paused orchestrator starts nothing from the queue');
        await put('O', { settings: { maxRunning: 5 } });
        await sleep(20);
        assert.strictEqual(h.created.length, 2, 'a later save while paused does not either');

        // Lifting the pause drains it.
        h.setWindows([{ type: 'five_hour', usedPercent: 10 }]);
        orchestration.resume('O');
        await sleep(20);
        assert.strictEqual(h.created.length, 4, 'Resume starts what the new cap has room for');
        assert.strictEqual(h.store.get('O').pendingSpawns.length, 0);

        // A cutoff relaxed under the reading, not paused: the save drains.
        // The pause stopped A and B; C and D are busy.
        h.store.setSettings('O', { maxRunning: 2 });
        await orchestration.spawn('O', { prompt: 'E', title: 'E', worktree: false });
        assert.strictEqual(h.created.length, 4, 'E waits behind the cap');
        await put('O', { settings: { maxRunning: 3, usageStop: { percent: 95 } } });
        await sleep(20);
        assert.strictEqual(h.created.length, 5);
        ok('a settings save drains the queue as far as the cap allows, and never while paused');
    }

    {
        // A drained spawn is off the queue and not yet a worker while its
        // worktree is made — list_workers saw "3 open workers" and no queue for
        // a worker that had just started. It shows as `starting` in that window,
        // then as a worker that counts as running and whose reports reach its
        // orchestrator.
        const h = harness('drain-listed');
        const repo = path.join(home, 'repo-drain');
        fs.mkdirSync(repo);
        execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main']);
        fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
        execFileSync('git', ['-C', repo, 'add', '.']);
        execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'first']);
        orchestration.enable('O', { maxRunning: 1, worktree: true });
        h.pool.ensure('O').state = 'idle';
        const a = await orchestration.spawn('O', { prompt: 'a', title: 'A', worktree: false });
        const q = await orchestration.spawn('O', { prompt: 'titlebar', title: 'Custom titlebar', cwd: repo });
        assert.strictEqual(q.queued, true);

        h.store.setSettings('O', { maxRunning: 2 });
        orchestration.drainSpawns('O');
        let p = orchestration.payload('O');
        assert.strictEqual(h.store.get('O').pendingSpawns.length, 0, 'off the queue');
        assert.strictEqual(p.workers.length, 1, 'not a worker yet: its worktree is being made');
        assert.deepStrictEqual(p.pendingSpawns.map(s => [s.title, s.starting]), [['Custom titlebar', true]],
            'but listed as starting, not lost');

        for (let i = 0; i < 100 && h.created.length < 2; i++) await sleep(30);
        assert.strictEqual(h.created.length, 2);
        const id = h.created[1].sessionId;
        p = orchestration.payload('O');
        assert.deepStrictEqual(p.pendingSpawns, [], 'starting is gone once the worker is filed');
        const row = p.workers.find(w => w.id === id);
        assert.ok(row && !row.closedAt && h.store.worker('O', id).title === 'Custom titlebar', 'listed as an open worker');
        assert.strictEqual(h.store.roleOf(id), 'worker');
        assert.strictEqual(h.store.orchestratorOf(id).id, 'O', 'filed under the orchestrator that queued it');
        // list() leaves out anything under /tmp, so ask the cap instead: with both
        // busy, a third spawn at maxRunning 2 waits.
        assert.strictEqual(row.state, 'busy');
        assert.strictEqual((await orchestration.spawn('O', { prompt: 'x', worktree: false })).queued, true,
            'counted in running');

        orchestration.report(id, 'update', 'halfway');
        assert.ok(h.store.get('O').inbox.some(i => i.workerId === id && i.text === 'halfway'),
            'its reports reach the orchestrator');
        h.runners.get(id).state = 'idle';
        orchestration.onTurnComplete({ sessionId: id });
        assert.ok(h.store.get('O').inbox.some(i => i.workerId === id && i.kind === 'turn'),
            'and so does its turn end');
        assert.ok(a.sessionId);
        ok('a worker started by a drain is listed as starting, then as a running worker with its reports routed');
    }

    {
        // The reset came but another window is still over: pause again for that.
        const h = harness('wake-again');
        orchestration.enable('O', { usageStop: { window: 'all', limits: { five_hour: 90, seven_day: 95 },
            autoResume: true } });
        h.pool.ensure('O');
        const soon = Date.now() + 300;
        h.setWindows([{ type: 'five_hour', usedPercent: 92, resetsAt: soon }]);
        orchestration.checkUsage();
        const later = Date.now() + 600_000;
        h.setWindows([{ type: 'five_hour', usedPercent: 92, resetsAt: soon },
            { type: 'seven_day', usedPercent: 99, resetsAt: later }]);
        await sleep(600);
        const p = h.store.get('O').paused;
        assert.ok(p, 'still paused');
        assert.strictEqual(p.resumeAt, later, 'now waiting for the weekly reset');
        assert.match(p.reason, /seven-day usage at 99%/);
        ok('waking into another window still over pauses again until that one resets');

        orchestration.forget('W');
        assert.strictEqual(h.store.roleOf('W'), null, 'a deleted worker leaves the list');
        assert.strictEqual(h.store.get('O').workers.length, 0);
        orchestration.forget('O');
        assert.strictEqual(h.store.get('O'), null, 'a deleted orchestrator stops being one');
        ok('deleting a session takes its part in an orchestration with it');
    }

    {
        const h = harness('orphans');
        orchestration.enable('O', null);
        h.store.addWorker('O', { id: 'W1' });
        h.store.addWorker('O', { id: 'W2' });
        const w1 = h.pool.ensure('W1');
        const w2 = h.pool.ensure('W2');
        w1.pendingPermission = { id: 'a' };
        w2.pendingPermission = { id: 'b' };
        w2.viewer = true;
        orchestration.disable('O');
        assert.match(w1.denied, /orchestrator went away/, 'nobody left to answer: denied');
        assert.match(w2.denied, /orchestrator went away/,
            'an open window elsewhere is not somebody answering this worker');
        ok('turning an orchestrator off denies its workers\' held asks');
    }

    {
        // The race the cap used to lose: a worker has no runner until its
        // worktree exists, so parallel spawns and a drain all saw free slots.
        const h = harness('race');
        const repo = path.join(home, 'repo');
        fs.mkdirSync(repo);
        execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main']);
        fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
        execFileSync('git', ['-C', repo, 'add', '.']);
        execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'first']);
        orchestration.enable('O', { maxRunning: 2, worktree: true });
        const out = await Promise.all([1, 2, 3, 4].map(n =>
            orchestration.spawn('O', { prompt: `job ${n}`, title: `job ${n}`, cwd: repo })));
        assert.strictEqual(out.filter(o => !o.queued).length, 2, 'two start');
        assert.strictEqual(out.filter(o => o.queued).length, 2, 'two wait');
        assert.strictEqual(h.created.length, 2);

        h.store.setSettings('O', { maxRunning: 1 });
        for (const c of h.created) h.runners.get(c.sessionId).state = 'idle';
        orchestration.onTurnComplete({ sessionId: h.created[0].sessionId });
        await sleep(1500);
        assert.strictEqual(h.created.length, 3, 'a drain with one free slot starts exactly one');
        ok('the cap holds across parallel spawns and a drain, while worktrees are being made');
    }

    {
        // The first start fails (no repository to make a worktree in) after the
        // second was queued behind its reservation. Nothing else would ever drain
        // that queue: no worker is running to end a turn.
        const h = harness('failed-start');
        orchestration.enable('O', { maxRunning: 1 });
        const [first, second] = await Promise.allSettled([
            orchestration.spawn('O', { prompt: 'doomed', cwd: home, worktree: true }),
            orchestration.spawn('O', { prompt: 'next', worktree: false }),
        ]);
        assert.strictEqual(first.status, 'rejected');
        assert.strictEqual(second.value.queued, true);
        await sleep(50);
        assert.strictEqual(h.created.length, 1, 'the queued one starts once the failed one lets go');
        assert.strictEqual(h.created[0].prompt, 'next');
        ok('a start that fails gives its slot to the next queued worker');
    }

    {
        // The workers view reads a worker's state off the `orchestrator` event,
        // so a worker changing state has to send one — and a status tick that
        // changed nothing it shows must not, or every busy worker rebroadcasts
        // the whole payload on each of its ticks.
        const h = harness('worker-status');
        const events = require('../bridge/events');
        const seen = [];
        events.clients.set('probe', { res: { write: (chunk) => {
            const m = /^event: (\S+)\ndata: (.*)\n\n$/s.exec(chunk);
            if (m && m[1] === 'orchestrator') seen.push(JSON.parse(m[2]));
        } } });
        orchestration.enable('O2', null);
        h.store.addWorker('O2', { id: 'W2', title: 'worker' });
        const w = h.pool.ensure('W2');
        await sleep(400);
        seen.length = 0;

        w.state = 'busy';
        orchestration.onStatus(w.status());
        await sleep(400);
        assert.strictEqual(seen.length, 1, 'a worker going busy broadcasts its orchestrator');
        assert.strictEqual(seen[0].workers[0].state, 'busy');

        orchestration.onStatus(w.status());
        await sleep(400);
        assert.strictEqual(seen.length, 1, 'the same state again broadcasts nothing');

        w.pendingPermission = { id: 'r1', kind: 'tool' };
        orchestration.onStatus(w.status());
        await sleep(400);
        assert.strictEqual(seen.length, 2, 'starting to wait on an ask is a change');
        assert.strictEqual(seen[1].workers[0].pending, 'tool');
        events.clients.delete('probe');
        ok('a worker\'s state change reaches its orchestrator\'s payload, once per change');
    }

    {
        // `workers[].pr`: the newest PR the transcript linked, with no status
        // the store has not got — never a call out to GitHub.
        const h = harness('worker-pr');
        orchestration.enable('O3', null);
        h.store.addWorker('O3', { id: 'W3', title: 'worker' });
        h.store.addWorker('O3', { id: 'W4', title: 'no pr' });
        const summary = (id) => ({ sessionId: id, cwd: home, title: id,
            prs: id === 'W3' ? [{ number: 7, url: 'https://github.com/o/r/pull/7', repo: 'o/r' },
                { number: 9, url: 'https://github.com/o/r/pull/9', repo: 'o/r' }] : [] });
        orchestration.init({ ...h.deps, index: { ...h.deps.index, summary } });
        const p = orchestration.payload('O3');
        const pr = p.workers.find(x => x.id === 'W3').pr;
        assert.strictEqual(pr.number, 9, 'the newest one');
        assert.strictEqual(pr.url, 'https://github.com/o/r/pull/9');
        assert.strictEqual(pr.status, 'unknown');
        assert.strictEqual(p.workers.find(x => x.id === 'W4').pr, null);
        ok('a worker row carries its newest PR, from memory');
    }

    {
        // Answering a decision is recorded and broadcast; an unknown one is a 404
        // with a sentence, not a silent success the page would draw as answered.
        const h = harness('decisions');
        const events = require('../bridge/events');
        orchestration.enable('OD', null);
        orchestration.setSummary('OD', 'brief', { decisions: ['Ship it?'] });
        const seen = [];
        events.clients.set('probe-d', { res: { write: (chunk) => {
            const m = /^event: (\S+)\ndata: (.*)\n\n$/s.exec(chunk);
            if (m && m[1] === 'orchestrator') seen.push(JSON.parse(m[2]));
        } } });
        await sleep(400);
        seen.length = 0;
        const id = h.store.get('OD').summary.decisions[0].id;
        const d = orchestration.answerDecision('OD', id, 'Yes');
        assert.strictEqual(d.answer, 'Yes');
        await sleep(400);
        assert.strictEqual(seen.length, 1);
        assert.strictEqual(seen[0].summary.decisions[0].answer, 'Yes');
        assert.throws(() => orchestration.answerDecision('OD', 'gone', 'x'), (e) => e.status === 404);
        assert.throws(() => orchestration.answerDecision('OD', id, '  '), (e) => e.status === 400);
        events.clients.delete('probe-d');
        ok('answering a decision records it and tells every window');
    }

    {
        // A decision newly put to you is handed to the push hook once: not again
        // when the brief is rewritten with it still standing, and not once it is
        // answered. bridge/push.js de-duplicates as well, but a rewrite on every
        // report would otherwise be a push on every report.
        const h = harness('decision-push');
        const told = [];
        orchestration.init({ ...h.deps, onNewDecisions: (orchId, ds) => told.push([orchId, ds.map(d => d.text)]) });
        orchestration.enable('OP', null);
        orchestration.setSummary('OP', 'brief', { decisions: ['Ship it?'] });
        orchestration.setSummary('OP', 'brief again', { decisions: ['Ship it?'] });
        orchestration.setSummary('OP', 'brief, no decisions field');
        orchestration.setSummary('OP', 'and another', { decisions: ['Ship it?', 'Rename the flag?'] });
        assert.deepStrictEqual(told, [['OP', ['Ship it?']], ['OP', ['Rename the flag?']]]);
        orchestration.init(h.deps);   // and back to no hook for the cases after
        ok('a new decision reaches the push hook once, a standing one never again');
    }

    {
        // A PR pass re-broadcasts an orchestrator only when one of its workers'
        // PRs reads differently — the first look just learns what is there.
        const h = harness('pr-moves');
        const events = require('../bridge/events');
        orchestration.enable('OP', null);
        h.store.addWorker('OP', { id: 'WP', title: 'worker' });
        let prs = [];
        const summary = (id) => ({ sessionId: id, cwd: home, title: id, prs: id === 'WP' ? prs : [] });
        orchestration.init({ ...h.deps, index: { ...h.deps.index, summary } });
        const seen = [];
        events.clients.set('probe-p', { res: { write: (chunk) => {
            const m = /^event: (\S+)\ndata: (.*)\n\n$/s.exec(chunk);
            if (m && m[1] === 'orchestrator' && m[2].includes('"OP"')) seen.push(JSON.parse(m[2]));
        } } });
        await sleep(400);
        seen.length = 0;
        orchestration.onPrsChanged();
        await sleep(400);
        assert.strictEqual(seen.length, 0, 'the first look only primes');
        orchestration.onPrsChanged();
        await sleep(400);
        assert.strictEqual(seen.length, 0, 'nothing moved, nothing sent');
        prs = [{ number: 41, url: 'https://github.com/o/r/pull/41', repo: 'o/r' }];
        orchestration.onPrsChanged();
        await sleep(400);
        assert.strictEqual(seen.length, 1, 'a new PR on a worker is a change');
        assert.strictEqual(seen[0].workers[0].pr.number, 41);
        events.clients.delete('probe-p');
        ok('a PR moving re-broadcasts its orchestrator, once');
    }

    {
        // A task through its whole life, against the fake pool.
        const h = harness('task-flow');
        const made = [];
        // Drafts#create's restore, as far as this needs it: the old id, else a new one.
        const fakeDrafts = { create: (d, restore) => {
            const row = { id: (restore && restore.id) || `D${made.length + 1}`, ...d };
            made.push(row);
            return row;
        } };
        let changed = 0;
        orchestration.init({ ...h.deps, drafts: fakeDrafts, draftsChanged: () => { changed++; } });
        orchestration.enable('O', null);
        const orch = h.pool.ensure('O');

        const origin = { from: 'draft', draftId: 'D0', draftCreatedAt: 5, title: 'Tidy the rail' };
        const filed = orchestration.fileTask('O', { prompt: 'Tidy the rail', cwd: home, model: 'haiku',
            effort: 'low', permissionMode: 'plan', test: true, origin });
        assert.strictEqual(filed.paused, false);
        await sleep(2200);
        assert.strictEqual(orch.sent.length, 1, 'a task wakes an idle orchestrator');
        assert.match(orch.sent[0], /1 task from the user/);
        const p = orchestration.payload('O');
        assert.strictEqual(p.openTasks.length, 1);
        assert.strictEqual(p.openTasks[0].prompt, undefined, 'the payload row leaves the long prompt out');
        assert.strictEqual(p.openTasks[0].model, 'haiku');

        // The orchestrator starts it, passing settings of its own; the user's win.
        h.store.pull('O', 5);
        const out = await orchestration.spawn('O', { task: filed.item.id, model: 'opus', permissionMode: 'auto',
            worktree: false });
        assert.strictEqual(out.queued, false);
        const c = h.created.find(x => x.sessionId === out.sessionId);
        assert.strictEqual(c.model, 'haiku');
        assert.strictEqual(c.effort, 'low');
        assert.strictEqual(c.permissionMode, 'plan');
        assert.strictEqual(c.prompt, 'Tidy the rail');
        assert.strictEqual(h.flagRows.get(out.sessionId).test, true, 'a test draft makes a test worker');
        assert.deepStrictEqual(h.store.worker('O', out.sessionId).origin, origin);
        assert.deepStrictEqual(orchestration.payload('O').workers[0].origin, origin);
        assert.match(orchestration.roleOf(out.sessionId).brief, /began as the user's draft "Tidy the rail"/);
        assert.strictEqual(h.store.item('O', filed.item.id).outcome, 'spawned');
        assert.strictEqual(orchestration.payload('O').openTasks.length, 0);
        await assert.rejects(orchestration.spawn('O', { task: filed.item.id, worktree: false }),
            (e) => e.status === 409, 'a task starts once');
        await assert.rejects(orchestration.spawn('O', { task: 'nope', worktree: false }),
            (e) => e.status === 404);

        // Take back: unread, quietly; read, with a note for the orchestrator.
        const quiet = orchestration.fileTask('O', { prompt: 'Second thoughts', cwd: home, title: 'Second',
            origin: { from: 'draft', draftId: 'D-orig', draftCreatedAt: 1234, title: 'Second' } });
        const back = orchestration.withdrawTask('O', quiet.item.id);
        assert.strictEqual(back.draft.prompt, 'Second thoughts');
        assert.strictEqual(back.draft.title, 'Second');
        assert.strictEqual(back.draft.id, 'D-orig', 'taken back, it is the draft it was handed over as');
        const fromDialog = orchestration.fileTask('O', { prompt: 'Never a draft', cwd: home,
            origin: { from: 'dialog', draftId: null, title: 'Never a draft' } });
        assert.match(orchestration.withdrawTask('O', fromDialog.item.id).draft.id, /^D\d+$/,
            'one from the dialog was never a draft, and gets a new id');
        assert.strictEqual(h.store.item('O', quiet.item.id).outcome, 'withdrawn');
        assert.ok(!h.store.unread('O').some(i => i.kind === 'note'), 'nothing to tell about an unread task');
        const read = orchestration.fileTask('O', { prompt: 'Seen it', cwd: home });
        h.store.pull('O', 5);
        orchestration.withdrawTask('O', read.item.id);
        assert.ok(h.store.unread('O').some(i => i.kind === 'note' && /took back/.test(i.text)),
            'an orchestrator that read it is told');
        await assert.rejects(orchestration.spawn('O', { task: read.item.id, worktree: false }),
            /took that task back/);
        assert.throws(() => orchestration.withdrawTask('O', filed.item.id), (e) => e.status === 409,
            'a started task cannot be taken back');

        // Paused: the task is filed and waits; no nudge.
        orch.sent.length = 0;
        h.store.setPaused('O', { reason: 'test' });
        const held = orchestration.fileTask('O', { prompt: 'While paused', cwd: home });
        assert.strictEqual(held.paused, true);
        await sleep(2200);
        assert.strictEqual(orch.sent.length, 0, 'a paused orchestrator is not woken');
        h.store.setPaused('O', null);

        // Over the cutoff: paused before the task could wake it.
        h.store.setSettings('O', { usageStop: { enabled: true, percent: 50, window: 'five_hour' } });
        h.setWindows([{ type: 'five_hour', usedPercent: 80 }]);
        const tripped = orchestration.fileTask('O', { prompt: 'Over the line', cwd: home });
        assert.strictEqual(tripped.paused, true, 'the cutoff is checked before filing');
        h.setWindows([]);
        h.store.setPaused('O', null);

        // Going away: what it never started goes back to Drafts.
        orchestration.fileTask('O', { prompt: 'Left behind', cwd: home,
            origin: { from: 'draft', draftId: 'D-left', title: 'Left behind' } });
        const before = made.length;
        changed = 0;
        orchestration.disable('O');
        assert.strictEqual(made.length - before, 3, 'every open task became a draft again');
        assert.ok(made.slice(before).some(d => d.prompt === 'While paused'));
        assert.ok(made.slice(before).some(d => d.id === 'D-left'), 'a draft goes back under its own id');
        assert.ok(changed > 0, 'and the windows were told');
        ok('a task wakes the orchestrator, starts once with the user\'s settings, and is never lost');
    }

    // --- moving one out of a worktree it cannot leave -----------------------
    //
    // The ZeldaGX orchestrator: a `cd` into a worker's worktree that the bridge
    // took as where it lives, after which every line it wrote was recorded there,
    // so the transcript always voted for the worktree and nothing it could do
    // would get it out. The fix is the bridge's own answer, kept in the store.
    {
        const proj = path.join(home, 'zelda');
        fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
        fs.writeFileSync(path.join(proj, '.git', 'HEAD'), 'ref: refs/heads/main\n');
        const wt = path.join(proj, '.claude', 'worktrees', 'camera-spike');
        const gitDir = path.join(proj, '.git', 'worktrees', 'camera-spike');
        fs.mkdirSync(wt, { recursive: true });
        fs.mkdirSync(gitDir, { recursive: true });
        fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${gitDir}\n`);
        fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/camera-spike\n');

        const { scanMeta } = require('../bridge/transcript');
        const { SessionIndex } = require('../bridge/sessions');
        const at = (s) => new Date(Date.UTC(2026, 9, 20, 12, 0, s)).toISOString();
        const line = (type, cwd, s, extra = {}) => ({ type, cwd, timestamp: at(s), sessionId: 'Z',
            message: { role: type, content: type === 'user' ? 'go' : [{ type: 'text', text: 'ok' }] }, ...extra });
        const stuck = [
            line('user', proj, 0), line('assistant', proj, 1),
            line('user', wt, 2), line('assistant', wt, 3), line('user', wt, 4), line('assistant', wt, 5),
        ];
        const scan = (lines) => {
            const f = path.join(home, `z-${Math.random()}.jsonl`);
            fs.writeFileSync(f, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
            // The id comes from the file's name, as it does on disk.
            return { ...scanMeta(f), sessionId: 'Z' };
        };
        const meta = scan(stuck);
        assert.strictEqual(meta.cwd, wt, 'the transcript alone says the worktree, and keeps saying it');
        assert.strictEqual(meta.worktreeStateTs, null);

        const store = new Orchestrators({ file: fileOf('move-store') });
        const summary = (m) => SessionIndex.prototype._summary.call({
            flags: null, registry: null, later: null, schedules: null, standing: null, orchestrators: store,
        }, { meta: m, size: 0, mtimeMs: 0 });
        assert.strictEqual(summary(meta).cwd, wt);
        store.enable('Z');
        store.setCwdOverride('Z', { cwd: proj, from: wt, at: Date.parse(at(10)) });
        assert.strictEqual(summary(meta).cwd, proj, 'the override wins over the trail');
        assert.strictEqual(summary(meta).projectCwd, proj);
        // And it is no longer in the worktree: every surface that names one reads
        // `worktree`, and the branch is the main checkout's, not the worktree's.
        assert.strictEqual(meta.worktree && meta.worktree.name, 'camera-spike', 'the transcript still says the worktree');
        assert.strictEqual(summary(meta).worktree, null, 'a moved orchestrator is in no worktree');
        assert.strictEqual(summary(meta).gitBranch, 'main');

        store.flush();
        const again = new Orchestrators({ file: fileOf('move-store') });
        assert.deepStrictEqual(again.get('Z').cwdOverride, { cwd: proj, from: wt, at: Date.parse(at(10)) },
            'kept across a restart');
        assert.strictEqual(new Orchestrators({ file: fileOf('move-store') }).cwdOverride('nobody', meta), null);

        // A real EnterWorktree after the move is the session deciding for itself.
        const entered = scan([...stuck, line('user', proj, 11), line('assistant', proj, 12),
            { type: 'worktree-state', worktreeSession: { worktreeName: 'camera-spike',
                worktreeBranch: 'camera-spike', worktreePath: wt, originalCwd: proj } },
            line('assistant', wt, 13)]);
        assert.strictEqual(entered.worktreeStateTs, at(12), 'the entry borrows the timestamp before it');
        assert.strictEqual(summary(entered).cwd, wt, 'a later EnterWorktree supersedes the move');
        assert.strictEqual(summary(entered).worktree.name, 'camera-spike', 'and the worktree is back');
        assert.strictEqual(store.cwdOverride('Z', entered), null);
        // One from before the move does not.
        const earlier = scan([line('user', proj, 0), line('assistant', proj, 1),
            { type: 'worktree-state', worktreeSession: { worktreeName: 'camera-spike',
                worktreeBranch: 'camera-spike', worktreePath: wt, originalCwd: proj } },
            line('assistant', wt, 3)]);
        assert.strictEqual(earlier.cwd, wt);
        assert.strictEqual(summary(earlier).cwd, proj, 'an EnterWorktree older than the move does not undo it');
        store.disable('Z');
        assert.strictEqual(summary(meta).cwd, wt, 'and it goes with the orchestrator role');
        ok('a move to the main checkout is kept by the bridge, honoured by the summary, and yields to a later EnterWorktree');

        // The action, against the fake pool.
        const h = harness('move');
        const relocated = [];
        h.pool.relocate = (id, cwd) => {
            const r = h.runners.get(id);
            if (!r) return false;
            relocated.push({ id, cwd, queue: r.queue.map(q => q.text) });
            const fresh = new FakeRunner(id);
            fresh.cwd = cwd;
            fresh.queue = r.queue;
            h.runners.set(id, fresh);
            return true;
        };
        let sumCwd = wt;
        const index = { ...h.deps.index,
            summary: (id) => (id === 'GONE' ? null : { sessionId: id, title: id, permissionMode: 'auto',
                cwd: h.store.cwdOverride(id, {}) ? h.store.cwdOverride(id, {}).cwd : sumCwd, projectCwd: proj }),
        };
        orchestration.init({ ...h.deps, index, sessionCwd: (s) => s.cwd });
        const status = (fn) => { try { fn(); } catch (e) { return [e.status, e.message, e.extra]; } return 'ok'; };
        // Each one has a transcript where `claude --resume` looks, or it is refused.
        fs.mkdirSync(path.join(home, 'projects', '-zelda'), { recursive: true });
        for (const id of ['M', 'N', 'H']) fs.writeFileSync(path.join(home, 'projects', '-zelda', `${id}.jsonl`), '');

        assert.strictEqual(status(() => orchestration.moveToCheckout('PLAIN'))[0], 404, 'not an orchestrator');
        orchestration.enable('M', null);
        assert.deepStrictEqual(orchestration.payload('M').location,
            { cwd: wt, projectCwd: proj, inWorktree: true, override: null, pending: null });

        const r = new FakeRunner('M');
        r.cwd = wt;
        r.background = new Map();
        h.runners.set('M', r);
        // Mid-turn it is queued for the end of the turn rather than refused —
        // see test/move-session.test.js for the turn actually ending.
        r.state = 'busy';
        assert.strictEqual(orchestration.moveToCheckout('M').queued.cwd, proj, 'queued mid-turn');
        assert.strictEqual(h.store.get('M').cwdOverride, null, 'not moved yet');
        r.state = 'starting';
        assert.strictEqual(orchestration.payload('M').location.pending.cwd, proj);
        assert.strictEqual(orchestration.cancelMove('M').cancelled.cwd, proj);
        assert.deepStrictEqual(h.pool.released, ['M'], 'a cancel lets the held queue go');
        r.state = 'idle';
        r.background.set('t1', {});
        r.hasBackground = true;
        const bg = status(() => orchestration.moveToCheckout('M'));
        assert.strictEqual(bg[0], 409);
        assert.deepStrictEqual(bg[2], { background: 1 }, 'says how many background tasks it would stop');
        assert.strictEqual(h.store.get('M').cwdOverride, null, 'a refusal changes nothing');
        assert.strictEqual(relocated.length, 0);

        r.queue.push({ id: 'q1', text: 'waiting' });
        const out = orchestration.moveToCheckout('M', { force: true });
        assert.deepStrictEqual(out.moved, { from: wt, to: proj, restarted: true });
        assert.deepStrictEqual(relocated, [{ id: 'M', cwd: proj, queue: ['waiting'] }],
            'the process is replaced in the main checkout, with what was waiting');
        assert.strictEqual(h.store.get('M').cwdOverride.cwd, proj);
        assert.strictEqual(h.store.get('M').cwdOverride.from, wt);
        assert.strictEqual(out.location.cwd, proj);
        assert.strictEqual(out.location.inWorktree, false);
        assert.strictEqual(out.location.override.cwd, proj);
        assert.ok(fs.existsSync(wt), 'the worktree is left alone');

        assert.match(status(() => orchestration.moveToCheckout('M'))[1], /already/, 'already home');
        // No process at all: the override alone is the move, and nothing restarts.
        orchestration.enable('N', null);
        assert.deepStrictEqual(orchestration.moveToCheckout('N').moved, { from: wt, to: proj, restarted: false });
        // Already home with no override: refused before anything is written.
        sumCwd = proj;
        orchestration.enable('H', null);
        assert.strictEqual(status(() => orchestration.moveToCheckout('H'))[0], 409);
        assert.strictEqual(h.store.get('H').cwdOverride, null);
        ok('move-to-checkout refuses non-orchestrators, background work and one already home, and queues mid-turn');
    }

    {
        // GET /api/orchestrators: the one list the picker draws and the Ctrl+K
        // row asks. /tmp is left out as the session list leaves it out — the two
        // disagreeing was a palette row that opened onto "No orchestrators yet".
        const h = harness('list');
        const where = { REAL: '/home/someone/proj', SCRATCH: '/tmp/claude-1000/probe', TMP: '/tmp',
            TMPISH: '/tmpfoo/proj', ARCH: '/home/someone/proj', TEST: '/home/someone/proj' };
        const index = { ...h.deps.index, summary: (id) => ({ sessionId: id, title: id, cwd: where[id],
            projectCwd: where[id], archived: id === 'ARCH', test: id === 'TEST', permissionMode: 'auto' }) };
        orchestration.init({ ...h.deps, index });
        for (const id of Object.keys(where)) orchestration.enable(id, null);
        const ids = orchestration.list({ includeTest: false }).map(r => r.orchestratorId).sort();
        assert.deepStrictEqual(ids, ['REAL', 'TMPISH'],
            '/tmp and below, archived and test are left out; /tmpfoo is not /tmp');
        assert.ok(orchestration.list({ includeTest: true }).some(r => r.orchestratorId === 'TEST'),
            'a dev bridge lists test ones');
        // A worktree session started in /tmp but walked into a checkout is not scratch.
        where.SCRATCH = '/home/someone/proj';
        assert.ok(orchestration.list({ includeTest: false }).some(r => r.orchestratorId === 'SCRATCH'));
        ok('the orchestrator list leaves out /tmp, archived and test ones, as the session list does');
    }

    {
        // The route's validation, against drafts' own draftFields.
        const draftsRoute = require('../bridge/routes/drafts');
        const orchRoute = require('../bridge/routes/orchestrators');
        const stored = { id: 'D9', cwd: home, prompt: 'From the board\nmore', title: null, model: null,
            effort: null, permissionMode: 'bypassPermissions', test: false, createdAt: 1700 };
        const fakeDrafts = { get: (id) => (id === 'D9' ? stored : null) };
        const modeRefusal = (m, who) => (who.remote && m === 'bypassPermissions' ? 'no' : null);
        const deps = { drafts: fakeDrafts, modeRefusal, normalizeMode: (m) => m || 'auto', accounts: { fitPick: () => null } };
        draftsRoute.init(deps);
        orchRoute.init({ ...deps, orchestrators: null, index: null });
        const local = { remote: false };
        const remote = { remote: true };

        const a = orchRoute.taskSource({ draftId: 'D9' }, local);
        assert.strictEqual(a.draftId, 'D9');
        assert.deepStrictEqual(a.task.origin, { from: 'draft', draftId: 'D9', draftCreatedAt: 1700,
            title: 'From the board' }, 'an untitled draft is named by its first line, and its id and age kept');
        assert.strictEqual(a.task.permissionMode, 'bypassPermissions', 'a local caller keeps the mode it chose');
        assert.strictEqual(orchRoute.taskSource({ draftId: 'D9' }, remote).status, 403,
            'a phone cannot hand over a mode it could not start');
        assert.strictEqual(orchRoute.taskSource({ draftId: 'gone' }, local).status, 404);
        assert.strictEqual(orchRoute.taskSource({}, local).status, 400);

        const f = { cwd: home, prompt: 'From the dialog', title: 'Named', model: 'haiku', permissionMode: 'plan' };
        const b = orchRoute.taskSource({ fields: f }, local);
        assert.strictEqual(b.draftId, null);
        assert.strictEqual(b.task.origin.from, 'dialog');
        assert.strictEqual(b.task.title, 'Named');
        const both = orchRoute.taskSource({ draftId: 'D9', fields: f }, local);
        assert.strictEqual(both.task.prompt, 'From the dialog', 'edited fields win over the stored draft');
        assert.strictEqual(both.draftId, 'D9', 'and the draft is still consumed');
        assert.strictEqual(both.task.origin.title, 'Named');

        assert.strictEqual(orchRoute.taskSource({ fields: { ...f, orchestrator: true } }, local).status, 400,
            'a worker cannot be an orchestrator');
        const wt = orchRoute.taskSource({ fields: { ...f, worktree: { name: 'x', base: 'main' } } }, local);
        assert.deepStrictEqual(wt.task.worktree, { name: 'x', base: 'main' }, 'a worktree is carried as a hint');
        assert.strictEqual(orchRoute.taskSource({ fields: { ...f, worktree: { name: 'x' } } }, remote).status, 403,
            'but not from a phone');
        assert.strictEqual(orchRoute.taskSource({ fields: { ...f, worktree: {} } }, local).status, 400);
        assert.strictEqual(orchRoute.taskSource({ fields: { ...f, cwd: '/definitely/not/here' } }, local).status, 400,
            'the directory is checked as saving a draft checks it');
        ok('the task route takes a draft, the dialog\'s fields or both, and refuses what a draft would');
    }
})().then(() => {
    fs.rmSync(home, { recursive: true, force: true });
    console.log(`\n${pass} orchestrator checks passed`);
    process.exit(0);
}).catch((err) => {
    console.error(err && err.stack || err);
    process.exit(1);
});
