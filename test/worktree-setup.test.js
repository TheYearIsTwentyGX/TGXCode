'use strict';

// A new worktree's setup step (bridge/worktree-prep.js), against real git and a
// real RunPool in a throwaway repository, with a stand-in for the session pool.
//
// What has to hold: a command nobody approved here does not run, and neither
// does one that changed since it was; an approved one runs with the worktree's
// port block and never the bridge's port; a failure and a timeout are recorded
// and never throw; a timed-out command is gone; and a session's first message
// is held while setup runs and let go — with a note saying how setup ended —
// whichever way it ends.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const { execFileSync } = require('child_process');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-wt-setup-')));
process.env.XDG_DATA_HOME = path.join(TMP, 'data');
process.env.XDG_CACHE_HOME = path.join(TMP, 'cache');
process.env.TGXCODE_PORT = '45888';    // what a bridge's own environment carries
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* fine */ } });
Object.assign(process.env, {
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
    GIT_CONFIG_NOSYSTEM: '1',
});

const { RunPool } = require('../bridge/runs.js');
const { createWorktree } = require('../bridge/worktree.js');
const prep = require('../bridge/worktree-prep.js');
const notes = require('../bridge/session-notes.js');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

const gitIn = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const exists = (f) => fs.existsSync(f);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** The session pool, as far as prepare() uses it: the hold, and release(). */
class FakePool extends EventEmitter {
    constructor() { super(); this.holdFor = () => false; this.released = []; this.runners = new Map(); }
    get(id) { return this.runners.get(id) || null; }
    release(id) { this.released.push(id); }
}

(async () => {
    const repo = path.join(TMP, 'repo');
    fs.mkdirSync(repo);
    gitIn(repo, 'init', '-q', '-b', 'main');
    write(path.join(repo, '.gitignore'), '.env\nport.txt\nbridge.txt\nran.txt\n');
    write(path.join(repo, 'a.txt'), 'a\n');
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-q', '-m', 'first');
    write(path.join(repo, '.env'), 'K=1\n');
    write(path.join(repo, '.worktreeinclude'), '.env\n');

    const runs = new RunPool();
    const pool = new FakePool();
    prep.init({ runs, pool });

    const declare = (setup) => write(path.join(repo, '.tgxcode', 'worktree.json'),
        JSON.stringify({ version: 1, setup }));
    let n = 0;
    const fresh = async () => (await createWorktree(repo, `w${++n}`)).path;
    const sid = () => `0000000${n}-0000-4000-8000-00000000000${n}`.slice(0, 36);

    // --- not approved: does not run ------------------------------------------
    declare({ run: 'echo ran > ran.txt' });
    let wt = await fresh();
    let id = sid();
    let out = await prep.prepare(wt, { sessionId: id });
    assert.strictEqual(out.setup.state, 'unapproved');
    assert.ok(out.include && out.include.copied.includes('.env'), 'the include step ran');
    assert.ok(out.ports && out.ports.count === 10, 'a port block was given');
    assert.ok(!exists(path.join(wt, 'ran.txt')), 'an unapproved command must not run');
    assert.ok(!pool.holdFor(id, null), 'nothing to wait for, so nothing is held');
    assert.ok(notes.list(id).some(x => /not run/.test(x.event.text)), 'the session is told setup was not run');
    assert.strictEqual(prep.prepPayload(wt).setup.state, 'unapproved');
    ok('a command nobody approved here does not run, and the session is told');

    // --- approved by the person: runs, with the block and not the bridge port --
    declare({ run: 'echo "$TGXCODE_WORKTREE_PORT" > port.txt; echo "[$TGXCODE_PORT]" > bridge.txt; sleep 1; echo done' });
    wt = await fresh();
    id = sid();
    out = await prep.prepare(wt, { sessionId: id, setup: true });
    assert.strictEqual(out.setup.state, 'running');
    assert.ok(pool.holdFor(id, null), 'the first message is held while setup runs');
    assert.strictEqual(prep.prepPayload(wt).setup.state, 'running');
    let run = runs.get(out.setup.runId);
    assert.strictEqual(run.commandId, '.setup');
    await run.done;
    await new Promise(r => setTimeout(r, 50));
    let rec = prep.prepPayload(wt).setup;
    assert.strictEqual(rec.state, 'ok', JSON.stringify(rec));
    assert.strictEqual(rec.exit, 0);
    assert.ok(rec.tail.includes('done'), `tail: ${rec.tail}`);
    assert.strictEqual(fs.readFileSync(path.join(wt, 'port.txt'), 'utf8').trim(), String(out.ports.base));
    assert.strictEqual(fs.readFileSync(path.join(wt, 'bridge.txt'), 'utf8').trim(), '[]', 'never TGXCODE_PORT');
    assert.ok(!pool.holdFor(id, null), 'released when setup ends');
    assert.ok(pool.released.includes(id));
    assert.ok(notes.list(id).some(x => x.event.subtype === 'worktree_setup' && /finished/.test(x.event.text)));
    ok('an approved command runs with TGXCODE_WORKTREE_PORT, not TGXCODE_PORT, and releases the held message');

    // --- once approved, it runs on its own; changed, it does not ---------------
    wt = await fresh();
    out = await prep.prepare(wt, {});
    assert.strictEqual(out.setup.state, 'running', 'the same text, approved before, runs unattended');
    await runs.get(out.setup.runId).done;
    declare({ run: 'echo changed > ran.txt' });
    wt = await fresh();
    out = await prep.prepare(wt, {});
    assert.strictEqual(out.setup.state, 'unapproved');
    assert.strictEqual(out.setup.changed, true, 'it says the command changed since it was approved');
    assert.ok(!exists(path.join(wt, 'ran.txt')));
    ok('an approved command runs unattended; a changed one does not');

    // Approving a branch's different text keeps the first one approved.
    prep.approve(repo, 'setup', { run: 'echo changed > ran.txt', timeout: 300, env: {} });
    const firstText = { run: 'echo "$TGXCODE_WORKTREE_PORT" > port.txt; echo "[$TGXCODE_PORT]" > bridge.txt; sleep 1; echo done', timeout: 300, env: {} };
    assert.strictEqual(prep.approvalOf(repo, 'setup', firstText).approved, true);
    assert.strictEqual(prep.approvalOf(repo, 'setup', { run: 'echo changed > ran.txt', timeout: 300, env: {} }).approved, true);
    assert.deepStrictEqual(prep.approvalOf(repo, 'setup', { run: 'echo third', timeout: 300, env: {} }),
        { approved: false, changed: true });
    ok('approving a second text keeps the first approved');

    // --- failure: recorded, never thrown, still released -----------------------
    declare({ run: 'echo boom; exit 3' });
    wt = await fresh();
    id = sid();
    out = await prep.prepare(wt, { sessionId: id, setup: true });
    await runs.get(out.setup.runId).done;
    await new Promise(r => setTimeout(r, 50));
    rec = prep.prepPayload(wt).setup;
    assert.strictEqual(rec.state, 'failed');
    assert.strictEqual(rec.exit, 3);
    assert.ok(rec.tail.includes('boom'));
    assert.ok(pool.released.includes(id), 'a failure does not block the session');
    const failNote = notes.list(id).find(x => x.event.subtype === 'worktree_setup');
    assert.ok(failNote && failNote.event.isError && /exit 3/.test(failNote.event.text));
    ok('a failing setup is recorded with its exit code and tail, and the session goes ahead');

    // --- timeout: stopped, recorded, released ----------------------------------
    declare({ run: 'echo start; sleep 30; echo never', timeout: 1 });
    wt = await fresh();
    id = sid();
    out = await prep.prepare(wt, { sessionId: id, setup: true });
    run = runs.get(out.setup.runId);
    const pid = run.term.pid;
    const began = Date.now();
    await run.done;
    assert.ok(Date.now() - began < 10_000, 'the timeout ended it well before the sleep would have');
    await new Promise(r => setTimeout(r, 300));
    rec = prep.prepPayload(wt).setup;
    assert.strictEqual(rec.state, 'timeout');
    assert.strictEqual(rec.timedOut, true);
    assert.ok(!rec.tail.includes('never'));
    assert.ok(!pid || !alive(pid), 'the timed-out command is gone');
    assert.ok(pool.released.includes(id));
    assert.ok(notes.list(id).some(x => /timed out/.test(x.event.text)));
    ok('a setup that outlives its timeout is stopped, recorded as timeout, and releases the session');

    // --- skipped ---------------------------------------------------------------
    wt = await fresh();
    out = await prep.prepare(wt, { setup: false });
    assert.strictEqual(out.setup.state, 'skipped');
    ok('setup: false skips it');

    // --- a bad declaration is reported, not run --------------------------------
    write(path.join(repo, '.tgxcode', 'worktree.json'), JSON.stringify({ version: 1, setup: { run: 'x', timeout: 99999 } }));
    const conf = prep.configPayload(repo, repo);
    assert.strictEqual(conf.setup, null);
    assert.match(conf.problem, /timeout/);
    ok('an invalid entry is reported and not run');

    runs.shutdown();
    console.log(`worktree-setup: ${pass} passed`);
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
