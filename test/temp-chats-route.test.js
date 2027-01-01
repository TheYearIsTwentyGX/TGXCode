'use strict';

// Temporary chats end to end, against a bridge of its own (bridge/temp-chats.js,
// `temp` on POST /api/sessions in bridge/routes/sessions.js).
//
// Its own bridge, HOME included, because this one deletes transcripts: nothing it
// can reach is the user's. The stub `claude` writes a transcript where the real
// one would, and holds a turn open when the message says "slow" — and, on
// SIGTERM, writes once more on its way out, which is the race the expiry has to
// win.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { freePort } = require('./free-port');

const ROOT = path.join(__dirname, '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-temp-route-')));
// Not under /tmp as the sessions see it: a session in /tmp is in no list at all.
const home = fs.mkdtempSync(path.join(ROOT, 'test', '.temp-chats-'));
const bin = path.join(tmp, 'bin');
const work = path.join(home, 'work');
const data = path.join(home, 'data');
const PROJECTS = path.join(home, '.claude', 'projects');
fs.mkdirSync(bin);
fs.mkdirSync(work, { recursive: true });
fs.mkdirSync(PROJECTS, { recursive: true });

fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
'use strict';
const fs = require('fs'), path = require('path');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
const at = (f) => { const i = argv.indexOf(f); return i < 0 ? null : argv[i + 1]; };
const sid = at('--session-id') || at('--resume');
if (!sid) process.exit(0);
const dir = path.join(${JSON.stringify(PROJECTS)}, process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
const file = path.join(dir, sid + '.jsonl');
const line = (type, text) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ type, uuid: require('crypto').randomUUID(), sessionId: sid,
        cwd: process.cwd(), timestamp: new Date().toISOString(),
        message: { role: type, content: [{ type: 'text', text }] } }) + '\\n');
};
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
process.on('SIGTERM', () => { setTimeout(() => { line('assistant', 'last words'); process.exit(0); }, 300); });
setInterval(() => {}, 1000);
out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: 'stub', tools: [], slash_commands: [] });
require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
    let m; try { m = JSON.parse(l); } catch { return; }
    if (m.type !== 'user') return;
    const c = m.message.content;
    const text = typeof c === 'string' ? c : c.filter(b => b.type === 'text').map(b => b.text).join('\\n');
    line('user', text);
    if (/slow/.test(text)) return;
    line('assistant', 'zebra answer');
    out({ type: 'result', subtype: 'success', is_error: false, result: 'zebra answer', duration_ms: 1,
        num_turns: 1, total_cost_usd: 0, session_id: sid });
});
`, { mode: 0o755 });

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
let PORT = 0;
let TOKEN = '';
const LOCAL = () => ({ authorization: `Bearer ${TOKEN}`, 'X-TGXCode-Client': '1', 'content-type': 'application/json' });
const PHONE = () => ({ ...LOCAL(), 'x-forwarded-for': '100.88.1.2', 'x-forwarded-proto': 'https',
    'x-forwarded-host': 'phone.example.ts.net' });

function call(method, p, body, headers = LOCAL()) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method, headers }, (res) => {
            const c = [];
            res.on('data', x => c.push(x));
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(Buffer.concat(c).toString('utf8')); } catch { /* not json */ }
                resolve({ status: res.statusCode, body: json });
            });
        });
        req.on('error', reject);
        if (body !== undefined) req.write(JSON.stringify(body));
        req.end();
    });
}

/** A window: an event stream that can follow a session. */
async function openWindow() {
    const w = { got: [], id: null };
    const req = http.request({ host: '127.0.0.1', port: PORT, path: '/api/events',
        headers: { authorization: `Bearer ${TOKEN}` } }, (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
            buf += c;
            for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) {
                const ev = /^event: (.+)$/m.exec(buf.slice(0, i));
                const d = /^data: (.+)$/m.exec(buf.slice(0, i));
                if (!ev || !d) continue;
                const e = { event: ev[1], data: JSON.parse(d[1]) };
                if (e.event === 'hello') w.id = e.data.clientId;
                w.got.push(e);
            }
        });
    });
    req.on('error', () => {});
    req.end();
    await until(() => w.id, 5000, 'hello');
    w.follow = (sessionId) => call('POST', '/api/subscribe', { clientId: w.id, sessionId, offset: 0 });
    w.close = () => req.destroy();
    return w;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, ms, what) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        const v = await fn();
        if (v) return v;
        await sleep(100);
    }
    throw new Error(`timed out waiting for ${what}`);
}
const files = (id) => fs.readdirSync(PROJECTS).flatMap(d => fs.readdirSync(path.join(PROJECTS, d))
    .filter(f => f.startsWith(id)).map(f => path.join(PROJECTS, d, f)));
const row = async (id) => (await call('GET', '/api/sessions')).body.sessions.find(s => s.sessionId === id);
const chatDir = (id) => path.join(data, 'tgxcode', 'temp-chats', id);

let bridge = null;
let win = null;

(async () => {
    PORT = await freePort();
    bridge = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
        cwd: ROOT,
        env: {
            ...process.env, HOME: home, XDG_DATA_HOME: data, XDG_CACHE_HOME: path.join(home, 'cache'),
            CLAUDE_CONFIG_DIR: '', TGXCODE_PREFS_DIR: path.join(home, 'prefs'), CODEX_HOME: path.join(home, 'codex'),
            TGXCODE_PORT: String(PORT), TGXCODE_NO_HOST: '1', TGXCODE_ROOTS: work,
            TGXCODE_CLAUDE_BIN: path.join(bin, 'claude'), PATH: `${bin}:${process.env.PATH}`,
        },
        stdio: process.env.DEBUG_BRIDGE ? 'inherit' : 'ignore',
    });
    await until(async () => {
        try { return (await call('GET', '/api/health', undefined, {})).status === 200; } catch { return false; }
    }, 15_000, 'the bridge');
    TOKEN = fs.readFileSync(path.join(data, 'tgxcode', 'token'), 'utf8').trim();
    win = await openWindow();

    const plain = (await call('POST', '/api/sessions', { cwd: work, prompt: 'keep me' })).body.sessionId;
    await until(() => row(plain), 10_000, 'an ordinary session');

    {
        const start = (o) => call('POST', '/api/sessions', { prompt: 'x', temp: {}, ...o });
        for (const bad of [{ cwd: work }, { worktree: { name: 'x' } }, { orchestrator: true }, { attempts: [{}, {}] },
            { runtime: 'codex' }, { prompt: '' }, { temp: true }, { temp: { minutes: 0 } }, { temp: { expiry: 'soon' } }]) {
            const r = await start(bad);
            assert.strictEqual(r.status, 400, JSON.stringify([bad, r.body]));
        }
        const r = await call('POST', '/api/sessions', { prompt: 'x', temp: {}, permissionMode: 'bypassPermissions' }, PHONE());
        assert.strictEqual(r.status, 403);
        assert.ok(!fs.readdirSync(path.join(data, 'tgxcode')).includes('temp-chats'), 'and none of them made a directory');
        ok('a start that asks for what a temporary chat has not got is refused, and makes nothing');
    }

    const timed = await call('POST', '/api/sessions', { prompt: 'is this viable', temp: { minutes: 5 } });
    assert.strictEqual(timed.status, 200, JSON.stringify(timed.body));
    const id = timed.body.sessionId;
    {
        const s = await until(() => row(id), 10_000, 'the chat in the list');
        assert.deepStrictEqual([s.temp.expiry, s.temp.minutes, s.temp.clock], ['timer', 5, 'away']);
        assert.strictEqual(s.projectName, 'Temporary chats');
        assert.strictEqual((await row(plain)).temp, null);
        assert.ok(fs.existsSync(chatDir(id)));
        const { projects } = (await call('GET', '/api/projects')).body;
        // One, the ordinary session's: filed under whatever checkout this test is in.
        assert.strictEqual(projects.length, 1);
        assert.strictEqual(projects[0].sessions, 1);
        const near = (await call('GET', '/api/sessions/addressable')).body.sessions.map(x => x.sessionId);
        assert.ok(near.includes(plain) && !near.includes(id));
        const found = JSON.stringify((await call('GET', '/api/search?q=zebra')).body);
        assert.ok(!found.includes(id), 'not searched');
        const board = JSON.stringify((await call('GET', '/api/taskboard?idle=all')).body);
        assert.ok(board.includes(plain) && !board.includes(id));
        assert.ok(JSON.stringify((await call('GET', '/api/overview')).body).includes(id), 'but on the live board');
        ok('it is in the session list and on the live board, and nowhere else');
    }
    {
        for (const f of [{ pinned: true }, { archived: true }, { snooze: { until: null } }]) {
            assert.strictEqual((await call('POST', `/api/sessions/${id}/flags`, f)).status, 400);
        }
        assert.strictEqual((await call('POST', `/api/sessions/${id}/flags`, { title: 'Idea' })).body.title, 'Idea');
        await until(async () => (await row(id)).temp.expiresAt, 5000, 'the countdown');
        await win.follow(id);
        assert.strictEqual((await row(id)).temp.expiresAt, null, 'open, so not counting');
        await win.follow(plain);
        const left = (await row(id)).temp.expiresAt - Date.now();
        assert.ok(left > 290_000 && left <= 300_000, String(left));
        ok('it can be renamed, not filed; opening it stops the countdown and leaving starts it again');
    }
    {
        const r = await call('DELETE', `/api/sessions/${id}`);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual(files(id), []);
        assert.ok(!fs.existsSync(chatDir(id)));
        ok('Delete takes its directory too');
    }
    {
        const r = await call('POST', '/api/sessions', { prompt: 'slow one', temp: { expiry: 'leave' } });
        const gone = r.body.sessionId;
        await until(() => row(gone), 10_000, 'the chat');
        await win.follow(gone);
        assert.strictEqual((await call('DELETE', `/api/sessions/${gone}`)).status, 409, 'a person is still told to stop it first');
        await sleep(4500);
        assert.ok(files(gone).length, 'kept while it is open');
        await win.follow(plain);
        await win.follow(gone);
        await sleep(4500);
        assert.ok(files(gone).length, 'looking away for a moment is not leaving');
        await win.follow(plain);
        const ev = await until(() => win.got.find(e => e.event === 'session-deleted' && e.data.sessionId === gone), 12_000, 'it to go');
        assert.strictEqual(ev.data.reason, 'left');
        assert.strictEqual(await row(gone), undefined);
        // Past the stub's last words, and a pass or two after them.
        await sleep(1500);
        assert.deepStrictEqual(files(gone), []);
        assert.ok(!fs.existsSync(chatDir(gone)));
        const send = await call('POST', `/api/sessions/${gone}/send`, { text: 'hello?' });
        assert.ok(send.status >= 400, 'and takes no message');
        const log = fs.existsSync(path.join(data, 'tgxcode', 'notifications.jsonl'))
            ? fs.readFileSync(path.join(data, 'tgxcode', 'notifications.jsonl'), 'utf8') : '';
        assert.ok(!log.includes(gone) && !log.includes(id));
        ok('leaving mid-turn stops the turn, then deletes the chat for good');
    }
    {
        assert.ok(await row(plain), 'the ordinary session is untouched');
        assert.strictEqual(files(plain).length, 1);
        await call('PUT', '/api/prefs', { scope: 'user', patch: { tempChats: { enabled: false } } });
        const r = await call('POST', '/api/sessions', { prompt: 'x', temp: {} });
        assert.strictEqual(r.status, 403);
        assert.strictEqual(r.body.code, 'temp-chats-off');
        ok('ordinary sessions are left alone, and turning it off refuses new ones');
    }
})().then(() => {
    console.log(`\n${pass} groups passed`);
}, (err) => {
    console.error(err);
    process.exitCode = 1;
}).finally(() => {
    if (win) win.close();
    if (bridge) bridge.kill();
    setTimeout(() => {
        for (const d of [tmp, home]) fs.rmSync(d, { recursive: true, force: true });
    }, 1000);
});
