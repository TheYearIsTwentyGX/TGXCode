'use strict';

// Temporary chats' rules, on a clock the test holds (bridge/temp-chats.js).
//
// What it pins: both timers and leaving, across a reconnect, a second window, a
// running turn and a bridge start; which bridge deletes; that a delete cut short
// is finished; and that nothing without a record *and* a transcript of its own
// is ever deleted.
//
// **HOME and XDG_DATA_HOME before the require**: bridge/config.js resolves both
// at load, and this deletes directories under them.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-temp-chats-')));
process.env.HOME = home;
process.env.XDG_DATA_HOME = path.join(home, 'data');
process.env.XDG_CACHE_HOME = path.join(home, 'cache');
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));

const cfg = require('../bridge/config');
const t = require('../bridge/temp-chats');
assert.ok(cfg.TEMP_CHATS_DIR.startsWith(home) && cfg.PROJECTS_DIR.startsWith(home), 'refusing to run outside the sandbox');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const MIN = 60_000;
const uuid = (n) => `11111111-2222-4333-8444-${String(n).padStart(12, '0')}`;

/** A bridge: a store, and the world it asks about. */
function bridge({ port = 45901, everyday = false, at = 1_800_000_000_000 } = {}) {
    const w = { now: at, followed: new Set(), working: new Set(), elsewhere: new Set(), deleted: [], changed: 0 };
    const files = (id) => {
        const out = [];
        for (const d of fs.existsSync(cfg.PROJECTS_DIR) ? fs.readdirSync(cfg.PROJECTS_DIR) : []) {
            const f = path.join(cfg.PROJECTS_DIR, d, `${id}.jsonl`);
            if (fs.existsSync(f)) out.push(f);
        }
        return out;
    };
    w.deps = {
        isFollowed: (id) => w.followed.has(id), isWorking: (id) => w.working.has(id),
        isElsewhere: (id) => w.elsewhere.has(id), runnerOf: () => null, lastActivity: () => 0,
        transcripts: files, changed: () => { w.changed++; },
        deleteSession: async (id, reason, stopped) => {
            await stopped();
            w.deleted.push([id, reason]);
            for (const f of files(id)) fs.rmSync(f);
            return { file: 'x', dir: null };
        },
    };
    w.start = () => { w.chats = new t.TempChats(w.deps, { now: () => w.now, port, everyday }); };
    w.pass = async (ms) => { w.now += ms; await w.chats.tick(); };
    w.open = (id) => { w.followed.add(id); w.chats.presence('switch'); };
    w.leave = (id, how = 'switch') => { w.followed.delete(id); w.chats.presence(how); };
    w.gone = (id) => w.deleted.some(([x]) => x === id);
    w.start();
    w.now += 10 * MIN;   // long past the boot grace
    return w;
}

function transcript(id, cwd) {
    const dir = path.join(cfg.PROJECTS_DIR, t.slugOf(cwd));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.jsonl`);
    fs.writeFileSync(file, '{"type":"user"}\n');
    return file;
}
function chat(w, id, options) {
    const dir = w.chats.create(id, { expiry: 'timer', minutes: 5, clock: 'away', ...options });
    return { dir, file: transcript(id, dir) };
}

(async () => {
    {
        const d = { expiry: 'timer', minutes: 60, clock: 'away' };
        assert.deepStrictEqual(t.resolveOptions({}, d), d);
        assert.deepStrictEqual(t.resolveOptions({ expiry: 'leave' }, d), { ...d, expiry: 'leave' });
        for (const bad of [true, [], { minutes: 0 }, { minutes: 1.5 }, { minutes: 10081 }, { expiry: 'x' }, { clock: 'x' }]) {
            assert.strictEqual(typeof t.resolveOptions(bad, d), 'string', JSON.stringify(bad));
        }
        ok('a start fills gaps from the settings and refuses nonsense');
    }
    {
        const w = bridge(), id = uuid(1);
        const c = chat(w, id);
        w.open(id);
        await w.pass(60 * MIN);
        assert.ok(!w.gone(id), 'open, so the away clock does not run');
        assert.strictEqual(w.chats.forSummary(id).expiresAt, null);
        w.leave(id);
        assert.strictEqual(w.chats.forSummary(id).expiresAt, w.now + 5 * MIN);
        await w.pass(4 * MIN);
        w.open(id); w.leave(id);
        await w.pass(4 * MIN);
        assert.ok(!w.gone(id), 'coming back restarted it');
        await w.pass(MIN);
        assert.deepStrictEqual(w.deleted, [[id, 'expired']]);
        assert.ok(!fs.existsSync(c.dir) && !fs.existsSync(path.dirname(c.file)), 'its directories went too');
        assert.ok(w.chats.isDeleting(id), 'and it stays hidden while its files might come back');
        ok('time away: does not run while open, restarts on a visit, then deletes');
    }
    {
        const w = bridge(), id = uuid(2);
        chat(w, id, { clock: 'reply' });
        w.open(id);
        await w.pass(4 * MIN);
        w.chats.replied(id);
        await w.pass(4 * MIN);
        assert.ok(!w.gone(id));
        await w.pass(MIN);
        assert.ok(w.gone(id), 'even though it was open');
        ok('last response: counts from the reply, open or not');
    }
    {
        const w = bridge(), id = uuid(3);
        chat(w, id);
        w.open(id); w.leave(id);
        w.working.add(id);
        await w.pass(60 * MIN);
        assert.ok(!w.gone(id), 'never during a turn, or while an ask waits');
        w.working.delete(id);
        await w.pass(1000);
        assert.ok(!w.gone(id), 'and not the moment the answer lands');
        await w.pass(5 * MIN);
        assert.ok(w.gone(id));
        ok('a timer waits out a running turn and counts from its end');
    }
    {
        const w = bridge(), id = uuid(4);
        chat(w, id, { expiry: 'leave' });
        await w.pass(MIN);
        w.open(id);
        await w.pass(60 * MIN);
        assert.ok(!w.gone(id));
        w.leave(id);
        await w.pass(1000);
        w.open(id);                       // the page re-reading the same chat
        await w.pass(MIN);
        assert.ok(!w.gone(id));
        w.leave(id, 'drop');
        await w.pass(20_000);
        w.open(id);                       // Ctrl+R
        await w.pass(MIN);
        assert.ok(!w.gone(id));
        w.working.add(id);
        w.leave(id);
        await w.pass(3000);
        assert.deepStrictEqual(w.deleted, [[id, 'left']], 'a turn in flight does not keep it');
        ok('leaving: a blink or a reload is not leaving, a switch away is, mid-turn or not');
    }
    {
        const w = bridge(), a = uuid(5), b = uuid(6);
        chat(w, a, { expiry: 'leave' });
        chat(w, b, { expiry: 'leave' });
        w.chats.polled(a);
        await w.pass(20_000);
        w.chats.polled(a);
        await w.pass(20_000);
        assert.ok(!w.gone(a), 'a polling phone has it open');
        await w.pass(15_000);
        await w.pass(1000);
        assert.ok(w.gone(a));
        await w.pass(t.UNOPENED_MS);
        assert.ok(w.gone(b), 'one nobody ever opened goes too');
        ok('a polling client counts, and an unopened chat is not kept for ever');
    }
    {
        const w = bridge(), left = uuid(7), kept = uuid(8);
        chat(w, left, { expiry: 'leave' });
        chat(w, kept, { expiry: 'leave' });
        w.open(left); w.open(kept);
        w.followed.clear();
        w.start();                        // the bridge restarts; the windows reconnect
        await w.pass(5000);
        w.open(kept);
        await w.pass(50_000);
        assert.ok(!w.gone(left), 'nothing goes inside the boot grace');
        await w.pass(10_000);
        assert.ok(w.gone(left) && !w.gone(kept));
        w.start();
        await w.pass(1000);
        w.open(kept); w.leave(kept);
        await w.pass(3000);
        assert.ok(w.gone(kept), 'but one left again is gone at once, grace or no grace');
        ok('after a restart, windows get a minute to come back');
    }
    {
        const w = bridge(), id = uuid(9);
        chat(w, id);
        w.elsewhere.add(id);
        await w.pass(60 * MIN);
        assert.ok(!w.gone(id), 'a process in a terminal holds it');
        const dev = bridge({ port: 45902, at: w.now });
        const main = bridge({ port: 45888, everyday: true, at: w.now });
        await dev.pass(600 * MIN);
        assert.ok(!dev.gone(id), 'another dev bridge never takes it');
        await main.pass(20 * MIN);
        main.now = w.now; await main.pass(0);
        assert.ok(!main.gone(id), 'nor the everyday one, until well past due');
        await main.pass(61 * MIN);
        assert.ok(main.gone(id));
        ok('only the bridge that started it deletes it, or the everyday one much later');
    }
    {
        const w = bridge(), id = uuid(10);
        const c = chat(w, id);
        await w.pass(6 * MIN);
        assert.ok(w.gone(id));
        transcript(id, c.dir);            // `claude` wrote on its way out
        await w.pass(6000);
        assert.strictEqual(w.deleted.length, 2);
        assert.ok(!fs.existsSync(c.file));
        await w.pass(2 * MIN);
        assert.ok(!w.chats.has(id) && !fs.existsSync(path.join(cfg.TEMP_CHATS_DIR, `${id}.json`)));
        ok('a transcript that comes back is deleted again, then the record goes');
    }
    {
        // A crash between writing `deleting` and the unlink.
        const w = bridge(), id = uuid(11);
        const c = chat(w, id);
        const f = path.join(cfg.TEMP_CHATS_DIR, `${id}.json`);
        fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), deleting: 'expired', deletedAt: w.now }));
        w.start();
        assert.ok(w.chats.isDeleting(id));
        await w.pass(6000);
        assert.ok(w.gone(id) && !fs.existsSync(c.dir));
        ok('a delete cut short by a crash is finished by the next bridge');
    }
    {
        // **The one that matters.** An ordinary session, and then the same one
        // with a stray record naming it, and its neighbours on disk.
        const w = bridge(), id = uuid(12), temp = uuid(13), other = uuid(14);
        const project = path.join(home, 'Projects', 'real');
        fs.mkdirSync(project, { recursive: true });
        fs.writeFileSync(path.join(project, 'work.txt'), 'work');
        const real = transcript(id, project);
        const neighbour = chat(w, other, { minutes: 1000 });
        chat(w, temp);
        await w.pass(6 * MIN);
        assert.deepStrictEqual(w.deleted.map(([x]) => x), [temp]);

        fs.writeFileSync(path.join(cfg.TEMP_CHATS_DIR, `${id}.json`), JSON.stringify({ id, port: 45901, test: false,
            expiry: 'timer', minutes: 1, clock: 'reply', createdAt: 1, lastSeenAt: 1, lastReplyAt: 1 }));
        w.start();
        await w.pass(60 * MIN);
        await w.pass(60 * MIN);
        assert.ok(!w.gone(id), 'a record alone is not enough');
        assert.strictEqual(await w.chats.remove(id), null, 'nor by hand');
        assert.ok(fs.existsSync(real) && fs.existsSync(path.join(project, 'work.txt')));
        assert.ok(fs.existsSync(neighbour.dir) && fs.existsSync(neighbour.file));

        // Ids that are not ids.
        for (const bad of ['..', '../..', '.', 'x/../../y', '']) {
            assert.throws(() => w.chats.create(bad, { expiry: 'leave', minutes: 5, clock: 'away' }));
            w.chats._removeFiles(bad);
            assert.strictEqual(await w.chats.remove(bad), null);
        }
        assert.ok(fs.existsSync(real) && fs.existsSync(cfg.TEMP_CHATS_DIR) && fs.existsSync(neighbour.dir));
        // A link where the chat's directory should be: the link goes, not its target.
        fs.rmSync(neighbour.dir, { recursive: true });
        fs.symlinkSync(project, neighbour.dir);
        await w.chats.remove(other);
        assert.ok(!fs.existsSync(neighbour.dir) && fs.existsSync(path.join(project, 'work.txt')));
        ok('a session that is not a temporary chat is never deleted');
    }
    console.log(`\n${pass} passed`);
})().catch((err) => { console.error(err); process.exit(1); });
