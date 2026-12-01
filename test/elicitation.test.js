'use strict';

// MCP elicitation as an ask — bridge/elicitation.js, both adapters, and a real
// Runner against a stub `claude` that elicits.
//
// Before this, an elicitation was answered by nobody: Claude's got an error
// reply (which the CLI turns into `cancel`), Codex's got -32601. So the cases
// that matter are the wire shapes going back — accept with the content, decline
// when the person says no, cancel when the bridge answers by itself — and that a
// bad answer never reaches the wire.
//
// No session host and a scratch data directory: nothing here touches the
// user's state.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'elicitation-test-'));
process.env.XDG_DATA_HOME = path.join(root, 'data');
process.env.XDG_CACHE_HOME = path.join(root, 'cache');
process.env.TGXCODE_NO_HOST = '1';
process.env.TGXCODE_PORT = '45941';

const stub = path.join(root, 'fake-claude.js');
const logFile = path.join(root, 'answers.ndjson');

// Speaks enough stream-json for one turn that elicits: `system/init`, a reply to
// every control request we send it, and per user turn naming one of the cases
// below a `control_request {subtype: "elicitation"}`. Whatever comes back for it
// is logged, then the turn ends — so a case can read exactly what went on the wire.
const STUB = `#!${process.execPath}
'use strict';
const readline = require('readline');
const fs = require('fs');
const argv = process.argv.slice(2);
const at = (f) => { const i = argv.indexOf(f); return i < 0 ? null : argv[i + 1]; };
const sessionId = at('--session-id') || at('--resume') || 'stub';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'system', subtype: 'init', session_id: sessionId, cwd: process.cwd(), model: 'stub', tools: [] });
const FORM = { type: 'object', required: ['name'], properties: {
    plan: { type: 'string', title: 'Plan', oneOf: [{ const: 'free', title: 'Free' }, { const: 'pro', title: 'Pro' }] },
    name: { type: 'string', title: 'Your name', minLength: 2 },
    seats: { type: 'integer', minimum: 1, maximum: 10 },
    agree: { type: 'boolean', default: false },
} };
const end = (text) => out({ type: 'result', subtype: 'success', is_error: false, result: text,
    duration_ms: 1, num_turns: 1, total_cost_usd: 0, session_id: sessionId });
readline.createInterface({ input: process.stdin }).on('line', (line) => {
    let m; try { m = JSON.parse(line); } catch { return; }
    if (m.type === 'control_request') {
        return out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
    }
    if (m.type === 'control_response') {
        fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(m.response) + '\\n');
        return setTimeout(() => end('elicited:' + ((m.response.response || {}).action || m.response.subtype)), 50);
    }
    if (m.type !== 'user') return;
    const text = (m.message.content || []).map(b => b.text || '').join('');
    const id = 'el-' + Math.random().toString(36).slice(2);
    const base = { subtype: 'elicitation', mcp_server_name: 'billing', message: 'Pick a plan' };
    if (/ELICITURL/.test(text)) {
        return out({ type: 'control_request', request_id: id, request: { ...base, mode: 'url',
            url: 'https://example.test/auth?x=1', elicitation_id: 'e1' } });
    }
    if (/ELICITBAD/.test(text)) {
        return out({ type: 'control_request', request_id: id, request: { ...base,
            requested_schema: { type: 'object', properties: { deep: { type: 'object', properties: {} } } } } });
    }
    if (/ELICIT/.test(text)) {
        return out({ type: 'control_request', request_id: id, request: { ...base, mode: 'form',
            requested_schema: FORM, property_order: ['name', 'plan', 'seats', 'agree'] } });
    }
    end(text);
}).on('close', () => process.exit(0));
`;
fs.writeFileSync(stub, STUB, { mode: 0o755 });
process.env.TGXCODE_CLAUDE_BIN = stub;
process.env.FAKE_LOG = logFile;

const elicitation = require('../bridge/elicitation.js');
const claudeRt = require('../bridge/runtimes/claude/process.js');
const codexRt = require('../bridge/runtimes/codex/process.js');
const { Runner } = require('../bridge/runner.js');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, ms, what) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) { if (fn()) return; await sleep(25); }
    assert.fail(`timed out after ${ms}ms waiting for ${what}`);
}
const answers = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []);
const reset = () => fs.rmSync(logFile, { force: true });

// ── the normaliser ──────────────────────────────────────────────────────
{
    const input = elicitation.normalize({
        server: 'srv', message: 'm', mode: 'form', order: ['b', 'a'],
        schema: { type: 'object', required: ['a'], properties: {
            a: { type: 'string', format: 'email', title: 'A' },
            b: { type: 'string', enum: ['x', 'y'], enumNames: ['Ex', 'Why'] },
            c: { type: 'number', minimum: 0, maximum: 1.5 },
            d: { type: 'array', items: { anyOf: [{ const: 'p', title: 'P' }, { const: 'q', title: 'Q' }] }, maxItems: 1 },
            e: { type: 'array', items: { type: 'string', enum: ['r', 's'] } },
        } },
    });
    assert.ok(!input.unsupported, input.unsupported);
    assert.deepStrictEqual(input.fields.map(f => f.name), ['b', 'a', 'c', 'd', 'e'], 'property_order first, then the rest');
    assert.deepStrictEqual(input.fields.map(f => f.type), ['enum', 'string', 'number', 'multi', 'multi']);
    assert.deepStrictEqual(input.fields[0].options, [{ value: 'x', label: 'Ex' }, { value: 'y', label: 'Why' }]);
    assert.strictEqual(input.fields[1].required, true);
    assert.strictEqual(input.fields[1].format, 'email');

    const v = (content) => elicitation.validate(input, content);
    assert.strictEqual(v({}).ok, false, 'required');
    assert.strictEqual(v({ a: 'nope' }).ok, false, 'format');
    assert.strictEqual(v({ a: 'a@b.co', b: 'z' }).ok, false, 'enum membership');
    assert.strictEqual(v({ a: 'a@b.co', c: 2 }).ok, false, 'maximum');
    assert.strictEqual(v({ a: 'a@b.co', d: ['p', 'q'] }).ok, false, 'maxItems');
    assert.strictEqual(v({ a: 'a@b.co', d: ['z'] }).ok, false, 'multi membership');
    const good = v({ a: 'a@b.co', b: 'y', c: '1.25', d: ['q'], extra: 'dropped' });
    assert.ok(good.ok, good.error);
    assert.deepStrictEqual(good.content, { a: 'a@b.co', b: 'y', c: 1.25, d: ['q'] }, 'coerced, and unknown keys dropped');
    assert.strictEqual(v('x').ok, false, 'content is an object');

    assert.ok(elicitation.normalize({ server: 's', schema: { properties: { o: { type: 'object' } } } }).unsupported);
    assert.ok(elicitation.normalize({ server: 's', mode: 'openai/userVerification' }).unsupported);
    assert.ok(elicitation.normalize({ server: 's', mode: 'url', url: 'javascript:alert(1)' }).unsupported);
    const u = elicitation.normalize({ server: 's', mode: 'url', url: 'https://h.test/p?q=1' });
    assert.strictEqual(u.host, 'h.test');
    assert.ok(elicitation.validate(u, undefined).ok, 'a URL accept carries no content');
    const long = elicitation.normalize({ server: 's', message: 'x'.repeat(10_000), schema: { properties: { a: { type: 'string', title: 't'.repeat(500) } } } });
    assert.strictEqual(long.message.length, 4000);
    assert.strictEqual(long.fields[0].title.length, 200);
    ok('the schema flattens to fields, odd shapes are unsupported, and answers are checked');
}

// ── the adapters' wire shapes ───────────────────────────────────────────
{
    const read = claudeRt.read || (claudeRt.ClaudeAdapter && claudeRt.ClaudeAdapter.read);
    const Adapter = claudeRt.ClaudeAdapter || claudeRt.Adapter || Object.values(claudeRt).find(v => typeof v === 'function' && v.prototype && v.prototype.answer);
    assert.ok(Adapter, 'the Claude adapter class');
    const evs = (typeof read === 'function' ? read : Adapter.prototype.read.bind(Adapter.prototype))({
        type: 'control_request', request_id: 'r1',
        request: { subtype: 'elicitation', mcp_server_name: 'srv', message: 'hi',
            requested_schema: { type: 'object', properties: { a: { type: 'string' } } } },
    });
    assert.strictEqual(evs.length, 1);
    assert.strictEqual(evs[0].type, 'ask');
    assert.strictEqual(evs[0].ask.kind, 'elicitation');
    assert.strictEqual(evs[0].ask.input.server, 'srv');
    const a = Adapter.prototype.answer.call({}, evs[0].ask, { behavior: 'allow', elicitation: { action: 'accept', content: { a: 'x' } } });
    assert.deepStrictEqual(a, { type: 'control_response', response: { subtype: 'success', request_id: 'r1',
        response: { action: 'accept', content: { a: 'x' } } } });
    const d = Adapter.prototype.answer.call({}, evs[0].ask, { behavior: 'deny', message: 'Stopped' });
    assert.deepStrictEqual(d.response.response, { action: 'cancel' }, 'a denial nobody chose is a cancel');
    ok('Claude: control_request elicitation is an ask, answered {action, content}');
}

{
    const Proc = codexRt.CodexProcess || codexRt.CodexAdapter || Object.values(codexRt).find(v => typeof v === 'function' && v.prototype && v.prototype._serverRequest);
    assert.ok(Proc, 'the Codex adapter class');
    const self = Object.create(Proc.prototype);
    self.answered = new Set();
    self.items = new Map();
    const evs = Proc.prototype._serverRequest.call(self, { id: 7, method: 'mcpServer/elicitation/request',
        params: { serverName: 'srv', threadId: 't', mode: 'form', message: 'hi',
            requestedSchema: { type: 'object', properties: { n: { type: 'integer' } } } } });
    assert.strictEqual(evs[0].type, 'ask');
    assert.strictEqual(evs[0].ask.kind, 'elicitation');
    const a = Proc.prototype.answer.call(self, evs[0].ask, { behavior: 'allow', elicitation: { action: 'accept', content: { n: 3 } } });
    assert.deepStrictEqual(a, { id: 7, result: { action: 'accept', content: { n: 3 } } });
    assert.ok(self.answered.has('7'), 'so the serverRequest/resolved after it is not a withdrawal');
    const d = Proc.prototype.answer.call(self, evs[0].ask, { behavior: 'deny', elicitation: { action: 'decline' } });
    assert.deepStrictEqual(d, { id: 7, result: { action: 'decline', content: null } });
    ok('Codex: mcpServer/elicitation/request is an ask, answered {action, content}');
}

// ── a real Runner against the stub ──────────────────────────────────────
const made = [];
function runner({ viewer = true } = {}) {
    const r = new Runner({ sessionId: randomUUID(), cwd: root, isNew: true });
    r.hasViewer = () => viewer;
    made.push(r);
    return r;
}

(async () => {
    {
        reset();
        const r = runner();
        const seen = [];
        r.on('permission-request', p => seen.push(p));
        r.send('ELICIT please');
        await until(() => r.pendingPermission, 5000, 'the elicitation card');
        const p = seen[0];
        assert.strictEqual(p.kind, 'elicitation');
        assert.deepStrictEqual(p.input.fields.map(f => f.name), ['name', 'plan', 'seats', 'agree']);
        assert.strictEqual(r.activity, 'Waiting for you: billing asks for input');

        const bad = r.answerPermission(p.requestId, 'allow', { content: { name: 'x' } });
        assert.strictEqual(bad.ok, false);
        assert.strictEqual(bad.invalid, true, 'a 400, not a 409');
        assert.ok(r.pendingPermission, 'and the card stays up');
        await sleep(100);
        assert.strictEqual(answers().length, 0, 'nothing went on the wire');

        const good = r.answerPermission(p.requestId, 'allow', { content: { name: 'Ada', plan: 'pro', seats: 3 } });
        assert.ok(good.ok, good.error);
        await until(() => r.lastResultText === 'elicited:accept', 3000, 'the turn to carry on');
        assert.deepStrictEqual(answers()[0].response, { action: 'accept', content: { name: 'Ada', plan: 'pro', seats: 3 } });
        assert.strictEqual(r.pendingPermission, null);
        assert.strictEqual(r.inFlight.length, 0, 'nothing left in flight');
        r.send('plain next');
        await until(() => r.lastResultText === 'plain next', 3000, 'the next message to be delivered');
        await r.stop({ hard: true });
        ok('accept sends the checked content; a bad answer is invalid and sends nothing');
    }

    {
        reset();
        const r = runner();
        const resolved = [];
        r.on('permission-resolved', p => resolved.push(p));
        r.send('ELICIT decline');
        await until(() => r.pendingPermission, 5000, 'the card');
        assert.ok(r.answerPermission(r.pendingPermission.id, 'deny').ok);
        await until(() => r.lastResultText === 'elicited:decline', 3000, 'the decline');
        assert.deepStrictEqual(answers()[0].response, { action: 'decline' });
        assert.strictEqual(resolved[0].outcome, 'declined');

        reset();
        r.send('ELICIT cancel');
        await until(() => r.pendingPermission, 5000, 'the second card');
        assert.ok(r.answerPermission(r.pendingPermission.id, 'deny', { action: 'cancel' }).ok);
        await until(() => answers().length === 1, 3000, 'the cancel');
        assert.deepStrictEqual(answers()[0].response, { action: 'cancel' });
        await r.stop({ hard: true });
        ok('deny is decline, and deny with action cancel is cancel');
    }

    {
        reset();
        const r = runner({ viewer: false });
        r.askHoldMs = () => 0;
        r.send('ELICIT nobody');
        await until(() => answers().length === 1, 5000, 'the auto-answer');
        assert.deepStrictEqual(answers()[0].response, { action: 'cancel' }, 'nobody to ask is a cancel, not a decline');
        await r.stop({ hard: true });
        ok('with no window and no hold, the request is cancelled');
    }

    {
        reset();
        const r = runner({ viewer: false });
        r.delegated = () => true;
        r.askHoldMs = () => 0;
        r.send('ELICIT worker');
        await until(() => answers().length === 1, 5000, 'the auto-answer');
        assert.deepStrictEqual(answers()[0].response, { action: 'cancel' },
            'an orchestrator does not hold a person’s form open');
        await r.stop({ hard: true });

        reset();
        const h = runner({ viewer: false });
        h.askHoldMs = () => 60_000;
        h.send('ELICIT held');
        await until(() => h.pendingPermission, 5000, 'the held card');
        assert.ok(h.pendingPermission.holdUntil > Date.now(), 'held like any other ask');
        assert.strictEqual(answers().length, 0);
        // A soft stop: the ask is answered before the interrupt, as the CLI
        // will not take an interrupt while it is blocked on us.
        h.stop();
        await until(() => answers().length === 1, 3000, 'the stop to answer it');
        assert.deepStrictEqual(answers()[0].response, { action: 'cancel' }, 'a stop cancels it');
        ok('a worker’s elicitation is not delegated; it is held like any ask, and a stop cancels it');
    }

    {
        reset();
        const r = runner();
        const notices = [];
        r.on('notice', n => notices.push(n));
        r.send('ELICITBAD');
        await until(() => answers().length === 1, 5000, 'the decline');
        assert.deepStrictEqual(answers()[0].response, { action: 'decline' });
        assert.ok(notices.some(n => n.kind === 'elicitation_unsupported'), 'and it is said out loud');
        assert.strictEqual(r.pendingPermission, null);

        reset();
        r.send('ELICITURL');
        await until(() => r.pendingPermission, 5000, 'the url card');
        assert.strictEqual(r.pendingPermission.input.mode, 'url');
        assert.strictEqual(r.pendingPermission.input.host, 'example.test');
        assert.ok(r.answerPermission(r.pendingPermission.id, 'allow').ok, 'a URL accept needs no content');
        await until(() => answers().length === 1, 3000, 'the accept');
        assert.deepStrictEqual(answers()[0].response, { action: 'accept' });
        await r.stop({ hard: true });
        ok('an unsupported form is declined with a notice; a URL is accepted without content');
    }
})().then(() => finish(0)).catch((err) => {
    console.error(err && err.stack || err);
    finish(1);
});

async function finish(code) {
    for (const r of made) { try { await r.stop({ hard: true }); } catch { /* gone */ } }
    await sleep(200);
    fs.rmSync(root, { recursive: true, force: true });
    if (!code) console.log(`\nelicitation: ${pass} passed`);
    process.exit(code);
}
