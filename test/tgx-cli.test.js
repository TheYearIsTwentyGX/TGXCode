'use strict';

// bin/tgx, the shell command: its argument handling, the worktree rule, its exit
// codes, and what it actually sends — against a stub bridge, never a real one.
//
// The stub answers on a free port with its own token in a temp XDG_DATA_HOME, so
// nothing here can reach the everyday bridge or file a notification in the
// user's history.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const tgx = require('../bin/tgx');
const { parseArgs, resolvePort, worktreeRefusal, exitForStatus, tokenFile, main, EXIT } = tgx;

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

// --- argument parsing -----------------------------------------------------
{
    assert.deepStrictEqual(parseArgs(['sessions']), { cmd: 'sessions', args: [], flags: {} });
    assert.deepStrictEqual(parseArgs(['sessions', '--all', '-q', 'foo', '--json']),
        { cmd: 'sessions', args: [], flags: { all: true, query: 'foo', json: true } });
    assert.deepStrictEqual(parseArgs(['send', 'abc', 'hello there']).args, ['abc', 'hello there']);
    assert.deepStrictEqual(parseArgs(['--port=45901', 'open', 'abc']).flags, { port: 45901 });
    assert.deepStrictEqual(parseArgs(['new', '--cwd', '.', '--test', '--title', 'T', 'do it']),
        { cmd: 'new', args: ['do it'], flags: { cwd: '.', test: true, title: 'T' } });
    assert.deepStrictEqual(parseArgs(['notify', '--', '-starts with a dash']).args, ['-starts with a dash']);
    assert.deepStrictEqual(parseArgs(['fire', 'id1', '--api', '--text', 'x']).flags, { api: true, text: 'x' });
    assert.strictEqual(parseArgs(['--help']).cmd, 'help');
    assert.strictEqual(parseArgs(['open', 'x', '--no-browser']).flags.noBrowser, true);
    ok('commands, flags, --flag=value and -- parse');
}

{
    const bad = [
        [[], /no command/],
        [['frobnicate'], /unknown command/],
        [['sessions', '--nope'], /unknown option/],
        [['send', 'abc'], /session id and a message/],
        [['send', 'abc', 'two', 'words'], /too many arguments/],
        [['new', 'prompt'], /--cwd/],
        [['fire'], /schedule id/],
        [['notify'], /needs the text/],
        [['open'], /session id/],
        [['--port', 'abc', 'sessions'], /port number/],
        [['--port'], /needs a value/],
        [['fire', 'x', '--text', 't'], /--api/],
        [['--json=yes', 'sessions'], /unknown option/],
    ];
    for (const [argv, re] of bad) {
        const r = parseArgs(argv);
        assert.ok(r.error, `${JSON.stringify(argv)} should be refused`);
        assert.match(r.error, re, `${JSON.stringify(argv)}: ${r.error}`);
    }
    ok('bad usage is refused with a reason');
}

// --- the port, and the worktree rule ---------------------------------------
{
    assert.deepStrictEqual(resolvePort({}, {}), { port: 45888, source: 'default' });
    assert.deepStrictEqual(resolvePort({}, { TGXCODE_PORT: '45899' }), { port: 45899, source: 'TGXCODE_PORT' });
    assert.deepStrictEqual(resolvePort({}, { CLAUDE_SESSIONS_PORT: '45900' }),
        { port: 45900, source: 'CLAUDE_SESSIONS_PORT' });
    assert.deepStrictEqual(resolvePort({ port: 45901 }, { TGXCODE_PORT: '45899' }), { port: 45901, source: '--port' });

    const wt = '/home/u/repo/.claude/worktrees/feat';
    const main_ = '/home/u/repo';
    const script = (root) => path.join(root, 'bin', 'tgx');
    // From a worktree, the everyday port is refused unless it was named.
    assert.ok(worktreeRefusal({ port: 45888, source: 'default' }, { cwd: wt, scriptPath: script(main_) }));
    assert.match(worktreeRefusal({ port: 45888, source: 'TGXCODE_PORT' }, { cwd: wt, scriptPath: script(main_) }),
        /from TGXCODE_PORT/, 'an inherited TGXCODE_PORT is not a port you chose');
    assert.ok(worktreeRefusal({ port: 45888, source: 'default' }, { cwd: '/tmp', scriptPath: script(wt) }),
        'a worktree\'s own copy of the script counts too');
    assert.strictEqual(worktreeRefusal({ port: 45888, source: '--port' }, { cwd: wt, scriptPath: script(wt) }), null);
    assert.strictEqual(worktreeRefusal({ port: 45899, source: 'default' }, { cwd: wt, scriptPath: script(wt) }), null);
    // Outside a worktree, 45888 is what it is for.
    assert.strictEqual(worktreeRefusal({ port: 45888, source: 'default' }, { cwd: main_, scriptPath: script(main_) }), null);
    ok('45888 is refused from a worktree unless named, as restart-bridge.sh does');
}

{
    assert.strictEqual(exitForStatus(200), EXIT.OK);
    assert.strictEqual(exitForStatus(401), EXIT.AUTH);
    assert.strictEqual(exitForStatus(403), EXIT.AUTH);
    assert.strictEqual(exitForStatus(404), EXIT.NOT_FOUND);
    assert.strictEqual(exitForStatus(400), EXIT.FAILED);
    assert.strictEqual(exitForStatus(429), EXIT.FAILED);
    assert.strictEqual(exitForStatus(500), EXIT.FAILED);
    assert.deepStrictEqual(Object.values(EXIT), [0, 1, 2, 3, 4, 5, 6]);
    assert.strictEqual(tokenFile({ XDG_DATA_HOME: '/x' }), '/x/tgxcode/token');
    assert.strictEqual(tokenFile({ HOME: '/h' }), '/h/.local/share/tgxcode/token');
    ok('exit codes and the token path');
}

// --- end to end, against a stub bridge --------------------------------------
const ID = '11111111-2222-3333-4444-555555555555';
const OTHER = '11119999-2222-3333-4444-555555555555';

function stub(handler) {
    const seen = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            const entry = { method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null };
            if (req.url !== '/api/health') seen.push(entry);
            const [status, body] = req.url === '/api/health' ? [200, { app: 'tgxcode', root: '/repo' }] : handler(entry);
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(body));
        });
    });
    return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, seen, port: server.address().port })));
}

(async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-cli-'));
    fs.mkdirSync(path.join(home, 'tgxcode'));
    fs.writeFileSync(path.join(home, 'tgxcode', 'token'), 'tok123\n');
    const env = { XDG_DATA_HOME: home };

    const { server, seen, port } = await stub((e) => {
        if (e.url.startsWith('/api/sessions?')) {
            return [200, { sessions: [
                { sessionId: ID, title: 'First  one', projectName: 'P', live: true },
                { sessionId: OTHER, title: 'Old', projectName: 'Q', archived: true },
            ] }];
        }
        if (e.url === `/api/sessions/${ID}?tail=0`) {
            return [200, { summary: { permissionMode: 'plan' }, runner: { permissionMode: 'acceptEdits' } }];
        }
        if (e.url === `/api/sessions/${ID}/send`) return [200, { ok: true, queued: false }];
        if (e.url === '/api/sessions' && e.method === 'POST') return [200, { sessionId: 'new-id' }];
        if (e.url === '/api/schedules/sch/run') return [200, { sessionId: 'run-id', deferred: false }];
        if (e.url === '/api/schedules/sch/fire') return [200, { sessionId: 'fire-id' }];
        if (e.url === '/api/schedules/gone/run') return [404, { error: 'schedule not found' }];
        if (e.url === '/api/notify') return e.body.text === 'flood' ? [429, { error: 'too many' }] : [200, { ok: true, id: 'n1' }];
        if (e.url === `/api/sessions/${ID}/open`) return [200, { sessionId: ID, delivered: 0 }];
        if (e.url === `/api/sessions/${OTHER}/open`) return [403, { error: 'local only', remote: true }];
        return [404, { error: 'no route' }];
    });

    const run = async (argv) => {
        const lines = { out: [], err: [], opened: [] };
        const code = await main(['--port', String(port), ...argv], {
            env, cwd: home, scriptPath: '/main/bin/tgx',
            out: (s) => lines.out.push(s), err: (s) => lines.err.push(s),
            opener: async (u) => { lines.opened.push(u); return true; },
        });
        return { code, ...lines };
    };

    let r = await run(['sessions']);
    assert.strictEqual(r.code, 0);
    assert.deepStrictEqual(r.out, [`${ID}\tlive\tP\tFirst one`], 'archived hidden, whitespace folded');
    const first = seen[0];
    assert.strictEqual(first.headers.authorization, 'Bearer tok123');
    assert.strictEqual(first.headers['x-tgxcode-client'], '1');
    assert.strictEqual(first.headers['x-claude-sessions-client'], '1');
    r = await run(['sessions', '--all']);
    assert.strictEqual(r.out.length, 2);
    r = await run(['sessions', '--json']);
    assert.strictEqual(JSON.parse(r.out[0]).sessions.length, 2, '--json is the bridge\'s answer, untouched');
    ok('sessions: table, --all, --json, the token and both client headers');

    seen.length = 0;
    r = await run(['send', ID, 'hi there']);
    assert.strictEqual(r.code, 0);
    const send = seen.find(e => e.url.endsWith('/send'));
    assert.deepStrictEqual(send.body, { text: 'hi there', permissionMode: 'acceptEdits' },
        'the runner\'s own mode goes back unchanged');
    seen.length = 0;
    r = await run(['send', '1111', 'short id']);
    assert.strictEqual(r.code, EXIT.USAGE, 'a prefix that matches two is refused');
    assert.match(r.err[0], /matches 2/);
    r = await run(['send', '11111111', 'prefix']);
    assert.strictEqual(r.code, 0, 'a unique prefix resolves');
    r = await run(['send', 'ffff', 'x']);
    assert.strictEqual(r.code, EXIT.NOT_FOUND);
    ok('send: echoes permissionMode, resolves a unique prefix');

    seen.length = 0;
    r = await run(['new', '--cwd', 'sub', '--test', '--model', 'haiku', 'do the thing']);
    assert.strictEqual(r.code, 0);
    assert.deepStrictEqual(r.out, ['new-id']);
    assert.deepStrictEqual(seen[0].body, { cwd: path.join(home, 'sub'), prompt: 'do the thing', model: 'haiku', test: true },
        'cwd is made absolute');
    ok('new: absolute cwd, options passed through, prints the id');

    r = await run(['fire', 'sch']);
    assert.deepStrictEqual([r.code, r.out], [0, ['run-id']]);
    seen.length = 0;
    r = await run(['fire', 'sch', '--api', '--text', 'payload']);
    assert.deepStrictEqual([r.code, r.out, seen[0].body], [0, ['fire-id'], { text: 'payload' }]);
    r = await run(['fire', 'gone']);
    assert.strictEqual(r.code, EXIT.NOT_FOUND);
    assert.match(r.err[0], /schedule not found/);
    ok('fire: run now, --api with text, 404 is exit 5 with the reason');

    seen.length = 0;
    r = await run(['notify', 'build done', '--title', 'CI', '--session', ID]);
    assert.strictEqual(r.code, 0);
    assert.deepStrictEqual(seen[0].body, { text: 'build done', title: 'CI', sessionId: ID });
    r = await run(['notify', 'flood']);
    assert.strictEqual(r.code, EXIT.FAILED, 'a 429 is a failure');
    ok('notify: posts text, title and session; rate-limited is exit 6');

    r = await run(['open', ID]);
    assert.strictEqual(r.code, 0);
    assert.deepStrictEqual(r.out, [`http://127.0.0.1:${port}/#/session/${ID}`], 'no window: the URL');
    assert.deepStrictEqual(r.opened, r.out, 'and it is opened');
    r = await run(['open', ID, '--no-browser']);
    assert.deepStrictEqual(r.opened, [], '--no-browser only prints');
    r = await run(['open', OTHER]);
    assert.strictEqual(r.code, EXIT.REFUSED, 'a remote refusal is exit 2, not 4');
    ok('open: falls back to the URL when no window is up');

    // No bridge at all.
    server.close();
    const dead = await main(['--port', String(port), 'sessions'],
        { env, cwd: home, scriptPath: '/main/bin/tgx', out: () => {}, err: () => {} });
    assert.strictEqual(dead, EXIT.UNREACHABLE);
    // And the worktree rule is checked before any network.
    const wt = await main(['sessions'], { env: {}, cwd: '/r/.claude/worktrees/x', scriptPath: '/main/bin/tgx',
        out: () => {}, err: () => {} });
    assert.strictEqual(wt, EXIT.REFUSED);
    ok('no bridge is exit 3; the worktree rule is exit 2');

    fs.rmSync(home, { recursive: true, force: true });
    console.log(`\n${pass} groups passed`);
})().catch((err) => { console.error(err); process.exit(1); });
