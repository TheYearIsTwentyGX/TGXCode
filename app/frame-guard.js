'use strict';

// "Render frame was disposed before WebFrameMain could be accessed", in a modal
// error box, from a page in the browser preview.
//
// **The throw is Electron's, not ours.** For every `<webview>` guest, Electron
// 31's guest-view-manager registers a `will-frame-navigate` listener that
// forwards the event to the `<webview>` element, and it reads
// `event.frame.processId` to do it. `event.frame` is a WebFrameMain, which
// Electron 31 keys by frame-tree node, not by the RenderFrameHost it was made
// for. The first time a frame's `frame` is read during a cross-site navigation,
// the WebFrameMain is made for the *speculative* host that navigation created.
// If the navigation never commits (a 204, a download, or another navigation
// replacing it), the speculative host is deleted, and the WebFrameMain is marked
// disposed while the frame itself lives on. The frame's next navigation within
// its own site gets that disposed WebFrameMain back, the getter throws inside
// Electron's listener, and the throw escapes `emit` as an uncaught exception.
// Any dev page with an iframe can do this: an auth or payment iframe, a widget,
// an iframe that HMR re-points.
//
// Electron fixed it in 33.1.0 (electron/electron#43473 on main, backported to
// 33-x-y as #44209 after 33.0.0 had shipped): the forwarder reads the ids the
// event carries rather than the frame. The packaged shell is on a later major,
// where all of this is inert; it stays for a shell built before the upgrade.
// The ids are already here in 31, as
// the emit's fifth and sixth arguments, so `guardWillFrameNavigate` gives
// Electron's listener an event whose `frame` is just those two numbers. That is
// exactly what the forwarder needs, and never reading the real getter means
// this path never makes the stale WebFrameMain at all.
//
// `installBackstop` is for whatever else reads a frame late. It logs this one
// error and lets it go; every other uncaught exception still gets the dialog
// Electron would have shown, because a listener of ours silences Electron's.
//
// Pure, so a test can drive it with stand-ins for a WebContents and `process`.

const DISPOSED = 'Render frame was disposed before WebFrameMain could be accessed';
// electron/electron#43473 on main, #44209 on 33-x-y: in 33.1.0, not 33.0.0.
const FIXED_IN = [33, 1];

const isDisposedFrameError = (err) => Boolean(err && typeof err.message === 'string'
    && err.message.includes(DISPOSED));

/** Whether `version` (`process.versions.electron`) has the forwarder fixed. */
function hasUpstreamFix(version) {
    const [major, minor] = String(version || '').split('.').map(n => parseInt(n, 10) || 0);
    return major > FIXED_IN[0] || (major === FIXED_IN[0] && minor >= FIXED_IN[1]);
}

/**
 * Give a guest's `will-frame-navigate` listeners an event whose `frame` is the
 * ids from the emit, `{ processId, routingId }`, instead of a WebFrameMain.
 *
 * Call it once Electron has registered its own listener, which it does right
 * after `web-contents-created` returns, in the same tick: `process.nextTick` from
 * there is late enough. Only listeners present at the call are wrapped, and
 * those are Electron's: ours never listen for this event. A no-op on Electron
 * 33.1.0 and later, and for a call whose ids are not numbers.
 */
function guardWillFrameNavigate(contents, electronVersion) {
    if (hasUpstreamFix(electronVersion)) return 0;
    if (!contents || (contents.isDestroyed && contents.isDestroyed())) return 0;
    const listeners = contents.listeners('will-frame-navigate');
    for (const fn of listeners) {
        contents.removeListener('will-frame-navigate', fn);
        contents.on('will-frame-navigate', function guarded(event, ...rest) {
            const [, , , processId, routingId] = rest;
            if (typeof processId !== 'number' || typeof routingId !== 'number') {
                return fn.call(this, event, ...rest);
            }
            return fn.call(this, withPlainFrame(event, { processId, routingId }), ...rest);
        });
    }
    return listeners.length;
}

// Everything but `frame` comes from the real event, its methods still bound to it,
// so preventDefault keeps working.
function withPlainFrame(event, frame) {
    if (!event || typeof event !== 'object') return event;
    return new Proxy(event, {
        get(target, key) {
            if (key === 'frame') return frame;
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
}

/**
 * Swallow and log the disposed-frame error; show every other uncaught exception
 * the way Electron does. Electron's own handler stands down as soon as any other
 * `uncaughtException` listener exists, so this one has to put the dialog up
 * itself, with Electron's words.
 */
function installBackstop({ proc = process, log, showErrorBox }) {
    const handler = (err) => {
        const stack = (err && err.stack) || `${err && err.name}: ${err && err.message}`;
        if (isDisposedFrameError(err)) {
            log(`ignored uncaught exception: ${stack}`);
            return;
        }
        log(`uncaught exception: ${stack}`);
        showErrorBox('A JavaScript error occurred in the main process', `Uncaught Exception:\n${stack}`);
    };
    proc.on('uncaughtException', handler);
    return handler;
}

module.exports = { guardWillFrameNavigate, installBackstop, isDisposedFrameError, hasUpstreamFix, DISPOSED };
