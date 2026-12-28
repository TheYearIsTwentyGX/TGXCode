'use strict';

// An agent's input into a preview guest, without taking the user's keyboard.
//
// The user is often typing in the composer while an agent works the page beside
// it, so nothing an agent does may move the keyboard. Chromium gets in the way of
// that twice, both measured on Electron 45:
//
//  - **Keys go to whatever has the focus, not to the page they were sent to.** An
//    `Input.dispatchKeyEvent` or `Input.insertText` on a guest's debugger is
//    routed to the focused WebContents, so with the user in the composer the
//    agent's text lands *in the composer*. This used to be solved by focusing the
//    `<webview>` before every keystroke, which is the bug this file replaces.
//    Electron's own sendInputEvent and insertText go to the guest's widget
//    directly and ask nothing of the focus, so keys are sent that way.
//
//  - **A mouse press focuses the page it lands on**, in the browser process,
//    whichever API sends it. That cannot be stopped, so it is undone: the window
//    is told a press is coming, remembers what has the focus, and puts it back
//    (holdFocus). While it does, its own focus and blur listeners are not told,
//    because an address bar that resets or a rename that commits on blur would
//    otherwise do so on every click an agent makes. (A listener on `window`
//    itself was there first and still hears it; those in web/ look at
//    window.__tgxFocusHold.) That leaves about a millisecond in which the page
//    has the keyboard, and a key the user types in it is taken back from the page
//    and given to the window (takeBackKey).
//
// The page believes it is focused throughout: app/preview-cdp.js turns on focus
// emulation when it attaches, so `:focus` applies and document.hasFocus() is true.
//
// No require of electron, so test/preview-input.test.js can drive it.

// Electron's names for the keys whose DOM `key` it does not accept as it is.
const KEY_NAMES = {
    ' ': 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
    '\r': 'Enter', '\n': 'Enter',
};
const NAMED = new Set(['Enter', 'Tab', 'Backspace', 'Delete', 'Insert', 'Escape', 'Home', 'End',
    'PageUp', 'PageDown', 'Shift', 'Control', 'Alt', 'Meta', 'AltGr', 'CapsLock', 'NumLock',
    'ScrollLock', 'PrintScreen']);
const KEYPAD = { '+': 'numadd', '-': 'numsub', '*': 'nummult', '/': 'numdiv', '.': 'numdec' };
const MODIFIERS = [[1, 'alt'], [2, 'control'], [4, 'meta'], [8, 'shift']];

function keyCodeOf(key) {
    if (typeof key !== 'string' || !key) return null;
    if (KEY_NAMES[key]) return KEY_NAMES[key];
    if (NAMED.has(key) || /^F([1-9]|1\d|2[0-4])$/.test(key)) return key;
    return /^[\x21-\x7e]$/.test(key) ? key : null;
}

/**
 * The sendInputEvent events for one CDP `Input.dispatchKeyEvent`, or null for a
 * key Electron has no name for. CDP's `keyDown` with `text` is a key press and
 * the character it types, which Electron takes as two events.
 */
function keyEvents(params) {
    const { type, text } = params;
    const modifiers = MODIFIERS.filter(([bit]) => (params.modifiers || 0) & bit).map(([, name]) => name);
    if (params.isKeypad) modifiers.push('iskeypad');
    if (params.autoRepeat) modifiers.push('isautorepeat');
    if (params.location === 1) modifiers.push('left');
    if (params.location === 2) modifiers.push('right');
    // skipIfUnhandled is what CDP does too: without it a key the page ignores is
    // offered to the window's own shortcuts, and an agent's Ctrl+W is the user's.
    // Such a key raises no before-input-event either, which is how takeBackKey
    // knows that the ones it hears are the user's.
    const event = (t, keyCode) => ({ type: t, keyCode, modifiers, skipIfUnhandled: true });
    const out = [];
    if (type !== 'char') {
        const pad = params.isKeypad && (/^\d$/.test(params.key) ? `num${params.key}` : KEYPAD[params.key]);
        const code = pad || keyCodeOf(params.key);
        if (!code) return null;
        // Electron works out `key` from the key and the modifiers, so a capital
        // needs the Shift that a keyboard would have had down for it. Playwright's
        // type() does not press one.
        if (/^[A-Z]$/.test(code) && !modifiers.includes('shift')) modifiers.push('shift');
        out.push(event(type === 'keyUp' ? 'keyUp' : 'keyDown', code));
    }
    if (text && (type === 'keyDown' || type === 'char')) {
        const code = keyCodeOf(text);
        if (!code) return null;
        out.push(event('char', code));
    }
    return out;
}

/** Send one CDP key event to a guest, wherever the keyboard is. Throws for a key it cannot send. */
function sendKey(wc, params) {
    const events = keyEvents(params);
    if (!events) throw new Error(`TGXCode: the key ${JSON.stringify(params.key || params.text || '')} cannot be sent to the preview`);
    for (const e of events) wc.sendInputEvent(e);
}

// ── the window's side of a press ─────────────────────────────────────────
// Both run in the window's own page, by toString(), so they close over nothing.

/** Remember what has the focus. False when there is nothing to hold: the user is in the guest already. */
function armInPage(id) {
    if (window.__tgxFocusHold) {
        window.__tgxFocusHold.count++;
        window.__tgxFocusHold.ending = false;
        return true;
    }
    const guest = [...document.querySelectorAll('webview')].find((el) => {
        try { return el.getWebContentsId() === id; } catch { return false; }
    });
    const was = document.activeElement;
    if (!guest || was === guest) return false;
    const sel = was && was.isContentEditable ? getSelection() : null;
    const range = sel && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;

    const restore = () => {
        if (document.activeElement !== guest) return;
        if (was && was !== document.body && was.isConnected) {
            was.focus({ preventScroll: true });
            if (range) { sel.removeAllRanges(); sel.addRange(range); }
        } else {
            guest.blur();
            window.focus();
        }
    };
    const had = document.hasFocus();
    const held = {
        count: 1,
        ending: false,
        restore,
        release() {
            restore();
            if (--held.count > 0) return;
            // The window hears it has the focus again a moment after it is given
            // back, and that is part of the same flicker. Listen until it has.
            if (!had || document.hasFocus()) { held.end(); return; }
            held.ending = true;
            setTimeout(() => { if (held.ending) held.end(); }, 250);
        },
        end() {
            for (const t of types) window.removeEventListener(t, hush, true);
            soon.port1.close();
            if (window.__tgxFocusHold === held) delete window.__tgxFocusHold;
        },
    };
    // Not a timer: a page that has just lost the focus has its timers throttled.
    // And not inside the blur itself, where Chromium has not finished moving it.
    const soon = new MessageChannel();
    soon.port1.onmessage = () => { if (held.ending && document.hasFocus()) held.end(); else restore(); };
    const types = ['blur', 'focusout', 'focus', 'focusin'];
    const hush = (e) => {
        // The user moving to another field in this window is still theirs to hear.
        const other = e.relatedTarget;
        if (![window, document, was, guest].includes(e.target)) return;
        if (other && other !== guest && other !== was) return;
        e.stopImmediatePropagation();
        if (e.type === 'blur' || held.ending) soon.port2.postMessage(0);
    };
    for (const t of types) window.addEventListener(t, hush, true);
    window.__tgxFocusHold = held;
    return true;
}

/** Put the focus back now, if the press has moved it. */
function restoreInPage() {
    if (window.__tgxFocusHold) window.__tgxFocusHold.restore();
}

/** The press is over: put the focus back if it is still in the guest, and let go. */
function releaseInPage() {
    if (window.__tgxFocusHold) window.__tgxFocusHold.release();
}

// ── the shell's side of it ───────────────────────────────────────────────

// A press is answered once the page has handled it, and a page that opens an
// alert() from it may not answer for minutes. The window is not held that long.
const HOLD_MS = 1000;

const holds = new Map();   // guest webContents id -> {shell, count, turn}

const run = (shell, fn, arg = '') => shell.executeJavaScript(`(${fn})(${arg})`).catch(() => false);

/**
 * Hold `shell`'s focus through a press into the guest `wc`. Resolves once the
 * window is ready for it, with the function to call when the press is answered.
 */
async function holdFocus(shell, wc) {
    if (!Number.isInteger(wc.id) || !await run(shell, armInPage, wc.id)) return async () => {};
    const hold = holds.get(wc.id) || { shell, count: 0, turn: Promise.resolve() };
    hold.count++;
    holds.set(wc.id, hold);
    let done = null;
    const release = () => {
        done = done || run(shell, releaseInPage).then(() => {
            if (--hold.count <= 0 && holds.get(wc.id) === hold) holds.delete(wc.id);
        });
        return done;
    };
    const timer = setTimeout(release, HOLD_MS);
    return () => { clearTimeout(timer); return release(); };
}

/**
 * A key has reached a guest (its `before-input-event`). True when the user typed
 * it for the window and a press had the focus for that moment: the caller keeps
 * it from the page, and it is typed into the window instead.
 */
function takeBackKey(wc, input) {
    const hold = holds.get(wc.id);
    if (!hold) return false;
    const { shell } = hold;
    hold.turn = hold.turn.then(() => run(shell, restoreInPage)).then(() => {
        const key = input.key || '';
        const chord = input.control || input.meta || input.alt;
        const typed = input.type === 'keyDown' && !chord && (key === 'Enter' ? '\r' : [...key].length === 1 ? key : '');
        const events = keyEvents({
            type: input.type,
            key,
            text: typed || undefined,
            modifiers: (input.alt ? 1 : 0) | (input.control ? 2 : 0) | (input.meta ? 4 : 0) | (input.shift ? 8 : 0),
            autoRepeat: input.isAutoRepeat,
            isKeypad: input.location === 3,
        });
        // The window's shortcuts are the user's to use, so these may reach them.
        if (events) for (const e of events) shell.sendInputEvent({ ...e, skipIfUnhandled: false });
        else if (typed) return shell.insertText(typed);   // é, or anything else off the ASCII keys
    }).catch(() => {});
    return true;
}

module.exports = { keyEvents, sendKey, holdFocus, takeBackKey, armInPage, releaseInPage, HOLD_MS };
