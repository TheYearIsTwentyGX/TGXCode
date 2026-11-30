// Compare the attempts of one prompt run several ways, and keep one.
//
// A group is started from Start a session with "Run N ways" (bridge/attempts.js
// has the model). This dialog lays its attempts side by side: what state each is
// in, what it changed since the commit they all started from, what it cost, how
// many turns it took. Each one's diff is a click away in the changes drawer the
// conversation already has, so nothing here re-renders a diff.
//
// **Keep this one asks first, in the dialog.** It archives every other attempt
// and stops any still working, and that is a decision with a cost; the step says
// what is about to happen, the way Delete-a-session does. Removing the losers'
// worktrees is a box on that step, and what it promises is only what the janitor
// will do: an attempt with uncommitted work keeps its worktree, and every branch
// is kept. The answer is drawn per attempt afterwards, reasons included.
//
// Preact, as web/worktrees.js does: cards keyed by session id, so a refresh as
// an attempt finishes moves nothing under the cursor. The dialog's state is
// `cur` here, for worktrees.js's reason: nothing outside the dialog reads it.

import { html } from './vendor/preact.js';
import { get, post } from './api.js';
import { state } from './state.js';
import { dom, closeModal, closeOnClickOutside, openModal, toast } from './dom.js';
import { ago } from './format.js';
import { paint } from './boards/parts.js';
import { money, tokens } from './boards/analytics.js';
import { openSession } from './transcript/conversation.js';
import { showChanges } from './transcript/changes.js';

/** The open dialog, or null. */
let cur = null;

const STATE_WORDS = {
    working: 'working', 'needs-you': 'needs you', idle: 'idle', stopped: 'not running', error: 'error', gone: 'gone',
};

const WHY = {
    dirty: 'uncommitted changes',
    'live-session': 'still running',
    locked: 'locked',
    'pr-open': 'its pull request is open',
    unreadable: 'git status could not be read',
    'not-safe': 'not safe',
    'cleanup-failed': 'its cleanup command failed',
    'not-a-worktree': 'not in a worktree',
};

/** Open the comparison for one group. */
export async function openAttempts(groupId) {
    cur = { groupId, data: null, error: null, loading: true, ask: null, removeTrees: !state.remote,
        busy: false, result: null };
    dom.tryTitle.textContent = 'Compare attempts';
    openModal(dom.tryScrim);
    draw();
    await load();
}

export function closeAttempts() {
    if (cur && cur.busy) return;   // a keep is running; its answer is coming here
    cur = null;
    closeModal(dom.tryScrim);
}

export function wireAttempts() {
    for (const n of dom.tryScrim.querySelectorAll('[data-close-try]')) n.addEventListener('click', closeAttempts);
    closeOnClickOutside(dom.tryScrim, closeAttempts);
}

/** `attempts-changed` or `sessions-changed`: refresh an open comparison, quietly. */
export function attemptsChanged(groupId = null) {
    if (!cur || cur.busy || (groupId && groupId !== cur.groupId)) return;
    clearTimeout(cur.reload);
    // Sessions change several times a second while attempts work; one read a
    // second is plenty for a diffstat.
    cur.reload = setTimeout(() => load(), 1000);
}

async function load() {
    const mine = cur;
    if (!mine) return;
    mine.loading = true;
    draw();
    try {
        mine.data = await get(`/api/attempts/${encodeURIComponent(mine.groupId)}`);
        mine.error = null;
        dom.tryTitle.textContent = `Compare · ${mine.data.group.name}`;
    } catch (err) {
        mine.error = err.message;
    }
    if (cur !== mine) return;
    mine.loading = false;
    draw();
}

async function keep(sessionId) {
    const mine = cur;
    if (!mine || mine.busy) return;
    mine.busy = true;
    draw();
    try {
        const r = await post(`/api/attempts/${encodeURIComponent(mine.groupId)}/keep`,
            { sessionId, ...(mine.removeTrees && !state.remote ? { removeWorktrees: true } : {}) });
        mine.result = r;
        mine.ask = null;
        const removed = (r.worktrees || []).filter(w => w.removed).length;
        toast(`Kept one. ${r.archived.length} archived`
            + (r.stopped.length ? `, ${r.stopped.length} stopped` : '')
            + (r.worktrees ? `, ${removed} worktree${removed === 1 ? '' : 's'} removed` : '') + '.', 'ok');
    } catch (err) {
        toast(`Could not keep it: ${err.message}`, 'error');
    }
    mine.busy = false;
    if (cur !== mine) return;
    await load();
}

/** Open an attempt's conversation, and optionally its changes drawer. */
async function go(a, changes = false) {
    if (cur && cur.busy) return;
    closeAttempts();
    await openSession(a.sessionId);
    if (changes) showChanges(true);
}

function draw() {
    if (!cur) return;
    paint(dom.tryBody, body(), { flip: false });
    paint(dom.tryFoot, foot(), { flip: false });
}

function body() {
    const { data, error } = cur;
    if (error) return html`<div key="err" class="try-note warn">${`Could not read the attempts: ${error}`}</div>`;
    if (!data) return html`<div key="wait" class="try-note">Reading attempts…</div>`;
    const g = data.group;
    return html`<div key="cmp" class=${`try-wrap${cur.loading ? ' loading' : ''}`}>
        <div class="try-summary">
            <span>${`${data.attempts.length} way${data.attempts.length === 1 ? '' : 's'}`}</span>
            <span class="sep">·</span>
            <span title=${g.base || ''}>${`from ${g.base ? g.base.slice(0, 8) : 'HEAD'}`}</span>
            <span class="sep">·</span>
            <span title=${new Date(g.createdAt).toLocaleString()}>${`started ${ago(new Date(g.createdAt).toISOString())}`}</span>
            ${g.keptId ? html`<span class="sep">·</span><span class="try-decided">decided</span>` : null}
        </div>
        ${g.prompt ? html`<div class="try-prompt" title=${g.prompt}>${g.prompt}</div>` : null}
        ${cur.ask ? confirm() : null}
        ${cur.result ? outcome() : null}
        <div class="try-grid" style=${`--try-cols: ${Math.max(2, data.attempts.length)}`}>
            ${data.attempts.map(card)}
        </div>
    </div>`;
}

function diffBits(d) {
    if (!d) return html`<span class="try-dim">no worktree to read</span>`;
    const parts = [];
    parts.push(html`<span key="add" class="try-add">${`+${d.added}`}</span>`);
    parts.push(html`<span key="del" class="try-del">${`−${d.deleted}`}</span>`);
    parts.push(html`<span key="f" class="try-dim">${`${d.files} file${d.files === 1 ? '' : 's'}`}</span>`);
    return parts;
}

function card(a) {
    const kept = a.kept === true;
    const lost = a.kept === false;
    const d = a.diff;
    const spent = !a.spend ? '—'
        : a.spend.basis === 'api-eq' ? `≈${money(a.spend.costUsd)}` : `${tokens(a.spend.tokens)} tok`;
    return html`<section key=${a.sessionId} data-id=${a.sessionId}
        class=${`try-card${kept ? ' kept' : ''}${lost ? ' lost' : ''}`}>
        <div class="try-head">
            <span class="try-num">${`#${a.index}`}</span>
            <span class="try-label">${a.label}</span>
            <span class=${`try-state ${a.state}`}>${STATE_WORDS[a.state] || a.state}</span>
        </div>
        ${a.activity && a.state === 'working' ? html`<div class="try-activity">${a.activity}</div>` : null}
        <dl class="try-stats">
            <dt>Changes</dt><dd>${diffBits(d)}</dd>
            <dt>Commits</dt><dd>${d ? String(d.commits) : '—'}${d && d.dirty
                ? html` <span class="try-warn">${`+ ${d.uncommitted} uncommitted`}</span>` : null}</dd>
            <dt>Cost</dt><dd title=${a.spend && a.spend.basis === 'api-eq' ? 'API-equivalent, at list prices' : ''}>${spent}</dd>
            <dt>Turns</dt><dd>${a.turns ? `${a.turns.user} · ${a.turns.tools} tool calls` : '—'}</dd>
        </dl>
        <div class="try-branch" title=${a.worktree ? a.worktree.path : ''}>
            ${a.worktree ? (a.worktree.exists ? a.worktree.branch : `${a.worktree.branch} · worktree removed`) : 'no worktree'}
        </div>
        ${a.lastTs ? html`<div class="try-dim try-when">${`last active ${ago(a.lastTs)}`}</div>` : null}
        <div class="try-actions">
            <button type="button" class="btn quiet" disabled=${a.state === 'gone'} onClick=${() => go(a)}>Open</button>
            <button type="button" class="btn quiet" disabled=${a.state === 'gone'} onClick=${() => go(a, true)}>Changes</button>
            <span class="spacer"></span>
            ${kept ? html`<span class="try-kept">Kept</span>`
                : html`<button type="button" class=${`btn ${cur.data.group.keptId ? 'quiet' : 'primary'} try-keep`} disabled=${cur.busy || a.state === 'gone'}
                    onClick=${() => { cur.ask = a.sessionId; cur.result = null; draw(); }}>Keep this one</button>`}
        </div>
    </section>`;
}

function confirm() {
    const a = cur.data.attempts.find(x => x.sessionId === cur.ask);
    if (!a) return null;
    const others = cur.data.attempts.filter(x => x.sessionId !== a.sessionId);
    const working = others.filter(x => x.state === 'working' || x.state === 'needs-you').length;
    return html`<div key="ask" class="try-confirm">
        <p class="try-confirm-lead">${`Keep #${a.index} · ${a.label}?`}</p>
        <p class="try-small">${`The other ${others.length} ${others.length === 1 ? 'is' : 'are'} archived`
            + (working ? `, and ${working} still working ${working === 1 ? 'is' : 'are'} stopped` : '')
            + '. Nothing is deleted: archived sessions stay in the Archived card.'}</p>
        ${state.remote ? html`<p class="try-small">Worktrees can only be removed at the machine they live on.</p>`
            : html`<label class="check">
                <input type="checkbox" checked=${cur.removeTrees}
                    onChange=${(e) => { cur.removeTrees = e.currentTarget.checked; draw(); }} />
                <span>Also remove their worktrees — only those with nothing uncommitted. Their branches are kept.</span>
            </label>`}
        <div class="try-confirm-actions">
            <button type="button" class="btn quiet" disabled=${cur.busy} onClick=${() => { cur.ask = null; draw(); }}>Back</button>
            <button type="button" class="btn primary" disabled=${cur.busy}
                onClick=${() => keep(a.sessionId)}>${cur.busy ? 'Keeping…' : 'Keep this one'}</button>
        </div>
    </div>`;
}

function outcome() {
    const r = cur.result;
    const byId = new Map(cur.data.attempts.map(a => [a.sessionId, a]));
    if (!r.worktrees) return null;
    return html`<div key="out" class="try-outcome">
        ${r.worktrees.map(w => {
            const a = byId.get(w.sessionId);
            const name = a ? `#${a.index} · ${a.label}` : w.sessionId;
            const why = (w.reasons && w.reasons.length ? w.reasons : [w.code]).filter(Boolean)
                .map(c => WHY[c] || c).join(', ');
            return html`<div key=${w.sessionId} class=${`try-out-row${w.removed ? ' ok' : ''}`}>
                <span class="try-out-name">${name}</span>
                <span>${w.removed ? `worktree removed, branch ${w.branch || ''} kept` : `worktree kept: ${why || w.error || 'not safe'}`}</span>
            </div>`;
        })}
    </div>`;
}

function foot() {
    return html`<button key="refresh" class="btn quiet" type="button" disabled=${cur.loading || cur.busy}
            onClick=${() => load()}>${cur.loading ? 'Reading…' : 'Refresh'}</button>
        <span key="sp" class="spacer"></span>
        <button key="close" class="btn" type="button" disabled=${cur.busy} onClick=${closeAttempts}>Close</button>`;
}
