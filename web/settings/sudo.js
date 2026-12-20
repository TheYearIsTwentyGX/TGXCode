// Settings › Sudo, below its two switches: the saved password, the devices that
// can approve with it, and linking a phone. bridge/sudo-vault.js has the design.
//
// **No password and no key is ever in this component's state.** The save field
// is read once, into the request body, and emptied; the key that comes back goes
// straight to web/sudo-device.js, which is the only place it lives. The device
// list is ids, labels and dates. A link code is shown while it is good (five
// minutes) and dropped from state when it expires or the group goes away — it is
// a one-time code, not the key, but it is still the one thing between a phone
// and approving root.
//
// Linking is two deliberate steps on this computer: *Link a phone…* says what it
// grants, and only *Show a code* asks the bridge for one, with this window's
// key. Nothing a process holding the bridge token can do produces a code.
//
// Imports from app.js's world only through modules that do not read an app.js
// binding at load, for the reason web/settings/general.js gives.

import { html, useEffect, useRef, useState } from '../vendor/preact.js';
import { del, get, post } from '../api.js';
import { toast } from '../dom.js';
import { state } from '../state.js';
import { adoptSudoDevice, dropSudoDevice, hasSudoDevice, linkSudoPhone, sudoDeviceId } from '../sudo-device.js';

// The mounted panel's reload, so a `sudo-devices` event redraws it.
let reloadPanel = null;

/** A `sudo-devices` event: the list changed somewhere. */
export function sudoDevicesChanged() {
    if (reloadPanel) reloadPanel();
}

/** The panel, for the Sudo group's `status`. */
export function sudoPanel() {
    return html`<${SudoSaved} key="sudo-saved" />`;
}

const when = (t) => (t ? new Date(t).toLocaleString() : 'never');
const KIND = { window: 'Window', phone: 'Phone' };

function SudoSaved() {
    const [data, setData] = useState(null);
    const [error, setError] = useState(null);
    const [link, setLink] = useState(null);       // {code, expiresAt} while it is good
    const [linking, setLinking] = useState(false); // the confirm step is open
    const [now, setNow] = useState(Date.now());
    const [, bump] = useState(0);                  // this window's key came or went
    const desk = !state.remote;

    const load = () => get('/api/sudo')
        .then((d) => { setData(d); setError(null); })
        .catch((err) => setError(err.message));
    useEffect(() => {
        load();
        reloadPanel = () => { load(); bump(n => n + 1); };
        return () => { reloadPanel = null; };
    }, []);
    // The code's countdown, and its end.
    useEffect(() => {
        if (!link) return undefined;
        const t = setInterval(() => {
            const n = Date.now();
            setNow(n);
            if (n >= link.expiresAt) setLink(null);
        }, 1000);
        return () => clearInterval(t);
    }, [link]);

    if (!state.settings.data || !state.settings.data.sudo || state.settings.data.sudo.enabled !== true) {
        return null;
    }
    if (error) return html`<div class="settings-error">Could not read the saved sudo password: ${error}</div>`;
    if (!data) return html`<div class="settings-empty">Reading…</div>`;

    const mine = sudoDeviceId();
    const holds = hasSudoDevice() && data.devices.some(d => d.id === mine);
    const allowRemote = data.allowRemote === true;

    const save = async (input) => {
        const password = input.value;
        input.value = '';
        if (!password) { input.focus(); return; }
        try {
            const r = await post('/api/sudo/devices', {
                password, label: window.claudeShell ? 'Desktop app' : 'Browser on this computer',
            });
            adoptSudoDevice(r.device, r.key);
            toast('Saved. sudo accepted it; this window can approve with it now.', 'ok');
            load();
            bump(n => n + 1);
        } catch (err) {
            toast(err.status === 422 ? 'sudo did not accept that password.' : `Could not save: ${err.message}`,
                'error');
        }
    };
    const forget = async (id) => {
        try {
            await del(`/api/sudo/devices/${encodeURIComponent(id)}`);
            if (id === mine) dropSudoDevice();
            load();
            bump(n => n + 1);
        } catch (err) { toast(`Could not forget it: ${err.message}`, 'error'); }
    };
    const forgetAll = async () => {
        try {
            await del('/api/sudo/devices');
            dropSudoDevice();
            setLink(null);
            load();
            bump(n => n + 1);
        } catch (err) { toast(`Could not forget them: ${err.message}`, 'error'); }
    };
    const showCode = async () => {
        try {
            const r = await linkSudoPhone();
            setLink(r);
            setNow(Date.now());
            setLinking(false);
        } catch (err) {
            toast(`Could not start linking: ${err.message}`, 'error');
            if (!hasSudoDevice()) { load(); bump(n => n + 1); }
        }
    };

    const left = link ? Math.max(0, Math.round((link.expiresAt - now) / 1000)) : 0;
    const mmss = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;

    return html`<div class="sudo-saved">
        <h3 class="sudo-saved-title">Saved password</h3>
        <p class="settings-row-note">${'Save your password and a sudo card becomes '}<b>Hold to approve</b>${
            ' or Deny. It is kept encrypted, and the key that opens it is held only by this window (in '
            + 'memory, so a reload asks for the password once more) or by a phone you link. '}<b>${
            'Agents run as you and can read anything TGXCode stores, including its token — but not that key'}</b>${
            ', so they cannot approve for you. Approving still hands the password to the command the agent ran, '
            + 'so read the command before you hold.'}</p>

        ${holds
        ? html`<p class="settings-row-note sudo-this">This window can approve with the saved password.</p>`
        : desk
            ? html`<${SaveForm} onSave=${save} again=${data.saved} />`
            : html`<p class="settings-row-note">A password can only be saved at the computer.</p>`}

        ${data.devices.length ? html`<div class="sudo-devices">
            ${data.devices.map(d => html`<div key=${d.id} class="settings-row sudo-device">
                <div class="settings-row-text">
                    <div class="settings-row-label">${d.label}${' '}<span class="sudo-kind">${KIND[d.kind] || d.kind}</span>${
                        d.id === mine && holds ? html` <span class="sudo-mine">This window</span>` : null}</div>
                    <div class="settings-row-note">Saved ${when(d.createdAt)} · last approved ${when(d.lastUsedAt)}</div>
                    ${d.lockedUntil ? html`<div class="settings-row-warn">Locked until ${
                        new Date(d.lockedUntil).toLocaleTimeString()}: ${d.refusedKeys} wrong keys in ten minutes.</div>`
                        : d.refusedKeys ? html`<div class="settings-row-warn">${d.refusedKeys} wrong ${
                            d.refusedKeys === 1 ? 'key' : 'keys'} tried in the last ten minutes.</div>` : null}
                </div>
                <button class="btn small" type="button" onClick=${() => forget(d.id)}>Forget</button>
            </div>`)}
            <div class="sudo-device-actions">
                <button class="btn small sudo-forget-all" type="button" onClick=${forgetAll}>Forget everywhere</button>
            </div>
        </div>` : null}

        ${desk ? html`<div class="sudo-link">
            <h3 class="sudo-saved-title">Link a phone</h3>
            ${!allowRemote ? html`<p class="settings-row-note">Turn on <b>Let a linked phone approve</b> above to link one.</p>`
        : !holds ? html`<p class="settings-row-note">Save the password on this window first: a phone is linked from a
                window that holds the key.</p>`
            : link ? html`<div class="sudo-code-box">
                <div class="sudo-code" aria-label="Link code">${link.code}</div>
                <p class="settings-row-note">${'Type this into the TGXCode app on your phone (Settings › Sudo › '
                    + 'Link to this computer). It works once and expires in '}<b>${mmss}</b>.</p>
                <button class="btn small" type="button" onClick=${() => setLink(null)}>Hide</button>
            </div>`
                : linking ? html`<div class="sudo-confirm" role="group" aria-label="Confirm linking a phone">
                <p class="settings-row-note">${'A linked phone can approve sudo on this computer without the password '
                    + 'being sent to it: it gets a key of its own, and the bridge opens the saved password with it. '
                    + 'The key does cross the network once, when the phone redeems the code. Link only a phone that is '
                    + 'yours and locked.'}</p>
                <div class="perm-btns">
                    <button class="btn small primary" type="button" onClick=${showCode}>Show a code</button>
                    <button class="btn small" type="button" onClick=${() => setLinking(false)}>Cancel</button>
                </div>
            </div>`
                    : html`<button class="btn small" type="button" onClick=${() => setLinking(true)}>Link a phone…</button>`}
        </div>` : null}
    </div>`;
}

/** The password field. Its value lives only in the DOM until it is sent. */
function SaveForm({ onSave, again }) {
    const ref = useRef(null);
    return html`<form class="settings-row sudo-save" autocomplete="off"
        onSubmit=${(e) => { e.preventDefault(); onSave(ref.current); }}>
        <div class="settings-row-text">
            <div class="settings-row-label">${again ? 'Save it on this window too' : 'Save your password'}</div>
            <div class="settings-row-note">sudo checks it first; nothing is saved if it is wrong.</div>
            <div class="secret-form">
                <input ref=${ref} class="settings-text" type="password" autocomplete="off" spellcheck="false"
                    aria-label="Your password, for sudo" placeholder="Your password" />
                <button class="btn small primary" type="submit">Save</button>
            </div>
        </div>
    </form>`;
}
