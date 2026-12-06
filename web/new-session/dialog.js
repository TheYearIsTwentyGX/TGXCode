// The Start-a-session dialog: opening and closing it, the working-directory box
// and its project tint, the values its buttons send, and its first-message box as
// a composer (`newC`). Moved out of app.js as it was. The Recent/Browse picker is
// picker.js, the trigger and draft buttons trigger.js, the split button's menu
// recent.js. wireNewDialog() binds the dialog's listeners and is called by app.js
// where they ran.
//
// Imports app.js and its siblings, which import it back. That is safe only
// because nothing here reads an imported binding while the module evaluates —
// every use is inside a function called later. Keep it that way: a top-level
// `const X = someImport(...)` runs before app.js's body and throws in the
// temporal dead zone, and only loading the page shows it. state.js, dom.js,
// api.js, boot.js and format.js import nothing, and icons.js only dom.js, so
// reading those at load is fine; nothing else here is.
//
// One exception: `newC` is built at load, by calling makeComposer from slash.js.
// That is safe because makeComposer is a function declaration, which exists
// before any module evaluates, and its body touches only its arguments and two
// other function declarations. growPrompt is defined here, above it, for the
// same reason: a `const` read at load has to be this file's own.

import { get } from '../api.js';
import { dom, closeModal, closeOnClickOutside, el, openModal, toast } from '../dom.js';
import { expandPath, homeKnown, shortPath, tildeTail } from '../format.js';
import { BOOT_PREFS } from '../boot.js';
import { state } from '../state.js';
import { homely } from '../term-pane.js';
import { projectColor } from '../app.js';
import { closeSnips } from '../snippets/popover.js';
import { clearAttach } from '../composer/attachments.js';
import { grow } from '../composer/send.js';
import { caretLine, revealTop } from '../composer/caret.js';
import { fillSelectFor } from '../models.js';
import {
    closeMenus, live, makeComposer, menuOpen, repositionFloatingMenus, updateSlashMenu,
} from '../composer/slash.js';
import {
    browseNote, browseTo, cancelMkdir, setPickerTab, startMkdir, submitMkdir,
} from './picker.js';
import {
    describeCronSoon, paintBudget, paintGateFields, paintNewAttach, paintNewSend, paintTriggerFields, setTrigger, setWhen,
} from './trigger.js';
import { openPublish } from '../github/publish.js';
import { openClone } from '../github/clone.js';
import { prepareTemplates } from './templates.js';
import { resetWays, syncWays, waysCount, wireWays } from './ways.js';
import { probeIssues, resetIssues, wireIssues, withdrawIssues } from './issues.js';

// ── new session ──────────────────────────────────────────────────────────

/**
 * Every directory a session has run in, newest first — the one list the dialog's
 * Recent tab and the rail's split menu both answer from.
 */
export async function loadProjects() {
    const { projects } = await get('/api/projects');
    // The same list, keyed by path, so a browsed row can say "you have worked
    // here" without a second request. It quietly joins the two tabs together.
    state.browse.known = new Map(projects.map(p => [p.cwd, p]));
    return projects;
}

// ── the Recent tab ───────────────────────────────────────────────────────

// The whole list from the last open, so the filter can reach past the rows on
// screen without asking the bridge again on every keystroke.
let recentProjects = [];
const RECENT_MAX = 40;

/**
 * Every term has to appear somewhere in the name or the path, in any order —
 * so `claude work` finds `~/Other/claude-sessions/.claude/worktrees/…`. The
 * `~` spelling is matched as well as the real one, because it is the spelling
 * every path in this app is shown in.
 */
export function matchesRecent(p, query) {
    const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return true;
    const hay = `${p.name}\n${p.cwd}\n${homely(p.cwd)}\n${shortPath(p.cwd)}`.toLowerCase();
    return terms.every(t => hay.includes(t));
}

function renderRecent() {
    const query = dom.newRecentFilter.value;
    const shown = recentProjects.filter(p => matchesRecent(p, query)).slice(0, RECENT_MAX);
    if (!shown.length) {
        dom.newPicker.replaceChildren(el('div', { class: 'picker-msg' },
            recentProjects.length
                ? 'No recent directory matches — Browse finds the rest.'
                : 'No directories yet — Browse to pick one.'));
        return;
    }
    dom.newPicker.replaceChildren(...shown.map((p, i) => {
        // A dot in the project's own colour, so what the dialog is about to
        // turn into is readable before the press rather than after it.
        const accent = projectColor(p.cwd);
        return el('button', {
            class: 'picker-row', type: 'button',
            'data-tinted': accent ? '1' : null,
            style: accent ? `--proj-accent: ${accent}` : null,
            onclick: () => pickRecent(p.cwd),
            onkeydown: (e) => onRecentKey(e, i),
        },
            el('span', { class: 'pdot' }, ''),
            el('span', {}, p.name),
            el('span', { class: 'path', title: shortPath(p.cwd) }, tildeTail(p.cwd)),
            p.active ? el('span', { class: 'tag' }, `${p.active} live`) : null,
        );
    }));
}

function pickRecent(cwd) {
    setNewCwd(cwd);
    dom.newPrompt.focus();
}

const recentRows = () => [...dom.newPicker.querySelectorAll('.picker-row')];

/** Up from the first row is back into the filter, so the list and its search are one column. */
function onRecentKey(e, i) {
    const rows = recentRows();
    if (e.key === 'ArrowDown') {
        e.preventDefault();
        rows[Math.min(i + 1, rows.length - 1)]?.focus();
    } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (i === 0) dom.newRecentFilter.focus();
        else rows[i - 1]?.focus();
    }
}

/**
 * The Start-a-session dialog, which is also the edit-a-draft dialog.
 *
 * @param {{cwd?: string, tab?: 'recent'|'browse', prompt?: string, draft?: object,
 *   schedule?: object|boolean, seed?: object}} [opts]
 *   `cwd` is a caller that has already answered "where" — the split menu passes
 *   the row you clicked. Without one the dialog opens where it always has: the
 *   session on screen, else the most recent project. `prompt` fills the first
 *   message, for a caller that has already written one — Edit first on a
 *   suggested follow-up, where the whole point is that the prompt exists and you
 *   want a look at it before it runs.
 *
 *   `draft` opens the dialog *as* that draft: every field prefilled, the title
 *   and the save button renamed, and Save writing back to it rather than making
 *   another. One dialog for both because a draft is exactly the set of fields
 *   this one already collects — a second form would be the same six controls
 *   with a different chance of drifting.
 *
 *   `schedule` is the same trick again: `true` for a new one, a row to edit that
 *   one. It shows the two rows only a schedule has, and swaps the footer.
 *
 *   `seed` is prefill for a schedule that has no row yet — what the Schedule
 *   button hands over when it converts what is on screen. It reads like a row
 *   here, so the prefills below take it as one; the difference is that it leaves
 *   `state.sched.editing` null, so the save is a POST rather than a PATCH. Its
 *   one extra key is `fromDraft`, the draft the save will consume.
 *
 * **Model and permission mode are written on every open, in both directions.**
 * They used to be left alone, which was harmless while the dialog only ever
 * started things: the selects kept your last choice, which was usually what you
 * wanted again. It stops being harmless once a draft can set them — opening a
 * `bypassPermissions` draft and then pressing Ctrl+N would offer that mode for a
 * brand-new session, having been asked for once, about something else.
 */
export async function openNew({ cwd = '', tab = null, prompt = '', draft = null,
    schedule = null, seed = null, template = null } = {}) {
    // `schedule: true` means "a new one"; a row means "edit that one". The two
    // have to be told apart because only the second has fields to prefill, and
    // both have to put the dialog in schedule mode.
    const sched = schedule && typeof schedule === 'object' ? schedule : null;
    const schedMode = Boolean(schedule);
    // A draft and a schedule are the same fields with a different owner, so one
    // local stands in for whichever is being edited and the prefill below reads
    // from it once instead of branching on every line. A `seed` joins them as a
    // third: the same fields again, from something that is not a stored row.
    // A template being edited is a fourth: the same fields again, with two of
    // its own (worktree and orchestrator) that prepareTemplates() writes below.
    const src = sched || seed || draft || template;

    state.drafts.editing = draft ? draft.id : null;
    // A seed is prefill, not an edit — the schedule it describes does not exist
    // yet — so `editing` stays null and schedSave still POSTs. What it does carry
    // is which draft it came from, if any.
    state.sched.editing = sched ? sched.id : null;
    state.sched.fromDraft = seed ? (seed.fromDraft || null) : null;

    // Ctrl+N over a live composer with `/rev` half-typed in it is reachable, and
    // a popover anchored to a box that is now behind a modal is nothing but
    // debris on screen.
    closeMenus(live);

    openModal(dom.newScrim);
    dom.newPrompt.value = src ? src.prompt : prompt;
    growPrompt();
    // Written on every open in both directions, the rule this docstring states:
    // a name left behind from the last draft you looked at would be attached to
    // the next thing you saved.
    dom.newName.value = src ? (src.title || '') : '';
    dom.newTest.checked = src ? !!src.test : false;
    dom.newModel.value = src ? (src.model || '') : '';
    dom.newEffort.value = src ? (src.effort || '') : '';
    // The dialog's own default, and deliberately not the composer's: the first
    // message of a session is the one written with the least idea of what it will
    // touch. Spelled out here rather than left to the `selected` attribute, which
    // only decides the very first open.
    //
    // A *new* schedule defaults to `dontAsk` instead, and that is the one place
    // this dialog's default depends on what is being made. `plan` is right for a
    // message you are about to watch run and wrong for one that runs at 2 AM: a
    // scheduled session in `plan` writes a plan nobody reads, and one in `auto`
    // stops at the first prompt and waits until morning. Editing an existing
    // schedule keeps whatever it already had.
    dom.newPerm.value = src ? src.permissionMode : (schedMode ? 'dontAsk' : 'plan');
    // Which CLI, written on every open like the mode: what the draft or schedule
    // being edited runs on, and Claude for anything new. Drafts and schedules
    // store it (`runtime`), so the picker is offered for both. A template does
    // not, so it is hidden while one is edited — a Codex pick saved into one
    // would come back as Claude without a word.
    //
    // The model and effort are set again once the lists are Codex's or
    // Claude's, because a value the select does not hold yet is dropped as it
    // is written — a Codex draft's model would otherwise open as `inherit`.
    dom.newRuntime.value = (src && src.runtime) || 'claude';
    dom.newRuntime.closest('.opt').hidden = !!template;
    paintNewRuntime({ model: src ? (src.model || '') : '', effort: src ? (src.effort || '') : '' });
    // **Only what somebody said.** A draft or schedule being edited carries its
    // own directory, and every caller that means a particular project passes
    // one — the suggested-task dialog, the rail's split button, the conversion
    // from a draft. What is gone is the guessing underneath that: the open
    // session's directory, and, below, the most recently active project. Both
    // scoped a session for you, and neither said so, which made the commonest
    // way to get this wrong "not noticing that it had been answered". Nothing
    // else has to change for the box to be empty: newDialogValues() has always
    // refused a dialog with no directory in it.
    setNewCwd((src && src.cwd) || cwd || '');

    // The two fields only a schedule has.
    dom.newCronRow.hidden = !schedMode;
    dom.newGateRow.hidden = !schedMode;
    dom.newBudgetRow.hidden = !schedMode;
    {
        const b = sched && sched.budget;
        dom.newBudget.value = !b ? '' : (sched.runtime === 'codex' ? b.tokens || '' : b.usd || '');
    }
    // The picker rather than an expression, and filled from the bridge's own
    // reading of one: `cronForm` is what says which row an existing schedule
    // belongs on. A new schedule opens on Weekly, Tue–Sat at 02:00 — the same
    // suggestion the cron box used to open with, spelled as controls.
    // A seeded schedule opens on One time. It is the shape the conversion is
    // for — a draft is a thing you meant to do once, and the clock is only
    // standing in for the Start you would have pressed — and it is a choice you
    // can still change before saving, like every other preset here.
    setWhen(sched ? sched.cronForm : null, sched ? sched.cron : '',
        sched ? !!sched.once : false, { newRow: seed ? 'once' : 'weekly' });
    const gate = sched ? sched.gate : null;
    dom.newGateKind.value = gate ? gate.kind : '';
    dom.newGateRef.value = gate && gate.kind === 'git-commits' ? gate.ref : '';
    dom.newPrDrafts.checked = gate && gate.kind === 'open-prs'
        ? gate.includeDrafts !== false : true;
    dom.newPrPost.checked = gate && gate.kind === 'open-prs'
        ? gate.post !== false : true;
    // What starts it. Painted last, because an event trigger hides the clock
    // and gate rows the lines above have just shown.
    dom.newTrigRow.hidden = !schedMode;
    setTrigger(sched ? sched.trigger : null);
    paintTriggerFields(sched ? sched.id : null);
    if (schedMode) describeCronSoon();
    if (schedMode) paintBudget();

    // Schedule mode swaps Start and Save-as-draft for one button: a schedule you
    // have written has not run and is not meant to yet, so "keep this" and "do
    // this" are the same press.
    dom.newGo.hidden = schedMode;
    dom.newSave.hidden = schedMode;
    // Offered from Start-a-session as well as from a draft: the fields it needs
    // are the fields this dialog always collects, and refusing to schedule
    // something you had not saved first would be an extra step for no reason.
    dom.newSched.hidden = schedMode;
    // Send to orchestrator, on Schedule's terms: offered from Start and from a
    // draft, gone in schedule mode (and in template editing — templates.js).
    dom.newOrchSend.hidden = schedMode;
    dom.newSchedSave.hidden = !schedMode;
    dom.newSchedSave.textContent = sched ? 'Save changes' : 'Save schedule';

    // Only where the dialog is about to start a session. A draft and a schedule are
    // records of a create call, and neither store carries attachments — see
    // docs/api.md — so offering the control there would be offering something that
    // silently does not survive being saved.
    dom.newAttachBtn.hidden = schedMode || Boolean(draft);
    clearAttach(newC);

    // The worktree row, on the same terms and for a stronger reason: a draft and a
    // schedule are validated when saved, before any worktree could exist. Reset on
    // every open, so a name typed for the last session is not offered for this one.
    // Painted again now because setNewCwd above painted it under the last open's
    // mode; the repo-state answer it is waiting on paints it once more.
    wt.offered = !schedMode && !draft;
    // A template keeps both Start-only options, so editing one offers them too.
    wt.named = false;
    wt.suggested = null;
    // Not on a schedule or a template: both outlive the issue they would quote.
    resetIssues(!schedMode && !template);
    wt.setup = null;
    wt.setupFor = null;
    dom.newWt.checked = false;
    resetWays();
    // Starting as an orchestrator, on the worktree box's terms: Start only, reset
    // on every open so the last session's choice is not carried into this one.
    // The two share a line (see index.html), so the line goes with them.
    dom.newStartRow.hidden = !wt.offered;
    dom.newOrch.checked = false;
    paintNewOrch();
    // Code Mode starts as Settings says, on every open, like the orchestrator box.
    dom.newCode.checked = !!(BOOT_PREFS.codeMode && BOOT_PREFS.codeMode.newSessions === true);
    dom.newWtName.value = '';
    dom.newWtBase.value = '';
    paintNewWorktree();
    // The picker and Save as template… are plain Start only. Editing a template
    // writes its worktree and orchestrator over the resets just above.
    prepareTemplates({ plain: !schedMode && !draft && !template, template });
    // After the template step, which hides Start while a template is edited.
    paintNewKeyHint();

    dom.newTitle.textContent = schedMode
        ? (sched ? 'Edit schedule'
            : (state.sched.fromDraft ? 'Schedule this draft' : 'Schedule a session'))
        : (template ? 'Edit template' : (draft ? 'Edit draft' : 'Start a session'));
    dom.newSave.textContent = draft ? 'Save changes' : 'Save as draft';
    cancelMkdir();
    // A filter left over from the last open would hide rows for no reason you
    // can see from here, so every open starts from the whole list.
    dom.newRecentFilter.value = '';
    try {
        recentProjects = await loadProjects();
        renderRecent();
    } catch (err) {
        toast(`Could not list projects: ${err.message}`, 'error');
    }
    setPickerTab(tab || state.browse.tab, { load: true });
    // Without scrolling: in a narrow window, or with the schedule rows showing,
    // the message can start below the fold, and the dialog opens at its top.
    dom.newPrompt.focus({ preventScroll: true });
    // A prompt that arrived already written is there to be read and edited, so
    // put the caret at the end of it rather than in front of the first word.
    const written = dom.newPrompt.value;
    if (written) dom.newPrompt.setSelectionRange(written.length, written.length);
}

/**
 * Write the working-directory box, and repaint what hangs off it.
 *
 * The one way in, because three things used to write that input on their own —
 * openNew(), a row in the Recent list, and every step through the Browse tree —
 * and the dialog's colour and the project named in its head have to follow all
 * three. The `input` listener covers the fourth writer, which is a person typing.
 */
export function setNewCwd(value) {
    // Shown with home as `~`, the spelling every path in this app is read in;
    // newCwd() turns it back into the real path for anything that is sent.
    dom.newCwd.value = shortPath(value);
    paintNewProject();
}

/**
 * The working directory as the bridge needs it: the box's text with `~`
 * expanded, so a typed `~/Projects/x` and a picked row send the same absolute
 * path. Every reader of the box goes through here. Before the home directory
 * is known a `~` path comes back unexpanded — newDialogValues() refuses it
 * rather than send a literal `~`.
 */
export function newCwd() {
    return expandPath(dom.newCwd.value.trim());
}

/**
 * Which project the dialog is about, and the colour it wears for it.
 *
 * Two separate jobs, deliberately in one function: the chip names the project
 * whether or not it has a colour, and the colour is only ever an addition to
 * that. A dialog with no project at all says so rather than showing nothing,
 * because an empty box is exactly the state the head exists to make visible.
 *
 * `data-tinted` rather than a bare custom property is what keeps the uncoloured
 * dialog identical to the one this app has always drawn: every tint rule in
 * web/css/colours.css hangs off that attribute, so without it not one of them
 * applies — rather than all of them applying through a colour-mix that happens
 * to land near the blue they replace.
 */
export function paintNewProject() {
    const cwd = newCwd();
    const accent = projectColor(cwd);
    const name = cwd ? (cwd.replace(/\/+$/, '').split('/').filter(Boolean).pop() || cwd) : '';

    if (accent) dom.newScrim.style.setProperty('--proj-accent', accent);
    else dom.newScrim.style.removeProperty('--proj-accent');
    dom.newScrim.toggleAttribute('data-tinted', !!accent);

    dom.newProject.replaceChildren(
        el('span', { class: 'pdot' }, ''),
        el('span', { class: 'new-project-name' }, name || 'No project selected'),
    );
    dom.newProject.classList.toggle('none', !cwd);
    paintNewGh();
}

let ghTimer = null;
let ghAsked = 0;

/**
 * Show "Publish to GitHub…" under the directory box when the directory has no
 * origin to publish to. Asked a moment after the box stops changing, because
 * typing a path fires this on every character and each one is a `git` call on
 * the bridge. Hidden while the question is out, so a link never points at the
 * directory before the one now in the box.
 */
function paintNewGh() {
    clearTimeout(ghTimer);
    dom.newGh.hidden = true;
    // The same answer decides the worktree row, so it is withdrawn with the link
    // and comes back with it: a row offered for the directory before this one
    // would preview a path in the wrong repository.
    wt.root = null;
    paintNewWorktree();
    const cwd = newCwd();
    withdrawIssues(cwd);
    if (!cwd) return;
    ghTimer = setTimeout(async () => {
        const asked = ++ghAsked;
        let st;
        try { st = await get(`/api/github/repo-state?cwd=${encodeURIComponent(cwd)}`); } catch { return; }
        if (asked !== ghAsked || newCwd() !== cwd) return;
        dom.newGh.hidden = !!st.insideOther || st.remotes.some(r => r.name === 'origin');
        wt.root = worktreeRoot(st);
        paintNewWorktree();
        loadWtSetup(wt.root);
        probeIssues(cwd, st.isGit || !!st.insideOther);
    }, 300);
}

// ── start in a new worktree ───────────────────────────────────────────────

/**
 * What the worktree row knows. `root` is the repository a new worktree would go
 * under, or null when the directory is not one it can be made from; `offered` is
 * whether this open of the dialog is plain Start (see openNew); `named` is
 * whether the name box holds something somebody typed, after which the prompt
 * stops writing it.
 */
const wt = { root: null, offered: false, named: false, setup: null, setupFor: null, suggested: null };

// The rule bridge/worktree.js applies. Checked here too so the preview can say a
// name will be refused before the press rather than after it.
const WT_NAME_RE = /^[A-Za-z0-9._-]{1,60}$/;
const wtNameOk = (n) => WT_NAME_RE.test(n) && !/^[.-]/.test(n) && !n.endsWith('.lock') && !n.includes('..');

/**
 * The repository root a worktree for this directory would be made under, from
 * `/api/github/repo-state` — the question the Publish link already asks, so the
 * row costs no request of its own.
 *
 * A repository root needs a commit (there is nothing to branch from otherwise); a
 * directory inside one is offered on the parent's behalf. Either way, a root that
 * is itself `.claude/worktrees/<name>` is replaced by the checkout it belongs to,
 * because that is where the bridge will put the new one — it never nests them.
 * That last step is a preview of the bridge's `--git-common-dir` answer, not the
 * answer itself, and it only recognises the layout this app and `EnterWorktree`
 * make.
 */
function worktreeRoot(st) {
    const root = st.isGit ? (st.hasCommits ? st.cwd : null) : st.insideOther;
    if (!root) return null;
    const m = /^(.*)\/\.claude\/worktrees\/[^/]+\/?$/.exec(root);
    return m ? m[1] : root;
}

/**
 * What the repository declares as its worktree setup command, for the "Run
 * setup" box. Asked once per repository per open; ticked by default only when
 * that exact command has been approved on this machine.
 */
async function loadWtSetup(root) {
    if (!root || wt.setupFor === root) return;
    wt.setupFor = root;
    let got = null;
    try { got = await get(`/api/worktrees/prep?cwd=${encodeURIComponent(root)}`); } catch { got = null; }
    if (wt.setupFor !== root) return;
    wt.setup = got && got.config && got.config.setup ? got.config.setup : null;
    dom.newWtSetup.checked = !!(wt.setup && wt.setup.approved);
    paintNewWorktree();
}

/** A name from the first few words of the prompt: `fix-the-login-redirect`. */
export function worktreeSlug(text) {
    return String(text || '').toLowerCase()
        .split(/[^a-z0-9]+/).filter(Boolean).slice(0, 4).join('-')
        .slice(0, 40).replace(/-+$/, '');
}

/**
 * Write the name from the prompt, unless somebody has typed one of their own.
 * Only ticking the box and editing the prompt call this — never a paint, or
 * clearing the name box to type a new one would refill it on the same keystroke.
 */
function fillWtName() {
    if (!wt.named) dom.newWtName.value = worktreeSlug(dom.newPrompt.value);
}

/**
 * Tick the worktree box and name it, for a caller that knows what the session is
 * about (issues.js). A name somebody typed is theirs and stays; one this wrote
 * before is replaced. Does nothing where no worktree is offered.
 */
export function suggestWorktree(name) {
    if (!wt.offered) return;
    if (wt.named && dom.newWtName.value.trim() !== wt.suggested) return;
    dom.newWt.checked = true;
    dom.newWtName.value = name;
    wt.named = true;
    wt.suggested = name;
    paintNewWorktree();
}

/** Show, hide and describe the worktree row. Cheap; called on every change. */
export function paintNewWorktree() {
    const show = wt.offered && !!wt.root;
    dom.newWtRow.hidden = !show;
    // Run N ways holds the box ticked while more than one is chosen.
    syncWays(show);
    const on = show && dom.newWt.checked;
    dom.newWtFields.hidden = !on;
    dom.newWtNote.hidden = !on;
    dom.newWtSetupRow.hidden = !on || !wt.setup || state.remote;
    if (wt.setup) {
        dom.newWtSetupLabel.replaceChildren(el('span', {}, 'Run setup'),
            el('code', { title: wt.setup.run }, wt.setup.run),
            wt.setup.approved ? '' : el('span', { class: 'why' }, wt.setup.changed
                ? 'changed — ticking approves it' : 'new here — ticking approves it'));
    }
    if (!on) return;

    const name = dom.newWtName.value.trim();
    const base = dom.newWtBase.value.trim() || 'HEAD';
    if (!name) {
        dom.newWtNote.replaceChildren('Name the worktree — it becomes the folder and the branch.');
        dom.newWtNote.classList.add('warn');
        return;
    }
    // A placeholder is a name the template fills in when it is used, which is
    // only something to save while editing one. Anywhere else it is unfilled.
    if (state.templates.editing && /\{\{\s*\w+\s*\}\}/.test(name)) {
        dom.newWtNote.classList.remove('warn');
        dom.newWtNote.replaceChildren('Filled in from the template\u2019s answers, then made into a name '
            + 'when the template is used.');
        return;
    }
    if (!wtNameOk(name)) {
        dom.newWtNote.replaceChildren('Letters, digits, ".", "_" and "-" only, up to 60, '
            + 'not starting with "." or "-".');
        dom.newWtNote.classList.add('warn');
        return;
    }
    dom.newWtNote.classList.remove('warn');
    const n = waysCount();
    if (n > 1) {
        // One worktree per attempt, every one from the same commit.
        dom.newWtNote.replaceChildren(
            `${n} worktrees, `, el('code', {}, `${name}-1`), ' to ', el('code', {}, `${name}-${n}`),
            ', each on its own branch, all from ', el('code', {}, base), '.');
        return;
    }
    dom.newWtNote.replaceChildren(
        'Starts in ', el('code', {}, shortPath(`${wt.root}/.claude/worktrees/${name}`)),
        ' on a new branch ', el('code', {}, `worktree-${name}`),
        ' from ', el('code', {}, base), '.');
}

const ORCH_NOTE = 'It starts worker sessions and reads what they report from an inbox, '
    + 'rather than doing the work itself.';

/**
 * The orchestrator box's note: only while it is ticked, so an unticked box adds
 * no height, and saying so when the mode will fight it.
 */
function paintNewOrch() {
    dom.newOrchNote.hidden = !dom.newOrch.checked;
    const clash = dom.newOrch.checked && dom.newPerm.value === 'plan';
    dom.newOrchNote.classList.toggle('warn', clash);
    dom.newOrchNote.textContent = clash
        ? `${ORCH_NOTE} In plan mode every worker it starts waits on your approval first.`
        : ORCH_NOTE;
    // A worker cannot be an orchestrator, so the box being ticked is what
    // disables Send to orchestrator — said on the button, as attachments are.
    paintNewSend();
}

/**
 * The `codeMode` field of `POST /api/sessions`: true when the box is ticked on a
 * session Claude will run. Codex has no Code Mode, so the box says nothing there.
 */
export function newDialogCodeMode() {
    if (dom.newStartRow.hidden || !dom.newCode.checked) return false;
    const runtime = newDialogRuntime();
    return !runtime || runtime === 'claude';
}

/**
 * The `orchestrator` field of `POST /api/sessions`: true when the row is offered
 * and ticked. Not part of `newDialogValues`, for `newDialogWorktree`'s reason
 * below — neither the drafts nor the schedules store has the field.
 */
export function newDialogOrchestrator() {
    return !dom.newStartRow.hidden && dom.newOrch.checked;
}

/**
 * The `worktree` field of `POST /api/sessions`, or null for none, or false when
 * the row is ticked with a name that will be refused (and it has said so).
 *
 * **Deliberately not part of `newDialogValues`:** that body is also the drafts'
 * and the schedules' body, and neither store has this field — so Start asks for it and the other two do not. The row is
 * hidden in draft and schedule mode anyway; this is what keeps Save-as-draft
 * from the plain Start dialog honest too.
 */
export function newDialogWorktree() {
    if (dom.newWtRow.hidden || !dom.newWt.checked) return null;
    const name = dom.newWtName.value.trim();
    if (!wtNameOk(name)) {
        toast('Give the worktree a name: letters, digits, ".", "_" and "-".', 'warn');
        dom.newWtName.focus();
        return false;
    }
    const base = dom.newWtBase.value.trim();
    return base ? { name, base } : { name };
}

/**
 * The `setup` field of `POST /api/sessions`: true to run (and approve) the
 * project's setup command, false to skip it, undefined when there is none to
 * ask about. Only alongside a worktree.
 */
export function newDialogSetup() {
    if (dom.newWtSetupRow.hidden || !wt.setup) return undefined;
    return dom.newWtSetup.checked;
}

/**
 * The Start-only options as a template stores them: the worktree name exactly as
 * typed (placeholders and all) rather than checked the way newDialogWorktree()
 * checks it, because a template's name is a pattern.
 */
export function newDialogStartOptions() {
    const on = !dom.newWtRow.hidden && dom.newWt.checked && dom.newWtName.value.trim();
    const base = dom.newWtBase.value.trim();
    return {
        worktree: on ? { name: dom.newWtName.value.trim(), base: base || null } : null,
        orchestrator: newDialogOrchestrator(),
    };
}

/**
 * Write the worktree and orchestrator boxes, from a template or a filled one. A
 * name set here counts as typed, so editing the prompt afterwards does not
 * overwrite it. The worktree row may still be hidden until the repository
 * check comes back, and it shows with these values when it does.
 */
export function setNewStartOptions({ worktree = null, orchestrator = false } = {}) {
    dom.newWt.checked = !!worktree;
    dom.newWtName.value = worktree && worktree.name ? worktree.name : '';
    dom.newWtBase.value = worktree && worktree.base ? worktree.base : '';
    wt.named = !!(worktree && worktree.name);
    dom.newOrch.checked = !!orchestrator;
    paintNewOrch();
    paintNewWorktree();
}

/** Open Publish to GitHub over this dialog, for `cwd`, and look again afterwards. */
export function publishFromNew(cwd) {
    openPublish(cwd, { onDone: () => paintNewGh() });
}

/**
 * Open Clone from GitHub over this dialog. A finished clone becomes the working
 * directory, the way a New folder does: walking into it is what selects it.
 */
export function cloneFromNew() {
    openClone({
        browseDir: state.browse.dir || null,
        onDone: async (dir) => {
            await browseTo(dir);
            toast(`Cloned into ${homely(dir)}.`, 'ok');
            dom.newPrompt.focus();
        },
    });
}

/**
 * The button Ctrl+Enter presses: the filled one in the footer — Start, Save
 * schedule, or Save changes while a template is edited. Null when none is on
 * screen.
 */
function newPrimary() {
    if (state.templates.editing) return dom.newTplGo;
    if (!dom.newSchedSave.hidden) return dom.newSchedSave;
    if (!dom.newGo.hidden) return dom.newGo;
    return null;
}

/** The footer's quiet hint for the chord, in the words of what it will do. */
function paintNewKeyHint() {
    const btn = newPrimary();
    dom.newKeyHint.textContent = !btn ? ''
        : btn === dom.newGo ? 'Ctrl+Enter to start' : 'Ctrl+Enter to save';
}

export function closeNew() {
    closeModal(dom.newScrim);
    // Hiding the scrim does not blur the box inside it, so the blur-to-close
    // never fires and a popover would still be up — fixed to the viewport, over
    // nothing — the next time the dialog opened.
    closeMenus(newC);
    closeSnips(newC);
    // Held files are bytes in this page and were never written anywhere, so closing
    // the dialog really does discard them — which is the whole benefit of holding
    // them rather than uploading on arrival.
    clearAttach(newC);
    // So a Save that somehow ran after this could not write to a draft the dialog
    // is no longer showing. openNew sets it on the way in either way.
    state.drafts.editing = null;
    state.sched.editing = null;
    state.templates.editing = null;
    // Otherwise a schedule saved later in this window would consume a draft that
    // an earlier, abandoned conversion had named.
    state.sched.fromDraft = null;
}

/**
 * What the dialog is currently describing, or null if it is not ready.
 *
 * Shared by the two buttons in the footer rather than copied into each: Start and
 * Save want exactly the same fields and exactly the same two complaints, and the
 * cost of having said them twice would be a save that accepted something a start
 * would refuse.
 *
 * Says so and returns null rather than throwing — the caller's next line is
 * always "then stop", and both callers are event handlers.
 */
export function newDialogValues() {
    const cwd = newCwd();
    const prompt = dom.newPrompt.value.trim();
    if (!cwd) { toast('Pick a working directory first.', 'warn'); return null; }
    if (cwd.startsWith('~') && !homeKnown()) {
        toast('Still connecting — give the full path, or try again in a moment.', 'warn');
        return null;
    }
    // A screenshot with nothing typed is a message — "look at this" is the whole
    // content of it — and the create route takes it that way too.
    if (!prompt && !newC.attach.length) {
        toast('Write a first message so the session has something to do.', 'warn');
        return null;
    }
    const body = {
        cwd, prompt,
        model: dom.newModel.value || null,
        effort: dom.newEffort.value || null,
        permissionMode: dom.newPerm.value,
    };
    // `test` is only sent where the checkbox exists, which is the development
    // bridge alone — markInstance() hides the row otherwise. Sending it anyway
    // would be a silent lie in the one case that matters: a test-flagged draft
    // opened for editing in the everyday window would come back with
    // `test: false` from a control nobody could see, and the session it later
    // started would land in the user's real rail. PATCH leaves out what it is not
    // given, so omitting it preserves the flag; a create with it absent is
    // unflagged, which is right when the box was never offered.
    if (state.dev) body.test = dom.newTest.checked;
    return body;
}

/**
 * The name box, as the `title` field the two stores and `POST /api/sessions`
 * take. On a session it is the name the rail shows — the flag a rename writes,
 * so renaming it later still wins.
 *
 * **Not part of `newDialogValues`,** because the three callers want different
 * things from an empty box. A draft or schedule PATCH reads `null` as *clear
 * this* and absence as *leave it alone*, so emptying the box has to send `null`;
 * Start sends nothing at all when it is empty, so the session names itself from
 * its conversation exactly as it did before the box meant anything there.
 */
/**
 * Refill the model and effort pickers for the runtime picked. Claude's are the
 * page's list; Codex's are Codex's own (`model/list`), fetched on first use.
 */
export function paintNewRuntime(want = null) {
    const rt = dom.newRuntime.value || 'claude';
    const jobs = [];
    for (const [sel, kind] of [[dom.newModel, 'model'], [dom.newEffort, 'effort']]) {
        const fill = (sel.dataset.runtime || 'claude') !== rt ? fillSelectFor(sel, kind, rt) : Promise.resolve();
        // `want` is what an opened draft or schedule had: written once the list
        // is the runtime's, and only if the picker has not moved on since.
        if (want) jobs.push(fill.then(() => { if (sel.dataset.runtime === rt) sel.value = want[kind] || ''; }));
        else jobs.push(fill);
    }
    return Promise.all(jobs);
}

/**
 * `runtime` for `POST /api/sessions` — only when it is not the default — or
 * null. Drafts and schedules send `newDialogRuntimeAlways()`, because a PATCH
 * reads absence as "leave it", and switching a Codex draft back to Claude has to
 * say so.
 */
export function newDialogRuntime() {
    const rt = newDialogRuntimeAlways();
    return rt !== 'claude' ? rt : null;
}

/** The runtime picked, `"claude"` included; Claude while the picker is hidden. */
export function newDialogRuntimeAlways() {
    const rt = dom.newRuntime.value;
    return rt && !dom.newRuntime.closest('.opt').hidden ? rt : 'claude';
}

export function newDialogName() {
    return dom.newName.value.trim() || null;
}


// ── the first-message box ─────────────────────────────────────────────────

// The dialog's own limits: two lines to start, and a ceiling past which the box
// scrolls inside itself, as the composer does, rather than running the pane long.
const growPrompt = () => grow(dom.newPrompt, 62, 300);
// Typing, as opposed to a value written on open: only typing should move the pane.
const typedPrompt = () => { growPrompt(); revealPromptCaret(); };

// The message follows the form in one scrolling pane and grows downward, so a
// box that grows past the pane's foot would take the caret out of sight. Moves
// the pane (never the box, whose own scroll the browser keeps on the caret once
// it is at its cap) as little as shows the caret's line.
function revealPromptCaret() {
    const ta = dom.newPrompt;
    const pane = ta.closest('.modal-body');
    if (!pane || !ta.isConnected || pane.scrollHeight <= pane.clientHeight) return;
    const { top, bottom } = caretLine(ta);
    const y = ta.getBoundingClientRect().top - pane.getBoundingClientRect().top
        + pane.scrollTop - ta.scrollTop;
    const pad = parseFloat(getComputedStyle(ta).paddingBottom) || 0;
    pane.scrollTop = revealTop({
        top: y + top, bottom: y + bottom + pad, scrollTop: pane.scrollTop,
        height: pane.clientHeight, max: pane.scrollHeight - pane.clientHeight,
    });
}

/**
 * The first-message box, as a composer.
 *
 * Everything that differs from the live one is here and nowhere else, which is
 * the point of the descriptor: where the working directory comes from, what to
 * say when there is not one yet, and the two things about the box itself — it is
 * several lines tall, so Home and End stay with the caret; and it is inside a
 * modal that clips, so its popovers are positioned from script.
 *
 * No `closeOthers`: the bell and the recent-directories menu are main-window
 * furniture, and this dialog is laid over both of them already.
 */
export const newC = makeComposer({
    input: dom.newPrompt,
    slashNode: dom.newSlashMenu,
    mentionNode: dom.newMentionMenu,
    id: 'new',
    container: '.composer-field',
    snipBtn: dom.newBtnSnippets,
    snipNode: dom.newSnipMenu,
    // Read fresh on every keystroke, deliberately: the box below this one is a
    // text field, and walking into a folder in the picker writes it too, so the
    // directory can change while the menu is open. `sessionId: null` is what
    // sends the request as `?cwd=` and what leaves every running session in the
    // `@` menu rather than dropping the one you are in — there is not one yet.
    ctx: () => {
        const cwd = newCwd();
        return cwd ? { cwd, sessionId: null, runtime: newDialogRuntime() } : null;
    },
    notReady: 'Pick a working directory first.',
    homeEnd: false,
    float: true,

    // Held rather than uploaded, because where a file lands is decided by the box
    // above this one and that box is still editable. The drop zone is the field
    // rather than the whole modal: a file let go over the directory picker is much
    // more likely to be aimed at the picker than at the message.
    attachNode: dom.newAttach,
    attachInput: dom.newAttachInput,
    attachBtn: dom.newAttachBtn,
    dropZone: dom.newScrim.querySelector('.composer-field'),
    uploadMode: 'deferred',
    afterRender: () => paintNewAttach(),
    // Sizing the box is what this listener used to be for on its own. It stays
    // first: a popover placed against the box has to be placed against the height
    // it has now, not the height it had a keystroke ago.
    onInput: typedPrompt,
    perm: dom.newPerm,
    model: dom.newModel,
});

/**
 * The dialog's own listeners. Called by app.js from where they were registered
 * when this was one file.
 */
export function wireNewDialog() {
    // A popover positioned from script has to be told when the page moves under it.
    // Caught on the way down from the box rather than on one pane, because which
    // pane scrolls depends on the window: the message pane when it is wide, both
    // panes as one column when it is narrow (dialogs.css).
    dom.newScrim.querySelector('.modal')
        .addEventListener('scroll', repositionFloatingMenus, { capture: true, passive: true });

    // Ctrl+Enter (Cmd+Enter) presses the filled button, from anywhere in the
    // dialog. Plain Enter stays a newline in the first message, which is the
    // long one, and keeps its own meaning in the path box, the filters and the
    // New-folder name. With a `/` or `@` menu open the composer's capture
    // handler has already taken the key. A click rather than a call, so a
    // button that is disabled (Starting…, Saving) refuses it the same way.
    dom.newScrim.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
        if (e.isComposing || e.keyCode === 229) return;
        const btn = newPrimary();
        if (!btn) return;
        e.preventDefault();
        btn.click();
    });

    // ✕, Cancel and a whole click outside — no Escape; see modalUp().
    for (const n of dom.newScrim.querySelectorAll('[data-close]')) {
        n.addEventListener('click', closeNew);
    }
    closeOnClickOutside(dom.newScrim, closeNew);
    dom.newRuntime.addEventListener('change', () => { paintNewRuntime(); paintGateFields(); paintBudget(); });

    dom.newTabRecent.addEventListener('click', () => setPickerTab('recent'));
    dom.newTabBrowse.addEventListener('click', () => setPickerTab('browse', { load: true }));

    // Two tabs, so both stay in the tab order and the arrows activate on move —
    // a roving rule would be machinery for a pair of buttons.
    for (const [tab, other] of [[dom.newTabRecent, 'browse'], [dom.newTabBrowse, 'recent']]) {
        tab.addEventListener('keydown', (e) => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
            e.preventDefault();
            setPickerTab(other, { load: other === 'browse' });
            (other === 'browse' ? dom.newTabBrowse : dom.newTabRecent).focus();
        });
    }

    dom.newRecentFilter.addEventListener('input', renderRecent);
    dom.newRecentFilter.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            recentRows()[0]?.focus();
        } else if (e.key === 'Enter') {
            // The top match is the answer to a search you pressed Enter on. Never
            // let the key fall through to anything that would start the session.
            e.preventDefault();
            const first = recentProjects.find(p => matchesRecent(p, dom.newRecentFilter.value));
            if (first) pickRecent(first.cwd);
        } else if (e.key === 'Escape' && dom.newRecentFilter.value) {
            // Escape clears the search. The modal swallows the key otherwise, so
            // this is the only answer it has here — the New folder box's pattern.
            e.preventDefault();
            e.stopPropagation();
            dom.newRecentFilter.value = '';
            renderRecent();
        }
    });

    wireIssues();
    dom.newGh.addEventListener('click', () => publishFromNew(newCwd()));
    dom.newClone.addEventListener('click', cloneFromNew);

    // The worktree row. The prompt writes the name until somebody types in the
    // name box; clearing that box hands it back to the prompt's next edit, and
    // leaves it empty until then.
    // Ticking it moves Permissions off `plan`, the dialog's default: an
    // orchestrator's whole job is calling its tools, and in plan mode each spawn
    // would stop for approval. Only off `plan`, and only on the way in — any
    // other mode was a choice, and so is putting it back.
    dom.newOrch.addEventListener('change', () => {
        if (dom.newOrch.checked && dom.newPerm.value === 'plan') dom.newPerm.value = 'auto';
        paintNewOrch();
    });
    dom.newPerm.addEventListener('change', paintNewOrch);
    dom.newWt.addEventListener('change', () => {
        if (dom.newWt.checked) fillWtName();
        paintNewWorktree();
        if (dom.newWt.checked) dom.newWtName.focus();
    });
    dom.newWtName.addEventListener('input', () => {
        wt.named = dom.newWtName.value.trim() !== '';
        paintNewWorktree();
    });
    dom.newWtBase.addEventListener('input', paintNewWorktree);
    wireWays(paintNewWorktree, fillWtName);
    dom.newPrompt.addEventListener('input', () => {
        if (wt.named) return;
        fillWtName();
        paintNewWorktree();
    });
    dom.newMkdir.addEventListener('click', startMkdir);
    dom.newMkdirGo.addEventListener('click', submitMkdir);
    dom.newMkdirName.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); submitMkdir(); return; }
        // The central ladder swallows Escape over a modal, so nothing further down
        // it is at risk — but this handler is what gives the key an answer at all,
        // and stopPropagation keeps that answer "never mind the folder" rather than
        // whatever the ladder grows next.
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelMkdir(); dom.newMkdir.focus(); }
    });

    // Typing a path does not walk the tree on every keystroke — that is a request per
    // character, and it fights the typist. Enter is the commit, and until it comes the
    // pane says plainly that it is showing somewhere else.
    dom.newCwd.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        setPickerTab('browse');
        browseTo(newCwd());
    });
    dom.newCwd.addEventListener('input', () => {
        // The head and the tint follow what is typed, not only what is picked — a
        // path pasted into the box is the same decision as a row pressed in the list.
        paintNewProject();
        if (state.browse.tab === 'browse') dom.newBrowseNote.textContent = browseNote(state.browse);
        // The commands on screen belong to the directory that was in this box when
        // `/` was pressed. Leaving them there while the directory changes underneath
        // is offering a list that will not run.
        if (menuOpen(newC.slash)) updateSlashMenu(newC);
    });
}
