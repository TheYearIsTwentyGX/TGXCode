// The Claude and Codex accounts, for every surface that names one: the Start dialog's
// picker, a chat's account in its header, and Settings › Accounts.
//
// **With one account per provider none of it is drawn.** `several()` is asked by each of
// them, so somebody who never adds an account never sees the word.
//
// The list is refetched on `accounts-changed`, which says only that it moved. Imports
// nothing from app.js; whoever draws from the list registers with onAccounts().

import { get, post } from './api.js';
import { dom, el, toast } from './dom.js';
import { state } from './state.js';

const listeners = new Set();
/** Call `fn` whenever the list is read again. */
export function onAccounts(fn) { listeners.add(fn); return () => listeners.delete(fn); }

export async function loadAccounts() {
    try { state.accounts = (await get('/api/accounts')).accounts || []; }
    // A bridge from before accounts has no such route, and has one account.
    catch { state.accounts = []; }
    for (const fn of listeners) fn();
}

export const runtimeOf = (s) => (s && s.runtime) || 'claude';
export const accountsOf = (runtime) => state.accounts.filter(a => a.runtime === runtime);
export const accountById = (id) => state.accounts.find(a => a.id === id) || null;
/** Whether there is a choice to offer for this runtime. */
export const several = (runtime) => accountsOf(runtime).length > 1;
/** A session on an account that is no longer on the list: it cannot run until it is moved. */
export const accountGone = (s) => !!(s && s.account && state.accounts.length && !accountById(s.account));

// ── what is left of one ────────────────────────────────────────────────────

/** Past this much of a window, an account is worth a second look before picking it. */
const NEARLY = 80;
const drawn = (a) => (a && a.windows || []).filter(w => w.usedPercent !== null || w.status);

/** "5h 30% · 7d 41%", as the pill has it, or '' when nothing is known. */
export const usageText = (a) => drawn(a).filter(w => w.usedPercent !== null)
    .map(w => `${w.shortLabel} ${Math.round(w.usedPercent)}%`).join(' · ');

/** How full its fullest window is: 'bad', 'warn', 'ok', or '' when nothing is known. */
export function usageLevel(a) {
    const ws = drawn(a);
    if (ws.some(w => w.status === 'rejected' || w.usedPercent >= 100)) return 'bad';
    if (ws.some(w => w.status === 'allowed_warning' || w.usedPercent >= NEARLY)) return 'warn';
    return ws.length ? 'ok' : '';
}

const optionText = (a) => {
    const used = usageText(state.accountUsage.find(u => u.id === a.id));
    return a.signedIn === false ? `${a.label} (signed out)` : used ? `${a.label} (${used} used)` : a.label;
};

/** `runtime`'s accounts as options, the default first and sent as nothing at all. */
function options(runtime, want) {
    const list = accountsOf(runtime);
    const def = list.find(a => a.isDefault);
    const out = [el('option', { value: '' }, def ? `Default (${def.label})` : 'Default'),
        ...list.map(a => el('option', { value: a.id }, optionText(a)))];
    // What a draft was saved with, said rather than quietly changed.
    if (want && !list.some(a => a.id === want)) out.push(el('option', { value: want }, 'Removed account'));
    return out;
}

/** Fill a select for a runtime. Returns whether it is worth showing. */
export function fillAccountSelect(sel, runtime, want = null) {
    sel.replaceChildren(...options(runtime, want));
    sel.value = want || '';
    return several(runtime) || !!want;
}

// ── Start a session ───────────────────────────────────────────────────────

/** Repaint the dialog's picker. `want` is a draft's or a schedule's own choice. */
export function paintNewAccount(want = null) {
    const show = fillAccountSelect(dom.newAccount, dom.newRuntime.value || 'claude', want);
    // Hidden with the Agent picker, on a template, which stores neither.
    dom.newAccount.closest('.opt').hidden = !show || dom.newRuntime.closest('.opt').hidden;
}

/** The account picked, or null for the default. */
export const newDialogAccount = () => (dom.newAccount.closest('.opt').hidden ? null : dom.newAccount.value || null);

// ── a chat's account ──────────────────────────────────────────────────────

/** Move a session to another account. Resolves false when the bridge said no. */
export async function switchAccount(s, id) {
    try {
        const r = await post(`/api/sessions/${s.sessionId}/account`, { account: id });
        s.account = r.account;
        const to = accountById(r.account);
        toast(r.applied === 'now' ? `This chat is now on ${to ? to.label : 'that account'}.`
            : `This chat moves to ${to ? to.label : 'that account'} when its current work ends.`, 'ok');
        return true;
    } catch (err) {
        toast(`Could not change the account: ${err.message}`, 'error');
        return false;
    }
}
