'use strict';

// Whether an orchestrator's workers start in Code Mode (bridge/code-mode.js,
// prefs `codeMode.workers`): the resolver's whole matrix, the refusal under
// `agent`, the old-model fallback through a real `orchestration.spawn`, a task
// started by spawn, the wording an orchestrator reads, and the setting's round
// trip through Prefs.
//
//   node test/code-mode-workers.test.js
//
// No bridge. **`HOME` and `XDG_DATA_HOME` are set before any require**: Prefs
// writes the user's settings file at load, and orchestrators.json lives in the
// state directory every bridge on the machine shares.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-cm-workers-')));
process.env.HOME = home;
process.env.XDG_DATA_HOME = path.join(home, 'data');
process.env.TGXCODE_ROOTS = home;
process.env.TGXCODE_PROJECTS_DIR = path.join(home, 'projects');
// Neither of the two writes below may land outside the temp directory.
assert.ok(require('../bridge/config').STATE_DIR.startsWith(home), 'state is under the temp home');

const codeMode = require('../bridge/code-mode');
const { Orchestrators } = require('../bridge/orchestrators');
const orchestration = require('../bridge/orchestration');
const { Prefs, DEFAULTS, USER_ONLY } = require('../bridge/prefs');
const brief = require('../bridge/brief');

const { POLICIES, resolveWorkerCodeMode: resolve, supportsCodeMode, describeCodeMode } = codeMode;

let pass = 0;
const ok = (what) => { pass++; console.log(`  ok  ${what}`); };

// --- the resolver --------------------------------------------------------------

{
    // policy -> what each ask (true, false, nothing) turns into on Claude.
    const want = {
        'default-off': { true: true, false: false, none: false },
        'default-on': { true: true, false: false, none: true },
        'agent': { true: true, false: false, none: 'refused' },
        'always-on': { true: true, false: true, none: true },
        'always-off': { true: false, false: false, none: false },
    };
    assert.deepStrictEqual(Object.keys(want), POLICIES, 'every setting is in the matrix');
    for (const policy of POLICIES) {
        for (const [label, asked] of [['true', true], ['false', false], ['none', undefined]]) {
            // A 5.5 model, so only the setting decides.
            const claude = resolve({ policy, asked, runtime: 'claude', model: 'opus' });
            const exp = want[policy][label];
            const at = `${policy}, asked ${label}, Claude`;
            if (exp === 'refused') {
                assert.strictEqual(claude.on, false, at);
                assert.ok(claude.refusal, `${at}: refused`);
            } else {
                assert.strictEqual(claude.refusal, null, at);
                assert.strictEqual(claude.on, exp, at);
            }
            assert.strictEqual(claude.asked, asked === undefined ? null : asked, `${at}: asked is echoed`);
            // The same ask on Codex: never on, never refused, whatever the setting.
            const codex = resolve({ policy, asked, runtime: 'codex', model: 'gpt-6-luna' });
            assert.strictEqual(codex.on, false, `${policy}, asked ${label}, Codex: never on`);
            assert.strictEqual(codex.refusal, null, `${policy}, asked ${label}, Codex: never refused`);
        }
    }
    ok('5 settings × true/false/nothing × Claude/Codex: the matrix holds');

    assert.strictEqual(resolve({ policy: 'always-on', asked: false, model: 'opus' }).overridden, true);
    assert.strictEqual(resolve({ policy: 'always-off', asked: true, model: 'opus' }).overridden, true);
    assert.strictEqual(resolve({ policy: 'always-on', asked: true, model: 'opus' }).overridden, false,
        'the setting agreeing with the ask is not an override');
    assert.strictEqual(resolve({ policy: 'always-on', model: 'opus' }).overridden, false, 'nothing asked, nothing overridden');
    assert.strictEqual(resolve({ policy: 'default-on', asked: false, model: 'opus' }).overridden, false,
        'a default gives way to the ask; it is not an override');
    // Anything that is not a boolean is "did not say"; an unknown setting is the default.
    assert.strictEqual(resolve({ policy: 'agent', asked: 'yes' }).on, false);
    assert.ok(resolve({ policy: 'agent', asked: 'yes' }).refusal, 'a string is not a choice');
    assert.strictEqual(resolve({ policy: 'sideways', asked: true, model: 'opus' }).setting, 'default-off');
    assert.strictEqual(resolve({ policy: 'sideways', asked: true, model: 'opus' }).on, true);
    ok('overrides are flagged only where the setting beat the ask; odd values fall back');

    const refusal = resolve({ policy: 'agent', runtime: 'claude' }).refusal;
    assert.match(refusal, /codeMode: true or codeMode: false/, 'the refusal tells it what to pass');
    assert.match(refusal, /every Claude worker/);
    ok('the agent refusal says what to choose');
}

// --- which models Code Mode runs on -------------------------------------------

{
    for (const m of ['opus', 'sonnet', 'haiku', 'claude-opus-5-5', 'claude-sonnet-5-5[1m]',
        'claude-haiku-5-5-20260101', 'claude-opus-6', 'claude-opus-5-9']) {
        assert.strictEqual(supportsCodeMode(m), true, m);
    }
    for (const m of ['claude-opus-4-8', 'claude-sonnet-4-5-20250929', 'claude-haiku-4-5', 'claude-opus-5',
        'claude-sonnet-5', 'claude-3-5-sonnet-20241022', 'claude-3-haiku', 'claude-opus-4']) {
        assert.strictEqual(supportsCodeMode(m), false, m);
    }
    for (const m of [null, undefined, '', 'fable', 'claude-fable-5-2', 'gpt-6-luna', 'claude-mythos-5-1']) {
        assert.strictEqual(supportsCodeMode(m), null, `${m}: cannot be told`);
    }
    ok('a model is 5.5 or later, older, or not known');

    // Old model: only a choice the setting made is second-guessed.
    const old = 'claude-opus-4-8';
    let r = resolve({ policy: 'always-on', model: old });
    assert.deepStrictEqual([r.on, r.support, r.refusal], [false, 'older', null], 'always-on starts it as ordinary');
    r = resolve({ policy: 'default-on', model: old });
    assert.deepStrictEqual([r.on, r.support], [false, 'older'], 'default-on too');
    r = resolve({ policy: 'default-on', asked: true, model: old });
    assert.deepStrictEqual([r.on, r.support], [true, null], 'an explicit ask is the orchestrator\'s own');
    r = resolve({ policy: 'default-off', asked: true, model: old });
    assert.strictEqual(r.on, true);
    r = resolve({ policy: 'always-off', model: old });
    assert.deepStrictEqual([r.on, r.support], [false, null], 'off for another reason says nothing of the model');
    r = resolve({ policy: 'always-on', model: null });
    assert.deepStrictEqual([r.on, r.support], [true, 'unknown'], 'the CLI\'s default is on, and said not to be known');
    const line = describeCodeMode(resolve({ policy: 'always-on', model: old }), { model: old });
    assert.match(line, /Code Mode off/);
    assert.match(line, /older than 5\.5/);
    assert.match(line, /always on/);
    assert.match(describeCodeMode(resolve({ policy: 'always-on', model: null }), { model: null }),
        /could not tell whether the worker's model/);
    ok('an old model starts as an ordinary session and says so; an unknown one says it could not tell');
}

// --- what the orchestrator reads ------------------------------------------------

{
    const say = (o) => describeCodeMode(resolve(o), { model: o.model });
    assert.strictEqual(say({ policy: 'default-on', model: 'opus' }), 'Code Mode on (the user\'s setting: default on)');
    assert.strictEqual(say({ policy: 'default-off', model: 'opus' }), 'Code Mode off (the user\'s setting: default off)');
    assert.strictEqual(say({ policy: 'default-off', asked: true, model: 'opus' }),
        'Code Mode on (the user\'s setting: default off; you asked for on)');
    assert.strictEqual(say({ policy: 'default-on', asked: false, model: 'opus' }),
        'Code Mode off (the user\'s setting: default on; you asked for off)');
    assert.strictEqual(say({ policy: 'agent', asked: true, model: 'opus' }),
        'Code Mode on (the user\'s setting: you choose; you chose on)');
    assert.strictEqual(say({ policy: 'always-off', asked: true, model: 'opus' }),
        'NOTE: Code Mode off (the user\'s setting: always off; you asked for on) — the setting overrode your codeMode.');
    assert.match(say({ policy: 'always-on', asked: false, model: 'opus' }), /^NOTE: Code Mode on .*always on; you asked for off/);
    assert.strictEqual(say({ policy: 'always-on', runtime: 'codex' }), null, 'nothing to say about a Codex worker you said nothing of');
    assert.match(say({ policy: 'default-off', asked: true, runtime: 'codex' }), /Codex worker ignores/);
    ok('the result line names the outcome, the setting, and any override');

    for (const p of POLICIES) {
        const text = codeMode.briefLines(p).join('\n');
        assert.match(text, /codeMode/);
        assert.match(text, /5\.5/);
    }
    assert.match(codeMode.briefLines('agent').join('\n'), /Pass codeMode: true or codeMode: false on every Claude/);
    assert.match(codeMode.briefLines('always-off').join('\n'), /always off/);
    assert.ok(!/MUST|refused/.test(codeMode.briefLines('default-on').join('\n')));
    // The tool description is static (a leaf process): generic, and says it may be a must.
    const mcp = fs.readFileSync(path.join(__dirname, '..', 'bridge', 'mcp.js'), 'utf8');
    assert.match(mcp, /MUST pass true or false on every Claude worker/);
    ok('the brief is worded per setting, and the tool description says the setting may decide');
}

// --- through orchestration.spawn ------------------------------------------------

class FakeRunner extends EventEmitter {
    constructor(id) {
        super();
        this.sessionId = id;
        this.runtime = 'claude';
        this.state = 'busy';
        this.queue = [];
        this.pendingPermission = null;
    }
    status() { return { sessionId: this.sessionId, state: this.state, queued: 0, queue: [], pendingPermission: null }; }
}

function harness(name, policyBox) {
    const pool = new EventEmitter();
    pool.runners = new Map();
    pool.created = [];
    pool.get = (id) => pool.runners.get(id) || null;
    pool.recycle = () => true;
    pool.release = () => {};
    pool.create = (o) => {
        pool.runners.set(o.sessionId, new FakeRunner(o.sessionId));
        pool.created.push(o);
        return { sessionId: o.sessionId, status: {} };
    };
    const flagRows = new Map();
    const store = new Orchestrators({ file: path.join(home, `orch-${name}.json`) });
    const known = new Map();
    orchestration.init({
        store, pool,
        index: { summary: (id) => known.get(id) || null, get: () => null, note: () => {} },
        flags: { get: (id) => flagRows.get(id) || { test: false },
            set: (id, v) => flagRows.set(id, { ...(flagRows.get(id) || {}), ...v }) },
        prefs: { forCwd: () => ({ orchestrator: {}, codeMode: { newSessions: false, workers: policyBox.policy } }) },
        usage: { snapshot: () => ({ windows: [] }) },
        codexQuota: { snapshot: () => ({ signedIn: true, windows: [] }) },
        normalizeMode: (m) => m || 'auto',
        sessionCwd: (s) => s.cwd,
        tooManyCreates: () => false,
        resumeGraceMs: 0,
    });
    known.set('O', { sessionId: 'O', cwd: home, projectCwd: home, title: 'O', permissionMode: 'auto' });
    orchestration.enable('O', { worktree: false, maxRunning: 2 });
    return { pool, store, flagRows };
}

(async () => {
    const box = { policy: 'default-off' };
    const h = harness('spawn', box);
    const inCodeMode = (id) => !!(h.flagRows.get(id) || {}).codeMode;
    // Every worker idle first, so the cap of two never queues a spawn this test means to start.
    const idle = () => { for (const r of h.pool.runners.values()) r.state = 'idle'; };
    const go = (extra) => { idle(); return orchestration.spawn('O', { prompt: 'work', worktree: false, ...extra }); };

    // The setting, read at each spawn.
    box.policy = 'default-off';
    let res = await go({});
    assert.strictEqual(inCodeMode(res.sessionId), false, 'default-off, nothing asked: off, as before');
    assert.strictEqual(res.codeMode.on, false);
    res = await go({ codeMode: true });
    assert.strictEqual(inCodeMode(res.sessionId), true, 'default-off, asked true: on, as before');
    assert.strictEqual(res.codeMode.text, 'Code Mode on (the user\'s setting: default off; you asked for on)');

    box.policy = 'default-on';
    res = await go({ model: 'sonnet' });
    assert.strictEqual(inCodeMode(res.sessionId), true, 'default-on, nothing asked: on');
    res = await go({ codeMode: false });
    assert.strictEqual(inCodeMode(res.sessionId), false, 'default-on, asked false: off');
    ok('default-off and default-on start the worker as the orchestrator and the setting say');

    // Always-on: a queued spawn too (maxRunning is 2 and both slots are taken).
    box.policy = 'always-on';
    const running = h.pool.created.length;
    for (const r of h.pool.runners.values()) r.state = 'busy';
    res = await orchestration.spawn('O', { prompt: 'queued', worktree: false, codeMode: false });
    assert.strictEqual(res.queued, true, 'the cap queues it');
    assert.strictEqual(res.codeMode.on, true, 'decided at queue time, and said');
    assert.strictEqual(res.codeMode.overridden, true);
    assert.match(res.codeMode.text, /overrode your codeMode/);
    assert.strictEqual(h.pool.created.length, running, 'nothing started yet');
    idle();
    orchestration.drainSpawns('O');
    await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(h.pool.created.length, running + 1, 'the queued spawn started when a slot freed');
    assert.strictEqual(inCodeMode(h.pool.created[running].sessionId), true, 'and it kept the decision it was queued with');
    box.policy = 'default-off';
    ok('a queued spawn keeps the Code Mode decision made when it was queued');

    // always-off ignores the ask.
    box.policy = 'always-off';
    res = await go({ codeMode: true });
    assert.strictEqual(inCodeMode(res.sessionId), false);
    assert.strictEqual(res.codeMode.overridden, true);
    ok('always-off ignores a codeMode: true and says so');

    // agent: refused without a choice, accepted with one; nothing is started by a refusal.
    box.policy = 'agent';
    idle();
    const before = h.pool.created.length;
    await assert.rejects(go({}), (e) => e.status === 400 && /codeMode: true or codeMode: false/.test(e.message));
    assert.strictEqual(h.pool.created.length, before, 'a refused spawn starts nothing');
    assert.strictEqual(h.store.get('O').pendingSpawns.length, 0, 'and queues nothing');
    res = await go({ codeMode: false });
    assert.strictEqual(inCodeMode(res.sessionId), false);
    idle();
    res = await go({ codeMode: true });
    assert.strictEqual(inCodeMode(res.sessionId), true);
    assert.match(res.codeMode.text, /you chose on/);
    ok('under agent, a Claude spawn that does not choose is refused, and one that does is honoured');

    // Codex: ignored, said, never refused even under agent.
    // A Codex start answers with a placeholder and mints its own id on the next tick.
    h.pool.create = (o) => {
        const r = new FakeRunner(o.sessionId);
        r.runtime = o.runtime || 'claude';
        r.adapter = { product: r.runtime === 'codex' ? 'Codex' : 'Claude Code' };
        h.pool.runners.set(o.sessionId, r);
        h.pool.created.push(o);
        if (r.runtime === 'codex') {
            setImmediate(() => {
                const to = `thread-${h.pool.created.length}`;
                r.sessionId = to;
                r.emit('minted', { from: o.sessionId, to });
                h.pool.runners.delete(o.sessionId);
                h.pool.runners.set(to, r);
                h.pool.emit('minted', { from: o.sessionId, to });
            });
        }
        return { sessionId: o.sessionId, status: {} };
    };
    idle();
    for (const policy of ['agent', 'always-on', 'default-on']) {
        box.policy = policy;
        const out = await go({ runtime: 'codex', codeMode: true });
        assert.strictEqual(inCodeMode(out.sessionId), false, `${policy}: a Codex worker is never in Code Mode`);
        assert.strictEqual(out.codeMode.on, false);
        assert.match(out.codeMode.text, /Codex worker ignores/);
        idle();
    }
    const quiet = await go({ runtime: 'codex' });
    assert.strictEqual(quiet.codeMode.text, null, 'nothing said about Code Mode when nothing was asked of a Codex worker');
    ok('a Codex worker is never in Code Mode, whatever the setting, and an ask is noted as ignored');

    // The old-model fallback, through a task: its model is the user's pick, and may be a full id.
    box.policy = 'always-on';
    idle();
    let task = orchestration.fileTask('O', { prompt: 'old model', cwd: home, model: 'claude-opus-4-8' });
    res = await go({ task: task.item.id });
    assert.strictEqual(res.model, 'claude-opus-4-8');
    assert.strictEqual(inCodeMode(res.sessionId), false, 'an older model starts normally rather than failing');
    assert.strictEqual(res.codeMode.on, false);
    assert.strictEqual(res.codeMode.support, 'older');
    assert.match(res.codeMode.text, /older than 5\.5/);
    ok('always-on with a model older than 5.5 starts an ordinary session and says why');

    // A task takes the orchestrator's codeMode through the same resolver.
    box.policy = 'default-off';
    idle();
    task = orchestration.fileTask('O', { prompt: 'a task', cwd: home, model: 'opus' });
    res = await go({ task: task.item.id, codeMode: true });
    assert.strictEqual(inCodeMode(res.sessionId), true, 'a task started by spawn honours codeMode too');
    box.policy = 'agent';
    idle();
    task = orchestration.fileTask('O', { prompt: 'a second task', cwd: home, model: 'opus' });
    await assert.rejects(go({ task: task.item.id }), /codeMode: true or codeMode: false/);
    assert.strictEqual(h.store.item('O', task.item.id).status !== 'resolved', true, 'a refusal does not use the task up');
    res = await go({ task: task.item.id, codeMode: false });
    assert.strictEqual(inCodeMode(res.sessionId), false);
    ok('a task started by spawn goes through the same resolver, and a refusal leaves it open');

    // The orchestrator's brief carries the setting.
    for (const [p, re] of [['agent', /YOU CHOOSE/], ['always-on', /always on/], ['default-on', /on unless you pass codeMode: false/]]) {
        box.policy = p;
        assert.match(orchestration.roleOf('O').brief, re, `${p}: the brief says so`);
    }
    ok('the orchestrator brief is generated from the setting');

    // --- the setting in Prefs --------------------------------------------------

    {
        const prefs = new Prefs();
        assert.strictEqual(DEFAULTS.codeMode.workers, 'default-off');
        assert.ok(USER_ONLY.has('codeMode'), 'a project file cannot set it');
        assert.strictEqual(prefs.forCwd().codeMode.workers, 'default-off');
        for (const v of POLICIES) {
            prefs.save({ scope: 'user', patch: { codeMode: { workers: v } } });
            assert.strictEqual(prefs.forCwd().codeMode.workers, v, v);
        }
        const file = path.join(home, '.tgxcode', 'settings.json');
        assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).codeMode.workers, 'always-off', 'written to the user file');
        assert.throws(() => prefs.save({ scope: 'user', patch: { codeMode: { workers: 'sometimes' } } }), /workers/);
        assert.throws(() => prefs.save({ scope: 'user', patch: { codeMode: { workers: true } } }), /workers/);
        assert.strictEqual(prefs.forCwd().codeMode.workers, 'always-off', 'a refused save changes nothing');
        // Saved beside newSessions without disturbing it.
        prefs.save({ scope: 'user', patch: { codeMode: { newSessions: true } } });
        assert.deepStrictEqual(prefs.forCwd().codeMode, { newSessions: true, workers: 'always-off' });
        // A hand-edited bad value is dropped for the default, as every setting's is.
        const edited = JSON.parse(fs.readFileSync(file, 'utf8'));
        edited.codeMode.workers = 'banana';
        fs.writeFileSync(file, JSON.stringify(edited));
        prefs.cache.clear();
        assert.strictEqual(new Prefs().forCwd().codeMode.workers, 'default-off', 'a bad value in the file reads as the default');
        prefs.save({ scope: 'user', patch: { codeMode: { workers: 'default-on' } } });
        prefs.save({ scope: 'user', patch: { codeMode: { workers: null } } });
        assert.strictEqual(prefs.forCwd().codeMode.workers, 'default-off', 'null clears it');
        // And the project file may not carry it.
        const proj = path.join(home, 'proj');
        fs.mkdirSync(path.join(proj, '.tgxcode'), { recursive: true });
        fs.writeFileSync(path.join(proj, '.tgxcode', 'settings.json'), JSON.stringify({ codeMode: { workers: 'always-on' } }));
        prefs.cache.clear();
        assert.strictEqual(prefs.forCwd(proj).codeMode.workers, 'default-off', 'a project file cannot turn it on');
        ok('codeMode.workers saves, refuses a word it does not know, falls back from a bad file, clears, and is user-only');
    }

    // The brief's own features are untouched by the new key.
    assert.ok(brief.featuresFor({ prefs: new Prefs().forCwd() }), 'the brief still composes');

    fs.rmSync(home, { recursive: true, force: true });
    console.log(`${pass} code-mode-workers checks passed`);
    process.exit(0);
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
