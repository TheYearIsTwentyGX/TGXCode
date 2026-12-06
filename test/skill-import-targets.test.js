'use strict';

// Importing one skill into several places at once — bridge/skill-import.js
// `install` with `targets`: Claude and Codex, user and any number of projects,
// in one request. The digest and the red-skill gate are checked once for the
// request, every destination is checked for a clash before any is written, and
// a write that fails later is reported on its own row and not rolled back.
//
// The network is replaced (setFetcher). HOME, CODEX_HOME and the cache are
// redirected to a temp directory first, and CLAUDE_CONFIG_DIR is cleared, so no
// real skills root is ever touched.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-targets-test-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.TGXCODE_ROOTS = home;
process.env.CODEX_HOME = path.join(home, 'codex-home');
process.env.XDG_CACHE_HOME = path.join(home, 'cache');
process.env.XDG_DATA_HOME = path.join(home, 'data');
delete process.env.CLAUDE_CONFIG_DIR;

const cfg = require('../bridge/config.js');
const skills = require('../bridge/skills.js');
skills.setPluginSource(() => []);
const imp = require('../bridge/skill-import.js');

const h = skills.homes();
assert.ok(h.claude.startsWith(home) && h.codex.startsWith(home) && cfg.CACHE_DIR.startsWith(home),
    'refusing to run outside the temp home');

let passed = 0;
const ok = (name) => { passed += 1; console.log(`  ok  ${name}`); };
const claudeUser = path.join(h.claude, 'skills');
const codexUser = path.join(h.codex, 'skills');

const repo = path.join(home, 'upstream');
const put = (rel, text, mode) => {
    const p = path.join(repo, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
    if (mode) fs.chmodSync(p, mode);
};
put('skills/pdf/SKILL.md', '---\nname: pdf\ndescription: Read PDFs\n---\nUse it.\n');
put('skills/pdf/run.sh', 'echo hi\n', 0o755);
put('skills/notes/SKILL.md', '---\nname: notes\ndescription: Take notes\n---\n');
put('skills/hooked/SKILL.md', '---\nname: hooked\nhooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: ./stop.sh\n---\n');
imp.setFetcher({ clone: async ({ dir }) => { fs.cpSync(repo, dir, { recursive: true }); } });

const projects = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'].map((n) => {
    const p = path.join(home, 'work', n);
    fs.mkdirSync(p, { recursive: true });
    return p;
});
const claudeProj = (p) => path.join(p, '.claude', 'skills');
const codexProj = (p) => path.join(p, '.agents', 'skills');
const has = (dir, name) => fs.existsSync(path.join(dir, name, 'SKILL.md'));
const throwsCode = (fn, code, name) => {
    let err;
    try { fn(); } catch (e) { err = e; }
    assert.ok(err, `${name}: expected a refusal`);
    assert.strictEqual(err.code, code, `${name}: ${err.message}`);
    return err;
};
const reset = () => {
    for (const d of [claudeUser, codexUser, ...projects.map(claudeProj), ...projects.map(codexProj)]) fs.rmSync(d, { recursive: true, force: true });
};

(async () => {
    // ── several targets, both runtimes ─────────────────────────────────
    {
        const s = await imp.stage({ source: 'acme/skills' });
        const done = imp.install({ id: s.id, digest: s.digest, skills: ['pdf', 'notes'],
            targets: [{ runtime: 'claude', scope: 'user' }, { runtime: 'codex', scope: 'user' }] });
        assert.strictEqual(done.results.length, 4);
        assert.ok(done.results.every(r => r.status === 'installed'), JSON.stringify(done.results));
        for (const d of [claudeUser, codexUser]) for (const n of ['pdf', 'notes']) assert.ok(has(d, n), `${d}/${n}`);
        assert.ok(fs.statSync(path.join(codexUser, 'pdf', 'run.sh')).mode & 0o100, 'modes kept in every copy');
        assert.strictEqual(done.failed, 0);
        assert.strictEqual(done.installed.length, 4);
        assert.ok(!('root' in done), 'root is only for a single target');
        assert.ok(!imp._stages.has(s.id), 'staging gone after a clean install');
        ok('one request installs into Claude and Codex at once, one row per destination and skill');
        reset();
    }

    // ── mixed runtimes and many projects ───────────────────────────────
    {
        const s = await imp.stage({ source: 'acme/skills' });
        const targets = [
            { runtime: 'claude', scope: 'user' },
            ...projects.slice(0, 3).map(p => ({ runtime: 'codex', scope: 'project', project: p })),
            ...projects.slice(3).map(p => ({ runtime: 'claude', scope: 'project', project: p })),
        ];
        const done = imp.install({ id: s.id, digest: s.digest, skills: ['pdf'], targets });
        assert.strictEqual(done.results.length, 6);
        assert.ok(has(claudeUser, 'pdf'));
        for (const p of projects.slice(0, 3)) { assert.ok(has(codexProj(p), 'pdf'), p); assert.ok(!has(claudeProj(p), 'pdf')); }
        for (const p of projects.slice(3)) { assert.ok(has(claudeProj(p), 'pdf'), p); assert.ok(!has(codexProj(p), 'pdf')); }
        assert.ok(!has(codexUser, 'pdf'), 'nothing where nothing was asked');
        const row = done.results.find(r => r.target.runtime === 'codex');
        assert.strictEqual(row.target.project, projects[0]);
        assert.strictEqual(row.target.scope, 'project');
        ok('global Claude plus Codex in three projects and Claude in two more, each only where asked');
        reset();
    }

    // ── conflict pre-check: all or nothing ─────────────────────────────
    {
        fs.mkdirSync(path.join(codexProj(projects[1]), 'pdf'), { recursive: true });
        fs.writeFileSync(path.join(codexProj(projects[1]), 'pdf', 'SKILL.md'), 'old\n');
        const s = await imp.stage({ source: 'acme/skills' });
        const targets = [
            { runtime: 'claude', scope: 'user' },
            { runtime: 'codex', scope: 'project', project: projects[0] },
            { runtime: 'codex', scope: 'project', project: projects[1] },
        ];
        const err = throwsCode(() => imp.install({ id: s.id, digest: s.digest, skills: ['pdf', 'notes'], targets }), 'exists', 'clash');
        assert.deepStrictEqual(err.detail.conflicts.map(c => [c.skill, c.dir, c.status]),
            [['pdf', path.join(codexProj(projects[1]), 'pdf'), 'exists']]);
        assert.ok(!has(claudeUser, 'pdf') && !has(codexProj(projects[0]), 'pdf') && !has(claudeUser, 'notes'),
            'no destination written when any clashes');
        assert.ok(imp._stages.has(s.id), 'staging kept after a clash');
        ok('a clash in one destination refuses the request with every conflict listed, and nothing is written');

        // Replace that one destination only.
        targets[2].overwrite = true;
        const done = imp.install({ id: s.id, digest: s.digest, skills: ['pdf', 'notes'], targets });
        const by = (p, n) => done.results.find(r => r.dir === path.join(p, n));
        assert.strictEqual(by(codexProj(projects[1]), 'pdf').status, 'replaced');
        assert.ok(fs.readFileSync(path.join(by(codexProj(projects[1]), 'pdf').trashed, 'SKILL.md'), 'utf8') === 'old\n', 'old copy in the trash');
        assert.strictEqual(by(codexProj(projects[1]), 'notes').status, 'installed');
        assert.strictEqual(by(claudeUser, 'pdf').status, 'installed');
        assert.ok(/Read PDFs/.test(fs.readFileSync(path.join(codexProj(projects[1]), 'pdf', 'SKILL.md'), 'utf8')));
        ok('overwrite on one target replaces there (old copy to the trash), and the rest install');

        // The request-wide overwrite still applies to every destination, a per-target false wins.
        const s2 = await imp.stage({ source: 'acme/skills' });
        const err2 = throwsCode(() => imp.install({ id: s2.id, digest: s2.digest, skills: ['pdf'], overwrite: true,
            targets: [{ runtime: 'claude', scope: 'user' }, { runtime: 'codex', scope: 'project', project: projects[1], overwrite: false }] }), 'exists', 'per-target false');
        assert.strictEqual(err2.detail.conflicts.length, 1);
        const d2 = imp.install({ id: s2.id, digest: s2.digest, skills: ['pdf'], overwrite: true,
            targets: [{ runtime: 'claude', scope: 'user' }, { runtime: 'codex', scope: 'project', project: projects[1] }] });
        assert.ok(d2.results.every(r => r.status === 'replaced'));
        ok('the request-wide overwrite is the default for each target, and a target can say otherwise');
        reset();
    }

    // ── a symlink in the way is refused before anything, even with overwrite
    {
        fs.mkdirSync(codexUser, { recursive: true });
        fs.symlinkSync(home, path.join(codexUser, 'pdf'));
        const s = await imp.stage({ source: 'acme/skills' });
        const err = throwsCode(() => imp.install({ id: s.id, digest: s.digest, skills: ['pdf'], overwrite: true,
            targets: [{ runtime: 'claude', scope: 'user' }, { runtime: 'codex', scope: 'user' }] }), 'symlink', 'symlink');
        assert.strictEqual(err.detail.conflicts[0].status, 'symlink');
        assert.ok(!has(claudeUser, 'pdf'), 'nothing written');
        imp.discard(s.id);
        ok('a symlink at a destination refuses the whole request, overwrite or not');
        reset();
    }

    // ── targets checked before anything; duplicates; the cap ───────────
    {
        const s = await imp.stage({ source: 'acme/skills' });
        throwsCode(() => imp.install({ id: s.id, digest: s.digest, skills: ['pdf'],
            targets: [{ runtime: 'claude', scope: 'user' }, { runtime: 'claude', scope: 'project', project: '/etc' }] }), 'invalid', 'bad project');
        throwsCode(() => imp.install({ id: s.id, digest: s.digest, skills: ['pdf'],
            targets: [{ runtime: 'claude', scope: 'user' }, { runtime: 'gemini', scope: 'user' }] }), 'invalid', 'bad runtime');
        throwsCode(() => imp.install({ id: s.id, digest: s.digest, skills: ['pdf'], targets: [] }), 'invalid', 'no targets');
        const many = Array.from({ length: imp.MAX_TARGETS + 1 }, () => ({ runtime: 'claude', scope: 'user' }));
        throwsCode(() => imp.install({ id: s.id, digest: s.digest, skills: ['pdf'], targets: many }), 'invalid', 'too many');
        assert.ok(!has(claudeUser, 'pdf'), 'a refused target writes nothing anywhere');
        const done = imp.install({ id: s.id, digest: s.digest, skills: ['pdf'], targets: [
            { runtime: 'claude', scope: 'user' }, { runtime: 'claude', scope: 'user' },
            { runtime: 'codex', scope: 'project', project: projects[0] }, { runtime: 'codex', scope: 'project', project: `${projects[0]}/` },
        ] });
        assert.strictEqual(done.results.length, 2, 'the same directory named twice is one destination');
        ok('a bad target refuses before any write; duplicates collapse; more than the cap is refused');
        reset();
    }

    // ── the old single `target` ────────────────────────────────────────
    {
        const s = await imp.stage({ source: 'acme/skills' });
        const done = imp.install({ id: s.id, digest: s.digest, skills: ['pdf'], target: { runtime: 'claude', scope: 'project' }, project: projects[2] });
        assert.ok(has(claudeProj(projects[2]), 'pdf'));
        assert.deepStrictEqual(done.root, { runtime: 'claude', scope: 'project', dir: claudeProj(projects[2]), label: '.claude/skills' });
        assert.deepStrictEqual(done.installed.map(i => i.name), ['pdf']);
        const s2 = await imp.stage({ source: 'acme/skills' });
        throwsCode(() => imp.install({ id: s2.id, digest: s2.digest, skills: ['pdf'], target: { runtime: 'claude', scope: 'project' }, project: projects[2] }), 'exists', 'old clash');
        const over = imp.install({ id: s2.id, digest: s2.digest, skills: ['pdf'], target: { runtime: 'claude', scope: 'project' }, project: projects[2], overwrite: true });
        assert.ok(over.installed[0].trashed);
        ok('the old single target and top-level project still install, refuse a clash, replace, and answer with root');
        reset();
    }

    // ── the red-skill gate covers every destination at once ────────────
    {
        const s = await imp.stage({ source: 'acme/skills' });
        const targets = [{ runtime: 'claude', scope: 'user' }, { runtime: 'codex', scope: 'user' },
            ...projects.map(p => ({ runtime: 'claude', scope: 'project', project: p }))];
        const err = throwsCode(() => imp.install({ id: s.id, digest: s.digest, skills: ['hooked', 'notes'], targets }), 'unconfirmed', 'red');
        assert.strictEqual(err.detail.destinations.length, 7);
        assert.deepStrictEqual(err.detail.destinations.map(d => d.dir),
            [claudeUser, codexUser, ...projects.map(claudeProj)]);
        assert.ok(!has(claudeUser, 'notes') && !has(claudeProj(projects[4]), 'hooked'), 'nothing written');
        throwsCode(() => imp.install({ id: s.id, digest: s.digest, skills: ['hooked'], targets, confirmedRisk: 'yes' }), 'unconfirmed', 'truthy');
        const done = imp.install({ id: s.id, digest: s.digest, skills: ['hooked', 'notes'], targets, confirmedRisk: true });
        assert.strictEqual(done.results.length, 14);
        assert.ok(done.results.every(r => r.status === 'installed'));
        ok('a red skill bound for seven places is refused once, listing all seven, and one confirmation installs all');
        reset();
    }

    // ── a write that fails partway is reported, not rolled back ────────
    if (process.getuid && process.getuid() !== 0) {
        const s = await imp.stage({ source: 'acme/skills' });
        const locked = path.join(projects[1], '.claude');
        fs.mkdirSync(path.join(locked, 'skills'), { recursive: true });
        fs.chmodSync(path.join(locked, 'skills'), 0o555);
        const targets = [{ runtime: 'claude', scope: 'project', project: projects[0] },
            { runtime: 'claude', scope: 'project', project: projects[1] },
            { runtime: 'codex', scope: 'user' }];
        const done = imp.install({ id: s.id, digest: s.digest, skills: ['pdf'], targets });
        const byDir = Object.fromEntries(done.results.map(r => [r.target.dir, r]));
        assert.strictEqual(byDir[claudeProj(projects[0])].status, 'installed');
        assert.strictEqual(byDir[codexUser].status, 'installed', 'later destinations still written');
        assert.strictEqual(byDir[claudeProj(projects[1])].status, 'failed');
        assert.ok(byDir[claudeProj(projects[1])].error);
        assert.strictEqual(done.failed, 1);
        assert.strictEqual(done.kept, true);
        assert.ok(has(claudeProj(projects[0]), 'pdf'), 'what was written stays');
        assert.ok(imp._stages.has(s.id), 'staging kept for a retry');
        fs.chmodSync(path.join(locked, 'skills'), 0o755);
        const retry = imp.install({ id: s.id, digest: s.digest, skills: ['pdf'], targets: [targets[1]] });
        assert.strictEqual(retry.results[0].status, 'installed');
        assert.ok(!imp._stages.has(s.id), 'staging gone once the retry succeeds');
        ok('a destination that cannot be written fails on its own row, the rest land, and the same preview retries it');
        reset();
    }

    // ── placeTree: a failed replace leaves the old skill in place ──────
    if (process.getuid && process.getuid() !== 0) {
        const root = skills.targetRoot('claude', 'user');
        fs.mkdirSync(path.join(root.dir, 'pdf'), { recursive: true });
        fs.writeFileSync(path.join(root.dir, 'pdf', 'SKILL.md'), 'keep me\n');
        const src = path.join(home, 'src-unreadable');
        fs.mkdirSync(src, { recursive: true });
        fs.writeFileSync(path.join(src, 'SKILL.md'), 'new\n');
        fs.writeFileSync(path.join(src, 'secret'), 'x');
        fs.chmodSync(path.join(src, 'secret'), 0o000);
        assert.throws(() => skills.placeTree(src, root, 'pdf', { overwrite: true }));
        assert.strictEqual(fs.readFileSync(path.join(root.dir, 'pdf', 'SKILL.md'), 'utf8'), 'keep me\n');
        assert.ok(!fs.readdirSync(root.dir).some(n => n.endsWith('.tmp')), 'no temp directory left behind');
        fs.chmodSync(path.join(src, 'secret'), 0o644);
        ok('a replace whose copy fails leaves the old skill where it was, not in the trash');
        reset();
    }

    // ── the route passes targets through ───────────────────────────────
    {
        const { Readable } = require('stream');
        const routes = require('../bridge/routes/skills.js');
        const call = (method, pathname, body) => new Promise((resolve) => {
            const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
            req.method = method;
            const res = { writeHead(status) { this.status = status; }, end(buf) { resolve({ status: this.status, body: JSON.parse(buf) }); } };
            routes.handle(req, res, new URL(`http://x${pathname}`), pathname.split('?')[0]);
        });
        fs.mkdirSync(path.join(codexUser, 'notes'), { recursive: true });
        const s = await imp.stage({ source: 'acme/skills' });
        const body = { id: s.id, digest: s.digest, skills: ['notes'],
            targets: [{ runtime: 'claude', scope: 'project', project: projects[0] }, { runtime: 'codex', scope: 'user' }] };
        const r1 = await call('POST', '/api/skills/import/install', body);
        assert.strictEqual(r1.status, 409);
        assert.strictEqual(r1.body.code, 'exists');
        assert.strictEqual(r1.body.conflicts[0].dir, path.join(codexUser, 'notes'));
        body.targets[1].overwrite = 'yes';
        assert.strictEqual((await call('POST', '/api/skills/import/install', body)).status, 409, 'a truthy overwrite is not true');
        body.targets[1].overwrite = true;
        const r2 = await call('POST', '/api/skills/import/install', body);
        assert.strictEqual(r2.status, 200, JSON.stringify(r2.body));
        assert.deepStrictEqual(r2.body.results.map(r => r.status), ['installed', 'replaced']);
        ok('the route answers 409 with every conflict, takes a per-target overwrite only as true, and installs');
        reset();
    }

    fs.rmSync(home, { recursive: true, force: true });
    console.log(`skill-import-targets: ${passed} passed`);
})().catch((err) => { console.error(err); process.exit(1); });
