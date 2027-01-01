// Temporary chats: the box that starts one, and the words that say when one goes.
//
// The bridge owns the clock and does the deleting (bridge/temp-chats.js). This
// side asks for one (`temp` on POST /api/sessions), draws `expiresAt` from the
// session's summary, and repaints that as the minutes pass.
//
// **Its own small dialog, not Start a session with rows hidden.** That one is
// about where a session runs and what it may touch, and a temporary chat has no
// answer to either: no directory, worktree, draft or orchestrator.
//
// Imports app.js, which imports this: safe because nothing here reads one of its
// bindings at load, only when a function is called.

import { post } from './api.js';
import { BOOT_PREFS } from './boot.js';
import { closeModal, closeOnClickOutside, dom, openModal, toast } from './dom.js';
import { state } from './state.js';
import { html, render, useEffect, useRef, useState } from './vendor/preact.js';
import { fillSelectFor } from './models.js';
import { enterSends } from './composer/send.js';
import { openSessionSoon, renderHeader } from './transcript/conversation.js';
import { renderRail } from './app.js';

export const PRESETS = [[5, '5 minutes'], [15, '15 minutes'], [60, '1 hour'], [240, '4 hours'], [1440, '1 day']];
const MAX_MINUTES = 7 * 24 * 60;

export const tempChatsOn = () => BOOT_PREFS.tempChats.enabled !== false;

// ── when it goes ─────────────────────────────────────────────────────────

/** "18m", "3h 20m", "2d": what is left, rounded up, so it never says 0. */
function left(ms) {
    const m = Math.max(1, Math.ceil(ms / 60_000));
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
    return h % 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${Math.floor(h / 24)}d`;
}

const length = (min) => left(min * 60_000);

/** A temporary chat's state in a few words, and the whole rule for a tooltip. */
export function tempWords(t, now = Date.now()) {
    if (t.expiry === 'leave') {
        return { text: 'until you leave', tip: 'Deleted as soon as no window has it open' };
    }
    const tip = t.clock === 'reply' ? `Deleted ${length(t.minutes)} after the last response, even while it is open`
        : `Deleted ${length(t.minutes)} after you leave it. The timer does not run while it is open`;
    if (t.expiresAt) return { text: `${left(t.expiresAt - now)} left`, tip };
    return { text: t.clock === 'reply' ? `${length(t.minutes)} after reply` : `${length(t.minutes)} once you leave`, tip };
}

/** The summary's `temp` as last listed. The one on `state.current` is from when it was opened. */
export function tempOf(s) {
    const row = s && state.sessions.find(x => x.sessionId === s.sessionId);
    return (row && row.temp) || (s && s.temp) || null;
}

/** The header's countdown, after the list has been read again or a minute has gone. */
export function paintTempHeader() {
    if (state.current && !state.agent && tempOf(state.current)) renderHeader();
}

// ── starting one ─────────────────────────────────────────────────────────

let opened = 0;

export function openTempChat() {
    opened++;
    paint(true);
    openModal(dom.tempScrim);
}

function close() { closeModal(dom.tempScrim, () => paint(false)); }

const paint = (up) => render(up ? html`<${Compose} key=${opened} />` : null, dom.tempForm);

function Compose() {
    const d = BOOT_PREFS.tempChats;
    const [text, setText] = useState('');
    const [goes, setGoes] = useState(d.expiry === 'leave' ? 'leave'
        : PRESETS.some(([m]) => m === d.minutes) ? String(d.minutes) : 'custom');
    const [custom, setCustom] = useState(d.minutes % 60 ? d.minutes : d.minutes / 60);
    const [unit, setUnit] = useState(d.minutes % 60 ? 1 : 60);
    const [clock, setClock] = useState(d.clock);
    const [test, setTest] = useState(false);
    const [busy, setBusy] = useState(false);
    const box = useRef(null);
    const model = useRef(null);
    const effort = useRef(null);

    useEffect(() => {
        box.current.focus();
        fillSelectFor(model.current, 'model');
        fillSelectFor(effort.current, 'effort');
    }, []);

    const minutes = goes === 'leave' ? d.minutes : goes === 'custom' ? Math.round(Number(custom) * unit) : Number(goes);
    const okTime = Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_MINUTES;
    const ready = text.trim() && okTime && !busy;

    const start = async (e) => {
        if (e) e.preventDefault();
        if (!ready) return;
        setBusy(true);
        try {
            const r = await post('/api/sessions', {
                prompt: text.trim(), permissionMode: 'auto',
                model: model.current.value || undefined, effort: effort.current.value || undefined,
                temp: { expiry: goes === 'leave' ? 'leave' : 'timer', minutes, clock },
                ...(state.dev ? { test } : {}),
            });
            close();
            openSessionSoon(r.sessionId);
        } catch (err) {
            setBusy(false);
            toast(`Could not start the chat: ${err.message}`, 'error');
        }
    };

    return html`<form class="temp-form" onSubmit=${start}>
        <div class="modal-body">
            <div class="field">
                <textarea ref=${box} rows="5" aria-label="Message" placeholder="Ask something you don't need to keep"
                    value=${text} onInput=${(e) => setText(e.currentTarget.value)}
                    onKeyDown=${(e) => { if (enterSends(e)) start(e); }}></textarea>
            </div>
            <div class="opts temp-opts">
                <span class="opt"><label for="temp-goes">Disappears</label>
                    <select id="temp-goes" value=${goes} onChange=${(e) => setGoes(e.currentTarget.value)}>
                        <option value="leave">When I leave</option>
                        ${PRESETS.map(([m, label]) => html`<option key=${m} value=${String(m)}>After ${label}</option>`)}
                        <option value="custom">Custom…</option>
                    </select></span>
                ${goes === 'custom' ? html`<span class="opt">
                    <input class="when-in num" type="number" min="1" step="any" aria-label="How long" value=${custom}
                        aria-invalid=${String(!okTime)} onInput=${(e) => setCustom(e.currentTarget.value)} />
                    <select aria-label="Unit" value=${String(unit)} onChange=${(e) => setUnit(Number(e.currentTarget.value))}>
                        <option value="1">minutes</option><option value="60">hours</option><option value="1440">days</option>
                    </select></span>` : null}
                ${goes === 'leave' ? null : html`<span class="opt"><label for="temp-clock">Counted from</label>
                    <select id="temp-clock" value=${clock} onChange=${(e) => setClock(e.currentTarget.value)}>
                        <option value="away">When I leave the chat</option>
                        <option value="reply">The last response</option>
                    </select></span>`}
                <span class="opt"><label for="temp-model">Model</label>
                    <select id="temp-model" ref=${model}><option value="">Default</option></select></span>
                <span class="opt"><label for="temp-effort">Effort</label>
                    <select id="temp-effort" ref=${effort}><option value="">Default</option></select></span>
            </div>
            <p class="temp-note" role=${okTime ? null : 'alert'}>${!okTime ? 'Choose between 1 minute and 7 days.'
                : goes === 'leave' ? 'Opening another chat or closing the window deletes it, even mid-answer. This can’t be undone.'
                    : `${tempWords({ expiry: 'timer', minutes, clock }).tip}. This can’t be undone.`}</p>
            ${state.dev ? html`<label class="check"><input type="checkbox" checked=${test}
                onChange=${(e) => setTest(e.currentTarget.checked)} /> Test session — dev only</label>` : null}
        </div>
        <div class="modal-foot">
            <button class="btn quiet" type="button" onClick=${close}>Cancel</button>
            <span class="spacer"></span>
            <button class="btn primary" type="submit" disabled=${!ready}>${busy ? 'Starting' : 'Start'}</button>
        </div>
    </form>`;
}

export function wireTempChat() {
    dom.tempScrim.querySelector('[data-close-temp]').addEventListener('click', close);
    closeOnClickOutside(dom.tempScrim, close);
    setInterval(() => {
        if (!state.sessions.some(s => s.temp && s.temp.expiresAt)) return;
        renderRail();
        paintTempHeader();
    }, 15_000);
}
