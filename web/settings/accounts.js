// Settings › Accounts: the Claude and Codex logins on this machine. Signing in opens
// web/account-login.js; everything else is a row. From a phone or another browser the
// list is drawn without its controls, as the routes are the desk's (docs/remote.md).
//
// Opening the group asks each account who it is signed in as, if nobody has lately: a
// login that ran out elsewhere is worth finding here and not at the next message.

import { html, useEffect, useState } from '../vendor/preact.js';
import { del, patch, post } from '../api.js';
import { toast } from '../dom.js';
import { state } from '../state.js';
import { accountsOf, loadAccounts, onAccounts } from '../accounts.js';
import { openLogin } from '../account-login.js';
import { DeleteButton } from '../snippets/settings.js';

const CHECK_AFTER_MS = 10 * 60_000;
const PROVIDERS = [['claude', 'Claude'], ['codex', 'Codex']];

export function accountsCard() {
    return html`<${AccountsGroup} key="accounts" />`;
}

function AccountsGroup() {
    const [, redraw] = useState(0);
    const desk = !state.remote;
    useEffect(() => {
        const off = onAccounts(() => redraw(n => n + 1));
        loadAccounts().then(() => {
            if (!desk) return;
            for (const a of state.accounts) {
                if (a.checkedAt && Date.now() - a.checkedAt < CHECK_AFTER_MS) continue;
                // A change comes back as `accounts-changed`. One that cannot be asked, a
                // Codex that is not installed, leaves its row as it was.
                post(`/api/accounts/${a.id}/check`).then(loadAccounts, () => {});
            }
        });
        return off;
    }, []);
    return html`<section class="settings-group" id="set-g-accounts">
        <h2 class="settings-group-title">Accounts</h2>
        <p class="settings-group-note">The logins your sessions run on. Add a second one to choose between them when you
            start a session, and to move a chat from one to the other. They share your chats, settings, skills and MCP
            servers. An MCP server that you signed in to needs signing in once on each.</p>
        ${PROVIDERS.map(([runtime, name]) => html`<div key=${runtime} class="acct-provider">
            <h3 class="acct-provider-name">${name}</h3>
            ${accountsOf(runtime).map(a => html`<${Account} key=${a.id} a=${a} desk=${desk} alone=${accountsOf(runtime).length === 1} />`)}
            ${desk ? html`<div class="acct-add"><button class="btn small" type="button" onClick=${() => openLogin({ runtime })}
                >Add a ${name} account</button></div>` : null}
        </div>`)}
        ${desk ? null : html`<p class="settings-row-note">Accounts can only be added or changed at the computer they are on.</p>`}
    </section>`;
}

/** Who it is, in words. An account nobody has asked about yet says nothing. */
function whoText(a) {
    if (a.signedIn === false) return a.email ? `Signed out. It was ${a.email}.` : 'Not signed in.';
    const plan = a.plan ? a.plan.charAt(0).toUpperCase() + a.plan.slice(1) : null;
    const bits = [a.email !== a.label && a.email, a.org && !(a.email && a.org.includes(a.email)) ? a.org : null, plan].filter(Boolean);
    return bits.join(' · ') || (a.signedIn ? 'Signed in.' : '');
}

function Account({ a, desk, alone }) {
    const [editing, setEditing] = useState(false);
    const change = async (body, what) => {
        try { await patch(`/api/accounts/${a.id}`, body); await loadAccounts(); return true; } catch (err) {
            toast(`Could not ${what}: ${err.message}`, 'error');
            return false;
        }
    };
    const rename = async (e) => {
        e.preventDefault();
        const label = e.currentTarget.elements.label.value.trim();
        if (!label || label === a.label || await change({ label }, 'rename it')) setEditing(false);
    };
    const remove = async () => {
        try {
            await del(`/api/accounts/${a.id}`);
            toast(`${a.label} removed.`, 'ok');
            await loadAccounts();
        } catch (err) { toast(`Could not remove ${a.label}: ${err.message}`, 'error'); }
    };
    return html`<div class="settings-row acct-row">
        ${alone ? null : html`<input class="acct-color" type="color" value=${a.color || '#888888'} disabled=${!desk}
            aria-label=${`Colour for ${a.label}`} title="Colour" onChange=${(e) => change({ color: e.currentTarget.value }, 'change its colour')} />`}
        <div class="settings-row-text">
            ${editing ? html`<form class="secret-form" onSubmit=${rename}>
                <input class="settings-text" name="label" maxlength="60" value=${a.label} aria-label="Name" ref=${(n) => n && n.focus()}
                    onKeyDown=${(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setEditing(false); } }} />
                <button class="btn small primary" type="submit">Save</button>
            </form>` : html`<div class="settings-row-label">${a.label}
                ${!alone && a.isDefault ? html`<span class="acct-default">Default</span>` : null}</div>`}
            <div class=${a.signedIn === false ? 'settings-row-warn' : 'settings-row-note'}>${whoText(a)}</div>
        </div>
        ${desk && !editing ? html`<div class="secret-actions">
            ${alone || a.isDefault ? null : html`<button class="btn small" type="button" title="New sessions start on it"
                onClick=${() => change({ isDefault: true }, 'make it the default')}>Make default</button>`}
            <button class="btn small" type="button" onClick=${() => setEditing(true)}>Rename</button>
            <button class="btn small" type="button" onClick=${() => openLogin({ runtime: a.runtime, account: a })}
                >${a.signedIn === false ? 'Sign in' : 'Sign in again'}</button>
            ${a.builtin ? null : html`<${DeleteButton} label=${`Remove ${a.label}`} go=${remove} />`}
        </div>` : null}
    </div>`;
}
