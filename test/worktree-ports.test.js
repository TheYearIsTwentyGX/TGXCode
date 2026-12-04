'use strict';

// A block of ports per worktree (allocateBlock and friends in bridge/ports.js).
//
// What has to hold: this app's own ports are never in a block whatever range is
// asked for, a port in use pushes the block on, two worktrees never share one,
// a block survives a restart and is released with its worktree, and a child
// process sees only the block of its own directory — never one it inherited.
//
// The state and cache directories are redirected before bridge/config is
// required, so nothing here touches the user's ports.json.

const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-wt-ports-')));
process.env.XDG_DATA_HOME = home;
process.env.XDG_CACHE_HOME = home;
process.on('exit', () => { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* fine */ } });

const ports = require('../bridge/ports.js');
const { Terminal } = require('../bridge/terminal.js');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

/**
 * `n` aligned blocks of ten with nothing listening on any port in them, from
 * below the ephemeral range: a port the kernel hands an outgoing connection —
 * as every other test running beside this one does — would make a block that
 * read as free a moment ago taken by the time it is allocated.
 */
async function scratchBlocks(n) {
    for (let tries = 0; tries < 50; tries++) {
        const base = 23000 + Math.floor(Math.random() * 800) * 10;
        const all = [];
        for (let i = 0; i < n * 10; i++) all.push(base + i);
        const free = await Promise.all(all.map(p => ports.isFree(p)));
        if (free.every(Boolean)) return base;
    }
    throw new Error('could not find free scratch ports');
}

const listen = (port) => new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(port, '127.0.0.1', () => resolve(s));
});

/** What a fresh process, with the same state directory, makes of the memory. */
function fresh(code) {
    const r = spawnSync(process.execPath, ['-e', `const p = require(${JSON.stringify(path.resolve(__dirname, '../bridge/ports.js'))}); ${code}`],
        { env: { ...process.env }, encoding: 'utf8', timeout: 15_000 });
    if (r.status !== 0) throw new Error(r.stderr);
    return JSON.parse(r.stdout.trim() || 'null');
}

function runIn(cwd, command) {
    return new Promise((resolve) => {
        const log = path.join(home, `t-${Math.random().toString(36).slice(2)}.log`);
        const t = new Terminal({ cwd, command, logFile: log, onExit: () => {
            setTimeout(() => resolve(fs.readFileSync(log, 'utf8')), 50);
        } });
        void t;
    });
}

(async () => {
    const wtA = path.join(home, 'proj', '.claude', 'worktrees', 'a');
    const wtB = path.join(home, 'proj', '.claude', 'worktrees', 'b');
    const plain = path.join(home, 'plain');
    for (const d of [wtA, wtB, plain]) fs.mkdirSync(d, { recursive: true });

    // --- this app's ports are never in a block --------------------------------
    assert.ok(ports.RESERVED.has(45888));
    for (let p = 45899; p <= 45918; p++) assert.ok(ports.RESERVED.has(p));
    const none = await ports.allocateBlock(path.join(home, 'r'), { lo: 45880, hi: 45919 });
    assert.strictEqual(none, null, 'every block in 45880–45919 touches a reserved port');
    assert.strictEqual(ports.blockFor(path.join(home, 'r')), null);
    ok('45888 and 45899–45918 are never handed out, whatever range is asked');

    const base = await scratchBlocks(3);
    const deny = await ports.allocateBlock(path.join(home, 'deny'),
        { lo: base, hi: base + 19, denylist: new Set([base + 4]) });
    assert.strictEqual(deny.base, base + 10, 'a block with a denylisted port is skipped');
    ports.releaseBlock(path.join(home, 'deny'));
    ok('a block containing a denylisted port is skipped');

    // --- two at once -------------------------------------------------------------
    {
        const slow = async () => { await new Promise(r => setTimeout(r, 5)); return true; };
        const range = { lo: 30000, hi: 30029, denylist: null, probe: slow };
        const [x, y, z] = ['x', 'y', 'x'].map(n => path.join(home, `together-${n}`));
        const [bx, by, bz] = await Promise.all([x, y, z].map(d => ports.allocateBlock(d, range)));
        assert.deepStrictEqual([bx.base, by.base], [30000, 30010], 'two worktrees, two blocks');
        assert.strictEqual(bz.base, bx.base, 'one worktree asked twice gets one block');
        assert.strictEqual(ports.blockFor(x).base, bx.base);
        ports.releaseBlock(x);
        ports.releaseBlock(y);
        ok('allocations made together never share a block');

        // An allocate() over the same ports must not slip in mid-probe.
        const [block, port] = await Promise.all([
            ports.allocateBlock(x, range),
            ports.allocate({ lo: 30000, hi: 30029, denylist: null, probe: slow,
                avoid: [] }, 'run-a'),
        ]);
        assert.ok(port < block.base || port >= block.base + block.count,
            `port ${port} is inside the block at ${block.base}`);
        ports.release(port, 'run-a');
        ports.releaseBlock(x);
        ok('nor does a single port come out of a block being probed');

        await assert.rejects(ports.allocateBlock(x,
            { ...range, probe: async () => { throw new Error('no ss'); } }), /no ss/);
        assert.strictEqual((await ports.allocateBlock(x, range)).base, 30000);
        ports.releaseBlock(x);
        ok('a failed allocation holds nothing and does not stall the next');
    }

    // --- in use pushes it on, and two worktrees never share --------------------
    const holder = await listen(base + 3);
    const a = await ports.allocateBlock(wtA, { lo: base, hi: base + 29 });
    holder.close();
    assert.strictEqual(a.base, base + 10, 'the block with a listener in it is passed over');
    assert.strictEqual(a.count, 10);
    const b = await ports.allocateBlock(wtB, { lo: base, hi: base + 29 });
    assert.ok(b && b.base !== a.base, 'a second worktree gets its own block');
    assert.ok(b.base + b.count <= a.base || a.base + a.count <= b.base, 'blocks do not overlap');
    ok('a port in use pushes allocation on; two worktrees get disjoint blocks');

    // --- stable, and remembered ------------------------------------------------
    const again = await ports.allocateBlock(wtA, { lo: base, hi: base + 29 });
    assert.strictEqual(again.base, a.base, 'asking again returns the same block');
    assert.strictEqual(ports.blockFor(path.join(wtA, 'src', 'deep')).base, a.base, 'a subdirectory is in its worktree\'s block');
    assert.strictEqual(ports.blockFor(plain), null);
    const seen = fresh(`console.log(JSON.stringify(p.blockFor(${JSON.stringify(wtA)})))`);
    assert.strictEqual(seen.base, a.base, 'a fresh process reads the same block');
    ok('a block is stable and survives a restart');

    // --- the environment a child sees -------------------------------------------
    process.env.TGXCODE_WORKTREE_PORT = '1';
    process.env.CLAUDE_SESSIONS_WORKTREE_PORT = '2';
    process.env.TGXCODE_WORKTREE_PORT_COUNT = '3';
    const outside = await runIn(plain, 'echo "port=[$TGXCODE_WORKTREE_PORT][$CLAUDE_SESSIONS_WORKTREE_PORT][$TGXCODE_WORKTREE_PORT_COUNT]"; echo "bridge=[$TGXCODE_PORT]"');
    assert.match(outside, /port=\[\]\[\]\[\]/, `inherited values must not reach a child: ${outside}`);
    const insideA = await runIn(wtA, 'echo "port=[$TGXCODE_WORKTREE_PORT][$TGXCODE_WORKTREE_PORT_COUNT]"');
    assert.match(insideA, new RegExp(`port=\\[${a.base}\\]\\[10\\]`), insideA);
    const env = ports.worktreeEnv({ TGXCODE_WORKTREE_PORT: '9', TGXCODE_PORT: '45888' }, wtB);
    assert.strictEqual(env.TGXCODE_WORKTREE_PORT, String(b.base));
    assert.strictEqual(env.TGXCODE_PORT, '45888', 'worktreeEnv never writes TGXCODE_PORT; the caller strips it');
    delete process.env.TGXCODE_WORKTREE_PORT;
    delete process.env.CLAUDE_SESSIONS_WORKTREE_PORT;
    delete process.env.TGXCODE_WORKTREE_PORT_COUNT;
    ok('a child sees only its own directory\'s block, never an inherited one');

    // --- released with the worktree --------------------------------------------
    ports.releaseBlock(wtB);
    assert.strictEqual(ports.blockFor(wtB), null);
    assert.strictEqual(fresh(`console.log(JSON.stringify(p.blockFor(${JSON.stringify(wtB)})))`), null);
    ok('releaseBlock frees it, for this process and the next');

    fs.rmSync(wtA, { recursive: true, force: true });
    assert.strictEqual(fresh(`console.log(JSON.stringify(p.blockFor(${JSON.stringify(wtA)})))`), null,
        'a block whose worktree is gone is pruned on load');
    ok('a block whose worktree directory is gone is pruned');

    console.log(`worktree-ports: ${pass} passed`);
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
