#!/usr/bin/env node
'use strict';

// Package the bridge to run with no checkout: docs/plans/28-all-in-one-installer.md, D2.
//
//   node scripts/bundle.js                    # dist/bundle/bridge-bundle.tar.br + .json
//   node scripts/bundle.js --out <dir>        # somewhere else
//   node scripts/bundle.js --ref HEAD         # the committed files, not the working tree
//   node scripts/bundle.js --node v26.15.1    # a particular Node (default: newest Active LTS)
//   node scripts/bundle.js --no-node          # no Node, for a quick look at the file list
//   node scripts/bundle.js --version 1.0.9    # override the version buildInfo() works out
//   node scripts/bundle.js --quality 11       # smallest file, about five minutes (default 6)
//
// The tarball has no top folder: it is extracted into `app/<version>/`, so
// `bridge/`, `web/` and the rest sit at its top, beside `bundle.json` ({version,
// commit, node}), which is how the bridge knows it is bundled (bridge/config.js).
// Beside the tarball, `bridge-bundle.json` holds {version, commit, node, nodeSha256,
// nodeSignedBy, file, sha256, size, unpackedSize}, for the shell to check before it
// extracts (app/bridge-deploy.js).
//
// **Brotli, because Node reads it.** The shell decompresses with Electron's own
// zlib and pipes plain tar into `tar -x`, so neither side needs a tool it may not
// have, and it is a quarter smaller than gzip. Quality 6 with a 16 MB window takes
// three seconds and comes within a tenth of quality 11, which takes minutes; the
// published release is the one worth the wait.
//
// **Tracked files only, modes from git.** The file list is `git ls-files` (or
// `git archive` with --ref), so nothing lying around a checkout is shipped, and each
// file's mode is the one git records (100755 or 100644), not the filesystem's. A
// Windows checkout has no exec bits, and `secret-hook`, `sudo-askpass` and
// `launch.sh` are run as executables, so a mode read from disk there would ship
// them broken and nothing would say so.
//
// **--ref, because the version names a commit.** `1.0.519` means the 519th commit on
// main, and the shell deploys a version once and never again. buildInfo() calls a
// tree clean when `app/` and package.json are, so a half-finished edit under `web/`
// could otherwise ship as 1.0.519 and stay there. forShell() passes HEAD.
//
// **The tar is written here, not by `tar`.** No dependencies (CLAUDE.md), and the
// system's tar is GNU on one host and bsdtar on the other, with different flags for
// owner, mode and mtime. Writing ustar directly gives one byte-identical result
// per commit on both: sorted entries, uid/gid 0, and every mtime the commit's time.
//
// **Node.** The linux-x64 `.tar.gz` from nodejs.org, checked against the release's
// `SHASUMS256.txt`, whose detached OpenPGP signature is checked with `gpgv` against
// the releaser keys pinned in scripts/node-release-keys.asc. Cached under
// `~/.cache/tgxcode/node/`. What ships is `bin/node`, `LICENSE`, and npm without its
// docs: the preview browser runs Playwright MCP through `npx`, and skill search runs
// `npx skills`, and a machine set up by the installer has no other Node.
//
// **`bin/tgx` ships as two files.** It is `#!/usr/bin/env node`, which such a
// machine cannot run, so the bundle's `bin/tgx` is a wrapper that finds the shipped
// node beside itself and runs the original as `bin/tgx.js`. It resolves its own
// symlinks, so `ln -s …/app/current/bin/tgx ~/.local/bin/tgx` works and follows updates.
//
// **The require check.** Before writing anything, every relative `require` and
// every `path.join(__dirname, …)` or `path.join(cfg.ROOT, …)` literal in the shipped
// JavaScript is resolved and must land on a file in the bundle. A miss fails the
// build, naming the file. This is what found `app/preview-cdp.js`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const https = require('https');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const { builtinModules } = require('module');

const ROOT = path.resolve(__dirname, '..');

// What ships, as `git ls-files` pathspecs. D2's list, plus app/preview-cdp.js,
// which bridge/preview-mcp.js requires.
const SHIP = [
    'bridge', 'web', 'bin/tgx', 'package.json',
    'scripts/restart-bridge.sh', 'scripts/quota-statusline.py', 'scripts/install-quota-statusline.js',
    'app/preview-cdp.js',
];

const NODE_DIST = 'https://nodejs.org/dist';
const NODE_CACHE = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'tgxcode', 'node');

// The primary keys of the active Node.js releasers, from nodejs/node's README
// (§Release keys), taken on 2026-12-27 and the same as nodejs/release-keys listed
// that day. The keys themselves are in node-release-keys.asc. A signature counts only
// when its primary key is in both, so adding a key means editing two files. When a
// releaser is added or a key expires, refresh both from those two repositories.
const NODE_RELEASE_KEYS = [
    '5BE8A3F6C8A5C01D106C0AD820B1A390B168D356', // Antoine du Hamel
    'DD792F5973C6DE52C432CBDAC77ABFA00DDBF2B7', // Juan José Arboleda
    'F97B429D4DB00B9643F6A4C645D265CD0412B8B5', // Marco Ippolito
    '890C08DB8579162FEE0DF9DB8BEAB4DFCF555EF4', // Rafael Gonzaga
    'C82FA3AE1CBEDC6BE46B9360C43CEC45C17AB93C', // Richard Lau
    '108F52B48DB57BB0CC439B2997B01419BD92F80A', // Ruy Adorno
    '655F3B5C1FB3FA8D1A0CA6BDE4A7D232B936D2FD', // Stewart X Addison
    'A363A499291CBBC940DD62E41F10027AF002F8B0', // Ulises Gascón
];
const NODE_KEYRING = path.join(__dirname, 'node-release-keys.asc');

const TARBALL = 'bridge-bundle.tar.br';
const MANIFEST = 'bridge-bundle.json';
const DEFAULT_QUALITY = 6;

const TGX_WRAPPER = `#!/bin/sh
# tgx, from a TGXCode bundle: run bin/tgx.js on the Node that ships beside it, since
# this machine may have no other. Written by scripts/bundle.js.
here="$(dirname "$(readlink -f "$0")")"
exec "$here/../node/bin/node" "$here/tgx.js" "$@"
`;

function args(argv) {
    const out = { out: path.join(ROOT, 'dist', 'bundle'), node: 'lts', version: null, ref: null, quality: DEFAULT_QUALITY };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--out') out.out = path.resolve(argv[++i]);
        else if (a === '--ref') out.ref = argv[++i];
        else if (a === '--node') out.node = argv[++i];
        else if (a === '--no-node') out.node = null;
        else if (a === '--version') out.version = argv[++i];
        else if (a === '--quality') out.quality = Number(argv[++i]);
        else if (a === '-h' || a === '--help') { out.help = true; }
        else throw new Error(`unknown argument: ${a}`);
    }
    if (!Number.isInteger(out.quality) || out.quality < 0 || out.quality > 11) throw new Error('--quality is 0 to 11');
    return out;
}

const git = (a, opts = {}) => execFileSync('git', ['-C', ROOT, ...a], { encoding: 'utf8', maxBuffer: 256 << 20, ...opts });
const shipMode = (mode) => (mode & 0o100 ? 0o755 : 0o644);

/** [{rel, mode}] for every tracked file under SHIP, mode from the index. */
function trackedFiles() {
    const out = [];
    for (const line of git(['ls-files', '-s', '-z', '--', ...SHIP]).split('\0')) {
        if (!line) continue;
        const m = /^(\d{6}) [0-9a-f]+ \d+\t(.+)$/.exec(line);
        if (!m) throw new Error(`cannot read ls-files line: ${line}`);
        if (m[1] === '120000') throw new Error(`${m[2]} is a symlink; the bundle does not carry those`);
        if (m[1] === '160000') continue;
        out.push({ rel: m[2], mode: shipMode(parseInt(m[1], 8)) });
    }
    return out;
}

/** What ships from the repository: [{name, mode, data}], from the working tree or from `ref`. */
function repoFiles(ref) {
    if (!ref) {
        return trackedFiles().map(f => ({ name: f.rel, mode: f.mode, data: fs.readFileSync(path.join(ROOT, f.rel)) }));
    }
    return untar(git(['archive', '--format=tar', ref, '--', ...SHIP], { encoding: null }))
        .filter(e => e.type !== '5')
        .map(e => {
            if (e.type !== '0') throw new Error(`${e.name} is not a plain file; the bundle does not carry those`);
            return { name: e.name, mode: shipMode(e.mode), data: e.data };
        });
}

// ── the require check ─────────────────────────────────────────────────────

/**
 * Every file the shipped JavaScript names has to be shipped too, and every bare
 * `require` has to be a Node built-in. `files` is [{name, data}]; returns the misses.
 * `web/` is left out: it runs in a browser and is served whole.
 */
function checkReferences(files) {
    const have = new Set(files.map(f => f.name));
    const dirs = new Set();
    for (const n of have) for (let d = path.posix.dirname(n); d !== '.'; d = path.posix.dirname(d)) dirs.add(d);
    const missing = [];
    const shipped = (rel) => [rel, `${rel}.js`, `${rel}.json`, `${rel}/index.js`].some(c => have.has(c));
    const builtin = new Set([...builtinModules, 'electron']);
    for (const f of files) {
        if (f.name.startsWith('web/') || !f.name.endsWith('.js')) continue;
        const src = f.data.toString('utf8');
        const dir = path.posix.dirname(f.name);
        const literals = (list) => [...list.matchAll(/['"]([^'"]*)['"]/g)].map(x => x[1]);
        const refs = [];
        for (const m of src.matchAll(/(?<![.\w])require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
            if (/^\.{1,2}\//.test(m[1])) refs.push(path.posix.join(dir, m[1]));
            else if (!builtin.has(m[1].replace(/^node:/, ''))) missing.push(`${f.name} → ${m[1]} (not a Node built-in)`);
        }
        // path.join(__dirname, 'a', '..', 'b.js') with only string literals after it.
        for (const m of src.matchAll(/path\.(?:join|resolve)\(\s*(__dirname|cfg\.ROOT)((?:\s*,\s*['"][^'"]*['"])+)\s*\)/g)) {
            refs.push(path.posix.join(m[1] === '__dirname' ? dir : '.', ...literals(m[2])));
        }
        for (const ref of refs) {
            if (ref === '.' || dirs.has(ref)) continue;    // a directory: ROOT, WEB_DIR
            if (!shipped(ref)) missing.push(`${f.name} → ${ref}`);
        }
    }
    return missing;
}

// ── tar ───────────────────────────────────────────────────────────────────

function octal(n, len) { return n.toString(8).padStart(len - 1, '0') + '\0'; }

/** One ustar header block. Names over 100 bytes go in `prefix`. */
function header({ name, size, mode, mtime, type = '0', linkname = '' }) {
    const b = Buffer.alloc(512);
    let prefix = '';
    if (Buffer.byteLength(name) > 100) {
        const cut = name.lastIndexOf('/', 155);
        if (cut <= 0 || Buffer.byteLength(name.slice(cut + 1)) > 100) throw new Error(`path too long for ustar: ${name}`);
        prefix = name.slice(0, cut);
        name = name.slice(cut + 1);
    }
    b.write(name, 0, 100);
    b.write(octal(mode, 8), 100);
    b.write(octal(0, 8), 108);                  // uid
    b.write(octal(0, 8), 116);                  // gid
    b.write(octal(size, 12), 124);
    b.write(octal(mtime, 12), 136);
    b.write('        ', 148);                   // checksum, as spaces while summing
    b.write(type, 156);
    b.write(linkname, 157, 100);
    b.write('ustar\0', 257);
    b.write('00', 263);
    b.write(prefix, 345, 155);
    let sum = 0;
    for (const x of b) sum += x;
    b.write(octal(sum, 7) + ' ', 148);
    return b;
}

/** entries: [{name, data: Buffer, mode} | {name, link}] → a tar Buffer, directories implied. */
function tar(entries, mtime) {
    const out = [];
    const dirs = new Set();
    for (const e of entries) {
        const parts = e.name.split('/');
        for (let i = 1; i < parts.length; i++) {
            const d = parts.slice(0, i).join('/') + '/';
            if (dirs.has(d)) continue;
            dirs.add(d);
            out.push(header({ name: d, size: 0, mode: 0o755, mtime, type: '5' }));
        }
        if (e.link) {
            if (Buffer.byteLength(e.link) > 100) throw new Error(`link target too long for ustar: ${e.link}`);
            out.push(header({ name: e.name, size: 0, mode: 0o777, mtime, type: '2', linkname: e.link }));
            continue;
        }
        out.push(header({ name: e.name, size: e.data.length, mode: e.mode, mtime }));
        out.push(e.data);
        const pad = (512 - (e.data.length % 512)) % 512;
        if (pad) out.push(Buffer.alloc(pad));
    }
    out.push(Buffer.alloc(1024));
    return Buffer.concat(out);
}

/** Read a tar Buffer: [{name, type, mode, data, link}]. Understands GNU long names and pax `path`. */
function untar(buf) {
    const out = [];
    let off = 0, longName = null, paxPath = null;
    const str = (o, l) => buf.toString('utf8', o, o + l).replace(/\0.*$/s, '');
    while (off + 512 <= buf.length) {
        if (buf.subarray(off, off + 512).every(x => x === 0)) break;
        const size = parseInt(str(off + 124, 12).trim() || '0', 8);
        const mode = parseInt(str(off + 100, 8).trim() || '0', 8);
        const type = str(off + 156, 1) || '0';
        const prefix = str(off + 345, 155);
        let name = str(off, 100);
        if (prefix) name = `${prefix}/${name}`;
        const data = buf.subarray(off + 512, off + 512 + size);
        const linkAt = off + 157;
        off += 512 + Math.ceil(size / 512) * 512;
        if (type === 'L') { longName = data.toString('utf8').replace(/\0.*$/s, ''); continue; }
        if (type === 'x') {
            const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'));
            paxPath = m ? m[1] : null;
            continue;
        }
        if (type === 'g') continue;
        out.push({ name: longName || paxPath || name, type, mode, data, link: type === '2' ? str(linkAt, 100) : null });
        longName = paxPath = null;
    }
    return out;
}

// ── Node ──────────────────────────────────────────────────────────────────

function get(url) {
    return new Promise((resolve, reject) => {
        https.get(url, { headers: { 'User-Agent': 'tgxcode-bundle' } }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                return resolve(get(new URL(res.headers.location, url).toString()));
            }
            if (res.statusCode !== 200) { res.resume(); return reject(new Error(`${url}: HTTP ${res.statusCode}`)); }
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve(Buffer.concat(chunks)));
            res.on('error', reject);
        }).on('error', reject);
    });
}

/** The newest release nodejs.org marks LTS: the head of the Active LTS line. */
async function latestLts() {
    const index = JSON.parse((await get(`${NODE_DIST}/index.json`)).toString('utf8'));
    const lts = index.find(r => r.lts);
    if (!lts) throw new Error('nodejs.org lists no LTS release');
    return lts.version;
}

/** An ASCII-armoured keyring as the binary one gpgv reads. */
function dearmor(text) {
    const out = [];
    for (const m of text.matchAll(/-----BEGIN PGP PUBLIC KEY BLOCK-----\r?\n(?:[^\r\n]+\r?\n)*\r?\n([\s\S]*?)-----END PGP/g)) {
        // The last line may be `=XXXX`, a checksum of the armour itself.
        out.push(Buffer.from(m[1].replace(/^=[A-Za-z0-9+/]{4}\s*$/m, ''), 'base64'));
    }
    if (!out.length) throw new Error('no PGP key block found');
    return Buffer.concat(out);
}

/**
 * Check SHASUMS256.txt's detached signature against the pinned releaser keys.
 * Returns the primary fingerprint that signed it; throws when anything is off.
 * gpgv, which apt itself depends on, so every Debian-family host has it.
 */
function verifySums(sums, sig, { keyring = NODE_KEYRING, keys = NODE_RELEASE_KEYS } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-gpgv-'));
    try {
        const at = (n) => path.join(dir, n);
        fs.writeFileSync(at('keys.gpg'), dearmor(fs.readFileSync(keyring, 'utf8')));
        fs.writeFileSync(at('sums'), sums);
        fs.writeFileSync(at('sig'), sig);
        const r = spawnSync('gpgv', ['--homedir', dir, '--status-fd', '1', '--keyring', at('keys.gpg'), at('sig'), at('sums')],
            { encoding: 'utf8' });
        if (r.error && r.error.code === 'ENOENT') {
            throw new Error('gpgv is not installed, so the Node download cannot be checked (sudo apt install gpgv)');
        }
        if (r.error) throw r.error;
        const valid = /^\[GNUPG:\] VALIDSIG (.+)$/m.exec(r.stdout);
        const signer = valid && valid[1].trim().split(/\s+/).pop();
        if (r.status !== 0 || !signer || !/^\[GNUPG:\] GOODSIG /m.test(r.stdout)) {
            const why = (r.stderr || '').trim().split('\n').pop() || `gpgv exited ${r.status}`;
            throw new Error(`SHASUMS256.txt is not signed by a pinned Node release key (${why}). If a releaser was `
                + 'added or a key expired, refresh scripts/node-release-keys.asc and NODE_RELEASE_KEYS');
        }
        if (!keys.includes(signer)) throw new Error(`SHASUMS256.txt is signed by ${signer}, which is not in NODE_RELEASE_KEYS`);
        return signer;
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

/** What ships out of Node's own tarball, renamed under `node/`: the binary, its licence, npm and npx. */
function nodeEntries(entries, version) {
    const top = `node-${version}-linux-x64/`;
    const npm = 'lib/node_modules/npm/';
    const out = [];
    for (const e of entries) {
        if (!e.name.startsWith(top) || e.type === '5') continue;
        const rel = e.name.slice(top.length);
        const wanted = rel === 'bin/node' || rel === 'LICENSE' || rel === 'bin/npm' || rel === 'bin/npx'
            || (rel.startsWith(npm) && !/^(docs|man)\//.test(rel.slice(npm.length)));
        if (!wanted) continue;
        const name = `node/${rel}`;
        if (e.type === '2') out.push({ name, link: e.link });
        else if (e.type === '0') out.push({ name, mode: shipMode(e.mode), data: e.data });
        else throw new Error(`${e.name} is a tar entry of type ${e.type}, which the bundle does not carry`);
    }
    const have = new Map(out.map(e => [e.name, e]));
    for (const n of ['bin/node', 'LICENSE', 'bin/npx', `${npm}bin/npx-cli.js`]) {
        if (!have.has(`node/${n}`)) throw new Error(`Node ${version} has no ${n}`);
    }
    for (const e of out) {
        if (e.link && !have.has(path.posix.join(path.posix.dirname(e.name), e.link))) throw new Error(`${e.name} links to ${e.link}, which is not shipped`);
    }
    return out;
}

/** { version, sha256, signer, entries } for linux-x64: downloaded or cached, and verified either way. */
async function fetchNode(want, { log = console.error } = {}) {
    const version = want === 'lts' ? await latestLts() : (want.startsWith('v') ? want : `v${want}`);
    if (!/^v\d+\.\d+\.\d+$/.test(version)) throw new Error(`not a Node version: ${version}`);
    const file = `node-${version}-linux-x64.tar.gz`;
    const [sums, sig] = await Promise.all(['SHASUMS256.txt', 'SHASUMS256.txt.sig'].map(n => get(`${NODE_DIST}/${version}/${n}`)));
    const signer = verifySums(sums, sig);
    const line = sums.toString('utf8').split('\n').find(l => l.trim().endsWith(`  ${file}`));
    if (!line) throw new Error(`SHASUMS256.txt for ${version} has no ${file}`);
    const expected = line.split(/\s+/)[0];

    fs.mkdirSync(NODE_CACHE, { recursive: true });
    const cached = path.join(NODE_CACHE, file);
    let tgz = fs.existsSync(cached) ? fs.readFileSync(cached) : null;
    if (!tgz || sha256Of(tgz) !== expected) {
        log(`Downloading ${file}…`);
        tgz = await get(`${NODE_DIST}/${version}/${file}`);
        if (sha256Of(tgz) !== expected) throw new Error(`${file}: sha256 ${sha256Of(tgz)} does not match SHASUMS256.txt (${expected})`);
        fs.writeFileSync(`${cached}.${process.pid}.tmp`, tgz);
        fs.renameSync(`${cached}.${process.pid}.tmp`, cached);
    }
    return { version, sha256: expected, signer, entries: nodeEntries(untar(zlib.gunzipSync(tgz)), version) };
}

// ── the bundle ────────────────────────────────────────────────────────────

const sha256Of = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** The repository's half of the bundle, with bin/tgx split as the header says. */
function shippedFiles(ref) {
    const out = [];
    for (const f of repoFiles(ref)) {
        if (f.name !== 'bin/tgx') { out.push(f); continue; }
        out.push({ name: 'bin/tgx', mode: 0o755, data: Buffer.from(TGX_WRAPPER) });
        out.push({ name: 'bin/tgx.js', mode: 0o644, data: f.data });
    }
    return out;
}

/**
 * Write the tarball and its manifest into `out`. `node` is what fetchNode() returns, or
 * null. Returns { file, manifestFile, manifest, count }.
 */
function build({ out, node = null, version = null, ref = null, quality = DEFAULT_QUALITY }) {
    const files = shippedFiles(ref);
    const missing = checkReferences(files);
    if (missing.length) {
        throw new Error(`these are used at runtime but are not in the bundle:\n${missing.map(m => `  ${m}`).join('\n')}`);
    }

    const { buildInfo } = require('../bridge/shell-build');
    const info = buildInfo(ROOT);
    const mtime = Number(git(['log', '-1', '--format=%ct', ref || 'HEAD']).trim());
    const meta = { version: version || info.version, commit: ref ? git(['rev-parse', '--short', ref]).trim() : info.commit, node: node ? node.version : null };
    if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(meta.version)) throw new Error(`${meta.version} cannot name a folder`);

    const entries = [...files, ...(node ? node.entries : []),
        { name: 'bundle.json', mode: 0o644, data: Buffer.from(JSON.stringify(meta, null, 2) + '\n') }];
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    // Last, whatever it sorts as: app/bridge-deploy.js takes a tree with this in it to be
    // whole. tar cannot tell a stream cut between two files from the end of the archive.
    entries.push({ name: '.complete', mode: 0o644, data: Buffer.from(`${meta.version}\n`) });

    const C = zlib.constants;
    const plain = tar(entries, mtime);
    const packed = zlib.brotliCompressSync(plain, { params: {
        [C.BROTLI_PARAM_QUALITY]: quality, [C.BROTLI_PARAM_LGWIN]: 24, [C.BROTLI_PARAM_SIZE_HINT]: plain.length,
    } });

    fs.mkdirSync(out, { recursive: true });
    const file = path.join(out, TARBALL);
    fs.writeFileSync(file, packed);
    const manifest = { ...meta, nodeSha256: node ? node.sha256 : null, nodeSignedBy: node ? node.signer : null,
        file: TARBALL, sha256: sha256Of(packed), size: packed.length, unpackedSize: plain.length };
    const manifestFile = path.join(out, MANIFEST);
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n');
    return { file, manifestFile, manifest, count: entries.length };
}

/**
 * The bridge to pack into a build of the shell, under that build's version: `info` is
 * buildInfo()'s. From the commit when that version names one (the header, --ref). Both
 * places that package the shell come through here.
 */
async function forShell(info, { out, quality, log = console.log }) {
    const node = await fetchNode('lts', { log });
    const made = build({ out, node, version: info.version, ref: info.dirty || info.branch !== 'main' ? null : 'HEAD', quality });
    log(`bridge ${made.manifest.version} with Node ${node.version}, ${(made.manifest.size / 1e6).toFixed(1)} MB`);
    return made.manifest;
}

async function main() {
    const opt = args(process.argv.slice(2));
    if (opt.help) {
        const lines = fs.readFileSync(__filename, 'utf8').split('\n');
        const from = lines.findIndex(l => l.startsWith('//   node scripts/bundle.js'));
        const to = lines.findIndex((l, i) => i > from && l === '//');
        console.log(lines.slice(from, to).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
        return;
    }
    const node = opt.node ? await fetchNode(opt.node) : null;
    const { file, manifest: m, count } = build({ ...opt, node });
    const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
    console.log(file);
    console.log(`  version ${m.version}${m.commit ? ` (${m.commit})` : ''}, node ${m.node || 'none'}`);
    if (node) console.log(`  node sha256 ${m.nodeSha256}, signed by ${m.nodeSignedBy}`);
    console.log(`  ${count} files, ${mb(m.unpackedSize)} unpacked, ${mb(m.size)} packed, sha256 ${m.sha256}`);
}

if (require.main === module) {
    main().catch((err) => { console.error(`bundle: ${err.message}`); process.exit(1); });
}

module.exports = {
    SHIP, TARBALL, MANIFEST, NODE_RELEASE_KEYS, trackedFiles, shippedFiles, checkReferences,
    tar, untar, header, dearmor, verifySums, nodeEntries, fetchNode, build, forShell,
};
