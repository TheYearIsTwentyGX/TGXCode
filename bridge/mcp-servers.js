'use strict';

// The MCP servers Claude Code and Codex know about: listed, added, edited,
// removed, switched off and on, imported from pasted JSON, and health-checked.
// What the MCP page is built from. docs/plans/25-mcp-and-subagents.md is the
// design note; `bridge/mcp.js` is something else — TGXCode's *own* MCP server.
//
// Decided here:
//
// - **Where each server lives.**
//
//     claude  user     CLAUDE_JSON .mcpServers                         editable
//     claude  local    CLAUDE_JSON .projects[<project>].mcpServers     editable
//     claude  project  <project>/.mcp.json .mcpServers                 editable
//     claude  plugin   <plugin>/.mcp.json, plugin.json mcpServers      read-only
//     codex   user     $CODEX_HOME/config.toml [mcp_servers]           editable
//     codex   project  a project layer's config.toml                   read-only
//
//   CLAUDE_JSON is `~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json` when
//   that is set, as Claude Code itself resolves it (bridge/config.js). Servers
//   that only `claude mcp list` knows (claude.ai connectors) come back from
//   status() as `others`, names and status only.
//
// - **Claude Code's own CLI writes Claude's servers.** `claude mcp add-json -s
//   <scope> <name> -` with the JSON on stdin, and `claude mcp remove -s <scope>
//   <name>`. Every running session rewrites `~/.claude.json` through its own
//   merge-on-save, the CLI validates an entry and owns which scope is which
//   file, and going through it keeps this right when that layout changes. The
//   JSON goes on **stdin** so a token never reaches argv, where `ps` shows it.
//   An edit is a remove and an add; when the add fails the old entry is added
//   back, so a refused edit is not a deletion.
//
// - **Except enable/disable, which no CLI covers.** `/mcp disable` writes
//   `projects[<project>].disabledMcpServers` in CLAUDE_JSON, per project, and
//   so does this — **best-effort**: the file is read, the one array changed,
//   the file's stamp compared again immediately before an atomic rename, and the
//   whole thing retried when a running `claude` got there first. A `claude`
//   that rewrites the file from a stale copy *after* that rename could still put
//   the old array back; there is no lock to take, and Claude Code's own
//   merge-on-save is what makes that unlikely, not anything here.
//
// - **Codex through its app-server** (`config/read`, `config/value/write`), the
//   way bridge/codex-config.js does it: no TOML parser here. Writes go to the
//   user's config.toml; `value: null` removes a server. That was measured
//   against a scratch CODEX_HOME on 0.172.0, not assumed.
//
// - **Secrets never leave masked.** `env` and header values, the value after an
//   arg flag that names a key/token/secret/password, a URL's password and query
//   values, and any string under a key that names a secret all come back as
//   `{masked: true, length, …}`. An edit sends that same object back (or
//   `{keep: true}`) to mean "unchanged", and the bridge substitutes the stored
//   value, so nothing a page holds is ever the secret.
//
// - **A stamp per entry**, not per file: a hash of that one entry. Claude
//   rewrites `~/.claude.json` on every start, so a file stamp would refuse every
//   save; an entry that changed under the page is a 409 with what is there now.
//
// - **Removed entries are kept**, masked nowhere because nobody is shown them:
//   `CACHE_DIR/mcp-trash/<time>-<runtime>-<scope>-<name>.json`, mode 0600.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const cfg = require('./config');
const { readJson, writeAtomic, stampNow, refuse } = require('./jsonfile');
const { withAppServer } = require('./codex/client');
const trash = require('./trash');

/** ~/.claude.json carries every project's history; 64KB is not its size. */
const CLAUDE_JSON_MAX = 32 * 1024 * 1024;
/** One server entry, as JSON. Anything bigger is not a server definition. */
const MAX_ENTRY_BYTES = 64 * 1024;
const CLI_TIMEOUT_MS = 30_000;
/** Each server gets 30 s from the CLI before it is called failed. */
const STATUS_TIMEOUT_MS = 90_000;
const STATUS_TTL_MS = 60_000;
const CODEX_TIMEOUT_MS = 20_000;
/** What `claude mcp add` accepts as a name, and what we write. */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const CLAUDE_SCOPES = ['user', 'local', 'project'];
const TRANSPORTS = ['stdio', 'http', 'sse', 'ws'];
/** A flag or key whose value is a credential. */
const SECRET_RE = /key|token|secret|passw|auth|credential|cookie|session/i;

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** Where things live, read each call so a test can point them elsewhere. */
function homes() {
    return {
        claudeJson: cfg.CLAUDE_JSON,
        claudeHome: cfg.CLAUDE_CONFIG_HOME,
        trash: path.join(cfg.CACHE_DIR, 'mcp-trash'),
    };
}

let claudeBin = () => cfg.CLAUDE_BIN;
/** For tests: run this instead of `claude`. */
function setClaudeBin(bin) { claudeBin = bin ? () => bin : () => cfg.CLAUDE_BIN; }

let codexServer = (fn) => withAppServer(fn, { timeoutMs: CODEX_TIMEOUT_MS });
/** For tests: a stand-in app-server, the shape bridge/codex-config.js takes. */
function setCodexServer(fn) { codexServer = fn || ((f) => withAppServer(f, { timeoutMs: CODEX_TIMEOUT_MS })); }

function projectDir(project) {
    if (!project || !cfg.withinRoots(project)) return null;
    return path.resolve(cfg.expandHome(project));
}

/** A short hash of one entry, its stamp. */
function entryStamp(entry) {
    if (entry === undefined || entry === null) return null;
    return crypto.createHash('sha256').update(JSON.stringify(entry)).digest('hex').slice(0, 16);
}

// ── masking ─────────────────────────────────────────────────────────────

const masked = (value, extra = {}) => ({ masked: true, length: String(value).length, ...extra });
const isKeep = (v) => isObj(v) && (v.keep === true || v.masked === true);

/** A URL with its password and query values replaced, or null if nothing is secret. */
function maskUrl(u) {
    let url;
    try { url = new URL(u); } catch { return null; }
    let changed = false;
    if (url.password) { url.password = 'xxxxx'; changed = true; }
    if (url.username && SECRET_RE.test(url.username)) { url.username = 'xxxxx'; changed = true; }
    for (const k of [...url.searchParams.keys()]) {
        url.searchParams.set(k, 'xxxxx');
        changed = true;
    }
    return changed ? url.toString().replace(/xxxxx/g, '•••') : null;
}

/** An args array with secret-looking values masked, each keeping its index. */
function maskArgs(args) {
    if (!Array.isArray(args)) return args;
    const out = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (typeof a !== 'string') { out.push(a); continue; }
        const eq = /^(--?[A-Za-z0-9_-]+)=(.*)$/s.exec(a);
        if (eq && SECRET_RE.test(eq[1])) { out.push(masked(eq[2], { index: i, prefix: `${eq[1]}=` })); continue; }
        const prev = i > 0 ? args[i - 1] : null;
        if (typeof prev === 'string' && /^--?[A-Za-z0-9_-]+$/.test(prev) && SECRET_RE.test(prev)) {
            out.push(masked(a, { index: i }));
            continue;
        }
        const url = /^[a-z]+:\/\//i.test(a) ? maskUrl(a) : null;
        out.push(url ? masked(a, { index: i, display: url }) : a);
    }
    return out;
}

/**
 * One server's configuration with every secret masked. Pure, and the only
 * thing that shapes what a client sees of an entry.
 */
function maskConfig(c) {
    if (!isObj(c)) return c;
    const out = {};
    for (const [k, v] of Object.entries(c)) {
        if ((k === 'env' || k === 'headers' || k === 'http_headers') && isObj(v)) {
            out[k] = Object.fromEntries(Object.entries(v).map(([n, val]) => [n, masked(val)]));
        } else if (k === 'args') {
            out[k] = maskArgs(v);
        } else if (k === 'url' && typeof v === 'string') {
            const m = maskUrl(v);
            out[k] = m ? masked(v, { display: m }) : v;
        } else if (typeof v === 'string' && SECRET_RE.test(k) && !/_env_var$|EnvVar$/.test(k)) {
            out[k] = masked(v);
        } else if (isObj(v)) {
            out[k] = maskConfig(v);
        } else {
            out[k] = v;
        }
    }
    return out;
}

/**
 * Put stored values back where a client sent `{keep: true}` or a masked object.
 * An args element carries the index it was masked at, so inserting an argument
 * before it does not keep the wrong one.
 */
function restore(v, old) {
    if (isKeep(v)) {
        if (old === undefined) throw refuse('invalid', 'a value was kept that is not there to keep');
        return old;
    }
    if (Array.isArray(v)) {
        return v.map((x, i) => {
            if (isKeep(x) && Number.isInteger(x.index)) return restore(x, Array.isArray(old) ? old[x.index] : undefined);
            return restore(x, Array.isArray(old) ? old[i] : undefined);
        });
    }
    if (isObj(v)) {
        const out = {};
        for (const [k, x] of Object.entries(v)) out[k] = restore(x, isObj(old) ? old[k] : undefined);
        return out;
    }
    return v;
}

/** Every secret string in a configuration, to scrub out of CLI output. */
function secretsIn(c, out = []) {
    if (!isObj(c)) return out;
    for (const [k, v] of Object.entries(c)) {
        if ((k === 'env' || k === 'headers' || k === 'http_headers') && isObj(v)) {
            for (const s of Object.values(v)) if (typeof s === 'string' && s.length >= 4) out.push(s);
        } else if (k === 'args' && Array.isArray(v)) {
            v.forEach((a, i) => {
                const m = maskArgs(v)[i];
                if (isObj(m) && typeof a === 'string' && a.length >= 4) out.push(a);
            });
        } else if (typeof v === 'string' && SECRET_RE.test(k) && v.length >= 4) out.push(v);
        else if (isObj(v)) secretsIn(v, out);
    }
    return out;
}

function scrub(text, secrets) {
    let s = String(text || '');
    for (const x of secrets) s = s.split(x).join('•••');
    return s.trim().slice(-2000);
}

// ── validation ──────────────────────────────────────────────────────────

function checkName(name) {
    if (typeof name !== 'string' || !NAME_RE.test(name)) {
        throw refuse('invalid', 'a server name is letters, digits, hyphens and underscores, up to 64');
    }
}

const stringMap = (v) => isObj(v) && Object.values(v).every(x => typeof x === 'string');

/** A Claude Code server entry, checked and given its `type`. */
function checkClaudeConfig(c) {
    if (!isObj(c)) throw refuse('invalid', 'a server is a JSON object');
    if (Buffer.byteLength(JSON.stringify(c)) > MAX_ENTRY_BYTES) throw refuse('too-large', 'that server definition is too large');
    const out = { ...c };
    if (typeof out.url === 'string' && out.url) {
        if (out.type === undefined) out.type = 'http';
        if (!['http', 'sse', 'ws'].includes(out.type)) throw refuse('invalid', 'a server with a url is http, sse or ws');
        try { new URL(out.url); } catch { throw refuse('invalid', 'the url does not parse'); }
    } else if (typeof out.command === 'string' && out.command.trim()) {
        if (out.type !== undefined && out.type !== 'stdio') throw refuse('invalid', 'a server with a command is stdio');
        out.type = 'stdio';
    } else {
        throw refuse('invalid', 'a server needs a `command` (stdio) or a `url` (http, sse, ws)');
    }
    if (out.args !== undefined && !(Array.isArray(out.args) && out.args.every(a => typeof a === 'string'))) {
        throw refuse('invalid', '`args` is a list of strings');
    }
    for (const k of ['env', 'headers']) {
        if (out[k] !== undefined && !stringMap(out[k])) throw refuse('invalid', `\`${k}\` maps names to strings`);
    }
    return out;
}

/** A Codex `[mcp_servers.<name>]` table, checked. Codex's own defaults are dropped. */
function checkCodexConfig(c) {
    if (!isObj(c)) throw refuse('invalid', 'a server is a JSON object');
    if (Buffer.byteLength(JSON.stringify(c)) > MAX_ENTRY_BYTES) throw refuse('too-large', 'that server definition is too large');
    const out = {};
    for (const [k, v] of Object.entries(c)) if (v !== null && v !== undefined && k !== 'type') out[k] = v;
    if (out.headers && !out.http_headers) { out.http_headers = out.headers; }
    delete out.headers;
    if (!(typeof out.command === 'string' && out.command.trim()) && !(typeof out.url === 'string' && out.url)) {
        throw refuse('invalid', 'a server needs a `command` or a `url`');
    }
    if (out.args !== undefined && !(Array.isArray(out.args) && out.args.every(a => typeof a === 'string'))) {
        throw refuse('invalid', '`args` is a list of strings');
    }
    for (const k of ['env', 'http_headers']) {
        if (out[k] !== undefined && !stringMap(out[k])) throw refuse('invalid', `\`${k}\` maps names to strings`);
    }
    if (out.enabled !== undefined && typeof out.enabled !== 'boolean') throw refuse('invalid', '`enabled` is true or false');
    return out;
}

const transportOf = (c) => (isObj(c) ? (c.type || (c.url ? 'http' : 'stdio')) : 'stdio');

// ── reading Claude's files ──────────────────────────────────────────────

function readClaudeJson() {
    const r = readJson(homes().claudeJson, { maxBytes: CLAUDE_JSON_MAX });
    return { data: r.data || {}, problem: r.problem };
}

/**
 * The key Claude Code files a directory's local servers and switches under in
 * CLAUDE_JSON's `projects`: the nearest directory up from it holding a `.git`,
 * and for a linked worktree the main checkout that worktree belongs to. Measured
 * with 2.1.333 — a worktree's `claude mcp add -s local` lands on the main
 * checkout's entry, and a directory under a stray empty `/tmp/.git` on `/tmp` —
 * so it is a walk for `.git`, not a question put to git.
 */
function localKey(proj) {
    if (!proj) return null;
    let d = proj;
    for (;;) {
        const g = path.join(d, '.git');
        let st = null;
        try { st = fs.statSync(g); } catch { /* keep walking */ }
        if (st && st.isDirectory()) return d;
        if (st && st.isFile()) {
            try {
                const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(g, 'utf8'));
                if (!m) return d;
                const gitdir = path.resolve(d, m[1].trim());
                let common = gitdir;
                try { common = path.resolve(gitdir, fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim()); } catch { /* not a worktree */ }
                return path.basename(common) === '.git' ? path.dirname(common) : d;
            } catch { return d; }
        }
        const up = path.dirname(d);
        if (up === d) return proj;
        d = up;
    }
}

function projectEntry(data, proj) {
    const projects = isObj(data.projects) ? data.projects : {};
    const key = localKey(proj);
    return key && isObj(projects[key]) ? projects[key] : {};
}

function readMcpJson(proj) {
    if (!proj) return { file: null, servers: {}, problem: null };
    const file = path.join(proj, '.mcp.json');
    const r = readJson(file, { maxBytes: 1024 * 1024 });
    const servers = r.data && isObj(r.data.mcpServers) ? r.data.mcpServers : {};
    return { file, servers, problem: r.problem };
}

/** Every plugin directory, installed or synced: `[dir, name]`. */
function pluginDirs() {
    const base = path.join(homes().claudeHome, 'plugins');
    const out = [];
    const seen = new Set();
    try {
        const data = JSON.parse(fs.readFileSync(path.join(base, 'installed_plugins.json'), 'utf8'));
        for (const [key, records] of Object.entries((data && data.plugins) || {})) {
            if (!Array.isArray(records)) continue;
            for (const rec of records) {
                const dir = rec && rec.installPath;
                if (!dir || seen.has(dir)) continue;
                seen.add(dir);
                out.push([dir, key.split('@')[0]]);
            }
        }
    } catch { /* no plugins */ }
    const synced = path.join(base, 'synced');
    for (const bucket of safeDirents(synced)) {
        if (!bucket.isDirectory()) continue;
        for (const p of safeDirents(path.join(synced, bucket.name))) {
            const dir = path.join(synced, bucket.name, p.name);
            if (!p.isDirectory() || seen.has(dir)) continue;
            seen.add(dir);
            out.push([dir, p.name]);
        }
    }
    return out;
}

function safeDirents(dir) {
    try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

/** The servers one plugin declares, from its `.mcp.json` and inline in plugin.json. */
function pluginServers(dir) {
    const out = {};
    const mcp = readJson(path.join(dir, '.mcp.json'), { maxBytes: 1024 * 1024 }).data;
    if (mcp) Object.assign(out, isObj(mcp.mcpServers) ? mcp.mcpServers : mcp);
    const manifest = readJson(path.join(dir, '.claude-plugin', 'plugin.json'), { maxBytes: 1024 * 1024 }).data;
    if (manifest && isObj(manifest.mcpServers)) Object.assign(out, manifest.mcpServers);
    for (const [k, v] of Object.entries(out)) if (!isObj(v)) delete out[k];
    return out;
}

function row({ runtime, scope, name, entry, file, editable, reason, plugin, disabled, statusName }) {
    return {
        id: `${runtime}:${scope}:${plugin || ''}:${name}`,
        runtime, scope, name,
        statusName: statusName || name,
        file: file || null,
        editable,
        ...(reason ? { reason } : {}),
        ...(plugin ? { plugin } : {}),
        transport: transportOf(entry),
        disabled: disabled === undefined ? null : !!disabled,
        config: maskConfig(entry),
        stamp: entryStamp(entry),
    };
}

/** Claude Code's servers for one project (or none). */
function list(project) {
    const proj = projectDir(project);
    const h = homes();
    const { data, problem } = readClaudeJson();
    const pe = projectEntry(data, proj);
    const disabledSet = new Set(Array.isArray(pe.disabledMcpServers) ? pe.disabledMcpServers : []);
    const dis = (n) => (proj ? disabledSet.has(n) : undefined);
    const servers = [];
    for (const [name, entry] of Object.entries(isObj(data.mcpServers) ? data.mcpServers : {})) {
        if (!isObj(entry)) continue;
        servers.push(row({ runtime: 'claude', scope: 'user', name, entry, file: h.claudeJson, editable: true, disabled: dis(name) }));
    }
    if (proj) {
        for (const [name, entry] of Object.entries(isObj(pe.mcpServers) ? pe.mcpServers : {})) {
            if (!isObj(entry)) continue;
            servers.push(row({ runtime: 'claude', scope: 'local', name, entry, file: h.claudeJson, editable: true, disabled: dis(name) }));
        }
    }
    const mj = readMcpJson(proj);
    for (const [name, entry] of Object.entries(mj.servers)) {
        if (!isObj(entry)) continue;
        servers.push(row({ runtime: 'claude', scope: 'project', name, entry, file: mj.file, editable: true, disabled: dis(name) }));
    }
    for (const [dir, plugin] of pluginDirs()) {
        for (const [name, entry] of Object.entries(pluginServers(dir))) {
            const statusName = `plugin:${plugin}:${name}`;
            servers.push(row({ runtime: 'claude', scope: 'plugin', name, entry, plugin, statusName,
                file: dir, editable: false, disabled: dis(statusName),
                reason: `Part of the ${plugin} plugin — the next plugin update replaces it.` }));
        }
    }
    const problems = [problem, mj.problem].filter(Boolean);
    return { project: proj, localKey: localKey(proj), claudeJson: h.claudeJson, servers, problems };
}

/** The raw entry at a Claude scope, or undefined. */
function rawClaude(scope, name, proj) {
    if (scope === 'project') return readMcpJson(proj).servers[name];
    const { data } = readClaudeJson();
    if (scope === 'user') return isObj(data.mcpServers) ? data.mcpServers[name] : undefined;
    const pe = projectEntry(data, proj);
    return isObj(pe.mcpServers) ? pe.mcpServers[name] : undefined;
}

// ── the CLI ─────────────────────────────────────────────────────────────

/**
 * The environment `claude mcp` runs in: this bridge's, less the variables that
 * say "you are a child of a Claude Code session". With them, `add-json -`
 * refuses stdin — its guard against a *model* adding a server whose JSON the
 * permission prompt would not show (2.1.333 keys it on
 * CLAUDE_CODE_CHILD_SESSION). A bridge started from a session inherits them;
 * the write here is a person's, from a form that showed them the server.
 */
function cliEnv() {
    const env = { ...process.env };
    for (const k of ['CLAUDE_CODE_CHILD_SESSION', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT',
        'CLAUDE_PID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_SESSION_ATTENDED',
        'CLAUDE_CODE_CHILD_NOTES_DIR']) delete env[k];
    return env;
}

/** Run `claude <args>`, resolving `{stdout, stderr}` or rejecting with a `cli` refusal. */
function runCli(args, { cwd, input, secrets = [], timeoutMs = CLI_TIMEOUT_MS } = {}) {
    return new Promise((resolve, reject) => {
        const child = execFile(claudeBin(), args, {
            cwd: cwd || cfg.HOME, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: cliEnv(),
        }, (err, stdout, stderr) => {
            if (err) {
                const why = err.code === 'ENOENT' ? 'the `claude` command was not found'
                    : scrub(stderr || stdout || err.message, secrets) || `claude exited ${err.code}`;
                const e = refuse(err.code === 'ENOENT' ? 'unavailable' : 'cli', `claude mcp: ${why}`);
                return reject(e);
            }
            resolve({ stdout: String(stdout), stderr: String(stderr) });
        });
        if (input !== undefined) child.stdin.end(input);
        else child.stdin.end();
    });
}

function needsProject(scope, proj) {
    if ((scope === 'local' || scope === 'project') && !proj) {
        throw refuse('invalid', `${scope} scope needs a project this bridge can read`);
    }
}

async function cliAdd(scope, name, entry, proj) {
    await runCli(['mcp', 'add-json', '-s', scope, name, '-'], {
        cwd: proj || cfg.HOME, input: JSON.stringify(entry), secrets: secretsIn(entry),
    });
}

async function cliRemove(scope, name, proj) {
    await runCli(['mcp', 'remove', '-s', scope, name], { cwd: proj || cfg.HOME });
}

function keepRemoved(runtime, scope, name, entry) {
    return trash.keepText(homes().trash, `${runtime}-${scope}-${name}.json`, `${JSON.stringify(entry, null, 2)}\n`);
}

function claudeRow(scope, name, proj) {
    return list(proj).servers.find(s => s.runtime === 'claude' && s.scope === scope && s.name === name) || null;
}

function conflict(message, current) {
    const err = refuse('conflict', message);
    err.detail = { current };
    return err;
}

// ── Claude writes ───────────────────────────────────────────────────────

async function addClaude({ scope, name, config, project }) {
    if (!CLAUDE_SCOPES.includes(scope)) throw refuse('invalid', 'scope is user, local or project');
    checkName(name);
    const proj = projectDir(project);
    needsProject(scope, proj);
    const entry = checkClaudeConfig(config);
    if (rawClaude(scope, name, proj) !== undefined) throw refuse('exists', `${name} already exists in ${scope} scope`);
    await cliAdd(scope, name, entry, proj);
    return claudeRow(scope, name, proj);
}

async function editClaude({ scope, name, newName, config, stamp, project }) {
    if (!CLAUDE_SCOPES.includes(scope)) throw refuse('invalid', 'scope is user, local or project');
    const proj = projectDir(project);
    needsProject(scope, proj);
    if (stamp === undefined) throw refuse('invalid', 'an edit needs the `stamp` it was read at');
    const old = rawClaude(scope, name, proj);
    if (old === undefined) throw conflict(`${name} was removed since it was read`, null);
    if (entryStamp(old) !== stamp) throw conflict(`${name} changed since it was read`, claudeRow(scope, name, proj));
    const target = newName || name;
    checkName(target);
    if (target !== name && rawClaude(scope, target, proj) !== undefined) {
        throw refuse('exists', `${target} already exists in ${scope} scope`);
    }
    const entry = checkClaudeConfig(restore(config, old));
    await cliRemove(scope, name, proj);
    try {
        await cliAdd(scope, target, entry, proj);
    } catch (err) {
        // Put the old one back, so a refused edit is not a deletion.
        try { await cliAdd(scope, name, old, proj); } catch (again) {
            const kept = keepRemoved('claude', scope, name, old);
            err.message += ` — and putting the old entry back failed too (${again.message}); it is saved at ${kept}`;
        }
        throw err;
    }
    return claudeRow(scope, target, proj);
}

async function removeClaude({ scope, name, stamp, project }) {
    if (!CLAUDE_SCOPES.includes(scope)) throw refuse('invalid', 'scope is user, local or project');
    const proj = projectDir(project);
    needsProject(scope, proj);
    const old = rawClaude(scope, name, proj);
    if (old === undefined) throw refuse('not-found', `${name} is not in ${scope} scope`);
    if (stamp !== undefined && stamp !== null && entryStamp(old) !== stamp) {
        throw conflict(`${name} changed since it was read`, claudeRow(scope, name, proj));
    }
    const kept = keepRemoved('claude', scope, name, old);
    await cliRemove(scope, name, proj);
    return { name, scope, trashed: kept };
}

/**
 * Change `projects[<project>].disabledMcpServers` and nothing else. Best-effort
 * against a running `claude` — the header says how far that goes.
 */
function setClaudeEnabled({ name, enabled, project }) {
    const proj = projectDir(project);
    if (!proj) throw refuse('invalid', 'Claude Code turns servers off per project: pick a project first');
    if (typeof name !== 'string' || !name || name.length > 200) throw refuse('invalid', 'name a server');
    const file = homes().claudeJson;
    for (let attempt = 0; attempt < 4; attempt++) {
        const before = stampNow(file);
        let text = '';
        let mode = 0o600;
        if (before !== null) {
            text = fs.readFileSync(file, 'utf8');
            mode = fs.statSync(file).mode & 0o777;
        }
        let data;
        try { data = text ? JSON.parse(text) : {}; } catch (err) {
            throw refuse('invalid', `${file} does not parse (${err.message}); it is not rewritten`);
        }
        if (!isObj(data)) throw refuse('invalid', `${file} is not a JSON object; it is not rewritten`);
        const key = localKey(proj);
        if (!isObj(data.projects)) data.projects = {};
        if (!isObj(data.projects[key])) data.projects[key] = {};
        const pe = data.projects[key];
        const list0 = Array.isArray(pe.disabledMcpServers) ? pe.disabledMcpServers : [];
        const has = list0.includes(name);
        if (enabled ? !has : has) return { name, enabled, changed: false };
        pe.disabledMcpServers = enabled ? list0.filter(n => n !== name) : [...list0, name];
        const out = JSON.stringify(data, null, 2) + (text.endsWith('\n') ? '\n' : '');
        // The window: compare again immediately before the rename.
        if (stampNow(file) !== before) continue;
        writeAtomic(file, out, { mode });
        return { name, enabled, changed: true };
    }
    throw refuse('conflict', 'Claude Code kept rewriting its config file; try again');
}

// ── Codex ───────────────────────────────────────────────────────────────

function sourceOf(name) {
    if (!isObj(name)) return null;
    const folder = name.dotCodexFolder ? path.join(name.dotCodexFolder, 'config.toml') : null;
    return { type: name.type || 'unknown', file: name.file || folder };
}

/** Codex's servers out of a `config/read` with layers. Pure. */
function shapeCodex(read) {
    const layers = Array.isArray(read.layers) ? read.layers : [];
    const user = layers.find(l => l.name && l.name.type === 'user' && !l.name.profile);
    const userServers = user && isObj(user.config) && isObj(user.config.mcp_servers) ? user.config.mcp_servers : {};
    const effective = isObj(read.config) && isObj(read.config.mcp_servers) ? read.config.mcp_servers : {};
    const origins = isObj(read.origins) ? read.origins : {};
    const servers = [];
    for (const [name, eff] of Object.entries(effective)) {
        if (!isObj(eff)) continue;
        const key = Object.keys(origins).find(k => k === `mcp_servers.${name}` || k.startsWith(`mcp_servers.${name}.`));
        const src = key ? sourceOf(origins[key].name) : null;
        const inUser = Object.prototype.hasOwnProperty.call(userServers, name);
        const entry = inUser ? userServers[name] : Object.fromEntries(Object.entries(eff).filter(([, v]) => v !== null));
        servers.push(row({
            runtime: 'codex', scope: inUser ? 'user' : (src && src.type) || 'project', name, entry,
            file: inUser ? (user.name.file || null) : (src && src.file) || null,
            editable: inUser,
            reason: inUser ? undefined : 'Set in a layer this page does not write (a project or managed config.toml).',
            disabled: eff.enabled === false,
        }));
    }
    return { file: (user && user.name.file) || path.join(cfg.CODEX_HOME, 'config.toml'), servers };
}

function codexRefusal(err) {
    const code = err && err.data && err.data.config_write_error_code;
    const message = String((err && err.message) || 'refused').replace(/^config\/value\/write: /, '');
    if (code === 'configValidationError' || code === 'configPathNotFound') return refuse('invalid', message);
    if (code === 'configVersionConflict') return refuse('conflict', message);
    if (code === 'configLayerReadonly') return refuse('read-only', message);
    return refuse('codex', message);
}

async function readCodexWith(rpc, proj) {
    return shapeCodex(await rpc.request('config/read', { includeLayers: true, ...(proj && { cwd: proj }) }));
}

function listCodex(project) {
    const proj = projectDir(project);
    return codexServer(rpc => readCodexWith(rpc, proj));
}

async function codexWrite(rpc, keyPath, value) {
    try {
        return await rpc.request('config/value/write', { keyPath, value, mergeStrategy: 'replace' });
    } catch (err) { throw codexRefusal(err); }
}

function codexRow(shaped, name) {
    return shaped.servers.find(s => s.name === name) || null;
}

function userCodexEntry(shaped, name) {
    const r = codexRow(shaped, name);
    return r && r.editable ? r : null;
}

/** The user layer's raw table for one server, or undefined. */
async function rawCodex(rpc, name) {
    const read = await rpc.request('config/read', { includeLayers: true });
    const layers = Array.isArray(read.layers) ? read.layers : [];
    const user = layers.find(l => l.name && l.name.type === 'user' && !l.name.profile);
    const servers = user && isObj(user.config) && isObj(user.config.mcp_servers) ? user.config.mcp_servers : {};
    return servers[name];
}

function addCodex({ name, config, project }) {
    checkName(name);
    const entry = checkCodexConfig(config);
    const proj = projectDir(project);
    return codexServer(async (rpc) => {
        if ((await rawCodex(rpc, name)) !== undefined) throw refuse('exists', `${name} already exists in config.toml`);
        await codexWrite(rpc, `mcp_servers.${name}`, entry);
        return codexRow(await readCodexWith(rpc, proj), name);
    });
}

function editCodex({ name, newName, config, stamp, project }) {
    if (stamp === undefined) throw refuse('invalid', 'an edit needs the `stamp` it was read at');
    const target = newName || name;
    checkName(target);
    const proj = projectDir(project);
    return codexServer(async (rpc) => {
        const old = await rawCodex(rpc, name);
        if (old === undefined) throw conflict(`${name} was removed since it was read`, null);
        if (entryStamp(old) !== stamp) throw conflict(`${name} changed since it was read`, userCodexEntry(await readCodexWith(rpc, proj), name));
        if (target !== name && (await rawCodex(rpc, target)) !== undefined) throw refuse('exists', `${target} already exists in config.toml`);
        const entry = checkCodexConfig(restore(config, old));
        await codexWrite(rpc, `mcp_servers.${target}`, entry);
        if (target !== name) await codexWrite(rpc, `mcp_servers.${name}`, null);
        return codexRow(await readCodexWith(rpc, proj), target);
    });
}

function removeCodex({ name, stamp }) {
    return codexServer(async (rpc) => {
        const old = await rawCodex(rpc, name);
        if (old === undefined) throw refuse('not-found', `${name} is not in config.toml`);
        if (stamp !== undefined && stamp !== null && entryStamp(old) !== stamp) throw conflict(`${name} changed since it was read`, null);
        const kept = keepRemoved('codex', 'user', name, old);
        await codexWrite(rpc, `mcp_servers.${name}`, null);
        return { name, scope: 'user', trashed: kept };
    });
}

function setCodexEnabled({ name, enabled }) {
    return codexServer(async (rpc) => {
        if ((await rawCodex(rpc, name)) === undefined) throw refuse('not-found', `${name} is not in config.toml`);
        await codexWrite(rpc, `mcp_servers.${name}.enabled`, !!enabled);
        return { name, enabled: !!enabled, changed: true };
    });
}

// ── one entry point per verb ────────────────────────────────────────────

// Per runtime, how each verb is done to its config. A runtime with no entry is
// refused by name rather than written into another runtime's file
// (docs/plans/27-gemini.md, D1). Left out, `runtime` is Claude, as it always was.
const WRITERS = {
    claude: {
        add: addClaude,
        edit(o) {
            if (o.scope === 'plugin') throw refuse('read-only', 'a plugin’s server is replaced by the next plugin update; it is not edited here');
            return editClaude(o);
        },
        remove(o) {
            if (o.scope === 'plugin') throw refuse('read-only', 'a plugin’s server is removed with the plugin');
            return removeClaude(o);
        },
        setEnabled: setClaudeEnabled,
    },
    codex: {
        add: addCodex,
        edit(o) {
            if (o.scope && o.scope !== 'user') throw refuse('read-only', 'only the user config.toml is written');
            return editCodex(o);
        },
        remove: removeCodex,
        setEnabled: setCodexEnabled,
    },
};

/** The writers for `runtime` (null or empty: Claude's), or a refusal naming it. */
function writersFor(runtime) {
    const name = runtime || 'claude';
    if (!Object.prototype.hasOwnProperty.call(WRITERS, name)) {
        throw refuse('invalid', `unknown runtime "${name}"`);
    }
    return WRITERS[name];
}

function add({ runtime = 'claude', ...o }) {
    return writersFor(runtime).add(o);
}

function edit({ runtime = 'claude', ...o }) {
    return writersFor(runtime).edit(o);
}

function remove({ runtime = 'claude', ...o }) {
    return writersFor(runtime).remove(o);
}

function setEnabled({ runtime = 'claude', ...o }) {
    const w = writersFor(runtime);
    if (typeof o.enabled !== 'boolean') throw refuse('invalid', '`enabled` is true or false');
    return w.setEnabled(o);
}

// ── import ──────────────────────────────────────────────────────────────

/**
 * The servers in a pasted object: `{mcpServers: {…}}`, a bare `{name: config}`,
 * or one config with the name given beside it.
 * @returns {{name: string, config: object}[]}
 */
function parseImport(input, name) {
    let v = input;
    if (typeof v === 'string') {
        try { v = JSON.parse(v); } catch (err) { throw refuse('invalid', `that is not JSON (${err.message})`); }
    }
    if (!isObj(v)) throw refuse('invalid', 'paste a JSON object');
    if (isObj(v.mcpServers)) v = v.mcpServers;
    else if (isObj(v.mcp_servers)) v = v.mcp_servers;
    if (typeof v.command === 'string' || typeof v.url === 'string') {
        if (!name) throw refuse('invalid', 'that is one server; give it a name');
        return [{ name, config: v }];
    }
    return Object.entries(v).map(([n, c]) => ({ name: n, config: c }));
}

/**
 * Check every pasted server and, unless `preview`, add each one. A preview
 * answers what would happen, masked; an import answers what did.
 */
async function importServers({ runtime = 'claude', scope = 'user', project, servers, name, overwrite = false, preview = false }) {
    writersFor(runtime);
    const items = parseImport(servers, name);
    if (!items.length) throw refuse('invalid', 'there are no servers in that');
    if (items.length > 50) throw refuse('too-large', 'more than 50 servers at once');
    const proj = projectDir(project);
    if (runtime === 'claude') {
        if (!CLAUDE_SCOPES.includes(scope)) throw refuse('invalid', 'scope is user, local or project');
        needsProject(scope, proj);
    }
    const existing = new Set((runtime === 'codex'
        ? (await listCodex(project)).servers.filter(s => s.editable)
        : list(project).servers.filter(s => s.scope === scope)).map(s => s.name));
    const rows = [];
    for (const it of items) {
        const r = { name: it.name, ok: true, reason: null, exists: existing.has(it.name), config: maskConfig(it.config) };
        try {
            checkName(it.name);
            if (runtime === 'codex') checkCodexConfig(it.config); else checkClaudeConfig(it.config);
            if (r.exists && !overwrite) { r.ok = false; r.reason = 'already exists'; }
        } catch (err) { r.ok = false; r.reason = err.message; }
        rows.push(r);
    }
    if (preview) return { preview: true, servers: rows };
    const added = [];
    const skipped = [];
    for (const r of rows) {
        if (!r.ok) { skipped.push({ name: r.name, reason: r.reason }); continue; }
        const config = items.find(i => i.name === r.name).config;
        try {
            if (r.exists) {
                await remove({ runtime, scope, name: r.name, project });
            }
            await add({ runtime, scope, name: r.name, config, project });
            added.push(r.name);
        } catch (err) { skipped.push({ name: r.name, reason: err.message }); }
    }
    return { added, skipped };
}

// ── status ──────────────────────────────────────────────────────────────

// Matched against the status's head only — what comes before ` — `, which is
// where the CLI puts the reason ("✘ Failed to connect — … timed out"), and a
// reason can say anything.
const STATUS_PATTERNS = [
    [/tools fetch failed/i, 'failed'],
    [/^[✔✓]|^Connected/i, 'connected'],
    [/Needs authentication/i, 'needs-auth'],
    [/Pending approval|^⏸/i, 'pending'],
    [/Disabled|^⊘/i, 'disabled'],
    [/Rejected/i, 'rejected'],
    [/Not configured/i, 'not-configured'],
    [/^[✘✗]|Failed/i, 'failed'],
];

/**
 * `claude mcp list`'s text as `{name: {status, text}}`. Pure. A name runs to
 * the first `: ` — names carry colons (`plugin:a:b`) and spaces
 * (`claude.ai Gmail`) but not that pair.
 */
function parseStatus(text) {
    const out = {};
    for (const line of String(text || '').split(/\r?\n/)) {
        const i = line.indexOf(': ');
        if (i <= 0 || /^Checking MCP/i.test(line)) continue;
        const name = line.slice(0, i).trim();
        const rest = line.slice(i + 2);
        const dash = rest.lastIndexOf(' - ');
        const said = dash >= 0 ? rest.slice(dash + 3).trim() : rest.trim();
        const head = said.split(' — ')[0];
        const hit = STATUS_PATTERNS.find(([re]) => re.test(head));
        out[name] = { status: hit ? hit[1] : 'unknown', text: said };
    }
    return out;
}

const CODEX_STATUS = {
    connected: 'connected', starting: 'pending', notStarted: 'unknown', authenticationRequired: 'needs-auth',
    failed: 'failed', cancelled: 'failed', disabled: 'disabled',
};

/** `mcpServerStatus/list` as `{name: {status, text}}`. Pure. */
function shapeCodexStatus(data) {
    const out = {};
    for (const s of (data || [])) {
        if (!s || !s.name) continue;
        let status = (s.runtimeStatus && CODEX_STATUS[s.runtimeStatus]) || 'unknown';
        if (status === 'unknown' && s.authStatus === 'notLoggedIn') status = 'needs-auth';
        if (status === 'unknown' && s.toolsError) status = 'failed';
        const tools = s.tools && typeof s.tools === 'object' ? Object.keys(s.tools).length : 0;
        out[s.name] = { status, text: s.toolsError ? String(s.toolsError).slice(0, 300) : `${tools} tool${tools === 1 ? '' : 's'} · auth ${s.authStatus || 'unknown'}` };
    }
    return out;
}

const statusCache = new Map();

/**
 * Health, by `claude mcp list` (which starts every stdio server, so only on
 * request) and Codex's `mcpServerStatus/list`. Cached a minute per project.
 */
function status(project, { refresh = false, codex = true } = {}) {
    const proj = projectDir(project);
    const key = `${proj || ''}|${codex}`;
    const hit = statusCache.get(key);
    if (hit && !refresh && (hit.pending || Date.now() - hit.at < STATUS_TTL_MS)) return hit.pending || Promise.resolve(hit.data);
    const job = (async () => {
        const out = { checkedAt: Date.now(), claude: {}, codex: {}, others: [], errors: {} };
        try {
            const r = await runCli(['mcp', 'list'], { cwd: proj || cfg.HOME, timeoutMs: STATUS_TIMEOUT_MS });
            out.claude = parseStatus(r.stdout);
        } catch (err) { out.errors.claude = err.message; }
        if (codex) {
            try {
                out.codex = await codexServer(async (rpc) => {
                    const r = await rpc.request('mcpServerStatus/list', { detail: 'toolsAndAuthOnly', limit: 200 });
                    return shapeCodexStatus(r.data);
                });
            } catch (err) { out.errors.codex = err.message; }
        }
        const known = new Set(list(project).servers.map(s => s.statusName));
        out.others = Object.entries(out.claude).filter(([n]) => !known.has(n))
            .map(([name, s]) => ({ name, ...s }));
        return out;
    })();
    statusCache.set(key, { pending: job });
    job.then(data => statusCache.set(key, { at: Date.now(), data }),
        () => statusCache.delete(key));
    return job;
}

module.exports = {
    NAME_RE, CLAUDE_SCOPES, TRANSPORTS,
    homes, setClaudeBin, setCodexServer, pluginDirs,
    list, listCodex, add, edit, remove, setEnabled, importServers, status,
    // pure, for tests
    maskConfig, restore, entryStamp, localKey, cliEnv, parseStatus, parseImport, shapeCodex, shapeCodexStatus,
    checkClaudeConfig, checkCodexConfig, secretsIn,
};
