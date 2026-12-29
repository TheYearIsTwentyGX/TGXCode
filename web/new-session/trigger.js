// The trigger picker in the Start-a-session dialog, which builds a schedule's
// cron expression (or one time) out of controls, the pull-request gate fields
// beside it, and the Start, Save-draft and Schedule buttons that read the dialog.
// Moved out of app.js as it was.
//
// Imports app.js and its siblings, which import it back. That is safe only
// because nothing here reads an imported binding while the module evaluates —
// every use is inside a function called later. Keep it that way: a top-level
// `const X = someImport(...)` runs before app.js's body and throws in the
// temporal dead zone, and only loading the page shows it. state.js, dom.js,
// api.js, boot.js and format.js import nothing, and icons.js only dom.js, so
// reading those at load is fine; nothing else here is.

import { newDialogAccount } from '../accounts.js';
import { get, patch, post } from '../api.js';
import { dom, el, toast } from '../dom.js';
import { pad } from '../format.js';
import { state } from '../state.js';
import { draftsVisible, showDrafts } from '../drafts.js';
import { showSched } from '../schedules.js';
import { commitAttachments } from '../composer/attachments.js';
import { openSessionSoon } from '../transcript/conversation.js';
import { firstLine } from '../transcript/suggestions.js';
import { sendToOrchestrator } from '../orch-picker.js';
import {
    closeNew, newC, newDialogCodeMode, newDialogName, newDialogOrchestrator, newDialogRuntime, newDialogRuntimeAlways,
    newDialogValues, newDialogWorktree, newDialogSetup, openNew,
} from './dialog.js';
import { newDialogAttempts } from './ways.js';
import { openAttempts } from '../attempts.js';
import { loadSessions } from '../app.js';

// ── the trigger picker ──────────────────────────────────────────────────────
//
// One direction only: **the picker composes cron and never parses it.** Reading
// an expression back — which the dialog has to do to open an existing schedule
// on the right row — is the bridge's `cronForm`, arriving on the row as
// `cronForm` and from `/api/schedules/describe` as `form`. That keeps the rule
// docs/api.md states: the process that decides when a schedule runs is the only
// one that gets an opinion about what an expression means.
//
// Composing is safe to do here because it cannot disagree with anything. There
// is no expression to misread — five fields get built out of controls whose
// values are already numbers — and the sentence under the picker is still the
// bridge's answer about the result.

const WHEN_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** The selected row, or null before the dialog has ever been opened. */
function whenKind() {
    const on = dom.newCronRow.querySelector('input[name="new-when"]:checked');
    return on ? on.value : null;
}

/** The seven day checkboxes, in the order `whenBuild` made them. */
function whenDayBoxes() {
    return [...dom.newWhenDays.querySelectorAll('input')];
}

/**
 * `"14:30"` → `{hour: 14, minute: 30}`, and null for a box nobody filled in.
 *
 * A time input hands back `""` when it is empty or half-typed, which is a real
 * state the caller says out loud rather than defaulting to midnight — a schedule
 * silently set to 00:00 is the kind of thing you find out about at midnight.
 */
function whenClock(input) {
    const m = /^(\d{1,2}):(\d{2})$/.exec((input.value || '').trim());
    if (!m) return null;
    const hour = Number(m[1]);
    const minute = Number(m[2]);
    if (hour > 23 || minute > 59) return null;
    return { hour, minute };
}

/**
 * The picker as `{cron, once}`, or null after saying what is missing.
 *
 * Returns null and toasts rather than throwing — the same bargain
 * `newDialogValues` strikes, and for the same reason: every caller's next line
 * is "then stop".
 *
 * `quiet` is for the live preview, which composes on every keystroke and must
 * not shout about a row somebody is halfway through filling in. One composer
 * with a mute rather than two: the preview and the save have to agree about what
 * the controls mean, and that is exactly the kind of thing that drifts.
 */
function whenValues({ quiet = false } = {}) {
    const say = quiet ? () => {} : toast;
    const kind = whenKind();

    if (kind === 'custom') {
        const cron = dom.newCron.value.trim();
        if (!cron) {
            say('Say when it should run — five cron fields, like 0 2 * * 2-6.', 'warn');
            return null;
        }
        return { cron, once: false };
    }

    if (kind === 'every') {
        const n = Number(dom.newWhenCount.value);
        const hours = dom.newWhenUnit.value === 'hours';
        const max = hours ? 23 : 59;
        if (!Number.isInteger(n) || n < 1 || n > max) {
            say(`How often? A whole number of ${hours ? 'hours' : 'minutes'}, 1 to ${max}.`,
                'warn');
            return null;
        }
        return { cron: hours ? `0 */${n} * * *` : `*/${n} * * * *`, once: false };
    }

    if (kind === 'daily') {
        const t = whenClock(dom.newWhenDailyTime);
        if (!t) { say('Pick a time for it to run.', 'warn'); return null; }
        return { cron: `${t.minute} ${t.hour} * * *`, once: false };
    }

    if (kind === 'weekly') {
        const t = whenClock(dom.newWhenWeeklyTime);
        if (!t) { say('Pick a time for it to run.', 'warn'); return null; }
        const days = whenDayBoxes().filter(b => b.checked).map(b => Number(b.value));
        if (!days.length) {
            say('Tick at least one day, or make it a daily schedule.', 'warn');
            return null;
        }
        return { cron: `${t.minute} ${t.hour} * * ${days.join(',')}`, once: false };
    }

    if (kind === 'monthly') {
        const t = whenClock(dom.newWhenMonthlyTime);
        if (!t) { say('Pick a time for it to run.', 'warn'); return null; }
        return { cron: `${t.minute} ${t.hour} ${Number(dom.newWhenDom.value)} * *`, once: false };
    }

    if (kind === 'once') {
        const date = (dom.newWhenDate.value || '').trim();
        if (!date) { say('Pick the date it should run on.', 'warn'); return null; }
        const t = whenClock(dom.newWhenOnceTime);
        if (!t) { say('Pick a time for it to run.', 'warn'); return null; }
        const [y, mo, d] = date.split('-').map(Number);

        // **The one check the bridge cannot make.** `once` rides on a dated
        // expression, and a dated expression in the past still matches — next
        // year. So `scheduleFields` sees a perfectly good cron and the card would
        // sit there saying the next run is eleven months away. Refused here,
        // where the date somebody actually picked is still in front of us.
        if (new Date(y, mo - 1, d, t.hour, t.minute, 0, 0).getTime() <= Date.now()) {
            say('That moment has already passed — pick a date and time still to come.',
                'warn');
            return null;
        }
        return { cron: `${t.minute} ${t.hour} ${d} ${mo} *`, once: true };
    }

    say('Say when it should run.', 'warn');
    return null;
}

/**
 * Fill the picker in from a schedule, or from nothing.
 *
 * `form` is the bridge's `cronForm`; `cron` is the raw expression, needed for the
 * Custom row and as the fallback for a shape no row can draw.
 *
 * **Every control is written on every open, in both directions** — the rule
 * `openNew`'s docstring states, and it matters more here than anywhere else in
 * this dialog. A picker that left last time's ticked days behind would attach
 * them to the next schedule you opened, and Weekly is exactly the row where you
 * would not notice.
 */
export function setWhen(form, cron, once, { newRow = 'weekly' } = {}) {
    const f = form || {};
    // `null` is "a schedule that does not exist yet", which is *not* the same as
    // `{kind: 'custom'}` — an existing schedule whose expression no row can draw.
    // The first opens on a suggestion, the second on its own raw expression, and
    // conflating them opened every new schedule on an empty cron box.
    const kind = form ? form.kind : 'new';

    // A dated expression is the One time row only when the row said so. Without
    // the flag it is an annual schedule, which no row draws — so it is Custom.
    //
    // `newRow` is which suggestion a *new* schedule opens on, and it is an
    // argument rather than a caller-supplied `cronForm` on purpose: a synthetic
    // `{kind: 'date'}` would reach the date maths below with no month and no day
    // and put `NaN-NaN-NaN` in the box.
    const row = kind === 'new' ? newRow
        : kind === 'date' ? (once ? 'once' : 'custom')
            : (kind === 'minutes' || kind === 'hours' ? 'every' : kind);

    const clock = f.hour === undefined ? '02:00' : `${pad(f.hour)}:${pad(f.minute)}`;

    dom.newCron.value = row === 'custom' ? (cron || '') : '';
    dom.newWhenCount.value = String(kind === 'minutes' || kind === 'hours' ? f.every : 15);
    dom.newWhenUnit.value = kind === 'hours' ? 'hours' : 'minutes';
    dom.newWhenDailyTime.value = clock;
    dom.newWhenWeeklyTime.value = clock;
    dom.newWhenMonthlyTime.value = clock;
    // The One time row's two controls are written together in the block below,
    // which has to decide a date and a time as one moment. This only leaves the
    // row something sane for the case where it is not the one selected.
    dom.newWhenOnceTime.value = '09:00';
    dom.newWhenDom.value = String(kind === 'monthly' ? f.day : 1);

    // Tue–Sat is the default week, which is what the cron box used to open on:
    // "review whatever landed overnight", on the days there was an overnight.
    const days = new Set(kind === 'weekly' ? f.days : [2, 3, 4, 5, 6]);
    for (const box of whenDayBoxes()) box.checked = days.has(Number(box.value));

    if (row === 'once' && kind === 'new') {
        // A suggestion, the way Weekly opens on Tue–Sat at 02:00, because the one
        // row that needs a *date* is the one row that says nothing at all until
        // it has one — a blank box means the preview underneath reads "fill in
        // the row you picked" and the first press of Save is a refusal.
        //
        // The next 09:00 still to come: this morning if it has not gone, else
        // tomorrow. Which also clears whenValues' one local check — a moment
        // already past is refused there, and offering one would be offering a
        // form that cannot be saved as it stands.
        const soon = new Date();
        soon.setHours(9, 0, 0, 0);
        if (soon.getTime() <= Date.now()) soon.setDate(soon.getDate() + 1);
        dom.newWhenOnceTime.value = `${pad(soon.getHours())}:${pad(soon.getMinutes())}`;
        dom.newWhenDate.value =
            `${soon.getFullYear()}-${pad(soon.getMonth() + 1)}-${pad(soon.getDate())}`;
    } else if (row === 'once') {
        // A dated expression carries no year, so an existing one-time schedule
        // can only be shown on the next date it matches — which is the date it
        // will actually run, and so the honest thing to put in the box.
        dom.newWhenOnceTime.value = clock;
        const now = new Date();
        const soon = new Date(now.getFullYear(), f.month - 1, f.day, f.hour, f.minute, 0, 0);
        if (soon.getTime() <= Date.now()) soon.setFullYear(now.getFullYear() + 1);
        dom.newWhenDate.value =
            `${soon.getFullYear()}-${pad(soon.getMonth() + 1)}-${pad(soon.getDate())}`;
    } else {
        dom.newWhenDate.value = '';
    }

    const pick = document.getElementById(`new-when-${row}`);
    if (pick) pick.checked = true;
}

/** `1` → `"1st"`. The bridge says this too; here it is only ever a label. */
function ordinalDay(n) {
    const s = ['th', 'st', 'nd', 'rd'];
    const v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

/**
 * Build the two lists too long to write out, and wire the picker. Called once.
 *
 * The day pills and the 1–31 select are generated because thirty-eight
 * hand-written controls in index.html is thirty-eight chances for a typo in a
 * value nobody would ever look at again.
 */
export function whenBuild() {
    dom.newWhenDays.replaceChildren(...WHEN_DAYS.map((name, i) =>
        el('label', { class: 'when-day' },
            el('input', { type: 'checkbox', value: String(i), 'aria-label': name }),
            el('span', {}, name))));

    dom.newWhenDom.replaceChildren(...Array.from({ length: 31 }, (_, i) =>
        el('option', { value: String(i + 1) }, ordinalDay(i + 1))));

    // Touching a row's arguments selects that row. Without this you could set a
    // time on Weekly, press Save, and have Daily's time be what got stored — every
    // control filled in and only the radio saying which one counted.
    // `renderQuestionDock`'s "Other" box does the same, for the same reason.
    for (const opt of dom.newCronRow.querySelectorAll('.when-opt')) {
        const radio = opt.querySelector('input[type="radio"]');
        for (const arg of opt.querySelectorAll('.when-args input, .when-args select')) {
            arg.addEventListener('input', () => { radio.checked = true; describeCronSoon(); });
        }
        radio.addEventListener('change', () => describeCronSoon());
    }
    // The day ticks live outside `.when-args`, so they are wired separately —
    // and a day is only ever meaningful on Weekly, which is the row they are in.
    for (const box of whenDayBoxes()) {
        box.addEventListener('change', () => {
            document.getElementById('new-when-weekly').checked = true;
            describeCronSoon();
        });
    }
}

/**
 * What the dialog's footer may do while files are held.
 *
 * Save as draft is disabled rather than quietly dropping them. Both buttons are on
 * screen at once in start mode, a draft cannot carry a file, and a Save that
 * discarded a screenshot without saying so is the one outcome here worth refusing
 * outright. Start is unaffected: it is the button that can honour them.
 */
export function paintNewAttach() {
    const held = newC.attach.length;
    // Both of the buttons that would keep this call rather than run it, because
    // neither store carries attachments — see docs/api.md. Saying so on the
    // button is the whole point: the files are bytes in this page and would
    // simply not be there afterwards, with nothing to say they had gone.
    dom.newSave.disabled = held > 0;
    dom.newSched.disabled = held > 0;
    dom.newSave.title = held
        ? 'A draft cannot carry attachments. Start the session, or remove the files.'
        : '';
    dom.newSched.title = held
        ? 'A schedule cannot carry attachments. Start the session, or remove the files.'
        : '';
    paintNewSend();
}

/**
 * Send to orchestrator's two refusals, said on the button rather than after the
 * press. A task carries no files (it is a draft's fields, and a draft carries
 * none), and a worker cannot be an orchestrator — the bridge refuses both, so
 * offering the press would be offering a toast.
 */
export function paintNewSend() {
    const held = newC.attach.length > 0;
    const orch = newDialogOrchestrator();
    dom.newOrchSend.disabled = held || orch;
    dom.newOrchSend.title = held
        ? 'A task cannot carry attachments. Start the session, or remove the files.'
        : orch
            ? 'A worker cannot be an orchestrator. Untick "Start as an orchestrator" to hand this over.'
            : 'Hand this to an orchestrator as a task — it decides how to start it';
}

/**
 * Show only the fields the chosen gate needs.
 *
 * A branch gate wants a ref and a PR gate does not — it watches whatever the
 * checkout's origin has open — so a single always-visible ref box would be a
 * field that silently means nothing half the time.
 */
export function paintGateFields() {
    const kind = dom.newGateKind.value;
    // An event trigger takes no gate: the event is the "something new".
    if (dom.newTrigKind.value !== 'cron') {
        dom.newGateRefRow.hidden = true;
        dom.newPrRow.hidden = true;
        return;
    }
    dom.newGateRefRow.hidden = kind !== 'git-commits';
    dom.newPrRow.hidden = kind !== 'open-prs';
    // A Codex schedule reviews with Codex's own reviewer (`review/start`), so the
    // prompt is not the whole of what is sent: say what it becomes.
    const codex = dom.newRuntime && dom.newRuntime.value === 'codex';
    dom.newGateNote.textContent = kind === 'open-prs'
        ? 'One review session per open pull request that has not been reviewed at '
            + 'its current commit.' + (codex ? ' Codex reviews each one with its own reviewer, '
            + 'and your prompt is added to its instructions; the verdict comes from its priorities.' : '')
        : (kind === 'git-commits'
            ? 'One session per run, and only when the ref below has moved.'
            : 'A gated run that finds nothing new starts no session at all.');
}

/**
 * Show the fields the chosen trigger needs, and hide the clock for an event.
 *
 * Only in schedule mode; `openNew` hides all of these otherwise. `id` is the
 * schedule being edited, so the API note can name its real URL.
 */
export function paintTriggerFields(id = state.sched.editing) {
    const sched = !dom.newTrigRow.hidden;
    const kind = dom.newTrigKind.value;
    dom.newTrigPrRow.hidden = !sched || kind !== 'pr';
    dom.newTrigApiRow.hidden = !sched || kind !== 'api';
    dom.newCronRow.hidden = !sched || kind !== 'cron';
    dom.newGateRow.hidden = !sched || kind !== 'cron';
    if (kind === 'api') {
        const where = id ? `/api/schedules/${id}/fire` : '/api/schedules/<id>/fire';
        dom.newTrigApiNote.textContent = '';
        dom.newTrigApiNote.append(
            'Each call starts a run: ',
            el('code', {}, `curl -X POST ${location.origin}${where} -H "Authorization: Bearer $TOKEN" `
                + `-H 'X-TGXCode-Client: 1' -H 'Content-Type: application/json' -d '{"text": "…"}'`),
            '. The text reaches the agent quoted, as data. Add "eventId" to make a retry safe.'
                + (id ? '' : ' The id is on the card once saved.'));
    }
    paintGateFields();
}

/** Fill the trigger fields from a schedule's `trigger`, or reset them. */
export function setTrigger(trigger) {
    const t = trigger || { kind: 'cron' };
    dom.newTrigKind.value = t.kind || 'cron';
    const pr = t.kind === 'pr' ? t : {};
    const events = new Set(pr.events || ['opened']);
    for (const box of dom.newTrigPrRow.querySelectorAll('.trig-ev')) box.checked = events.has(box.value);
    dom.newTrigRepo.value = pr.repo || '';
    dom.newTrigAuthors.value = (pr.authors || []).join(', ');
    dom.newTrigBase.value = pr.base || '';
    dom.newTrigHead.value = pr.head || '';
    dom.newTrigLabels.value = (pr.labels || []).join(', ');
    dom.newTrigDraft.value = pr.draft == null ? '' : String(pr.draft);
    dom.newTrigTitle.value = pr.titleContains || '';
    dom.newTrigBody.value = pr.bodyContains || '';
}

/** The trigger as the dialog says it, or null after a warning. */
function triggerValues() {
    const kind = dom.newTrigKind.value;
    if (kind !== 'pr') return { kind };
    const events = [...dom.newTrigPrRow.querySelectorAll('.trig-ev')].filter(b => b.checked).map(b => b.value);
    if (!events.length) {
        toast('Tick at least one pull request event.', 'warn');
        return null;
    }
    const v = (input) => input.value.trim() || null;
    return {
        kind: 'pr', events,
        repo: v(dom.newTrigRepo),
        authors: dom.newTrigAuthors.value,
        base: v(dom.newTrigBase),
        head: v(dom.newTrigHead),
        labels: dom.newTrigLabels.value,
        draft: dom.newTrigDraft.value === '' ? null : dom.newTrigDraft.value === 'true',
        titleContains: v(dom.newTrigTitle),
        bodyContains: v(dom.newTrigBody),
    };
}

/**
 * The two extra fields, on top of what every caller of this dialog needs.
 *
 * Separate from `newDialogValues` rather than folded into it, because the shared
 * function is shared with Start and Save-as-draft: a `cron` key riding along on a
 * `POST /api/sessions` body would be silently ignored today and would be a
 * puzzle the first time somebody added a field by that name.
 *
 * The expression is composed from the picker and never parsed here. The bridge's
 * parser is the one that will actually decide when this runs, so a second parser
 * in the page could only ever be a way for the two to disagree. What the page
 * does is ask for the English, which is `describeCronSoon` below.
 */
function schedDialogValues() {
    const body = newDialogValues();
    if (!body) return null;
    body.title = newDialogName();
    // Which CLI each run starts on; always sent, so an edit can switch it back.
    body.runtime = newDialogRuntimeAlways();
    body.account = newDialogAccount();
    // Always sent, so emptying the box clears it on an edit.
    const raw = dom.newBudget.value.replace(/[$,\s]/g, '');
    if (raw) {
        const n = Number(raw);
        if (!(n > 0)) {
            toast('The budget is a number above 0, or empty for no limit.', 'warn');
            return null;
        }
        body.budget = body.runtime === 'codex' ? { tokens: Math.round(n) } : { usd: n };
    } else {
        body.budget = null;
    }

    // An event trigger has no clock and no gate; the bridge stores its own
    // sentinel cron (bridge/schedule-triggers.js), so neither is sent.
    const trigger = triggerValues();
    if (!trigger) return null;
    body.trigger = trigger;
    if (trigger.kind !== 'cron') return body;

    const when = whenValues();
    if (!when) return null;
    body.cron = when.cron;
    body.once = when.once;

    const kind = dom.newGateKind.value;
    if (kind === 'open-prs') {
        body.gate = {
            kind: 'open-prs',
            includeDrafts: dom.newPrDrafts.checked,
            post: dom.newPrPost.checked,
        };
    } else if (kind === 'git-commits') {
        const ref = dom.newGateRef.value.trim();
        if (!ref) {
            toast('Name the ref to watch, or choose "every time".', 'warn');
            return null;
        }
        body.gate = { kind: 'git-commits', ref, fetch: true };
    } else {
        // No gate is a real choice rather than an unfinished one.
        body.gate = null;
    }
    return body;
}

/**
 * Show what the expression means, as typed.
 *
 * Asked of the bridge rather than worked out here, for the reason above: the
 * process that will run the schedule is the one that should say when it runs. A
 * `POST` that only wants an opinion would be the wrong verb, so this leans on the
 * validator already in the create route — the dry-run flag exists so this can ask
 * without saving.
 *
 * Debounced because it fires per keystroke, and silent on failure: a half-typed
 * expression is not an error to report, it is an expression that is not finished.
 */
let cronNoteTimer = null;
export function describeCronSoon() {
    clearTimeout(cronNoteTimer);
    cronNoteTimer = setTimeout(async () => {
        // Composed exactly the way a save composes it, so the sentence is about
        // the expression that would actually be stored rather than about the
        // controls' best guess at one.
        const when = whenValues({ quiet: true });
        if (!when) {
            dom.newCronNote.textContent = whenKind() === 'custom'
                ? 'Five fields, local time: minute hour day-of-month month day-of-week.'
                : 'Fill in the row you picked and this will say when it runs.';
            dom.newCronNote.classList.remove('bad');
            return;
        }
        try {
            const q = `cron=${encodeURIComponent(when.cron)}${when.once ? '&once=1' : ''}`;
            const r = await get(`/api/schedules/describe?${q}`);
            dom.newCronNote.textContent = r.next
                ? `${r.text} — next ${new Date(r.next).toLocaleString()}`
                : r.text;
            dom.newCronNote.classList.remove('bad');
        } catch (err) {
            dom.newCronNote.textContent = err.message;
            dom.newCronNote.classList.add('bad');
        }
    }, 250);
}

/**
 * Save the schedule.
 *
 * `drSave` for the other store, and a PATCH when the dialog was opened on an
 * existing row so editing one twice does not leave two.
 */
/** The budget row's unit and note follow the runtime: dollars for Claude, tokens for Codex. */
export function paintBudget() {
    const codex = newDialogRuntimeAlways() === 'codex';
    dom.newBudgetUnit.textContent = codex ? 'tokens' : '$';
    dom.newBudgetNote.textContent = codex
        ? 'Tokens, as Codex counts them. Past this the run is stopped and you are notified. Empty for no limit.'
        : 'API-equivalent dollars: the tokens the run uses at API list prices. On a Claude plan this is an '
            + 'estimate, not a charge. Past it the run is stopped and you are notified. Empty for no limit.';
}

export async function schedSave() {
    const body = schedDialogValues();
    if (!body) return;

    const editing = state.sched.editing;
    // The bridge is what consumes the draft, in one call, after the row is
    // written — see POST /api/schedules. Doing it here as a second call would
    // mean this window deciding what happens when the delete fails and the
    // Android client deciding it again, which is the argument
    // POST /api/drafts/:id/start already settled. Only on a create: converting a
    // draft happens once, so an edit never carries it.
    if (!editing && state.sched.fromDraft) body.fromDraft = state.sched.fromDraft;

    const label = dom.newSchedSave.textContent;
    dom.newSchedSave.disabled = true;
    dom.newSchedSave.textContent = 'Saving';
    try {
        if (editing) await patch(`/api/schedules/${editing}`, body);
        else await post('/api/schedules', body);
        closeNew();
        toast(editing ? 'Schedule saved.' : 'Scheduled.', 'ok');
        // Straight to the panel after making a new one, so the thing you just
        // set up is in front of you with its next run on it — the one fact you
        // want to check and cannot see from the dialog.
        if (!editing) showSched(true);
    } catch (err) {
        toast(`Could not save the schedule: ${err.message}`, 'error');
        dom.newSchedSave.textContent = label;
    } finally {
        dom.newSchedSave.disabled = false;
    }
}

/**
 * Hand what is in the dialog to the clock instead.
 *
 * Not a fourth form. A schedule is the same create call a draft is, plus a
 * trigger — so this reopens *this* dialog in schedule mode with the fields
 * carried across, and the two extra rows appear underneath. `openNew` is asked
 * for it rather than the dialog being half-rewritten in place, so there is one
 * path in and no second state for it to drift into.
 *
 * It reads the boxes rather than the stored draft, so edits you have not saved
 * come across too — which is the behaviour you want from a button sitting beside
 * Save changes.
 *
 * **Three presets, and they are presets rather than inheritance.** One time,
 * because a draft is a thing you meant to do once and the clock is only standing
 * in for the Start you would have pressed. `dontAsk`, because a session that
 * stops at the first question at 2 AM has wasted the night — this overrides
 * whatever the draft had, deliberately, since the draft's mode was chosen for a
 * run you would be watching. And 09:00 tomorrow, so the row is answerable rather
 * than blank. All three are still controls; none of them is a decision taken
 * away from you.
 */
export function drToSchedule() {
    // The same validation Start and Save-as-draft get, and for the same reason:
    // a schedule you cannot run is worse than a refused save, because nobody is
    // there to read the failure.
    const body = newDialogValues();
    if (!body) return;
    // A schedule cannot start an orchestrator (the store has no such field),
    // and the dialog it opens hides the box — so say what was left behind.
    if (newDialogOrchestrator()) {
        toast('A schedule cannot start an orchestrator, so that box is not carried over.', 'warn');
    }

    openNew({
        schedule: true,
        seed: {
            cwd: body.cwd,
            prompt: body.prompt,
            title: newDialogName(),
            model: body.model,
            effort: body.effort,
            test: body.test,
            runtime: newDialogRuntimeAlways(),
            account: newDialogAccount(),
            permissionMode: 'dontAsk',
            // Null from a plain Start-a-session dialog, where there is nothing to
            // consume. The save is what acts on it; see schedSave.
            fromDraft: state.drafts.editing,
        },
    });
}

/**
 * Hand what is in the dialog to an orchestrator, as a task.
 *
 * What the boxes hold rather than the stored draft, as drToSchedule reads them,
 * so edits you have not saved go too — and when the dialog was opened on a
 * draft, its id goes with them and the bridge consumes it, in the one call that
 * files the task (`POST /api/sessions/:id/orchestrator/tasks`). The worktree
 * row, which only Start offers, rides along as a hint the orchestrator's spawn
 * honours; the name box is the task's title, as it would be a draft's.
 *
 * The dialog stays open until the bridge has said yes, so a closed picker or a
 * refusal costs nothing you wrote.
 */
export async function drToOrchestrator() {
    if (newC.attach.length || newDialogOrchestrator()) return; // the button says why
    const fields = newDialogValues();
    if (!fields) return;
    const worktree = newDialogWorktree();
    if (worktree === false) return;
    if (worktree) fields.worktree = worktree;
    fields.title = newDialogName();
    const draftId = state.drafts.editing;
    const r = await sendToOrchestrator({
        draftId, fields, subject: fields.title || firstLine(fields.prompt),
    });
    if (!r) return;
    closeNew();
}

/**
 * Keep it instead of running it.
 *
 * The same body Start would have sent, to the drafts route rather than the
 * sessions one — which is the whole idea, and why this is a button on that dialog
 * rather than a form of its own. A PATCH when the dialog was opened on an
 * existing draft, so editing one twice does not leave two.
 *
 * The label is not restored on success: `closeNew` has already hidden the dialog,
 * and the next `openNew` sets both the title and this button for whichever of the
 * two things it is about to be.
 */
export async function drSave() {
    const body = newDialogValues();
    if (!body) return;
    const orch = newDialogOrchestrator();
    body.title = newDialogName();
    // The Agent picker, kept: before drafts stored it, a draft saved with Codex
    // picked started as Claude. Always sent, so an edit can switch it back.
    body.runtime = newDialogRuntimeAlways();
    body.account = newDialogAccount();

    const editing = state.drafts.editing;
    const label = dom.newSave.textContent;
    dom.newSave.disabled = true;
    dom.newSave.textContent = 'Saving';
    try {
        if (editing) await patch(`/api/drafts/${editing}`, body);
        else await post('/api/drafts', body);
        closeNew();
        toast(editing ? 'Draft saved.' : 'Saved as a draft.', 'ok');
        // A draft does not keep the box (the store has no such field), so say
        // so rather than have it start as an ordinary session later. `orch` was
        // read before the save, while the dialog was still open.
        if (orch) {
            toast('A draft does not remember "Start as an orchestrator" — tick it again '
                + 'when you start it.', 'warn');
        }
    } catch (err) {
        toast(`Could not save the draft: ${err.message}`, 'error');
        dom.newSave.textContent = label;
    } finally {
        dom.newSave.disabled = false;
    }
}

/**
 * Run it.
 *
 * **If the dialog was opened on a draft, this consumes it** — the same press the
 * card's Start button is, so it has to leave the board the same way. The id goes
 * to the bridge as `fromDraft` and the delete happens there, after the session
 * spawns: the reasoning `drStart` and `schedSave` both give, which is that as two
 * calls from here, every client has to decide separately what a failed delete
 * means once a process is already running.
 *
 * What the dialog holds is what starts, and it is *not* written back to the draft
 * first. Editing the prompt and pressing Start runs the edit and drops the draft
 * unedited — Start is a decision not to keep it. Save changes is next to it for
 * the other answer.
 */
export async function startNew() {
    const body = newDialogValues();
    if (!body) return;
    // Read before the post, because `closeNew` clears it and the panel close
    // below happens after. Null on every other way in: `openNew` writes this on
    // each open and `closeNew` clears it, so Ctrl+N and a Recent-directory open
    // carry nothing stale from the last draft you looked at. A snippet's
    // auto-submit *inside* an open draft does consume it, which is right — that
    // path presses this button.
    //
    // Set here rather than in `newDialogValues`, whose body is also `drSave`'s
    // and `schedSave`'s: a draft PATCHed with a key naming itself would be noise
    // on a route that ignores it.
    const fromDraft = state.drafts.editing;
    if (fromDraft) body.fromDraft = fromDraft;
    // Start alone, for the reason newDialogWorktree gives. `false` is a name the
    // bridge would refuse, and the row has already said why.
    const worktree = newDialogWorktree();
    if (worktree === false) return;
    if (worktree) body.worktree = worktree;
    // Run the project's worktree setup, or skip it. Absent when it declares none.
    const setup = worktree ? newDialogSetup() : undefined;
    if (setup !== undefined) body.setup = setup;
    // Start alone again: marked before its process starts, so it has its tools
    // from the first turn. See the row in index.html.
    if (newDialogOrchestrator()) body.orchestrator = true;
    // Code Mode, also before the process starts: `claude` pins it to the session
    // at creation, and the bridge passes it on every resume after.
    if (newDialogCodeMode()) body.codeMode = true;
    // The Name box names the session — only when filled, so an empty one leaves
    // the session to name itself. See newDialogName.
    const title = newDialogName();
    if (title) body.title = title;
    // Which CLI it runs on. The id that comes back is the one the runtime
    // minted — Codex names its own threads — so opening it below needs nothing
    // different.
    const runtime = newDialogRuntime();
    if (runtime) body.runtime = runtime;
    const account = newDialogAccount();
    if (account) body.account = account;
    // Run N ways: one attempt per row, each with its own runtime and model, so
    // the single Agent / Model / Effort choices are not sent beside them. The
    // worktree name is the stem each attempt's `<name>-<i>` is made from.
    const tries = newDialogAttempts();
    if (tries) {
        body.attempts = tries;
        delete body.runtime;
        delete body.account;
        delete body.model;
        delete body.effort;
        delete body.orchestrator;
    }

    dom.newGo.disabled = true;
    dom.newGo.textContent = 'Starting';
    try {
        // Now, and not when they were pasted: this is the first moment the working
        // directory has stopped being editable, and it is what decides where they go.
        // A failure here stops the whole thing — see commitAttachments.
        if (newC.attach.length) {
            const files = await commitAttachments(newC);
            if (!files) return;
            body.attachments = files;
        }
        const r = await post('/api/sessions', body);
        closeNew();
        if (r.groupId) {
            if (fromDraft && draftsVisible()) showDrafts(false);
            const failed = r.failed || [];
            toast(`Started ${r.sessions.length} attempt${r.sessions.length === 1 ? '' : 's'}`
                + (failed.length ? `; ${failed.map(f => `#${f.index} ${f.label} failed: ${f.error}`).join('; ')}` : '.'),
            failed.length ? 'warn' : 'ok');
            loadSessions();
            openAttempts(r.groupId);
            return;
        }
        // Only when a draft was consumed, and the same move `drStart` makes: the
        // board has one fewer card and we are about to open a session behind it,
        // so leaving it up would put a list over the thing it just started. A
        // plain Ctrl+N from an open board is not that, and leaves it alone.
        if (fromDraft && draftsVisible()) showDrafts(false);
        const settingUp = r.worktree && r.worktree.prep && r.worktree.prep.setup
            && r.worktree.prep.setup.state === 'running';
        toast(!r.worktree ? 'Session started.'
            : settingUp ? `Session started in ${r.worktree.branch}. Its first message waits for setup to finish.`
                : `Session started in ${r.worktree.branch}.`, 'ok');
        // The transcript only exists once `claude` writes its first line.
        openSessionSoon(r.sessionId);
    } catch (err) {
        // Said in words rather than as the bare code the route answers with, and
        // the dialog stays open on it: the fix is a different name, one box away.
        if (err.status === 409 && err.data && err.data.error === 'worktree-exists') {
            toast(`A worktree called "${err.data.branch ? err.data.branch.replace(/^worktree-/, '') : worktree.name}" already exists`
                + `${err.data.path ? ` at ${err.data.path}` : ''} — pick another name.`, 'warn');
            dom.newWtName.focus();
            dom.newWtName.select();
        } else {
            toast(`Could not start the session: ${err.message}`, 'error');
        }
    } finally {
        dom.newGo.disabled = false;
        dom.newGo.textContent = 'Start';
    }
}
