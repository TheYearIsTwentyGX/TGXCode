'use strict';

// Which bridge this window uses: the one that came with the app, or a git checkout's.
// docs/plans/28-all-in-one-installer.md, D1. No Electron and no child processes here, so
// test/mode.test.js covers the whole of the precedence.
//
// - **bundled**: app/bridge-deploy.js puts the bridge that ships in this build into
//   `~/.local/share/tgxcode/app/<version>/`, and the shell starts it from `…/app/current`.
// - **checkout**: `bridgeDir` names a git checkout, and the shell starts
//   `bridge/launch.sh` in it, as it always did.
//
// The mode is a word in config.json, never a guess from what is on disk. Looking for a
// `.git` would cost a `wsl.exe` round trip on every start, and would call a broken
// checkout "bundled" without saying so. In order:
//
//   1. TGXCODE_DIR in the environment: checkout, for anyone running the shell by hand.
//   2. `mode` in config.json.
//   3. A `bridgeDir` and no `mode`: checkout. install.ps1 has always written one, so
//      no install from before this moves by itself.
//   4. Nothing at all: bundled, if this build carries a bridge. Otherwise the checkout
//      directory the shell always fell back to. Also that when the directory is really
//      there (`legacyCheckout`): on Linux nothing ever wrote config.json, so an install
//      that relied on the default looks exactly like a new one.
//
// When config.json is written it is the one in the profile, which wins over the one
// baked beside this file and which no update replaces.

const fs = require('fs');
const path = require('path');

const MODES = ['bundled', 'checkout'];
const DEFAULT_CHECKOUT = '~/Other/claude-sessions';

/** Read one config.json: an object, or null when there is none or it does not parse. */
function readConfig(file, log = () => {}) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; } // optional file
    try {
        // Windows editors and PowerShell's -Encoding UTF8 leave a BOM, which
        // JSON.parse rejects. Silently dropping the config over one invisible
        // byte is a miserable way to fail, so strip it.
        const v = JSON.parse(raw.replace(/^\uFEFF/, ''));
        if (v && typeof v === 'object' && !Array.isArray(v)) return v;
        log(`ignoring ${file}: not an object`);
    } catch (err) {
        log(`ignoring ${file}: ${err.message}`);
    }
    return null;
}

/**
 * Merge `patch` into the profile's config.json, keeping every key it does not name.
 * Refuses a file that is there and cannot be read: overwriting it would lose a
 * `bridgeDir` somebody typed over a stray comma.
 */
function writeConfig(file, patch) {
    let current = {};
    if (fs.existsSync(file)) {
        current = readConfig(file);
        if (!current) throw new Error(`${file} is not valid JSON, so it was left alone. Fix or delete it, then try again`);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...current, ...patch }, null, 2) + '\n');
    fs.renameSync(tmp, file);
}

/**
 * The mode, and why: { mode, bridgeDir, why }. `config` is every config.json merged,
 * profile last, with no defaults in it. `bridgeDir` is set in bundled mode too when
 * there is one, so that switching back has somewhere to offer.
 */
function resolveMode({ config = {}, env = {}, hasBundle = false, legacyCheckout = false } = {}) {
    const dir = typeof config.bridgeDir === 'string' && config.bridgeDir.trim() ? config.bridgeDir.trim() : null;
    if (env.TGXCODE_DIR) return { mode: 'checkout', bridgeDir: env.TGXCODE_DIR, why: 'env' };
    if (config.mode === 'bundled') return { mode: 'bundled', bridgeDir: dir, why: 'config' };
    if (config.mode === 'checkout') return { mode: 'checkout', bridgeDir: dir || DEFAULT_CHECKOUT, why: 'config' };
    if (dir) return { mode: 'checkout', bridgeDir: dir, why: 'bridgeDir' };
    if (hasBundle && !legacyCheckout) return { mode: 'bundled', bridgeDir: null, why: 'default' };
    return { mode: 'checkout', bridgeDir: DEFAULT_CHECKOUT, why: 'default' };
}

/** A path on the bridge's side with a leading `~` expanded against the bridge's own $HOME. */
function expandHome(p, home) {
    const s = String(p || '').replace(/\/+$/, '');
    if (!home) return s;
    if (s === '~') return home;
    if (s.startsWith('~/')) return `${home}/${s.slice(2)}`;
    return s;
}

/**
 * Is this bridge the one we are configured for?
 *
 * A bridge too old to report `root` cannot answer the question, and on the everyday
 * port an unverifiable bridge is treated as the wrong one: it is restarted from where it
 * should have been running in the first place.
 *
 * **Bundled:** any version under our `app/` folder is ours, whichever `current` names. A
 * bridge keeps running from its own version's folder after `current` has moved on, so
 * `health.root` never equals the path it was started by, and an older one is waiting to
 * be restarted (app/bridge-update.js), not squatting. `appDir` is what the deploy step worked out on the
 * bridge's side; until that has run, the default place under its $HOME.
 */
function servesConfigured(health, { mode, bridgeDir, appDir } = {}) {
    if (!health || !health.root) return false;
    const root = String(health.root).replace(/\/+$/, '');
    if (mode === 'bundled') {
        const apps = appDir || expandHome('~/.local/share/tgxcode/app', health.home);
        return health.bundled === true && path.posix.dirname(root) === apps;
    }
    return root === expandHome(bridgeDir, health.home);
}

/** The directory the bridge is started from. */
const startDir = (cfg) => (cfg.mode === 'bundled' ? `${cfg.appDir}/current` : cfg.bridgeDir);

/**
 * In bundled mode, is there anything to do before the bridge on the port can be used or
 * one started? `carried` is the version in this build, null for none. Only the everyday
 * port is asked what it serves: a dev window takes whatever answers.
 *
 * Asking the far side costs a second on Windows, so a bridge of ours already running the
 * version we carry is taken as proof that it is in place.
 */
function needsDeploy(health, cfg, { everyday, carried }) {
    if (cfg.mode !== 'bundled') return false;
    if (!health) return true;
    if (!everyday) return false;
    return !servesConfigured(health, cfg) || Boolean(carried && health.bundleVersion !== carried);
}

/**
 * Change the mode, for Settings: get the other bridge ready, hand it the port, and put
 * everything back if it does not come up. So a checkout that cannot start is a sentence in
 * Settings, and never a config.json that leaves the next start with no bridge.
 *
 * Returns { ok, cfg, waiting, deployed } or { ok: false, error, cfg }, `cfg` being the one in
 * force. `waiting` is a restart the far side put off for a turn it would have ended: the choice
 * is saved, and is what the app starts next time. `deployed` is what deploy() answered, null
 * when the switch was to a checkout.
 *
 * `deployer` is app/bridge-deploy.js. `start(cfg)` brings a bridge up from scratch
 * (ensureBridge in main.js), for when the switch took the old one down and the new one
 * did not come.
 */
async function switchMode(want, { cfg, deployer, file, port, start, onProgress }) {
    const no = (error) => ({ ok: false, error, cfg });
    let next, deployed = null;
    if (want.mode === 'bundled') {
        deployed = await deployer.deploy({ onProgress });
        next = { ...cfg, mode: 'bundled', why: 'config', appDir: deployed.appDir };
    } else {
        const at = await deployer.checkCheckout(want.bridgeDir);
        if (!at.ok) return no(at.error);
        next = { ...cfg, mode: 'checkout', why: 'config', bridgeDir: at.dir };
    }

    // Before the restart, so that a file that cannot be written stops here.
    const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
    writeConfig(file, next.mode === 'bundled' ? { mode: 'bundled' } : { mode: 'checkout', bridgeDir: next.bridgeDir });

    const r = await deployer.restart(startDir(next), port).catch((err) => ({ ok: false, waiting: false, error: err.message }));
    if (r.ok) return { ok: true, waiting: false, cfg: next, deployed };
    if (r.waiting) return { ok: true, waiting: true, cfg: next, deployed };

    if (before) fs.writeFileSync(file, before); else fs.rmSync(file, { force: true });
    const back = await start(cfg);
    return no(back.ok ? `${r.error}\n\nThe bridge from before is still the one in use.`
        : `${r.error}\n\nThe bridge from before did not come back either: ${back.error}`);
}

module.exports = {
    MODES, DEFAULT_CHECKOUT, readConfig, writeConfig, resolveMode, expandHome, servesConfigured,
    startDir, needsDeploy, switchMode,
};
