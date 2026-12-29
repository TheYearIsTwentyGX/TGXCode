'use strict';

// A `claude` the bridge starts for itself, to ask one thing of an account.
//
// The counterpart of bridge/codex/client.js. `claude -p` over stream-json answers
// control requests without a turn, so nothing is spent and no session is made: a
// sign-in (bridge/account-login.js) and what is left of a quota
// (bridge/account-quota.js) are both asked this way. docs/plans/29-accounts.md,
// *S0 findings*, has what was measured.

const fs = require('fs');
const { spawn } = require('child_process');

const cfg = require('../../config');
const homes = require('../../account-homes');
const { deleteBoth } = require('../../legacy-env');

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

function gone(child) {
    return new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null || !child.pid) { resolve(); return; }
        child.once('exit', resolve);
        setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 3000).unref();
        setTimeout(resolve, 4000).unref();
    });
}

/**
 * Start one on `account`. `ask(request)` sends a control request and resolves with
 * its answer; every one still waiting is rejected when the process ends. `stop()`
 * resolves once it has.
 */
function openClaude(account) {
    // No settings and no servers: this process is here for control requests, and a
    // hook or an MCP server starting would be somebody else's work.
    const child = spawn(cfg.CLAUDE_BIN, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--verbose', '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config',
        '--mcp-config', '{"mcpServers":{}}'],
    { cwd: workdir(), env: childEnv(account), stdio: ['pipe', 'pipe', 'ignore'] });
    const waiting = new Map();
    let ended = null;
    const fail = (message) => {
        ended = ended || message;
        for (const w of waiting.values()) w.reject(new Error(ended));
        waiting.clear();
    };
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
            else w.reject(new Error((typeof r.response.error === 'string' && r.response.error.trim()) || 'Claude Code refused the request'));
        }
    });
    child.stdin.on('error', () => { /* 'exit' says it */ });
    child.on('error', (err) => fail(err.code === 'ENOENT' ? 'the claude command was not found' : err.message));
    child.on('exit', () => fail('Claude Code stopped before it answered'));
    let n = 0;
    return {
        ask: (request) => new Promise((resolve, reject) => {
            if (ended) { reject(new Error(ended)); return; }
            const id = `tgx-${++n}`;
            waiting.set(id, { resolve, reject });
            child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: id, request })}\n`);
        }),
        stop: () => {
            try { child.stdin.end(); child.kill('SIGTERM'); } catch { /* gone */ }
            return gone(child);
        },
    };
}

module.exports = { childEnv, workdir, gone, openClaude };
