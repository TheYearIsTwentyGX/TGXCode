'use strict';

// The replay stub (test/fixtures/codex/stub.js) standing in for `codex` behind a
// whole bridge, the way a dev bridge runs it with TGXCODE_CODEX_BIN.
//
// It used to time out. plain.ndjson was recorded as initialize, account/read,
// model/list, account/rateLimits/read, thread/start; the adapter's handshake is
// initialize, initialized, account/read, thread/start. The strict stub took the
// adapter's `thread/start` for the recorded `model/list`, answered it with the
// model list, and the session never learned a thread id: `POST /api/sessions`
// waited its thirty seconds and said "Codex did not open the conversation". Real
// Codex was never affected. Three checks, one per half of the fix and one so it
// cannot drift again:
//
//   1. plain.ndjson opens exactly as the adapter's handshake does, so a change to
//      the handshake fails here, naming record.js, rather than on a dev bridge;
//   2. a real Runner on the strict stub mints the recorded thread and finishes
//      its turn, with nothing mismatched — and still does over a recording whose
//      handshake has steps the adapter does not send;
//   3. the bridge's short-lived app-servers (models, quota) get the replies
//      recorded for their own requests, and one never recorded is refused
//      -32601, never answered with another request's reply.
//
// No bridge, no network, no Codex.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');

const FIX = path.join(__dirname, 'fixtures', 'codex');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-stub-'));
const bin = path.join(root, 'codex');
const logFile = path.join(root, 'wire.ndjson');

// Not 45888, and never reached: nothing here starts a bridge.
process.env.TGXCODE_PORT = '45945';
fs.writeFileSync(bin, `#!${process.execPath}\nrequire(${JSON.stringify(path.join(FIX, 'stub.js'))});\n`,
    { mode: 0o755 });
process.env.TGXCODE_CODEX_BIN = bin;
process.env.FAKE_CODEX_LOG = logFile;

const { Runner } = require('../bridge/runner.js');
const { CodexAdapter } = require('../bridge/runtimes/codex/process.js');
const { spawnAppServer, initialize } = require('../bridge/codex/client');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const read = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const plain = read(path.join(FIX, 'plain.ndjson'));
const kind = (m) => (typeof m.method === 'string'
    ? (m.id === undefined ? 'notify:' : 'request:') + m.method : 'response');
const wire = () => (fs.existsSync(logFile) ? read(logFile) : []);

async function until(fn, ms, what) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        if (fn()) return;
        await sleep(20);
    }
    assert.fail(`timed out after ${ms}ms waiting for ${what}`);
}

/** A Runner on the stub over `fixture`, sent one message; resolves when its turn ends. */
async function runOn(fixture) {
    fs.rmSync(logFile, { force: true });
    process.env.FAKE_CODEX_FIXTURE = fixture;
    const r = new Runner({ sessionId: randomUUID(), cwd: root, isNew: true, runtime: 'codex',
        permissionMode: 'auto' });
    r.hasViewer = () => true;
    const placeholder = r.sessionId;
    r.send('hello');
    try {
        await until(() => r.state === 'idle' && r.lastResultText === 'pong', 5000,
            `the turn over ${path.basename(fixture)}`);
    } finally {
        r.stop({ hard: true });
    }
    return { r, placeholder };
}

(async () => {
    // --- 1. the recording opens as the adapter does --------------------------------------------
    {
        const said = [];
        const a = new CodexAdapter({
            rpc: async (method) => {
                said.push(`request:${method}`);
                if (method === 'account/read') return { account: { type: 'chatgpt' } };
                return {};
            },
            notify: (o) => { said.push(`notify:${o.method}`); return true; },
        });
        await a.handshake({ cwd: root, isNew: true, permissionMode: 'auto' });
        said.push('request:turn/start');
        const recorded = plain.filter(e => e.dir === 'send').map(e => kind(e.msg)).slice(0, said.length);
        assert.deepStrictEqual(recorded, said, 'plain.ndjson does not open the way the adapter does: '
            + 're-record it with `node test/fixtures/codex/record.js plain` (see its header)');
        const start = plain.find(e => e.dir === 'send' && e.msg.method === 'thread/start').msg.params;
        assert.ok(start.config && start.config['mcp_servers.tgxcode'],
            'and it was recorded with the thread config the adapter sends, our MCP server in it');
        ok('plain.ndjson opens with the adapter\'s own handshake');
    }

    // --- 2. a Runner on the strict stub mints and finishes ---------------------------------------
    const minted = plain.find(e => e.msg.result && e.msg.result.thread).msg.result.thread.id;
    {
        const { r, placeholder } = await runOn(path.join(FIX, 'plain.ndjson'));
        assert.notStrictEqual(r.sessionId, placeholder);
        assert.strictEqual(r.sessionId, minted, 'the id plain.ndjson\'s thread/start minted');
        assert.deepStrictEqual(wire().filter(l => l.mismatch), [], 'the conversation was the recorded one');
        ok('a Runner on the stub over plain.ndjson mints the recorded thread and ends its turn');
    }
    {
        // The shape plain.ndjson had before: two requests the adapter never sends,
        // inside the handshake. Skipped forward over, not answered in their place.
        const sends = (m) => plain.findIndex(e => e.dir === 'send' && e.msg.method === m);
        const extra = plain.slice(sends('model/list'));
        const before = plain.slice(0, sends('model/list'));
        const at = before.findIndex(e => e.dir === 'send' && e.msg.method === 'thread/start');
        const old = [...before.slice(0, at), ...extra, ...before.slice(at)];
        const file = path.join(root, 'old-order.ndjson');
        fs.writeFileSync(file, old.map(e => JSON.stringify(e)).join('\n') + '\n');
        const { r } = await runOn(file);
        assert.strictEqual(r.sessionId, minted);
        const skipped = wire().filter(l => l.mismatch);
        assert.strictEqual(skipped.length, 1, 'the divergence is still logged');
        assert.strictEqual(skipped[0].mismatch.got, 'request:thread/start');
        assert.ok(skipped[0].mismatch.skippedTo > skipped[0].mismatch.at, 'and skipped forward over');
        ok('a recording with handshake steps the adapter does not send still mints');
    }

    // --- 3. the bridge's short-lived app-servers --------------------------------------------------
    /** One fresh stub, as bridge/codex/client.js's withAppServer starts one, asked `fn`. */
    async function shortLived(fn) {
        process.env.FAKE_CODEX_FIXTURE = path.join(FIX, 'plain.ndjson');
        const { child, rpc } = spawnAppServer({ log: () => {}, timeoutMs: 3000 });
        try {
            await initialize(rpc);
            return await fn(rpc);
        } finally {
            child.stdin.end();
            await new Promise(r => child.once('exit', r));
        }
    }
    {
        // bridge/codex/quota.js
        await shortLived(async (rpc) => {
            const account = await rpc.request('account/read', { refreshToken: false });
            assert.ok(account.account, 'account/read gets its own reply');
            const limits = await rpc.request('account/rateLimits/read', {});
            assert.ok(limits.rateLimits, 'the quota\'s ask gets the recorded rate limits, not a thread');
        });
        // bridge/codex/models.js
        await shortLived(async (rpc) => {
            const models = await rpc.request('model/list', {});
            assert.ok(Array.isArray(models.data), 'model/list gets the recorded list');
        });
        // bridge/codex/skills.js, which no recording here has asked
        await shortLived(async (rpc) => {
            const err = await rpc.request('skills/list', { cwds: [root] }).then(() => null, e => e);
            assert.ok(err && err.code === -32601, 'a request never recorded is refused, not answered as another');
        });
        ok('the quota and model app-servers get the replies recorded for their own requests');
    }

    fs.rmSync(root, { recursive: true, force: true });
    console.log(`\ncodex-stub: ${pass} passed`);
    process.exit(0);
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
