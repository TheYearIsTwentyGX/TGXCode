'use strict';

// The task tools' side of dependencies (bridge/mcp.js), spoken to over stdio as
// `claude` would, against a stub bridge — the harness test/mcp.test.js uses.
//
//   suggest_session  prints the ref Claude Code names in `_meta`, and warns,
//                    rather than refuses, about a blocker nothing answers to.
//   find_tasks       `ready: true` asks for the queue and prints what waits.
//   start_task       a blocked task is refused by name; force claims it, and the
//                    prompt handed back carries the acceptance checklist.
//
// **Its own XDG_DATA_HOME**, so the token the tools read is a throwaway one.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-task-mcp-'));
fs.mkdirSync(path.join(home, 'tgxcode'), { recursive: true });
fs.writeFileSync(path.join(home, 'tgxcode', 'token'), 'test-token\n');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

const answers = new Map();
const seen = [];
const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
        const [route, query = ''] = req.url.split('?');
        seen.push({ method: req.method, route, query: new URLSearchParams(query), body: raw ? JSON.parse(raw) : null });
        const a = answers.get(`${req.method} ${route}`) || { status: 404, body: { error: 'stub: no answer' } };
        res.writeHead(a.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(a.body));
    });
});

function startMcp(port) {
    const child = spawn(process.execPath, [
        path.join(__dirname, '..', 'bridge', 'mcp.js'), '--port', String(port), '--session', 'me',
    ], { env: { ...process.env, XDG_DATA_HOME: home }, stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '';
    const waiting = new Map();
    child.stdout.on('data', (c) => {
        buf += c;
        let i;
        while ((i = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            if (!line.trim()) continue;
            const msg = JSON.parse(line);
            const w = waiting.get(msg.id);
            if (w) { waiting.delete(msg.id); w(msg); }
        }
    });
    let next = 1;
    const call = (name, args, meta) => new Promise((resolve) => {
        seen.length = 0;
        const id = next++;
        waiting.set(id, (r) => resolve({ text: r.result.content[0].text, isError: !!r.result.isError }));
        const params = { name, arguments: args, ...(meta ? { _meta: meta } : {}) };
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params }) + '\n');
    });
    return { child, call };
}

const SCHEMA = { id: 'toolu_1', sessionId: 'me', title: 'Add the schema', prompt: 'Schema.', status: 'open',
    blockers: [], acceptance: [], session: { title: 'Orchestrator' } };
const API = { id: 'toolu_2', sessionId: 'me', title: 'Build the API', prompt: 'API.', status: 'open',
    blockers: [{ task: 'me:toolu_1', title: 'Add the schema', status: 'open', note: null }],
    waitingOn: ['me:toolu_1'], blocked: true, cycle: null,
    acceptance: ['the route answers 200', 'docs/api.md documents it'], session: { title: 'Orchestrator' } };

(async () => {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const mcp = startMcp(server.address().port);
    try {
        // Filing: the ref comes back, and this process remembers it, so the
        // next call naming it is not warned about though the index lags.
        answers.set('GET /api/suggestions', { status: 200, body: { ready: true, suggestions: [] } });
        let r = await mcp.call('suggest_session', { prompt: 'Schema.' }, { 'claudecode/toolUseId': 'toolu_1' });
        assert.strictEqual(r.isError, false);
        assert.match(r.text, /task: me:toolu_1/);
        r = await mcp.call('suggest_session', { prompt: 'API.', blockedBy: ['toolu_1'] },
            { 'claudecode/toolUseId': 'toolu_2' });
        assert.doesNotMatch(r.text, /Warning/, 'a task this process just filed is known');
        assert.strictEqual(seen.length, 0, 'and not looked up');
        ok('suggest_session prints its ref from _meta, and knows what it filed itself');

        r = await mcp.call('suggest_session', { prompt: 'UI.', blockedBy: ['toolu_9', 'other:toolu_3'] },
            { 'claudecode/toolUseId': 'toolu_4' });
        assert.strictEqual(r.isError, false, 'filed all the same: the call is in the transcript');
        assert.match(r.text, /Warning: no task answers to me:toolu_9, other:toolu_3/);
        assert.deepStrictEqual(seen.map(s => s.query.get('session')).sort(), ['me', 'other']);
        r = await mcp.call('suggest_session', { prompt: 'Codex.' });
        assert.match(r.text, /find_tasks session: "self"/, 'no _meta id: say how to find the ref');
        ok('suggest_session warns, rather than refuses, about a blocker nothing answers to');

        // The queue.
        answers.set('GET /api/suggestions', { status: 200, body: { ready: true, suggestions: [API] } });
        r = await mcp.call('find_tasks', { ready: true, status: ['started'] });
        assert.strictEqual(seen[0].query.get('ready'), '1');
        assert.strictEqual(seen[0].query.get('status'), null, 'ready takes the place of status');
        assert.match(r.text, /waiting on:\n {6}Add the schema \[open\] me:toolu_1/);
        assert.match(r.text, /acceptance:\n {6}- the route answers 200/);
        answers.set('GET /api/suggestions', { status: 200, body: { ready: true, suggestions: [] } });
        r = await mcp.call('find_tasks', { ready: true });
        assert.match(r.text, /No task is ready/);
        ok('find_tasks ready: true asks for the queue, and prints what each task waits on');

        // Refused, then forced.
        answers.set('GET /api/suggestions', { status: 200, body: { ready: true, suggestions: [SCHEMA, API] } });
        answers.set('POST /api/sessions/me/suggestions/toolu_2', { status: 200, body: { ok: true } });
        r = await mcp.call('start_task', { task: 'me:toolu_2', as: 'subagent' });
        assert.strictEqual(r.isError, true);
        assert.match(r.text, /waiting on "Add the schema" \(me:toolu_1, open\)/);
        assert.ok(!seen.some(s => s.method === 'POST'), 'no claim was attempted');
        ok('start_task refuses a blocked task, naming the blocker');

        r = await mcp.call('start_task', { task: 'me:toolu_2', as: 'subagent', force: true, extra: 'Stack it.' });
        assert.strictEqual(r.isError, false, r.text);
        const claim = seen.find(s => s.method === 'POST');
        assert.strictEqual(claim.body.force, true, 'force reaches the bridge, which guards the claim too');
        assert.match(r.text, /--- prompt ---\nAPI\./);
        assert.match(r.text, /## Acceptance criteria[\s\S]*- \[ \] the route answers 200\n- \[ \] docs\/api\.md documents it/);
        assert.ok(r.text.endsWith('---\n\nStack it.'));

        answers.set('POST /api/suggestions/me/toolu_2/start', { status: 409, body: {
            error: 'that task is waiting on "Add the schema" (me:toolu_1, open) — finish it first, or pass force: true to start it anyway',
            blocked: true } });
        r = await mcp.call('start_task', { task: 'me:toolu_2', as: 'session' });
        assert.strictEqual(r.isError, true);
        assert.match(r.text, /waiting on "Add the schema"/, "the bridge's refusal is passed on as it is");
        assert.strictEqual(seen[0].body.force, undefined, 'force is sent only when asked for');
        ok('start_task with force claims it, and the prompt carries the acceptance checklist');
    } finally {
        mcp.child.kill();
        server.close();
        fs.rmSync(home, { recursive: true, force: true });
    }
    console.log(`\n${pass} groups passed`);
})().catch((err) => { console.error(err); process.exit(1); });
