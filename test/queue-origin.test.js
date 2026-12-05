'use strict';

// What a message looks like on its way out, and whose it is when it does not
// make it — bridge/runner.js's `prepareTurn` and `_splitOwed`, with the real
// checkpoint gate (bridge/checkpoints.js) in front of a stub `claude`.
//
// Two regressions, one test file, because they were one bug seen from two sides.
//
//   - **Every message flashed through the queue.** The checkpoint gate (#290)
//     rode `pool.holdFor`, so the message it was snapshotting the tree for sat on
//     `status().queue` as a chip for the length of the snapshot — a typed message,
//     and an orchestrator's nudge nobody typed, idle session or not. The gate is
//     `prepareFor` now: the message is reported as on its way, the session as
//     busy, and only a real hold (budget, setup, move) shows a chip and a reason.
//   - **A nudge landed in the user's composer.** Every hand-back path — Stop's
//     `dropped`, a death's or a retire's `send-failed` — took the text of every
//     queue entry, and a nudge on the queue in that moment went with them. An
//     entry the bridge wrote carries `origin` now, and is dropped with an
//     `internal-dropped` event instead, never handed back.
//
// The runner test's three assertions hold throughout: nothing is left in flight,
// the next message is delivered, and nothing is sent twice — so the stub logs
// every turn it reads.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { randomUUID } = require('crypto');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-origin-test-'));
// Checkpoints are written under STATE_DIR: never the user's.
process.env.XDG_DATA_HOME = path.join(root, 'data');
process.env.XDG_CACHE_HOME = path.join(root, 'cache');
// Not 45888, and never reached.
process.env.TGXCODE_PORT = '45949';
// Long enough that the gate's hold is what is measured, not its cap, and short
// enough that the cap lets a turn go well inside every wait below on a busy machine.
process.env.TGXCODE_CHECKPOINT_BEFORE_MS = '4000';

const stub = path.join(root, 'fake-claude.js');
const logFile = path.join(root, 'turns.ndjson');

// Just enough stream-json: `system/init`, an answer to every control request,
// and per turn a `result` — or, for TOOLS<ms>, a tool call lasting that long;
// for HANG, text and then silence; for DIE, an exit with no answer at all. No
// command queue (no lifecycle frames), so a message sent mid-turn waits on the
// bridge's queue, where the hand-back paths can find it. An interrupt ends the
// running turn, unless it is `deaf`, which is answered by nothing and so goes
// to the kill path.
const STUB = `#!${process.execPath}
'use strict';
const readline = require('readline');
const fs = require('fs');
const argv = process.argv.slice(2);
const at = (f) => { const i = argv.indexOf(f); return i < 0 ? null : argv[i + 1]; };
const sessionId = at('--session-id') || at('--resume') || 'stub';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const LOG = process.env.FAKE_CLAUDE_LOG;
const textOf = (m) => (m.message.content || []).filter(b => b.type === 'text').map(b => b.text).join('\\n');
out({ type: 'system', subtype: 'init', session_id: sessionId, cwd: process.cwd(),
      model: 'stub', tools: [], slash_commands: [] });
let running = null;
const result = (text, subtype = 'success') => out({ type: 'result', subtype, is_error: false,
    result: text, duration_ms: 1, num_turns: 1, total_cost_usd: 0, session_id: sessionId });
function end(text, subtype) {
    if (running && running.timer) clearTimeout(running.timer);
    running = null;
    result(text, subtype);
}
readline.createInterface({ input: process.stdin }).on('line', (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.type === 'control_request') {
        const answer = () => out({ type: 'control_response',
            response: { subtype: 'success', request_id: m.request_id, response: {} } });
        if ((m.request || {}).subtype === 'interrupt') {
            if (running && running.deaf) return;
            answer();
            if (running) end('interrupted', 'error_during_execution');
            return;
        }
        return answer();
    }
    if (m.type !== 'user') return;
    const text = textOf(m);
    LOG && fs.appendFileSync(LOG, JSON.stringify({ text, pid: process.pid, argv }) + '\\n');
    if (/\\bDIE\\b/.test(text)) { process.stderr.write('stub: died\\n'); process.exit(3); }
    running = { timer: null, deaf: /\\bdeaf\\b/.test(text) };
    const tools = /\\bTOOLS(\\d+)\\b/.exec(text);
    if (tools) {
        out({ type: 'assistant', message: { role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu-' + m.uuid, name: 'Bash', input: { command: 'make' } }] } });
        running.timer = setTimeout(() => end(text), Number(tools[1]));
        return;
    }
    if (/\\bHANG\\b/.test(text)) {
        return out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } });
    }
    end(text);
}).on('close', () => { if (!(running && running.deaf)) process.exit(0); });
`;
fs.writeFileSync(stub, STUB, { mode: 0o755 });
process.env.TGXCODE_CLAUDE_BIN = stub;
process.env.FAKE_CLAUDE_LOG = logFile;

// A repository for the checkpoint gate to snapshot, and a git whose `add` is
// slow, so the hold is long enough to see and to Stop inside.
const repo = path.join(root, 'repo');
fs.mkdirSync(repo);
const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
git('init', '-q');
git('config', 'user.email', 'test@example.invalid');
git('config', 'user.name', 'test');
fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
git('add', '-A');
git('commit', '-qm', 'one');
const slowBin = path.join(root, 'slowgit');
fs.mkdirSync(slowBin);
const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
fs.writeFileSync(path.join(slowBin, 'git'),
    `#!/bin/sh\nfor a in "$@"; do [ "$a" = add ] && sleep 0.7 && break; done\nexec "${realGit}" "$@"\n`);
fs.chmodSync(path.join(slowBin, 'git'), 0o755);
const PATH = process.env.PATH;
const slowGit = (on) => { process.env.PATH = on ? `${slowBin}:${PATH}` : PATH; };

const { RunnerPool } = require('../bridge/runner.js');
const checkpoints = require('../bridge/checkpoints.js');
const { orchestratorInboxEnvelope, orchestratorMessageEnvelope } = require('../bridge/envelopes.js');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const reset = () => fs.rmSync(logFile, { force: true });
const turns = () => (fs.existsSync(logFile)
    ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse).map(l => l.text) : []);

async function until(fn, ms, what, r = null) {
    ms *= 2;   // a loaded machine: npm test runs this beside a live bridge
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        if (fn()) return;
        await sleep(15);
    }
    const at = r ? ` (state ${r.state}, queue ${JSON.stringify(r.queue.map(q => q.text))}, `
        + `inFlight ${r.inFlight.length}, preparing ${!!r._preparing}, turns ${JSON.stringify(turns())})` : '';
    assert.fail(`timed out after ${ms}ms waiting for ${what}${at}`);
}

const NUDGE = orchestratorInboxEnvelope({ count: 1, counts: { report: 1 }, summary: '1 report' });
const ORDER = orchestratorMessageEnvelope({ from: 'orch', fromTitle: 'O', text: 'do the next thing' });

const pools = [];
/** A pool as the server wires it: the checkpoint gate on `prepareFor`. */
function bridge() {
    const pool = new RunnerPool();
    pool.hasViewer = () => true;
    checkpoints.wire(pool, { enabled: () => true });
    const seen = { status: [], failed: [], dropped: [] };
    pool.on('status', (s) => seen.status.push(s));
    pool.on('failed', (f) => seen.failed.push(f));
    pool.on('internal-dropped', (d) => seen.dropped.push(d));
    pools.push(pool);
    return { pool, seen };
}

/** A live, idle session in `repo`, its first turn done. */
async function idleSession(pool, cwd = repo) {
    const id = randomUUID();
    const r = pool.ensure(id, { cwd, isNew: true });
    r.send('warm up');
    await until(() => r.lastResultText === 'warm up' && r.state === 'idle' && !r.queue.length, 8000, 'the first turn');
    return { id, r };
}

/** Every text that went to a composer: a Stop's `dropped`, a `send-failed`'s `unsent`. */
const handedBack = (seen, stopOut) => [
    ...(stopOut ? stopOut.dropped.map(q => q.text) : []),
    ...seen.failed.flatMap(f => f.unsent || []),
];

(async () => {
    // --- an idle send is written, never drawn as a chip -------------------------
    {
        reset();
        const { pool, seen } = bridge();
        const { r } = await idleSession(pool);
        slowGit(true);
        seen.status.length = 0;
        const t0 = Date.now();
        const entry = r.send('hello');
        // Waiting on the snapshot: still ours (a death would hand it back) ...
        assert.ok(r.queue.includes(entry), 'the gate is holding it while it snapshots');
        // ... but on its way, as far as anyone looking can tell.
        const st = r.status();
        assert.deepStrictEqual(st.queue, [], 'not drawn as a queued chip');
        assert.strictEqual(st.queued, 0);
        assert.strictEqual(st.state, 'busy', 'the session reads as working on it');
        assert.strictEqual(st.held, null, 'a snapshot is not a hold');
        await until(() => r.lastResultText === 'hello', 8000, 'the turn');
        const held = Date.now() - t0;
        slowGit(false);
        assert.ok(held >= 500, `the gate really held it (${held}ms), so this case means something`);
        assert.ok(!seen.status.some(s => (s.queue || []).some(q => q.id === entry.id)),
            'no runner-status ever carried it as a queued chip');
        assert.ok(!seen.status.some(s => s.queued > 0), 'nor counted it as queued');
        assert.deepStrictEqual(turns(), ['warm up', 'hello'], 'delivered once');
        assert.strictEqual(r.inFlight.length, 0);
        ok(`a send to an idle session is written without a queued chip (held ${held}ms by the gate)`);

        // A real hold still shows, with its reason, and the snapshot waits for it.
        let asked = 0;
        const prepare = pool.prepareFor;
        pool.prepareFor = (id, rr) => { asked++; return prepare(id, rr); };
        let holding = true;
        pool.holdFor = () => holding;
        pool.heldWhy = () => (holding ? 'budget' : null);
        const held2 = r.send('held');
        const st2 = r.status();
        assert.deepStrictEqual(st2.queue.map(q => q.id), [held2.id], 'a held message is a chip');
        assert.strictEqual(st2.held, 'budget', 'with its reason');
        assert.strictEqual(st2.queue[0].origin, null, 'typed: no origin');
        assert.strictEqual(asked, 0, 'no snapshot while a hold holds');
        holding = false;
        pool.release(r.sessionId);
        await until(() => r.lastResultText === 'held', 8000, 'the held turn', r);
        assert.ok(asked >= 1, 'the snapshot came once the hold let go');
        assert.deepStrictEqual(turns(), ['warm up', 'hello', 'held']);
        ok('a real hold (budget) is still a chip with `held`, and is snapshotted only once let go');
    }

    // --- a nudge held by the gate, then Stop: not handed to the composer -----------------------
    {
        reset();
        const { pool, seen } = bridge();
        const { r } = await idleSession(pool);
        slowGit(true);
        const nudge = r.send(NUDGE, [], { origin: 'orchestrator-inbox' });
        const typed = r.send('typed while it went');
        assert.strictEqual(r.queue[0], nudge, 'the nudge is the one being snapshotted for');
        const st = r.status();
        assert.deepStrictEqual(st.queue.map(q => [q.id, q.origin]), [[typed.id, null]],
            'the nudge is on its way; only the typed one is a chip');
        const out = await r.stop();
        assert.deepStrictEqual(out.dropped.map(q => q.text), ['typed while it went'],
            'Stop gives back what was typed, and only that');
        assert.ok(!handedBack(seen, out).includes(NUDGE), 'the nudge is nowhere near the composer');
        assert.strictEqual(seen.dropped.length, 1, 'it is accounted for instead');
        assert.strictEqual(seen.dropped[0].why, 'stopped');
        assert.deepStrictEqual(seen.dropped[0].entries.map(e => e.origin), ['orchestrator-inbox']);
        // The gate lets go after the Stop: there is nothing left to send.
        await sleep(1200);
        slowGit(false);
        assert.deepStrictEqual(turns(), ['warm up'], 'neither was sent after the Stop');
        assert.strictEqual(r.inFlight.length, 0);
        r.send('after the stop');
        await until(() => r.lastResultText === 'after the stop', 8000, 'the next turn');
        assert.deepStrictEqual(turns(), ['warm up', 'after the stop'], 'the next message goes, once');
        ok('a nudge held by the checkpoint gate and then stopped is dropped, not handed to the composer');
    }

    // --- Stop with no process: the orphaned queue, same rule -------------------------------------
    {
        reset();
        const { pool, seen } = bridge();
        // A runner with a queue and no process behind it — what a process that
        // died used to leave. Put there directly: send() would start one.
        const r = pool.ensure(randomUUID(), { cwd: root, isNew: true });
        for (const [text, origin] of [[ORDER, 'orchestrator-message'], ['mine', null]]) {
            r.queue.push({ id: `t${Math.random()}`, uuid: randomUUID(), text, at: Date.now(), attachments: [],
                ...(origin && { origin }) });
        }
        const out = await r.stop();
        assert.strictEqual(out.how, null);
        assert.deepStrictEqual(out.dropped.map(q => q.text), ['mine']);
        assert.ok(!handedBack(seen, out).includes(ORDER));
        assert.ok(seen.dropped.some(d => d.entries.some(e => e.text === ORDER)));
        ok('Stop on a session with no process keeps an orchestrator message out of `dropped` too');
    }

    // --- Steer now's kill-and-restart: the nudge stays queued and is sent -----------------------
    {
        reset();
        const { pool, seen } = bridge();
        const { r } = await idleSession(pool, root);   // not a repository: no snapshot to wait on
        r.send('TOOLS60000 deaf');
        await until(() => r._pendingTools.size === 1, 5000, 'the tool');
        r.send(NUDGE, [], { origin: 'orchestrator-inbox' });
        assert.strictEqual(r.status().queue[0].origin, 'orchestrator-inbox', 'drawn as the bridge\'s');
        r._interruptTimedOut = true;   // straight to the kill
        const steered = await r.steer('now, please');
        assert.strictEqual(steered.how, 'killed');
        await until(() => turns().length === 4, 8000, 'the restarted process to take the queue');
        assert.deepStrictEqual(turns(), ['warm up', 'TOOLS60000 deaf', 'now, please', NUDGE],
            'steer first, the nudge behind it, the killed turn not again');
        assert.deepStrictEqual(handedBack(seen), [], 'nothing handed back to the composer');
        assert.deepStrictEqual(seen.dropped, [], 'and nothing dropped: a restart keeps the queue');
        await until(() => r.state === 'idle' && !r.queue.length, 5000, 'rest');
        assert.strictEqual(r.inFlight.length, 0);
        ok('Steer now\'s kill-and-restart keeps the nudge queued and sends it, never to the composer');
    }

    // --- a mode change while the gate holds a nudge: carried across, sent once ------------------
    {
        reset();
        const { pool, seen } = bridge();
        const { id, r } = await idleSession(pool);
        slowGit(true);
        r.send(NUDGE, [], { origin: 'orchestrator-inbox' });
        assert.ok(r._preparingNow(), 'held by the gate');
        const r2 = pool.ensure(id, { cwd: repo, permissionMode: 'plan' });
        assert.notStrictEqual(r2, r, 'the mode change replaced the runner');
        assert.deepStrictEqual(r2.queue.map(q => q.text), [NUDGE], 'the nudge went across with it');
        r2.send('typed after the change');
        await until(() => r2.lastResultText === 'typed after the change', 10000, 'both turns');
        slowGit(false);
        assert.deepStrictEqual(turns(), ['warm up', NUDGE, 'typed after the change'], 'each once, in order');
        await sleep(300);   // the retired process's exit
        assert.deepStrictEqual(handedBack(seen), [], 'nothing handed back to the composer');
        assert.deepStrictEqual(seen.dropped, []);
        assert.strictEqual(r2.inFlight.length, 0);
        ok('a mode change while the gate holds a nudge carries it to the new process, never to the composer');
    }

    // --- a death: what was typed comes back, what the bridge wrote does not ---------------------
    {
        reset();
        const { pool, seen } = bridge();
        const { r } = await idleSession(pool, root);
        r.send('HANG DIE soon');   // dies at once, with no answer
        r.send(ORDER, [], { origin: 'orchestrator-message' });
        await until(() => seen.failed.length === 1, 5000, 'the send-failed');
        assert.deepStrictEqual(seen.failed[0].unsent, ['HANG DIE soon'],
            'the typed turn comes back; the orchestrator\'s message does not');
        assert.ok(seen.dropped.some(d => d.entries.some(e => e.origin === 'orchestrator-message')),
            'it is accounted for as dropped');
        assert.strictEqual(r.inFlight.length, 0);
        assert.strictEqual(r.queue.length, 0);
        ok('a process that dies hands back what was typed and drops what the bridge wrote');
    }
})().then(() => finish(0)).catch((err) => {
    console.error(err && err.stack || err);
    finish(1);
});

async function finish(code) {
    slowGit(false);
    for (const pool of pools) {
        for (const r of pool.runners.values()) {
            try { await r.stop({ hard: true }); } catch { /* already gone */ }
        }
    }
    await sleep(300);
    fs.rmSync(root, { recursive: true, force: true });
    if (!code) console.log(`\n${pass} queue-origin checks passed`);
    process.exit(code);
}
