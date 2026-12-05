'use strict';

// Works out which localhost ports a session's agent brought up, so the
// conversation view can offer a button that shows each one — in DevBrowser or in
// the window's own preview — and says whether it is a web page at all (isHttp).
//
// Evidence comes from two places. The socket table says which session's process
// holds a port right now. The transcript's Bash traffic remembers ports a session
// started and has since lost. Framework startup banners and explicit --port flags
// are the strong end of the transcript's evidence.
//
// The hard part is not finding ports — a long session mentions dozens — but
// deciding which one the user means *now*. A transcript accumulates ports that
// were started and killed days ago, and it also mentions ports belonging to
// other worktrees entirely.
//
// The evidence above can only ever say a session *talked about* a port, and for
// a long time that was all this file had. It is not enough: `curl localhost:5001`
// scores a bare mention, and "is 5001 listening" is a fact about the machine, so
// a stray curl in one session lit up green the moment another worktree's server
// came up on that port. Ports bled across sessions constantly, and no amount of
// ranking fixed it, because ranking cannot turn a machine-wide fact into a
// session-scoped one.
//
// So attribution comes from the kernel instead. `ss` says which pid holds a
// port, and /proc/<pid>/environ says which session started it. `claude` puts
// CLAUDE_CODE_SESSION_ID in the environment of every command an agent runs, and a
// server keeps that environment for life, whoever it is reparented to. That tells
// two sessions sharing one checkout apart, which a directory cannot.
//
// Some holders have no session in their environment, because they were started
// by hand outside any agent. Those fall back to /proc/<pid>/cwd, which
// workspaceOf() turns into a worktree or a checkout. The port then belongs to the
// workspace its process is running in.
//
// DevBrowser's tab names used to vote on this too, and they caused most of the
// wrong answers. They are keyed by port, and ports get reused across worktrees,
// so a name left behind by yesterday's server hid today's server from the session
// actually running it. A title now only names a chip.
//
// Ancestry would have been the obvious alternative — walk the holder's parents
// until you reach the session's `claude` — and it does not work: a backgrounded
// dev server is reparented to init the moment its launching shell exits, so by
// the time anyone asks, the chain is gone. Measured on this machine, every
// agent-started server had systemd as its ancestor.
//
// One case overrules the environment. An orchestrator starts a server for a
// worker from the worker's own worktree — `cd <worktree> && node server.js` in
// the orchestrator's Bash — and the environment then names the orchestrator for
// what is plainly the worker's work. See attribute().
//
// What the kernel cannot answer is a port with no Linux process behind it. WSL
// runs with mirrored networking, so a server on the Windows side answers on
// 127.0.0.1 with no pid this side. Those fall back to the transcript, and only
// to its strong end — a startup banner or a --port it passed, never a mention.

const fs = require('fs');
const http = require('http');
const net = require('net');
const { execFile } = require('child_process');
const { PORT_DENYLIST } = require('./config');
const { workspaceOf } = require('./transcript');
const { worktreeBaseOf } = require('./places');

// Commands that plausibly start a long-lived server.
const DEV_COMMAND = /\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve|preview)\b|\bvite\b|\bnext\s+dev\b|\bnodemon\b|\bdotnet\s+(?:run|watch)\b|\bflask\s+run\b|\buvicorn\b|\brails\s+s(?:erver)?\b|\bng\s+serve\b|\bhttp-server\b/;

// …and commands that take one down.
const KILL_COMMAND = /\b(?:pkill|kill|killall|fuser)\b/;

const SCORES = {
    banner: 85,           // a framework printed its startup banner
    portFlag: 70,          // an explicit --port on a dev-server command
    url: 45,               // a localhost URL in output
    mention: 30,           // a bare localhost:port anywhere
};

/**
 * Collect port evidence from a session's render events.
 * @returns {Array} candidates, richest evidence first
 */
function detect(events, prior) {
    /**
     * The fold so far, when there is one. Every `record` below is monotonic —
     * a strictly greater score wins, a timestamp only moves forward — so
     * feeding the same event in twice cannot change the answer. That is what
     * lets the live board fold each append onto the previous result instead of
     * re-reading whole transcripts, and what makes a lookback over the last
     * stretch of a file safe rather than merely cheap.
     * @type {Map<number, object>}
     */
    const found = prior || new Map();

    const touch = (port) => {
        const p = Number(port);
        if (!Number.isInteger(p) || p < 1024 || p > 65535) return null;
        if (PORT_DENYLIST.has(p)) return null;
        let rec = found.get(p);
        if (!rec) {
            rec = { port: p, score: 0, title: null, source: null, ts: null,
                evidence: null, background: false, startedTs: null, killedTs: null };
            found.set(p, rec);
        }
        return rec;
    };

    const record = (port, weight, source, ts, evidence, extra = {}) => {
        const rec = touch(port);
        if (!rec) return;
        if (weight > rec.score) { rec.score = weight; rec.source = source; }
        if (ts && (!rec.ts || ts >= rec.ts)) { rec.ts = ts; rec.evidence = evidence; }
        if (extra.title) rec.title = extra.title;
        if (extra.background) rec.background = true;
        if (extra.started && ts && (!rec.startedTs || ts > rec.startedTs)) rec.startedTs = ts;
        if (extra.killed && ts && (!rec.killedTs || ts > rec.killedTs)) rec.killedTs = ts;
    };

    for (const ev of events) {
        if (ev.kind !== 'tool') continue;
        if (ev.name !== 'Bash' && ev.name !== 'BashOutput' && ev.name !== 'Monitor') continue;

        const command = (ev.input && ev.input.command) || '';
        const background = !!(ev.input && ev.input.run_in_background);
        const starts = DEV_COMMAND.test(command);
        const kills = KILL_COMMAND.test(command);
        const ts = ev.ts;

        // -- the devbrowser CLI ------------------------------------------------
        // Naming a tab is not evidence of starting anything. Sessions title ports
        // they only looked at, and a title outlives its server. So this counts as
        // a mention, and its only other use is to supply the chip's name.
        for (const m of matchAll(command, /devbrowser\s+title\s+(\d{2,5})\s+(?:--clear|(["'])([^"']{1,64})\2|(\S+))/g)) {
            const clearing = /--clear/.test(m[0]);
            record(m[1], SCORES.mention, 'devbrowser-title', ts,
                { command: clip(command), from: 'command' },
                { title: clearing ? null : (m[3] || m[4] || null), killed: clearing });
        }
        for (const m of matchAll(command, /devbrowser\s+(?:open|go|reload)\s+(\d{2,5})/g)) {
            record(m[1], SCORES.mention, 'devbrowser-tab', ts,
                { command: clip(command), from: 'command' }, {});
        }

        // -- explicit ports on the command line ------------------------------
        // A bare `-p N` is only trustworthy next to something that serves.
        const flagRe = starts
            ? /(?:--port[= ]|-p\s+|PORT=|--server\.port[= ])(\d{2,5})\b/g
            : /(?:--port[= ]|PORT=|--server\.port[= ])(\d{2,5})\b/g;
        for (const m of matchAll(command, flagRe)) {
            // "kill the old one, then start it again" is a restart, not a stop —
            // so a command that does both counts as a start.
            record(m[1], starts ? SCORES.portFlag : SCORES.portFlag - 20, 'port-flag', ts,
                { command: clip(command), from: 'command' },
                { background, started: starts, killed: kills && !starts });
        }

        // A kill aimed at a port, with no restart in the same command.
        if (kills && !starts) {
            for (const m of matchAll(command, /(\d{2,5})/g)) {
                const rec = found.get(Number(m[1]));
                if (rec && ts && (!rec.killedTs || ts > rec.killedTs)) rec.killedTs = ts;
            }
        }

        // -- server output ----------------------------------------------------
        const out = [ev.result && ev.result.stdout, ev.result && ev.result.stderr,
            ev.result && ev.result.text].filter(Boolean).join('\n');
        if (!out) continue;

        for (const m of matchAll(out, /(?:Local|Network|ready(?:\s+in\s+\S+)?|started server|Listening|listening|running)\b[^\n]{0,80}?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\]):(\d{2,5})/g)) {
            record(m[1], SCORES.banner, 'server-banner', ts,
                { command: clip(command), from: 'output' }, { background, started: true });
        }
        // Weaker output signals are only meaningful next to a server command;
        // otherwise every `curl localhost:5000` becomes a false positive.
        if (starts || background) {
            for (const m of matchAll(out, /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})/g)) {
                record(m[1], SCORES.url, 'url', ts, { command: clip(command), from: 'output' }, {});
            }
        } else {
            for (const m of matchAll(out, /https?:\/\/(?:localhost|127\.0\.0\.1):(\d{2,5})/g)) {
                record(m[1], SCORES.mention, 'mention', ts,
                    { command: clip(command), from: 'output' }, {});
            }
        }
    }

    return found;
}

function* matchAll(text, re) {
    if (!text) return;
    // Guard against pathological output.
    const t = text.length > 200_000 ? text.slice(0, 200_000) : text;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(t)) !== null) yield m;
}

function clip(s, n = 160) {
    const one = String(s || '').replace(/\s+/g, ' ').trim();
    return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

/**
 * Is something accepting connections on this port right now?
 *
 * `host` is 127.0.0.1 for everything that asks about a dev server — that is the
 * address a browser will use, and the only one a Windows-side server under
 * mirrored networking answers on. ports.js also asks about `::1`, because a
 * listener bound there alone is invisible from IPv4 and would otherwise be
 * handed out as free.
 */
function isListening(port, timeout = 300, host = '127.0.0.1') {
    return new Promise((resolve) => {
        const sock = new net.Socket();
        let done = false;
        const finish = (v) => { if (!done) { done = true; sock.destroy(); resolve(v); } };
        sock.setTimeout(timeout);
        sock.once('connect', () => finish(true));
        sock.once('timeout', () => finish(false));
        sock.once('error', () => finish(false));
        sock.connect(port, host);
    });
}

/**
 * Does this port answer HTTP — is it something a browser preview can show?
 *
 * A TCP connect is not enough: a database, a debugger or a language server
 * accepts connections too, and a preview of one is a blank page with a spinner.
 * Any status line counts, 404 and 500 included — a dev server with no route at
 * `/` is still a dev server, and the address bar is right there to fix the path.
 *
 * Cached briefly per port, because the channel strip polls every 25 seconds per
 * open session and a GET to a busy dev server is not free the way a connect is.
 */
const HTTP_CACHE_MS = 10 * 1000;
const httpCache = new Map();   // port -> {at, value}

function isHttp(port, timeout = 600, { fresh = false } = {}) {
    const hit = !fresh && httpCache.get(port);
    if (hit && Date.now() - hit.at < HTTP_CACHE_MS) return Promise.resolve(hit.value);
    return new Promise((resolve) => {
        let done = false;
        const finish = (v) => {
            if (done) return;
            done = true;
            httpCache.set(port, { at: Date.now(), value: v });
            resolve(v);
        };
        // GET rather than HEAD: plenty of dev servers answer HEAD with nothing
        // or hang on it. The body is thrown away unread.
        const req = http.request({
            host: '127.0.0.1', port, path: '/', method: 'GET',
            headers: { Accept: 'text/html,*/*' }, timeout,
        }, (res) => {
            finish(Number.isInteger(res.statusCode) && res.statusCode > 0);
            res.destroy();
        });
        req.on('timeout', () => { req.destroy(); finish(false); });
        req.on('error', () => finish(false));
        req.end();
    });
}

// Evidence at or above this is a session saying it *started* something: a
// startup banner it printed, a --port it passed.
// Below it are mentions and stray URLs, which say only that a port was talked
// about. The ladder already drew that line; this is where it gets used.
const STARTED_IT = SCORES.portFlag;

/**
 * Which sessions last held each port.
 *
 * A dead port has no holder left to ask, and the transcript cannot settle it
 * either: `pgrep -f "vite dev --port 5002"` looks like a start command to any
 * regex hunting for one. Without this, a session that only checked whether
 * another session's server was up gets a "stopped" chip for that server once it
 * goes down. The map lives as long as the bridge process and is updated on
 * every sweep, so it holds the last answer the kernel gave while the port was
 * still up.
 *
 * @type {Map<number, string[]>}
 */
const lastHolder = new Map();

function noteHolders(held) {
    for (const [port, h] of held) {
        if (h.sessions.length) lastHolder.set(port, h.sessions);
        else lastHolder.delete(port);
    }
}

/**
 * The kernel's range for ports handed out to `listen(0)` and outgoing sockets.
 *
 * An agent's session starts a lot of processes that listen on some random port:
 * browsers under Playwright, debuggers, MCP servers. None of them is a dev
 * server. A port nobody chose falls in this range, and a port somebody typed
 * almost never does. So a port found only in the socket table has to be outside
 * this range to count. A port the transcript also names is exempt.
 */
function ephemeralRange() {
    try {
        const [lo, hi] = fs.readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8')
            .trim().split(/\s+/).map(Number);
        if (Number.isInteger(lo) && Number.isInteger(hi)) return [lo, hi];
    } catch { /* not Linux, or no /proc */ }
    return [32768, 60999];
}

/**
 * Rank detected ports for display, and drop the ones that are not this
 * session's.
 *
 * The ranking is a preference among things worth showing. The attribution below
 * it is a rule about what is worth showing at all, and it comes first. A port
 * held by a process another session started, or running in another worktree, is
 * not this session's dev server, however strong the evidence that this session
 * once mentioned it.
 *
 * Attribution, strongest first:
 *   1. The holder's environment names a session (or, for an orchestrator's
 *      process in a worker's worktree, that worker: attribute()). It is ours iff
 *      that is us.
 *   2. The holder names no session (started by hand). It is ours iff its cwd
 *      is in our workspace.
 *   3. Nothing on this side holds it (a Windows-side server). It is ours on
 *      the transcript's word, if the transcript says we started it.
 *
 * @param {Array}  candidates  the values of the map from detect()
 * @param {object} titles      DevBrowser's port -> name map; names chips, decides nothing
 * @param {object} session     {id, workspace, worktreeName, projectName, lastTs}
 * @param {{held?: Map}} [opts] a heldPorts() sweep already made, for a caller
 *                             asking about many sessions at once
 */
async function enrich(candidates, titles = {}, session = {}, opts = {}) {
    const held = opts.held || await heldPorts();
    noteHolders(held);
    const me = session.id || null;
    const mine = workspaceOf(session.workspace);
    const sessionNames = [session.worktreeName, session.projectName]
        .filter(Boolean).map(s => s.toLowerCase());

    // Servers this session's own processes are holding. The transcript never
    // has to name them in a form the regexes above recognise.
    if (me) {
        const known = new Set(candidates.map(c => c.port));
        const [elo, ehi] = ephemeralRange();
        const extra = [];
        for (const [port, h] of held) {
            if (known.has(port) || h.protectedBy || !h.sessions.includes(me)) continue;
            if (PORT_DENYLIST.has(port) || port < 1024 || (port >= elo && port <= ehi)) continue;
            extra.push({ port, score: STARTED_IT, title: null, source: 'process', ts: null,
                evidence: null, background: false, startedTs: null, killedTs: null });
        }
        candidates = candidates.concat(extra);
    }

    const live = await Promise.all(candidates.map(c => isListening(c.port)));

    let elsewhere = 0;

    const ranked = candidates.map((c, i) => {
        // Who actually holds it, according to the kernel. No entry means nothing
        // on this side does: a Windows-side server, or a port that has just gone.
        const holder = held.get(c.port) || null;
        const sessions = holder ? holder.sessions : [];
        const workspaces = holder ? holder.workspaces : [];
        const protectedBy = holder ? holder.protectedBy : null;
        // `ss` lists only listening sockets, so a holder is proof enough. The
        // connect probe matters when nothing on this side holds the port, and
        // for a server bound to an address that 127.0.0.1 does not reach.
        const listening = live[i] || Boolean(holder);

        const dbTitle = titles[String(c.port)] || null;
        const title = dbTitle || c.title || null;

        let ours;
        if (me && sessions.length) ours = sessions.includes(me);
        else ours = Boolean(mine) && workspaces.includes(mine);
        ours = ours && !protectedBy;
        // Held, and not by us. This is the bleed, named.
        const foreign = !protectedBy && (sessions.length > 0 || workspaces.length > 0) && !ours;
        if (foreign && listening) elsewhere++;

        // A dead port some other session was last seen holding.
        const last = !listening ? lastHolder.get(c.port) : null;
        const heldElsewhere = Boolean(last && !(me && last.includes(me)));

        let rank = c.score;
        if (listening) rank += 120;
        // Worth far more than any textual signal, because it is not a signal. It
        // is the session the process was started by.
        if (ours) rank += 200;

        // Only kept for the UI, which uses it to decide whether opening a tab
        // should also name it. It no longer affects the rank.
        const owned = Boolean(dbTitle && sessionNames.includes(dbTitle.toLowerCase()));

        // The agent's last action on this port was to kill it. Something
        // answering on the port overrules that — it is evidently back up.
        const stopped = !listening
            && Boolean(c.killedTs && (!c.startedTs || c.killedTs > c.startedTs));
        if (stopped) rank -= 100;

        // Decay by how long ago the port was last mentioned, relative to the end
        // of the conversation. Ports from days-old turns are history, not state.
        const age = c.ts && session.lastTs
            ? Date.parse(session.lastTs) - Date.parse(c.ts) : 0;
        if (age > 0) rank -= Math.min(60, Math.floor(age / (6 * 3600 * 1000)) * 12);

        return {
            port: c.port,
            title,
            titled: Boolean(dbTitle),
            owned,
            listening,
            stopped,
            source: c.source,
            rank,
            score: c.score,
            background: c.background,
            lastSeen: c.ts,
            evidence: c.evidence,
            // Attribution, for the UI and for anyone debugging why a chip is or
            // is not there.
            session: sessions[0] || null,
            workspace: workspaces[0] || null,
            ours,
            foreign: foreign || heldElsewhere,
            protectedBy,
            // Deprecated: DevBrowser titles no longer veto anything. Still sent,
            // always false, so older clients see no missing field.
            titledElsewhere: false,
            // Nothing this side vouches for it either way, so it is shown on
            // this session's own word.
            unverified: listening && !ours && !foreign && !protectedBy,
            pids: holder ? holder.pids : [],
        };
    });

    ranked.sort((a, b) => b.rank - a.rank);

    // A live chip means "your dev server, right now". Either the kernel says it
    // is ours, or nothing vouches for it either way and this session started it
    // rather than just naming it.
    const liveOnes = ranked.filter(p => p.listening && !p.protectedBy
        && (p.ours || (p.unverified && p.score >= STARTED_IT)));

    // Dead ports are history worth keeping ("the server you started is gone"),
    // but only for a session that did start one. A bare mention of a port that
    // is not even running is nothing.
    const deadOnes = ranked
        .filter(p => !p.listening && !p.foreign && !p.protectedBy && p.score >= STARTED_IT)
        .slice(0, liveOnes.length ? 2 : 4);

    // Only the ports that survive get an HTTP probe; the ranking above may look
    // at dozens. A dead port cannot be previewed, so it is simply false.
    const probed = await Promise.all(liveOnes.map(p => isHttp(p.port)));
    liveOnes.forEach((p, i) => { p.http = probed[i]; });
    deadOnes.forEach((p) => { p.http = false; });

    return { ports: liveOnes.concat(deadOnes), total: ranked.length, elsewhere };
}

// ---------------------------------------------------------------------------
// Stopping one
// ---------------------------------------------------------------------------
// The chip says a port is answering; this is what lets the same chip stop it.
// It works from the socket rather than from the transcript: whatever the agent
// typed to start the server, the process holding the port is the one to signal.

/**
 * Processes that are never a dev server, however they got hold of a port.
 *
 * A bridge is a TGXCode instance like this one, and killing it takes its
 * turns down with it — `claude` reads stdin, so the closed pipe reads as
 * end-of-input and the turn stops mid-flight. A `claude` process *is* a turn.
 * Neither is something a button in this UI should be able to end by accident.
 */
function protectedAs(cmdline) {
    const argv = cmdline.split('\0').filter(Boolean);
    const joined = argv.join(' ');
    const argv0 = (argv[0] || '').split('/').pop();
    if (/bridge\/server\.js/.test(joined)) return 'a TGXCode bridge';
    // The Playwright CDP relay an agent's preview tools listen on. It drives the
    // desktop's preview, so it is no more a dev server than the bridge is, and
    // bridge/preview-proxy.js refuses any port held by something named here.
    if (/bridge\/preview-mcp\.js/.test(joined)) return 'a TGXCode preview relay';
    if (argv0 === 'claude' || /claude-code\/cli\.js|\.claude\/local\/claude/.test(joined)) {
        return 'a claude agent process';
    }
    return null;
}

/**
 * One `ss` sweep: every port being listened on here, and the pids holding it.
 *
 * Several pids can share one listening socket (a forked worker pool), so each
 * port maps to a list. Shelling out once and reading the whole table beats one
 * call per port — enrich() asks about every candidate a transcript mentioned,
 * which is routinely a dozen.
 *
 * @returns {Promise<Map<number, number[]>>}
 */
function ssListening() {
    return new Promise((resolve) => {
        execFile('ss', ['-ltnpH'], { timeout: 3000, maxBuffer: 4 << 20 }, (err, stdout) => {
            const byPort = new Map();
            if (err || !stdout) return resolve(byPort);
            for (const line of stdout.split('\n')) {
                // LISTEN 0 511 127.0.0.1:45899 0.0.0.0:* users:(("node",pid=1234,fd=21))
                const local = line.trim().split(/\s+/)[3];
                if (!local) continue;
                const port = Number(local.slice(local.lastIndexOf(':') + 1));
                if (!Number.isInteger(port)) continue;
                let pids = byPort.get(port);
                if (!pids) { pids = new Set(); byPort.set(port, pids); }
                for (const m of matchAll(line, /pid=(\d+)/g)) pids.add(Number(m[1]));
            }
            for (const [port, pids] of byPort) byPort.set(port, [...pids]);
            resolve(byPort);
        });
    });
}

/**
 * The directory a process is running in.
 *
 * readlink appends " (deleted)" when the directory has been removed since —
 * routine here, because worktrees get deleted while their dev server is still
 * up. Strip it: the path still says which workspace the process belongs to,
 * which is the only thing being asked.
 */
function cwdOf(pid) {
    try {
        return fs.readlinkSync(`/proc/${pid}/cwd`).replace(/ \(deleted\)$/, '');
    } catch { return null; }
}

/**
 * Which session started a process, from the environment it was started with.
 *
 * `claude` sets CLAUDE_CODE_SESSION_ID for every command its agent runs, and a
 * process keeps the environment it was exec'd with even after its parent exits,
 * so this outlives the reparenting that defeats walking the process tree.
 * TGXCODE_SESSION_ID comes first: terminal.js sets it on a session's own
 * terminal pane, where the bridge's inherited CLAUDE_CODE_SESSION_ID (if the
 * bridge was itself started from a session) would name the wrong session.
 *
 * A Codex session's commands carry both of Codex's: TGXCODE_SESSION_ID, which the
 * bridge sets through `shell_environment_policy` when it resumes a thread, and
 * CODEX_THREAD_ID, which Codex sets on every command itself — the only one a
 * brand-new thread has, since its id is not known until Codex has minted it (see
 * threadConfig in bridge/runtimes/codex/process.js). A thread id is a session id
 * here, so CODEX_THREAD_ID ranks above CLAUDE_CODE_SESSION_ID for the pane's
 * reason: a Codex command can inherit the latter from whatever started the bridge.
 *
 * Reading another user's environ is EACCES, and a pid can be gone by the time
 * it is read. Both give null, and the caller falls back to the cwd.
 */
function sessionOf(pid) {
    let environ;
    try { environ = fs.readFileSync(`/proc/${pid}/environ`, 'utf8'); } catch { return null; }
    let claude = null;
    let codex = null;
    for (const kv of environ.split('\0')) {
        if (kv.startsWith('TGXCODE_SESSION_ID=')) return kv.slice(19) || null;
        if (kv.startsWith('CODEX_THREAD_ID=')) codex = kv.slice(16) || null;
        if (kv.startsWith('CLAUDE_CODE_SESSION_ID=')) claude = kv.slice(23) || null;
    }
    return codex || claude;
}

/** `{orchestrators, summaryOf}`, or null before init: who works for whom. */
let crew = null;

/**
 * Told once by the bridge. Without it every process belongs to whoever its
 * environment names.
 *
 * @param {object|null} d  orchestrators — bridge/orchestrators.js;
 *                         summaryOf(sessionId) — the index's summary, or null
 */
function init(d) {
    crew = d && d.orchestrators ? d : null;
}

/** The worktree a directory is in, or null for a main checkout or none. */
function worktreeAt(dir) {
    const at = workspaceOf(dir);
    return at && worktreeBaseOf(at) ? at : null;
}

/**
 * Whose a process is, given the session its environment names and where it runs.
 *
 * The named session, except for an orchestrator's process running in one of its
 * workers' own worktrees: the more specific of the two sessions has it. Only
 * downwards, from an orchestrator to its own worker, and only into a worktree
 * that is not the orchestrator's — two sessions sharing a checkout are told
 * apart by the environment, and a directory must not take that back.
 *
 * Several workers can share one worktree (a reviewer started beside the author).
 * The one it was made for wins, then the earliest spawned.
 */
function attribute(starter, cwd) {
    if (!crew || !starter || !cwd) return starter;
    const o = crew.orchestrators.get(starter);
    if (!o || !o.workers.length) return starter;
    const here = worktreeAt(cwd);
    if (!here) return starter;
    const treeOf = (s) => worktreeAt(s && s.worktree && s.worktree.path);
    if (treeOf(crew.summaryOf(starter)) === here) return starter;
    const claims = [];
    for (const w of o.workers) {
        const s = crew.summaryOf(w.id);
        // A deleted worker has no card to put the server on.
        if (!s) continue;
        if (treeOf(w) === here) claims.push({ w, rank: 0 });
        else if (treeOf(s) === here || worktreeAt(w.cwd) === here) claims.push({ w, rank: 1 });
    }
    claims.sort((a, b) => a.rank - b.rank || a.w.spawnedAt - b.w.spawnedAt);
    return claims.length ? claims[0].w.id : starter;
}

/**
 * Which session and workspace each listening port belongs to, from the kernel.
 *
 * A port with no entry here is either not listening or held by something with
 * no Linux pid — the two are told apart by isListening(), and the caller has to
 * treat the second case differently because there is nothing to attribute.
 *
 * @returns {Promise<Map<number, {pids: number[], sessions: string[],
 *     workspaces: string[], protectedBy: string|null}>>}
 */
async function heldPorts() {
    const byPort = await ssListening();
    const out = new Map();
    for (const [port, pids] of byPort) {
        const sessions = [...new Set(
            pids.map(pid => attribute(sessionOf(pid), cwdOf(pid))).filter(Boolean))];
        const workspaces = [...new Set(
            pids.map(cwdOf).filter(Boolean).map(workspaceOf).filter(Boolean))];
        // A bridge or a `claude` is never somebody's dev server, however
        // convincingly its working directory says it belongs to you — the
        // everyday instance runs in the main checkout, so a session there would
        // otherwise be offered a green chip, and a stop button, for the app it
        // is being displayed in. protectedAs already refuses to signal these;
        // this stops them being presented as yours in the first place.
        const protectedBy = pids.map(protectedOf).find(Boolean) || null;
        out.set(port, { pids, sessions, workspaces, protectedBy });
    }
    return out;
}

/** What kind of untouchable process this pid is, if it is one. */
function protectedOf(pid) {
    if (pid === process.pid || pid === process.ppid) return 'this bridge';
    try {
        return protectedAs(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'));
    } catch { return null; }
}

/**
 * Who is listening on a port, with enough about each to decide whether to
 * signal it.
 *
 * Only Linux sockets are visible here. WSL's mirrored networking means a
 * Windows-side server answers on 127.0.0.1 too but has no pid on this side —
 * that reads as an empty list, and the caller says so rather than guessing.
 */
async function owners(port) {
    const pids = (await ssListening()).get(Number(port)) || [];
    return pids.map((pid) => {
        let cmdline = '';
        try { cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { /* gone */ }
        const cwd = cwdOf(pid);
        return {
            pid,
            cwd,
            session: attribute(sessionOf(pid), cwd),
            command: clip(cmdline.split('\0').filter(Boolean).join(' '), 120),
            protectedAs: pid === process.pid || pid === process.ppid
                ? 'this bridge' : protectedAs(cmdline),
        };
    });
}

/** Poll until nothing answers on the port, or the deadline passes. */
async function waitGone(port, ms) {
    const deadline = Date.now() + ms;
    for (;;) {
        if (!await isListening(port, 200)) return true;
        if (Date.now() >= deadline) return false;
        await new Promise(r => setTimeout(r, 150));
    }
}

/**
 * Stop whatever is listening on `port`: SIGTERM, and SIGKILL only if the socket
 * is still up after a grace period. Signals go to the listening pids themselves,
 * not their process group — a server the agent started in the foreground of a
 * Bash call shares a group with the shell that `claude` is waiting on.
 */
async function stop(port, { graceMs = 2500, hardMs = 1500 } = {}) {
    const found = await owners(port);
    if (!found.length) {
        return { ok: false, reason: 'no-owner', listening: await isListening(port) };
    }
    const guarded = found.find(o => o.protectedAs);
    if (guarded) {
        return { ok: false, reason: 'protected', what: guarded.protectedAs, pid: guarded.pid };
    }

    const pids = found.map(o => o.pid);
    const signal = (sig) => {
        let sent = 0;
        let denied = false;
        for (const pid of pids) {
            try { process.kill(pid, sig); sent++; }
            catch (err) { if (err.code === 'EPERM') denied = true; }  // ESRCH: already gone
        }
        return { sent, denied };
    };

    const term = signal('SIGTERM');
    if (!term.sent && term.denied) return { ok: false, reason: 'not-permitted', pids };
    if (await waitGone(port, graceMs)) {
        return { ok: true, port, pids, commands: found.map(o => o.command), escalated: false };
    }

    signal('SIGKILL');
    const gone = await waitGone(port, hardMs);
    return {
        ok: gone, port, pids, commands: found.map(o => o.command), escalated: true,
        reason: gone ? null : 'still-listening',
    };
}

module.exports = {
    init, detect, enrich, isListening, isHttp, owners, heldPorts, sessionOf, attribute, stop, protectedAs,
};
