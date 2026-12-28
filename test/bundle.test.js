'use strict';

// The bridge packaged to run with no checkout: scripts/bundle.js, and what the bridge
// does differently once it is (docs/plans/28-all-in-one-installer.md, D1 and D6).
//
// No network. The Node in this bundle is a stand-in: a script that runs the node running
// this test, plus an npx that does the same, so the shapes are the real ones without a
// 120 MB download. `npm test -- --bundle` runs the LIVE suite on a real one.
//
// The bridge at the end is started from the extracted bundle on its own data, cache,
// settings, projects and Codex directories, and killed by pid.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn, spawnSync, execFileSync } = require('child_process');
const { freePort } = require('./free-port');
const b = require('../scripts/bundle');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

// Short, and not os.tmpdir(): the session host's socket path has to fit in 107 bytes.
const TMP = fs.mkdtempSync('/tmp/tgx-bundle-');
const at = (...p) => path.join(TMP, ...p);
const VERSION = '1.0.777';
const FIXTURES = path.join(__dirname, 'fixtures', 'node-shasums');

const file = (name, text, mode = 0o644) => ({ name, mode, data: Buffer.from(text) });
const TOP = 'node-v99.1.0-linux-x64/';
/** What nodejs.org's tarball holds, in miniature. */
const NODE_TARBALL = [
    file(`${TOP}bin/node`, `#!/bin/sh\nexec ${process.execPath} "$@"\n`, 0o755),
    file(`${TOP}LICENSE`, 'MIT and friends\n'),
    file(`${TOP}CHANGELOG.md`, 'not shipped\n'),
    file(`${TOP}include/node/v8.h`, 'not shipped\n'),
    file(`${TOP}lib/node_modules/npm/bin/npx-cli.js`,
        '#!/usr/bin/env node\nconsole.log(JSON.stringify({ args: process.argv.slice(2), path: process.env.PATH }));\n', 0o755),
    file(`${TOP}lib/node_modules/npm/bin/npm-cli.js`, '#!/usr/bin/env node\n', 0o755),
    file(`${TOP}lib/node_modules/npm/docs/index.html`, 'not shipped\n'),
    file(`${TOP}lib/node_modules/npm/man/npm.1`, 'not shipped\n'),
    file(`${TOP}lib/node_modules/npm/package.json`, '{}'),
    { name: `${TOP}bin/npm`, link: '../lib/node_modules/npm/bin/npm-cli.js' },
    { name: `${TOP}bin/npx`, link: '../lib/node_modules/npm/bin/npx-cli.js' },
];

function request(port, pathname, { method = 'GET', body = null, token = null } = {}) {
    return new Promise((resolve, reject) => {
        const payload = body === null ? null : JSON.stringify(body);
        const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: {
            'X-TGXCode-Client': '1',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        } }, (res) => {
            const c = [];
            res.on('data', (x) => c.push(x));
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(Buffer.concat(c).toString('utf8')); } catch { /* not json */ }
                resolve({ status: res.statusCode, body: json });
            });
        });
        req.on('error', reject);
        req.end(payload);
    });
}

let bridge = null;

(async () => {
    // ── the signature on Node's checksums ──
    const sums = fs.readFileSync(path.join(FIXTURES, 'SHASUMS256.txt'));
    const sig = fs.readFileSync(path.join(FIXTURES, 'SHASUMS256.txt.sig'));
    assert.strictEqual(b.verifySums(sums, sig), '890C08DB8579162FEE0DF9DB8BEAB4DFCF555EF4');
    assert.ok(b.NODE_RELEASE_KEYS.includes('890C08DB8579162FEE0DF9DB8BEAB4DFCF555EF4'));
    ok('a real SHASUMS256.txt verifies against the pinned release keys');

    const altered = Buffer.from(sums.toString('utf8').replace(/^[0-9a-f]/, c => (c === '0' ? '1' : '0')));
    assert.notDeepStrictEqual(altered, sums);
    assert.throws(() => b.verifySums(altered, sig), /not signed by a pinned Node release key/);
    assert.throws(() => b.verifySums(sums, Buffer.from('not a signature')), /not signed by a pinned/);
    assert.throws(() => b.verifySums(sums, sig, { keys: ['0'.repeat(40)] }), /not in NODE_RELEASE_KEYS/);
    ok('an altered one, a bad signature, and a key off the list are refused');

    // ── what is taken from Node ──
    const nodeTar = b.untar(b.tar(NODE_TARBALL, 1700000000));
    const nodeFiles = b.nodeEntries(nodeTar, 'v99.1.0');
    const names = nodeFiles.map(e => e.name).sort();
    assert.deepStrictEqual(names, ['node/LICENSE', 'node/bin/node', 'node/bin/npm', 'node/bin/npx',
        'node/lib/node_modules/npm/bin/npm-cli.js', 'node/lib/node_modules/npm/bin/npx-cli.js',
        'node/lib/node_modules/npm/package.json']);
    assert.strictEqual(nodeFiles.find(e => e.name === 'node/bin/npx').link, '../lib/node_modules/npm/bin/npx-cli.js');
    assert.throws(() => b.nodeEntries(nodeTar.filter(e => !e.name.endsWith('npx-cli.js')), 'v99.1.0'), /has no .*npx-cli/);
    ok('node, its licence, npm and npx ship; docs, headers and changelogs do not');

    // ── the require check ──
    assert.deepStrictEqual(b.checkReferences(b.shippedFiles(null)), []);
    ok('everything the shipped JavaScript requires or joins from its own directory is shipped');

    const js = (name, text) => file(name, text);
    assert.deepStrictEqual(b.checkReferences([
        js('bridge/a.js', "const b = require('./b');\nconst c = path.join(__dirname, '..', 'app', 'c.js');\n"
            + "const d = path.join(cfg.ROOT, 'scripts', 'd.sh');\nconst e = require('left-pad'); require('node:fs');\n"),
        js('bridge/b.js', "require('../app/x')"), js('web/w.js', "require('./nope')"),
    ]), ['bridge/a.js → left-pad (not a Node built-in)', 'bridge/a.js → app/c.js', 'bridge/a.js → scripts/d.sh', 'bridge/b.js → app/x']);
    ok('and a file that would be missing, or a dependency, is named');

    // ── the bundle ──
    const node = { version: 'v99.1.0', sha256: 'ab'.repeat(32), signer: b.NODE_RELEASE_KEYS[0], entries: nodeFiles };
    const made = b.build({ out: at('out'), node, version: VERSION, quality: 1 });
    const packed = fs.readFileSync(made.file);
    const manifest = JSON.parse(fs.readFileSync(made.manifestFile, 'utf8'));
    assert.deepStrictEqual(manifest, made.manifest);
    assert.strictEqual(manifest.version, VERSION);
    assert.strictEqual(manifest.file, path.basename(made.file));
    assert.strictEqual(manifest.size, packed.length);
    assert.strictEqual(manifest.sha256, require('crypto').createHash('sha256').update(packed).digest('hex'));
    const plain = zlib.brotliDecompressSync(packed);
    assert.strictEqual(manifest.unpackedSize, plain.length);
    const again = b.build({ out: at('out2'), node, version: VERSION, quality: 1 });
    assert.strictEqual(again.manifest.sha256, manifest.sha256);
    assert.throws(() => b.build({ out: at('out3'), version: '../../etc', quality: 1 }), /cannot name a folder/);
    ok('the manifest describes the tarball, and the same tree makes the same bytes');

    // Extracted by the system's tar, as the shell does it.
    const app = at('data', 'tgxcode', 'app');
    const dir = path.join(app, VERSION);
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('tar', ['-xf', '-', '-C', dir], { input: plain });
    fs.symlinkSync(VERSION, path.join(app, 'current'));
    const current = path.join(app, 'current');

    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'bundle.json'), 'utf8')),
        { version: VERSION, commit: manifest.commit, node: 'v99.1.0' });
    for (const f of ['bridge/secret-hook', 'bridge/sudo-askpass', 'bridge/launch.sh', 'scripts/restart-bridge.sh', 'bin/tgx',
        'node/bin/node']) {
        // launch.sh is started as `bash launch.sh`, and keeps whatever git says.
        const want = f === 'bin/tgx' || f === 'node/bin/node' ? true : gitExec(f);
        assert.strictEqual(Boolean(fs.statSync(path.join(dir, f)).mode & 0o100), want, `${f} exec bit`);
    }
    for (const f of ['bridge/secret-hook', 'bridge/sudo-askpass']) assert.ok(gitExec(f), `${f} is executable in git`);
    assert.strictEqual(fs.readlinkSync(path.join(dir, 'node/bin/npx')), '../lib/node_modules/npm/bin/npx-cli.js');
    assert.ok(!fs.existsSync(path.join(dir, '.git')));
    assert.strictEqual(fs.readFileSync(path.join(dir, '.complete'), 'utf8'), `${VERSION}\n`);
    assert.strictEqual(b.untar(plain).at(-1).name, '.complete', 'last, so that a tree without it is not whole');
    assert.ok(!fs.existsSync(path.join(dir, 'app', 'main.js')), 'the shell itself is not in it');
    ok('it extracts with its exec bits, its links and its bundle.json, and no checkout');

    // ── a machine with no node ──
    // `env`, `sh`, `readlink` and the rest, and nothing else. HOME is a directory of its
    // own, so nothing here can reach the real ~/.claude.
    const bare = at('bare');
    fs.mkdirSync(bare);
    for (const tool of ['bash', 'sh', 'env', 'dirname', 'readlink', 'find', 'sort', 'tail', 'timeout', 'printf', 'python3', 'curl', 'setsid', 'nohup', 'seq', 'sleep', 'date', 'wc', 'cut', 'grep', 'mkdir', 'sed', 'git']) {
        const from = execFileSync('sh', ['-c', `command -v ${tool} || true`], { encoding: 'utf8' }).trim();
        if (from.startsWith('/')) fs.symlinkSync(fs.realpathSync(from), path.join(bare, tool));
    }
    const home = at('home');
    fs.mkdirSync(home);
    const env = {
        HOME: home, PATH: bare, NVM_DIR: '/nonexistent', LANG: 'C.UTF-8',
        XDG_DATA_HOME: at('data'), XDG_CACHE_HOME: at('cache'), TGXCODE_PREFS_DIR: at('prefs'),
        TGXCODE_PROJECTS_DIR: at('projects'), TGXCODE_REGISTRY_DIR: at('registry'), CODEX_HOME: at('codex'),
    };
    const sh = (cmd, args, over = {}) => spawnSync(cmd, args, { encoding: 'utf8', env: { ...env, ...over }, cwd: '/' });
    assert.notStrictEqual(sh(path.join(bare, 'env'), ['node', '--version']).status, 0, 'this PATH has a node');

    const check = sh(path.join(bare, 'bash'), [path.join(current, 'bridge/launch.sh'), '--check']);
    assert.strictEqual(check.status, 0, check.stderr);
    assert.strictEqual(check.stdout.split(' ')[0], path.join(dir, 'node/bin/node'),
        'the version folder by name, not `current`, so the process list says which one is running');
    // A distro's old node on PATH does not win.
    const old = at('old');
    fs.mkdirSync(old);
    fs.writeFileSync(path.join(old, 'node'), '#!/bin/sh\necho v18.0.0\n', { mode: 0o755 });
    const over = sh(path.join(bare, 'bash'), [path.join(current, 'bridge/launch.sh'), '--check'], { PATH: `${old}:${bare}` });
    assert.strictEqual(over.stdout.trim(), `${path.join(dir, 'node/bin/node')} ${process.version}`);
    // And from a checkout it does, as it always has.
    const fromCheckout = sh(path.join(bare, 'bash'), [path.join(__dirname, '..', 'bridge', 'launch.sh'), '--check'], { PATH: `${old}:${bare}` });
    assert.strictEqual(fromCheckout.stdout.trim(), `${path.join(old, 'node')} v18.0.0`);
    ok('launch.sh runs the shipped node from a bundle, and PATH’s from a checkout');

    fs.mkdirSync(at('bin'));
    fs.symlinkSync(path.join(current, 'bin/tgx'), at('bin', 'tgx'));
    const tgx = sh(at('bin', 'tgx'), ['--help']);
    assert.strictEqual(tgx.status, 0, tgx.stderr);
    assert.match(tgx.stdout, /tgx — drive TGXCode from a shell/);
    ok('tgx works through a link into ~/.local/bin, with no node on PATH');

    const npx = (code) => JSON.parse(sh(path.join(dir, 'node/bin/node'), ['-e', code]).stdout);
    const run = npx(`const { npxCommand } = require(${JSON.stringify(path.join(dir, 'bridge/npx.js'))});
        const r = npxCommand(['-y', 'thing'], { fallback: 'nope' });
        process.stdout.write(require('child_process').execFileSync(r.cmd, r.args, { env: r.env }));`);
    assert.deepStrictEqual(run, { args: ['-y', 'thing'], path: `${path.join(dir, 'node/bin')}:${bare}` });
    const { npxCommand } = require('../bridge/npx');
    const mine = { PATH: '/x' };
    assert.deepStrictEqual(npxCommand(['-y', 'thing'], { env: mine, fallback: '/x/npx' }), { cmd: '/x/npx', args: ['-y', 'thing'], env: mine });
    ok('npx is the shipped one from a bundle, with its node on the child’s PATH only; from a checkout nothing changed');

    // ── the quota status line ──
    // `~` as a dotfiles repository: git, asked from inside the bundle, would answer for it.
    execFileSync('git', ['init', '-q', home], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
    const inHome = path.join(home, '.local/share/tgxcode/app');
    fs.mkdirSync(path.dirname(inHome), { recursive: true });
    fs.renameSync(app, inHome);
    fs.symlinkSync(inHome, app);
    const installer = sh(path.join(inHome, 'current/node/bin/node'), [path.join(inHome, 'current/scripts/install-quota-statusline.js')]);
    assert.strictEqual(installer.status, 0, installer.stderr);
    const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude/settings.json'), 'utf8'));
    assert.strictEqual(settings.statusLine.command, `python3 "${path.join(inHome, 'current/scripts/quota-statusline.py')}"`);
    ok('the quota status line is installed through `current`, not the version folder');
    fs.unlinkSync(app);
    fs.renameSync(inHome, app);

    // What the page tells the user to type for it: web/bundle.js.
    globalThis.localStorage = { getItem: () => null, setItem() {} };
    const { state } = await import('../web/state.js');
    const { noteHome } = await import('../web/format.js');
    const { repoScript } = await import('../web/bundle.js');
    assert.strictEqual(repoScript('x.js'), 'node scripts/x.js');
    noteHome('/home/u/.tgxcode/settings.json');
    Object.assign(state, { bundled: true, stableRoot: '/home/u/.local/share/tgxcode/app/current' });
    assert.strictEqual(repoScript('x.js'), '~/.local/share/tgxcode/app/current/node/bin/node ~/.local/share/tgxcode/app/current/scripts/x.js');
    state.stableRoot = '/home/u/my data/tgxcode/app/current';
    assert.strictEqual(repoScript('x.js'), "'/home/u/my data/tgxcode/app/current/node/bin/node' '/home/u/my data/tgxcode/app/current/scripts/x.js'");
    ok('and the page shows the command with the shipped node, by a path that will still be there');
    const { noteBundle } = await import('../web/bundle.js');
    Object.assign(state, { bundled: false, bundleVersion: '' });
    assert.strictEqual(noteBundle({ bundled: true, bundleVersion: '1.0.5', bundleNext: '1.0.6', root: '/a/1.0.5' }), false, 'the first answer is this page’s own');
    assert.strictEqual(state.bundleNext, '1.0.6');
    assert.strictEqual(noteBundle({ bundled: true, bundleVersion: '1.0.5', bundleNext: null }), false);
    assert.strictEqual(noteBundle({ bundled: true, bundleVersion: '1.0.6', bundleNext: null, root: '/a/1.0.6' }), true);
    assert.deepStrictEqual([state.bundleVersion, state.bundleNext, state.root], ['1.0.6', '', '/a/1.0.6']);
    Object.assign(state, { bundled: false, bundleVersion: '' });
    assert.strictEqual(noteBundle({ bundled: false, bundleVersion: null, root: '/co' }), false);
    assert.strictEqual(noteBundle({ bundled: false, root: '/co' }), false, 'a checkout’s web/ is live, whatever restarts');
    ok('and knows when it is a page from the version before');

    // ── the bridge, from the bundle ──
    const port = await freePort();
    bridge = spawn(path.join(bare, 'bash'), [path.join(current, 'bridge/launch.sh')], {
        cwd: '/', stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...env, TGXCODE_PORT: String(port), TGXCODE_NO_HOST: '1' },
    });
    let said = '';
    bridge.stdout.on('data', c => { said += c; });
    bridge.stderr.on('data', c => { said += c; });
    let health = null;
    for (let i = 0; i < 100 && !health; i++) {
        health = await request(port, '/api/health').then(r => r.body, () => null);
        if (!health) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(health, `the bridge did not come up:\n${said}`);
    assert.strictEqual(health.bundled, true);
    assert.strictEqual(health.bundleVersion, VERSION);
    assert.strictEqual(health.version, VERSION);
    assert.strictEqual(health.root, dir);
    assert.strictEqual(health.stableRoot, current);
    assert.strictEqual(health.worktree, false);
    assert.strictEqual(health.bundleNext, null);
    ok('/api/health says it is bundled, which version, and the path that outlives it');

    const token = fs.readFileSync(at('data', 'tgxcode', 'token'), 'utf8').trim();
    const shell = await request(port, '/api/shell-build', { token });
    assert.deepStrictEqual(shell, { status: 200, body: { bundled: true, version: VERSION, commit: manifest.commit,
        shellHash: null, canRelease: false, release: null } });
    const release = await request(port, '/api/shell-build/release', { method: 'POST', body: {}, token });
    assert.strictEqual(release.status, 409);
    assert.strictEqual(release.body.bundled, true);
    ok('there is no shell to compare or build');

    const pull = await request(port, '/api/restart', { method: 'POST', body: { pull: true }, token });
    assert.strictEqual(pull.status, 409);
    assert.deepStrictEqual(pull.body.problems.map(p => p.kind), ['bundled']);
    assert.strictEqual((await request(port, '/api/health')).body.pid, health.pid);
    ok('a restart that asks for a pull is refused, and nothing is restarted');

    // A newer version is put in place under it, as an update does. This one restarts
    // onto that, because the script it runs is `current`'s.
    const NEXT = '1.0.778';
    fs.cpSync(dir, path.join(app, NEXT), { recursive: true, verbatimSymlinks: true });
    fs.writeFileSync(path.join(app, NEXT, 'bundle.json'), JSON.stringify({ version: NEXT, commit: 'abc1234', node: 'v99.1.0' }));
    fs.unlinkSync(current);
    fs.symlinkSync(NEXT, current);
    const waiting = (await request(port, '/api/health')).body;
    assert.deepStrictEqual([waiting.bundleVersion, waiting.bundleNext], [VERSION, NEXT]);
    ok('and once a newer one is in place, that a restart would bring it');
    const restart = await request(port, '/api/restart', { method: 'POST', body: {}, token });
    assert.strictEqual(restart.status, 200, JSON.stringify(restart.body));
    assert.strictEqual(restart.body.pulled.skipped, true);
    let next = null;
    for (let i = 0; i < 150; i++) {
        next = await request(port, '/api/health').then(r => r.body, () => null);
        if (next && next.pid !== health.pid) break;
        await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(next && next.pid !== health.pid, `it did not restart: ${read(at('cache/tgxcode', `restart-${port}.out`))}`);
    bridge = { pid: next.pid, exitCode: null };
    assert.deepStrictEqual([next.bundleVersion, next.bundleNext], [NEXT, null]);
    assert.strictEqual(next.root, path.join(app, NEXT));
    // The script writes its last line just after the bridge answers.
    let journal = '';
    for (let i = 0; i < 30 && !/ restarted /.test(journal); i++) {
        journal = read(at('cache/tgxcode', `restart-${port}.log`));
        await new Promise(r => setTimeout(r, 100));
    }
    assert.match(journal, new RegExp(` restarted pid=${next.pid} rev=${NEXT.replace(/\./g, '\\.')}$`, 'm'));
    ok('a plain restart needs no git, and comes back as whatever `current` names now');

    console.log(`\n${pass} groups passed`);
})().then(() => cleanup(0), (err) => { console.error(err); cleanup(1); });

function gitExec(rel) {
    return execFileSync('git', ['-C', path.join(__dirname, '..'), 'ls-files', '-s', '--', rel], { encoding: 'utf8' }).startsWith('100755');
}

function read(f) {
    try { return fs.readFileSync(f, 'utf8'); } catch { return ''; }
}

function cleanup(code) {
    if (bridge && bridge.exitCode === null) { try { process.kill(bridge.pid, 'SIGKILL'); } catch { /* gone */ } }
    fs.rmSync(TMP, { recursive: true, force: true });
    process.exit(code);
}
