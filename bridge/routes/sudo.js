'use strict';

// Sudo approval: the askpass helper's ask, and the user's answer to it. The
// design, what was measured and the threat model are in bridge/sudo.js; the
// saved password, and why approving with it needs a device's own key rather than
// the bridge token, in bridge/sudo-vault.js.
//
//   POST /api/sudo/ask              the helper, authenticated by its session key —
//                                   *not* by the bridge token, which the helper never
//                                   has. Answered only once the user has. Reached
//                                   from server.js's request handler ahead of the
//                                   token check, which is why it is `helperAsk` and
//                                   not in `handle`.
//   GET  /api/sudo                  what is waiting, the settings, and the devices
//                                   that can approve.
//   POST /api/sudo/:id/answer       {password, remember?, label?} — the password
//                                   typed into the card. This machine only.
//   POST /api/sudo/:id/approve      the saved password, opened with the key in
//                                   `X-TGXCode-Sudo-Device`. A remote caller only
//                                   while `sudo.allowRemote` is on.
//   POST /api/sudo/:id/deny         from anywhere: refusing grants nothing.
//   POST /api/sudo/devices          {password, label} — save it for this window.
//                                   This machine only; sudo checks it first.
//   POST /api/sudo/devices/link     a window starting to link a phone: its own key
//                                   in the header, a one-time code back. This
//                                   machine only, `allowRemote` on.
//   POST /api/sudo/devices/claim    {code, label} — the phone redeeming that code.
//                                   Refused to a remote caller over plain HTTP:
//                                   its response carries the key.
//   POST /api/sudo/devices/:id/check  does the key in the header open this
//                                   device? Opens nothing for anyone, and counts
//                                   a wrong key exactly as approve does.
//   DELETE /api/sudo/devices[/:id]  forget one device, or all. From anywhere.
//
// A password is read from a request body only on this machine, and handed to the
// waiting helper's response or sealed into the vault; it is not logged,
// broadcast, or echoed in an error. A device key is read from one header, used,
// and dropped: never logged, never stored, never in a response but the one that
// made it.

const { NEXT, readJson, send } = require('../http');
const auth = require('../auth');
const { KEY_HEADER, keySession, readAsk } = require('../sudo');
const { Refusals, verifyPassword, parseDeviceHeader, passwordProblem } = require('../sudo-vault');

const DEVICE_HEADER = 'x-tgxcode-sudo-device';

let prefs = null;
let pool = null;
let sudoAsks = null;
let vault = null;
let procRoot = '/proc';
let verify = verifyPassword;
// Typed passwords sudo turned down: three in five minutes, then a pause, so a run
// of typos cannot trip pam_faillock and lock the account.
let wrongPasswords = new Refusals({ max: 3, windowMs: 5 * 60_000 });
// Device keys that did not open their entry. Per device id; five in ten minutes
// locks that device for the rest of the window. A 256-bit key is not guessable
// anyway — this is so that trying is visible.
let wrongKeys = new Refusals({ max: 5, windowMs: 10 * 60_000 });

function init(deps) {
    ({ prefs, pool, sudoAsks } = deps);
    vault = deps.sudoVault || null;
    if (deps.sudoProcRoot) procRoot = deps.sudoProcRoot;
    if (deps.verifyPassword) verify = deps.verifyPassword;
    if (deps.now) {
        wrongPasswords = new Refusals({ max: 3, windowMs: 5 * 60_000, now: deps.now });
        wrongKeys = new Refusals({ max: 5, windowMs: 10 * 60_000, now: deps.now });
    }
}

function settings() {
    try {
        const s = prefs.forCwd().sudo || {};
        return { enabled: s.enabled === true, allowRemote: s.allowRemote === true };
    } catch { return { enabled: false, allowRemote: false }; }
}

/** The devices, with what has been refused of each. No key, no ciphertext. */
function devices() {
    if (!vault) return [];
    return vault.list().map(d => ({
        ...d,
        refusedKeys: wrongKeys.count(d.id),
        lockedUntil: wrongKeys.blocked(d.id) || null,
    }));
}

/** What `GET /api/sudo` and the `sudo-devices` event carry about the vault. */
function vaultState() {
    return { version: vault ? vault.version : 0, saved: !!(vault && vault.saved), devices: devices(),
        linkPending: vault ? vault.linkPending() : null };
}

/**
 * The helper asking. Holds the response open until the ask is settled, and
 * cancels the ask if the helper hangs up first — which is what a stopped Bash
 * call looks like from here.
 */
async function helperAsk(req, res, who) {
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
    if (who.remote) return send(res, 403, { error: 'local callers only', remote: true });
    if (!settings().enabled) {
        return send(res, 403, { error: 'sudo approval is switched off in TGXCode Settings › Sudo' });
    }
    const key = String(req.headers[KEY_HEADER] || '');
    const sessionId = keySession(auth.current(), key);
    if (!sessionId) return send(res, 401, { error: 'not a TGXCode session key' });

    let body;
    try { body = await readJson(req); } catch (err) { return send(res, 400, { error: err.message }); }
    let info;
    try { info = readAsk(Number(body && body.pid), key, { procRoot }); } catch (err) {
        return send(res, err.status || 403, { error: err.message });
    }
    // Nobody to ask: the same rule a permission prompt follows, and the same
    // reason — an unattended run would otherwise sit until its Bash call timed out.
    if (pool && pool.hasViewer && !pool.hasViewer(sessionId)) {
        return send(res, 200, { denied: true, reason: 'nobody is watching TGXCode to approve it' });
    }

    let settled = false;
    const ask = sudoAsks.open(sessionId, info, (result) => {
        settled = true;
        if (!res.writableEnded && !res.destroyed) send(res, 200, result);
    });
    res.on('close', () => { if (!settled) sudoAsks.cancel(ask.id, 'sudo exited'); });
}

const GONE = { error: 'that sudo ask was already answered or has gone' };
const REMOTE_PASSWORD = 'a password is never accepted from off this machine. Link this phone in '
    + 'Settings › Sudo on the computer, and approve with it';

/**
 * Ask sudo whether a typed password is right, minding the pause. `null` when it
 * is, else the response to send.
 */
async function checkPassword(password) {
    const until = wrongPasswords.blocked('typed');
    if (until) {
        return [429, { error: 'sudo turned down three passwords in five minutes; wait a few minutes '
            + 'before trying again', retryAfter: until }];
    }
    const verdict = await verify(password);
    if (verdict === 'ok') { wrongPasswords.clear('typed'); return null; }
    if (verdict === 'wrong') {
        const n = wrongPasswords.fail('typed');
        console.log(`[tgxcode] sudo: a password was not accepted (${n} in five minutes)`);
        return [422, { error: 'sudo did not accept that password', wrong: true }];
    }
    if (verdict === 'unavailable') return [503, { error: 'sudo is not installed here' }];
    return [504, { error: 'sudo did not answer in time' }];
}

/**
 * The device key a request carries: `{id, key}`, or the response to send. A key
 * that does not open its entry is counted, logged by count and id, and five of
 * them lock that device for a while — without ever writing the key down.
 */
function deviceFrom(req) {
    const parsed = parseDeviceHeader(req.headers[DEVICE_HEADER]);
    if (!parsed) {
        return { refusal: [401, { error: 'approving needs this device\'s key — save your password in '
            + 'Settings › Sudo, or type it', device: 'missing' }] };
    }
    const until = wrongKeys.blocked(parsed.id);
    if (until) {
        parsed.key.fill(0);
        return { refusal: [429, { error: 'this device is locked after five wrong keys in ten minutes',
            device: 'locked', retryAfter: until }] };
    }
    return { device: parsed };
}

function keyRefused(id) {
    const n = wrongKeys.fail(id);
    console.log(`[tgxcode] sudo: refused a device key for ${id} (${n} in ten minutes)`);
    if (n === 5) console.log(`[tgxcode] sudo: device ${id} locked for ten minutes`);
    if (vault) vault.notify();
    return [401, { error: 'this device\'s key does not open a saved password — forget it here, and '
        + 'save or link again', device: 'unknown' }];
}

async function handleDevices(req, res, seg, who) {
    const sub = seg[3];
    if (!vault) return send(res, 503, { error: 'no vault' });

    if (req.method === 'DELETE' && seg.length === 3) {
        return send(res, 200, { ok: true, dropped: vault.dropAll() });
    }
    if (req.method === 'DELETE' && seg.length === 4) {
        return vault.drop(sub) ? send(res, 200, { ok: true }) : send(res, 404, { error: 'no such device' });
    }
    if (req.method !== 'POST') return NEXT;

    if (seg.length === 3) {
        // Save for this window. The password is checked by sudo before anything is
        // written, so a typo cannot become a saved password that fails later.
        if (who.remote) return send(res, 403, { error: REMOTE_PASSWORD, remote: true });
        let body;
        try { body = await readJson(req); } catch (err) { return send(res, 400, { error: err.message }); }
        const password = body && body.password;
        const p = passwordProblem(password);
        if (p) return send(res, 400, { error: p });
        const refused = await checkPassword(password);
        if (refused) return send(res, ...refused);
        const made = vault.addWindow(password, body.label);
        return send(res, 201, { device: made.device, key: made.key });
    }

    if (sub === 'link' && seg.length === 4) {
        // A window that holds a key starting to link a phone. Local, and only with
        // the phone switch on: there is no other use for a linked phone.
        if (who.remote) return send(res, 403, { error: 'a phone is linked from the computer', remote: true });
        if (!settings().allowRemote) {
            return send(res, 403, { error: 'turn on Settings › Sudo › Let a linked phone approve first' });
        }
        const { device, refusal } = deviceFrom(req);
        if (refusal) return send(res, ...refusal);
        let link;
        try { link = vault.startLink(device.id, device.key); } catch (err) {
            return send(res, err.status || 500, { error: err.message });
        } finally { device.key.fill(0); }
        if (!link) return send(res, ...keyRefused(device.id));
        vault.notify();
        return send(res, 200, link);
    }

    if (sub && seg[4] === 'check' && seg.length === 5) {
        // A phone that has just linked asking whether the key it stored works,
        // rather than finding out at the first real ask. The gate is approve's,
        // so it tells a remote caller nothing approve would not; and a wrong key
        // is counted against the same five-in-ten-minutes lock, so this is no
        // cheaper a place to guess than approve is.
        if (who.remote && !settings().allowRemote) {
            return send(res, 403, { error: 'phone approval is off — Settings › Sudo › Let a linked phone '
                + 'approve, on the computer', remote: true });
        }
        const { device, refusal } = deviceFrom(req);
        if (refusal) return send(res, ...refusal);
        if (device.id !== sub) {
            device.key.fill(0);
            return send(res, 400, { error: 'the key in the header is for another device', device: 'mismatch' });
        }
        const good = vault.check(device.id, device.key);
        device.key.fill(0);
        if (!good) return send(res, ...keyRefused(device.id));
        return send(res, 200, { ok: true });
    }

    if (sub === 'claim' && seg.length === 4) {
        if (!settings().allowRemote) {
            return send(res, 403, { error: 'phone approval is off in Settings › Sudo on the computer' });
        }
        // The response carries the phone's key, so it does not go back over a
        // connection that arrived unencrypted. The rule /api/secrets applies to a
        // remote answer, and an accident guard like that one: `secure` is
        // X-Forwarded-Proto or a *.ts.net host, which a client could fake to
        // itself, not a handshake the bridge saw. Checked before the code is
        // read, so a refused claim neither spends the code nor counts as wrong.
        if (who.remote && !who.secure) {
            return send(res, 403, {
                error: 'this connection is not encrypted, so a device key cannot be sent over it — '
                    + 'connect over HTTPS and claim the code again',
                remote: true, secure: false,
            });
        }
        let body;
        try { body = await readJson(req); } catch (err) { return send(res, 400, { error: err.message }); }
        try {
            const made = vault.claim(body && body.code, body && body.label);
            console.log(`[tgxcode] sudo: linked a phone (${made.device.id})`);
            return send(res, 201, made);
        } catch (err) {
            console.log(`[tgxcode] sudo: a phone link code was refused${err.locked ? '; pending links voided' : ''}`);
            if (err.locked) vault.notify();
            return send(res, err.status || 403, { error: err.message, ...(err.locked ? { locked: true } : {}) });
        }
    }
    return NEXT;
}

async function handle(req, res, url, pathname, seg, who) {
    if (seg[1] !== 'sudo') return NEXT;

    if (pathname === '/api/sudo' && req.method === 'GET') {
        return send(res, 200, { ...settings(), ...vaultState(), asks: sudoAsks.list() });
    }

    if (seg[2] === 'devices') return handleDevices(req, res, seg, who);

    const id = seg[2];
    const verb = seg[3];
    if (!id || seg.length !== 4 || req.method !== 'POST') return NEXT;

    if (verb === 'deny') {
        if (!sudoAsks.get(id)) return send(res, 409, GONE);
        sudoAsks.deny(id, 'denied');
        return send(res, 200, { ok: true });
    }

    if (verb === 'approve') {
        if (who.remote && !settings().allowRemote) {
            return send(res, 403, { error: 'phone approval is off — Settings › Sudo › Let a linked phone '
                + 'approve, on the computer', remote: true });
        }
        if (!sudoAsks.get(id)) return send(res, 409, GONE);
        const { device, refusal } = deviceFrom(req);
        if (refusal) return send(res, ...refusal);
        const opened = vault ? vault.open(device.id, device.key) : null;
        device.key.fill(0);
        if (!opened) return send(res, ...keyRefused(device.id));
        const password = opened.password.toString('utf8');
        opened.password.fill(0);
        sudoAsks.approve(id, password, { gen: opened.gen });
        vault.touch(device.id);
        return send(res, 200, { ok: true });
    }

    if (verb === 'answer') {
        // Typed. Never from off this machine, whatever the phone switch says: a
        // phone approves with its own key, and the password does not travel.
        if (who.remote) return send(res, 403, { error: REMOTE_PASSWORD, remote: true });
        let body;
        try { body = await readJson(req); } catch (err) { return send(res, 400, { error: err.message }); }
        const password = body && body.password;
        const p = passwordProblem(password);
        if (p) return send(res, 400, { error: p });
        if (!sudoAsks.get(id)) return send(res, 409, GONE);
        if (body.remember === true && vault) {
            // Checked by sudo *before* it reaches the waiting one, so a wrong
            // password costs none of that sudo's three tries, and the ask stays up.
            const refused = await checkPassword(password);
            if (refused) return send(res, ...refused);
            if (!sudoAsks.get(id)) return send(res, 409, GONE);
            const made = vault.addWindow(password, body.label);
            sudoAsks.approve(id, password, { gen: made.gen });
            return send(res, 200, { ok: true, device: made.device, key: made.key });
        }
        sudoAsks.approve(id, password);
        return send(res, 200, { ok: true });
    }

    return NEXT;
}

module.exports = { init, handle, helperAsk, settings, vaultState, DEVICE_HEADER };
