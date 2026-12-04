'use strict';

// Steer now against Codex — Runner#steer through bridge/runtimes/codex/process.js,
// on the recorded `interrupt` conversation and the replay walker
// (test/fixtures/codex/walker.js), the way test/codex-runner.test.js drives it.
//
// For Codex the choice was `turn/interrupt` then `turn/start`, not `turn/steer`:
// a steer is read only at Codex's next sampling boundary, which during a running
// command is when the command finishes (steer.ndjson shows exactly that). So the
// assertions are that the running turn is interrupted by name, that the steering
// message is the next `turn/start`, that no `turn/steer` is sent for it, that the
// queue behind it follows in order — and the three invariants.
//
// Also here: the adapter's interrupt waiting for the id of a turn it has asked
// for and not yet been told about. Stop and Steer now both reach it, so both are
// tested — a press a moment after a send used to fall straight through to a kill.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');

const FIX = path.join(__dirname, 'fixtures', 'codex');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-steer-'));
const walker = path.join(root, 'codex-walker.js');
const logFile = path.join(root, 'wire.ndjson');

// Not 45888, and never reached: nothing here starts a bridge.
process.env.TGXCODE_PORT = '45949';
fs.writeFileSync(walker, `#!${process.execPath}\nrequire(${JSON.stringify(path.join(FIX, 'walker.js'))});\n`, { mode: 0o755 });
process.env.TGXCODE_CODEX_BIN = walker;
process.env.FAKE_CODEX_LOG = logFile;

const { Runner } = require('../bridge/runner.js');
const codex = require('../bridge/runtimes/codex/process.js');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function wire() {
    if (!fs.existsSync(logFile)) return [];
    return fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
}
const sent = (method) => wire().filter(l => l.got && l.got.method === method).map(l => l.got);
const turnTexts = () => sent('turn/start').map(m => m.params.input.map(i => i.text).join('\n'));

function recorded(name) {
    const msgs = fs.readFileSync(path.join(FIX, `${name}.ndjson`), 'utf8').split('\n').filter(Boolean)
        .map(l => JSON.parse(l).msg);
    return {
        thread: msgs.find(m => m.result && m.result.thread).result.thread.id,
        turn: msgs.find(m => m.result && m.result.turn).result.turn.id,
    };
}

async function until(fn, ms, what) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        if (fn()) return;
        await sleep(20);
    }
    assert.fail(`timed out after ${ms}ms waiting for ${what}`);
}

const made = [];
function runner(fixture) {
    fs.rmSync(logFile, { force: true });
    process.env.FAKE_CODEX_FIXTURE = path.join(FIX, `${fixture}.ndjson`);
    const r = new Runner({ sessionId: randomUUID(), cwd: root, isNew: true, runtime: 'codex', permissionMode: 'acceptEdits' });
    r.hasViewer = () => true;
    made.push(r);
    return r;
}

function queueDirect(r, ...texts) {
    for (const text of texts) {
        r.queue.push({ id: `t${Math.random()}`, uuid: randomUUID(), text, at: Date.now(), attachments: [] });
    }
    r._queueChanged();
}

/** Hold back the `turn/start` reply for `ms`, so a press can land before the turn has an id. */
function delayTurnReply(r, ms) {
    const orig = r._onStdout.bind(r);
    let held = null;
    r._onStdout = (chunk) => {
        if (held) { held.push(chunk); return; }
        if (String(chunk).includes('"turn":{"id"')) {
            held = [chunk];
            setTimeout(() => { const all = held; held = null; r._onStdout = orig; for (const c of all) orig(c); }, ms);
            return;
        }
        orig(chunk);
    };
}

(async () => {
    // --- the adapter on its own: interrupt waits for the id of a turn it asked for ---
    {
        const calls = [];
        const a = new codex.Adapter({ rpc: async (verb, params) => { calls.push([verb, params]); return {}; } });
        a.threadId = 'th';
        const line = a.turn({ uuid: 'u1', text: 'x', attachments: [] }, { handOver: false });
        const waiting = a.interrupt({ waitMs: 2000 });
        await sleep(60);
        assert.deepStrictEqual(calls, [], 'nothing to name yet, so nothing sent');
        a.read({ id: line.id, result: { turn: { id: 'T1' } } });
        await waiting;
        assert.deepStrictEqual(calls, [['turn/interrupt', { threadId: 'th', turnId: 'T1' }]]);
        ok('an interrupt before turn/start is answered waits for the turn id, then names it');

        const b = new codex.Adapter({ rpc: async (verb) => { calls.push([verb]); return {}; } });
        b.threadId = 'th';
        calls.length = 0;
        const l2 = b.turn({ uuid: 'u2', text: 'x', attachments: [] }, { handOver: false });
        const w2 = b.interrupt({ waitMs: 2000 });
        b.read({ id: l2.id, error: { code: -32600, message: 'nope' } });
        assert.deepStrictEqual(await w2, {}, 'a refused start ended its own turn: nothing to interrupt');
        assert.deepStrictEqual(calls, []);
        ok('and a refused turn/start leaves nothing to interrupt, rather than a kill');

        const c = new codex.Adapter({ rpc: async () => ({}) });
        c.threadId = 'th';
        c.turn({ uuid: 'u3', text: 'x', attachments: [] }, { handOver: false });
        await assert.rejects(c.interrupt({ waitMs: 80 }), (err) => err.reason === 'timeout');
        const d = new codex.Adapter({ rpc: async () => ({}) });
        await assert.rejects(d.interrupt(), (err) => err.reason === 'timeout',
            'with no turn asked for, the old answer: the runner falls back');
        ok('a reply that never comes is a timeout, as before, never a refusal');
    }

    // --- Stop pressed before the turn has an id is still a soft stop ------------------
    {
        const r = runner('interrupt');
        delayTurnReply(r, 400);
        r.send('sleep 60');
        await until(() => sent('turn/start').length === 1, 5000, 'the turn to be asked for');
        assert.strictEqual(r.adapter.turnId, null, 'its reply is held back');
        const out = await r.stop();
        assert.strictEqual(out.how, 'soft', 'stopped by request, not by signal');
        const { thread, turn } = recorded('interrupt');
        assert.deepStrictEqual(sent('turn/interrupt').map(m => m.params), [{ threadId: thread, turnId: turn }]);
        await until(() => r.state === 'idle', 5000, 'the interrupted turn to end');
        assert.ok(r.proc, 'the process was kept');
        assert.strictEqual(r.inFlight.length, 0);
        ok('Stop a moment after a send waits for the turn id and stops it softly');
    }

    // --- Steer now mid-command: turn/interrupt, then turn/start with the steer -------
    {
        const r = runner('interrupt');
        r.send('sleep 60');
        await until(() => r._pendingTools.size === 1, 5000, 'the command to start');
        queueDirect(r, 'a', 'b');
        const out = await r.steer('now, instead');
        assert.strictEqual(out.how, 'interrupted');
        await until(() => turnTexts().length === 4 && r.state === 'idle' && !r.queue.length, 8000,
            'the steer and the queue behind it');
        assert.deepStrictEqual(turnTexts(), ['sleep 60', 'now, instead', 'a', 'b'],
            'the steering message is the next turn/start, and the rest follow in order');
        const { thread, turn } = recorded('interrupt');
        assert.deepStrictEqual(sent('turn/interrupt').map(m => m.params), [{ threadId: thread, turnId: turn }],
            'the running turn interrupted by name, once');
        assert.deepStrictEqual(sent('turn/steer'), [], 'not turn/steer, which waits for the command');
        assert.strictEqual(r.inFlight.length, 0, 'nothing left in flight');
        ok('a Codex steer interrupts the turn and sends the message as the next turn/start');

        r.send('and after');
        await until(() => turnTexts().length === 5 && r.state === 'idle', 5000, 'the next message');
        assert.strictEqual(turnTexts().filter(t => t === 'sleep 60').length, 1, 'the interrupted turn is not sent again');
        assert.strictEqual(r.inFlight.length, 0);
        ok('then nothing in flight, the next message delivered, and the interrupted turn not re-sent');
    }

    // --- Steer now a moment after the send -------------------------------------------
    {
        const r = runner('interrupt');
        delayTurnReply(r, 400);
        r.send('sleep 60');
        await until(() => sent('turn/start').length === 1, 5000, 'the turn to be asked for');
        const out = await r.steer('quick correction');
        assert.strictEqual(out.how, 'interrupted', 'not a kill');
        await until(() => turnTexts().length === 2 && r.state === 'idle', 8000, 'the steer');
        assert.deepStrictEqual(turnTexts(), ['sleep 60', 'quick correction']);
        assert.strictEqual(r.inFlight.length, 0);
        ok('a Codex steer a moment after the send waits for the turn id rather than killing');
    }
})().then(() => finish(0)).catch((err) => {
    console.error(err && err.stack || err);
    finish(1);
});

async function finish(code) {
    for (const r of made) {
        try { await r.stop({ hard: true }); } catch { /* gone */ }
    }
    await sleep(200);
    fs.rmSync(root, { recursive: true, force: true });
    if (!code) console.log(`\n${pass} codex-steer checks passed`);
    process.exit(code);
}
