'use strict';

// The attempt-group store and its pure rules (bridge/attempts.js): how an attempt
// is labelled and a group named, what a summary says about its group, what
// keeping one does to the others, which worktrees the janitor may treat as
// superseded, and that two bridges writing the same file both survive.
//
// **XDG_DATA_HOME before the require**: bridge/config.js builds STATE_DIR once,
// at load, and the real attempts.json is the user's.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-attempts-'));
process.env.XDG_DATA_HOME = home;
process.on('exit', () => { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* gone */ } });

const {
    Attempts, STATE_FILE, labelFor, nameFor, attemptOf, keepPlan, waivesJanitor, clean,
} = require('../bridge/attempts');

assert.ok(STATE_FILE.startsWith(home),
    `refusing to run: STATE_FILE is ${STATE_FILE}, outside the throwaway ${home}`);

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

const wt = (n) => ({ path: `/repo/.claude/worktrees/fix-${n}`, branch: `worktree-fix-${n}`, base: 'abc123' });
const three = () => [
    { sessionId: 'a', runtime: 'claude', model: 'opus', label: 'Claude · Opus', worktree: wt(1) },
    { sessionId: 'b', runtime: 'claude', model: 'sonnet', label: 'Claude · Sonnet', worktree: wt(2) },
    { sessionId: 'c', runtime: 'codex', model: null, label: 'Codex · default', worktree: wt(3) },
];

// ── labels and names ─────────────────────────────────────────────────────
assert.strictEqual(labelFor('claude', 'opus'), 'Claude · Opus');
assert.strictEqual(labelFor('claude', null), 'Claude · default');
assert.strictEqual(labelFor('codex', ''), 'Codex · default');
assert.strictEqual(labelFor('codex', 'gpt-5-codex'), 'Codex · gpt-5-codex');
assert.strictEqual(labelFor('claude', 'claude-opus-4-5-20251101'), 'Claude · Opus 4.5');
assert.strictEqual(labelFor('claude', 'claude-sonnet-4'), 'Claude · Sonnet 4');
ok('an attempt is labelled by runtime and model, a full Claude id shortened');

assert.strictEqual(nameFor('  Fix   the export ', 'ignored'), 'Fix the export');
assert.strictEqual(nameFor(null, '\n  Make the login form remember me\nand more'), 'Make the login form remember me');
assert.strictEqual(nameFor('', ''), 'Untitled attempts');
assert.ok(nameFor(null, 'x'.repeat(200)).length <= 60, 'a long first line is cut');
ok('a group is named by its Name box, else the prompt’s first line');

// ── what a summary says ──────────────────────────────────────────────────
{
    const g = clean({ id: 'g1', name: 'Fix', attempts: three(), keptId: null });
    assert.deepStrictEqual(attemptOf([g], 'b'),
        { groupId: 'g1', name: 'Fix', index: 2, of: 3, label: 'Claude · Sonnet', kept: null });
    assert.strictEqual(attemptOf([g], 'zzz'), null);
    const decided = { ...g, keptId: 'c' };
    assert.strictEqual(attemptOf([decided], 'c').kept, true);
    assert.strictEqual(attemptOf([decided], 'a').kept, false);
    ok('attemptOf: index of N and label; kept is null, then true for one and false for the rest');

    const forged = clean({ id: 'g2', attempts: three(), keptId: 'not-one-of-them' });
    assert.strictEqual(forged.keptId, null, 'a keptId naming a stranger is no decision');
    ok('clean() refuses a keptId that is not one of the group');
}

// ── keepPlan ─────────────────────────────────────────────────────────────
{
    const g = clean({ id: 'g1', attempts: three() });
    assert.deepStrictEqual(keepPlan(g, 'b'), { keep: 'b', archive: ['a', 'c'], unarchive: ['b'] });
    assert.throws(() => keepPlan(g, 'zzz'), (e) => e.code === 'not-in-group');
    assert.throws(() => keepPlan(null, 'a'), (e) => e.code === 'not-in-group');
    ok('keepPlan archives every other attempt and refuses an id from outside');
}

// ── the janitor's exception ──────────────────────────────────────────────
{
    const g = clean({ id: 'g1', attempts: three() });
    assert.strictEqual(waivesJanitor([g], wt(1).path), false, 'undecided: nothing is superseded');
    const decided = clean({ ...g, keptId: 'b' });
    assert.strictEqual(waivesJanitor([decided], wt(1).path), true);
    assert.strictEqual(waivesJanitor([decided], wt(3).path + '/'), true, 'a trailing slash is the same path');
    assert.strictEqual(waivesJanitor([decided], wt(2).path), false, 'the kept one is never waived');
    assert.strictEqual(waivesJanitor([decided], '/repo/.claude/worktrees/other'), false, 'nor a stranger');
    ok('waivesJanitor: only losers of a decided group');
}

// ── the store ────────────────────────────────────────────────────────────
{
    const a = new Attempts();
    const g = a.create({ name: 'Fix', cwd: '/repo', prompt: 'fix it', base: 'abc123', test: true, attempts: three() });
    assert.strictEqual(g.attempts.length, 3);
    assert.deepStrictEqual(g.attempts.map(x => x.index), [1, 2, 3]);
    assert.strictEqual(a.forSession('c').of, 3);
    assert.strictEqual(a.groupOf('a').id, g.id);

    // Codex names its own thread: the placeholder moves to the real id.
    assert.ok(a.setSessionId('c', 'thread-9'));
    assert.strictEqual(a.forSession('c'), null);
    assert.strictEqual(a.forSession('thread-9').label, 'Codex · default');
    ok('create, look up by session, and follow a Codex placeholder to its minted id');

    const { plan, group } = a.keep(g.id, 'thread-9');
    assert.deepStrictEqual(plan.archive, ['a', 'b']);
    assert.strictEqual(group.keptId, 'thread-9');
    assert.ok(a.waives(wt(1).path));
    assert.ok(!a.waives(wt(3).path));
    // Keeping again changes the decision.
    a.keep(g.id, 'a');
    assert.ok(a.waives(wt(3).path) && !a.waives(wt(1).path));
    assert.throws(() => a.keep(g.id, 'nope'), (e) => e.code === 'not-in-group');
    assert.throws(() => a.keep('no-group', 'a'), (e) => e.code === 'not-found');
    ok('keep records the decision, can be changed, and refuses strangers');

    a.flush();
    // A second bridge on the same file: it sees the first one's group, and its
    // own new group survives the first one's next write.
    const b = new Attempts();
    assert.strictEqual(b.get(g.id).keptId, 'a');
    const g2 = b.create({ name: 'Other', cwd: '/repo', prompt: 'p', attempts: three().map(x => ({ ...x, sessionId: x.sessionId + '2' })) });
    b.flush();
    a.keep(g.id, 'b');
    a.flush();
    const c = new Attempts();
    assert.ok(c.get(g2.id), 'the other bridge’s group survived');
    assert.strictEqual(c.get(g.id).keptId, 'b', 'and so did this one’s later decision');
    ok('merge-on-write: two stores on one file both keep their writes');

    // A deletion is carried out, not undone by the merge.
    c.remove(g2.id);
    c.flush();
    assert.strictEqual(new Attempts().get(g2.id), null);
    ok('a removed group stays removed across a merge');

    // An attempt that never started leaves the group; the last one takes it.
    const d = new Attempts();
    const g3 = d.create({ name: 'Two', cwd: '/repo', prompt: 'p', attempts: [
        { sessionId: 'x1', runtime: 'claude' }, { sessionId: 'x2', runtime: 'codex' }] });
    d.dropAttempt(g3.id, 'x1');
    assert.deepStrictEqual(d.get(g3.id).attempts.map(x => [x.sessionId, x.index]), [['x2', 1]],
        'renumbered, so the one left is 1 of 1');
    d.addAttempt(g3.id, { sessionId: 'x1', runtime: 'claude', index: 2 });
    d.dropAttempt(g3.id, 'x2');
    assert.strictEqual(d.get(g3.id).attempts.length, 1);
    d.forget('x1');
    assert.strictEqual(d.get(g3.id), null);
    ok('dropAttempt and forget shrink a group, and an empty group goes');

    // Prune drops a group none of whose sessions exist, sparing a new one.
    const e = new Attempts();
    const old = e.create({ name: 'Old', cwd: '/repo', prompt: 'p', attempts: [{ sessionId: 'o1' }, { sessionId: 'o2' }] });
    e.groups.find(x => x.id === old.id).createdAt = Date.now() - 60 * 60_000;
    const fresh = e.create({ name: 'New', cwd: '/repo', prompt: 'p', attempts: [{ sessionId: 'n1' }, { sessionId: 'n2' }] });
    e.prune(new Set(['a', 'b']));
    assert.strictEqual(e.get(old.id), null, 'gone: none of its sessions exist');
    assert.ok(e.get(fresh.id), 'spared: too new to judge');
    const kept = e.create({ name: 'Half', cwd: '/repo', prompt: 'p', attempts: [{ sessionId: 'h1' }, { sessionId: 'gone' }] });
    e.groups.find(x => x.id === kept.id).createdAt = 0;
    e.prune(new Set(['h1']));
    assert.ok(e.get(kept.id), 'kept: one of its sessions is still there');
    ok('prune drops only groups with no sessions left, and never a new one');
}

console.log(`\n${pass} groups passed`);
