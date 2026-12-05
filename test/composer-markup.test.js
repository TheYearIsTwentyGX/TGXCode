'use strict';

// The composer's formatting tools — web/composer/markup.js, their shortcuts in
// bridge/keymap.js, and that web/markdown.js draws what they write.
//
// No bridge needed. A case is written as the box's text with the selection in
// it: ‸ for a caret, ⟦ and ⟧ around a selection.

const assert = require('assert');
const keymap = require('../bridge/keymap.js');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

process.removeAllListeners('warning');

function read(marked) {
    const caret = marked.indexOf('⟦');
    if (caret >= 0) {
        const end = marked.indexOf('⟧') - 1;
        return [marked.replace('⟦', '').replace('⟧', ''), caret, end];
    }
    const at = marked.indexOf('‸');
    assert.ok(at >= 0, `no caret in ${JSON.stringify(marked)}`);
    return [marked.slice(0, at) + marked.slice(at + 1), at, at];
}

const show = (v, s, e) => (s === e
    ? `${v.slice(0, s)}‸${v.slice(s)}`
    : `${v.slice(0, s)}⟦${v.slice(s, e)}⟧${v.slice(e)}`);

(async () => {
    const m = await import('../web/composer/markup.js');
    const { renderMarkdown } = await import('../web/markdown.js');

    const run = (fn, before) => {
        const [v, s, e] = read(before);
        const edit = fn(v, s, e);
        return edit === null ? null : show(m.applyEdit(v, edit), edit.selStart, edit.selEnd);
    };
    const is = (fn, before, after) => assert.strictEqual(run(fn, before), after,
        `${JSON.stringify(before)}`);
    const tool = (id) => m.TOOL_BY_ID.get(`format.${id}`).run;

    // ── inline marks ─────────────────────────────────────────────────────
    const bold = tool('bold');
    const italic = tool('italic');
    const strike = tool('strike');
    const code = tool('code');

    is(bold, 'say ⟦this⟧ now', 'say **⟦this⟧** now');
    is(italic, 'say ⟦this⟧ now', 'say *⟦this⟧* now');
    is(strike, 'say ⟦this⟧ now', 'say ~~⟦this⟧~~ now');
    is(code, 'run ⟦npm test⟧ first', 'run `⟦npm test⟧` first');
    is(bold, 'say⟦ this ⟧now', 'say **⟦this⟧** now');
    is(code, '⟦a ` b⟧', '``⟦a ` b⟧``');
    is(code, '⟦x`⟧', '`` ⟦x`⟧ ``');
    ok('a selection is wrapped, with its markers hugging the words');

    is(bold, 'say **⟦this⟧** now', 'say ⟦this⟧ now');
    is(bold, 'say ⟦**this**⟧ now', 'say ⟦this⟧ now');
    is(bold, 'say **th⟦i⟧s** now', 'say th⟦i⟧s now');
    is(bold, 'say **th‸is** now', 'say th‸is now');
    is(bold, '__⟦this⟧__', '⟦this⟧');
    is(italic, '*⟦this⟧*', '⟦this⟧');
    is(italic, '_⟦this⟧_', '⟦this⟧');
    is(strike, '~~⟦this⟧~~', '⟦this⟧');
    is(code, '`⟦this⟧`', '⟦this⟧');
    is(code, '`` ⟦a ` b⟧ ``', '⟦a ` b⟧');
    ok('toggling a formatted selection takes the markers off');

    is(italic, '**⟦this⟧**', '***⟦this⟧***');
    is(italic, '***⟦this⟧***', '**⟦this⟧**');
    is(bold, '***⟦this⟧***', '*⟦this⟧*');
    is(bold, '*⟦this⟧*', '***⟦this⟧***');
    is(bold, '`a ** b ⟦c⟧`', '**⟦`a ** b c`⟧**');
    ok('bold and italic share asterisks without eating each other');

    is(bold, '⟦a **b** c⟧', '**⟦a b c⟧**');
    is(bold, '**a ⟦b** c⟧', '**⟦a b c⟧**');
    is(italic, 'h⟦ell⟧o there', '*⟦hello⟧* there');
    is(italic, '⟦**b** c⟧', '_⟦**b** c⟧_');
    ok('a selection over part of a run takes the whole of it');

    is(bold, 'a ‸', 'a **‸**');
    is(bold, 'a **‸**', 'a ‸');
    is(italic, 'a **‸**', 'a ***‸***');
    is(italic, 'a ***‸***', 'a **‸**');
    is(code, '‸', '`‸`');
    is(code, '`‸`', '‸');
    is(bold, 'a **bold‸** b', 'a **bold**‸ b');
    ok('with nothing selected: the pair goes in, comes out, or is stepped past');

    is(bold, '⟦one\n- two\n\n> three⟧', '**⟦one**\n- **two**\n\n> **three⟧**');
    is(bold, '**⟦one**\n- **two⟧**', '⟦one\n- two⟧');
    is(bold, 'x\n⟦y\n⟧z', 'x\n**⟦y⟧**\nz');
    is(code, '⟦a\nb⟧', '```\n⟦a\nb⟧\n```');
    ok('several lines are marked line by line; inline code becomes a block');

    // ── code blocks ──────────────────────────────────────────────────────
    const block = tool('codeBlock');
    is(block, '‸', '```\n‸\n```');
    is(block, 'see ‸', 'see \n```\n‸\n```');
    is(block, '⟦let a = 1;⟧', '```\n⟦let a = 1;⟧\n```');
    is(block, 'a ⟦b⟧ c', 'a \n```\n⟦b⟧\n```\n c');
    is(block, '```js\nlet ‸a;\n```', 'let ‸a;');
    is(block, 'x\n```\n⟦a\nb⟧\n```\ny', 'x\n⟦a\nb⟧\ny');
    is(block, '```\n‸\n```', '‸');
    is(block, '```\nun‸closed', 'un‸closed');
    is(block, 'a\n⟦b\n```\nc\n```⟧', 'a\n````\n⟦b\n```\nc\n```⟧\n````');
    is((v, s, e) => m.setCodeLanguage(v, s, e, 'js'), '‸', '```js\n‸\n```');
    is((v, s, e) => m.setCodeLanguage(v, s, e, 'python'), '```js\nx‸\n```', '```python\nx‸\n```');
    is((v, s, e) => m.setCodeLanguage(v, s, e, ''), '```js\nx‸\n```', '```\nx‸\n```');
    ok('code blocks wrap, unwrap, and take a language');

    // ── links ────────────────────────────────────────────────────────────
    const link = tool('link');
    is(link, '‸', '[‸](url)');
    is(link, 'see ⟦the docs⟧.', 'see [the docs](⟦url⟧).');
    is(link, '⟦https://x.dev/a_(b)⟧', '[‸](https://x.dev/a_%28b%29)');
    is(link, '⟦www.x.dev⟧', '[‸](https://www.x.dev)');
    is(link, '[the do‸cs](url)', '[the docs](⟦url⟧)');
    is(link, '[the docs](⟦url⟧)', '⟦the docs⟧');
    is(link, 'a [do‸cs](https://x.dev) b', 'a ⟦docs⟧ b');
    is(link, '[‸](url)', '‸');
    assert.strictEqual(run(link, '⟦a\nb⟧'), null);
    ok('links are made from text or an address, and taken back');

    // ── lists, quotes, headings ──────────────────────────────────────────
    const bullet = tool('bulletList');
    const number = tool('numberedList');
    const task = tool('taskList');
    const quote = tool('quote');
    const heading = tool('heading');

    is(bullet, 'mi‸lk', '- mi‸lk');
    is(bullet, '- mi‸lk', 'mi‸lk');
    is(bullet, '‸', '- ‸');
    is(bullet, 'x\n‸', 'x\n- ‸');
    is(bullet, '⟦a\n\nb⟧', '⟦- a\n\n- b⟧');
    is(bullet, '⟦- a\n- b⟧', '⟦a\nb⟧');
    is(number, '⟦a\nb\nc⟧', '⟦1. a\n2. b\n3. c⟧');
    is(number, '1. a\nb‸', '1. a\n2. b‸');
    is(number, '⟦- a\n  - b\n- c⟧', '⟦1. a\n  1. b\n2. c⟧');
    is(bullet, '⟦1. a\n2. b⟧', '⟦- a\n- b⟧');
    is(task, '- a‸', '- [ ] a‸');
    is(task, '- [ ] a‸', 'a‸');
    is(quote, '⟦a\n\nb⟧', '⟦> a\n>\n> b⟧');
    is(quote, '⟦> a\n>\n> b⟧', '⟦a\n\nb⟧');
    is(quote, '‸', '> ‸');
    is(heading, 'Ti‸tle', '## Ti‸tle');
    is(heading, '# Ti‸tle', 'Ti‸tle');
    is(heading, '- a‸', '## a‸');
    is(bullet, '> a‸', '> - a‸');
    ok('line prefixes toggle, replace each other, and number in order');

    is(tool('table'), '‸', '| ⟦Column⟧ | Column |\n| --- | --- |\n|  |  |');
    is(tool('table'), 'x‸', 'x\n\n| ⟦Column⟧ | Column |\n| --- | --- |\n|  |  |');
    ok('a table goes in on lines of its own');

    // ── Enter ────────────────────────────────────────────────────────────
    const enter = m.newline;
    is(enter, '- a‸', '- a\n- ‸');
    is(enter, '* a‸', '* a\n* ‸');
    is(enter, '- a ‸b', '- a \n- ‸b');
    is(enter, '1. a‸', '1. a\n2. ‸');
    is(enter, '1. a‸\n2. b\n3. c', '1. a\n2. ‸\n3. b\n4. c');
    is(enter, '1. a‸\n1. b', '1. a\n2. ‸\n1. b');
    is(enter, '- [x] done‸', '- [x] done\n- [ ] ‸');
    is(enter, '  - a‸', '  - a\n  - ‸');
    is(enter, '> a‸', '> a\n> ‸');
    is(enter, '> - a‸', '> - a\n> - ‸');
    is(enter, '> ## a‸', '> ## a\n> ‸');
    ok('Enter carries a list or a quote on');

    is(enter, '- a\n- ‸', '- a\n\n‸');
    is(enter, '- ‸', '‸');
    is(enter, '1. a\n2. ‸', '1. a\n\n‸');
    is(enter, '> a\n> ‸', '> a\n\n‸');
    is(enter, '> - a\n> - ‸', '> - a\n> ‸');
    is(enter, '- a\n  - ‸', '- a\n- ‸');
    is(enter, '1. a\n   - ‸', '1. a\n2. ‸');
    ok('Enter on an empty item steps out');

    for (const plain of ['hello‸', '‸- a', '-‸ a', '```\n- a‸\n```', '---‸', '- - -‸', '## h‸', '⟦- a⟧']) {
        assert.strictEqual(run(enter, plain), null, plain);
    }
    ok('Enter is left alone outside a list');

    // ── Tab ──────────────────────────────────────────────────────────────
    const tab = (v, s, e) => m.indentList(v, s, e, 1);
    const untab = (v, s, e) => m.indentList(v, s, e, -1);
    is(tab, '- a\n- b‸', '- a\n  - b‸');
    is(tab, '- a\n- b‸\n  - c', '- a\n  - b‸\n    - c');
    is(tab, '1. a\n2. b‸\n3. c', '1. a\n   1. b‸\n2. c');
    is(tab, '1. a\n   1. b\n2. c‸', '1. a\n   1. b\n   2. c‸');
    is(tab, '- a\n⟦- b\n- c⟧', '- a\n⟦  - b\n  - c⟧');
    is(untab, '- a\n  - b‸', '- a\n- b‸');
    is(untab, '1. a\n   1. b‸\n   2. c\n2. d', '1. a\n2. b‸\n   1. c\n3. d');
    for (const [fn, plain] of [[tab, '- a‸'], [tab, 'text‸'], [tab, '- a\n  - b‸'], [untab, '- a‸'],
        [untab, 'text‸'], [tab, '- a\n\n- b‸']]) {
        assert.strictEqual(run(fn, plain), null, plain);
    }
    ok('Tab nests list items; where there is nothing to do it is left to move on');

    // ── what the transcript draws ────────────────────────────────────────
    const html = (fn, before) => {
        const [v, s, e] = read(before);
        return renderMarkdown(m.applyEdit(v, fn(v, s, e)));
    };
    assert.match(html(bold, '⟦x⟧'), /<strong>x<\/strong>/);
    assert.match(html(italic, '⟦x⟧'), /<em>x<\/em>/);
    assert.match(html(italic, 'h⟦el⟧lo'), /<em>hello<\/em>/);
    assert.match(html(italic, '⟦**b** c⟧'), /<em><strong>b<\/strong> c<\/em>/);
    assert.match(html(strike, '⟦x⟧'), /<del>x<\/del>/);
    assert.match(html(code, '⟦x⟧'), /<code>x<\/code>/);
    assert.match(html(block, '⟦x⟧'), /class="code-block"/);
    assert.match(html(link, '⟦https://x.dev⟧'), /<a href="https:\/\/x.dev"/);
    assert.match(html(bullet, '⟦a\nb⟧'), /<ul><li>a<\/li><li>b<\/li><\/ul>/);
    assert.match(html(number, '⟦a\nb⟧'), /<ol><li>a<\/li><li>b<\/li><\/ol>/);
    assert.match(renderMarkdown('1. a\n   1. b'), /<ol><li><p>a<\/p><ol><li>b<\/li><\/ol><\/li><\/ol>/);
    assert.match(html(task, '⟦a⟧'), /type="checkbox"/);
    assert.match(html(quote, '⟦a⟧'), /<blockquote>/);
    assert.match(html(heading, '⟦a⟧'), /<h2>a<\/h2>/);
    assert.match(html(tool('table'), 'x‸'), /<table>/);
    ok('everything the tools write, web/markdown.js draws');

    // ── the shortcuts ────────────────────────────────────────────────────
    const bound = Object.fromEntries(keymap.COMMANDS.map(c => [c.id, c.default]));
    const formats = keymap.COMMANDS.filter(c => c.id.startsWith('format.'));
    assert.deepStrictEqual(Object.fromEntries(formats.map(c => [c.id, c.default])), {
        'format.bold': 'Ctrl+B',
        'format.italic': 'Ctrl+I',
        'format.strike': 'Ctrl+Shift+X',
        'format.code': 'Ctrl+E',
        'format.codeBlock': 'Ctrl+Shift+C',
        'format.link': 'Ctrl+Shift+L',
        'format.numberedList': 'Ctrl+Shift+7',
        'format.bulletList': 'Ctrl+Shift+8',
        'format.quote': 'Ctrl+Shift+9',
    });
    for (const c of formats) assert.ok(m.TOOL_BY_ID.has(c.id), `${c.id} has no tool`);
    assert.strictEqual(new Set(keymap.COMMANDS.map(c => c.default)).size, keymap.COMMANDS.length);
    assert.strictEqual(bound['palette.open'], 'Ctrl+K', 'link did not take the palette’s chord');
    ok('every shortcut has a tool, and none takes a chord another command has');

    // web/keys.js carries the catalogue again, for a page that got no <meta>.
    global.document = { querySelector: () => null };
    const keys = await import('../web/keys.js');
    assert.deepStrictEqual(keys.COMMANDS, keymap.COMMANDS);
    const press = (code, mods = {}) => keys.match({ code, ctrlKey: true, ...mods });
    assert.strictEqual(press('KeyB'), 'format.bold');
    assert.strictEqual(press('KeyC', { shiftKey: true }), 'format.codeBlock');
    assert.strictEqual(press('Digit8', { shiftKey: true }), 'format.bulletList');
    assert.strictEqual(press('Digit8'), 'view.settings');
    assert.strictEqual(press('KeyK'), 'palette.open');
    delete global.document;
    ok('the page’s fallback catalogue matches the bridge’s');

    console.log(`\n${pass} groups passed`);
})().catch((err) => { console.error(err); process.exit(1); });
