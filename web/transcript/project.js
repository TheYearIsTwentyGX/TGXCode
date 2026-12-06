// The new-project card: an agent called create_project, and nothing is made until
// you approve this.
//
// bridge/projects.js has the design. The card is the secret card's shape
// (web/transcript/secret.js) and for the same reasons: answered to its own route,
// able to sit beside a permission card, so its own class (`project-ask`) and its
// own slot in state (`state.projectAsk`).
//
// **It lists every effect**: the folder and the ones above it it would make, git,
// the GitHub repository and its visibility, each seed file's text, and the
// session it starts with that session's first message and mode. A public
// repository is a red band across the top and its own button wording, because
// it is the one effect nobody can take back from here. A phone sees Deny alone
// for that one: the route refuses its Approve (bridge/routes/projects.js).
//
// The runner status carries the ask without the files' text, so a window that
// opens onto a waiting session fetches the full one from GET /api/projects/asks.
//
// Built with `el()`, like the sudo and secret cards: a row of the log, built once
// per ask.

import { get, post } from '../api.js';
import { dom, el, toast } from '../dom.js';
import { clip, shortPath } from '../format.js';
import { state } from '../state.js';
import { scrollToEnd } from '../app.js';
import { exit, isLeaving } from '../motion.js';
import { openSessionSoon } from './conversation.js';

const OUTCOME_WORD = {
    created: 'Created.',
    failed: 'Partly made',
    denied: 'Denied. Nothing was made.',
    cancelled: 'Withdrawn',
};

const MODE_WORD = {
    plan: 'Plan', manual: 'Ask before edits', acceptEdits: 'Accept edits', auto: 'Auto', dontAsk: "Don't ask",
};

function liveCard() {
    return [...dom.log.querySelectorAll('.project-ask')].find(n => !isLeaving(n)) || null;
}

let fetching = null;

/** Settle the card from the status's `projectAsk`. Runs on every status tick. */
export function refreshProject(ask) {
    const mine = ask && state.current && ask.sessionId === state.current.sessionId ? ask : null;
    const same = mine && state.projectAsk && mine.id === state.projectAsk.id;
    if (same && liveCard()) {
        // A hold that ran out while you were here comes off rather than denying.
        if (!mine.holdUntil && state.projectAsk.holdUntil) {
            state.projectAsk = { ...state.projectAsk, holdUntil: null };
            liveCard().querySelector('.project-hold')?.remove();
        }
        return;
    }
    if (!mine && !state.projectAsk && !liveCard()) return;
    if (mine && mine.files.some(f => typeof f.content !== 'string')) {
        // The status's narrow form: get the files' text before drawing.
        if (fetching === mine.id) return;
        fetching = mine.id;
        get('/api/projects/asks').then((r) => {
            const full = ((r && r.asks) || []).find(a => a.id === mine.id);
            if (fetching === mine.id) fetching = null;
            if (full) refreshProject(full);
        }).catch(() => { fetching = null; });
        return;
    }
    state.projectAsk = mine;
    renderProject();
}

export function renderProject() {
    const old = liveCard();
    const ask = state.projectAsk;
    if (old && (!ask || old.dataset.id !== ask.id)) exit(old, { as: 'reveal', collapse: true });
    else if (old) return;
    if (!ask || state.agent) return;
    dom.log.append(projectCard(ask));
    if (state.pinned) scrollToEnd(false);
}

/** Take the card down for a resolved ask, and say how it ended. */
export function resolveProject(p) {
    if (!state.projectAsk || state.projectAsk.id !== p.id) return;
    state.projectAsk = null;
    renderProject();
    let word = OUTCOME_WORD[p.outcome] || 'Answered.';
    if (p.outcome === 'cancelled' || p.outcome === 'failed') word += p.reason ? `: ${p.reason}.` : '.';
    const line = el('div', { class: 'perm-done' }, `New project ${shortPath(p.path || '')}: ${word}`);
    if (p.newSessionId) {
        line.append(' ', el('button', { class: 'linkish', type: 'button',
            onclick: () => openSessionSoon(p.newSessionId) }, 'Open its session'));
    }
    dom.log.append(line);
    if (state.pinned) scrollToEnd(false);
}

/** Why this client may not approve here, or null. The route's rule, said before you press. */
function remoteBlock(ask) {
    if (state.remote && !ask.remoteApprove) {
        return 'A public repository can only be approved at your desk. You can deny it from here.';
    }
    return null;
}

function row(label, ...value) {
    return el('div', { class: 'project-row' }, el('span', { class: 'project-label' }, label),
        el('span', { class: 'project-value' }, ...value));
}

function projectCard(ask) {
    const isPublic = !!(ask.github && ask.github.visibility === 'public');
    const by = ask.createdBy && ask.createdBy.title ? `asked by ${clip(ask.createdBy.title, 60)}` : 'an agent asks';
    const card = el('div', { class: `project-ask${isPublic ? ' public' : ''}`, 'data-id': ask.id, role: 'group',
        'aria-label': `An agent asks to create a project at ${ask.path}` });
    card.append(el('div', { class: 'perm-head' },
        el('span', { class: 'perm-tool' }, 'New project'),
        el('span', { class: 'perm-title' }, by)));
    if (isPublic) {
        card.append(el('div', { class: 'project-public', role: 'alert' },
            el('strong', {}, 'PUBLIC'),
            ` — github.com/${ask.github.fullName} will be visible to anyone on the internet.`));
    }

    card.append(el('div', { class: 'perm-arg' }, ask.path));
    const making = ask.existing === 'empty'
        ? 'Uses the empty folder that is already there.'
        : `Makes ${ask.creates.length} folder${ask.creates.length === 1 ? '' : 's'}`
            + `${ask.creates.length > 1 ? `, from ${shortPath(ask.creates[0])}` : ''}.`;
    const rows = el('div', { class: 'project-rows' });
    rows.append(row('Folder', making));
    if (ask.nested) rows.append(row('Nested', el('span', { class: 'project-warn' }, `inside the repository at ${shortPath(ask.nested)}`)));
    rows.append(row('git', ask.git
        ? `git init on ${ask.branch}${ask.files.length ? ', one commit of the files below' : ', no commit'}`
        : 'none'));
    rows.append(row('GitHub', ask.github
        ? el('span', {}, el('code', {}, ask.github.fullName), ` · ${ask.github.visibility}, origin set and pushed`
            + `${ask.github.description ? ` · “${clip(ask.github.description, 120)}”` : ''}`)
        : 'none'));

    if (ask.files.length) {
        const list = el('div', { class: 'project-files' });
        for (const f of ask.files) {
            const body = el('pre', { class: 'perm-diff' }, f.content || '');
            if (f.truncated) body.append(`\n… (${f.bytes} bytes in all)`);
            list.append(el('details', {}, el('summary', {}, el('code', {}, f.path), ` · ${f.bytes} bytes`), body));
        }
        rows.append(row('Files', list));
    } else {
        rows.append(row('Files', 'none'));
    }

    const s = ask.session || {};
    const who = s.runtime === 'codex' ? 'Codex' : 'Claude';
    rows.append(row('Then starts', `${who}${s.model ? ` · ${s.model}` : ''} · ${MODE_WORD[s.permissionMode] || s.permissionMode}`
        + `${s.title ? ` · “${clip(s.title, 60)}”` : ''}`));
    card.append(rows);
    card.append(el('div', { class: 'perm-arg project-prompt' }, s.prompt || ''));
    if (ask.holdUntil) {
        card.append(el('div', { class: 'perm-why project-hold' },
            `Nobody was watching when it asked. Denied at ${new Date(ask.holdUntil).toLocaleTimeString()} if not answered.`));
    }

    const deny = el('button', { class: 'perm-btn deny', type: 'button' }, 'Deny');
    deny.addEventListener('click', () => send(card, 'deny'));
    const blocked = remoteBlock(ask);
    if (blocked) {
        card.append(el('div', { class: 'perm-why' }, blocked));
        card.append(el('div', { class: 'perm-btns' }, deny));
        return card;
    }
    const approve = el('button', { class: `perm-btn allow${isPublic ? ' public' : ''}`, type: 'button' },
        isPublic ? 'Create public repo' : 'Create project');
    approve.addEventListener('click', () => send(card, 'approve'));
    card.append(el('div', { class: 'perm-btns' }, approve, deny));
    return card;
}

async function send(card, verb) {
    const id = card.dataset.id;
    for (const b of card.querySelectorAll('button')) b.disabled = true;
    card.dataset.pending = '1';
    if (verb === 'approve') card.append(el('div', { class: 'perm-why project-busy' }, 'Creating…'));
    try {
        const r = await post(`/api/projects/asks/${encodeURIComponent(id)}/${verb}`, {});
        if (verb === 'approve' && r && r.ok === false) {
            const bad = (r.steps || []).find(x => !x.ok);
            toast(`The project was only partly made${bad ? `: ${bad.step} — ${bad.detail || 'failed'}` : ''}`, 'warn');
        }
    } catch (err) {
        toast(`Could not answer: ${err.message}`, 'error');
        delete card.dataset.pending;
        card.querySelector('.project-busy')?.remove();
        for (const b of card.querySelectorAll('button')) b.disabled = false;
    }
}
