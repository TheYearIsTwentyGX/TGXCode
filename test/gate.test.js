'use strict';

// Drives a live dev bridge over HTTP and checks the auth gate, the origin check,
// the Host check, /pair, and the <meta> injection.
//
//   node gate-test.js [port]
//
// Two sections, tail=0 and the viewer lease, run against a second bridge this
// file starts for itself, on its own state and its own one transcript. On the
// shared one, "the newest session" was whatever was being worked on at that
// moment, so it grew between one read and the next and two reads disagreed about
// its length; and the lease count belonged to everybody who polled, an earlier
// run of this file included.

const http = require('http');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.argv[2] || 45901);
const TOKEN = fs.readFileSync(
    path.join(os.homedir(), '.local/share/tgxcode/token'), 'utf8').trim();

function call(pathname, { headers = {}, method = 'GET', port = PORT } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            { host: '127.0.0.1', port, path: pathname, method, headers },
            (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => resolve({
                    status: res.statusCode,
                    headers: res.headers,
                    body: Buffer.concat(chunks).toString('utf8'),
                }));
            });
        req.on('error', reject);
        req.end();
    });
}

let fails = 0;
function check(name, got, want) {
    const okay = got === want;
    if (!okay) fails++;
    console.log(`  ${okay ? 'ok  ' : 'FAIL'} ${name} — got ${got}, want ${want}`);
}

const BEARER = { authorization: `Bearer ${TOKEN}` };
// A phone behind `tailscale serve` looks like this from in here.
const PHONE = {
    ...BEARER,
    'x-forwarded-for': '100.88.1.2',
    'x-forwarded-proto': 'https',
    'x-forwarded-host': 'tgdylanh.tail1234.ts.net',
};

// --- a bridge of our own ----------------------------------------------------

const SESSION = '11111111-2222-4333-8444-555555555555';

/** One finished conversation of three exchanges, in a projects directory of its own. */
function writeTranscript(projects, cwd) {
    const lines = [];
    let parentUuid = null;
    for (let i = 0; i < 6; i++) {
        const role = i % 2 ? 'assistant' : 'user';
        const uuid = `00000000-0000-4000-8000-00000000000${i}`;
        const text = `line ${i} of a conversation long enough to be worth leaving out`;
        lines.push(JSON.stringify({
            type: role, uuid, parentUuid, sessionId: SESSION, cwd,
            timestamp: `2026-01-01T00:00:0${i}.000Z`,
            message: { role, content: [{ type: 'text', text }] },
        }));
        parentUuid = uuid;
    }
    const dir = path.join(projects, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${SESSION}.jsonl`);
    fs.writeFileSync(file, lines.join('\n') + '\n');
    return file;
}

/** A port the kernel offers, other than the ones the real instances live on. */
async function freePort() {
    for (;;) {
        const port = await new Promise((resolve, reject) => {
            const s = net.createServer();
            s.on('error', reject);
            s.listen(0, '127.0.0.1', () => {
                const { port } = s.address();
                s.close(() => resolve(port));
            });
        });
        // Under WSL's mirrored networking the ephemeral window includes them.
        if (port !== 45888 && !(port >= 45899 && port <= 45918)) return port;
    }
}

/**
 * Start it, and resolve once *this child* says it is listening. A health check
 * would also be satisfied by whoever else took the port in the meantime, so a
 * child that exits first is tried again on another.
 */
async function startBridge(env) {
    let said = '';
    for (let tries = 0; tries < 5; tries++) {
        const port = await freePort();
        const child = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
            cwd: ROOT,
            env: { ...env, TGXCODE_PORT: String(port) },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        said = '';
        const up = await new Promise((resolve) => {
            const timer = setTimeout(() => resolve(false), 30_000);
            const done = (v) => { clearTimeout(timer); resolve(v); };
            const hear = (c) => { said += c; if (said.includes('bridge listening on')) done(true); };
            child.stdout.on('data', hear);
            child.stderr.on('data', hear);
            child.on('exit', () => done(false));
        });
        if (up) return { child, port };
        child.kill('SIGKILL');
    }
    throw new Error(`could not start a bridge of our own:\n${said}`);
}

async function withOwnBridge(checks) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-gate-'));
    const at = (name) => path.join(tmp, name);
    const file = writeTranscript(at('projects'), ROOT);
    let bridge = null;
    try {
        bridge = await startBridge({
            ...process.env,
            XDG_DATA_HOME: at('data'),
            XDG_CACHE_HOME: at('cache'),
            TGXCODE_PROJECTS_DIR: at('projects'),
            TGXCODE_REGISTRY_DIR: at('registry'),
            TGXCODE_PREFS_DIR: at('prefs'),
            CLAUDE_CONFIG_DIR: at('claude'),
            CODEX_HOME: at('codex'),
            TGXCODE_NO_HOST: '1',
        });
        const token = fs.readFileSync(path.join(at('data'), 'tgxcode', 'token'), 'utf8').trim();
        const get = (pathname, headers = {}) => call(pathname,
            { port: bridge.port, headers: { authorization: `Bearer ${token}`, ...headers } });
        // It listens before its first scan of the transcripts has finished.
        const deadline = Date.now() + 30_000;
        for (;;) {
            const list = JSON.parse((await get('/api/sessions')).body);
            if (list.sessions.some(s => s.sessionId === SESSION)) break;
            if (Date.now() > deadline) throw new Error('our transcript was never indexed');
            await new Promise(r => setTimeout(r, 50));
        }
        await checks({ get, port: bridge.port, file });
    } finally {
        if (bridge && bridge.child.exitCode === null) {
            const gone = new Promise(r => bridge.child.once('exit', r));
            bridge.child.kill();
            await gone;
        }
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

async function ownBridgeChecks({ get, port, file }) {
    console.log('\n--- tail=0: metadata without the transcript ---');
    // A client's polling fallback leans on this — the Android app's does: liveness
    // for the open session at a few hundred bytes rather than a whole conversation.
    // `slice(-0)` returns everything, so getting this wrong makes the cheapest call
    // the most expensive one — hence a test rather than trust.
    const read = async (query) => JSON.parse((await get(`/api/sessions/${SESSION}${query}`)).body);
    const full = await read('');
    const none = await read('?tail=0');
    const one = await read('?tail=1');
    check('the whole transcript has all six', full.events.length, 6);
    check('tail=0 returns no events', none.events.length, 0);
    check('tail=1 returns exactly one', one.events.length, 1);
    check('tail=0 still reports the offset', none.offset, fs.statSync(file).size);
    check('and the same offset as a full read', none.offset, full.offset);
    check('tail=0 still carries the runner slot', 'runner' in none, true);
    check('and says what it withheld', none.truncated && none.truncated.total,
        full.events.length);
    check('tail=0 is smaller than the whole transcript',
        JSON.stringify(none).length < JSON.stringify(full).length, true);

    console.log('\n--- a polling client can hold a viewer lease ---');
    // The fallback docs/api.md prescribes drops the stream, and a client that has
    // dropped it is not in `clients` — so without this every ask was auto-denied.
    const health = async () => JSON.parse((await call('/api/health', { port })).body);
    const viewers = async () => (await health()).pollingViewers;
    check('health reports polling viewers', await viewers(), 0);
    await get('/api/overview');
    check('a poll without the header takes no lease', await viewers(), 0);
    await call('/api/overview', { port, headers: { 'x-tgxcode-viewer': 'gate-noauth' } });
    check('nor does one without the token', await viewers(), 0);
    await get('/api/overview', { 'x-tgxcode-viewer': 'gate-probe' });
    check('a poll carrying it does', await viewers(), 1);
    await get('/api/overview', { 'x-tgxcode-viewer': 'gate-probe' });
    check('and polling again renews it rather than adding one', await viewers(), 1);
}

(async () => {
    console.log(`\n--- the gate (bridge on ${PORT}) ---`);
    check('health, no token', (await call('/api/health')).status, 200);
    check('sessions, no token', (await call('/api/sessions')).status, 401);
    check('sessions, bearer', (await call('/api/sessions', { headers: BEARER })).status, 200);
    check('sessions, ?token=', (await call(`/api/sessions?token=${TOKEN}`)).status, 200);
    check('sessions, cookie',
        (await call('/api/sessions', { headers: { cookie: `tgx_token=${TOKEN}` } })).status, 200);
    // A device paired before the rename holds the old name for up to a year.
    check('sessions, pre-rename cookie',
        (await call('/api/sessions', { headers: { cookie: `cs_token=${TOKEN}` } })).status, 200);
    check('sessions, wrong token',
        (await call('/api/sessions', { headers: { authorization: 'Bearer nope' } })).status, 401);
    check('overview needs a token', (await call('/api/overview')).status, 401);
    check('overview with a token',
        (await call('/api/overview', { headers: BEARER })).status, 200);
    check('taskboard needs a token', (await call('/api/taskboard')).status, 401);
    check('taskboard with a token',
        (await call('/api/taskboard', { headers: BEARER })).status, 200);
    check('a bogus route still 404s past the gate',
        (await call('/api/nope', { headers: BEARER })).status, 404);

    console.log('\n--- what /api/health says ---');
    const local = JSON.parse((await call('/api/health')).body);
    check('local health: remote', local.remote, false);
    check('local health: authRequired', local.authRequired, true);
    check('local health: root present', typeof local.root, 'string');
    const far = JSON.parse((await call('/api/health', { headers: PHONE })).body);
    check('remote health: remote', far.remote, true);
    check('remote health: root withheld', far.root, undefined);
    check('remote health: home withheld', far.home, undefined);

    console.log('\n--- origin check ---');
    check('our own loopback origin',
        (await call('/api/sessions', { headers: { ...BEARER, origin: 'http://127.0.0.1:45888' } })).status, 200);
    check('a hostile origin',
        (await call('/api/sessions', { headers: { ...BEARER, origin: 'http://evil.example' } })).status, 403);
    check('the ts.net origin a phone sends',
        (await call('/api/sessions', {
            headers: { ...PHONE, origin: 'https://tgdylanh.tail1234.ts.net' },
        })).status, 200);
    check('an origin matching a forged Host is still refused if the Host is unknown',
        (await call('/api/sessions', {
            headers: { ...BEARER, host: 'attacker.example', origin: 'http://attacker.example' },
        })).status, 403);

    console.log('\n--- Host check (DNS rebinding) ---');
    check('a public name pointed at this port',
        (await call('/api/sessions', { headers: { ...BEARER, host: 'rebind.example' } })).status, 403);
    check('a ts.net name is fine',
        (await call('/api/sessions', { headers: { ...BEARER, host: 'tgdylanh.tail1234.ts.net' } })).status, 200);
    check('a LAN IP is fine',
        (await call('/api/sessions', { headers: { ...BEARER, host: '10.11.64.43:45901' } })).status, 200);

    await withOwnBridge(ownBridgeChecks);

    console.log('\n--- token injection into the page ---');
    const page = await call('/');
    check('/ serves HTML', page.status, 200);
    check('the local page carries the token', page.body.includes(`content="${TOKEN}"`), true);
    check('and a same-origin referrer policy', page.headers['referrer-policy'], 'same-origin');
    const remotePage = await call('/', { headers: PHONE });
    check('a proxied page is NOT handed the token', remotePage.body.includes(TOKEN), false);
    const originPage = await call('/', { headers: { origin: 'http://evil.example' } });
    check('a cross-origin fetch of the page is refused', originPage.status, 403);

    console.log('\n--- /pair ---');
    const paired = await call(`/pair?token=${TOKEN}`, { headers: PHONE });
    check('pair redirects', paired.status, 303);
    check('pair lands on /', paired.headers.location, '/');
    const cookie = String(paired.headers['set-cookie']);
    check('pair sets the cookie', cookie.includes(`tgx_token=${TOKEN}`), true);
    check('cookie is HttpOnly', cookie.includes('HttpOnly'), true);
    check('cookie is Secure over https', cookie.includes('Secure'), true);
    check('cookie is Lax', cookie.includes('SameSite=Lax'), true);
    // No Authorization header here: a phone opening a stale link has only the URL.
    const { authorization, ...PROXY_ONLY } = PHONE;
    const badPair = await call('/pair?token=nope', { headers: PROXY_ONLY });
    check('a bad token gets a readable page', badPair.status, 401);
    check('and it is HTML, not JSON',
        String(badPair.headers['content-type']).startsWith('text/html'), true);
    check('a bad token sets no cookie', badPair.headers['set-cookie'], undefined);
    // But a device that is already paired can re-pair through a stale link, because
    // its cookie is a perfectly good credential.
    const rePair = await call('/pair?token=nope',
        { headers: { ...PROXY_ONLY, cookie: `tgx_token=${TOKEN}` } });
    check('an already-paired device re-pairs anyway', rePair.status, 303);
    const forget = await call('/pair/forget', { headers: PHONE });
    check('forget expires the cookie',
        String(forget.headers['set-cookie']).includes('Max-Age=0'), true);

    console.log(fails ? `\n${fails} FAILED` : '\nall passed');
    process.exit(fails ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
