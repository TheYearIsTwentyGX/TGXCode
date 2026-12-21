'use strict';

// Steer now — Runner#steer and Runner#promote in bridge/runner.js.
//
// The runner test's three assertions, against the one action that ends a turn
// *and keeps the queue*: nothing is left in flight; the next message is actually
// delivered; the interrupted turn is not delivered again. And the two that are
// this feature: the steering message is the very next turn the CLI is handed, and
// everything that was waiting behind it follows in the order it was written.
//
// The stub `claude` here differs from test/runner.test.js's in the one place that
// matters: it *answers* an interrupt. The real CLI, asked to interrupt with
// `cancel_queued`, sweeps the messages it was holding for the turn (each a
// `cancelled` lifecycle frame) and ends the turn with a `result`. runner.test.js's
// stub only acknowledges the request, which is all a Stop needs; a steer is
// carried by what follows it. Every turn read is logged, and so is every
// interrupt and every answer to a card, which is how "delivered once, in order"
// is told from "delivered" — and a steer that went out as a card's answer from
// one that went out as a turn.
//
// It also writes a transcript, one line per turn, so the kill-and-restart path
// can be checked for the thing that would go wrong there: a process killed in
// the middle of a line, and the next process gluing its first line to the torn
// one. That line is the steering message.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'steer-test-'));
const stub = path.join(root, 'fake-claude.js');
const logFile = path.join(root, 'turns.ndjson');
const projects = path.join(root, 'projects');
fs.mkdirSync(path.join(projects, 'proj'), { recursive: true });

const STUB = `#!${process.execPath}
'use strict';
const readline = require('readline');
const fs = require('fs');
const path = require('path');
const argv = process.argv.slice(2);
const at = (f) => { const i = argv.indexOf(f); return i < 0 ? null : argv[i + 1]; };
const sessionId = at('--session-id') || at('--resume') || 'stub';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const LOG = process.env.FAKE_CLAUDE_LOG;
const log = (o) => LOG && fs.appendFileSync(LOG, JSON.stringify({ pid: process.pid, ...o }) + '\\n');
const transcript = path.join(process.env.FAKE_CLAUDE_PROJECTS, 'proj', sessionId + '.jsonl');
const record = (o) => fs.appendFileSync(transcript, JSON.stringify(o) + '\\n');

// Killed while writing a line: the half that made it to disk, no newline, and
// then nothing — SIGTERM ignored, so it takes the SIGKILL that follows.
process.on('SIGTERM', () => {
    fs.appendFileSync(transcript, '{"type":"assistant","message":{"content":[{"type":"te');
    log({ torn: true });
});

out({ type: 'system', subtype: 'init', session_id: sessionId, cwd: process.cwd(),
      model: 'stub', tools: [], slash_commands: [] });

// The command queue is on from the first line, as a current build's is.
let running = null;          // the turn in progress: {m, timer, lazy}
const held = [];             // messages written mid-turn, waiting for the fold
const seen = new Set();      // every uuid handed to this process
const life = (uuid, state) => uuid && out({ type: 'command_lifecycle',
    command_uuid: uuid, state, uuid: 'lc-' + Math.random(), session_id: sessionId });
const textOf = (m) => (m.message.content || [])
    .filter(b => b.type === 'text').map(b => b.text).join('\\n');
const result = (text, subtype = 'success') => out({ type: 'result', subtype, is_error: false,
    result: text, duration_ms: 1, num_turns: 1, total_cost_usd: 0, session_id: sessionId });

function end(text, subtype) {
    if (running && running.timer) clearTimeout(running.timer);
    const was = running;
    running = null;
    result(text, subtype);
    // An interrupted turn's own command is reported cancelled, after its result.
    if (was) life(was.m.uuid, subtype === 'error_during_execution' ? 'cancelled' : 'completed');
    const next = held.shift();
    if (next) onUser(next);
}

// The order 2.1.333 was measured to use (docs: the PR's live check): the held
// messages' \`cancelled\` frames, then the answer to the interrupt, then the
// tool's rejection and the interrupted marker, then the \`result\`, then
// \`cancelled\` for the interrupted turn's own command.
function interrupt(answer) {
    if (!running) return answer();
    // cancel_queued: everything held for this turn goes with it.
    for (const h of held.splice(0)) life(h.uuid, 'cancelled');
    answer();
    log({ interrupted: textOf(running.m) });
    record({ type: 'user', message: { content: '[Request interrupted by user for tool use]' } });
    end('interrupted', 'error_during_execution');
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.type === 'control_request') {
        const req = m.request || {};
        const answer = (response = {}) => out({ type: 'control_response',
            response: { subtype: 'success', request_id: m.request_id, response } });
        if (req.subtype === 'interrupt') {
            // What the interrupt asked for, so a case can tell Steer now's
            // (background tasks spared) from Stop's.
            log({ interruptReq: { cancel_queued: req.cancel_queued === true,
                spare: req.spare_background_tasks === true } });
            // LAZY: a CLI slow to get to the request — long enough for a bridge
            // to restart in between.
            const lazy = running && running.lazy;
            const go = () => interrupt(answer);
            return lazy ? setTimeout(go, 400) : go();
        }
        if (req.subtype === 'cancel_async_message') {
            const i = held.findIndex(h => h.uuid === req.message_uuid);
            if (i >= 0) { held.splice(i, 1); life(req.message_uuid, 'cancelled'); }
            return answer({ cancelled: i >= 0 });
        }
        return answer();
    }
    if (m.type === 'control_response' && m.response && m.response.request_id === 'ask1') {
        const r = m.response.response || {};
        log({ answer: r.behavior, message: r.message || null });
        record({ type: 'user', message: { content: [{ type: 'tool_result', content: r.message || 'ok' }] } });
        // The turn carries on with the answer in hand, and ends.
        return setTimeout(() => end('answered:' + r.behavior), 50);
    }
    if (m.type !== 'user') return;
    // The CLI remembers every uuid it has been handed and ignores a line that
    // repeats one — no frame, no turn. Measured on 2.1.333: a message cancelled
    // by an interrupt and re-sent under its old uuid simply vanished.
    if (seen.has(m.uuid)) { log({ dropped: textOf(m) }); return; }
    seen.add(m.uuid);
    if (running) { held.push(m); life(m.uuid, 'queued'); return; }
    onUser(m);
}).on('close', () => {
    // A DEAF turn does not notice its stdin closing either. The kill path closes
    // it and then signals; a stub that left on the EOF could be gone before the
    // SIGTERM was handled, with no torn line behind it.
    if (!(running && running.deaf)) process.exit(0);
});

function onUser(m) {
    const text = textOf(m);
    life(m.uuid, 'queued');
    life(m.uuid, 'started');
    log({ text, files: (m.message.content || []).filter(b => b.type !== 'text').length });
    record({ type: 'user', message: { content: text } });
    running = { m, timer: null, lazy: /\\bLAZY\\b/.test(text), deaf: /\\bdeaf\\b/.test(text) };
    // A tool call that runs until interrupted, or for the given milliseconds.
    const tools = /\\bTOOLS(\\d+)\\b/.exec(text);
    if (tools) {
        out({ type: 'assistant', message: { role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu-' + m.uuid, name: 'Bash', input: { command: 'make' } }] } });
        running.timer = setTimeout(() => {
            out({ type: 'user', message: { role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 'tu-' + m.uuid, content: 'ok' }] } });
            end(text);
        }, Number(tools[1]));
        return;
    }
    // Writing, with no tool: what a hand-over can never reach.
    if (/\\bHANG\\b/.test(text)) {
        return out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } });
    }
    if (/\\bASK\\b/.test(text)) {
        const tool = /\\bPLAN\\b/.test(text) ? 'ExitPlanMode' : 'Write';
        return setTimeout(() => out({ type: 'control_request', request_id: 'ask1',
            request: { subtype: 'can_use_tool', tool_name: tool,
                input: tool === 'Write' ? { file_path: 'x' } : { plan: 'the plan' }, tool_use_id: 'tu1' } }), 100);
    }
    end(text);
}
`;

fs.writeFileSync(stub, STUB, { mode: 0o755 });

process.env.TGXCODE_CLAUDE_BIN = stub;
process.env.FAKE_CLAUDE_LOG = logFile;
process.env.FAKE_CLAUDE_PROJECTS = projects;
// The adapter's sealTranscript looks here, and config reads it at load.
process.env.TGXCODE_PROJECTS_DIR = projects;
// Not 45888, and never reached.
process.env.TGXCODE_PORT = '45947';

const { Runner, RunnerPool } = require('../bridge/runner.js');
const hostClient = require('../bridge/host-client.js');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const reset = () => fs.rmSync(logFile, { force: true });

function log() {
    if (!fs.existsSync(logFile)) return [];
    return fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
}
/** Every turn the stub was handed, in order. */
const turns = () => log().filter(l => l.text !== undefined).map(l => l.text);
const interrupts = () => log().filter(l => l.interrupted !== undefined);
/** What each interrupt request asked: `{cancel_queued, spare}`. */
const interruptReqs = () => log().filter(l => l.interruptReq).map(l => l.interruptReq);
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

function runner(opts = {}) {
    const r = new Runner({ sessionId: randomUUID(), cwd: root, isNew: true, ...opts });
    r.hasViewer = () => true;
    made.push(r);
    return r;
}

/** Waiting, as queue entries, without the hand-over: they stay ours until the turn ends. */
function queueDirect(r, ...texts) {
    for (const text of texts) {
        r.queue.push({ id: `t${Math.random()}`, uuid: randomUUID(), text, at: Date.now(), attachments: [] });
    }
    r._queueChanged();
}

/**
 * The invariants once a case has come to rest: nothing in flight, nothing
 * waiting, and a message sent now is the next turn and is answered.
 */
async function settlesAndDelivers(r, what) {
    assert.deepStrictEqual(log().filter(l => l.dropped !== undefined), [],
        `${what}: no message was re-sent under a uuid the CLI had already seen`);
    await until(() => r.state === 'idle' && !r.queue.length, 5000, `${what} to come to rest`);
    assert.strictEqual(r.inFlight.length, 0, `${what}: nothing may be left in flight`);
    const n = turns().length;
    r.send(`after ${what}`);
    await until(() => r.lastResultText === `after ${what}`, 5000, `the message after ${what}`);
    assert.strictEqual(turns().length, n + 1, `${what}: the next message is delivered once`);
    assert.strictEqual(r.inFlight.length, 0);
}

(async () => {
    // --- mid-tool: the running tool is cut short and the steer is next -----------------------
    // The case the feature exists for: one long tool call, a message that would have
    // waited for it, and two more queued behind — one handed to the CLI already.
    {
        reset();
        const r = runner();
        r.send('TOOLS60000 build');
        await until(() => r._pendingTools.size === 1, 5000, 'the tool to start');
        r.send('handed one');
        assert.strictEqual(r.queue[0].handed, true, 'a message sent mid-tool is handed to the CLI');
        queueDirect(r, 'waiting two');
        const out = await r.steer('stop, wrong file');
        assert.strictEqual(out.how, 'interrupted');
        assert.strictEqual(out.merged, false);
        await until(() => turns().length >= 4, 5000, 'the steer and the queue behind it');
        assert.deepStrictEqual(turns(), ['TOOLS60000 build', 'stop, wrong file', 'handed one', 'waiting two'],
            'the steering message is the next turn, and the rest follow in order');
        assert.strictEqual(interrupts().length, 1, 'one interrupt');
        assert.deepStrictEqual(interruptReqs(), [{ cancel_queued: true, spare: true }],
            'Steer now leaves background subagents and commands running');
        ok('a steer mid-tool interrupts the tool and is the next turn');
        ok('and its interrupt spares background tasks');
        ok('a message already handed to the CLI is reclaimed, not lost, and keeps its place');
        await settlesAndDelivers(r, 'a steer mid-tool');
        assert.strictEqual(turns().filter(t => t === 'TOOLS60000 build').length, 1,
            'the interrupted turn is not sent again');
        ok('nothing in flight, the next message delivered, the interrupted turn not re-sent');
    }

    // --- writing, no tool: the case hand-over can never reach --------------------------------
    {
        reset();
        const r = runner();
        r.send('HANG thinking aloud');
        await until(() => r.state === 'busy' && turns().length === 1, 5000, 'the turn');
        queueDirect(r, 'later');
        r.send('also later');
        assert.ok(!r.queue.some(q => q.handed), 'no tool is running, so nothing is handed over');
        const out = await r.steer('change of plan');
        assert.strictEqual(out.how, 'interrupted');
        await until(() => turns().length === 4, 5000, 'the steer and the queue');
        assert.deepStrictEqual(turns(), ['HANG thinking aloud', 'change of plan', 'later', 'also later']);
        await settlesAndDelivers(r, 'a steer while writing');
        ok('a steer while the model only writes interrupts it, and the queue follows in order');
    }

    // --- steering twice before the first one lands: one turn ---------------------------------
    {
        reset();
        const r = runner();
        r.send('LAZY TOOLS60000 slow to interrupt');
        await until(() => r._pendingTools.size === 1, 5000, 'the tool');
        queueDirect(r, 'queued');
        const first = r.steer('first thought');
        const second = r.steer('second thought');
        const [a, b] = await Promise.all([first, second]);
        assert.strictEqual(a.merged, false);
        assert.strictEqual(b.merged, true, 'the second joined the first');
        assert.strictEqual(a.entry.id, b.entry.id, 'one message, one id');
        await until(() => turns().length === 3, 5000, 'the merged steer and the queue');
        assert.deepStrictEqual(turns(), ['LAZY TOOLS60000 slow to interrupt',
            'first thought\n\nsecond thought', 'queued']);
        assert.strictEqual(interrupts().length, 1, 'one interrupt for both');
        await settlesAndDelivers(r, 'a double steer');
        ok('two steers before the first is written go as one turn, in order, after one interrupt');
    }

    // --- a steer after the first one went out interrupts that turn ---------------------------
    {
        reset();
        const r = runner();
        r.send('TOOLS60000 one');
        await until(() => r._pendingTools.size === 1, 5000, 'the tool');
        await r.steer('TOOLS60000 two');
        await until(() => turns().length === 2 && r._pendingTools.size === 1, 5000, 'the steering turn to run');
        await r.steer('three');
        await until(() => turns().length === 3, 5000, 'the second steer');
        assert.deepStrictEqual(turns(), ['TOOLS60000 one', 'TOOLS60000 two', 'three']);
        assert.strictEqual(interrupts().length, 2);
        await settlesAndDelivers(r, 'a steer of a steer');
        ok('a steer after the first one went out interrupts the turn it started');
    }

    // --- promoting a chip ------------------------------------------------------------------
    {
        reset();
        const r = runner();
        r.send('HANG busy');
        await until(() => r.state === 'busy' && turns().length === 1, 5000, 'the turn');
        queueDirect(r, 'a', 'b', 'c');
        const c = r.queue.find(q => q.text === 'c');
        const out = await r.promote(c.id);
        assert.strictEqual(out.how, 'interrupted');
        assert.strictEqual(out.entry.id, c.id, 'the same message, moved');
        await until(() => turns().length === 4, 5000, 'the queue');
        assert.deepStrictEqual(turns(), ['HANG busy', 'c', 'a', 'b'],
            'the promoted message first, the others in their order');
        assert.strictEqual(await r.promote('q-not-there'), null);
        await settlesAndDelivers(r, 'a promote');
        ok('promoting a chip interrupts and sends it next; the rest keep their order');
    }

    // --- a promoted chip that was handed to the CLI is taken back first ----------------------
    {
        reset();
        const r = runner();
        r.send('TOOLS60000 work');
        await until(() => r._pendingTools.size === 1, 5000, 'the tool');
        r.send('x');
        r.send('y');
        assert.ok(r.queue.every(q => q.handed));
        const y = r.queue.find(q => q.text === 'y');
        const out = await r.promote(y.id);
        assert.strictEqual(out.how, 'interrupted');
        await until(() => turns().length === 3, 5000, 'the queue');
        assert.deepStrictEqual(turns(), ['TOOLS60000 work', 'y', 'x']);
        await settlesAndDelivers(r, 'a promoted hand-over');
        ok('a handed message promoted is withdrawn from the CLI, then sent next');
    }

    // --- a card waiting on the user: answered with the words, nothing interrupted ------------
    {
        reset();
        const r = runner();
        const resolved = [];
        r.on('permission-resolved', (p) => resolved.push(p.outcome));
        r.send('ASK write it');
        await until(() => r.pendingPermission, 5000, 'the card');
        queueDirect(r, 'queued behind');
        const out = await r.steer('use y.txt instead');
        assert.strictEqual(out.how, 'denied');
        assert.deepStrictEqual(resolved, ['steered']);
        await until(() => answers().length === 1, 5000, 'the answer');
        assert.deepStrictEqual(answers().map(a => [a.answer, a.message]),
            [['deny', 'The user turned this down and said: use y.txt instead']]);
        assert.strictEqual(interrupts().length, 0, 'nothing was interrupted');
        await until(() => turns().length === 2, 5000, 'the queue');
        assert.deepStrictEqual(turns(), ['ASK write it', 'queued behind'],
            'the steer is not also sent as a turn; the queue goes after the turn ends');
        await settlesAndDelivers(r, 'a steer at a card');
        ok('a steer at a pending card denies it with the message, interrupts nothing, keeps the queue');
    }

    // --- plan mode: a plan card is revised by a steer, and the mode stays --------------------
    {
        reset();
        const r = runner({ permissionMode: 'plan' });
        r.send('ASK PLAN plan it');
        await until(() => r.pendingPermission, 5000, 'the plan card');
        assert.strictEqual(r.pendingPermission.kind, 'plan');
        const out = await r.steer('smaller, please');
        assert.strictEqual(out.how, 'denied');
        await until(() => answers().length === 1, 5000, 'the answer');
        assert.deepStrictEqual(answers().map(a => a.message), ['smaller, please'],
            'a plan is revised with the words alone, as Revise does');
        assert.strictEqual(r.permissionMode, 'plan', 'still planning');
        // And in plan mode with no card: an ordinary steer, still in plan mode.
        await until(() => r.state === 'idle', 5000, 'the turn to end');
        r.send('HANG researching');
        await until(() => r.state === 'busy' && turns().length === 2, 5000, 'the turn');
        assert.strictEqual((await r.steer('look at b instead')).how, 'interrupted');
        await until(() => turns().length === 3, 5000, 'the steer');
        assert.strictEqual(r.permissionMode, 'plan');
        await settlesAndDelivers(r, 'a steer in plan mode');
        ok('in plan mode a steer revises a plan card, or interrupts, and the mode is kept');
    }

    // --- a card, and files: the words cannot carry them, so decline and interrupt ------------
    {
        reset();
        const r = runner();
        r.send('ASK write it');
        await until(() => r.pendingPermission, 5000, 'the card');
        const shot = path.join(root, 'shot.png');
        fs.writeFileSync(shot, Buffer.from('89504e470d0a1a0a', 'hex'));
        const out = await r.steer('look at this', [{ path: shot, name: 'shot.png', relPath: 'shot.png', mediaType: 'image/png' }]);
        assert.strictEqual(out.how, 'interrupted');
        await until(() => answers().length === 1 && turns().length === 2, 5000, 'the decline and the steer');
        assert.strictEqual(answers()[0].answer, 'deny');
        assert.ok(turns()[1].startsWith('look at this') && turns()[1].includes('shot.png'),
            'the steer goes as a turn, with its file');
        await settlesAndDelivers(r, 'a steer with files at a card');
        ok('a steer with files at a card declines it, then interrupts and sends the files as a turn');
    }

    // --- idle: it is Send --------------------------------------------------------------------
    {
        reset();
        const r = runner();
        r.send('one');
        await until(() => r.state === 'idle' && r.lastResultText === 'one', 5000, 'the turn');
        const out = await r.steer('two');
        assert.strictEqual(out.how, 'sent');
        await until(() => r.lastResultText === 'two', 5000, 'the steer');
        assert.strictEqual(interrupts().length, 0);
        await settlesAndDelivers(r, 'an idle steer');
        ok('steering an idle session is Send');
    }

    // --- held: a hold decides, steering or not -----------------------------------------------
    {
        reset();
        const r = runner();
        r.send('one');
        await until(() => r.state === 'idle', 5000, 'the turn');
        let held = true;
        r.holdQueue = () => held;
        r.heldWhy = () => (held ? 'budget' : null);
        queueDirect(r, 'held a');
        const out = await r.steer('held steer');
        assert.strictEqual(out.how, 'queued', 'nothing went out');
        assert.strictEqual(r.status().held, 'budget', 'and status says why');
        assert.deepStrictEqual(r.status().queue.map(q => [q.text, q.steer]),
            [['held steer', true], ['held a', false]]);
        await sleep(200);
        assert.deepStrictEqual(turns(), ['one'], 'the hold holds');
        held = false;
        r._flushQueue();   // what pool.release does
        await until(() => turns().length === 3, 5000, 'the queue once let go');
        assert.deepStrictEqual(turns(), ['one', 'held steer', 'held a']);
        assert.strictEqual(r.status().held, null);
        await settlesAndDelivers(r, 'a held steer');
        ok('a held queue stays held; the steer is first when it goes, and status says why it waits');
    }

    // --- the interrupt does not land: killed, restarted, steer first, transcript sealed ------
    {
        reset();
        const r = runner();
        r.send('TOOLS60000 deaf');
        await until(() => r._pendingTools.size === 1, 5000, 'the tool');
        const pid1 = r.proc.pid;
        queueDirect(r, 'behind');
        // This process timed out on an interrupt before: the next goes straight
        // to the signal path, exactly as a timeout this time would.
        r._interruptTimedOut = true;
        const failed = [];
        r.on('failed', (f) => failed.push(f));
        const out = await r.steer('now, please');
        assert.strictEqual(out.how, 'killed');
        await until(() => turns().length === 3, 8000, 'the restarted process to take the queue');
        assert.deepStrictEqual(turns(), ['TOOLS60000 deaf', 'now, please', 'behind']);
        assert.deepStrictEqual(failed, [], 'nothing was handed back to the composer');
        const pids = new Set(log().filter(l => l.text !== undefined).map(l => l.pid));
        assert.strictEqual(pids.size, 2, 'a fresh process took it');
        assert.ok(pids.has(pid1), 'the first process read the turn that was killed');
        assert.ok(log().some(l => l.torn), 'the stub was killed mid-line');
        ok('an interrupt that does not land kills the process and restarts it with the queue, steer first');

        // The transcript: the torn line on its own, and every line after it whole.
        const file = path.join(projects, 'proj', `${r.sessionId}.jsonl`);
        const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
        const parsed = lines.map(l => { try { return JSON.parse(l); } catch { return null; } });
        assert.strictEqual(parsed.filter(p => p === null).length, 1, 'only the torn line is unreadable');
        assert.ok(lines.some(l => l.startsWith('{"type":"assistant"') && !l.endsWith('}')), 'and it is the torn one');
        const said = parsed.filter(Boolean).map(p => p.message && p.message.content);
        assert.ok(said.includes('now, please'), 'the steering message is a whole line the next resume reads');
        assert.ok(said.includes('behind'));
        ok('the restart seals the torn transcript line, so the steering message is not glued to it');

        await settlesAndDelivers(r, 'a kill and restart');
        assert.strictEqual(turns().filter(t => t === 'TOOLS60000 deaf').length, 1, 'the killed turn is not re-sent');
        ok('after the restart nothing is in flight, the next message goes, the killed turn is not re-sent');
    }

    // --- Stop still hands the queue back, steering message included --------------------------
    {
        reset();
        const r = runner();
        r.send('LAZY HANG long');
        await until(() => r.state === 'busy' && turns().length === 1, 5000, 'the turn');
        queueDirect(r, 'q');
        const steering = r.steer('steer');
        const out = await r.stop();
        assert.deepStrictEqual(out.dropped.map(q => q.text), ['steer', 'q'], 'Stop means stop');
        await steering;
        assert.ok(interruptReqs().some(q => q.spare === false),
            'a Stop that does not ask to spare background tasks does not');
        await settlesAndDelivers(r, 'a stop during a steer');
        assert.deepStrictEqual(turns().slice(0, 1), ['LAZY HANG long']);
        assert.ok(!turns().includes('steer'), 'the stopped steer is not sent');
        ok('Stop during a steer drops the queue to the composer, steering message included');
    }

    // --- Stop that spares background tasks: the desktop's ---------------------------------------
    {
        reset();
        const r = runner();
        r.send('HANG long');
        await until(() => r.state === 'busy' && turns().length === 1, 5000, 'the turn');
        const out = await r.stop({ spareBackground: true });
        assert.strictEqual(out.how, 'soft');
        assert.deepStrictEqual(interruptReqs(), [{ cancel_queued: true, spare: true }]);
        await settlesAndDelivers(r, 'a stop that spares background tasks');
        ok('stop({spareBackground}) asks the interrupt to leave background tasks running');
    }

    // --- reorder cannot move a steering message off the front ---------------------------------
    {
        reset();
        const r = runner();
        r.send('one');
        await until(() => r.state === 'idle', 5000, 'the turn');
        r.holdQueue = () => true;
        queueDirect(r, 'a', 'b');
        await r.steer('s');
        const ids = r.queue.map(q => q.id);
        r.reorder([ids[2], ids[1], ids[0]]);
        assert.deepStrictEqual(r.queue.map(q => q.text), ['s', 'b', 'a']);
        r.holdQueue = () => false;
        r.queue.length = 0;
        r._queueChanged();
        ok('a reorder keeps the steering message first');
    }

    // --- a bridge restart in the middle of a steer --------------------------------------------
    // The interrupt is on its way when the bridge goes; the next one adopts the
    // process, reads the cancel and the result from what the host kept, and sends
    // the steer and then the reclaimed message — from the note's `steer` and
    // `reclaim`, which is the only place either is written down.
    {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-'));
        made.dir = dir;
        const up = await hostClient.ensureHost({ socketPath: path.join(dir, 'h.sock'),
            logFile: path.join(dir, 'host.log') });
        assert.ok(up, 'a session host for this case');
        hostPid = hostClient.status().pid;

        reset();
        const id = randomUUID();
        const b1 = new RunnerPool();
        b1.hasViewer = () => true;
        pools.push(b1);
        const r1 = b1.ensure(id, { cwd: root, isNew: true });
        r1.send('LAZY TOOLS60000 work');
        await until(() => r1._pendingTools.size === 1, 5000, 'the tool');
        assert.ok(r1.proc.hosted, 'the process is in the host');
        r1.send('handed');
        assert.ok(r1.queue[0].handed);
        const steering = r1.steer('steer across');
        assert.strictEqual(b1.shutdown().held, 1);
        await steering;

        await sleep(700);   // the interrupt lands with nobody listening

        const b2 = new RunnerPool();
        b2.hasViewer = () => true;
        pools.push(b2);
        assert.strictEqual(await b2.adoptHeld(), 1);
        const r2 = b2.get(id);
        await until(() => turns().length === 3, 5000, 'the steer and the reclaimed message');
        assert.deepStrictEqual(turns(), ['LAZY TOOLS60000 work', 'steer across', 'handed']);
        assert.strictEqual(new Set(log().filter(l => l.text !== undefined).map(l => l.pid)).size, 1,
            'the same process throughout');
        await settlesAndDelivers(r2, 'a steer across a restart');
        ok('a bridge restart mid-steer: the next bridge sends the steer, then the reclaimed message');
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
    if (made.dir) fs.rmSync(made.dir, { recursive: true, force: true });
    await sleep(200);
    fs.rmSync(root, { recursive: true, force: true });
    if (!code) console.log(`\n${pass} steer checks passed`);
    process.exit(code);
}
