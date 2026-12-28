'use strict';

// What a remote caller holding a valid token may and may not do.
//
//   node refusal-test.js [port]

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readToken } = require('./token');

const PORT = Number(process.argv[2] || 45901);
const TOKEN = readToken();

const LOCAL = { authorization: `Bearer ${TOKEN}`, 'X-Claude-Sessions-Client': '1' };
// A phone behind `tailscale serve`.
const PHONE = {
    ...LOCAL,
    'x-forwarded-for': '100.88.1.2',
    'x-forwarded-proto': 'https',
    'x-forwarded-host': 'tgdylanh.tail1234.ts.net',
};

/**
 * The attachments route takes raw bytes rather than JSON, so it needs its own caller.
 * Deliberately close to `call` below rather than folded into it: one body encoding per
 * function keeps the JSON path — every other route in this suite — unchanged.
 */
function upload(p, { headers, bytes, type = 'image/png', declare } = {}) {
    return new Promise((resolve, reject) => {
        const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || '');
        const req = http.request({
            host: '127.0.0.1', port: PORT, path: p, method: 'POST',
            headers: { ...headers, 'Content-Type': type, 'Content-Length': declare ?? payload.length },
        }, (res) => {
            const c = [];
            res.on('data', (x) => c.push(x));
            res.on('end', () => {
                const text = Buffer.concat(c).toString('utf8');
                let parsed = null;
                try { parsed = JSON.parse(text); } catch { /* html or empty */ }
                resolve({ status: res.statusCode, body: parsed, text });
                if (declare != null) req.destroy();
            });
        });
        // A refused upload is answered and then hung up on, deliberately — see
        // refuseUpload in bridge/server.js. So the write end dies with EPIPE while the
        // body is still going out, and that is the correct outcome rather than a
        // failure: the answer has already arrived. Swallowed on the socket as well as
        // the request, because once the response has ended node stops forwarding
        // socket errors to the request and an unhandled one takes the process down.
        req.on('error', () => {});
        req.on('socket', (sock) => sock.on('error', () => {}));
        // `declare` sends a Content-Length and no body, for the size refusals. Writing
        // the bytes as well races the hang-up: a reset that lands while megabytes are
        // still going out can take the 413 with it, and a promise that never settles
        // lets node exit 0 halfway through this file.
        if (declare != null) {
            req.flushHeaders();
            return;
        }
        req.write(payload);
        req.end();
    });
}

function call(method, p, { headers, body } = {}) {
    return new Promise((resolve, reject) => {
        const payload = body ? Buffer.from(JSON.stringify(body)) : null;
        const req = http.request({
            host: '127.0.0.1', port: PORT, path: p, method,
            headers: {
                ...headers,
                ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
            },
        }, (res) => {
            const c = [];
            res.on('data', (x) => c.push(x));
            res.on('end', () => {
                const text = Buffer.concat(c).toString('utf8');
                let parsed = null;
                try { parsed = JSON.parse(text); } catch { /* html or empty */ }
                resolve({ status: res.statusCode, body: parsed, text });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

let fails = 0;
function check(name, got, want) {
    const okay = got === want;
    if (!okay) fails++;
    console.log(`  ${okay ? 'ok  ' : 'FAIL'} ${name} — got ${got}, want ${want}`);
}

const HOME = os.homedir();

(async () => {
    console.log('\n--- routes a phone may not reach ---');
    check('terminals stream', (await call('GET', '/api/terminals/x/stream', { headers: PHONE })).status, 403);
    check('terminals input', (await call('POST', '/api/terminals/x/input', { headers: PHONE, body: {} })).status, 403);
    check('claude update', (await call('POST', '/api/claude-version/update', { headers: PHONE })).status, 403);
    // Both methods. The refusal has to land before the body is read, or a phone
    // could pull a checkout it is refused the restart of.
    check('restart', (await call('POST', '/api/restart', { headers: PHONE, body: {} })).status, 403);
    check('restart journal', (await call('GET', '/api/restart', { headers: PHONE })).status, 403);
    check('the shell build', (await call('GET', '/api/shell-build', { headers: PHONE })).status, 403);
    check('building a shell', (await call('POST', '/api/shell-build/release', { headers: PHONE, body: {} })).status, 403);
    check('devservers stop', (await call('POST', '/api/devservers/stop', { headers: PHONE, body: { port: 1 } })).status, 403);
    check('devbrowser status', (await call('GET', '/api/devbrowser/status', { headers: PHONE })).status, 403);
    // The browser preview is local, with one exact exception: the phone's ticket
    // for a dev server (bridge/preview-proxy.js). Port 1 is never a dev server, so
    // the route answers it — 404, or 503 where no domain is set — rather than the
    // refusal. Its neighbours, and its own GET, stay refused.
    const ticket = await call('POST', '/api/preview/proxy/ticket', { headers: PHONE, body: { port: 1024 } });
    check('a phone may ask for a preview ticket', ticket.status !== 403 || !(ticket.body && ticket.body.remote), true);
    check('preview proxy status', (await call('GET', '/api/preview/proxy', { headers: PHONE })).status, 403);
    check('a GET of the ticket route', (await call('GET', '/api/preview/proxy/ticket', { headers: PHONE })).status, 403);
    check('preview ticket by another name', (await call('POST', '/api/preview/proxy/ticket/x', { headers: PHONE, body: {} })).status, 403);
    check('preview agent', (await call('GET', '/api/preview/agent', { headers: PHONE })).status, 403);
    check('preview open', (await call('POST', '/api/preview/open', { headers: PHONE, body: { url: 'http://localhost:1' } })).status, 403);
    check('reveal', (await call('POST', '/api/sessions/abc/reveal', { headers: PHONE, body: {} })).status, 403);
    // `tgx open`: it raises a desktop window, which a phone is not in front of.
    check('opening a session in the desktop window',
        (await call('POST', '/api/sessions/abc/open', { headers: PHONE, body: {} })).status, 403);
    // Reveal's argument at file granularity, plus one of its own: pointed at a
    // .ps1 in the checkout, Windows runs it.
    check('opening a file', (await call('POST', '/api/sessions/abc/open-file', {
        headers: PHONE, body: { path: 'README.md' },
    })).status, 403);
    // Restoring a checkpoint writes files back over a working tree on this
    // machine. The list and the preview beside it are reads, and stay open.
    check('restoring files', (await call('POST', '/api/sessions/abc/checkpoints/1-before/restore', {
        headers: PHONE, body: { base: '0'.repeat(40) },
    })).status, 403);
    check('the checkpoint list, remotely', (await call('GET', '/api/sessions/abc/checkpoints',
        { headers: PHONE })).status, 404);
    check('mkdir', (await call('POST', '/api/fs/mkdir', {
        headers: PHONE, body: { parent: HOME, name: 'x' },
    })).status, 403);
    // Creating a repository under the user's account and pushing this machine's
    // files to it. The reads beside it stay open.
    check('publishing to GitHub', (await call('POST', '/api/github/publish', {
        headers: PHONE, body: { cwd: HOME, owner: 'x', name: 'x' },
    })).status, 403);
    // Cloning is publish's mirror: it writes a repository onto this disk.
    check('cloning from GitHub', (await call('POST', '/api/github/clone', {
        headers: PHONE, body: { repo: 'a/b', parent: HOME },
    })).status, 403);
    // create_project's ask and its dry run are this machine's. Answering a card
    // is not refused here: a missing ask is the route's 409, not the 403.
    check('asking for a project', (await call('POST', '/api/projects/ask', {
        headers: PHONE, body: { sessionId: 'abc', path: `${HOME}/x`, prompt: 'x' },
    })).status, 403);
    check('the project path check', (await call('GET', '/api/projects/check?path=%2Ftmp',
        { headers: PHONE })).status, 403);
    check('denying a project card from a phone', (await call('POST', '/api/projects/asks/nope/deny', {
        headers: PHONE, body: {},
    })).status, 409);
    check('approving a project card from a phone', (await call('POST', '/api/projects/asks/nope/approve', {
        headers: PHONE, body: {},
    })).status, 409);
    check('the project cards, remotely', (await call('GET', '/api/projects/asks', { headers: PHONE })).status, 200);
    // Opening a path is the mkdir clause with a window on the end of it, and the
    // path comes out of a transcript rather than out of the app.
    check('opening a path', (await call('POST', '/api/fs/open', {
        headers: PHONE, body: { path: `${HOME}/x.md` },
    })).status, 403);
    // Pressing a Wispr Flow chord types on this machine's keyboard, into whatever
    // window has the focus — nothing a phone should be able to reach.
    check('pressing a Wispr Flow chord', (await call('POST', '/api/wispr/press', {
        headers: PHONE, body: { id: 'anything' },
    })).status, 403);
    // And the page is told not to draw the button, so the refusal is never met.
    check('and a phone is told there is no Wispr to reach',
        (await call('GET', '/api/wispr', { headers: PHONE })).body.available, false);
    // The client-side half of the same rule: with no tgx-host tag the page cannot
    // draw the link whose click that route would refuse.
    check('and a phone is not told where the filesystem is',
        /name="tgx-host"/.test((await call('GET', '/', { headers: PHONE })).text), false);
    // Saving settings is the mkdir clause with a longer reach: it writes a file
    // in the user's home directory, and one of the keys in it names a directory
    // this app then starts `claude` in. The *read* stays open, two lines down —
    // how somebody wants a transcript folded is not a capability, and pinning
    // both here is what stops a future prefix rule taking the GET with it.
    check('saving settings', (await call('PUT', '/api/prefs', {
        headers: PHONE, body: { scope: 'user', patch: {} },
    })).status, 403);
    check('but reading them is fine', (await call('GET', '/api/prefs', { headers: PHONE })).status, 200);
    check('and so is the shortcut catalogue',
        (await call('GET', '/api/keymap', { headers: PHONE })).status, 200);
    // Push endpoints are open to the phone, which registers its own — but a
    // remote registration must be https on a public host, so a token cannot aim
    // the bridge at this machine or its network (bridge/push.js). Only refusals
    // here: the live bridge shares the user's push.json, and a registration
    // would be read by the everyday bridge too.
    check('reading the push endpoints', (await call('GET', '/api/push', { headers: PHONE })).status, 200);
    check('registering a plain-http endpoint from the phone', (await call('POST', '/api/push/endpoints', {
        headers: PHONE, body: { type: 'ntfy', url: 'http://ntfy.sh/tgx-refusal-test' },
    })).status, 400);
    check('registering a loopback endpoint from the phone', (await call('POST', '/api/push/endpoints', {
        headers: PHONE, body: { type: 'unifiedpush', url: 'https://127.0.0.1/up' },
    })).status, 400);
    check('registering a LAN endpoint from the phone', (await call('POST', '/api/push/endpoints', {
        headers: PHONE, body: { type: 'ntfy', url: 'https://nas.local/topic' },
    })).status, 400);
    check('removing an endpoint is not refused (404 for one that is not there)',
        (await call('DELETE', '/api/push/endpoints/no-such-endpoint', { headers: PHONE })).status, 404);
    // Claude Code's own settings are the other way round, and this is the pair
    // of checks that pins the asymmetry so a later tidy-up cannot quietly
    // align them. Those files name hook commands, permission rules and the
    // *values* of environment variables, and no client off this machine
    // configures the CLI — so unlike /api/prefs there is nothing to weigh
    // against caution and the read is refused too.
    check('saving Claude Code’s settings', (await call('PUT', '/api/claude-config', {
        headers: PHONE, body: { scope: 'user', patch: {} },
    })).status, 403);
    check('and reading them is refused as well — unlike /api/prefs',
        (await call('GET', '/api/claude-config', { headers: PHONE })).status, 403);
    // The refusal is a prefix with no method test, so anything added under it
    // later is refused by default rather than by being remembered.
    check('as is anything under that prefix',
        (await call('GET', '/api/claude-config/anything', { headers: PHONE })).status, 403);
    // The Hooks page's routes sit under that prefix on purpose. Named here so a
    // move out from under it fails a test rather than opening a write of an
    // executable file to a phone.
    check('the hook-script read is refused remotely',
        (await call('GET', '/api/claude-config/hook-script', { headers: PHONE })).status, 403);
    check('the hook-script write is refused remotely', (await call('PUT', '/api/claude-config/hook-script', {
        headers: PHONE, body: { path: '/tmp/x', stamp: null, text: '' },
    })).status, 403);
    check('and so is the list of plugin, skill and agent hooks',
        (await call('GET', '/api/claude-config/hook-sources', { headers: PHONE })).status, 403);
    // Claude Code's memory files, refused the same way — the same three checks,
    // because the same three things could go wrong. A project's CLAUDE.md is
    // repository source and a user's describes the machine; neither is
    // something a client off this machine has a use for, and a leaked token
    // should not be able to rewrite what every session here is told.
    check('saving Claude Code’s memory', (await call('PUT', '/api/claude-docs', {
        headers: PHONE, body: { scope: 'user', stamp: null, text: '' },
    })).status, 403);
    check('and reading it is refused as well',
        (await call('GET', '/api/claude-docs', { headers: PHONE })).status, 403);
    check('as is anything under that prefix too',
        (await call('GET', '/api/claude-docs/anything', { headers: PHONE })).status, 403);
    // Skills: every route, both methods. A write puts instructions where a model
    // reads them, an import fetches a stranger's repository onto this machine,
    // and the list names every path a skill lives at.
    check('listing skills', (await call('GET', '/api/skills', { headers: PHONE })).status, 403);
    check('staging a skill import', (await call('POST', '/api/skills/import/stage', {
        headers: PHONE, body: { source: 'anthropics/skills' },
    })).status, 403);
    check('searching for skills', (await call('GET', '/api/skills/search?q=pdf', { headers: PHONE })).status, 403);
    check('installing an import into several places', (await call('POST', '/api/skills/import/install', {
        headers: PHONE, body: { id: 'x', digest: 'x', skills: ['pdf'], confirmedRisk: true,
            targets: [{ runtime: 'claude', scope: 'user' }, { runtime: 'codex', scope: 'user' }] },
    })).status, 403);
    // A local search that looks like an option never reaches `npx skills find`:
    // skills@1.9.1 accepts `--` but does not honour it, so the dash is refused.
    check('a search starting with "-" is a 400, not an npx flag',
        (await call('GET', `/api/skills/search?q=${encodeURIComponent('--help')}`, { headers: LOCAL })).status, 400);
    check('writing a skill file', (await call('PUT', '/api/skills/file', {
        headers: PHONE, body: { dir: '/x', text: '', stamp: null },
    })).status, 403);
    // MCP servers and subagents: the same, every route and both methods. The
    // MCP entries hold tokens (masked, but still a map of what this machine
    // trusts), and both decide what later sessions may run.
    check('listing MCP servers', (await call('GET', '/api/mcp-servers', { headers: PHONE })).status, 403);
    check('checking MCP status', (await call('GET', '/api/mcp-servers/status', { headers: PHONE })).status, 403);
    check('adding an MCP server', (await call('POST', '/api/mcp-servers', {
        headers: PHONE, body: { scope: 'user', name: 'x', config: { command: 'x' } },
    })).status, 403);
    check('importing MCP servers', (await call('POST', '/api/mcp-servers/import', {
        headers: PHONE, body: { servers: '{}', preview: true },
    })).status, 403);
    check('switching an MCP server off', (await call('POST', '/api/mcp-servers/enabled', {
        headers: PHONE, body: { name: 'x', enabled: false },
    })).status, 403);
    check('listing subagents', (await call('GET', '/api/subagents', { headers: PHONE })).status, 403);
    check('writing a subagent', (await call('PUT', '/api/subagents/file', {
        headers: PHONE, body: { file: '/x.md', text: '', stamp: null },
    })).status, 403);
    check('deleting a subagent', (await call('DELETE', '/api/subagents?file=%2Fx.md', { headers: PHONE })).status, 403);
    // Filing an APK for the phone names a path on this machine and makes it
    // downloadable from anywhere the token reaches, so a phone may not file one —
    // nor cancel one. What the phone needs stays open: the list, the download, the
    // status report and retry, which 404 here only because the id does not exist.
    check('filing an APK for the phone', (await call('POST', '/api/phone-installs', {
        headers: PHONE, body: { path: '/tmp/x.apk' },
    })).status, 403);
    check('cancelling a phone install',
        (await call('POST', '/api/phone-installs/nope/cancel', { headers: PHONE, body: {} })).status, 403);
    check('but the phone may list them',
        (await call('GET', '/api/phone-installs', { headers: PHONE })).status, 200);
    check('and report on one', (await call('POST', '/api/phone-installs/nope/status', {
        headers: PHONE, body: { state: 'downloading' },
    })).status, 404);
    check('and fetch one', (await call('GET', '/api/phone-installs/nope/apk', { headers: PHONE })).status, 404);
    check('and retry one', (await call('POST', '/api/phone-installs/nope/retry', {
        headers: PHONE, body: {},
    })).status, 404);
    // The header every non-GET under /api/ has needed since the CSRF guard
    // landed, and the first thing a new client 403s on. Pinned here on the
    // newest write route because that document says so and this suite is where
    // a write surface gets exercised.
    check('a local save without the client header', (await call('PUT', '/api/prefs', {
        headers: { authorization: `Bearer ${TOKEN}` }, body: { scope: 'user', patch: {} },
    })).status, 403);
    // Uploading is *not* refused remotely — a phone has nowhere else to put a photo —
    // so a remote upload gets as far as the session lookup, and an id that does not
    // exist is a 404 rather than the remote 403. That is the assertion: the request
    // got past remoteRefusal.
    const phoneUpload = await upload('/api/sessions/abc/attachments?name=x.png', {
        headers: PHONE, bytes: 'x',
    });
    check('attaching a file from a phone reaches the route', phoneUpload.status, 404);
    // The cwd-addressed upload, same rule. /etc so that nothing is written if this
    // ever passes the roots check: the refusal is the roots one, not the remote one.
    const phoneByPath = await upload('/api/attachments?cwd=/etc&name=x.png', {
        headers: PHONE, bytes: 'x',
    });
    check('attaching by path from a phone reaches the roots check', phoneByPath.status, 403);
    check('and is refused for the roots, not for being remote', phoneByPath.body.remote, undefined);
    // What a remote caller gets instead of the refusal is a smaller cap. 11MB is
    // under the local 25MB and over the remote 10MB, and is answered from
    // Content-Length before any lookup — so the phone hears 413 and the desktop,
    // declaring the same length, gets as far as "session not found".
    const eleven = 11 * 1024 * 1024;
    check('an 11MB upload from a phone is over its cap', (await upload(
        '/api/sessions/abc/attachments?name=big.png', { headers: PHONE, declare: eleven })).status, 413);
    check('the same upload from this machine is not', (await upload(
        '/api/sessions/abc/attachments?name=big.png', { headers: LOCAL, declare: eleven })).status, 404);
    // Opening one launches a program on the desktop, and that stays local-only.
    check('opening an attachment', (await call('POST', '/api/sessions/abc/attachments/open', {
        headers: PHONE, body: { path: 'x.png' },
    })).status, 403);
    // A handoff starts a turn in a session nobody is looking at, and can wake one
    // that has no process at all. Refused before the session id is looked at, so
    // a leaked token cannot even find out which ids are real this way.
    check('handing work to a session', (await call('POST', '/api/sessions/abc/handoff', {
        headers: PHONE, body: { text: 'do this' },
    })).status, 403);
    // An orchestrator's tools start sessions in fresh worktrees and answer their
    // permission prompts — the handoff clause, several times over.
    for (const sub of ['spawn', 'next', 'send', 'answer', 'read', 'stop', 'close', 'summary']) {
        check(`an orchestrator's ${sub}`, (await call('POST', `/api/sessions/abc/orchestrator/${sub}`, {
            headers: PHONE, body: {},
        })).status, 403);
    }
    check('a worker\'s report', (await call('POST', '/api/sessions/abc/report', {
        headers: PHONE, body: { kind: 'update', text: 'x' },
    })).status, 403);
    check('runs list', (await call('GET', '/api/runs', { headers: PHONE })).status, 403);
    check('runs stream', (await call('GET', '/api/runs/x/stream', { headers: PHONE })).status, 403);
    check('runs input', (await call('POST', '/api/runs/x/input', { headers: PHONE, body: {} })).status, 403);
    check('starting a project command', (await call('POST', '/api/commands/run', {
        headers: PHONE, body: { cwd: HOME, id: 'dev' },
    })).status, 403);
    // The same asymmetry as /api/fs below: what a project *declares* is in its
    // repository already, so reading it from a phone gives away nothing. Running
    // it is reaching past the app into the machine.
    check('reading what a project declares', (await call('GET',
        `/api/commands?cwd=${encodeURIComponent(HOME)}`, { headers: PHONE })).status, 200);
    // And the editor, which is refused in *both* directions — including the
    // read, one line under a read that is allowed. These two must disagree, and
    // that is the point rather than an oversight: the merged answer above has
    // never carried `env`, and these files are where somebody keeps a token, in
    // one whose whole premise is that it is private. Pinned adjacent so a future
    // tidy-up cannot quietly make them agree.
    check('editing a project’s commands', (await call('PUT', '/api/commands-config', {
        headers: PHONE, body: { cwd: HOME, scope: 'project', stamp: null, commands: [] },
    })).status, 403);
    check('reading the files behind those commands', (await call('GET',
        `/api/commands-config?cwd=${encodeURIComponent(HOME)}`, { headers: PHONE })).status, 403);
    // A prefix, not an equality, so anything added under it later is refused by
    // default rather than by being remembered. This is the line that pins that.
    check('and anything else under that prefix', (await call('GET',
        '/api/commands-config/whatever', { headers: PHONE })).status, 403);
    // The asymmetry that decision rests on: reading the tree stays allowed, and
    // this is the line that pins it. A phone may already start a session, so it
    // may see where one could start; writing to the filesystem is the other side.
    check('listing home from a phone', (await call('GET',
        `/api/fs?path=${encodeURIComponent(HOME)}`, { headers: PHONE })).status, 200);
    // Deliberately allowed, and asserted rather than left as an absence: a diff is
    // a read, its bytes already reach a phone in the tool results it renders, and it
    // is scoped to the session's own repository. 404 because the id is invented —
    // what matters is that it is not the gate that stopped it.
    check('reading a diff from a phone is not refused', (await call('GET',
        '/api/sessions/abc/diff?path=README.md', { headers: PHONE })).status, 404);

    console.log('\n--- and the same routes from the desk ---');
    // Not 403: they may fail for their own reasons (404, 409), but the gate must
    // not be what stops them.
    const localTerm = await call('GET', '/api/terminals/nope/stream', { headers: LOCAL });
    check('terminals locally is not a refusal', localTerm.status === 403, false);
    const localDb = await call('GET', '/api/devbrowser/status', { headers: LOCAL });
    check('devbrowser locally is not a refusal', localDb.status === 403, false);
    // 404 rather than 403: the gate lets it through and it fails on its own
    // terms, which is the distinction being tested.
    check('a run locally reaches its own not-found',
        (await call('GET', '/api/runs/nope', { headers: LOCAL })).status, 404);
    // Opening a path locally, as far as it can be taken without popping a window
    // on the user's desktop: the two answers that are refusals of its own rather
    // than the gate's.
    check('opening nothing is a 400', (await call('POST', '/api/fs/open', {
        headers: LOCAL, body: {},
    })).status, 400);
    check('opening a path that is not there is a 404', (await call('POST', '/api/fs/open', {
        headers: LOCAL, body: { path: `${HOME}/not-here-${Date.now()}.md` },
    })).status, 404);

    // An id that is not in the settings never reaches the keyboard. 404 on the
    // Windows host, 409 on a Linux one — either way the gate let it through.
    const localPress = (await call('POST', '/api/wispr/press', {
        headers: LOCAL, body: { id: `not-a-transform-${Date.now()}` },
    })).status;
    check('an unknown transform locally is its own refusal', [404, 409].includes(localPress), true);

    // The path is checked before the session is looked up, so a request wrong about
    // both is refused for the path — otherwise the 400/404 difference is an oracle
    // for which session ids are real.
    check('opening a file with no path', (await call('POST', '/api/sessions/abc/open-file', {
        headers: LOCAL, body: {} })).status, 400);
    check('opening one in a session that does not exist', (await call('POST',
        '/api/sessions/nope/open-file', { headers: LOCAL, body: { path: 'README.md' } })).status, 404);
    // The same ordering on the diff route, which shares the rule.
    check('a diff with no path', (await call('GET', '/api/sessions/abc/diff',
        { headers: LOCAL })).status, 400);
    check('a diff with a mode git has never heard of', (await call('GET',
        '/api/sessions/abc/diff?path=README.md&mode=cached', { headers: LOCAL })).status, 400);

    console.log('\n--- handing work to a session ---');
    // From the desk the gate lets it through, and it then fails on its own terms.
    // Each of these is a refusal a *model* reads, so the wording is checked too:
    // one that only says 404 leaves it with nothing to do but retry.
    const noSuch = await call('POST', '/api/sessions/nope/handoff', {
        headers: LOCAL, body: { from: 'me', text: 'the API changed' },
    });
    check('an id that names nothing', noSuch.status, 404);
    check('and says where to get a real one',
        /list_sessions/.test((noSuch.body && noSuch.body.error) || ''), true);
    // Checked before the lookup, so the answer cannot be used to ask which ids
    // are real — the same rule /send follows for permission modes.
    check('handing work to yourself', (await call('POST', '/api/sessions/abc/handoff', {
        headers: LOCAL, body: { from: 'abc', text: 'x' },
    })).status, 400);
    const empty = await call('POST', '/api/sessions/abc/handoff', {
        headers: LOCAL, body: { from: 'me', text: '   ' },
    });
    check('nothing to say', empty.status, 400);
    // No attachment escape hatch here, unlike /send: a screenshot with nothing
    // typed under it is a message somebody sent, and a handoff nobody wrote is
    // just a woken session with no idea why.
    check('and no session lookup happened first',
        /text is required/.test((empty.body && empty.body.error) || ''), true);
    // The one route in this file where the addressable list matters: it must be
    // reachable, or the tool that finds a recipient has nothing to call.
    check('the addressable list is readable locally',
        (await call('GET', '/api/sessions/addressable?limit=1', { headers: LOCAL })).status, 200);

    console.log('\n--- permission modes ---');
    const bypass = await call('POST', '/api/sessions', {
        headers: PHONE, body: { cwd: HOME, prompt: 'x', permissionMode: 'bypassPermissions' },
    });
    check('bypassPermissions remotely', bypass.status, 403);
    console.log(`       said: ${bypass.body && bypass.body.error}`);
    // Stricter than starting a session: a worktree is a directory and a branch,
    // the mkdir clause. Refused before anything is resolved, so HOME not being a
    // repository cannot be what answers.
    const wtRemote = await call('POST', '/api/sessions', {
        headers: PHONE, body: { cwd: HOME, prompt: 'x', worktree: { name: 'never' } },
    });
    check('starting in a new worktree remotely', wtRemote.status, 403);
    // The janitor's removal deletes a directory. The listing beside it only reads.
    const wtRemove = await call('POST', '/api/worktrees/remove', {
        headers: PHONE, body: { cwd: HOME, paths: [HOME] },
    });
    check('removing a worktree remotely', wtRemove.status, 403);
    check('…and it says it is a remote refusal', !!(wtRemove.body && wtRemove.body.remote), true);
    // PR autopilot's merge writes to GitHub as the user; the toggle is allowed.
    const apMerge = await call('POST', '/api/autopilot/merge', {
        headers: PHONE, body: { repo: 'acme/demo', number: 7 },
    });
    check('merge when ready remotely', apMerge.status, 403);
    check('…and it says it is a remote refusal', !!(apMerge.body && apMerge.body.remote), true);
    const apToggle = await call('POST', '/api/autopilot', {
        headers: PHONE, body: { repo: 'acme/demo', number: 7, on: true },
    });
    check('the autopilot toggle gets past the remote rule (no owner here: 404)', apToggle.status, 404);
    // Running a worktree's setup runs a command here and approves it.
    const wtSetup = await call('POST', '/api/worktrees/setup', {
        headers: PHONE, body: { cwd: HOME, path: HOME },
    });
    check('running a worktree\'s setup remotely', wtSetup.status, 403);
    check('…and it says it is a remote refusal', !!(wtSetup.body && wtSetup.body.remote), true);
    // Archive with worktree removes one too; plain archiving stays allowed.
    const archRemove = await call('POST', '/api/sessions/00000000-0000-4000-8000-000000000000/flags', {
        headers: PHONE, body: { archived: true, removeWorktree: true },
    });
    check('archive-with-worktree remotely', archRemove.status, 403);
    check('dontAsk remotely', (await call('POST', '/api/sessions', {
        headers: PHONE, body: { cwd: HOME, prompt: 'x', permissionMode: 'dontAsk' },
    })).status, 403);
    check('escalating an existing session by sending', (await call('POST', '/api/sessions/abc/send', {
        headers: PHONE, body: { text: 'x', permissionMode: 'bypassPermissions' },
    })).status, 403);
    // The same request from the desk must get past the mode check — it then fails
    // at "session not found", which is the point: a different error.
    const localSend = await call('POST', '/api/sessions/abc/send', {
        headers: LOCAL, body: { text: 'x', permissionMode: 'bypassPermissions' },
    });
    check('bypassPermissions locally is allowed through the gate', localSend.status, 404);

    // A draft carries a mode, so it is a second way to ask for one — and it is
    // asked twice, once when the draft is written and once when it is started.
    // Refusing only at the start would let a phone stash a mode it cannot run,
    // which is a draft that exists to fail; refusing only at the write would let
    // one saved at the desk be started from the phone, which is the actual hole.
    console.log('\n--- permission modes on a draft ---');
    const draftBypass = await call('POST', '/api/drafts', {
        headers: PHONE, body: { cwd: HOME, prompt: 'x', permissionMode: 'bypassPermissions' },
    });
    check('saving a bypassPermissions draft remotely', draftBypass.status, 403);
    console.log(`       said: ${draftBypass.body && draftBypass.body.error}`);
    check('saving a dontAsk draft remotely', (await call('POST', '/api/drafts', {
        headers: PHONE, body: { cwd: HOME, prompt: 'x', permissionMode: 'dontAsk' },
    })).status, 403);
    check('escalating a draft by editing it remotely', (await call('PATCH', '/api/drafts/abc', {
        headers: PHONE, body: { permissionMode: 'bypassPermissions' },
    })).status, 403);

    // The one that matters: a draft saved at the desk, started from the phone.
    // Made locally so it really exists, so the 403 can only be the mode check at
    // start time rather than a 404 standing in for it.
    const saved = await call('POST', '/api/drafts', {
        headers: LOCAL,
        body: { cwd: HOME, prompt: 'never started', permissionMode: 'bypassPermissions',
            test: true },
    });
    check('saving that draft from the desk is allowed', saved.status, 200);
    const savedId = saved.body && saved.body.draft && saved.body.draft.id;
    check('starting it from the phone is refused', (await call(
        'POST', `/api/drafts/${savedId}/start`, { headers: PHONE })).status, 403);
    // Still there — a refused start must not consume the draft.
    const after = await call('GET', '/api/drafts', { headers: LOCAL });
    check('and the refused draft is still on the board',
        (after.body.drafts || []).some(d => d.id === savedId), true);
    check('tidied up', (await call('DELETE', `/api/drafts/${savedId}`,
        { headers: LOCAL })).status, 200);

    // The same invariant reached from the other side. A dialog opened on a draft
    // hands its id to `POST /api/sessions` as `fromDraft`, and a create that
    // never spawned must leave the draft where it was — the ordering that whole
    // block of comment in server.js is about. `/etc` is the suite's refused
    // directory, so this fails before `pool.create` and starts no process.
    const kept = await call('POST', '/api/drafts', {
        headers: LOCAL,
        body: { cwd: HOME, prompt: 'edited but never started', test: true },
    });
    const keptId = kept.body && kept.body.draft && kept.body.draft.id;
    check('a create that 400s does not consume its fromDraft', (await call(
        'POST', '/api/sessions',
        { headers: LOCAL, body: { cwd: '/etc', prompt: 'x', fromDraft: keptId } },
    )).status, 400);
    const stillThere = await call('GET', '/api/drafts', { headers: LOCAL });
    check('and that draft is still on the board',
        (stillThere.body.drafts || []).some(d => d.id === keptId), true);
    check('tidied up', (await call('DELETE', `/api/drafts/${keptId}`,
        { headers: LOCAL })).status, 200);

    // Reading and writing drafts is otherwise a phone's business: setting work up
    // at the desk and releasing it from a phone is the case they exist for.
    check('a phone may read drafts', (await call('GET', '/api/drafts',
        { headers: PHONE })).status, 200);
    const phoneDraft = await call('POST', '/api/drafts', {
        headers: PHONE, body: { cwd: HOME, prompt: 'from a phone', test: true },
    });
    check('and may save an ordinary one', phoneDraft.status, 200);
    if (phoneDraft.body && phoneDraft.body.draft) {
        check('and delete it again', (await call('DELETE',
            `/api/drafts/${phoneDraft.body.draft.id}`, { headers: PHONE })).status, 200);
    }
    check('an unknown draft is a 404, not a refusal', (await call('DELETE',
        '/api/drafts/nope', { headers: LOCAL })).status, 404);

    // Templates go through the same draftFields, plus the worktree rule from
    // POST /api/sessions. Every case here is refused before anything is written,
    // because this bridge shares the real state directory.
    console.log('\n--- templates ---');
    check('saving a bypassPermissions template remotely', (await call('POST', '/api/templates', {
        headers: PHONE, body: { name: 'x', permissionMode: 'bypassPermissions' },
    })).status, 403);
    check('saving a template with a worktree remotely', (await call('POST', '/api/templates', {
        headers: PHONE, body: { name: 'x', worktree: { name: 'x' } },
    })).status, 403);
    check('adding a worktree to a template remotely, before the id is looked up',
        (await call('PATCH', '/api/templates/nope', {
            headers: PHONE, body: { worktree: { name: 'x' } },
        })).status, 403);
    check('a phone may read templates', (await call('GET', '/api/templates',
        { headers: PHONE })).status, 200);
    check('an unknown template is a 404', (await call('DELETE',
        '/api/templates/nope', { headers: LOCAL })).status, 404);

    // The same rule on a schedule, where the stakes are higher and the second
    // gate is different. A draft in a refused mode still needs somebody to press
    // Start, and that somebody is checked in turn — which is why refusing the
    // write and the start is enough there. A schedule's second gate is a *timer*,
    // and the timer is always local, so refusing the write alone leaves a hole:
    // a phone that cannot save `dontAsk` could still send `{enabled: true}` to a
    // paused schedule that already had it, and the tick would start it.
    console.log('\n--- permission modes on a schedule ---');
    const CRON = '0 2 * * 2-6';
    const schedBypass = await call('POST', '/api/schedules', {
        headers: PHONE,
        body: { cwd: HOME, prompt: 'x', cron: CRON, permissionMode: 'bypassPermissions' },
    });
    check('saving a bypassPermissions schedule remotely', schedBypass.status, 403);
    console.log(`       said: ${schedBypass.body && schedBypass.body.error}`);
    check('saving a dontAsk schedule remotely', (await call('POST', '/api/schedules', {
        headers: PHONE, body: { cwd: HOME, prompt: 'x', cron: CRON, permissionMode: 'dontAsk' },
    })).status, 403);
    check('escalating a schedule by editing it remotely', (await call(
        'PATCH', '/api/schedules/abc',
        { headers: PHONE, body: { permissionMode: 'bypassPermissions' } })).status, 403);

    // The one that matters, and the one that was wrong: a dontAsk schedule saved
    // at the desk and paused, then armed from the phone. The body carries no
    // mode at all, so a check that only looks at what was sent lets it through
    // and the next tick starts an unattended agent with no permission gate.
    const armed = await call('POST', '/api/schedules', {
        headers: LOCAL,
        body: { cwd: HOME, prompt: 'never armed', cron: CRON,
            permissionMode: 'dontAsk', enabled: false, test: true },
    });
    check('saving that schedule from the desk is allowed', armed.status, 200);
    const armedId = armed.body && armed.body.schedule && armed.body.schedule.id;
    check('arming it from the phone is refused', (await call(
        'PATCH', `/api/schedules/${armedId}`,
        { headers: PHONE, body: { enabled: true } })).status, 403);
    check('and so is retiming it', (await call(
        'PATCH', `/api/schedules/${armedId}`,
        { headers: PHONE, body: { cron: '*/5 * * * *' } })).status, 403);
    check('and running it now', (await call(
        'POST', `/api/schedules/${armedId}/run`, { headers: PHONE })).status, 403);
    // None of that may have taken effect.
    const stillOff = await call('GET', '/api/schedules', { headers: LOCAL });
    const row = (stillOff.body.schedules || []).find(s => s.id === armedId);
    check('the schedule is still paused', row && row.enabled, false);
    check('and still on its original expression', row && row.cron, CRON);
    check('tidied up', (await call('DELETE', `/api/schedules/${armedId}`,
        { headers: LOCAL })).status, 200);

    // Otherwise a phone may manage schedules, for the reason it may manage
    // drafts: setting work up from anywhere is the case they exist for.
    check('a phone may read schedules', (await call('GET', '/api/schedules',
        { headers: PHONE })).status, 200);
    const phoneSched = await call('POST', '/api/schedules', {
        headers: PHONE,
        body: { cwd: HOME, prompt: 'from a phone', cron: CRON, test: true },
    });
    check('and may save an ordinary one', phoneSched.status, 200);
    if (phoneSched.body && phoneSched.body.schedule) {
        check('and delete it again', (await call('DELETE',
            `/api/schedules/${phoneSched.body.schedule.id}`, { headers: PHONE })).status, 200);
    }
    check('an unknown schedule is a 404, not a refusal', (await call('DELETE',
        '/api/schedules/nope', { headers: LOCAL })).status, 404);
    // An expression that parses and never fires is refused rather than saved as a
    // card that reads "next run: never" forever.
    const impossible = await call('POST', '/api/schedules', {
        headers: LOCAL, body: { cwd: HOME, prompt: 'x', cron: '0 0 30 2 *', test: true },
    });
    check('February 30th is refused', impossible.status, 400);
    console.log(`       said: ${impossible.body && impossible.body.error}`);

    // The second gate kind. A pull-request gate fans out to one unattended session
    // per PR, so the mode refusal matters at least as much here as on a branch one.
    console.log('\n--- the pull-request gate ---');
    const prRemote = await call('POST', '/api/schedules', {
        headers: PHONE,
        body: { cwd: HOME, prompt: 'x', cron: CRON, permissionMode: 'dontAsk',
            gate: { kind: 'open-prs' } },
    });
    check('a dontAsk PR schedule remotely', prRemote.status, 403);
    // A directory with no GitHub origin has no pull requests to watch, and saying
    // so now beats a card that reports "nothing new" every night forever. $HOME is
    // not a checkout, so this is the case.
    const noOrigin = await call('POST', '/api/schedules', {
        headers: LOCAL,
        body: { cwd: HOME, prompt: 'x', cron: CRON, test: true,
            gate: { kind: 'open-prs' } },
    });
    check('a PR gate on a directory with no origin', noOrigin.status, 400);
    console.log(`       said: ${noOrigin.body && noOrigin.body.error}`);
    // An unknown kind is still refused, and the message now names both.
    const badKind = await call('POST', '/api/schedules', {
        headers: LOCAL,
        body: { cwd: HOME, prompt: 'x', cron: CRON, test: true,
            gate: { kind: 'phase-of-moon' } },
    });
    check('an unknown gate kind', badKind.status, 400);
    check('and the message names both supported kinds',
        /git-commits/.test(String(badKind.body && badKind.body.error))
        && /open-prs/.test(String(badKind.body && badKind.body.error)), true);

    console.log('\n--- cwd roots ---');
    const etc = await call('POST', '/api/sessions', {
        headers: LOCAL, body: { cwd: '/etc', prompt: 'x' },
    });
    check('starting a session in /etc', etc.status, 400);
    console.log(`       said: ${etc.body && etc.body.error}`);
    check('a near-miss prefix is not inside the root', (await call('POST', '/api/sessions', {
        headers: LOCAL, body: { cwd: `${HOME}-evil`, prompt: 'x' },
    })).status, 400);
    check('listing /etc', (await call('GET', '/api/fs?path=/etc', { headers: LOCAL })).status, 403);
    // Same rule, same reason: a directory no session may start in is one whose
    // slash commands are nobody's business either, and the route takes a path.
    check('slash commands for /etc', (await call('GET', '/api/slash-commands?cwd=/etc',
        { headers: LOCAL })).status, 403);
    check('slash commands for home', (await call('GET',
        `/api/slash-commands?cwd=${encodeURIComponent(HOME)}`, { headers: LOCAL })).status, 200);
    // Naming neither is a bad request, not an empty answer — the two parameters
    // are the whole interface.
    check('slash commands with no target', (await call('GET', '/api/slash-commands',
        { headers: LOCAL })).status, 400);
    // And the same rule again for the upload that takes a path. A directory no
    // session may start in is not one a file may be written into either.
    check('attaching into /etc', (await upload('/api/attachments?cwd=/etc&name=x.png',
        { headers: LOCAL, bytes: 'x' })).status, 403);
    check('attaching with no directory', (await upload('/api/attachments?name=x.png',
        { headers: LOCAL, bytes: 'x' })).status, 400);
    // The name is checked before the directory is looked at, so a request that is
    // wrong about both is refused for the name. Worth pinning: the other order
    // hides the refusal that actually mattered behind an unrelated one.
    check('a traversing name beats a bad directory',
        (await upload('/api/attachments?cwd=/etc&name=../evil.png',
            { headers: LOCAL, bytes: 'x' })).status, 400);
    // A path that exists but is not a directory. The session form cannot reach
    // this — the bridge chose that path — and this form can, because a caller
    // typed it.
    check('attaching into a file rather than a directory',
        (await upload(`/api/attachments?cwd=${encodeURIComponent(`${HOME}/.bashrc`)}&name=x.png`,
            { headers: LOCAL, bytes: 'x' })).status, 400);
    check('listing home', (await call('GET', `/api/fs?path=${encodeURIComponent(HOME)}`, { headers: LOCAL })).status, 200);
    const home = await call('GET', `/api/fs?path=${encodeURIComponent(HOME)}`, { headers: LOCAL });
    check('and home reports no parent to climb to', home.body.parent, null);
    // The breadcrumb needs these to know where the trail stops.
    check('and reports the roots it is bounded by', Array.isArray(home.body.roots), true);
    check('a tilde is expanded rather than resolved against cwd',
        (await call('GET', '/api/fs?path=~', { headers: LOCAL })).body.path, HOME);

    console.log('\n--- making a folder ---');
    // The only test in this suite that writes to disk. It creates one directory
    // under $HOME — it has to be inside a root, so os.tmpdir() is not an option —
    // and removes it again in the finally below.
    const made = `${HOME}/cs-mkdir-test-${process.pid}`;
    try {
        const first = await call('POST', '/api/fs/mkdir', {
            headers: LOCAL, body: { parent: HOME, name: `cs-mkdir-test-${process.pid}` },
        });
        check('creating one', first.status, 200);
        check('says it created it', first.body && first.body.created, true);
        check('and hands back the path', first.body && first.body.path, made);

        const again = await call('POST', '/api/fs/mkdir', {
            headers: LOCAL, body: { parent: HOME, name: `cs-mkdir-test-${process.pid}` },
        });
        check('creating it twice is not an error', again.status, 200);
        check('but it says it made nothing', again.body && again.body.created, false);
    } finally {
        try { fs.rmdirSync(made); } catch { /* never created */ }
    }

    check('a slash in the name', (await call('POST', '/api/fs/mkdir', {
        headers: LOCAL, body: { parent: HOME, name: '../evil' },
    })).status, 400);
    check('a dotted name the picker could not show', (await call('POST', '/api/fs/mkdir', {
        headers: LOCAL, body: { parent: HOME, name: '.hidden' },
    })).status, 400);
    check('no name at all', (await call('POST', '/api/fs/mkdir', {
        headers: LOCAL, body: { parent: HOME, name: '  ' },
    })).status, 400);
    const outside = await call('POST', '/api/fs/mkdir', {
        headers: LOCAL, body: { parent: '/etc', name: 'x' },
    });
    check('a parent outside the roots', outside.status, 403);
    console.log(`       said: ${outside.body && outside.body.error}`);
    check('a parent that is a file', (await call('POST', '/api/fs/mkdir', {
        headers: LOCAL, body: { parent: `${HOME}/.bashrc`, name: 'x' },
    })).status, 400);

    console.log('\n--- attaching a file ---');
    // Nothing here needs a live session: every one of these is refused before the
    // session id is resolved, which is itself the thing being pinned. A name refused
    // for its own reasons must not come back as "session not found" — that hides the
    // refusal that mattered behind an unrelated one.
    const attachPath = '/api/sessions/abc/attachments';
    const traversal = await upload(`${attachPath}?name=${encodeURIComponent('../evil.png')}`, {
        headers: LOCAL, bytes: 'x',
    });
    check('a separator in the name', traversal.status, 400);
    console.log(`       said: ${traversal.body && traversal.body.error}`);
    check('a bare dot-dot', (await upload(`${attachPath}?name=..`, {
        headers: LOCAL, bytes: 'x',
    })).status, 400);
    check('no name at all', (await upload(attachPath, { headers: LOCAL, bytes: 'x' })).status, 400);
    // The one place this deliberately differs from folderNameProblem: nothing browses
    // attached_assets, so a dotfile is a reasonable thing to drag onto a composer. It
    // gets past the name check and fails on the session instead.
    check('a dotfile is allowed through the name check',
        (await upload(`${attachPath}?name=.env`, { headers: LOCAL, bytes: 'x' })).status, 404);
    // 413 and not the 500 that readJson's own cap produces through the catch-all.
    // Declared up front, so it is refused before the bytes travel.
    const big = await upload(`${attachPath}?name=big.bin`, {
        headers: LOCAL, bytes: Buffer.alloc(26 * 1024 * 1024), type: 'application/octet-stream',
    });
    check('a file over the cap', big.status, 413);
    console.log(`       said: ${big.body && big.body.error}`);
    check('a name for a session that does not exist',
        (await upload(`${attachPath}?name=x.png`, { headers: LOCAL, bytes: 'x' })).status, 404);
    check('opening one for a session that does not exist',
        (await call('POST', `${attachPath}/open`, {
            headers: LOCAL, body: { path: 'x.png' },
        })).status, 404);

    console.log('\n--- secrets ---');
    // Everything that carries a value, or changes one, is the desk's alone. The
    // list (names and dates) and denying an ask stay open, and answering one is
    // let through to its route, which has conditions of its own. Nothing here
    // writes: a live bridge shares the user's secrets store. The route itself is
    // driven with a private store in test/secrets.test.js.
    check('a phone may not fetch values', (await call('POST', '/api/secrets/resolve', {
        headers: PHONE, body: { cwd: HOME, names: ['TGX_TEST_NOPE'] },
    })).status, 403);
    check('a phone may not reveal one', (await call('POST', '/api/secrets/TGX_TEST_NOPE/reveal', {
        headers: PHONE, body: { cwd: HOME },
    })).status, 403);
    check('a phone may not set one', (await call('PUT', '/api/secrets/TGX_TEST_NOPE', {
        headers: PHONE, body: { cwd: HOME, value: 'x' },
    })).status, 403);
    check('a phone may not delete one', (await call('DELETE',
        `/api/secrets/TGX_TEST_NOPE?cwd=${encodeURIComponent(HOME)}`, { headers: PHONE })).status, 403);
    // Reads the switch rather than assuming it: this bridge has the user's settings.
    const phoneMayAnswer = (await call('GET', `/api/secrets?cwd=${encodeURIComponent(HOME)}`,
        { headers: PHONE })).body.allowRemote;
    check('allowRemote is reported as a boolean', typeof phoneMayAnswer, 'boolean');
    const phoneAnswer = await call('POST', '/api/secrets/asks/x/answer', { headers: PHONE, body: { value: 'x' } });
    check('a phone answering is off until switched on, and no ask is taken either way',
        phoneAnswer.status, phoneMayAnswer ? 409 : 403);
    check('and it reaches the route rather than the blanket refusal',
        /set or read at the machine/.test(phoneAnswer.body.error), false);
    const { 'x-forwarded-proto': _p, 'x-forwarded-host': _h, ...plainPhone } = PHONE;
    // An address, because a name the bridge does not know is refused earlier and
    // for a different reason, which would pass this without reaching the guard.
    const plainAnswer = await call('POST', '/api/secrets/asks/x/answer', {
        headers: { ...plainPhone, 'x-forwarded-host': '192.0.2.10' }, body: { value: 'x' },
    });
    check('a phone over plain HTTP may not answer', plainAnswer.status, 403);
    check('and is told the reason that applies',
        (phoneMayAnswer ? /not encrypted/ : /Settings › Secrets/).test(plainAnswer.body.error), true);
    // Typing one into the preview: every route of it, by the prefix alone.
    for (const [method, p] of [['POST', '/api/secrets/preview/armed'], ['POST', '/api/secrets/preview/resolve'],
        ['POST', '/api/secrets/preview/ask'], ['POST', '/api/secrets/uses/x/allow'], ['POST', '/api/secrets/uses/x/deny'],
        ['PUT', '/api/secrets/TGX_TEST_NOPE/origins']]) {
        check(`a phone may not ${method} ${p}`, (await call(method, p, { headers: PHONE, body: {} })).status, 403);
    }
    check('a phone may not raise an ask', (await call('POST', '/api/secrets/ask', {
        headers: PHONE, body: { cwd: HOME, name: 'TGX_TEST_NOPE', sessionId: 'x' },
    })).status, 403);
    check('a phone may deny an ask (409 = no such ask, not refused)',
        (await call('POST', '/api/secrets/asks/x/deny', { headers: PHONE, body: {} })).status, 409);
    const phoneList = await call('GET', `/api/secrets?cwd=${encodeURIComponent(HOME)}`, { headers: PHONE });
    check('a phone may list the names', phoneList.status, 200);
    check('and the list carries no value',
        (phoneList.body.secrets || []).every(s => !('value' in s)), true);
    {
        const { authorization: _a, ...anon } = LOCAL;
        check('answering needs the token', (await call('POST', '/api/secrets/asks/x/answer', {
            headers: { ...anon, 'x-forwarded-for': PHONE['x-forwarded-for'] }, body: { value: 'x' },
        })).status, 401);
        check('fetching values needs the token, even from here', (await call('POST', '/api/secrets/resolve', {
            headers: anon, body: { cwd: HOME, names: ['TGX_TEST_NOPE'] },
        })).status, 401);
        check('so does revealing one', (await call('POST', '/api/secrets/TGX_TEST_NOPE/reveal', {
            headers: anon, body: { cwd: HOME },
        })).status, 401);
    }
    check('from here, an unset name is named as missing', (await call('POST', '/api/secrets/resolve', {
        headers: LOCAL, body: { cwd: HOME, names: ['TGX_TEST_NOPE'] },
    })).body.missing[0], 'TGX_TEST_NOPE');
    check('and a reserved name is refused', (await call('POST', '/api/secrets/resolve', {
        headers: LOCAL, body: { cwd: HOME, names: ['PATH'] },
    })).status, 400);

    console.log('\n--- what a phone may still do ---');
    check('read sessions', (await call('GET', '/api/sessions?limit=1', { headers: PHONE })).status, 200);
    check('read the board', (await call('GET', '/api/overview', { headers: PHONE })).status, 200);
    // Deliberately open: it names no session and no path, and "release the work
    // from a phone when quota frees up" is the case the drafts routes exist for.
    check('read the quota', (await call('GET', '/api/quota', { headers: PHONE })).status, 200);
    // The Images pane's list and its bytes are open remotely, like the tool-image
    // route they sit beside and the transcript they are part of: 404 is the route
    // answering about a session that does not exist, not a refusal.
    check('list a chat\'s images (404 = no such session, not refused)',
        (await call('GET', '/api/sessions/abc/images', { headers: PHONE })).status, 404);
    check('read one image (404 = no such session, not refused)',
        (await call('GET', `/api/sessions/abc/images/${'0'.repeat(64)}`, { headers: PHONE })).status, 404);
    // …and still behind the token, from a phone as from anywhere.
    const { authorization, ...noToken } = PHONE;
    check('images without the token',
        (await call('GET', '/api/sessions/abc/images', { headers: noToken })).status, 401);
    check('an image without the token',
        (await call('GET', `/api/sessions/abc/images/${'0'.repeat(64)}`, { headers: noToken })).status, 401);
    check('answer an ask (404 = no such session, not refused)',
        (await call('POST', '/api/sessions/abc/permission', {
            headers: PHONE, body: { requestId: 'x', decision: 'allow' },
        })).status, 404);
    // `tgx notify`'s route is open remotely (docs/remote.md). An empty body is
    // its own 400, so nothing is filed in the shared notification log.
    check('raise a notification (reaches its own validation)',
        (await call('POST', '/api/notify', { headers: PHONE, body: {} })).status, 400);
    // And notify_user's, so the phone can arm "tell me when this turn ends".
    check('raise a requested notification (reaches its own validation)',
        (await call('POST', '/api/notify/requested', { headers: PHONE, body: {} })).status, 400);
    check('disarm a turn-end notification (reaches its own validation)',
        (await call('DELETE', '/api/notify/requested', { headers: PHONE })).status, 400);
    check('set a session\'s budget (404 = no such session, not refused)',
        (await call('PUT', '/api/sessions/abc/budget', { headers: PHONE, body: { budget: null } })).status, 404);
    // Moving a script's subagent to the background is open, as Stop is, and
    // gentler; with no live process it is a 404, not a refusal.
    check('move a subagent to the background (404 = no live process, not refused)',
        (await call('POST', '/api/sessions/abc/background', { headers: PHONE, body: {} })).status, 404);
    check('and the same from the desktop',
        (await call('POST', '/api/sessions/abc/background', { headers: LOCAL, body: {} })).status, 404);
    // Stopping background tasks is open too: it is the per-task half of Stop.
    check('stop background tasks (404 = no live process, not refused)',
        (await call('POST', '/api/sessions/abc/background/stop', { headers: PHONE, body: {} })).status, 404);
    check('and the same from the desktop',
        (await call('POST', '/api/sessions/abc/background/stop', { headers: LOCAL, body: {} })).status, 404);
    check('start an ordinary session (reaches its own validation)',
        (await call('POST', '/api/sessions', { headers: PHONE, body: { cwd: HOME } })).status, 400);

    console.log(fails ? `\n${fails} FAILED` : '\nall passed');
    process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
