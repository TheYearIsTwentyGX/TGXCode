// PR autopilot, inside the app: the Auto-fix chip beside a pull request and the
// panel it opens. The panel holds the toggle, the attempt count and what the last
// wake was about, plus **Merge when ready**.
//
// Drawn on the same two surfaces as the nightly review chip (web/pr-review.js),
// in the same way: under the conversation header in #pr-autopilot-pop, and under
// a dashboard row. The data is the `autopilot` field each PR record carries
// (GET /api/sessions/:id/prs, GET /api/dashboard), and the buttons POST
// /api/autopilot and /api/autopilot/merge. bridge/pr-autopilot.js is the other
// half and says what a wake contains.
//
// State stays in `state`, as web/rail.js settled. `state.autopilotOpen` is the
// header's open panel and `state.dash.autopilotOpen` is the board's. Each is keyed
// `owner/name#N`. `state.autopilotForm` holds a panel's unsaved choices and
// `state.autopilotBusy` the requests still out. A surface passes its own render
// function in, and an `onChanged` that refetches its PR records.

import { html, render } from './vendor/preact.js';
import { post } from './api.js';
import { state } from './state.js';
import { toast } from './dom.js';
import { agoWords } from './format.js';

export const autopilotKey = (repo, number) => `${repo}#${number}`;

const REASON_WORDS = {
    'checks-failed': 'checks failed',
    review: 'review feedback',
    conflicting: 'conflicts with its base',
};
const STOP_WORDS = {
    merged: 'the PR was merged',
    closed: 'the PR was closed',
    cap: 'it used every attempt',
    'owner-gone': 'the session that raised it is gone',
};
const METHOD_WORDS = {
    repo: 'Repository default',
    squash: 'Squash',
    merge: 'Merge commit',
    rebase: 'Rebase',
};

const modeOf = (a) => (!a || !a.on ? 'off' : a.stopped ? 'stopped' : 'on');

function chipTip(a) {
    const m = modeOf(a);
    if (m === 'off') return 'Auto-fix is off. Open to have this session woken when checks fail, a review arrives or the branch conflicts.';
    const lines = [m === 'stopped'
        ? `Auto-fix stopped: ${STOP_WORDS[a.stopped] || a.stopped}`
        : `Auto-fix is on: ${a.attempts} of ${a.maxAttempts} attempts used`];
    if (a.lastWake) {
        lines.push(`Last woke the session ${agoWords(new Date(a.lastWake.at).toISOString())}: `
            + `${a.lastWake.reasons.map(r => REASON_WORDS[r] || r).join(', ')}`);
    }
    return lines.join('\n');
}

/**
 * The chip. Takes `a`, the `autopilot` field of a PR record (null means it was
 * never turned on). It is drawn for every PR so that it can be turned on.
 */
export function autopilotChip(a, { key, open, onToggle, cls = '' }) {
    const m = modeOf(a);
    const label = m === 'on' ? `Auto-fix ${a.attempts}/${a.maxAttempts}`
        : m === 'stopped' ? 'Auto-fix stopped' : 'Auto-fix';
    return html`<button key=${key} type="button" class=${`ap-chip ${cls}${open ? ' on' : ''}`}
        data-mode=${m} aria-expanded=${String(!!open)} title=${chipTip(a)}
        onClick=${(e) => { e.preventDefault(); e.stopPropagation(); onToggle(); }}
        ><span class="ap-dot" aria-hidden="true"></span>${label}</button>`;
}

function form(key, a) {
    if (!state.autopilotForm.has(key)) {
        state.autopilotForm.set(key, { max: (a && a.maxAttempts) || 3, method: 'repo' });
    }
    return state.autopilotForm.get(key);
}

async function busy(id, rerender, fn) {
    if (state.autopilotBusy.has(id)) return;
    state.autopilotBusy.add(id);
    rerender();
    try { await fn(); } finally {
        state.autopilotBusy.delete(id);
        rerender();
    }
}

function setOn(pr, on, f, { rerender, onChanged }) {
    const key = autopilotKey(pr.repo, pr.number);
    return busy(`${key}:toggle`, rerender, async () => {
        try {
            await post('/api/autopilot', {
                repo: pr.repo, number: pr.number, on,
                ...(pr.sessionId ? { sessionId: pr.sessionId } : {}),
                ...(on ? { maxAttempts: f.max } : {}),
            });
            toast(on ? `Auto-fix is on for #${pr.number}.` : `Auto-fix is off for #${pr.number}.`, 'ok');
            if (onChanged) onChanged();
        } catch (err) {
            toast(`Could not change Auto-fix: ${(err.data && err.data.error) || err.message}`, 'error');
        }
    });
}

function merge(pr, f, { rerender, onChanged }) {
    const key = autopilotKey(pr.repo, pr.number);
    return busy(`${key}:merge`, rerender, async () => {
        try {
            const r = await post('/api/autopilot/merge', { repo: pr.repo, number: pr.number, method: f.method });
            toast(`#${pr.number} will merge (${r.method}) once it is ready.`, 'ok');
            if (onChanged) onChanged();
        } catch (err) {
            toast(`Could not set #${pr.number} to merge: ${(err.data && err.data.error) || err.message}`, 'error');
            if (onChanged) onChanged();
        }
    });
}

/**
 * The panel for one PR. `pr` is `{repo, number, autopilot, sessionId?}`. A
 * `sessionId` names the session it is for, as the conversation header does; the
 * board leaves it out and the bridge picks the PR's most recent owner.
 */
export function autopilotPanel(pr, { rerender, onChanged, onClose = null }) {
    const key = autopilotKey(pr.repo, pr.number);
    const a = pr.autopilot || null;
    const m = modeOf(a);
    const f = form(key, a);
    const toggling = state.autopilotBusy.has(`${key}:toggle`);
    const merging = state.autopilotBusy.has(`${key}:merge`);

    const status = m === 'off'
        ? 'Off. Nothing is sent to the session.'
        : m === 'stopped'
            ? `Stopped: ${STOP_WORDS[a.stopped] || a.stopped}. ${a.attempts} of ${a.maxAttempts} attempts used.`
            : `On. ${a.attempts} of ${a.maxAttempts} attempts used.`;
    const last = a && a.lastWake
        ? `Last woke the session ${agoWords(new Date(a.lastWake.at).toISOString())} `
            + `(attempt ${a.lastWake.attempt}): ${a.lastWake.reasons.map(r => REASON_WORDS[r] || r).join(', ')}.`
        : null;
    const mergeLine = a && a.merge
        ? (a.merge.ok
            ? `Set to merge (${a.merge.method}) ${agoWords(new Date(a.merge.at).toISOString())}.`
            : `Merge failed ${agoWords(new Date(a.merge.at).toISOString())}: ${a.merge.error || 'gh refused'}.`)
        : null;

    return html`<section key=${`${key}-ap`} class="ap-panel" data-mode=${m}
            aria-label=${`Auto-fix for #${pr.number}`}>
        <header class="ap-head">
            <strong>${`Auto-fix · #${pr.number}`}</strong>
            ${onClose ? html`<button type="button" class="ap-close" aria-label="Close" title="Close"
                onClick=${onClose}>×</button>` : null}
        </header>
        <p class="ap-what">When this PR's checks fail, a review arrives or the branch conflicts with
            its base, the session that raised it is sent what GitHub said, quoted as data, and asked
            to fix it. It stops after the attempts below, or on merge or close.</p>
        <p class="ap-status">${status}</p>
        ${last ? html`<p class="ap-last">${last}</p>` : null}
        <div class="ap-row">
            <label class="ap-field">Attempts
                <select value=${String(f.max)} disabled=${toggling}
                    onChange=${(e) => { f.max = Number(e.target.value); rerender(); }}>
                    ${[1, 2, 3, 4, 5, 10].map(n => html`<option key=${n} value=${String(n)}>${n}</option>`)}
                </select>
            </label>
            ${m === 'on'
                ? html`<button type="button" class="ap-btn" disabled=${toggling}
                    onClick=${() => setOn(pr, false, f, { rerender, onChanged })}>${toggling ? 'Turning off…' : 'Turn off'}</button>`
                : html`<button type="button" class="ap-btn primary" disabled=${toggling}
                    onClick=${() => setOn(pr, true, f, { rerender, onChanged })}>${
                        toggling ? 'Turning on…' : m === 'stopped' ? 'Turn on again' : 'Turn on'}</button>`}
        </div>
        <div class="ap-row ap-merge">
            <label class="ap-field">Merge
                <select value=${f.method} disabled=${merging}
                    onChange=${(e) => { f.method = e.target.value; rerender(); }}>
                    ${Object.entries(METHOD_WORDS).map(([v, w]) => html`<option key=${v} value=${v}>${w}</option>`)}
                </select>
            </label>
            <button type="button" class="ap-btn" disabled=${merging}
                title="gh pr merge --auto: GitHub merges it once its required checks and reviews pass"
                onClick=${() => merge(pr, f, { rerender, onChanged })}>${merging ? 'Asking GitHub…' : 'Merge when ready'}</button>
        </div>
        ${mergeLine ? html`<p class="ap-last">${mergeLine}</p>` : null}
    </section>`;
}

// ── the header's panel ─────────────────────────────────────────────────────────

let popEl = null;
let popWired = false;
let popRerender = null;

function pop() {
    if (!popEl) popEl = document.getElementById('pr-autopilot-pop');
    return popEl;
}

/** Open or close the header panel for one of the current session's PRs. */
export function toggleHeaderAutopilot(key, rerender) {
    state.autopilotOpen = state.autopilotOpen === key ? null : key;
    rerender();
}

/**
 * Draw the header panel for `state.autopilotOpen`, if that is one of `prs`.
 * `onChanged` refetches the header's PR records.
 */
export function renderHeaderAutopilot(prs, sessionId, rerender, onChanged) {
    const host = pop();
    if (!host) return;
    const pr = state.autopilotOpen
        ? prs.find(p => p.repo && autopilotKey(p.repo, p.number) === state.autopilotOpen)
        : null;
    if (!pr) state.autopilotOpen = null;
    host.hidden = !pr;
    const close = () => { state.autopilotOpen = null; rerender(); };
    render(pr ? autopilotPanel({ ...pr, sessionId }, { rerender, onChanged, onClose: close }) : null, host);

    popRerender = rerender;
    if (!popWired) {
        popWired = true;
        document.addEventListener('mousedown', (e) => {
            if (!state.autopilotOpen) return;
            if (host.contains(e.target) || e.target.closest('.ap-chip')) return;
            closeHeaderAutopilot();
        });
    }
}

/** Close the header panel, if it is open. True when there was one to close. */
export function closeHeaderAutopilot() {
    if (!state.autopilotOpen) return false;
    state.autopilotOpen = null;
    if (popRerender) popRerender();
    return true;
}
