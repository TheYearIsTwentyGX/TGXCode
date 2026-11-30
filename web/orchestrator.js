// An orchestrator's plumbing, and the one line above the composer that goes with
// it — bridge/orchestrators.js has what an orchestrator is.
//
// The orchestrator is drawn as a page of its own (web/orchestrator-page.js):
// that is what opens by default, with the conversation as a column beside it.
// This file is what that page and everything else stand on:
//
//   - **loading** the payload for the session on screen, and replacing it whole
//     when the `orchestrator` event says it moved;
//   - **the role**, turned on and off from the header button;
//   - the line in `#orch-dock`: in the plain conversation, a strip saying how
//     the workers stand and how to get back to the page (and the pause, with
//     Resume); on a worker, a line naming its orchestrator, so the way back up is
//     never more than a click;
//   - the pieces the page reuses — the inbox list, the settings form, Resume.
//
// Preact, rendered from `state.orch`, which is the bridge's `orchestrator`
// payload for the session on screen. Nothing here touches its own DOM.

import { html, render } from './vendor/preact.js';
import { state } from './state.js';
import { dom, toast } from './dom.js';
import { del, get, post, put } from './api.js';
import { ago, clip } from './format.js';
import { grow, isUp, morph } from './motion.js';
import { orchPageUp, paintOrchPage, setOrchPageMode } from './orchestrator-page.js';
import { needsYou, progress } from './orchestrator-model.js';
import { EFFORTS, MODELS } from './models.js';

const KIND_LABEL = {
    plan: 'Plan', permission: 'Permission', ask: 'Question for it', question: 'Question',
    update: 'Update', done: 'Done', turn: 'Turn report', note: 'Note', task: 'Task from you',
};

export function goTo(id) {
    // Imported at call time: conversation.js imports this module, and a static
    // import back would make the two wait on each other at load.
    import('./transcript/conversation.js').then(m => m.openSession(id));
}

// Called whenever the payload is drawn, so app.js can repaint the composer's
// model and effort pickers — they show this orchestrator's own setting when it
// has one. A setter rather than an import: app.js imports this module.
let afterPaint = () => {};
export function onOrchestratorPaint(fn) { afterPaint = fn; }

/**
 * The composer's model or effort picker, changed on an orchestrator whose own
 * setting decides it: the change is saved as that setting, so the picker and
 * the popover are one control and never disagree. `patch` is
 * `{orchestratorModel}` or `{orchestratorEffort}`; null clears it.
 */
export function saveOwnModel(patch) {
    const p = state.orch;
    if (p) saveSettings(p, patch);
}

/** Fetch the payload for the session on screen, if it has a part in one. */
export async function loadOrchestrator() {
    const s = state.current;
    state.orch = null;
    if (!s || (!s.orchestrator && !s.worker)) { paintOrchestrator(); return; }
    const id = s.orchestrator ? s.sessionId : s.worker.orchestratorId;
    try {
        const p = await get(`/api/sessions/${id}/orchestrator`);
        if (!state.current || state.current.sessionId !== s.sessionId) return;
        state.orch = p.enabled ? p : null;
    } catch {
        state.orch = null;
    }
    paintOrchestrator();
}

/** The `orchestrator` event: replace the payload if it is about what is on screen. */
export function onOrchestratorEvent(p) {
    const s = state.current;
    if (!s) return;
    const mine = s.sessionId === p.orchestratorId
        || (s.worker && s.worker.orchestratorId === p.orchestratorId);
    if (!mine) return;
    state.orch = p.enabled ? p : null;
    paintOrchestrator();
}

/** Turn the role on or off for the session on screen. */
export async function toggleOrchestrator() {
    const s = state.current;
    if (!s) return;
    if (s.worker) {
        toast('A worker cannot be an orchestrator — orchestrators only go one level deep.', 'error');
        return;
    }
    const on = !s.orchestrator;
    if (!on && !window.confirm('Stop this session being an orchestrator? Its workers carry on as '
        + 'ordinary sessions, and its inbox is discarded.')) return;
    try {
        const p = await put(`/api/sessions/${s.sessionId}/orchestrator`, { enabled: on });
        s.orchestrator = on ? { inbox: 0, workers: 0, paused: false } : null;
        state.orch = p.enabled ? p : null;
        toast(on
            ? (p.restarted === 'after-turn'
                ? 'Marked as an orchestrator. It gets its tools when this turn ends.'
                : 'Marked as an orchestrator. It gets its tools on the next message.')
            : 'No longer an orchestrator.', 'ok');
    } catch (err) {
        toast(`Could not change that: ${err.message}`, 'error');
    }
    paintOrchestratorButton();
    paintOrchestrator();
}

export function paintOrchestratorButton() {
    const s = state.current;
    if (!dom.btnOrch || !s) return;
    const on = !!s.orchestrator;
    dom.btnOrch.hidden = !!s.worker;
    dom.btnOrch.classList.toggle('on', on);
    dom.btnOrch.setAttribute('aria-pressed', String(on));
    dom.btnOrch.title = on ? 'This session is an orchestrator — click to turn that off'
        : 'Make this session an orchestrator of worker sessions';
}

/**
 * Draw everything orchestrator-shaped for the session on screen: the page, and
 * the line in `#orch-dock`, growing it open or shrinking it shut as it comes and
 * goes.
 *
 * The line sits in the flex column under the transcript, so the transcript
 * lengthens and shortens with it frame by frame rather than jumping. A closing
 * one keeps what it showed until it has shut, so it does not empty first and
 * then collapse an empty box. On the page there is no line: the page is where
 * all of it is.
 */
export function paintOrchestrator() {
    afterPaint();
    const d = dom.orchDock;
    if (!d) return;
    const s = state.current;
    const p = state.orch;
    paintOrchPage();
    const show = !!s && !!p && !orchPageUp() && (s.sessionId === p.orchestratorId || !!s.worker);
    if (!show) {
        grow(d, false, { onGone: () => render(null, d) });
        return;
    }
    const tree = s.worker ? workerLine(s, p) : strip(p);
    if (isUp(d)) { morph(d, () => render(tree, d)); return; }
    render(tree, d);
    grow(d, true);
}

/**
 * Hold the dock's place while a session's orchestrator payload is on the wire.
 *
 * Called as a conversation is opened, from what the rail already knows: a
 * session that has no part in an orchestrator loses the dock at once, rather
 * than when its transcript finishes loading, and one that has a part shows a
 * placeholder instead of the dock of the session you just left.
 */
export function holdOrchestrator(s) {
    const d = dom.orchDock;
    if (!d) return;
    state.orch = null;
    // An orchestrator opening onto its page draws the page's own placeholder;
    // there is no line under it to hold.
    if (!s || (!s.orchestrator && !s.worker) || orchPageUp()) { paintOrchestrator(); return; }
    const tree = html`<div class="orch orch-loading" role="status" aria-label="Loading the orchestrator">
        <div class="skel orch-skel-line"></div>
    </div>`;
    if (isUp(d)) { morph(d, () => render(tree, d)); return; }
    render(tree, d);
    grow(d, true);
}

/**
 * "from your draft “…”" — where a worker began. Here rather than imported from
 * the page module, which imports this one.
 */
function originText(o) {
    return o.from === 'draft' ? `from your draft${o.title ? ` \u201c${o.title}\u201d` : ''}`
        : `from the Start dialog${o.title ? ` (\u201c${o.title}\u201d)` : ''}`;
}

function workerLine(s, p) {
    const self = p.workers.find(w => w.id === s.sessionId);
    // "Worker of <its title>", the title being the way there. It said
    // "orchestrator" three times — a tag, a sentence and a button — and never
    // which one.
    const host = state.sessions.find(x => x.sessionId === p.orchestratorId);
    return html`<div class="orch-worker-line">
        <span>Worker of</span>
        <button class="orch-link" type="button" title="Open the orchestrator"
            onClick=${() => goTo(p.orchestratorId)}>${host ? clip(host.title, 60) : 'its orchestrator'}</button>
        ${self && (self.origin || self.closedAt) ? html`<span>${[
            self.origin ? originText(self.origin) : '', self.closedAt ? 'closed' : '',
        ].filter(Boolean).join(', ')}</span>` : null}
    </div>`;
}

/**
 * The plain conversation's line back to the page: how the workers stand, what
 * is waiting on you, and the button that brings the page back. The pause, when
 * there is one, is the whole line — it is the one thing that stops everything.
 */
function strip(p) {
    if (p.paused) {
        return html`<div class="orch-paused">
            <span>${`Paused — ${p.paused.reason}.`}${p.paused.resumeAt
                ? html` <span class="orch-wake">${`Carries on by itself at ${clockAt(p.paused.resumeAt)}.`}</span>`
                : null}</span>
            <button type="button" onClick=${resume}>Resume</button>
        </div>`;
    }
    const prStatusOf = (id) => { const r = state.railPrs.get(id); return r ? r.status : null; };
    const g = progress(p, { prStatusOf });
    const needs = needsYou(p, { orchRunner: state.runner })
        .filter(n => !(n.kind === 'decision' && n.decision.answeredAt)).length;
    return html`<div class="orch-strip">
        ${needs ? html`<span class="orch-strip-needs">${`${needs} need${needs === 1 ? 's' : ''} you`}</span>` : null}
        <span class="orch-strip-facts">${`${g.running} of ${g.max} running`
            + `${g.queued ? ` · ${g.queued} queued` : ''} · ${g.finished} of ${g.total} finished`}</span>
        <button class="lbtn" type="button" onClick=${() => {
            setOrchPageMode(p.orchestratorId, 'overview');
            // This button goes with the strip; the header's switch is where it went.
            requestAnimationFrame(() => { const b = document.querySelector('#orch-seg button[aria-pressed="true"]'); if (b) b.focus(); });
        }}>Overview</button>
    </div>`;
}

function workerTitle(p, id) {
    const w = id && p.workers.find(x => x.id === id);
    return w ? (w.title || 'untitled worker') : null;
}

/** The inbox, newest first — the page's Activity fold. */
export function inboxList(p) {
    const items = p.inbox.slice(0, 40);
    if (!items.length) return html`<div class="orch-empty">Nothing has arrived yet.</div>`;
    return html`<ul class="orch-items">${items.map(i => html`
        <li key=${i.id} class="orch-item" data-status=${i.status} data-kind=${i.kind}>
            <div class="orch-item-head">
                <span class="orch-kind">${KIND_LABEL[i.kind] || i.kind}</span>
                ${i.workerId ? html`<button class="orch-link" type="button" title=${workerTitle(p, i.workerId) || 'worker'}
                    onClick=${() => goTo(i.workerId)}>
                    ${clip(workerTitle(p, i.workerId) || 'worker', 40)}</button>` : null}
                <span class="orch-when">${ago(i.at)}</span>
                <span class="orch-status">${statusWord(i)}</span>
                ${(i.status === 'new' || i.status === 'read') && i.kind !== 'task' ? html`
                    <button class="orch-x" type="button" title="Dismiss" onClick=${() => dismiss(p, i)}>×</button>`
                    : null}
            </div>
            <details class="orch-text">
                <summary>${clip(i.text, 160) || '(empty)'}</summary>
                <pre>${i.text}</pre>
            </details>
        </li>`)}</ul>`;
}

function statusWord(i) {
    if (i.status === 'new') return 'unread';
    if (i.status === 'read') return i.requestId ? 'read · waiting' : 'read';
    if (i.status === 'stale') return 'gone';
    return `${i.outcome || 'done'}${i.by ? ` · by ${i.by}` : ''}`;
}

// The windows "all limits" checks, in the order a person reads them.
const LIMITS = [
    ['five_hour', 'Five-hour'], ['seven_day', 'Weekly'],
    ['seven_day_opus', 'Weekly, Opus'], ['seven_day_sonnet', 'Weekly, Sonnet'],
];

/** "4:00 PM", or "Fri 4:00 PM" when it is not today — when a pause lifts. */
export function clockAt(ms) {
    const d = new Date(ms);
    const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const day = d.toDateString() === new Date().toDateString()
        ? time : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
    // How far off, which is the number somebody glancing at it wants.
    const mins = Math.max(1, Math.round((ms - Date.now()) / 60_000));
    return `${day} (in ${mins < 90 ? `${mins}m` : `${Math.round(mins / 60)}h`})`;
}

/**
 * Under the auto-resume box, when the orchestrator set it for itself with
 * `set_auto_resume`: who, when and why. Nothing once the user has toggled it.
 */
function autoResumeNote(u) {
    const by = u.autoResumeBy;
    if (!by || by.by !== 'agent') return null;
    const a = ago(by.at);
    const when = !a ? '' : a === 'now' ? ' just now' : /\d$/.test(a) ? ` on ${a}` : ` ${a} ago`;
    return html`<div class="orch-note">Turned ${u.autoResume ? 'on' : 'off'} by the orchestrator${when}${
        by.reason ? ` \u2014 ${by.reason}` : ''}</div>`;
}

/**
 * Every worker's budget (bridge/budget.js): dollars for Claude workers, tokens
 * for Codex ones. Empty is no limit. spawn_worker may ask for less, never more.
 */
function budgetSetting(s, save) {
    const b = s.workerBudget || {};
    const set = (key, raw) => {
        const n = Number(String(raw).replace(/[$,\s]/g, ''));
        const next = { ...b };
        if (raw === '' || !(n > 0)) delete next[key];
        else next[key] = key === 'tokens' ? Math.round(n) : n;
        save({ workerBudget: Object.keys(next).length ? next : null });
    };
    const hint = 'API-equivalent: the tokens a worker uses at API list prices. On a Claude plan this is an '
        + 'estimate, not a charge. Past it the bridge stops the worker and tells you and the orchestrator.';
    return html`<label class="orch-line" title=${hint}><span class="orch-nw">Stop a worker past
        $<input type="text" inputmode="decimal" name="budgetUsd" size="5" placeholder="none"
            defaultValue=${b.usd || ''} key=${`bu:${b.usd || ''}`}
            onChange=${(e) => set('usd', e.target.value)} /></span> API-equivalent <span class="orch-nw">or
        <input type="text" inputmode="numeric" name="budgetTokens" size="8" placeholder="none"
            defaultValue=${b.tokens || ''} key=${`bt:${b.tokens || ''}`}
            onChange=${(e) => set('tokens', e.target.value)} /></span> Codex tokens</label>`;
}

/** The orchestrator's own settings — the page's settings popover. */
export function settings(p) {
    const s = p.settings;
    const save = (patch) => saveSettings(p, patch);
    const off = !s.usageStop.enabled;
    const all = s.usageStop.window === 'all';
    // Text and fields share one run of inline flow, so a narrow popover wraps
    // them as phrases — a field stays with the words before it (.orch-nw) — and
    // a checkbox keeps its label beside it, wrapped lines hanging under the text
    // rather than the box. The spaces are written on the same line as the
    // words: htm drops whitespace that holds a newline.
    return html`<div class="orch-settings">
        <label class="orch-line"><span class="orch-nw">At most <input type="number" name="maxRunning"
            min="1" max="10" defaultValue=${s.maxRunning} key=${`max:${s.maxRunning}`}
            onChange=${(e) => save({ maxRunning: Number(e.target.value) })} /></span> workers running <span class="orch-nw">at once</span></label>
        <label class="orch-check"><input type="checkbox" checked=${s.worktree}
            onChange=${(e) => save({ worktree: e.target.checked })} /><span>Start each worker in its own worktree</span></label>
        ${modelSettings(s, save, p.runtime)}
        ${budgetSetting(s, save)}
        <label class="orch-check"><input type="checkbox" checked=${s.usageStop.enabled}
            onChange=${(e) => save({ usageStop: { enabled: e.target.checked } })} /><span>${all
            ? 'Stop everything past any of these limits '
            : html`<span class="orch-nw">Stop everything at <input type="number" name="percent"
                min="1" max="100" defaultValue=${s.usageStop.percent} key=${`pct:${s.usageStop.percent}`} disabled=${off}
                onChange=${(e) => save({ usageStop: { percent: Number(e.target.value) } })} /></span> % of `}<select
                value=${s.usageStop.window} disabled=${off}
                onChange=${(e) => save({ usageStop: { window: e.target.value } })}>
                <option value="five_hour">the five-hour window</option>
                <option value="seven_day">the weekly window</option>
                <option value="seven_day_opus">the weekly Opus window</option>
                <option value="seven_day_sonnet">the weekly Sonnet window</option>
                <option value="all">all limits</option>
            </select></span></label>
        ${all ? html`<div class="orch-limits">${LIMITS.map(([w, label]) => html`
            <label key=${w}>${label}
                <input type="number" name=${`limit-${w}`} min="1" max="100" placeholder="off"
                    defaultValue=${s.usageStop.limits[w] ?? ''} disabled=${off}
                    key=${`lim:${w}:${s.usageStop.limits[w] ?? ''}`}
                    onChange=${(e) => {
                        const v = e.target.value.trim();
                        save({ usageStop: { limits: { [w]: v === '' ? null : Number(v) } } });
                    }} />%</label>`)}
            <div class="orch-note">Leave one empty to ignore that window.</div>
        </div>` : null}
        ${codexCutoff(p, save, off)}
        <label class="orch-check"><input type="checkbox" checked=${!!s.usageStop.autoResume} disabled=${off}
            onChange=${(e) => save({ usageStop: { autoResume: e.target.checked } })} /><span>Carry on by itself when the window resets</span></label>
        ${autoResumeNote(s.usageStop)}
        ${whereItRuns(p)}
        <div class="orch-note">The defaults for new orchestrators, and text added to every
            orchestrator's instructions, are in Settings › Orchestrators.</div>
    </div>`;
}

/** `<option>`s for a model or effort picker, after whatever the caller puts first. */
const modelOptions = (kind) => (kind === 'effort' ? EFFORTS.map(e => ({ id: e, label: e })) : MODELS)
    .map(m => html`<option key=${m.id} value=${m.id} title=${m.note || null}>${m.label || m.id}</option>`);

/**
 * Which models it and its workers run with. Its own: the composer's pick, or a
 * setting that wins over it (the composer then shows and edits the setting).
 * Its workers': its own choice per spawn, with a default for when it makes
 * none, or one model for all of them. A task the user handed over keeps the
 * user's pick either way — said here, since it is the exception to "fixed".
 */
/**
 * Codex's windows have one threshold between them (`usageStop.codexPercent`),
 * because their lengths are the plan's, not a fixed pair. Offered while anything
 * in this orchestration runs on Codex, which is also when it counts. The windows
 * above are Claude's, and are only watched while something runs on Claude.
 */
function codexCutoff(p, save, off) {
    const rts = p.runtimes || [];
    if (!rts.includes('codex')) return null;
    const v = p.settings.usageStop.codexPercent;
    return html`<label class="orch-line"><span class="orch-nw">Codex: stop at <input type="number"
        name="codexPercent" min="1" max="100" placeholder="off" defaultValue=${v ?? ''} disabled=${off}
        key=${`cx:${v ?? ''}`} onChange=${(e) => {
            const t = e.target.value.trim();
            save({ usageStop: { codexPercent: t === '' ? null : Number(t) } });
        }} /></span> % of <span class="orch-nw">any Codex window</span>${rts.includes('claude')
        ? null : html`<span class="orch-note"> — nothing here runs on Claude, so only this line applies.</span>`}</label>`;
}

function modelSettings(s, save, runtime = 'claude') {
    const choose = s.workerModel === 'choose';
    const chooseEffort = s.workerEffort === 'choose';
    const nul = (v) => v || null;
    // A Codex orchestrator's own model is Codex's, picked in its composer from
    // Codex's own list; these selects name Claude's models, so they are not offered.
    const own = runtime !== 'claude'
        ? html`<div class="orch-note">It runs on Codex, at the model its composer picks. The
            worker settings below are for Claude workers; a Codex worker runs on Codex's models.</div>`
        : html`<label class="orch-line"><span class="orch-nw">Orchestrator runs on <select name="orchestratorModel"
            value=${s.orchestratorModel || ''} onChange=${(e) => save({ orchestratorModel: nul(e.target.value) })}>
            <option value="">the composer's pick</option>${modelOptions('model')}
        </select></span> <span class="orch-nw">at <select name="orchestratorEffort"
            value=${s.orchestratorEffort || ''} onChange=${(e) => save({ orchestratorEffort: nul(e.target.value) })}>
            <option value="">the composer's effort</option>${modelOptions('effort')}
        </select></span></label>`;
    return html`<div class="orch-models">
        ${own}
        <label class="orch-line"><span class="orch-nw">Workers run on <select name="workerModel"
            value=${s.workerModel} onChange=${(e) => save({ workerModel: e.target.value })}>
            <option value="choose">what the orchestrator chooses</option>${modelOptions('model')}
        </select></span> <span class="orch-nw">at <select name="workerEffort"
            value=${s.workerEffort} onChange=${(e) => save({ workerEffort: e.target.value })}>
            <option value="choose">its choice of effort</option>${modelOptions('effort')}
        </select></span></label>
        ${choose || chooseEffort ? html`<label class="orch-line"><span class="orch-nw">When it does not say: </span>${choose
            ? html`<select name="workerDefaultModel" value=${s.workerDefaultModel || ''}
                onChange=${(e) => save({ workerDefaultModel: nul(e.target.value) })}>
                <option value="">the default model</option>${modelOptions('model')}
            </select> ` : null}${chooseEffort
            ? html`<select name="workerDefaultEffort" value=${s.workerDefaultEffort || ''}
                onChange=${(e) => save({ workerDefaultEffort: nul(e.target.value) })}>
                <option value="">the default effort</option>${modelOptions('effort')}
            </select>` : null}</label>` : null}
        <div class="orch-note">${`${choose
            ? 'It is told which models there are and when each fits, and picks per worker.'
            : `Every worker runs on ${s.workerModel}, whatever the orchestrator asks for — it is told when it was overridden.`
        } A task you hand it keeps the model you picked.`}</div>
    </div>`;
}

/**
 * Where it runs, and the ways to move it — see orchestration.moveTo on the
 * bridge. Move to main checkout only for one running in a worktree, which is
 * the one that cannot leave by itself; Move to… for anywhere else, with the
 * recent project directories offered. A move asked for mid-turn waits for the
 * turn to end, and says so here with a Cancel until it is made.
 */
function whereItRuns(p) {
    const at = p.location;
    if (!at) return null;
    const name = at.cwd.split('/').filter(Boolean).pop();
    const form = moveForm.orchId === p.orchestratorId;
    return html`<div class="orch-move">
        ${at.inWorktree
            ? html`<div class="orch-note">Running in the worktree <span class="orch-path" title=${at.cwd}>${name}</span>,
                not the project's main checkout.</div>`
            : html`<div class="orch-note">Running in <span class="orch-path" title=${at.cwd}>${clip(at.cwd, 48)}</span>.</div>`}
        ${at.pending ? html`<div class="orch-move-pending">
            <span class="orch-note">Moves to <span class="orch-path" title=${at.pending.cwd}>${clip(at.pending.cwd, 40)}</span>
                when its turn ends.</span>
            <button type="button" onClick=${() => cancelMove(p)}>Cancel</button>
        </div>` : null}
        <div class="orch-move-row">
            ${at.inWorktree ? html`<button type="button" onClick=${() => moveTo(p, null)}>Move to main checkout</button>` : null}
            ${form ? null : html`<button type="button" onClick=${() => openMoveForm(p)}>Move to…</button>`}
        </div>
        ${form ? html`<form class="orch-move-form" onSubmit=${(e) => {
            e.preventDefault();
            const cwd = e.target.elements.cwd.value.trim();
            if (cwd) moveTo(p, cwd);
        }}>
            <input name="cwd" type="text" list="orch-move-dirs" spellcheck="false" autocomplete="off"
                placeholder="/absolute/path" aria-label="Directory to move it to" defaultValue=${at.cwd} />
            <datalist id="orch-move-dirs">${moveForm.dirs.map(d => html`<option key=${d} value=${d} />`)}</datalist>
            <button type="submit">Move</button>
            <button type="button" onClick=${() => { moveForm = { orchId: null, dirs: [] }; paintOrchestrator(); }}>Close</button>
        </form>` : null}
    </div>`;
}

// The Move to… box: which orchestrator it is open on, and the recent project
// directories offered in it — fetched when it opens, as the New menu fetches its own.
let moveForm = { orchId: null, dirs: [] };

async function openMoveForm(p) {
    moveForm = { orchId: p.orchestratorId, dirs: [] };
    paintOrchestrator();
    try {
        const { projects = [] } = await get('/api/projects');
        if (moveForm.orchId !== p.orchestratorId) return;
        moveForm = { ...moveForm, dirs: projects.slice(0, 20).map(x => x.cwd) };
        paintOrchestrator();
    } catch { /* the box works without suggestions */ }
}

/** `cwd` null is the main checkout. */
async function moveTo(p, cwd, force = false) {
    const at = p.location;
    const where = cwd || at.projectCwd;
    if (!force && !window.confirm(`Move this orchestrator to ${where}?\n\n`
        + `Its next message starts it there instead of ${at.cwd}. If it is in the middle of a turn, `
        + 'the move waits for the turn to end; then its process is replaced by one resumed there, '
        + 'with the conversation intact. The directory it leaves is left as it is.')) return;
    try {
        const body = { ...(cwd ? { cwd } : {}), ...(force ? { force: true } : {}) };
        const next = await post(`/api/sessions/${p.orchestratorId}/orchestrator/move`, body);
        if (stillShowing(p.orchestratorId)) state.orch = next;
        moveForm = { orchId: null, dirs: [] };
        toast(next.queued ? `It moves to ${next.queued.cwd} when its turn ends.`
            : next.cancelled ? 'It already runs there; the waiting move was cancelled.'
                : next.moved && next.moved.restarted
                    ? `Moved to ${next.moved.to}. Its process was ended; the next message starts it there.`
                    : `Moved to ${next.moved.to}. The next message starts it there.`, 'ok');
    } catch (err) {
        const n = err.data && err.data.background;
        if (err.status === 409 && n && window.confirm(`${n} background task${n === 1 ? ' is' : 's are'} `
            + 'still running in it, and moving it stops them. Move it anyway?')) {
            return moveTo(p, cwd, true);
        }
        toast(`Could not move it: ${err.message}`, 'error');
    }
    paintOrchestrator();
}

async function cancelMove(p) {
    try {
        const next = await del(`/api/sessions/${p.orchestratorId}/orchestrator/move`);
        if (stillShowing(p.orchestratorId)) state.orch = next;
    } catch (err) {
        toast(`Could not cancel the move: ${err.message}`, 'error');
    }
    paintOrchestrator();
}

/** Whether a reply about this orchestrator is still about what is on screen. */
const stillShowing = (orchId) => !!state.orch && state.orch.orchestratorId === orchId;

async function saveSettings(p, patch) {
    // A number field is keyed by its value, so that a change from another
    // window replaces what it shows; the one just saved is replaced too, and
    // focus goes with it unless it is put back.
    const had = document.activeElement && document.activeElement.closest('.orch-settings')
        ? document.activeElement.name : null;
    try {
        const next = await put(`/api/sessions/${p.orchestratorId}/orchestrator`, { settings: patch });
        // Saved, but the window may have moved to another session meanwhile.
        if (stillShowing(p.orchestratorId)) state.orch = next;
        if (next.ownModelApplied === 'after-turn') {
            toast('Saved. The orchestrator switches when its current turn ends.', 'ok');
        }
    } catch (err) {
        toast(`Could not save that: ${err.message}`, 'error');
    }
    paintOrchestrator();
    if (had && (!document.activeElement || document.activeElement === document.body)) {
        const n = document.querySelector(`.orch-settings [name="${had}"]`);
        if (n) n.focus();
    }
}

async function dismiss(p, i) {
    try {
        await post(`/api/sessions/${p.orchestratorId}/orchestrator/inbox/${i.id}/dismiss`, {});
    } catch (err) {
        toast(`Could not dismiss that: ${err.message}`, 'error');
    }
}

export async function resume() {
    const p = state.orch;
    if (!p) return;
    try {
        const next = await post(`/api/sessions/${p.orchestratorId}/orchestrator/resume`, {});
        if (stillShowing(p.orchestratorId)) state.orch = next;
        toast('Resumed. Queued workers start, and the orchestrator is told what is waiting.', 'ok');
    } catch (err) {
        toast(`Could not resume: ${err.message}`, 'error');
    }
    paintOrchestrator();
}
