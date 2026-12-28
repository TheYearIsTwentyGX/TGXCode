'use strict';

// app/bridge-deploy.js: the bridge that ships in the app, put where it runs from
// (docs/plans/28-all-in-one-installer.md, D2), and changing which bridge has the port.
//
// Windows is a stand-in: TGXCODE_WSL_BIN names a script that does what wsl.exe was seen
// to do with its arguments, `--exec` and without. Everything else is real: bash, tar, the
// folder and the link, restart-bridge.sh, and at the end two bridges taking the port from
// each other, on their own HOME, data, cache, settings and Codex directories. Those are
// killed by pid.
//
// In between is app/bridge-update.js: restarting onto a new version once nothing is in the
// way, going back when it does not start, and deleting the old ones. The bridges there are a
// few lines that answer /api/health, or do not, under the real restart-bridge.sh, and the
// clock is the test's.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const { freePort } = require('./free-port');
const bundle = require('../scripts/bundle');
const { BridgeDeployer, readManifest, decode } = require('../app/bridge-deploy');
const { switchMode, servesConfigured, needsDeploy } = require('../app/bridge-mode');
const { BridgeUpdate, LOOK_MS, RETRY_MS, GONE_MS, GONE_LOOK_MS } = require('../app/bridge-update');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

// Short, and not os.tmpdir(): the session host's socket path has to fit in 107 bytes.
const TMP = fs.mkdtempSync('/tmp/tgx-dep-');
const at = (...p) => path.join(TMP, ...p);

const WSL = at('wsl.exe');
const ARGV = at('argv');
fs.writeFileSync(WSL, `#!/bin/bash
# Each call's arguments, for the test to read back.
printf '%s\\x1f' "$@" >>${ARGV}; printf '\\x1e' >>${ARGV}
if [ "$1" = -d ]; then
    if [ "$2" = Nope ]; then
        printf 'There is no distribution with the supplied name.\\r\\n' | iconv -f UTF-8 -t UTF-16LE
        exit 255
    fi
    shift 2
fi
# With --exec the arguments arrive as they are. Without, they are joined and handed to a shell.
if [ "$1" = --exec ]; then shift; exec "$@"; fi
[ "$1" = -- ] && shift
exec bash -c "$*"
`, { mode: 0o755 });
const wslCalls = () => {
    const raw = fs.existsSync(ARGV) ? fs.readFileSync(ARGV, 'utf8') : '';
    fs.rmSync(ARGV, { force: true });
    return raw.split('\x1e').filter(Boolean).map(c => c.split('\x1f').slice(0, -1));
};

const file = (name, text, mode = 0o644) => ({ name, mode, data: Buffer.from(text) });

/** A bundle in a folder of its own, small enough to unpack in no time. */
function pack(version, { entries = null, cut = 0, node = 'v99.1.0', nodeText = '#!/bin/sh\necho v99.1.0\n', manifest = {} } = {}) {
    const dir = at('bundles', `${version}-${crypto.randomBytes(3).toString('hex')}`);
    fs.mkdirSync(dir, { recursive: true });
    let tar = bundle.tar(entries || [
        file('bridge/launch.sh', `echo ${version}\n`), file('bridge/server.js', ''), file('bundle.json', JSON.stringify({ version })),
        ...(node ? [file('node/bin/node', nodeText, 0o755), { name: 'node/bin/npx', link: '../lib/npx.js' }] : []),
        file('web/big.js', crypto.randomBytes(300_000).toString('hex')),
        file('.complete', `${version}\n`),
    ], 1700000000);
    if (cut) tar = tar.subarray(0, tar.length - cut);
    const packed = zlib.brotliCompressSync(tar, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 1 } });
    fs.writeFileSync(path.join(dir, 'bridge-bundle.tar.br'), packed);
    fs.writeFileSync(path.join(dir, 'bridge-bundle.json'), JSON.stringify({
        version, commit: 'abc1234', node, file: 'bridge-bundle.tar.br',
        sha256: crypto.createHash('sha256').update(packed).digest('hex'), size: packed.length, unpackedSize: tar.length, ...manifest,
    }));
    return dir;
}

/** A home of its own, and a deployer that sees nothing else. */
function rig(bundleDir, { viaWsl = true, distro = '', home = at(`h${crypto.randomBytes(3).toString('hex')}`), env = {} } = {}) {
    fs.mkdirSync(home, { recursive: true });
    const full = { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: home, TGXCODE_WSL_BIN: WSL, ...env };
    const app = path.join(env.XDG_DATA_HOME || path.join(home, '.local/share'), 'tgxcode/app');
    return { home, app, d: new BridgeDeployer({ bundleDir, viaWsl, distro, env: full }), env: full,
        // `.lock` is always there after the first, and says nothing.
        ls: () => (fs.existsSync(app) ? fs.readdirSync(app).filter(n => n !== '.lock').sort() : []),
        read: (name) => { try { return fs.readFileSync(path.join(app, name), 'utf8').trim(); } catch { return null; } },
        previous: () => { try { return fs.readlinkSync(path.join(app, 'previous')); } catch { return null; } },
        current: () => fs.readlinkSync(path.join(app, 'current')) };
}

const health = (port) => new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 1000 }, (res) => {
        const c = [];
        res.on('data', x => c.push(x));
        res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(c))); } catch { resolve(null); } });
    }).on('error', () => resolve(null)).on('timeout', function gone() { this.destroy(); });
});

const pids = new Set();

// Until the end is reached: a promise nothing will settle leaves node with nothing to do, and
// it would exit 0.
process.exitCode = 1;

(async () => {
    // ── the manifest ──
    assert.strictEqual(readManifest(null), null);
    assert.strictEqual(readManifest(at('nothing')), null);
    assert.strictEqual(readManifest(pack('1.0.5')).version, '1.0.5');
    assert.strictEqual(readManifest(pack('1.0.5-dev.20261227')).version, '1.0.5-dev.20261227');
    for (const bad of [{ version: '../1.0.5' }, { version: "1.0.5'; rm -rf ~" }, { version: 5 }, { sha256: 'no' },
        { file: '../bridge-bundle.tar.br' }, { file: 'missing.tar.br' }, { file: null }]) {
        assert.strictEqual(readManifest(pack('1.0.5', { manifest: bad })), null, JSON.stringify(bad));
    }
    ok('a manifest is taken only when it can name a folder and its tarball is beside it');

    // ── the first one ──
    const one = pack('1.0.512');
    let r = rig(one, { distro: 'Ubuntu' });
    const progress = [];
    let got = await r.d.deploy({ onProgress: (f) => progress.push(f) });
    assert.deepStrictEqual(got, { appDir: r.app, version: '1.0.512', previous: null, changed: true });
    assert.deepStrictEqual(r.ls(), ['.incoming', '.trying', '1.0.512', 'current']);
    assert.strictEqual(r.read('.trying'), '1.0.512', 'nothing has answered from it yet');
    assert.deepStrictEqual(fs.readdirSync(path.join(r.app, '.incoming')), []);
    assert.strictEqual(r.current(), '1.0.512');
    assert.strictEqual(fs.statSync(path.join(r.app, '1.0.512')).mode & 0o777, 0o755 & ~process.umask());
    assert.ok(fs.statSync(path.join(r.app, 'current/node/bin/node')).mode & 0o100);
    assert.strictEqual(fs.readlinkSync(path.join(r.app, 'current/node/bin/npx')), '../lib/npx.js');
    assert.strictEqual(progress.at(-1), 1);
    assert.deepStrictEqual(progress, [...progress].sort((a, b) => a - b));
    ok('the first deploy leaves one whole version, `current`, and nothing half done');

    const calls = wslCalls();
    assert.strictEqual(calls.length, 2);
    for (const c of calls) assert.deepStrictEqual(c.slice(0, 3), ['-d', 'Ubuntu', '--exec']);
    assert.deepStrictEqual(calls[0].slice(3, 5), ['bash', '-lc']);
    assert.deepStrictEqual(calls[1].slice(3, 5), ['sh', '-c']);
    assert.deepStrictEqual(calls[1].slice(-2), [r.app, '1.0.512'], 'values travel as arguments, never inside a script');
    ok('through wsl.exe --exec, in the distro asked for');

    // ── again, and the next ones ──
    const inode = fs.statSync(path.join(r.app, '1.0.512')).ino;
    assert.strictEqual((await r.d.deploy()).changed, false);
    assert.strictEqual(wslCalls().length, 1, 'a look, and nothing sent');
    assert.strictEqual(fs.statSync(path.join(r.app, '1.0.512')).ino, inode);
    ok('the same version again changes nothing');

    const running = fs.realpathSync(path.join(r.app, 'current'));
    const next = rig(pack('1.0.519'), { home: r.home });
    got = await next.d.deploy();
    assert.deepStrictEqual([got.previous, got.version, got.changed], ['1.0.512', '1.0.519', true]);
    assert.strictEqual(next.current(), '1.0.519');
    assert.ok(fs.existsSync(path.join(running, 'bridge/launch.sh')), 'the one that is running keeps its files');
    wslCalls();
    got = await r.d.deploy();   // an older app, put back
    assert.deepStrictEqual([got.previous, got.version, got.changed], ['1.0.519', '1.0.512', true]);
    assert.strictEqual(r.current(), '1.0.512');
    assert.ok(!wslCalls().some(c => c.join(' ').includes('tar -xf')));
    ok('a new version goes in beside the old, and going back to one that is there only moves the link');

    // ── a build that carries none ──
    got = await rig(at('nothing'), { home: r.home }).d.deploy();
    assert.deepStrictEqual(got, { appDir: r.app, version: '1.0.512', previous: '1.0.512', changed: false });
    await assert.rejects(rig(at('nothing')).d.deploy(), /carries no bridge of its own, and no earlier one left one/);
    ok('a build with no bridge uses the one an earlier build left, or says there is none');

    // ── what goes wrong ──
    const intact = async (bundleDir, why) => {
        const x = rig(bundleDir, { home: r.home });
        await assert.rejects(x.d.deploy(), why);
        assert.strictEqual(x.current(), '1.0.512');
        assert.deepStrictEqual(x.ls(), ['.incoming', '.trying', '1.0.512', '1.0.519', 'current']);
        assert.deepStrictEqual(fs.readdirSync(path.join(x.app, '.incoming')), []);
    };
    const damaged = pack('1.0.520');
    const bytes = fs.readFileSync(path.join(damaged, 'bridge-bundle.tar.br'));
    bytes[bytes.length >> 1] ^= 1;
    fs.writeFileSync(path.join(damaged, 'bridge-bundle.tar.br'), bytes);
    wslCalls();
    await intact(damaged, /bridge-bundle\.tar\.br is damaged: its sha256 is/);
    assert.strictEqual(wslCalls().length, 1, 'nothing was sent');
    ok('a tarball that does not match its sha256 is never unpacked');

    // tar's end-of-archive blocks and `.complete` gone: every file whole, and tar content.
    const noEnd = bundle.tar([file('.complete', '1.0.521\n')], 1700000000).length;
    const cut = pack('1.0.521', { cut: noEnd });
    assert.ok(!bundle.untar(zlib.brotliDecompressSync(fs.readFileSync(path.join(cut, 'bridge-bundle.tar.br')))).some(e => e.name === '.complete'));
    await intact(cut, /the bridge arrived incomplete/);
    await intact(pack('1.0.521', { cut: 200_000 }), /Could not put the bridge in place:\ntar: /);
    ok('one cut short is thrown away, even where tar cannot tell');

    await intact(pack('1.0.522', { nodeText: '#!/bin/sh\necho "GLIBC_2.28 not found" >&2\nexit 1\n' }), /GLIBC_2\.28 not found/);
    ok('so is one whose node does not run here');

    // A brotli stream that ends early, under a checksum that agrees with it.
    const broken = pack('1.0.523');
    const half = fs.readFileSync(path.join(broken, 'bridge-bundle.tar.br')).subarray(0, 100_000);
    fs.writeFileSync(path.join(broken, 'bridge-bundle.tar.br'), half);
    const mf = path.join(broken, 'bridge-bundle.json');
    fs.writeFileSync(mf, JSON.stringify({ ...JSON.parse(fs.readFileSync(mf, 'utf8')), sha256: crypto.createHash('sha256').update(half).digest('hex') }));
    await intact(broken, /unexpected end of file/);
    ok('and a failure on this side ends the other, and is the one reported');

    // Something with the version's name that a deploy did not finish.
    const stray = rig(one);
    fs.mkdirSync(path.join(stray.app, '1.0.512'), { recursive: true });
    fs.writeFileSync(path.join(stray.app, '1.0.512/half'), '');
    const old = path.join(stray.app, '.incoming/dead');
    fs.mkdirSync(old, { recursive: true });
    fs.utimesSync(old, new Date(Date.now() - 7200_000), new Date(Date.now() - 7200_000));
    fs.mkdirSync(path.join(stray.app, '.incoming/busy'));
    assert.strictEqual((await stray.d.deploy()).changed, true);
    assert.ok(!fs.existsSync(path.join(stray.app, '1.0.512/half')));
    assert.deepStrictEqual(fs.readdirSync(path.join(stray.app, '.incoming')), ['busy'], 'a recent one may be another window’s');
    ok('a folder left half written is replaced, and an old leftover swept');

    const arm = rig(one);
    const uname = at('arm');
    fs.mkdirSync(uname);
    fs.writeFileSync(path.join(uname, 'uname'), '#!/bin/sh\necho aarch64\n', { mode: 0o755 });
    arm.d.env = { ...arm.env, PATH: `${uname}:${arm.env.PATH}` };
    await assert.rejects(arm.d.deploy(), /is for 64-bit Intel and AMD processors, and this one is aarch64/);
    assert.deepStrictEqual(arm.ls(), []);
    ok('another kind of processor is a sentence, not an Exec format error');

    // ── WSL itself ──
    await assert.rejects(rig(one, { distro: 'Nope' }).d.deploy(),
        /^Error: Could not ask WSL where its files are:\nThere is no distribution with the supplied name\.$/);
    await assert.rejects(rig(one, { env: { TGXCODE_WSL_BIN: at('no-such.exe') } }).d.deploy(), /WSL is not installed: wsl\.exe was not found/);
    assert.strictEqual(decode(Buffer.from('héllo\r\n')), 'héllo');
    assert.strictEqual(decode(Buffer.from('héllo\r\n', 'utf16le')), 'héllo');
    ok('wsl.exe’s own errors are readable, and so is not having it');

    const slow = at('slow.exe');
    fs.writeFileSync(slow, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
    await assert.rejects(rig(one, { env: { TGXCODE_WSL_BIN: slow } }).d.run(['true'], { timeout: 200 }), /WSL did not answer within 0 seconds/);
    ok('one that never answers is given up on');

    // ── Linux, and where the data really is ──
    const linux = rig(one, { viaWsl: false });
    wslCalls();
    assert.strictEqual((await linux.d.deploy()).appDir, linux.app);
    assert.strictEqual(linux.current(), '1.0.512');
    assert.deepStrictEqual(wslCalls(), []);
    ok('on Linux it is the same, with no wsl.exe');

    const noisy = rig(one, { env: { FAKE: '1' } });
    fs.writeFileSync(path.join(noisy.home, '.profile'), `echo "welcome back"; export XDG_DATA_HOME=${at('elsewhere')}\n`);
    assert.strictEqual((await noisy.d.deploy()).appDir, at('elsewhere/tgxcode/app'));
    // ~/.local/share/claude-sessions, moved and linked by bridge/legacy-dirs.js, or data on another disk.
    const linked = rig(one);
    fs.mkdirSync(at('disk/tgxcode'), { recursive: true });
    fs.mkdirSync(path.join(linked.home, '.local/share'), { recursive: true });
    fs.symlinkSync(at('disk/tgxcode'), path.join(linked.home, '.local/share/tgxcode'));
    assert.strictEqual((await linked.d.deploy()).appDir, at('disk/tgxcode/app'));
    ok('it goes where that login shell says data lives, past what its profile prints, links resolved');

    // ── a checkout to switch to ──
    const c = rig(null);
    const src = path.join(c.home, 'src/TGXCode');
    fs.mkdirSync(path.join(src, 'bridge'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '../bridge/launch.sh'), path.join(src, 'bridge/launch.sh'));
    fs.symlinkSync(src, path.join(c.home, 'link'));
    const no = async (dir, why) => {
        const x = await c.d.checkCheckout(dir);
        assert.strictEqual(x.ok, false, dir);
        assert.match(x.error, why);
    };
    await no(src, /not a TGXCode checkout/);
    fs.writeFileSync(path.join(src, 'bridge/server.js'), '');
    assert.deepStrictEqual(await c.d.checkCheckout('~/src/TGXCode/'), { ok: true, dir: src });
    assert.deepStrictEqual(await c.d.checkCheckout(path.join(c.home, 'link')), { ok: true, dir: src }, 'as the bridge will report it');
    await no('src/TGXCode', /Give the whole path/);
    await no('/nope', /There is no such folder\./);
    await no("/x'; touch /tmp/tgx-oops; '", /There is no such folder\./);
    assert.ok(!fs.existsSync('/tmp/tgx-oops'));
    await no(path.join(linux.app, 'current'), /came with the app, not a git checkout/);
    fs.cpSync(src, path.join(c.home, 'r/.claude/worktrees/w'), { recursive: true });
    await no('~/r/.claude/worktrees/w', /That is a worktree/);
    fs.writeFileSync(path.join(src, 'bridge/launch.sh'), 'echo "tgxcode: no node found in WSL." >&2; exit 127\n');
    await no(src, /The bridge cannot start there: tgxcode: no node found/);
    ok('a checkout is asked whether it can run, and each reason it cannot is a sentence');

    // ── deleting old versions, by a /proc of the test's own ──
    const many = rig(null);
    const add = async (v) => rig(pack(v, { node: null }), { home: many.home }).d.deploy();
    for (const v of ['1.0.50', '1.0.501', '1.0.502', '1.0.503', '1.0.504', '1.0.505']) {
        await add(v);
        fs.rmSync(path.join(many.app, '.trying'));   // each of them ran
    }
    assert.deepStrictEqual([many.current(), many.previous()], ['1.0.505', '1.0.504']);
    fs.mkdirSync(path.join(many.app, '1.0.400'));    // not one of ours: no .complete
    fs.mkdirSync(path.join(many.app, 'notes'));
    const proc = at('proc');
    const fakeProcess = (pid, ...argv) => {
        fs.mkdirSync(path.join(proc, String(pid)), { recursive: true });
        fs.writeFileSync(path.join(proc, String(pid), 'cmdline'), argv.map(a => `${a}\0`).join(''));
    };
    const inVersion = (version, ...p) => path.join(many.app, version, ...p);
    fakeProcess(100, 'claude', '--mcp-config', JSON.stringify({ mcpServers: { tgxcode: { command: inVersion('1.0.502', 'node/bin/node') } } }), '--model', 'x');
    fakeProcess(101, inVersion('1.0.503', 'node/bin/node'), inVersion('1.0.503', 'bridge/host.js'), '--socket', '/x/host-1.sock');
    fakeProcess(102, 'vim', '/home/u/1.0.501/bridge/server.js');
    fs.mkdirSync(path.join(proc, '103'));            // gone before it could be read
    many.d.proc = proc;
    const versions = () => many.ls().filter(n => /^\d/.test(n));
    assert.deepStrictEqual(await many.d.settle(many.app, '1.0.505'), []);
    assert.strictEqual(versions().length, 7);
    ok('nothing is deleted when the running bridge is not among the processes it can see');

    fakeProcess(104, inVersion('1.0.505', 'node/bin/node'), 'bridge/server.js');
    assert.deepStrictEqual((await many.d.settle(many.app, '1.0.505')).sort(), ['1.0.50', '1.0.501']);
    assert.deepStrictEqual(versions(), ['1.0.400', '1.0.502', '1.0.503', '1.0.504', '1.0.505']);
    assert.ok(many.ls().includes('notes'));
    assert.deepStrictEqual(fs.readdirSync(path.join(many.app, '.incoming')), []);
    ok('it keeps the current one, the one before, and any a claude or the session host still names');

    fs.rmSync(path.join(proc, '100'), { recursive: true });
    fs.rmSync(path.join(proc, '101'), { recursive: true });
    assert.deepStrictEqual((await many.d.settle(many.app, '1.0.505')).sort(), ['1.0.502', '1.0.503']);
    ok('and those go once their processes have');

    // ── an update, from the running bridge to the new one ──
    // Each version's bridge answers with what `says` holds, unless it is a broken one.
    const says = at('says.json');
    const say = (o) => fs.writeFileSync(says, JSON.stringify({ atRisk: 0, busy: 0, sessionHost: { pid: 1, protocol: 1 }, ...o }));
    say({});
    const ANSWERS = `require('http').createServer((q, s) => s.end(JSON.stringify({ ok: true, app: 'tgxcode', pid: process.pid, sessions: 0,
        bundled: true, bundleVersion: require('../bundle.json').version, root: require('path').resolve(__dirname, '..'),
        ...JSON.parse(require('fs').readFileSync(${JSON.stringify(says)}, 'utf8')) }))).listen(Number(process.env.TGXCODE_PORT), '127.0.0.1');`;
    const HANGS = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
    const stub = (version, { server = ANSWERS, protocol = 1 } = {}) => pack(version, { node: null, entries: [
        file('bridge/launch.sh', `cd "$(dirname "$0")/.." && exec "${process.execPath}" "$(pwd -P)/bridge/server.js"\n`, 0o755),
        file('bridge/server.js', server), file('bridge/host-client.js', `const PROTOCOL = ${protocol};\n`),
        file('bundle.json', JSON.stringify({ version })),
        { name: 'scripts/restart-bridge.sh', mode: 0o755, data: fs.readFileSync(path.join(__dirname, '../scripts/restart-bridge.sh')) },
        file('.complete', `${version}\n`),
    ] });
    const uport = await freePort();
    const uhome = at('u');
    const uenv = { XDG_CACHE_HOME: at('ucache'), PATH: `${path.dirname(process.execPath)}:${process.env.PATH}` };
    const journal = () => { try { return fs.readFileSync(at('ucache/tgxcode', `restart-${uport}.log`), 'utf8'); } catch { return ''; } };
    const outcomes = () => journal().split('\n').map(l => / \[\d+\] (\S+)/.exec(l)).filter(Boolean).map(m => m[1]).filter(w => w !== 'start');
    const live = async () => { const h = await health(uport); if (h) pids.add(h.pid); return h; };
    const hasProcess = (version) => fs.readdirSync('/proc').some((pid) => {
        try { return /^\d+$/.test(pid) && fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(path.join(uapp, version) + '/'); } catch { return false; }
    });
    const uapp = path.join(uhome, '.local/share/tgxcode/app');

    /** The app starting, with `bundle` inside it: ensureBridge in main.js, without its window. */
    let clock = 1_000_000;
    const launch = async (bundle, { retry = false, startWait = 2 } = {}) => {
        const x = rig(bundle, { home: uhome, env: uenv });
        const timers = [], log = [], status = [];
        const serves = (h) => servesConfigured(h, { mode: 'bundled', appDir: x.app });
        const u = new BridgeUpdate({ deployer: x.d, port: uport, ping: live, serves, log: (l) => log.push(l), now: () => clock, startWait,
            setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.at(-1); },
            clearTimeout: (t) => { if (timers.includes(t)) timers.splice(timers.indexOf(t), 1); } });
        const before = await live();
        let deployed = null, got;
        if (retry || needsDeploy(before, { mode: 'bundled', appDir: x.app }, { everyday: true, carried: x.d.manifest.version })) {
            deployed = await x.d.deploy({ retry });
            u.target(deployed);
        }
        if (!before) got = await u.restart((s) => status.push(s));
        else if (!deployed || before.bundleVersion === u.wanted) { u.adopted(before); got = { health: before }; }
        else got = await u.catchUp((s) => status.push(s));
        await u.tidied;
        // The one timer it has set, `ms` later.
        const later = async (ms) => {
            assert.deepStrictEqual(timers.map(t => t.ms), [ms]);
            clock += ms;
            await timers.pop().fn();
            await u.tidied;
        };
        return { x, u, got, deployed, timers, log, status, later };
    };

    let app = await launch(stub('1.0.601'));
    assert.strictEqual(app.got.ok, true, app.got.error);
    assert.strictEqual((await live()).bundleVersion, '1.0.601');
    assert.strictEqual(app.x.read('.trying'), null, 'it answered, so it is known to work');
    const pid601 = (await live()).pid;
    app = await launch(stub('1.0.601'));
    assert.deepStrictEqual([app.deployed, app.timers.length, (await live()).pid], [null, 0, pid601]);
    ok('a start with the right bridge already there leaves it alone');

    say({ atRisk: 1, busy: 1 });
    const runs = outcomes().length;
    app = await launch(stub('1.0.602'));
    assert.strictEqual(app.got.health.pid, pid601, 'the window opens on the old one meanwhile');
    assert.deepStrictEqual(app.u.view(), { waiting: { version: '1.0.602', turns: 1 }, failed: null, restarting: false });
    assert.strictEqual(app.x.current(), '1.0.602');
    await app.later(LOOK_MS);
    assert.strictEqual((await live()).pid, pid601);
    assert.strictEqual(outcomes().length, runs, 'and the script is not even asked');
    say({ busy: 2 });                                // both in the session host now
    await app.later(LOOK_MS);
    assert.strictEqual((await live()).bundleVersion, '1.0.602');
    assert.deepStrictEqual([app.u.view().waiting, app.timers.length], [null, 0]);
    assert.deepStrictEqual([app.x.read('.trying'), app.x.previous()], [null, '1.0.601']);
    ok('an update waits for a turn the restart would end, then restarts onto it, hosted turns or not');

    // A new host protocol: hosted turns would be left with nobody to answer them, which
    // only the script can tell.
    app = await launch(stub('1.0.603', { protocol: 2 }));
    assert.strictEqual(outcomes().at(-1), 'skipped-busy');
    assert.deepStrictEqual(app.u.view().waiting, { version: '1.0.603', turns: 2 });
    const refusals = outcomes().length;
    for (let i = 0; i < RETRY_MS / LOOK_MS - 1; i++) await app.later(LOOK_MS);
    assert.strictEqual(outcomes().length, refusals, 'one refusal is not asked for again every minute');
    await app.later(LOOK_MS);
    assert.deepStrictEqual(outcomes().slice(refusals), ['skipped-busy']);
    assert.strictEqual((await live()).bundleVersion, '1.0.602');
    say({});
    await app.later(LOOK_MS);
    assert.strictEqual((await live()).bundleVersion, '1.0.603');
    ok('one whose session host speaks another protocol waits for every turn');

    // ── one that does not start ──
    const hangs = stub('1.0.604', { server: HANGS });
    app = await launch(hangs);
    assert.strictEqual(app.got.health.bundleVersion, '1.0.603');
    assert.deepStrictEqual([app.u.view().failed, app.x.current(), app.x.read('.failed'), app.x.read('.trying')], ['1.0.604', '1.0.603', '1.0.604', null]);
    assert.ok(app.status.includes('The bridge in 1.0.604 did not start. Going back to 1.0.603…'), app.status.join('\n'));
    assert.deepStrictEqual(outcomes().slice(-2), ['failed-start', 'restarted']);
    assert.strictEqual(hasProcess('1.0.604'), false, 'it was stopped, so it cannot take the port later');
    assert.ok(!app.x.ls().includes('1.0.604'));
    assert.strictEqual(app.x.previous(), null, 'there is nothing before it any more');
    ok('a bridge that never answers is stopped, and the one before it put back');

    const pid603 = (await live()).pid;
    const tried = outcomes().length;
    app = await launch(hangs);
    assert.deepStrictEqual([app.deployed.changed, app.deployed.failed, app.deployed.version], [false, '1.0.604', '1.0.603']);
    assert.deepStrictEqual([app.u.view().failed, (await live()).pid, outcomes().length], ['1.0.604', pid603, tried]);
    process.kill(pid603, 'SIGKILL');                 // and after a reboot
    app = await launch(hangs);
    assert.deepStrictEqual([app.got.ok, app.got.health.bundleVersion, app.u.view().failed], [true, '1.0.603', '1.0.604']);
    ok('the next start says so, and does not try it again');

    app = await launch(hangs, { retry: true });
    assert.strictEqual(app.got.health.bundleVersion, '1.0.603');
    assert.strictEqual(outcomes().at(-2), 'failed-start');
    assert.strictEqual(app.u.view().failed, '1.0.604');
    app = await launch(stub('1.0.605'));
    assert.strictEqual(app.got.health.bundleVersion, '1.0.605');
    assert.deepStrictEqual([app.u.view().failed, app.x.read('.failed'), app.x.previous()], [null, null, '1.0.603']);
    ok('unless asked to, and the next update starts clean');

    // *Restart bridge* got there first, in a bridge with no way to go back: nobody is left on
    // the port, while this window waits for a turn.
    say({ atRisk: 1, busy: 1 });
    app = await launch(stub('1.0.606', { server: 'process.exit(1);' }));
    process.kill((await live()).pid, 'SIGKILL');
    say({});
    await app.later(LOOK_MS);
    for (let gone = 0; gone < GONE_MS; gone += GONE_LOOK_MS) {
        assert.strictEqual(await live(), null, 'whoever pressed it gets the time to finish');
        await app.later(GONE_LOOK_MS);
    }
    assert.strictEqual((await live()).bundleVersion, '1.0.605');
    assert.strictEqual(app.u.view().failed, '1.0.606');
    ok('a bridge lost while an update was waiting is brought back');

    // ── when it is not the new version’s fault ──
    process.kill((await live()).pid, 'SIGKILL');
    const breakIt = (version) => fs.writeFileSync(path.join(uapp, version, 'bridge/server.js'), 'console.error("ENOSPC"); process.exit(1);');
    breakIt('1.0.605');
    app = await launch(stub('1.0.605'), { startWait: 1 });
    assert.strictEqual(app.got.ok, false);
    assert.match(app.got.error, /it did not come back. Last output:\nENOSPC/);
    assert.deepStrictEqual([app.x.current(), app.x.read('.failed')], ['1.0.605', '1.0.606']);
    ok('a version that has run here before is not given up on');

    app = await launch(stub('1.0.607', { server: HANGS }), { startWait: 1 });
    assert.strictEqual(app.got.ok, false);
    assert.match(app.got.error, /it did not come back[\s\S]*The one before it, 1\.0\.605, did not start either\.\n[\s\S]*ENOSPC/);
    assert.deepStrictEqual([app.u.view().failed, app.x.read('.failed')], [null, null]);
    fs.writeFileSync(path.join(uapp, '1.0.607/bridge/server.js'), ANSWERS);   // there is room on the disk again
    assert.strictEqual((await launch(stub('1.0.607'))).got.health.bundleVersion, '1.0.607', 'so the next start tries it again');
    ok('and when neither starts, nothing is held against the new one');

    // The last resort in docs/manual.md, as it is written there.
    const manual = fs.readFileSync(path.join(__dirname, '../docs/manual.md'), 'utf8');
    const byHand = /```bash\n(cd ~\/\.local\/share\/tgxcode\/app\n[\s\S]*?)```/.exec(manual);
    assert.ok(byHand, 'the manual has lost its rollback command');
    fs.writeFileSync(path.join(uapp, '1.0.605/bridge/server.js'), ANSWERS);
    const hand = spawnSync('bash', ['-c', byHand[1]], { env: { ...app.x.env, TGXCODE_PORT: String(uport) }, encoding: 'utf8' });
    assert.strictEqual(hand.status, 0, hand.stderr);
    assert.strictEqual((await live()).bundleVersion, '1.0.605');
    app = await launch(stub('1.0.607'));
    assert.deepStrictEqual([app.got.health.bundleVersion, app.u.view().failed], ['1.0.605', '1.0.607']);
    process.kill((await live()).pid, 'SIGKILL');
    ok('going back by hand, as the manual says to, lasts past the next start');

    // ── two real bridges and one port ──
    const port = await freePort();
    const nodeStandIn = [
        // Under its own name, as the one that ships would be in /proc.
        file('node/bin/node', `#!/bin/bash\nexec -a "$0" ${process.execPath} "$@"\n`, 0o755),
        file('node/lib/node_modules/npm/bin/npx-cli.js', ''),
        { name: 'node/bin/npx', link: '../lib/node_modules/npm/bin/npx-cli.js' },
    ];
    const real = bundle.build({ out: at('real'), version: '1.0.777', quality: 1,
        node: { version: 'v99.1.0', sha256: 'ab'.repeat(32), signer: 'x', entries: nodeStandIn } });
    const home = at('home');
    const b = rig(path.dirname(real.file), { home, env: {
        PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`,
        XDG_DATA_HOME: at('d'), XDG_CACHE_HOME: at('cache'), TGXCODE_PREFS_DIR: at('prefs'), TGXCODE_NO_HOST: '1',
        TGXCODE_PROJECTS_DIR: at('projects'), TGXCODE_REGISTRY_DIR: at('registry'), CODEX_HOME: at('codex'), NVM_DIR: '/nonexistent',
    } });
    const co = at('co');
    fs.mkdirSync(co);
    for (const e of bundle.untar(zlib.brotliDecompressSync(fs.readFileSync(real.file)))) {
        if (e.name.endsWith('/') || (!/^(bridge|web|scripts|bin)\//.test(e.name) && e.name !== 'package.json')) continue;
        fs.mkdirSync(path.dirname(path.join(co, e.name)), { recursive: true });
        fs.writeFileSync(path.join(co, e.name), e.data, { mode: e.mode });
    }
    const cfgFile = at('profile/config.json');
    let cfg = { mode: 'checkout', why: 'bridgeDir', bridgeDir: co };
    const to = async (want) => {
        const x = await switchMode(want, { cfg, deployer: b.d, file: cfgFile, port, start: async () => ({ ok: false, error: 'not here' }) });
        const h = await health(port);
        if (h) pids.add(h.pid);
        cfg = x.cfg;
        return { x, h };
    };
    let s = await to({ mode: 'bundled' });
    assert.strictEqual(s.x.ok, true, s.x.error);
    assert.deepStrictEqual([s.h.bundled, s.h.bundleVersion, s.h.root], [true, '1.0.777', at('d/tgxcode/app/1.0.777')]);
    assert.ok(servesConfigured(s.h, cfg));
    const first = s.h.pid;
    s = await to({ mode: 'checkout', bridgeDir: co });
    assert.strictEqual(s.x.ok, true, s.x.error);
    assert.deepStrictEqual([s.h.bundled, s.h.root], [false, co]);
    assert.notStrictEqual(s.h.pid, first);
    assert.ok(servesConfigured(s.h, cfg));
    s = await to({ mode: 'bundled' });
    assert.strictEqual(s.x.ok, true, s.x.error);
    assert.strictEqual(s.h.bundled, true);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(cfgFile, 'utf8')), { mode: 'bundled', bridgeDir: co });
    ok('switching hands the port to the bundled bridge, to a checkout, and back');
    process.kill(s.h.pid, 'SIGKILL');

    // ── a session host from the version before ──
    // The real bridge and the real host.js, which the update changes. What it holds stands in
    // for a turn: the folder it runs from has to outlive three updates, and then go.
    const hport = await freePort();
    const hostless = { ...b.env };
    delete hostless.TGXCODE_NO_HOST;
    const h = rig(null, { home: at('hosted'), env: { ...hostless, HOME: at('hosted'), XDG_DATA_HOME: at('hd'), TGXCODE_HOST_IDLE_MS: '300' } });
    const packed = bundle.untar(zlib.brotliDecompressSync(fs.readFileSync(real.file))).filter(e => !e.name.endsWith('/'));
    const release = (version) => pack(version, { entries: packed.map((e) => {
        if (e.link) return { name: e.name, link: e.link };
        if (e.name === 'bundle.json') return { ...e, data: Buffer.from(JSON.stringify({ version, commit: 'abc1234', node: 'v99.1.0' })) };
        if (e.name === '.complete') return { ...e, data: Buffer.from(`${version}\n`) };
        if (e.name === 'bridge/host.js') return { ...e, data: Buffer.concat([e.data, Buffer.from(`// ${version}\n`)]) };
        return e;
    }) });
    const hping = async () => { const x = await health(hport); if (x) pids.add(x.pid); if (x && x.sessionHost) pids.add(x.sessionHost.pid); return x; };
    const update = async (version) => {
        const d = new BridgeDeployer({ bundleDir: release(version), viaWsl: true, env: h.env });
        const u = new BridgeUpdate({ deployer: d, port: hport, ping: hping, serves: (x) => servesConfigured(x, { mode: 'bundled', appDir: h.app }) });
        const old = await hping();
        u.target(await d.deploy());
        const got = old ? await u.catchUp() : await u.restart();
        u.stop();
        await u.tidied;
        assert.strictEqual(got.health && got.health.bundleVersion, version, got.error);
        return { d, health: got.health };
    };
    const hostOf = async () => { for (let i = 0; i < 50; i++) { const x = await hping(); if (x && x.sessionHost) return x.sessionHost.pid; await new Promise(z => setTimeout(z, 100)); } return null; };
    await update('1.0.801');
    const host801 = await hostOf();
    assert.ok(fs.readFileSync(`/proc/${host801}/cmdline`, 'utf8').includes(path.join(h.app, '1.0.801/bridge/host.js')));
    const { HostConnection } = require('../bridge/host-client');
    const conn = new HostConnection(at('hd/tgxcode', `host-${hport}.sock`));
    assert.strictEqual(await conn.connect(), true);
    const turn = (await conn.request('spawn', { key: 'a-turn', cmd: 'sleep', args: ['120'], cwd: '/', env: { PATH: process.env.PATH } })).pid;
    pids.add(turn);
    await update('1.0.802');
    await update('1.0.803');
    const last = await update('1.0.804');
    assert.strictEqual(await hostOf(), host801, 'the new bridge took over the host that was there');
    process.kill(turn, 0);
    assert.deepStrictEqual([h.current(), h.previous()], ['1.0.804', '1.0.803']);
    assert.deepStrictEqual(h.ls().filter(n => /^\d/.test(n)), ['1.0.801', '1.0.803', '1.0.804'], 'its files stay, and 1.0.802’s went');
    ok('a changed host.js: the old host and what it holds carry on under the new bridge, from their own folder');

    process.kill(turn, 'SIGKILL');
    // The host remembers how a child ended until it is told not to, which the bridge does for
    // a session's.
    for (let i = 0; i < 50 && !(await conn.request('list')).children.every(c => c.exited); i++) await new Promise(z => setTimeout(z, 100));
    await conn.request('forget', { key: 'a-turn' });
    conn.sock.destroy();
    for (let i = 0; i < 100 && fs.existsSync(`/proc/${host801}`); i++) await new Promise(z => setTimeout(z, 100));
    assert.deepStrictEqual(await last.d.settle(h.app, '1.0.804'), ['1.0.801']);
    ok('and that folder goes when they have');

    console.log(`\n${pass} groups passed`);
})().then(() => done(0), (err) => { console.error(err); done(1); });

function done(code) {
    // A bridge or host that came up after the last look at its port.
    for (const pid of fs.readdirSync('/proc').filter(n => /^\d+$/.test(n))) {
        try { if (fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(`${TMP}/`) && Number(pid) !== process.pid) pids.add(Number(pid)); } catch { /* gone */ }
    }
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    fs.rmSync(TMP, { recursive: true, force: true });
    process.exit(code);
}
