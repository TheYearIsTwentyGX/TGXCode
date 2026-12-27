'use strict';

// app/bridge-deploy.js: the bridge that ships in the app, put where it runs from
// (docs/plans/28-all-in-one-installer.md, D2), and changing which bridge has the port.
//
// Windows is a stand-in: TGXCODE_WSL_BIN names a script that does what wsl.exe was seen
// to do with its arguments, `--exec` and without. Everything else is real: bash, tar, the
// folder and the link, and at the end two bridges taking the port from each other, on
// their own HOME, data, cache, settings and Codex directories. Those are killed by pid.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const zlib = require('zlib');
const { freePort } = require('./free-port');
const bundle = require('../scripts/bundle');
const { BridgeDeployer, readManifest, decode } = require('../app/bridge-deploy');
const { switchMode, servesConfigured } = require('../app/bridge-mode');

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
        ls: () => (fs.existsSync(app) ? fs.readdirSync(app).sort() : []),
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
    assert.deepStrictEqual(r.ls(), ['.incoming', '1.0.512', 'current']);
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
        assert.deepStrictEqual(x.ls(), ['.incoming', '1.0.512', '1.0.519', 'current']);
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

    // ── two real bridges and one port ──
    const port = await freePort();
    const nodeStandIn = [
        file('node/bin/node', `#!/bin/sh\nexec ${process.execPath} "$@"\n`, 0o755),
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

    console.log(`\n${pass} groups passed`);
})().then(() => done(0), (err) => { console.error(err); done(1); });

function done(code) {
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    fs.rmSync(TMP, { recursive: true, force: true });
    process.exit(code);
}
