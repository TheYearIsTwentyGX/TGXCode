'use strict';

// Copying what `.worktreeinclude` names into a new worktree
// (bridge/worktree-include.js), against real git in a throwaway repository.
//
// The cases are the rules the module promises: gitignore semantics because git
// does the matching (negation, comments, `**`, directory patterns), only files
// that are both matched and ignored, never a tracked file, never an overwrite,
// never a symlink that leads out of the repository, never a copy that lands
// outside the worktree, and a cap that skips an entry whole.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-wt-include-')));
process.on('exit', () => {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* going away anyway */ }
});
process.env.XDG_DATA_HOME = path.join(TMP, 'data');
process.env.XDG_CACHE_HOME = path.join(TMP, 'cache');
Object.assign(process.env, {
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
    GIT_CONFIG_NOSYSTEM: '1',
});

const { copyIncluded, selected } = require('../bridge/worktree-include.js');

const gitIn = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const read = (file) => fs.readFileSync(file, 'utf8');
const exists = (file) => { try { fs.lstatSync(file); return true; } catch { return false; } };

(async () => {
    const repo = path.join(TMP, 'repo');
    fs.mkdirSync(repo);
    gitIn(repo, 'init', '-q', '-b', 'main');
    write(path.join(repo, '.gitignore'), [
        '.env', '.env.*', 'node_modules/', 'secrets/', '*.log', 'cfg/local.json', 'outside-link',
        'inner-link', 'big/', 'linkdir',
    ].join('\n') + '\n');
    write(path.join(repo, 'a.txt'), 'tracked\n');
    write(path.join(repo, 'cfg', 'shared.json'), '{}\n');
    // A tracked directory symlink: in the worktree, `escape/` leads out of it.
    const elsewhere = path.join(TMP, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(repo, 'escape'));
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-q', '-m', 'first');

    // --- no include file ---------------------------------------------------
    const wt0 = path.join(repo, '.claude', 'worktrees', 'zero');
    gitIn(repo, 'worktree', 'add', '-q', '-b', 'w0', wt0);
    write(path.join(repo, '.env'), 'SECRET=1\n');
    let r = await copyIncluded(repo, wt0);
    assert.strictEqual(r.declared, false);
    assert.deepStrictEqual(r.copied, []);
    assert.ok(!exists(path.join(wt0, '.env')));
    ok('no .worktreeinclude copies nothing and says so');

    // --- the include file and the files it names -----------------------------
    write(path.join(repo, '.worktreeinclude'), [
        '# local config',
        '.env',
        '.env.*',
        '!.env.example',
        'a.txt',                 // tracked: never copied
        'notes.txt',             // untracked but not ignored: never copied
        'node_modules/',
        'secrets/*.json',
        '!secrets/skip.json',
        '**/local.json',
        'outside-link',
        'inner-link',
        'big/',
        'linkdir',             // a symlink to a directory is a file to git
        'escape/',
    ].join('\n') + '\n');
    write(path.join(repo, '.env.local'), 'LOCAL=1\n');
    write(path.join(repo, '.env.example'), 'EXAMPLE=1\n');
    write(path.join(repo, 'notes.txt'), 'mine\n');
    write(path.join(repo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    fs.mkdirSync(path.join(repo, 'node_modules', '.bin'), { recursive: true });
    fs.symlinkSync('../pkg/index.js', path.join(repo, 'node_modules', '.bin', 'pkg'));
    fs.symlinkSync('/etc/hostname', path.join(repo, 'node_modules', '.bin', 'evil'));
    write(path.join(repo, 'secrets', 'a.json'), '{"a":1}\n');
    write(path.join(repo, 'secrets', 'skip.json'), '{"skip":1}\n');
    write(path.join(repo, 'secrets', 'b.txt'), 'not json\n');
    write(path.join(repo, 'cfg', 'local.json'), '{"local":true}\n');
    fs.symlinkSync('/etc/hostname', path.join(repo, 'outside-link'));
    fs.symlinkSync('a.txt', path.join(repo, 'inner-link'));
    fs.symlinkSync(elsewhere, path.join(repo, 'linkdir'));

    const sel = await selected(repo);
    assert.strictEqual(sel.declared, true);
    for (const p of ['.env', '.env.local', 'node_modules/', 'secrets/a.json', 'cfg/local.json']) {
        assert.ok(sel.paths.includes(p), `${p} should be selected: ${sel.paths}`);
    }
    for (const p of ['a.txt', 'notes.txt', '.env.example', 'secrets/skip.json', 'secrets/b.txt', 'cfg/shared.json']) {
        assert.ok(!sel.paths.includes(p), `${p} should not be selected`);
    }
    ok('git decides: negation, comments, ** and directory patterns; matched and ignored only');

    const wt = path.join(repo, '.claude', 'worktrees', 'one');
    gitIn(repo, 'worktree', 'add', '-q', '-b', 'w1', wt);
    // Already there in the worktree, with different content.
    write(path.join(wt, '.env.local'), 'MINE=1\n');

    r = await copyIncluded(repo, wt);
    const why = (p) => (r.skipped.find(s => s.path === p) || {}).reason;
    assert.strictEqual(read(path.join(wt, '.env')), 'SECRET=1\n');
    assert.strictEqual(read(path.join(wt, 'secrets', 'a.json')), '{"a":1}\n');
    assert.ok(!exists(path.join(wt, 'secrets', 'skip.json')));
    assert.strictEqual(read(path.join(wt, 'cfg', 'local.json')), '{"local":true}\n');
    assert.strictEqual(read(path.join(wt, 'node_modules', 'pkg', 'index.js')), 'module.exports = 1;\n');
    assert.ok(!exists(path.join(wt, 'notes.txt')));
    assert.strictEqual(read(path.join(wt, 'a.txt')), 'tracked\n');
    assert.ok(!r.copied.includes('a.txt'));
    ok('copies .env, a nested match, a whole ignored directory; leaves tracked and unignored files alone');

    assert.strictEqual(read(path.join(wt, '.env.local')), 'MINE=1\n');
    assert.strictEqual(why('.env.local'), 'exists');
    ok('never overwrites: an existing destination is kept and reported');

    assert.ok(!exists(path.join(wt, 'outside-link')));
    assert.strictEqual(why('outside-link'), 'symlink-outside');
    assert.ok(!exists(path.join(wt, 'linkdir')));
    assert.strictEqual(why('linkdir'), 'symlink-outside');
    assert.ok(!exists(path.join(wt, 'node_modules', '.bin', 'evil')));
    assert.strictEqual(why('node_modules/.bin/evil'), 'symlink-outside');
    ok('a symlink out of the repository is refused, at the top and inside a copied directory');

    assert.ok(fs.lstatSync(path.join(wt, 'inner-link')).isSymbolicLink());
    assert.strictEqual(fs.readlinkSync(path.join(wt, 'inner-link')), 'a.txt');
    assert.ok(fs.lstatSync(path.join(wt, 'node_modules', '.bin', 'pkg')).isSymbolicLink());
    assert.strictEqual(fs.readlinkSync(path.join(wt, 'node_modules', '.bin', 'pkg')), '../pkg/index.js');
    ok('a symlink inside the repository is copied as a link, not followed');

    // --- a destination that a tracked symlink would redirect -----------------
    write(path.join(repo, '.worktreeinclude'), 'escape/x.env\n');
    fs.appendFileSync(path.join(repo, '.gitignore'), 'x.env\n');
    // The source has no `escape/x.env` (escape is a link there too), so make a
    // second repository where `escape` is a real ignored directory and the
    // worktree's is the tracked link.
    const repo2 = path.join(TMP, 'repo2');
    fs.mkdirSync(repo2);
    gitIn(repo2, 'init', '-q', '-b', 'main');
    write(path.join(repo2, '.gitignore'), 'x.env\n');
    fs.symlinkSync(elsewhere, path.join(repo2, 'escape'));
    gitIn(repo2, 'add', '.');
    gitIn(repo2, 'commit', '-q', '-m', 'link');
    const wt2 = path.join(repo2, '.claude', 'worktrees', 'two');
    gitIn(repo2, 'worktree', 'add', '-q', '-b', 'w2', wt2);
    // In the main checkout the link is replaced by a real directory holding the
    // ignored file, so the include matches; the worktree still has the link.
    fs.unlinkSync(path.join(repo2, 'escape'));
    write(path.join(repo2, 'escape', 'x.env'), 'X=1\n');
    write(path.join(repo2, '.worktreeinclude'), 'escape/x.env\n');
    r = await copyIncluded(repo2, wt2);
    assert.ok(!exists(path.join(elsewhere, 'x.env')), 'nothing may be written through the link');
    assert.strictEqual((r.skipped.find(s => s.path === 'escape/x.env') || {}).reason, 'dest-escapes');
    ok('a copy that would land through a tracked symlink is refused (dest-escapes)');

    // --- the cap ---------------------------------------------------------------
    write(path.join(repo, '.worktreeinclude'), 'big/\n.env\n');
    for (let i = 0; i < 30; i++) write(path.join(repo, 'big', `f${i}.txt`), 'x\n');
    const wt3 = path.join(repo, '.claude', 'worktrees', 'three');
    gitIn(repo, 'worktree', 'add', '-q', '-b', 'w3', wt3);
    r = await copyIncluded(repo, wt3, { maxFiles: 10 });
    assert.ok(!exists(path.join(wt3, 'big')), 'an entry over the cap is not half-copied');
    assert.strictEqual((r.skipped.find(s => s.path === 'big/') || {}).reason, 'too-large');
    assert.strictEqual(read(path.join(wt3, '.env')), 'SECRET=1\n');
    ok('an entry over the cap is skipped whole; the rest still copies');

    console.log(`worktree-include: ${pass} passed`);
})().catch((err) => { console.error(err); process.exit(1); });
