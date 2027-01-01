'use strict';

// The bridge: an HTTP + SSE server that runs inside WSL and does all the real
// work — reading transcripts, driving `claude`, talking to DevBrowser. The
// Windows-side Electron shell is only a window pointed at this server, so the
// UI can be reloaded without rebuilding anything.
//
// Binding 127.0.0.1 is enough for the Windows side to reach us because this
// machine runs WSL with networkingMode=mirrored.

const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');

const cfg = require('./config');
const auth = require('./auth');
const { SessionIndex } = require('./sessions');
const { SpendIndex } = require('./spend-index');
const { SpendHistory } = require('./spend-history');
const { Budgets, tripText, describeLimit } = require('./budget');
const { Warmer } = require('./search-index');
const { SessionRegistry } = require('./registry');
const { RunnerPool, PERMISSION_MODES } = require('./runner');
const hostClient = require('./host-client');
const { Flags } = require('./flags');
const { Prefs, themeHtml, layoutHtml } = require('./prefs');
const { ClaudeConfig } = require('./claude-config');
const { ClaudeVersion } = require('./claude-version');
const { CodexVersion } = require('./codex/version');
const { CodexQuota } = require('./codex/quota');
const { ClaudeDocs } = require('./claude-docs');
const { CodexConfig } = require('./codex-config');
const hookLog = require('./codex/hook-log');
const { HookScripts } = require('./hook-scripts');
const { HookSources } = require('./hook-sources');
const keymap = require('./keymap');
const models = require('./models');
const { Spinner } = require('./spinner');
const { ScriptWatch } = require('./script-watch');
const { Suggestions } = require('./suggestions');
const { Drafts } = require('./drafts');
const { Later } = require('./later');
const { Standing } = require('./standing');
const { Snippets } = require('./snippets');
const { Templates } = require('./templates');
const { Schedules } = require('./schedule');
const { SlashCommandCache } = require('./slash-commands');
const brief = require('./brief');
const projectCommands = require('./commands');
const { NotificationLog, ReadState } = require('./notifications');
const { Push } = require('./push');
const { Usage } = require('./usage');
const { PaceRing } = require('./quota-pace');
const { createRules } = require('./notify-rules');
const { createRequested } = require('./requested');
const attention = require('./attention');
const { Beacon } = require('./beacon');
const { Accounts, builtinId } = require('./accounts');
const accountHomes = require('./account-homes');
const { AccountLogins } = require('./account-login');
const { AccountQuotas } = require('./account-quota');
const { KeepAwake } = require('./keepawake');
const { PhoneInstalls } = require('./phone-installs');
const { SudoAsks, sessionKey } = require('./sudo');
const { SudoVault } = require('./sudo-vault');
const sudoRoutes = require('./routes/sudo');
const secretRoutes = require('./routes/secrets');
const projectRoutes = require('./routes/projects');
const { ProjectAsks } = require('./projects');
const { SecretAsks } = require('./secrets');
const { SecretUses } = require('./secret-uses');
const devbrowser = require('./devbrowser');
const prStore = require('./pr-store');
const { Settler, mayAutoSettle, realStateDir } = require('./settle');
const { TempChats } = require('./temp-chats');
const deleteSession = require('./delete-session');
const { TerminalPool } = require('./terminal');
const { RunPool } = require('./runs');
// The sections that used to live in this file — see each one's header.
const events = require('./events');
const scheduler = require('./scheduler');
const prRefresh = require('./pr-refresh');
const prReviews = require('./pr-reviews');
const prOwners = require('./pr-owners');
const laterDelivery = require('./later-delivery');
const wakes = require('./wakes');
const prAutopilot = require('./pr-autopilot');
const { Orchestrators } = require('./orchestrators');
const devservers = require('./devservers');
const { Attempts } = require('./attempts');
const orchestration = require('./orchestration');
const { pair } = require('./pairing');
// Plumbing every route shares, and the API itself — see bridge/routes/.
const { send, NEXT } = require('./http');
const { laterPayload } = require('./routes/later');
const { resolveAttachments } = require('./routes/files');
const viewers = require('./viewers');
const previewProxy = require('./preview-proxy');

const WEB_DIR = path.join(__dirname, '..', 'web');
// The CSRF header every non-GET /api/ call must carry. The old name is still
// accepted: a packaged shell or a phone build from before the rename sends it,
// and refusing it would 403 their entire write surface.
const CLIENT_HEADERS = ['x-tgxcode-client', 'x-claude-sessions-client'];

const flags = new Flags();
const accounts = new Accounts();
const logins = new AccountLogins({ accounts });
// How the person using the app wants it to behave, from their own file and from
// whatever the project they are looking at overrides — see bridge/prefs.js.
const prefs = new Prefs();

// Claude Code's own settings, as opposed to this app's. A separate instance of
// a separate module on purpose — see the header of bridge/claude-config.js for
// the three things that stopped it being a mode of Prefs.
// `onChange` is the watch: `claude` writes these files too, and until it
// existed a panel left open only found out on its next save, when the write was
// refused with a 409. Same event as PUT /api/claude-config emits (in
// bridge/routes/settings.js), because a listener has no use for the difference
// — and see the header there for why the watch is liveness while the 409
// remains the correctness guarantee.
const claudeConfig = new ClaudeConfig({
    onChange: (e) => broadcast('claude-config', e),
});

// Claude Code's memory files, as opposed to its settings — see the header of
// bridge/claude-docs.js for why a whole text file is a different module from a
// key inside a JSON one. Codex's AGENTS.md is the same kind of thing.
const claudeDocs = new ClaudeDocs({ kinds: ['claude-md', 'agents-md'] });
// Codex's own settings and hooks, asked of Codex — see bridge/codex-config.js.
const codexConfig = new CodexConfig();

// The Hooks page's two reaches past the settings files: the scripts hooks run,
// and the hooks plugins, skills and agents bring. See the headers of
// bridge/hook-scripts.js and bridge/hook-sources.js.
const hookScripts = new HookScripts();
const hookSources = new HookSources();

// The words a turn in progress calls itself, out of the groups those settings
// enable. Shares the Prefs instance rather than making its own, so the two
// cannot read different settings out of the same file.
const spinner = new Spinner(prefs);
// What you did about a suggested follow-up — started it, or waved it away. The
// suggestion itself is in the transcript; only the decision is ours to keep.
const suggestions = new Suggestions();
// How much of the 5-hour window and the week are gone. Fed by the stream events
// the runner forwards and by whatever scripts/quota-statusline.py has harvested
// — see bridge/usage.js for why it takes two sources to answer one question.
const usage = new Usage();
// The last few readings per window, for the pace — see quotaPayload().
const paceRing = new PaceRing();
// And the thing that keeps those percentages current with no terminal open: a
// `claude` started for a few seconds and killed. Off unless the user has named
// a directory they trust — see bridge/beacon.js for why that consent is theirs
// to give rather than ours to assume.
const beacon = new Beacon();
// Holds off system sleep while an agent is working, when `power.keepAwake` says
// to. One child process is the lock — see bridge/keepawake.js, and
// evaluateKeepAwake below for what counts as working.
const keepAwake = new KeepAwake();
// Sessions set up but not started. The only store here that is not about a
// session that exists: a draft *is* a create call, held back until you press
// Start. See bridge/drafts.js.
const drafts = new Drafts();
// Messages written now and delivered to a session that already exists, at a time
// you picked. A draft is a create call held back; this is a *send* held back —
// see bridge/later.js.
const later = new Later();
// Canned messages, and the groups they are drawn in. What replaced the one
// hard-coded LGTM button on the composer — see bridge/snippets.js. Named
// `snippetStore` rather than `snippets` so that nothing here has to wonder
// whether it is looking at the store or at the array of rows the payload carries.
const snippetStore = new Snippets();
// Create calls kept for reuse, with placeholders — the Start dialog's template
// picker. See bridge/templates.js.
const templates = new Templates();
// Sessions that start on a clock. A draft that is never consumed, plus a cron
// expression, plus a gate — see bridge/schedule.js. Only the everyday instance
// fires them; the tick in bridge/scheduler.js says why.
const schedules = new Schedules();
// Sessions marked as orchestrators, their workers, and the inbox between them —
// see bridge/orchestrators.js. What acts on it is bridge/orchestration.js.
const orchestrators = new Orchestrators();
// Sessions started together on one prompt, and which of them was kept — see
// bridge/attempts.js. The rail folds each group; the janitor asks it about losers.
const attempts = new Attempts();
const index = new SessionIndex(flags);
// Tokens and API-equivalent cost out of the transcripts — see bridge/spend-index.js.
const spend = new SpendIndex({ history: new SpendHistory() });
// What unattended work may spend before it is stopped — see bridge/budget.js.
const budgets = new Budgets({
    refresh: (id) => spend.refreshSession(index, id),
    onTrip: budgetTripped,
});
const registry = new SessionRegistry();
const pool = new RunnerPool();
// A session whose runtime cannot take a message must never get a process. The
// routes refuse first and say why (`readOnly` in bridge/routes/session.js); this
// is the backstop for any path that reaches the pool without passing one of
// them. Keyed on the `send` capability, not on which runtime it is — Codex was
// refused here through Phase 2 and is not since Phase 3 gave it an adapter, and
// `pool.runtimeOf` below is what makes `ensure` start it as Codex rather than as
// `claude --resume <thread id>`.
{
    const ensure = pool.ensure.bind(pool);
    pool.ensure = (sessionId, opts) => {
        // Its process has just been stopped so that its files can go.
        if (tempChats.isDeleting(sessionId)) throw new Error('this temporary chat has been deleted');
        const summary = pool.get(sessionId) ? null : index.summary(sessionId);
        if (summary && summary.capabilities && summary.capabilities.send === false) {
            throw new Error(`this ${summary.runtime} session is read-only here; `
                + 'continue it in a terminal');
        }
        return ensure(sessionId, opts);
    };
}
// Installed Claude Code against the registry, and which live processes predate
// the installed one. See bridge/claude-version.js.
const claudeVersion = new ClaudeVersion({
    channel: () => {
        const e = claudeConfig.read(null).effective['autoUpdatesChannel'];
        return e ? e.value : null;
    },
    runners: () => pool.statuses(),
});
// The same question about Codex (bridge/codex/version.js), and what is left of
// its quota (bridge/codex/quota.js), which is only asked for where there is a
// `codex` to ask.
const codexVersion = new CodexVersion({ runners: () => pool.statuses() });
const codexQuota = new CodexQuota({ installed: async () => !!(await codexVersion.installed()) });
// Every account's meter by id: the two above for the built-in ones, and one for each
// account added since. `usage` and `codexQuota` are asked directly only for what is
// about the built-in ones.
const quotas = new AccountQuotas({ accounts, usage, codexQuota, quotaPrefs: () => quotaPrefs(),
    codexInstalled: async () => !!(await codexVersion.installed()) });
/** The account whose quota a session spends: its process's, else the one it is set to. Null when that is gone. */
function accountInUse(sessionId, runtime = null) {
    const r = pool.get(sessionId);
    if (r && r.account) return r.account;
    const s = index.summary(sessionId);
    try { return pool.accountIdOf(sessionId, runtime || (s && s.runtime) || 'claude'); } catch { return null; }
}
const terminals = new TerminalPool();
const slashCommands = new SlashCommandCache();
// State only, never bytes: a run's output goes down its own stream. This is what
// lets every open window paint a button green off one small payload.
const runs = new RunPool({ onChange: (e) => broadcast('run-changed', e) });
// APKs filed for the phone to install, and what it said about each. The event
// carries the whole record, so no client refetches — see bridge/phone-installs.js.
const phoneInstalls = new PhoneInstalls({ onChange: (r) => broadcast('phone_install', r) });
// A saved sudo password: ciphertext here, its keys only on the devices that
// approve with it — bridge/sudo-vault.js. One file per port, so a development
// bridge never reads or rewrites the everyday one's.
const sudoVault = new SudoVault({ file: path.join(cfg.STATE_DIR, 'sudo', `devices-${cfg.PORT}.json`) });
// The sudo asks waiting on a person — bridge/sudo.js. Wired to the event stream
// below, beside the permission asks it mirrors.
const sudoAsks = new SudoAsks({ allowRemote: () => sudoRoutes.settings().allowRemote,
    saved: () => sudoVault.saved });
// The secrets agents have asked for and you have not answered — bridge/secrets.js.
const secretAsks = new SecretAsks({ allowRemote: () => secretRoutes.allowRemote() });
// And the sites they want to type one into — bridge/secret-uses.js.
const secretUses = new SecretUses();
// New projects agents have asked for with create_project — bridge/projects.js.
// `pool.hasViewer` is assigned further down, so it is looked up when a hold runs out.
const projectAsks = new ProjectAsks({ hasViewer: (id) => pool.hasViewer(id) });
// Titles are copied onto an entry as it is filed, so the log still reads
// properly after a session is renamed or deleted; the test flag is asked for at
// read time, so labelling a session as scratch afterwards takes its rows out of
// the everyday window too.
const notifications = new NotificationLog({
    describe: (id) => index.summary(id),
    isTest: (id) => flags.get(id).test,
});
// What is worth a word, by category — bridge/notify-rules.js. The verdict is
// stamped on the broadcast for the page's toast and on the log row, whose `loud`
// is what push sends; so the three cannot disagree about a category.
const notifyRules = createRules({
    settings: () => prefs.forCwd().notifications,
    isWorker: (id) => orchestrators.roleOf(id) === 'worker',
    projectOf: (id) => { const s = index.summary(id); return s ? s.projectName || null : null; },
});
const askVerdict = (p) => notifyRules.verdict({ event: 'ask', sessionId: p.sessionId, askKind: p.kind || 'tool' });
// Push to a phone: the endpoints, what they are sent and when — bridge/push.js.
// Settings are read fresh each time (prefs caches on mtime), so a save in
// Settings lands without a restart, as stallAfter's does.
const push = new Push({
    file: path.join(cfg.STATE_DIR, 'push.json'),
    settings: () => prefs.forCwd().push,
    isTest: (id) => flags.get(id).test,
    delegated: (id) => pool.delegateFor(id),
    askAllowed: (id, kind) => notifyRules.verdict({ event: 'ask', sessionId: id, askKind: kind }).level !== 'never',
    describe: (id) => index.summary(id),
    isDev: cfg.IS_DEV,
    onDev: process.env.TGXCODE_PUSH_ON_DEV === '1',
});
// What of that log you have already seen — a watermark per conversation, so
// going to a chat and dealing with the thing clears its rows rather than leaving
// them counted against you. Kept here rather than in the page because two
// windows and a phone all have to agree about the badge.
const reads = new ReadState();

// Which sessions are running, from Claude Code's own registry rather than from
// how recently a file changed. The index works without it; every summary simply
// carries `live: null` and the mtime window is all anyone has to go on.
index.registry = registry;
// So a decision about a suggestion goes when its transcript does, the way a pin
// or an archive does.
index.suggestions = suggestions;
// So a session a schedule started says so, and the rail can group them. Absent,
// every summary carries `schedule: null` and nothing else changes.
index.schedules = schedules;
// So a rail row can say that a message is due here overnight. Absent, every
// summary carries `later: null` and nothing else changes.
index.later = later;
// So a summary says which session is an orchestrator and which works for one,
// and the rail can nest the workers. Absent, neither field appears.
index.orchestrators = orchestrators;
// So a server an orchestrator started in a worker's worktree is the worker's.
devservers.init({ orchestrators, summaryOf: (id) => index.summary(id) });
// So a summary says which attempt of which group it is. Absent, every summary
// carries `attempt: null`.
index.attempts = attempts;
// One line per session saying where its last turn left things, for the rail. Only
// sessions this pool runs get one — see bridge/standing.js for why, and for the
// three things that keep it from spending quota twice on the same reply.
const standing = new Standing({
    mode: () => { try { return (prefs.forCwd().standing || {}).mode; } catch { return 'model'; } },
    record: (id) => index.get(id),
    busy: (id) => { const r = pool.get(id); return !!r && r.state === 'busy'; },
    resultText: (id) => { const r = pool.get(id); return r ? r.lastResultText : null; },
    accountEnv: (id) => {
        // The line is always written by Claude, so a Codex session's comes from the
        // built-in Claude account, as it did before there were others.
        const runtime = builtinId(pool.runtimeOf(id));
        return runtime === 'claude' ? pool.accountOf(id, runtime).env : {};
    },
});
index.standing = standing;

// The /api/events stream — its connections, the two boards, the transcript
// follows and the peer list — is bridge/events.js. `clients` is its Map, shared
// by reference, so the health count and `hasViewer` below see the same one.
events.init({ index, pool, registry, onPresence: (how) => tempChats.presence(how) });
const { clients, broadcast, tickBoard } = events;
// The board carries the line too, and is only rebuilt when something asks it to.
standing.on('changed', (p) => { broadcast('standing-changed', p); tickBoard(); });

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
    // `https://5173.tgxcode.com/…` — a dev server opened on the phone. First,
    // ahead of every check below, because none of them applies: this traffic is
    // not for the bridge, carries no bridge token (it is refused if it does), and
    // never reaches the API, the static files or /pair. It has its own gate —
    // the pref, a per-port cookie, the port allowlist — in bridge/preview-proxy.js,
    // and that is the whole of what a remote caller gets on these hosts.
    const proxied = previewProxy.match(req);
    if (proxied) {
        try { return await previewProxy.handle(req, res, proxied); } catch (err) {
            console.error(`[tgxcode] preview proxy ${req.method} ${proxied.host} failed: ${err.message}`);
            if (!res.headersSent) return send(res, 502, { error: 'preview proxy failed' });
            return res.destroy();
        }
    }

    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = decodeURIComponent(url.pathname);

    // Where this request came from and whether it carries the token. One object,
    // computed once, because three separate things below need the same answer.
    const who = auth.classify(req, url);

    // Same guard DevBrowser uses: reject cross-origin callers outright. A page in
    // some other tab must not be able to drive Claude on this machine.
    const origin = req.headers.origin;
    if (origin && !isOwnOrigin(origin, req)) return send(res, 403, { error: 'forbidden origin' });

    // A name we do not answer to means somebody else's DNS is pointing at this
    // port — the rebinding case, where a page on a public hostname resolves to
    // 127.0.0.1 and then talks to us as same-origin. Only checked for remote
    // requests: a local Host is the one we already know is ours.
    if (who.remote && !isKnownHost(who.host)) {
        return send(res, 403, { error: 'unexpected host', host: who.host });
    }

    if (pathname.startsWith('/api/') && pathname !== '/api/health'
        && req.method !== 'GET' && !CLIENT_HEADERS.some(h => req.headers[h])) {
        return send(res, 403, { error: 'missing client header' });
    }

    // The sudo askpass helper. Ahead of the token on purpose: it never has the
    // token, and authenticates with its session's key instead — which the route
    // checks, along with /proc, before anything is shown. See bridge/sudo.js.
    if (pathname === '/api/sudo/ask') {
        try { return await sudoRoutes.helperAsk(req, res, who); } catch (err) {
            console.error(`[tgxcode] sudo ask failed: ${err.message}`);
            return send(res, 500, { error: 'sudo ask failed' });
        }
    }

    // The token. /api/health stays open: app/main.js pings it to decide whether a
    // bridge is up and serving the right checkout, before it could know a token,
    // and it gives away only counts and a pid. Everything else needs the token,
    // loopback included — "any process on this machine" is precisely the hole this
    // closes. A local *browser* is spared a login step by injectToken(), not by an
    // exemption here.
    if (pathname.startsWith('/api/') && pathname !== '/api/health' && !who.ok) {
        if (who.remote) {
            console.warn(`[tgxcode] rejected ${req.method} ${pathname} from `
                + `${who.peer} — no valid token`);
        }
        return send(res, 401, {
            error: 'unauthorized',
            hint: 'send the token from ~/.local/share/tgxcode/token as '
                + 'Authorization: Bearer <token>',
        });
    }

    if (who.remote && who.ok && pathname.startsWith('/api/')) logRemote(req, pathname, who);

    // Powers a phone does not get, even holding a valid token.
    if (who.remote) {
        const refusal = remoteRefusal(pathname, req.method);
        if (refusal) {
            console.warn(`[tgxcode] refused ${req.method} ${pathname} from `
                + `${who.peer} — ${refusal}`);
            return send(res, 403, { error: refusal, remote: true });
        }
    }

    // A polling client saying it is watching, so its asks are held for it rather
    // than auto-denied. Only past the token and the remote refusals above, so a
    // request that was turned away renews nothing. See bridge/viewers.js.
    if (pathname.startsWith('/api/') && who.ok && req.headers[viewers.HEADER]) {
        viewers.leases.touch(String(req.headers[viewers.HEADER]));
        // And which conversation it has open, for a temporary chat's sake.
        const reading = req.method === 'GET' && /^\/api\/sessions\/([^/]+)(\/since)?$/.exec(pathname);
        if (reading) tempChats.polled(reading[1]);
    }

    try {
        if (pathname === '/pair' || pathname === '/pair/forget') {
            return pair(req, res, url, pathname, who);
        }
        if (pathname.startsWith('/api/')) return await api(req, res, url, pathname, who);
        return serveStatic(req, res, pathname, who);
    } catch (err) {
        // The stack goes to the log, not to the client. It names paths on this
        // machine and the shape of the code, and a client can do nothing with it.
        console.error(`[tgxcode] ${req.method} ${pathname} failed:`, err.stack || err);
        send(res, 500, { error: err.message });
    }
});

/**
 * Is this origin one of ours?
 *
 * The check exists to stop a page in another tab driving Claude, and that intent is
 * what decides how far it can widen. "The origin matching the host this request was
 * addressed to" preserves it exactly: our own page, served by us, always matches,
 * and a page on any other origin never does — whatever hostname the bridge is
 * reached by. So a reverse proxy needs no configuration to work, and adds no hole.
 *
 * Loopback stays accepted outright because the Electron shell and `npm run dev`
 * reach us on 127.0.0.1 while the page may say localhost, or a different port.
 */
function isOwnOrigin(origin, req) {
    if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return true;
    if (cfg.EXTRA_ORIGINS.includes(origin)) return true;

    let host;
    try { host = new URL(origin).hostname.toLowerCase(); } catch { return false; }
    if (host === auth.effectiveHost(req)) return true;
    // Tailscale's own names, so `tailscale serve` works out of the box.
    return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/.test(host);
}

/** Hostnames this bridge will answer to when reached from off-machine. */
function isKnownHost(host) {
    if (auth.hostIsLocal(host)) return true;
    if (/\.ts\.net$/.test(host)) return true;
    // An IP address is the LAN-bind case: there is no name to spoof, so there is
    // nothing for a rebinding attack to gain.
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) return true;
    return cfg.EXTRA_ORIGINS.some((o) => {
        try { return new URL(o).hostname.toLowerCase() === host; } catch { return false; }
    });
}

/**
 * What a request from off-machine may not do, and why — or null if it may.
 *
 * The principle, from docs/plans/14-C: a phone should be able to *watch*, and to
 * answer the questions a session is blocked on. It should not be able to reach past
 * the app into the machine. So this is not a general permission system; it is a
 * short list of the routes that stop being reasonable once the caller is not in the
 * room, and every entry earns its place:
 *
 *   - **Terminals** are a raw pty. Everything else here is mediated by the app —
 *     you answer an ask, you send a prompt — but this is a shell, and a leaked
 *     token that reaches it has the machine. A phone has no use for one.
 *   - **Restarting** and **stopping a dev server** act on processes the
 *     person at the desk is using, and are trivially a denial of service from
 *     anywhere else. Restarting is the worse of the two to hand out: it ends every
 *     turn in flight and comes back running whatever is on disk.
 *   - **Reveal**, **opening a path** and **DevBrowser** drive windows on the
 *     Windows host. Opening Explorer on a desktop nobody is sitting at is at best
 *     pointless — and opening a path is the one of the three that also hands that
 *     desktop something to launch, from text a transcript happened to contain.
 *   - **Making a folder** writes to the filesystem. Note the asymmetry with the
 *     listing beside it, which stays allowed: reading the tree answers "where
 *     could a session start", and a phone may already start one. Creating a
 *     directory is reaching past the app into the machine, which is the line
 *     above — so the refusal is on the exact path, not on /api/fs.
 *   - **Saving settings** is the mkdir clause with a longer reach. It writes a
 *     file in the user's home directory, and one of the keys in it —
 *     `quota.beaconDir` — names a directory this app then starts `claude` in.
 *     Reading them stays allowed, because how somebody wants a transcript
 *     folded is not a capability.
 *   - **Runs** are a terminal wearing a config file's clothes: /api/runs/:id/input
 *     writes bytes to a pty, so the terminal clause above settles it without a
 *     new argument. Starting one is refused on the exact path, the same asymmetry
 *     as /api/fs — a phone reading what a project declares learns nothing it
 *     could not learn by reading the repo; a phone running it does not.
 *
 * Refusing at the route rather than in the UI is the point: a client not drawing a
 * button is a courtesy, and this is the rule.
 */
function remoteRefusal(pathname, method) {
    if (pathname.startsWith('/api/terminals')) {
        return 'terminals are not available remotely';
    }
    if (pathname.startsWith('/api/runs')) {
        return 'project commands can only be run from the machine they run on';
    }
    // Exact equality, not a prefix: GET /api/commands stays readable remotely.
    if (pathname === '/api/commands/run') {
        return 'project commands can only be started from the machine they run on';
    }
    // The editor, and a separate prefix rather than a path under /api/commands
    // precisely so this can be a `startsWith` while the rule above stays an
    // equality. Under that prefix the default for anything added later would be
    // *allowed*, and remembering to add a line is what this whole file is trying
    // not to depend on.
    //
    // **The GET is refused too, which is the opposite of GET /api/commands one
    // line up, and the asymmetry is real rather than caution.** What a project
    // *declares* is in its repository already and carries no `env` — that route
    // has never returned one. These files are where a person keeps
    // `{"STRIPE_KEY": "sk_live_…"}`, in a file whose whole premise is that it is
    // private, and no client off this machine configures a command that runs on
    // it. See docs/remote.md.
    if (pathname === '/api/commands-config' || pathname.startsWith('/api/commands-config/')) {
        return 'a project’s commands can only be edited on the machine they run on';
    }
    // The janitor's GET only reads, so it stays open. Removal deletes a directory
    // on this machine, which is a decision for somebody looking at it.
    if (pathname === '/api/worktrees/remove') {
        return 'worktrees can only be removed at the machine they live on';
    }
    // Running a worktree's setup step runs a command on this machine, and
    // pressing the button is what approves that command (bridge/worktree-prep.js).
    // Neither is for a caller who cannot see the machine.
    if (pathname === '/api/worktrees/setup') {
        return 'a worktree’s setup can only be run at the machine it lives on';
    }
    // Both methods and every route under it: the writes put files where a model
    // reads its instructions, the import fetches a stranger's repository onto
    // this machine, and the GETs name every path a skill lives at.
    if (pathname === '/api/skills' || pathname.startsWith('/api/skills/')) {
        return 'skills can only be managed on the machine they live on';
    }
    // The same for MCP servers — their entries hold tokens, masked or not, and a
    // write decides what every later session may run — and for subagents, whose
    // bodies are instructions a model follows.
    if (pathname === '/api/mcp-servers' || pathname.startsWith('/api/mcp-servers/')) {
        return 'MCP servers can only be managed on the machine they are configured on';
    }
    // The list stays open, with less in it (routes/accounts.js). Everything else under
    // it, renaming and removing now and signing in later, is a login on this machine.
    if (pathname.startsWith('/api/accounts') && !(pathname === '/api/accounts' && method === 'GET')) {
        return 'accounts can only be managed on the machine they are signed in on';
    }
    if (pathname === '/api/subagents' || pathname.startsWith('/api/subagents/')) {
        return 'subagents can only be managed on the machine they live on';
    }
    // Merging is a write to GitHub as the user, and nothing a phone can take back.
    // Turning autopilot on stays open; docs/remote.md says why the two differ.
    if (pathname === '/api/autopilot/merge') {
        return 'merging can only be started from the machine the pull request was raised on';
    }
    // The GET stays open: which version is installed is harmless, and a phone
    // is a reasonable place to notice sessions on an old binary.
    if (pathname === '/api/claude-version/update') {
        return 'Claude Code can only be updated on the machine it runs on';
    }
    // Both methods: the GET is the journal, which names the checkout and what a
    // restart decided about it, and there is nothing a phone does with that.
    if (pathname === '/api/restart') {
        return 'the bridge can only be restarted from the machine it runs on';
    }
    // Both methods: the GET names paths on this machine and compares against a
    // shell on its desktop, and the POST builds an installer there.
    if (pathname === '/api/shell-build' || pathname.startsWith('/api/shell-build/')) {
        return 'the desktop shell is only built and compared on the machine it runs on';
    }
    // Writes files back over a working tree on this machine. The list and the
    // preview stay open: they are reads, like GET …/diff. See bridge/checkpoints.js.
    if (/^\/api\/sessions\/[^/]+\/checkpoints\/[^/]+\/restore$/.test(pathname)) {
        return 'files can only be restored from the machine they live on';
    }
    if (pathname === '/api/devservers/stop') {
        return 'dev servers can only be stopped from the machine they run on';
    }
    // The endpoint registered here drives a page on this desktop, and the page
    // asked for opens in a window somebody is sitting at. See bridge/preview-agent.js.
    //
    // **One exception: the phone's ticket for a dev server**, POST
    // /api/preview/proxy/ticket. It drives nothing on this desktop — it mints a
    // one-use, one-minute ticket for one port that is already a detected dev
    // server or a running `web` command, and that ticket opens only that port's
    // subdomain (bridge/preview-proxy.js). The traffic on those subdomains never
    // comes through here at all: it is routed by Host before the API is reached,
    // under its own gate. Everything else under /api/preview/ — the agent
    // endpoint, open_in_preview, and the proxy's status, which lists ports for
    // Settings — stays local. docs/api.md and docs/remote.md say the same.
    if (pathname === '/api/preview/proxy/ticket' && method === 'POST') return null;
    if (pathname.startsWith('/api/preview/')) {
        return 'the browser preview is only reachable from the machine it runs on';
    }
    if (pathname.startsWith('/api/devbrowser')) {
        return 'DevBrowser is only reachable from the machine it runs on';
    }
    // Secrets: a prefix with three exceptions, so a route added under it later is
    // refused until somebody decides otherwise. The list is names and dates and
    // denying an ask grants nothing; answering one is let through to its route,
    // which has its own conditions (`secrets.allowRemote` first). Everything else
    // here carries a value or changes one. bridge/routes/secrets.js checks again.
    // See docs/remote.md.
    if (pathname === '/api/secrets' || pathname.startsWith('/api/secrets/')) {
        const open = (pathname === '/api/secrets' && method === 'GET')
            || (/^\/api\/secrets\/asks\/[^/]+\/(deny|answer)$/.test(pathname) && method === 'POST');
        if (!open) return 'secrets can only be set or read at the machine they live on';
    }
    if (/^\/api\/sessions\/[^/]+\/reveal$/.test(pathname) && method === 'POST') {
        return 'opening a folder only makes sense on the machine itself';
    }
    // The same sentence about a smaller thing, and for the same reason: what this
    // does is put a window on *this* machine's desktop, which is not somewhere a
    // phone can look. It is also the route that will run a `.ps1` in the checkout
    // if you point it at one, so being local is doing real work here and not only
    // being tidy — see the route for that.
    //
    // Note the sibling GET /api/sessions/:id/diff is deliberately *not* on this
    // list. It reads, its bytes already reach a phone through the transcript, and
    // it is scoped to the session's own repository.
    if (/^\/api\/sessions\/[^/]+\/open-file$/.test(pathname) && method === 'POST') {
        return 'opening a file only makes sense on the machine itself';
    }
    // Creating a repository under your GitHub account and pushing this
    // machine's files to it. The GETs beside it stay open: they read which
    // account gh is logged in as and what a directory is, and change nothing.
    if (pathname === '/api/github/publish') {
        return 'a repository can only be published from the machine it lives on';
    }
    // The exception among those GETs. These answer with what a repository's
    // issues say, private ones included, read through the user's own gh login
    // and charged to its API quota. Nothing off this machine asks for them.
    if (pathname === '/api/github/issues' || pathname.startsWith('/api/github/issues/')) {
        return 'a repository’s issues can only be read from the machine it lives on';
    }
    // Cloning writes a repository onto this machine's disk, under whatever
    // account gh is logged in as — the same direction of travel as publish, and
    // the same exact-equality match. `repos`, `resolve` and `clone-target` read.
    if (pathname === '/api/github/clone') {
        return 'a repository can only be cloned onto the machine it will live on';
    }
    // create_project's ask comes from an agent on this machine, and the dry run
    // names paths on it. The card's answers — the list, approve, deny — stay
    // open; approve refuses a public repository itself (bridge/routes/projects.js).
    if (pathname === '/api/projects/ask' || pathname === '/api/projects/check') {
        return 'a project can only be asked for on the machine it will live on';
    }
    // Exact equality, not a prefix: GET /api/fs stays readable remotely.
    if (pathname === '/api/fs/mkdir') {
        return 'folders can only be created on the machine they live on';
    }
    // Exact equality again, and for a second reason on top of the first: the
    // window this opens is on a desk somebody is not at, and the thing it opens
    // came out of a transcript.
    if (pathname === '/api/fs/open') {
        return 'a file can only be opened on the machine it lives on';
    }
    // Pressing a Wispr Flow chord puts keystrokes on this machine's desktop, into
    // whichever window has the focus. From anywhere else that is a keyboard
    // somebody is not at, typing into a window nobody is watching.
    if (pathname === '/api/wispr/press') {
        return 'keys can only be pressed on the machine they reach';
    }
    // Saving settings writes a file in the user's home directory, or inside a
    // checkout — the mkdir clause above, with a worse blast radius, because
    // `quota.beaconDir` names a directory this app then starts `claude` in. The
    // GET stays open: reading how somebody wants a transcript folded is not a
    // capability, and a phone has a use for the answer.
    if (pathname === '/api/prefs' && method !== 'GET') {
        return 'settings can only be saved on the machine they live on';
    }
    // Claude Code's own settings, and unlike the clause above this one has **no
    // method test**: the GET is refused too.
    //
    // The asymmetry is deliberate and is the reverse of the reasoning for
    // /api/prefs. There the GET stays open because how somebody wants a
    // transcript folded is not a capability and a phone has a use for the
    // answer. These files are the opposite on both counts — they name hook
    // commands, permission rules and the values of environment variables, and
    // no client off this machine configures the CLI — so there is nothing to
    // weigh against caution, and a leaked token should not be able to read
    // them. A prefix rather than an exact path, so anything added under
    // /api/claude-config later is refused by default rather than by being
    // remembered.
    if (pathname === '/api/claude-config' || pathname.startsWith('/api/claude-config/')) {
        return 'Claude Code’s own settings can only be read and written on the machine they live on';
    }
    // Claude Code's memory files, refused the same way and for the same reason,
    // with one addition: a project's CLAUDE.md is repository source and a user's
    // describes the machine — what is installed, which ports are in use, which
    // instance not to touch. Neither is something a client off this machine has
    // a use for, and both are worth rather more than a theme.
    //
    // A prefix with no method test, like the clause above, so anything added
    // under /api/claude-docs later is refused by default rather than by being
    // remembered.
    if (pathname === '/api/claude-docs' || pathname.startsWith('/api/claude-docs/')) {
        return 'Claude Code’s memory files can only be read and written on the machine they live on';
    }
    // Codex's config.toml and hooks, on claude-config's terms exactly: hook
    // commands, and a file that holds MCP environments and provider headers. A
    // prefix with no method test.
    if (pathname === '/api/codex-config' || pathname.startsWith('/api/codex-config/')) {
        return 'Codex’s own settings can only be read and written on the machine they live on';
    }
    // A handoff starts a turn in a session the caller is not looking at, and can
    // wake one that has no process at all. That is a reasonable thing for an
    // agent on this machine to do and not a reasonable thing to reach in for from
    // a phone: the blast radius of a leaked token would be every session on the
    // machine, each spending tokens on words nobody typed.
    // An orchestrator's own tools, and a worker's report: they start sessions in
    // fresh worktrees, answer those sessions' permission prompts and send them
    // work — the handoff clause below, several times over. Reading the payload,
    // changing its settings, dismissing an item, recording the answer to one of
    // the brief's decisions and pressing Resume stay open: a phone is a reasonable
    // place to watch an orchestrator, answer what it asked you, and restart one the
    // usage cutoff stopped. (The answer itself travels by `/send`, which a paired
    // phone may already use.)
    if (/^\/api\/sessions\/[^/]+\/orchestrator\/(spawn|next|send|answer|read|stop|close|summary)$/
        .test(pathname) || /^\/api\/sessions\/[^/]+\/report$/.test(pathname)) {
        return 'an orchestrator\u2019s tools only work on the machine its sessions run on';
    }
    if (/^\/api\/sessions\/[^/]+\/handoff$/.test(pathname) && method === 'POST') {
        return 'a session can only be handed work from the machine it runs on';
    }
    // Opening an attachment launches whatever Windows opens that kind of file with,
    // on a desktop the caller is not sitting at. Uploading one is *not* refused here,
    // though it writes into a checkout like mkdir does: a phone taking a photo has
    // nowhere else to put it. What a remote caller gets instead is a smaller cap —
    // MAX_REMOTE_ATTACHMENT_BYTES in bridge/attachments.js, applied by the upload
    // routes, which are the ones that know who is asking.
    if (/^\/api\/sessions\/[^/]+\/attachments\/open$/.test(pathname)) {
        return 'attachments can only be opened on the machine they are saved to';
    }
    // Filing an APK names a path on this machine and makes its bytes
    // downloadable from anywhere the token reaches — the agent that built it is
    // here, and so is the decision. Cancelling is the desk taking one back. The
    // list, the download, the status report and retry stay open: the phone is the
    // client this exists for.
    if (pathname === '/api/phone-installs' && method === 'POST') {
        return 'an APK can only be filed for the phone from the machine it was built on';
    }
    if (/^\/api\/phone-installs\/[^/]+\/cancel$/.test(pathname)) {
        return 'a phone install can only be cancelled from the machine that filed it';
    }
    return null;
}

/**
 * Modes a remote caller may not start a session in.
 *
 * bypassPermissions runs everything unasked, which is a reasonable thing to choose
 * deliberately while sitting in front of the machine and not a reasonable thing to
 * be one tap away from on a phone that might be in someone else's hand. dontAsk is
 * the same argument with a quieter name.
 *
 * This is a refusal rather than a silent downgrade: quietly running in a safer mode
 * than the one asked for would be its own kind of lie.
 */
const REMOTE_FORBIDDEN_MODES = new Set(['bypassPermissions', 'dontAsk']);

function modeRefusal(mode, who) {
    if (!who.remote || !REMOTE_FORBIDDEN_MODES.has(mode)) return null;
    return `${mode} cannot be started remotely — choose it at the machine itself`;
}

/**
 * A very small token bucket on session creation.
 *
 * Not a security boundary; a brake. `POST /api/sessions` spawns a process, and
 * nothing else stops a loop — or a retrying client — from spawning them as fast as
 * the machine will allow. The pool caps how many stay *live* (MAX_LIVE), which is a
 * different thing from how many get started.
 */
const CREATE_LIMIT = { max: 8, windowMs: 60_000, hits: [] };

function tooManyCreates({ reserve = 0, peek = false } = {}) {
    const now = Date.now();
    CREATE_LIMIT.hits = CREATE_LIMIT.hits.filter(t => now - t < CREATE_LIMIT.windowMs);
    // `reserve` keeps creates back for somebody pressing a button.
    //
    // This bucket is global, which was fine while every caller was a person: they
    // cannot press Start eight times a minute by accident. A scheduled sweep can
    // start a session per open pull request, and spending the whole budget on that
    // means the user's own next Start returns 429 from a limit they never touched.
    // So the sweep asks for less than the whole thing.
    if (CREATE_LIMIT.hits.length >= CREATE_LIMIT.max - reserve) return true;
    // `peek` asks without spending. This function charges a create as a side
    // effect of answering, which is fine for a route that goes on to create one —
    // but the pull-request sweep asks first, against a reserve, and then
    // `runSchedule` asks again. That charged two of the eight for every review:
    // three starts a minute instead of four, and a reserve of two that could be
    // eaten down to one. A pull request whose range would not resolve spent a hit
    // for a session that never happened.
    if (!peek) CREATE_LIMIT.hits.push(now);
    return false;
}

// ---------------------------------------------------------------------------
// Things on a clock
// ---------------------------------------------------------------------------
//
// Schedules firing (bridge/scheduler.js, with the pull-request gate's GitHub
// side in bridge/pr-gate.js), pull request status kept fresh
// (bridge/pr-refresh.js) and scheduled messages delivered
// (bridge/later-delivery.js). Each is handed the instances and the router's
// refusal rules it needs here, rather than requiring server.js back; the timers
// that drive them are still started in the listen callback at the bottom.

scheduler.init({
    schedules, pool, flags, index, notifications, filed, budgets,
    normalizeMode, modeRefusal, tooManyCreates, CREATE_LIMIT,
});
const {
    SCHEDULE_MS, SCHEDULE_ON_DEV,
    tickSchedules, recoverInterruptedReviews, noteScheduledOutcome,
} = scheduler;

prRefresh.init({
    index, pool, onChanged: () => orchestration.onPrsChanged(),
    // Schedule triggers: the repositories `pr` triggers watch are listed even
    // with no session about them, and each pass's transitions are handed over.
    extraRepos: scheduler.triggerRepos,
    onPrEvents: scheduler.onPrEvents,
});
prReviews.init({ schedules, pool, index });
prOwners.init({ index });
const { tickPrs } = prRefresh;

laterDelivery.init({
    later, index, pool, notifications, filed, laterPayload,
    normalizeMode, sessionCwd, resolveAttachments,
});
const { tickLater, recoverInterruptedLater } = laterDelivery;

// Wake-ups ride on the scheduled-message store; see bridge/wakes.js.
wakes.init({
    later, pool, index, orchestrators, prefs, sessionCwd, windowsOf: (id) => quotas.windowsOf(accountInUse(id)),
    changed: () => { broadcast('later-changed', laterPayload()); laterDelivery.armNext(); },
});

// Auto-settle and snooze — bridge/settle.js. Built here, beside the other things
// on a clock, and ticked on the schedule clock in the listen callback.
const settle = new Settler({
    flags, index, pool,
    prefs: () => prefs.forCwd().autoSettle || {},
    // Resolved from the store, never from gh: the refresher asks GitHub.
    prsFor: async (list) => {
        const { repoOfDir } = await prStore.reposFor(list);
        return new Map(list.map(s => [s.sessionId,
            prStore.forSession(s.prs, repoOfDir.get(s.cwd) || null).prs]));
    },
    notes: require('./session-notes'),
    broadcast,
    pushTail: (id, rows) => events.pushTail(id, rows),
    canSettle: mayAutoSettle({
        isDev: cfg.IS_DEV, settleOnDev: process.env.TGXCODE_SETTLE_ON_DEV === '1',
        stateDir: cfg.STATE_DIR, realStateDir: realStateDir(),
    }),
});

// Chats that delete themselves — bridge/temp-chats.js. Ticked in the listen
// callback, once the index has its first scan.
deleteSession.init({ index, later, pool, standing, terminals });
const tempChats = new TempChats({
    isFollowed: events.isFollowed,
    isWorking: (id) => {
        const r = pool.get(id);
        return !!r && (r.state === 'busy' || r.state === 'starting' || r.hasBackground
            || !!r.pendingPermission || r.queue.length > 0);
    },
    isElsewhere: (id) => !pool.get(id) && !!registry.for(id),
    runnerOf: (id) => pool.get(id) || null,
    lastActivity: (id) => {
        const s = index.summary(id);
        return (s && s.lastTs && Date.parse(s.lastTs)) || 0;
    },
    transcripts: (id) => index.filesOf(id),
    deleteSession: async (id, reason, stopped) => {
        const out = await deleteSession.deleteSession(id, { reason, stopped });
        notifications.forget(id);
        return out;
    },
    changed: () => broadcast('sessions-changed', { at: Date.now() }),
});
index.tempChats = tempChats;
pool.on('turn-complete', (r) => tempChats.replied(r.sessionId));

// PR autopilot wakes a PR's session through the same store; see
// bridge/pr-autopilot.js. Its pass runs at the end of each PR refresh.
prAutopilot.init({
    index, pool, later, sessionCwd,
    kickLater: () => tickLater().catch(err => console.error(
        `[tgxcode] autopilot delivery failed: ${err.message}`)),
    laterChanged: () => broadcast('later-changed', laterPayload()),
    notify: (entry) => filed(notifications.record(entry)),
    // A PR that needs attention, to the phone — bridge/push.js, kind `pr`.
    onWake: (w) => push.notify({ kind: 'pr', event: 'pr-wake', sessionId: w.sessionId,
        summary: `${w.key}: ${w.reasons.map(r => r.replace(/-/g, ' ')).join(', ')}`,
        key: `autopilot:${w.laterId}` }),
});

/**
 * Log a remote request, once per minute per source rather than per request.
 *
 * Plan 14-B asks for the source address of every authenticated request when the
 * bridge is reachable from off-machine. Taken literally that is a line per SSE
 * poll, which buries the one line that matters. Per source, per minute, plus every
 * write, keeps it readable and still answers "who has been talking to this bridge".
 */
const remoteSeen = new Map();
function logRemote(req, pathname, who) {
    const writes = req.method !== 'GET';
    const last = remoteSeen.get(who.peer) || 0;
    if (!writes && Date.now() - last < 60_000) return;
    remoteSeen.set(who.peer, Date.now());
    console.log(`[tgxcode] remote ${req.method} ${pathname} from ${who.peer} `
        + `via ${who.host}`);
}

// ---------------------------------------------------------------------------
// The API
// ---------------------------------------------------------------------------
//
// Every /api/ route lives in bridge/routes/, one file per family, and this is the
// whole of what is left of them here: the order they are asked in.
//
// **The order is the router.** Each module's `handle` is the `if` chain that used
// to sit in one 3,000-line function, moved verbatim, and it returns `NEXT` for a
// request that is none of its own — including one whose path it matched and whose
// method it did not, which then goes on to the modules below and finally to the
// 404, exactly as falling out of an `if` block used to. So a module earlier in
// this list can shadow a later one. Two pairs of routes overlap and their order is
// load-bearing: `sessions` (for `/api/sessions/addressable`) must come before
// `session` (`/api/sessions/:id`), and inside `suggestions` the start route comes
// before the list. Every other pair of families is disjoint — different
// `seg[1]`, or different exact paths — so where they sit relative to each other
// changes nothing.
//
// **What is not here, on purpose.** The origin and host checks, the CSRF header,
// the token and remoteRefusal() all run in the request handler above, before
// `api()` is called, and a route module never sees a request they refused. The
// rules that depend on the body rather than the path — modeRefusal(), the
// `who.remote` checks inside a route — stay textually beside the route they
// guard, in its module.
//
// **Why `init`.** The routes need the instances this file builds and owns, and
// requiring server.js back from a route module would hand it a half-filled
// exports object in the middle of this file's load. So each is given the same
// object once, here, and takes what it uses. Only things that are never
// reassigned go in it — instances, function declarations, one `const` object —
// so a module holding its own reference to one can never see a stale value. The
// one `let` a route writes, `claudeVersionSent`, is reached through a function.
const ROUTES = [
    require('./routes/events'),
    require('./routes/bridge'),
    require('./routes/settings'),
    require('./routes/notifications'),
    require('./routes/digest'),
    require('./routes/sessions'),
    require('./routes/suggestions'),
    require('./routes/drafts'),
    require('./routes/later'),
    require('./routes/snippets'),
    require('./routes/templates'),
    require('./routes/schedules'),
    require('./routes/dashboard'),
    require('./routes/search'),
    require('./routes/github'),
    require('./routes/worktrees'),
    require('./routes/pr-reviews'),
    require('./routes/autopilot'),
    require('./routes/quota'),
    require('./routes/accounts'),
    require('./routes/analytics'),
    require('./routes/orchestrators'),
    require('./routes/attempts'),
    require('./routes/checkpoints'),
    require('./routes/session'),
    require('./routes/session-workspace'),
    require('./routes/commands'),
    require('./routes/terminals'),
    require('./routes/machine'),
    require('./routes/files'),
    require('./routes/phone-installs'),
    require('./routes/preview'),
    require('./routes/skills'),
    require('./routes/mcp-servers'),
    require('./routes/subagents'),
    sudoRoutes,
    secretRoutes,
    projectRoutes,
    require('./routes/push'),
];

// Builds the full-text index in the background, a few milliseconds at a time.
// Started once the session index has its first scan. See bridge/search-index.js.
const searchWarmer = new Warmer(index.searchIndex,
    () => index.searchCandidates({ includeTest: true }));

// Notifications an agent was asked to send (notify_user) — bridge/requested.js.
// `windows` is how many open windows said they will show one (`requested` on
// POST /api/subscribe), so the tool can tell the agent where it went.
const requested = createRequested({
    notifications,
    filed,
    windows: () => [...clients.values()].filter(c => c.showsRequested).length,
    exists: (id) => !!index.summary(id),
});

// Per runtime: what reports its installed version, and its quota meter where it
// has one besides Claude's beacon. Keyed by runtime name, so a route asks
// `runtimeMeters[runtime]` rather than branching on `'codex'`.
const runtimeVersions = { claude: claudeVersion, codex: codexVersion };
const runtimeMeters = { codex: codexQuota };

const ROUTE_DEPS = {
    runtimeVersions, runtimeMeters,
    accounts, accountsMoved, quotas, logins, index, spend, searchWarmer, pool, registry, flags, prefs, claudeConfig, claudeDocs, codexConfig,
    hookScripts, hookSources,
    spinner, suggestions,
    beacon, drafts, later, standing, snippetStore, templates, schedules, claudeVersion, terminals,
    codexVersion, codexQuota, slashCommands, runs, notifications, reads, orchestrators, attempts,
    normalizeMode, modeRefusal, tooManyCreates, CREATE_LIMIT, sessionCwd,
    pushTail: (id, rows) => events.pushTail(id, rows),
    quotaPayload, quotaPrefs, runBeaconNow, markClaudeVersionSent, keepAwake, evaluateKeepAwake,
    phoneInstalls, briefFor, sudoAsks, sudoVault, secretAsks, secretUses, projectAsks, push, settle, tempChats, attentionPayload, attentionChanged, budgets, filed,
    requested,
};
for (const routes of ROUTES) if (routes.init) routes.init(ROUTE_DEPS);
previewProxy.init({ prefs, runs, index });

// WebSocket upgrades. Only the preview proxy takes them — a dev server's HMR
// socket. Anything else is closed, which is what Node did before there was a
// listener: the bridge's own streams are SSE.
server.on('upgrade', (req, socket, head) => {
    const proxied = previewProxy.match(req);
    if (!proxied) { socket.destroy(); return; }
    previewProxy.upgrade(req, socket, head, proxied).catch((err) => {
        console.error(`[tgxcode] preview proxy upgrade ${proxied.host} failed: ${err.message}`);
        socket.destroy();
    });
});

async function api(req, res, url, pathname, who) {
    const seg = pathname.split('/').filter(Boolean); // ['api', ...]
    for (const routes of ROUTES) {
        if (await routes.handle(req, res, url, pathname, seg, who) !== NEXT) return;
    }
    return send(res, 404, { error: 'no such endpoint', pathname });
}

/**
 * Where a session's process should run.
 *
 * The transcript's own cwd, unless it has since been deleted — a worktree that
 * has been landed and removed is the common case — in which case the project
 * directory it belonged to, and failing that home. Shared by the send route and
 * by /api/slash-commands so the two can never disagree about which directory a
 * session belongs to; a client cannot work this out for itself, having no way to
 * ask whether a path still exists.
 */
function sessionCwd(summary) {
    if (summary.cwd && fs.existsSync(summary.cwd)) return summary.cwd;
    if (summary.projectCwd && fs.existsSync(summary.projectCwd)) return summary.projectCwd;
    return cfg.HOME;
}

// An unrecognised mode falls back to the app's default rather than erroring: the
// mode is a knob on a request that has real work in it, and refusing the whole
// send over a typo in one field loses the message.
function normalizeMode(mode) {
    return PERMISSION_MODES.includes(mode) ? mode : 'auto';
}

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.json': 'application/json; charset=utf-8',
    '.woff2': 'font/woff2',
    // The image types the composer will accept and inline, which would otherwise
    // be served as application/octet-stream and ignored. Nothing in web/ is a
    // jpeg today; the table being one short of the set it claims to cover is the
    // kind of gap that only shows up as a broken image months later.
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
};

// The one HTML entry point. There used to be a second, `/m`, serving a
// phone-shaped page; the phone is the native Android app now and `/m` 404s like
// any other path that is not a file.
const PAGES = new Map([
    ['/', 'index.html'],
]);

function serveStatic(req, res, pathname, who) {
    const rel = PAGES.get(pathname) || pathname.replace(/^\/+/, '');
    const file = path.resolve(WEB_DIR, rel);
    if (file !== WEB_DIR && !file.startsWith(WEB_DIR + path.sep)) {
        return send(res, 403, { error: 'forbidden' });
    }
    let body;
    try { body = fs.readFileSync(file); } catch { return send(res, 404, { error: 'not found' }); }

    // Hand our own page its credentials, so opening 127.0.0.1 in a browser — or the
    // Electron shell doing the same — needs no login step. Only for a local
    // navigation to a page of ours: see auth.localPageRequest.
    //
    // Two forms, for two different jobs.
    //
    // The **cookie** is what authenticates. It means nothing in web/ has to change
    // for the UI to keep working: `fetch` defaults to credentials:'same-origin' and
    // EventSource sends same-origin cookies too, so every existing call — including
    // the two SSE streams and the service worker's, which is the one place a header
    // could not have been threaded through — carries it already. It also puts the
    // desktop on exactly the path a paired remote browser uses, not a second one.
    //
    // The **<meta> tag** is not for authentication; it is so the page can *read* the
    // token, which it needs to build the pairing URL for "Connect a phone". An
    // HttpOnly cookie is deliberately unreadable, and that is the right trade for a
    // credential — hence both.
    const headers = {
        'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
    };
    if (file.endsWith('.html')) {
        // Even same-origin: the token is in this response body, and a referrer is
        // the one way it could leave the page by accident.
        headers['Referrer-Policy'] = 'same-origin';
        if (auth.localPageRequest(req)) {
            body = Buffer.from(auth.injectToken(body.toString('utf8')), 'utf8');
            headers['Set-Cookie'] = auth.pairCookie(auth.current(), { secure: who.secure });
        }
        // Settings go to every page, local or not — they are not a credential,
        // and a remote browser renders the same transcript. In the page rather
        // than behind a fetch because the client opens a session synchronously
        // at startup: a transcript drawn before an async answer arrived would
        // stay drawn the wrong way, since nothing re-renders history.
        const userPrefs = prefs.page('');
        body = Buffer.from(auth.injectMeta(body.toString('utf8'),
            'tgx-prefs', JSON.stringify(userPrefs)), 'utf8');
        // The colour theme, on <html> itself rather than left to a module to
        // apply: modules run after the first paint, so a light theme set by
        // script would flash the dark one on every load. The id has passed
        // SHAPE in prefs.js, so it is one of five plain words.
        // The layout too, on `.app`, for the same reason (layoutHtml in prefs.js).
        const look = userPrefs.appearance || {};
        body = Buffer.from(layoutHtml(themeHtml(body.toString('utf8'), look.theme), look.layout), 'utf8');
        // The models every picker offers (bridge/models.js), for the same
        // reason: the composer's selector is painted before any fetch returns.
        body = Buffer.from(auth.injectMeta(body.toString('utf8'),
            'tgx-models', JSON.stringify(models.payload())), 'utf8');
        // The shortcut catalogue, for the same reason and one more: the first
        // key somebody presses may land before a fetch could answer, and a
        // Ctrl+3 that does nothing because the keymap has not arrived yet is
        // indistinguishable from a broken binding.
        body = Buffer.from(auth.injectMeta(body.toString('utf8'),
            'tgx-keymap', JSON.stringify(keymap.payload())), 'utf8');
        // Where this bridge's filesystem is, so a path in a transcript can be
        // drawn as a link to the Windows form of it. Local callers only, on the
        // same reasoning as `root` and `home` on /api/health: a path on this
        // machine is not something a browser off it can act on, and the route
        // that opens one refuses it anyway. A page without the tag renders paths
        // as plain text, which is the right remote answer rather than a degraded
        // one — and the same answer outside WSL, where there is no share to name.
        if (!who.remote && cfg.WSL_DISTRO) {
            body = Buffer.from(auth.injectMeta(body.toString('utf8'), 'tgx-host',
                JSON.stringify({ distro: cfg.WSL_DISTRO, home: cfg.HOME })), 'utf8');
        }
    }
    headers['Content-Length'] = body.length;

    res.writeHead(200, headers);
    res.end(body);
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

/**
 * Is anyone in a position to answer an approval for this session?
 *
 * Any live SSE client counts, not just one already following this transcript:
 * the card is a session-level thing and a window that is open can be switched to
 * it. With nothing connected there is nobody to ask, and the runner denies —
 * which is exactly what the app did before approvals existed. A polling client
 * that sends `X-TGXCode-Viewer` counts too, for thirty seconds per poll.
 */
pool.hasViewer = () => clients.size > 0 || viewers.leases.active() > 0;
// And when there is nobody, whether an ask waits for a push to bring somebody
// rather than being denied on the spot — bridge/push.js, Runner#_onAsk.
pool.askHoldMs = (id) => push.holdMs(id);
// The runtime a session the pool has not run is on, from the index — which
// knows a Codex rollout from a Claude transcript (docs/plans/23-codex.md, Phase 2).
pool.runtimeOf = (id) => {
    const s = index.summary(id);
    return (s && s.runtime) || null;
};

// Whether a session starts in Code Mode (experimental). The flag is set when the
// session is made here; the transcript's `repl-mode` marker covers one made
// anywhere else, and one whose flag another bridge's older copy of flags.json
// dropped. Asked at every spawn, because `claude` refuses to resume a Code Mode
// session without the opt-in — see sessionSettings in
// bridge/runtimes/claude/process.js.
pool.codeModeOf = (id) => {
    if (flags.get(id).codeMode) return true;
    const rec = index.get(id);
    return !!(rec && rec.meta && rec.meta.codeMode);
};

// The account a session runs on — bridge/accounts.js. `accountOf` is asked at every
// spawn and makes the account's directory ready; both throw `account-missing` for a
// session whose account was removed. `assignAccount` runs once, as a session is made,
// and writes down what it was given or the default of the day.
pool.accountIdOf = (id, runtime) => accounts.forSession(flags.get(id).account, runtime).id;
pool.accountOf = (id, runtime) => {
    const a = accounts.forSession(flags.get(id).account, runtime);
    return { id: a.id, env: accountHomes.envFor(a) };
};
pool.assignAccount = (id, runtime, asked) => {
    const a = asked ? accounts.require(asked, runtime) : accounts.defaultFor(runtime);
    if (a.id !== builtinId(runtime)) flags.set(id, { account: a.id });
};
// A sign-in moving on, without the address it is at: every window hears this.
logins.on('changed', (a) => broadcast('account-login', { id: a.id, runtime: a.runtime, state: a.state,
    accountId: a.accountId, error: a.error, code: a.code }));
logins.on('accounts', accountsMoved);
/** The list changed: say so, and in the quota payload too, which carries it. */
function accountsMoved() {
    broadcast('accounts-changed', { at: Date.now() });
    observeQuota();
}
// A session that was named by its runtime keeps the account it was started on.
pool.on('minted', ({ from, to }) => {
    const { account } = flags.get(from);
    if (account) { flags.set(to, { account }); flags.set(from, { account: null }); }
});

// And whether its script is running, which the stream never says — see
// bridge/script-watch.js. Once a second, for busy Code Mode sessions only: what a
// look costs is the bytes appended since the last one. A session that stops being
// busy, or in Code Mode, is forgotten, so the next turn starts a fresh look.
const scriptWatch = new ScriptWatch({ fileOf: (id) => {
    const rec = index.get(id);
    return (rec && rec.file) || null;
} });
const SCRIPT_HOOK_REFUSED = 'Claude Code did not run a script: in Code Mode, auto mode '
    + 'refuses a script once a hook has changed one of its calls, and TGXCode\'s secrets '
    + 'hook rewrites any Bash command that names a secret. Nothing in that script ran. '
    + 'Ask the agent to run the command through the secret-exec wrapper itself, as its '
    + 'brief says, or switch the session to Default or Accept edits, where the '
    + 'rewritten command runs.';
setInterval(() => {
    for (const [id, r] of pool.runners) {
        if (r.state !== 'busy' || !pool.codeModeOf(id)) {
            if (scriptWatch.has(id)) { scriptWatch.drop(id); r.noteScript(false); }
            continue;
        }
        let look;
        try { look = scriptWatch.poll(id, r.busySince); } catch { continue; }
        r.noteScript(look.running);
        for (const toolId of look.refused) {
            pool.emit('notice', { sessionId: id, level: 'warn', kind: 'code_mode_hook',
                toolId, text: SCRIPT_HOOK_REFUSED });
        }
    }
    for (const id of [...scriptWatch.states.keys()]) if (!pool.runners.has(id)) scriptWatch.drop(id);
}, 1000).unref();

// And what it says while it works. Every surface that shows a session working
// reads `runner.activity` off one SSE message, so deciding it here is what makes
// all of them — a phone included — agree. See bridge/spinner.js.
pool.thinking = (cwd, last) => spinner.pick(cwd, last);
pool.rerollAfter = (cwd) => spinner.rerollMs(cwd);
// How long a busy turn may say nothing before it is called stalled. Read fresh
// each time, like the beacon's interval, so a settings edit lands without a
// restart.
pool.stallAfter = (cwd) => {
    const m = prefs.forCwd(cwd).live.stalledAfterMinutes;
    return Number.isInteger(m) && m > 0 ? m * 60_000 : 0;
};
// Whether an agent's test browser draws a window. Read at each spawn, so a change
// reaches the next session started; one already running keeps its browser.
pool.agentBrowser = () => {
    try { return prefs.forCwd().agentBrowser.mode; } catch { return 'visible'; }
};
// Whether a session gets the `preview` MCP server and open_in_preview — see
// bridge/preview-mcp.js. Read at spawn for the same reason.
pool.previewControl = () => {
    try { return prefs.forCwd().preview.agentControl === true; } catch { return false; }
};
// Sudo approval — bridge/sudo.js. Read at spawn like the browser: a session
// started while it was off has no SUDO_ASKPASS, and turning it on reaches the next
// process started. Off, the env is stripped rather than left as it was.
pool.sudoAccess = (sessionId) => (sudoRoutes.settings().enabled && auth.current()
    ? { key: sessionKey(auth.current(), sessionId), port: cfg.PORT } : null);
pool.sudoAskFor = (sessionId) => sudoAsks.forSession(sessionId);
// Secrets — bridge/secrets.js. Every session gets the hook and the wrapper's port;
// what is asked for and not yet answered rides on its status like a sudo ask.
pool.secretAskFor = (sessionId) => secretAsks.forSession(sessionId);
pool.secretUseAskFor = (sessionId) => secretUses.forSession(sessionId);
// And a project create_project asked for, the same way — bridge/projects.js.
pool.projectAskFor = (sessionId) => projectAsks.forSession(sessionId);

// The agent brief — what TGXCode is and offers, appended to every session's
// system prompt at each spawn, new or resumed. See bridge/brief.js. Composed from
// the settings in force for the session's directory, the project's commands and
// its role, so a section the session cannot use is not mentioned to it.
// And whether it runs in Code Mode, where the brief speaks of scripts.
function briefFor(cwd, role = null, { codeMode = false } = {}) {
    const p = prefs.forCwd(cwd);
    let declared = null;
    try { const l = projectCommands.load(cwd); declared = l && l.commands; } catch { /* none, then */ }
    return brief.compose({ brief: p.brief,
        features: brief.featuresFor({ prefs: p, role, commands: declared, codeMode }) });
}
pool.agentBrief = (cwd, role, o) => {
    const c = briefFor(cwd, role, o);
    return c.enabled && c.text ? c.text : null;
};

// "Any agent is working": a turn of ours busy or starting, or a session in a
// terminal or another window that Claude Code's registry reports busy. The
// registry already drops an entry whose pid has gone, so a crashed terminal does
// not hold the machine awake. The pref is read here every time — forCwd() is
// cached on mtime — so turning it on or off needs no restart.
function evaluateKeepAwake() {
    let enabled = false;
    try { enabled = prefs.forCwd().power.keepAwake === true; } catch { /* default off */ }
    const ours = pool.workingCount;
    const elsewhere = registry.running()
        .filter(e => e.status === 'busy' && !pool.runners.has(e.sessionId)).length;
    const n = ours + elsewhere;
    keepAwake.update({
        enabled,
        working: n > 0,
        reason: n ? `${n} agent${n === 1 ? '' : 's'} working` : null,
    });
}
pool.on('status', evaluateKeepAwake);
registry.on('changed', evaluateKeepAwake);
// The backstop: a save that arrives on another bridge, a retry after the child
// died, and anything else that changes the answer without an event.
setInterval(evaluateKeepAwake, 30_000).unref();

index.on('changed', () => broadcast('sessions-changed', { at: Date.now() }));

// A message from another Claude session, noticed in the transcript rather than
// in a process stream — see SessionIndex#rescan for why that is the only place
// it can be noticed. Broadcast as well as logged, so a window already showing
// that conversation does not have to wait for the rail to tell it something
// happened.
index.on('peer-message', (p) => {
    broadcast('peer-message', p);
    filed(notifications.peerMessage(p));
});
// A handoff this bridge delivered. Watched in the transcript rather than reported
// by the route that sent it, for the same reason as above and one more: the route
// knows a message was queued, and this knows it arrived.
index.on('handoff', (h) => {
    broadcast('handoff', h);
    filed(notifications.handoff(h));
});
// A session starting or stopping in a terminal writes nothing to a transcript,
// so the registry is the only thing that notices — the rail would otherwise wait
// for the next thing that happened to change a file.
registry.on('changed', () => broadcast('sessions-changed', { at: Date.now() }));
// Every status carries `busySince`, which is how the log measures a turn — see
// NotificationLog#noteRunner for why the result's own duration will not do.
pool.on('status', (s) => { notifications.noteRunner(s); broadcast('runner-status', s); });
// A snoozed or auto-settled session comes back on a message, an ask or an error.
pool.on('status', (s) => settle.onStatus(s));
pool.on('turn-complete', (r) => settle.onTurn(r));
pool.on('failed', (f) => settle.onFailed(f));
for (const asks of [pool, sudoAsks, secretAsks, secretUses, projectAsks]) {
    asks.on(asks === pool ? 'permission-request' : 'ask', (p) => settle.onAsk(p));
}
// A card is answered from the board, so the board must not be up to a second
// behind on an ask appearing or being taken away.
pool.on('permission-request', (p) => {
    const v = askVerdict(p);
    broadcast('permission-request', { ...p, notify: v.level });
    filed(notifications.ask(p, v));
    tickBoard();
    attentionChanged();
});
pool.on('permission-resolved', (p) => {
    broadcast('permission-resolved', p);
    const row = notifications.resolve(p.requestId, p.outcome);
    if (row) {
        broadcast('notification-resolved',
            { id: row.id, outcome: row.outcome, outcomeAt: row.outcomeAt });
    }
    tickBoard();
    attentionChanged();
});
pool.on('notice', (n) => {
    // What `claude` says about Code Mode is also what the session's flag should
    // say. A resume refused because the session *is* in Code Mode turns the flag
    // on, so the next send passes the opt-in; any other `code-mode-opt-in`
    // notice means the session is running with the ordinary tools, and a badge
    // saying otherwise would be wrong.
    if (n.kind === 'code_mode' && n.sessionId) {
        flags.set(n.sessionId, { codeMode: n.refusal === 'not_asked_headless' });
        index.note(n.sessionId);
    }
    broadcast('notice', n);
});
// A Codex hook that failed or blocked. Codex writes nothing about it to the
// rollout, so it is kept here (bridge/codex/hook-log.js) and sent to whoever is
// following the conversation as the transcript row it will be on a re-read.
pool.on('hook-run', ({ sessionId, run, turnId }) => {
    const rec = index.get(sessionId);
    let offset = 0;
    // No file yet on a session's first turn: the start of it, then.
    try { if (rec) offset = fs.statSync(rec.file).size; } catch { /* not written yet */ }
    const event = hookLog.record(sessionId, { run, turnId, offset });
    if (event) events.pushTail(sessionId, [event]);
});
// A sudo ask goes everywhere a permission ask does — the session, Needs you, the
// Live board, the notification log — but never to an orchestrator: it is a
// model, and it has no password to give. The runner's status carries the ask
// (`sudoAsk`), so the boards learn of it by a status push like any other change.
// Nothing here ever sees a password; see SudoAsks#publicAsk.
function sudoStatus(sessionId) {
    const r = pool.get(sessionId);
    if (r) broadcast('runner-status', r.status());
    tickBoard();
}
sudoAsks.on('ask', (p) => {
    const v = askVerdict(p);
    broadcast('sudo-ask', { ...p, notify: v.level });
    filed(notifications.ask(p, v));
    sudoStatus(p.sessionId);
    attentionChanged();
});
// sudo turned down a saved password: every copy of it goes, before the ask that
// says so is published (SudoAsks emits this first), so that ask already reads
// `saved: false` if that was the only one.
sudoAsks.on('saved-failed', ({ gen }) => {
    const n = sudoVault.dropGen(gen);
    console.log(`[tgxcode] sudo: a saved password was not accepted; removed ${n} saved ${n === 1 ? 'copy' : 'copies'}`);
});
// The devices that can approve, for Settings and the phone. Ids, labels, dates
// and refusal counts: never a key, never the ciphertext.
sudoVault.on('changed', () => broadcast('sudo-devices', sudoRoutes.vaultState()));
const SUDO_OUTCOME = { approved: 'allow', denied: 'deny', cancelled: 'cancelled' };
sudoAsks.on('resolved', (p) => {
    broadcast('sudo-resolved', p);
    const row = notifications.resolve(p.requestId, SUDO_OUTCOME[p.outcome] || p.outcome);
    if (row) broadcast('notification-resolved', { id: row.id, outcome: row.outcome, outcomeAt: row.outcomeAt });
    sudoStatus(p.sessionId);
    attentionChanged();
});
// A secret ask goes the same places, for the same reasons, and never carries a
// value: there is none on it — SecretAsks#publicAsk.
secretAsks.on('ask', (p) => {
    const v = askVerdict(p);
    broadcast('secret-ask', { ...p, notify: v.level });
    filed(notifications.ask(p, v));
    sudoStatus(p.sessionId);
    attentionChanged();
});
const SECRET_OUTCOME = { saved: 'allow', denied: 'deny', cancelled: 'cancelled' };
secretAsks.on('resolved', (p) => {
    broadcast('secret-resolved', p);
    const row = notifications.resolve(p.requestId, SECRET_OUTCOME[p.outcome] || p.outcome);
    if (row) broadcast('notification-resolved', { id: row.id, outcome: row.outcome, outcomeAt: row.outcomeAt });
    sudoStatus(p.sessionId);
    attentionChanged();
});
// And a site one wants to be typed into. Names the secret and the site, no value.
secretUses.on('ask', (p) => {
    const v = askVerdict(p);
    broadcast('secret-use-ask', { ...p, notify: v.level });
    filed(notifications.ask(p, v));
    sudoStatus(p.sessionId);
    attentionChanged();
});
const SECRET_USE_OUTCOME = { allowed: 'allow', denied: 'deny', cancelled: 'cancelled' };
secretUses.on('resolved', (p) => {
    broadcast('secret-use-resolved', p);
    const row = notifications.resolve(p.requestId, SECRET_USE_OUTCOME[p.outcome] || p.outcome);
    if (row) broadcast('notification-resolved', { id: row.id, outcome: row.outcome, outcomeAt: row.outcomeAt });
    sudoStatus(p.sessionId);
    attentionChanged();
});

// A project an agent asked for goes the same places again. Its payload carries the
// seed files' text (capped in bridge/projects.js) so a card can show what would be
// written; the runner status carries the same ask without it.
projectAsks.on('ask', (p) => {
    const v = askVerdict(p);
    broadcast('project-ask', { ...p, notify: v.level });
    filed(notifications.ask(p, v));
    sudoStatus(p.sessionId);
    attentionChanged();
});
// A hold ran out with somebody watching: the deadline came off. The runner status
// carries the ask, so re-sending it is the whole announcement — nothing new to notify.
projectAsks.on('changed', (p) => {
    sudoStatus(p.sessionId);
    attentionChanged();
});
const PROJECT_OUTCOME = { created: 'allow', failed: 'allow', denied: 'deny', cancelled: 'cancelled' };
projectAsks.on('resolved', (p) => {
    broadcast('project-resolved', p);
    const row = notifications.resolve(p.requestId, PROJECT_OUTCOME[p.outcome] || p.outcome);
    if (row) broadcast('notification-resolved', { id: row.id, outcome: row.outcome, outcomeAt: row.outcomeAt });
    sudoStatus(p.sessionId);
    attentionChanged();
});

orchestration.init({
    store: orchestrators, pool, index, flags, prefs, usage, codexQuota, normalizeMode, sessionCwd, tooManyCreates,
    budgets, quotas, accountInUse,
    // A task taken back, or left behind by an orchestrator that went away,
    // becomes a draft again — and every window's board has to hear about it.
    drafts,
    draftsChanged: () => broadcast('drafts-changed', require('./routes/drafts').draftsPayload()),
    // A question an orchestrator's brief now puts to you, to the phone.
    onNewDecisions: (orchId, decisions) => {
        for (const d of decisions) {
            push.notify({ kind: 'decision', event: 'decision', sessionId: orchId,
                summary: d.text, key: `decision:${orchId}:${d.id}` });
        }
    },
});
// After orchestration.init, which replaces `pool.holdFor`: worktree prep wraps
// it, so a session's first message can wait for its worktree's setup step.
require('./worktree-prep').init({ runs, pool });
// And a session whose budget is spent holds its queue until the budget is raised
// or cleared (bridge/budget.js), saying so at most once a minute.
{
    const prev = pool.holdFor || (() => false);
    const told = new Map();
    pool.holdFor = (id, r) => {
        if (!budgets.isHeld(id)) return prev(id, r);
        const now = Date.now();
        if (now - (told.get(id) || 0) > 60_000) {
            told.set(id, now);
            const e = budgets.get(id);
            broadcast('notice', { sessionId: id, level: 'warn', kind: 'budget_held',
                text: `${tripText(e)}, so this message is held. Raise or clear the budget to send it.` });
        }
        return true;
    };
}
// Why a queue is held, in a word, for status()'s `held` — the same three holds
// as above, asked without the side effects of asking `holdFor` itself.
pool.heldWhy = (id) => (budgets.isHeld(id) ? 'budget'
    : require('./worktree-prep').isHeld(id) ? 'setup'
        : orchestration.movePending(id) ? 'move' : null);
// A worker the user steered off what it was doing: its orchestrator hears what
// was said. A steer that interrupted nothing (idle, held) was only a send.
pool.on('steered', (st) => {
    if (st.how === 'interrupted' || st.how === 'killed' || st.how === 'denied') {
        orchestration.noteSteer(st.sessionId, st.text);
    }
});
// And file checkpoints, on `prepareFor` rather than `holdFor`: the runner asks it
// only once every hold above has let the message go, so a message the budget
// holds is not snapshotted until it can go, and a message being snapshotted is
// reported as sent rather than as a queued chip. See bridge/checkpoints.js.
require('./checkpoints').wire(pool, {
    enabled: (cwd) => require('./routes/checkpoints').enabledFor(cwd),
    changed: (sessionId) => broadcast('checkpoints-changed', { sessionId }),
});
// A worker's ask goes to its orchestrator's inbox as well as to any window; the
// status listener is how an orchestrator going idle gets told what is waiting.
pool.on('permission-request', (p) => orchestration.onPermissionRequest(p));
pool.on('permission-resolved', (p) => orchestration.onPermissionResolved(p));
pool.on('status', (s) => orchestration.onStatus(s));
// A budgeted session is re-measured while it works, not only when it stops.
pool.on('status', (s) => budgets.onStatus(s));
pool.on('minted', ({ from, to }) => budgets.rekey(from, to));
// The identical `allowed` event arrives on every turn, so only a reading that
// moved is worth a broadcast — `noteRateLimit` says which.
pool.on('quota', (info, account) => {
    if (quotas.noteRateLimit(account, info)) broadcast('quota', quotaPayload());
    orchestration.checkUsage();
});

// Another runtime's windows, pushed by its live processes and, for Codex, read
// from a short-lived app-server otherwise. Each lands on its own account's meter,
// and all of them on the same `quota` event as Claude's. One with no meter here has
// its pushes dropped rather than filed under somebody else's.
pool.on('limits', (limits, runtime, account) => {
    if (runtimeMeters[runtime]) quotas.noteLimits(account, limits);
});
for (const meter of [...Object.values(runtimeMeters), quotas]) {
    meter.on('changed', () => broadcast('quota', quotaPayload()));
    // The cutoff of an orchestration that runs anything on that runtime reads its
    // windows (bridge/orchestration.js, `windowsFor`), so a new reading is a
    // moment to check it, as a Claude one is.
    meter.on('changed', () => orchestration.checkUsage());
}
// A process that found Codex signed out knows before the timer does.
pool.on('failed', (f) => {
    if (f.kind !== 'codex-signed-out') return;
    const id = accountInUse(f.sessionId);
    if (!id || id === 'codex') codexQuota.refresh();
    else quotas.refresh(id);
});

// How often to *consider* running the beacon. Not how often it runs — that is
// `quota.beaconEveryMinutes`, read fresh each time so an edit to the settings
// file lands without a restart. Checking on a shorter clock than the interval
// is what makes that possible.
const BEACON_TICK_MS = 60_000;
/** How often transcripts are read for spend with nobody asking. See below. */
const SPEND_MS = 6 * 60 * 60_000;

// A development bridge does not probe the quota, for the same reason it does
// not fire schedules: the reading is account-wide, so the everyday instance is
// the one that should own it, and a worktree bridge doing it too is an API call
// spent to measure the API calls being spent. It was also where every orphaned
// beacon came from — a dev bridge is restarted constantly and killed abruptly,
// which is exactly the shape that leaks a detached child.
const BEACON_ON_DEV = process.env.TGXCODE_BEACON_ON_DEV === '1';

/** Why the beacon is not running, for the panel to say, or null. */
function beaconSuppressed() {
    return (cfg.IS_DEV && !BEACON_ON_DEV) ? 'dev-bridge' : null;
}

// Seeded from disk rather than 0, so a restart inherits the interval instead of
// firing a run on every bridge start. See usage.beaconRanAt().
let beaconLastRunAt = (usage.beaconRanAt() || 0) * 1000;

/**
 * The quota snapshot plus what the beacon is doing about it.
 *
 * One payload rather than two routes because they answer one question between
 * them: the number, and why it is or is not moving. A panel that showed a
 * two-hour-old percentage without being able to say "the beacon is off" or
 * "every run is hitting a dialog" would be the same unexplained staleness this
 * feature exists to avoid.
 */
function quotaPayload() {
    const snap = usage.snapshot();
    let q = {};
    try { q = prefs.forCwd().quota || {}; } catch { /* defaults below */ }
    snap.beacon = {
        enabled: !!q.beacon && !!q.beaconDir,
        suppressed: beaconSuppressed(),
        dir: q.beaconDir || null,
        everyMinutes: q.beaconEveryMinutes || null,
        ...beacon.status(),
    };
    // Meters for other runtimes, keyed by runtime. A key is absent when there is
    // nothing to say, which is every machine without that CLI.
    snap.runtimes = {};
    for (const [name, meter] of Object.entries(runtimeMeters)) {
        const m = meter.snapshot();
        if (m) snap.runtimes[name] = m;
    }
    // Pace and time to limit, from the readings this bridge has seen —
    // bridge/quota-pace.js. Every window gets the field, null when there is
    // nothing honest to say yet.
    const nowSecs = snap.now;
    for (const w of snap.windows) w.pace = paceRing.paceFor(`claude:${w.type}`, w, nowSecs);
    for (const [name, m] of Object.entries(snap.runtimes)) {
        for (const w of m.windows || []) w.pace = paceRing.paceFor(`${name}:${w.type}`, w, nowSecs);
    }
    // Every account, the built-in ones included with the same windows as above.
    snap.accounts = quotas.list({ claude: snap.windows, codex: (snap.runtimes.codex && snap.runtimes.codex.windows) || [] });
    for (const a of snap.accounts) {
        if (!a.builtin) for (const w of a.windows) w.pace = paceRing.paceFor(`${a.id}:${w.type}`, w, nowSecs);
    }
    return snap;
}

// The status-line harvest changes on disk without telling anybody, so a reading
// can come and go between events. Once a minute, look; broadcast only when what
// a client would draw moved, pace included.
let quotaSaid = '';
function observeQuota() {
    const p = quotaPayload();
    const text = JSON.stringify({ w: p.windows,
        r: Object.entries(p.runtimes).map(([name, m]) => [name, m.windows || null]), a: p.accounts });
    if (quotaSaid && text !== quotaSaid) broadcast('quota', p);
    quotaSaid = text;
}

/**
 * Refresh the quota percentages, if it is time and the user asked for it.
 *
 * Deliberately quiet about failure. A beacon run that hits a dialog, or a
 * directory that was never trusted, leaves the last reading in place and the
 * pill goes on showing its age — which is the honest outcome and needs no
 * toast. The reason is kept for the panel, which is where somebody who wonders
 * why the number stopped moving will actually look.
 */
/** The user-level quota preferences, or {} if they cannot be read. */
function quotaPrefs() {
    try {
        // No cwd: the user-level file only. A project's `.tgxcode/settings.json`
        // is checked into a repository, and where this app starts Claude is not
        // a repository's decision to make.
        return prefs.forCwd().quota || {};
    } catch {
        return {};
    }
}

/**
 * One beacon run, plus the bookkeeping that has to go with any of them.
 *
 * Shared by the timer and by the Refresh button, so the two cannot drift: both
 * push the automatic interval out, and both broadcast only when the merged view
 * actually moved. A refresh that reconfirms 12% is not news to a client — though
 * its fresher timestamp is, which is why `capturedAt` counts as a change.
 */
async function runBeaconNow(dir) {
    beaconLastRunAt = Date.now();
    // Recorded before the run, not after: a run that hangs for its full ninety
    // seconds and then fails must still push the next attempt out by the
    // interval, or a broken beacon becomes a busy loop.
    usage.noteBeaconRun(Math.floor(beaconLastRunAt / 1000));

    const before = usage.snapshot();
    const out = await beacon.run(dir);
    if (out.ok) {
        // The harvester wrote a new file; usage.js will pick it up on its next
        // read.
        const after = usage.snapshot();
        if (JSON.stringify(after.windows) !== JSON.stringify(before.windows)
            || after.statusLine.capturedAt !== before.statusLine.capturedAt) {
            broadcast('quota', quotaPayload());
        }
    }
    return out;
}

async function tickBeacon() {
    if (beaconSuppressed()) return;
    // The added accounts', on the same clock and the same bridge. Not awaited: they
    // use a beacon of their own, so neither waits for the other.
    quotas.tick().catch(err => console.error(`[tgxcode] could not read an account's quota: ${err.message}`));

    const q = quotaPrefs();
    if (!q.beacon || !q.beaconDir) return;
    if (beacon.busy) return;

    const everyMs = Math.max(1, q.beaconEveryMinutes || 20) * 60_000;
    if (Date.now() - beaconLastRunAt < everyMs) return;

    await runBeaconNow(q.beaconDir);
}
// Every process announces what slash commands its directory has. Recorded so a
// composer can offer them without a process of its own, and broadcast only when
// the list actually moved — otherwise each session start would push an identical
// list to every open window for nothing.
// Pushed only when it moved. Runner statuses fire on every change of activity,
// and almost none of them change which sessions are on an old binary, so this
// is debounced and compared rather than sent each time.
let claudeVersionSent = '';
// The route that installs an update records what it broadcast here too, so the
// next status change does not send the same summary again. A function because a
// route module cannot assign a `let` in this file.
function markClaudeVersionSent(text) { claudeVersionSent = text; }
let claudeVersionTimer = null;
function pushClaudeVersion() {
    if (claudeVersionTimer) return;
    claudeVersionTimer = setTimeout(() => {
        claudeVersionTimer = null;
        const now = claudeVersion.summaryNow();
        const text = JSON.stringify(now);
        if (text === claudeVersionSent) return;
        claudeVersionSent = text;
        broadcast('claude-version', now);
    }, 1000);
    claudeVersionTimer.unref();
}
pool.on('status', pushClaudeVersion);
// Codex's, on the same terms.
let codexVersionSent = '';
let codexVersionTimer = null;
function pushCodexVersion() {
    if (codexVersionTimer) return;
    codexVersionTimer = setTimeout(() => {
        codexVersionTimer = null;
        const now = codexVersion.summaryNow();
        const text = JSON.stringify(now);
        if (text === codexVersionSent) return;
        codexVersionSent = text;
        broadcast('codex-version', now);
    }, 1000);
    codexVersionTimer.unref();
}
pool.on('status', pushCodexVersion);
pool.on('init', ({ cwd, init }) => {
    const entry = slashCommands.note(cwd, init);
    if (entry) broadcast('slash-commands', { cwd, at: entry.at });
});
pool.on('turn-complete', (r) => {
    const v = notifyRules.verdict({ event: r.isError ? 'failed' : 'turn', sessionId: r.sessionId });
    broadcast('turn-complete', { ...r, notify: v.level, routed: v.routed });
    standing.noteTurn(r);
    filed(notifications.turn(r, v));
    // A notify_user armed for this turn's end (bridge/requested.js).
    requested.onTurnComplete(r);
    attentionChanged();
    noteScheduledOutcome(r);
    prReviews.noteTurn(r);
    orchestration.onTurnComplete(r);
    // A turn that ended on the usage limit gets a wake for after the reset.
    wakes.onTurnComplete(r);
    // The header's running total. The turn's own `costUsd` covers this turn
    // alone, so the session's transcript is re-read for the whole of it.
    spend.refreshSession(index, r.sessionId).then((out) => {
        if (out) {
            broadcast('session-spend', { sessionId: r.sessionId, totals: out.totals,
                basis: out.priced ? 'api-equivalent' : 'tokens',
                budget: budgets.status(r.sessionId, out) });
            // The authoritative budget check: the whole turn is in the transcript.
            budgets.onSpend(r.sessionId, out);
        }
    }).catch(() => { /* the next request catches up */ });
});
// A message the bridge wrote — a nudge, an orchestrator's message, a handoff, a
// wake-up — left the queue unsent: a Stop, a death, a retire. It is never handed
// to the composer (Runner#_splitOwed), so this is where it is accounted for: a
// notice says so, and an orchestrator hears that its message to a worker did not
// arrive, since it assumed it had.
const DROPPED_WORDS = {
    'orchestrator-inbox': 'an inbox nudge', 'orchestrator-message': "an orchestrator's message",
    'orchestrator-spawn': "an orchestrator's first prompt", handoff: 'a handoff', wake: 'a wake-up',
    limit: 'a usage-limit wake-up', autopilot: 'an autopilot nudge', schedule: "a schedule's prompt",
    'pr-review': 'a review fix prompt',
};
pool.on('internal-dropped', (d) => {
    const entries = d.entries || [];
    if (!entries.length) return;
    const what = [...new Set(entries.map(e => DROPPED_WORDS[e.origin] || 'a message from TGXCode'))];
    const how = d.why === 'stopped' ? 'when the session was stopped' : 'when its process ended';
    broadcast('notice', { sessionId: d.sessionId, level: 'info', kind: 'internal_dropped',
        origins: entries.map(e => e.origin),
        text: `${what.join(', ')} ${entries.length === 1 ? 'was' : 'were'} not sent ${how}. `
            + 'Nothing was put in the box: TGXCode wrote it, not you.' });
    const orch = entries.filter(e => e.origin === 'orchestrator-message' || e.origin === 'orchestrator-spawn');
    if (orch.length) {
        orchestration.noteUndelivered(d.sessionId, orch.map(e => e.text),
            d.why === 'stopped' ? 'it was stopped before it read this.' : 'its process ended before it read this.');
    }
});
pool.on('failed', (f) => {
    const v = notifyRules.verdict({ event: 'send-failed', sessionId: f.sessionId });
    broadcast('send-failed', { ...f, notify: v.level });
    filed(notifications.sendFailed(f, v));
});
// Nothing notifies for a subagent finishing; it is logged so that "what has been
// happening" has an answer at all.
pool.on('agent-done', (a) => filed(notifications.agentDone(a)));
// Both ways across the line, for the badge; only the way in is a notification.
pool.on('stalled', (p) => {
    const v = notifyRules.verdict({ event: 'stalled', sessionId: p.sessionId });
    broadcast('runner-stalled', { ...p, notify: v.level });
    if (p.stalled) filed(notifications.stalled(p, v));
});

/**
 * Who is waiting on you — bridge/attention.js. Every pending ask (the runners',
 * sudo's and the secret store's) and every session with an unread turn. Test
 * sessions belong to the dev bridge, as everywhere else; a deleted session is
 * not somewhere the key can take you.
 */
function attentionPayload() {
    const asks = [];
    for (const [sessionId, st] of Object.entries(pool.statuses())) {
        // The narrow public ask every status carries (runner.js, publicAsk).
        const p = st && st.pendingPermission;
        if (p) asks.push({ sessionId, kind: p.kind || 'tool', since: p.askedAt || 0 });
    }
    for (const a of sudoAsks.list()) asks.push({ sessionId: a.sessionId, kind: 'sudo', since: a.askedAt });
    for (const a of secretAsks.list()) asks.push({ sessionId: a.sessionId, kind: 'secret', since: a.askedAt });
    for (const a of secretUses.list()) asks.push({ sessionId: a.sessionId, kind: 'secret-use', since: a.askedAt });
    for (const a of projectAsks.list()) asks.push({ sessionId: a.sessionId, kind: 'project', since: a.askedAt });
    const out = attention.compute({
        asks,
        lastTurn: notifications.lastTurn,
        marked: [...reads.unreadMarks.keys()],
        isUnread: (id, at) => reads.isTurnUnread(id, at),
        markedAt: (id) => reads.unreadMarks.get(id) || 0,
        include: (id) => !!index.summary(id) && (cfg.IS_DEV || !flags.get(id).test),
    });
    return { at: Date.now(), ...out };
}

// Debounced, and only when the lists moved: a burst of turns finishing is one
// event, and a status that changed nothing a client draws is none.
let attentionTimer = null;
let attentionSaid = '';
function attentionChanged() {
    if (attentionTimer) return;
    attentionTimer = setTimeout(() => {
        attentionTimer = null;
        const p = attentionPayload();
        const text = JSON.stringify({ asks: p.asks, unread: p.unread });
        if (text === attentionSaid) return;
        attentionSaid = text;
        broadcast('attention', p);
    }, 150);
    if (attentionTimer.unref) attentionTimer.unref();
}

/**
 * A budgeted session passed its budget (bridge/budget.js). A busy one is
 * soft-stopped — the interrupt Stop sends — with its queue handed back, a
 * worker's through its orchestrator. The notice, the push and the
 * orchestrator's note are filed once per trip; after it the session's queue
 * is held (the pool's holdFor, below) until the budget is raised or cleared.
 */
function budgetTripped(sessionId, entry, { first }) {
    const text = tripText(entry);
    const r = pool.get(sessionId);
    const busy = !!(r && r.state === 'busy');
    if (busy && !r._budgetStopping) {
        r._budgetStopping = true;
        orchestration.stopKeeping(r, `its ${describeLimit(entry.limit)} budget was spent.`, { hard: false })
            .catch(() => { /* already gone */ })
            .finally(() => { r._budgetStopping = false; });
    }
    if (!first) return;
    // Tripped by a turn's end, there is nothing left to interrupt: the next
    // turn is what will be stopped.
    const what = busy ? 'so it was stopped' : 'so its next turn will be stopped';
    // A failure by category (bridge/notify-rules.js): muted with its project or
    // with failures, like a stalled turn. The stop and the hold happen regardless.
    const v = notifyRules.verdict({ event: 'budget', sessionId });
    filed(notifications.record({
        type: 'budget', sessionId, loud: v.level !== 'never', notify: v.level,
        summary: `${text}, ${what}.`,
        detail: entry.limit.usd !== undefined
            ? 'API-equivalent: on a Claude plan this is a list-price estimate, not a charge. '
                + 'Raise or clear the budget to let it go on.'
            : 'Raise or clear the budget to let it go on.',
    }));
    if (v.level !== 'never') broadcast('notice', { sessionId, level: 'warn', kind: 'budget_stopped',
        text: `${text}, ${what}. Raise or clear the budget to let it go on.` });
    orchestration.noteBudget(sessionId, text);
}

/**
 * Tell any open history view about a new row, so it does not have to re-fetch.
 *
 * `read` and `unread` ride along for the same reason the GET carries them: a
 * client that had to derive the badge itself would need the watermarks, and a
 * client that guessed "a new row means one more" would be wrong for a quiet row,
 * for a test session, and for a row filed against a conversation you are already
 * looking at.
 */
function filed(row) {
    if (!row) return 0;
    // Whatever was filed loud may be pushed; push.fromRow decides. An ask's
    // deadline rides along so the phone can say when it will be denied.
    const r = row.requestId && row.sessionId ? pool.get(row.sessionId) : null;
    const pending = r && r.pendingPermission;
    const mine = pending && pending.id === row.requestId;
    // How many push endpoints it went to, for a caller that reports it
    // (bridge/requested.js); everyone else ignores the number.
    const pushed = push.fromRow(row, {
        holdUntil: mine ? pending.holdUntil || null : null,
        // An MCP server's form is the person's to fill in even on a worker, so
        // it is pushed although an orchestrator takes the worker's other asks.
        personal: !!(mine && pending.kind === 'elicitation'),
        count: true,
    });
    broadcast('notification', {
        ...row,
        read: reads.isRead(row),
        unread: notifications.countUnread(r => reads.isRead(r), { includeTest: cfg.IS_DEV }),
    });
    return pushed;
}
pool.on('forked', ({ from, to }) => {
    // A copy of a test session is one too. Otherwise branching a probe — which is
    // most of what branching is while the feature is being worked on — drops a
    // row into the everyday window that nobody labelled.
    if (flags.get(from).test) flags.set(to, { test: true });
    // And a copy of a Code Mode session is one: it was started with the opt-in,
    // and its next resume needs it too.
    if (pool.codeModeOf(from)) flags.set(to, { codeMode: true });
    // And a copy stays on the original's account, which is where its process is.
    const { account } = flags.get(from);
    if (account) flags.set(to, { account });
    index.note(to);
    broadcast('session-forked', { from, to });
});

let shuttingDown = false;
function shutdown(code = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    logins.close();
    try {
        const { stillRunning, held } = pool.shutdown();
        if (held) {
            console.log(`[tgxcode] ${held} session(s) left running in the session host; `
                + 'the next bridge on this port picks them up.');
        }
        if (stillRunning) {
            console.log(`[tgxcode] ${stillRunning} turn(s) were in flight and will `
                + 'stop with this process — their transcripts keep whatever was written.');
        }
    } catch (err) {
        // Not "nothing to clean" any more: a throw here can be the difference
        // between a turn left running in the host and one that is lost.
        console.error(`[tgxcode] runner shutdown failed: ${err && err.stack || err}`);
    }
    // Not load-bearing — a stale manifest only means an index is re-read once.
    searchWarmer.stop();
    try { index.searchIndex.flushManifest(); } catch { /* best effort */ }
    // Terminals run in their own process groups, so unlike turns they would
    // outlive us if we did not take them with us. A run is the same, and worse
    // if left: its stdout is a pipe nobody is reading any more, so it would fill
    // the buffer, block on write() and go on holding its port while hung.
    //
    // The beacon is the third of these, and the worst of the three to leave: it
    // is a `claude` TUI re-rendering its status line every three seconds, and
    // every render writes a now-frozen quota reading over the shared harvest
    // file that every bridge on this machine reads. Five of them survived a
    // worktree's dev bridges for twenty-eight hours and made the pill show a
    // number that was wrong and looked fresh. Anything spawned `detached`
    // belongs on this list.
    try { terminals.shutdown(); } catch { /* nothing to clean */ }
    try { runs.shutdown(); } catch { /* nothing to clean */ }
    try { beacon.shutdown(); } catch { /* nothing to clean */ }
    try { quotas.shutdown(); } catch { /* nothing to clean */ }
    // The lock's child would also go by itself when our end of its stdin closes;
    // this just does not make it wait for that.
    try { keepAwake.shutdown(); } catch { /* nothing to clean */ }
    try { sudoAsks.close(); } catch { /* nothing to clean */ }
    try { secretAsks.close(); } catch { /* nothing to clean */ }
    try { secretUses.close(); } catch { /* nothing to clean */ }
    try { projectAsks.close(); } catch { /* nothing to clean */ }
    try { standing.shutdown(); } catch { /* nothing to clean */ }
    // Drafts are written on a 400ms debounce and this process exits 200ms from
    // here, so a draft saved in the last moment before a restart would simply be
    // gone — having been acknowledged with a 200. Worse in one direction than the
    // other: the *deletion* that a start performs is on the same debounce, so
    // losing it means the draft comes back and can be started a second time.
    // flush() merges, so writing here cannot trample another bridge either.
    try { drafts.flush(); } catch { /* nothing to save */ }
    try { templates.flush(); } catch { /* nothing to save */ }
    // Load-bearing rather than tidy: the process exits well inside the debounce
    // window, and an unflushed `delivering` claim would come back up looking like
    // `pending` — the one transition this store must never make.
    try { later.flush(); } catch { /* nothing to save */ }
    try { orchestrators.flush(); } catch { /* nothing to save */ }
    try { attempts.flush(); } catch { /* nothing to save */ }
    // The same argument one notch quieter: a snippet lost inside the debounce is a
    // paragraph to retype rather than a session started twice. It is on this list
    // because everything with a debounce belongs on it, and because a deletion is
    // on the same timer — losing that one puts a snippet you removed back in the
    // popover.
    try { snippetStore.flush(); } catch { /* nothing to save */ }
    // The same argument, and one case where it is sharper: an unflushed
    // `lastSlotAt` means the slot this bridge just fired is not on disk, so the
    // next bridge up owes it again and the run happens twice. `claim()` flushes
    // for exactly that reason, but an outcome or a skip recorded in the last
    // 400ms before a restart would otherwise be lost.
    try { schedules.flush(); } catch { /* nothing to save */ }
    try { index.stop(); } catch { /* nothing to clean */ }
    try { registry.stop(); } catch { /* nothing to clean */ }
    try { claudeConfig.stop(); } catch { /* nothing to clean */ }
    try { server.close(); } catch { /* already closed */ }
    setTimeout(() => process.exit(code), 200).unref();
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

// A worktree may never be the everyday instance.
//
// The everyday port is not something anyone chose here: the bridge hands its own
// environment to every session it starts, so `TGXCODE_PORT=45888` is
// already set for an agent working in a worktree, and `bash bridge/launch.sh`
// there binds the user's port without a port ever being mentioned. What follows
// is worse than a clash — the bind succeeds if the everyday bridge is not up
// yet, /api/health reports `dev: false`, and the Windows shell adopts it. The
// window then looks exactly like the everyday one while serving a branch's UI
// out of a stale worktree.
//
// scripts/dev.js has always refused this, but only for `npm run dev`; the guard
// belongs where the port is bound so that no way of starting a bridge can get
// around it.
if (cfg.PORT === cfg.DEFAULT_PORT && cfg.IS_WORKTREE) {
    console.error(`[tgxcode] refusing to serve ${cfg.ROOT} on `
        + `${cfg.DEFAULT_PORT} — that is the everyday instance, and this is a `
        + 'worktree.');
    console.error('  Start a development bridge instead: npm run dev, or '
        + `TGXCODE_PORT=${cfg.DEV_PORT} bash bridge/launch.sh`);
    console.error('  TGXCODE_PORT is inherited from the bridge that '
        + 'started this session, so unset it rather than trusting it.');
    process.exit(4);
}

// Binding anything but loopback publishes the bridge, and on this machine that
// means publishing it to a /24 shared with the building — AT&T Community Wi-Fi for
// Apartments, with client isolation misconfigured. A token stands in front of it,
// but a token is not a reason to offer the socket to strangers when there is a
// better way: `tailscale serve` reaches a phone from anywhere while the socket stays
// on loopback. So this takes a second, explicit env var, and says what to do
// instead. Plan 14-B asked for a refusal when no token file existed; a token now
// always exists, so the refusal that still earns its place is this one.
if (!auth.hostIsLocal(cfg.HOST.replace(/^\[|\]$/g, '')) && !cfg.ALLOW_REMOTE_BIND) {
    console.error(`[tgxcode] refusing to bind ${cfg.HOST} — that offers this `
        + 'bridge to the network, and this machine is on a shared apartment subnet.');
    console.error('  For a phone, prefer `tailscale serve` on the Windows host: it '
        + 'reaches you from anywhere and the bridge never leaves loopback.');
    console.error('  See docs/remote.md. To bind anyway, set '
        + 'TGXCODE_ALLOW_REMOTE_BIND=1.');
    process.exit(5);
}

// Before the socket, so the first request cannot arrive before there is a token to
// check it against.
auth.ensureToken();

server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
        console.error(`[tgxcode] port ${cfg.PORT} is already in use — `
            + 'another bridge is probably running.');
        process.exit(3);
    }
    console.error('[tgxcode] server error:', err.message);
    process.exit(1);
});

/**
 * Is a bridge already answering on our port? Asked before touching the session
 * host, because that host is *its* host: adopting from it would put a second
 * runner on every live turn, both flushing the same queue, before our listen()
 * failed with EADDRINUSE and left.
 */
function portTaken() {
    return new Promise((resolve) => {
        const sock = net.connect(cfg.PORT, cfg.HOST.replace(/^\[|\]$/g, ''));
        sock.setTimeout(500);
        sock.on('connect', () => { sock.destroy(); resolve(true); });
        sock.on('timeout', () => { sock.destroy(); resolve(false); });
        sock.on('error', () => resolve(false));
    });
}

/**
 * Connect to the session host and take back whatever the last bridge on this port
 * left running in it. Before the socket, for `adoptHeld`'s reason: a message that
 * arrived first would start a second `claude` on a session that already has one.
 * Bounded, and never fatal — no host means spawning directly, as before.
 */
async function takeBackHeld() {
    if (!cfg.USE_HOST) return;
    if (await portTaken()) return;
    const up = await hostClient.ensureHost({ socketPath: cfg.HOST_SOCKET, logFile: cfg.HOST_LOG });
    if (!up) {
        console.warn('[tgxcode] no session host — turns will end if this bridge '
            + `restarts. See ${cfg.HOST_LOG}.`);
        return;
    }
    const n = await pool.adoptHeld();
    // The last bridge's lock went with it; if what it left running is still
    // mid-turn, take the lock back now rather than at the next status event.
    if (n) evaluateKeepAwake();
    const st = hostClient.status();
    console.log(`[tgxcode] session host pid ${st && st.pid}`
        + (n ? `; picked up ${n} session(s) the last bridge left running` : ''));
}

takeBackHeld().catch((err) => {
    console.error(`[tgxcode] session host: ${err.message}`);
}).then(() => server.listen(cfg.PORT, cfg.HOST, async () => {
    console.log(`[tgxcode] bridge listening on http://${cfg.HOST}:${cfg.PORT}`);
    // Before the index, so the very first summaries it hands out already say
    // what is running rather than guessing at it for one scan.
    registry.start();
    // So /api/health reports the setting from the first request, and a lock is
    // taken for whatever the registry already shows busy.
    evaluateKeepAwake();
    claudeConfig.start();
    // An APK goes 24h after it was filed; once now and hourly after.
    phoneInstalls.start();
    console.log(`[tgxcode] registry: ${registry.liveCount} of ${registry.size} `
        + 'session(s) still have a process');

    const t0 = Date.now();
    await index.start();
    console.log(`[tgxcode] indexed ${index.sessions.size} sessions in ${Date.now() - t0}ms`);
    // Warm the spend index in the background: a cold pass reads every
    // transcript once, and the first visit to the board should not be that.
    const readSpend = () => spend.refresh(index).catch(err => console.error(
        `[tgxcode] spend index: ${err.message}`));
    readSpend();
    // And again through the day, whether or not anybody opens the board: Claude
    // Code deletes old transcripts, and what was never read cannot be kept
    // (bridge/spend-history.js). A stat per transcript and a read of what was
    // appended; a pass still running is joined rather than started twice.
    setInterval(readSpend, SPEND_MS).unref();
    searchWarmer.start();
    // File checkpoints of sessions that are gone: their transcripts were deleted
    // by Claude Code, or by a bridge that was not running this code.
    require('./checkpoints').sweep((id) => index.sessions.has(id))
        .then((n) => { if (n) console.log(`[tgxcode] checkpoints: dropped ${n} gone session(s)`); },
            (err) => console.warn(`[tgxcode] checkpoints sweep: ${err.message}`));

    if (cfg.IS_DEV) {
        console.log('[tgxcode] development instance — the everyday one on '
            + `${cfg.DEFAULT_PORT} is untouched.`);
    }

    // Schedules: catch up first, then keep looking.
    //
    // The pass here is the whole reason a missed run can be reported at all. The
    // bridge is not up continuously — the window closes, the machine sleeps, the
    // nightly restart happens — so a slot that fell while it was down is found on
    // the way back up rather than never. `tickSchedules` treats that pass and
    // every later one identically; catching up is not a second code path.
    //
    // After the index, because firing needs `index.note` and `flags` to be able
    // to keep a brand-new session out of the everyday window.
    if (!cfg.IS_DEV || SCHEDULE_ON_DEV) {
        // The same symmetric rule the tick applies: a dev bridge counts only test
        // schedules, and the everyday one counts only the rest.
        const armed = schedules.enabled()
            .filter(r => cfg.IS_DEV === !!r.test).length;
        if (cfg.IS_DEV) {
            console.log('[tgxcode] TGXCODE_SCHEDULE_ON_DEV=1 — this dev '
                + 'bridge will fire schedules marked as tests, and only those.');
        }
        if (armed) {
            console.log(`[tgxcode] ${armed} schedule(s) armed; `
                + `checking every ${SCHEDULE_MS / 1000}s`);
        }
        // Before the first tick: a review this process cannot own must be marked
        // before the sweep looks at what is still in flight.
        try { recoverInterruptedReviews(); } catch (err) {
            console.error(`[tgxcode] review recovery failed: ${err.message}`);
        }
        try { scheduler.recoverInterruptedDeliveries(); } catch (err) {
            console.error(`[tgxcode] triggered-run recovery failed: ${err.message}`);
        }
        tickSchedules().catch(err => console.error(
            `[tgxcode] schedule catch-up failed: ${err.message}`));
        // `.unref()` for the reason handoff.js gives: a timer must never be the
        // thing keeping the bridge from exiting.
        setInterval(() => {
            tickSchedules().catch(err => console.error(
                `[tgxcode] schedule tick failed: ${err.message}`));
        }, SCHEDULE_MS).unref();
    }

    // Messages on a clock, on the schedule tick's clock and with its shape — a
    // catch-up pass first, then every SCHEDULE_MS, both `.unref()`ed.
    //
    // **Outside the block above on purpose.** That one is gated on
    // TGXCODE_SCHEDULE_ON_DEV because a schedule starts an unattended agent
    // in the user's own checkout out of a file every bridge shares. A scheduled
    // message can only speak to a session that already exists, and the dev/test
    // symmetry inside the tick already decides which bridge owns which rows — so
    // there is no blast radius for that variable to guard, and requiring it would
    // only mean every test of this feature needed an env var.
    //
    // The catch-up pass is what makes a missed message reportable at all: the
    // bridge is not up continuously, and a message due while it was down has to be
    // found on the way back up rather than never.
    try { recoverInterruptedLater(); } catch (err) {
        console.error(`[tgxcode] message recovery failed: ${err.message}`);
    }
    // Rows whose session is gone, and terminal ones past their week. Once at boot
    // rather than on a clock of its own: nothing here grows fast enough to need
    // more, and the index has just finished scanning.
    try { later.prune(index.knownIds()); } catch (err) {
        console.error(`[tgxcode] message prune failed: ${err.message}`);
    }
    try { standing.prune(index.knownIds()); } catch (err) {
        console.error(`[tgxcode] standing prune failed: ${err.message}`);
    }
    tickLater().catch(err => console.error(
        `[tgxcode] scheduled message catch-up failed: ${err.message}`));
    setInterval(() => {
        tickLater().catch(err => console.error(
            `[tgxcode] scheduled message tick failed: ${err.message}`));
    }, SCHEDULE_MS).unref();

    // Pull request status. The only thing in this process that asks gh about a PR
    // on a clock, and the reason no route has to.
    //
    // Once at startup, before the interval, for `tickSchedules`' reason: a bridge
    // that has just come up should not be showing what GitHub looked like when it
    // went down. It is cheap where it used to be expensive — the store's settled
    // PRs come off disk, so a restart no longer costs a `gh pr view` per merged
    // PR on the machine.
    //
    // Unconditional on dev, unlike schedules: reading GitHub changes nothing on
    // GitHub, so there is no everyday-instance-only rule to draw here. Two bridges
    // both refreshing is two `gh pr list` calls and one file rewritten twice.
    tickPrs().catch(err => console.error(
        `[tgxcode] PR catch-up failed: ${err.message}`));

    // Temporary chats going. Once a second, because leaving one is meant to be
    // the end of it; with no such chat it is one stat of a directory.
    let sweeping = false;
    setInterval(() => {
        if (sweeping) return;
        sweeping = true;
        tempChats.tick().catch(err => console.error(
            `[tgxcode] temporary chats: ${err.message}`)).finally(() => { sweeping = false; });
    }, 1000).unref();

    // Snoozes ending, and sessions settling. On the schedule clock: a snooze
    // asked for "in an hour" is late by up to thirty seconds, which nobody sees.
    setInterval(() => {
        settle.tick().catch(err => console.error(
            `[tgxcode] settle tick failed: ${err.message}`));
    }, SCHEDULE_MS).unref();
    setInterval(() => {
        tickPrs().catch(err => console.error(
            `[tgxcode] PR refresh failed: ${err.message}`));
    }, prStore.TICK_MS).unref();

    // The quota beacon. Its own timer rather than a fold into the schedule
    // tick: that one fires every SCHEDULE_MS and is about starting sessions,
    // and this is neither that often nor that consequential.
    //
    // The interval is read on every tick rather than captured here, so editing
    // `~/.tgxcode/settings.json` takes effect without a restart — the same
    // property every other preference in that file has.
    setInterval(() => { tickBeacon(); }, BEACON_TICK_MS).unref();
    observeQuota();
    setInterval(observeQuota, BEACON_TICK_MS).unref();
    // The usage cutoff, on the beacon's clock: a reading can move without a
    // stream event (the status-line harvest), and once a minute is plenty for a
    // threshold measured in percent of a five-hour window.
    setInterval(() => {
        orchestration.checkUsage();
        // And lift any pause whose window has reset — the timeout armed at the
        // pause is the fast path; this catches one lost to a restart, or too far
        // off for setTimeout to hold.
        orchestration.checkWakes();
    }, BEACON_TICK_MS).unref();
    // A pause set before this bridge started still has its wake time on disk.
    for (const id of orchestrators.byId.keys()) orchestration.armWake(id);
    // And a move queued for the end of a turn that ended while no bridge was up.
    for (const id of orchestrators.byId.keys()) orchestration.settleMove(id);

    // Warm the version check so the first window to open has an answer, then
    // ask the registry hourly. Read-only on every bridge, dev included.
    const checkClaudeVersion = () => claudeVersion.summary({ fresh: true })
        .then(pushClaudeVersion)
        .catch(err => console.error(`[tgxcode] version check failed: ${err.message}`));
    checkClaudeVersion();
    setInterval(checkClaudeVersion, 60 * 60 * 1000).unref();
    const checkCodexVersion = () => codexVersion.summary({ fresh: true })
        .then(pushCodexVersion)
        .catch(err => console.error(`[tgxcode] Codex version check failed: ${err.message}`));
    checkCodexVersion();
    setInterval(checkCodexVersion, 60 * 60 * 1000).unref();

    // Codex's quota: now, and again whenever neither a read nor a push from a
    // live process has landed for a while. On a dev bridge too — unlike the
    // beacon, asking spends no quota.
    codexQuota.refresh();
    setInterval(() => { codexQuota.refreshIfStale(); }, BEACON_TICK_MS).unref();

    // Reap before anything else, and on *every* bridge including a dev one that
    // will never run a beacon of its own. A leaked beacon is machine-wide
    // damage — it writes to the shared harvest file — so whichever bridge comes
    // up next is the right one to clear it, not whichever bridge happens to be
    // configured to probe. This is also the only cleanup that survives the
    // bridge being killed with SIGKILL, where `shutdown()` never runs.
    try {
        const reaped = beacon.reap();
        if (reaped) {
            // Process groups, not beacons: `script` and the `claude` it runs
            // in the pty end up in groups of their own, so one leaked beacon
            // is two of these.
            console.log(`[tgxcode] killed ${reaped} orphaned quota beacon `
                + 'process group(s) left by a bridge that is no longer running.');
        }
    } catch { /* ps(1) is best-effort */ }

    // And a run once at startup, so a bridge that has just come up is not
    // showing a reading from before it went down. Gated by the persisted
    // interval, so this is a no-op on a restart that happened inside it.
    tickBeacon();

    if (!auth.hostIsLocal(cfg.HOST.replace(/^\[|\]$/g, ''))) {
        console.warn(`[tgxcode] bound ${cfg.HOST} — reachable from the network. `
            + 'Every remote request is logged below.');
    }

    // This port shows up in DevBrowser's detected list; name it so it isn't just
    // another anonymous number in the rail.
    devbrowser.setTitle(cfg.PORT,
        cfg.IS_DEV ? 'TGXCode (dev)' : 'TGXCode (app)').catch(() => {});
}));
