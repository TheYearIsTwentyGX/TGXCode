'use strict';

// create_project end to end, against a bridge of its own (bridge/routes/projects.js).
//
// Its own bridge rather than the LIVE one: it starts sessions, writes a settings
// file and makes folders, and every one of those must land in this test's temp
// directory. So: its own XDG dirs and token, its own prefs, TGXCODE_ROOTS a
// scratch "home", a stub `claude` that logs each message with the directory it
// runs in, and a stub `gh` first on PATH that logs argv and never reaches GitHub.
//
// What it pins: the ask is held until the card is answered; nobody watching (and
// no push) refuses at once; a denial makes nothing; an approval makes the folder,
// git and the repository, starts a session there with the prompt as its first
// message, inherits `test`, and leaves the `project_created` row; a phone may not
// approve a public repository but may approve a local one; the asks list carries
// the files' text; auto-approval skips the card only where the user said.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { freePort } = require('./free-port');

const ROOT = path.join(__dirname, '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-projects-ask-')));
const bin = path.join(tmp, 'bin');
const home = path.join(tmp, 'home');
const work = path.join(home, 'work');
fs.mkdirSync(bin);
fs.mkdirSync(work, { recursive: true });
fs.writeFileSync(path.join(work, 'notes.txt'), 'the asking session works here\n');
const LOG = path.join(tmp, 'claude.log');
const GHLOG = path.join(tmp, 'gh.log');
const data = path.join(tmp, 'data');
const prefsDir = path.join(tmp, 'prefs');

fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
'use strict';
const fs = require('fs');
const argv = process.argv.slice(2);
const at = (f) => { const i = argv.indexOf(f); return i < 0 ? null : argv[i + 1]; };
const sid = at('--session-id') || at('--resume') || 'stub';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), model: 'stub', tools: [], slash_commands: [] });
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
    let m; try { m = JSON.parse(line); } catch { return; }
    if (m.type !== 'user') return;
    const text = (m.message.content || []).filter(b => b.type === 'text').map(b => b.text).join('\\n')
        || (typeof m.message.content === 'string' ? m.message.content : '');
    fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ sid, cwd: process.cwd(), text }) + '\\n');
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 1,
        num_turns: 1, total_cost_usd: 0, session_id: sid });
});
`, { mode: 0o755 });

fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(GHLOG)}
case "$1 $2" in
  "api user") echo '{"login":"me","name":"Me"}' ;;
  "api user/orgs") echo '[]' ;;
  "api repos/"*) echo 'HTTP 404: Not Found' >&2; exit 1 ;;
  "repo create")
    full="$3"; src=""
    shift 3
    while [ $# -gt 0 ]; do case "$1" in --source) src="$2"; shift ;; esac; shift; done
    git -C "$src" remote add origin "https://github.com/$full.git"
    echo "https://github.com/$full" ;;
  *) echo "stub gh: offline" >&2; exit 1 ;;
esac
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

/** An /api/events client: makes the bridge count somebody as watching, and collects events. */
function watch() {
    const got = [];
    const req = http.request({ host: '127.0.0.1', port: PORT, path: '/api/events', method: 'GET',
        headers: { authorization: `Bearer ${TOKEN}` } }, (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
            buf += c;
            let i;
            while ((i = buf.indexOf('\n\n')) >= 0) {
                const block = buf.slice(0, i);
                buf = buf.slice(i + 2);
                const ev = /^event: (.+)$/m.exec(block);
                const d = /^data: (.+)$/m.exec(block);
                if (ev && d) { try { got.push({ event: ev[1], data: JSON.parse(d[1]) }); } catch { /* keepalive */ } }
            }
        });
    });
    req.on('error', () => {});
    req.end();
    return { got, close: () => req.destroy() };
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
const logged = () => (fs.existsSync(LOG)
    ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
const ghLogged = () => (fs.existsSync(GHLOG) ? fs.readFileSync(GHLOG, 'utf8').trim().split('\n') : []);
const notes = (id) => {
    const f = path.join(data, 'tgxcode', 'session-notes', `${id}.jsonl`);
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l).event) : [];
};

let bridge = null;
let watcher = null;

(async () => {
    PORT = await freePort();
    bridge = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
        cwd: ROOT,
        env: {
            ...process.env,
            XDG_DATA_HOME: data,
            XDG_CACHE_HOME: path.join(tmp, 'cache'),
            TGXCODE_PREFS_DIR: prefsDir,
            CODEX_HOME: path.join(tmp, 'codex'),
            TGXCODE_PORT: String(PORT),
            TGXCODE_NO_HOST: '1',
            TGXCODE_ROOTS: home,
            TGXCODE_CLAUDE_BIN: path.join(bin, 'claude'),
            PATH: `${bin}:${process.env.PATH}`,
            GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
            GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
            GIT_CONFIG_NOSYSTEM: '1',
        },
        stdio: process.env.DEBUG_BRIDGE ? 'inherit' : 'ignore',
    });
    await until(async () => {
        try { return (await call('GET', '/api/health', undefined, {})).status === 200; } catch { return false; }
    }, 15_000, 'the bridge');
    TOKEN = fs.readFileSync(path.join(data, 'tgxcode', 'token'), 'utf8').trim();

    // The session that asks: a test session in auto mode.
    const creator = await call('POST', '/api/sessions', { cwd: work, prompt: 'hello', test: true, permissionMode: 'auto' });
    assert.strictEqual(creator.status, 200, JSON.stringify(creator.body));
    const me = creator.body.sessionId;
    await until(() => logged().some(l => l.sid === me), 10_000, 'the asking session to start');

    // --- nobody watching ---------------------------------------------------
    {
        const r = await call('POST', '/api/projects/ask', { sessionId: me, path: path.join(home, 'Teach', 'a'), prompt: 'x' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.denied, true);
        assert.match(r.body.reason, /nobody is watching/);
        assert.ok(!fs.existsSync(path.join(home, 'Teach')));
        ok('with nobody watching and no push set up, the ask is refused at once and nothing is made');
    }

    watcher = watch();
    await sleep(200);

    // --- refused before any card -------------------------------------------
    {
        let r = await call('POST', '/api/projects/ask', { sessionId: me, path: path.join(tmp, 'outside'), prompt: 'x' });
        assert.strictEqual(r.status, 403);
        r = await call('POST', '/api/projects/ask', { sessionId: me, path: work, prompt: 'x' });
        assert.strictEqual(r.status, 409);
        r = await call('POST', '/api/projects/ask', { sessionId: me, path: path.join(home, 'b'), prompt: 'x',
            permissionMode: 'dontAsk' });
        assert.strictEqual(r.status, 400);
        assert.match(r.body.error, /more permissive/);
        r = await call('POST', '/api/projects/ask', { sessionId: me, path: path.join(home, 'b'), prompt: 'x' }, PHONE());
        assert.strictEqual(r.status, 403);
        assert.strictEqual(r.body.remote, true);
        r = await call('GET', `/api/projects/check?path=${encodeURIComponent(path.join(home, 'b'))}`, undefined, PHONE());
        assert.strictEqual(r.status, 403);
        assert.ok(!watcher.got.some(e => e.event === 'project-ask'), 'no card for any of them');
        ok('outside the roots, an occupied folder, a mode above the asker\'s and a phone asking are refused with no card');
    }

    // --- denied ------------------------------------------------------------
    {
        const target = path.join(home, 'Teach', 'denied');
        const pending = call('POST', '/api/projects/ask', { sessionId: me, path: target, prompt: '/teach x',
            github: { visibility: 'public' }, files: [{ path: 'README.md', content: '# x\n' }] });
        const ev = await until(() => watcher.got.find(e => e.event === 'project-ask' && e.data.path === target), 5000, 'the card');
        assert.strictEqual(ev.data.kind, 'project');
        assert.strictEqual(ev.data.github.visibility, 'public');
        assert.strictEqual(ev.data.files[0].content, '# x\n');
        assert.strictEqual(ev.data.createdBy.sessionId, me);
        assert.strictEqual(ev.data.remoteApprove, false);
        const list = await call('GET', '/api/projects/asks', undefined, PHONE());
        assert.strictEqual(list.status, 200);
        assert.strictEqual(list.body.asks[0].files[0].content, '# x\n');
        const phone = await call('POST', `/api/projects/asks/${ev.data.id}/approve`, {}, PHONE());
        assert.strictEqual(phone.status, 403);
        assert.match(phone.body.error, /public/);
        const d = await call('POST', `/api/projects/asks/${ev.data.id}/deny`, {}, PHONE());
        assert.strictEqual(d.status, 200);
        const r = await pending;
        assert.deepStrictEqual(r.body, { denied: true, reason: 'denied' });
        assert.ok(!fs.existsSync(target), 'nothing on disk');
        assert.ok(!ghLogged().some(l => l.startsWith('repo create')), 'no repository');
        await until(() => watcher.got.some(e => e.event === 'project-resolved' && e.data.outcome === 'denied'), 3000, 'the resolved event');
        const again = await call('POST', `/api/projects/asks/${ev.data.id}/deny`, {});
        assert.strictEqual(again.status, 409);
        ok('the card carries the plan; a phone cannot approve a public repo but can deny; a denial makes nothing');
    }

    // --- approved ----------------------------------------------------------
    {
        const target = path.join(home, 'Teach', 'photosynthesis');
        const pending = call('POST', '/api/projects/ask', { sessionId: me, path: '~/Teach/photosynthesis'.replace('~', home),
            prompt: '/teach photosynthesis', title: 'Teach: photosynthesis', github: {},
            files: [{ path: 'CLAUDE.md', content: 'Teaching workspace.\n' }] });
        const ev = await until(() => watcher.got.find(e => e.event === 'project-ask' && e.data.path === target), 5000, 'the card');
        assert.strictEqual(ev.data.remoteApprove, true);
        assert.ok(!fs.existsSync(target), 'nothing before the answer');
        const status = await call('GET', `/api/sessions/${me}/runner`, undefined);
        if (status.status === 200 && status.body) {
            const pa = status.body.projectAsk || (status.body.status && status.body.status.projectAsk);
            if (pa) assert.strictEqual(pa.files[0].content, undefined, 'the status carries no file text');
        }
        const a = await call('POST', `/api/projects/asks/${ev.data.id}/approve`, {}, PHONE());
        assert.strictEqual(a.status, 200, JSON.stringify(a.body));
        assert.strictEqual(a.body.ok, true, JSON.stringify(a.body.steps));
        const r = await pending;
        assert.strictEqual(r.body.approved, true);
        assert.strictEqual(r.body.sessionId, a.body.sessionId);
        const git = (...args) => execFileSync('git', ['-C', target, ...args], { encoding: 'utf8' }).trim();
        assert.strictEqual(git('branch', '--show-current'), 'main');
        assert.strictEqual(git('ls-files'), 'CLAUDE.md');
        assert.strictEqual(git('remote', 'get-url', 'origin'), 'https://github.com/me/photosynthesis.git');
        assert.ok(ghLogged().some(l => /^repo create me\/photosynthesis --private /.test(l)), ghLogged().join('\n'));
        const newId = a.body.sessionId;
        const first = await until(() => logged().find(l => l.sid === newId), 10_000, 'the new session\'s first message');
        assert.strictEqual(first.cwd, target);
        assert.strictEqual(first.text, '/teach photosynthesis');
        const row = notes(newId)[0];
        assert.strictEqual(row.subtype, 'project_created');
        assert.strictEqual(row.from, me);
        assert.match(row.text, /at your request/);
        assert.ok(notes(me).some(n => n.subtype === 'project_created' && n.to === newId), 'and a row in the asker');
        // Written on a debounce. `test` because the asking session is one, so a
        // probe's projects never reach the everyday window; the title as asked.
        const flags = await until(() => {
            try {
                const f = JSON.parse(fs.readFileSync(path.join(data, 'tgxcode', 'flags.json'), 'utf8'));
                return (f.test || []).includes(newId) ? f : null;
            } catch { return null; }
        }, 5000, 'the new session to be labelled a test session');
        assert.strictEqual(flags.titles[newId], 'Teach: photosynthesis');
        await until(() => watcher.got.some(e => e.event === 'project-resolved' && e.data.outcome === 'created'
            && e.data.newSessionId === newId), 3000, 'the created event');
        ok('approved from a phone (private): folder, git, origin, a session there with the prompt, and both rows');
    }

    // --- auto-approval -----------------------------------------------------
    {
        const parent = path.join(home, 'Scratch');
        const saved = await call('PUT', '/api/prefs', { scope: 'user', patch: { projects: { autoApproveUnder: [parent] } } });
        assert.strictEqual(saved.status, 200, JSON.stringify(saved.body));
        const before = watcher.got.filter(e => e.event === 'project-ask').length;
        const r = await call('POST', '/api/projects/ask', { sessionId: me, path: path.join(parent, 'quick'), prompt: 'go' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.auto, true);
        assert.strictEqual(r.body.ok, true, JSON.stringify(r.body.steps));
        assert.ok(fs.existsSync(path.join(parent, 'quick', '.git')));
        assert.strictEqual(watcher.got.filter(e => e.event === 'project-ask').length, before, 'no card');
        assert.ok(notes(me).some(n => /without a card/.test(n.text)), 'but a row in the asker');
        // GitHub under the same folder still asks.
        const pending = call('POST', '/api/projects/ask', { sessionId: me, path: path.join(parent, 'withgh'), prompt: 'go', github: {} });
        const ev = await until(() => watcher.got.find(e => e.event === 'project-ask' && e.data.path === path.join(parent, 'withgh')),
            5000, 'a card for the GitHub one');
        await call('POST', `/api/projects/asks/${ev.data.id}/deny`, {});
        await pending;
        ok('auto-approval skips the card under a chosen folder, still leaves a row, and GitHub still asks');
    }

    // --- the agent hangs up --------------------------------------------------
    {
        const target = path.join(home, 'hangup');
        const req = http.request({ host: '127.0.0.1', port: PORT, path: '/api/projects/ask', method: 'POST', headers: LOCAL() });
        req.on('error', () => {});
        req.end(JSON.stringify({ sessionId: me, path: target, prompt: 'x' }));
        const ev = await until(() => watcher.got.find(e => e.event === 'project-ask' && e.data.path === target), 5000, 'the card');
        req.destroy();
        await until(() => watcher.got.find(e => e.event === 'project-resolved' && e.data.id === ev.data.id), 5000, 'the withdrawal');
        const a = await call('POST', `/api/projects/asks/${ev.data.id}/approve`, {});
        assert.strictEqual(a.status, 409);
        assert.ok(!fs.existsSync(target));
        ok('an agent that stops waiting withdraws the card, and it can no longer be approved');
    }

    // --- a person makes one from the phone (POST /api/projects/new) ---------
    {
        const made = path.join(home, 'Ideas', 'phone-idea');
        const r = await call('POST', '/api/projects/new', { path: made }, PHONE());
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.ok, true, JSON.stringify(r.body.steps));
        assert.strictEqual(r.body.path, made);
        assert.ok(fs.existsSync(path.join(made, '.git')), 'git by default');
        assert.strictEqual(r.body.sessionId, null, 'no session: the client starts that');

        const plain = path.join(home, 'Ideas', 'no-git');
        const r2 = await call('POST', '/api/projects/new', { path: plain, git: false }, PHONE());
        assert.strictEqual(r2.status, 200, JSON.stringify(r2.body));
        assert.ok(fs.existsSync(plain) && !fs.existsSync(path.join(plain, '.git')), 'git: false is a bare folder');

        assert.strictEqual((await call('POST', '/api/projects/new', { path: made }, PHONE())).status, 409, 'not empty');
        assert.strictEqual((await call('POST', '/api/projects/new', { path: path.join(made, 'inner') }, PHONE())).status, 409,
            'inside another repository');
        assert.strictEqual((await call('POST', '/api/projects/new', { path: '/etc/nope' }, PHONE())).status, 403, 'outside the roots');
        assert.strictEqual((await call('POST', '/api/projects/new', { path: `${home}/Ideas/../x` }, PHONE())).status, 400, 'a .. segment');

        const off = await call('PUT', '/api/prefs', { scope: 'user', patch: { projects: { fromPhone: false } } });
        assert.strictEqual(off.status, 200, JSON.stringify(off.body));
        const refused = await call('POST', '/api/projects/new', { path: path.join(home, 'Ideas', 'later') }, PHONE());
        assert.strictEqual(refused.status, 403);
        assert.strictEqual(refused.body.remote, true);
        assert.ok(!fs.existsSync(path.join(home, 'Ideas', 'later')));
        const desk = await call('POST', '/api/projects/new', { path: path.join(home, 'Ideas', 'desk') });
        assert.strictEqual(desk.status, 200, 'the desk is not gated by the phone switch');
        assert.strictEqual((await call('PUT', '/api/prefs', { scope: 'user', patch: { projects: { fromPhone: true } } },
            PHONE())).status, 403, 'and a phone cannot switch it back on');
        ok('a phone makes a project folder with git, under the path rules, unless the desk switched it off');
    }
})().then(() => {
    console.log(`\n${pass} groups passed`);
}, (err) => {
    console.error(err);
    process.exitCode = 1;
}).finally(() => {
    if (watcher) watcher.close();
    if (bridge) bridge.kill();
    setTimeout(() => fs.rmSync(tmp, { recursive: true, force: true }), 500);
});
