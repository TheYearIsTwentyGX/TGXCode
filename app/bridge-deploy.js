'use strict';

// Putting the bridge that ships in this app where it runs from, and handing the port to
// it. docs/plans/28-all-in-one-installer.md, D2.
//
//     ~/.local/share/tgxcode/app/
//       1.0.512/              one folder per version, never changed after it is written
//       1.0.519/
//       current -> 1.0.519
//
// The build carries `bridge-bundle.tar.br` and `bridge-bundle.json` (scripts/bundle.js)
// among its resources. This checks the first against the second, decompresses it here,
// where Node can read brotli, and streams plain tar into `tar -x` on the bridge's side:
// through `wsl.exe` on Windows, directly on Linux. Copying the files over
// `\\wsl.localhost` instead would lose the exec bits and could not make the link.
//
// It lands in `.incoming/<random>` first and is renamed into place, so a folder with a
// version's name is always whole. The tarball's last entry is `.complete`, holding the
// version, and nothing is renamed without it: a stream cut off between two files looks
// to tar like the end of the archive. Then `current` moves with a rename(2) of a new
// link, so there is no moment without one. A bridge already running is not affected:
// Node resolved its folder when it started.
//
// On Linux too, and not run from the AppImage's own mount, which goes away with the
// window while the session host and every live `claude` still need these files.
//
// **`wsl.exe --exec`, always, for anything with a `$` in it.** Without it (`--` changes
// nothing) wsl.exe joins the arguments into one string and gives it to the distro's
// shell, which expands `$t` before `sh -c` ever sees it. With it, arguments arrive as they
// were given. Its own errors are UTF-16LE on *stdout*, which `decode` reads.
//
// No Electron here. test/bridge-deploy.test.js runs all of it against a stand-in for
// wsl.exe (TGXCODE_WSL_BIN) with a HOME of its own.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const childProcess = require('child_process');

const MANIFEST = 'bridge-bundle.json';

// A cold WSL takes its time over the first command; a deploy writes 170 MB.
const PROBE_MS = 90_000;
const DEPLOY_MS = 10 * 60_000;
// restart-bridge.sh waits 30 s for the new bridge, after up to 5 for the old one.
const RESTART_MS = 90_000;

// Where versions live, worked out where they live: in a login shell, because that is
// what starts the bridge, and an XDG_DATA_HOME set in ~/.profile decides where the
// bridge itself looks. Each answer is on a marked line, since a profile may print.
const PROBE = `
d="\${XDG_DATA_HOME:-$HOME/.local/share}/tgxcode/app"
if [ -d "$d" ]; then d="$(cd "$d" && pwd -P)"
elif [ -d "\${d%/*}" ]; then d="$(cd "\${d%/*}" && pwd -P)/app"; fi
printf 'TGX dir %s\\n' "$d"
printf 'TGX arch %s\\n' "$(uname -m)"
printf 'TGX current %s\\n' "$(readlink "$d/current" 2>/dev/null)"
if [ -n "$1" ] && [ "$(cat "$d/$1/.complete" 2>/dev/null)" = "$1" ]; then printf 'TGX have yes\\n'; fi
if [ -f "$d/current/bridge/launch.sh" ]; then printf 'TGX runnable yes\\n'; fi
`;

// Move `current`. $1 is the app folder, $2 the version. Shared by both scripts below.
const POINT = `
ln -sfn "$2" "$1/.current.new"
mv -T "$1/.current.new" "$1/current"
printf 'TGX deployed %s\\n' "$2"
`;

const SWITCH = `set -eu${POINT}`;

// The tar arrives on stdin. A folder of that name without a matching .complete was not
// written by this (or was damaged since), so it makes way.
const EXTRACT = `set -eu
mkdir -p "$1/.incoming"
find "$1/.incoming" -mindepth 1 -maxdepth 1 -mmin +60 -exec rm -rf {} + 2>/dev/null || :
t="$(mktemp -d "$1/.incoming/XXXXXX")"
trap 'rm -rf "$t"' EXIT
trap 'exit 1' HUP INT TERM
mkdir "$t/new"
tar -xf - -C "$t/new"
if [ "$(cat "$t/new/.complete" 2>/dev/null)" != "$2" ]; then echo 'the bridge arrived incomplete' >&2; exit 1; fi
if [ -e "$t/new/node/bin/node" ]; then "$t/new/node/bin/node" --version >/dev/null; fi
sync -f "$t/new" 2>/dev/null || :
if [ "$(cat "$1/$2/.complete" 2>/dev/null)" != "$2" ]; then
    if [ -e "$1/$2" ]; then mv -T "$1/$2" "$t/old"; fi
    mv -T "$t/new" "$1/$2"
fi
${POINT}`;

// Is $1 a checkout this app could run from? Prints where it is, links resolved because the
// bridge reports itself that way, or exits with a code CHECK_ERRORS explains. launch.sh
// --check is what install.ps1 asks too.
const CHECK = `
case "$1" in "~") d="$HOME" ;; "~/"*) d="$HOME/\${1#"~/"}" ;; /*) d="$1" ;; *) exit 20 ;; esac
d="$(cd "$d" 2>/dev/null && pwd -P)" || exit 21
[ -f "$d/bridge/launch.sh" ] && [ -f "$d/bridge/server.js" ] || exit 22
[ ! -e "$d/bundle.json" ] || exit 23
case "$d/" in */.claude/worktrees/*) exit 24 ;; esac
bash "$d/bridge/launch.sh" --check >/dev/null || exit 25
printf 'TGX dir %s\\n' "$d"
`;
const CHECK_ERRORS = {
    20: 'Give the whole path, starting with / or ~/',
    21: 'There is no such folder',
    22: 'That folder is not a TGXCode checkout: it has no bridge/launch.sh',
    23: 'That is a copy of the bridge that came with the app, not a git checkout',
    24: 'That is a worktree, which is deleted when its branch lands. Use the main checkout',
    25: 'The bridge cannot start there',
};

// Replace whatever is on the port with the bridge in $1. The script owns the rules: turns
// in the session host carry on under the new bridge, and it refuses while one is running
// outside it. --yes, because starting from a checkout loads what is on disk anyway.
const RESTART = `
case "$1" in "~") d="$HOME" ;; "~/"*) d="$HOME/\${1#"~/"}" ;; *) d="$1" ;; esac
export TGXCODE_PORT="$2" CLAUDE_SESSIONS_PORT="$2"
exec bash "$d/scripts/restart-bridge.sh" --yes </dev/null
`;

/** wsl.exe's own messages are UTF-16LE; everything that came from Linux is UTF-8. */
function decode(buf) {
    const nuls = buf.subarray(0, 200).filter(b => b === 0).length;
    const text = nuls > Math.min(buf.length, 200) / 4 ? buf.toString('utf16le') : buf.toString('utf8');
    return text.replace(/\r\n/g, '\n').trim();
}

/** `TGX <key> <value>` lines as an object. */
function marked(text) {
    const out = {};
    for (const line of text.split('\n')) {
        const m = /^TGX (\S+) ?(.*)$/.exec(line);
        if (m) out[m[1]] = m[2];
    }
    return out;
}

/**
 * The bundle in `dir`, as { version, sha256, …, path }, or null when this build has none.
 * Everything that reaches a command line or a path is checked here.
 */
function readManifest(dir) {
    if (!dir) return null;
    let m;
    try { m = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8')); } catch { return null; }
    if (!m || typeof m !== 'object') return null;
    if (!/^\d+\.\d+\.\d+[0-9A-Za-z.-]*$/.test(m.version) || !/^[0-9a-f]{64}$/.test(m.sha256)) return null;
    if (typeof m.file !== 'string' || path.basename(m.file) !== m.file || /[\\/]/.test(m.file)) return null;
    const file = path.join(dir, m.file);
    return fs.existsSync(file) ? { ...m, path: file } : null;
}

function sha256File(file) {
    return new Promise((resolve, reject) => {
        const h = crypto.createHash('sha256');
        fs.createReadStream(file).on('data', c => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex')));
    });
}

class BridgeDeployer {
    /**
     * `bundleDir` holds the manifest and tarball; it may hold neither. `viaWsl` is whether
     * the bridge's side is across wsl.exe, and `distro` which one, '' for the default.
     */
    constructor({ bundleDir = null, viaWsl = false, distro = '', env = process.env, spawn = childProcess.spawn } = {}) {
        this.manifest = readManifest(bundleDir);
        this.viaWsl = viaWsl;
        this.distro = distro;
        this.env = env;
        this.spawn = spawn;
    }

    /** `argv` on the bridge's side: { cmd, args }. */
    relay(argv) {
        if (!this.viaWsl) return { cmd: argv[0], args: argv.slice(1) };
        return { cmd: this.env.TGXCODE_WSL_BIN || 'wsl.exe',
            args: [...(this.distro ? ['-d', this.distro] : []), '--exec', ...argv] };
    }

    /**
     * Run `argv` there: { code, out, err }. `feed(stdin)` writes its input, and a failure of
     * that ends the command and is what gets reported, not the complaint it causes.
     */
    async run(argv, { timeout, feed = null } = {}) {
        const { cmd, args } = this.relay(argv);
        const child = this.spawn(cmd, args, { stdio: [feed ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true, env: this.env });
        const out = [], err = [];
        child.stdout.on('data', c => out.push(c));
        child.stderr.on('data', c => err.push(c));
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeout);
        const ended = new Promise((resolve, reject) => {
            child.on('error', e => reject(e.code === 'ENOENT'
                ? new Error(this.viaWsl ? 'WSL is not installed: wsl.exe was not found' : `${cmd} was not found`) : e));
            child.on('close', code => resolve(code));
        });
        let fedError = null;
        const fed = feed ? feed(child.stdin).catch((e) => {
            // EPIPE is the far end having gone first; its own words say why.
            if (e.code !== 'EPIPE' && e.code !== 'ERR_STREAM_PREMATURE_CLOSE') { fedError = e; child.kill(); }
        }) : null;
        try {
            const code = await ended;
            await fed;
            if (fedError) throw fedError;
            if (timedOut) throw new Error(`${this.viaWsl ? 'WSL' : cmd} did not answer within ${Math.round(timeout / 1000)} seconds`);
            return { code, out: decode(Buffer.concat(out)), err: decode(Buffer.concat(err)) };
        } finally {
            clearTimeout(timer);
        }
    }

    /** What is there now: { appDir, arch, current, have, runnable }; `have` is our version, whole. */
    async probe() {
        const r = await this.run(['bash', '-lc', PROBE, 'tgx-probe', this.manifest ? this.manifest.version : ''], { timeout: PROBE_MS });
        const m = marked(r.out);
        if (!m.dir || !m.dir.startsWith('/')) throw new Error(failure('could not ask WSL where its files are', r, this.viaWsl));
        return { appDir: m.dir, arch: m.arch, current: m.current || null, have: m.have === 'yes', runnable: m.runnable === 'yes' };
    }

    /**
     * Make `current` the version this build carries. A build that carries none uses whatever
     * an earlier one left. Returns { appDir, version, previous, changed }.
     */
    async deploy({ onProgress = () => {} } = {}) {
        const m = this.manifest;
        const at = await this.probe();
        if (!m) {
            if (at.runnable) return { appDir: at.appDir, version: at.current, previous: at.current, changed: false };
            throw new Error('This build of TGXCode carries no bridge of its own, and no earlier one left one in '
                + `${at.appDir}. Install a build that does, or point it at a checkout`);
        }
        const done = { appDir: at.appDir, version: m.version, previous: at.current };
        if (at.have && at.current === m.version) return { ...done, changed: false };
        if (at.have) {
            const r = await this.run(['sh', '-c', SWITCH, 'tgx-switch', at.appDir, m.version], { timeout: PROBE_MS });
            if (r.code !== 0) throw new Error(failure('could not switch to the new bridge', r, this.viaWsl));
            return { ...done, changed: true };
        }
        if (m.node && !['x86_64', 'amd64'].includes(at.arch)) {
            throw new Error(`The bridge that ships with TGXCode is for 64-bit Intel and AMD processors, and this one is ${at.arch}. `
                + 'It can still run from a checkout, with a Node of your own');
        }
        const sum = await sha256File(m.path);
        if (sum !== m.sha256) {
            throw new Error(`${m.file} is damaged: its sha256 is ${sum.slice(0, 12)}…, and ${m.sha256.slice(0, 12)}… was expected. Reinstall TGXCode`);
        }

        let sent = 0;
        const total = m.unpackedSize || 0;
        const count = async function* (source) {
            for await (const c of source) {
                sent += c.length;
                if (total) onProgress(Math.min(1, sent / total));
                yield c;
            }
        };
        const r = await this.run(['sh', '-c', EXTRACT, 'tgx-deploy', at.appDir, m.version], {
            timeout: DEPLOY_MS,
            feed: (stdin) => pipeline(fs.createReadStream(m.path), zlib.createBrotliDecompress(), count, stdin),
        });
        if (r.code !== 0 || marked(r.out).deployed !== m.version) {
            throw new Error(failure('could not put the bridge in place', r, this.viaWsl));
        }
        return { ...done, changed: true };
    }

    /** Can this app run from the checkout at `dir`? { ok, dir } or { ok: false, error }. */
    async checkCheckout(dir) {
        const r = await this.run(['bash', '-lc', CHECK, 'tgx-check', String(dir)], { timeout: PROBE_MS });
        const m = marked(r.out);
        if (r.code === 0 && m.dir) return { ok: true, dir: m.dir };
        const why = CHECK_ERRORS[r.code];
        if (r.code === 25) return { ok: false, error: `${why}: ${r.err || 'launch.sh failed'}` };
        return { ok: false, error: why ? `${why}.` : failure('could not look at that folder', r, this.viaWsl) };
    }

    /**
     * Hand `port` to the bridge in `dir`. { ok }, or { ok: false, waiting, error }, where
     * `waiting` means nothing was touched because a restart would have ended a turn.
     */
    async restart(dir, port) {
        const r = await this.run(['bash', '-lc', RESTART, 'tgx-restart', dir, String(port)], { timeout: RESTART_MS });
        if (r.code === 0) return { ok: true };
        return { ok: false, waiting: r.code === 3, error: failure('the bridge did not restart', r, this.viaWsl) };
    }
}

/** One sentence and what the far side said, for a splash or a settings row. */
function failure(what, r, viaWsl) {
    const said = [r.err, r.out.split('\n').filter(l => !l.startsWith('TGX ')).join('\n')].map(s => s.trim()).filter(Boolean).join('\n');
    const head = what[0].toUpperCase() + what.slice(1);
    return `${head}${said ? `:\n${said}` : ` (${viaWsl ? 'wsl.exe' : 'the shell'} exited ${r.code}).`}`;
}

module.exports = { BridgeDeployer, readManifest, decode, MANIFEST };
