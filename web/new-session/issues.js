// "From an issue…" in the Start-a-session dialog: a searchable list of the open
// issues of the directory's repository, and what picking one fills in. The
// bridge composes the message (bridge/github-issues.js), so the issue's text is
// wrapped as data in one place and the page only puts it in the box.
//
// The button is offered only where the bridge says there is something to offer —
// a GitHub origin and a signed-in gh — and never to a remote window, which the
// routes refuse. Not in schedule or template mode: both outlive the issue.
//
// Same import rule as dialog.js: it imports this file back, and nothing here
// reads an imported binding while the module evaluates.

import { get } from '../api.js';
import { dom, el } from '../dom.js';
import { ago } from '../format.js';
import { state } from '../state.js';
import { suggestWorktree } from './dialog.js';

const SEARCH_MS = 400;

const st = {
    offered: false,     // this open of the dialog may show the button at all
    cwd: null,          // the directory the answers below are about
    repo: null,         // `owner/name` once the probe said yes
    issues: null,       // the list, or null before it is asked for
    truncated: false,   // there are more than gh was asked for
    error: null,
    picking: null,      // the number being fetched
    inserted: null,     // the block the last pick put in the box
    named: null,        // and the name it put in the Name field
    asked: 0,           // the newest request; older answers are dropped
};
let searchTimer = null;

/** Called on every open of the dialog. */
export function resetIssues(offered) {
    st.offered = offered && !state.remote;
    st.inserted = null;
    st.named = null;
    withdrawIssues();
}

/**
 * The directory may be changing: whatever was listed belongs to the old one.
 * The dialog also repaints for the same directory (a colour arriving, a
 * publish), and that must not close a list somebody is reading.
 */
export function withdrawIssues(cwd = null) {
    if (cwd && cwd === st.cwd) return;
    st.cwd = null;
    st.repo = null;
    st.issues = null;
    st.error = null;
    st.picking = null;
    st.asked++;
    closeIssues();
    dom.newIssue.hidden = true;
}

/** Ask whether this directory has issues to pick from. `isRepo`: it is in git. */
export async function probeIssues(cwd, isRepo) {
    if (!st.offered || !isRepo || cwd === st.cwd) return;
    const asked = ++st.asked;
    let got;
    try { got = await get(`/api/github/issues?probe=1&cwd=${encodeURIComponent(cwd)}`); } catch { return; }
    // A bridge older than this page answers 404, which the catch above covers.
    if (asked !== st.asked || !got.available) return;
    st.cwd = cwd;
    st.repo = got.repo;
    dom.newIssue.hidden = false;
}

function closeIssues() {
    clearTimeout(searchTimer);
    dom.newIssuePanel.hidden = true;
    dom.newIssue.setAttribute('aria-expanded', 'false');
}

function openIssues() {
    dom.newIssuePanel.hidden = false;
    dom.newIssue.setAttribute('aria-expanded', 'true');
    dom.newIssueFilter.value = '';
    st.error = null;
    st.issues = null;
    load('');
    dom.newIssueFilter.focus({ preventScroll: true });
    reveal();
}

/**
 * Bring the panel into view. It opens near the foot of a dialog that scrolls,
 * and grows when the list arrives, so this is asked both times.
 */
function reveal() {
    if (!dom.newIssuePanel.hidden) dom.newIssuePanel.scrollIntoView({ block: 'nearest' });
}

async function load(q) {
    const asked = ++st.asked;
    const cwd = st.cwd;
    paint();
    try {
        const got = await get(`/api/github/issues?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(q)}`);
        if (asked !== st.asked) return;
        // A search answers with its own matches; add them to what is held rather
        // than replacing it, so clearing the box still shows the whole list.
        if (q && st.issues) {
            const have = new Set(st.issues.map(i => i.number));
            st.issues = st.issues.concat(got.issues.filter(i => !have.has(i.number)));
        } else {
            st.issues = got.issues;
            st.truncated = got.truncated;
        }
        st.error = null;
    } catch (err) {
        if (asked !== st.asked) return;
        st.error = err.message;
    }
    paint();
    if (!q) reveal();
}

function matches(issue, query) {
    const hay = `#${issue.number} ${issue.title} ${issue.labels.join(' ')}`.toLowerCase();
    return query.toLowerCase().split(/\s+/).filter(Boolean).every(w => hay.includes(w));
}

const shown = () => (st.issues || []).filter(i => matches(i, dom.newIssueFilter.value));

function paint() {
    const list = dom.newIssueList;
    const note = dom.newIssueNote;
    note.classList.toggle('warn', !!st.error);
    note.textContent = st.error ? `Could not read the issues: ${st.error}`
        : st.truncated ? `The newest open issues of ${st.repo}. Typing searches the rest too.`
            : `Open issues of ${st.repo}.`;
    if (!st.issues) {
        list.replaceChildren(el('div', { class: 'picker-msg' }, st.error ? 'No list.' : 'Asking GitHub…'));
        return;
    }
    const rows = shown();
    if (!rows.length) {
        list.replaceChildren(el('div', { class: 'picker-msg' },
            st.issues.length ? 'No open issue matches.' : 'No open issues.'));
        return;
    }
    list.replaceChildren(...rows.map((i, at) => el('button', {
        class: 'picker-row issue-row', type: 'button',
        disabled: st.picking !== null ? true : null,
        onclick: () => pick(i.number),
        onkeydown: (e) => onRowKey(e, at),
    },
        el('span', { class: 'path' }, `#${i.number}`),
        el('span', { class: 'issue-title', title: i.title }, i.title),
        ...i.labels.slice(0, 3).map(name => el('span', { class: 'issue-label' }, name)),
        el('span', { class: 'tag dim' }, st.picking === i.number ? 'reading…' : ago(i.updatedAt)),
    )));
}

function onRowKey(e, at) {
    const rows = [...dom.newIssueList.querySelectorAll('.issue-row')];
    if (e.key === 'ArrowDown') {
        e.preventDefault();
        rows[Math.min(at + 1, rows.length - 1)]?.focus();
    } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (at === 0) dom.newIssueFilter.focus();
        else rows[at - 1]?.focus();
    }
}

async function pick(number) {
    if (st.picking !== null) return;
    const asked = ++st.asked;
    const cwd = st.cwd;
    st.picking = number;
    st.error = null;
    paint();
    let got;
    try {
        got = await get(`/api/github/issues/${number}?cwd=${encodeURIComponent(cwd)}`);
    } catch (err) {
        if (asked !== st.asked) return;
        st.picking = null;
        st.error = err.message;
        paint();
        return;
    }
    // The dialog was closed, reopened or pointed elsewhere while gh was reading.
    if (asked !== st.asked || dom.newScrim.hidden) return;
    st.picking = null;
    fill(got);
}

/**
 * Put one issue into the dialog. What somebody typed is kept above it, and a
 * second pick replaces the first one's block rather than stacking another.
 */
function fill(got) {
    const box = dom.newPrompt;
    const written = box.value;
    box.value = st.inserted && written.includes(st.inserted)
        ? written.replace(st.inserted, () => got.prompt)
        : written.trim() ? `${written.trimEnd()}\n\n${got.prompt}` : got.prompt;
    st.inserted = got.prompt;
    closeIssues();
    // Sizes the box and tells whatever else watches it.
    box.dispatchEvent(new Event('input'));
    // After the event, which names a worktree from the prompt's first words.
    suggestWorktree(got.worktreeName);
    const name = dom.newName.value.trim();
    if (!name || name === st.named) {
        dom.newName.value = got.name;
        st.named = got.name;
    }
    box.focus();
    box.setSelectionRange(box.value.length, box.value.length);
}

export function wireIssues() {
    dom.newIssue.addEventListener('click', () => {
        if (dom.newIssuePanel.hidden) openIssues();
        else closeIssues();
    });
    dom.newIssueFilter.addEventListener('input', () => {
        paint();
        clearTimeout(searchTimer);
        const q = dom.newIssueFilter.value.trim();
        if (st.truncated && q) searchTimer = setTimeout(() => load(q), SEARCH_MS);
    });
    dom.newIssuePanel.addEventListener('keydown', (e) => {
        // The modal swallows Escape otherwise; here it closes the list first.
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closeIssues();
            dom.newIssue.focus();
            return;
        }
        if (e.target !== dom.newIssueFilter) return;
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            dom.newIssueList.querySelector('.issue-row')?.focus();
        } else if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            const first = shown()[0];
            if (first) pick(first.number);
        }
    });
}
