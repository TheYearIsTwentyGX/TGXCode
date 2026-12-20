'use strict';

// Code Mode (experimental): the opt-in kept with a session, and its transcripts
// made readable.
//
// Claude Code pins Code Mode to a session when it is created and refuses to
// resume one without the opt-in (`code_mode_refusal: "not_asked_headless"`), and
// the only opt-in a headless run honours is the `env` block of `--settings`. So
// the cases here are, in order:
//
//   * the settings the adapter passes, and the resume flag beside them
//   * what the adapter makes of a refusal (a notice, not the end of a turn) and
//     of the exit after it (the message handed back, with the reason)
//   * a real Runner against a stub `claude`: the opt-in on the first start and on
//     the resume after it, and the refused resume end to end
//   * the flag in bridge/flags.js, and the transcript's own `repl-mode` marker
//   * the reader: a script drawn once, its calls under it with their results
//     (from `hostContent`), no `<synthetic>` model, auto mode's late output, a
//     failed script, and a live tail cut one line at a time
//
// The transcripts in test/fixtures/code-mode/ are real Code Mode runs (CLI
// 2.1.337, haiku 5.5) cut down to the fields the reader uses, with every path
// and id replaced by an invented one. hook-refused.jsonl is the exception: auto
// mode's refusal of a script a hook changed has not been seen in a live run, so
// that fixture is the auto-dispatch shape with the CLI's own refusal string.
// poll-delivered.jsonl is written by hand too, in the shape real auto-mode runs
// (CLI 2.1.347) mostly take: the output in the `Poll` result, under a nonce
// header, and the `poll_events` attachment empty. question-beside-call.jsonl is
// hand-written from a real ask-mode run (CLI 2.1.337): a script that asked a
// question beside a subagent, its `host-row`s, and the virtual rows written when
// it ended.
//
// Everything that would write state runs under a temporary XDG_DATA_HOME, set
// before the first require, so no flag, host socket or token of the user's is
// touched.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'code-mode-test-'));
process.env.XDG_DATA_HOME = path.join(root, 'data');
process.env.XDG_CACHE_HOME = path.join(root, 'cache');
process.env.TGXCODE_PORT = '45941';
// The stub runs in the temp directory, which is outside $HOME on most machines.
process.env.TGXCODE_ROOTS = root;

const stub = path.join(root, 'fake-claude.js');
const argvLog = path.join(root, 'argv.ndjson');

// Logs its argv, answers `initialize`, and per turn either answers or — when
// started with `--resume` and no Code Mode opt-in while REFUSE is set — refuses
// the resume the way 2.1.337 does: a `result` with `code_mode_refusal`, the same
// sentence on stderr, exit 1.
const STUB = `#!${process.execPath}
'use strict';
const fs = require('fs');
const readline = require('readline');
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_ARGV_LOG, JSON.stringify(argv) + '\\n');
const at = (f) => { const i = argv.indexOf(f); return i < 0 ? null : argv[i + 1]; };
const sessionId = at('--session-id') || at('--resume') || 'stub';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const settings = JSON.parse(at('--settings') || '{}');
const on = settings.env && settings.env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE === '1';
if (process.env.FAKE_REFUSE && argv.includes('--resume') && !on) {
    const why = 'Failed to resume session: This session was started in Code Mode (experimental), '
        + "which is off in this run, so it can't be resumed. To resume it, set "
        + 'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE to 1 in the env block of --settings.';
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0,
        session_id: sessionId, total_cost_usd: 0, errors: [why], code_mode_refusal: 'not_asked_headless' });
    process.stderr.write(why + '\\n');
    setTimeout(() => process.exit(1), 20);
} else {
    out({ type: 'system', subtype: 'init', session_id: sessionId, cwd: process.cwd(), tools: [] });
    readline.createInterface({ input: process.stdin }).on('line', (l) => {
        const m = JSON.parse(l);
        if (m.type === 'control_request') {
            return out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
        }
        if (m.type === 'user') {
            out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', num_turns: 1,
                duration_ms: 1, total_cost_usd: 0, session_id: sessionId });
            setTimeout(() => process.exit(0), 20);
        }
    });
}
`;
fs.writeFileSync(stub, STUB, { mode: 0o755 });
process.env.TGXCODE_CLAUDE_BIN = stub;
process.env.FAKE_ARGV_LOG = argvLog;

const claude = require('../bridge/runtimes/claude/process.js');
const transcript = require('../bridge/runtimes/claude/transcript.js');
const { RunnerPool, Runner } = require('../bridge/runner.js');
const cfg = require('../bridge/config.js');

assert.ok(cfg.STATE_DIR.startsWith(root), `state must be under the temp dir, got ${cfg.STATE_DIR}`);

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, ms, what) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) { if (fn()) return; await sleep(25); }
    assert.fail(`timed out after ${ms}ms waiting for ${what}`);
}

const FIX = path.join(__dirname, 'fixtures', 'code-mode');
const entriesOf = (name) => fs.readFileSync(path.join(FIX, name), 'utf8')
    .split('\n').filter(Boolean).map(l => JSON.parse(l));
const settingsOf = (args) => JSON.parse(args[args.indexOf('--settings') + 1]);
const base = { sessionId: 'abc', cwd: root, permissionMode: 'default', isNew: false,
    caps: { permissionPrompt: true }, role: null, preview: false };

(async () => {
    // --- the settings: the opt-in merged into what was there ------------------
    {
        const on = claude.argv({ ...base, codeMode: true });
        const s = settingsOf(on);
        assert.deepStrictEqual(s.env, { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1' });
        assert.ok(s.hooks && s.hooks.PreToolUse, 'the secrets hook is still there');
        assert.ok(s.permissions && s.permissions.deny.length, 'and its deny rules');
        assert.strictEqual(on.filter(a => a === '--settings').length, 1, 'one --settings, not two');
        assert.strictEqual(on[on.indexOf('--resume') + 1], 'abc', 'a resume is still a resume');

        const off = claude.argv({ ...base, codeMode: false });
        assert.ok(!('env' in settingsOf(off)), 'no env block without the opt-in');
        const fresh = claude.argv({ ...base, isNew: true, codeMode: true });
        assert.ok(fresh.includes('--session-id') && settingsOf(fresh).env, 'a new session gets it too');
        const fork = claude.argv({ ...base, fork: true, codeMode: true });
        assert.ok(fork.includes('--fork-session') && fork.includes('--resume') && settingsOf(fork).env,
            'and a fork, which resumes the original');
        ok('--settings carries the Code Mode env beside the secrets hook, on start, resume and fork');

        // Claude Code refuses Code Mode for an entrypoint it does not know
        // (`entrypoint`), and `tgxcode` is one. Found by the live check, not by
        // reading: the research ran `claude` with a bare environment.
        process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-desktop';
        assert.strictEqual(claude.sessionEnv({}).CLAUDE_CODE_ENTRYPOINT, 'tgxcode');
        assert.ok(!('CLAUDE_CODE_ENTRYPOINT' in claude.sessionEnv({ codeMode: true })),
            'a Code Mode session sets none, and inherits none');
        delete process.env.CLAUDE_CODE_ENTRYPOINT;
        ok('a Code Mode session runs with no CLAUDE_CODE_ENTRYPOINT, which Claude Code would refuse');
    }

    // --- refusals: a notice, never the end of a turn --------------------------
    {
        const refused = JSON.parse(fs.readFileSync(path.join(FIX, 'stream-resume-refused.json'), 'utf8'));
        const evs = claude.read(refused);
        assert.strictEqual(evs.length, 1);
        assert.strictEqual(evs[0].type, 'notice', 'not a turn-end: the message written was never read');
        assert.strictEqual(evs[0].notice.kind, 'code_mode');
        assert.strictEqual(evs[0].notice.refusal, 'not_asked_headless');
        assert.ok(evs[0].notice.text.includes('started in Code Mode'), 'quotes the reason');

        const plain = JSON.parse(fs.readFileSync(path.join(FIX, 'stream-plain-with-opt-in.json'), 'utf8'));
        const n = claude.read(plain);
        assert.strictEqual(n[0].type, 'notice');
        assert.strictEqual(n[0].notice.kind, 'code_mode');
        assert.strictEqual(n[0].notice.refusal, null);
        assert.ok(n[0].notice.text.includes("isn't using it"));

        const ordinary = claude.read({ type: 'result', subtype: 'success', is_error: false, result: 'x', num_turns: 1 });
        assert.strictEqual(ordinary[0].type, 'turn-end', 'an ordinary result is still a turn end');

        const c = claude.classifyError(refused.errors[0], 1);
        assert.strictEqual(c.kind, 'code-mode');
        assert.ok(c.message.includes('started in Code Mode'));
        ok('a refused resume is a notice quoting the reason, and its exit hands the message back as code-mode');
    }

    // --- a Runner: the opt-in on every start, and a refusal end to end --------
    {
        const pool = new RunnerPool();
        pool.hasViewer = () => true;
        const coded = new Set();
        pool.codeModeOf = (id) => coded.has(id);

        // Started in Code Mode, then resumed after its process ended.
        const id = randomUUID();
        coded.add(id);
        const r = pool.create({ cwd: root, prompt: 'one', sessionId: id, permissionMode: 'manual' });
        assert.ok(r.sessionId === id);
        await until(() => !pool.get(id).proc && pool.get(id).state !== 'busy'
            && fs.existsSync(argvLog) && fs.readFileSync(argvLog, 'utf8').trim(), 5000, 'the first turn');
        pool.get(id).send('two');
        await until(() => fs.readFileSync(argvLog, 'utf8').trim().split('\n').length >= 2, 5000, 'the resume');
        const [first, second] = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map(JSON.parse);
        assert.ok(first.includes('--session-id') && settingsOf(first).env, 'started with the opt-in');
        assert.ok(second.includes('--resume') && settingsOf(second).env, 'and resumed with it');
        ok('a Code Mode session gets the opt-in on its first start and on the resume after it');

        // Resumed without it: refused, the message handed back, the reason said.
        fs.rmSync(argvLog);
        process.env.FAKE_REFUSE = '1';
        const id2 = randomUUID();
        const notices = [];
        const failed = [];
        pool.on('notice', (x) => notices.push(x));
        pool.on('failed', (x) => failed.push(x));
        const r2 = pool.ensure(id2, { cwd: root, permissionMode: 'manual' });
        r2.send('hello again');
        await until(() => failed.length, 5000, 'the hand-back');
        assert.strictEqual(failed[0].kind, 'code-mode');
        assert.deepStrictEqual(failed[0].unsent, ['hello again'], 'the message comes back');
        assert.ok(notices.some(x => x.kind === 'code_mode' && x.refusal === 'not_asked_headless'
            && x.sessionId === id2), 'with a notice naming the refusal');
        assert.ok(pool.get(id2).lastError.includes('started in Code Mode'), 'and the session says why');
        ok('a refused resume is not a dead session: notice, error text, and the message handed back');

        // And once the session is known to be one, the next send resumes it.
        coded.add(id2);
        pool.get(id2).send('third time');
        await until(() => fs.readFileSync(argvLog, 'utf8').trim().split('\n').length >= 2, 5000, 'the retry');
        const retry = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map(JSON.parse).pop();
        assert.ok(settingsOf(retry).env, 'the retry passes the opt-in');
        await until(() => !pool.get(id2).proc, 5000, 'the retry to finish');
        assert.strictEqual(pool.get(id2).state === 'error', false, 'and is not refused');
        delete process.env.FAKE_REFUSE;
        ok('marked a Code Mode session, the same session resumes on the next send');
        pool.shutdown({ force: true });
    }

    // --- the flag: kept, merged, read back --------------------------------------
    {
        const { Flags, STATE_FILE } = require('../bridge/flags.js');
        assert.ok(STATE_FILE.startsWith(root));
        const f = new Flags();
        f.set('s1', { codeMode: true, title: 'x' });
        assert.strictEqual(f.get('s1').codeMode, true);
        assert.strictEqual(f.get('s2').codeMode, false);
        f._write();
        const g = new Flags();
        assert.strictEqual(g.get('s1').codeMode, true, 'it survives a reload');
        g.set('s1', { codeMode: false });
        assert.strictEqual(g.get('s1').codeMode, false);
        assert.strictEqual(g.get('s1').title, 'x', 'and clearing it leaves the rest');
        g.set('s3', { codeMode: true });
        g.forget('s3');
        assert.strictEqual(g.get('s3').codeMode, false, 'forget drops it with the rest');
        ok('flags keep codeMode per session');
    }

    // --- the index: the marker, and no <synthetic> model -----------------------
    {
        const file = path.join(FIX, 'ask-plan.jsonl');
        const meta = transcript.scanMeta(file);
        assert.strictEqual(meta.codeMode, true, 'the repl-mode marker is read');
        assert.ok(meta.model && !meta.model.includes('synthetic'), `model is ${meta.model}`);
        const plain = path.join(root, 'plain.jsonl');
        fs.writeFileSync(plain, [
            { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00Z', cwd: '/home/user/project',
                message: { role: 'user', content: 'hi' } },
            { type: 'assistant', uuid: 'a1', timestamp: '2026-01-01T00:00:01Z',
                message: { role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'hello' }] } },
        ].map(o => JSON.stringify(o)).join('\n') + '\n');
        assert.strictEqual(transcript.scanMeta(plain).codeMode, false, 'an ordinary session is not one');
        ok('scanMeta reads the repl-mode marker and never takes <synthetic> for the model');
    }

    // --- the reader: scripts and their calls -----------------------------------
    const tools = (evs) => evs.filter(e => e.kind === 'tool');
    {
        const { events, model } = transcript.buildEvents(entriesOf('ask-plan.jsonl'));
        assert.ok(model && !model.includes('synthetic'));
        const t = tools(events);
        const scripts = t.filter(e => e.name === 'REPL');
        assert.strictEqual(scripts.length, 2, 'one row per script');
        const ids = events.map(e => e.id);
        assert.strictEqual(new Set(ids).size, ids.length, 'no row drawn twice');
        const inner = t.filter(e => e.ranBy);
        assert.deepStrictEqual(inner.map(e => e.name), ['Write', 'ExitPlanMode', 'Write', 'Read', 'Bash']);
        for (const e of inner) {
            assert.ok(scripts.some(s => s.id === e.ranBy), `${e.name} belongs to a script on screen`);
            assert.ok(e.result && e.result.text, `${e.name} has its result text (from hostContent)`);
            assert.strictEqual(e.status, 'ok');
        }
        // Each call follows its own script, in the order the script ran them.
        for (const e of inner) {
            const at = events.indexOf(e);
            const s = events.findIndex(x => x.id === e.ranBy);
            assert.ok(s >= 0 && s < at, `${e.name} comes after its script`);
        }
        const plan = inner.find(e => e.name === 'ExitPlanMode');
        assert.ok(plan.result.text.includes('approved'), 'ExitPlanMode reads its answer');
        assert.ok(plan.result.plan, 'and keeps the approved plan');
        assert.ok(inner.find(e => e.name === 'Read').result.text.includes('hi'), 'Read reads its file');
        assert.ok(scripts[0].input.code.includes('ExitPlanMode'), 'the script keeps its code');
        assert.ok(scripts[0].result.value && !scripts[0].result.text.includes('<repl-output>'),
            'the script result is its value, not the raw <repl-output>');
        ok('a saved transcript draws each script once, its calls after it with their results filled');
    }
    {
        const { events } = transcript.buildEvents(entriesOf('auto-dispatch.jsonl'));
        const s = tools(events).find(e => e.name === 'REPL');
        assert.strictEqual(s.result.dispatched, false, 'its output came');
        assert.ok(s.result.value.includes('hello from play'), 'from poll_events');
        const inner = tools(events).filter(e => e.ranBy === s.id);
        assert.deepStrictEqual(inner.map(e => e.result.text), ['hello from play', 'Linux']);
        ok('auto mode: a dispatched script gets the output its poll_events carried');

        // The live tail: one line per chunk, the reader's memory carried between.
        const memory = { evals: new Map(), last: null };
        const all = [];
        for (const e of entriesOf('auto-dispatch.jsonl')) all.push(...transcript.buildEvents([e], { scripts: memory }).events);
        const drawn = new Map();
        for (const ev of all) {
            if (ev.kind === 'tool-result') {
                const t = drawn.get(ev.toolId);
                assert.ok(t, `a result for ${ev.toolId} has its call on screen`);
                const { id, kind, toolId, ts, ...fields } = ev;
                Object.assign(t, fields);
            } else if (ev.kind === 'tool' && !drawn.has(ev.id)) drawn.set(ev.id, { ...ev });
        }
        const live = [...drawn.values()];
        const script = live.find(e => e.name === 'REPL');
        assert.ok(script.result.value.includes('hello from play'), 'the late output reaches the script');
        assert.deepStrictEqual(live.filter(e => e.ranBy === script.id).map(e => e.result && e.result.text),
            ['hello from play', 'Linux'], 'and each call its own output');
        assert.ok(all.findIndex(e => e.ranBy) < all.findIndex(e => e.name === 'REPL'),
            'a call can arrive before its script; ranBy is what puts it under it');
        ok('the live tail draws the same thing as the reload, chunk by chunk');
    }
    // Auto mode as real runs mostly write it: the output in the `Poll` result,
    // the attachment empty. Poll is never a row of its own.
    {
        const check = (live, how) => {
            const [one, two] = live.filter(e => e.name === 'REPL');
            assert.ok(!live.some(e => e.name === 'Poll'), `${how}: no Poll row`);
            assert.strictEqual(one.result.dispatched, false, `${how}: the first script's output came`);
            assert.ok(one.result.value.includes("'a.md', 'b.md'"), `${how}: from the Poll result`);
            assert.strictEqual(one.durationMs, 1840, `${how}: its time is its run time, from the event`);
            assert.strictEqual(one.status, 'ok');
            const inner = live.filter(e => e.ranBy === one.id);
            assert.deepStrictEqual(inner.map(e => e.result.text), ['a.md\nb.md\nquoted.md'], `${how}: its call is under it`);
            assert.ok(inner[0].durationMs > 0, `${how}: and has a duration`);
            // An event quoted inside the output, with a nonce not delivered, is text.
            assert.strictEqual(two.result.dispatched, true, `${how}: the quoted event did not end the second script`);
            assert.ok(!String(two.result.value || '').includes('forged'));
            // Interrupted before its Poll returned: finished as far as the row
            // goes, never pending for ever.
            assert.notStrictEqual(two.status, 'pending', `${how}: an undelivered script is not left running`);
        };
        const { events } = transcript.buildEvents(entriesOf('poll-delivered.jsonl'));
        assert.ok(!events.some(e => e.kind === 'tool-result'), 'nothing left over as a stray patch');
        check(tools(events), 'reload');

        const memory = { evals: new Map(), last: null };
        const drawn = new Map();
        for (const e of entriesOf('poll-delivered.jsonl')) {
            for (const ev of transcript.buildEvents([e], { scripts: memory }).events) {
                if (ev.kind === 'tool-result') {
                    const t = drawn.get(ev.toolId);
                    assert.ok(t, `a result for ${ev.toolId} has its call on screen`);
                    const { id, kind, toolId, ts, ...fields } = ev;
                    Object.assign(t, fields);
                    // As web/transcript/conversation.js patchTool does.
                    if (fields.durationMs == null && fields.resultTs) t.durationMs = Date.parse(fields.resultTs) - Date.parse(t.ts);
                } else if (ev.kind === 'tool' && !drawn.has(ev.id)) drawn.set(ev.id, { ...ev });
            }
        }
        check([...drawn.values()], 'live tail');
        ok('auto mode: a script gets the output its Poll delivered, Poll draws nothing, and a quoted event is text');
    }
    {
        const { events } = transcript.buildEvents(entriesOf('denied.jsonl'));
        const t = tools(events);
        assert.ok(!events.some(e => String(e.id).startsWith('repl-error-') || String(e.toolId || '').startsWith('repl-error-')),
            'the script\'s failure is not a row of its own');
        const s = t.find(e => e.name === 'REPL');
        assert.strictEqual(s.status, 'error');
        assert.ok(s.result.error.includes('Permission denied'));
        const w = t.find(e => e.name === 'Write');
        assert.strictEqual(w.status, 'error');
        assert.ok(w.result.text.includes('Denied'));
        ok('a failed script is one red row, its error on it, its denied call under it');
    }
    {
        const { events } = transcript.buildEvents(entriesOf('mcp-search.jsonl'));
        const t = tools(events);
        const search = t.find(e => e.name === 'searchTools');
        assert.ok(search.ranBy, 'a searchTools lookup is its script\'s');
        assert.ok(search.result.text.includes('mcp__mini__ping'), 'and shows its matches');
        const ping = t.find(e => e.name === 'mcp__mini__ping');
        assert.strictEqual(ping.result.text, 'pong: {"text":"a"}', 'an MCP call reads its hostContent');
        ok('MCP calls and searchTools lookups from a script are filled and grouped');
    }
    {
        const file = path.join(FIX, 'image.jsonl');
        const { events } = transcript.buildEvents(entriesOf('image.jsonl'));
        const read = tools(events).find(e => e.name === 'Read' && e.ranBy);
        assert.strictEqual(read.result.images.length, 1, 'the Read says it carried an image');
        const img = transcript.toolResultImage(file, read.id, 0);
        assert.ok(img && img.data.length > 0 && img.mediaType === 'image/png', 'and the image can be fetched');
        ok('an image an inner Read returned is found in hostContent');
    }

    // --- counts: the calls a script made, never the script ------------------------
    {
        for (const name of ['ask-plan.jsonl', 'auto-dispatch.jsonl', 'denied.jsonl', 'image.jsonl', 'mcp-search.jsonl']) {
            const meta = transcript.scanMeta(path.join(FIX, name));
            const t = tools(transcript.buildEvents(entriesOf(name)).events);
            const inner = t.filter(e => e.ranBy).length;
            assert.strictEqual(meta.toolCalls, inner, `${name}: toolCalls counts the ${inner} calls scripts made`);
            const real = entriesOf(name).filter(e => e.type === 'assistant' && !e.isVirtual).length;
            assert.strictEqual(meta.assistantMessages, real, `${name}: a script's calls are not messages`);
        }
        // The orchestrator's read of a worker, too.
        const workerRead = require('../bridge/worker-read.js');
        const d = await workerRead.digest(path.join(FIX, 'ask-plan.jsonl'), {});
        assert.ok(!d.fields.tools.some(x => x.name === 'REPL'), 'no REPL in the digest');
        assert.strictEqual(d.fields.tools.reduce((n, x) => n + x.n, 0), 5);
        ok('tool counts are the calls scripts made: scanMeta (the Live board) and the worker digest');
    }

    // --- a long foreground command inside a script is not background work -------
    {
        const started = (over) => claude.read({ type: 'system', subtype: 'task_started', task_id: 'b1',
            tool_use_id: 'toolu_cc_0001', task_type: 'local_bash', is_backgrounded: false, ...over });
        assert.strictEqual(started()[0].state, 'foreground', 'a script\'s call the turn is waiting on');
        assert.strictEqual(started({ is_backgrounded: true })[0].state, 'started', 'one sent off is background');
        assert.strictEqual(started({ tool_use_id: 'toolu_01Agent' })[0].state, 'started',
            'an ordinary foreground task (a subagent) is counted as before');
        const moved = claude.read({ type: 'system', subtype: 'task_updated', task_id: 'b1', patch: { is_backgrounded: true } });
        assert.deepStrictEqual(moved.map(e => e.state), ['started'], 'passing its timeout moves it to the background');

        const r = new Runner({ sessionId: randomUUID(), cwd: root, isNew: true });
        const logged = [];
        r.on('agent-done', (a) => logged.push(a.taskId));
        const notify = (id, status = 'completed') => claude.read({ type: 'system', subtype: 'task_notification',
            task_id: id, tool_use_id: 'toolu_cc_0001', status, summary: 'sleep 25' });
        r.proc = {};   // hasBackground counts only while there is a process
        for (const ev of started()) r._onEvent(ev);
        assert.strictEqual(r.hasBackground, false, 'not background work while the script waits on it');
        for (const ev of notify('b1')) r._onEvent(ev);
        assert.deepStrictEqual(logged, [], 'and its finish is not logged as a background task\'s');
        for (const ev of started({ task_id: 'b2' })) r._onEvent(ev);
        for (const ev of claude.read({ type: 'system', subtype: 'task_updated', task_id: 'b2', patch: { is_backgrounded: true } })) r._onEvent(ev);
        assert.strictEqual(r.hasBackground, true, 'moved to the background, it is');
        for (const ev of notify('b2', 'stopped')) r._onEvent(ev);
        assert.strictEqual(r.hasBackground, false);
        assert.deepStrictEqual(logged, ['b2'], 'and its finish is logged');
        r.proc = null;
        ok('a script\'s long foreground command is not a background task until it really moves there');
    }

    // --- moving a script's subagent to the background ---------------------------
    // The foreground event names the call that started the task, which is what
    // `background_tasks` is addressed by; the verb is the CLI's Ctrl+B.
    {
        const [fg] = claude.read({ type: 'system', subtype: 'task_started', task_id: 'a1',
            tool_use_id: 'toolu_cc_0002', task_type: 'local_agent', is_backgrounded: false });
        assert.deepStrictEqual(fg, { type: 'task', id: 'a1', state: 'foreground', taskType: 'local_agent',
            toolUseId: 'toolu_cc_0002' });
        const asked = [];
        const a = new claude.Adapter({ rpc: async (verb, payload) => {
            asked.push([verb, payload]);
            return { backgrounded: payload.tool_use_id === 'toolu_cc_0002' };
        } });
        assert.strictEqual(await a.background('toolu_cc_0002'), true);
        assert.strictEqual(await a.background('toolu_cc_none'), false, 'the CLI found nothing to move');
        assert.deepStrictEqual(asked, [['background_tasks', { tool_use_id: 'toolu_cc_0002' }],
            ['background_tasks', { tool_use_id: 'toolu_cc_none' }]]);
        assert.strictEqual(typeof require('../bridge/runtimes/codex/process.js').Adapter.prototype.background, 'undefined',
            'Codex has no such verb, so the route refuses it there');
        ok('a script\'s foreground subagent is named by its call, and moved with background_tasks');
    }

    // --- Running script… ------------------------------------------------------------
    {
        const r = new Runner({ sessionId: randomUUID(), cwd: root, isNew: true });
        r._work();
        assert.strictEqual(r.state, 'busy');
        r.noteScript(true);
        assert.strictEqual(r.activity, 'Running script…', 'a script with no call of its own yet');
        for (const ev of claude.read({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_cc_1', name: 'Bash', input: { command: 'ls' } }] } })) r._onEvent(ev);
        assert.match(r.activity, /ls/, 'its call is the more specific half');
        for (const ev of claude.read({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_cc_1', content: '' }] } })) r._onEvent(ev);
        assert.strictEqual(r.activity, 'Running script…', 'and back to the script between calls');
        r.noteScript(false);
        assert.strictEqual(r.activity, 'Thinking…');
        r._setState('idle', null);
        ok('the status line says Running script… while a script runs between calls');
    }

    // --- the watch: scripts read from the transcript as it is written --------------
    {
        const { ScriptWatch } = require('../bridge/script-watch.js');
        const feed = (name, { file = path.join(root, `watch-${name}`), stopAt = () => false } = {}) => {
            fs.writeFileSync(file, '');
            const watch = new ScriptWatch({ fileOf: () => file });
            const seen = [];
            for (const e of entriesOf(name)) {
                fs.appendFileSync(file, JSON.stringify(e) + '\n');
                const look = watch.poll('s', Date.parse('2026-01-01T00:00:00Z'));
                seen.push({ e, ...look });
                if (stopAt(e)) break;
            }
            return seen;
        };
        // Ask modes: open from the REPL call to its result.
        const ask = feed('ask-plan.jsonl');
        const isScript = (e) => e.type === 'assistant' && !e.isVirtual
            && (e.message.content || []).some(b => b.name === 'REPL');
        const opened = ask.findIndex(x => isScript(x.e));
        assert.ok(opened >= 0 && ask[opened].running, 'running once the script\'s call is written');
        assert.strictEqual(ask[ask.length - 1].running, false, 'and not once its result is');
        // Auto mode: `(dispatched #1)` is not the end; the poll_events is.
        const auto = feed('auto-dispatch.jsonl');
        const dispatched = auto.findIndex(x => x.e.toolUseResult && x.e.toolUseResult.asyncDispatched);
        assert.strictEqual(auto[dispatched].running, true, 'still running after (dispatched #1)');
        const polled = auto.findIndex(x => x.e.type === 'attachment' && x.e.attachment.type === 'poll_events');
        assert.strictEqual(auto[polled].running, false, 'done when its repl-eval arrives');
        assert.ok(auto.every(x => !x.refused.length));
        // Or the Poll result is: it ends the script it delivered, and not one
        // an event quoted in that output names.
        const viaPoll = feed('poll-delivered.jsonl');
        const delivered = viaPoll.findIndex(x => x.e.type === 'user' && !x.e.isVirtual
            && [].concat(x.e.message.content).some(b => b && b.tool_use_id === 'toolu_01PollFixturePoll000001'));
        assert.strictEqual(viaPoll[delivered - 1].running, true, 'running until its Poll returns');
        assert.strictEqual(viaPoll[delivered].running, false, 'done once it has');
        // A script older than the turn is not this turn's.
        const old = new ScriptWatch({ fileOf: () => path.join(FIX, 'ask-plan.jsonl') });
        assert.strictEqual(old.poll('s', Date.now()).running, false);
        // The hook refusal, once.
        const refused = feed('hook-refused.jsonl');
        const ids = refused.flatMap(x => x.refused);
        assert.deepStrictEqual(ids, ['toolu_01HookRefusedFixture0001']);
        ok('the script watch follows a script from its call to its end, in ask and auto mode, and spots a hook refusal');
    }

    // --- the refusal on the Script row -----------------------------------------------
    {
        const s = tools(transcript.buildEvents(entriesOf('hook-refused.jsonl')).events).find(e => e.name === 'REPL');
        assert.strictEqual(s.result.refusal, 'hook');
        assert.strictEqual(s.status, 'error');
        for (const name of ['ask-plan.jsonl', 'auto-dispatch.jsonl', 'denied.jsonl']) {
            for (const e of tools(transcript.buildEvents(entriesOf(name)).events).filter(x => x.name === 'REPL')) {
                assert.ok(!e.result.refusal, `${name}: not a hook refusal`);
            }
        }
        ok('a script auto mode refused over a hook carries result.refusal "hook"');
    }

    // --- a question answered while its script runs on ----------------------------
    //
    // The run this was found in: a script asked a question beside a subagent,
    // the answer went in at once, and Claude Code wrote the answers only when
    // the subagent was done, a minute later. On a live tail the question was
    // drawn from its `host-row`, so the row with the answers came as a second
    // `tool` event for an id already on screen, which every client drops. It
    // read as answered with nothing picked, and a refresh in that minute showed
    // the same.
    {
        const QUESTION = 'toolu_cc_000000000000000000000000question';
        const TEXT = 'Which server should I install?';
        const lines = entriesOf('question-beside-call.jsonl');
        // A client: the first event for an id is drawn, a repeat is dropped,
        // and a patch is merged into what is drawn.
        const replay = (chunks, merge = (evs) => evs) => {
            const memory = { evals: new Map(), last: null };
            const drawn = new Map();
            for (const chunk of chunks) {
                for (const ev of merge(transcript.buildEvents(chunk, { scripts: memory }).events)) {
                    if (ev.kind === 'tool-result') {
                        const t = drawn.get(ev.toolId);
                        if (!t) continue;
                        const { id, kind, toolId, ts, ...fields } = ev;
                        Object.assign(t, fields);
                    } else if (ev.kind === 'tool' && !drawn.has(ev.id)) drawn.set(ev.id, { ...ev });
                }
            }
            return drawn;
        };
        // Claude Code writes the script's end in one go, so a tail reads it as
        // one chunk; the reader is held to a line at a time as well.
        const end = lines.findIndex(e => e.type === 'user' && !e.isVirtual && e.toolUseResult);
        const chunkings = {
            'the script\'s end in one chunk': [...lines.slice(0, end).map(e => [e]), lines.slice(end)],
            'a line at a time': lines.map(e => [e]),
        };
        for (const [how, chunks] of Object.entries(chunkings)) {
            const live = replay(chunks).get(QUESTION);
            assert.strictEqual(live.status, 'ok', how);
            assert.deepStrictEqual(live.result && live.result.answers, { [TEXT]: 'Official' },
                `${how}: the answers written when the script ended reach a client that drew the call from its host-row`);
            assert.strictEqual(live.resultTs, '2026-01-01T10:01:00.000Z',
                `${how}: and the call still ends when it did, not when the script did`);
            const agent = replay(chunks).get('toolu_cc_00000000000000000000000000agent1');
            assert.strictEqual(agent.result.text, 'Looks fine.', `${how}: the same for any call the script made`);
        }
        // Drawn whole, the call is drawn once, with its answers.
        const whole = transcript.buildEvents(lines).events.filter(e => e.id === QUESTION || e.toolId === QUESTION);
        assert.strictEqual(whole.length, 1, 'a full read has no patch for a call it drew');
        // Read from the virtual row on, as a window starting there would: drawn
        // from it, and patched, in that order.
        const fromVirtual = transcript.buildEvents(lines.slice(-2)).events.map(e => e.kind);
        assert.deepStrictEqual(fromVirtual, ['tool', 'tool-result']);
        ok('a script\'s call drawn from its host-row gets the result written when the script ends');

        // The turn index, read a line at a time, settles the question too.
        const { TurnIndex } = require('../bridge/turn-index.js');
        const file = path.join(root, 'question-beside-call.jsonl');
        fs.writeFileSync(file, '');
        const index = new TurnIndex(path.join(root, 'turns'));
        let marks;
        for (const chunk of chunkings['the script\'s end in one chunk']) {
            fs.appendFileSync(file, chunk.map(e => JSON.stringify(e) + '\n').join(''));
            marks = index.update('question-beside-call', file).marks;
        }
        const mark = marks.find(m => m.id === QUESTION);
        assert.strictEqual(mark.kind, 'question');
        assert.strictEqual(mark.status, 'ok', 'the rail does not say "still waiting" for good');
        assert.ok(mark.result, 'and has its outcome');
        ok('the turn index settles a question whose answers came with the script\'s end');

        // Before the script ends the transcript has no answers at all. The
        // bridge gave them, so it says them.
        const givenAnswers = require('../bridge/given-answers.js');
        givenAnswers.clear();
        const SID = 'question-beside-call';
        givenAnswers.record(SID, QUESTION, [{ id: null, question: TEXT, answers: ['Official'] }]);
        const upToAnswer = lines.slice(0, lines.findIndex(e => e.type === 'host-row'
            && e.block.type === 'tool_result' && e.block.tool_use_id === QUESTION) + 1);
        const reload = givenAnswers.merge(transcript.buildEvents(upToAnswer).events, SID).find(e => e.id === QUESTION);
        assert.deepStrictEqual(reload.result.answers, { [TEXT]: 'Official' }, 'a refresh in the gap shows the answers');
        assert.match(reload.result.text, /Official/);
        const tail = replay(upToAnswer.map(e => [e]), (evs) => givenAnswers.merge(evs, SID)).get(QUESTION);
        assert.deepStrictEqual(tail.result.answers, { [TEXT]: 'Official' }, 'and so does the live tail, on the call finishing');
        const pending = givenAnswers.merge(transcript.buildEvents(upToAnswer.slice(0, -1)).events, SID)
            .find(e => e.id === QUESTION);
        assert.strictEqual(pending.result, null, 'not on a call the transcript has not seen finish');
        assert.strictEqual(givenAnswers.merge(transcript.buildEvents(upToAnswer).events, 'another-session')
            .find(e => e.id === QUESTION).result, null, 'nor on another session\'s read');
        // Once the transcript has its own, they are what is shown, and the record goes.
        givenAnswers.merge(transcript.buildEvents(lines).events, SID);
        const after = givenAnswers.merge(transcript.buildEvents(upToAnswer).events, SID).find(e => e.id === QUESTION);
        assert.strictEqual(after.result, null, 'forgotten once the transcript holds the answers');
        ok('answers the bridge gave are shown until the transcript has them');

        // The runner records them as it answers, keyed by the call the ask was for.
        givenAnswers.clear();
        const r = new Runner({ sessionId: SID, cwd: root, isNew: true });
        const sent = [];
        r._write = (line) => sent.push(line);
        r.pendingPermission = { id: 'req-1', kind: 'question', tool: 'AskUserQuestion', toolUseId: QUESTION,
            input: { questions: [{ question: TEXT, options: [{ label: 'Official' }, { label: 'Community' }] }] } };
        const res = r.answerPermission('req-1', 'allow', { answers: { [TEXT]: 'Official' } });
        assert.deepStrictEqual(res, { ok: true });
        assert.strictEqual(sent.length, 1, 'the answer went to the CLI');
        const shown = givenAnswers.merge(transcript.buildEvents(upToAnswer).events, SID).find(e => e.id === QUESTION);
        assert.deepStrictEqual(shown.result.answers, { [TEXT]: 'Official' });
        givenAnswers.clear();
        ok('the runner records a question\'s answers against its call');
    }

    console.log(`\n${pass} passed`);
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(0);
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
