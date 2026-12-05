'use strict';

// File checkpoints (bridge/checkpoints.js), against throwaway repositories only.
//
// What a checkpoint promises is mostly about what it does *not* do, so most of
// these compare a repository before and after, byte for byte: the real index,
// HEAD, the branch, the stash, `git status`. Then the round trip (restore puts
// the tree back exactly, including modes, links and deletions), the undo, the
// refusals (a stale preview, a merge in progress, no room for the undo), the
// limits (time, size, file count), pruning, and that nothing reaches a remote.
//
// Every repository is under a temp directory, git runs with none of this
// machine's config, and STATE_DIR is redirected before the first require.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { EventEmitter } = require('events');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-checkpoints-'));
process.env.XDG_DATA_HOME = path.join(TMP, 'data');
Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
});

const cfg = require('../bridge/config.js');
assert.ok(cfg.STATE_DIR.startsWith(TMP), `STATE_DIR is inside the temp dir: ${cfg.STATE_DIR}`);
const cp = require('../bridge/checkpoints.js');

const SID = '11111111-2222-3333-4444-555555555555';
const SID2 = 'aaaaaaaa-2222-3333-4444-555555555555';

function git(repo, ...args) {
    const out = spawnSync('git', ['-C', repo, ...args], {
        encoding: 'utf8',
        // No optional locks: this file's own `git status` must not refresh the
        // index it is checking nobody else wrote.
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
            GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
    });
    assert.strictEqual(out.status, 0, `git ${args.join(' ')}: ${out.stderr}`);
    return out.stdout;
}

let n = 0;
function makeRepo(name) {
    const repo = path.join(TMP, `${name}-${++n}`);
    fs.mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'bee\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored/\n*.log\n');
    fs.mkdirSync(path.join(repo, 'src'));
    fs.writeFileSync(path.join(repo, 'src', 'run.sh'), '#!/bin/sh\necho hi\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');
    return repo;
}

const read = (repo, rel) => fs.readFileSync(path.join(repo, rel), 'utf8');
const write = (repo, rel, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
};
const exists = (repo, rel) => { try { fs.lstatSync(path.join(repo, rel)); return true; } catch { return false; } };

/** Everything of the user's a checkpoint must leave alone. */
function userState(repo) {
    const idx = path.join(repo, '.git', 'index');
    const st = fs.statSync(idx);
    return {
        index: fs.readFileSync(idx).toString('base64'),
        indexMtime: st.mtimeMs,
        cached: git(repo, 'diff', '--cached'),
        head: git(repo, 'symbolic-ref', 'HEAD'),
        headSha: git(repo, 'rev-parse', 'HEAD'),
        branches: git(repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags', 'refs/stash'),
        stash: git(repo, 'stash', 'list'),
        status: git(repo, 'status', '--porcelain=v1', '-uall'),
    };
}

/** The working tree as a tree id, through the module's own probe. */
async function treeNow(repo) {
    const r = await cp.repoOf(repo);
    const t = await cp.treeOf(r, Date.now() + 15000);
    assert.ok(t.tree, `probe: ${JSON.stringify(t.skipped)}`);
    return t.tree;
}

const refs = (repo) => git(repo, 'for-each-ref', '--format=%(refname)', cp.REF_ROOT).split('\n').filter(Boolean);

let pass = 0;
const ok = (what) => { pass++; console.log(`ok - ${what}`); };

(async () => {
    // --- A checkpoint touches nothing of the user's ---------------------------
    {
        const repo = makeRepo('untouched');
        // Something staged, something modified, something untracked, an
        // ignored file, and a stash entry, so each has a chance to move.
        write(repo, 'staged.txt', 'staged\n');
        git(repo, 'add', 'staged.txt');
        write(repo, 'b.txt', 'bee two\n');
        git(repo, 'stash', 'push', '-q', '-m', 'mine', '--', 'b.txt');
        write(repo, 'a.txt', 'one\nTWO\n');
        write(repo, 'new.txt', 'untracked\n');
        write(repo, 'ignored/big.bin', 'x'.repeat(1000));
        const before = userState(repo);
        await new Promise(r => setTimeout(r, 20));
        const e = await cp.take(SID, repo, { kind: 'before', uuid: 'u-1' });
        assert.strictEqual(e.skipped, null, JSON.stringify(e.skipped));
        assert.ok(e.commit && e.tree && e.ref.startsWith(`${cp.REF_ROOT}/${SID}/`));
        assert.deepStrictEqual(userState(repo), before, 'index bytes and mtime, staging, HEAD, branches, stash and status are unchanged');
        const files = git(repo, 'ls-tree', '-r', '--name-only', e.commit).split('\n');
        assert.ok(files.includes('new.txt') && files.includes('staged.txt'), 'untracked and staged files are in it');
        assert.ok(!files.some(f => f.startsWith('ignored/')), 'ignored files are not');
        assert.strictEqual(git(repo, 'show', `${e.commit}:a.txt`), 'one\nTWO\n', 'the working-tree content, not the index');
        assert.strictEqual(git(repo, 'rev-parse', `${e.commit}^`).trim(), before.headSha.trim(), 'its parent is HEAD');
        assert.strictEqual(git(repo, 'reflog', 'show', '--all').includes('tgxcode'), false, 'no reflog entry for it');
        assert.deepStrictEqual(fs.readdirSync(path.join(cfg.STATE_DIR, 'checkpoints', 'tmp')), [], 'temp index removed');
        // The same tree again reuses the commit.
        const again = await cp.take(SID, repo, { kind: 'after', uuid: 'u-1' });
        assert.strictEqual(again.commit, e.commit, 'an unchanged tree makes no new commit');
        assert.notStrictEqual(again.ref, e.ref);
        ok('a checkpoint leaves the index, HEAD, branches, stash and status alone');
    }

    // --- Round trip, undo, refusals ------------------------------------------
    {
        const repo = makeRepo('roundtrip');
        write(repo, 'ignored/keep.txt', 'mine\n');
        write(repo, 'build.log', 'log\n');
        fs.symlinkSync('a.txt', path.join(repo, 'link'));
        const outside = path.join(TMP, 'outside');
        write(outside, 'secret.txt', 'outside\n');
        const cpBefore = await cp.take(SID2, repo, { kind: 'before', uuid: 'turn-1' });
        const target = cpBefore.tree;

        // The "turn": modify, create (nested), delete, chmod, relink.
        write(repo, 'a.txt', 'changed\n');
        write(repo, 'deep/new/file.txt', 'new\n');
        fs.unlinkSync(path.join(repo, 'b.txt'));
        fs.chmodSync(path.join(repo, 'src', 'run.sh'), 0o755);
        fs.unlinkSync(path.join(repo, 'link'));
        fs.symlinkSync('src', path.join(repo, 'link'));
        // A symlinked directory that leads out of the repository.
        fs.symlinkSync(outside, path.join(repo, 'out'));
        await cp.take(SID2, repo, { kind: 'after', uuid: 'turn-1' });
        // Something else edits a file afterwards.
        write(repo, 'src/other.txt', 'by someone else\n');
        const indexBefore = fs.readFileSync(path.join(repo, '.git', 'index'));
        const dirtyTree = await treeNow(repo);

        const pv = await cp.preview(SID2, cpBefore.id);
        assert.strictEqual(pv.base, dirtyTree);
        const by = Object.fromEntries(pv.files.map(f => [f.path, f]));
        assert.strictEqual(by['a.txt'].change, 'modify');
        assert.strictEqual(by['b.txt'].change, 'create', 'a deleted file comes back');
        assert.strictEqual(by['deep/new/file.txt'].change, 'delete');
        assert.ok(by['src/run.sh'], 'a mode change is a change');
        assert.strictEqual(by['src/other.txt'].outside, true, 'an edit after the last turn is flagged');
        assert.strictEqual(by['a.txt'].outside, false);
        assert.match(pv.patch, /^diff --git a\/a.txt/m);
        assert.strictEqual(pv.truncated, false);

        // A stale base is refused, and nothing is written.
        await assert.rejects(cp.restore(SID2, cpBefore.id, { base: target }),
            (e) => e.code === 'stale' && e.status === 409);
        assert.strictEqual(read(repo, 'a.txt'), 'changed\n', 'a refused restore writes nothing');

        // A merge in progress is refused.
        fs.writeFileSync(path.join(repo, '.git', 'MERGE_HEAD'), git(repo, 'rev-parse', 'HEAD'));
        await assert.rejects(cp.restore(SID2, cpBefore.id, { base: pv.base }), (e) => e.code === 'in-progress');
        fs.unlinkSync(path.join(repo, '.git', 'MERGE_HEAD'));

        // Only some paths.
        const pv2 = await cp.preview(SID2, cpBefore.id);
        await assert.rejects(cp.restore(SID2, cpBefore.id, { base: pv2.base, paths: ['nope.txt'] }),
            (e) => e.status === 400);
        const part = await cp.restore(SID2, cpBefore.id, { base: pv2.base, paths: ['a.txt'] });
        assert.strictEqual(part.restored, 1);
        assert.strictEqual(read(repo, 'a.txt'), 'one\ntwo\n');
        assert.strictEqual(read(repo, 'deep/new/file.txt'), 'new\n', 'paths not asked for are left');

        // Everything.
        const pv3 = await cp.preview(SID2, cpBefore.id);
        const all = await cp.restore(SID2, cpBefore.id, { base: pv3.base });
        assert.ok(all.undo && all.undo.id);
        assert.strictEqual(await treeNow(repo), target, 'the working tree is the checkpoint again');
        assert.strictEqual(exists(repo, 'deep'), false, 'emptied directories are removed');
        assert.strictEqual(fs.readlinkSync(path.join(repo, 'link')), 'a.txt', 'the link is restored');
        assert.strictEqual(fs.statSync(path.join(repo, 'src', 'run.sh')).mode & 0o111, 0, 'the mode is restored');
        assert.ok(fs.readFileSync(path.join(repo, '.git', 'index')).equals(indexBefore), 'the real index is untouched');
        assert.strictEqual(read(repo, 'ignored/keep.txt'), 'mine\n', 'ignored files are untouched');
        assert.strictEqual(read(repo, 'build.log'), 'log\n');
        assert.strictEqual(read(outside, 'secret.txt'), 'outside\n', 'nothing outside the repository changed');
        assert.strictEqual(exists(repo, 'out'), false, 'a link the turn added is removed, not followed');
        ok('restore round-trips modify, create, delete, mode, links and nested dirs, leaving the index and ignored files');

        // Undo: back to exactly the tree before the restore.
        const pvU = await cp.preview(SID2, all.undo.id);
        assert.ok(pvU.files.length && pvU.files.every(f => !f.outside),
            'what a restore wrote is not flagged as changed by something else');
        await cp.restore(SID2, all.undo.id, { base: pvU.base });
        assert.strictEqual(await treeNow(repo), pv3.base, 'undo puts back the tree the restore replaced');
        assert.strictEqual(read(repo, 'src/other.txt'), 'by someone else\n');
        assert.strictEqual(read(outside, 'secret.txt'), 'outside\n');
        ok('a restore is undone by restoring its undo checkpoint');

        // No room for the undo checkpoint: refused, nothing written.
        process.env.TGXCODE_CHECKPOINT_MAX_FILE_BYTES = '10';
        const pv4 = await cp.preview(SID2, cpBefore.id).catch(e => e);
        assert.strictEqual(pv4.code, 'no-safety', 'cannot even read the tree within the limits');
        await assert.rejects(cp.restore(SID2, cpBefore.id, { base: pv3.base }), (e) => e.code === 'no-safety');
        assert.strictEqual(read(repo, 'src/other.txt'), 'by someone else\n');
        delete process.env.TGXCODE_CHECKPOINT_MAX_FILE_BYTES;
        ok('a restore with no undo checkpoint is refused');
    }

    // --- Limits ----------------------------------------------------------------
    {
        const repo = makeRepo('limits');
        const objects = () => git(repo, 'count-objects', '-v');
        write(repo, 'big.bin', 'x'.repeat(5000));
        const o1 = objects();
        process.env.TGXCODE_CHECKPOINT_MAX_FILE_BYTES = '1000';
        let e = await cp.take(SID, repo, { kind: 'before', uuid: 'big' });
        assert.strictEqual(e.skipped.reason, 'too-large');
        assert.strictEqual(e.ref, null);
        assert.strictEqual(objects(), o1, 'a skipped checkpoint writes no objects');
        delete process.env.TGXCODE_CHECKPOINT_MAX_FILE_BYTES;
        process.env.TGXCODE_CHECKPOINT_MAX_BYTES = '1000';
        e = await cp.take(SID, repo, { kind: 'before' });
        assert.strictEqual(e.skipped.reason, 'too-large');
        delete process.env.TGXCODE_CHECKPOINT_MAX_BYTES;
        process.env.TGXCODE_CHECKPOINT_MAX_FILES = '3';
        e = await cp.take(SID, repo, { kind: 'before' });
        assert.strictEqual(e.skipped.reason, 'too-many-files');
        delete process.env.TGXCODE_CHECKPOINT_MAX_FILES;
        ok('too large, one file too large, and too many files are skipped with no objects written');

        // A git that hangs on `add`: the deadline kills it.
        const bin = path.join(TMP, 'slowgit');
        fs.mkdirSync(bin, { recursive: true });
        const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
        fs.writeFileSync(path.join(bin, 'git'),
            `#!/bin/sh\nfor a in "$@"; do [ "$a" = add ] && exec sleep 5; done\nexec "${real}" "$@"\n`);
        fs.chmodSync(path.join(bin, 'git'), 0o755);
        const PATH = process.env.PATH;
        process.env.PATH = `${bin}:${PATH}`;
        const t0 = Date.now();
        e = await cp.take(SID, repo, { kind: 'before', uuid: 'slow', deadline: Date.now() + 400 });
        process.env.PATH = PATH;
        assert.strictEqual(e.skipped.reason, 'timeout');
        assert.ok(Date.now() - t0 < 3000, 'it gave up at the deadline');
        assert.strictEqual(refs(repo).length, 0, 'no ref for a timed-out checkpoint');
        assert.deepStrictEqual(fs.readdirSync(path.join(cfg.STATE_DIR, 'checkpoints', 'tmp')), [], 'temp index removed');

        const plain = path.join(TMP, 'plain');
        fs.mkdirSync(plain);
        e = await cp.take(SID, plain, { kind: 'before' });
        assert.strictEqual(e.skipped.reason, 'not-git');
        e = await cp.take(SID, path.join(repo, '.git'), { kind: 'before' });
        assert.strictEqual(e.skipped.reason, 'not-git', 'inside .git is not a working tree');
        ok('a hanging git times out at the deadline; a plain directory and .git are not-git');
    }

    // --- Pruning and forgetting ------------------------------------------------
    {
        const repo = makeRepo('prune');
        const S = 'bbbbbbbb-2222-3333-4444-555555555555';
        for (let i = 0; i < 106; i++) {
            write(repo, 'a.txt', `v${i}\n`);
            await cp.take(S, repo, { kind: i % 2 ? 'after' : 'before', uuid: `t${i >> 1}` });
        }
        for (let i = 0; i < 12; i++) { write(repo, 'a.txt', `u${i}\n`); await cp.take(S, repo, { kind: 'undo' }); }
        const list = cp.list(S);
        assert.strictEqual(list.filter(e => e.kind !== 'undo').length, 100, 'the last 100 before/after are kept');
        assert.strictEqual(list.filter(e => e.kind === 'undo').length, 10, 'and the last 10 undo');
        assert.strictEqual(refs(repo).filter(r => r.includes(S)).length, 110, 'and only their refs');
        await cp.forgetSession(S);
        assert.strictEqual(refs(repo).filter(r => r.includes(S)).length, 0, 'deleting the session drops every ref');
        assert.deepStrictEqual(cp.list(S), []);
        ok('pruning keeps the newest; forgetting a session drops all of its refs');

        // A worktree: its refs live in the main repository, and go when it does.
        const wt = path.join(TMP, 'wt');
        git(repo, 'worktree', 'add', '-q', '-b', 'side', wt);
        const W = 'cccccccc-2222-3333-4444-555555555555';
        write(wt, 'a.txt', 'in the worktree\n');
        const w1 = await cp.take(W, wt, { kind: 'before', uuid: 'w' });
        const m1 = await cp.take(W, repo, { kind: 'before', uuid: 'm' });
        assert.ok(w1.ref && m1.ref);
        assert.ok(refs(repo).includes(w1.ref), 'a worktree checkpoint is a ref of the common repository');
        git(repo, 'worktree', 'remove', '--force', wt);
        await cp.forgetTop(wt);
        assert.ok(!refs(repo).includes(w1.ref), 'removing the worktree drops its refs');
        assert.ok(refs(repo).includes(m1.ref), 'and keeps the main checkout\'s');

        // The janitor: a manifest a day old for a session nobody knows.
        const G = 'dddddddd-2222-3333-4444-555555555555';
        const g = await cp.take(G, repo, { kind: 'before', uuid: 'g' });
        const mf = path.join(cfg.STATE_DIR, 'checkpoints', `${G}.json`);
        assert.strictEqual(await cp.sweep(() => false), 0, 'a manifest under a day old is left: its session may not be indexed yet');
        const old = (Date.now() - 2 * 24 * 3600 * 1000) / 1000;
        fs.utimesSync(mf, old, old);
        assert.strictEqual(await cp.sweep((id) => id !== G), 1, 'an old one for an unknown session goes');
        assert.ok(!refs(repo).includes(g.ref), 'with its refs');
        assert.ok(refs(repo).includes(m1.ref), 'and nobody else\'s');
        ok('worktree removal and the start-up janitor drop refs');
    }

    // --- Never pushed ----------------------------------------------------------
    {
        const repo = makeRepo('push');
        const remote = path.join(TMP, `remote-${n}.git`);
        spawnSync('git', ['init', '-q', '--bare', remote]);
        git(repo, 'remote', 'add', 'origin', remote);
        git(repo, 'tag', 'v1');
        write(repo, 'a.txt', 'dirty\n');
        const e = await cp.take(SID, repo, { kind: 'before', uuid: 'p' });
        assert.ok(e.ref);
        git(repo, 'push', '-q', 'origin', 'main');
        git(repo, 'push', '-q', 'origin', 'HEAD');
        git(repo, 'push', '-q', '--all', 'origin');
        git(repo, 'push', '-q', '--tags', 'origin');
        git(repo, 'push', '-q', '--follow-tags', 'origin', 'main');
        git(repo, '-c', 'push.default=matching', 'push', '-q', 'origin');
        const remoteRefs = git(repo, 'ls-remote', 'origin');
        assert.ok(remoteRefs.includes('refs/heads/main') && remoteRefs.includes('refs/tags/v1'));
        assert.ok(!remoteRefs.includes('tgxcode'), `nothing under refs/tgxcode reached the remote:\n${remoteRefs}`);
        const clone = path.join(TMP, 'clone');
        git(TMP, 'clone', '-q', repo, clone);
        assert.ok(!git(clone, 'for-each-ref').includes('tgxcode'), 'nor a clone');
        ok('push (branch, HEAD, --all, --tags, --follow-tags, matching) and clone never carry a checkpoint');
    }

    // --- Turn matching ---------------------------------------------------------
    {
        const entries = [
            { id: '1-before', kind: 'before', uuid: 'u1', codexTurn: 'turn-a' },
            { id: '2-after', kind: 'after', uuid: 'u1', codexTurn: null },
            { id: '3-before', kind: 'before', uuid: 'u2', codexTurn: 'turn-b' },
            { id: '4-before', kind: 'before', uuid: 'u3', codexTurn: null },
            { id: '5-undo', kind: 'undo', uuid: null },
        ];
        const claude = cp.resolveTurns(entries, null).map(e => e.turn);
        assert.deepStrictEqual(claude, ['u1', 'u1', 'u2', 'u3', null], 'Claude: the uuid is the turn');
        const codex = cp.resolveTurns(entries, [
            { id: 'msg-1', parent: null }, { id: 'msg-2', parent: 'turn-b' }, { id: 'msg-2b', parent: 'turn-b' },
        ]).map(e => e.turn);
        assert.deepStrictEqual(codex, ['msg-1', 'msg-1', 'msg-2', null, null],
            'Codex: by the turn the message started; the first by being first; unknown is null');
        ok('checkpoints are matched to Claude and Codex turns');
    }

    // --- The pool gate ---------------------------------------------------------
    {
        const repo = makeRepo('gate');
        const pool = new EventEmitter();
        const released = [];
        const r = { sessionId: 'eeeeeeee-2222-3333-4444-555555555555', cwd: repo, queue: [{ uuid: 'q1' }] };
        pool.prepareFor = () => false;
        pool.release = (id) => released.push(id);
        pool.get = () => r;
        const changed = [];
        cp.wire(pool, { enabled: () => true, changed: (id) => changed.push(id) });
        assert.strictEqual(pool.prepareFor(r.sessionId, r), true, 'the first message waits for its checkpoint');
        assert.strictEqual(pool.prepareFor(r.sessionId, r), true, 'and asking again does not start a second one');
        await new Promise(res => { const t = setInterval(() => { if (released.length) { clearInterval(t); res(); } }, 10); });
        assert.strictEqual(pool.prepareFor(r.sessionId, r), false, 'then it goes');
        assert.deepStrictEqual(released, [r.sessionId]);
        // Let go once the tree is written: the commit, ref and manifest follow.
        let before = null;
        for (let i = 0; i < 200 && !before; i++) {
            before = cp.list(r.sessionId).find(e => e.uuid === 'q1');
            if (!before) await new Promise(res => setTimeout(res, 10));
        }
        assert.ok(before && before.kind === 'before' && before.commit);

        // Slow: the turn goes at the cap, recorded as having no checkpoint.
        process.env.TGXCODE_CHECKPOINT_BEFORE_MS = '300';
        const bin = path.join(TMP, 'slowgit');
        const PATH = process.env.PATH;
        process.env.PATH = `${bin}:${PATH}`;
        write(repo, 'a.txt', 'changed\n');
        r.queue = [{ uuid: 'q2' }];
        const t0 = Date.now();
        assert.strictEqual(pool.prepareFor(r.sessionId, r), true);
        await new Promise(res => { const t = setInterval(() => { if (released.length > 1) { clearInterval(t); res(); } }, 10); });
        process.env.PATH = PATH;
        assert.ok(Date.now() - t0 < 2000, 'a slow snapshot holds the turn back only to the cap');
        await new Promise(res => setTimeout(res, 300));
        const slow = cp.list(r.sessionId).find(e => e.uuid === 'q2');
        assert.strictEqual(slow && slow.skipped && slow.skipped.reason, 'timeout', 'and says it has no checkpoint');
        delete process.env.TGXCODE_CHECKPOINT_BEFORE_MS;

        // Off: no hold at all.
        const pool2 = new EventEmitter();
        pool2.prepareFor = () => false; pool2.release = () => {}; pool2.get = () => r;
        cp.wire(pool2, { enabled: () => false });
        r.queue = [{ uuid: 'q3' }];
        assert.strictEqual(pool2.prepareFor(r.sessionId, r), false, 'checkpoints off: the turn is not held');

        // After a turn: an `after` checkpoint, not waited for.
        r.queue = [];
        write(repo, 'a.txt', 'after the turn\n');
        pool.emit('turn-complete', { sessionId: r.sessionId });
        await new Promise(res => setTimeout(res, 800));
        const after = cp.list(r.sessionId).filter(e => e.kind === 'after').pop();
        assert.ok(after && after.commit && after.uuid === 'q2', 'an after checkpoint for the turn just ended');
        // An earlier step wins. (A hold — budget, setup, a move — is asked before
        // prepareFor at all, by the runner: test/queue-origin.test.js.)
        const pool3 = new EventEmitter();
        pool3.prepareFor = () => true; pool3.release = () => {}; pool3.get = () => r;
        cp.wire(pool3, { enabled: () => true });
        r.queue = [{ uuid: 'q4' }];
        assert.strictEqual(pool3.prepareFor(r.sessionId, r), true);
        assert.ok(!cp.list(r.sessionId).some(e => e.uuid === 'q4'), 'no checkpoint while an earlier step is still going');
        assert.ok(changed.length >= 2);
        ok('the pool gate holds a turn for its checkpoint, caps the wait, and checkpoints after');
    }

    console.log(`\n${pass} groups passed`);
})().then(
    () => fs.rmSync(TMP, { recursive: true, force: true }),
    (e) => {
        console.error(e);
        fs.rmSync(TMP, { recursive: true, force: true });
        process.exit(1);
    },
);
