'use strict';

// The Start-a-session dialog's message box is the live composer's box: the same
// `.input-row`, the same tool buttons, styled by the same rules in
// web/css/composer.css and driven by the same modules (makeComposer, attachments,
// formatting, Wispr, snippets). This holds the two to the same set of tools.
//
// No bridge, no browser: a static read of web/index.html. Every `btn-*` tool in
// the live composer has to be either in the dialog too (SHARED) or named below
// as something that only makes sense once a session exists (LIVE_ONLY), with the
// reason. A tool added to one composer and not the other fails here until
// somebody decides which it is.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');

function block(from, to) {
    const a = html.indexOf(from);
    const b = html.indexOf(to, a);
    assert.ok(a >= 0 && b > a, `found ${from} … ${to} in web/index.html`);
    // Comments name classes in prose; only markup counts.
    return html.slice(a, b).replace(/<!--[\s\S]*?-->/g, '');
}

function classes(markup) {
    const out = new Set();
    for (const m of markup.matchAll(/\bclass="([^"]*)"/g)) {
        for (const c of m[1].split(/\s+/)) if (c) out.add(c);
    }
    return out;
}

const live = classes(block('<div class="composer" id="composer">', '<aside id="orch-peek"'));
const dialog = classes(block('<div id="new-scrim"', '<!-- The colour a project wears.'));

// In both: the box, the strips above it, its two popovers and its tools.
const SHARED = [
    'input-row', 'attach', 'fmt-bar', 'slash-menu', 'mention',
    'btn-format', 'btn-attach', 'btn-snippets', 'snip-wrap', 'snip-menu',
    'wispr-wrap', 'btn-wispr', 'wispr-menu',
];

// Only under a live conversation, because each acts on a session that exists.
const LIVE_ONLY = {
    'btn-stop': 'stops the turn in flight',
    'btn-send': 'sends to the session; the dialog has Start',
    'btn-steer': 'interrupts the turn in flight',
    'btn-later': 'sends to the session at a set time; the dialog has Schedule',
    'later-wrap': 'Send later\'s popover',
    pins: 'pinned snippets send at once, to a session',
    queue: 'messages waiting behind a turn',
    lock: 'another process already holds the session',
    branch: 'edit-and-branch cuts an existing conversation',
    cfind: 'find and replace in the box, wired to the live composer only',
    'status-line': 'the session\'s state',
    'composer-readonly': 'a session this bridge cannot send to',
};

for (const c of SHARED) {
    assert.ok(live.has(c), `the live composer has .${c}`);
    assert.ok(dialog.has(c), `the Start dialog's composer has .${c} (shared with the live one)`);
}
console.log(`  ok  both composers carry the ${SHARED.length} shared parts`);

for (const c of Object.keys(LIVE_ONLY)) {
    assert.ok(live.has(c), `.${c} is still in the live composer (drop it from LIVE_ONLY if not)`);
    assert.ok(!dialog.has(c), `.${c} is not in the Start dialog: ${LIVE_ONLY[c]}`);
}
console.log('  ok  the dialog leaves out what needs a session');

const tools = (set) => [...set].filter(c => /^btn-/.test(c));
const unsorted = tools(live).filter(c => !SHARED.includes(c) && !(c in LIVE_ONLY));
assert.deepStrictEqual(unsorted, [],
    'every tool in the live composer is in SHARED or LIVE_ONLY in test/composer-parity.test.js');
const extra = tools(dialog).filter(c => !SHARED.includes(c));
assert.deepStrictEqual(extra, [],
    'every tool in the dialog\'s composer is one the live composer has (SHARED)');
console.log('  ok  no tool is in one composer and unaccounted for in the other');
