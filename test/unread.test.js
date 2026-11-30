'use strict';

// Unread turns, Mark unread and Next needing you — no bridge.
//
// The pieces: NotificationLog#lastTurn (the newest finished turn per session),
// ReadState's watermarks plus `unreadMarks` and `turnsFrom`, bridge/attention.js
// assembling the two lists, and web/attention.js walking them. Every question here
// is about timestamps, and the dangerous answers are quiet ones: a dot that never
// clears, a Mark unread the other bridge's merge silently undoes, or a first start
// that lights up every session of the last fortnight.
//
// **XDG_DATA_HOME is set before the require**, as test/notifications.test.js
// explains: bridge/config.js reads it once, at load.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-unread-'));
process.env.XDG_DATA_HOME = home;

const { NotificationLog, ReadState, READ_FILE, LOG_FILE } = require('../bridge/notifications');
const attention = require('../bridge/attention');

assert.ok(READ_FILE.startsWith(home) && LOG_FILE.startsWith(home),
    `refusing to run: state is outside the throwaway ${home}`);

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const flush = () => new Promise(r => setTimeout(r, 400));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function fresh() {
    await flush();
    for (const f of [READ_FILE, LOG_FILE]) { try { fs.unlinkSync(f); } catch { /* first */ } }
    return { log: new NotificationLog({ describe: () => null }), reads: new ReadState() };
}

const unreadOf = (log, reads) => attention.compute({
    asks: [],
    lastTurn: log.lastTurn,
    marked: [...reads.unreadMarks.keys()],
    isUnread: (id, at) => reads.isTurnUnread(id, at),
    markedAt: (id) => reads.unreadMarks.get(id) || 0,
}).unread.map(e => e.sessionId);

(async () => {
    // --- a turn after the watermark is unread; viewing clears it -------------
    {
        const { log, reads } = await fresh();
        await sleep(2);
        log.turn({ sessionId: 's1', durationMs: 1000 });
        assert.deepStrictEqual(unreadOf(log, reads), ['s1'], 'a short turn is unread too — unread is not loud');
        reads.markSession('s1');
        assert.deepStrictEqual(unreadOf(log, reads), [], 'opening it clears the dot');
        await sleep(2);
        log.turn({ sessionId: 's1', isError: true, detail: 'boom' });
        assert.deepStrictEqual(unreadOf(log, reads), ['s1'], 'a failed turn after it is unread again');
        ok('a finished or failed turn after the watermark is unread, and opening the session clears it');
    }

    // --- the first start does not light up history ---------------------------
    {
        await flush();
        for (const f of [READ_FILE, LOG_FILE]) { try { fs.unlinkSync(f); } catch { /* first */ } }
        const log = new NotificationLog({ describe: () => null });
        log.turn({ sessionId: 'old', durationMs: 1 });
        await sleep(2);
        // The read state arrives after the turn: as on the first start of a bridge
        // that has a fortnight of log but has never kept unread turns.
        const reads = new ReadState();
        assert.ok(reads.turnsFrom > 0);
        assert.deepStrictEqual(unreadOf(log, reads), [], 'turns before the floor are read');
        await sleep(2);
        log.turn({ sessionId: 'new', durationMs: 1 });
        assert.deepStrictEqual(unreadOf(log, reads), ['new']);
        await flush();
        const again = new ReadState();
        assert.strictEqual(again.turnsFrom, reads.turnsFrom, 'the floor is kept, not moved on each start');
        ok('turnsFrom: the first start leaves older turns read, and the floor persists');
    }

    // --- opening History does not clear a dot --------------------------------
    {
        const { log, reads } = await fresh();
        await sleep(2);
        log.turn({ sessionId: 's1', durationMs: 60_000 });
        await sleep(2);
        reads.markAll();
        assert.ok(log.list({ scope: 'notable' }).every(r => reads.isRead(r)), 'History is read');
        assert.deepStrictEqual(unreadOf(log, reads), ['s1'], 'but the conversation is not');
        ok('opening History reads the badge, not the conversation');
    }

    // --- Mark unread, and the merge with another bridge ----------------------
    {
        const { log, reads } = await fresh();
        await sleep(2);
        log.turn({ sessionId: 's1', durationMs: 1 });
        reads.markSession('s1');
        assert.deepStrictEqual(unreadOf(log, reads), []);
        assert.strictEqual(reads.markUnread('s1', reads.sessions.get('s1')), true,
            'a mark at the very instant of reading still counts');
        assert.deepStrictEqual(unreadOf(log, reads), ['s1']);
        assert.strictEqual(reads.markUnread('s1', 0), false, 'an older mark changes nothing');

        // The other bridge never saw the mark and writes its own (older) state;
        // this one's mark must survive the max-wins merge in both directions.
        await flush();
        const other = new ReadState();
        assert.ok(other.unreadMarks.get('s1'), 'the mark was written');
        const disk = JSON.parse(fs.readFileSync(READ_FILE, 'utf8'));
        delete disk.unreadMarks;
        fs.writeFileSync(READ_FILE, JSON.stringify(disk));
        reads.markSession('zzz');   // any save: merges disk into memory, then writes
        await flush();
        const back = new ReadState();
        assert.ok(back.isTurnUnread('s1', log.lastTurn.get('s1')), 'the merge kept the mark');

        await sleep(2);
        back.markSession('s1');
        assert.strictEqual(back.isTurnUnread('s1', log.lastTurn.get('s1')), false, 'opening it spends the mark');
        ok('Mark unread re-flags a read conversation, survives the merge, and is spent by opening it');
    }

    // --- a turn routed to an orchestrator is not yours to read ---------------
    {
        const { log, reads } = await fresh();
        await sleep(2);
        log.turn({ sessionId: 'w1', durationMs: 60_000 },
            { level: 'never', routed: 'orchestrator', muted: false });
        assert.deepStrictEqual(unreadOf(log, reads), []);
        const row = log.list({ scope: 'all' })[0];
        assert.strictEqual(row.routed, 'orchestrator');
        assert.strictEqual(row.loud, false);
        // And on a reload from the file, still not counted.
        const again = new NotificationLog({ describe: () => null });
        assert.strictEqual(again.lastTurn.has('w1'), false);
        ok('a worker turn routed to its orchestrator is neither loud nor unread, before and after a reload');
    }

    // --- the attention lists: asks first, each oldest first ------------------
    {
        const lastTurn = new Map([['u-new', 300], ['u-old', 100], ['asking', 50], ['read', 10]]);
        const out = attention.compute({
            asks: [
                { sessionId: 'a-new', kind: 'tool', since: 900 },
                { sessionId: 'a-old', kind: 'question', since: 200 },
                { sessionId: 'a-old', kind: 'sudo', since: 700 },
                { sessionId: 'asking', kind: 'plan', since: 500 },
                { sessionId: 'gone', kind: 'tool', since: 1 },
            ],
            lastTurn,
            marked: ['marked'],
            isUnread: (id) => id !== 'read',
            markedAt: (id) => (id === 'marked' ? 200 : 0),
            include: (id) => id !== 'gone',
        });
        assert.deepStrictEqual(out.asks.map(a => [a.sessionId, a.kind]),
            [['a-old', 'question'], ['asking', 'plan'], ['a-new', 'tool']], 'oldest ask first, one per session');
        assert.deepStrictEqual(out.unread.map(u => u.sessionId), ['u-old', 'marked', 'u-new'],
            'unread oldest first; a session with an ask is not listed twice; a read one not at all');
        ok('attention: asks first, one per session, then unread, each oldest first');
    }

    // --- the walk ------------------------------------------------------------
    {
        process.removeAllListeners('warning');
        const { nextNeedingYou, isUnread, awake } = await import('../web/attention.js');
        const a = { asks: [{ sessionId: 'a1' }, { sessionId: 'a2' }], unread: [{ sessionId: 'u1' }] };
        assert.strictEqual(nextNeedingYou(a, null), 'a1', 'from nowhere: the oldest ask');
        assert.strictEqual(nextNeedingYou(a, 'other'), 'a1');
        assert.strictEqual(nextNeedingYou(a, 'a1'), 'a2', 'an ask stays until answered, so the key moves on');
        assert.strictEqual(nextNeedingYou(a, 'a2'), 'u1', 'asks, then unread');
        assert.strictEqual(nextNeedingYou(a, 'u1'), 'a1', 'and round again');
        assert.strictEqual(nextNeedingYou({ asks: [{ sessionId: 'a1' }], unread: [] }, 'a1'), null,
            'nothing but the one on screen');
        assert.strictEqual(nextNeedingYou({}, null), null);
        // Opening an unread session reads it, so it leaves the lists: the walk
        // carries on from where it was, not from the first ask again.
        const two = { asks: [{ sessionId: 'a1' }], unread: [{ sessionId: 'u1' }, { sessionId: 'u2' }] };
        const before = ['a1', 'u1', 'u2'];
        const afterRead = { asks: [{ sessionId: 'a1' }], unread: [{ sessionId: 'u2' }] };
        assert.strictEqual(nextNeedingYou(two, 'a1'), 'u1');
        assert.strictEqual(nextNeedingYou(afterRead, 'u1', before), 'u2', 'on to the next unread');
        assert.strictEqual(nextNeedingYou(afterRead, 'u2', ['a1', 'u2']), 'a1', 'and round to the asks at the end');
        assert.strictEqual(nextNeedingYou(afterRead, 'elsewhere', before), 'a1', 'from somewhere else: the top');
        // A snoozed session stays unread but is not walked to; its ask still is.
        const withSnooze = { asks: [{ sessionId: 'z' }], unread: [{ sessionId: 'z2' }, { sessionId: 'u1' }] };
        const asleep = awake(withSnooze, (id) => id === 'z' || id === 'z2');
        assert.deepStrictEqual(asleep.asks.map(e => e.sessionId), ['z'], 'an ask is never skipped');
        assert.deepStrictEqual(asleep.unread.map(e => e.sessionId), ['u1']);
        assert.strictEqual(isUnread(withSnooze, 'z2'), true, 'and the dot stays');
        assert.strictEqual(isUnread(a, 'u1'), true);
        assert.strictEqual(isUnread(a, 'a1'), false);
        ok('Next needing you walks asks then unread, wraps, and never lands on the session on screen');
    }

    await flush();
    console.log(`\n${pass} unread checks passed`);
})().catch((err) => { console.error(err); process.exit(1); });
