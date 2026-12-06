'use strict';

// A new project from an agent (bridge/projects.js): the path rules, seed files,
// the plan's refusals, and what `create` makes.
//
// Runs against temp directories and a stub `gh` first on PATH, which logs every
// argv and answers `api user`, `api user/orgs`, `api repos/…` (404 unless the
// name is `taken`) and `repo create` (by adding the `origin` remote gh would
// add; nothing is pushed anywhere). Nothing reaches GitHub. TGXCODE_ROOTS is set
// before the require because the allowed roots are read when config.js loads.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-projects-')));
process.on('exit', () => {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* going away anyway */ }
});
const ROOT = path.join(TMP, 'home');
const OUTSIDE = path.join(TMP, 'outside');
fs.mkdirSync(ROOT);
fs.mkdirSync(OUTSIDE);
process.env.TGXCODE_ROOTS = ROOT;

const BIN = path.join(TMP, 'bin');
const LOG = path.join(TMP, 'gh.log');
fs.mkdirSync(BIN);
fs.writeFileSync(path.join(BIN, 'gh'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(LOG)}
case "$1 $2" in
  "api user") echo '{"login":"me","name":"Me Person"}' ;;
  "api user/orgs") echo '[{"login":"acme"}]' ;;
  "api repos/"*)
    case "$2" in
      */taken) echo 'me/taken' ;;
      *) echo 'HTTP 404: Not Found' >&2; exit 1 ;;
    esac ;;
  "repo create")
    full="$3"; src=""; remote="origin"
    shift 3
    while [ $# -gt 0 ]; do
      case "$1" in --source) src="$2"; shift ;; --remote) remote="$2"; shift ;; esac
      shift
    done
    git -C "$src" remote add "$remote" "https://github.com/$full.git"
    echo "https://github.com/$full" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`, { mode: 0o755 });
process.env.PATH = `${BIN}${path.delimiter}${process.env.PATH}`;
Object.assign(process.env, {
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
    GIT_CONFIG_NOSYSTEM: '1',
});

const projects = require('../bridge/projects.js');
const { Refusal } = require('../bridge/github.js');

const logLines = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n') : []);
const resetLog = () => { try { fs.unlinkSync(LOG); } catch { /* first time */ } };
const at = (...p) => path.join(ROOT, ...p);
const refused = async (fn, status, re) => {
    try { await fn(); } catch (err) {
        assert.ok(err instanceof Refusal, `expected a Refusal, got ${err && err.stack}`);
        assert.strictEqual(err.status, status, err.message);
        if (re) assert.match(err.message, re);
        return;
    }
    assert.fail('expected a Refusal');
};
const gitOut = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
const base = (extra = {}) => ({ prompt: '/teach photosynthesis', ...extra });

(async () => {
    // --- the path -----------------------------------------------------------
    {
        const c = await projects.checkTarget(at('Teach', 'deep', 'topic'));
        assert.strictEqual(c.problem, null, c.problem);
        assert.deepStrictEqual(c.creates, [at('Teach'), at('Teach', 'deep'), at('Teach', 'deep', 'topic')]);
        assert.strictEqual(c.existing, 'none');
        ok('a new path three levels deep is fine, and lists the folders it would make');
    }
    {
        const home = cfgHome();
        const c = await projects.checkTarget('~/Teach/x');
        // `~` is the process HOME, which is not this test's root.
        if (home.startsWith(ROOT + path.sep)) assert.strictEqual(c.problem, null);
        else assert.strictEqual(c.status, 403);
        ok('~ is expanded before the roots are checked');
    }
    {
        fs.mkdirSync(at('full'));
        fs.writeFileSync(at('full', 'a.txt'), 'x');
        let c = await projects.checkTarget(at('full'));
        assert.strictEqual(c.status, 409);
        assert.match(c.problem, /not empty/);
        fs.mkdirSync(at('empty'));
        c = await projects.checkTarget(at('empty'));
        assert.strictEqual(c.problem, null);
        assert.strictEqual(c.existing, 'empty');
        fs.writeFileSync(at('afile'), 'x');
        c = await projects.checkTarget(at('afile'));
        assert.strictEqual(c.status, 409);
        assert.match(c.problem, /not a folder/);
        c = await projects.checkTarget(at('afile', 'below'));
        assert.strictEqual(c.status, 409);
        ok('exists and not empty, exists and empty, a file, and a file on the way');
    }
    {
        let c = await projects.checkTarget(path.join(OUTSIDE, 'p'));
        assert.strictEqual(c.status, 403);
        c = await projects.checkTarget(`${ROOT}/x/../../outside/p`);
        assert.strictEqual(c.status, 400);
        assert.match(c.problem, /\.\./);
        c = await projects.checkTarget(`${ROOT}/./p`);
        assert.strictEqual(c.status, 400);
        c = await projects.checkTarget('relative/p');
        assert.strictEqual(c.status, 400);
        c = await projects.checkTarget(ROOT);
        assert.strictEqual(c.status, 409);
        c = await projects.checkTarget(at('-rf'));
        assert.strictEqual(c.status, 400);
        c = await projects.checkTarget(at('.hidden', 'p'));
        assert.strictEqual(c.status, 400);
        c = await projects.checkTarget('');
        assert.strictEqual(c.status, 400);
        ok('outside the roots, .. and . segments, relative, a root itself, bad names, empty');
    }
    {
        fs.symlinkSync(OUTSIDE, at('escape'));
        let c = await projects.checkTarget(at('escape', 'p'));
        assert.strictEqual(c.status, 403);
        assert.match(c.problem, /outside the allowed roots/);
        fs.mkdirSync(at('inside'));
        fs.symlinkSync(at('inside'), at('alias'));
        c = await projects.checkTarget(at('alias', 'p'));
        assert.strictEqual(c.problem, null, c.problem);
        fs.symlinkSync(at('empty'), at('linkdir'));
        c = await projects.checkTarget(at('linkdir'));
        assert.strictEqual(c.status, 409);
        assert.match(c.problem, /link/);
        ok('a symlinked parent leading out is refused; one staying inside is fine; the target cannot be a link');
    }
    {
        const repo = at('repo');
        fs.mkdirSync(repo);
        execFileSync('git', ['init', '-q', repo]);
        let c = await projects.checkTarget(path.join(repo, 'sub', 'p'));
        assert.strictEqual(c.status, 409);
        assert.match(c.problem, /inside the repository/);
        c = await projects.checkTarget(path.join(repo, 'sub', 'p'), { allowNested: true });
        assert.strictEqual(c.problem, null);
        assert.strictEqual(fs.realpathSync(c.nested), fs.realpathSync(repo));
        ok('inside another repository is refused unless allowNested, and nested names it either way');
    }

    // --- seed files ---------------------------------------------------------
    {
        const good = projects.checkFiles([{ path: 'README.md', content: '# hi\n' }, { path: 'docs/a.md', content: '' }]);
        assert.strictEqual(good.problem, null);
        assert.strictEqual(good.files.length, 2);
        const bad = (files, re) => {
            const r = projects.checkFiles(files);
            assert.ok(r.problem, `expected a problem for ${JSON.stringify(files).slice(0, 80)}`);
            if (re) assert.match(r.problem, re);
        };
        bad([{ path: '../x', content: '' }], /\.\./);
        bad([{ path: '/etc/x', content: '' }], /relative/);
        bad([{ path: '.git/config', content: '' }], /\.git/);
        bad([{ path: 'a\\b', content: '' }]);
        bad([{ path: 'a//b', content: '' }]);
        bad([{ path: 'a', content: 1 }], /string/);
        bad([{ path: 'a', content: '' }, { path: 'A', content: '' }], /twice/);
        bad([{ path: 'a', content: '' }, { path: 'a/b', content: '' }], /file and a folder/);
        bad([{ path: 'big', content: 'x'.repeat(projects.MAX_FILE_BYTES + 1) }], /KiB/);
        bad(Array.from({ length: projects.MAX_FILES + 1 }, (_, i) => ({ path: `f${i}`, content: '' })), /at most/);
        bad(Array.from({ length: 5 }, (_, i) => ({ path: `f${i}`, content: 'x'.repeat(projects.MAX_FILE_BYTES) })), /total/);
        ok('seed files: relative, no .git, no dupes, no file-and-folder, each and all capped');
    }

    // --- the plan -----------------------------------------------------------
    {
        const p = await projects.plan({ path: at('plan1'), ...base(), files: [{ path: 'README.md', content: 'x' }] },
            { creatorMode: 'acceptEdits' });
        assert.strictEqual(p.git, true);
        assert.strictEqual(p.branch, 'main');
        assert.strictEqual(p.github, null);
        assert.strictEqual(p.session.permissionMode, 'acceptEdits');
        assert.strictEqual(p.session.prompt, '/teach photosynthesis');
        assert.strictEqual(p.session.runtime, 'claude');
        ok('defaults: git on main, no GitHub, the creator\'s own mode, the prompt as given');
    }
    {
        await refused(() => projects.plan({ path: at('m1'), ...base(), permission_mode: 'bypassPermissions' },
            { creatorMode: 'bypassPermissions' }), 400, /bypassPermissions/);
        await refused(() => projects.plan({ path: at('m1'), ...base(), permission_mode: 'dontAsk' },
            { creatorMode: 'acceptEdits' }), 400, /more permissive/);
        const p = await projects.plan({ path: at('m1'), ...base(), permission_mode: 'plan' }, { creatorMode: 'auto' });
        assert.strictEqual(p.session.permissionMode, 'plan');
        const q = await projects.plan({ path: at('m1'), ...base() }, { creatorMode: 'bypassPermissions' });
        assert.strictEqual(q.session.permissionMode, 'auto');
        ok('the mode cap: never bypass, never above the creator, lower is fine');
    }
    {
        await refused(() => projects.plan({ path: at('p2') }, {}), 400, /prompt/);
        await refused(() => projects.plan({ path: at('p2'), ...base(), runtime: 'emacs' }, {}), 400, /runtime/);
        await refused(() => projects.plan({ path: at('p2'), ...base(), branch: '-x' }, {}), 400, /branch/);
        await refused(() => projects.plan({ path: at('p2'), ...base(), git: false, github: { visibility: 'private' } }, {}),
            400, /needs git/);
        await refused(() => projects.plan({ path: at('p2'), ...base(), github: { visibility: 'internal' } }, {}),
            400, /visibility/);
        await refused(() => projects.plan({ path: at('p2'), ...base(), github: { name: 'taken' } }, {}), 409, /already exists/);
        await refused(() => projects.plan({ path: at('p2'), ...base(), github: { owner: 'stranger' } }, {}), 400, /not the logged-in/);
        await refused(() => projects.plan({ path: at('repo', 'n'), ...base(), allow_nested: true, github: {} }, {}),
            409, /inside the repository/);
        await refused(() => projects.plan({ path: path.join(OUTSIDE, 'n'), ...base() }, {}), 403);
        ok('refusals: no prompt, unknown runtime, bad branch, github without git, internal, taken, a stranger, nested repo, outside');
    }
    {
        resetLog();
        const p = await projects.plan({ path: at('Code', 'My Thing'), ...base(), github: {} }, {});
        assert.deepStrictEqual(p.github, { owner: 'me', name: 'My-Thing', fullName: 'me/My-Thing',
            visibility: 'private', description: '' });
        ok('github: {} is private, owned by the gh login, named after the folder');
    }

    // --- making it ----------------------------------------------------------
    {
        const started = [];
        const startSession = async (s) => { started.push(s); return { ok: true, sessionId: 'new-1' }; };
        const p = await projects.plan({ path: at('Teach', 'photosynthesis'), ...base(), title: 'Teach: photosynthesis',
            files: [{ path: 'README.md', content: '# Photosynthesis\n' }, { path: 'notes/plan.md', content: 'a plan\n' }] },
        { creatorMode: 'auto' });
        const r = await projects.create(p, { startSession });
        assert.strictEqual(r.ok, true, JSON.stringify(r.steps));
        const dir = at('Teach', 'photosynthesis');
        assert.strictEqual(fs.readFileSync(path.join(dir, 'notes', 'plan.md'), 'utf8'), 'a plan\n');
        assert.strictEqual(gitOut(dir, 'branch', '--show-current'), 'main');
        assert.strictEqual(gitOut(dir, 'log', '--format=%s'), 'Initial commit');
        assert.deepStrictEqual(gitOut(dir, 'ls-files').split('\n').sort(), ['README.md', 'notes/plan.md']);
        assert.strictEqual(gitOut(dir, 'remote'), '');
        assert.deepStrictEqual(started, [{ cwd: dir, prompt: '/teach photosynthesis', runtime: 'claude', model: null,
            permissionMode: 'auto', title: 'Teach: photosynthesis' }]);
        assert.strictEqual(r.sessionId, 'new-1');
        assert.deepStrictEqual(r.steps.map(s => s.step), ['create folder', 'write files', 'git init', 'commit', 'start session']);
        ok('git only: mkdir -p, seed files, git init on main, one initial commit, no remote, a session in it');
    }
    {
        const p = await projects.plan({ path: at('bare'), ...base() }, {});
        const r = await projects.create(p, {});
        assert.strictEqual(r.ok, true);
        assert.match(r.steps.find(s => s.step === 'commit').detail, /no seed files/);
        assert.ok(fs.existsSync(at('bare', '.git')));
        const q = await projects.plan({ path: at('nogit'), ...base(), git: false }, {});
        await projects.create(q, {});
        assert.ok(fs.existsSync(at('nogit')) && !fs.existsSync(at('nogit', '.git')));
        ok('no seed files means no commit; git: false means no repository');
    }
    {
        resetLog();
        const p = await projects.plan({ path: at('gh', 'private-one'), ...base(),
            files: [{ path: 'README.md', content: 'x\n' }], github: { description: 'a  test' } }, {});
        const r = await projects.create(p, {});
        assert.strictEqual(r.ok, true, JSON.stringify(r.steps));
        const create = logLines().find(l => l.startsWith('repo create'));
        assert.ok(create, logLines().join('\n'));
        assert.match(create, /^repo create me\/private-one --private --source \S+ --remote origin --push --description a test$/);
        assert.strictEqual(gitOut(at('gh', 'private-one'), 'remote', 'get-url', 'origin'), 'https://github.com/me/private-one.git');
        assert.deepStrictEqual(r.repo, { fullName: 'me/private-one', url: 'https://github.com/me/private-one', visibility: 'private' });
        ok('GitHub: private by default, origin set, pushed because there is a commit');
    }
    {
        resetLog();
        const p = await projects.plan({ path: at('gh', 'public-one'), ...base(), github: { visibility: 'public' } }, {});
        const r = await projects.create(p, {});
        assert.strictEqual(r.ok, true, JSON.stringify(r.steps));
        const create = logLines().find(l => l.startsWith('repo create'));
        assert.match(create, /--public/);
        assert.doesNotMatch(create, /--push/);
        ok('GitHub public when asked, and no push with nothing committed');
    }
    {
        const p = await projects.plan({ path: at('race'), ...base() }, {});
        fs.mkdirSync(at('race'));
        fs.writeFileSync(at('race', 'x'), 'appeared');
        let started = 0;
        const r = await projects.create(p, { startSession: async () => { started++; return { ok: true, sessionId: 'x' }; } });
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.steps[0].step, 'check folder');
        assert.strictEqual(started, 0);
        assert.strictEqual(fs.readFileSync(at('race', 'x'), 'utf8'), 'appeared');
        ok('the path is checked again before mkdir: a folder that filled up meanwhile stops it, untouched');
    }

    // --- auto-approval ------------------------------------------------------
    {
        const p = await projects.plan({ path: at('Projects', 'a'), ...base() }, {});
        assert.strictEqual(projects.autoApproved(p, []), false);
        assert.strictEqual(projects.autoApproved(p, [at('Projects')]), true);
        assert.strictEqual(projects.autoApproved(p, [at('Proj')]), false);
        assert.strictEqual(projects.autoApproved({ ...p, path: at('Projects') }, [at('Projects')]), false);
        assert.strictEqual(projects.autoApproved({ ...p, github: { visibility: 'private' } }, [at('Projects')]), false);
        assert.strictEqual(projects.autoApproved({ ...p, nested: '/x' }, [at('Projects')]), false);
        ok('auto-approval: only strictly under a listed folder, never with GitHub, never nested');
    }

    // --- the asks -----------------------------------------------------------
    {
        const asks = new projects.ProjectAsks();
        const events = [];
        asks.on('ask', (a) => events.push(['ask', a]));
        asks.on('resolved', (a) => events.push(['resolved', a]));
        const p = await projects.plan({ path: at('asked'), ...base(), files: [{ path: 'README.md', content: 'hello' }],
            github: { visibility: 'public' } }, {});
        let replied = null;
        const a = asks.open({ sessionId: 's1', createdBy: { sessionId: 's1', title: 'Orchestrator' }, plan: p },
            (r) => { replied = r; });
        const pub = events[0][1];
        assert.strictEqual(pub.kind, 'project');
        assert.strictEqual(pub.remoteApprove, false);
        assert.strictEqual(pub.files[0].content, 'hello');
        assert.strictEqual(asks.forSession('s1').files[0].content, undefined);
        assert.strictEqual(asks.approve(a.id), a);
        assert.strictEqual(asks.approve(a.id), null);
        assert.strictEqual(asks.deny(a.id), false);
        asks.finish(a.id, { ok: true, sessionId: 'n1', steps: [] });
        assert.strictEqual(replied.approved, true);
        assert.strictEqual(events[1][1].outcome, 'created');
        assert.strictEqual(events[1][1].newSessionId, 'n1');

        const b = asks.open({ sessionId: 's1', plan: p }, (r) => { replied = r; });
        assert.strictEqual(asks.deny(b.id), true);
        assert.deepStrictEqual(replied, { denied: true, reason: 'denied' });
        assert.ok(!fs.existsSync(at('asked')));

        const c = asks.open({ sessionId: 's1', plan: p, holdUntil: Date.now() + 20 }, (r) => { replied = r; });
        await new Promise(res => setTimeout(res, 60));
        assert.strictEqual(asks.get(c.id), null);
        assert.match(replied.reason, /in time/);
        ok('asks: public form, approve once, finish replies, deny makes nothing, a hold runs out');
    }

    // --- a viewer arriving during a hold --------------------------------------
    {
        let watching = false;
        const asks = new projects.ProjectAsks({ hasViewer: (sid) => watching && sid === 's2' });
        const events = [];
        for (const name of ['ask', 'changed', 'resolved']) asks.on(name, (a) => events.push([name, a]));
        const p = await projects.plan({ path: at('held'), ...base() }, {});
        let replied = null;
        const a = asks.open({ sessionId: 's2', plan: p, holdUntil: Date.now() + 20 }, (r) => { replied = r; });
        assert.ok(asks.publicAsk(a).holdUntil);
        setTimeout(() => { watching = true; }, 5);
        await new Promise(res => setTimeout(res, 60));
        assert.ok(asks.get(a.id), 'the ask is still pending after its deadline');
        assert.strictEqual(replied, null);
        assert.strictEqual(asks.publicAsk(a).holdUntil, null);
        assert.strictEqual(asks.forSession('s2').holdUntil, null);
        assert.deepStrictEqual(events.map(e => e[0]), ['ask', 'changed']);
        assert.strictEqual(events[1][1].holdUntil, null);
        assert.strictEqual(asks.deny(a.id), true);
        assert.match(replied.reason, /^denied$/);
        ok('asks: a viewer arriving mid-hold takes the deadline off, and the card waits until answered');
    }

    console.log(`\n${pass} passed`);
    process.exit(0);
})().catch((err) => {
    console.error(err);
    process.exit(1);
});

function cfgHome() {
    return require('../bridge/config.js').HOME;
}
