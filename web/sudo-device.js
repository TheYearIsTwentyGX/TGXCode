// This window's key to the saved sudo password — bridge/sudo-vault.js.
//
// The bridge keeps the password only as ciphertext; the key that opens it lives
// here, in this module's closure, and nowhere else. Agents run as you and can read
// everything TGXCode writes down, including the bridge token — but not this
// page's memory, so this key is the thing that makes "approve" mean you.
//
// **It never leaves this module except in one request header, to this page's own
// origin.** Not in `state` (which other code serialises and logs), not in
// localStorage or sessionStorage (both are files on disk, and a WSL agent can read
// the Windows side's), not in a URL, a DOM attribute, a toast, a postMessage, or
// the service worker (web/sw.js has no fetch handler, so no request passes through
// it). The preview pane cannot reach it: its pages are always on another origin
// (web/preview.js picks the other loopback name), so a script there has no handle
// on this document. Nothing exports the key; callers get `approve` and `link`, which
// attach it themselves.
//
// A reload loses it, and that is the point: the price of a key nothing on disk can
// rebuild is typing the password once more after one.

import { HEADERS, httpError } from './api.js';

/** @type {{id: string, key: string}|null} */
let held = null;

/** Whether this window can approve with the saved password. */
export function hasSudoDevice() { return held !== null; }

/** The id of this window's device, for "This window" in Settings. Not secret. */
export function sudoDeviceId() { return held ? held.id : null; }

/** Keep the key the bridge just made for this window. */
export function adoptSudoDevice(device, key) {
    if (device && typeof device.id === 'string' && typeof key === 'string') held = { id: device.id, key };
}

export function dropSudoDevice() { held = null; }

/**
 * The device list changed: if this window's entry is no longer in it (forgotten,
 * or dropped because sudo turned the password down), its key opens nothing.
 */
export function syncSudoDevices(devices) {
    if (held && Array.isArray(devices) && !devices.some(d => d.id === held.id)) held = null;
}

async function withKey(path) {
    if (!held) throw Object.assign(new Error('this window has no saved password'), { status: 401 });
    const r = await fetch(path, {
        method: 'POST',
        headers: { ...HEADERS, 'X-TGXCode-Sudo-Device': `${held.id}.${held.key}` },
        body: '{}',
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
        // The bridge does not know this key (forgotten, or the password went
        // stale): drop it, so the next card asks for the password instead.
        if (r.status === 401 && data.device === 'unknown') held = null;
        throw httpError(r.status, data);
    }
    return data;
}

/** Approve a sudo ask with the saved password. */
export function approveSudo(askId) {
    return withKey(`/api/sudo/${encodeURIComponent(askId)}/approve`);
}

/** Start linking a phone: `{code, expiresAt}`. */
export function linkSudoPhone() {
    return withKey('/api/sudo/devices/link');
}
