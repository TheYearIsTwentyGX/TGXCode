#!/usr/bin/env node
'use strict';

// Package the bridge to run with no checkout: docs/plans/28-all-in-one-installer.md, D2.
//
//   node scripts/bundle.js                    # dist/bundle/bridge-bundle.tar.gz + .json
//   node scripts/bundle.js --out <dir>        # somewhere else
//   node scripts/bundle.js --node v26.15.1    # a particular Node (default: newest Active LTS)
//   node scripts/bundle.js --no-node          # no Node, for a quick look at the file list
//   node scripts/bundle.js --version 1.0.9    # override the version buildInfo() works out
//
// The tarball has no top folder: it is extracted into `app/<version>/`, so
// `bridge/`, `web/` and the rest sit at its top, beside `bundle.json` ({version,
// commit, node}), which is how the bridge will know it is bundled. Beside the
// tarball, `bridge-bundle.json` holds {version, commit, node, sha256, size}, for the
// shell to check before it extracts.
//
// **Tracked files only, modes from the index.** The file list is `git ls-files`, so
// nothing lying around a checkout is shipped, and each file's mode is the one git
// records (100755 or 100644), not the filesystem's. A Windows checkout has no exec
// bits, and `secret-hook`, `sudo-askpass` and `launch.sh` are run as executables, so
// a mode read from disk there would ship them broken and nothing would say so.
//
// **The tar is written here, not by `tar`.** No dependencies (CLAUDE.md), and the
// system's tar is GNU on one host and bsdtar on the other, with different flags for
// owner, mode and mtime. Writing ustar directly gives one byte-identical result
// per commit on both: sorted entries, uid/gid 0, and every mtime the commit's time.
//
// **Node.** The linux-x64 `.tar.gz` from nodejs.org, checked against the release's
// `SHASUMS256.txt` and cached under `~/.cache/tgxcode/node/`. Only `bin/node` and
// `LICENSE` are kept, as `node/bin/node` and `node/LICENSE`: no npm, no npx (D3).
// SHASUMS256.txt is fetched over HTTPS and its OpenPGP signature is not checked
// yet; S1 adds that.
//
// **The require check.** Before writing anything, every relative `require` and
// every `path.join(__dirname, …)` literal under `bridge/` is resolved and must
// land on a file in the bundle. A miss fails the build, naming the file. This is
// what found `app/preview-cdp.js`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const https = require('https');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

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

function args(argv) {
    const out = { out: path.join(ROOT, 'dist', 'bundle'), node: 'lts', version: null };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--out') out.out = path.resolve(argv[++i]);
        else if (a === '--node') out.node = argv[++i];
        else if (a === '--no-node') out.node = null;
        else if (a === '--version') out.version = argv[++i];
        else if (a === '-h' || a === '--help') { out.help = true; }
        else throw new Error(`unknown argument: ${a}`);
    }
    return out;
}

const git = (a) => execFileSync('git', ['-C', ROOT, ...a], { encoding: 'utf8', maxBuffer: 64 << 20 });

/** [{rel, mode}] for every tracked file under SHIP, mode from the index. */
function trackedFiles() {
    const out = [];
    for (const line of git(['ls-files', '-s', '-z', '--', ...SHIP]).split('\0')) {
        if (!line) continue;
        const m = /^(\d{6}) [0-9a-f]+ \d+\t(.+)$/.exec(line);
        if (!m) throw new Error(`cannot read ls-files line: ${line}`);
        if (m[1] === '120000') throw new Error(`${m[2]} is a symlink; the bundle does not carry those`);
        if (m[1] === '160000') continue;
        out.push({ rel: m[2], mode: m[1] === '100755' ? 0o755 : 0o644 });
    }
    return out;
}

// ── the require check ─────────────────────────────────────────────────────

/** Files under bridge/ refer to outside themselves; each must be shipped. */
function checkReferences(shipped) {
    const have = new Set(shipped);
    const missing = [];
    const resolveIn = (rel) => {
        for (const c of [rel, `${rel}.js`, `${rel}.json`, `${rel}/index.js`]) if (have.has(c)) return c;
        return null;
    };
    for (const rel of shipped) {
        if (!rel.startsWith('bridge/') || !rel.endsWith('.js')) continue;
        const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        const dir = path.posix.dirname(rel);
        const refs = [];
        for (const m of src.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) refs.push(path.posix.join(dir, m[1]));
        // path.join(__dirname, 'a', '..', 'b.js') with only string literals after it.
        for (const m of src.matchAll(/path\.(?:join|resolve)\(\s*__dirname((?:\s*,\s*['"][^'"]*['"])+)\s*\)/g)) {
            const parts = [...m[1].matchAll(/['"]([^'"]*)['"]/g)].map(x => x[1]);
            refs.push(path.posix.join(dir, ...parts));
        }
        for (const ref of refs) {
            if (ref === '.' || ref === 'bridge' || ref === 'web') continue;    // a directory: ROOT, WEB_DIR
            if (!resolveIn(ref)) missing.push(`${rel} → ${ref}`);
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

/** entries: [{name, data: Buffer, mode}] → a tar Buffer, directories implied. */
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
        out.push(header({ name: e.name, size: e.data.length, mode: e.mode, mtime }));
        out.push(e.data);
        const pad = (512 - (e.data.length % 512)) % 512;
        if (pad) out.push(Buffer.alloc(pad));
    }
    out.push(Buffer.alloc(1024));
    return Buffer.concat(out);
}

/** Read a tar Buffer: [{name, type, mode, data}]. Understands GNU long names and pax `path`. */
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
        off += 512 + Math.ceil(size / 512) * 512;
        if (type === 'L') { longName = data.toString('utf8').replace(/\0.*$/s, ''); continue; }
        if (type === 'x') {
            const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'));
            paxPath = m ? m[1] : null;
            continue;
        }
        if (type === 'g') continue;
        out.push({ name: longName || paxPath || name, type, mode, data });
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

/** { version, bin: Buffer, license: Buffer, sha256 } for linux-x64, verified. */
async function fetchNode(want) {
    const version = want === 'lts' ? await latestLts() : (want.startsWith('v') ? want : `v${want}`);
    if (!/^v\d+\.\d+\.\d+$/.test(version)) throw new Error(`not a Node version: ${version}`);
    const file = `node-${version}-linux-x64.tar.gz`;
    const sums = (await get(`${NODE_DIST}/${version}/SHASUMS256.txt`)).toString('utf8');
    const line = sums.split('\n').find(l => l.trim().endsWith(`  ${file}`));
    if (!line) throw new Error(`SHASUMS256.txt for ${version} has no ${file}`);
    const expected = line.split(/\s+/)[0];

    fs.mkdirSync(NODE_CACHE, { recursive: true });
    const cached = path.join(NODE_CACHE, file);
    let tgz = fs.existsSync(cached) ? fs.readFileSync(cached) : null;
    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
    if (!tgz || sha(tgz) !== expected) {
        console.error(`Downloading ${file}…`);
        tgz = await get(`${NODE_DIST}/${version}/${file}`);
        if (sha(tgz) !== expected) throw new Error(`${file}: sha256 ${sha(tgz)} does not match SHASUMS256.txt (${expected})`);
        fs.writeFileSync(cached, tgz);
    }
    const top = `node-${version}-linux-x64/`;
    const entries = untar(zlib.gunzipSync(tgz));
    const pick = (n) => {
        const e = entries.find(x => x.name === top + n);
        if (!e) throw new Error(`${file} has no ${n}`);
        return e.data;
    };
    return { version, bin: pick('bin/node'), license: pick('LICENSE'), sha256: expected };
}

// ── main ──────────────────────────────────────────────────────────────────

async function main() {
    const opt = args(process.argv.slice(2));
    if (opt.help) {
        console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(5, 10).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
        return;
    }

    const files = trackedFiles();
    const missing = checkReferences(files.map(f => f.rel));
    if (missing.length) {
        console.error('These files are read at runtime but are not in the bundle:');
        for (const m of missing) console.error(`  ${m}`);
        process.exit(1);
    }

    const { buildInfo } = require(path.join(ROOT, 'bridge', 'shell-build.js'));
    const info = buildInfo(ROOT);
    const version = opt.version || info.version;
    const commit = info.commit;
    let mtime;
    try { mtime = Number(git(['log', '-1', '--format=%ct']).trim()); } catch { mtime = Math.floor(Date.now() / 1000); }

    const node = opt.node ? await fetchNode(opt.node) : null;
    const meta = { version, commit, node: node ? node.version : null };

    const entries = files.map(f => ({ name: f.rel, mode: f.mode, data: fs.readFileSync(path.join(ROOT, f.rel)) }));
    if (node) {
        entries.push({ name: 'node/bin/node', mode: 0o755, data: node.bin });
        entries.push({ name: 'node/LICENSE', mode: 0o644, data: node.license });
    }
    entries.push({ name: 'bundle.json', mode: 0o644, data: Buffer.from(JSON.stringify(meta, null, 2) + '\n') });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    const gz = zlib.gzipSync(tar(entries, mtime), { level: 9 });
    const sha256 = crypto.createHash('sha256').update(gz).digest('hex');
    fs.mkdirSync(opt.out, { recursive: true });
    const tgzPath = path.join(opt.out, 'bridge-bundle.tar.gz');
    fs.writeFileSync(tgzPath, gz);
    const manifest = { ...meta, sha256, size: gz.length };
    fs.writeFileSync(path.join(opt.out, 'bridge-bundle.json'), JSON.stringify(manifest, null, 2) + '\n');

    const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
    console.log(`${tgzPath}`);
    console.log(`  version ${version}${commit ? ` (${commit})` : ''}, node ${meta.node || 'none'}`);
    console.log(`  ${entries.length} files, ${mb(gz.length)} gzipped, sha256 ${sha256}`);
}

if (require.main === module) {
    main().catch((err) => { console.error(`bundle: ${err.message}`); process.exit(1); });
}

module.exports = { trackedFiles, checkReferences, tar, untar, header, SHIP };
