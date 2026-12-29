'use strict';

// Signing in to a Claude or Codex account from the app.
//
// The CLI does the signing in. This starts one in the account's own directory, asks
// it for a login, shows the address it gives, and waits. The token goes from the
// provider to the CLI to the CLI's own file; it never passes through here.
//
//   starting → waiting → finishing → done
//                     ↘ failed | cancelled
//
// **What comes back is an address, not a code.** Both CLIs listen on localhost and
// the provider sends the browser there, so usually nobody copies anything. When the
// browser cannot reach it (Windows not forwarding to WSL, a browser on another
// machine), the address it failed to open still holds everything. `submit` takes that
// address and opens it from here, on the machine the CLI is on. It is matched against
// the attempt's own redirect address and `state` first, so this cannot be made to
// fetch anything else. A pasted code goes to Claude as `claude_oauth_callback`.
//
// **Nothing here is logged**, and the addresses leave this file only in publicOf(),
// to the machine itself, while the attempt is waiting. Events carry neither.
//
// **A new account exists once it is signed in, not before.** Its directory is made
// first, because the CLI has to have somewhere to write, and holds MARK until the
// account is on the list. One left by a bridge that died is swept by the next login.
//
// docs/plans/29-accounts.md, *Login*, has what was measured of each CLI.

const { execFile, spawn } = require('child_process');
const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const cfg = require('./config');
const homes = require('./account-homes');
const { isBuiltin } = require('./accounts');
const { spawnAppServer, initialize, withAppServer } = require('./codex/client');
const { deleteBoth } = require('./legacy-env');

/** How long the person has. Both providers' own pages give up in about this. */
const TTL_MS = 15 * 60_000;
const START_MS = 30_000;
const ASK_MS = 20_000;
const MARK = '.tgxcode-signing-in';
const STALE_MARK_MS = 60 * 60_000;
/** Finished attempts stay readable this long, for a window that was not looking. */
const KEEP_MS = 5 * 60_000;
const LIVE = new Set(['starting', 'waiting', 'finishing']);

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** The environment a CLI run by the bridge for itself gets, on `account`. */
function childEnv(account) {
    const env = { ...process.env, ...homes.envFor(account) };
    delete env.CLAUDE_CODE_ENTRYPOINT;
    delete env.CLAUDE_CODE_SIMPLE;
    delete env.CLAUDECODE;
    delete env.TGXCODE_SESSION_ID;
    deleteBoth(env, 'PORT');
    return env;
}

const workdir = () => { fs.mkdirSync(cfg.STATE_DIR, { recursive: true }); return cfg.STATE_DIR; };

// ── who is signed in ──────────────────────────────────────────────────────

function claudeStatus(account) {
    return new Promise((resolve, reject) => {
        execFile(cfg.CLAUDE_BIN, ['auth', 'status', '--json'],
            { env: childEnv(account), cwd: workdir(), timeout: ASK_MS }, (err, stdout) => {
                // Signed out is exit 1 with the same JSON, so the output decides.
                let o;
                try { o = JSON.parse(stdout); } catch {
                    reject(new Error(err && err.code === 'ENOENT' ? 'the claude command was not found'
                        : 'claude did not say who is signed in'));
                    return;
                }
                resolve({ signedIn: o.loggedIn === true, identity: {
                    email: str(o.email), org: str(o.orgName), plan: str(o.subscriptionType) } });
            });
    });
}

async function codexStatus(account) {
    const { account: a } = await withAppServer(rpc => rpc.request('account/read', { refreshToken: false }),
        { timeoutMs: ASK_MS, cwd: workdir(), env: childEnv(account) });
    return { signedIn: !!a, identity: { email: str(a && a.email), org: null, plan: str(a && a.planType) } };
}

/** Ask the account's CLI who it is signed in as. `{signedIn, identity}`, or a throw. */
const whoIs = (account) => (account.runtime === 'codex' ? codexStatus : claudeStatus)(account);

// ── one attempt's CLI ─────────────────────────────────────────────────────
//
// Each driver returns `{started, finished, code?, stop}`: `started` resolves with what
// to show, `finished` when the CLI has the login, and `stop` ends the process.

function gone(child) {
    return new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null || !child.pid) { resolve(); return; }
        child.once('exit', resolve);
        setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 3000).unref();
        setTimeout(resolve, 4000).unref();
    });
}

function driveClaude(account) {
    // No settings and no servers: this process is here for one control request, and a
    // hook or an MCP server starting would be somebody else's work.
    const child = spawn(cfg.CLAUDE_BIN, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--verbose', '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config',
        '--mcp-config', '{"mcpServers":{}}'],
    { cwd: workdir(), env: childEnv(account), stdio: ['pipe', 'pipe', 'ignore'] });
    const waiting = new Map();
    const fail = (message) => { for (const w of waiting.values()) w.reject(new Error(message)); waiting.clear(); };
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
        buf += d;
        for (let i; (i = buf.indexOf('\n')) >= 0;) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            let r;
            try { r = JSON.parse(line); } catch { continue; }
            if (r.type !== 'control_response' || !r.response) continue;
            const w = waiting.get(r.response.request_id);
            if (!w) continue;
            waiting.delete(r.response.request_id);
            if (r.response.subtype === 'success') w.resolve(r.response.response || {});
            else w.reject(new Error(str(r.response.error) || 'Claude Code refused the sign-in'));
        }
    });
    child.stdin.on('error', () => { /* 'exit' says it */ });
    child.on('error', (err) => fail(err.code === 'ENOENT' ? 'the claude command was not found' : err.message));
    child.on('exit', () => fail('Claude Code stopped before the sign-in finished'));
    let n = 0;
    const ask = (request) => new Promise((resolve, reject) => {
        const id = `login-${++n}`;
        waiting.set(id, { resolve, reject });
        child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: id, request })}\n`);
    });
    let finish;
    const finished = new Promise((resolve, reject) => { finish = { resolve, reject }; });
    finished.catch(() => { /* `started` may be what is being awaited */ });
    const started = (async () => {
        await ask({ subtype: 'initialize' });
        const r = await ask({ subtype: 'claude_authenticate', loginWithClaudeAi: true });
        if (!str(r.automaticUrl) && !str(r.manualUrl)) throw new Error('Claude Code gave no address to sign in at');
        ask({ subtype: 'claude_oauth_wait_for_completion' }).then(finish.resolve, finish.reject);
        return { url: str(r.automaticUrl) || r.manualUrl, manualUrl: str(r.manualUrl) };
    })();
    return {
        started, finished,
        // Its answer is the wait's as well, so a refusal is reported once, by that.
        code: (code, state) => { ask({ subtype: 'claude_oauth_callback', authorizationCode: code, state }).catch(() => {}); },
        stop: () => {
            try { child.stdin.end(); child.kill('SIGTERM'); } catch { /* gone */ }
            return gone(child);
        },
    };
}

function driveCodex(account, method) {
    const { child, rpc } = spawnAppServer({ env: childEnv(account), cwd: workdir() });
    let loginId = null;
    let finish;
    const finished = new Promise((resolve, reject) => { finish = { resolve, reject }; });
    finished.catch(() => { /* as above */ });
    rpc.onNotification('account/login/completed', (p) => {
        if (loginId && p.loginId && p.loginId !== loginId) return;
        if (p.success) finish.resolve();
        else finish.reject(new Error(str(p.error) || 'Codex could not sign in'));
    });
    child.on('error', (err) => finish.reject(new Error(err.code === 'ENOENT' ? 'the codex command was not found' : err.message)));
    child.on('exit', () => finish.reject(new Error('Codex stopped before the sign-in finished')));
    const started = (async () => {
        await initialize(rpc);
        const r = await rpc.request('account/login/start', { type: method === 'device' ? 'chatgptDeviceCode' : 'chatgpt' });
        loginId = r.loginId || null;
        if (method === 'device') return { url: r.verificationUrl, userCode: r.userCode };
        return { url: r.authUrl };
    })();
    return {
        started, finished,
        stop: async () => {
            if (loginId) {
                await Promise.race([rpc.request('account/login/cancel', { loginId }).catch(() => {}),
                    new Promise(r => setTimeout(r, 1000))]);
            }
            try { child.stdin.end(); child.kill('SIGTERM'); } catch { /* gone */ }
            return gone(child);
        },
    };
}

// ── what the browser came back with ───────────────────────────────────────

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const parseUrl = (s) => { try { return new URL(s); } catch { return null; } };

/**
 * Read what was pasted, or what the login view ended on, against what this attempt is
 * waiting for: `{replay}` is an address to open here, `{code, state}` is for the CLI.
 * Throws a 400 for anything else. Pure.
 */
function readAnswer(text, { url, manualUrl }) {
    const s = str(text);
    if (!s || s.length > 8192) throw refuse(400, 'bad-answer', 'Paste the code, or the whole address of the last page.');
    const expected = [url, manualUrl].map(u => parseUrl(u || '')).filter(Boolean).map(u => ({
        redirect: parseUrl(u.searchParams.get('redirect_uri') || ''), state: u.searchParams.get('state') }));
    const wrong = () => refuse(400, 'wrong-state', 'That is from a different sign-in. Use the page this one opened.');
    const at = /^https?:\/\//i.test(s) ? parseUrl(s) : null;
    if (at) {
        const e = expected.find(({ redirect: r }) => r && r.pathname === at.pathname && r.protocol === at.protocol
            && r.port === at.port && (r.hostname === at.hostname || (LOOPBACK.has(r.hostname) && LOOPBACK.has(at.hostname))));
        if (!e) throw refuse(400, 'bad-answer', 'That is not the address the sign-in ends on. It is the page that opens after you approve.');
        if (!e.state || at.searchParams.get('state') !== e.state) throw wrong();
        if (LOOPBACK.has(e.redirect.hostname)) {
            // Ours with the answer's query, so host, port and path cannot be chosen.
            const replay = new URL(e.redirect);
            replay.search = at.search;
            return { replay: replay.href };
        }
        const code = at.searchParams.get('code');
        if (!code) throw refuse(400, 'bad-answer', 'There is no code in that address.');
        return { code, state: e.state };
    }
    // The page that shows a code shows `code#state`.
    const [code, state] = s.split('#');
    const own = expected.map(e => e.state).find(Boolean) || null;
    if (/\s/.test(s) || !code || !manualUrl) throw refuse(400, 'bad-answer', 'Paste the whole address of the last page.');
    if (state && state !== own) throw wrong();
    return { code, state: own };
}

/** Open the CLI's own localhost address, as the browser would have. */
function replay(url) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, { timeout: 30_000 }, (res) => { res.resume(); res.on('end', resolve); });
        req.on('timeout', () => req.destroy(new Error('it did not answer')));
        req.on('error', () => reject(refuse(502, 'unreachable', 'The sign-in is no longer listening. Start it again.')));
    });
}

// ── the attempts ──────────────────────────────────────────────────────────

/** An attempt as the machine itself is shown it. The addresses only while they are of use. */
function publicOf(a) {
    const open = a.state === 'waiting';
    return {
        id: a.id, runtime: a.runtime, method: a.method, state: a.state, accountId: a.accountId, isNew: a.isNew,
        url: open ? a.url : null, manualUrl: open ? a.manualUrl : null, userCode: open ? a.userCode : null,
        error: a.error, code: a.code, startedAt: a.startedAt, expiresAt: a.expiresAt,
    };
}

const sameLogin = (a, b) => !!a.email && a.email === b.email && (a.org || null) === (b.org || null);

class AccountLogins extends EventEmitter {
    /** @param {{accounts: import('./accounts').Accounts}} o  emits `changed` with an attempt, `accounts` when the list moved */
    constructor({ accounts, ttlMs = TTL_MS }) {
        super();
        this.accounts = accounts;
        this.ttlMs = ttlMs;
        this.attempts = new Map();
    }

    list() { return [...this.attempts.values()].map(publicOf); }
    get(id) { const a = this.attempts.get(id); return a ? publicOf(a) : null; }

    /**
     * Start signing in: to a new account, or to the one `accountId` names. Resolves
     * once there is something to show. One at a time for each runtime, because Codex
     * listens on a fixed port and two sign-in pages are one too many to tell apart.
     */
    async start({ runtime, accountId = null, label = null, color = null, method = 'browser' }) {
        const busy = [...this.attempts.values()].find(a => a.runtime === runtime && LIVE.has(a.state));
        if (busy) throw Object.assign(refuse(409, 'login-running', 'A sign-in is already open.'), { attempt: publicOf(busy) });
        const existing = accountId ? this.accounts.require(accountId, runtime) : null;
        if (!existing) this.accounts.checkRoom(runtime);
        this._sweep();
        const account = existing || { id: this.accounts.newId(), runtime };
        const now = Date.now();
        const a = {
            id: crypto.randomBytes(8).toString('hex'), runtime, method, state: 'starting',
            accountId: account.id, isNew: !existing, account, label, color,
            url: null, manualUrl: null, userCode: null, error: null, code: null,
            startedAt: now, expiresAt: now + this.ttlMs, driver: null, timer: null,
        };
        this.attempts.set(a.id, a);
        const slow = setTimeout(() => this._end(a, 'failed', 'The sign-in did not start in time.', 'timeout'), START_MS);
        try {
            if (!existing) {
                const { home } = homes.ensure(account);
                fs.writeFileSync(path.join(home, MARK), '', { mode: 0o600 });
            }
            a.driver = runtime === 'codex' ? driveCodex(account, method) : driveClaude(account);
            const shown = await a.driver.started;
            if (a.state !== 'starting') return publicOf(a);
            Object.assign(a, { url: shown.url || null, manualUrl: shown.manualUrl || null, userCode: shown.userCode || null });
            a.driver.finished.then(() => this._finish(a), err => this._end(a, 'failed', err.message));
            a.timer = setTimeout(() => this._end(a, 'failed', 'Nobody signed in for fifteen minutes.', 'timeout'), this.ttlMs);
            a.timer.unref();
            this._set(a, 'waiting');
        } catch (err) {
            await this._end(a, 'failed', err.message);
        } finally {
            clearTimeout(slow);
        }
        return publicOf(a);
    }

    /** What the last page's address or a pasted code says. See readAnswer. */
    async submit(id, text) {
        const a = this.attempts.get(id);
        if (!a) throw refuse(404, 'unknown-login', 'no such sign-in');
        if (a.state !== 'waiting') throw refuse(409, 'not-waiting', 'This sign-in is no longer waiting for an answer.');
        const got = readAnswer(text, a);
        if (got.replay) await replay(got.replay);
        else if (a.driver.code) a.driver.code(got.code, got.state);
        return publicOf(a);
    }

    async cancel(id) {
        const a = this.attempts.get(id);
        if (!a) throw refuse(404, 'unknown-login', 'no such sign-in');
        if (a.state === 'finishing') throw refuse(409, 'finishing', 'The sign-in has already gone through.');
        await this._end(a, 'cancelled', null);
        return publicOf(a);
    }

    /** End whatever is open. For a bridge that is stopping. */
    close() { return Promise.all([...this.attempts.values()].filter(a => LIVE.has(a.state)).map(a => this._end(a, 'cancelled', null))); }

    /** Ask who an account is signed in as and write it down. */
    async check(id) {
        const account = this.accounts.get(id);
        if (!account) throw refuse(404, 'unknown-account', 'no such account');
        const who = await whoIs(account);
        return this._note(account, who);
    }

    _note(account, { signedIn, identity }) {
        const before = this.accounts.get(account.id);
        const row = this.accounts.update(account.id, { signedIn, checkedAt: Date.now(),
            // Signed out, the CLI names nobody. The last name is still what the row is.
            ...(signedIn ? { identity } : {}) });
        if (!before || before.signedIn !== row.signedIn
            || JSON.stringify(before.identity) !== JSON.stringify(row.identity)) this.emit('accounts');
        return row;
    }

    async _finish(a) {
        if (a.state !== 'waiting') return;
        clearTimeout(a.timer);
        this._set(a, 'finishing');
        // Codex and Claude both write the login before saying so; let the process go
        // before another one reads it.
        await a.driver.stop();
        try {
            const who = await whoIs(a.account);
            if (!who.signedIn) throw new Error('The sign-in finished, but no login was saved.');
            if (a.isNew) {
                const twin = await this._twin(a, who.identity);
                if (twin) {
                    a.accountId = twin.id;
                    await this._end(a, 'failed', `That login is already here as ${twin.label}.`, 'duplicate');
                    return;
                }
                this.accounts.add({ id: a.account.id, runtime: a.runtime, color: a.color, signedIn: true, checkedAt: Date.now(),
                    identity: who.identity, label: a.label || who.identity.org || who.identity.email });
                fs.rmSync(path.join(homes.homeOf(a.account), MARK), { force: true });
                this.emit('accounts');
            } else {
                this._note(a.account, who);
            }
            this._set(a, 'done');
            this._forget(a);
        } catch (err) {
            await this._end(a, 'failed', err.message);
        }
    }

    /** The account already signed in as this identity. The built-in one is asked, as nobody may have yet. */
    async _twin(a, identity) {
        const builtin = this.accounts.get(a.runtime);
        if (!builtin.checkedAt) { try { await this.check(builtin.id); } catch { /* not installed, or not saying */ } }
        return this.accounts.list(a.runtime).find(x => x.signedIn && sameLogin(x.identity, identity)) || null;
    }

    async _end(a, state, error, code = null) {
        if (!LIVE.has(a.state)) return;
        clearTimeout(a.timer);
        a.error = error;
        a.code = code;
        this._set(a, state);
        if (a.driver) await a.driver.stop();
        if (a.isNew && !this.accounts.get(a.account.id)) {
            try { homes.removeHome(a.account); } catch (err) {
                console.error(`[tgxcode] could not clear up a sign-in: ${err.message}`);
            }
        }
        this._forget(a);
    }

    _set(a, state) { a.state = state; this.emit('changed', publicOf(a)); }
    _forget(a) { setTimeout(() => this.attempts.delete(a.id), KEEP_MS).unref(); }

    /** Directories a bridge made for a sign-in and died before finishing. */
    _sweep() {
        if (this.accounts.broken) return;
        for (const runtime of ['claude', 'codex']) {
            let names = [];
            try { names = fs.readdirSync(path.join(homes.ROOT, runtime)); } catch { continue; }
            for (const id of names) {
                if (isBuiltin(id) || this.accounts.get(id)) continue;
                try {
                    const account = { id, runtime };
                    const { mtimeMs } = fs.statSync(path.join(homes.homeOf(account), MARK));
                    if (Date.now() - mtimeMs > STALE_MARK_MS) homes.removeHome(account);
                } catch { /* no mark: not ours to judge */ }
            }
        }
    }
}

module.exports = { AccountLogins, readAnswer, whoIs, MARK };
