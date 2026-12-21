'use strict';

// app/frame-guard.js: Electron 31's <webview> forwarder of will-frame-navigate
// reads `event.frame.processId`, which throws "Render frame was disposed" for an
// iframe whose cross-site navigation never committed, and the throw put up a
// modal error box. The guard hands that forwarder the ids instead of the frame;
// the backstop logs this one error and still shows every other.
//
// No Electron: an EventEmitter stands in for the guest, and its event's `frame`
// getter throws the way a disposed WebFrameMain does. The real thing was
// reproduced against Electron 31.7.7 with an iframe navigating to a 204 on
// another site and then within its own (see the commit that added this file).

const assert = require('assert');
const { EventEmitter } = require('events');
const { guardWillFrameNavigate, installBackstop, isDisposedFrameError, hasUpstreamFix, DISPOSED } = require('../app/frame-guard');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

// What Electron 31 emits: an event with a lazy `frame` getter, then
// url, isSameDocument, isMainFrame, processId, routingId.
function navEvent() {
    const event = { url: 'http://127.0.0.1:3000/same', isMainFrame: false, defaultPrevented: false, frameReads: 0 };
    event.preventDefault = function () { this.defaultPrevented = true; };
    Object.defineProperty(event, 'frame', {
        get() { this.frameReads++; throw new Error(DISPOSED); },
    });
    return event;
}
const emitNav = (guest, event) => guest.emit('will-frame-navigate', event, event.url, false, event.isMainFrame, 6, 5);

// Electron's forwarder, as guest-view-manager.ts writes it in 31.
function electronsForwarder(sent) {
    return function (event) {
        sent.push({ url: event.url, isMainFrame: event.isMainFrame,
            frameProcessId: event.frame.processId, frameRoutingId: event.frame.routingId });
    };
}

{
    const guest = new EventEmitter();
    const sent = [];
    guest.on('will-frame-navigate', electronsForwarder(sent));
    assert.throws(() => emitNav(guest, navEvent()), /Render frame was disposed/);
    ok('unguarded, the forwarder throws on a disposed frame (the bug)');
}

{
    const guest = new EventEmitter();
    const sent = [];
    guest.on('will-frame-navigate', electronsForwarder(sent));
    assert.strictEqual(guardWillFrameNavigate(guest, '31.7.7'), 1);
    const event = navEvent();
    emitNav(guest, event);
    assert.deepStrictEqual(sent, [{ url: event.url, isMainFrame: false, frameProcessId: 6, frameRoutingId: 5 }]);
    assert.strictEqual(event.frameReads, 0, 'the real frame getter is never read');
    ok('guarded, the forwarder gets the ids from the emit and never touches the frame');
}

{
    const guest = new EventEmitter();
    guest.on('will-frame-navigate', (event) => event.preventDefault());
    guardWillFrameNavigate(guest, '31.7.7');
    const event = navEvent();
    emitNav(guest, event);
    assert.strictEqual(event.defaultPrevented, true);
    ok('the event a guarded listener gets still prevents the real one');
}

{
    const guest = new EventEmitter();
    guardWillFrameNavigate(guest, '31.7.7');
    let seen = 0;
    guest.on('will-frame-navigate', (event) => { assert.throws(() => event.frame, /disposed/); seen++; });
    emitNav(guest, navEvent());
    assert.strictEqual(seen, 1);
    ok('a listener added after the guard is left alone');
}

{
    const guest = new EventEmitter();
    const sent = [];
    guest.on('will-frame-navigate', electronsForwarder(sent));
    assert.strictEqual(guardWillFrameNavigate(guest, '33.1.0'), 0);
    assert.throws(() => emitNav(guest, navEvent()), /disposed/);
    ok('a no-op from Electron 33.1.0, which fixed the forwarder itself');
}

{
    // #44209 reached 33-x-y after 33.0.0 shipped, so 33.0.x still has the bug.
    for (const v of ['31.7.7', '32.3.3', '33.0.0', '33.0.2']) assert.ok(!hasUpstreamFix(v), v);
    for (const v of ['33.1.0', '33.4.11', '34.0.0', '45.8.2']) assert.ok(hasUpstreamFix(v), v);
    const guest = new EventEmitter();
    guest.on('will-frame-navigate', () => {});
    assert.strictEqual(guardWillFrameNavigate(guest, '33.0.2'), 1);
    ok('still on for 33.0.x, which shipped before the backport');
}

{
    const guest = new EventEmitter();
    let frameSeen;
    guest.on('will-frame-navigate', (event) => { frameSeen = Object.getOwnPropertyDescriptor(event, 'frame'); });
    guardWillFrameNavigate(guest, '31.7.7');
    guest.emit('will-frame-navigate', navEvent(), 'u', false, true);   // no ids
    assert.ok(frameSeen && frameSeen.get, 'the listener got the untouched event');
    ok('an emit without numeric ids passes the event through as it came');
}

{
    const guest = new EventEmitter();
    guest.isDestroyed = () => true;
    guest.on('will-frame-navigate', () => {});
    assert.strictEqual(guardWillFrameNavigate(guest, '31.7.7'), 0);
    ok('a guest already destroyed is not touched');
}

{
    const proc = new EventEmitter();
    const logged = [];
    const boxes = [];
    installBackstop({ proc, log: (l) => logged.push(l), showErrorBox: (t, b) => boxes.push([t, b]) });

    const disposed = new Error(DISPOSED);
    proc.emit('uncaughtException', disposed);
    assert.strictEqual(boxes.length, 0);
    assert.match(logged[0], /^ignored uncaught exception: Error: Render frame was disposed/);
    ok('the backstop logs the disposed-frame error and shows nothing');

    const other = new TypeError('something else entirely');
    proc.emit('uncaughtException', other);
    assert.strictEqual(boxes.length, 1);
    assert.strictEqual(boxes[0][0], 'A JavaScript error occurred in the main process');
    assert.ok(boxes[0][1].startsWith('Uncaught Exception:\nTypeError: something else entirely'));
    assert.match(logged[1], /^uncaught exception: TypeError/);
    ok('any other uncaught exception still gets Electron\'s dialog, and is logged');
}

assert.strictEqual(isDisposedFrameError(null), false);
assert.strictEqual(isDisposedFrameError(new Error('Render frame was disposed before WebFrameMain could be accessed')), true);
ok('isDisposedFrameError matches only that message');

console.log(`frame-guard: ${pass} passed`);
