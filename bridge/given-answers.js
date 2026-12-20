'use strict';

// The answers this bridge gave to a question, for as long as the transcript
// does not hold them yet.
//
// In Code Mode a script calls AskUserQuestion like any other tool, and Claude
// Code writes the call's result — the answers — only when the *whole script*
// ends. Until then the transcript says the call finished ("Its result was not
// saved") and nothing else. A script that asks a question beside a subagent
// can run for minutes after you answered, and for all that time the question
// read as answered with nothing picked: on screen, after a refresh, and on the
// phone. That is what made people answer twice.
//
// The bridge sent those answers, so it knows them. The runner records them
// here as it answers; bridge/sessions.js lays them on the question's event (or
// on the patch that says it finished) on every read, and once a read finds
// the transcript's own answers the record has done its job and goes.
//
// Decided:
//
// - **Only on a finished call with no answers of its own.** `status: "ok"` and
//   no `result.answers`. A call still pending has not had the answer yet as far
//   as the transcript goes, and one that failed did not take it.
// - **In memory.** It matters for the life of one script. A bridge restarted in
//   the middle forgets, and the question shows its answers when the script ends,
//   which is what it did before this existed.
// - **Bounded,** oldest first, for answers whose call never reaches a read.

const MAX = 200;

const given = new Map();   // toolUseId -> {sessionId, result}

/**
 * Remember what a question was answered with. `answers` is the runner's list,
 * `[{question, answers: [string]}]`; it is kept keyed by question text, one
 * string per question, as Claude Code writes `toolUseResult.answers`.
 */
function record(sessionId, toolUseId, answers) {
    if (!sessionId || !toolUseId || !Array.isArray(answers) || !answers.length) return;
    const byText = {};
    for (const a of answers) {
        if (a && typeof a.question === 'string') byText[a.question] = (a.answers || []).join(', ');
    }
    if (!Object.keys(byText).length) return;
    const text = 'Answered: ' + Object.entries(byText).map(([q, a]) => `"${q}"="${a}"`).join(', ');
    given.delete(toolUseId);
    given.set(String(toolUseId), { sessionId, result: { text, answers: byText } });
    while (given.size > MAX) given.delete(given.keys().next().value);
}

/**
 * Lay the remembered answers on `events`, a read of `sessionId`. Returns the
 * same array; an event is changed in place only where it lacks answers.
 */
function merge(events, sessionId) {
    if (!given.size || !Array.isArray(events)) return events;
    for (const ev of events) {
        const id = ev && (ev.kind === 'tool' ? ev.id : ev.kind === 'tool-result' ? ev.toolId : null);
        if (!id) continue;
        const hit = given.get(id);
        if (!hit || hit.sessionId !== sessionId) continue;
        if (ev.result && ev.result.answers) { given.delete(id); continue; }
        if (ev.status !== 'ok') continue;
        ev.result = { ...(ev.result || {}), ...hit.result };
    }
    return events;
}

/** Forget everything; for tests. */
function clear() { given.clear(); }

module.exports = { record, merge, clear };
