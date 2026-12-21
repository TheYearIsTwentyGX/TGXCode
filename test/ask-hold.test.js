'use strict';

// Asks that wait: the hold in bridge/runner.js (`askHoldMs`, _holdExpired).
//
// With nobody attached, an ask used to be denied on the spot. With a push
// endpoint registered it is held instead, for a push to bring somebody, and
// denied with the very same words only when the hold runs out. The cases are
// about the edges of that clock, because each is a way to get it quietly wrong:
//
//   - with no hold, nothing changes — not the words, not the events;
//   - a held ask is a real card: it is announced, carries its deadline, is not a
//     stall, and is denied at the deadline with the turn carrying on and the
//     runner's message accounting intact (runner.test.js's three assertions);
//   - an answer, a stop, or somebody turning up — a window, or a phone's polling
//     lease (bridge/viewers.js) — means the deadline must never fire later;
//   - a worker's ask is its orchestrator's and is never put on a clock;
//   - a bridge restart keeps the deadline it was given, neither resetting it nor
//     acting on it inside adopt().
//
// A file of its own, with its own stub `claude`, so runner.test.js stays as it is.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-hold-test-'));
const stub = path.join(root, 'fake-claude.js');
const logFile = path.join(root, 'turns.ndjson');

// Just enough stream-json: init, a control_response to anything asked of it, and
// per user turn a result — or, for ASK, a can_use_tool request whose answer
// becomes the turn's result (`answered:allow` / `answered:deny`). Every turn and
// every answer is logged, so "delivered once" and "answered once" can be told
// from twice.
const STUB = `#!${process.execPath}
'use strict';
const readline = require('readline');
const fs = require('fs');
const argv = process.argv.slice(2);
const at = (f) => { const i = argv.indexOf(f); return i < 0 ? null : argv[i + 1]; };
const sessionId = at('--session-id') || at('--resume') || 'stub';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const LOG = process.env.FAKE_CLAUDE_LOG;
const log = (o) => LOG && fs.appendFileSync(LOG, JSON.stringify({ pid: process.pid, ...o }) + '\\n');
const textOf = (m) => (m.message.content || []).filter(b => b.type === 'text').map(b => b.text).join('\\n');
const result = (text) => out({ type: 'result', subtype: 'success', is_error: false, result: text,
    duration_ms: 1, num_turns: 1, total_cost_usd: 0, session_id: sessionId });

out({ type: 'system', subtype: 'init', session_id: sessionId, cwd: process.cwd(),
      model: 'stub', tools: [], slash_commands: [] });

readline.createInterface({ input: process.stdin }).on('line', (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.type === 'control_request') {
        return out({ type: 'control_response',
            response: { subtype: 'success', request_id: m.request_id, response: {} } });
    }
    if (m.type === 'control_response' && m.response && m.response.request_id === 'ask1') {
        const r = m.response.response || {};
        log({ answer: r.behavior, message: r.message || null });
        return setTimeout(() => result('answered:' + r.behavior), 100);
    }
    if (m.type !== 'user') return;
    const text = textOf(m);
    log({ text });
    if (/\\bASK\\b/.test(text)) {
        return setTimeout(() => out({ type: 'control_request', request_id: 'ask1',
            request: { subtype: 'can_use_tool', tool_name: 'Write',
                input: { file_path: 'x' }, tool_use_id: 'tu1' } }), 100);
    }
    result(text);
}).on('close', () => process.exit(0));
`;
fs.writeFileSync(stub, STUB, { mode: 0o755 });

process.env.TGXCODE_CLAUDE_BIN = stub;
process.env.FAKE_CLAUDE_LOG = logFile;
// Never reached; only lands in an --mcp-config string the stub ignores.
process.env.TGXCODE_PORT = '45938';

const { Runner, RunnerPool } = require('../bridge/runner.js');
const hostClient = require('../bridge/host-client.js');
const { ViewerLeases } = require('../bridge/viewers.js');

const TOOL_DENIAL = 'No TGXCode window was open to approve this, so it was denied.';

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const reset = () => fs.rmSync(logFile, { force: true });
function log() {
    if (!fs.existsSync(logFile)) return [];
    return fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
}
const turns = () => log().filter(l => l.text !== undefined);
const answers = () => log().filter(l => l.answer !== undefined);

async function until(fn, ms, what) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        if (fn()) return;
        await sleep(20);
    }
    assert.fail(`timed out after ${ms}ms waiting for ${what}`);
}

const made = [];
const pools = [];
let hostPid = null;
let hostDir = null;

/** A runner with nobody attached, held for `holdMs`. */
function runner(holdMs) {
    const r = new Runner({ sessionId: randomUUID(), cwd: root, isNew: true });
    r.hasViewer = () => false;
    r.askHoldMs = () => holdMs;
    made.push(r);
    return r;
}

/** Everything a runner says about asks, in order. */
function watch(r) {
    const seen = { requests: [], resolved: [], notices: [], stalls: [] };
    r.on('permission-request', (p) => seen.requests.push(p));
    r.on('permission-resolved', (p) => seen.resolved.push(p));
    r.on('notice', (n) => seen.notices.push(n));
    // Only a stall raised while the ask waits says anything about the hold.
    r.on('stalled', (p) => { if (p.stalled && r.pendingPermission) seen.stalls.push(p); });
    return seen;
}

/** A bridge, as the runner sees one: a pool, here with nobody attached. */
function bridge(holdMs) {
    for (const p of pools) p.shutdown({ force: true });
    const pool = new RunnerPool();
    pool.hasViewer = () => false;
    pool.askHoldMs = () => holdMs;
    pools.push(pool);
    return pool;
}

(async () => {
    // --- no hold: exactly as before ----------------------------------------
    {
        reset();
        const r = runner(0);
        const seen = watch(r);
        r.send('ASK plain');
        await until(() => r.lastResultText === 'answered:deny', 5000, 'the denial');
        assert.strictEqual(seen.requests.length, 0, 'no card was ever put up');
        assert.deepStrictEqual(answers().map(a => a.message), [TOOL_DENIAL], 'the same words as ever');
        assert.strictEqual(seen.notices[0].kind, 'permission_auto_denied');
        assert.strictEqual(seen.notices[0].text, TOOL_DENIAL);
        assert.strictEqual(r.pendingPermission, null);
        assert.strictEqual(r.inFlight.length, 0);
        await r.stop({ hard: true });
        ok('with no hold an unattended ask is denied at once, as it always was');
    }

    // --- a held ask: a real card, then the same denial -----------------------
    {
        reset();
        const r = runner(600);
        r.stallAfter = () => 250;    // far shorter than the hold
        const seen = watch(r);
        const sent = Date.now();
        r.send('ASK held');
        await until(() => r.pendingPermission, 5000, 'the ask');
        const ask = r.pendingPermission;
        assert.strictEqual(seen.requests.length, 1, 'announced like any card');
        assert.ok(seen.requests[0].holdUntil >= sent + 600 && seen.requests[0].holdUntil <= Date.now() + 600,
            'with its deadline on it');
        assert.strictEqual(r.status().pendingPermission.holdUntil, ask.holdUntil, 'and in the status');
        assert.strictEqual(r.state, 'busy');
        await sleep(300);
        assert.ok(r.pendingPermission, 'still waiting part-way through');
        assert.strictEqual(answers().length, 0, 'nothing answered yet');
        await until(() => r.lastResultText === 'answered:deny', 3000, 'the denial at the deadline');
        assert.ok(Date.now() >= ask.holdUntil, 'not before the deadline');
        assert.deepStrictEqual(answers().map(a => a.message), [TOOL_DENIAL], 'the same words, once');
        assert.deepStrictEqual(seen.resolved.map(p => p.outcome), ['auto-denied']);
        assert.strictEqual(seen.stalls.length, 0, 'waiting for a person is not a stall');
        assert.strictEqual(r.inFlight.length, 0, 'nothing left in flight');
        r.send('next');
        await until(() => r.lastResultText === 'next', 5000, 'the next message');
        assert.deepStrictEqual(turns().map(t => t.text), ['ASK held', 'next'], 'each delivered once');
        await r.stop({ hard: true });
        ok('a held ask is shown with its deadline, and denied with the same words when it passes');
        ok('and the runner carries on: nothing in flight, the next message sent once');
    }

    // --- answered during the hold ------------------------------------------
    {
        reset();
        const r = runner(400);
        const seen = watch(r);
        r.send('ASK answered');
        await until(() => r.pendingPermission, 5000, 'the ask');
        assert.deepStrictEqual(r.answerPermission(r.pendingPermission.id, 'allow'), { ok: true });
        await until(() => r.lastResultText === 'answered:allow', 3000, 'the answer to land');
        await sleep(600);    // well past where the deadline was
        assert.deepStrictEqual(answers().map(a => a.answer), ['allow'], 'answered once, never denied');
        assert.ok(!seen.notices.some(n => n.kind === 'permission_auto_denied'), 'no late denial notice');
        assert.strictEqual(r._holdTimer, null);
        await r.stop({ hard: true });
        ok('an ask answered during its hold is never denied afterwards');
    }

    // --- somebody turns up: a window, then a phone's lease -------------------
    {
        reset();
        const r = runner(400);
        const seen = watch(r);
        let window = false;
        r.hasViewer = () => window;
        r.send('ASK window');
        await until(() => r.pendingPermission, 5000, 'the ask');
        assert.ok(r.pendingPermission.holdUntil);
        window = true;
        await sleep(700);
        assert.ok(r.pendingPermission, 'still waiting past the deadline');
        assert.strictEqual(r.pendingPermission.holdUntil, undefined, 'with the deadline taken off');
        assert.strictEqual(r.status().pendingPermission.holdUntil, null);
        assert.strictEqual(answers().length, 0);
        window = false;
        await sleep(300);
        assert.ok(r.pendingPermission, 'and it does not come back when the window goes again');
        r.answerPermission(r.pendingPermission.id, 'allow');
        await until(() => r.lastResultText === 'answered:allow', 3000, 'the answer');
        assert.ok(!seen.notices.some(n => n.kind === 'permission_auto_denied'));
        await r.stop({ hard: true });
        ok('a window that opens during the hold drops the deadline');
    }
    {
        // What server.js counts: a stream client *or* a live polling lease.
        reset();
        const leases = new ViewerLeases({ leaseMs: 30_000 });
        const r = runner(400);
        r.hasViewer = () => leases.active() > 0;
        r.send('ASK lease');
        await until(() => r.pendingPermission, 5000, 'the ask');
        assert.ok(r.pendingPermission.holdUntil, 'held: nobody is polling yet');
        leases.touch('android-test');   // the phone's poll with X-TGXCode-Viewer
        await sleep(700);
        assert.ok(r.pendingPermission, 'not denied: the phone is watching');
        assert.strictEqual(r.pendingPermission.holdUntil, undefined, 'and the deadline is gone');
        assert.strictEqual(answers().length, 0);
        r.answerPermission(r.pendingPermission.id, 'deny');
        await until(() => r.lastResultText === 'answered:deny', 3000, 'the answer');
        assert.deepStrictEqual(answers().map(a => a.message), ['Denied from TGXCode.'], 'the phone’s own deny');
        await r.stop({ hard: true });
        ok('a phone polling with a viewer lease drops the deadline the same way');
    }

    // --- a tool deny can carry the user's note to the model ------------------
    {
        reset();
        const r = runner(400);
        r.send('ASK note');
        await until(() => r.pendingPermission, 5000, 'the ask');
        r.hasViewer = () => true;
        assert.deepStrictEqual(r.answerPermission(r.pendingPermission.id, 'deny',
            { feedback: '  use Edit instead  ' }), { ok: true });
        await until(() => r.lastResultText === 'answered:deny', 3000, 'the answer');
        assert.deepStrictEqual(answers().map(a => a.message),
            ['Denied from TGXCode. The user says: use Edit instead']);
        await r.stop({ hard: true });

        reset();
        const r2 = runner(400);
        r2.send('ASK blank');
        await until(() => r2.pendingPermission, 5000, 'the ask');
        r2.answerPermission(r2.pendingPermission.id, 'deny', { feedback: '   ' });
        await until(() => r2.lastResultText === 'answered:deny', 3000, 'the answer');
        assert.deepStrictEqual(answers().map(a => a.message), ['Denied from TGXCode.'], 'blank feedback: the old words');
        await r2.stop({ hard: true });

        reset();
        const r3 = runner(400);
        r3.send('ASK long');
        await until(() => r3.pendingPermission, 5000, 'the ask');
        r3.answerPermission(r3.pendingPermission.id, 'deny', { feedback: 'x'.repeat(5000) });
        await until(() => r3.lastResultText === 'answered:deny', 3000, 'the answer');
        assert.strictEqual(answers()[0].message, 'Denied from TGXCode. The user says: ' + 'x'.repeat(2000), 'capped at 2000');
        await r3.stop({ hard: true });
        ok('feedback on a tool deny reaches the model, trimmed and capped');
    }

    // --- a worker's ask is its orchestrator's -------------------------------
    {
        reset();
        const r = runner(300);
        r.delegated = () => true;
        r.send('ASK worker');
        await until(() => r.pendingPermission, 5000, 'the ask');
        assert.strictEqual(r.pendingPermission.holdUntil, undefined, 'no deadline on a delegated ask');
        assert.strictEqual(r._holdTimer, null);
        await sleep(500);
        assert.ok(r.pendingPermission, 'still waiting for the orchestrator');
        assert.ok(r.denyPending('The orchestrator went away.'), 'its own way out still works');
        await until(() => r.lastResultText === 'answered:deny', 3000, 'the denial');
        await r.stop({ hard: true });
        ok('a delegated ask is never put on a clock');
    }

    // --- stopped during the hold ------------------------------------------
    {
        reset();
        const r = runner(300);
        const seen = watch(r);
        r.send('ASK stop');
        await until(() => r.pendingPermission, 5000, 'the ask');
        await r.stop();
        assert.strictEqual(r._holdTimer, null, 'the timer went with the ask');
        await sleep(500);
        assert.deepStrictEqual(answers().map(a => a.message), ['Stopped from TGXCode before this was approved.']);
        assert.deepStrictEqual(seen.resolved.map(p => p.outcome), ['stopped']);
        assert.strictEqual(r.inFlight.length, 0);
        await r.stop({ hard: true });
        ok('stopping during the hold clears it; nothing is denied afterwards');
    }

    // --- through the pool --------------------------------------------------
    {
        reset();
        const pool = bridge(0);
        const asked = [];
        pool.askHoldMs = (id) => { asked.push(id); return 300; };
        const id = randomUUID();
        const r = pool.ensure(id, { cwd: root, isNew: true });
        r.send('ASK pool');
        await until(() => r.pendingPermission, 5000, 'the ask');
        assert.deepStrictEqual(asked, [id], 'the pool is asked, by session');
        assert.ok(r.pendingPermission.holdUntil);
        await until(() => r.lastResultText === 'answered:deny', 3000, 'the denial');
        ok('the pool hands each runner its session’s hold');
    }

    // --- a bridge restart during the hold ----------------------------------
    {
        hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-'));
        const up = await hostClient.ensureHost({ socketPath: path.join(hostDir, 'h.sock'),
            logFile: path.join(hostDir, 'host.log') });
        assert.ok(up, 'a session host for these cases');
        hostPid = hostClient.status().pid;
    }
    {
        reset();
        const id = randomUUID();
        const b1 = bridge(1500);
        const r1 = b1.ensure(id, { cwd: root, isNew: true });
        r1.send('ASK restart');
        await until(() => r1.pendingPermission, 5000, 'the ask');
        assert.ok(r1.proc.hosted, 'the process is in the host');
        const holdUntil = r1.pendingPermission.holdUntil;
        assert.strictEqual(b1.shutdown().held, 1);
        assert.strictEqual(r1._holdTimer, null, 'the old bridge’s clock went with it');

        await sleep(300);
        const b2 = bridge(60_000);   // a new setting must not stretch an old deadline
        const resolved = [];
        b2.on('permission-resolved', (p) => resolved.push(p));
        assert.strictEqual(await b2.adoptHeld(), 1);
        const r2 = b2.get(id);
        assert.ok(r2.pendingPermission, 'the ask is back');
        assert.strictEqual(r2.pendingPermission.holdUntil, holdUntil, 'with the same deadline');
        assert.strictEqual(r2.status().pendingPermission.holdUntil, holdUntil);
        await sleep(Math.max(0, holdUntil - Date.now() - 300));
        assert.ok(r2.pendingPermission, 'not denied early');
        await until(() => r2.lastResultText === 'answered:deny', 3000, 'the denial at the old deadline');
        assert.ok(Date.now() >= holdUntil);
        assert.deepStrictEqual(answers().map(a => a.message), [TOOL_DENIAL]);
        assert.deepStrictEqual(resolved.map(p => p.outcome), ['auto-denied']);
        assert.strictEqual(r2.inFlight.length, 0);
        assert.strictEqual(new Set(log().map(l => l.pid)).size, 1, 'the same process throughout');
        ok('a restart during the hold keeps the deadline it was given');
    }
    {
        reset();
        const id = randomUUID();
        const b1 = bridge(300);
        const r1 = b1.ensure(id, { cwd: root, isNew: true });
        r1.send('ASK expired');
        await until(() => r1.pendingPermission, 5000, 'the ask');
        b1.shutdown();
        await sleep(600);    // the deadline passes with no bridge up

        const b2 = bridge(0);
        const resolved = [];
        b2.on('permission-resolved', (p) => resolved.push(p));
        await b2.adoptHeld();
        const r2 = b2.get(id);
        assert.ok(r2.pendingPermission, 'adopt() itself acts on nothing');
        assert.strictEqual(resolved.length, 0);
        await until(() => r2.lastResultText === 'answered:deny', 3000, 'the denial just after');
        assert.deepStrictEqual(resolved.map(p => p.outcome), ['auto-denied'], 'heard by the new bridge');
        assert.deepStrictEqual(answers().map(a => a.message), [TOOL_DENIAL]);
        ok('a hold that ran out while no bridge was up is denied once the next one is listening');
    }
})().then(() => finish(0)).catch((err) => {
    console.error(err && err.stack || err);
    finish(1);
});

async function finish(code) {
    for (const r of made) {
        try { await r.stop({ hard: true }); } catch { /* already gone */ }
    }
    for (const pool of pools) {
        for (const r of pool.runners.values()) {
            try { await r.stop({ hard: true }); } catch { /* already gone */ }
        }
    }
    if (hostPid) { await sleep(200); try { process.kill(hostPid, 'SIGKILL'); } catch { /* gone */ } }
    if (hostDir) fs.rmSync(hostDir, { recursive: true, force: true });
    await sleep(200);
    fs.rmSync(root, { recursive: true, force: true });
    if (!code) console.log(`\n${pass} ask-hold checks passed`);
    process.exit(code);
}
