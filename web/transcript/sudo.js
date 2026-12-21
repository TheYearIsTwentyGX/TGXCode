// The sudo card: a `sudo -A` an agent ran, waiting on you.
//
// Raised by the askpass helper (bridge/sudo.js says what was measured and why it
// is shaped this way) and shown at the foot of the log like a permission card,
// but its own thing: it is answered to /api/sudo, not to the CLI, and it can be
// up while a permission card is. So it has its own class (`sudo-ask`, not
// `perm`, which approvals.js treats as the one live permission card) and its
// own slot in state (`state.sudoAsk`).
//
// **It does not look like the other asks.** Those are yellow: "the turn waits on
// you". This one is orange, with a shield and a ROOT pill, because what it asks
// for is this machine, and a card you have learned to click through should not
// be able to pass for it.
//
// Two ways to answer, chosen per card:
//
//   - **Saved** — some device has saved the password (`ask.saved`) and this
//     window holds a key to it (web/sudo-device.js). Approve is a one-second
//     hold, never a click: a click that lands on the card as it appears, or
//     Enter typed into a box that just lost focus, does nothing. Never focused
//     for you either.
//   - **Typed** — otherwise. The password lives in the input until it is sent:
//     read once, into the request body, and the field is emptied in the same
//     breath. *Remember on this window* asks the bridge to check it with sudo,
//     save it encrypted, and give this window the key.
//
// Built with `el()`, for approvals.js's reason: it is a row of the log, built
// once per ask and never redrawn in place.

import { post } from '../api.js';
import { dom, el, SVG_NS, toast } from '../dom.js';
import { clip } from '../format.js';
import { state } from '../state.js';
import { scrollToEnd } from '../app.js';
import { exit, isLeaving } from '../motion.js';
import { adoptSudoDevice, approveSudo, hasSudoDevice } from '../sudo-device.js';

/** How long Approve has to be held. Long enough to mean it, short enough not to irritate. */
export const HOLD_MS = 1000;

const OUTCOME_WORD = {
    approved: 'Approved.',
    denied: 'Denied.',
    cancelled: 'Withdrawn',
};

/** The card in the log, not counting one playing its way out. */
function liveSudoCard() {
    return [...dom.log.querySelectorAll('.sudo-ask')].find(n => !isLeaving(n)) || null;
}

/**
 * Settle the card from what the status says this session is waiting on. Runs on
 * every status tick, so it redraws only when the ask changed or its card is
 * missing — a session switch empties the log.
 */
export function refreshSudo(ask) {
    const mine = ask && state.current && ask.sessionId === state.current.sessionId ? ask : null;
    const same = mine && state.sudoAsk && mine.id === state.sudoAsk.id;
    if (same && liveSudoCard()) return;
    if (!mine && !state.sudoAsk && !liveSudoCard()) return;
    state.sudoAsk = mine;
    renderSudo();
}

/** Show, replace or clear the card. */
export function renderSudo() {
    const old = liveSudoCard();
    const ask = state.sudoAsk;
    if (old && (!ask || old.dataset.id !== ask.id)) exit(old, { as: 'reveal', collapse: true });
    else if (old) return;
    if (!ask || state.agent) return;
    dom.log.append(sudoCard(ask));
    if (state.pinned) scrollToEnd(false);
}

/** Take the card down for a resolved ask, and say how it ended. */
export function resolveSudo(p) {
    if (!state.sudoAsk || state.sudoAsk.id !== p.id) return;
    state.sudoAsk = null;
    renderSudo();
    let word = OUTCOME_WORD[p.outcome] || 'Answered.';
    if (p.outcome === 'cancelled') word += p.reason ? `: ${p.reason}.` : '.';
    dom.log.append(el('div', { class: 'perm-done' }, `sudo: ${word}`));
    if (state.pinned) scrollToEnd(false);
}

function sudoCard(ask) {
    const as = ask.group ? `${ask.user}:${ask.group}` : (ask.user || 'root');
    const card = el('div', { class: 'sudo-ask', 'data-id': ask.id, role: 'group',
        'aria-label': `sudo wants to run a command as ${as}` });

    card.append(el('div', { class: 'perm-head sudo-head' },
        shield(),
        el('span', { class: 'sudo-root' }, 'ROOT'),
        el('span', { class: 'perm-tool' }, 'sudo'),
        el('span', { class: 'perm-title' }, `wants to run as ${as}`),
        ask.runsShell ? el('span', { class: 'sudo-flag' }, 'runs a shell') : null));

    // What sudo was given, exactly — read from the sudo process, not from the agent.
    card.append(el('div', { class: 'perm-arg sudo-line' }, ask.sudoLine));

    const where = ask.chdir ? `${ask.chdir} (from ${ask.cwd || 'unknown'})` : (ask.cwd || 'unknown');
    card.append(el('dl', { class: 'sudo-facts' },
        el('dt', {}, 'As'), el('dd', {}, as),
        el('dt', {}, 'In'), el('dd', {}, where),
        el('dt', {}, 'Session'), el('dd', {}, sessionName(ask.sessionId))));

    if (ask.runsShell) {
        card.append(el('div', { class: 'perm-why sudo-warn' },
            'This starts a shell as root: approving it approves whatever that shell runs, '
            + 'which is not shown here.'));
    }
    // The cached credential covers the rest of the Bash call, so that is part
    // of what is being approved.
    if (ask.context && ask.context.trim() !== ask.sudoLine) {
        card.append(el('div', { class: 'perm-why' },
            'Later sudo calls in this command run without asking:'));
        card.append(el('div', { class: 'perm-arg sudo-context' }, clip(ask.context, 1200)));
    }
    if (ask.savedFailed) {
        card.append(el('div', { class: 'perm-why sudo-warn' },
            'sudo did not accept the saved password, so it has been removed from every device. '
            + 'Type it here; tick Remember to save it again.'));
    } else if (ask.attempt > 1) {
        card.append(el('div', { class: 'perm-why sudo-warn' },
            `That password was not accepted. Try ${ask.attempt} of sudo's usual 3.`));
    }

    const deny = el('button', { class: 'perm-btn deny', type: 'button' }, 'Deny');

    // Saved, and this window holds a key to it: hold to approve.
    if (ask.saved && hasSudoDevice() && (!state.remote || ask.remoteApprove)) {
        const hold = holdButton(() => approveSaved(card, ask));
        card.append(el('div', { class: 'perm-btns' }, hold, deny));
        card.append(el('div', { class: 'sudo-note' },
            'Uses the password saved on this window. Press and hold for a second, or Tab to it and hold Space.'));
        deny.addEventListener('click', () => send(card, 'deny'));
        return card;
    }

    // A password is never sent from off this machine. A phone approves with a
    // key of its own (Settings › Sudo › Link a phone); a browser elsewhere denies.
    if (state.remote) {
        card.append(el('div', { class: 'perm-why' }, ask.remoteApprove
            ? 'Approve at the computer, or on a linked phone.'
            : 'Approve at the computer: phone approval is off in Settings › Sudo.'));
        card.append(el('div', { class: 'perm-btns' }, deny));
        deny.addEventListener('click', () => send(card, 'deny'));
        return card;
    }

    const input = el('input', { class: 'sudo-pw', type: 'password', autocomplete: 'off',
        spellcheck: 'false', 'aria-label': 'Your password, for sudo',
        placeholder: 'Your password' });
    const remember = el('input', { type: 'checkbox', class: 'sudo-remember-box' });
    // Ticked when you have been using a saved password: this is how a window gets
    // its key back after a reload, or after a stale one was dropped.
    remember.checked = !!(ask.saved || ask.savedFailed);
    const approve = el('button', { class: 'perm-btn allow sudo-approve', type: 'submit' },
        'Approve ', el('kbd', {}, '⏎'));
    const form = el('form', { class: 'sudo-form', autocomplete: 'off' }, input,
        el('label', { class: 'sudo-remember' }, remember,
            el('span', {}, 'Remember on this window'),
            el('span', { class: 'sudo-remember-note' },
                ' — encrypted; the key stays in this window, so a reload asks again')),
        el('div', { class: 'perm-btns' }, approve, deny));
    form.addEventListener('submit', (e) => {
        e.preventDefault();
        if (!input.value) { input.focus(); return; }
        send(card, 'answer', input, remember.checked);
    });
    deny.addEventListener('click', () => send(card, 'deny', input));
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.preventDefault(); send(card, 'deny', input); }
    });
    card.append(form);

    // Focus the field only when you are here and not typing something else.
    if (document.hasFocus() && !dom.input.matches(':focus')) {
        queueMicrotask(() => input.focus({ preventScroll: true }));
    }
    return card;
}

/** The root marker: a shield, drawn rather than fetched so the card never waits on it. */
function shield() {
    // By hand rather than el(): an SVG element's className is read-only.
    const svg = document.createElementNS(SVG_NS, 'svg');
    for (const [k, v] of Object.entries({ class: 'sudo-shield', viewBox: '0 0 16 16', width: '16',
        height: '16', 'aria-hidden': 'true', focusable: 'false' })) svg.setAttribute(k, v);
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'M8 1.2 2.5 3.3v4.1c0 3.4 2.3 6.1 5.5 7.4 3.2-1.3 5.5-4 5.5-7.4V3.3L8 1.2Zm0 '
        + '3.3a1.6 1.6 0 0 1 .7 3.05V10H7.3V7.55A1.6 1.6 0 0 1 8 4.5Z');
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('fill-rule', 'evenodd');
    svg.append(path);
    return svg;
}

/**
 * Approve as a press held for HOLD_MS. Pointer or Space/Enter; letting go early
 * cancels, a key's auto-repeat is ignored, and a plain click does nothing.
 */
export function holdButton(onDone) {
    const label = el('span', { class: 'sudo-hold-label' }, 'Hold to approve');
    const btn = el('button', { class: 'perm-btn sudo-hold', type: 'button',
        'aria-label': 'Approve — press and hold for one second' },
    el('span', { class: 'sudo-hold-fill', 'aria-hidden': 'true' }), label);
    btn.style.setProperty('--hold-ms', `${HOLD_MS}ms`);
    let timer = null;
    const start = () => {
        if (timer || btn.disabled) return;
        btn.classList.add('holding');
        label.textContent = 'Keep holding…';
        timer = setTimeout(() => {
            timer = null;
            btn.classList.remove('holding');
            label.textContent = 'Hold to approve';
            onDone();
        }, HOLD_MS);
    };
    const stop = () => {
        if (!timer) return;
        clearTimeout(timer);
        timer = null;
        btn.classList.remove('holding');
        label.textContent = 'Hold to approve';
    };
    btn.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        try { btn.setPointerCapture(e.pointerId); } catch { /* not a captureable pointer */ }
        start();
    });
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) btn.addEventListener(ev, stop);
    btn.addEventListener('keydown', (e) => {
        if (e.key !== ' ' && e.key !== 'Enter') return;
        e.preventDefault();
        if (!e.repeat) start();
    });
    btn.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') stop(); });
    btn.addEventListener('click', (e) => e.preventDefault());
    return btn;
}

/** The hold completed: the bridge opens the saved password with this window's key. */
async function approveSaved(card, ask) {
    for (const b of card.querySelectorAll('button')) b.disabled = true;
    card.dataset.pending = '1';
    try {
        await approveSudo(ask.id);
    } catch (err) {
        // The key is gone (forgotten, or sudo turned the password down): this
        // card becomes the typed one, for the same ask.
        if (err.status === 401 && card.isConnected) {
            toast('This window no longer has a saved password — type it instead.', 'error');
            card.replaceWith(sudoCard({ ...ask, saved: false }));
            return;
        }
        toast(`Could not approve sudo: ${err.message}`, 'error');
        delete card.dataset.pending;
        for (const b of card.querySelectorAll('button')) b.disabled = false;
    }
}

/**
 * Send a typed answer, or a denial. The password is read out of the field into
 * the request body and the field is cleared before the request is even made.
 */
async function send(card, verb, input = null, remember = false) {
    const id = card.dataset.id;
    const body = verb === 'answer' && input ? { password: input.value } : {};
    if (verb === 'answer' && remember) {
        body.remember = true;
        body.label = window.claudeShell ? 'Desktop app' : 'Browser on this computer';
    }
    if (input) input.value = '';
    for (const b of card.querySelectorAll('button, input')) b.disabled = true;
    card.dataset.pending = '1';
    try {
        const r = await post(`/api/sudo/${encodeURIComponent(id)}/${verb}`, body);
        if (r && r.device && r.key) adoptSudoDevice(r.device, r.key);
    } catch (err) {
        // 422 is sudo saying no before the password got near the waiting one:
        // the ask is still up and still has all its tries.
        toast(err.status === 422 ? 'sudo did not accept that password — try again.'
            : `Could not answer sudo: ${err.message}`, 'error');
        delete card.dataset.pending;
        for (const b of card.querySelectorAll('button, input')) b.disabled = false;
        if (input && card.isConnected) input.focus({ preventScroll: true });
    }
}

function sessionName(sessionId) {
    const s = state.sessions.find(x => x.sessionId === sessionId);
    return (s && (s.title || s.firstPrompt)) ? clip(s.title || s.firstPrompt, 80) : sessionId.slice(0, 8);
}
