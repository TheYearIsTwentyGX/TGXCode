'use strict';

// The "Set up git" box in Start a session › Browse › New folder — the rules in
// web/new-session/mkdir-git.js. No bridge needed.
//
// What matters: the default (on for a new project, off and locked inside a
// repository, since POST /api/projects/new would refuse it), which of the two
// routes each state calls, and that a plain subfolder inside a repo still goes
// to /api/fs/mkdir.

const assert = require('assert');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

process.removeAllListeners('warning');

(async () => {
    const { IN_REPO_TIP, gitBox, insideRepo, madeMessage, mkdirRequest } =
        await import('../web/new-session/mkdir-git.js');

    // insideRepo reads repo-state's two answers.
    assert.strictEqual(insideRepo({ isGit: true, insideOther: null }), true);
    assert.strictEqual(insideRepo({ isGit: false, insideOther: '/home/a/proj' }), true);
    assert.strictEqual(insideRepo({ isGit: false, insideOther: null }), false);
    assert.strictEqual(insideRepo(null), false);
    ok('a repository root or a folder below one is "inside"; nothing known is not');

    // The default.
    assert.deepStrictEqual(gitBox({ inRepo: false }), { checked: true, disabled: false, title: '' });
    assert.deepStrictEqual(gitBox({ inRepo: null }), { checked: true, disabled: false, title: '' });
    assert.deepStrictEqual(gitBox({ inRepo: true }),
        { checked: false, disabled: true, title: 'inside a git repository already' });
    assert.strictEqual(IN_REPO_TIP, 'inside a git repository already');
    ok('on when not in a repository (and while the answer is out); off, disabled, with a tooltip inside one');

    // A click is respected where it can be, and never unlocks a locked box.
    assert.strictEqual(gitBox({ inRepo: false, touched: true, ticked: false }).checked, false);
    assert.strictEqual(gitBox({ inRepo: null, touched: true, ticked: false }).checked, false);
    assert.strictEqual(gitBox({ inRepo: false, touched: false, ticked: false }).checked, true);
    const locked = gitBox({ inRepo: true, touched: true, ticked: true });
    assert.strictEqual(locked.checked, false);
    assert.strictEqual(locked.disabled, true);
    ok('a click before the answer arrives is kept; inside a repository it cannot be ticked');

    // Which route.
    assert.deepStrictEqual(mkdirRequest({ parent: '/r/work', name: 'app', git: true }),
        { url: '/api/projects/new', body: { path: '/r/work/app', git: true } });
    assert.deepStrictEqual(mkdirRequest({ parent: '/r/work/', name: 'app', git: true }),
        { url: '/api/projects/new', body: { path: '/r/work/app', git: true } });
    assert.deepStrictEqual(mkdirRequest({ parent: '/r/work', name: 'app', git: false }),
        { url: '/api/fs/mkdir', body: { parent: '/r/work', name: 'app' } });
    ok('ticked calls /api/projects/new with the joined path; unticked calls /api/fs/mkdir unchanged');

    // A subfolder inside a repo: the box is locked off, so the request is the plain one.
    const inRepo = gitBox({ inRepo: true });
    const sub = mkdirRequest({ parent: '/r/proj', name: 'docs', git: inRepo.checked && !inRepo.disabled });
    assert.strictEqual(sub.url, '/api/fs/mkdir');
    ok('a folder inside a repository goes to /api/fs/mkdir');

    // A slash would make two levels through the project route.
    assert.ok(mkdirRequest({ parent: '/r', name: 'a/b', git: true }).problem);
    assert.ok(mkdirRequest({ parent: '/r', name: 'a\\b', git: true }).problem);
    assert.strictEqual(mkdirRequest({ parent: '/r', name: 'a/b', git: false }).url, '/api/fs/mkdir');
    ok('a slash in the name is refused before /api/projects/new, which would make both levels');

    // What to say afterwards.
    assert.deepStrictEqual(madeMessage({ created: true }, 'x'), { text: 'Created x.', kind: 'ok' });
    assert.deepStrictEqual(madeMessage({ created: false }, 'x'), { text: 'x was already there.', kind: 'ok' });
    assert.deepStrictEqual(madeMessage({ ok: true, steps: [{ step: 'create folder', ok: true }, { step: 'git init', ok: true }] }, 'x'),
        { text: 'Created x with git.', kind: 'ok' });
    const warn = madeMessage({ ok: false, steps: [{ step: 'create folder', ok: true }, { step: 'git init', ok: false, detail: 'no git' }] }, 'x');
    assert.strictEqual(warn.kind, 'warn');
    assert.ok(warn.text.includes('git init failed: no git'));
    ok('a git init that failed after the folder was made is a warning, not an error');

    console.log(`\n${pass} mkdir-git checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
