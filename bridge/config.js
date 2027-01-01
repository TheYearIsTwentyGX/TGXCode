'use strict';

require('./legacy-env');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { migrateDir } = require('./legacy-dirs');

const HOME = os.homedir();

// A bridge started from inside a session that runs on an added account (an agent
// running `npm run dev`) inherits that account's directory, and would take it for the
// machine's own: its built-in account, its settings, its Codex threads. Dropped here,
// before anything below reads them. By shape and not by comparing with ACCOUNTS_DIR,
// because such a bridge often has a state directory of its own. A directory the user
// chose themselves does not look like this and is left alone.
{
    const added = /\/tgxcode\/accounts\/(claude|codex)\/[a-z0-9]+\/?$/;
    if (added.test(process.env.CLAUDE_CONFIG_DIR || '')) delete process.env.CLAUDE_CONFIG_DIR;
    if (added.test(process.env.CODEX_HOME || '')) {
        delete process.env.CODEX_HOME;
        delete process.env.CODEX_SQLITE_HOME;
    }
}

// Claude Code keeps one directory per project here, each holding <session-id>.jsonl
const PROJECTS_DIR = process.env.TGXCODE_PROJECTS_DIR
    || path.join(HOME, '.claude', 'projects');

// Codex keeps its own home, `CODEX_HOME` (default ~/.codex), and one rollout file
// per thread under its `sessions/YYYY/MM/DD/`. Read-only to us, like ~/.claude:
// bridge/sessions.js indexes the rollouts beside Claude's transcripts, and reads a
// thread's name out of `session_index.jsonl` next to them. See
// bridge/runtimes/codex/transcript.js.
//
// A bridge whose Claude directory was pointed elsewhere with TGXCODE_PROJECTS_DIR
// is a sandbox — a test, a probe — and it does not get the real Codex threads
// mixed into it unless it asks for some: null here means "no Codex sessions".
// CODEX_HOME or TGXCODE_CODEX_SESSIONS_DIR is how it asks.
const CODEX_HOME = process.env.CODEX_HOME || path.join(HOME, '.codex');
const CODEX_SESSIONS_DIR = process.env.TGXCODE_CODEX_SESSIONS_DIR
    || (process.env.CODEX_HOME || !process.env.TGXCODE_PROJECTS_DIR
        ? path.join(CODEX_HOME, 'sessions') : null);
// Titles. Beside `sessions/` rather than inside it, so it follows that directory
// when only that one was overridden.
const CODEX_SESSION_INDEX = CODEX_SESSIONS_DIR
    ? path.join(path.dirname(CODEX_SESSIONS_DIR), 'session_index.jsonl') : null;
// Where `codex archive` moves a thread's rollout, flat, until `unarchive`.
const CODEX_ARCHIVED_DIR = CODEX_SESSIONS_DIR
    ? path.join(path.dirname(CODEX_SESSIONS_DIR), 'archived_sessions') : null;

// The checklists sessions keep, one directory each. See bridge/tasks.js.
const TASKS_DIR = process.env.TGXCODE_TASKS_DIR
    || path.join(HOME, '.claude', 'tasks');

// And one file per *running* session here, named for its pid. Read-only to us,
// like everything else under ~/.claude — see bridge/registry.js.
const REGISTRY_DIR = process.env.TGXCODE_REGISTRY_DIR
    || path.join(HOME, '.claude', 'sessions');

// Both of our own directories were named `claude-sessions` before the app was
// TGXCode. The first module to load this one moves them across and leaves a
// symlink behind — see bridge/legacy-dirs.js for why a symlink and not a copy.
const CACHE_BASE = process.env.XDG_CACHE_HOME || path.join(HOME, '.cache');
const DATA_BASE = process.env.XDG_DATA_HOME || path.join(HOME, '.local', 'share');
for (const base of [CACHE_BASE, DATA_BASE]) {
    try {
        migrateDir(path.join(base, 'claude-sessions'), path.join(base, 'tgxcode'));
    } catch (err) {
        console.error(`[tgxcode] could not move ${base}/claude-sessions: ${err.message}`);
    }
}

// Our cache lives outside ~/.claude so we never confuse Claude's own tooling.
const CACHE_DIR = path.join(CACHE_BASE, 'tgxcode');

// State the app owns, as opposed to state it merely reads. Losing the cache costs
// a rescan; losing this loses a decision the user made, so it lives under
// XDG_DATA_HOME rather than in the cache. bridge/flags.js and bridge/auth.js both
// write here and used to each define the path — one definition, so they cannot
// drift apart.
const STATE_DIR = path.join(DATA_BASE, 'tgxcode');

// One directory per added account, holding its login — see bridge/account-homes.js.
const ACCOUNTS_DIR = path.join(STATE_DIR, 'accounts');

// Where temporary chats run, a directory each — see bridge/temp-chats.js.
const TEMP_CHATS_DIR = path.join(STATE_DIR, 'temp-chats');

// The bearer token every /api/ route but /api/health requires. Created on first
// run with mode 0600; see bridge/auth.js.
const TOKEN_FILE = path.join(STATE_DIR, 'token');

// Where a project declares the commands this app will offer a button for — see
// bridge/commands.js. The shared file is checked in; the .local one is meant to
// be gitignored, and commands.js says so out loud when it is not.
const TGX_DIR = '.tgxcode';
const COMMANDS_FILE = 'commands.json';
const COMMANDS_LOCAL_FILE = 'commands.local.json';

// And where a project overrides how the app itself behaves — see bridge/prefs.js.
// Same directory and same two-file shape as the commands above, on purpose: one
// place to look, one precedence rule to remember.
const SETTINGS_FILE = 'settings.json';
const SETTINGS_LOCAL_FILE = 'settings.local.json';

// The user's own settings, as opposed to what a project declares. Deliberately
// not STATE_DIR: what lives there is state the app owns and nobody opens, and
// this is a file a person edits by hand — and the start of a directory meant to
// outlive this app's share of it.
//
// TGXCODE_PREFS_DIR stands in for the whole of `~/.tgxcode` — settings
// and `verbs/` alike — and exists so a dev bridge can press Save on the settings
// page without rewriting the user's real file. Every bridge shares this
// directory otherwise, and the obvious isolation, a different HOME, is refused
// by the worktree guard because it also moves git's config. Not XDG_CONFIG_HOME:
// the default was never under it, so honouring it would move the file for
// anyone who already has it set. Unset, nothing changes. A project's own
// `.tgxcode/` is relative to the workspace and is not affected.
const USER_TGX_DIR = process.env.TGXCODE_PREFS_DIR
    ? path.resolve(expandHome(process.env.TGXCODE_PREFS_DIR))
    : path.join(HOME, TGX_DIR);
const USER_PREFS_FILE = path.join(USER_TGX_DIR, SETTINGS_FILE);

// Claude Code's own configuration, as opposed to this app's. Everything above
// under `.tgxcode` is ours to define; these four are somebody else's file
// format that we read and, from the Settings page, write — see
// bridge/claude-config.js for the rules that come with that.
//
// `CLAUDE_DIR` is the same `.claude` the transcripts live in, and the project
// name is the same string at both levels, which is why they are constants
// rather than literals in three modules.
const CLAUDE_DIR = '.claude';
const CLAUDE_SETTINGS_FILE = 'settings.json';
const CLAUDE_SETTINGS_LOCAL_FILE = 'settings.local.json';
const USER_CLAUDE_DIR = path.join(HOME, CLAUDE_DIR);
const USER_CLAUDE_SETTINGS = path.join(USER_CLAUDE_DIR, CLAUDE_SETTINGS_FILE);

// Where Claude Code itself keeps its user-level configuration when somebody set
// `CLAUDE_CONFIG_DIR`: that directory stands in for `~/.claude`, and its
// `.claude.json` for `~/.claude.json`. Honoured only by the modules that manage
// files Claude Code reads from there (bridge/mcp-servers.js, bridge/subagents.js)
// — which is correct behaviour, and also how a test or a dev bridge points them
// at scratch files without moving HOME, which the worktree guard refuses.
// Everything else above keeps reading `~/.claude`, as it always has.
const CLAUDE_CONFIG_HOME = process.env.CLAUDE_CONFIG_DIR
    ? path.resolve(process.env.CLAUDE_CONFIG_DIR) : USER_CLAUDE_DIR;
const CLAUDE_JSON = process.env.CLAUDE_CONFIG_DIR
    ? path.join(CLAUDE_CONFIG_HOME, '.claude.json') : path.join(HOME, '.claude.json');

// Settings an administrator sets, which override every file a user can write.
// Overridable by environment for one reason only: without it the read-only
// scope is untestable, and a scope nobody can test is a scope that is wrong the
// first time somebody actually has one. Same pattern as PROJECTS_DIR above.
const MANAGED_CLAUDE_SETTINGS = process.env.TGXCODE_MANAGED_SETTINGS
    || '/etc/claude-code/managed-settings.json';

// Two files Claude Code is given rather than ones anybody edits: what the
// server has pushed, and what an organisation's policy allows. Read for
// context — "why is this not what I set?" has an answer in here sometimes —
// and never written.
const CLAUDE_REMOTE_SETTINGS = path.join(USER_CLAUDE_DIR, 'remote-settings.json');
const CLAUDE_POLICY_LIMITS = path.join(USER_CLAUDE_DIR, 'policy-limits.json');

// And the instructions, as opposed to the settings — see bridge/claude-docs.js.
// The project one sits at the root of the workspace rather than inside
// `.claude/`, which is the one place this family does not mirror the settings
// files above and is why the symlink check has a different containing
// directory for each scope.
const CLAUDE_MEMORY_FILE = 'CLAUDE.md';
const USER_CLAUDE_MEMORY = path.join(USER_CLAUDE_DIR, CLAUDE_MEMORY_FILE);
// Codex's equivalent, in CODEX_HOME and at the root of a workspace. An
// `AGENTS.override.md` beside either one is read *instead* of it.
const CODEX_MEMORY_FILE = 'AGENTS.md';
const CODEX_MEMORY_OVERRIDE = 'AGENTS.override.md';

// The words the spinner uses while a turn runs — see bridge/spinner.js. A
// directory rather than a key in the settings file: there are thousands of them
// across a hundred-odd themed groups, and one file per group is what makes
// "delete the ones I don't like" a thing you can actually do.
const VERBS_DIR = 'verbs';
const USER_VERBS_DIR = path.join(USER_TGX_DIR, VERBS_DIR);

// A run's output, kept past the end of the run so "why did it die" survives
// longer than the pane. Under the cache rather than the state directory: losing
// it costs nothing a rerun would not recover. Created 0700; the files inside are
// 0600, because a dev server prints tokens.
const RUNS_LOG_DIR = path.join(CACHE_DIR, 'runs');

// 45888 is the everyday instance — the one you leave open with real sessions in
// it. Development runs on 45899 instead (`npm run dev`), so an agent working on
// this codebase can start, restart and kill its own bridge all day without
// touching yours. Nothing here should ever default to the everyday port.
const DEFAULT_PORT = 45888;
const DEV_PORT = 45899;

const PORT = Number(process.env.TGXCODE_PORT || DEFAULT_PORT);
const IS_DEV = PORT !== DEFAULT_PORT;

// The session host — bridge/host.js, the process that holds `claude`'s pipes so a
// turn outlives a bridge restart. One per port, named for it, so a dev bridge can
// never reach the everyday instance's sessions. In STATE_DIR rather than a runtime
// directory so that a test with its own XDG_DATA_HOME gets its own host for free.
//
// TGXCODE_NO_HOST=1 spawns directly, the way everything worked before the
// host existed. The test harness sets it for the bridges it starts: they live for
// seconds on a port nobody will reuse, so a host behind one would only be a
// process holding sessions no bridge is coming back for.
const HOST_SOCKET = path.join(STATE_DIR, `host-${PORT}.sock`);
const HOST_LOG = path.join(CACHE_DIR, `host-${PORT}.log`);
const USE_HOST = process.env.TGXCODE_NO_HOST !== '1';

// The checkout this bridge is running out of.
//
// Resolved from this file rather than from cwd, because the file's location is
// what decides what gets served: server.js builds WEB_DIR from __dirname too. A
// bridge started as `node bridge/server.js` from a worktree serves that
// worktree's UI no matter where the process was launched from, and this is the
// value that says so out loud — over /api/health, so the Windows shell can check
// what it is about to adopt.
const ROOT = path.resolve(__dirname, '..');

// EnterWorktree puts every worktree under .claude/worktrees/ inside the parent
// checkout, so the path is the test. A worktree bridge is a development bridge
// whatever port it was asked for — see the refusal in server.js.
const IS_WORKTREE = `${ROOT}${path.sep}`.includes(
    `${path.sep}.claude${path.sep}worktrees${path.sep}`);

// Whether this bridge came out of the desktop app rather than a git checkout.
//
// scripts/bundle.js writes `bundle.json` beside `bridge/`: {version, commit, node}. A
// checkout never has one, so its presence is the test, and everything that needs a
// checkout asks BUNDLED: the pull before a restart (bridge/restart.js), the desktop
// shell's build (bridge/routes/bridge.js), and the shell adopting this bridge
// (app/bridge-mode.js, over /api/health). docs/plans/28-all-in-one-installer.md, D1.
//
// A file that is there and cannot be read still means bundled, with no version: the
// alternative is treating half an install as a checkout and running git on it.
const BUNDLE = (() => {
    let text;
    try { text = fs.readFileSync(path.join(ROOT, 'bundle.json'), 'utf8'); } catch (err) {
        if (err.code === 'ENOENT') return null;
        text = '';
    }
    let v = null;
    try { v = JSON.parse(text); } catch { /* damaged; see above */ }
    const str = (x) => (typeof x === 'string' && x ? x : null);
    return { version: str(v && v.version), commit: str(v && v.commit), node: str(v && v.node) };
})();
const BUNDLED = BUNDLE !== null;

// Where the bundled bridge's stable path is: `…/tgxcode/app/current`, the symlink the
// shell moves from one version's folder to the next (app/bridge-deploy.js). Anything
// written down for later, such as the quota status line in ~/.claude/settings.json,
// has to name this and not ROOT, which is one version's folder and is deleted a few
// updates later. ROOT itself when there is no such link, a bundle extracted by hand.
const STABLE_ROOT = (() => {
    if (!BUNDLED) return ROOT;
    const current = path.join(path.dirname(ROOT), 'current');
    try { return fs.statSync(path.join(current, 'bundle.json')).isFile() ? current : ROOT; } catch { return ROOT; }
})();

// The version `current` names when it is not this one: what a restart would bring back. The
// shell moves that link under a running bridge when the app updates, so it is read each time
// it is asked for (one readlink, for /api/health). Null when there is nothing newer waiting.
function bundleNext() {
    if (!BUNDLED) return null;
    try {
        const next = path.basename(fs.readlinkSync(path.join(path.dirname(ROOT), 'current')));
        return next === path.basename(ROOT) ? null : next;
    } catch { return null; }
}

// WSL runs with networkingMode=mirrored on this machine, so binding loopback is
// enough for the Windows-side Electron shell to reach us on 127.0.0.1.
//
// This never defaults to anything else, and remote access does not need it to.
// `tailscale serve` runs on the Windows host and proxies to Windows 127.0.0.1,
// which mirrored mode forwards in here — so a phone on the tailnet reaches the
// bridge while the socket stays on loopback and nothing is ever offered to the
// LAN. That matters more than usual on this machine: the home network is AT&T
// Community Wi-Fi for Apartments, a /24 shared with the building, and client
// isolation is misconfigured in both directions. See docs/remote.md.
const HOST = process.env.TGXCODE_HOST || '127.0.0.1';

// Binding a non-loopback interface is a deliberate act, so it takes two env vars
// rather than one — see the refusal in server.js. A typo in HOST should not be
// able to publish the bridge to the building.
const ALLOW_REMOTE_BIND = process.env.TGXCODE_ALLOW_REMOTE_BIND === '1';

// The distribution this bridge is running in, for the \\wsl.localhost\<distro>\...
// form of a path. Cosmetic and only that: it reaches the page in a `tgx-host` meta
// tag so a transcript can draw a file link with a Windows path in its href and
// its tooltip. The translation that is acted on is `wslpath -w` in
// bridge/explorer.js, which is the one that knows about automount.root and about
// a path that is really a Windows drive.
//
// Empty outside WSL, and empty means the UI leaves paths as plain text rather
// than guessing a share name.
const WSL_DISTRO = process.env.WSL_DISTRO_NAME || '';

// Whether a session this app starts gets the task tools back.
//
// Claude Code stopped offering them — TaskCreate/Get/Update/List and TodoWrite —
// to Opus 4.8, Sonnet 5 and every newer model, behind
// CLAUDE_CODE_ENABLE_TODO_TOOLS=1. Nothing on this machine has written a task
// list since that landed, so the conversation view's task panel and the boards'
// progress bars are both drawing a list that no longer exists.
//
// An opt-out rather than an opt-in, because the panel is on by default and a
// panel that is empty for everybody is worse than no panel at all. Set
// TGXCODE_TODO_TOOLS=0 in front of the bridge and it adds nothing.
//
// It reaches only sessions the bridge *starts* — see sessionEnv in
// bridge/runtimes/claude/process.js — and only from the next process start, so a
// session already running is unaffected. A session in somebody's own terminal
// keeps no list unless they set the variable for themselves.
const TODO_TOOLS = process.env.TGXCODE_TODO_TOOLS !== '0';

/**
 * `~` and `~/thing` mean the home directory; `~other` is somebody else's and is
 * left alone. Used for the roots below and for any path a person may have typed
 * rather than clicked — a shell expands this before the program ever sees it, so
 * a path box that does not is a box that lies about what it accepts.
 */
function expandHome(p) {
    return String(p || '').replace(/^~(?=$|\/)/, HOME);
}

// Where a session may be started, and how far /api/fs will list. Defaults to the
// home directory: without it, one authenticated call can start an agent in /etc.
// Colon-separated, like PATH.
const ALLOWED_ROOTS = (process.env.TGXCODE_ROOTS || HOME)
    .split(':').filter(Boolean).map(p => path.resolve(expandHome(p)));

// Extra browser origins allowed to call the API, for a reverse proxy on a hostname
// this code cannot guess. Loopback and *.ts.net are accepted without configuration.
const EXTRA_ORIGINS = (process.env.TGXCODE_ORIGINS || '')
    .split(',').map(s => s.trim()).filter(Boolean);

// The hostnames whose one-level subdomains `<port>.<suffix>` reach a dev server
// through bridge/preview-proxy.js — `5173.tgxcode.com`, for a phone.
//
// From configuration rather than written in, because the domain is this
// machine's and not the code's. TGXCODE_PREVIEW_PROXY_SUFFIX names them,
// comma-separated; set to empty, it turns the proxy off whatever else is set.
// Unset, the names in TGXCODE_ORIGINS are used, because that is already where
// this machine says which public hostname is its own, and an origin the bridge
// answers to is exactly the domain whose subdomains it can be reached on. IP
// addresses and `*.ts.net` names are left out: an address has no subdomains, and
// a tailnet name is already as deep as its certificate goes.
const PREVIEW_PROXY_SUFFIXES = (() => {
    const raw = process.env.TGXCODE_PREVIEW_PROXY_SUFFIX;
    const names = raw !== undefined
        ? raw.split(',')
        : EXTRA_ORIGINS.map((o) => { try { return new URL(o).hostname; } catch { return ''; } });
    return [...new Set(names.map(s => s.trim().toLowerCase().replace(/^\.+|\.+$/g, ''))
        .filter(h => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h))
        .filter(h => !/^\d{1,3}(\.\d{1,3}){3}$/.test(h) && !/\.ts\.net$/.test(h)))];
})();

// DevBrowser's control server default. It advertises a different port in
// control-server.json when 45777 is taken; devbrowser.js prefers that file.
const DEVBROWSER_DEFAULT_PORT = 45777;

// nvm-managed node means PATH differs per shell, so callers may need to override.
const CLAUDE_BIN = process.env.TGXCODE_CLAUDE_BIN || 'claude';

// Ports that are never a dev server worth offering a DevBrowser button for.
const PORT_DENYLIST = new Set([
    22, 25, 53, 80, 443, 445, 1433, 3306, 5432, 6379, 8125, 9229,
    11211, 27017, DEVBROWSER_DEFAULT_PORT, PORT,
]);

/**
 * Is this directory somewhere a session may be started, or a listing served?
 *
 * Compared after resolving, and with a separator on the end, so that `/home/dyl`
 * does not pass as being inside `/home/dylan_hays`. A root is inside itself.
 *
 * Symlinks are deliberately not resolved: `fs.realpathSync` here would reject a
 * perfectly ordinary worktree reached through a symlinked home, and the threat this
 * guards against — a caller naming /etc — does not need a symlink to try it.
 */
function withinRoots(dir) {
    if (!dir) return false;
    // Expanded here as well as at the callers, so that a route which forgets to
    // cannot accidentally widen the check: `~/x` unexpanded resolves against the
    // process cwd, which is not where the caller meant and not what will be used.
    const target = path.resolve(expandHome(dir));
    // A temporary chat's directory is the bridge's choice and not a caller's, so
    // it does not depend on the roots a caller is held to.
    return [...ALLOWED_ROOTS, TEMP_CHATS_DIR].some(root =>
        target === root || target.startsWith(root + path.sep));
}

/**
 * A path with every symlink on it resolved, including one that does not exist yet.
 *
 * `fs.realpathSync` throws ENOENT rather than answering for a path that is not
 * there, and half of what this is asked about legitimately is not — a file
 * deleted from the working tree still has a diff against HEAD. So the deepest
 * ancestor that *does* exist is resolved and the rest is re-appended, which is
 * enough: what a containment check has to defend against is a real directory on
 * the way in being a link somewhere else, and a component that does not exist
 * cannot be one.
 *
 * @returns {string|null} the resolved path, or null if it cannot be worked out
 */
function realResolve(file) {
    const parts = [];
    let head = path.resolve(file);
    for (;;) {
        try {
            head = fs.realpathSync(head);
            break;
        } catch (err) {
            if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') return null;
            const parent = path.dirname(head);
            // `/` is its own parent. Nothing on the path existed, which for an
            // absolute path should be impossible and is not worth guessing about.
            if (parent === head) return null;
            parts.unshift(path.basename(head));
            head = parent;
        }
    }
    return parts.length ? path.join(head, ...parts) : head;
}

/**
 * One of a session's own files, from a path the client sent.
 *
 * `attachmentPath` above takes the basename and rebuilds the directory, because
 * an attachment's directory is never meaningful. A source file's is, so this
 * cannot narrow the same way — and everything else it does is that function's
 * argument applied to a wider input: the path a client sends is a hint about
 * *which* file, and the answer is recomputed from a root the bridge worked out
 * for itself.
 *
 * `cfg.expandHome` is deliberately not called. The paths this receives are ones
 * the bridge handed the client a moment ago, in `/changes`; a leading `~/` in one
 * is a bug in the client, not a home directory it is entitled to.
 *
 * **Both a lexical and a resolved containment check, and the resolved one is the
 * one that matters.** `path.resolve` only rewrites text, so `..` is handled and a
 * symlink is not — and the first version of this function asked
 * `lstat(file).isSymbolicLink()`, which is the wrong question: `lstat` declines to
 * follow the *last* component only, so a leaf inside a symlinked *directory*
 * reports false and the check never ran. An agent with a shell can write
 * `ln -s / escape` into the checkout it is working in, and `escape/etc/passwd` is
 * then lexically inside the repository — which for the diff route, deliberately
 * readable remotely, would mean any file on the machine. So the real path is
 * always resolved and always compared against the real root.
 *
 * The lexical `cfg.withinRoots` stays as it was, on the unresolved path, because
 * that function resolves nothing on purpose: its subject is a directory the
 * *user* configured, and a home directory that is itself a link is the ordinary
 * case rather than an attack. Checking the resolved path against the roots as
 * well would refuse that. Containment inside the session's own repository is what
 * carries the weight here, and a repository inside the roots is inside them
 * however it is reached.
 *
 * @returns {string|null} the absolute path, or null if it is not inside `root`
 */
function sessionFilePath(root, given) {
    const raw = String(given == null ? '' : given).trim();
    if (!root || !raw) return null;
    // A NUL truncates the path at every syscall that will see it, so a name
    // carrying one is refused rather than silently meaning something shorter.
    if (raw.includes('\0')) return null;

    // An absolute `given` comes back from resolve unchanged, so this one line
    // takes both the repo-relative form the tree list uses and the absolute form
    // an edits row carries outside a repository.
    const file = path.resolve(root, raw);

    const inside = (p, base) => p === base || p.startsWith(base + path.sep);
    if (!inside(file, path.resolve(root))) return null;
    if (!withinRoots(file)) return null;

    const realRoot = realResolve(root);
    const real = realResolve(file);
    if (!realRoot || !real) return null;
    if (!inside(real, realRoot)) return null;

    return file;
}

// What /api/health and the event stream's `hello` report. A checkout has no version of
// its own (it is whatever commit is on disk), so it keeps the constant it always had.
const VERSION = (BUNDLE && BUNDLE.version) || '1.0.0';

module.exports = {
    HOME, PROJECTS_DIR, REGISTRY_DIR, CACHE_DIR, PORT, HOST, VERSION,
    ACCOUNTS_DIR, TASKS_DIR, TEMP_CHATS_DIR,
    CODEX_HOME, CODEX_SESSIONS_DIR, CODEX_SESSION_INDEX, CODEX_ARCHIVED_DIR,
    ROOT, STABLE_ROOT, IS_WORKTREE, BUNDLE, BUNDLED, bundleNext,
    STATE_DIR, TOKEN_FILE,
    TGX_DIR, COMMANDS_FILE, COMMANDS_LOCAL_FILE, RUNS_LOG_DIR,
    SETTINGS_FILE, SETTINGS_LOCAL_FILE, USER_TGX_DIR, USER_PREFS_FILE,
    CLAUDE_DIR, CLAUDE_SETTINGS_FILE, CLAUDE_SETTINGS_LOCAL_FILE,
    USER_CLAUDE_DIR, USER_CLAUDE_SETTINGS, MANAGED_CLAUDE_SETTINGS,
    CLAUDE_CONFIG_HOME, CLAUDE_JSON,
    CLAUDE_REMOTE_SETTINGS, CLAUDE_POLICY_LIMITS,
    CLAUDE_MEMORY_FILE, USER_CLAUDE_MEMORY, CODEX_MEMORY_FILE, CODEX_MEMORY_OVERRIDE,
    VERBS_DIR, USER_VERBS_DIR,
    ALLOW_REMOTE_BIND, TODO_TOOLS, ALLOWED_ROOTS, EXTRA_ORIGINS, PREVIEW_PROXY_SUFFIXES, withinRoots, expandHome,
    sessionFilePath, realResolve,
    WSL_DISTRO,
    DEFAULT_PORT, DEV_PORT, IS_DEV,
    HOST_SOCKET, HOST_LOG, USE_HOST,
    DEVBROWSER_DEFAULT_PORT, CLAUDE_BIN, PORT_DENYLIST,
};
