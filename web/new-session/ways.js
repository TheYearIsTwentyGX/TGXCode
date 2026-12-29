// "Run N ways" in Start a session: the same prompt started two to four times,
// each attempt on its own runtime and model, each in its own worktree. What it
// sends is `attempts` on `POST /api/sessions` (bridge/attempts.js has the model).
//
// Offered exactly where Create a worktree is, because every attempt needs one:
// two agents editing one checkout would be comparing a mess. Choosing more than
// one way ticks the worktree box and holds it ticked, takes Start as an
// orchestrator away, and stands the single Agent / Model / Effort
// pickers aside (attempts.css), since each attempt row has its own.
//
// Start only, like the worktree box: a draft and a schedule record one create
// call, and neither store has this field. Reset on every open.
//
// Imports dialog.js, which imports this back; safe for the reason dialog.js's
// header gives — nothing here reads an imported binding at load.

import { dom, el } from '../dom.js';
import { fillSelectFor } from '../models.js';
import { fillAccountSelect, newDialogAccount, several } from '../accounts.js';

/** The count chosen and one `{runtime, model, account}` per attempt. */
const ways = { n: 1, rows: [] };

const RUNTIMES = [['claude', 'Claude'], ['codex', 'Codex']];

/**
 * The attempt a row starts as: the first takes the dialog's own choice, the
 * second the other runtime — "try it both ways" — and the rest alternate.
 */
function defaultRow(i) {
    if (i === 0) {
        const rt = dom.newRuntime.value || 'claude';
        return { runtime: rt, model: dom.newModel.value || '', account: newDialogAccount() };
    }
    const first = ways.rows[0] ? ways.rows[0].runtime : 'claude';
    const other = first === 'claude' ? 'codex' : 'claude';
    return { runtime: i % 2 === 1 ? other : first, model: '' };
}

/** How many ways, 1 when the row is not offered. */
export function waysCount() {
    return dom.newWaysRow.hidden ? 1 : ways.n;
}

/** Back to one way, on every open. */
export function resetWays() {
    ways.n = 1;
    ways.rows = [];
    dom.newWays.value = '1';
    dom.newWaysList.replaceChildren();
}

/**
 * Show or hide the row and apply what it holds to the boxes it governs. Called
 * by paintNewWorktree with whether a worktree is on offer, before that reads
 * the worktree box, so a held tick is drawn in the same pass.
 */
export function syncWays(offered) {
    dom.newWaysRow.hidden = !offered;
    const on = offered && ways.n > 1;
    const modal = dom.newScrim.querySelector('.modal');
    if (modal) modal.classList.toggle('ways-on', on);
    dom.newWaysList.hidden = !on;
    dom.newWt.disabled = on;
    if (on) {
        dom.newWt.checked = true;
        dom.newOrch.checked = false;
    }
    dom.newOrchRow.hidden = on;
}

function rowEl(i) {
    const r = ways.rows[i];
    const rt = el('select', { 'aria-label': `Attempt ${i + 1}: agent` },
        RUNTIMES.map(([v, label]) => el('option', { value: v }, label)));
    rt.value = r.runtime;
    const md = el('select', { 'aria-label': `Attempt ${i + 1}: model` }, el('option', { value: '' }, 'Default'));
    const fill = () => fillSelectFor(md, 'model', r.runtime)
        .then(() => { if (md.dataset.runtime === r.runtime) md.value = r.model || ''; });
    fill();
    // Only where that agent has more than one, as in the dialog's own row.
    const ac = el('select', { 'aria-label': `Attempt ${i + 1}: account` });
    const fillAc = () => { fillAccountSelect(ac, r.runtime, r.account); ac.hidden = !several(r.runtime); };
    fillAc();
    ac.addEventListener('change', () => { r.account = ac.value || null; });
    rt.addEventListener('change', () => { r.runtime = rt.value; r.model = ''; r.account = null; fill(); fillAc(); });
    md.addEventListener('change', () => { r.model = md.value; });
    return el('div', { class: 'ways-row' }, el('span', { class: 'ways-num' }, `#${i + 1}`), rt, ac, md);
}

function drawRows() {
    while (ways.rows.length < ways.n) ways.rows.push(defaultRow(ways.rows.length));
    ways.rows.length = ways.n;
    dom.newWaysList.replaceChildren(...(ways.n > 1 ? ways.rows.map((_, i) => rowEl(i)) : []));
}

/**
 * The `attempts` field of `POST /api/sessions`, or null for one way.
 * @returns {null | Array<{runtime: string, model?: string, account?: string}>}
 */
export function newDialogAttempts() {
    if (waysCount() < 2) return null;
    return ways.rows.slice(0, ways.n).map(r => ({ runtime: r.runtime, ...(r.model ? { model: r.model } : {}),
        ...(r.account ? { account: r.account } : {}) }));
}

/** Bind the count picker. `repaint` is paintNewWorktree, passed in to keep this file's imports one-way. */
export function wireWays(repaint, fillName) {
    dom.newWays.addEventListener('change', () => {
        const was = ways.n;
        ways.n = Math.min(4, Math.max(1, Number(dom.newWays.value) || 1));
        // The first time it goes past one, a name for the worktrees, the way
        // ticking the box itself fills one.
        if (was === 1 && ways.n > 1 && !dom.newWt.checked) fillName();
        drawRows();
        repaint();
    });
}
