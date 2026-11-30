'use strict';

// Notification categories and routing — bridge/notify-rules.js, and what it does
// to the log's `loud`, to push and to the ask hold. No bridge.
//
// What is pinned: the defaults are exactly the old fixed rules, so nobody's
// notifications change by upgrading; each category switch reaches the toast (the
// level), the History log (`loud`) and the phone (push.fromRow, holdMs) alike; a
// worker's finished turn can go to its orchestrator's inbox while its asks still
// reach you; a muted project is silent everywhere. And a Resume at reset wake is
// not dropped by the auto-resume setting it was pressed to get around.
//
// XDG_DATA_HOME is set before any require that reads bridge/config.js.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-notify-'));
process.env.XDG_DATA_HOME = home;

const { createRules, DEFAULTS } = require('../bridge/notify-rules');
const { NotificationLog, LOG_FILE } = require('../bridge/notifications');
const push = require('../bridge/push');

assert.ok(LOG_FILE.startsWith(home), `refusing to run: LOG_FILE is outside ${home}`);

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let settings = {};
const workers = new Set(['w1']);
const projects = { s1: 'Alpha', w1: 'Alpha', m1: 'Muted' };
const rules = createRules({
    settings: () => settings,
    isWorker: (id) => workers.has(id),
    projectOf: (id) => projects[id] || null,
});
const level = (e) => rules.verdict(e).level;

(async () => {
    // --- the defaults are the old fixed rules --------------------------------
    {
        settings = {};
        assert.deepStrictEqual({ ...rules.settings(), mutedProjects: [] }, { ...DEFAULTS, mutedProjects: [] });
        assert.strictEqual(level({ event: 'turn', sessionId: 's1' }), 'background');
        for (const event of ['failed', 'send-failed', 'stalled']) {
            assert.strictEqual(level({ event, sessionId: 's1' }), 'background', event);
        }
        for (const askKind of ['tool', 'plan', 'question', 'sudo', 'secret']) {
            assert.strictEqual(level({ event: 'ask', sessionId: 's1', askKind }), 'background', askKind);
        }
        assert.strictEqual(level({ event: 'turn', sessionId: 'w1' }), 'background', 'a worker notifies like anyone by default');

        // And the log files them as it always did: a short turn quiet, a long one
        // and a failure loud, every ask loud.
        const log = new NotificationLog({ describe: () => null });
        const v = (event) => rules.verdict({ event, sessionId: 's1' });
        assert.strictEqual(log.turn({ sessionId: 's1', durationMs: 5_000 }, v('turn')).loud, false);
        assert.strictEqual(log.turn({ sessionId: 's1', durationMs: 45_000 }, v('turn')).loud, true);
        assert.strictEqual(log.turn({ sessionId: 's1', durationMs: 1, isError: true }, v('failed')).loud, true);
        assert.strictEqual(log.ask({ sessionId: 's1', kind: 'question', requestId: 'r1' },
            rules.verdict({ event: 'ask', sessionId: 's1', askKind: 'question' })).loud, true);
        // A row filed with no verdict at all (an older caller) is today's rule too.
        assert.strictEqual(log.turn({ sessionId: 's1', durationMs: 45_000 }).loud, true);
        assert.strictEqual(log.stalled({ sessionId: 's1', stalledAfterMs: 300_000 }).loud, true);
        ok('the defaults reproduce the fixed rules, in the level and in the log');
    }

    // --- never and always ----------------------------------------------------
    {
        const log = new NotificationLog({ describe: () => null });
        settings = { turnFinished: 'always' };
        const short = log.turn({ sessionId: 's1', durationMs: 2_000 }, rules.verdict({ event: 'turn', sessionId: 's1' }));
        assert.strictEqual(short.notify, 'always');
        assert.strictEqual(short.loud, true, 'always counts a two-second turn');
        settings = { turnFinished: 'never' };
        const long = log.turn({ sessionId: 's1', durationMs: 600_000 }, rules.verdict({ event: 'turn', sessionId: 's1' }));
        assert.strictEqual(long.loud, false, 'never is never, however long');
        // A failure is its own category: turning finishes off leaves it on.
        assert.strictEqual(level({ event: 'failed', sessionId: 's1' }), 'background');
        settings = { failures: false };
        assert.strictEqual(level({ event: 'failed', sessionId: 's1' }), 'never');
        assert.strictEqual(level({ event: 'stalled', sessionId: 's1' }), 'never');
        assert.strictEqual(level({ event: 'send-failed', sessionId: 's1' }), 'never');
        settings = { questions: false };
        assert.strictEqual(level({ event: 'ask', sessionId: 's1', askKind: 'question' }), 'never');
        assert.strictEqual(level({ event: 'ask', sessionId: 's1', askKind: 'tool' }), 'background');
        settings = { permissions: false };
        for (const k of ['tool', 'plan', 'sudo', 'secret']) {
            assert.strictEqual(level({ event: 'ask', sessionId: 's1', askKind: k }), 'never', k);
        }
        assert.strictEqual(level({ event: 'ask', sessionId: 's1', askKind: 'question' }), 'background');
        settings = { turnFinished: 'nonsense' };
        assert.strictEqual(level({ event: 'turn', sessionId: 's1' }), 'background', 'a bad value is the default');
        ok('each category switches on its own: never, background, always');
    }

    // --- a worker's turn to its orchestrator ---------------------------------
    {
        settings = { workerTurns: 'orchestrator' };
        const t = rules.verdict({ event: 'turn', sessionId: 'w1' });
        assert.deepStrictEqual([t.level, t.routed], ['never', 'orchestrator']);
        const f = rules.verdict({ event: 'failed', sessionId: 'w1' });
        assert.deepStrictEqual([f.level, f.routed], ['never', 'orchestrator'], 'a failed turn goes to the inbox too');
        assert.strictEqual(level({ event: 'ask', sessionId: 'w1', askKind: 'tool' }), 'background', 'its asks still reach you');
        assert.strictEqual(level({ event: 'ask', sessionId: 'w1', askKind: 'question' }), 'background');
        assert.strictEqual(rules.verdict({ event: 'turn', sessionId: 's1' }).routed, null, 'not a worker: not routed');
        workers.delete('w1');
        assert.strictEqual(rules.verdict({ event: 'turn', sessionId: 'w1' }).routed, null, 'a closed worker is yours again');
        workers.add('w1');
        ok('workerTurns: a worker’s finished turn goes to the orchestrator; its asks still notify');
    }

    // --- a muted project -----------------------------------------------------
    {
        settings = { mutedProjects: ['Muted'] };
        for (const e of [{ event: 'turn' }, { event: 'failed' }, { event: 'stalled' }, { event: 'send-failed' },
            { event: 'ask', askKind: 'tool' }, { event: 'ask', askKind: 'question' }]) {
            const v = rules.verdict({ ...e, sessionId: 'm1' });
            assert.deepStrictEqual([v.level, v.muted], ['never', true], JSON.stringify(e));
        }
        assert.strictEqual(level({ event: 'turn', sessionId: 's1' }), 'background', 'other projects are untouched');
        ok('a muted project says nothing, asks included');
    }

    // --- push follows the categories -----------------------------------------
    {
        const got = [];
        const stub = http.createServer((req, res) => {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => { got.push({ url: req.url, title: req.headers.title, body }); res.end('{}'); });
        });
        await new Promise(r => stub.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${stub.address().port}`;
        const p = new push.Push({
            file: path.join(home, 'push.json'),
            settings: () => ({ ...push.DEFAULT_SETTINGS }),
            askAllowed: (id, kind) => rules.verdict({ event: 'ask', sessionId: id, askKind: kind }).level !== 'never',
            log: { log() {}, warn() {}, error() {} },
        });
        p.add({ type: 'ntfy', url: `${base}/topic` });

        const log = new NotificationLog({ describe: () => null });
        settings = { workerTurns: 'orchestrator', mutedProjects: ['Muted'] };
        const routed = log.turn({ sessionId: 'w1', durationMs: 90_000 }, rules.verdict({ event: 'turn', sessionId: 'w1' }));
        const muted = log.turn({ sessionId: 'm1', durationMs: 90_000 }, rules.verdict({ event: 'turn', sessionId: 'm1' }));
        const mutedAsk = log.ask({ sessionId: 'm1', kind: 'tool', requestId: 'rm' },
            rules.verdict({ event: 'ask', sessionId: 'm1', askKind: 'tool' }));
        const workerAsk = log.ask({ sessionId: 'w1', kind: 'tool', requestId: 'rw' },
            rules.verdict({ event: 'ask', sessionId: 'w1', askKind: 'tool' }));
        const mine = log.turn({ sessionId: 's1', durationMs: 90_000 }, rules.verdict({ event: 'turn', sessionId: 's1' }));
        assert.strictEqual(p.fromRow(routed), false, 'a routed worker turn is not pushed');
        assert.strictEqual(p.fromRow(muted), false, 'a muted project is not pushed');
        assert.strictEqual(p.fromRow(mutedAsk), false, 'nor its asks');
        assert.strictEqual(p.fromRow(workerAsk), true, 'a worker’s ask is filed loud and pushed');
        assert.strictEqual(p.fromRow(mine), true, 'an ordinary long turn is');
        for (let i = 0; i < 100 && got.length < 2; i++) await sleep(10);
        assert.strictEqual(got.length, 2);

        // The hold: no push will come for a muted session's ask or a category
        // turned off, so the runner should deny at once rather than wait for one.
        assert.strictEqual(p.holdMs('s1', 'tool'), 10 * 60_000, 'an ask that will be pushed is held');
        assert.strictEqual(p.holdMs('m1', 'tool'), 0, 'a muted project’s ask is not');
        settings = { questions: false };
        assert.strictEqual(p.holdMs('s1', 'question'), 0, 'nor a question with questions off');
        assert.strictEqual(p.holdMs('s1', 'tool'), 10 * 60_000, 'while a permission still is');
        assert.strictEqual(p.holdMs('s1'), 10 * 60_000, 'a caller that does not say the kind is held as before');
        stub.close();
        ok('push sends only what the categories let through, and holds only asks a push could answer');
    }

    // --- a Resume at reset wake survives the auto-resume setting -------------
    {
        const wakes = require('../bridge/wakes');
        let resumeAfterLimit = false;
        const rows = [];
        wakes.init({
            later: {
                pendingWakes: (id, kinds) => rows.filter(r => r.sessionId === id && kinds.includes(r.kind)),
                remove: (id) => { const i = rows.findIndex(r => r.id === id); if (i !== -1) rows.splice(i, 1); return i !== -1; },
                create: (r) => { const row = { id: `l${rows.length + 1}`, ...r }; rows.push(row); return row; },
            },
            pool: { statuses: () => ({}) },
            index: { summary: (id) => ({ sessionId: id, cwd: '/tmp/x' }) },
            orchestrators: { get: () => null, orchestratorOf: () => null },
            prefs: { forCwd: () => ({ quota: { resumeAfterLimit } }) },
            usage: { snapshot: () => ({ windows: [] }) },
            sessionCwd: (s) => s.cwd,
            changed: () => {},
        });
        const resetsAt = Date.now() + 3_600_000;
        // With the setting off, a turn on the limit sets nothing by itself...
        assert.strictEqual(wakes.onTurnComplete({ sessionId: 's1', isError: true,
            usageLimit: { resetsAt, window: 'five_hour' } }), null);
        // ...but the button does, and the row it makes is not dropped for the setting.
        const out = wakes.setLimitWake('s1', { resetsAt, window: 'five_hour' }, { manual: true });
        assert.ok(out.wake && out.wake.manual === true && out.wake.kind === 'limit');
        assert.strictEqual(out.wake.at, resetsAt + 60_000, 'a minute after the reset');
        assert.strictEqual(wakes.dropReason(out.wake), null);
        assert.ok(wakes.dropReason({ ...out.wake, manual: false }), 'an automatic one still is');
        // Pressed twice, one wake.
        wakes.setLimitWake('s1', { resetsAt, window: 'five_hour' }, { manual: true });
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(wakes.setLimitWake('s1', { resetsAt: null }, { manual: true }).status, 409,
            'with no reset time known, nothing is set');
        resumeAfterLimit = true;
        ok('Resume at reset sets one manual limit wake, kept with auto-resume off');
    }

    console.log(`\n${pass} notify-routing checks passed`);
})().catch((err) => { console.error(err); process.exit(1); });
