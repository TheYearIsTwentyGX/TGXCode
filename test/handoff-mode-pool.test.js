'use strict';

// A handoff's permission mode, as far as the process — `POST …/handoff` driven
// directly against a real RunnerPool, with a stub `claude` (restart-process's
// approach) and Codex's replay walker (codex-runner's).
//
// test/handoff-mode.test.js settles which mode is *decided*; this checks the
// decision reaches the process, which is where the two traps found while
// planning live:
//
//   * `inherit` has to pass the session's mode to `pool.ensure` explicitly. A
//     session with no runner given no mode starts in `auto`, so "leave it alone"
//     would silently have meant "raise it to auto".
//   * `pool.ensure` leaves a busy runner as it is. A handoff to a session mid-turn
//     never was put in plan, whatever the old tool text said; now it says so.
//
// Codex rides along for each, because its modes are the app's names mapped per
// turn: a resume carries the mode in `thread/resume`, and every `turn/start`
// carries all three settings.
//
// **The environment before the requires.** CLAUDE_BIN and CODEX_BIN are read at
// load, and a fresh XDG_DATA_HOME means no session host to hand processes to, so
// every process here is the test's own child.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { randomUUID } = require('crypto');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-mode-pool-')));
const stub = path.join(root, 'fake-claude.js');
const claudeLog = path.join(root, 'claude.ndjson');
const codexLog = path.join(root, 'codex.ndjson');
const FIX = path.join(__dirname, 'fixtures', 'codex');

// `system/init` on start, a `control_response` to anything asked, and per turn a
// `result` — after n ms for SLOW<n>.
const STUB = `#!${process.execPath}
'use strict';
const fs = require('fs');
const argv = process.argv.slice(2);
const at = (f) => { const i = argv.indexOf(f); return i < 0 ? null : argv[i + 1]; };
const sessionId = at('--session-id') || at('--resume') || 'stub';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const log = (o) => fs.appendFileSync(process.env.FAKE_CLAUDE_LOG,
    JSON.stringify({ pid: process.pid, sessionId, ...o }) + '\\n');
const result = (text) => out({ type: 'result', subtype: 'success', is_error: false, result: text,
    duration_ms: 1, num_turns: 1, total_cost_usd: 0, session_id: sessionId });
log({ start: true, mode: at('--permission-mode') });
out({ type: 'system', subtype: 'init', session_id: sessionId, cwd: process.cwd(),
      model: 'stub', tools: [], slash_commands: [] });
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.type === 'control_request') {
        log({ control: m.request && m.request.subtype, mode: m.request && m.request.mode });
        return out({ type: 'control_response',
            response: { subtype: 'success', request_id: m.request_id, response: {} } });
    }
    if (m.type !== 'user') return;
    const text = (m.message.content || []).filter(b => b.type === 'text').map(b => b.text).join('\\n');
    log({ text });
    const slow = /\\bSLOW(\\d+)\\b/.exec(text);
    if (slow) return setTimeout(() => result(text), Number(slow[1]));
    result(text);
}).on('close', () => process.exit(0));
`;
fs.writeFileSync(stub, STUB, { mode: 0o755 });

// A resume to replay: plain.ndjson with its `thread/start` read as a
// `thread/resume`, which the adapter sends for any session that is not new. The
// reply names the recorded thread, so the Codex session here uses that id.
const plainLines = fs.readFileSync(path.join(FIX, 'plain.ndjson'), 'utf8').split('\n').filter(Boolean);
const resumeFixture = path.join(root, 'resume.ndjson');
fs.writeFileSync(resumeFixture, plainLines.map(l => l.replace('"method":"thread/start"',
    '"method":"thread/resume"')).join('\n') + '\n');
const CODEX_THREAD = plainLines.map(l => JSON.parse(l).msg)
    .find(m => m.result && m.result.thread).result.thread.id;
fs.writeFileSync(path.join(root, 'codex-walker.js'),
    `#!${process.execPath}\nrequire(${JSON.stringify(path.join(FIX, 'walker.js'))});\n`, { mode: 0o755 });

process.env.XDG_DATA_HOME = path.join(root, 'data');
process.env.TGXCODE_CLAUDE_BIN = stub;
process.env.FAKE_CLAUDE_LOG = claudeLog;
process.env.TGXCODE_CODEX_BIN = path.join(root, 'codex-walker.js');
process.env.FAKE_CODEX_LOG = codexLog;
process.env.FAKE_CODEX_FIXTURE = resumeFixture;
// Never reached: it only lands in the MCP config the stubs ignore.
process.env.TGXCODE_PORT = '45947';

// The wake check waits five seconds for a resume to fail before saying
// "delivered". A shorter wait here, patched in before the route takes its copy.
const handoff = require('../bridge/handoff.js');
const realWakeFailure = handoff.wakeFailure;
handoff.wakeFailure = (r) => realWakeFailure(r, 400);

const { RunnerPool, PERMISSION_MODES } = require('../bridge/runner');
const sessionRoute = require('../bridge/routes/session');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function until(fn, ms, what) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        if (fn()) return;
        await sleep(25);
    }
    assert.fail(`timed out after ${ms}ms waiting for ${what}`);
}

const read = (f) => (fs.existsSync(f)
    ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []);
const claude = (id) => read(claudeLog).filter(l => l.sessionId === id);
const starts = (id) => claude(id).filter(l => l.start);
const turns = (id) => claude(id).filter(l => l.text !== undefined);
// Each line as the walker logged it: `{pid, got}`, `got` being what the adapter sent.
const codexGot = (method) => read(codexLog).filter(l => l.got && l.got.method === method);

const pool = new RunnerPool();
pool.hasViewer = () => true;
const codexIds = new Set();
pool.runtimeOf = (id) => (codexIds.has(id) ? 'codex' : null);

const summaries = new Map();
let setting = null;
sessionRoute.init({
    index: { summary: (id) => summaries.get(id) || null },
    pool,
    prefs: { forCwd: () => ({ handoff: setting }) },
    sessionCwd: (s) => s.cwd,
    normalizeMode: (m) => (PERMISSION_MODES.includes(m) ? m : 'auto'),
    modeRefusal: () => null,
});
const SHIPPED = { default: 'sender', orchestrator: 'never', active: 'sender', inactive: 'plan' };

const LOCAL = { remote: false, peer: 'test', host: null };

async function post(id, body) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    req.method = 'POST';
    let status = 0;
    let payload = '';
    const res = { writeHead(s) { status = s; }, end(b) { payload = b ? b.toString() : ''; } };
    const pathname = `/api/sessions/${id}/handoff`;
    await sessionRoute.handle(req, res, new URL(`http://127.0.0.1${pathname}`), pathname,
        pathname.split('/').filter(Boolean), LOCAL);
    return { status, body: payload ? JSON.parse(payload) : null };
}

/** A sender, in a mode. A fresh id each time, so the per-pair rate limit never bites. */
function sender(mode) {
    const id = randomUUID();
    summaries.set(id, { sessionId: id, cwd: root, title: `sender in ${mode}`, permissionMode: mode });
    return id;
}

/** A session with a live, idle process in `mode` that has answered one turn. */
async function live(mode) {
    const id = randomUUID();
    summaries.set(id, { sessionId: id, cwd: root, permissionMode: mode, orchestrator: null });
    const r = pool.ensure(id, { cwd: root, isNew: true, permissionMode: mode });
    r.send('hello');
    await until(() => turns(id).length === 1 && r.state === 'idle', 5000, 'the first turn');
    return { id, r };
}

/** A session with a transcript and no process: what a handoff has to resume. */
function dormant(mode, extra = {}) {
    const id = randomUUID();
    summaries.set(id, { sessionId: id, cwd: root, permissionMode: mode, orchestrator: null, ...extra });
    return id;
}

const lastTurn = (id) => turns(id)[turns(id).length - 1];

(async () => {
    // --- inherit leaves a running session exactly as it was ------------------
    {
        setting = SHIPPED;
        const { id, r } = await live('acceptEdits');
        const out = await post(id, { from: sender('auto'), text: 'HANDOFF-A the API changed' });
        assert.strictEqual(out.status, 200, JSON.stringify(out.body));
        assert.strictEqual(out.body.woke, false);
        assert.deepStrictEqual(
            [out.body.mode.recipient, out.body.mode.requested, out.body.mode.after, out.body.mode.reason,
                out.body.mode.changed],
            ['active', 'inherit', 'acceptEdits', 'inherit', false]);
        await until(() => turns(id).some(t => /HANDOFF-A/.test(t.text)), 5000, 'the handoff turn');
        assert.strictEqual(pool.get(id), r, 'the same runner');
        assert.strictEqual(starts(id).length, 1, 'the same process — no restart');
        assert.strictEqual(lastTurn(id).pid, starts(id)[0].pid, 'delivered to it');
        assert.strictEqual(r.permissionMode, 'acceptEdits');
        assert.ok(!claude(id).some(l => l.control === 'set_permission_mode'), 'and not even switched in place');
        assert.match(lastTurn(id).text, / mode="acceptEdits"/, 'the envelope says which mode');
        assert.match(lastTurn(id).text, /You are\nin acceptEdits mode\./, 'and so does the trailer');
        assert.ok(!/in plan mode/.test(lastTurn(id).text), 'which no longer claims plan');

        // `"inherit"` said outright is the same as leaving it out.
        const again = await post(id, { from: sender('auto'), text: 'HANDOFF-A2', permissionMode: 'inherit' });
        assert.strictEqual(again.body.mode.reason, 'inherit');
        await until(() => turns(id).some(t => /HANDOFF-A2/.test(t.text)), 5000, 'the second');
        assert.strictEqual(starts(id).length, 1);
        ok('inherit, said or left out, leaves a running session in its mode and its process');
    }

    // --- an inactive recipient under the shipped defaults wakes in plan -------
    {
        setting = SHIPPED;
        const id = dormant('acceptEdits');
        const out = await post(id, { from: sender('auto'), text: 'HANDOFF-B' });
        assert.strictEqual(out.status, 200, JSON.stringify(out.body));
        assert.strictEqual(out.body.woke, true);
        assert.deepStrictEqual([out.body.mode.recipient, out.body.mode.policy, out.body.mode.after,
            out.body.mode.reason], ['inactive', 'plan', 'plan', 'policy-plan']);
        assert.match(out.body.mode.note, /Put in plan mode by the Inactive setting/);
        await until(() => turns(id).length === 1, 5000, 'the handoff turn');
        assert.strictEqual(starts(id)[0].mode, 'plan', 'claude --resume … --permission-mode plan');
        assert.match(turns(id)[0].text, / mode="plan" mode-note="Put in plan mode by the Inactive setting/);
        assert.match(turns(id)[0].text, /put it to the user as a plan/);
        ok('an inactive recipient is resumed in plan under the shipped defaults');
    }

    // --- and under `never`, in its own mode — not auto ------------------------
    {
        setting = { ...SHIPPED, inactive: 'never' };
        const id = dormant('acceptEdits');
        const out = await post(id, { from: sender('auto'), text: 'HANDOFF-C', permissionMode: 'plan' });
        assert.strictEqual(out.status, 200, JSON.stringify(out.body));
        assert.deepStrictEqual([out.body.mode.after, out.body.mode.reason], ['acceptEdits', 'policy-never']);
        assert.match(out.body.mode.note, /never changes it \(the sender asked for plan\)/);
        await until(() => starts(id).length === 1, 5000, 'the resume');
        assert.strictEqual(starts(id)[0].mode, 'acceptEdits', 'resumed in its last mode, not in auto');
        ok('a mode left alone on a resumed session is its own mode, passed explicitly');
    }

    // --- the sender's choice, and the cap -------------------------------------
    {
        setting = SHIPPED;
        const { id } = await live('acceptEdits');
        const before = starts(id)[0].pid;
        const out = await post(id, { from: sender('auto'), text: 'HANDOFF-D plan please', permissionMode: 'plan' });
        assert.deepStrictEqual([out.body.mode.after, out.body.mode.reason, out.body.mode.changed],
            ['plan', 'sender', true]);
        await until(() => turns(id).some(t => /HANDOFF-D/.test(t.text)), 5000, 'the handoff turn');
        assert.strictEqual(starts(id).length, 2, 'an idle process is restarted into the new mode, as /send does');
        assert.notStrictEqual(starts(id)[1].pid, before);
        assert.strictEqual(starts(id)[1].mode, 'plan');
        assert.strictEqual(lastTurn(id).pid, starts(id)[1].pid);
        ok('a sender may choose a mode for an active session, and it is applied');
    }
    {
        setting = SHIPPED;
        const { id, r } = await live('manual');
        let out = await post(id, { from: sender('acceptEdits'), text: 'HANDOFF-E1', permissionMode: 'dontAsk' });
        assert.strictEqual(out.status, 200, 'delivered all the same');
        assert.deepStrictEqual([out.body.mode.after, out.body.mode.reason], ['manual', 'cap-sender']);
        assert.strictEqual(out.body.mode.note, 'Permission mode left as manual (the sender asked for dontAsk, '
            + 'which is more permissive than its own acceptEdits mode).');
        await until(() => turns(id).some(t => /HANDOFF-E1/.test(t.text)), 5000, 'the handoff turn');
        assert.match(lastTurn(id).text, /mode-note="Permission mode left as manual \(the sender asked for dontAsk/,
            'the recipient is told too');

        out = await post(id, { from: sender('bypassPermissions'), text: 'HANDOFF-E2',
            permissionMode: 'bypassPermissions' });
        assert.deepStrictEqual([out.body.mode.after, out.body.mode.reason], ['manual', 'cap-bypass']);
        assert.strictEqual(out.body.mode.note, 'Permission mode left as manual (the sender asked for '
            + 'bypassPermissions, which a message may not set).');
        await until(() => turns(id).some(t => /HANDOFF-E2/.test(t.text)), 5000, 'the second');
        assert.strictEqual(starts(id).length, 1, 'never restarted');
        assert.strictEqual(r.permissionMode, 'manual');

        // An unknown sender's ceiling is plan.
        out = await post(id, { from: randomUUID(), text: 'HANDOFF-E3', permissionMode: 'acceptEdits' });
        assert.deepStrictEqual([out.body.mode.after, out.body.mode.reason], ['manual', 'cap-sender']);

        // And a value that is not a mode is refused before anything happens.
        out = await post(id, { from: sender('auto'), text: 'HANDOFF-E4', permissionMode: 'yolo' });
        assert.strictEqual(out.status, 400);
        assert.match(out.body.error, /permissionMode must be one of inherit, plan, manual/);
        ok('a request over the cap, or for bypass, is delivered with the mode left and both ends told');
    }

    // --- a turn in flight -----------------------------------------------------
    {
        setting = { ...SHIPPED, active: 'plan' };
        const { id, r } = await live('acceptEdits');
        r.send('SLOW800 a long turn');
        await until(() => r.state === 'busy', 3000, 'the slow turn');
        const out = await post(id, { from: sender('auto'), text: 'HANDOFF-F' });
        assert.strictEqual(out.status, 200);
        assert.strictEqual(out.body.queued, true);
        assert.deepStrictEqual([out.body.mode.after, out.body.mode.reason], ['acceptEdits', 'busy']);
        assert.match(out.body.mode.note, /a turn was running.*The plan mode was not applied.*run in acceptEdits until someone changes it/);
        await until(() => turns(id).some(t => /HANDOFF-F/.test(t.text)), 5000, 'the queued handoff');
        assert.strictEqual(starts(id).length, 1);
        assert.strictEqual(r.permissionMode, 'acceptEdits', 'as the note said');
        ok('a busy recipient keeps its mode, and the note says what it will run in');
    }

    // --- an orchestrator is left alone under the shipped defaults ------------
    {
        setting = SHIPPED;
        const id = dormant('auto', { orchestrator: { id: 'o' } });
        const out = await post(id, { from: sender('auto'), text: 'HANDOFF-G', permissionMode: 'plan' });
        assert.deepStrictEqual([out.body.mode.recipient, out.body.mode.after, out.body.mode.reason],
            ['orchestrator', 'auto', 'policy-never']);
        await until(() => starts(id).length === 1, 5000, 'the resume');
        assert.strictEqual(starts(id)[0].mode, 'auto');
        ok('an orchestrator is resumed in its own mode, though it had no process');
    }

    // --- Codex: the same answers reach a Codex process ------------------------
    {
        const id = CODEX_THREAD;
        codexIds.add(id);
        summaries.set(id, { sessionId: id, cwd: root, permissionMode: 'acceptEdits', orchestrator: null,
            runtime: 'codex' });

        // Inactive, shipped defaults: resumed in plan.
        setting = SHIPPED;
        let out = await post(id, { from: sender('auto'), text: 'HANDOFF-CX1' });
        assert.strictEqual(out.status, 200, JSON.stringify(out.body));
        assert.deepStrictEqual([out.body.mode.after, out.body.mode.reason], ['plan', 'policy-plan']);
        let r = pool.get(id);
        assert.strictEqual(r.runtime, 'codex');
        await until(() => r.state === 'idle' && codexGot('turn/start').length === 1, 5000, 'the Codex turn');
        let resume = codexGot('thread/resume');
        assert.strictEqual(resume.length, 1);
        assert.strictEqual(resume[0].got.params.sandbox, 'read-only', 'thread/resume in plan');
        let turn = codexGot('turn/start')[0].got.params;
        assert.deepStrictEqual(turn.collaborationMode && turn.collaborationMode.mode, 'plan');
        assert.strictEqual(turn.sandboxPolicy.type, 'readOnly');

        // Gone again; resumed under `never`: its own acceptEdits, not auto.
        r.retire();
        pool.runners.delete(id);
        setting = { ...SHIPPED, inactive: 'never' };
        out = await post(id, { from: sender('auto'), text: 'HANDOFF-CX2' });
        assert.deepStrictEqual([out.body.mode.after, out.body.mode.reason], ['acceptEdits', 'policy-never']);
        r = pool.get(id);
        await until(() => r.state === 'idle' && codexGot('turn/start').length === 2, 5000, 'the second Codex turn');
        resume = codexGot('thread/resume');
        assert.strictEqual(resume.length, 2);
        assert.deepStrictEqual([resume[1].got.params.approvalPolicy, resume[1].got.params.sandbox,
            resume[1].got.params.approvalsReviewer], ['on-request', 'workspace-write', 'user'],
        'acceptEdits — auto would have said auto_review');

        // Active now: inherit keeps the process and the mode on the next turn.
        setting = SHIPPED;
        const pid = codexGot('turn/start').pop().pid;
        out = await post(id, { from: sender('auto'), text: 'HANDOFF-CX3' });
        assert.deepStrictEqual([out.body.mode.recipient, out.body.mode.after, out.body.mode.reason],
            ['active', 'acceptEdits', 'inherit']);
        await until(() => codexGot('turn/start').length === 3, 5000, 'the third Codex turn');
        assert.strictEqual(pool.get(id), r, 'the same runner');
        turn = codexGot('turn/start').pop();
        assert.strictEqual(turn.pid, pid, 'the same app-server');
        assert.deepStrictEqual([turn.got.params.approvalPolicy, turn.got.params.sandboxPolicy.type,
            turn.got.params.approvalsReviewer], ['on-request', 'workspaceWrite', 'user']);

        // And a sender's choice is applied to it.
        await until(() => r.state === 'idle', 5000, 'the third turn to end');
        out = await post(id, { from: sender('auto'), text: 'HANDOFF-CX4', permissionMode: 'manual' });
        assert.deepStrictEqual([out.body.mode.after, out.body.mode.reason], ['manual', 'sender']);
        await until(() => codexGot('turn/start').length === 4, 5000, 'the fourth Codex turn');
        turn = codexGot('turn/start')[3].got.params;
        assert.deepStrictEqual([turn.approvalPolicy, turn.sandboxPolicy.type], ['untrusted', 'readOnly'],
            'manual, on Codex');
        assert.strictEqual(pool.get(id).permissionMode, 'manual');
        ok('Codex: resumed in plan, or in its own mode under never; inherit keeps it; a choice applies');
    }

    console.log(`handoff-mode-pool: ${pass} passed`);
})().catch((err) => {
    console.error(err);
    process.exitCode = 1;
}).finally(() => {
    for (const r of pool.runners.values()) { try { r.retire(); } catch { /* going */ } }
    setTimeout(() => {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* going away anyway */ }
        process.exit(process.exitCode || 0);
    }, 200);
});
