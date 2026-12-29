'use strict';

// The desktop shell.
//
// Everything that matters — reading transcripts, running `claude`, talking to
// DevBrowser — happens in the bridge, a plain Node process. This shell only
// makes sure the bridge is up and points a window at it. That split means the UI
// can be edited and reloaded with no rebuild here, and it keeps all filesystem
// work on the Linux side where the files actually live.
//
// It runs on two hosts, and the difference is one function:
//
//   - **On Windows**, the bridge lives inside WSL and is started through
//     `wsl.exe bash -lc`. WSL runs with networkingMode=mirrored here, so the
//     bridge binding 127.0.0.1 inside Linux is reachable from Windows at the
//     same address — which is the whole reason this arrangement works.
//   - **On Linux**, the bridge is on this machine and the relay is just `bash`.
//
// See bridgeShell(). Everything else in this file — the health ping, the
// port-reclaim logic, the window, the single-instance lock — is the same on
// both and does not know which it is on.

const {
    app, BrowserWindow, shell, Menu, screen, ipcMain, clipboard, ClipboardItem, webContents, session, net, dialog,
} = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn, execFile } = require('child_process');
const titlebar = require('./titlebar');
const { PreviewCdp } = require('./preview-cdp');
const { sendKey, holdFocus, takeBackKey } = require('./preview-input');
const { PreviewGrants, originOf, popupBounds, previewUserAgent, embeddedSignInRefusal } = require('./preview-grants');
const { agentGuests, isLoginPartition, mayGo } = require('./login-view');
const { Updater } = require('./updater');
const { psQuote, relaunchArgs, takeLock } = require('./update-feed');
const { Readable } = require('stream');
const { guardWillFrameNavigate, installBackstop } = require('./frame-guard');
const {
    DEFAULT_CHECKOUT, readConfig, writeConfig, resolveMode, expandHome, servesConfigured,
    startDir, needsDeploy, switchMode,
} = require('./bridge-mode');
const { BridgeDeployer } = require('./bridge-deploy');
const { BridgeUpdate } = require('./bridge-update');

// ── the shell's own log ──────────────────────────────────────────────────
//
// A packaged build has no console, so what the main process prints goes
// nowhere. This file is where an error the shell survives gets written down:
// `shell.log` in the profile (%APPDATA%\tgxcode on Windows), one rotation of
// SHELL_LOG_MAX kept as shell.log.1.
const SHELL_LOG_MAX = 1024 * 1024;
function shellLog(line) {
    try {
        const file = path.join(app.getPath('userData'), 'shell.log');
        try {
            if (fs.statSync(file).size > SHELL_LOG_MAX) fs.renameSync(file, `${file}.1`);
        } catch { /* no log yet */ }
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
    } catch { /* a log that cannot be written must not become the next error */ }
    console.error(`[tgxcode] ${line}`);
}

// Which pages were up when it happened: that is what says which action did it.
function whatWasOpen() {
    try {
        const pages = webContents.getAllWebContents()
            .filter(wc => !wc.isDestroyed())
            .map(wc => `${wc.getType()}#${wc.id} ${wc.getURL()}`);
        return pages.length ? `\n  open: ${pages.join('\n        ')}` : '';
    } catch {
        return '';
    }
}

// The backstop for "Render frame was disposed" (app/frame-guard.js says where it
// comes from): logged and survived. Any other uncaught exception gets the box
// Electron would have shown, and is logged as well.
installBackstop({
    log: (line) => shellLog(line + whatWasOpen()),
    showErrorBox: (title, body) => dialog.showErrorBox(title, body),
});

// ── the rename ───────────────────────────────────────────────────────────
//
// This app was called ClaudeSessions before it was TGXCode, and two things
// that carry the old name have to be carried across before anything else runs.
//
// **The variables.** Every TGXCODE_<X> used to be CLAUDE_SESSIONS_<X>, and a
// shortcut or a script may still set the old one. The shell is packaged on its
// own and cannot require bridge/legacy-env.js, so this is that module's loop
// again: the old name fills in for a new one that is not set.
for (const key of Object.keys(process.env)) {
    if (!key.startsWith('CLAUDE_SESSIONS_')) continue;
    const renamed = `TGXCODE_${key.slice('CLAUDE_SESSIONS_'.length)}`;
    if (process.env[renamed] === undefined) process.env[renamed] = process.env[key];
}

// **The profile.** Electron names its userData directory after the app, so the
// rename moves it from `<appData>/claude-sessions` to `<appData>/tgxcode` — and
// that directory is the window's localStorage (the rail's sort and folds,
// half-written drafts), its config.json, and the single-instance lock. Copied
// rather than moved, because the old install may be open while the new one
// starts for the first time. Before `ready` and before the lock, which is when
// Chromium opens it.
(function carryProfileAcross() {
    try {
        const now = app.getPath('userData');
        // Electron names it after package.json's top-level `name` unless a
        // top-level productName is set, and ours lives under `build` — so the old
        // directory is `claude-sessions`. `ClaudeSessions` too, in case a build
        // ever wrote one; on Windows the two are the same folder anyway.
        const before = ['claude-sessions', 'ClaudeSessions']
            .map(name => path.join(app.getPath('appData'), name))
            .find(p => fs.existsSync(p));
        if (fs.existsSync(now) || !before) return;
        fs.cpSync(before, now, {
            recursive: true,
            // Chromium's lock files belong to the process that holds them.
            filter: (src) => !/[\\/](Singleton\w*|lockfile)$/.test(src),
        });
    } catch (err) {
        console.error(`[tgxcode] could not copy the old profile: ${err.message}`);
    }
})();

// **The bridge's location, kept in the profile.** install.ps1 bakes
// `app/config.json` into the install directory, and an update replaces that
// directory — with whatever the build it came from baked, which for a GitHub
// release is nothing at all. The profile's config.json already wins over the
// baked one (loadConfig), so the first launch of a build that can update itself
// copies the baked one there, and from then on no update can move the bridge.
// install.ps1 writes the profile copy itself when given an explicit -BridgeDir.
(function carryConfigIntoProfile() {
    try {
        const baked = path.join(__dirname, 'config.json');
        const kept = path.join(app.getPath('userData'), 'config.json');
        if (fs.existsSync(kept) || !fs.existsSync(baked)) return;
        fs.mkdirSync(path.dirname(kept), { recursive: true });
        fs.copyFileSync(baked, kept);
    } catch (err) {
        console.error(`[tgxcode] could not keep config.json in the profile: ${err.message}`);
    }
})();

// What this shell was built from: version, the hash of app/ (bridge/shell-build.js)
// and the commit, written by install.ps1. Absent from every build before the
// updater, and from `electron .` — the page reads that as "out of date".
const BUILD_INFO = (() => {
    try {
        const v = JSON.parse(fs.readFileSync(path.join(__dirname, 'build-info.json'), 'utf8').replace(/^\uFEFF/, ''));
        return v && typeof v === 'object' ? v : null;
    } catch {
        return null;
    }
})();

// 45888 is the everyday instance. `npm run dev` starts a separate one on
// another port and passes it in here, so working on this app cannot disturb a
// window that has live sessions in it.
const DEFAULT_PORT = 45888;
let PORT = DEFAULT_PORT;
let ORIGIN = `http://127.0.0.1:${PORT}`;

function usePort(port) {
    PORT = Number(port) || DEFAULT_PORT;
    ORIGIN = `http://127.0.0.1:${PORT}`;
}

// Where the bridge lives is app/bridge-mode.js: a checkout named in config.json or with
// TGXCODE_DIR, which is what you want when running from a worktree rather than the
// checkout, or the one this build carries.
const DEFAULTS = {
    distro: '',                              // Windows only; empty = WSL's default distro
    port: DEFAULT_PORT,
};

// The bridge this build carries, if it carries one (scripts/bundle.js puts it together,
// and `extraResources` in package.json packs it). TGXCODE_BUNDLE_DIR is for trying one
// with `electron .`.
const BUNDLE_DIR = process.env.TGXCODE_BUNDLE_DIR
    || (app.isPackaged ? path.join(process.resourcesPath, 'bridge') : null);

// Windows means "the bridge is across a WSL boundary"; anything else means it is
// on this machine. Checked here rather than in each caller so the two spawns
// below read the same way.
const VIA_WSL = process.platform === 'win32';

let mainWindow = null;
let windowTitlebar = null;   // titlebar.attach()'s handle on mainWindow

// ── config ───────────────────────────────────────────────────────────────

// The one that is written to. The other, beside this file, is install.ps1's.
const profileConfig = () => path.join(app.getPath('userData'), 'config.json');

let cfg = null;        // what is in force: loadConfig's, or Settings' (bridge-mode-set)
let deployer = null;   // app/bridge-deploy.js, for the distro in it
let bridgeUpdate = null;   // app/bridge-update.js: bundled mode's restarts, and going back

function loadConfig() {
    const said = {};
    for (const p of [path.join(__dirname, 'config.json'), profileConfig()]) {
        Object.assign(said, readConfig(p, (line) => shellLog(line)));
    }
    if (said.mode !== undefined && !['bundled', 'checkout'].includes(said.mode)) {
        shellLog(`ignoring mode ${JSON.stringify(said.mode)} in config.json: it is "bundled" or "checkout"`);
    }
    const cfg = { ...DEFAULTS, ...said };
    if (process.env.TGXCODE_DISTRO) cfg.distro = process.env.TGXCODE_DISTRO;
    // The environment wins: it is how `npm run dev` hands this window its own
    // instance without editing the installed config.
    if (process.env.TGXCODE_PORT) cfg.port = Number(process.env.TGXCODE_PORT);
    usePort(cfg.port);

    deployer = new BridgeDeployer({ bundleDir: BUNDLE_DIR, viaWsl: VIA_WSL, distro: cfg.distro });
    bridgeUpdate = new BridgeUpdate({
        deployer, port: PORT, ping, log: shellLog,
        // A dev window's port is given to it, and it takes whatever answers there.
        serves: (health) => PORT !== DEFAULT_PORT || servesConfigured(health, { mode: 'bundled', appDir: bridgeUpdate.appDir }),
        onState: () => sendToShell('bridge-mode-state', modeView()),
    });
    Object.assign(cfg, resolveMode({
        config: said, env: process.env, hasBundle: Boolean(deployer.manifest),
        // Only here on Linux, where looking is free and no install wrote config.json.
        legacyCheckout: !VIA_WSL && fs.existsSync(
            path.join(expandHome(DEFAULT_CHECKOUT, app.getPath('home')), 'bridge', 'launch.sh')),
    }));
    return cfg;
}

// ── bridge ───────────────────────────────────────────────────────────────

function ping(timeout = 1200) {
    return new Promise((resolve) => {
        const req = http.get(`${ORIGIN}/api/health`, { timeout }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
                catch { resolve(null); }
            });
        });
        req.on('timeout', () => { req.destroy(); resolve(null); });
        req.on('error', () => resolve(null));
    });
}

// Where the bridge's own output goes, as a shell expression evaluated in WSL.
// `tgxcode`, or `claude-sessions` if the bridge has not moved it across yet —
// never create the new one while the old holds the logs (bridge/legacy-dirs.js).
const LOG_DIR = '"$(c="${XDG_CACHE_HOME:-$HOME/.cache}"; '
    + 'if [ ! -e "$c/tgxcode" ] && [ -e "$c/claude-sessions" ]; '
    + 'then echo "$c/claude-sessions"; else echo "$c/tgxcode"; fi)"';
// Per-port, so a development bridge does not overwrite the everyday one's log.
const logFile = () => `${LOG_DIR}/bridge-${PORT}.log`;

/**
 * How to run a bash script where the bridge lives.
 *
 * On Windows that is across the WSL boundary, and `-d` picks the distro when
 * config names one. On Linux the bridge is on this machine, so the relay
 * disappears and bash is spawned directly.
 *
 * The *script* is identical either way, and deliberately so: it is plain POSIX
 * and it is the thing that knows how to start a bridge. Only the two words in
 * front of it differ.
 */
function bridgeShell(cfg, script) {
    if (!VIA_WSL) return { cmd: 'bash', args: ['-lc', script] };
    const args = [];
    if (cfg.distro) args.push('-d', cfg.distro);
    args.push('bash', '-lc', script);
    return { cmd: 'wsl.exe', args };
}

/**
 * Start the bridge without leaving a console window on screen.
 *
 * The obvious approach — spawning the relay with `detached: true` so the bridge
 * outlives this app — is exactly what puts a console on a Windows desktop:
 * Windows always gives a detached child its own console, and `windowsHide` is
 * ignored in that case.
 *
 * So detach on the Linux side instead. `setsid` reparents the bridge away from
 * the relay, the relay exits immediately, and this stays an ordinary hidden
 * child process. The bridge still survives closing the window, and anything it
 * prints goes to a log we can read back if it fails to come up.
 *
 * That `setsid` is why this needs no `detached: true` on Linux either: the
 * script has already done the detaching by the time bash returns. The Windows
 * rationale above is the *reason* the script is shaped this way, but the shape
 * is correct on both hosts, so there is one script and not two.
 */
function startBridge(cfg) {
    // launch.sh finds a node first: a login shell does not read ~/.bashrc, which
    // is where nvm puts itself, so plain `node` is not on PATH here.
    const script = [
        `cd ${shellQuote(startDir(cfg))} || exit 1`,
        `mkdir -p ${LOG_DIR}`,
        // Both names: the checkout it launches may predate the rename.
        `export TGXCODE_PORT=${PORT} CLAUDE_SESSIONS_PORT=${PORT}`,
        `setsid nohup bash bridge/launch.sh >${logFile()} 2>&1 </dev/null &`,
        'exit 0',
    ].join('\n');

    const { cmd, args } = bridgeShell(cfg, script);
    const child = spawn(cmd, args, { stdio: 'ignore', windowsHide: true });
    child.on('error', (err) => console.error(`[tgxcode] ${err.message}`));
}

/** The bridge's own output, for when it never answers. */
function readBridgeLog(cfg) {
    return new Promise((resolve) => {
        const { cmd, args } = bridgeShell(cfg, `tail -n 40 ${logFile()} 2>/dev/null`);
        execFile(cmd, args, { windowsHide: true, timeout: 8000 },
            (err, stdout) => resolve(String(stdout || '').trim()));
    });
}

/** Quote a path for bash, keeping a leading ~ expandable. */
function shellQuote(p) {
    const s = String(p);
    const q = (t) => `'${t.replace(/'/g, `'\\''`)}'`;
    if (s === '~') return '"$HOME"';
    if (s.startsWith('~/')) return `"$HOME"/${q(s.slice(2))}`;
    return q(s);
}

// ── the right checkout ───────────────────────────────────────────────────
//
// A port answering is not proof it is answering for the right tree.
//
// The bridge hands its environment to every session it starts, so an agent
// working on this codebase inherits TGXCODE_PORT pointing at the
// everyday instance; a bridge started from a worktree then binds 45888 without
// anyone choosing that port, reports `dev: false`, and gets adopted here. The
// window looks exactly like the everyday one and serves a branch's UI out of a
// stale worktree — which is how a merged change went missing from a window that
// had been refreshed a dozen times.
//
// The bridge now refuses that bind (server.js) and no longer passes the port
// down (runner.js, terminal.js), so the accident cannot recur. This is the other
// half: what the shell does about a bridge that is on its port anyway — a second
// clone, something started by hand, or a version predating those guards. It is
// checked only for the everyday port. A development instance is deliberately
// pointed at a port by `npm run dev` and serves whatever checkout started it,
// which is the whole point of having one.

// Whether one is ours is servesConfigured in app/bridge-mode.js. Nothing is lost when an old
// bridge that cannot say is taken for the wrong one: a restart from the right tree is the
// correct outcome either way.

/** The bridge we are configured for, in words. */
const configured = (cfg) => (cfg.mode === 'bundled' ? 'the one that came with this app' : cfg.bridgeDir);

/**
 * Take the everyday port back from a bridge serving the wrong tree: { ok, health }.
 *
 * By running the right one's scripts/restart-bridge.sh, which is what Settings → Bridge
 * and `npm run restart` do. Turns in the session host carry on under the new bridge
 * (bridge/host.js), and the script refuses while one is running outside it, which would
 * die with its bridge. That is waited for rather than shot, with the reason on
 * screen. Three minutes is long enough for an ordinary turn to land and short enough that
 * a stuck one does not leave a window saying nothing.
 */
async function reclaimPort(cfg, health, onStatus) {
    const deadline = Date.now() + 180_000;
    let where = health.root || 'an unknown checkout';

    for (;;) {
        const r = cfg.mode === 'bundled' ? await bridgeUpdate.restart(onStatus)
            : await deployer.restart(startDir(cfg), PORT).catch((err) => ({ ok: false, error: err.message }));
        const now = await ping();
        if (now && servesConfigured(now, cfg)) return { ok: true, health: now };
        if (!r.waiting || Date.now() > deadline) {
            return {
                ok: false,
                error: `The bridge on ${PORT} is serving ${where}, not ${configured(cfg)}, `
                    + `and could not be replaced.\n\n${r.error || 'Something else took the port first.'}\n\n`
                    + (now ? `Finish or stop its work, or end it by hand inside WSL:\n  kill ${now.pid}\n\nthen reopen TGXCode.`
                        : 'Reopen TGXCode to try again.'),
            };
        }

        const n = (now && (now.atRisk ?? now.busy)) || 1;
        where = (now && now.root) || where;
        onStatus(`Waiting for the bridge on ${PORT} to finish.`,
            `It is serving ${where}, not ${cfg.mode === 'bundled' ? configured(cfg)
                : `the checkout this app is configured for (${cfg.bridgeDir})`}, so it cannot be used — but it has `
            + `${n} turn${n === 1 ? '' : 's'} in flight and `
            + `stopping it would end them.\n\n`
            + `This window takes the port over as soon as that work finishes.`);
        await new Promise(res => setTimeout(res, 3000));
    }
}

/**
 * Bundled mode: put the bridge this build carries in place, and learn where that is. Null,
 * or why it could not. Moving `current` leaves a bridge already running as it is; restarting
 * it is app/bridge-update.js.
 */
async function deployBundled(cfg, onStatus) {
    onStatus('Checking the bridge that came with this app…');
    let shown = 0;
    try {
        const d = await deployer.deploy({
            onProgress: (f) => {
                // A step at a time: each one is a page load.
                const pct = Math.floor(f * 10) * 10;
                if (pct <= shown && shown) return;
                shown = pct || 1;
                onStatus(`Installing the bridge${VIA_WSL ? ' inside WSL' : ''}… ${pct}%`);
            },
        });
        cfg.appDir = d.appDir;
        bridgeUpdate.target(d);
        if (d.failed) shellLog(`bridge ${d.failed} did not start here before, so ${d.version} stays`);
        if (d.changed) shellLog(`bridge ${d.version} is in ${d.appDir}${d.previous ? `, after ${d.previous}` : ''}`);
        return null;
    } catch (err) {
        shellLog(`could not deploy the bridge: ${err.message}`);
        return err.message;
    }
}

/** Something else had the port by the time ours came up. */
const takenBy = (cfg, health) => `Started a bridge in ${startDir(cfg)}, but ${PORT} is being `
    + `answered by one serving ${health.root || 'an unknown checkout'}.\n\n`
    + `Something else claimed the port first. Inside WSL:\n`
    + `  kill ${health.pid}\n\nthen reopen TGXCode.`;

/** Ensure a bridge is answering *for the configured checkout*, starting one if needed. */
async function ensureBridge(cfg, onStatus) {
    let health = await ping();

    const carried = deployer.manifest && deployer.manifest.version;
    if (needsDeploy(health, cfg, { everyday: PORT === DEFAULT_PORT, carried })) {
        const error = await deployBundled(cfg, onStatus);
        // One of ours is still a working bridge, whatever became of the newer one.
        if (error && !servesConfigured(health, cfg)) return { ok: false, error, deploy: true };
        health = await ping();   // unpacking takes long enough for this to have changed
        if (error && !health) return { ok: false, error, deploy: true };
    }

    // Adopting whatever is on the port is right for a development instance and
    // wrong for the everyday one — see the note above.
    if (health && (PORT !== DEFAULT_PORT || servesConfigured(health, cfg))) {
        if (cfg.mode === 'bundled' && PORT === DEFAULT_PORT) {
            if (!bridgeUpdate.wanted || health.bundleVersion === bridgeUpdate.wanted) {
                bridgeUpdate.adopted(health);
            } else {
                // An update brought a newer one. Before the page, which comes from the
                // bridge and would otherwise be the old version's.
                const r = await bridgeUpdate.catchUp(onStatus);
                if (!r.health) return { ok: false, error: r.error };
                health = r.health;
            }
        }
        return { ok: true, health, started: false };
    }

    if (health) {
        onStatus(`Another bridge is on ${PORT} — taking it back…`);
        const reclaimed = await reclaimPort(cfg, health, onStatus);
        return reclaimed.ok ? { ok: true, health: reclaimed.health, started: true }
            : { ok: false, error: reclaimed.error, portHeld: true };
    }

    onStatus('Starting the bridge inside WSL…');
    if (cfg.mode === 'bundled') {
        const r = await bridgeUpdate.restart(onStatus);
        if (r.health && (PORT !== DEFAULT_PORT || servesConfigured(r.health, cfg))) {
            return { ok: true, health: r.health, started: true };
        }
        return { ok: false, portHeld: Boolean(r.health), error: r.health ? takenBy(cfg, r.health) : r.error };
    }
    startBridge(cfg);

    // A cold index of a few hundred transcripts takes about a second; allow more.
    const deadline = Date.now() + 40_000;
    while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 600));
        health = await ping();
        if (!health) continue;
        // Ours, or did something else win the race for the port?
        if (PORT === DEFAULT_PORT && !servesConfigured(health, cfg)) {
            return { ok: false, portHeld: true, error: takenBy(cfg, health) };
        }
        return { ok: true, health, started: true };
    }
    return { ok: false, error: await readBridgeLog(cfg) || 'The bridge did not start in time.' };
}

// ── window ───────────────────────────────────────────────────────────────

function splash(message, detail) {
    const body = `
        <style>
          html,body{height:100%;margin:0}
          .drag{position:fixed;top:0;left:0;right:0;height:52px;-webkit-app-region:drag}
          body{background:#131314;color:#c4c7c5;display:flex;align-items:center;
               justify-content:center;font:400 14px/1.6 "Google Sans Text","Segoe UI",system-ui,sans-serif}
          .box{max-width:520px;padding:32px;text-align:center}
          h1{font:400 19px/1.3 inherit;color:#e3e3e3;margin:0 0 10px}
          pre{text-align:left;background:#1b1c1d;border-radius:12px;padding:14px 16px;
              font:400 12px/1.6 "Cascadia Code",Consolas,monospace;color:#9aa0a6;
              white-space:pre-wrap;margin:18px 0 0;max-height:280px;overflow:auto}
          .dot{display:inline-block;width:8px;height:8px;border-radius:50%;
               background:#a8c7fa;margin-right:9px;animation:b 1.6s ease-in-out infinite}
          @keyframes b{0%,100%{opacity:1}50%{opacity:.3}}
        </style>
        <div class="drag"></div>
        <div class="box">
          <h1><span class="dot"></span>${message}</h1>
          ${detail ? `<pre>${detail.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</pre>` : ''}
        </div>`;
    return 'data:text/html;charset=utf-8,' + encodeURIComponent(body);
}

function createWindow() {
    // Size against the actual work area rather than a fixed number: on a
    // high-DPI display a hard-coded 1440x920 leaves far too little CSS space and
    // the layout collapses to its narrow form.
    const { workAreaSize } = screen.getPrimaryDisplay();
    const width = Math.max(900, Math.min(1600, Math.round(workAreaSize.width * 0.86)));
    const height = Math.max(620, Math.min(1040, Math.round(workAreaSize.height * 0.88)));

    // The top bar is the titlebar unless the setting says otherwise — see
    // app/titlebar.js. Read once: switching takes a restart, because a
    // window's frame cannot change after it is made.
    const custom = titlebar.wantsCustom(titlebar.readPrefs(app.getPath('userData')));

    mainWindow = new BrowserWindow({
        width,
        height,
        minWidth: 720,
        minHeight: 520,
        backgroundColor: '#131314',
        ...titlebar.windowOptions(process.platform, custom),
        // Name the instance in the title bar: two identical windows, one of them
        // holding real work, is a mistake waiting to happen.
        title: PORT === DEFAULT_PORT ? 'TGXCode' : `TGXCode — dev :${PORT}`,
        // .ico is a Windows format and Linux wants a PNG. Both are generated by
        // app/make-icon.js from the same source, so this is a filename choice
        // and not two pictures to keep in step.
        icon: path.join(__dirname, VIA_WSL ? 'icon.ico' : 'icon.png'),
        autoHideMenuBar: true,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            spellcheck: true,
            // One channel, so a clicked notification can raise this window —
            // the only thing the page cannot do for itself. See preload.js.
            preload: path.join(__dirname, 'preload.js'),
            // How the window is framed, for the preload to hand the page before
            // its first paint — the bar's padding for the window controls
            // depends on it. process.argv is one of the few things a sandboxed
            // preload can read.
            additionalArguments: [`--tgx-titlebar=${custom ? 'custom' : 'system'}`],
            // The in-app browser preview (web/preview.js). A <webview> rather
            // than an iframe because an iframe of another origin cannot be sent
            // back, screenshotted or inspected — which is most of the toolbar.
            // What a guest may be is decided in will-attach-webview below.
            webviewTag: true,
        },
    });

    // Every guest is a loopback page, or a site the shell's page asked for
    // (preview-allow-origin), in its own partition, with no preload and no Node. The page asks for this already; this is where it is enforced,
    // because a page that can create a <webview> can also set its attributes.
    mainWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
        delete webPreferences.preload;
        webPreferences.nodeIntegration = false;
        webPreferences.nodeIntegrationInSubFrames = false;
        webPreferences.contextIsolation = true;
        webPreferences.webSecurity = true;
        // A sign-in keeps the partition it asked for, in memory and out of an agent's
        // reach: app/login-view.js. Both places are set, because the guest is made from
        // webPreferences and the attribute is only where those came from.
        const login = isLoginPartition(params.partition);
        if (login) setUpLoginSession(params.partition);
        else params.partition = PREVIEW_PARTITION;
        webPreferences.partition = params.partition;
        // A <webview> without `allowpopups` has `window.open` return null before
        // any handler sees it, so pop-ups and target=_blank links did nothing at
        // all. They are let through here, and decided one by one by the guest's
        // setWindowOpenHandler below. Not as the attribute in web/preview.js: the
        // page is served live, and would switch this on under an older shell.
        webPreferences.disablePopups = false;
        if (login) {
            if (!mayGo(params.src)) event.preventDefault();
            return;
        }
        if (!isPreviewable(params.src) && params.src !== 'about:blank') event.preventDefault();
    });

    Menu.setApplicationMenu(null);

    windowTitlebar = titlebar.attach({
        win: mainWindow, ipcMain, screen, fromShell, custom,
        userData: app.getPath('userData'), platform: process.platform,
    });

    // Three panes and a transcript want room, and display scaling makes a fixed
    // size unpredictable. Start maximised; the computed size above is what the
    // window restores to.
    mainWindow.maximize();

    // Reload, devtools and zoom without a menu bar in the way. Zoom matters on a
    // scaled display, where the whole UI can otherwise feel oversized.
    mainWindow.webContents.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown') return;
        const wc = mainWindow.webContents;
        const mod = input.control || input.meta;
        const key = input.key.toLowerCase();

        if (input.key === 'F12') {
            wc.toggleDevTools();
        } else if (mod && key === 'r') {
            reloadWindow();
        } else if (mod && (key === '=' || key === '+')) {
            wc.setZoomLevel(Math.min(4, wc.getZoomLevel() + 0.5));
        } else if (mod && key === '-') {
            wc.setZoomLevel(Math.max(-4, wc.getZoomLevel() - 0.5));
        } else if (mod && key === '0') {
            wc.setZoomLevel(0);
        } else {
            return;
        }
        event.preventDefault();
        // The caption buttons are sized in DIP and the bar in CSS pixels, so a
        // zoom has to resize the overlay to keep them level.
        if (mod && key !== 'r') { windowTitlebar.applyOverlay(); windowTitlebar.send(); }
    });

    // Links to PRs and docs belong in the real browser, not in this window.
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        shell.openExternal(url);
        return { action: 'deny' };
    });
    mainWindow.webContents.on('will-navigate', (event, urlArg) => {
        const { url } = navDetails(event, urlArg);
        if (!url.startsWith(ORIGIN)) {
            event.preventDefault();
            shell.openExternal(url);
        }
    });

    mainWindow.on('closed', () => { mainWindow = null; });
    return mainWindow;
}

// ── boot ─────────────────────────────────────────────────────────────────

// Which installed application a toast belongs to. **It has to match the
// AppUserModelID on the Start Menu shortcut, and that is the whole story here.**
//
// Every notification this app raises is a Chromium notification from the
// renderer, so Windows owns the activation and resolves it through this ID. When
// the ID resolves to nothing there is nothing to activate, and the shell falls
// through to its last resort: searching the web for the string. This used to say
// `TGXCode`, chosen deliberately because an unresolvable ID gets printed verbatim
// as the toast header and that was a cheap way to get a readable one — so for
// months every notification click opened a Bing search for the word TGXCode, and
// none of the click handling in web/sw.js or web/app.js ever ran.
//
// The header is not lost by fixing this. Windows takes the display name from the
// shortcut, so `nsis.shortcutName` in package.json is set to `TGXCode` and the
// toast still says TGXCode — it just now names something that exists.
// electron-builder writes `build.appId` onto both shortcuts it creates
// (`WinShell::SetLnkAUMI` in its NSIS template), which is where this value comes
// from and why the two must be changed together.
//
// On Linux this call is a no-op, and the same job — telling the desktop which
// installed application a notification belongs to — is done by the .desktop file
// instead. The name matters there in the same way and for the same reason: the
// notification daemon matches on the desktop entry's basename, so
// `build.linux.desktop.entry.StartupWMClass` and `app.getName()` have to agree with
// what electron-builder installs, or clicks land nowhere. That is the Linux
// spelling of the bug this comment records, and it is worth checking on the
// first real Linux build rather than assuming.
app.setAppUserModelId('com.tgxcode.desktop');

// One window, however it was asked for.
//
// Needed *because* of the fix above rather than as tidying. A toast that has
// fallen into the Action Center no longer has a live notification object behind
// it, so clicking it is an ordinary shell activation of the shortcut — which,
// unguarded, starts a second copy of the app next to the first. The bridge is
// already up by then, so both windows would work, which is the bad kind of bug.
//
// Nothing is passed along by that activation: without a registered COM toast
// activator Windows has no way to tell us *which* notification was clicked, so
// the most this can do is raise what is already open. A click on a toast still on
// screen goes to the renderer instead and does land on the right conversation.
//
// A copy the installer started waits for the one it replaces — see takeLock.
const isOnlyInstance = takeLock({
    tryLock: () => app.requestSingleInstanceLock(),
    sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    updated: process.argv.includes('--updated'),
});
if (!isOnlyInstance) app.quit();
else app.on('second-instance', () => raise(mainWindow));

// Raise the window a clicked notification belongs to.
//
// Windows will not let a background process take the foreground on its own —
// that is the foreground lock, and it is why `window.focus()` from the page
// does nothing useful. Marking the window always-on-top for the length of the
// call is the way through it: the flag bypasses the lock, and clearing it
// immediately afterwards means the window does not actually stay on top of
// everything else. It ends up raised and focused, and behaves normally after.
//
// Sent by preload.js, which is the page's only way to ask — and by
// `second-instance` above, which has no page to ask on behalf of.
//
// **The always-on-top trick is a Windows answer and does not travel.** X11
// window managers vary in whether they honour it; Wayland compositors mostly
// refuse focus-stealing outright by design, and GNOME in particular turns any
// such request into a "Window is ready" hint in the tray rather than a raise.
// There is no API that overrides that — it is the compositor's policy and the
// point of it is that applications cannot.
//
// So on Linux: ask properly, then fall back to `flashFrame`, which is what the
// compositor's own convention for "this window wants you" maps onto (an urgency
// hint on X11, a needs-attention state on Wayland). A window that raises gets
// raised; one that does not at least lights up in the dock instead of the click
// doing nothing visible at all. Worth confirming on the actual desktop — which
// of these two happens is a property of the machine, not of this file.
function raise(win) {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();

    if (VIA_WSL) {
        // The foreground lock: Windows will not let a background process take
        // the foreground on its own, which is why `window.focus()` from the page
        // does nothing useful. Marking the window always-on-top for the length
        // of the call is the way through it — the flag bypasses the lock, and
        // clearing it immediately afterwards means the window does not actually
        // stay on top of everything else.
        win.setAlwaysOnTop(true);
        win.show();
        win.setAlwaysOnTop(false);
        win.focus();
        return;
    }

    win.show();
    win.focus();
    if (!win.isFocused()) win.flashFrame(true);
    // Clear the hint once the window is actually looked at, so it does not sit
    // demanding attention it has already had.
    win.once('focus', () => { if (!win.isDestroyed()) win.flashFrame(false); });
}

ipcMain.on('reveal-window', (event) => {
    raise(BrowserWindow.fromWebContents(event.sender) || mainWindow);
});

// ---------------------------------------------------------------------------
// The browser preview's guests
// ---------------------------------------------------------------------------
// Borrowed from DevBrowser (~/Other/dev-browser/main.js), which has shipped
// the same three things: DevTools on a key, a screenshot to the clipboard, and
// text from the element picker to the clipboard.

// Its own cookie jar. A guest sharing the shell's session would be handed the
// bridge's HttpOnly token cookie by any request to the bridge's origin.
const PREVIEW_PARTITION = 'persist:preview';
const MAX_COPY_TEXT = 8 * 1024;

// What a guest may show beyond loopback: origins a chat link opened (web/link-policy.js
// decides which), origins the user allowed an agent to open — once, or always —
// and what the user said no to. See app/preview-grants.js. An origin granted once
// may be navigated within for the life of the process, and a link from it to
// anywhere else still goes to the browser.
const grants = new PreviewGrants();

function isPreviewable(url) {
    return grants.isGranted(url);
}

// ---------------------------------------------------------------------------
// An agent driving the preview
// ---------------------------------------------------------------------------
// `preview.agentControl`. The endpoint is app/preview-cdp.js, which says why it
// is built on each guest's own debugger rather than on --remote-debugging-port;
// the window starts and stops it (preview-agent-set) because the window is what
// reads the setting, and registers the URL with the bridge, where a session's
// Playwright finds it (bridge/preview-mcp.js).

let previewCdp = null;
let activeGuestId = null;   // the guest on screen, listed first so Playwright picks it

const previewGuests = () => agentGuests(webContents.getAllWebContents(),
    session.fromPartition(PREVIEW_PARTITION), activeGuestId);

function sendToShell(channel, payload) {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

/**
 * Reload the window: Ctrl+R. That destroys every preview page, and with it whatever has
 * been typed there, so while an agent is on any it asks first. The page opens them again
 * afterwards (web/preview.js, restore), empty.
 */
async function reloadWindow() {
    const win = mainWindow;
    const n = previewCdp ? previewCdp.state().pages.length : 0;
    if (n) {
        const { response } = await dialog.showMessageBox(win, {
            type: 'warning',
            buttons: ['Reload', 'Cancel'],
            defaultId: 1,
            cancelId: 1,
            noLink: true,
            message: `Reloading closes ${n === 1 ? 'a page' : `${n} pages`} an agent is using in the preview.`,
            detail: 'They open again afterwards, but anything typed in them is lost.',
        });
        if (response !== 0) return;
    }
    if (!win.isDestroyed()) win.webContents.reloadIgnoringCache();
}

function agentState() {
    const s = previewCdp ? previewCdp.state() : { connected: false, active: false, pages: [] };
    return { ...s, enabled: Boolean(previewCdp && previewCdp.endpoint), asks: grants.list() };
}

grants.on('changed', () => sendToShell('preview-agent-state', agentState()));
grants.on('notify', (ask) => sendToShell('preview-agent-notify', ask));

function ensurePreviewCdp() {
    if (previewCdp) return previewCdp;
    previewCdp = new PreviewCdp({
        guests: previewGuests,
        navigationRefusal: (url) => grants.navigationRefusal(url, 'cdp'),
        sendKey,
        holdFocus: async (wc) => (mainWindow && !mainWindow.isDestroyed()
            ? holdFocus(mainWindow.webContents, wc) : async () => {}),
        product: `Chrome/${process.versions.chrome}`,
        userAgent: PREVIEW_UA,
    });
    previewCdp.on('state', () => sendToShell('preview-agent-state', agentState()));
    // A prompt a refused navigation raised was for whoever was connected; once
    // nobody is, nobody is waiting on it.
    previewCdp.on('disconnect', () => grants.dropRequester('cdp'));
    return previewCdp;
}

// ── a guest's pop-ups ──────────────────────────────────────────────────
//
// A sign-in pop-up opened by a preview page, as a child of this window. It shares
// the preview's partition — Chromium puts a window with an opener in its opener's
// session regardless, and saying so keeps it true — so the cookies a sign-in
// sets are the ones the preview reads. Sandboxed, isolated, no Node and no
// preload: the shell can neither read it nor be reached from it.
//
// It is not a preview guest. It is not listed for the agent endpoint, the toolbar
// does not see it, and it opens only while nobody is driving (popupDecision). So
// it gets a narrower set of rules than a guest instead of the guest's: no window
// of its own (no nested pop-ups, no openExternal), only http(s) at the top level,
// no external protocol from any frame, and it closes with the page that opened it.

const previewPopups = new WeakSet();
let PREVIEW_UA = '';   // the preview's user agent; set by setUpPreviewSession

function popupWindowOptions(features, partition = PREVIEW_PARTITION) {
    const { width, height } = popupBounds(features);
    return {
        width,
        height,
        parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
        autoHideMenuBar: true,
        backgroundColor: '#ffffff',
        icon: path.join(__dirname, VIA_WSL ? 'icon.ico' : 'icon.png'),
        webPreferences: {
            partition,
            preload: undefined,
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            nodeIntegrationInSubFrames: false,
            webviewTag: false,
            webSecurity: true,
        },
    };
}

const webOrBlank = (url) => url === 'about:blank' || Boolean(originOf(url));

// will-navigate and will-redirect carry their details on the event; the
// positional url and isMainFrame after it are deprecated, and still passed as of
// Electron 45. Read the event's, and fall back to the arguments.
function navDetails(event, url, isMainFrame) {
    return {
        url: typeof event?.url === 'string' ? event.url : String(url || ''),
        isMainFrame: typeof event?.isMainFrame === 'boolean' ? event.isMainFrame : Boolean(isMainFrame),
    };
}

function openPreviewPopup(guest, win) {
    const wc = win.webContents;
    previewPopups.add(wc);
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (event, urlArg) => {
        if (!webOrBlank(navDetails(event, urlArg).url)) event.preventDefault();
    });
    wc.on('will-redirect', (event, urlArg, _inPlace, isMainFrameArg) => {
        const { url, isMainFrame } = navDetails(event, urlArg, isMainFrameArg);
        if (isMainFrame && !webOrBlank(url)) event.preventDefault();
    });
    // Google refusing to sign in an embedded browser is a dead end in a window
    // the page cannot see. Close it, and have the preview say why and what to do
    // instead (web/preview.js, the sign-in hint). The guest's id is all that goes.
    // Google's sign-in is a single-page app, so it may get there in-page too.
    const refused = (url) => {
        if (!embeddedSignInRefusal(url)) return;
        sendToShell('preview-signin-refused', { webContentsId: guest.id });
        if (!win.isDestroyed()) win.close();
    };
    wc.on('did-navigate', (_event, url) => refused(url));
    wc.on('did-navigate-in-page', (_event, url, isMainFrame) => { if (isMainFrame) refused(url); });
    // window.close() from the page closes it on its own; this is for the page
    // that opened it going away first.
    const closeWithGuest = () => { if (!win.isDestroyed()) win.destroy(); };
    guest.once('destroyed', closeWithGuest);
    win.once('closed', () => { if (!guest.isDestroyed()) guest.removeListener('destroyed', closeWithGuest); });
}

/**
 * The preview partition's session, set up once, before any window: its user
 * agent, and what a pop-up may not ask for.
 *
 * The user agent is Chrome's, without Electron (previewUserAgent says why), and
 * it takes three settings to put it on the preview and only there. A guest gets
 * the partition's. A window Chromium makes for window.open gets neither the
 * partition's nor a setUserAgent called after it exists — measured: its first
 * request and its navigator both said Electron — but the app-wide fallback. So
 * the fallback becomes the preview's, and the shell's own session is pinned to
 * the string it always had. The shell denies every window.open of its own, so
 * the preview's pop-ups are the only thing the fallback still reaches.
 */
function setUpPreviewSession() {
    const shellUA = app.userAgentFallback;
    PREVIEW_UA = previewUserAgent(shellUA, app.getName());
    session.defaultSession.setUserAgent(shellUA);
    app.userAgentFallback = PREVIEW_UA;
    const part = session.fromPartition(PREVIEW_PARTITION);
    part.setUserAgent(PREVIEW_UA);
    // A permission handler replaces the default, which allows everything, so
    // everything but a pop-up's openExternal keeps being allowed exactly as before.
    part.setPermissionRequestHandler((wc, permission, callback) => {
        callback(!(permission === 'openExternal' && wc && previewPopups.has(wc)));
    });
}

// ── a sign-in's guest ──────────────────────────────────────────────────

/** The sessions of the sign-ins on screen, by partition name. Held, so none is collected in use. */
const loginSessions = new Map();

function setUpLoginSession(partition) {
    if (loginSessions.has(partition)) return;
    const s = session.fromPartition(partition);
    // Chrome's user agent, for the reason the preview has it.
    s.setUserAgent(PREVIEW_UA);
    // Nothing a sign-in page needs is behind a permission, but its Copy button is.
    s.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === 'clipboard-sanitized-write'));
    loginSessions.set(partition, s);
}

const loginPartitionOf = (contents) => {
    for (const [name, s] of loginSessions) if (s === contents.session) return name;
    return null;
};

/** What a sign-in's guest may do. It is not a preview guest, and the agent endpoint never hears of it. */
function wireLoginGuest(contents, partition) {
    // "Continue with Google" is a pop-up that has to talk back to its opener.
    contents.setWindowOpenHandler(({ url, features }) => (url === 'about:blank' || mayGo(url)
        ? { action: 'allow', overrideBrowserWindowOptions: popupWindowOptions(features, partition) }
        : { action: 'deny' }));
    contents.on('did-create-window', (win) => openPreviewPopup(contents, win));
    contents.on('will-navigate', (event, urlArg) => {
        if (!mayGo(navDetails(event, urlArg).url)) event.preventDefault();
    });
    contents.on('will-redirect', (event, urlArg, _inPlace, isMainFrameArg) => {
        const { url, isMainFrame } = navDetails(event, urlArg, isMainFrameArg);
        if (isMainFrame && !mayGo(url)) event.preventDefault();
    });
    // Google's refusal reached without a pop-up. The dialog says what to do instead.
    const refused = (url) => {
        if (embeddedSignInRefusal(url)) sendToShell('preview-signin-refused', { webContentsId: contents.id });
    };
    contents.on('did-navigate', (_event, url) => refused(url));
    contents.on('did-navigate-in-page', (_event, url, isMainFrame) => { if (isMainFrame) refused(url); });
    contents.once('destroyed', () => {
        const s = loginSessions.get(partition);
        loginSessions.delete(partition);
        if (s) s.clearStorageData().catch(() => { /* in memory anyway */ });
    });
}

/** Whether an agent is attached to this guest — which changes what its links do. */
const agentDriven = (contents) => Boolean(previewCdp && previewCdp.isControlled(contents));

app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() !== 'webview') return;

    // Electron registers its own will-frame-navigate forwarder right after this
    // event returns, in the same tick, and before 33.1 that forwarder throws
    // "Render frame was disposed" for an iframe whose cross-site navigation never
    // committed. A no-op on the Electron this ships with; app/frame-guard.js has
    // the whole story.
    process.nextTick(() => guardWillFrameNavigate(contents, process.versions.electron));

    const signingIn = loginPartitionOf(contents);
    if (signingIn) { wireLoginGuest(contents, signingIn); return; }

    // A link that leaves loopback, or the site a chat link opened, is somewhere
    // else on the internet, and that belongs in the real browser, exactly as it
    // does for the shell itself.
    //
    // **Not while an agent is driving it.** A link an agent clicked opening the
    // user's own browser would be the agent leaving the preview by the side door,
    // to a site nobody approved. So on an agent-driven page a link to an approved
    // site loads here, and one to anywhere else is stopped and asks the user —
    // the same ask a refused Page.navigate raises. Only the page's own top-level
    // navigations are gated; what it loads into frames and requests is its own.
    //
    // A page that asks for a *window* — a sign-in pop-up, mostly — gets a real
    // one, with its opener, while nobody is driving: see popupDecision in
    // app/preview-grants.js for where the line is and why, and openPreviewPopup
    // above for what that window may do.
    contents.setWindowOpenHandler(({ url, disposition, frameName, features }) => {
        const d = grants.popupDecision(url, agentDriven(contents), { disposition, frameName, features });
        if (d === 'popup') return { action: 'allow', overrideBrowserWindowOptions: popupWindowOptions(features) };
        if (d === 'load') contents.loadURL(url).catch(() => { /* reported by the page */ });
        else if (d === 'external') shell.openExternal(url);
        return { action: 'deny' };
    });
    contents.on('did-create-window', (win) => openPreviewPopup(contents, win));
    contents.on('will-navigate', (event, urlArg) => {
        const { url } = navDetails(event, urlArg);
        const d = grants.linkDecision(url, agentDriven(contents));
        if (d === 'allow') return;
        event.preventDefault();
        if (d === 'external') shell.openExternal(url);
    });
    // A server redirect is not a will-navigate. Left alone with nobody driving,
    // as it always was; stopped with somebody driving, for the reason above.
    contents.on('will-redirect', (event, urlArg, _inPlace, isMainFrameArg) => {
        const { url, isMainFrame } = navDetails(event, urlArg, isMainFrameArg);
        if (grants.redirectDecision(url, agentDriven(contents), isMainFrame) === 'blocked') event.preventDefault();
    });

    // Tell the endpoint, so an agent with auto-attach on sees a page appear,
    // change and go — as it would in a browser.
    const changed = () => { if (previewCdp) previewCdp.guestChanged(contents); };
    contents.on('dom-ready', changed);
    contents.on('did-navigate', changed);
    contents.once('destroyed', () => { if (previewCdp) previewCdp.guestGone(contents); });

    // F12 / Ctrl+Shift+I inspect the page being previewed, not the app around
    // it. The shell's own F12 is handled on its webContents above and does not
    // see keys typed into a guest.
    contents.on('before-input-event', (event, input) => {
        // Typed for the window, while an agent's click had the focus for a moment.
        if (takeBackKey(contents, input)) { event.preventDefault(); return; }
        if (input.type !== 'keyDown') return;
        const key = typeof input.key === 'string' ? input.key : '';
        const inspect = key === 'F12' || (input.control && input.shift && key.toLowerCase() === 'i');
        if (!inspect) return;
        if (contents.isDevToolsOpened()) contents.closeDevTools();
        else contents.openDevTools();
        event.preventDefault();
    });
});

// Only the shell's own page may ask, and only about a guest: webContents ids are
// small integers, and without the type check this would screenshot anything.
const fromShell = (event) => mainWindow && !mainWindow.isDestroyed()
    && event.sender === mainWindow.webContents;

ipcMain.handle('preview-capture', async (event, id) => {
    if (!fromShell(event) || !Number.isInteger(id)) return { ok: false, error: 'refused' };
    const target = webContents.fromId(id);
    if (!target || target.isDestroyed() || target.getType() !== 'webview') {
        return { ok: false, error: 'no-preview' };
    }
    try {
        const image = await target.capturePage();
        if (image.isEmpty()) return { ok: false, error: 'empty' };
        // Electron 44 made the clipboard the W3C one: writeImage is gone, and an
        // image is a PNG Blob in a ClipboardItem, written asynchronously.
        await clipboard.write([new ClipboardItem({
            'image/png': new Blob([image.toPNG()], { type: 'image/png' }),
        })]);
        const { width, height } = image.getSize();
        return { ok: true, width, height };
    } catch (e) {
        return { ok: false, error: e.message };
    }
});

ipcMain.handle('preview-allow-origin', (event, origin) => {
    if (!fromShell(event) || typeof origin !== 'string') return { ok: false, error: 'refused' };
    let u;
    try { u = new URL(origin); } catch { return { ok: false, error: 'refused' }; }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.origin !== origin) {
        return { ok: false, error: 'refused' };
    }
    return grants.grantSession(origin) ? { ok: true } : { ok: false, error: 'full' };
});

// The window turns agent control on or off, and hands over the sites the user
// always allows (`preview.agentOrigins`). On answers with the endpoint the
// window registers with the bridge. Asked again after a reload, it is the same
// endpoint: the token lives as long as the process or until it is turned off.
ipcMain.handle('preview-agent-set', async (event, opts) => {
    if (!fromShell(event) || !opts || typeof opts !== 'object') return { ok: false, error: 'refused' };
    grants.setAlways(opts.origins);
    if (opts.on !== true) {
        if (previewCdp) await previewCdp.stop();
        sendToShell('preview-agent-state', agentState());
        return { ok: true, endpoint: null };
    }
    try {
        const endpoint = await ensurePreviewCdp().start();
        sendToShell('preview-agent-state', agentState());
        return { ok: true, endpoint };
    } catch (e) {
        return { ok: false, error: e.message };
    }
});

ipcMain.handle('preview-agent-state', (event) => (fromShell(event) ? agentState() : null));

ipcMain.handle('preview-agent-stop', (event) => {
    if (!fromShell(event)) return { ok: false, error: 'refused' };
    return { ok: true, stopped: previewCdp ? previewCdp.kick() : false };
});

ipcMain.handle('preview-agent-active', (event, id) => {
    if (!fromShell(event)) return { ok: false };
    activeGuestId = Number.isInteger(id) ? id : null;
    return { ok: true };
});

// open_in_preview, by way of the window: may this URL open, and if it has to be
// asked about, ask. See app/preview-grants.js for why an ask has no deadline.
ipcMain.handle('preview-agent-request', (event, req) => {
    if (!fromShell(event) || !req || typeof req.url !== 'string') return { state: 'refused' };
    if (!originOf(req.url)) return { state: 'refused' };
    const sid = typeof req.sessionId === 'string' && req.sessionId ? req.sessionId : 'unknown';
    return grants.ask(req.url, { requester: `session:${sid}`, open: req.url });
});

ipcMain.handle('preview-agent-wait', (event, req) => {
    if (!fromShell(event) || !req || typeof req.origin !== 'string') return 'gone';
    return grants.wait(req.origin, Math.max(0, Math.min(Number(req.ms) || 0, 120_000)));
});

ipcMain.handle('preview-agent-answer', (event, req) => {
    if (!fromShell(event) || !req || typeof req.origin !== 'string') return { ok: false };
    return grants.answer(req.origin, req.decision);
});

ipcMain.handle('preview-agent-session-gone', (event, sessionId) => {
    if (!fromShell(event) || typeof sessionId !== 'string') return { ok: false };
    grants.dropRequester(`session:${sessionId}`);
    return { ok: true };
});

ipcMain.handle('preview-copy-text', async (event, text) => {
    if (!fromShell(event) || typeof text !== 'string' || !text) return { ok: false, error: 'refused' };
    try {
        await clipboard.writeText(text.slice(0, MAX_COPY_TEXT));
    } catch (e) {
        return { ok: false, error: e.message };
    }
    return { ok: true };
});

// ---------------------------------------------------------------------------
// Updates
// ---------------------------------------------------------------------------
// app/updater.js holds the state machine and says what it promises; this is
// the Electron end of it. Settings live in shell-prefs.json beside the titlebar's,
// for the same reason: the shell does the checking, and on Windows it cannot
// read the bridge's settings across WSL.

let updater = null;

const MAX_MANIFEST_BYTES = 1024 * 1024;

async function fetchText(url) {
    const res = await net.fetch(url, { cache: 'no-store' });
    if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
    }
    const text = await res.text();
    if (text.length > MAX_MANIFEST_BYTES) throw new Error('the feed is implausibly large');
    return text;
}

async function downloadTo(url, dest, onProgress) {
    const res = await net.fetch(url);
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length')) || null;
    let got = 0;
    await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(dest);
        const body = Readable.fromWeb(res.body);
        body.on('data', (c) => { got += c.length; onProgress(got, total); });
        body.on('error', reject);
        out.on('error', reject);
        out.on('finish', resolve);
        body.pipe(out);
    });
}

/**
 * Start the installer and resolve once it is running — not once it is done,
 * since it waits for this app to quit. Where Windows refuses to start it without
 * elevation (an install for all users), ask through PowerShell's RunAs, and only
 * resolve once that went through: a declined prompt rejects, and the app stays.
 */
function launchInstaller(file, args) {
    return new Promise((resolve, reject) => {
        let child;
        try {
            child = spawn(file, args, { detached: true, stdio: 'ignore' });
        } catch (err) {
            return elevate(err);
        }
        child.once('spawn', () => { child.unref(); resolve(); });
        child.once('error', elevate);

        function elevate(err) {
            if (!err || !['EACCES', 'EPERM', 'UNKNOWN'].includes(err.code)) return reject(err);
            const ps = `Start-Process -FilePath ${psQuote(file)} -ArgumentList ${args.map(psQuote).join(',')} -Verb RunAs`;
            execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true },
                (e2) => (e2 ? reject(new Error('elevation was declined or failed')) : resolve()));
        }
    });
}

/**
 * Start the watcher that reopens the app if the installer does not (relaunchArgs),
 * and resolve once it is running on its own. Its working directory is the cache,
 * because one inside the install would hold it open under the installer.
 */
function launchRelaunchHelper(installer, cacheDir) {
    const args = relaunchArgs({
        oldPid: process.pid, installer, exe: process.execPath, log: path.join(cacheDir, 'relaunch.log'),
    });
    return new Promise((resolve, reject) => {
        execFile('powershell.exe', args, { windowsHide: true, cwd: cacheDir, timeout: 10 * 1000 }, (err) => {
            if (!err) return resolve();
            shellLog(`could not start the relaunch helper: ${err.killed ? 'it took too long' : `exit ${err.code}`}`);
            reject(err);
        });
    });
}

function updaterDisabledReason() {
    if (!VIA_WSL) return 'In-app updates are for the Windows app. On Linux, npm run build rebuilds it in place.';
    if (!app.isPackaged) return 'This shell is running from source rather than an installed build.';
    if (PORT !== DEFAULT_PORT) return `This is the dev window on :${PORT}. The everyday window installs updates.`;
    return null;
}

function createUpdater() {
    const userData = app.getPath('userData');
    const local = process.env.LOCALAPPDATA || app.getPath('temp');
    const cacheDir = path.join(local, 'tgxcode-updater');
    const reason = updaterDisabledReason();
    const u = new Updater({
        installedVersion: app.getVersion(),
        platform: process.platform,
        enabled: !reason,
        disabledReason: reason,
        defaultFolder: VIA_WSL ? path.join(local, 'TGXCode-updates') : '',
        cacheDir,
        getSettings: () => titlebar.readPrefs(userData).updates,
        saveSettings: (s) => titlebar.writePrefs(userData, { updates: s }),
        fetchText,
        download: downloadTo,
        launchInstaller,
        launchHelper: (file) => launchRelaunchHelper(file, cacheDir),
        // The installer is waiting for this process, and so is the copy it starts.
        quit: () => {
            setTimeout(() => app.exit(0), 5000);
            app.quit();
        },
    });
    u.on('state', (st) => sendToShell('updates-state', st));
    return u;
}

const updatesView = () => ({ ok: true, state: updater.snapshot(), build: BUILD_INFO });

ipcMain.handle('updates-get', (event) => {
    if (!fromShell(event) || !updater) return { ok: false, error: 'refused' };
    return updatesView();
});
ipcMain.handle('updates-set', (event, patch) => {
    if (!fromShell(event) || !updater || !patch || typeof patch !== 'object') return { ok: false, error: 'refused' };
    const r = updater.setSettings(patch);
    return r.error ? { ok: false, error: r.error } : updatesView();
});
ipcMain.handle('updates-check', async (event) => {
    if (!fromShell(event) || !updater) return { ok: false, error: 'refused' };
    await updater.check();
    return updatesView();
});
ipcMain.handle('updates-download', async (event, opts) => {
    if (!fromShell(event) || !updater) return { ok: false, error: 'refused' };
    await updater.download({ allowDowngrade: Boolean(opts && opts.allowDowngrade === true) });
    return updatesView();
});
ipcMain.handle('updates-install', async (event, opts) => {
    if (!fromShell(event) || !updater) return { ok: false, error: 'refused' };
    const r = await updater.install({ restart: Boolean(opts && opts.restart === true) });
    return r.ok ? updatesView() : { ok: false, error: r.error };
});
ipcMain.handle('updates-dismiss', (event) => {
    if (!fromShell(event) || !updater) return { ok: false, error: 'refused' };
    updater.dismissNotice();
    return updatesView();
});

// ---------------------------------------------------------------------------
// Which bridge
// ---------------------------------------------------------------------------
// Settings → Bridge. The rules are app/bridge-mode.js; this is who may ask, and the
// window. The choice is kept in the profile's config.json, which is read before there is
// any bridge to ask.

let switching = null;   // { progress }, while a switch is under way

/** Why Settings may not change it here, or null. */
function modeLockedReason() {
    if (PORT !== DEFAULT_PORT) {
        return `This is the dev window on :${PORT}, which shows whatever bridge is there.`;
    }
    if (process.env.TGXCODE_DIR) return 'TGXCODE_DIR is set, and decides this whatever is chosen here.';
    return null;
}

const modeView = () => ({
    mode: cfg.mode,
    why: cfg.why,
    bridgeDir: cfg.bridgeDir || null,
    appDir: cfg.appDir || null,
    carried: deployer.manifest ? deployer.manifest.version : null,
    locked: modeLockedReason(),
    viaWsl: VIA_WSL,
    switching,
    // { waiting, failed, restarting }: a new version that is not running yet, and why.
    ...(cfg.mode === 'bundled' ? bridgeUpdate.view() : { waiting: null, failed: null, restarting: false }),
    restartLog: `~/.cache/tgxcode/restart-${PORT}.log`,
});

ipcMain.handle('bridge-mode-get', (event) => {
    if (!fromShell(event) || !cfg) return { ok: false, error: 'refused' };
    return { ok: true, state: modeView() };
});

ipcMain.handle('bridge-mode-set', async (event, want) => {
    if (!fromShell(event) || !cfg || !want || !['bundled', 'checkout'].includes(want.mode)) {
        return { ok: false, error: 'refused' };
    }
    if (want.mode === 'checkout' && (typeof want.bridgeDir !== 'string' || !want.bridgeDir.trim())) {
        return { ok: false, error: 'Name the checkout’s folder.' };
    }
    const locked = modeLockedReason();
    if (locked || switching) return { ok: false, error: locked || 'Already switching.' };
    if (bridgeUpdate.view().restarting) return { ok: false, error: 'The bridge is restarting. Try again in a minute.' };

    const wasWaiting = bridgeUpdate.active;
    bridgeUpdate.stop();
    switching = { progress: null };
    const push = () => sendToShell('bridge-mode-state', modeView());
    push();
    try {
        const r = await switchMode({ mode: want.mode, bridgeDir: String(want.bridgeDir || '').trim() }, {
            cfg, deployer, file: profileConfig(), port: PORT,
            start: (c) => ensureBridge(c, () => {}),
            onProgress: (f) => {
                const pct = Math.floor(f * 100) / 100;
                if (pct === switching.progress) return;
                switching.progress = pct;
                push();
            },
        });
        cfg = r.cfg;
        shellLog(`bridge mode: ${r.ok ? `now ${cfg.mode}, ${startDir(cfg)}${r.waiting ? ', from the next start' : ''}` : r.error}`);
        if (r.ok && r.deployed) {
            bridgeUpdate.target(r.deployed);
            const health = r.waiting ? null : await ping();
            if (health && servesConfigured(health, cfg)) bridgeUpdate.adopted(health);
        }
        // Another bridge serves another web/, so the page starts over. Not when it is the
        // same one still running.
        if (r.ok && !r.waiting && mainWindow && !mainWindow.isDestroyed()) mainWindow.loadURL(ORIGIN);
        return { ok: r.ok, error: r.error || null, waiting: r.waiting === true };
    } catch (err) {
        shellLog(`bridge mode: ${err.message}`);
        return { ok: false, error: err.message };
    } finally {
        switching = null;
        push();
        // Still on the bundled one, with a newer version waiting as before.
        if (wasWaiting && cfg.mode === 'bundled' && !bridgeUpdate.active) {
            bridgeUpdate.catchUp().catch((err) => shellLog(err.message));
        }
    }
});

// *Try again*, for a version that did not start here and has been left alone since.
ipcMain.handle('bridge-update-retry', async (event) => {
    if (!fromShell(event) || !cfg || cfg.mode !== 'bundled' || !deployer.manifest) return { ok: false, error: 'refused' };
    const locked = modeLockedReason();
    if (locked || switching || bridgeUpdate.view().restarting) {
        return { ok: false, error: locked || 'The bridge is already restarting.' };
    }
    const version = deployer.manifest.version;
    try {
        shellLog(`trying bridge ${version} again`);
        bridgeUpdate.target(await deployer.deploy({ retry: true }));
        const r = await bridgeUpdate.catchUp();
        const st = bridgeUpdate.view();
        if (r.health && r.health.bundleVersion === version && mainWindow && !mainWindow.isDestroyed()) mainWindow.loadURL(ORIGIN);
        if (st.failed) return { ok: false, error: `${version} did not start this time either.` };
        return r.error ? { ok: false, error: r.error } : { ok: true, waiting: Boolean(st.waiting) };
    } catch (err) {
        shellLog(err.message);
        return { ok: false, error: err.message };
    }
});

// Install on quit: hold the quit just long enough to check the file and start
// the installer, then let it go. `installing` stops the second pass through here
// — app.quit() fires before-quit again — and a Restart to update, which has
// already started its installer, is not `ready` any more.
let installingOnQuit = false;
app.on('before-quit', (event) => {
    if (installingOnQuit || !updater || !updater.wantsInstallOnQuit()) return;
    event.preventDefault();
    installingOnQuit = true;
    updater.install({ restart: false }).catch(() => { /* recorded in state */ }).finally(() => app.quit());
});

app.whenReady().then(async () => {
    // Quitting before `ready` normally stops it firing at all, but not
    // dependably enough to hang a second window off — and this is the copy that
    // must not start one, having just handed the click to the copy that already
    // has one.
    if (!isOnlyInstance) return;
    console.log(`TGXCode shell ${app.getVersion()}`);
    // Before the window, so no guest exists yet to miss the user agent.
    setUpPreviewSession();
    cfg = loadConfig();
    const win = createWindow();
    // Before the bridge: a shell that cannot reach its bridge is the one most in
    // need of an update it can still install.
    updater = createUpdater();
    updater.start();

    const setStatus = (msg, detail) => {
        if (win && !win.isDestroyed()) win.loadURL(splash(msg, detail));
    };
    setStatus('Connecting to TGXCode…');

    const result = await ensureBridge(cfg, setStatus);
    if (!win || win.isDestroyed()) return;

    if (!result.ok) {
        // A port held by the wrong checkout is a different failure from a bridge
        // that would not come up, and the advice for it is already in the error.
        if (result.portHeld) {
            setStatus(`Nothing is being served on ${PORT}.`, result.error);
            return;
        }
        const kept = profileConfig();
        const other = `Or run it from a git checkout, by putting this in ${kept}:\n`
            + `  { "mode": "checkout", "bridgeDir": "~/path/to/TGXCode" }`;
        if (result.deploy) {
            setStatus('The bridge could not be installed.', `${result.error}\n\n${other}`);
            return;
        }
        if (cfg.mode === 'bundled') {
            setStatus('The bridge would not start.',
                `Tried to run bridge/launch.sh in ${startDir(cfg)}`
                + `${cfg.distro ? ` on WSL distro ${cfg.distro}` : ''}.\n\n`
                + `Output from ~/.cache/tgxcode/bridge-${PORT}.log:\n${result.error}\n\n`
                + `If it worked before the last update, go back to the version from then and reopen TGXCode:\n`
                + `  cd ${shellQuote(cfg.appDir)} && to="$(readlink previous)" && readlink current >.failed && ln -sfn "$to" current\n\n`
                + `${other}`);
            return;
        }
        setStatus('The bridge would not start.',
            `Tried to run bridge/launch.sh in ${cfg.bridgeDir}`
            + `${cfg.distro ? ` on WSL distro ${cfg.distro}` : ''}.\n\n`
            + `Output from ~/.cache/tgxcode/bridge-${PORT}.log:\n${result.error}\n\n`
            + `Check that the path exists inside WSL and that node is on PATH there. `
            + `Set a different location in config.json next to this app, or in `
            + `${kept}:\n`
            + `  { "bridgeDir": "~/Other/claude-sessions", "distro": "Ubuntu" }`);
        return;
    }

    // No config.json said which bridge, so write down what was settled on: a later build
    // that carries none, or a checkout that turns up, must not change it. A choice the
    // environment or a dev window made is not written, and neither is the old default.
    if (cfg.mode === 'bundled' && cfg.why === 'default' && !modeLockedReason()) {
        try { writeConfig(profileConfig(), { mode: 'bundled' }); }
        catch (err) { shellLog(`could not write the bridge mode: ${err.message}`); }
    }

    win.loadURL(ORIGIN);
});

// The bridge is deliberately left running: the phone and schedules need it with no
// window open, and live turns are its to carry on. The next launch adopts it.
app.on('window-all-closed', () => app.quit());

app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow().loadURL(ORIGIN);
});
