// Signing in to an account: the dialog Settings › Accounts opens.
//
// The bridge starts the CLI's own sign-in and gives the address (bridge/account-login.js).
// Where it is shown depends on the window:
//
//   - **In the dialog**, in a shell that can give it cookies of its own
//     (app/login-view.js). It is the preview's kind of view, and not the preview: that
//     one keeps its cookies, so a second account would be signed in as the first, and an
//     agent can drive it.
//   - **In your browser**, everywhere else, and always on offer: Google refuses to sign
//     anybody in inside an app.
//
// **Nothing has to be copied**, usually. The provider sends the browser back to the CLI
// on this machine. When that page does not open, its address still has the answer in it,
// so the view hands the address over by itself, and in a browser you paste it. Only the
// address is ever read, never the page, and only when it is the one the sign-in ends on.

import { del, get, post } from './api.js';
import { closeModal, closeOnClickOutside, copyText, dom, openModal, toast } from './dom.js';
import { html, render, useEffect, useRef, useState } from './vendor/preact.js';
import { loadAccounts } from './accounts.js';

const NAMES = { claude: 'Claude', codex: 'Codex' };
const canEmbed = Boolean(window.claudeShell && window.claudeShell.loginView)
    && document.createElement('webview').constructor !== HTMLUnknownElement;

/** The open dialog: `{runtime, account, login, error, busy}`, or null. */
let cur = null;
/** Sites the shell said Google refused from, by guest id. One listener, for good. */
let refusedView = null;
window.claudeShell?.onSignInRefused?.((m) => { if (refusedView) refusedView(m.webContentsId); });

/** @param {{runtime: string, account?: object}} o  `account` signs in again to one there is */
export async function openLogin({ runtime, account = null, method = 'browser' }) {
    const mine = { runtime, account, login: null, error: null };
    cur = mine;
    paint();
    openModal(dom.loginScrim);
    await begin(mine, method);
}

async function begin(mine, method) {
    mine.login = null;
    mine.error = null;
    paint();
    let r;
    try {
        r = await post('/api/accounts/login', { runtime: mine.runtime, account: mine.account ? mine.account.id : null, method });
    } catch (err) {
        if (cur !== mine) return;
        // One already open, from another window or one that was closed on it.
        if (err.data && err.data.code === 'login-running') mine.stuck = err.data.login;
        mine.error = err.message;
        paint();
        return;
    }
    // Closed while the CLI was starting: that sign-in is nobody's now.
    if (cur !== mine) { stop(r.login); return; }
    settle(mine, r.login);
}

const stop = (login) => (login && ['starting', 'waiting'].includes(login.state)
    ? del(`/api/accounts/login/${login.id}`).catch(() => { /* already over */ }) : Promise.resolve());

/** Take an attempt as the bridge now has it. */
function settle(mine, login) {
    mine.login = login;
    if (login.state === 'done') {
        loadAccounts();
        cur = null;
        closeModal(dom.loginScrim, paint);
        toast(`Signed in to ${NAMES[mine.runtime]}.`, 'ok');
        return;
    }
    paint();
}

/** `account-login` from the bridge: a state and no address, so what is shown is refetched. */
export async function loginEvent(e) {
    const mine = cur;
    if (!mine || !mine.login || mine.login.id !== e.id) return;
    try {
        const { login } = await get(`/api/accounts/login/${e.id}`);
        if (cur === mine) settle(mine, login);
    } catch { /* gone; the state it was in is still on screen */ }
}

function close() {
    const mine = cur;
    cur = null;
    closeModal(dom.loginScrim, paint);
    if (mine) stop(mine.login);
}

export function wireLogin() {
    for (const b of dom.loginScrim.querySelectorAll('[data-close-login]')) b.addEventListener('click', close);
    // Not while there is a sign-in to lose to a stray click.
    closeOnClickOutside(dom.loginScrim, () => { if (!cur || !cur.login || cur.login.state !== 'waiting') close(); });
}

function paint() {
    if (cur) {
        dom.loginTitle.textContent = cur.account ? `Sign in to ${cur.account.label} again` : `Add a ${NAMES[cur.runtime]} account`;
    }
    dom.loginScrim.querySelector('.modal').toggleAttribute('data-wide',
        Boolean(canEmbed && cur && cur.login && cur.login.state === 'waiting' && !cur.login.userCode));
    render(cur ? html`<${LoginBody} key=${cur.login ? cur.login.id : 'none'} mine=${cur} />` : null, dom.loginBody);
}

async function answer(mine, text) {
    const { login } = await post(`/api/accounts/login/${mine.login.id}/answer`, { answer: text });
    if (cur === mine) settle(mine, login);
}

function LoginBody({ mine }) {
    const { login, runtime } = mine;
    const retry = (method = 'browser') => begin(mine, method);
    const failed = mine.error || (login && login.state === 'failed' && login.error);
    if (failed) {
        return html`<div class="login-state">
            <p class="login-error" role="alert">${failed}</p>
            ${mine.stuck ? html`<button class="btn small" type="button" onClick=${async () => {
                await stop(mine.stuck);
                mine.stuck = null;
                retry();
            }}>Stop it and start again</button>`
                : login && login.code === 'duplicate'
                    ? html`<p class="settings-row-note">To add a different one, sign out on the sign-in page first, or
                        use a private browser window.</p>
                        <button class="btn small" type="button" onClick=${() => retry()}>Try again</button>`
                    : html`<button class="btn small" type="button" onClick=${() => retry()}>Try again</button>`}
        </div>`;
    }
    if (!login || login.state === 'starting') return html`<div class="login-state" role="status">Starting the sign-in…</div>`;
    if (login.state !== 'waiting') return html`<div class="login-state" role="status">Signed in. Reading the account…</div>`;
    if (login.userCode) return html`<${DeviceCode} login=${login} />`;
    return html`<div class="login-open">
        ${canEmbed ? html`<${LoginView} login=${login} onAddress=${(url) => answer(mine, url).catch(err => toast(err.message, 'warn'))} />`
            : html`<p class="login-lead">Sign in on the page this opens, then come back. This window notices by itself.</p>`}
        <div class="login-actions">
            <a class=${`btn small${canEmbed ? '' : ' primary'}`} href=${login.url} target="_blank" rel="noopener noreferrer"
                >${canEmbed ? 'Open in my browser' : 'Open the sign-in page'}</a>
            <button class="btn small quiet" type="button" onClick=${() => copyText(login.url).then(() => toast('Address copied.', 'ok'))}
                >Copy its address</button>
            ${runtime === 'codex' ? html`<button class="btn small quiet" type="button" onClick=${async () => {
                await stop(login);
                retry('device');
            }}>Use a code instead</button>` : null}
        </div>
        <${Paste} mine=${mine} />
    </div>`;
}

/** For a browser that could not get back here by itself. */
function Paste({ mine }) {
    const ref = useRef(null);
    const [error, setError] = useState(null);
    const [busy, setBusy] = useState(false);
    const claude = mine.runtime === 'claude';
    const send = async (e) => {
        e.preventDefault();
        const text = ref.current.value.trim();
        if (!text) { ref.current.focus(); return; }
        setBusy(true);
        setError(null);
        try { await answer(mine, text); ref.current && (ref.current.value = ''); } catch (err) { setError(err.message); }
        setBusy(false);
    };
    return html`<details class="login-paste">
        <summary>The last page did not open, or it shows a code</summary>
        <p class="settings-row-note">${claude ? 'Copy the code, or the whole address of that page, and paste it here.'
            : 'Copy the whole address of that page and paste it here.'}${claude && mine.login.manualUrl ? html` Signing in on
            another computer? <a href=${mine.login.manualUrl} target="_blank" rel="noopener noreferrer">Use the page that
            shows a code</a>.` : null}</p>
        <form class="secret-form" autocomplete="off" onSubmit=${send}>
            <input ref=${ref} class="settings-text" type="password" autocomplete="off" spellcheck="false"
                aria-label=${claude ? 'Code or address' : 'Address'} placeholder=${claude ? 'Code or address' : 'http://localhost…'} />
            <button class="btn small primary" type="submit" disabled=${busy}>Continue</button>
        </form>
        ${error ? html`<p class="login-error" role="alert">${error}</p>` : null}
    </details>`;
}

function DeviceCode({ login }) {
    return html`<div class="login-open">
        <p class="login-lead">Open the page and enter this code. This window notices when you are done.</p>
        <div class="login-code"><code>${login.userCode}</code>
            <button class="btn small" type="button" onClick=${() => copyText(login.userCode).then(() => toast('Code copied.', 'ok'))}>Copy</button></div>
        <div class="login-actions"><a class="btn small primary" href=${login.url} target="_blank" rel="noopener noreferrer">Open the page</a></div>
    </div>`;
}

const parse = (s) => { try { return new URL(s); } catch { return null; } };
/** The addresses this sign-in can end on, without their queries. */
function endings(login) {
    return [login.url, login.manualUrl].map(u => parse(u || '')).filter(Boolean)
        .map(u => parse(u.searchParams.get('redirect_uri') || '')).filter(Boolean)
        .map(u => u.origin + u.pathname);
}

/**
 * The sign-in page, in a view of its own. The site is named above it, because this is a
 * place a password gets typed and there is no address bar.
 */
function LoginView({ login, onAddress }) {
    const box = useRef(null);
    const [site, setSite] = useState('');
    const [hint, setHint] = useState(null);
    useEffect(() => {
        const ends = endings(login);
        const v = document.createElement('webview');
        v.setAttribute('partition', `tgx-login-${login.id}`);
        v.className = 'login-view';
        let sent = false;
        const local = (u) => u.protocol === 'http:';
        // The page a code comes on is read from its address. The one on this machine is
        // the CLI's to answer, and only taken over when the view could not open it.
        const seen = (url, failed) => {
            const u = parse(url);
            if (!u) return;
            if (!failed) setSite(u.host);
            if (sent || !ends.includes(u.origin + u.pathname) || (local(u) && !failed)) return;
            if (!u.searchParams.get('state')) return;
            sent = true;
            onAddress(u.href);
        };
        v.addEventListener('did-navigate', (e) => seen(e.url, false));
        v.addEventListener('did-navigate-in-page', (e) => { if (e.isMainFrame) seen(e.url, false); });
        v.addEventListener('did-fail-load', (e) => {
            // -3 is a navigation replaced by the next one, which is not a failure.
            if (e.isMainFrame && e.errorCode !== -3) {
                seen(e.validatedURL, true);
                if (!sent) setHint('That page did not load. Try your own browser instead.');
            }
        });
        refusedView = (id) => {
            let mine = null;
            try { mine = v.getWebContentsId(); } catch { /* not attached yet */ }
            if (mine === id) setHint('Google does not sign anybody in inside an app. Use Open in my browser below, or sign in with your email.');
        };
        v.src = login.url;
        box.current.append(v);
        return () => { refusedView = null; v.remove(); };
    }, [login.id]);
    return html`<div class="login-frame">
        <div class="login-site"><span>${site || 'Loading…'}</span></div>
        ${hint ? html`<p class="login-hint" role="status">${hint}</p>` : null}
        <div class="login-view-box" ref=${box}></div>
    </div>`;
}
