'use strict';

// The runner's message accounting — bridge/runner.js.
//
// No bridge needed, and no real `claude`: CLAUDE_BIN comes from
// TGXCODE_CLAUDE_BIN, so a stub script standing in for the CLI is enough
// to drive the whole state machine. It has to be set *before* the module is
// required, because the constant is destructured at load.
//
// This file exists because of one bug and the shape of it. `inFlight` is both the
// record of the turn being answered and the gate in `_flushQueue` — while
// anything is in it, nothing is written. Two exit paths used to leave it
// populated, and the result was a session that accepted a message, drew a chip
// for it, reported `idle`, and never sent it. Nothing threw, nothing logged, and
// the runner looked healthy from every angle; the user saw a turn that was slow
// forever. That is the failure mode worth a test: the ones that are invisible.
//
// So the assertions come in threes. `inFlight.length` is the invariant; a message
// actually reaching the stub is the symptom, because the invariant could be
// satisfied by a fix that quietly drops the text instead of sending it; and the
// stub's log is what catches a fix that sends the message *twice*, which is the
// other way to get this wrong and the one that looks like success.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-test-'));
const stub = path.join(root, 'fake-claude.js');
const logFile = path.join(root, 'turns.ndjson');

// Speaks just enough stream-json to move the runner between states: `system/init`
// on start, a `control_response` to anything asked of it (so `initialize` and
// `interrupt` never wait out the 8s timeout), and per user turn either a `result`
// or, for HANG, an assistant block and then silence. Every turn it reads is
// appended to a log, which is the only way to tell "delivered once" from
// "delivered twice" or "never delivered".
//
// Shebanged with process.execPath rather than `node`: a login shell on this
// machine has no node on PATH, which is the same reason bridge/launch.sh exists.
const STUB = `#!${process.execPath}
'use strict';
const readline = require('readline');
const fs = require('fs');
const argv = process.argv.slice(2);
const at = (f) => { const i = argv.indexOf(f); return i < 0 ? null : argv[i + 1]; };
// A fork is written under a new id, and \`system/init\` is where the runner learns
// it — so the stub mints one, the way the CLI does, or \`forked\` never fires.
const sessionId = argv.includes('--fork-session')
    ? require('crypto').randomUUID()
    : (at('--session-id') || at('--resume') || 'stub');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const LOG = process.env.FAKE_CLAUDE_LOG;

// A cut at an entry that is not there, refused the way 2.1.284 refuses it: a line on
// stderr and exit 1, before any init.
const cutAt = argv.find(a => a.startsWith('--resume-session-at='));
if (cutAt && cutAt.endsWith('=00000000-0000-4000-8000-000000000000')) {
    process.stderr.write('No message found with message.uuid of: '
        + cutAt.split('=')[1] + '\\n');
    process.exit(1);
}

out({ type: 'system', subtype: 'init', session_id: sessionId, cwd: process.cwd(),
      model: 'stub', tools: [], slash_commands: [] });

// The command queue, for the cases about handing messages to a running turn. Off
// until a TOOLS turn arrives — so every case before those drives a build with no
// queue, which is the fallback — and sticky for the process after that, as a real
// build's is from its first line. A TOOLS turn is one tool call lasting the given
// milliseconds; whatever arrived while it ran is folded in when it ends, exactly
// as 2.1.280 does, and logged with \`folded: true\` so a case can tell a fold from a
// turn of its own.
let lc = false, running = false;
const held = [];
const life = (uuid, state) => lc && uuid && out({ type: 'command_lifecycle',
    command_uuid: uuid, state, uuid: 'lc-' + Math.random(), session_id: sessionId });
const textOf = (m) => (m.message.content || [])
    .filter(b => b.type === 'text').map(b => b.text).join('\\n');
const log = (m, extra = {}) => LOG && fs.appendFileSync(LOG,
    JSON.stringify({ text: textOf(m), pid: process.pid, argv, ...extra }) + '\\n');

function toolTurn(m, ms) {
    running = true;
    life(m.uuid, 'queued');
    life(m.uuid, 'started');
    log(m);
    out({ type: 'assistant', message: { role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu-' + m.uuid, name: 'Bash', input: { command: 'sleep' } }] } });
    setTimeout(() => {
        const folded = held.splice(0);
        for (const f of folded) { life(f.uuid, 'started'); log(f, { folded: true }); }
        out({ type: 'user', message: { role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu-' + m.uuid, content: 'ok' }] } });
        setTimeout(() => {
            for (const f of folded) life(f.uuid, 'completed');
            out({ type: 'result', subtype: 'success', is_error: false,
                result: folded.length ? 'folded:' + folded.map(textOf).join('|') : textOf(m),
                duration_ms: 1, num_turns: 1, total_cost_usd: 0, session_id: sessionId });
            life(m.uuid, 'completed');
            running = false;
            // Anything that came in after the fold is the next turn, on its own.
            const next = held.shift();
            if (next) onUser(next);
        }, 50);
    }, ms);
}

// A Code Mode script waiting on a subagent it called in the foreground, the way
// 2.1.337 reports one: \`task_started\` with \`is_backgrounded: false\` on the
// script's \`toolu_cc_\` id, beside a long foreground command the script also
// waits on. The script ends when its subagent is moved to the background
// (\`background_tasks\`, answered below) or after the given milliseconds, and
// whatever was handed over meanwhile is folded in then.
let script = null;
function fgAgentTurn(m, ms) {
    running = true;
    life(m.uuid, 'queued');
    life(m.uuid, 'started');
    log(m);
    out({ type: 'assistant', message: { role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_repl', name: 'REPL', input: { code: 'await tools.Agent({})' } }] } });
    out({ type: 'system', subtype: 'task_started', task_id: 'fg-agent', task_type: 'local_agent',
        tool_use_id: 'toolu_cc_agent1', is_backgrounded: false, session_id: sessionId });
    out({ type: 'system', subtype: 'task_started', task_id: 'fg-shell', task_type: 'local_bash',
        tool_use_id: 'toolu_cc_shell1', is_backgrounded: false, session_id: sessionId });
    script = { m, timer: setTimeout(() => endScript('report'), ms) };
}
function endScript(how) {
    if (!script) return;
    const { m, timer } = script;
    script = null;
    clearTimeout(timer);
    const folded = held.splice(0);
    for (const f of folded) { life(f.uuid, 'started'); log(f, { folded: true }); }
    out({ type: 'user', message: { role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_repl', content: how }] } });
    setTimeout(() => {
        for (const f of folded) life(f.uuid, 'completed');
        out({ type: 'result', subtype: 'success', is_error: false,
            result: how + (folded.length ? ':' + folded.map(textOf).join('|') : ''),
            duration_ms: 1, num_turns: 1, total_cost_usd: 0, session_id: sessionId });
        life(m.uuid, 'completed');
        running = false;
    }, 30);
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.type === 'control_request') {
        const req = m.request || {};
        let response = {};
        // Every control request, in order, for the cases about which comes first.
        if (LOG) fs.appendFileSync(LOG + '.req', JSON.stringify(req) + '\\n');
        if (req.subtype === 'interrupt' && script) setTimeout(() => endScript('interrupted'), 10);
        // A background task stopped on request ends as the CLI's do: a
        // notification saying \`killed\`.
        if (req.subtype === 'stop_task') {
            setTimeout(() => out({ type: 'system', subtype: 'task_notification', task_id: req.task_id,
                status: 'killed', summary: 'stopped', session_id: sessionId }), 20);
        }
        if (LOG && req.subtype === 'set_permission_mode') {
            fs.appendFileSync(LOG + '.ctl', JSON.stringify({ pid: process.pid, mode: req.mode }) + '\\n');
        }
        if (req.subtype === 'background_tasks') {
            if (LOG) fs.appendFileSync(LOG + '.bg', JSON.stringify({ tool_use_id: req.tool_use_id }) + '\\n');
            const found = !!script && req.tool_use_id === 'toolu_cc_agent1';
            response = { backgrounded: found };
            if (found) {
                out({ type: 'system', subtype: 'task_updated', task_id: 'fg-agent',
                    patch: { is_backgrounded: true }, session_id: sessionId });
                setTimeout(() => endScript('launched'), 20);
                setTimeout(() => out({ type: 'system', subtype: 'task_notification', task_id: 'fg-agent',
                    tool_use_id: 'toolu_cc_agent1', status: 'completed', summary: 'done',
                    session_id: sessionId }), 400);
            }
        }
        if (req.subtype === 'cancel_async_message') {
            const i = held.findIndex(h => h.uuid === req.message_uuid);
            if (i >= 0) { held.splice(i, 1); life(req.message_uuid, 'cancelled'); }
            response = { cancelled: i >= 0 };
        }
        return out({ type: 'control_response',
            response: { subtype: 'success', request_id: m.request_id, response } });
    }
    onUser(m, line);
}).on('close', () => process.exit(0));

function onUser(m) {
    // The answer to an ASK below. The result follows after a pause, so a case can
    // restart the bridge between the answer and the end of the turn.
    if (m.type === 'control_response' && m.response
        && (m.response.request_id === 'ask1' || m.response.request_id === 'ask2')) {
        const how = (m.response.response || {}).behavior;
        return setTimeout(() => out({ type: 'result', subtype: 'success', is_error: false,
            result: 'answered:' + how, duration_ms: 1, num_turns: 1, total_cost_usd: 0,
            session_id: sessionId }), 300);
    }
    if (m.type !== 'user') return;
    const text = textOf(m);
    const tools = /\\bTOOLS(\\d+)\\b/.exec(text);
    if (tools) lc = true;
    if (running) { held.push(m); life(m.uuid, 'queued'); return; }
    if (tools) return toolTurn(m, Number(tools[1]));
    const fg = /\\bFGAGENT(\\d+)\\b/.exec(text);
    if (fg) { lc = true; return fgAgentTurn(m, Number(fg[1])); }
    life(m.uuid, 'queued');
    life(m.uuid, 'started');
    log(m);
    if (/\\bHANG\\b/.test(text)) {
        return out({ type: 'assistant',
            message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } });
    }
    // A tool call that never finishes: the build that is still building.
    if (/\\bOPENTOOL\\b/.test(text)) {
        return out({ type: 'assistant', message: { role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu-open', name: 'Bash', input: { command: 'make' } }] } });
    }
    // Quiet for the given milliseconds mid-turn, then a line and the end: the slow
    // turn that looked stuck and was not.
    const late = /\\bLATE(\\d+)\\b/.exec(text);
    if (late) {
        out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'thinking' }] } });
        return setTimeout(() => {
            out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'back' }] } });
            setTimeout(() => out({ type: 'result', subtype: 'success', is_error: false, result: text,
                duration_ms: 1, num_turns: 1, total_cost_usd: 0, session_id: sessionId }), 50);
        }, Number(late[1]));
    }
    if (/\\bDIE0\\b/.test(text)) { setTimeout(() => process.exit(0), 120); return; }
    // A turn that leaves work running, the way \`run_in_background\` does: the task
    // starts, the turn ends, and the task reports in on its own clock afterwards.
    const bg = /\\bBG(\\d+)\\b/.exec(text);
    if (bg) {
        const task = 'bg-' + Math.random().toString(36).slice(2);
        out({ type: 'system', subtype: 'task_started', task_id: task, task_type: 'local_bash',
            is_backgrounded: true, session_id: sessionId });
        out({ type: 'result', subtype: 'success', is_error: false, result: text,
            duration_ms: 1, num_turns: 1, total_cost_usd: 0, session_id: sessionId });
        setTimeout(() => out({ type: 'system', subtype: 'task_notification', task_id: task,
            status: 'completed', summary: 'done', session_id: sessionId }), Number(bg[1]));
        return;
    }
    // A turn that takes a while: long enough to restart a bridge in the middle of.
    const slow = /\\bSLOW(\\d+)\\b/.exec(text);
    if (slow) {
        return setTimeout(() => out({ type: 'result', subtype: 'success', is_error: false,
            result: text, duration_ms: 1, num_turns: 1, total_cost_usd: 0,
            session_id: sessionId }), Number(slow[1]));
    }
    // A turn that stops to ask, the way a real one blocks on can_use_tool.
    if (/\\bASK\\b/.test(text)) {
        return setTimeout(() => out({ type: 'control_request', request_id: 'ask1',
            request: { subtype: 'can_use_tool', tool_name: 'Write',
                input: { file_path: 'x' }, tool_use_id: 'tu1' } }), 150);
    }
    // A worker filing a report in plan mode, which asks like any MCP call would.
    // The answer is logged, so a case can see it was allowed without a window.
    if (/\\bREPORTASK\\b/.test(text)) {
        return setTimeout(() => out({ type: 'control_request', request_id: 'ask2',
            request: { subtype: 'can_use_tool', tool_name: 'mcp__tgxcode__report_to_orchestrator',
                input: { kind: 'update', text: 'x' }, tool_use_id: 'tu2' } }), 150);
    }
    out({ type: 'result', subtype: 'success', is_error: false, result: text,
          duration_ms: 1, num_turns: 1, total_cost_usd: 0, session_id: sessionId });
}
`;

fs.writeFileSync(stub, STUB, { mode: 0o755 });

process.env.TGXCODE_CLAUDE_BIN = stub;
process.env.FAKE_CLAUDE_LOG = logFile;
// Not 45888, and never actually reached: it only lands in the --mcp-config string
// the stub ignores, and sessionEnv() strips it from the child anyway.
process.env.TGXCODE_PORT = '45939';

const { Runner, RunnerPool, sessionEnv } = require('../bridge/runner.js');
const hostClient = require('../bridge/host-client.js');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** Forget the turns so far, so each case can assert on an exact list. */
const reset = () => fs.rmSync(logFile, { force: true });

/** Every turn the stub has been handed, in order. */
function turns() {
    if (!fs.existsSync(logFile)) return [];
    return fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
}

async function until(fn, ms, what) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        if (fn()) return;
        await sleep(25);
    }
    assert.fail(`timed out after ${ms}ms waiting for ${what}`);
}

function once(emitter, event, ms = 5000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(
            () => reject(new Error(`no "${event}" event within ${ms}ms`)), ms);
        emitter.once(event, (v) => { clearTimeout(timer); resolve(v); });
    });
}

// Tracked so a failed assertion mid-turn cannot leave a stub behind: the runner
// spawns detached, so nothing else would clean them up.
const made = [];
const pools = [];
let hostPid = null;

/**
 * A bridge, as far as the runner is concerned: a pool with a window attached. A
 * restart is `shutdown()` on one of these and `adoptHeld()` on a fresh one, both
 * against the same session host — which is exactly what a new bridge process does,
 * minus the process.
 */
function bridge() {
    // One bridge per host at a time, as in life: whatever the last case left is
    // stopped for real, or the next adoptHeld() would take it over as well. A pool
    // that was already shut down normally has nothing left to stop.
    for (const p of pools) p.shutdown({ force: true });
    const pool = new RunnerPool();
    pool.hasViewer = () => true;
    pools.push(pool);
    return pool;
}
function runner() {
    const r = new Runner({ sessionId: randomUUID(), cwd: root, isNew: true });
    made.push(r);
    return r;
}

// --- the agent's browser: headless only when asked -----------------------
// Playwright MCP is started by `claude` and reads its flags from the environment,
// so this variable is the whole of the setting. `visible` must add nothing, or
// the bridge's own environment could no longer choose for itself.
{
    delete process.env.PLAYWRIGHT_MCP_HEADLESS;
    assert.strictEqual(sessionEnv({ browser: 'headless' }).PLAYWRIGHT_MCP_HEADLESS, 'true');
    assert.ok(!('PLAYWRIGHT_MCP_HEADLESS' in sessionEnv({ browser: 'visible' })));
    assert.ok(!('PLAYWRIGHT_MCP_HEADLESS' in sessionEnv()));
    assert.ok(!('TGXCODE_PORT' in sessionEnv({ browser: 'headless' })), 'the port must still be stripped');
    const pool = new RunnerPool();
    assert.strictEqual(pool.agentBrowser(root), 'visible', 'a pool without a server shows the window');
    pool.shutdown({ force: true });
    ok('sessionEnv sets PLAYWRIGHT_MCP_HEADLESS for headless and nothing for visible');
}

(async () => {
    // --- a hard stop must not swallow the next message --------------------
    // The bug, end to end. Force stop is the ordinary escalation, and killing the
    // CLI mid-turn is the exit that used to leave `inFlight` occupied for good.
    {
        reset();
        const r = runner();
        r.send('HANG one');
        await until(() => turns().length === 1, 5000, 'the stub to read the first turn');
        await r.stop({ hard: true });
        await once(r, 'exit');

        assert.strictEqual(r.state, 'stopped');
        assert.strictEqual(r.inFlight.length, 0,
            'a killed turn must not stay in flight — it is the gate on every later write');
        ok('a hard stop leaves nothing in flight');

        r.send('two');
        await until(() => r.lastResultText === 'two', 8000,
            'the message sent after a hard stop to actually be answered');
        ok('the message sent after a hard stop is delivered');

        assert.deepStrictEqual(turns().map(t => t.text), ['HANG one', 'two'],
            'the stopped turn must not be re-sent: it is already in the transcript');
        ok('and the stopped turn is not re-sent alongside it');

        assert.strictEqual(new Set(turns().map(t => t.pid)).size, 2,
            'the second message should have gone to a second process');
        ok('a fresh process answered it');
    }

    // --- a clean exit hands back what it never answered -------------------
    // `code === 0` was the other leaky branch, and worse: no `failed` fired, and
    // the client only keeps its own copy of a message it was told was *not*
    // queued — so a queued one died in both places at once.
    {
        reset();
        const r = runner();
        r.send('HANG a');
        await until(() => turns().length === 1, 5000, 'the first turn');
        r.send('b');
        assert.strictEqual(r.status().queued, 1, 'the second message should be waiting');

        // Written straight down the pipe rather than through send(), because
        // _flushQueue would hold it behind the turn in flight — and reaching the
        // stub while `inFlight` is occupied is the whole point of the case.
        r.proc.stdin.write(JSON.stringify({
            type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'DIE0' }] },
        }) + '\n');

        const f = await once(r, 'failed');
        assert.strictEqual(f.kind, 'exited');
        assert.ok(f.unsent.includes('b'), 'the queued message has to come back');
        assert.strictEqual(r.queue.length, 0,
            'handed back and still queued would send it twice');
        assert.strictEqual(r.inFlight.length, 0);
        ok('a clean exit hands back the messages it never answered, once');
    }

    // --- an EPIPE on a child's pipes must not take the bridge down --------
    // A broken pipe on a socket does not throw at the call site — `_write`'s
    // try/catch cannot see it — it arrives as an 'error' on the stream. An 'error'
    // with no listener is thrown by EventEmitter itself, and with no
    // uncaughtException handler in this bridge that ends the process and every
    // other session with it.
    //
    // The event is emitted directly rather than raced for. Getting a real EPIPE
    // out of the kernel needs the child dead, the stream not yet destroyed and the
    // pipe buffer full, and which of those is true when depends on the platform —
    // a test that only sometimes reaches the code it is about is worse than no
    // test. This is the same event by the same path, and if nothing is listening
    // the emit throws here and the case fails.
    {
        reset();
        const r = runner();
        r.send('HANG c');
        await until(() => turns().length === 1, 5000, 'the turn to be read');
        const epipe = () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        for (const stream of [r.proc.stdin, r.proc.stdout, r.proc.stderr]) {
            stream.emit('error', epipe());
        }
        assert.strictEqual(r.state, 'busy', 'and it is not mistaken for the turn ending');
        ok('a broken pipe on a child stream is handled, not thrown');
    }

    // --- Stop with no process gives the queue back ------------------------
    // The recovery was itself broken: chips on the composer, Stop pressed, nothing
    // returned, and the UI announcing that it had killed something.
    {
        reset();
        const r = runner();
        r.send('HANG d');
        await until(() => turns().length >= 1, 5000, 'the turn to be read');
        await r.stop({ hard: true });
        await once(r, 'exit');
        assert.strictEqual(r.proc, null, 'the process is gone but the runner is not');

        // Straight onto the queue: with no process there is nothing for send() to
        // flush to, and this is exactly the state a wedged session sat in.
        r.queue.push({ id: 'q999', text: 'still waiting', at: Date.now(), attachments: [] });

        const out = await r.stop();
        assert.strictEqual(out.how, null, 'there was no process to stop');
        assert.deepStrictEqual(out.dropped.map(q => q.text), ['still waiting'],
            'a stop with no process still owes the user what it is holding');
        assert.strictEqual(r.queue.length, 0);
        ok('Stop with no process returns the queue instead of keeping it');
    }

    // --- a message sent mid-tool reaches the running turn -----------------
    // What a terminal does, and the reason _handOver exists. The same three
    // assertions as above, plus the one that is the feature: it is read by the
    // turn that was running — one result, not two — rather than after it.
    {
        reset();
        const r = runner();
        let results = 0;
        r.on('turn-complete', () => results++);
        r.send('TOOLS500 work');
        await until(() => r._pendingTools.size, 5000, 'the tool call to start');
        r.send('also this');
        assert.strictEqual(r.status().queue[0].handed, true,
            'a message sent while a tool runs goes to the turn straight away');
        await until(() => r.lastResultText === 'folded:also this', 5000, 'the fold');
        assert.strictEqual(results, 1, 'read inside the running turn, not as a turn of its own');
        assert.strictEqual(r.inFlight.length, 0);
        assert.strictEqual(r.queue.length, 0);
        assert.strictEqual(r.state, 'idle');
        ok('a message sent during a tool call is folded into the running turn');

        r.send('next');
        await until(() => r.lastResultText === 'next', 5000, 'the message after the fold');
        assert.deepStrictEqual(turns().map(t => [t.text, !!t.folded]),
            [['TOOLS500 work', false], ['also this', true], ['next', false]],
            'each message delivered once, and only the mid-tool one folded');
        ok('and the next message after it is delivered, once');
    }

    // A Code Mode script waiting on a subagent holds the turn until the subagent
    // ends, and the CLI does not move a script's subagent for a queued message
    // as it does one the model called itself. So handing a message over moves it:
    // one `background_tasks` for the subagent, none for the script's foreground
    // command, the script ends on the launch receipt with the message folded in,
    // and a notice says why the script got a receipt.
    {
        reset();
        fs.rmSync(logFile + '.bg', { force: true });
        const r = runner();
        const notices = [];
        r.on('notice', (n) => notices.push(n));
        r.send('FGAGENT5000 script');
        await until(() => r.status().foreground.length === 1, 5000, 'the subagent to show as foreground');
        assert.deepStrictEqual(Object.keys(r.status().foreground[0]).sort(), ['since', 'taskId', 'type']);
        assert.strictEqual(r.status().foreground[0].taskId, 'fg-agent',
            'only the subagent is offered, not the foreground command beside it');
        r.send('a question meanwhile');
        await until(() => r.lastResultText === 'launched:a question meanwhile', 3000,
            'the script to end on the move, with the message folded in');
        const asked = fs.readFileSync(logFile + '.bg', 'utf8').split('\n').filter(Boolean).map(JSON.parse);
        assert.deepStrictEqual(asked, [{ tool_use_id: 'toolu_cc_agent1' }],
            'one move, for the subagent, and none for the shell command');
        assert.deepStrictEqual(notices.map(n => n.kind), ['subagent_backgrounded']);
        assert.strictEqual(r.inFlight.length, 0);
        assert.strictEqual(r.queue.length, 0);
        assert.deepStrictEqual(r.status().foreground, []);
        await until(() => !r.hasBackground, 3000, 'the moved subagent to report in');
        assert.deepStrictEqual(turns().map(t => [t.text, !!t.folded]),
            [['FGAGENT5000 script', false], ['a question meanwhile', true]]);
        ok('a message sent while a script waits on a subagent moves it to the background');
    }

    // The button: the same move, with nothing sent and nothing said.
    {
        reset();
        fs.rmSync(logFile + '.bg', { force: true });
        const r = runner();
        const notices = [];
        r.on('notice', (n) => notices.push(n));
        assert.strictEqual(await r.moveToBackground(), 0, 'nothing to move before the turn');
        r.send('FGAGENT5000 script');
        await until(() => r.status().foreground.length === 1, 5000, 'the subagent to show as foreground');
        assert.strictEqual(await r.moveToBackground({ taskId: 'nope' }), 0, 'an unknown task moves nothing');
        assert.strictEqual(await r.moveToBackground(), 1);
        await until(() => r.lastResultText === 'launched', 3000, 'the script to end on the move');
        assert.deepStrictEqual(notices, [], 'a move the user asked for says nothing more');
        assert.strictEqual(r.inFlight.length, 0);
        await until(() => !r.hasBackground, 3000, 'the moved subagent to report in');
        ok('moveToBackground moves a script\'s foreground subagent on request');
    }

    // Steer now with a script waiting on a subagent: the subagent is moved to
    // the background first, and only then is the turn interrupted, with
    // background tasks spared, so the subagent outlives the steer and reports.
    {
        reset();
        fs.rmSync(logFile + '.req', { force: true });
        const r = runner();
        r.send('FGAGENT5000 script');
        await until(() => r.status().foreground.length === 1, 5000, 'the subagent to show as foreground');
        const out = await r.steer('change of plan');
        assert.strictEqual(out.how, 'interrupted');
        const reqs = fs.readFileSync(logFile + '.req', 'utf8').split('\n').filter(Boolean).map(JSON.parse)
            .filter(q => q.subtype === 'background_tasks' || q.subtype === 'interrupt');
        assert.deepStrictEqual(reqs.map(q => q.subtype), ['background_tasks', 'interrupt'],
            'moved first, interrupted after');
        assert.strictEqual(reqs[0].tool_use_id, 'toolu_cc_agent1');
        assert.strictEqual(reqs[1].spare_background_tasks, true);
        await until(() => r.lastResultText === 'change of plan', 5000, 'the steering message as the next turn');
        await until(() => !r.hasBackground, 3000, 'the moved subagent to report in');
        assert.strictEqual(r.inFlight.length, 0);
        assert.strictEqual(r.queue.length, 0);
        ok('Steer now moves a script\'s subagent to the background, then interrupts sparing it');
    }

    // The per-task stop that lets Stop spare background work: one `stop_task`
    // per task, and each leaves `background` on its own `killed` notification.
    {
        reset();
        fs.rmSync(logFile + '.req', { force: true });
        const r = runner();
        assert.strictEqual(await r.stopBackground(), 0, 'nothing to stop before a process');
        r.send('BG60000 one');
        await until(() => r.lastResultText === 'BG60000 one', 5000, 'the first task');
        r.send('BG60000 two');
        await until(() => r.lastResultText === 'BG60000 two' && r.background.size === 2, 5000, 'two tasks');
        const [first] = r.background.keys();
        assert.strictEqual(await r.stopBackground({ taskId: 'nope' }), 0, 'an unknown task stops nothing');
        assert.strictEqual(await r.stopBackground({ taskId: first }), 1);
        await until(() => r.background.size === 1, 3000, 'the named task to end');
        assert.ok(!r.background.has(first));
        assert.strictEqual(await r.stopBackground(), 1);
        await until(() => !r.hasBackground, 3000, 'the rest to end');
        const stops = fs.readFileSync(logFile + '.req', 'utf8').split('\n').filter(Boolean).map(JSON.parse)
            .filter(q => q.subtype === 'stop_task');
        assert.strictEqual(stops.length, 2);
        assert.strictEqual(stops[0].task_id, first);
        assert.strictEqual(r.state, 'idle', 'stopping a task is not stopping a turn');
        ok('stopBackground sends stop_task per task, and status follows the notifications');
    }

    // And with no subagent waiting, a hand-over asks the CLI for nothing.
    {
        reset();
        fs.rmSync(logFile + '.bg', { force: true });
        const r = runner();
        r.send('TOOLS400 work');
        await until(() => r._pendingTools.size, 5000, 'the tool call to start');
        r.send('plain');
        await until(() => r.lastResultText === 'folded:plain', 5000, 'the fold');
        assert.strictEqual(fs.existsSync(logFile + '.bg'), false);
        ok('a hand-over with no foreground subagent moves nothing');
    }

    // Sent while the turn is only writing, it waits, as it always did: there is no
    // tool round for it to be folded into, so handing it over would only make it
    // uneditable sooner.
    {
        reset();
        const r = runner();
        r.send('TOOLS20 warm');
        await until(() => r.lastResultText === 'TOOLS20 warm', 5000, 'the warm-up');
        r.send('SLOW300 prose');
        await until(() => r.state === 'busy' && turns().length === 2, 5000, 'the text turn');
        r.send('later');
        assert.strictEqual(r.status().queue[0].handed, false, 'no tool running, so it waits');
        await until(() => r.lastResultText === 'later', 5000, 'the waiting message');
        assert.deepStrictEqual(turns().map(t => t.text), ['TOOLS20 warm', 'SLOW300 prose', 'later']);
        ok('a message sent while no tool runs waits for the turn to end');
    }

    // Dropping a handed message takes it back from the CLI. Only what the CLI
    // agrees to give back is dropped; the rest stays on screen.
    {
        reset();
        const r = runner();
        r.send('TOOLS600 w');
        await until(() => r._pendingTools.size, 5000, 'the tool call');
        const e = r.send('drop me');
        assert.ok(r.queue[0].handed);
        const removed = await r.dequeue(e.id);
        assert.ok(removed && removed.text === 'drop me', 'the CLI gave it back');
        assert.strictEqual(r.queue.length, 0);
        await until(() => r.lastResultText === 'TOOLS600 w', 5000, 'the turn, with nothing folded');
        assert.ok(!turns().some(t => t.text === 'drop me'), 'a withdrawn message never reaches the model');
        ok('dropping a handed message withdraws it from the running turn');

        // One the CLI no longer holds: it answers `cancelled: false`, and the chip
        // must stay rather than claim a message was taken back when it was not.
        r.queue.push({ id: 'q-gone', uuid: randomUUID(), text: 'too late', at: Date.now(),
            attachments: [], handed: true });
        assert.strictEqual(await r.dequeue('q-gone'), null, 'too late is reported as too late');
        assert.strictEqual(r.queue.length, 1, 'and nothing pretends otherwise');
        r.queue.length = 0;
        ok('a message the CLI will not give back is not reported as dropped');
    }

    // A hard stop with a message handed over. It went down with the process's
    // queue, so it comes back in `dropped`, never reaches the model, and leaves
    // nothing behind that would gate the next send.
    {
        reset();
        const r = runner();
        r.send('TOOLS1500 z');
        await until(() => r._pendingTools.size, 5000, 'the tool call');
        r.send('pending');
        assert.ok(r.queue[0].handed);
        const out = await r.stop({ hard: true });
        await once(r, 'exit');
        assert.deepStrictEqual(out.dropped.map(q => q.text), ['pending'],
            'a handed message comes back with the rest of the queue');
        assert.strictEqual(r.inFlight.length, 0);
        assert.strictEqual(r.queue.length, 0);
        r.send('after');
        await until(() => r.lastResultText === 'after', 8000, 'the message after the stop');
        assert.deepStrictEqual(turns().map(t => t.text), ['TOOLS1500 z', 'after'],
            'the handed message is not delivered, and the stopped turn is not re-sent');
        ok('a hard stop hands back a handed message and does not wedge the next send');
    }

    // --- a busy turn that has gone quiet is reported stalled ---------------
    // Three ways to be busy and silent, and only one of them is stuck. Each case
    // counts the `stalled` events rather than sampling the flag, because a flag
    // that flickered and settled would pass a sample and fail the user.
    const STALL_MS = 300;
    const watchStall = (r) => {
        const seen = [];
        r.stallAfter = () => STALL_MS;
        r.on('stalled', (p) => seen.push(p));
        return seen;
    };

    {
        reset();
        const r = runner();
        const seen = watchStall(r);
        r.send('HANG stall');
        await until(() => r.state === 'busy', 5000, 'the turn');
        assert.strictEqual(r.status().stalled, false, 'not stalled the moment it starts');
        await until(() => seen.length, 2000, 'a stalled event');
        assert.strictEqual(seen[0].stalled, true);
        assert.strictEqual(seen[0].sessionId, r.sessionId);
        assert.strictEqual(seen[0].stalledAfterMs, STALL_MS);
        assert.strictEqual(typeof seen[0].lastActivityAt, 'number');
        assert.ok(Date.now() - seen[0].lastActivityAt >= STALL_MS, 'and quiet for the whole threshold');
        const st = r.status();
        assert.strictEqual(st.stalled, true);
        assert.strictEqual(st.state, 'busy', 'still busy: stalled is a note on busy, not a state');
        await sleep(STALL_MS * 2);
        assert.strictEqual(seen.length, 1, 'said once, not on every tick');
        await r.stop({ hard: true });
        await once(r, 'exit');
        assert.strictEqual(r.status().stalled, false, 'and gone with the turn');
        assert.deepStrictEqual(seen.map(p => p.stalled), [true, false], 'the stop is a recovery');
        ok('a hung turn becomes stalled');
    }

    {
        reset();
        const r = runner();
        const seen = watchStall(r);
        r.send('OPENTOOL build');
        await until(() => r._pendingTools.size, 5000, 'the tool call');
        await sleep(STALL_MS * 4);
        assert.strictEqual(r.status().stalled, false);
        assert.strictEqual(seen.length, 0, 'an open tool call holds the clock');
        await r.stop({ hard: true });
        await once(r, 'exit');
        ok('an open long tool call is not stalled');
    }

    {
        reset();
        const r = runner();
        const seen = watchStall(r);
        r.send('LATE1200 slow');
        await until(() => seen.length === 1, 2000, 'the stall');
        assert.strictEqual(r.status().stalled, true);
        await until(() => seen.length === 2, 3000, 'the recovery');
        assert.strictEqual(seen[1].stalled, false);
        assert.strictEqual(r.status().stalled, false, 'output clears it');
        assert.strictEqual(r.state, 'busy', 'while the turn carries on');
        await until(() => r.state === 'idle', 3000, 'the end of the turn');
        assert.strictEqual(seen.length, 2, 'and the end says nothing more');
        await r.stop({ hard: true });
        ok('output after stalling clears the flag');
    }

    {
        reset();
        const r = runner();
        r.hasViewer = () => true;
        const seen = watchStall(r);
        r.send('ASK stall');
        await until(() => r.pendingPermission, 5000, 'the ask');
        await sleep(STALL_MS * 4);
        assert.strictEqual(seen.length, 0, 'waiting on a person is not a stall');
        await r.stop({ hard: true });
        await once(r, 'exit');
        ok('a pending ask is not stalled');
    }

    // --- orchestration: a worker's asks wait for its orchestrator ------------
    // With no window open an ask is denied on the spot, which is right for a
    // session nobody is watching and wrong for a worker, whose asks go to its
    // orchestrator's inbox. `delegated` is what tells the two apart.
    {
        reset();
        const r = runner();
        r.hasViewer = () => false;
        r.delegated = () => true;
        r.send('ASK delegated');
        await until(() => r.pendingPermission, 5000, 'the ask');
        await sleep(200);
        assert.ok(r.pendingPermission, 'still waiting: nobody auto-denied it');
        assert.strictEqual(r._autoDenies, 0);
        const out = r.answerPermission(r.pendingPermission.id, 'allow');
        assert.ok(out.ok);
        await until(() => r.lastResultText === 'answered:allow', 3000, 'the turn to carry on');
        await r.stop({ hard: true });
        ok('a delegated ask with no window open waits for an answer instead of being denied');
    }

    {
        reset();
        const r = runner();
        r.hasViewer = () => false;
        r.send('REPORTASK in plan mode');
        await until(() => r.lastResultText === 'answered:allow', 3000, 'the report to be allowed');
        assert.strictEqual(r.pendingPermission, null);
        await r.stop({ hard: true });
        ok('report_to_orchestrator is allowed without asking anybody');
    }

    {
        reset();
        const r = runner();
        r.roleOf = (id) => (id === r.sessionId ? { role: 'orchestrator', brief: 'BRIEF-TEXT' } : null);
        r.send('hello');
        await until(() => turns().length === 1, 5000, 'the turn');
        const argv = turns()[0].argv;
        const cfg = JSON.parse(argv[argv.indexOf('--mcp-config') + 1]);
        assert.deepStrictEqual(cfg.mcpServers.tgxcode.args.slice(-2), ['--role', 'orchestrator']);
        assert.strictEqual(argv[argv.indexOf('--append-system-prompt') + 1], 'BRIEF-TEXT');
        assert.ok(argv.includes('mcp__tgxcode__spawn_worker'), 'its tools are auto-approved');
        await r.stop({ hard: true });

        reset();
        const plain = runner();
        plain.send('hello');
        await until(() => turns().length === 1, 5000, 'the turn');
        const argv2 = turns()[0].argv;
        assert.ok(!argv2.includes('--append-system-prompt'), 'no role, no brief');
        assert.ok(!argv2.includes('mcp__tgxcode__spawn_worker'));
        await plain.stop({ hard: true });
        ok('a role reaches the argv: --role on the MCP server, the brief, and the tools');

        // Every session, role or none: the secrets hook on Bash, the deny rules
        // keeping Read and Edit out of the store, and the two tools unasked.
        const settings = JSON.parse(argv2[argv2.indexOf('--settings') + 1]);
        const hook = settings.hooks.PreToolUse[0];
        assert.strictEqual(hook.matcher, 'Bash');
        assert.ok(hook.hooks[0].command.includes('/bridge/secret-hook'), hook.hooks[0].command);
        assert.ok(settings.permissions.deny.some(r => /^Read\(\/\/.*secrets\/\*\*\)$/.test(r)),
            settings.permissions.deny.join(' '));
        assert.ok(argv2.includes('mcp__tgxcode__request_secret'));
        assert.ok(argv2.includes('mcp__tgxcode__list_secrets'));
        ok('every session is started with the secrets hook, its deny rules and its tools');
    }

    // --- the agent brief: every spawn, composed with a role's ---------------
    // One --append-system-prompt carrying both, TGXCode's first: whether the CLI
    // keeps a repeated flag's last value or joins them is not something a worker
    // should find out by losing its brief.
    {
        reset();
        const r = runner();
        const asked = [];
        r.agentBrief = (cwd, role) => { asked.push({ cwd, role }); return `GENERAL(${role || 'none'})`; };
        r.roleOf = (id) => (id === r.sessionId ? { role: 'orchestrator', brief: 'BRIEF-TEXT' } : null);
        r.send('hello');
        await until(() => turns().length === 1, 5000, 'the turn');
        let argv = turns()[0].argv;
        assert.strictEqual(argv.filter(a => a === '--append-system-prompt').length, 1, 'one flag');
        assert.strictEqual(argv[argv.indexOf('--append-system-prompt') + 1],
            'GENERAL(orchestrator)\n\nBRIEF-TEXT', 'the orchestrator brief still composes');
        assert.deepStrictEqual(asked, [{ cwd: root, role: 'orchestrator' }], 'asked with the cwd and role');
        await r.stop({ hard: true });

        reset();
        const plain = runner();
        plain.agentBrief = (cwd, role) => `GENERAL(${role || 'none'})`;
        plain.send('hello');
        await until(() => turns().length === 1, 5000, 'the turn');
        argv = turns()[0].argv;
        assert.strictEqual(argv[argv.indexOf('--append-system-prompt') + 1], 'GENERAL(none)');
        await plain.stop({ hard: true });

        // A brief that cannot be composed costs the brief, not the session.
        reset();
        const broken = runner();
        broken.agentBrief = () => { throw new Error('bad settings'); };
        broken.send('hello');
        await until(() => turns().length === 1, 5000, 'the turn');
        assert.ok(!turns()[0].argv.includes('--append-system-prompt'));
        await broken.stop({ hard: true });

        // And the pool's answer reaches a runner it makes, on a resume too.
        reset();
        const pool = bridge();
        pool.agentBrief = () => 'FROM-POOL';
        const id = randomUUID();
        const pr = pool.ensure(id, { cwd: root, isNew: true });
        made.push(pr);
        pr.send('hello');
        await until(() => turns().length === 1 && pr.state === 'idle', 5000, 'the turn');
        assert.strictEqual(turns()[0].argv[turns()[0].argv.indexOf('--append-system-prompt') + 1], 'FROM-POOL');
        pool.agentBrief = () => 'CHANGED';
        assert.strictEqual(pool.recycle(id), true);
        const again = pool.get(id);
        made.push(again);
        again.send('again');
        await until(() => turns().length === 2, 5000, 'the resumed turn');
        assert.ok(turns()[1].argv.includes('--resume'));
        assert.strictEqual(turns()[1].argv[turns()[1].argv.indexOf('--append-system-prompt') + 1], 'CHANGED',
            'read at each spawn, so a settings change reaches a resumed session');
        pool.shutdown({ force: true });
        ok('the agent brief reaches every spawn, joined ahead of a role\'s brief');
    }

    {
        const pool = bridge();
        const id = randomUUID();
        const r = pool.ensure(id, { cwd: root, isNew: true });
        made.push(r);
        r.send('SLOW600 busy');
        await until(() => r.state === 'busy', 3000, 'the turn to start');
        assert.strictEqual(pool.recycle(id), false, 'a busy session waits');
        assert.strictEqual(pool.get(id), r);
        await until(() => pool.get(id) !== r, 5000, 'the recycle after the turn');
        assert.strictEqual(pool.get(id).state, 'stopped', 'replaced, not started');
        assert.strictEqual(pool.recycle(id), true, 'an idle one is replaced at once');
        ok('recycle replaces a session\'s process once it is free, so its role is read again');
    }

    {
        // relocate: how an orchestrator is moved out of a worktree. `ensure`
        // keeps a live runner whatever cwd it is asked for, so without this the
        // next message would go straight back to the old directory.
        reset();
        const pool = bridge();
        const id = randomUUID();
        const there = fs.realpathSync(fs.mkdtempSync(path.join(root, 'wt-')));
        const home = fs.realpathSync(fs.mkdtempSync(path.join(root, 'home-')));
        const inits = [];
        pool.on('init', (i) => inits.push(i.cwd));
        const r = pool.ensure(id, { cwd: there, isNew: true });
        made.push(r);
        r.send('in the worktree');
        await until(() => turns().length === 1 && r.state === 'idle', 5000, 'the first turn');
        assert.strictEqual(pool.relocate(id, home), true);
        const fresh = pool.get(id);
        made.push(fresh);
        assert.notStrictEqual(fresh, r, 'the old process is retired');
        assert.strictEqual(fresh.cwd, home);
        assert.strictEqual(fresh.state, 'stopped', 'nothing waiting, so nothing started');
        fresh.send('at home');
        await until(() => turns().length === 2, 5000, 'the turn after the move');
        assert.deepStrictEqual(inits, [there, home], 'the next process runs in the new directory');
        assert.ok(turns()[1].argv.includes('--resume'), 'resuming the same conversation, not a new one');

        // Anything still waiting moves across with it and starts it.
        await until(() => fresh.state === 'idle', 5000, 'the second turn to end');
        fresh.queue.push({ id: 'qcarried', uuid: randomUUID(), text: 'carried', at: Date.now(), attachments: [] });
        assert.strictEqual(pool.relocate(id, there), true);
        made.push(pool.get(id));
        await until(() => turns().length === 3, 5000, 'the carried message');
        assert.strictEqual(turns()[2].text, 'carried');
        assert.strictEqual(inits[2], there);
        assert.strictEqual(pool.relocate(randomUUID(), home), false, 'no process, nothing to move');
        ok('relocate retires the process and the next one resumes in the new directory, queue and all');
    }

    {
        const pool = bridge();
        let asked = null;
        pool.stallAfter = (dir) => { asked = dir; return 1234; };
        const r = pool.ensure(randomUUID(), { cwd: root, isNew: true });
        made.push(r);
        assert.strictEqual(r.stallAfter(root), 1234, 'the pool supplies the threshold');
        assert.strictEqual(asked, root, 'per directory');
        const seen = [];
        pool.on('stalled', (p) => seen.push(p));
        r.emit('stalled', { sessionId: r.sessionId, stalled: true });
        assert.strictEqual(seen.length, 1, 'and forwards the event');
        ok('the pool delegates the stall threshold and forwards the event');
    }

    // --- the session host: a bridge restart in the middle of a turn -------
    // The reason bridge/host.js exists. Each case restarts the "bridge" at a
    // different point in a turn and asserts the same three things the cases above
    // do — nothing wrongly in flight, the next message delivered, nothing sent
    // twice — plus the one that is new: it is the *same process* on both sides.
    {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-'));
        made.dir = dir;
        const up = await hostClient.ensureHost({ socketPath: path.join(dir, 'h.sock'),
            logFile: path.join(dir, 'host.log') });
        assert.ok(up, 'a session host for these cases');
        hostPid = hostClient.status().pid;
    }

    // A turn that ends while no bridge is up. The next bridge must see it as
    // finished, say so, and send what was queued behind it.
    {
        reset();
        const id = randomUUID();
        const b1 = bridge();
        const r1 = b1.ensure(id, { cwd: root, isNew: true });
        r1.send('SLOW400 first');
        await until(() => turns().length === 1, 5000, 'the first turn');
        assert.ok(r1.proc.hosted, 'the process is in the host');
        r1.send('second');
        assert.strictEqual(r1.status().queued, 1);
        assert.strictEqual(b1.shutdown().held, 1, 'the busy turn is left running');

        await sleep(700);   // the result lands with nobody listening

        const b2 = bridge();
        const done = once(b2, 'turn-complete');
        assert.strictEqual(await b2.adoptHeld(), 1);
        const r2 = b2.get(id);
        assert.ok(r2, 'the next bridge has a runner for it');
        await done;
        await until(() => r2.lastResultText === 'second', 5000, 'the queued message');
        assert.strictEqual(r2.inFlight.length, 0);
        assert.deepStrictEqual(turns().map(t => t.text), ['SLOW400 first', 'second'],
            'each message delivered once');
        assert.strictEqual(new Set(turns().map(t => t.pid)).size, 1,
            'by the process that was running before the restart');
        ok('a turn that finished while the bridge was down is picked up as finished');
        ok('and the message queued behind it survives the restart and is sent');
    }

    // A turn still running when the next bridge arrives. It must be adopted as
    // busy — so a new message waits behind it instead of being written into it.
    {
        reset();
        const id = randomUUID();
        const b1 = bridge();
        const r1 = b1.ensure(id, { cwd: root, isNew: true });
        r1.send('SLOW900 long');
        await until(() => turns().length === 1, 5000, 'the turn');
        b1.shutdown();

        const b2 = bridge();
        await b2.adoptHeld();
        const r2 = b2.get(id);
        assert.strictEqual(r2.state, 'busy', 'adopted mid-turn is busy');
        assert.strictEqual(r2.inFlight.length, 1, 'with the turn in flight');
        r2.send('after');
        assert.strictEqual(r2.status().queued, 1, 'a new message waits its turn');
        await until(() => r2.lastResultText === 'after', 5000, 'the message after');
        assert.deepStrictEqual(turns().map(t => t.text), ['SLOW900 long', 'after']);
        assert.strictEqual(new Set(turns().map(t => t.pid)).size, 1);
        ok('a turn still running is adopted busy, and the next message waits for it');
    }

    // An idle process is carried across too. Idle is not finished: a turn that
    // moved a command into the background reports idle while it runs, and
    // stopping idle processes at shutdown is what killed one in the first real run.
    {
        reset();
        const id = randomUUID();
        const b1 = bridge();
        const r1 = b1.ensure(id, { cwd: root, isNew: true });
        r1.send('quick');
        await until(() => r1.lastResultText === 'quick', 5000, 'the turn');
        assert.strictEqual(r1.state, 'idle');
        assert.strictEqual(b1.shutdown().held, 1, 'released, not stopped');

        const b2 = bridge();
        assert.strictEqual(await b2.adoptHeld(), 1);
        const r2 = b2.get(id);
        assert.strictEqual(r2.state, 'idle');
        r2.send('again');
        await until(() => r2.lastResultText === 'again', 5000, 'the next turn');
        assert.strictEqual(new Set(turns().map(t => t.pid)).size, 1,
            'the same process, not a --resume');
        ok('an idle process survives the restart as well, and is used again');
    }

    // An ask raised while no bridge was up. The CLI is blocked on it, so the
    // next bridge must put the card back — not deny it for want of a window.
    {
        reset();
        const id = randomUUID();
        const b1 = bridge();
        const r1 = b1.ensure(id, { cwd: root, isNew: true });
        r1.send('ASK c');
        await until(() => turns().length === 1, 5000, 'the turn');
        b1.shutdown();
        await sleep(400);   // the ask arrives now, to nobody

        const b2 = bridge();
        b2.hasViewer = () => false;   // no window has reconnected yet, either
        await b2.adoptHeld();
        const r2 = b2.get(id);
        assert.ok(r2.pendingPermission, 'the ask is waiting');
        assert.strictEqual(r2.pendingPermission.tool, 'Write');
        assert.strictEqual(r2.state, 'busy');
        assert.deepStrictEqual(r2.answerPermission(r2.pendingPermission.id, 'allow'), { ok: true });
        await until(() => r2.lastResultText === 'answered:allow', 5000, 'the answer to land');
        assert.strictEqual(r2.state, 'idle');
        ok('an ask raised while the bridge was down is shown again and can be answered');
    }

    // An ask answered just before the restart. It looks exactly like an open one
    // in the replay; only the note says otherwise, and a card for it would be a
    // question the CLI is no longer asking.
    {
        reset();
        const id = randomUUID();
        const b1 = bridge();
        const r1 = b1.ensure(id, { cwd: root, isNew: true });
        r1.send('ASK d');
        await until(() => r1.pendingPermission, 5000, 'the card');
        r1.answerPermission(r1.pendingPermission.id, 'allow');
        b1.shutdown();       // before the stub's result, 300ms after the answer

        const b2 = bridge();
        await b2.adoptHeld();
        const r2 = b2.get(id);
        assert.strictEqual(r2.pendingPermission, null, 'no card for an answered ask');
        assert.strictEqual(r2.state, 'busy', 'but the turn is still going');
        await until(() => r2.lastResultText === 'answered:allow', 5000, 'the turn to end');
        ok('an ask answered before the restart is not asked again');
    }

    // A message handed over just before the restart. The process has it, so the
    // next bridge must not write it again — it is matched by the uuid in the note
    // and settled by the lifecycle frames, whether they came before or after.
    {
        reset();
        const id = randomUUID();
        const b1 = bridge();
        const r1 = b1.ensure(id, { cwd: root, isNew: true });
        r1.send('TOOLS700 across');
        await until(() => r1._pendingTools.size, 5000, 'the tool call');
        r1.send('mid');
        assert.ok(r1.queue[0].handed);
        b1.shutdown();

        const b2 = bridge();
        await b2.adoptHeld();
        const r2 = b2.get(id);
        assert.strictEqual(r2.state, 'busy');
        await until(() => r2.lastResultText === 'folded:mid', 5000, 'the fold, after the restart');
        assert.strictEqual(r2.inFlight.length, 0);
        assert.strictEqual(r2.queue.length, 0);
        assert.deepStrictEqual(turns().map(t => t.text), ['TOOLS700 across', 'mid'],
            'the handed message is delivered once, by the process that held it');
        ok('a message handed over before a restart is not sent again after it');
    }

    // --- effort reaches argv, and absent is not the same as inherit -------
    // `--effort` is read once, at spawn, so every change is a new process — the
    // pid says whether one happened. The case that matters is the last two: a
    // send with no effort (a board card's) must leave the level alone, and one
    // with null (`inherit`, picked in the selector) must not, or the dropdown
    // shows a choice the process is not running at.
    {
        reset();
        const pool = bridge();
        const id = randomUUID();
        const flag = (t, f) => { const i = t.argv.indexOf(f); return i < 0 ? null : t.argv[i + 1]; };
        const turn = async (r, text) => {
            r.send(text);
            await until(() => r.lastResultText === text, 8000, `the turn "${text}"`);
            return turns().find(t => t.text === text);
        };

        const r1 = pool.ensure(id, { cwd: root, isNew: true, model: 'opus', effort: 'high' });
        const t1 = await turn(r1, 'first');
        assert.strictEqual(flag(t1, '--effort'), 'high');
        assert.strictEqual(flag(t1, '--model'), 'opus');
        assert.strictEqual(r1.status().effort, 'high');
        ok('the effort and model a session starts with reach its argv');

        const r2 = pool.ensure(id, { cwd: root, permissionMode: 'acceptEdits' });
        assert.notStrictEqual(r2, r1, 'a mode change replaces the process');
        const t2 = await turn(r2, 'second');
        assert.strictEqual(flag(t2, '--effort'), 'high',
            'a process replaced for its mode keeps the effort it had');
        ok('a mode change on its own keeps the effort');

        assert.strictEqual(pool.ensure(id, { cwd: root }), r2,
            'no effort asked for is not a change');
        assert.strictEqual(pool.ensure(id, { cwd: root, effort: 'high' }), r2,
            'the same effort is not a change');

        const r3 = pool.ensure(id, { cwd: root, effort: 'low' });
        assert.notStrictEqual(r3, r2);
        const t3 = await turn(r3, 'third');
        assert.strictEqual(flag(t3, '--effort'), 'low');
        assert.notStrictEqual(t3.pid, t2.pid);
        ok('an effort change replaces the process');

        const r4 = pool.ensure(id, { cwd: root, effort: null });
        assert.notStrictEqual(r4, r3, 'null is inherit, which is a change from low');
        const t4 = await turn(r4, 'fourth');
        assert.ok(!t4.argv.includes('--effort'), 'inherit starts with no --effort at all');
        assert.strictEqual(r4.status().effort, null);
        ok('inherit clears the effort rather than keeping it');

        assert.strictEqual(pool.ensure(id, { cwd: root, effort: 'ultra' }), r4,
            'an unknown level reads as inherit, which this already is');
        const r5 = new Runner({ sessionId: randomUUID(), cwd: root, isNew: true, effort: '--fork-session' });
        assert.strictEqual(r5.effort, null, 'nothing outside the list reaches argv');
        ok('an unknown effort never reaches argv');
    }

    // --- a branch from an earlier turn is cut once, on the copy -----------
    // Branching is a fork with `--resume-session-at` on it. Two ways to get it
    // wrong, and neither announces itself: forgetting the cut makes a copy of the
    // whole conversation, which looks exactly like a branch until you scroll up;
    // and re-passing it on the copy's next start would truncate the copy back to
    // before the turn you just sent it, which looks like the reply being lost.
    {
        reset();
        const pool = bridge();
        const original = randomUUID();
        const fromUuid = randomUUID();
        const parent = randomUUID();
        const r = pool.ensure(original, {
            cwd: root, fork: true, branch: { fromUuid, parent, guard: true },
        });
        const forked = once(pool, 'forked');
        r.send('Z');
        const { from, to } = await forked;
        assert.strictEqual(from, original);
        assert.notStrictEqual(to, original, 'a fork is written under a new id');
        await until(() => r.lastResultText === 'Z', 8000, 'the branched turn');
        const t = turns().find(x => x.text === 'Z');
        assert.ok(t.argv.includes('--fork-session'));
        assert.ok(t.argv.includes(`--resume-session-at=${parent}`),
            'history is kept up to the edited turn\'s parent');
        assert.ok(t.argv.includes(`--resume-drops-turn=${fromUuid}`),
            'the guard names the turn being replaced');
        assert.strictEqual(t.argv[t.argv.indexOf('--resume') + 1], original);
        ok('a branch passes the cut and the guard alongside --fork-session');

        assert.strictEqual(r.inFlight.length, 0, 'the branched turn finished');
        assert.strictEqual(pool.get(to), r, 'a later send reaches the copy');
        assert.strictEqual(pool.get(original), null, 'and not the original');
        ok('the copy is re-keyed and nothing is left in flight');

        // A guard is only asked for when the edited turn is the last one — the
        // CLI refuses any cut that drops another turn of yours.
        const r2 = pool.ensure(randomUUID(), {
            cwd: root, fork: true, branch: { fromUuid: randomUUID(), parent, guard: false },
        });
        r2.send('Y');
        await until(() => r2.lastResultText === 'Y', 8000, 'the unguarded branch');
        const t2 = turns().find(x => x.text === 'Y');
        assert.ok(t2.argv.includes(`--resume-session-at=${parent}`));
        assert.ok(!t2.argv.some(a => a.startsWith('--resume-drops-turn')),
            'no guard on a cut that drops later turns on purpose');
        ok('a branch from a middle turn is cut without the guard');

        // The next start of the copy — here a model change, which replaces the
        // process — resumes the copy as it is.
        const again = pool.ensure(to, { cwd: root, model: 'haiku' });
        assert.notStrictEqual(again, r, 'a model change replaces the process');
        again.send('after');
        await until(() => again.lastResultText === 'after', 8000, 'the next turn on the copy');
        const t3 = turns().find(x => x.text === 'after');
        assert.strictEqual(t3.argv[t3.argv.indexOf('--resume') + 1], to);
        assert.ok(!t3.argv.includes('--fork-session'), 'the copy is not forked again');
        assert.ok(!t3.argv.some(a => a.startsWith('--resume-session-at')),
            'nor cut again — that would drop the turn just sent to it');
        assert.strictEqual(again.inFlight.length, 0);
        ok('the copy\'s next start neither forks nor cuts again');

        // A branch on a runner that already exists replaces it, even when fork
        // alone would not have: the cut is part of what the process was started with.
        const plain = pool.ensure(to, { cwd: root, model: 'haiku' });
        assert.strictEqual(plain, again);
        const cut = pool.ensure(to, {
            cwd: root, model: 'haiku', fork: true, branch: { fromUuid, parent, guard: false },
        });
        assert.notStrictEqual(cut, again, 'a branch is a fresh process');
        assert.ok(cut.branch && cut.branch.fromUuid === fromUuid);
        ok('asking for a branch replaces a live runner');
        made.push(cut);

        // And a cut the CLI refuses has to reach the user as a failed send, with
        // their text handed back — not as a process that quietly went away.
        const bad = pool.ensure(randomUUID(), {
            cwd: root, fork: true,
            branch: { fromUuid, parent: '00000000-0000-4000-8000-000000000000', guard: false },
        });
        const failed = once(pool, 'failed');
        bad.send('edited');
        const f = await failed;
        assert.strictEqual(f.kind, 'branch-refused');
        assert.match(f.message, /No message found/);
        assert.deepStrictEqual(f.unsent, ['edited'], 'the edited text comes back');
        assert.strictEqual(bad.inFlight.length, 0);
        ok('a refused cut is a send-failed with the text handed back');
    }

    // --- background work survives the next message -----------------------
    // A turn that backgrounds a command ends, and the session reports `idle`
    // while the command runs on inside `claude`. Every way of replacing an idle
    // process used to take that command with it — a mode, model or effort picked
    // in the composer, the idle sweep, a fifth session — and the resumed process
    // then said "background tasks didn't finish before the previous session
    // ended". The pid is what says whether the process survived.
    {
        reset();
        fs.rmSync(logFile + '.ctl', { force: true });
        const ctl = () => (fs.existsSync(logFile + '.ctl')
            ? fs.readFileSync(logFile + '.ctl', 'utf8').split('\n').filter(Boolean).map(JSON.parse)
            : []);
        const flag = (t, f) => { const i = t.argv.indexOf(f); return i < 0 ? null : t.argv[i + 1]; };
        const pool = bridge();
        const notices = [];
        pool.on('notice', (n) => notices.push(n));
        const id = randomUUID();

        const r1 = pool.ensure(id, { cwd: root, isNew: true, model: 'opus' });
        r1.send('BG1500 start');
        await until(() => r1.lastResultText === 'BG1500 start' && r1.state === 'idle', 8000,
            'the turn that starts a background task to end');
        assert.ok(r1.hasBackground);
        assert.strictEqual(r1.status().background, 1);
        ok('a task the turn left running is counted while the session is idle');

        assert.strictEqual(pool.ensure(id, { cwd: root, permissionMode: 'acceptEdits' }), r1,
            'a mode change must not replace a process with background work');
        assert.strictEqual(r1.permissionMode, 'acceptEdits');
        await until(() => ctl().some(c => c.mode === 'acceptEdits'), 3000,
            'the mode to be switched in place');
        ok('a mode change is made in place instead');

        assert.strictEqual(pool.ensure(id, { cwd: root, model: 'sonnet' }), r1,
            'nor may a model change');
        assert.deepStrictEqual(r1.pendingSettings, { model: 'sonnet', effort: null });
        r1.send('during');
        await until(() => r1.lastResultText === 'during', 8000, 'the message sent meanwhile');
        const pid = turns().find(t => t.text === 'BG1500 start').pid;
        assert.strictEqual(turns().find(t => t.text === 'during').pid, pid,
            'the message goes to the process that is running the task');
        assert.strictEqual(pool.ensure(id, { cwd: root, model: 'sonnet' }), r1);
        assert.strictEqual(notices.filter(n => n.kind === 'settings_deferred').length, 1,
            'the change is explained once, not on every message after it');
        ok('a model change waits, and the message goes to the running process');

        r1.lastUsedAt = 0;
        pool._evictIdle();
        pool._evictTo(0);
        assert.strictEqual(pool.get(id), r1);
        ok('neither eviction takes a process with background work');

        await until(() => pool.get(id) !== r1, 5000, 'the held model change once the task ends');
        const r2 = pool.get(id);
        assert.strictEqual(r2.model, 'sonnet');
        assert.strictEqual(r2.permissionMode, 'acceptEdits');
        r2.send('after');
        await until(() => r2.lastResultText === 'after', 8000, 'the turn after the change');
        const t = turns().find(x => x.text === 'after');
        assert.strictEqual(flag(t, '--model'), 'sonnet');
        assert.strictEqual(flag(t, '--permission-mode'), 'acceptEdits');
        assert.notStrictEqual(t.pid, pid);
        ok('and the change is applied once the task finishes');

        assert.strictEqual(pool.ensure(id, { cwd: root, model: 'opus' }) === r2, false,
            'with nothing in the background a change replaces the process as before');
        ok('with no background work a change still restarts');
    }

    // The count crosses a bridge restart: an adopted process that was running a
    // task is as protected as it was before, and learns of the task finishing.
    {
        reset();
        const id = randomUUID();
        const b1 = bridge();
        const r1 = b1.ensure(id, { cwd: root, isNew: true });
        r1.send('BG1200 across');
        await until(() => r1.lastResultText === 'BG1200 across' && r1.hasBackground, 5000,
            'the background task to start');
        assert.strictEqual(b1.shutdown().held, 1);

        const b2 = bridge();
        assert.strictEqual(await b2.adoptHeld(), 1);
        const r2 = b2.get(id);
        assert.ok(r2.hasBackground, 'the adopted process still has its task');
        assert.strictEqual(b2.ensure(id, { cwd: root, effort: 'low' }), r2,
            'so a settings change after the restart does not replace it either');
        await until(() => b2.get(id) !== r2, 5000, 'the task to finish and the change to apply');
        assert.strictEqual(b2.get(id).effort, 'low');
        ok('background work is still counted after a restart adopts the process');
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
    if (!code) console.log(`\n${pass} runner checks passed`);
    process.exit(code);
}
