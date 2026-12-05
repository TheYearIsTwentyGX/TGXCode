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
// and id replaced by an invented one.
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
const { RunnerPool } = require('../bridge/runner.js');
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

    console.log(`\n${pass} passed`);
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(0);
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
