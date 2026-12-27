'use strict';

// Runs the auth and remote-access tests.
//
//   npm test              — starts a bridge on a free port, runs everything, stops it
//   npm test -- 45901     — runs against a bridge you already have on that port
//
// It will not use 45888. That is the everyday instance, and these tests start and
// delete sessions.

const { spawn, spawnSync } = require('child_process');
const http = require('http');
const path = require('path');

// Not bridge/ports.js: `listen(0)` needs no range and no reservation, and the
// harness should not depend on the module the suite exercises.
const { freePort } = require('./free-port');

const ROOT = path.join(__dirname, '..');
const UNIT = ['auth.test.js', 'code-mode.test.js', 'code-mode-workers.test.js', 'dom-ids.test.js', 'bar-popovers.test.js', 'composer-parity.test.js', 'temp.test.js', 'recent.test.js', 'pulls.test.js',
    'pr-store.test.js', 'pr-owners.test.js',
    'taskboard.test.js', 'ports.test.js', 'free-port.test.js', 'spinner.test.js', 'changes.test.js',
    'restart.test.js', 'handoff.test.js', 'handoff-mode.test.js', 'handoff-mode-pool.test.js',
    'drafts.test.js', 'later.test.js', 'wakes.test.js', 'pr-autopilot.test.js',
    'snippets.test.js', 'snippet-trigger.test.js', 'caret.test.js', 'diff-comments.test.js', 'composer-find.test.js', 'composer-markup.test.js', 'templates.test.js',
    'notifications.test.js', 'attempts.test.js', 'attempts-route.test.js',
    'schedule.test.js', 'usage.test.js', 'harvester.test.js', 'runner.test.js', 'steer.test.js', 'queue-origin.test.js', 'codex-steer.test.js', 'steer-route.test.js', 'send-keep.test.js', 'ask-hold.test.js', 'push.test.js',
    'codex-rpc.test.js', 'codex-transcript.test.js', 'codex-gaps.test.js', 'codex-envelopes.test.js', 'codex-orchestrator.test.js', 'codex-review.test.js', 'codex-quota.test.js', 'codex-features.test.js',
    'restart-process.test.js', 'move-session.test.js',
    'host.test.js',
    'titles.test.js', 'tasks.test.js', 'prefs.test.js', 'paths.test.js', 'link-policy.test.js',
    'startup.test.js', 'live-over.test.js',
    'logwidth.test.js',
    'platform.test.js', 'preview.test.js', 'devservers.test.js', 'devserver-board.test.js',
    'claude-config.test.js', 'claude-docs.test.js', 'ask-result.test.js',
    'commands.test.js', 'message-date.test.js', 'folded.test.js',
    'claude-version.test.js', 'wispr.test.js', 'legacy.test.js',
    'suggestions.test.js', 'task-deps.test.js', 'task-start.test.js', 'task-mcp.test.js',
    'mcp.test.js', 'flags.test.js', 'worktree.test.js',
    'scratchpad.test.js', 'turn-index.test.js', 'github.test.js', 'github-clone.test.js', 'standing.test.js',
    'worktree-create.test.js', 'orchestrators.test.js', 'setup.test.js',
    'viewers.test.js', 'spend.test.js', 'worktrees.test.js', 'search-index.test.js',
    'digest.test.js', 'pr-reviews.test.js', 'worktree-branch.test.js',
    'palette-score.test.js', 'slash-commands.test.js', 'bar-fit.test.js', 'card-plan.test.js', 'rail-nav.test.js', 'orchestrator-view.test.js',
    'orchestrator-page.test.js', 'orchestrator-models.test.js', 'worker-read.test.js', 'code-reviews.test.js',
    'tool-image.test.js', 'hook-scripts.test.js', 'hook-sources.test.js',
    'overview-hosts.test.js', 'session-index.test.js', 'keepawake.test.js',
    'session-title.test.js', 'phone-installs.test.js', 'tool-name.test.js', 'images.test.js',
    'brief.test.js', 'titlebar.test.js', 'frame-guard.test.js', 'preview-cdp.test.js', 'preview-grants.test.js',
    'preview-open.test.js', 'preview-mcp.test.js', 'preview-pages.test.js', 'sudo.test.js', 'sudo-vault.test.js',
    'update-feed.test.js', 'updater.test.js', 'shell-build.test.js', 'release-github.test.js',
    'secrets.test.js', 'file-search.test.js', 'mention-parse.test.js', 'screenshots.test.js',
    'runtimes.test.js', 'runtime-seam.test.js', 'runtime-contract.test.js', 'skills.test.js', 'skill-import.test.js', 'skill-import-targets.test.js', 'skill-safety.test.js', 'mcp-servers.test.js', 'subagents.test.js', 'elicitation.test.js', 'codex-runner.test.js', 'codex-host.test.js', 'codex-mcp.test.js', 'codex-stub.test.js',
    'codex-schedules.test.js', 'agent-name.test.js', 'codex-config.test.js', 'codex-hooks.test.js',
    'worktree-include.test.js', 'worktree-ports.test.js', 'worktree-setup.test.js',
    // Schedule triggers. schedule-api starts its own isolated bridge rather than
    // sharing the LIVE one: schedules are shared state (CLAUDE.md).
    'schedule-triggers.test.js', 'schedule-fire.test.js', 'schedule-api.test.js',
    'settle.test.js', 'settle-route.test.js', 'github-issues.test.js', 'qr.test.js', 'spend-history.test.js',
    'quota-pace.test.js', 'unread.test.js', 'notify-routing.test.js', 'requested.test.js', 'notify-user-mcp.test.js',
    'budget.test.js', 'tgx-cli.test.js', 'mkdir-git.test.js',
    'checkpoints.test.js', 'wiki.test.js',
    // create_project. projects-ask starts its own isolated bridge: it makes
    // folders and sessions, and writes a settings file.
    'projects.test.js', 'projects-ask.test.js',
    // The phone preview proxy. The live one starts its own isolated bridge.
    'preview-proxy.test.js', 'preview-proxy-live.test.js'];
const LIVE = ['gate.test.js', 'browser.test.js', 'refusals.test.js', 'unpaired.test.js',
    'file-search-route.test.js', 'runtimes-route.test.js'];

const given = Number(process.argv[2]);
if (given === 45888) {
    console.error('45888 is the everyday bridge. Pick another port.');
    process.exit(2);
}

function health(port) {
    return new Promise((resolve) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 900 },
            (res) => { res.resume(); resolve(res.statusCode === 200); });
        req.on('error', () => resolve(false));
        req.on('timeout', () => { req.destroy(); resolve(false); });
    });
}

async function waitFor(port, tries = 40) {
    for (let i = 0; i < tries; i++) {
        if (await health(port)) return true;
        await new Promise(r => setTimeout(r, 250));
    }
    return false;
}

function run(file, port) {
    const out = spawnSync(process.execPath, [path.join(__dirname, file), String(port)],
        { stdio: 'inherit' });
    return out.status === 0;
}

(async () => {
    let failed = [];

    for (const file of UNIT) {
        if (!run(file, 0)) failed.push(file);
    }

    const port = given || await freePort();
    let bridge = null;

    if (!given) {
        bridge = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
            cwd: ROOT,
            // No session host: this bridge lives for seconds on a port nobody will
            // reuse, so a host behind it would only hold sessions no bridge is
            // coming back for. test/host.test.js covers the host on its own.
            env: { ...process.env, TGXCODE_PORT: String(port), TGXCODE_NO_HOST: '1' },
            stdio: 'ignore',
        });
        if (!await waitFor(port)) {
            console.error(`bridge never came up on ${port}`);
            bridge.kill();
            process.exit(1);
        }
        console.log(`\n(started a bridge on ${port})`);
    } else if (!await health(port, 4)) {
        console.error(`nothing answering on ${port}`);
        process.exit(1);
    }

    try {
        for (const file of LIVE) {
            if (!run(file, port)) failed.push(file);
        }
    } finally {
        if (bridge) bridge.kill();
    }

    console.log(failed.length
        ? `\nFAILED: ${failed.join(', ')}`
        : '\nEverything passed.');
    process.exit(failed.length ? 1 : 0);
})();
