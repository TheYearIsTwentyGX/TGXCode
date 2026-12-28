'use strict';

// An agent's input into the preview, without the user's keyboard
// (app/preview-input.js): how a CDP key becomes Electron's events, and how the
// window keeps its focus through a click.
//
// Chromium's half — that a press focuses the guest, that a key sent through a
// guest's debugger lands in the composer — was measured on a real Electron and is
// written down there. This holds what is ours: the window's page is a stub with
// just enough DOM for the focus to be taken and given back.

const assert = require('assert');
const vm = require('vm');
const { keyEvents, sendKey, holdFocus, takeBackKey } = require('../app/preview-input');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const tick = (ms = 10) => new Promise(r => setTimeout(r, ms));

/** The window: a composer with the focus, and a guest beside it. */
function fakeShell() {
    const listeners = [];
    const heard = [];
    const page = {
        MessageChannel, setTimeout, Promise, getSelection: () => null,
        addEventListener: (t, fn) => listeners.unshift([t, fn]),   // capture: ahead of the app's
        removeEventListener: (t, fn) => {
            const i = listeners.findIndex(([a, b]) => a === t && b === fn);
            if (i >= 0) listeners.splice(i, 1);
        },
        focus() {},
    };
    page.window = page;
    const fire = (type, target, relatedTarget = null) => {
        let stopped = false;
        const e = { type, target, relatedTarget, stopImmediatePropagation: () => { stopped = true; } };
        for (const [t, fn] of [...listeners]) if (t === type && !stopped) fn(e);
    };
    let focused = true;
    const el = (name) => ({
        name, isConnected: true, isContentEditable: false,
        focus() { page.document.activeElement = this; focused = true; fire('focus', this); },
        blur() { page.document.activeElement = page.document.body; },
    });
    const body = el('body');
    const composer = el('composer');
    const guest = Object.assign(el('guest'), { getWebContentsId: () => 7 });
    page.document = { body, activeElement: composer, hasFocus: () => focused, querySelectorAll: () => [guest] };
    for (const t of ['blur', 'focusout', 'focus']) listeners.push([t, () => heard.push(t)]);
    const ctx = vm.createContext(page);
    const win = vm.runInContext('window = globalThis', ctx);
    const typed = [];
    return {
        page, composer, guest, heard, typed, listeners,
        active: () => page.document.activeElement.name,
        /** What Chromium does to the window when the guest is pressed. */
        steal() {
            const was = page.document.activeElement;
            page.document.activeElement = guest;
            focused = false;
            fire('focusout', was); fire('blur', was); fire('blur', win);
        },
        wc: {
            executeJavaScript: async (code) => vm.runInContext(code, ctx),
            sendInputEvent: (e) => typed.push(`${e.type} ${e.keyCode} in ${page.document.activeElement.name}`),
            insertText: async (t) => { typed.push(`text ${t}`); },
        },
    };
}

(async () => {
    const short = (p) => (keyEvents(p) || ['none']).map(e => e.keyCode ? `${e.type} ${[...e.modifiers, e.keyCode].join('+')}` : e);
    assert.deepStrictEqual(short({ type: 'keyDown', key: 'a', text: 'a' }), ['keyDown a', 'char a']);
    assert.deepStrictEqual(short({ type: 'keyUp', key: 'a' }), ['keyUp a']);
    assert.deepStrictEqual(short({ type: 'keyDown', key: 'Z', text: 'Z' }), ['keyDown shift+Z', 'char shift+Z'],
        'without Shift the page would read a `z`');
    assert.deepStrictEqual(short({ type: 'keyDown', key: 'Enter', text: '\r' }), ['keyDown Enter', 'char Enter']);
    assert.deepStrictEqual(short({ type: 'rawKeyDown', key: 'a', modifiers: 2 }), ['keyDown control+a']);
    assert.deepStrictEqual(short({ type: 'rawKeyDown', key: 'ArrowLeft', modifiers: 8 }), ['keyDown shift+Left']);
    assert.deepStrictEqual(short({ type: 'keyDown', key: ' ', text: ' ' }), ['keyDown Space', 'char Space']);
    assert.deepStrictEqual(short({ type: 'rawKeyDown', key: '+', isKeypad: true }), ['keyDown iskeypad+numadd']);
    assert.strictEqual(keyEvents({ type: 'rawKeyDown', key: 'Unidentified' }), null);
    assert.ok(keyEvents({ type: 'rawKeyDown', key: 'w', modifiers: 2 })[0].skipIfUnhandled,
        'an agent\'s Ctrl+W must not reach the window\'s own shortcuts');
    assert.throws(() => sendKey({ sendInputEvent() {} }, { type: 'rawKeyDown', key: 'Unidentified' }), /cannot be sent/);
    ok('a CDP key becomes the events Electron types it with');

    const wc = { id: 7 };
    let s = fakeShell();
    let release = await holdFocus(s.wc, wc);
    s.steal();
    assert.strictEqual(s.active(), 'guest');
    await tick();
    assert.strictEqual(s.active(), 'composer', 'given back at once, not when the page gets round to answering');
    await release();
    await tick();
    assert.deepStrictEqual(s.heard, [], 'the app\'s own focus and blur listeners hear none of it');
    assert.strictEqual(s.listeners.length, 3, 'and nothing is left behind');
    assert.ok(!('__tgxFocusHold' in s.page));
    s.composer.focus();
    assert.deepStrictEqual(s.heard, ['focus'], 'they hear the next real one');
    ok('a press gives the focus straight back, and the app does not notice');

    s = fakeShell();
    const first = await holdFocus(s.wc, wc);
    s.steal();
    const second = await holdFocus(s.wc, wc);   // a double click's second press, mid-steal
    await first();
    s.steal();
    await second();
    await tick();
    assert.strictEqual(s.active(), 'composer', 'the second press does not mistake the guest for where the user was');
    assert.ok(!('__tgxFocusHold' in s.page));
    ok('overlapping presses hold once and let go once');

    s = fakeShell();
    s.page.document.activeElement = s.guest;
    release = await holdFocus(s.wc, wc);
    await release();
    assert.strictEqual(s.active(), 'guest');
    assert.strictEqual(takeBackKey(wc, { type: 'keyDown', key: 'a' }), false);
    ok('a user who clicked into the page keeps it');

    s = fakeShell();
    assert.strictEqual(takeBackKey(wc, { type: 'keyDown', key: 'a' }), false, 'no press, so the key is the page\'s');
    release = await holdFocus(s.wc, wc);
    s.steal();
    assert.strictEqual(takeBackKey(wc, { type: 'keyDown', key: 'a' }), true);
    assert.strictEqual(takeBackKey(wc, { type: 'keyUp', key: 'a' }), true);
    assert.strictEqual(takeBackKey(wc, { type: 'keyDown', key: 'é' }), true);
    assert.strictEqual(takeBackKey(wc, { type: 'keyDown', key: 'v', control: true }), true);
    assert.strictEqual(takeBackKey({ id: 8 }, { type: 'keyDown', key: 'a' }), false, 'another guest\'s keys are its own');
    await tick();
    assert.deepStrictEqual(s.typed, ['keyDown a in composer', 'char a in composer', 'keyUp a in composer', 'text é', 'keyDown v in composer']);
    await release();
    assert.strictEqual(takeBackKey(wc, { type: 'keyDown', key: 'a' }), false);
    ok('a key typed in the moment of a press goes to the composer, in order');

    console.log(`\n${pass} preview-input checks passed`);
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
