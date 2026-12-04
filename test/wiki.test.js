'use strict';

// The wiki pages in docs/wiki/ — scripts/wiki-check.js and scripts/wiki-keys.js.
//
// The wiki links into docs/manual.md, docs/api.md and docs/remote.md by
// heading anchor, and GitHub reports nothing when one of those headings is
// renamed: the link just lands at the top of the file. Running the checker here
// means the commit that renames a heading is the one that fails, and says which
// wiki line to fix. The checker's own rules (GitHub's slugs, what counts as
// private) get a few direct cases first, so a passing run means something.

const assert = require('assert');
const { check, slug, links, stripFences } = require('../scripts/wiki-check.js');
const keys = require('../scripts/wiki-keys.js');

let passed = 0;
const ok = (msg) => { passed++; console.log(`  ✓ ${msg}`); };

assert.strictEqual(slug('Archiving never deletes — deleting does'), 'archiving-never-deletes--deleting-does');
assert.strictEqual(slug('The `tgx` command'), 'the-tgx-command');
assert.strictEqual(slug("Claude Code's own settings"), 'claude-codes-own-settings');
assert.strictEqual(slug('`GET /api/analytics?days=N`'), 'get-apianalyticsdaysn');
ok('headings slug the way GitHub slugs them');

assert.strictEqual(stripFences('a\n```\n# not a heading\n```\nb').split('\n')[2], '');
assert.deepStrictEqual(links('see `[x](Nope)` and [y](Home)').map(l => l.target), ['Home']);
ok('links inside code are not links');

const block = keys.render();
assert.ok(block.startsWith(keys.START) && block.endsWith(keys.END));
assert.ok(block.includes('`view.tasks`') && block.includes('<kbd>Ctrl</kbd>+<kbd>2</kbd>'));
assert.ok(block.includes('<kbd>&#96;</kbd>'), 'a backquote is an entity, not a stray code-span delimiter');
ok('the shortcut table is rendered from bridge/keymap.js');

const { pages, problems } = check();
assert.ok(pages.length >= 20, `expected the wiki's pages, found ${pages.length}`);
assert.deepStrictEqual(problems, [], `wiki-check found problems:\n  ${problems.join('\n  ')}`);
ok(`${pages.length} pages: every link and anchor resolves, the table is fresh, nothing private`);

console.log(`\n${passed} checks passed`);
