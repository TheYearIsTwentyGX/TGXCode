// Restore files to before a turn: the dialog, and which turns can offer it.
//
// The bridge snapshots the working tree before every turn it runs, under hidden
// git refs (bridge/checkpoints.js). This module loads the open session's list of
// those snapshots, says which turns have one (the button on a turn's row, and the
// item in its menu and the rail tick's), and draws the dialog that previews a
// restore and does it.
//
// **Preview first, always.** Opening the dialog asks the bridge what the restore
// would change, as a file list and a diff, and the `base` it answers with goes
// back with the restore: if the files moved since the preview, the bridge refuses
// (409 `stale`) and this asks again rather than writing over what it never showed.
// The bridge takes an undo checkpoint before writing anything, and the toast that
// follows a restore offers it.
//
// The file list is Preact, keyed by path; the diff is diff2html's HTML put into
// its own element, which Preact never renders into. `state.restore` is the dialog,
// `state.checkpoints` the open session's list.
//
// Imports app.js's neighbours, which import it back through rows.js. Safe only
// because nothing here reads an imported binding while the module evaluates.

import { get, post } from '../api.js';
import { can } from '../capabilities.js';
import { closeModal, closeOnClickOutside, openModal, toast } from '../dom.js';
import { clockOf, dateOf, plural } from '../format.js';
import { state } from '../state.js';
import { html, render } from '../vendor/preact.js';
import { editAndBranch } from '../composer/branch.js';

const $ = (id) => document.getElementById(id);
const sessionPath = (id) => `/api/sessions/${encodeURIComponent(id)}/checkpoints`;

// ── which turns have a checkpoint ─────────────────────────────────────────

/** Fetch the open session's checkpoints, then show or hide the row buttons. */
export async function loadCheckpoints() {
    const s = state.current;
    if (!s) return;
    const id = s.sessionId;
    let next;
    try {
        const r = await get(sessionPath(id));
        next = { sessionId: id, enabled: r.enabled !== false, list: r.checkpoints || [] };
    } catch {
        next = { sessionId: id, enabled: false, list: [] };
    }
    if (!state.current || state.current.sessionId !== id) return;
    state.checkpoints = next;
    paintRestoreButtons();
}

/**
 * The checkpoint taken before turn `turnId`: `{cp}` when there is one to restore,
 * `{cp: null, why}` when one was attempted and skipped, `null` when none was
 * attempted (the turn was run from a terminal, or before this existed).
 */
export function checkpointFor(turnId) {
    const c = state.checkpoints;
    if (!turnId || !c || !state.current || c.sessionId !== state.current.sessionId) return null;
    const mine = c.list.filter(e => e.kind === 'before' && e.turn === turnId);
    if (!mine.length) return null;
    const usable = [...mine].reverse().find(e => !e.skipped);
    if (usable) return { cp: usable };
    const last = mine[mine.length - 1];
    return { cp: null, why: last.skipped ? last.skipped.detail : 'no checkpoint was taken' };
}

/** The row buttons are drawn before the list arrives, hidden; this shows them. */
export function paintRestoreButtons() {
    for (const b of document.querySelectorAll('.ev-restore[data-turn]')) {
        const hit = checkpointFor(b.dataset.turn);
        b.hidden = !(hit && hit.cp);
    }
}

/**
 * The menu item for a turn, or null. A turn whose checkpoint was skipped still
 * gets one, saying why, so a missing Restore is explained rather than absent.
 */
export function restoreMenuItem(ev) {
    const hit = checkpointFor(ev && ev.id);
    if (!hit) return null;
    if (hit.cp) return { label: 'Restore files to before this turn…', onClick: () => openRestore(ev) };
    return {
        label: 'No file checkpoint before this turn',
        onClick: () => toast(`No checkpoint was taken before this turn: ${hit.why}.`, 'info', { ms: 7000 }),
    };
}

// ── the dialog ────────────────────────────────────────────────────────────

const CHANGE = {
    modify: { word: 'restore', title: 'Its content goes back to the checkpoint' },
    create: { word: 'recreate', title: 'Deleted since; it comes back' },
    delete: { word: 'remove', title: 'Created since; it is removed' },
    type: { word: 'retype', title: 'A file, link or mode change is undone' },
};

function turnLabel(ev) {
    const i = state.turns.findIndex(t => t.ev && t.ev.id === ev.id);
    return i < 0 ? 'this turn' : `turn ${i + 1} of ${state.turns.length}`;
}

/** Open the dialog for a turn of the open session, and ask for the preview. */
export function openRestore(ev, { cp = null } = {}) {
    const sessionId = state.current && state.current.sessionId;
    const hit = cp ? { cp } : checkpointFor(ev && ev.id);
    if (!sessionId || !hit || !hit.cp) {
        toast(hit && hit.why ? `No checkpoint before this turn: ${hit.why}.` : 'No file checkpoint before this turn.', 'info');
        return;
    }
    state.restore = {
        open: true, sessionId, ev, cp: hit.cp, loading: true, error: null, data: null,
        selected: new Set(), busy: false, label: cp ? 'the files before the restore' : turnLabel(ev),
    };
    paint();
    openModal($('restore-scrim'));
    fetchPreview();
}

async function fetchPreview() {
    const r = state.restore;
    if (!r) return;
    r.loading = true;
    r.error = null;
    paint();
    try {
        const data = await get(`${sessionPath(r.sessionId)}/${encodeURIComponent(r.cp.id)}/preview`);
        if (state.restore !== r) return;
        r.data = data;
        r.selected = new Set(data.files.map(f => f.path));
    } catch (err) {
        if (state.restore !== r) return;
        r.error = err.message;
    }
    r.loading = false;
    paint();
    paintDiff();
}

export function closeRestore() {
    if (!state.restore) return;
    state.restore = null;
    closeModal($('restore-scrim'), () => {
        render(null, $('restore-main'));
        render(null, $('restore-foot'));
        $('restore-diff').replaceChildren();
        $('restore-diff').hidden = true;
    });
}

function toggle(path) {
    const r = state.restore;
    if (!r || r.busy) return;
    if (r.selected.has(path)) r.selected.delete(path); else r.selected.add(path);
    paint();
}

function toggleAll() {
    const r = state.restore;
    if (!r || !r.data || r.busy) return;
    const all = r.selected.size === r.data.files.length;
    r.selected = all ? new Set() : new Set(r.data.files.map(f => f.path));
    paint();
}

async function doRestore({ branch = false } = {}) {
    const r = state.restore;
    if (!r || !r.data || r.busy || !r.selected.size) return;
    r.busy = true;
    r.error = null;
    paint();
    const every = r.selected.size === r.data.files.length;
    try {
        const out = await post(`${sessionPath(r.sessionId)}/${encodeURIComponent(r.cp.id)}/restore`,
            { base: r.data.base, ...(every ? {} : { paths: [...r.selected] }) });
        const { sessionId, ev } = r;
        closeRestore();
        afterRestore(sessionId, out);
        if (branch && ev && ev.kind === 'user') editAndBranch(ev);
    } catch (err) {
        if (state.restore !== r) return;
        r.busy = false;
        if (err.data && err.data.code === 'stale') {
            toast('The files changed since this preview. Here they are as they are now.', 'info');
            fetchPreview();
            return;
        }
        r.error = err.message;
        paint();
    }
}

function afterRestore(sessionId, out) {
    loadCheckpoints();
    const left = out.skipped && out.skipped.length
        ? ` ${plural(out.skipped.length, 'path')} could not be removed: ${out.skipped.slice(0, 3).join(', ')}.` : '';
    toast(`Restored ${plural(out.restored, 'file')}.${left}`, left ? 'warn' : 'ok', {
        ms: 20000,
        action: out.undo ? { label: 'Undo', onClick: () => undoRestore(sessionId, out.undo.id) } : null,
    });
}

/**
 * Undo straight from the toast: preview the undo checkpoint for its `base`, and
 * restore it. If anything moved since, show the dialog instead of guessing.
 */
async function undoRestore(sessionId, undoId) {
    const base = sessionPath(sessionId);
    try {
        const pv = await get(`${base}/${encodeURIComponent(undoId)}/preview`);
        const out = await post(`${base}/${encodeURIComponent(undoId)}/restore`, { base: pv.base });
        if (state.current && state.current.sessionId === sessionId) loadCheckpoints();
        toast(`Undone: ${plural(out.restored, 'file')} put back.`, 'ok', {
            ms: 20000,
            action: out.undo ? { label: 'Redo', onClick: () => undoRestore(sessionId, out.undo.id) } : null,
        });
    } catch (err) {
        if (err.data && err.data.code === 'stale' && state.current && state.current.sessionId === sessionId) {
            openRestore(null, { cp: { id: undoId } });
            return;
        }
        toast(`Could not undo: ${err.message}`, 'error', { ms: 8000 });
    }
}

// ── painting ──────────────────────────────────────────────────────────────

function FileRow({ f, on }) {
    const c = CHANGE[f.change] || CHANGE.modify;
    const counts = f.binary ? html`<span class="rs-bin">binary</span>`
        : html`${f.additions ? html`<span class="rs-add">+${f.additions}</span>` : null}
            ${f.deletions ? html`<span class="rs-del">−${f.deletions}</span>` : null}`;
    return html`<label class="rs-file" data-change=${f.change} key=${f.path}>
        <input type="checkbox" checked=${on} onChange=${() => toggle(f.path)} />
        <span class="rs-change" title=${c.title}>${c.word}</span>
        <span class="rs-path" title=${f.path}>${f.path}</span>
        ${f.outside ? html`<span class="rs-outside"
            title="Changed since this session's last turn, by something other than this session">changed outside</span>` : null}
        <span class="rs-counts">${counts}</span>
    </label>`;
}

function Main({ r }) {
    const cp = r.cp;
    const when = cp.at ? `${dateOf(new Date(cp.at).toISOString())} ${clockOf(new Date(cp.at).toISOString())}`.trim() : '';
    const files = r.data ? r.data.files : [];
    const n = r.selected.size;
    const outside = files.filter(f => f.outside).length;
    let body;
    if (r.loading) body = html`<p class="rs-note">Comparing the working tree with the checkpoint…</p>`;
    else if (!r.data) body = null;
    else if (!files.length) body = html`<p class="rs-note">The files already match this checkpoint. There is nothing to restore.</p>`;
    else {
        body = html`
            <div class="rs-listhead">
                <label class="rs-all"><input type="checkbox" checked=${n === files.length}
                    indeterminate=${n > 0 && n < files.length} onChange=${toggleAll} />
                    ${plural(files.length, 'file')} would change</label>
                ${outside ? html`<span class="rs-warn">${plural(outside, 'file')} changed outside this session since its last turn — untick ${outside === 1 ? 'it' : 'them'} to keep that work</span>` : null}
            </div>
            <div class="rs-files">${files.map(f => html`<${FileRow} key=${f.path} f=${f} on=${r.selected.has(f.path)} />`)}</div>`;
    }
    return html`
        <div class="modal-body rs-body">
            <p class="rs-what">Puts the files in <code>${(r.data && r.data.checkpoint.top) || cp.top || 'the repository'}</code>${' '}
                back as they were before ${r.label}${when ? html`, checkpointed ${when}` : null}.
                An undo checkpoint of the files as they are now is taken first. Staging, branches,
                ignored files and anything outside the repository are left alone.</p>
            ${body}
            ${r.data && r.data.truncated ? html`<p class="rs-note">The diff below is cut short; the file list is complete.</p>` : null}
            ${r.error ? html`<p class="rs-error" role="alert">${r.error}</p>` : null}
        </div>`;
}

function Foot({ r }) {
    const files = r.data ? r.data.files : [];
    const n = r.selected.size;
    const canBranch = r.ev && r.ev.kind === 'user' && can('send') && can('branchFromTurn');
    return html`
            <span class="spacer"></span>
            <button class="btn quiet" type="button" onClick=${closeRestore}>Cancel</button>
            ${r.error && !r.data ? html`<button class="btn" type="button" onClick=${fetchPreview}>Try again</button>` : null}
            ${canBranch && files.length ? html`<button class="btn" type="button" disabled=${r.busy || !n}
                title="Restore these files, then edit this turn and send it to a copy of the conversation cut back to before it"
                onClick=${() => doRestore({ branch: true })}>Restore and branch from here</button>` : null}
            <button class="btn primary" type="button" disabled=${r.busy || !n || r.loading}
                onClick=${() => doRestore()}>${r.busy ? 'Restoring…' : `Restore ${plural(n, 'file')}`}</button>`;
}

function paint() {
    const r = state.restore;
    const main = $('restore-main');
    if (!main) return;
    if (!r) { render(null, main); render(null, $('restore-foot')); return; }
    $('restore-title').textContent = r.cp && r.cp.kind === 'undo'
        ? 'Put back the files from before the restore' : 'Restore files to before this turn';
    render(html`<${Main} r=${r} />`, main);
    render(html`<${Foot} r=${r} />`, $('restore-foot'));
}

function paintDiff() {
    const r = state.restore;
    const box = $('restore-diff');
    if (!box) return;
    const d2h = window.Diff2Html;
    if (!r || !r.data || !r.data.patch || !d2h) { box.replaceChildren(); box.hidden = true; return; }
    box.hidden = false;
    box.innerHTML = d2h.html(r.data.patch, {
        outputFormat: 'line-by-line', drawFileList: false, matching: 'none',
        colorScheme: 'dark', renderNothingWhenEmpty: true, maxLineLengthHighlight: 2000,
    });
}

/** Once, at start-up: the dialog's close wiring. */
export function initRestore() {
    const scrim = $('restore-scrim');
    if (!scrim) return;
    for (const b of scrim.querySelectorAll('[data-close-restore]')) b.addEventListener('click', closeRestore);
    closeOnClickOutside(scrim, closeRestore);
}
