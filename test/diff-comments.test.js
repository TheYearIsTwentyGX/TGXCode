'use strict';

// Review comments on a diff — web/transcript/diff-comments.js.
//
// No bridge needed. What is pinned is what reaches the agent: which lines a
// comment cites and on which side, what it quotes, and the message they all
// become. A wrong number here sends the agent to the wrong line with confidence.

const assert = require('assert');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

process.removeAllListeners('warning');

const TWO_FILES = [
    'diff --git a/src/a.js b/src/a.js',
    'index 1111111..2222222 100644',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -1,4 +1,4 @@',
    ' one',
    '-two',
    '+TWO',
    ' three',
    ' four',
    '@@ -20,2 +20,3 @@',
    ' twenty',
    '+twenty-and-a-half',
    ' twenty-one',
    '\\ No newline at end of file',
    'diff --git a/gone.txt b/gone.txt',
    'deleted file mode 100644',
    '--- a/gone.txt',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-bye',
    '-now',
    '',
].join('\n');

(async () => {
    const dc = await import('../web/transcript/diff-comments.js');

    {
        const files = dc.parseUnified(TWO_FILES);
        assert.deepStrictEqual(files.map(f => f.path), ['src/a.js', 'gone.txt']);
        const a = files[0];
        assert.deepStrictEqual(a.lines.filter(l => l.type !== 'hunk').map(l => [l.type, l.old, l.new]), [
            ['ctx', 1, 1], ['del', 2, null], ['add', null, 2], ['ctx', 3, 3], ['ctx', 4, 4],
            ['ctx', 20, 20], ['add', null, 21], ['ctx', 21, 22],
        ]);
        assert.strictEqual(a.lines.filter(l => l.type === 'hunk').length, 2);
        assert.strictEqual(files[1].lines.length, 3, 'a deletion is named by its --- side');
        ok('parses files, hunks and both numberings; "No newline" is not a line');
    }

    {
        // Binary blocks have no hunks, and diff2html draws nothing for them: the
        // indexes must stay in step with its file wrappers.
        const files = dc.parseUnified([
            'diff --git a/img.png b/img.png', 'Binary files differ',
            'diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -0,0 +1 @@', '+hi', ''].join('\n'));
        assert.deepStrictEqual(files.map(f => f.path), ['x']);
        // The transcript's own blocks, one per edit, all called the same.
        const twice = dc.parseUnified(['diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', '+b',
            'diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -1 +1 @@', '-b', '+c'].join('\n'));
        assert.strictEqual(twice.length, 2);
        ok('a block with no hunks is left out; repeated blocks for one file stay separate');
    }

    {
        const [a] = dc.parseUnified(TWO_FILES);
        assert.strictEqual(a.lines[dc.lineIndex(a, 'new', 2)].text, 'TWO');
        assert.strictEqual(a.lines[dc.lineIndex(a, 'old', 2)].text, 'two');
        assert.strictEqual(dc.lineIndex(a, 'old', 3), dc.lineIndex(a, 'new', 3), 'context is on both sides');
        assert.strictEqual(dc.lineIndex(a, 'new', 99), -1);
        ok('a line is found by the number and side the page showed');
    }

    {
        const [a, gone] = dc.parseUnified(TWO_FILES);
        const one = dc.makeComment(a, dc.lineIndex(a, 'new', 2), dc.lineIndex(a, 'new', 2), ' Why caps? ');
        assert.deepStrictEqual([one.path, one.side, one.start, one.end, one.body], ['src/a.js', 'new', 2, 2, 'Why caps?']);
        assert.deepStrictEqual(one.quote, ['+TWO']);
        assert.strictEqual(dc.citation(one), 'src/a.js:2');

        // From the removed line through the context below: cited on the new side,
        // quoting everything selected — the removal included.
        const span = dc.makeComment(a, dc.lineIndex(a, 'old', 2), dc.lineIndex(a, 'new', 3), 'x');
        assert.deepStrictEqual([span.side, span.start, span.end], ['new', 2, 3]);
        assert.deepStrictEqual(span.quote, ['-two', '+TWO', ' three']);
        assert.strictEqual(dc.citation(span), 'src/a.js:2-3');

        // Backwards selection is the same selection.
        const back = dc.makeComment(a, dc.lineIndex(a, 'new', 3), dc.lineIndex(a, 'old', 2), 'x');
        assert.deepStrictEqual(back.quote, span.quote);

        const del = dc.makeComment(gone, 1, 2, 'keep this');
        assert.deepStrictEqual([del.side, del.start, del.end], ['old', 1, 2]);
        assert.strictEqual(dc.citation(del), 'gone.txt:1-2 (old)');
        ok('a comment cites the new side when it can, the old side when only removals are selected');
    }

    {
        const [a] = dc.parseUnified(TWO_FILES);
        const across = dc.makeComment(a, dc.lineIndex(a, 'new', 4), dc.lineIndex(a, 'new', 21), 'x');
        assert.ok(across.quote.includes('@@ -20,2 +20,3 @@'), 'the seam between hunks is quoted');
        assert.strictEqual(dc.makeComment(a, 0, 0, 'x'), null, 'a hunk header alone is not a line');
        ok('a range across hunks quotes the seam; a header alone cannot be commented');
    }

    {
        const [a] = dc.parseUnified(TWO_FILES);
        const c = dc.makeComment(a, dc.lineIndex(a, 'old', 2), dc.lineIndex(a, 'new', 3), 'x');
        assert.deepStrictEqual(dc.commentRange(a, c),
            { from: dc.lineIndex(a, 'old', 2), to: dc.lineIndex(a, 'new', 3) });
        // The file moved on: the same numbers now say something else.
        const [later] = dc.parseUnified(TWO_FILES.replace('+TWO', '+Two'));
        assert.strictEqual(dc.commentRange(later, c), null);
        ok('a comment is drawn where its quote still matches, and nowhere once it does not');
    }

    {
        const [a, gone] = dc.parseUnified(TWO_FILES);
        const c1 = dc.makeComment(a, dc.lineIndex(a, 'new', 21), dc.lineIndex(a, 'new', 21), 'Name it better.', { at: 2 });
        const c2 = dc.makeComment(a, dc.lineIndex(a, 'new', 2), dc.lineIndex(a, 'new', 2), 'Why caps?', { at: 3 });
        const c3 = dc.makeComment(gone, 1, 1, '', { at: 1 });
        const msg = dc.composeReview([c1, c2, c3]);
        assert.strictEqual(msg, [
            'Review comments on your changes (3). Please address each one, then say what you changed.',
            '',
            '1. `gone.txt:1 (old)`', '```diff', '-bye', '```', '(no comment — look at these lines)',
            '',
            '2. `src/a.js:2`', '```diff', '+TWO', '```', 'Why caps?',
            '',
            '3. `src/a.js:21`', '```diff', '+twenty-and-a-half', '```', 'Name it better.',
        ].join('\n'));
        assert.strictEqual(dc.composeReview([]), '');
        assert.ok(dc.composeReview([c2]).startsWith('Review comment on your changes. Please address it'));
        ok('the message: one instruction line, then each comment by file and line, quoted');
    }

    {
        // A quote with backticks in it must not close its own fence.
        const [f] = dc.parseUnified('--- a/r.md\n+++ b/r.md\n@@ -0,0 +1 @@\n+```js\n');
        const msg = dc.composeReview([dc.makeComment(f, 1, 1, 'x')]);
        assert.ok(msg.includes('````diff\n+```js\n````'), msg);

        const long = ['--- a/l\n+++ b/l\n@@ -0,0 +1,40 @@', ...Array.from({ length: 40 }, (_, i) => `+l${i}`)].join('\n');
        const [l] = dc.parseUnified(long);
        const big = dc.composeReview([dc.makeComment(l, 1, 40, 'x')]);
        assert.ok(big.includes('… 10 more lines'));
        assert.ok(!big.includes('+l35'));
        ok('quotes are fenced safely and cut when long');
    }

    {
        const row = { path: '/r/a.js', edits: 2, lastTs: 't1', added: 4, deleted: 1 };
        const k = dc.viewKey('s1', row);
        assert.strictEqual(dc.viewKey('s1', { ...row }), k, 'stable');
        assert.notStrictEqual(dc.viewKey('s1', { ...row, edits: 3, lastTs: 't2' }), k, 'another edit unmarks it');
        assert.notStrictEqual(dc.viewKey('s1', { ...row, added: 5 }), k);
        assert.notStrictEqual(dc.viewKey('s2', row), k, 'per session');
        ok('a viewed key changes when the file\'s change does');
    }

    console.log(`\n${pass} groups passed`);
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
