'use strict';

// Claude Code's subagents as files — bridge/subagents.js.
//
// HOME, CLAUDE_CONFIG_DIR and the cache are redirected before anything is
// required, for skills.test.js's reason; the assertions re-check before any write.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'subagents-test-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.TGXCODE_ROOTS = home;
process.env.CLAUDE_CONFIG_DIR = path.join(home, 'claude-config');
process.env.XDG_CACHE_HOME = path.join(home, 'cache');
process.env.XDG_DATA_HOME = path.join(home, 'data');

const cfg = require('../bridge/config.js');
const agents = require('../bridge/subagents.js');

assert.ok(cfg.CLAUDE_CONFIG_HOME.startsWith(home), `refusing to run: ${cfg.CLAUDE_CONFIG_HOME} is not inside ${home}`);
assert.ok(agents.homes().claude.startsWith(home), 'refusing to run: the agents root is not inside the temp home');
assert.ok(agents.homes().trash.startsWith(home), 'refusing to run: the trash is not inside the temp home');

let passed = 0;
const ok = (name) => { passed += 1; console.log(`  ok  ${name}`); };
const throwsCode = (fn, code, name) => {
    let err;
    try { fn(); } catch (e) { err = e; }
    assert.ok(err, `${name}: expected a refusal`);
    assert.strictEqual(err.code, code, `${name}: ${err.message}`);
    return err;
};

const project = path.join(home, 'proj');
const userDir = path.join(cfg.CLAUDE_CONFIG_HOME, 'agents');
const projDir = path.join(project, '.claude', 'agents');
const plugDir = path.join(home, 'plugins', 'review-kit');
fs.mkdirSync(userDir, { recursive: true });
fs.mkdirSync(projDir, { recursive: true });
fs.mkdirSync(path.join(plugDir, 'agents'), { recursive: true });
agents.setPluginSource(() => [[plugDir, 'review-kit']]);

const REVIEWER = [
    '---',
    'name: reviewer',
    'description: >',
    '  Reviews diffs',
    '  for bugs.',
    '# keep this comment',
    'color: purple',
    'tools:',
    '  - Read',
    '  - Grep',
    'hooks:',
    '  Stop:',
    '    - command: echo done',
    '---',
    '',
    'You review code. Be terse.',
    '',
].join('\n');
fs.writeFileSync(path.join(userDir, 'reviewer.md'), REVIEWER);
fs.writeFileSync(path.join(projDir, 'tester.md'), '---\nname: tester\ndescription: "Runs: the tests"\ntools: Bash, Read\nmodel: haiku\n---\nTest it.\n');
fs.writeFileSync(path.join(projDir, 'loose.md'), 'No frontmatter at all.\n');
fs.writeFileSync(path.join(plugDir, 'agents', 'auditor.md'), '---\nname: auditor\ndescription: Audits\n---\nAudit.\n');
fs.writeFileSync(path.join(projDir, 'notes.txt'), 'not an agent');

// ── listing ─────────────────────────────────────────────────────────────
{
    const l = agents.list(project);
    const by = (n) => l.agents.find(a => a.fileName === n);
    assert.deepStrictEqual(l.agents.map(a => a.fileName).sort(), ['auditor.md', 'loose.md', 'reviewer.md', 'tester.md']);
    assert.strictEqual(by('reviewer.md').description, 'Reviews diffs for bugs.', 'a folded block');
    assert.deepStrictEqual(by('reviewer.md').tools, ['Read', 'Grep'], 'a YAML list');
    assert.deepStrictEqual(by('tester.md').tools, ['Bash', 'Read'], 'a comma string');
    assert.strictEqual(by('tester.md').description, 'Runs: the tests');
    assert.strictEqual(by('tester.md').model, 'haiku');
    assert.strictEqual(by('tester.md').scope, 'project');
    assert.match(by('loose.md').problem, /no frontmatter/);
    assert.strictEqual(by('auditor.md').editable, false);
    assert.match(by('auditor.md').reason, /plugin update/);
    assert.strictEqual(agents.list('').agents.some(a => a.scope === 'project'), false, 'no project, no project agents');
    ok('user, project and plugin agents are listed, with their fields read');
}

// ── a form save touches only what changed ───────────────────────────────
{
    const file = path.join(userDir, 'reviewer.md');
    const r = agents.readFile({ file, project });
    assert.deepStrictEqual(r.extraKeys, ['color', 'hooks']);
    assert.deepStrictEqual(r.fields, { name: 'reviewer', description: 'Reviews diffs for bugs.', tools: ['Read', 'Grep'], model: null });

    // Nothing changed: the bytes are the bytes.
    let w = agents.writeFile({ file, project, stamp: r.stamp, fields: r.fields, body: r.body });
    assert.strictEqual(w.text, REVIEWER, 'an unchanged form save rewrites nothing');

    w = agents.writeFile({ file, project, stamp: w.stamp, fields: { ...w.fields, model: 'sonnet', tools: ['Read', 'Grep', 'mcp__gh__search'] } });
    const lines = w.text.split('\n');
    assert.ok(lines.includes('model: sonnet'));
    assert.ok(lines.includes('tools: Read, Grep, mcp__gh__search'));
    assert.ok(w.text.includes('description: >\n  Reviews diffs\n  for bugs.'), 'the unchanged description keeps its block');
    assert.ok(w.text.includes('# keep this comment') && w.text.includes('color: purple') && w.text.includes('    - command: echo done'));
    assert.ok(w.text.endsWith('\nYou review code. Be terse.\n'), 'the body is untouched');
    assert.ok(lines.indexOf('model: sonnet') > lines.indexOf('tools: Read, Grep, mcp__gh__search'), 'model after tools');

    w = agents.writeFile({ file, project, stamp: w.stamp, fields: { tools: [], description: 'Line one: two\nthree' }, body: '\nNew body.\n' });
    assert.ok(!/^tools:/m.test(w.text), 'empty tools removes the key — inherit them all');
    assert.ok(w.text.includes('description: "Line one: two\\nthree"'));
    assert.strictEqual(agents.parse(w.text).fields.description, 'Line one: two\nthree', 'and reads back');
    assert.ok(w.text.endsWith('---\n\nNew body.\n'));

    // Raw text, for the Source view.
    w = agents.writeFile({ file, project, stamp: w.stamp, text: '---\nname: reviewer\ndescription: raw\n---\nraw body\n' });
    assert.strictEqual(w.fields.description, 'raw');
    ok('a form save rewrites only the keys that changed and keeps everything else');
}

// ── stamps, refusals ────────────────────────────────────────────────────
{
    const file = path.join(projDir, 'tester.md');
    const r = agents.readFile({ file, project });
    throwsCode(() => agents.writeFile({ file, project, fields: { model: 'opus' } }), 'invalid', 'no stamp');
    fs.writeFileSync(file, r.text + '\nedited elsewhere\n');
    const err = throwsCode(() => agents.writeFile({ file, project, stamp: r.stamp, fields: { model: 'opus' } }), 'conflict', 'stale');
    assert.ok(err.detail.current.text.includes('edited elsewhere'), 'the 409 carries what is on disk');
    throwsCode(() => agents.writeFile({ file, project, stamp: err.detail.current.stamp, fields: { color: 'red' } }), 'invalid', 'unknown field');
    throwsCode(() => agents.writeFile({ file, project, stamp: err.detail.current.stamp, fields: { name: 'Bad Name' } }), 'invalid', 'bad name');
    throwsCode(() => agents.writeFile({ file, project, stamp: err.detail.current.stamp, fields: { model: 'a\nb' } }), 'invalid', 'two lines');
    throwsCode(() => agents.writeFile({ file, project, stamp: err.detail.current.stamp, text: 'x'.repeat(300 * 1024) }), 'too-large', 'size');

    const auditor = path.join(plugDir, 'agents', 'auditor.md');
    throwsCode(() => agents.writeFile({ file: auditor, project, stamp: agents.readFile({ file: auditor, project }).stamp, text: 'x' }), 'read-only', 'plugin');
    throwsCode(() => agents.readFile({ file: path.join(home, 'elsewhere.md'), project }), 'not-found', 'outside the roots');
    throwsCode(() => agents.readFile({ file: path.join(userDir, '..', 'agents', '..', 'x.md'), project }), 'not-found', 'traversal');
    throwsCode(() => agents.readFile({ file: 'relative.md', project }), 'invalid', 'relative');
    throwsCode(() => agents.readFile({ file: path.join(projDir, 'notes.txt'), project }), 'invalid', 'not .md');
    fs.writeFileSync(path.join(home, 'target.md'), '---\nname: t\n---\n');
    fs.symlinkSync(path.join(home, 'target.md'), path.join(userDir, 'link.md'));
    throwsCode(() => agents.readFile({ file: path.join(userDir, 'link.md'), project }), 'symlink', 'symlink');
    ok('stamps, field checks, read-only plugins, traversal and symlinks are refused');
}

// ── create, copy, delete ────────────────────────────────────────────────
{
    const made = agents.create({ scope: 'project', project, name: 'planner', description: 'Plans: carefully', tools: ['Read'], model: 'opus' });
    assert.strictEqual(made.file, path.join(projDir, 'planner.md'));
    const r = agents.readFile({ file: made.file, project });
    assert.deepStrictEqual(r.fields, { name: 'planner', description: 'Plans: carefully', tools: ['Read'], model: 'opus' });
    assert.match(r.body, /You are planner/);
    throwsCode(() => agents.create({ scope: 'project', project, name: 'planner' }), 'exists', 'duplicate');
    throwsCode(() => agents.create({ scope: 'project', project: '', name: 'x' }), 'invalid', 'project scope needs a project');
    throwsCode(() => agents.create({ scope: 'user', project, name: '../x' }), 'invalid', 'name');

    // A null stamp creates, and refuses an existing file.
    const fresh = path.join(userDir, 'fresh.md');
    agents.writeFile({ file: fresh, project, stamp: null, fields: { name: 'fresh', description: 'new' }, body: '\nHi.\n' });
    assert.strictEqual(agents.readFile({ file: fresh, project }).fields.name, 'fresh');
    throwsCode(() => agents.writeFile({ file: fresh, project, stamp: null, text: 'x' }), 'conflict', 'null stamp on an existing file');

    const copied = agents.copy({ file: path.join(plugDir, 'agents', 'auditor.md'), project, target: { scope: 'user' } });
    assert.strictEqual(copied.editable, true);
    assert.strictEqual(copied.file, path.join(userDir, 'auditor.md'));
    const renamed = agents.copy({ file: path.join(plugDir, 'agents', 'auditor.md'), project, target: { scope: 'user', name: 'auditor-2' } });
    assert.strictEqual(renamed.name, 'auditor-2', 'a renamed copy gets the new name in its frontmatter');

    const gone = agents.remove({ file: made.file, project });
    assert.ok(gone.trashed.startsWith(agents.homes().trash));
    assert.ok(fs.existsSync(gone.trashed) && !fs.existsSync(made.file));
    throwsCode(() => agents.remove({ file: path.join(plugDir, 'agents', 'auditor.md'), project }), 'read-only', 'plugin delete');
    ok('create, a null-stamp write, copy from a plugin, and delete to the trash');
}

fs.rmSync(home, { recursive: true, force: true });
console.log(`\nsubagents: ${passed} passed`);
