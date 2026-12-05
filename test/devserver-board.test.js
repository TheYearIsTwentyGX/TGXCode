'use strict';

// A server a session's processes hold, all the way to the board and the phone
// proxy: bridge/devservers.js, bridge/overview.js and bridge/preview-proxy.js
// together, over real listening processes and a stub index. No bridge.
//
// What it guards: a live server that never reaches a card, so the phone shows no
// chip and the proxy refuses it — the pass used to look only at busy cards — and
// a server an orchestrator started in a worker's worktree landing on the wrong
// session. And the other direction: nothing that is not a web page, and nothing
// protected, becomes reachable from the phone because the pass now looks wider.
//
// Isolated: its own XDG_DATA_HOME, so the state directory is not yours.

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-devboard-'));
process.env.XDG_DATA_HOME = tmp;
delete process.env.TGXCODE_PORT;
delete process.env.CLAUDE_SESSIONS_PORT;

const assert = require('assert');
const net = require('net');
const { spawn } = require('child_process');

const cfg = require('../bridge/config');
assert.ok(cfg.STATE_DIR.startsWith(tmp), 'the state directory is the temporary one');
const devservers = require('../bridge/devservers');
const overview = require('../bridge/overview');
const proxy = require('../bridge/preview-proxy');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

const checkout = path.join(tmp, 'proj');
const tree = (name) => path.join(checkout, '.claude', 'worktrees', name);
for (const dir of [checkout, tree('dash'), tree('orchs-own'), tree('nobodys')]) {
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
}

const bindable = (port) => new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
});

/** A free port below the kernel's ephemeral range, which is what a person picks. */
async function chosenPort() {
    for (let i = 0; i < 200; i++) {
        const port = 20000 + Math.floor(Math.random() * 10000);
        if (await bindable(port)) return port;
    }
    throw new Error('no free port in 20000-29999');
}

const WEB = (port) => `require('http').createServer((q, r) => r.end('ok'))
    .listen(${port}, '127.0.0.1', () => console.log('ready')); setInterval(() => {}, 1e6);`;
// Accepts a connection and says something no browser could use.
const NOT_WEB = (port) => `require('net').createServer((s) => { s.on('error', () => {}); s.end('+PONG\\r\\n'); })
    .listen(${port}, '127.0.0.1', () => console.log('ready')); setInterval(() => {}, 1e6);`;

const children = [];

/** A listener started by `session`, running in `cwd`; `script` runs it from a file. */
async function serve(session, cwd, { source = WEB, script = null } = {}) {
    const port = await chosenPort();
    const env = { ...process.env, CLAUDE_CODE_SESSION_ID: session };
    delete env.TGXCODE_SESSION_ID;
    delete env.CODEX_THREAD_ID;
    if (script) {
        fs.mkdirSync(path.dirname(script), { recursive: true });
        fs.writeFileSync(script, source(port));
    }
    const child = spawn(process.execPath, script ? [script] : ['-e', source(port)],
        { cwd, env, stdio: ['ignore', 'pipe', 'inherit'] });
    children.push(child);
    await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.stdout.once('data', resolve);
    });
    return port;
}

// Ids no real session has, so nothing on this machine answers to them.
const id = (name) => `devboard-${process.pid}-${name}`;
const O = id('orch');
const W = id('worker');
const SHARES = id('shares');
const LONE = id('lone');

const NOW = Date.now();
const summary = (sessionId, cwd, over = {}) => ({
    sessionId, title: sessionId, projectName: 'proj', cwd, lastTs: new Date(NOW).toISOString(),
    toolCalls: 0, userMessages: 0, archived: false, pinned: false, live: null,
    worktree: cwd.includes('/worktrees/') ? { name: path.basename(cwd), path: cwd } : null,
    ...over,
});
const summaries = [
    summary(O, checkout),
    summary(W, tree('dash')),
    summary(SHARES, checkout),
    summary(LONE, checkout),
];
const orchestrator = {
    id: O, pendingSpawns: [], paused: null, workers: [
        { id: W, spawnedAt: 2, closedAt: null, cwd: tree('dash'), worktree: { path: tree('dash') } },
        { id: SHARES, spawnedAt: 1, closedAt: null, cwd: checkout, worktree: null },
    ],
};
const orchestrators = {
    byId: new Map([[O, orchestrator]]),
    get: (x) => (x === O ? orchestrator : null),
};
const find = (x) => summaries.find(s => s.sessionId === x) || null;
// Every transcript is empty: nothing here is ever mentioned, so whatever turns
// up was found from the socket table.
const index = {
    ready: true,
    list: () => summaries,
    summary: find,
    get: () => null,
    read: (x) => (find(x) ? { events: [], offset: 0 } : null),
    readSince: (x) => (find(x) ? { events: [], offset: 0 } : null),
    orchestrators,
};
const pool = { statuses: () => ({}) };
const build = () => overview.build(index, pool, null, {});
const cardOf = (b, x) => [...b.sessions, ...b.recent].find(c => c.sessionId === x) || null;
const chip = (card, port) => ((card && card.devservers) || []).find(d => d.port === port) || null;
const owners = (port) => overview.liveDevServers().filter(d => d.port === port).map(d => d.sessionId);

/** The cache answers for DEVSERVER_TTL_MS; move the clock past it. */
let skew = 0;
const realNow = Date.now;
Date.now = () => realNow() + skew;
async function dropCache() { skew += overview.DEVSERVER_TTL_MS + 1000; }

(async () => {
    devservers.init({ orchestrators, summaryOf: find });
    proxy.init({
        prefs: { forCwd: () => ({}) }, runs: { live: () => [] }, index, overview,
        stateDir: cfg.STATE_DIR, suffixes: ['tgxcode.test'],
    });

    const forWorker = await serve(O, tree('dash'));
    const ownCheckout = await serve(O, checkout);
    const unowned = await serve(O, tree('nobodys'));
    const lone = await serve(LONE, checkout);
    const database = await serve(LONE, checkout, { source: NOT_WEB });
    const bridge = await serve(LONE, checkout, { script: path.join(tmp, 'x', 'bridge', 'server.js') });
    const cdp = await serve(LONE, checkout);
    fs.mkdirSync(cfg.STATE_DIR, { recursive: true });
    fs.writeFileSync(path.join(cfg.STATE_DIR, 'preview-agent-1.json'),
        JSON.stringify({ endpoint: `http://127.0.0.1:${cdp}/${'a'.repeat(32)}` }));

    // -- whose a process is ---------------------------------------------------
    const held = await devservers.heldPorts();
    assert.deepStrictEqual(held.get(forWorker).sessions, [W]);
    ok('a server the orchestrator started in a worker\'s worktree is the worker\'s');
    assert.deepStrictEqual(held.get(ownCheckout).sessions, [O]);
    assert.deepStrictEqual(held.get(unowned).sessions, [O]);
    ok('in its own checkout, even one a worker shares, or in nobody\'s worktree, it stays the orchestrator\'s');
    assert.strictEqual((await devservers.owners(forWorker))[0].session, W);
    ok('the owner the stop button names is the same one');

    assert.strictEqual(devservers.attribute(W, checkout), W);
    assert.strictEqual(devservers.attribute(LONE, tree('dash')), LONE);
    ok('attribution only ever moves from an orchestrator down to its own worker');

    const own = find(O);
    own.worktree = { name: 'orchs-own', path: tree('orchs-own') };
    orchestrator.workers.push({ id: LONE, spawnedAt: 3, closedAt: null, cwd: tree('orchs-own'), worktree: null });
    assert.strictEqual(devservers.attribute(O, tree('orchs-own')), O);
    own.worktree = null;
    assert.strictEqual(devservers.attribute(O, tree('orchs-own')), LONE);
    orchestrator.workers.pop();
    ok('a worktree the orchestrator is working in itself is not given away');

    orchestrator.workers.push({ id: LONE, spawnedAt: 1, closedAt: null, cwd: tree('dash'), worktree: null });
    assert.strictEqual(devservers.attribute(O, tree('dash') + '/web'), W);
    orchestrator.workers.pop();
    ok('of two workers in one worktree, the one it was made for has it');

    // -- onto the board, idle sessions and folded workers included -----------
    // Nobody is busy: the orchestrator and the lone session are recent, the
    // workers folded into the orchestrator's card.
    let b = build();
    assert.strictEqual(b.sessions.length, 0);
    assert.ok(cardOf(b, O) && cardOf(b, LONE) && !cardOf(b, W));
    assert.strictEqual(await overview.refreshDrawn(index), true);
    b = build();

    assert.strictEqual(chip(cardOf(b, LONE), lone).http, true);
    assert.deepStrictEqual(owners(lone), [LONE]);
    ok('a server found only in the socket table reaches an idle session\'s card and liveDevServers');

    const orchCard = cardOf(b, O);
    assert.strictEqual(chip(orchCard, forWorker).sessionId, W);
    assert.strictEqual(chip(orchCard, ownCheckout).sessionId, undefined);
    assert.strictEqual(orchCard.devservers.filter(d => d.port === forWorker).length, 1);
    assert.deepStrictEqual(owners(forWorker), [W]);
    ok('the orchestrator\'s card shows its folded worker\'s server, listed once, under the worker');

    b = build();
    assert.ok(chip(cardOf(b, O), forWorker), 'the next build kept the folded worker\'s servers');
    ok('a build does not throw away what was found for a session with no card of its own');

    // -- what the phone may open ----------------------------------------------
    proxy.reset();
    assert.strictEqual((await proxy.allow(lone)).sessionId, LONE);
    assert.strictEqual((await proxy.allow(forWorker)).sessionId, W);
    assert.strictEqual([...(await proxy.reachable()).keys()].filter(p => p === forWorker).length, 1);
    ok('the proxy allows both, the worker\'s under the worker');

    assert.strictEqual(chip(cardOf(b, LONE), database).http, false);
    assert.strictEqual(await proxy.allow(database), null);
    ok('a process-found port that does not answer HTTP is not allowed');

    assert.strictEqual(chip(cardOf(b, LONE), bridge), null);
    assert.deepStrictEqual(owners(bridge), []);
    assert.strictEqual(await proxy.allow(bridge), null);
    ok('a port a protected process holds never reaches the card or the proxy');

    assert.deepStrictEqual(owners(cdp), [LONE]);
    assert.strictEqual(await proxy.allow(cdp), null);
    ok('the preview\'s CDP endpoint is refused even when a session holds it');

    // -- a ticket asked of the orchestrator looks at its workers --------------
    const later = await serve(O, tree('dash'));
    await dropCache();
    proxy.reset();
    assert.strictEqual(await proxy.allow(later), null);
    const t = await proxy.ticket({ port: later, sessionId: O });
    assert.strictEqual(t.status, 200, JSON.stringify(t.body));
    ok('a ticket asked with the orchestrator\'s id finds its worker\'s new server');

    // -- the transcript's word alone is not enough for an idle card -----------
    // A Windows-side server, as the bridge sees one: it answers, nothing on
    // this side holds it, and the transcript says this session started it.
    const windows = await serve('somebody-else', checkout);
    const sweep = devservers.heldPorts;
    devservers.heldPorts = async () => { const m = await sweep(); m.delete(windows); return m; };
    const typed = { events: [{ kind: 'tool', name: 'Bash', ts: null,
        input: { command: `vite --port ${windows}` } }], offset: 0 };
    index.read = (x) => (x === LONE ? typed : find(x) ? { events: [], offset: 0 } : null);
    index.readSince = index.read;
    const pass1 = async () => { await dropCache(); build(); await overview.refreshDrawn(index); return build(); };
    // The fold for LONE was built from an empty transcript; this append is it.
    assert.strictEqual(chip(cardOf(await pass1(), LONE), windows), null);
    ok('an idle card gains no chip for a port nothing on this side holds');
    pool.statuses = () => ({ [LONE]: { state: 'busy' } });
    assert.ok(chip(cardOf(await pass1(), LONE), windows));
    pool.statuses = () => ({});
    assert.ok(chip(cardOf(await pass1(), LONE), windows));
    ok('a busy card gains it, and keeps it once idle');
    devservers.heldPorts = sweep;

    // -- and a server that stops leaves an idle card --------------------------
    const dead = children[3];
    await new Promise((resolve) => { dead.once('exit', resolve); dead.kill('SIGKILL'); });
    await dropCache();
    build();
    await overview.refreshDrawn(index);
    assert.strictEqual(chip(cardOf(build(), LONE), lone), null);
    proxy.reset();
    assert.strictEqual(await proxy.allow(lone), null);
    ok('once it stops, an idle session\'s chip goes and the proxy closes');
})().then(() => {
    console.log(`devserver-board: ${pass} passed`);
}).catch((err) => {
    console.error(err);
    process.exitCode = 1;
}).finally(() => {
    for (const c of children) c.kill('SIGKILL');
    fs.rmSync(tmp, { recursive: true, force: true });
});
