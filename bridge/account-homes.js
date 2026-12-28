'use strict';

// An added account's directory: what in it is its own, and what is a link.
//
//   ~/.local/share/tgxcode/accounts/claude/<id>/   used as CLAUDE_CONFIG_DIR
//   ~/.local/share/tgxcode/accounts/codex/<id>/    used as CODEX_HOME
//
// **The login is the account's; nearly everything else is shared** with the home the
// built-in account uses, by symlink. The rail, search, resume and orchestration all
// read one projects directory, so sharing leaves them alone and lets a conversation
// move from one account to another. docs/plans/29-accounts.md, *S0 findings*, has the
// measurements this file rests on. Three of them are rules here:
//
//   - **A shared directory is made before it is linked.** A CLI that finds a link to
//     nothing where it wants a directory fails with ENOENT. A link to a missing file
//     is fine; both CLIs write through it.
//   - **`.claude.json` is not linked**, because it holds `oauthAccount`, and two
//     accounts would overwrite each other's identity. The MCP servers in it are
//     carried over instead (mergeMcp), and nothing else is.
//   - **Codex's databases are shared by CODEX_SQLITE_HOME** and not by link, because
//     their names carry a schema number and a new one would be missed.
//
// **The links are checked at every start**, not once: a CLI update or a new skills
// folder in the default home should reach every account. Something real where a link
// belongs is left alone and logged. It is the user's data, and this is the wrong
// place to decide what to do with it.
//
// **The built-in account is not handled here at all.** Its environment is the
// bridge's own, untouched. Setting `CLAUDE_CONFIG_DIR=~/.claude` would not be the same
// thing: `.claude.json` would then be looked for inside it.

const fs = require('fs');
const path = require('path');

const cfg = require('./config');
const { ID_RE, isBuiltin } = require('./accounts');

const ROOT = cfg.ACCOUNTS_DIR;

// What outranks a login, so an added account does not inherit it from the bridge.
// `undefined` and not a delete: these are laid over an environment, and both spawn()
// and the JSON the session host is sent leave an undefined value out.
const CREDENTIAL_ENV = {
    claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
        'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR'],
    codex: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
};

function homeOf(account) {
    if (isBuiltin(account.id) || !ID_RE.test(account.id)) throw new Error(`no directory for account ${account.id}`);
    return path.join(ROOT, account.runtime, account.id);
}

/**
 * What is shared: `[name in the account's home, target, how]`. `dir` is made if it is
 * missing, `file` is linked whether or not it exists yet, and `present` is linked only
 * once the default home has one, for things only a user ever creates.
 *
 * The one place that says so. If accounts are ever to be kept apart, this returns
 * nothing for them, and bridge/sessions.js has to learn to index their directories.
 */
function shared(runtime) {
    if (runtime === 'codex') {
        const at = (n) => path.join(cfg.CODEX_HOME, n);
        return [
            ['sessions', cfg.CODEX_SESSIONS_DIR || at('sessions'), 'dir'],
            ['archived_sessions', cfg.CODEX_ARCHIVED_DIR || at('archived_sessions'), 'dir'],
            // What stops two processes writing one thread, so it has to be one place.
            ['thread-writer-locks', at('thread-writer-locks'), 'dir'],
            ['shell_snapshots', at('shell_snapshots'), 'dir'],
            ['skills', at('skills'), 'dir'],
            ['session_index.jsonl', cfg.CODEX_SESSION_INDEX || at('session_index.jsonl'), 'file'],
            ['config.toml', at('config.toml'), 'file'],
            ['AGENTS.md', at('AGENTS.md'), 'file'],
            ['history.jsonl', at('history.jsonl'), 'file'],
            ...['hooks.json', 'prompts', 'rules', 'plugins', 'memories', 'agents'].map(n => [n, at(n), 'present']),
        ];
    }
    const at = (n) => path.join(cfg.CLAUDE_CONFIG_HOME, n);
    return [
        ['projects', cfg.PROJECTS_DIR, 'dir'],
        ['sessions', cfg.REGISTRY_DIR, 'dir'],
        ['tasks', cfg.TASKS_DIR, 'dir'],
        ...['file-history', 'session-env', 'plans', 'plugins', 'skills', 'agents', 'commands'].map(n => [n, at(n), 'dir']),
        ...['settings.json', 'CLAUDE.md', 'history.jsonl'].map(n => [n, at(n), 'file']),
        ...['hooks', 'rules', 'output-styles', 'themes', 'keybindings.json'].map(n => [n, at(n), 'present']),
    ];
}

const lstat = (p) => { try { return fs.lstatSync(p); } catch { return null; } };

function link(home, name, target, how) {
    const at = path.join(home, name);
    if (how === 'present' && !fs.existsSync(target)) return null;
    if (how === 'dir') fs.mkdirSync(target, { recursive: true });
    const st = lstat(at);
    if (st && st.isSymbolicLink()) {
        if (fs.readlinkSync(at) === target) return null;
        fs.unlinkSync(at);
    } else if (st) {
        // An empty directory is one the CLI made for itself and holds nothing.
        try { fs.rmdirSync(at); } catch { return name; }
    }
    try { fs.symlinkSync(target, at); } catch (err) { if (err.code !== 'EEXIST') throw err; }
    return null;
}

/**
 * Make an account's directory ready to start a process in.
 * @returns {{home: string, kept: string[]}} `kept`: names that should be links and are not
 */
function ensure(account) {
    const home = homeOf(account);
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.chmodSync(ROOT, 0o700);
    fs.chmodSync(home, 0o700);
    const kept = shared(account.runtime).map(([n, t, how]) => link(home, n, t, how)).filter(Boolean);
    if (kept.length) console.error(`[tgxcode] ${home} has its own ${kept.join(', ')}; not shared with other accounts`);
    if (account.runtime === 'claude') {
        try { mergeMcp(home); } catch (err) {
            console.error(`[tgxcode] MCP servers not carried over to ${home}: ${err.message}`);
        }
    }
    return { home, kept };
}

// ── MCP servers ───────────────────────────────────────────────────────────

/** What this file put there last time, so that one removed at the source goes too. */
const MCP_NOTE = '.tgxcode-mcp.json';
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 500;

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

/** A JSON object, `null` when there is no file, and a throw when it cannot be read. */
function readObject(file) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw err;
    }
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${path.basename(file)} is not an object`);
    return v;
}

function writeAtomic(file, value) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
}

/** Hold the directory `claude` itself locks `.claude.json` with, or throw after half a second. */
function withLock(file, fn) {
    const lock = `${file}.lock`;
    const until = Date.now() + LOCK_WAIT_MS;
    for (;;) {
        try { fs.mkdirSync(lock); break; } catch (err) { if (err.code !== 'EEXIST') throw err; }
        const st = lstat(lock);
        if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) { try { fs.rmdirSync(lock); } catch { /* taken */ } continue; }
        if (Date.now() > until) throw new Error('its settings file is in use');
        // Synchronous because a process start is. Rarely reached: see mergeMcp.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    try { return fn(); } finally { try { fs.rmdirSync(lock); } catch { /* gone */ } }
}

/** One scope: the account's own servers, less what we copied before, plus what the source has now. */
function mergeScope(own, copied, source) {
    const out = { ...obj(own) };
    for (const name of Array.isArray(copied) ? copied : []) delete out[name];
    return { ...out, ...obj(source) };
}

/**
 * The next `.claude.json` and note, or null when nothing would change. Pure. Only
 * `mcpServers` and `projects[*].mcpServers` are ever different in what comes back.
 */
function nextMcp(source, own, note) {
    const src = obj(source);
    const cur = obj(own);
    const was = obj(note);
    const next = { ...cur };
    const copied = { user: Object.keys(obj(src.mcpServers)), projects: {} };
    const user = mergeScope(cur.mcpServers, was.user, src.mcpServers);
    if (cur.mcpServers || Object.keys(user).length) next.mcpServers = user;

    const srcProjects = obj(src.projects);
    const wasProjects = obj(was.projects);
    const projects = { ...obj(cur.projects) };
    for (const p of new Set([...Object.keys(srcProjects), ...Object.keys(wasProjects)])) {
        const theirs = obj(obj(srcProjects[p]).mcpServers);
        if (Object.keys(theirs).length) copied.projects[p] = Object.keys(theirs);
        else if (!wasProjects[p]) continue;
        const mine = obj(projects[p]);
        const merged = mergeScope(mine.mcpServers, wasProjects[p], theirs);
        if (projects[p] || Object.keys(merged).length) projects[p] = { ...mine, mcpServers: merged };
    }
    if (cur.projects || Object.keys(projects).length) next.projects = projects;

    const same = JSON.stringify(next) === JSON.stringify(cur) && JSON.stringify(copied) === JSON.stringify(was);
    return same ? null : { next, copied };
}

/**
 * Carry the default account's MCP servers into this one's `.claude.json`. Looks first
 * without the lock, so a start with nothing to carry over takes no lock and writes
 * nothing. A file that cannot be parsed is an error and never an empty list, which
 * would take every server away.
 */
function mergeMcp(home, sourceFile = cfg.CLAUDE_JSON) {
    const source = readObject(sourceFile);
    if (!source) return false;
    const file = path.join(home, '.claude.json');
    const noteFile = path.join(home, MCP_NOTE);
    const look = () => nextMcp(source, readObject(file), readObject(noteFile));
    if (!look()) return false;
    return withLock(file, () => {
        const got = look();
        if (!got) return false;
        writeAtomic(file, got.next);
        writeAtomic(noteFile, got.copied);
        return true;
    });
}

// ── the environment ───────────────────────────────────────────────────────

/** Whether config.toml moves the databases itself, which then applies to every account. */
function movesSqlite() {
    try { return /^\s*sqlite_home\s*=/m.test(fs.readFileSync(path.join(cfg.CODEX_HOME, 'config.toml'), 'utf8')); } catch { return false; }
}

/**
 * What to lay over a child's environment so it runs as this account: `{}` for a
 * built-in one. Makes the directory ready on the way.
 */
function envFor(account) {
    if (!account || isBuiltin(account.id)) return {};
    const { home } = ensure(account);
    const env = {};
    for (const k of CREDENTIAL_ENV[account.runtime] || []) env[k] = undefined;
    if (account.runtime === 'codex') {
        env.CODEX_HOME = home;
        if (!process.env.CODEX_SQLITE_HOME && !movesSqlite()) env.CODEX_SQLITE_HOME = cfg.CODEX_HOME;
    } else {
        env.CLAUDE_CONFIG_DIR = home;
    }
    return env;
}

/** Delete an account's directory. Links are unlinked, never followed. */
function removeHome(account) {
    fs.rmSync(homeOf(account), { recursive: true, force: true });
}

module.exports = { ROOT, MCP_NOTE, homeOf, shared, ensure, envFor, removeHome, nextMcp, mergeMcp };
