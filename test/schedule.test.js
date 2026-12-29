'use strict';

// The schedule store and its cron, on their own — no bridge.
//
// A unit test for the reason test/drafts.test.js gives, and with a stronger case
// than drafts had: the cron half of bridge/schedule.js is where the real edge
// cases in this feature live. A schedule that fires twice, or that skips the
// night of a clock change, or that spins forever on `0 0 30 2 *`, is a bug
// nobody would notice from the UI until it had already gone wrong at 2 AM. Those
// are pure functions of a timestamp, so they are cheap to pin down here and
// nearly impossible to pin down anywhere else.
//
// **XDG_DATA_HOME is set before the require, and that order is load-bearing.**
// bridge/config.js reads the variable once, at require time, to build STATE_DIR —
// so setting it afterwards would point the module at the real
// ~/.local/share/tgxcode and this test would eat the user's schedules.
// test/drafts.test.js and test/ports.test.js do the same thing for the same
// reason.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-schedule-'));
process.env.XDG_DATA_HOME = home;

const {
    Schedules, STATE_FILE, RUNS_FILE, MAX_SCHEDULES, CATCHUP_MS,
    parseCron, matches, nextSlot, isSpent, dueSlot, describeCron, cronForm, cronForDate,
    fillPrompt,
    unattended, UNATTENDED_NOTE,
    verdictOf, reviewKey, unreviewedPulls, pruneReviews, capReviews, MAX_REVIEWED,
    scheduleTitle, promptPrefix,
} = require('../bridge/schedule');

// Where the module will actually write, now that the env var is in place.
// Asserted rather than assumed: if this ever pointed at the real directory the
// rest of the file would be destructive.
assert.ok(STATE_FILE.startsWith(home),
    `refusing to run: STATE_FILE is ${STATE_FILE}, outside the throwaway ${home}`);

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

/** A fresh store over a wiped file, so groups cannot leak into each other. */
function fresh() {
    try { fs.unlinkSync(STATE_FILE); } catch { /* first run */ }
    // The run store is a second file and would otherwise survive the wipe,
    // attributing one group's sessions to another group's schedule ids.
    try { fs.unlinkSync(RUNS_FILE); } catch { /* first run */ }
    return new Schedules();
}

/** A local wall-clock time as epoch ms. Months are 1-based here, unlike Date. */
const at = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime();
const show = (ms) => (ms == null ? 'null' : new Date(ms).toString().slice(0, 21));

// --- parsing -------------------------------------------------------------

{
    const spec = parseCron('0 2 * * 2-6');
    assert.ok(!spec.error, spec.error);
    assert.deepStrictEqual([...spec.minute.values], [0]);
    assert.deepStrictEqual([...spec.hour.values], [2]);
    assert.deepStrictEqual([...spec.dow.values].sort((a, b) => a - b), [2, 3, 4, 5, 6]);
    assert.strictEqual(spec.dom.star, true);
    assert.strictEqual(spec.dow.star, false);

    // Every shape the dialog can produce, plus the ones a person writes by hand.
    for (const text of ['*/5 * * * *', '0 9 * * 1-5', '30 14 1 * *', '0 0 * * 0,6',
        '0 2 1 * 1', '0 3 29 2 *', '7,37 * * * *', '0 0-6/2 * * *', '0 2 * * 7']) {
        assert.ok(!parseCron(text).error, `${text} should parse: ${parseCron(text).error}`);
    }

    // Sunday is both 0 and 7 in cron, and an expression may use either.
    assert.deepStrictEqual([...parseCron('0 2 * * 7').dow.values], [0],
        'day-of-week 7 normalises to 0, so matches() never has to know');
    assert.deepStrictEqual([...parseCron('0 2 * * 0,7').dow.values], [0],
        'and 0,7 is not two Sundays');

    ok('the expressions the UI produces parse, and dow 7 folds into 0');
}

{
    // Every one of these must be a refusal with a message, not a silently
    // accepted expression that then never fires.
    const bad = {
        '': 'empty',
        '0 2 * *': 'four fields',
        '0 2 * * * *': 'six fields',
        '60 2 * * *': 'minute out of range',
        '0 24 * * *': 'hour out of range',
        '0 2 0 * *': 'day-of-month below 1',
        '0 2 32 * *': 'day-of-month above 31',
        '0 2 * 13 *': 'month out of range',
        '0 2 * * 8': 'day-of-week above 7',
        'a b c d e': 'not numbers',
        '0 2 * * */0': 'a zero step',
        '0 2 * * 5-1': 'a backwards range',
        '0 2 * * 1,,2': 'an empty entry',
    };
    for (const [text, why] of Object.entries(bad)) {
        const spec = parseCron(text);
        assert.ok(spec.error, `${JSON.stringify(text)} (${why}) should be refused`);
        assert.strictEqual(typeof spec.error, 'string');
    }
    assert.strictEqual(parseCron(null).error !== undefined, true, 'null is refused, not thrown on');
    assert.strictEqual(parseCron(undefined).error !== undefined, true);
    ok(`${Object.keys(bad).length} malformed expressions are refused with a message`);
}

// --- the ask: Tuesday to Saturday at 2 AM --------------------------------

{
    const spec = parseCron('0 2 * * 2-6');

    // Tuesday 25 August 2026, noon. The next five slots must be Wed–Sat then
    // Tuesday: Sunday and Monday are skipped, and the week wraps.
    let t = at(2026, 8, 25, 12);
    const got = [];
    for (let i = 0; i < 5; i++) {
        t = nextSlot(spec, t);
        got.push(new Date(t).toDateString() + ' ' + new Date(t).getHours() + 'h');
    }
    assert.deepStrictEqual(got, [
        'Wed Aug 26 2026 2h',
        'Thu Aug 27 2026 2h',
        'Fri Aug 28 2026 2h',
        'Sat Aug 29 2026 2h',
        'Tue Sep 01 2026 2h',
    ], 'Sunday and Monday are skipped and the month rolls over');

    ok('Tue–Sat at 2 AM steps forward correctly, including across the weekend');
}

{
    const spec = parseCron('0 2 * * 2-6');

    // Cursor on Monday's noon, asked at Tuesday noon: Tuesday 2 AM is owed.
    let due = dueSlot(spec, { cursor: at(2026, 8, 24, 12), now: at(2026, 8, 25, 12) });
    assert.strictEqual(due.slot, at(2026, 8, 25, 2));
    assert.strictEqual(due.skipped, 0);

    // Nothing owed once the cursor has passed it.
    due = dueSlot(spec, { cursor: at(2026, 8, 25, 2), now: at(2026, 8, 25, 12) });
    assert.strictEqual(due.slot, null, 'a claimed slot is not owed again');

    // On the minute itself the slot counts as owed. Off by one here would mean
    // every run happening a full period late.
    due = dueSlot(spec, { cursor: at(2026, 8, 25, 1), now: at(2026, 8, 25, 2) });
    assert.strictEqual(due.slot, at(2026, 8, 25, 2));

    // The case a backwards lookback could not see: a cursor on Saturday, asked
    // on Monday. Sunday and Monday have no slot, so the answer is Saturday's own
    // — and with the cursor already there, nothing is owed.
    due = dueSlot(spec, { cursor: at(2026, 8, 22, 2), now: at(2026, 8, 31, 12) });
    assert.strictEqual(due.slot, at(2026, 8, 29, 2), 'the previous Saturday is reachable');
    assert.strictEqual(due.skipped, 4, 'Tue, Wed, Thu, Fri were stepped over');

    // A tick that fires repeatedly must report the same owed slot every time,
    // which is what lets claim() dedupe them.
    const slot = at(2026, 8, 25, 2);
    const seen = new Set();
    for (const now of [slot, slot + 15_000, slot + 45_000, slot + 90_000, slot + 30 * 60_000]) {
        seen.add(dueSlot(spec, { cursor: at(2026, 8, 25, 1), now }).slot);
    }
    assert.deepStrictEqual([...seen], [slot],
        'every tick after 02:00 reports the same slot, so a claim can dedupe them');

    // The walk is bounded: a `*/5` schedule with a year-old cursor returns
    // something in the past rather than running to the end of time.
    const dense = dueSlot(parseCron('*/5 * * * *'),
        { cursor: at(2025, 8, 25), now: at(2026, 8, 25) });
    assert.ok(dense.slot !== null && dense.slot < at(2026, 8, 25),
        'the walk limit yields a slot to advance the cursor to, and converges');
    ok('dueSlot owes each slot exactly once and reaches back across a sparse week');
}

// --- clocks that misbehave ----------------------------------------------

{
    // A daily 2:30 AM schedule across the US spring-forward, when 2:30 AM does
    // not exist. The rule being checked is weaker than "it fires at 2:30": it is
    // that nextSlot always makes progress and never returns a slot in the past,
    // which is what stops a missing local hour from becoming an infinite loop or
    // a repeated run. In a zone without DST every step is simply the next day.
    const spec = parseCron('30 2 * * *');
    let t = at(2026, 3, 6, 12);
    let steps = 0;
    let last = t;
    for (let i = 0; i < 10; i++) {
        const next = nextSlot(spec, t);
        assert.ok(next !== null, 'a daily schedule always has a next slot');
        assert.ok(next > last, `slot ${show(next)} must be after ${show(last)}`);
        // Never more than two days apart: one day normally, and at most a day
        // extra if a local 2:30 genuinely does not occur.
        assert.ok(next - last < 49 * 60 * 60 * 1000,
            `slot ${show(next)} is implausibly far from ${show(last)}`);
        last = next;
        t = next;
        steps++;
    }
    assert.strictEqual(steps, 10);

    // And across the autumn fall-back, when 1:30 AM happens twice: the slot owed
    // must be one instant, and asking twice must give the same answer rather
    // than firing once per repeated local minute.
    const back = parseCron('30 1 * * *');
    const opts = { cursor: at(2026, 10, 31, 12), now: at(2026, 11, 1, 12) };
    const a = dueSlot(back, opts);
    const b = dueSlot(back, opts);
    assert.deepStrictEqual(a, b, 'the walk is a function, not a coin toss');
    assert.ok(a.slot !== null);
    // Having claimed it, nothing more is owed for that day — the second 1:30 AM
    // must not produce a second run.
    assert.strictEqual(dueSlot(back, { cursor: a.slot, now: opts.now }).slot, null);
    ok('daily slots always advance and never repeat across a clock change');
}

{
    // Month ends and leap years, where field arithmetic usually breaks.
    const eom = parseCron('0 0 31 * *');
    let t = at(2026, 1, 15);
    const months = [];
    for (let i = 0; i < 4; i++) { t = nextSlot(eom, t); months.push(new Date(t).toDateString()); }
    assert.deepStrictEqual(months, [
        'Sat Jan 31 2026', 'Tue Mar 31 2026', 'Sun May 31 2026', 'Fri Jul 31 2026',
    ], 'the 31st skips the months that have no 31st rather than sliding to the 1st');

    // 29 February exists in 2028, not 2026 or 2027, so this is the horizon
    // doing real work rather than a formality.
    const leap = nextSlot(parseCron('0 3 29 2 *'), at(2026, 3, 1));
    assert.strictEqual(new Date(leap).toDateString(), 'Tue Feb 29 2028');

    // And an expression that can never match must give up rather than spin.
    assert.strictEqual(nextSlot(parseCron('0 0 30 2 *'), at(2026, 1, 1)), null,
        'February 30th returns null inside the horizon instead of looping forever');
    assert.strictEqual(nextSlot(parseCron('0 0 31 4 *'), at(2026, 1, 1)), null,
        'nor does April 31st');
    ok('month ends, leap days, and February 30th');
}

{
    // **Giving up has to be cheap.** `GET /api/schedules/describe` runs this on
    // unvalidated input, once per keystroke in the dialog, on the same event loop
    // that serves the live board. The first version stepped one minute at a time
    // over the five-year horizon, so an expression that never matches took about
    // a quarter of a second to say so — 2.6 million Date constructions per
    // keypress. Skipping by day first is what fixes it, and this is the assertion
    // that stops it regressing.
    //
    // The bound is deliberately loose: it is here to catch a return to
    // minute-stepping, which is two orders of magnitude out, not to police
    // milliseconds on a busy machine.
    const worst = parseCron('0 0 31 4 *');
    const started = process.hrtime.bigint();
    for (let i = 0; i < 20; i++) assert.strictEqual(nextSlot(worst, at(2026, 1, 1)), null);
    const perCall = Number(process.hrtime.bigint() - started) / 20 / 1e6;
    assert.ok(perCall < 25,
        `an unsatisfiable expression took ${perCall.toFixed(1)}ms per call — the day-skip `
        + 'in nextSlot has probably been lost');
    ok(`an expression that never matches gives up in ${perCall.toFixed(2)}ms`);
}

{
    // crontab(5)'s documented oddity: when day-of-month and day-of-week are both
    // restricted, a day matching *either* counts. Invisible in the common cases
    // because one of the two is almost always `*`.
    const both = parseCron('0 2 1 * 1');
    let t = at(2026, 8, 25);
    const days = [];
    for (let i = 0; i < 6; i++) { t = nextSlot(both, t); days.push(new Date(t).toDateString()); }
    assert.deepStrictEqual(days, [
        'Mon Aug 31 2026',  // a Monday
        'Tue Sep 01 2026',  // the 1st, and not a Monday
        'Mon Sep 07 2026',
        'Mon Sep 14 2026',
        'Mon Sep 21 2026',
        'Mon Sep 28 2026',
    ], 'the 1st OR a Monday, not the 1st AND a Monday');

    // With one of them a star it is a plain AND-with-everything again.
    assert.ok(matches(parseCron('0 2 * * 1'), new Date(at(2026, 8, 31, 2))));
    assert.ok(!matches(parseCron('0 2 * * 1'), new Date(at(2026, 9, 1, 2))));
    ok('the day-of-month / day-of-week OR rule');
}

// --- the shape a picker draws -------------------------------------------

{
    const form = (text) => cronForm(parseCron(text));

    // Every kind the dialog can select, and the expression it selects it from.
    assert.deepStrictEqual(form('*/15 * * * *'), { kind: 'minutes', every: 15 });
    assert.deepStrictEqual(form('* * * * *'), { kind: 'minutes', every: 1 },
        '`*` and `*/1` are the same schedule and read the same way');
    assert.deepStrictEqual(form('*/1 * * * *'), { kind: 'minutes', every: 1 });
    assert.deepStrictEqual(form('0 */3 * * *'), { kind: 'hours', every: 3, minute: 0 });
    assert.deepStrictEqual(form('30 * * * *'), { kind: 'hours', every: 1, minute: 30 });
    assert.deepStrictEqual(form('0 2 * * *'), { kind: 'daily', hour: 2, minute: 0 });
    assert.deepStrictEqual(form('0 2 * * 2-6'),
        { kind: 'weekly', days: [2, 3, 4, 5, 6], hour: 2, minute: 0 });
    assert.deepStrictEqual(form('30 14 1 * *'),
        { kind: 'monthly', day: 1, hour: 14, minute: 30 });
    assert.deepStrictEqual(form('0 17 29 8 *'),
        { kind: 'date', month: 8, day: 29, hour: 17, minute: 0 });

    // **The shapes it must not claim it can draw.** A picker that reported
    // `0 9,17 * * 1-5` as "weekdays at 9" would silently drop the 5 PM run the
    // moment somebody opened it for an unrelated edit and pressed save.
    for (const text of ['0 9,17 * * 1-5', '0 2 1 * 1', '0 0-6/2 * * *',
        '15,45 * * * *', '0 2 1,15 * *', '0 2 * 3 *']) {
        assert.deepStrictEqual(form(text), { kind: 'custom' }, `${text} is not drawable`);
    }

    // `{0,2,4,6}` out of 24 hours is a list that stops, not a repetition — the
    // distinction the `custom` case above turns on.
    assert.deepStrictEqual(form('0 */2 * * *'), { kind: 'hours', every: 2, minute: 0 },
        'but a step that does reach the end of the range is one');

    // A day list written the long way round is still a week. Worth pinning: the
    // days come back sorted, so the checkboxes tick in calendar order however
    // the expression happened to spell them.
    assert.deepStrictEqual(form('0 2 * * 1-5,0'),
        { kind: 'weekly', days: [0, 1, 2, 3, 4, 5], hour: 2, minute: 0 });

    assert.strictEqual(cronForm(parseCron('nonsense')), null);
    assert.strictEqual(cronForm(null), null);
    ok('cronForm names the shapes a picker can draw and refuses the rest');
}

{
    // The round trip the dialog depends on: a form drawn from an expression has
    // to compose back to that same expression, or opening a schedule and saving
    // it without touching anything would quietly reschedule it.
    const back = (f) => {
        const hhmm = (o) => `${o.minute} ${o.hour}`;
        switch (f.kind) {
            case 'minutes': return `*/${f.every} * * * *`;
            case 'hours': return `${f.minute} */${f.every} * * *`;
            case 'daily': return `${hhmm(f)} * * *`;
            case 'weekly': return `${hhmm(f)} * * ${f.days.join(',')}`;
            case 'monthly': return `${hhmm(f)} ${f.day} * *`;
            case 'date': return `${hhmm(f)} ${f.day} ${f.month} *`;
            default: return null;
        }
    };
    for (const text of ['*/15 * * * *', '0 */3 * * *', '0 2 * * *', '0 2 * * 3',
        '30 14 1 * *', '0 17 29 8 *', '0 9 * * 1,4']) {
        const spec = parseCron(text);
        const composed = back(cronForm(spec));
        assert.strictEqual(parseCron(composed).text, spec.text,
            `${text} composed back as ${composed}`);
    }
    ok('a form composes back to the expression it was drawn from');
}

// --- English ------------------------------------------------------------

{
    const say = (text) => describeCron(parseCron(text));
    assert.strictEqual(say('0 2 * * 2-6'), 'Tue–Sat at 2:00 AM');
    assert.strictEqual(say('0 2 * * *'), 'every day at 2:00 AM');
    assert.strictEqual(say('30 14 * * *'), 'every day at 2:30 PM');
    assert.strictEqual(say('0 9 * * 1-5'), 'weekdays at 9:00 AM');
    assert.strictEqual(say('0 0 * * 0,6'), 'weekends at 12:00 AM');
    assert.strictEqual(say('0 2 * * 3'), 'Wednesday at 2:00 AM');
    assert.strictEqual(say('0 2 * * 1,4'), 'Mon, Thu at 2:00 AM');
    assert.strictEqual(say('30 14 1 * *'), 'the 1st of each month at 2:30 PM');
    assert.strictEqual(say('*/5 * * * *'), 'every 5 minutes');

    // Anything it cannot phrase well comes back as the expression itself. A
    // wrong-looking sentence would be worse than the honest raw text.
    assert.strictEqual(say('0 0-6/2 * * *'), '0 0-6/2 * * *');
    assert.strictEqual(describeCron(parseCron('nonsense')), null);
    ok('describeCron says the common shapes in English and falls back to the expression');
}

{
    const say = (text) => describeCron(parseCron(text));

    // The shapes the picker added. `* * * * *` is the one *existing* output this
    // changed: it used to read "every 1 minutes", which nothing pinned and
    // nobody would have written on purpose.
    assert.strictEqual(say('* * * * *'), 'every minute');
    assert.strictEqual(say('*/1 * * * *'), 'every minute');
    assert.strictEqual(say('*/15 * * * *'), 'every 15 minutes');
    assert.strictEqual(say('0 * * * *'), 'every hour');
    assert.strictEqual(say('30 * * * *'), 'every hour at :30');
    assert.strictEqual(say('0 */3 * * *'), 'every 3 hours');
    assert.strictEqual(say('5 */6 * * *'), 'every 6 hours at :05');

    // A dated expression says something different depending on the flag, because
    // it *is* something different: without `once` it comes round again in a year.
    assert.strictEqual(say('0 17 29 8 *'), '29 August every year at 5:00 PM');
    assert.strictEqual(describeCron(parseCron('0 17 29 8 *'), { once: true }),
        'once, on 29 August at 5:00 PM');

    // The flag is about the row, not the expression, so it cannot invent a date
    // out of a repeating one — a `once` daily still reads as daily.
    assert.strictEqual(describeCron(parseCron('0 2 * * *'), { once: true }),
        'every day at 2:00 AM');
    ok('describeCron says the picker\'s new shapes, and `once` changes only the dated one');
}

// --- the prompt ---------------------------------------------------------

{
    const head = 'a'.repeat(40);
    const since = 'b'.repeat(40);

    const full = fillPrompt('review {{range}} on {{ref}} — {{count}} commits, {{date}}',
        { head, since, ref: 'origin/main', count: 3, at: Date.parse('2026-08-25T00:00:00Z') });
    assert.strictEqual(full,
        `review ${'b'.repeat(12)}..${'a'.repeat(12)} on origin/main — 3 commits, 2026-08-25`);

    // No marker: a first run, or one whose marker git no longer has. Reviewing
    // the whole history is never what was meant.
    assert.strictEqual(fillPrompt('range={{range}}', { head }),
        `range=${'a'.repeat(12)}~1..${'a'.repeat(12)}`);
    // And with nothing at all the range is empty rather than the string
    // "undefined..undefined" reaching a session.
    assert.strictEqual(fillPrompt('range={{range}}', {}), 'range=');

    // An unknown placeholder is left alone: a prompt is prose, and blanking
    // something unrecognised would quietly delete part of a message.
    assert.strictEqual(fillPrompt('keep {{rang}}, fill {{head}}', { head }),
        `keep {{rang}}, fill ${'a'.repeat(12)}`);
    // Whitespace inside the braces is tolerated, since a person types these.
    assert.strictEqual(fillPrompt('{{ head }}', { head }), 'a'.repeat(12));
    // A null count reads as prose rather than as "null commits".
    assert.strictEqual(fillPrompt('{{count}} commits', { count: null }), 'the new commits');
    assert.strictEqual(fillPrompt('{{count}} commits', { count: 0 }), '0 commits');

    // The real thing, end to end.
    assert.strictEqual(
        fillPrompt('/adversarial-reviewer --diff {{range}}', { head, since }),
        `/adversarial-reviewer --diff ${'b'.repeat(12)}..${'a'.repeat(12)}`);
    ok('prompt placeholders, the no-marker fallback, and unknown ones left intact');
}

// --- running unattended -------------------------------------------------

{
    const prompt = '/adversarial-reviewer --diff {{range}}\nBe thorough.';
    const said = unattended(prompt);

    // The message somebody wrote is still there, intact and exactly once.
    assert.ok(said.includes(prompt), 'the original prompt survives verbatim');
    assert.strictEqual(said.split(UNATTENDED_NOTE).length - 1, 1,
        'the note is added once, not once per line');

    // **The assertion this group exists for.** `forSession` ties a session back
    // to the schedule that started it by testing that the session's first prompt
    // *starts with* `promptPrefix(row.prompt)`. So the note has to go on the end:
    // a preamble would break that match for every scheduled run, and break it
    // silently — the runs would still happen and simply stop being attributed.
    assert.ok(said.startsWith(promptPrefix(prompt)),
        'the prompt head is untouched, so forSession can still match on it');

    // A prompt that is only a placeholder has no head to preserve, and the note
    // must not fill the gap with one.
    assert.ok(unattended('{{range}}').startsWith('{{range}}'));

    // Trailing blank lines in the stored prompt do not stack up in front of the
    // rule, which would leave a run of empty lines mid-message.
    assert.strictEqual(unattended('do the thing\n\n\n'), unattended('do the thing'));

    // It says the two things a session with nobody in front of it has to know:
    // that no answer is coming, and where to leave what it found.
    assert.ok(/unattended/i.test(said));
    assert.ok(/transcript/i.test(said));
    ok('the unattended note is appended, said once, and leaves the prompt head alone');
}

// --- the verdict --------------------------------------------------------

{
    // This is what decides whether a finished overnight run wakes anybody, so
    // both directions are worth pinning: a verdict that is missed stays silent
    // when it should not, and a false positive trains you to ignore the toast.
    const found = {
        'VERDICT: BLOCK': 'BLOCK',
        'verdict: block': 'BLOCK',
        '**VERDICT**: CONCERNS': 'CONCERNS',
        '**VERDICT: CLEAN**': 'CLEAN',
        'VERDICT BLOCK': 'BLOCK',
        '## VERDICT: CLEAN': 'CLEAN',
        '- VERDICT: CONCERNS': 'CONCERNS',
        '  VERDICT:   BLOCK  ': 'BLOCK',
        'Reviewed 3 commits.\n\nVERDICT: CLEAN\n\nNothing further.': 'CLEAN',
        // The real shape: a long report ending on the line that matters.
        ['# Review\n\n## Critical Findings\n\nNone.\n\n## Summary\n\nVERDICT: CLEAN'
            + '\n']: 'CLEAN',
    };
    for (const [text, want] of Object.entries(found)) {
        assert.strictEqual(verdictOf(text), want, JSON.stringify(text));
    }

    // No verdict is the ordinary case, not a defect: most schedules run prompts
    // that have nothing of the sort. It must not be mistaken for a bad outcome.
    for (const text of ['', null, undefined, 'All done.', 'Nothing to review.',
        // The trap: a review that *discusses* blocking rather than declaring it.
        'I would block this if it were not behind a flag.',
        'The verdict is still out on whether to BLOCK.',
        'VERDICT: MAYBE',
        'a VERDICT: BLOCK mid-sentence does not count']) {
        assert.strictEqual(verdictOf(text), null, JSON.stringify(text));
    }
    ok('verdictOf reads the decorated shapes and is not fooled by prose about them');
}

// --- the store ----------------------------------------------------------

const FIELDS = ['account', 'id', 'enabled', 'title', 'cwd', 'prompt', 'model', 'effort', 'permissionMode',
    'runtime', 'test', 'cron', 'once', 'gate', 'budget', 'createdBy', 'lastSlotAt', 'lastFiredAt', 'lastSessionId',
    'lastOutcome', 'lastSkipReason', 'lastError', 'lastMarker', 'reviewed',
    'sweepSlotAt', 'sweepUntil', 'runs', 'createdAt', 'updatedAt'];

{
    const s = fresh();
    assert.deepStrictEqual(s.list(), []);
    assert.strictEqual(s.get('nope'), null);

    const made = s.create({
        cwd: '/home/someone/proj', prompt: 'review {{range}}', cron: '0 2 * * 2-6',
        model: 'opus', effort: 'low', permissionMode: 'dontAsk', test: true,
        gate: { kind: 'git-commits', ref: 'origin/main' },
        lastMarker: 'c'.repeat(40),
    });
    assert.ok(made.id);
    assert.deepStrictEqual(Object.keys(made).sort(), [...FIELDS].sort(),
        'the wire shape is the whitelist, so a body cannot smuggle a key in');
    assert.strictEqual(made.enabled, true, 'a new schedule is on');
    assert.strictEqual(made.once, false, 'and repeats unless it was asked not to');
    assert.strictEqual(made.runs, 0);
    assert.strictEqual(made.lastSlotAt, null);
    assert.strictEqual(made.lastMarker, 'c'.repeat(40), 'the seed marker is kept');
    assert.deepStrictEqual(made.gate, { kind: 'git-commits', ref: 'origin/main', fetch: true },
        'fetch defaults on');

    // A key not on the whitelist is dropped rather than stored.
    const sneaky = s.create({ cwd: '/a', prompt: 'p', cron: '0 2 * * *', evil: 'yes' });
    assert.strictEqual(sneaky.evil, undefined);

    s.flush();
    assert.deepStrictEqual(new Schedules().list().map(r => r.id).sort(),
        [made.id, sneaky.id].sort(), 'and it survives a reload');
    // The field `clean()` has to know about, or the everyday bridge strips it
    // from the shared file within a tick — see CLAUDE.md on testing schedules.
    assert.strictEqual(new Schedules().get(made.id).effort, 'low', 'effort included');
    assert.strictEqual(sneaky.effort, null, 'absent is inherit');
    ok('create stores exactly the whitelisted fields and they survive a reload');
}

{
    const s = fresh();
    const row = s.create({ cwd: '/a', prompt: 'p', cron: '0 2 * * *', title: 'nightly' });

    // A patch is partial: an absent key is left alone, null is a value.
    const edited = s.update(row.id, { cron: '0 3 * * *' });
    assert.strictEqual(edited.cron, '0 3 * * *');
    assert.strictEqual(edited.title, 'nightly', 'an absent key is untouched');
    assert.strictEqual(s.update(row.id, { title: null }).title, null, 'null clears');
    assert.strictEqual(s.update(row.id, { enabled: false }).enabled, false);
    assert.strictEqual(s.update('nope', { title: 'x' }), null, 'an unknown id is null');

    // createdAt is when you wrote it down; the card says how long it has been
    // running. Only updatedAt moves.
    assert.strictEqual(s.get(row.id).createdAt, row.createdAt);
    assert.ok(s.get(row.id).updatedAt > row.updatedAt);

    // A PATCH must not be able to rewrite the run history — "which commits have
    // been reviewed" is not something a client gets to decide.
    s.note(row.id, { sessionId: 'sess-1', marker: 'd'.repeat(40) });
    s.update(row.id, { lastMarker: 'e'.repeat(40), runs: 99, lastSessionId: 'forged' });
    assert.strictEqual(s.get(row.id).lastMarker, 'd'.repeat(40));
    assert.strictEqual(s.get(row.id).runs, 1);
    assert.strictEqual(s.get(row.id).lastSessionId, 'sess-1');
    ok('update is a genuine patch and cannot touch the run history');
}

{
    // Re-enabling after a pause must not fire for every slot it slept through.
    const s = fresh();
    const row = s.create({ cwd: '/a', prompt: 'p', cron: '0 2 * * *' });
    s.update(row.id, { enabled: false });
    const before = Date.now();
    const on = s.update(row.id, { enabled: true });
    assert.ok(on.lastSlotAt >= before, 'turning it back on moves the cursor to now');

    // But an unrelated edit must not, or an edit at 1:59 AM would skip 2 AM.
    const marked = s.update(row.id, { lastSlotAt: undefined, title: 'renamed' });
    assert.strictEqual(marked.lastSlotAt, on.lastSlotAt, 'a plain edit leaves the cursor alone');
    ok('the off→on transition resets the slot cursor, and nothing else does');
}

{
    // A one-time schedule is spent by its slot, not by its run — so the two ways
    // a slot cursor advances both switch it off, and neither of the ways it does
    // not touches it.
    const spent = () => {
        const s = fresh();
        const row = s.create({
            cwd: '/a', prompt: 'p', cron: '0 17 29 8 *', once: true,
        });
        assert.strictEqual(row.once, true);
        assert.strictEqual(row.enabled, true, 'armed until its slot comes round');
        return { s, row };
    };

    // The tick taking the slot.
    {
        const { s, row } = spent();
        assert.strictEqual(s.claim(row.id, at(2026, 8, 29, 17, 0)), true);
        assert.strictEqual(s.get(row.id).enabled, false, 'claiming its slot spends it');
        assert.strictEqual(s.enabled().length, 0, 'so the tick stops walking it');
    }

    // The slot found too old to run. It did not fire and it is still spent: a
    // one-time trigger the machine slept through does not run late.
    {
        const { s, row } = spent();
        s.note(row.id, { slotAt: at(2026, 8, 29, 17, 0), skipReason: 'missed' });
        assert.strictEqual(s.get(row.id).enabled, false, 'a missed slot spends it too');
        assert.strictEqual(s.get(row.id).runs, 0, 'without ever having run');
    }

    // Run now, which does not touch `lastSlotAt` — pressing the button to try a
    // one-time schedule out must leave it armed for the slot it was made for.
    {
        const { s, row } = spent();
        s.note(row.id, { sessionId: 'sess-1', marker: 'aa' });
        assert.strictEqual(s.get(row.id).enabled, true, 'Run now does not spend it');
        assert.strictEqual(s.get(row.id).runs, 1, 'though it really did run');

        // Nor does the verdict arriving afterwards.
        s.note(row.id, { outcome: 'CLEAN' });
        assert.strictEqual(s.get(row.id).enabled, true);
    }

    // A repeating schedule is untouched by any of it.
    {
        const s = fresh();
        const row = s.create({ cwd: '/a', prompt: 'p', cron: '0 2 * * *' });
        s.claim(row.id, at(2026, 8, 29, 2, 0));
        s.note(row.id, { slotAt: at(2026, 8, 30, 2, 0), skipReason: 'missed' });
        assert.strictEqual(s.get(row.id).enabled, true, 'and repeats regardless');
    }

    // Spent, then turned back on by hand: the off→on cursor reset still applies,
    // so it does not immediately owe the slot it was spent for.
    {
        const { s, row } = spent();
        s.claim(row.id, at(2026, 8, 29, 17, 0));
        const before = Date.now();
        const on = s.update(row.id, { enabled: true });
        assert.strictEqual(on.enabled, true);
        assert.ok(on.lastSlotAt >= before, 'and starts from now, not from its old slot');
    }
    ok('a one-time schedule is spent by its slot, and Run now does not spend it');
}

{
    // **`isSpent` is what separates paused from finished**, and nothing else can:
    // a one-time schedule is disabled by the bridge itself when its slot passes,
    // so a spent row and one you switched off by hand carry the same `enabled`
    // and the same `nextRunAt: null`. The schedules panel stacks them into
    // different bands on the strength of this function, so each way of reaching
    // it gets a case.
    const spentOf = (row) => isSpent(row, parseCron(row.cron));

    // Armed and waiting for the slot it was made for. `once` on its own is not
    // the answer — this row still has a real next run.
    {
        const s = fresh();
        const row = s.create({ cwd: '/a', prompt: 'p', cron: '0 17 29 8 *', once: true });
        assert.strictEqual(spentOf(row), false, 'a one-time schedule is not spent before its slot');

        // Paused by hand, still not spent: it is waiting for you, not finished.
        const off = s.update(row.id, { enabled: false });
        assert.strictEqual(spentOf(off), false,
            'pausing a one-time schedule must not read as having run for the last time');
    }

    // The two ways the bridge spends one.
    {
        const s = fresh();
        const a = s.create({ cwd: '/a', prompt: 'p', cron: '0 17 29 8 *', once: true });
        s.claim(a.id, at(2026, 8, 29, 17, 0));
        assert.strictEqual(spentOf(s.get(a.id)), true, 'the tick taking its slot spends it');

        const b = s.create({ cwd: '/a', prompt: 'p', cron: '0 17 29 8 *', once: true });
        s.note(b.id, { slotAt: at(2026, 8, 29, 17, 0), skipReason: 'missed' });
        assert.strictEqual(spentOf(s.get(b.id)), true, 'and so does a slot found too old to run');
    }

    // Run now leaves `lastSlotAt` alone on purpose, so trying a one-time schedule
    // out must not file it under finished — reading `once && !enabled` instead,
    // which is the obvious shortcut, gets this one wrong.
    {
        const s = fresh();
        const row = s.create({ cwd: '/a', prompt: 'p', cron: '0 17 29 8 *', once: true });
        s.note(row.id, { sessionId: 'sess-1', marker: 'aa' });
        assert.strictEqual(s.get(row.id).runs, 1, 'it really did run');
        assert.strictEqual(spentOf(s.get(row.id)), false, 'and is still armed for its own slot');
    }

    // `once` is a flag, not a shape of the expression: one sitting on a repeating
    // cron has a next slot until it takes one, which is why `lastSlotAt` and not
    // `once` alone is the test.
    {
        const s = fresh();
        const row = s.create({ cwd: '/a', prompt: 'p', cron: '0 2 * * *', once: true });
        assert.strictEqual(spentOf(row), false, 'a `once` on a daily expression still has a next run');
        s.claim(row.id, at(2026, 8, 29, 2, 0));
        assert.strictEqual(spentOf(s.get(row.id)), true, 'until it has taken one');
    }

    // A repeating schedule is never spent, however it was left.
    {
        const s = fresh();
        const row = s.create({ cwd: '/a', prompt: 'p', cron: '0 2 * * *' });
        s.claim(row.id, at(2026, 8, 29, 2, 0));
        assert.strictEqual(spentOf(s.get(row.id)), false, 'a repeating schedule comes round again');
        assert.strictEqual(spentOf(s.update(row.id, { enabled: false })), false,
            'and pausing one is a decision, not an ending');
    }

    // Spent, then armed again by hand. `update()` resets the slot cursor on the
    // off→on transition, so `lastSlotAt` is set and the row has a real next run —
    // reading `once && lastSlotAt` without `enabled` calls this one finished while
    // it is waiting to fire.
    {
        const s = fresh();
        const row = s.create({ cwd: '/a', prompt: 'p', cron: '0 17 29 8 *', once: true });
        s.claim(row.id, at(2026, 8, 29, 17, 0));
        assert.strictEqual(spentOf(s.get(row.id)), true);
        const on = s.update(row.id, { enabled: true });
        assert.ok(on.lastSlotAt != null, 'the cursor is set, which is the trap');
        assert.strictEqual(spentOf(on), false, 'but it is armed for a real slot again');
    }

    // The second way to be finished, and the one that has nothing to do with
    // `once`: an expression with no future date at all. True whether or not the
    // row is armed, because being armed cannot make February 30th arrive.
    {
        const s = fresh();
        const row = s.create({ cwd: '/a', prompt: 'p', cron: '0 0 30 2 *' });
        assert.strictEqual(row.enabled, true);
        assert.strictEqual(spentOf(row), true, 'February 30th will never come round');
        assert.strictEqual(spentOf(s.update(row.id, { enabled: false })), true,
            'nor will pausing it help');
    }
    ok('isSpent tells a schedule that has finished from one that is paused');
}

{
    // **Where the two features meet.** A one-time schedule is spent by `claim()`,
    // and a PR gate's slot does not finish there — it opens a window that drains
    // over the ticks that follow. So the row is disabled while its own slot is
    // still being worked, and `tickSchedules`' drain pass walks `list()` rather
    // than `enabled()` for exactly this row. If that guard is ever narrowed back
    // to `enabled()`, a one-time PR review abandons its batch after the first pull
    // request, leaves the window open forever, and never files the "N went
    // unreviewed" notification that exists to make that visible.
    //
    // This pins the state the drain pass has to be able to find.
    const s = fresh();
    const row = s.create({
        cwd: '/a', prompt: 'p', cron: '0 17 29 8 *', once: true,
        gate: { kind: 'open-prs' },
    });

    const slot = at(2026, 8, 29, 17, 0);
    assert.strictEqual(s.claim(row.id, slot), true);
    s.openSweep(row.id, slot, 30 * 60_000);

    const mid = s.get(row.id);
    assert.strictEqual(mid.enabled, false, 'spent the moment the slot was claimed');
    assert.ok(mid.sweepUntil > Date.now(), 'but its window is still open');
    assert.strictEqual(mid.once, true);
    assert.strictEqual(s.enabled().length, 0,
        'so pass one cannot see it — which is right, it must not claim another slot');
    // The condition pass two uses. Spelled out here because it lives in scheduler.js
    // and this is the file that would catch it regressing.
    assert.ok(!mid.enabled && mid.once && mid.sweepUntil,
        'and pass two finds it by being a spent one-time with a window still open');

    // Draining to the end closes the window and leaves it spent, not re-armed.
    const done = s.closeSweep(row.id);
    assert.strictEqual(done.sweepUntil, null);
    assert.strictEqual(done.enabled, false, 'still spent once the window closes');
    assert.ok(!(done.once && done.sweepUntil),
        'and stops matching pass two, so it is not walked forever');
    ok('a spent one-time schedule with a PR gate is still findable while it drains');
}

{
    // note() is the only writer of history, and what it *leaves alone* is the
    // point: a skip or a failure must never advance the marker.
    const s = fresh();
    const row = s.create({ cwd: '/a', prompt: 'p', cron: '0 2 * * *', lastMarker: 'aa' });

    s.note(row.id, { skipReason: 'nothing-new', slotAt: 1000 });
    let now = s.get(row.id);
    assert.strictEqual(now.lastMarker, 'aa', 'a skip does not consume commits');
    assert.strictEqual(now.runs, 0, 'and is not a run');
    assert.strictEqual(now.lastSkipReason, 'nothing-new');
    assert.strictEqual(now.lastSlotAt, 1000);

    s.note(row.id, { skipReason: 'error', error: 'cannot resolve origin/main', slotAt: 2000 });
    assert.strictEqual(s.get(row.id).lastMarker, 'aa', 'nor does a failure');
    assert.strictEqual(s.get(row.id).lastError, 'cannot resolve origin/main');

    // A real run advances everything and clears the last skip, because a run
    // supersedes whatever the previous slot decided not to do.
    s.note(row.id, { sessionId: 'sess-2', marker: 'bb', slotAt: 3000 });
    now = s.get(row.id);
    assert.strictEqual(now.lastMarker, 'bb');
    assert.strictEqual(now.runs, 1);
    assert.strictEqual(now.lastSessionId, 'sess-2');
    assert.strictEqual(now.lastSkipReason, null);
    assert.ok(now.lastFiredAt > 0);

    // And the outcome lands on the row afterwards, when the turn finishes.
    s.note(row.id, { outcome: 'BLOCK' });
    assert.strictEqual(s.get(row.id).outcome, undefined);
    assert.strictEqual(s.get(row.id).lastOutcome, 'BLOCK');
    assert.strictEqual(s.get(row.id).runs, 1, 'recording an outcome is not a second run');
    ok('note() advances the marker only on a real run, and a skip keeps it');
}

{
    // claim() is the net under the everyday-instance gate: two stores over one
    // file, both trying to fire the same slot.
    const s = fresh();
    const row = s.create({ cwd: '/a', prompt: 'p', cron: '0 2 * * *' });
    s.flush();

    const other = new Schedules();
    assert.strictEqual(s.claim(row.id, 5000), true, 'the first claim wins');
    assert.strictEqual(other.claim(row.id, 5000), false,
        'and the second sees it on disk, because claim flushes synchronously');

    // A later slot is a different claim, not the same one again.
    assert.strictEqual(other.claim(row.id, 6000), true);
    assert.strictEqual(s.claim(row.id, 6000), false);
    // An earlier slot never wins — that is a stale tick, not a missed run.
    assert.strictEqual(s.claim(row.id, 4000), false);
    assert.strictEqual(s.claim('nope', 9000), false, 'an unknown id cannot be claimed');
    ok('claim() lets exactly one store take a slot, and only ever moves forward');
}

{
    // The catch-up cap, as the tick will apply it. Kept here rather than in the
    // server because the arithmetic is the part worth pinning down: an overnight
    // slot must survive a machine asleep until morning, and a slot from two days
    // ago must not run at a time nobody chose.
    const spec = parseCron('0 2 * * 2-6');

    // A machine asleep until 9 AM: the 2 AM slot is seven hours late and runs.
    const morning = at(2026, 8, 25, 9);
    const late = dueSlot(spec, { cursor: at(2026, 8, 24, 12), now: morning });
    assert.strictEqual(late.slot, at(2026, 8, 25, 2));
    assert.ok(morning - late.slot < CATCHUP_MS, 'seven hours late still runs');

    // Eighteen hours late is past the cap and is reported as missed instead.
    const evening = at(2026, 8, 26, 20);
    const stale = dueSlot(spec, { cursor: at(2026, 8, 25, 12), now: evening });
    assert.strictEqual(stale.slot, at(2026, 8, 26, 2));
    assert.ok(evening - stale.slot > CATCHUP_MS, 'eighteen hours late is reported as missed');

    // A week of downtime is one report, not five: the walk collapses the slots
    // it stepped over into a count, and the caller advances the cursor once.
    const week = dueSlot(spec, { cursor: at(2026, 8, 18, 2), now: at(2026, 8, 25, 12) });
    assert.strictEqual(week.slot, at(2026, 8, 25, 2), 'the latest owed slot is the one to act on');
    assert.strictEqual(week.skipped, 4, 'and the four before it are counted, not run');
    ok('the catch-up cap separates a late run from a missed one, and collapses a backlog');
}

{
    // Merge-on-write, drafts.js's bargain: two bridges share this file, and a
    // whole-file rewrite from a startup snapshot would erase the other's rows.
    const a = fresh();
    const mine = a.create({ cwd: '/a', prompt: 'mine', cron: '0 2 * * *' });
    a.flush();

    const b = new Schedules();
    const theirs = b.create({ cwd: '/b', prompt: 'theirs', cron: '0 3 * * *' });
    b.flush();

    // `a` has never seen `theirs`, and writing must not lose it.
    a.update(mine.id, { title: 'renamed' });
    a.flush();
    const onDisk = new Schedules().list();
    assert.strictEqual(onDisk.length, 2, 'both bridges\' schedules survive');
    assert.strictEqual(onDisk.find(r => r.id === mine.id).title, 'renamed');
    assert.strictEqual(onDisk.find(r => r.id === theirs.id).prompt, 'theirs');

    // Per id the newer updatedAt wins, so a stale copy cannot roll back an edit
    // it never saw.
    const stale = new Schedules();
    const staleRow = stale.rows.find(r => r.id === mine.id);
    a.update(mine.id, { title: 'newest' });
    a.flush();
    staleRow.title = 'rollback';
    stale.flush();
    assert.strictEqual(new Schedules().get(mine.id).title, 'newest',
        'an older row does not overwrite a newer one');

    // A deletion is tracked rather than inferred from absence, so the row does
    // not get read straight back in and re-saved.
    a.remove(mine.id);
    a.flush();
    assert.strictEqual(new Schedules().get(mine.id), null, 'and a delete sticks');
    assert.ok(new Schedules().get(theirs.id), 'without taking the other bridge\'s row');
    ok('merge-on-write keeps two bridges\' schedules, newest wins, deletes stick');
}

{
    // reload() is what lets the everyday bridge — the only one that fires — pick
    // up a schedule made anywhere else. Without it a schedule created from a dev
    // bridge or a phone sits in the file doing nothing until the firing process
    // happens to restart, which on this machine can be days.
    const a = fresh();
    const mine = a.create({ cwd: '/a', prompt: 'mine', cron: '0 2 * * *' });
    a.flush();

    const b = new Schedules();
    const theirs = b.create({ cwd: '/b', prompt: 'theirs', cron: '0 3 * * *' });
    b.flush();

    assert.strictEqual(a.get(theirs.id), null, 'not seen before a reload');
    a.reload();
    assert.ok(a.get(theirs.id), 'and seen after one');
    assert.ok(a.enabled().some(r => r.id === theirs.id), 'so the tick will consider it');

    // The flush-before-read is the load-bearing half: a write still inside the
    // 400ms debounce must survive the reload rather than being read over.
    a.note(mine.id, { skipReason: 'nothing-new', slotAt: 4242 });
    a.reload();
    assert.strictEqual(a.get(mine.id).lastSkipReason, 'nothing-new',
        'a pending write is flushed out before the file is read back');
    assert.strictEqual(a.get(mine.id).lastSlotAt, 4242);
    assert.ok(a.get(theirs.id), 'and the other bridge\'s row is still there');
    ok('reload() takes up another bridge\'s rows without dropping our own pending writes');
}

{
    // The three branches of read() that only run on a bad day.
    fs.writeFileSync(STATE_FILE, 'not json at all');
    assert.deepStrictEqual(new Schedules().list(), [], 'unreadable is empty, not a throw');

    fs.writeFileSync(STATE_FILE, JSON.stringify({ version: 99, schedules: [{ id: 'x' }] }));
    assert.deepStrictEqual(new Schedules().list(), [], 'a future version is discarded');

    // A BOM, because this file is plain enough that somebody may open it.
    const s = fresh();
    const row = s.create({ cwd: '/a', prompt: 'p', cron: '0 2 * * *' });
    s.flush();
    fs.writeFileSync(STATE_FILE, '﻿' + fs.readFileSync(STATE_FILE, 'utf8'));
    assert.strictEqual(new Schedules().list().length, 1, 'a BOM is tolerated');
    assert.strictEqual(new Schedules().get(row.id).cron, '0 2 * * *');

    // Rows missing something load-bearing are dropped rather than repaired —
    // there is no cwd to invent, and an unparseable expression would otherwise
    // sit there looking armed and never fire.
    fs.writeFileSync(STATE_FILE, JSON.stringify({
        version: 1,
        schedules: [
            { id: 'ok', cwd: '/a', prompt: 'p', cron: '0 2 * * *' },
            { id: 'no-cwd', prompt: 'p', cron: '0 2 * * *' },
            { id: 'no-prompt', cwd: '/a', cron: '0 2 * * *' },
            { id: 'no-cron', cwd: '/a', prompt: 'p' },
            { id: 'bad-cron', cwd: '/a', prompt: 'p', cron: 'every tuesday please' },
            { cwd: '/a', prompt: 'p', cron: '0 2 * * *' },
        ],
    }));
    assert.deepStrictEqual(new Schedules().list().map(r => r.id), ['ok'],
        'a row that cannot fire is dropped, and an unparseable expression is one of those');

    // An older row without `enabled` reads as on: it is a schedule somebody wanted.
    fs.writeFileSync(STATE_FILE, JSON.stringify({
        version: 1, schedules: [{ id: 'old', cwd: '/a', prompt: 'p', cron: '0 2 * * *' }],
    }));
    assert.strictEqual(new Schedules().get('old').enabled, true);
    ok('a bad file, a future version, a BOM, and rows that cannot fire');
}

{
    const s = fresh();
    const on = s.create({ cwd: '/a', prompt: 'p', cron: '0 2 * * *' });
    const off = s.create({ cwd: '/a', prompt: 'p', cron: '0 3 * * *', enabled: false });
    assert.deepStrictEqual(s.enabled().map(r => r.id), [on.id],
        'the tick only considers what is switched on');
    assert.strictEqual(s.list().length, 2, 'but a paused schedule is still listed');
    assert.strictEqual(s.get(off.id).enabled, false);
    ok('enabled() is what the tick walks; a paused schedule is kept, not deleted');
}

{
    // A gate is either whole or absent — a half-specified one that silently
    // never matches would be worse than no gate at all.
    const s = fresh();
    const noRef = s.create({ cwd: '/a', prompt: 'p', cron: '0 2 * * *',
        gate: { kind: 'git-commits' } });
    assert.strictEqual(noRef.gate, null, 'a gate with no ref is no gate');

    const unknown = s.create({ cwd: '/a', prompt: 'p', cron: '0 2 * * *',
        gate: { kind: 'phase-of-moon', ref: 'x' } });
    assert.strictEqual(unknown.gate, null, 'and an unknown kind is refused, not stored');

    const off = s.create({ cwd: '/a', prompt: 'p', cron: '0 2 * * *',
        gate: { kind: 'git-commits', ref: 'main', fetch: false } });
    assert.deepStrictEqual(off.gate, { kind: 'git-commits', ref: 'main', fetch: false },
        'fetch:false is honoured, unlike a missing fetch which defaults on');

    // And it can be cleared by patching it away.
    assert.strictEqual(s.update(off.id, { gate: null }).gate, null);
    ok('a gate is stored whole or not at all');
}

{
    const s = fresh();
    for (let i = 0; i < MAX_SCHEDULES; i++) {
        assert.ok(s.create({ cwd: '/a', prompt: `n${i}`, cron: '0 2 * * *' }),
            `schedule ${i} was made`);
    }
    assert.strictEqual(s.list().length, MAX_SCHEDULES);
    assert.strictEqual(s.create({ cwd: '/a', prompt: 'one too many', cron: '0 2 * * *' }), null,
        'the cap returns null, which the route turns into a 409');
    assert.strictEqual(s.list().length, MAX_SCHEDULES, 'and nothing was stored');

    s.remove(s.list()[0].id);
    assert.ok(s.create({ cwd: '/a', prompt: 'room again', cron: '0 2 * * *' }));
    ok(`the ${MAX_SCHEDULES}-schedule cap refuses the next one, and lifts when one is deleted`);
}

// --- the pull-request gate -----------------------------------------------

/** A gh PR as `pulls.js` normalises one, with only the fields the gate reads. */
const pr = (number, over = {}) => ({
    number,
    repo: 'o/r',
    headSha: `sha${number}`,
    draft: false,
    updatedAt: `2026-08-2${number}T00:00:00Z`,
    ...over,
});

{
    // A gate is stored whole or not at all, and the second kind has its own
    // defaults rather than borrowing the first kind's.
    const s = fresh();
    const row = s.create({
        cwd: '/a', prompt: 'p', cron: '0 2 * * *',
        gate: { kind: 'open-prs' },
    });
    assert.deepStrictEqual(row.gate, { kind: 'open-prs', includeDrafts: true, post: true },
        'drafts and posting both default on');

    const off = s.create({
        cwd: '/a', prompt: 'p', cron: '0 2 * * *',
        gate: { kind: 'open-prs', includeDrafts: false, post: false },
    });
    assert.deepStrictEqual(off.gate,
        { kind: 'open-prs', includeDrafts: false, post: false },
        'and both can be turned off');

    // The first kind is untouched by the second existing.
    const branch = s.create({
        cwd: '/a', prompt: 'p', cron: '0 2 * * *',
        gate: { kind: 'git-commits', ref: 'origin/main' },
    });
    assert.deepStrictEqual(branch.gate,
        { kind: 'git-commits', ref: 'origin/main', fetch: true });

    // An unknown kind is still refused rather than stored.
    assert.strictEqual(s.create({
        cwd: '/a', prompt: 'p', cron: '0 2 * * *',
        gate: { kind: 'phase-of-moon' },
    }).gate, null);
    ok('the open-prs gate, its defaults, and the branch gate still intact');
}

{
    // What the batch actually is. This is the function that decides whether a
    // review happens at all, so both directions matter.
    const reviewed = {
        'o/r#1': { sha: 'sha1', at: 1 },     // reviewed at its current head
        'o/r#2': { sha: 'older', at: 2 },    // reviewed, but it has moved since
    };
    const pulls = [pr(1), pr(2), pr(3)];

    assert.deepStrictEqual(
        unreviewedPulls(pulls, reviewed).map(p => p.number), [3, 2],
        'a PR at a head we have seen is done; one that moved is owed again');

    // Newest-updated first, so a backlog is worked through in the order a person
    // would care about.
    assert.deepStrictEqual(
        unreviewedPulls([pr(1, { headSha: 'x' }), pr(3), pr(2, { headSha: 'y' })], {})
            .map(p => p.number), [3, 2, 1]);

    // Drafts, both ways.
    const withDraft = [pr(1, { draft: true }), pr(2)];
    assert.deepStrictEqual(unreviewedPulls(withDraft, {}).map(p => p.number), [2, 1]);
    assert.deepStrictEqual(
        unreviewedPulls(withDraft, {}, { includeDrafts: false }).map(p => p.number), [2],
        'a draft is skipped when the schedule says so');

    // A PR gh could not give a head SHA for is skipped rather than reviewed
    // against nothing — there is no range to build without it.
    assert.deepStrictEqual(
        unreviewedPulls([pr(1, { headSha: null }), pr(2)], {}).map(p => p.number), [2]);

    assert.deepStrictEqual(unreviewedPulls([], {}), []);
    assert.deepStrictEqual(unreviewedPulls(null, {}), []);
    ok('unreviewedPulls keys on the head SHA, honours drafts, and skips the unusable');
}

{
    // Pruning is what bounds the map, and it must only ever touch this repo.
    const reviewed = {
        'o/r#1': { sha: 'a', at: 1 },
        'o/r#9': { sha: 'b', at: 2 },     // merged since — should go
        'other/repo#5': { sha: 'c', at: 3 },  // not ours to judge
    };
    const { reviewed: kept, dropped } = pruneReviews(reviewed, 'o/r', [1, 2, 3]);
    assert.deepStrictEqual(dropped, ['o/r#9']);
    assert.deepStrictEqual(Object.keys(kept).sort(), ['o/r#1', 'other/repo#5'],
        'another repo’s entries survive a prune of this one');

    // Nothing open means everything for that repo goes — which is why the caller
    // must never call this on a failed list. Pinned here so the shape of that
    // mistake is at least visible in the test file.
    assert.deepStrictEqual(
        Object.keys(pruneReviews(reviewed, 'o/r', []).reviewed), ['other/repo#5']);
    ok('pruneReviews drops settled PRs and leaves other repos alone');
}

{
    // The backstop for a repository that stops being listable at all.
    const many = {};
    for (let i = 0; i < MAX_REVIEWED + 10; i++) many[`o/r#${i}`] = { sha: 's', at: i };
    const { reviewed, dropped } = capReviews(many);
    assert.strictEqual(Object.keys(reviewed).length, MAX_REVIEWED);
    assert.strictEqual(dropped.length, 10);
    assert.deepStrictEqual(dropped, Array.from({ length: 10 }, (_, i) => `o/r#${i}`),
        'oldest by `at` go first, which is why the entry carries a timestamp');
    // Under the cap it is a no-op, and the same object comes back.
    const few = { 'o/r#1': { sha: 's', at: 1 } };
    assert.strictEqual(capReviews(few).reviewed, few);
    ok(`capReviews evicts oldest-first past ${MAX_REVIEWED}`);
}

{
    // The reviewed map through the store: written at start, patched at
    // completion, and surviving a reload.
    const s = fresh();
    const row = s.create({
        cwd: '/a', prompt: 'p', cron: '0 2 * * *',
        gate: { kind: 'open-prs' },
    });
    const key = reviewKey('o/r', 12);
    assert.strictEqual(reviewKey('o/r', 12), 'o/r#12');

    // At session start: the SHA and the session, nothing else known yet.
    s.noteReview(row.id, key, { sha: 'abc', sessionId: 'sess-1' });
    let e = s.get(row.id).reviewed[key];
    assert.strictEqual(e.sha, 'abc');
    assert.strictEqual(e.sessionId, 'sess-1');
    assert.strictEqual(e.outcome, null);
    assert.ok(e.at > 0, 'stamped, so capReviews has something to sort on');

    // At completion: a patch, so the SHA and session are left alone.
    s.noteReview(row.id, key, { outcome: 'CONCERNS', posted: 'ok' });
    e = s.get(row.id).reviewed[key];
    assert.strictEqual(e.sha, 'abc', 'a patch does not clear what it omits');
    assert.strictEqual(e.sessionId, 'sess-1');
    assert.strictEqual(e.outcome, 'CONCERNS');
    assert.strictEqual(e.posted, 'ok');

    s.flush();
    assert.strictEqual(new Schedules().get(row.id).reviewed[key].outcome, 'CONCERNS',
        'and it survives a reload');

    // An entry with no usable sha is refused rather than stored as a hole that
    // would read as "reviewed" and stop the PR ever being looked at.
    s.noteReview(row.id, 'o/r#99', { sessionId: 'sess-2' });
    assert.strictEqual(s.get(row.id).reviewed['o/r#99'], undefined);
    ok('noteReview writes at start, patches at completion, and refuses a holed entry');
}

{
    // noteReview merges over the file rather than over its own snapshot — the
    // difference between losing a race and silently dropping another bridge's
    // entries, which for this map means a duplicate review and a duplicate
    // comment on somebody's pull request.
    const a = fresh();
    const row = a.create({
        cwd: '/a', prompt: 'p', cron: '0 2 * * *', gate: { kind: 'open-prs' },
    });
    a.noteReview(row.id, 'o/r#1', { sha: 'one' });
    a.flush();

    const b = new Schedules();
    b.noteReview(row.id, 'o/r#2', { sha: 'two' });

    // `a` has never seen #2, and writing must not lose it.
    a.noteReview(row.id, 'o/r#3', { sha: 'three' });
    const onDisk = new Schedules().get(row.id).reviewed;
    assert.deepStrictEqual(Object.keys(onDisk).sort(), ['o/r#1', 'o/r#2', 'o/r#3'],
        'both bridges’ entries survive');
    ok('noteReview merges per key over the file, not over its own snapshot');
}

{
    // pruneReviewed on the store, and the sweep window.
    const s = fresh();
    const row = s.create({
        cwd: '/a', prompt: 'p', cron: '0 2 * * *', gate: { kind: 'open-prs' },
    });
    s.noteReview(row.id, 'o/r#1', { sha: 'a' });
    s.noteReview(row.id, 'o/r#2', { sha: 'b' });

    const { dropped } = s.pruneReviewed(row.id, 'o/r', [1]);
    assert.deepStrictEqual(dropped, ['o/r#2']);
    assert.deepStrictEqual(Object.keys(s.get(row.id).reviewed), ['o/r#1']);

    // The window a slot opens.
    assert.strictEqual(s.get(row.id).sweepUntil, null);

    // **A window is a budget for doing the work, so it never opens already shut.**
    // Measured from the slot, a caught-up run would be born expired: the catch-up
    // cap is twelve hours and the window is thirty minutes, so a bridge starting at
    // 09:00 on a 02:00 slot would open a window that closed at 02:30 — and the
    // drain pass in that same tick would close it and shout that nothing had been
    // reviewed. Which is true, and its own fault.
    const stale = s.openSweep(row.id, 5000, 60_000);
    assert.strictEqual(stale.sweepSlotAt, 5000, 'the slot is recorded as it was');
    assert.ok(stale.sweepUntil > Date.now(),
        'but the window runs from now, so a caught-up slot still gets its full budget');

    // A slot in the present measures from the slot, so an on-time run is not given
    // extra time by the arithmetic.
    const now = Date.now() + 5_000;
    const fresh2 = s.openSweep(row.id, now, 60_000);
    assert.strictEqual(fresh2.sweepUntil, now + 60_000);

    // Closing it says why, when there is a why.
    const closed = s.closeSweep(row.id, {
        skipReason: 'sweep-expired', error: '2 pull request(s) were not reviewed',
    });
    assert.strictEqual(closed.sweepUntil, null);
    assert.strictEqual(closed.sweepSlotAt, null);
    assert.strictEqual(closed.lastSkipReason, 'sweep-expired');
    assert.ok(closed.lastError.includes('not reviewed'));

    // And a clean close says nothing, leaving the last real outcome in place.
    s.openSweep(row.id, 9000, 60_000);
    const quiet = s.closeSweep(row.id);
    assert.strictEqual(quiet.sweepUntil, null);
    assert.strictEqual(quiet.lastSkipReason, 'sweep-expired', 'unchanged, not cleared');
    ok('pruneReviewed on the store, and the sweep window opening and closing');
}

{
    // The PR placeholders, and the rule that keeps them from damaging an
    // ordinary schedule's prose.
    const facts = {
        head: 'a'.repeat(40),
        since: 'b'.repeat(40),
        count: 3,
        pr: {
            number: 42, url: 'https://github.com/o/r/pull/42', title: 'Fix the thing',
            branch: 'worktree-fix', base: 'replit-dev', author: 'someone', repo: 'o/r',
        },
    };
    assert.strictEqual(
        fillPrompt('#{{pr}} "{{prTitle}}" {{prBranch}}->{{prBase}} by {{prAuthor}} in {{repo}}',
            facts),
        '#42 "Fix the thing" worktree-fix->replit-dev by someone in o/r');
    assert.strictEqual(fillPrompt('{{prUrl}}', facts), 'https://github.com/o/r/pull/42');
    // The range still means the range.
    assert.strictEqual(fillPrompt('{{range}}', facts),
        `${'b'.repeat(12)}..${'a'.repeat(12)}`);
    // A base branch is not a SHA and must not be shortened.
    assert.strictEqual(
        fillPrompt('{{prBase}}', { pr: { base: 'a-very-long-branch-name-indeed' } }),
        'a-very-long-branch-name-indeed');

    // **The rule.** On a run that is not about a PR, these keys are unknown and
    // so are left verbatim — not blanked. A branch schedule whose prose happens
    // to contain "{{pr}}" must not silently lose it.
    assert.strictEqual(fillPrompt('see {{pr}} and {{repo}}', { head: 'c'.repeat(40) }),
        'see {{pr}} and {{repo}}');
    ok('PR placeholders fill on a PR run and stay verbatim on one that is not');
}

// --- which schedule started a session ------------------------------------
//
// The rail groups scheduled runs into their own section, so `forSession` is
// what decides whether a row is in it. Three arms, and the two fallbacks are
// the ones worth pinning: they exist because the run store was added long after
// schedules were, so every session already on disk predates it and would
// otherwise be invisible to the grouping forever.

{
    assert.ok(RUNS_FILE.startsWith(home),
        `refusing to run: RUNS_FILE is ${RUNS_FILE}, outside the throwaway ${home}`);

    const s = fresh();
    const row = s.create({
        cwd: '/proj', prompt: '/adversarial-reviewer --diff {{range}}\n\nReview {{count}}.',
        cron: '0 2 * * *', title: 'nightly review',
    });

    // 1. The run store: exact, and what every run from now on gets.
    s.rememberRun('sess-store', row.id);
    assert.deepStrictEqual(s.forSession({ sessionId: 'sess-store', cwd: '/proj' }),
        { id: row.id, title: 'nightly review' });

    // 2. lastSessionId, which `note` writes anyway — the newest run of a
    //    schedule that existed before any of this did.
    s.note(row.id, { sessionId: 'sess-last' });
    assert.strictEqual(s.forSession({ sessionId: 'sess-last' }).id, row.id);

    // 3. The prompt head. This is the arm that recovers history: an older run,
    //    in the schedule's directory, whose first prompt starts with the literal
    //    part of the schedule's own prompt.
    const old = { sessionId: 'sess-old', cwd: '/proj',
        firstPrompt: '/adversarial-reviewer --diff abc..def\n\nReview 3.' };
    assert.strictEqual(s.forSession(old).id, row.id, 'the prompt head matches');

    // A worktree is still the schedule's own work.
    assert.strictEqual(s.forSession({ ...old, sessionId: 'sess-wt',
        cwd: '/proj/.claude/worktrees/x' }).id, row.id);

    // **The near misses.** Right prompt, wrong directory; and right directory,
    // a different command. Neither is this schedule's, and a section that
    // swept up either would be worse than no section.
    assert.strictEqual(s.forSession({ ...old, sessionId: 'sess-elsewhere', cwd: '/other' }),
        null, 'a matching prompt outside the schedule directory is not its run');
    assert.strictEqual(s.forSession({ sessionId: 'sess-other-cmd', cwd: '/proj',
        firstPrompt: '/code-review --diff abc..def' }), null);
    assert.strictEqual(s.forSession({ sessionId: 'sess-prose', cwd: '/proj',
        firstPrompt: 'have a look at the auth module' }), null);
    assert.strictEqual(s.forSession({ sessionId: 'sess-none' }), null,
        'no cwd and no prompt cannot match by prompt');

    // A prompt that is all placeholder has no head worth matching on — it would
    // claim every session in the directory.
    assert.strictEqual(promptPrefix('{{range}}'), null);
    assert.strictEqual(promptPrefix('/adversarial-reviewer --diff {{range}} x'),
        '/adversarial-reviewer --diff ');

    ok('forSession finds a run by the store, by lastSessionId, and by the prompt head');
}

{
    const s = fresh();
    const row = s.create({ cwd: '/proj', prompt: 'a'.repeat(30), cron: '0 2 * * *' });
    s.rememberRun('sess-1', row.id);
    // Both stores, because they debounce separately and a run whose schedule
    // row has not landed is deliberately not attributed to it.
    s.flush();
    s.runs.flush();

    // A second store over the same file is a second bridge, or this one after a
    // restart — which is the whole reason the run store is on disk rather than
    // in the Map scheduler.js keeps.
    assert.strictEqual(new Schedules().forSession({ sessionId: 'sess-1' }).id, row.id,
        'the link survives a restart');

    // Deleting the schedule takes the grouping with it. The session keeps its
    // transcript and stays in the rail; what it loses is a card to open.
    s.remove(row.id);
    s.flush();
    s.runs.flush();
    assert.strictEqual(s.forSession({ sessionId: 'sess-1' }), null);
    assert.strictEqual(new Schedules().forSession({ sessionId: 'sess-1' }), null,
        'and the deletion reaches disk rather than coming back on the next read');

    ok('a run link survives a restart, and a deleted schedule prunes its runs');
}

{
    // The name a scheduled session is titled after. `title` is nullable — the
    // card falls back to the first line of the prompt — so there has to be one
    // answer, and this is it.
    assert.strictEqual(scheduleTitle({ title: 'nightly', prompt: 'x' }), 'nightly');
    assert.strictEqual(scheduleTitle({ title: null, prompt: '/review --diff x\nmore' }),
        '/review --diff x');
    assert.strictEqual(scheduleTitle({ title: null, prompt: '\n\n  spaced  \n' }), 'spaced');
    assert.strictEqual(scheduleTitle({ title: null, prompt: '' }), 'a schedule');
    ok('scheduleTitle falls back through the prompt to a name that is never empty');
}

{
    // A moment as a one-time schedule, for callers with a date rather than an
    // expression (schedule_session in bridge/mcp.js). The round trip through
    // nextSlot is the whole check, so each refusal below is a different way of
    // failing it.
    const now = at(2026, 9, 24, 12, 0);

    const d = cronForDate('2026-09-25T09:00', now);
    assert.deepStrictEqual(d, { cron: '0 9 25 9 *', once: true, at: at(2026, 9, 25, 9, 0) });
    assert.strictEqual(nextSlot(parseCron(d.cron), now), d.at, 'the cron names that minute');

    // Seconds are dropped rather than refused — a cron has no second field.
    assert.strictEqual(cronForDate('2026-09-25T09:00:42', now).cron, '0 9 25 9 *');
    // A Date and epoch ms are the same moment.
    assert.strictEqual(cronForDate(new Date(at(2026, 10, 1, 7, 5)), now).cron, '5 7 1 10 *');
    assert.strictEqual(cronForDate(at(2026, 10, 1, 7, 5), now).cron, '5 7 1 10 *');
    // Across a year end, which is where a month written 0-based goes wrong.
    assert.strictEqual(cronForDate('2027-01-01T00:30', now).cron, '30 0 1 1 *');

    assert.match(cronForDate('2026-09-24T11:59', now).error, /in the past/);
    assert.match(cronForDate('2026-09-24T12:00', now).error, /in the past/, 'now is not ahead');
    assert.match(cronForDate('2027-10-01T09:00', now).error, /more than a year/,
        'a year out would fire at the first occurrence instead');
    assert.match(cronForDate('2026-09-25', now).error, /no time of day/,
        'a bare date is not silently midnight UTC');
    assert.match(cronForDate('soon', now).error, /cannot read/);
    assert.match(cronForDate(null, now).error, /cannot read/);

    // Just past a spring-forward gap still works: 03:30 exists on that day in
    // every zone that has one. Not the gap itself — what a zone does with a
    // minute that does not exist is its own business.
    const spring = cronForDate('2027-03-14T03:30', at(2027, 3, 1));
    assert.ok(!spring.error, spring.error);
    ok('cronForDate makes a dated one-time cron, and refuses past, far and ambiguous dates');
}

{
    // Who made a schedule: stored at create, survives a reload, and a PATCH
    // cannot rewrite it — it is history, not configuration.
    const s = fresh();
    const row = s.create({
        cwd: '/a', prompt: 'p', cron: '0 9 25 9 *', once: true,
        createdBy: { sessionId: 'sess-a', title: 'Port it', extra: 'dropped' },
    });
    assert.deepStrictEqual(row.createdBy, { sessionId: 'sess-a', title: 'Port it' });
    s.flush();
    assert.deepStrictEqual(new Schedules().get(row.id).createdBy,
        { sessionId: 'sess-a', title: 'Port it' }, 'survives a reload');

    const patched = s.update(row.id, { createdBy: { sessionId: 'other' }, title: 't' });
    assert.strictEqual(patched.createdBy.sessionId, 'sess-a', 'a PATCH cannot rewrite it');

    const plain = s.create({ cwd: '/a', prompt: 'p', cron: '0 2 * * *' });
    assert.strictEqual(plain.createdBy, null, 'absent is null, not missing');
    assert.strictEqual(s.create({ cwd: '/a', prompt: 'p', cron: '0 2 * * *',
        createdBy: { title: 'no id' } }).createdBy, null, 'no session id, no provenance');
    ok('createdBy is kept through clean(), a reload and a PATCH');
}

{
    // A run's budget (bridge/budget.js): kept through create, a reload and a
    // PATCH; cleared by null; anything malformed is dropped rather than stored.
    const s = fresh();
    const row = s.create({ cwd: '/a', prompt: 'p', cron: '0 2 * * *', budget: { usd: 5, junk: 1 } });
    assert.deepStrictEqual(row.budget, { usd: 5 });
    s.flush();
    assert.deepStrictEqual(new Schedules().get(row.id).budget, { usd: 5 }, 'survives a reload');
    assert.deepStrictEqual(s.update(row.id, { budget: { tokens: 1000 } }).budget, { tokens: 1000 });
    assert.strictEqual(s.update(row.id, { title: 'x' }).budget.tokens, 1000, 'an unrelated PATCH keeps it');
    assert.strictEqual(s.update(row.id, { budget: null }).budget, null);
    assert.strictEqual(s.create({ cwd: '/a', prompt: 'p', cron: '0 2 * * *' }).budget, null, 'absent is null');
    assert.strictEqual(s.create({ cwd: '/a', prompt: 'p', cron: '0 2 * * *', budget: { usd: -3 } }).budget,
        null, 'a bad one is not stored');

    // The route's validation: shape, and the unit its runtime is measured in.
    const { scheduleFields } = require('../bridge/scheduler');
    const who = { remote: false };
    assert.deepStrictEqual(scheduleFields({ budget: { usd: 2 } }, who, { partial: true }).fields.budget, { usd: 2 });
    assert.strictEqual(scheduleFields({ budget: null }, who, { partial: true }).fields.budget, null);
    assert.match(scheduleFields({ budget: { usd: 0 } }, who, { partial: true }).error, /usd/);
    assert.match(scheduleFields({ budget: { usd: 2 }, runtime: 'codex' }, who, { partial: true }).error, /tokens/);
    assert.ok(!scheduleFields({ budget: { tokens: 9 }, runtime: 'codex' }, who, { partial: true }).error);
    ok('a schedule budget is stored, cleared, and refused when it does not fit the runtime');
}

fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} groups passed`);
