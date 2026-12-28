'use strict';

// Putting the bridge that ships in this app where it runs from, and handing the port to
// it. docs/plans/28-all-in-one-installer.md, D2.
//
//     ~/.local/share/tgxcode/app/
//       1.0.512/              one folder per version, never changed after it is written
//       1.0.519/
//       current -> 1.0.519    the one to start
//       previous -> 1.0.512   the last one before it that ran, to go back to
//       .trying               `current`'s version, until a bridge has answered from it
//       .failed               a version that never did, and is not tried again by itself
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
// Node resolved its folder when it started. Restarting onto the new one, and going back
// when it does not start, is app/bridge-update.js; the scripts it needs are here.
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
// restart-bridge.sh waits up to 40 s for the new bridge, after up to 5 for the old one.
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
printf 'TGX failed %s\\n' "$(head -n 1 "$d/.failed" 2>/dev/null)"
if [ -n "$1" ] && [ "$(cat "$d/$1/.complete" 2>/dev/null)" = "$1" ]; then printf 'TGX have yes\\n'; fi
if [ -f "$d/current/bridge/launch.sh" ]; then printf 'TGX runnable yes\\n'; fi
`;

// $1 is the app folder in every script from here on. Held while versions are moved, so that
// SETTLE cannot delete one that has just been put in place and is not `current` yet.
const LOCK = `
exec 9>>"$1/.lock"
flock -w 30 9 2>/dev/null || :
`;

// Move `current` to $2. What it named becomes `previous`, unless that never ran either:
// then the one before it is still the one to go back to.
const POINT = `
now="$(readlink "$1/current" 2>/dev/null || :)"
now="\${now##*/}"
if [ -n "$now" ] && [ "$now" != "$2" ] && [ "$now" != "$(cat "$1/.trying" 2>/dev/null || :)" ]; then
    ln -sfn "$now" "$1/.previous.new"
    mv -T "$1/.previous.new" "$1/previous"
fi
printf '%s\\n' "$2" >"$1/.trying"
rm -f "$1/.failed"
ln -sfn "$2" "$1/.current.new"
mv -T "$1/.current.new" "$1/current"
printf 'TGX deployed %s\\n' "$2"
`;

const SWITCH = `set -eu${LOCK}${POINT}`;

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
${LOCK}
if [ "$(cat "$1/$2/.complete" 2>/dev/null)" != "$2" ]; then
    if [ -e "$1/$2" ]; then mv -T "$1/$2" "$t/old"; fi
    mv -T "$t/new" "$1/$2"
fi
${POINT}`;

// $2 did not start: `current` goes back to `previous`, whose name is printed. Says nothing and
// changes nothing when $2 is not the one on trial (it has run here before, so the fault is
// not the version) or there is no whole version to go back to. Nothing is left as `previous`
// afterwards: the one before that went when this one was put in place.
const GO_BACK = `set -eu${LOCK}
now="$(readlink "$1/current" 2>/dev/null || :)"
to="$(readlink "$1/previous" 2>/dev/null || :)"
if [ "\${now##*/}" != "$2" ] || [ "$(cat "$1/.trying" 2>/dev/null || :)" != "$2" ]; then exit 0; fi
if [ -z "$to" ] || [ "$to" = "$2" ] || [ "$(cat "$1/$to/.complete" 2>/dev/null || :)" != "$to" ]; then exit 0; fi
ln -sfn "$to" "$1/.current.new"
mv -T "$1/.current.new" "$1/current"
rm -f "$1/.trying" "$1/previous"
printf 'TGX back %s\\n' "$to"
`;

// A bridge is answering from version $2, so that one works. $3 is one that did not, or ''.
// Then delete the versions nothing needs: not `current`, not `previous`, and not named on
// any command line in $4 (/proc). A session's `claude` names its version's mcp.js for as
// long as it lives, and the session host its host.js, whatever `current` says by then.
//
// The running bridge has to be among those found. When it is not, this cannot see what is
// running, and nothing is deleted. Each folder is moved aside first: one half deleted under
// its own name could still have its .complete.
const SETTLE = `set -eu${LOCK}
cd "$1"
if [ -n "$3" ]; then printf '%s\\n' "$3" >.failed; fi
if [ "$(cat .trying 2>/dev/null || :)" = "$2" ]; then rm -f .trying; fi
cur="$(readlink current 2>/dev/null || :)"
prev="$(readlink previous 2>/dev/null || :)"
if [ -z "$cur" ]; then exit 0; fi
used="$(cat "$4"/[0-9]*/cmdline 2>/dev/null | tr '\\0' '\\n' | grep -F -e "$1/" || :)
"
case "$used" in *"$1/$2/"*) ;; *) exit 0 ;; esac
for d in [0-9]*.[0-9]*.[0-9]*/; do
    v="\${d%/}"
    if [ -L "$v" ] || [ "$v" = "\${cur##*/}" ] || [ "$v" = "\${prev##*/}" ]; then continue; fi
    if [ "$(cat "$v/.complete" 2>/dev/null || :)" != "$v" ]; then continue; fi
    case "$used" in *"$1/$v"[!0-9A-Za-z.-]*) continue ;; esac
    mkdir -p .incoming
    t="$(mktemp -d .incoming/XXXXXX)"
    mv -T "$v" "$t/old"
    rm -rf "$t"
    printf 'TGX removed.%s\\n' "$v"
done
`;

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
// outside it. --yes, because starting from a checkout loads what is on disk anyway. $3 is how
// many seconds a bundled one gets to answer, or '' for the script's own answer.
//
// It is not to be stopped halfway by the window closing: between ending the old bridge and
// starting the new, that would leave the phone and the schedules with none.
const RESTART = `
trap '' HUP PIPE
case "$1" in "~") d="$HOME" ;; "~/"*) d="$HOME/\${1#"~/"}" ;; *) d="$1" ;; esac
export TGXCODE_PORT="$2" CLAUDE_SESSIONS_PORT="$2"
if [ -n "$3" ]; then export TGXCODE_START_WAIT="$3"; fi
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
     * `proc` is where that side lists its processes.
     */
    constructor({ bundleDir = null, viaWsl = false, distro = '', env = process.env, spawn = childProcess.spawn,
        proc = '/proc' } = {}) {
        this.manifest = readManifest(bundleDir);
        this.viaWsl = viaWsl;
        this.distro = distro;
        this.env = env;
        this.spawn = spawn;
        this.proc = proc;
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

    /**
     * What is there now: { appDir, arch, current, failed, have, runnable }. `have` is our
     * version, whole, and `failed` one that did not start here.
     */
    async probe() {
        const r = await this.run(['bash', '-lc', PROBE, 'tgx-probe', this.manifest ? this.manifest.version : ''], { timeout: PROBE_MS });
        const m = marked(r.out);
        if (!m.dir || !m.dir.startsWith('/')) throw new Error(failure('could not ask WSL where its files are', r, this.viaWsl));
        return { appDir: m.dir, arch: m.arch, current: path.posix.basename(m.current || '') || null, failed: m.failed || null,
            have: m.have === 'yes', runnable: m.runnable === 'yes' };
    }

    /**
     * Make `current` the version this build carries. A build that carries none uses whatever
     * an earlier one left. Returns { appDir, version, previous, changed }, `version` being
     * what `current` names now.
     *
     * One that did not start here is left where it is, and `failed` in the answer says so: a
     * version is the same files every time, and trying it at each start would cost
     * the wait each time. `retry` is the user asking for it.
     */
    async deploy({ onProgress = () => {}, retry = false } = {}) {
        const m = this.manifest;
        const at = await this.probe();
        if (!m) {
            if (at.runnable) return { appDir: at.appDir, version: at.current, previous: at.current, changed: false };
            throw new Error('This build of TGXCode carries no bridge of its own, and no earlier one left one in '
                + `${at.appDir}. Install a build that does, or point it at a checkout`);
        }
        if (at.failed === m.version && at.current !== m.version && at.runnable && !retry) {
            return { appDir: at.appDir, version: at.current, previous: at.current, changed: false, failed: m.version };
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

    /** `version` never answered: point `current` at the one before it. Its version, or null when it stays. */
    async goBack(appDir, version) {
        const r = await this.run(['sh', '-c', GO_BACK, 'tgx-back', appDir, version], { timeout: PROBE_MS });
        if (r.code !== 0) throw new Error(failure('could not go back to the bridge before', r, this.viaWsl));
        return marked(r.out).back || null;
    }

    /**
     * `running` is answering, so it is known to work; `failed` did not. Remember both, and
     * delete the versions nothing needs any more. Returns the ones deleted.
     */
    async settle(appDir, running, { failed = '' } = {}) {
        const r = await this.run(['sh', '-c', SETTLE, 'tgx-settle', appDir, running, failed, this.proc], { timeout: PROBE_MS });
        if (r.code !== 0) throw new Error(failure('could not tidy up the old versions', r, this.viaWsl));
        return Object.keys(marked(r.out)).filter(k => k.startsWith('removed.')).map(k => k.slice('removed.'.length));
    }

    /**
     * Hand `port` to the bridge in `dir`. { ok }, or { ok: false, waiting, error }, where
     * `waiting` means nothing was touched because a restart would have ended a turn. `wait`
     * is how many seconds a bundled one gets to answer.
     */
    async restart(dir, port, { wait = '' } = {}) {
        const r = await this.run(['bash', '-lc', RESTART, 'tgx-restart', dir, String(port), String(wait)], { timeout: RESTART_MS });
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
