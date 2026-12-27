// Settings → Bridge: whether this app runs the bridge that came with it or one from a
// git checkout, and changing that.
//
// Kept and carried out by the desktop shell (app/bridge-mode.js, app/bridge-deploy.js),
// for the reasons the Window card is: it is decided before there is a bridge to ask,
// and it is about which bridge there will be. Only drawn in a desktop app that can answer;
// an older one always runs a checkout.
//
// Changing it replaces the bridge this page came from, so on success the shell reloads
// the page, and nothing after the `await` in `go` is seen.

import { html, useEffect, useState } from '../vendor/preact.js';
import { settingTip } from './general.js';
import { state } from '../state.js';

const shell = () => window.claudeShell && window.claudeShell.bridgeMode;

export const bridgeModeAvailable = () => !!shell();

// One listener for the page's life, whichever card is on screen: the preload has no way
// to take one off, and Settings is opened and closed all day.
let onPush = null;
let listening = false;
function listen(fn) {
    onPush = fn;
    if (!listening) { listening = true; shell().onState((st) => { if (onPush) onPush(st); }); }
    return () => { if (onPush === fn) onPush = null; };
}

export function bridgeModeCard() {
    return html`<${BridgeGroup} key="bridge" />`;
}

const NOTE = 'Everything but this window — your sessions, the pages, the terminal — is served by the bridge. '
    + 'The one that comes with the app updates when the app does. A git checkout runs whatever is in it, '
    + 'which is what you want if you change TGXCode itself. Switching restarts the bridge; running sessions carry on.';

/** What is running, in a sentence. `state` is what the bridge says, `st` what the app was told. */
function nowText(st) {
    if (st.locked) return state.root ? `Running from ${state.root}.` : '';
    if (state.bundled !== (st.mode === 'bundled')) {
        return `Set to ${st.mode === 'bundled' ? 'the one that comes with the app' : `the checkout at ${st.bridgeDir}`}, `
            + 'from the next time TGXCode starts.';
    }
    if (st.mode === 'checkout') return `Running from the checkout at ${st.bridgeDir}.`;
    const v = state.bundled && state.bundleVersion ? `, version ${state.bundleVersion}` : '';
    const waiting = v && st.carried && st.carried !== state.bundleVersion ? ` ${st.carried} is in place, and starts when the bridge next restarts.` : '';
    return `Running the one that came with the app${v}.${waiting}`;
}

function BridgeGroup() {
    const [st, setSt] = useState(null);
    const [want, setWant] = useState(null);   // 'checkout' while its folder is being asked for
    const [dir, setDir] = useState('');
    const [busy, setBusy] = useState(false);
    const [said, setSaid] = useState(null);   // { error } or { note }

    useEffect(() => {
        const seen = (r) => {
            if (!r || !r.ok) { setSaid({ error: `The app did not say: ${(r && r.error) || 'no answer'}` }); return; }
            setSt(r.state);
            setDir(r.state.bridgeDir || '');
        };
        shell().get().then(seen).catch((e) => setSaid({ error: e.message }));
        return listen(setSt);
    }, []);

    const go = async (to) => {
        setBusy(true);
        setSaid(null);
        const r = await shell().set(to).catch((e) => ({ ok: false, error: e.message }));
        setBusy(false);
        if (!r || !r.ok) { setSaid({ error: (r && r.error) || 'The app did not answer.' }); return; }
        setWant(null);
        if (r.waiting) setSaid({ note: 'A turn is running that a restart would end, so the bridge was left alone for now.' });
    };

    if (!st) {
        return html`<section class="settings-group" id="set-g-bridge">
            <h2 class="settings-group-title">Bridge</h2>
            <div class="settings-row"><div class="settings-row-text">
                <div class="settings-row-label">Where the bridge comes from</div>
                ${said ? html`<div class="settings-row-note is-warn">${said.error}</div>` : null}
            </div></div>
        </section>`;
    }

    const working = busy || !!st.switching;
    const shown = want || st.mode;
    const pct = st.switching && st.switching.progress != null ? Math.round(st.switching.progress * 100) : null;
    const pick = (mode) => {
        setSaid(null);
        if (mode === st.mode) { setWant(null); setDir(st.bridgeDir || ''); return; }
        if (mode === 'bundled') { setWant(null); go({ mode: 'bundled' }); return; }
        setWant('checkout');
    };
    const useDir = () => { if (dir.trim() && !working) go({ mode: 'checkout', bridgeDir: dir }); };

    return html`<section class="settings-group" id="set-g-bridge">
        <h2 class="settings-group-title">Bridge</h2>
        <div class="settings-row">
            <div class="settings-row-text">
                <div class="settings-row-label">Where the bridge comes from${settingTip(NOTE)}</div>
                <div class="settings-row-note">${nowText(st)}</div>
                ${st.locked ? html`<div class="settings-row-note">${st.locked}</div>`
                    : st.mode === 'checkout' && !st.carried
                        ? html`<div class="settings-row-note">This build of the app carries no bridge of its own.</div>` : null}
                ${working ? html`<div class="settings-row-note">${pct != null && pct < 100 ? `Installing the bridge… ${pct}%` : 'Switching…'}</div>` : null}
                ${said && said.note ? html`<div class="settings-row-note">${said.note}</div>` : null}
                ${said && said.error ? html`<div class="settings-row-note is-warn bridge-mode-error">${said.error}</div>` : null}
            </div>
            <div class="settings-row-ctl">
                <div class="seg" role="group" aria-label="Where the bridge comes from">
                    ${[['bundled', 'This app', !st.carried && st.mode !== 'bundled'], ['checkout', 'Git checkout', false]].map(([v, t, off]) => html`
                        <button key=${v} class="seg-btn" type="button" aria-pressed=${String(shown === v)}
                            disabled=${working || !!st.locked || off} onClick=${() => pick(v)}>${t}</button>`)}
                </div>
            </div>
        </div>
        ${shown === 'checkout' && !st.locked ? html`<div class="settings-row is-wide">
            <div class="settings-row-head">
                <div class="settings-row-text">
                    <div class="settings-row-label">Checkout folder</div>
                    <div class="settings-row-note">${st.viaWsl ? 'Its path inside WSL.' : 'Its path.'} It needs a Node.js of its own.</div>
                </div>
                ${want || dir.trim() !== (st.bridgeDir || '') ? html`<div class="settings-row-ctl">
                    <button type="button" class="btn small primary" disabled=${working || !dir.trim()} onClick=${useDir}>Use this checkout</button>
                </div>` : null}
            </div>
            <div class="settings-row-wide">
                <input class="settings-text is-long" type="text" spellcheck="false" placeholder="~/src/TGXCode"
                    aria-label="Checkout folder" value=${dir} disabled=${working}
                    onInput=${(e) => setDir(e.target.value)}
                    onKeyDown=${(e) => { if (e.key === 'Enter') { e.preventDefault(); useDir(); } }} />
            </div>
        </div>` : null}
    </section>`;
}
