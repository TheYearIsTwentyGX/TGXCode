// The DOM, looked up once, and the few helpers every surface builds it with.
//
// `dom` maps each id in index.html to its element, camel-cased (`conv-title` is
// `dom.convTitle`). It is filled while this module evaluates, which is safe
// because module scripts are deferred past the parse. `el` is the hand-built
// element factory most of app.js draws with; `toast` the one way to say
// something in passing; modalUp() and closeOnClickOutside() the rules every
// modal dialog shares.

import { enter, exit, isUp, pose, present } from './motion.js';
import { fillSelect } from './models.js';

const $ = (id) => document.getElementById(id);
export const dom = {};
for (const id of ['search', 'rail', 'conv', 'placeholder', 'conv-title', 'conv-sub',
    'channels', 'scroll', 'log', 'status-line', 'status-text', 'btn-stop', 'input',
    'btn-send', 'btn-steer', 'btn-attach', 'attach', 'attach-input', 'composer', 'composer-readonly',
    'pins', 'btn-snippets', 'snip-menu', 'new-btn-snippets', 'new-snip-menu',
    'snip-fill-scrim', 'snip-fill-title', 'snip-fill-form', 'snip-fill-go',
    'snip-edit-scrim',
    'set-g-snippets', 'snip-new', 'snip-group-new', 'snip-settings-body',
    'slash-menu', 'mention-menu', 'new-slash-menu', 'new-mention-menu',
    'new-attach', 'new-attach-input', 'new-attach-btn', 'new-key-hint', 'new-tpl-go',
    'queue', 'queue-list', 'queue-count', 'queue-clear',
    'later', 'btn-later', 'later-menu',
    'btn-wispr', 'wispr-menu', 'new-btn-wispr', 'new-wispr-menu',
    'fmt-bar', 'btn-format', 'new-fmt-bar', 'new-btn-format',
    'set-g-wispr', 'wispr-list', 'wispr-add',
    'model', 'effort', 'perm', 'btn-new', 'btn-new-menu', 'new-menu', 'hide-done', 'hide-done-count',
    'rail-sort', 'sort-menu', 'rail-fold',
    'db-status', 'db-label', 'toasts', 'digest',
    'quota-wrap', 'quota-pill', 'quota-pill-body', 'quota-menu', 'quota-windows',
    'quota-events', 'quota-note', 'quota-refresh', 'quota-live', 'quota-codex',
    'quota-accounts', 'quota-head',
    'cxv-wrap', 'cxv-pill', 'cxv-menu', 'cxv-body', 'cxv-check',
    'quota-restart', 'quota-restart-label', 'quota-restart-sub',
    'cv-wrap', 'cv-pill', 'cv-menu', 'cv-changelog', 'cv-check', 'cv-body', 'cv-update', 'cv-update-label',
    'pi-wrap', 'pi-pill', 'pi-menu', 'pi-body',
    'btn-pin', 'btn-orch', 'btn-restart-proc', 'orch-dock', 'orch-page', 'orch-seg', 'over-strip', 'btn-changes', 'btn-folder', 'btn-term', 'btn-archive', 'btn-delete',
    'turns', 'turn-pop', 'pr-pop',
    'find', 'find-input', 'find-count', 'find-prev', 'find-next',
    'find-subs', 'find-subs-row', 'find-close',
    'cfind', 'cfind-toggle', 'cfind-input', 'cfind-case', 'cfind-word', 'cfind-regex',
    'cfind-count', 'cfind-prev', 'cfind-next', 'cfind-close', 'cfind-replace-row',
    'cfind-replace', 'cfind-one', 'cfind-all', 'input-marks',
    'changes', 'changes-strip', 'changes-strip-count', 'changes-open', 'changes-count',
    'changes-refresh', 'changes-collapse', 'changes-body',
    'btn-reviews', 'reviews', 'reviews-strip', 'reviews-strip-count', 'reviews-open', 'reviews-count',
    'reviews-run', 'reviews-collapse', 'reviews-body',
    'btn-images', 'images', 'images-strip', 'images-strip-count', 'images-open', 'images-count',
    'images-collapse', 'images-body',
    'checklist', 'checklist-strip', 'checklist-strip-count', 'checklist-open',
    'checklist-count', 'checklist-collapse', 'checklist-body', 'btn-checklist',
    'conv-main', 'conv-body', 'side-cards', 'btn-suggested', 'reviews-tab-count', 'tasks-tab-count',
    'term-pane', 'term-grip', 'term-dir', 'term-moved', 'term-body', 'term-restart', 'term-close',
    'term-tabs', 'term-stop', 'term-preview', 'cmds',
    'tasks', 'tasks-strip', 'tasks-strip-count', 'tasks-open', 'tasks-count',
    'tasks-collapse', 'tasks-list',
    'task-scrim', 'task-dlg-title', 'task-dlg-why', 'task-dlg-prompt', 'task-dlg-cwd', 'task-dlg-deps',
    'task-dlg-copy', 'task-dlg-acts',
    'agents', 'agent-scroll', 'agent-log', 'btn-back', 'btn-back-label',
    'ask-dock', 'plan-pane', 'plan-bar', 'plan-aside', 'plan-agent', 'plan-title',
    'plan-body', 'plan-doc', 'plan-foot',
    'btn-dash', 'dash-badge', 'dash', 'dash-sub', 'dash-body', 'dash-refresh',
    'btn-analytics', 'analytics', 'an-sub', 'an-range', 'an-body',
    'btn-hooks', 'hooks', 'hkp-sub', 'hkp-body',
    'btn-skills', 'skills', 'skp-sub', 'skp-body',
    'btn-mcp', 'mcp', 'mcp-sub', 'mcp-body',
    'btn-subagents', 'subagents', 'sap-sub', 'sap-body',
    'btn-notes', 'notes-badge', 'notes', 'notes-sub', 'notes-body',
    'btn-taskboard', 'tb-badge', 'taskboard', 'tb-sub', 'tb-body', 'tb-refresh',
    'tb-search', 'tb-unfocus',
    'btn-drafts', 'dr-badge', 'drafts', 'dr-sub', 'dr-body', 'dr-new',
    'sx', 'sx-input', 'sx-tools', 'sx-sub', 'sx-body',
    'btn-sched', 'sched-badge', 'sched', 'sched-sub', 'sched-body', 'sched-new',
    'btn-settings', 'settings-badge', 'settings', 'set-scope', 'set-project', 'set-project-wrap', 'set-notes',
    'set-file', 'set-problems', 'set-body', 'set-shell', 'set-toc', 'set-top', 'composer-hint',
    'memo-scrim', 'memo-title', 'memo-big', 'memo-note', 'memo-count',
    'memo-close', 'memo-save', 'memo-views', 'memo-body', 'memo-preview',
    'set-g-pair', 'set-g-projects', 'pcolor-list', 'pcolor-backdrop',
    'proj-menu', 'pcolor-order', 'pcolor-scrim', 'pcolor-name', 'pcolor-path', 'pcolor-swatches',
    'pcolor-input', 'pcolor-done', 'new-project',
    'new-cron', 'new-cron-row', 'new-cron-note', 'new-gate-ref', 'new-gate-row',
    'new-trig-row', 'new-trig-kind', 'new-trig-pr-row', 'new-trig-api-row', 'new-trig-api-note',
    'new-trig-repo', 'new-trig-authors', 'new-trig-base', 'new-trig-head', 'new-trig-labels',
    'new-trig-draft', 'new-trig-title', 'new-trig-body',
    'new-gate-kind', 'new-gate-note', 'new-gate-ref-row', 'new-pr-row',
    'new-pr-drafts', 'new-pr-post', 'new-sched-save', 'new-sched',
    'new-budget-row', 'new-budget', 'new-budget-unit', 'new-budget-note',
    'new-when-date', 'new-when-once-time', 'new-when-count', 'new-when-unit',
    'new-when-daily-time', 'new-when-weekly-time', 'new-when-days',
    'new-when-dom', 'new-when-monthly-time',
    'notes-notable', 'notes-all', 'notes-clear',
    'lock', 'lock-text', 'lock-fork', 'lock-anyway',
    'branch', 'branch-text', 'branch-cancel',
    'btn-live', 'live-badge', 'live', 'live-sub', 'live-body', 'live-focus', 'live-close', 'live-count', 'focus-exit',
    'live-side', 'live-side-label', 'live-side-a', 'live-side-b',
    'palette-scrim',
    'new-scrim', 'new-cwd', 'new-picker', 'new-prompt', 'new-model', 'new-effort', 'new-perm', 'new-runtime', 'new-account',
    'login-scrim', 'login-title', 'login-body', 'temp-scrim', 'temp-form',
    'new-test', 'new-test-row', 'new-code', 'new-code-row', 'new-go', 'new-save', 'new-title', 'new-name',
    'new-tab-recent', 'new-tab-browse', 'new-recent', 'new-recent-filter', 'new-browse', 'new-roots', 'new-crumbs',
    'new-tree', 'new-mkdir', 'new-mkdir-name', 'new-mkdir-go', 'new-browse-note',
    'new-mkdir-gh', 'new-mkdir-gh-row', 'new-mkdir-git', 'new-mkdir-git-row', 'new-mkdir-err', 'new-gh',
    'new-issue', 'new-issue-panel', 'new-issue-filter', 'new-issue-list', 'new-issue-note',
    'new-start-row', 'new-orch-row', 'new-orch', 'new-orch-note',
    'new-ways-row', 'new-ways', 'new-ways-list', 'try-scrim', 'try-title', 'try-body', 'try-foot',
    'new-wt-row', 'new-wt', 'new-wt-fields', 'new-wt-name', 'new-wt-base', 'new-wt-note',
    'new-wt-setup-row', 'new-wt-setup', 'new-wt-setup-label',
    'new-tpl-row', 'new-tpl', 'new-tpl-edit', 'new-tpl-del', 'new-tpl-fill', 'new-tpl-save',
    'new-tpl-save-row', 'new-tpl-name', 'new-tpl-scope', 'new-tpl-save-go', 'new-tpl-save-cancel',
    'gh-scrim', 'gh-body', 'gh-go', 'gh-foot-note',
    'gc-scrim', 'gc-body', 'gc-go', 'gc-foot-note', 'new-clone',
    'wt-scrim', 'wt-title', 'wt-body', 'wt-foot',
    'orch-pick-scrim', 'orch-pick-body', 'new-orch-send',
    'del-scrim', 'del-what', 'del-meta', 'del-go',
    'diff-scrim', 'diff-title', 'diff-stat', 'diff-unified', 'diff-split',
    'diff-words', 'diff-wrap', 'diff-source', 'diff-note', 'diff-jump',
    'diff-reload', 'diff-copy', 'diff-open', 'diff-body', 'ctx-menu',
    'diff-review-send', 'diff-viewed', 'diff-viewed-wrap',
    'bar-more-wrap', 'bar-more', 'bar-more-badge', 'bar-more-menu',
    'bar-nav', 'bar-state', 'btn-sessions', 'search-kbd', 'search-wrap',
    'rail-search-slot', 'rail-chips', 'rail-state', 'rail-chip-all-n', 'rail-chip-needs-n', 'rail-chip-running-n',
    'btn-preview-tab', 'changes-tab-count', 'crumb-k', 'crumb-k-kbd', 'conv-actions', 'conv-sub-row',
    'conv-seg', 'conv-more-wrap', 'conv-more', 'conv-more-menu',
    'srv-wrap', 'srv-pill', 'srv-label', 'srv-menu',
    'review-scrim', 'review-modal', 'review-kind', 'review-title', 'review-when',
    'review-outcome', 'review-body', 'review-jump',
    'creview-scrim', 'creview-modal', 'creview-kind', 'creview-title', 'creview-when',
    'creview-body', 'creview-jump', 'creview-fixall',
    'img-scrim', 'img-title', 'img-copy', 'img-save', 'img-view',
    'img-nav', 'img-prev', 'img-occ', 'img-next', 'img-jump',
    'pair-url', 'pair-host', 'pair-hosts', 'pair-note', 'pair-copy',
    'pair-qr-btn', 'pair-qr', 'pair-qr-code', 'pair-qr-note',
    'restart-scrim', 'restart-lede', 'restart-problems',
    'restart-fix', 'restart-go', 'preview']) {
    dom[id.replace(/-(\w)/g, (_, c) => c.toUpperCase())] = $(id);
}
// The model and effort pickers hold only `inherit` in the page; the rest is
// bridge/models.js's list, so every picker and spawn_worker agree on it.
fillSelect(dom.model, 'model');
fillSelect(dom.effort, 'effort');
fillSelect(dom.newModel, 'model');
fillSelect(dom.newEffort, 'effort');

// The two containers that carry layout state as data attributes rather than
// holding content of their own, so they have classes instead of ids.
dom.main = document.querySelector('.main');
dom.app = document.querySelector('.app');

export const SVG_NS = 'http://www.w3.org/2000/svg';

export function el(tag, attrs, ...kids) {
    // createElement('svg') yields an unknown HTML element that never renders.
    const n = tag === 'svg' ? document.createElementNS(SVG_NS, 'svg')
        : document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') n.className = v;
        else if (k === 'html') n.innerHTML = v;
        else if (k === 'text') n.textContent = v;
        else if (k.startsWith('on')) n.addEventListener(k.slice(2).toLowerCase(), v);
        else n.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat()) {
        if (kid === null || kid === undefined || kid === false) continue;
        n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return n;
}

/**
 * @param {object} [opts] {ms, action:{label, onClick}} — an action keeps the
 * toast up until it is used or dismissed, since it is the recovery path.
 */
/**
 * Put text on the clipboard and say so. `what` names it in the toast ("Path
 * copied."). Guarded rather than left to the promise: outside a secure context
 * — the plain-http LAN bind in docs/remote.md — `navigator.clipboard` is
 * undefined, and the call would throw before there was a promise to reject.
 */
export function copyText(text, what = 'Text') {
    if (!navigator.clipboard) return toast('Could not copy to the clipboard.', 'error');
    return navigator.clipboard.writeText(text)
        .then(() => toast(`${what} copied.`))
        .catch(() => toast('Could not copy to the clipboard.', 'error'));
}

export function toast(text, kind = 'info', opts = {}) {
    const { ms = 4200, action = null } = typeof opts === 'number' ? { ms: opts } : opts;
    // An action toast waits for you, unless the caller gave it a clock: an Undo
    // is only worth offering for a few seconds.
    const timed = !action || (typeof opts === 'object' && opts.ms !== undefined);
    const t = el('div', { class: 'toast', 'data-kind': kind },
        el('span', { class: 'toast-text' }, text));
    // Fades and closes its gap, so the toasts under it slide up rather than jump.
    const gone = () => exit(t, { as: 'toast', collapse: true });

    if (action) {
        t.append(el('button', {
            class: 'toast-action', type: 'button',
            onclick: () => { gone(); action.onClick(); },
        }, action.label));
    }
    t.append(el('button', {
        class: 'toast-close', type: 'button', 'aria-label': 'Dismiss',
        onclick: () => gone(),
    }, '✕'));

    dom.toasts.append(t);
    enter(t, { as: 'toast' });
    // Held while the pointer or the focus is on it: a toast that leaves while
    // somebody is reading it, or reaching for its ✕, is a message lost. The
    // clock starts over on the way out rather than resuming mid-count.
    if (timed) {
        let timer = setTimeout(gone, ms);
        const hold = () => { clearTimeout(timer); timer = 0; };
        const resume = () => {
            if (timer || t.matches(':hover') || t.contains(document.activeElement)) return;
            timer = setTimeout(gone, ms);
        };
        t.addEventListener('pointerenter', hold);
        t.addEventListener('focusin', hold);
        t.addEventListener('pointerleave', resume);
        t.addEventListener('focusout', () => setTimeout(resume, 0));
    }
    return t;
}

/**
 * Is one of the modal dialogs up? They are `hidden`-toggled divs rather
 * than a native `<dialog>`, so asking the DOM is the only way.
 *
 * Deliberately not a count — this said "six" through two additions and was
 * wrong by the time anyone read it.
 *
 * **A modal is closed by its own ✕ or Cancel, or by a whole click outside it —
 * never by Escape.** It used to go on Escape and on any click landing on the
 * scrim, and both were losing work that only exists in the page:
 * Start-a-session holds a written prompt, a directory and attachments that were
 * never uploaded, and closing it discards the attachments. Escape reaches this
 * app while a dictation tool is cancelling a phrase — Wispr Flow binds it — so
 * it stays swallowed. The scrim click came back once it could be told apart
 * from a drag; see closeOnClickOutside().
 */
export function modalUp() {
    return isUp(dom.newScrim) || isUp(dom.delScrim) || isUp(dom.tempScrim)
        || isUp(dom.restartScrim) || isUp(dom.taskScrim)
        // Both snippet dialogs hold work that only exists in the page — typed
        // parameter values, and a whole snippet body — so the rule above covers
        // them for the reason it covers Start-a-session. The parameter one can
        // also be up *over* Start-a-session, which is why it is a second term
        // rather than a case: Escape must be swallowed either way.
        || isUp(dom.snipFillScrim) || isUp(dom.snipEditScrim)
        // And the full-height CLAUDE.md editor, which is the plainest case on
        // this list: what it holds is a whole file somebody is part-way through
        // writing. Closing it keeps the draft, so Escape here would not have
        // *lost* anything — but six dialogs swallow the key and a seventh that
        // answered it would be the special case this function exists to stop.
        || isUp(dom.memoScrim)
        // The diff viewer holds no work at all — a read-only view whose closing
        // loses nothing — and it is the one dialog that *does* close on Escape,
        // from a rung just above this one in app.js's ladder. It stays on this
        // list for every Escape that rung does not take: one pressed in a dialog
        // stacked over it must still be swallowed rather than fall through.
        || isUp(dom.diffScrim)
        // The plan/question review: a read-only replay holding no work, so the
        // paragraph above is not what puts it here. Consistency is — one dialog
        // answering the key is an exception; several would make Escape a guess.
        // It could take the diff viewer's rung if that ever stops being true.
        || isUp(dom.reviewScrim)
        // A code review's findings: the same read-only case as the line above.
        || isUp(dom.creviewScrim)
        // The image preview: read-only again, and here for the same reason.
        || isUp(dom.imgScrim)
        // Publish to GitHub holds a filled-in form, and can be up over
        // Start-a-session, which is the snippet dialog's case.
        || isUp(dom.ghScrim)
        // Clone from GitHub: a half-filled form, and up over Start-a-session too.
        || isUp(dom.gcScrim)
        // The worktree janitor holds no work either, and is here for the
        // plan/question review's reason.
        || isUp(dom.wtScrim)
        // Send to an orchestrator: no work in it either, and here for that
        // same last reason. It can be up over Start-a-session.
        || isUp(dom.orchPickScrim)
        // Compare attempts: a view with a confirming step in it, here for the
        // janitor's reason.
        || isUp(dom.tryScrim);
}

/**
 * Put a modal up: the scrim fades in and the dialog in it grows from just under
 * its size. Every `.scrim` dialog opens and closes through these two, so they
 * all move alike.
 */
export function openModal(scrim) {
    present(scrim, true, { as: 'scrim' });
    const box = scrim.querySelector(':scope > .modal');
    if (!box) return;
    pose(box, 'in', { as: 'dialog' });
    watchScroll(box);
}

/**
 * `data-scrolled` on a `.modal` while its body is scrolled off the top, which is
 * what draws the line under the head (dialogs.css). Without it a field cut off at
 * the top edge reads as a clipped label rather than as "more above".
 *
 * One capturing listener on the box rather than one on the body: the snippet
 * editor's body is Preact's and is built afresh on every open, so a listener on
 * the body would be on a node that is gone by the next one. The box is markup in
 * every dialog, so the attribute on it is nobody else's to undo.
 */
const scrollWatched = new WeakSet();
function watchScroll(box) {
    const mark = () => {
        const body = box.querySelector('.modal-body');
        box.toggleAttribute('data-scrolled', Boolean(body && body.scrollTop > 0));
    };
    if (!scrollWatched.has(box)) {
        scrollWatched.add(box);
        box.addEventListener('scroll', (e) => {
            if (e.target.classList && e.target.classList.contains('modal-body')) mark();
        }, { capture: true, passive: true });
    }
    // Whatever the last open left behind, and again once the opener has filled
    // the dialog and moved the focus, which can scroll the body by itself.
    mark();
    requestAnimationFrame(mark);
}

/**
 * Take a modal down, playing the opening backwards. A scrim on its way out no
 * longer counts in modalUp(). `onGone` runs once it has gone — the place to
 * empty a dialog whose content should stay up while it fades.
 */
export function closeModal(scrim, onGone) {
    if (!isUp(scrim)) { if (scrim.hidden && onGone) onGone(); return; }
    const box = scrim.querySelector(':scope > .modal');
    if (box) pose(box, 'out', { as: 'dialog' });
    present(scrim, false, { as: 'scrim', onGone });
}

/**
 * Close a modal on a click that both starts and ends on its scrim.
 *
 * A `click` alone cannot say that. Drag-selecting in the First message box and
 * releasing past the dialog's edge fires one whose target is the common
 * ancestor of the press and the release — the scrim — and so does the mirror
 * image, a press on the scrim released inside the dialog. So the press and the
 * release are each checked against the scrim itself, and the `click` that
 * follows only closes when both were outside. `=== scrim` rather than
 * `contains`: the scrim contains the dialog, and anything in the dialog is in.
 */
export function closeOnClickOutside(scrim, close) {
    let down = false, up = false;
    scrim.addEventListener('mousedown', (e) => {
        down = e.button === 0 && e.target === scrim;
        up = false;
    });
    scrim.addEventListener('mouseup', (e) => {
        up = down && e.button === 0 && e.target === scrim;
    });
    scrim.addEventListener('click', () => {
        const go = down && up;
        down = up = false;
        if (go) close();
    });
}
