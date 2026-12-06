'use strict';

// The Claude slash list, corrected by what is on disk — bridge/slash-commands.js.
//
// HOME, CLAUDE_CONFIG_DIR and the cache are redirected before anything is
// required, because config.js resolves them at load and this test writes skills
// into them. The assertions below re-check before the first write.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'slash-test-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.TGXCODE_ROOTS = home;
process.env.XDG_CACHE_HOME = path.join(home, 'cache');
process.env.XDG_DATA_HOME = path.join(home, 'data');
process.env.CLAUDE_CONFIG_DIR = path.join(home, 'claude-config');

const cfg = require('../bridge/config.js');
const { SlashCommandCache, SLASH_CACHE_FILE } = require('../bridge/slash-commands.js');

assert.ok(cfg.CLAUDE_CONFIG_HOME.startsWith(home), `refusing to run: ${cfg.CLAUDE_CONFIG_HOME} is not inside ${home}`);
assert.ok(SLASH_CACHE_FILE.startsWith(home), `refusing to run: ${SLASH_CACHE_FILE} is not inside ${home}`);

let passed = 0;
const ok = (name) => { passed += 1; console.log(`  ok  ${name}`); };

const userRoot = cfg.CLAUDE_CONFIG_HOME;
const projA = path.join(home, 'projA');
const projB = path.join(home, 'projB');
const BUILTINS = ['clear', 'compact', 'model'];

function write(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
}
const skill = (root, dir, fm = {}, body = 'body\n') => {
    const lines = Object.entries(fm).map(([k, v]) => `${k}: ${v}`);
    write(path.join(root, 'skills', dir, 'SKILL.md'), lines.length ? `---\n${lines.join('\n')}\n---\n${body}` : body);
};
const command = (root, rel, fm = {}) => {
    const lines = Object.entries(fm).map(([k, v]) => `${k}: ${v}`);
    write(path.join(root, 'commands', rel), `---\n${lines.join('\n')}\n---\nbody\n`);
};
const rm = (p) => fs.rmSync(p, { recursive: true, force: true });

/** A cache with no memory of the disk, as one is after DISK_TTL_MS. */
function age(cache) { cache._local.clear(); cache._docs.clear(); }
const names = (cache, cwd) => cache.for(cwd).commands.map(c => c.name);
const init = (cmds, extra = {}) => ({ slash_commands: cmds, ...extra });

// ── a skill added on disk appears without an init ───────────────────────────
{
    const cache = new SlashCommandCache();
    cache.note(projA, init([...BUILTINS]));
    assert.deepStrictEqual(names(cache, projA), BUILTINS);

    skill(userRoot, 'teach', { description: 'Teach the user', 'disable-model-invocation': 'true', 'argument-hint': '"What to learn?"' });
    skill(path.join(projA, '.claude'), 'local-skill', { description: 'Project one' });
    command(path.join(projA, '.claude'), 'ns/deploy.md', { description: 'Ship it' });
    age(cache);

    const got = cache.for(projA);
    assert.deepStrictEqual(got.commands.map(c => c.name), [...BUILTINS, 'local-skill', 'ns:deploy', 'teach']);
    const teach = got.commands.find(c => c.name === 'teach');
    assert.strictEqual(teach.description, 'Teach the user');
    assert.strictEqual(teach.argumentHint, 'What to learn?');
    assert.strictEqual(got.exact, true);
    ok('skills and commands on disk show up without an init');

    // And in a directory nobody has run in, borrowing another list.
    const cold = cache.for(projB);
    assert.strictEqual(cold.exact, false);
    assert.ok(cold.commands.some(c => c.name === 'teach'), 'user skill reaches a fallback list');
    assert.ok(!cold.commands.some(c => c.name === 'local-skill'), "another project's skill does not");
    ok('a fallback list gets the user skills but not another project\'s');
}

// ── a removed one disappears; built-ins survive ─────────────────────────────
{
    rm(userRoot); rm(projA);
    skill(userRoot, 'teach', { description: 'Teach' });
    skill(userRoot, 'grilling', { description: 'Grill' });
    command(path.join(projA, '.claude'), 'old.md', { description: 'Old' });
    const cache = new SlashCommandCache();
    cache.note(projA, init([...BUILTINS, 'teach', 'grilling', 'old']));
    assert.deepStrictEqual(names(cache, projA), [...BUILTINS, 'teach', 'grilling', 'old']);

    rm(path.join(userRoot, 'skills', 'teach'));
    rm(path.join(projA, '.claude', 'commands', 'old.md'));
    age(cache);
    assert.deepStrictEqual(names(cache, projA), [...BUILTINS, 'grilling']);
    ok('a skill or command whose file is gone disappears, built-ins stay');

    // A name the CLI reported with no file behind it (a bundled skill, a plugin
    // command) was never on disk, so it is not ours to remove.
    const c2 = new SlashCommandCache();
    c2.note(projA, init([...BUILTINS, 'bundled-skill', 'plug:thing', 'grilling']));
    age(c2);
    assert.deepStrictEqual(names(c2, projA), [...BUILTINS, 'bundled-skill', 'plug:thing', 'grilling']);
    ok('names the CLI reported with no file behind them are kept');
}

// ── user-invocable and disable-model-invocation ─────────────────────────────
{
    rm(userRoot); rm(projA);
    skill(userRoot, 'model-only', { description: 'The model may, you may not', 'user-invocable': 'false' });
    skill(userRoot, 'quoted-hidden', { description: 'x', 'user-invocable': '"false"' });
    skill(userRoot, 'manual', { description: 'You may, the model may not', 'disable-model-invocation': 'true' });
    skill(userRoot, 'both-ways', { description: 'x', 'user-invocable': 'true' });
    command(path.join(projA, '.claude'), 'hidden-cmd.md', { description: 'x', 'user-invocable': 'false' });
    const cache = new SlashCommandCache();
    cache.note(projA, init([...BUILTINS]));
    age(cache);
    assert.deepStrictEqual(names(cache, projA), [...BUILTINS, 'both-ways', 'manual']);
    ok('user-invocable: false is hidden, disable-model-invocation: true is shown');

    // Flipped to hidden after the CLI listed it: it leaves.
    const c2 = new SlashCommandCache();
    skill(userRoot, 'flip', { description: 'x' });
    c2.note(projA, init([...BUILTINS, 'flip']));
    assert.ok(names(c2, projA).includes('flip'));
    skill(userRoot, 'flip', { description: 'x', 'user-invocable': 'false' });
    age(c2);
    assert.ok(!names(c2, projA).includes('flip'));
    ok('a skill turned user-invocable: false leaves the list');
}

// ── plugin naming ───────────────────────────────────────────────────────────
{
    rm(userRoot); rm(projA);
    const plug = path.join(home, 'plugin-cache', 'tools');
    write(path.join(userRoot, 'plugins', 'installed_plugins.json'), JSON.stringify({
        plugins: { 'tools@market': [{ scope: 'user', installPath: plug }] },
    }));
    skill(plug, 'lint', { description: 'Lint things' });
    command(plug, 'fmt.md', { description: 'Format things' });
    skill(userRoot, 'lint', { description: 'My own lint' });

    const cache = new SlashCommandCache();
    cache.note(projA, init([...BUILTINS, 'tools:lint', 'tools:fmt', 'lint']));
    age(cache);
    const got = cache.for(projA);
    assert.deepStrictEqual(got.commands.map(c => c.name), [...BUILTINS, 'tools:lint', 'tools:fmt', 'lint']);
    const by = Object.fromEntries(got.commands.map(c => [c.name, c.description]));
    assert.strictEqual(by['tools:lint'], 'Lint things', 'plugin skill is described under plugin:skill');
    assert.strictEqual(by['tools:fmt'], 'Format things');
    assert.strictEqual(by.lint, 'My own lint', 'a user skill of the same bare name is not the plugin\'s');
    ok('plugin skills keep their plugin: prefix and are described under it');

    // Neither added nor removed from disk: whether the plugin is enabled is the CLI's.
    const c2 = new SlashCommandCache();
    c2.note(projA, init([...BUILTINS]));
    age(c2);
    assert.deepStrictEqual(names(c2, projA), [...BUILTINS, 'lint']);
    rm(plug);
    age(c2);
    const c3 = new SlashCommandCache();
    c3.note(projA, init([...BUILTINS, 'tools:lint', 'lint']));
    age(c3);
    assert.deepStrictEqual(names(c3, projA), [...BUILTINS, 'tools:lint', 'lint']);
    ok('plugin skills are never added from disk or removed from the list');
}

// ── what counts as a skill file ─────────────────────────────────────────────
{
    rm(userRoot); rm(projA);
    skill(userRoot, 'bare', {}, 'No frontmatter at all.\n');
    skill(userRoot, 'dir-name', { name: 'real-name', description: 'Named by frontmatter' });
    skill(userRoot, 'bad-name', { name: '"has spaces"', description: 'x' });
    skill(userRoot, 'folded', { description: '>\n  Folded over\n  two lines.' });
    skill(path.join(userRoot, 'skills', 'synced', 'bucket'), 'pdf', { description: 'synced' });
    skill(userRoot, '.trash/old', { description: 'trashed' });
    write(path.join(userRoot, 'skills', 'stray.md'), '---\ndescription: not a skill\n---\n');
    // A skill directory linked in from elsewhere.
    const elsewhere = path.join(home, 'elsewhere');
    skill(elsewhere, 'linked', { description: 'Linked in' });
    fs.symlinkSync(path.join(elsewhere, 'skills', 'linked'), path.join(userRoot, 'skills', 'linked'));

    const cache = new SlashCommandCache();
    cache.note(projA, init([...BUILTINS]));
    age(cache);
    const got = cache.for(projA);
    assert.deepStrictEqual(got.commands.map(c => c.name),
        [...BUILTINS, 'bad-name', 'bare', 'folded', 'linked', 'real-name']);
    const by = Object.fromEntries(got.commands.map(c => [c.name, c.description]));
    assert.strictEqual(by['real-name'], 'Named by frontmatter');
    assert.strictEqual(by.folded, 'Folded over two lines.');
    assert.strictEqual(by.linked, 'Linked in');
    ok('only skills/<name>/SKILL.md count: frontmatter name, no frontmatter, symlinks; not synced, hidden or stray');
}

// ── terminal commands stay hidden; persistence keeps the provenance ─────────
{
    rm(userRoot); rm(projA);
    skill(userRoot, 'keep', { description: 'x' });
    const cache = new SlashCommandCache();
    cache.note(projA, init([...BUILTINS, 'doctor', 'keep'], { terminal_slash_commands: ['doctor'] }));
    assert.deepStrictEqual(names(cache, projA), [...BUILTINS, 'keep']);
    ok('terminal_slash_commands are still left out');

    // Written out and read back by a later bridge, which then sees a delete.
    clearTimeout(cache._saveTimer); cache._saveTimer = null;
    fs.mkdirSync(path.dirname(SLASH_CACHE_FILE), { recursive: true });
    fs.writeFileSync(SLASH_CACHE_FILE, JSON.stringify({ version: 1, entries: [
        { cwd: projA, commands: [...BUILTINS, 'keep', 'legacy-gone'], at: 5 },       // written before `disk` existed
        { cwd: projB, commands: [...BUILTINS, 'keep', 'gone'], at: 4, disk: ['keep', 'gone'] },
    ] }));
    const later = new SlashCommandCache();
    assert.deepStrictEqual(names(later, projB), [...BUILTINS, 'keep']);
    // The pre-`disk` entry has no record of 'legacy-gone' being a file, so it stays: the
    // CLI said so and we cannot show otherwise. What exists now is what is tracked.
    assert.deepStrictEqual(names(later, projA), [...BUILTINS, 'keep', 'legacy-gone']);
    skill(userRoot, 'also', { description: 'x' });
    rm(path.join(userRoot, 'skills', 'keep'));
    age(later);
    assert.deepStrictEqual(names(later, projA), [...BUILTINS, 'legacy-gone', 'also']);
    ok('a saved entry keeps what a file backed, and a pre-existing cache is backfilled');
}

console.log(`\n${passed} passed`);
