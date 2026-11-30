// Review comments on the diff dialog, the chips they collect as in the Changes
// drawer, and "viewed" marks on the drawer's rows.
//
// The logic (parsing the diff, citing lines, composing the message) is in
// diff-comments.js, which has no DOM and is tested in node. This is the part
// that needs a page.
//
// **diff2html owns its DOM, and nothing here edits it.** Its markup is innerHTML
// set by paintDiff; touching a node of it would be undone by the next paint, and
// classes added to its rows would be guesses about markup a vendored upgrade can
// change. So:
//
// - Clicks are taken by **delegation** on #diff-body, and a row is identified by
//   reading its gutter number and which pane it is in — read, never written. A
//   WeakMap from row to its place in our own model of the diff is built after
//   each paint.
// - Everything drawn — the selection band, the marks on commented lines, the
//   editor — is a **layer of our own**, one absolutely positioned element
//   appended after diff2html's markup and drawn with Preact. Positions are
//   measured off the rows, so the layer scrolls with the body.
//
// Comments are kept per session in `state.review.comments`, mirrored to
// localStorage so closing the drawer, the dialog or the window loses none of
// them. Sending them is the composer's own send (`sendMessage`, canned), so they
// queue behind a running turn like any message, and reach a Codex session the
// way they reach a Claude one. They are cleared only when the bridge took it.
// localStorage is this browser's: the phone does not see comments in progress.
//
// This imports changes.js, which imports it back: safe for the reason given at
// the top of that file — nothing here reads an import at evaluation time.

import { dom, toast } from '../dom.js';
import { html, render } from '../vendor/preact.js';
import { state } from '../state.js';
import { sendMessage } from '../composer/send.js';
import { citation, commentRange, composeReview, lineIndex, makeComment, parseUnified,
    sortComments, viewKey } from './diff-comments.js';
import { closeDiff, openDiffAt, renderChanges } from './changes.js';

// ── storage ─────────────────────────────────────────────────────────────────

const COMMENTS_KEY = (sid) => `reviewComments:${sid}`;
const VIEWED_KEY = 'diffViewed';
// Enough for every file of a busy week; the oldest marks go first.
const VIEWED_MAX = 2000;

/** This session's comments, oldest first. Read from storage the first time it is asked. */
export function commentsFor(sessionId) {
    if (!sessionId) return [];
    const map = state.review.comments;
    if (!map.has(sessionId)) {
        let list = [];
        try { list = JSON.parse(localStorage.getItem(COMMENTS_KEY(sessionId)) || '[]'); } catch { /* none */ }
        map.set(sessionId, Array.isArray(list) ? list : []);
    }
    return map.get(sessionId);
}

function saveComments(sessionId, list) {
    state.review.comments.set(sessionId, list);
    try {
        if (list.length) localStorage.setItem(COMMENTS_KEY(sessionId), JSON.stringify(list));
        else localStorage.removeItem(COMMENTS_KEY(sessionId));
    } catch { /* full or refused: the in-memory copy still holds them */ }
    renderChanges();
    if (state.diff.open) paintSendButton();
    paintReview();
}

function upsertComment(sessionId, c) {
    const list = commentsFor(sessionId).filter(x => x.id !== c.id);
    saveComments(sessionId, [...list, c]);
}

export function removeComment(sessionId, id) {
    saveComments(sessionId, commentsFor(sessionId).filter(x => x.id !== id));
}

export function clearComments(sessionId) {
    saveComments(sessionId, []);
}

function viewedSet() {
    if (!state.review.viewed) {
        let keys = [];
        try { keys = JSON.parse(localStorage.getItem(VIEWED_KEY) || '[]'); } catch { /* none */ }
        state.review.viewed = new Set(Array.isArray(keys) ? keys : []);
    }
    return state.review.viewed;
}

export function isViewed(sessionId, row) {
    return viewedSet().has(viewKey(sessionId, row));
}

/** Mark a drawer row viewed, or not. Keyed on its change, so the next edit unmarks it. */
export function setViewed(sessionId, row, on) {
    const set = viewedSet();
    const key = viewKey(sessionId, row);
    // Re-inserted so the Set's order stays oldest-first for the cap below.
    set.delete(key);
    if (on) set.add(key);
    while (set.size > VIEWED_MAX) set.delete(set.values().next().value);
    try { localStorage.setItem(VIEWED_KEY, JSON.stringify([...set])); } catch { /* full */ }
    renderChanges();
    paintViewedToggle();
}

// ── sending ─────────────────────────────────────────────────────────────────

/**
 * Send this session's comments as one message, through the composer's send.
 *
 * Canned, so a half-typed message in the box stays where it is. Cleared only when
 * the bridge took it — sent or queued — so a refused send leaves every comment for
 * the Retry the send itself offers.
 */
export async function sendComments(sessionId) {
    const list = commentsFor(sessionId);
    if (!list.length) return;
    if (!state.current || state.current.sessionId !== sessionId) {
        toast('Open that session to send its comments.', 'warn');
        return;
    }
    const busy = state.runner && (state.runner.state === 'busy' || state.runner.state === 'starting');
    const n = list.length;
    const sent = await sendMessage({ text: composeReview(list), canned: true });
    if (!sent) return;
    clearComments(sessionId);
    if (state.diff.open) closeDiff();
    toast(busy ? `${n} ${n === 1 ? 'comment' : 'comments'} queued for after this turn.`
        : `${n} ${n === 1 ? 'comment' : 'comments'} sent.`, 'ok');
}

// ── the drawer ──────────────────────────────────────────────────────────────

const base = (p) => String(p).slice(String(p).lastIndexOf('/') + 1);

/** The chips, and Send and Clear. Nothing at all when there are no comments. */
export function reviewBlock(sessionId) {
    const list = sortComments(commentsFor(sessionId));
    if (!list.length) return null;
    const n = list.length;
    return html`<div key="review" class="ch-review">
        <div class="ch-head">
            <span class="ch-title">Review comments</span>
            <span class="ch-tally">${String(n)}</span>
        </div>
        <ul class="dc-chips">
            ${list.map(c => html`<li key=${c.id} class="dc-chip">
                <button type="button" class="dc-chip-go" title=${`${citation(c)}\n${c.body}`}
                        onClick=${() => openDiffAt(c)}>
                    ${base(c.path)}:${c.start === c.end ? c.start : `${c.start}-${c.end}`}${c.side === 'old' ? ' (old)' : ''}
                </button>
                <button type="button" class="dc-chip-x" aria-label=${`Remove the comment on ${citation(c)}`}
                        title="Remove" onClick=${() => removeComment(sessionId, c.id)}>×</button>
            </li>`)}
        </ul>
        <div class="dc-actions">
            <button type="button" class="btn small primary" onClick=${() => sendComments(sessionId)}>
                Send ${n} ${n === 1 ? 'comment' : 'comments'}</button>
            <button type="button" class="btn small" onClick=${() => clearComments(sessionId)}>Clear</button>
        </div>
    </div>`;
}

// ── the dialog ──────────────────────────────────────────────────────────────

// Our model of what is on screen, and each diff2html row's place in it. Rebuilt
// after every paint of the body; a row of an old paint is simply not in the map.
let model = [];
let rowAt = new WeakMap();
let rowsByFile = new Map();
// The layer: one element, kept across paints and re-appended after each, so the
// editor Preact drew inside it — and what is typed into it — survives a repaint.
let layer = null;
let focusEditor = false;

/** Whether the dialog is showing something that can be commented on. */
function commentable() {
    const d = state.diff;
    return d.open && d.kind !== 'scratch' && !!d.text && !d.loading && !d.error;
}

/** Forget the selection and editor — a different file, or the dialog closed. */
export function resetReview() {
    const d = state.diff;
    d.sel = null;
    d.editing = null;
    d.draft = '';
    d.offer = false;
}

/**
 * Called by paintDiff after diff2html's markup is in (or was kept). Builds the
 * row index when the markup is new, and draws the layer over it.
 */
export function afterDiffPaint(fresh) {
    dom.diffBody.classList.toggle('commentable', commentable());
    paintSendButton();
    paintViewedToggle();
    if (!commentable()) return;
    if (fresh) indexRows();
    if (!layer) {
        layer = document.createElement('div');
        layer.className = 'dc-layer';
    }
    if (layer.parentNode !== dom.diffBody) dom.diffBody.append(layer);
    paintReview();
}

function indexRows() {
    model = parseUnified(state.diff.text);
    rowAt = new WeakMap();
    rowsByFile = new Map();
    const wrappers = dom.diffBody.querySelectorAll('.d2h-file-wrapper');
    wrappers.forEach((w, fi) => {
        const file = model[fi];
        if (!file) return;
        const rows = [];
        const note = (tr, side, n) => {
            const at = lineIndex(file, side, n);
            if (at < 0) return;
            rowAt.set(tr, { fi, at });
            rows.push({ tr, at });
        };
        const panes = w.querySelectorAll('.d2h-file-side-diff');
        if (panes.length === 2) {
            panes.forEach((pane, pi) => {
                for (const td of pane.querySelectorAll('td.d2h-code-side-linenumber')) {
                    if (td.classList.contains('d2h-info')) continue;
                    const n = parseInt(td.textContent, 10);
                    if (Number.isFinite(n)) note(td.parentElement, pi === 0 ? 'old' : 'new', n);
                }
            });
        } else {
            for (const td of w.querySelectorAll('td.d2h-code-linenumber')) {
                if (td.classList.contains('d2h-info')) continue;
                const n2 = parseInt((td.querySelector('.line-num2') || {}).textContent, 10);
                const n1 = parseInt((td.querySelector('.line-num1') || {}).textContent, 10);
                if (Number.isFinite(n2)) note(td.parentElement, 'new', n2);
                else if (Number.isFinite(n1)) note(td.parentElement, 'old', n1);
            }
        }
        rowsByFile.set(fi, rows);
    });
}

/** The vertical extent of lines `from`..`to` of file `fi`, in the body's own coordinates. */
function extent(fi, from, to) {
    const rows = (rowsByFile.get(fi) || []).filter(r => r.at >= from && r.at <= to);
    if (!rows.length) return null;
    const body = dom.diffBody.getBoundingClientRect();
    let top = Infinity;
    let bottom = -Infinity;
    for (const { tr } of rows) {
        const r = tr.getBoundingClientRect();
        if (!r.height) continue;
        top = Math.min(top, r.top);
        bottom = Math.max(bottom, r.bottom);
    }
    if (top === Infinity) return null;
    const off = dom.diffBody.scrollTop - body.top;
    return { top: top + off, bottom: bottom + off };
}

function selRange() {
    const s = state.diff.sel;
    if (!s) return null;
    return { fi: s.fi, from: Math.min(s.anchor, s.focus), to: Math.max(s.anchor, s.focus) };
}

/** Draw the layer: what is selected, what has been commented, and the editor. */
export function paintReview() {
    if (!layer || !commentable() || layer.parentNode !== dom.diffBody) return;
    const d = state.diff;
    const sid = d.sessionId;
    const marks = [];
    const comments = commentsFor(sid);
    model.forEach((file, fi) => {
        for (const c of comments) {
            const r = commentRange(file, c);
            if (!r) continue;
            const box = extent(fi, r.from, r.to);
            if (box) marks.push({ c, fi, box });
        }
    });

    // Numbered as the message will number them, so the badge and the chip agree.
    const order = new Map(sortComments(comments).map((c, i) => [c.id, i + 1]));
    const sel = selRange();
    const selBox = sel ? extent(sel.fi, sel.from, sel.to) : null;
    const width = dom.diffBody.clientWidth;

    render(html`
        ${marks.map(({ c, box }) => html`<div key=${`m:${c.id}`}
                class=${`dc-mark${d.editing && d.editing.id === c.id ? ' on' : ''}`}
                style=${`top:${box.top}px;height:${box.bottom - box.top}px`}></div>
            <button key=${`b:${c.id}`} type="button" class="dc-badge"
                style=${`top:${box.top}px`} title=${`${citation(c)}\n${c.body}`}
                onClick=${() => editExisting(c)}>${String(order.get(c.id) || '')}</button>`)}
        ${selBox ? html`<div key="sel" class="dc-sel"
                style=${`top:${selBox.top}px;height:${selBox.bottom - selBox.top}px`}></div>` : null}
        ${selBox && d.offer && !d.editing ? html`<button key="offer" type="button" class="dc-offer btn small"
                style=${`top:${selBox.bottom + 4}px`}
                onMouseDown=${(e) => e.preventDefault()}
                onClick=${() => openEditor()}>Comment on ${rangeWords(sel)}</button>` : null}
        ${selBox && d.editing ? editor(sel, selBox, width) : null}
    `, layer);

    if (focusEditor) {
        focusEditor = false;
        const ta = layer.querySelector('textarea');
        if (ta) {
            ta.focus();
            ta.setSelectionRange(ta.value.length, ta.value.length);
        }
    }
}

function rangeWords(sel) {
    const c = makeComment(model[sel.fi], sel.from, sel.to, '');
    if (!c) return 'these lines';
    return c.start === c.end ? `line ${c.start}` : `lines ${c.start}–${c.end}`;
}

function editor(sel, box, width) {
    const d = state.diff;
    const draft = makeComment(model[sel.fi], sel.from, sel.to, '');
    const existing = d.editing && d.editing.id;
    return html`<div key="editor" class="dc-editor"
            style=${`top:${box.bottom + 4}px;width:${Math.min(620, Math.max(280, width - 64))}px`}
            onMouseDown=${(e) => e.stopPropagation()}>
        <div class="dc-editor-head">${draft ? citation(draft) : ''}</div>
        <textarea rows="3" placeholder="What should change here?"
            value=${d.draft}
            onInput=${(e) => { d.draft = e.currentTarget.value; }}
            onKeyDown=${onEditorKey}></textarea>
        <div class="dc-editor-foot">
            <span class="dc-hint">Shift-click a line number to extend · ${navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'}+Enter</span>
            ${existing ? html`<button type="button" class="btn small" onClick=${() => {
                removeComment(d.sessionId, existing);
                cancelEditor();
            }}>Delete</button>` : null}
            <button type="button" class="btn small" onClick=${cancelEditor}>Cancel</button>
            <button type="button" class="btn small primary" onClick=${saveEditor}>
                ${existing ? 'Save' : 'Comment'}</button>
        </div>
    </div>`;
}

function onEditorKey(e) {
    if (e.key === 'Escape') {
        // Ours, not the dialog's: Escape here means "not this comment".
        e.preventDefault();
        e.stopPropagation();
        cancelEditor();
        dom.diffBody.focus({ preventScroll: true });
    } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        saveEditor();
    }
}

function openEditor() {
    const d = state.diff;
    d.editing = { id: null };
    d.offer = false;
    if (!d.draft) d.draft = '';
    focusEditor = true;
    paintReview();
}

function editExisting(c) {
    const d = state.diff;
    const fi = model.findIndex(f => commentRange(f, c));
    if (fi < 0) return;
    const r = commentRange(model[fi], c);
    d.sel = { fi, anchor: r.from, focus: r.to };
    d.editing = { id: c.id };
    d.draft = c.body;
    d.offer = false;
    focusEditor = true;
    paintReview();
}

function cancelEditor() {
    resetReview();
    paintReview();
}

function saveEditor() {
    const d = state.diff;
    const sel = selRange();
    if (!sel) return;
    const body = (d.draft || '').trim();
    if (!body) {
        toast('Write the comment first.', 'warn');
        return;
    }
    const old = d.editing && d.editing.id
        ? commentsFor(d.sessionId).find(c => c.id === d.editing.id) : null;
    const c = makeComment(model[sel.fi], sel.from, sel.to, body,
        old ? { id: old.id, at: old.at } : {});
    if (!c) return;
    resetReview();
    upsertComment(d.sessionId, c);
}

/** Scroll to a comment's lines, once the file it is on has painted. */
export function revealComment(c) {
    const fi = model.findIndex(f => commentRange(f, c));
    if (fi < 0) {
        toast('Those lines have changed since the comment was written; it is still in the list.', 'warn');
        return;
    }
    const r = commentRange(model[fi], c);
    const box = extent(fi, r.from, r.to);
    if (box) dom.diffBody.scrollTop = Math.max(0, box.top - 80);
    editExisting(c);
}

/** The bar's send button, there only when this session has comments. */
function paintSendButton() {
    const n = commentsFor(state.diff.sessionId).length;
    dom.diffReviewSend.hidden = !n;
    dom.diffReviewSend.textContent = `Send ${n} ${n === 1 ? 'comment' : 'comments'}`;
}

/** The bar's Viewed box, for a row of the drawer's edits list. */
function paintViewedToggle() {
    const d = state.diff;
    const row = d.viewRow;
    dom.diffViewedWrap.hidden = !row || !d.open;
    if (row) dom.diffViewed.checked = isViewed(d.sessionId, row);
}

/** The clicks: one listener on the body for every row diff2html ever draws. */
export function wireDiffReview() {
    dom.diffBody.addEventListener('click', (e) => {
        if (!commentable() || (layer && layer.contains(e.target))) return;
        const gutter = e.target.closest('td.d2h-code-linenumber, td.d2h-code-side-linenumber');
        if (!gutter) return;
        const at = rowAt.get(gutter.parentElement);
        if (!at) return;
        const d = state.diff;
        if (e.shiftKey && d.sel && d.sel.fi === at.fi) {
            d.sel.focus = at.at;
        } else {
            d.sel = { fi: at.fi, anchor: at.at, focus: at.at };
            if (!(d.editing && d.editing.id === null)) d.draft = '';
        }
        // Shift-click while editing an existing comment re-aims it; anything else
        // opens a new one.
        if (!d.editing) d.editing = { id: null };
        d.offer = false;
        focusEditor = true;
        // Clicking the gutter starts a selection in some browsers; it is not one.
        window.getSelection()?.removeAllRanges();
        paintReview();
    });

    // A drag across code lines offers to comment on them, rather than opening an
    // editor on every selection — selecting is also how a diff is copied.
    dom.diffBody.addEventListener('mouseup', () => {
        if (!commentable() || state.diff.editing) return;
        const s = window.getSelection();
        if (!s || s.isCollapsed || !s.anchorNode || !s.focusNode) return;
        const row = (n) => {
            const elm = n.nodeType === 1 ? n : n.parentElement;
            const tr = elm && elm.closest('tr');
            return tr ? rowAt.get(tr) : null;
        };
        const a = row(s.anchorNode);
        const b = row(s.focusNode);
        if (!a || !b || a.fi !== b.fi) return;
        state.diff.sel = { fi: a.fi, anchor: a.at, focus: b.at };
        state.diff.offer = true;
        paintReview();
    });

    // Wrapping, a narrower window: the rows move, so the layer has to.
    new ResizeObserver(() => paintReview()).observe(dom.diffBody);

    dom.diffReviewSend.addEventListener('click', () => sendComments(state.diff.sessionId));
    dom.diffViewed.addEventListener('change', () => {
        const d = state.diff;
        if (d.viewRow) setViewed(d.sessionId, d.viewRow, dom.diffViewed.checked);
    });
}
