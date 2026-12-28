// The card for typing a secret into a page in the preview: an agent called
// browser_fill_secret on a site this secret is not allowed on yet.
//
// bridge/secret-uses.js has the design. What the card has to make readable is the
// *site*, because that is what a look-alike sign-in gets wrong; so the origin is
// the line in the large type, exactly as Chromium reports it, and nothing the
// agent wrote is on the card at all.
//
// The secret card's shape (web/transcript/secret.js), with its own slot in state
// (`state.secretUseAsk`). There is no value here to type or to show. A phone sees
// no buttons: every route behind this is the desk's.

import { post } from '../api.js';
import { dom, el, toast } from '../dom.js';
import { shortPath } from '../format.js';
import { state } from '../state.js';
import { scrollToEnd } from '../app.js';
import { exit, isLeaving } from '../motion.js';
import { secretsChanged } from '../settings/secrets.js';

function liveCard() {
    return [...dom.log.querySelectorAll('.secret-use-ask')].find(n => !isLeaving(n)) || null;
}

/** Settle the card from the status's `secretUseAsk`. Runs on every status tick. */
export function refreshSecretUse(ask) {
    const mine = ask && state.current && ask.sessionId === state.current.sessionId ? ask : null;
    const same = mine && state.secretUseAsk && mine.id === state.secretUseAsk.id;
    if (same && liveCard()) return;
    if (!mine && !state.secretUseAsk && !liveCard()) return;
    state.secretUseAsk = mine;
    renderSecretUse();
}

function renderSecretUse() {
    const old = liveCard();
    const ask = state.secretUseAsk;
    if (old && (!ask || old.dataset.id !== ask.id)) exit(old, { as: 'reveal', collapse: true });
    else if (old) return;
    if (!ask || state.agent) return;
    dom.log.append(useCard(ask));
    if (state.pinned) scrollToEnd(false);
}

/** Take the card down for a resolved ask, and say how it ended. */
export function resolveSecretUse(p) {
    if (p.outcome === 'allowed' && p.scope === 'always') secretsChanged();
    if (!state.secretUseAsk || state.secretUseAsk.id !== p.id) return;
    state.secretUseAsk = null;
    renderSecretUse();
    const word = p.outcome === 'allowed' ? (p.scope === 'always' ? 'Always allowed.' : 'Allowed in this session.')
        : p.outcome === 'denied' ? 'Denied.' : `Withdrawn${p.reason ? `: ${p.reason}` : ''}.`;
    dom.log.append(el('div', { class: 'perm-done' }, `${p.name} on ${p.origin}: ${word}`));
    if (state.pinned) scrollToEnd(false);
}

function useCard(ask) {
    const password = ask.field === 'password';
    const field = password ? 'a password field' : 'a visible text field';
    const card = el('div', { class: 'secret-use-ask', 'data-id': ask.id, role: 'group',
        'aria-label': `The agent wants to type ${ask.name} into ${field} on ${ask.origin}` });
    card.append(el('div', { class: 'perm-head' },
        el('span', { class: 'perm-tool' }, 'Secret'),
        el('span', { class: 'perm-title' }, `type ${ask.name} into ${field}?`)));
    card.append(el('div', { class: 'perm-arg' }, ask.origin));
    if (!password) {
        card.append(el('div', { class: 'perm-why secret-use-shows' },
            'This is not a password field: the value will show on your screen.'));
    }
    card.append(el('div', { class: 'perm-why' },
        'Check the address: this site will receive the value. The agent does not see it. Allowing covers this '
        + 'site’s password and text fields alike.'));
    if (state.remote) {
        card.append(el('div', { class: 'perm-why' }, 'Answer it at your desk.'));
        return card;
    }
    const btn = (cls, text, verb, body) => el('button', { class: `perm-btn ${cls}`, type: 'button',
        onclick: () => send(card, verb, body) }, text);
    const always = btn('', 'Always allow here', 'allow', { scope: 'always' });
    always.title = `Whenever an agent in ${ask.project ? shortPath(ask.project) : 'this project'} uses ${ask.name} on ${ask.origin}. Change it in Settings › Secrets.`;
    card.append(el('div', { class: 'perm-btns' },
        btn('allow', 'Allow in this session', 'allow', { scope: 'session' }), always, btn('deny', 'Deny', 'deny', {})));
    return card;
}

async function send(card, verb, body) {
    const buttons = [...card.querySelectorAll('button')];
    for (const b of buttons) b.disabled = true;
    card.dataset.pending = '1';
    try {
        await post(`/api/secrets/uses/${encodeURIComponent(card.dataset.id)}/${verb}`, body);
    } catch (err) {
        toast(`Could not answer: ${err.message}`, 'error');
        delete card.dataset.pending;
        for (const b of buttons) b.disabled = false;
    }
}
