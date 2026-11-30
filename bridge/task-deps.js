'use strict';

// Which suggested tasks wait on which, and what a started task is told.
//
// A `suggest_session` call can name the tasks it waits on (`blockedBy`) and the
// checks that say it is done (`acceptance`). Both are arguments of the call, so
// they live in the transcript beside the prompt, which is the rule
// bridge/suggestions.js states: the offer is the tool call, and the only thing
// this app stores is what you decided about it. Nothing here is stored either.
// Whether a task is blocked is worked out each time the list is read, from the
// offers and the decisions together.
//
// **Only `completed` resolves a blocker.** `open`, `started`, `dismissed` and a
// ref nothing answers to (`missing`) all keep the dependent waiting, and each is
// named as what it is. "Ready" is a promise that the work this task builds on
// exists. A dismissed blocker is work somebody decided not to do, and a missing
// one cannot be checked: its conversation was deleted, or the ref was a typo.
// Those are the cases a person should look at, not ones an agent working down
// `find_tasks ready` should quietly build on. The wait is never silent: the card
// says what it is waiting on, and `force` / Start anyway is one step out.
//
// **A cycle is shown, not refused.** Refusing at filing time cannot work: a
// refused call is still a `tool_use` in the transcript, and the board is built
// from those, so the card would be there anyway. It also cannot happen through
// ordinary filing — a call can only name tasks that already exist — so a cycle
// means a hand-edited or forged ref. Every member of one is blocked already
// (each waits on another open member); `cycle` says why it will never clear.
//
// A leaf with no requires: bridge/mcp.js, which every `claude` this app starts
// spawns, loads it to build a subagent's prompt.

/** Caps on what the call carries. Trimmed rather than refused, like a note. */
const MAX_ITEMS = 20;
const MAX_CRITERION = 300;
const MAX_REF = 200;

/** A list of short strings off a tool call: trimmed, empties dropped, capped. */
function cleanList(v, maxLen) {
    if (!Array.isArray(v)) return [];
    const out = [];
    for (const x of v) {
        if (typeof x !== 'string') continue;
        const s = x.trim();
        if (s) out.push(s.slice(0, maxLen));
        if (out.length >= MAX_ITEMS) break;
    }
    return out;
}

const cleanAcceptance = (v) => cleanList(v, MAX_CRITERION);
const cleanBlockedBy = (v) => cleanList(v, MAX_REF);

/**
 * A ref as filed, made whole: `<sessionId>:<toolUseId>` passes through, and a
 * bare tool-use id means a task filed by the same session as the one naming it.
 */
function resolveRef(raw, sourceSessionId) {
    const s = typeof raw === 'string' ? raw.trim() : '';
    if (!s) return null;
    if (s.includes(':')) return s;
    return sourceSessionId ? `${sourceSessionId}:${s}` : null;
}

const refOf = (row) => `${row.sessionId}:${row.id}`;

/**
 * Add the dependency fields to every row, in place, and return them.
 *
 * `rows` must be every task there is, not a filtered page: a blocker in another
 * session, an archived one, or one with a status the caller filtered out still
 * has to answer for its dependents.
 *
 *   blockers   [{task, title, status}] — each blocker, `status` "missing" when no
 *              row answers to it
 *   waitingOn  [ref] — the blockers that are not completed
 *   blocked    whether waitingOn is non-empty
 *   cycle      [ref] of the cycle this task is part of, or null
 */
function annotate(rows) {
    const byRef = new Map();
    for (const r of rows) byRef.set(refOf(r), r);

    const edges = new Map();
    for (const r of rows) {
        const refs = [];
        for (const raw of r.blockedBy || []) {
            const ref = resolveRef(raw, r.sessionId);
            if (ref && !refs.includes(ref)) refs.push(ref);
        }
        edges.set(refOf(r), refs);
    }

    const cycles = findCycles(edges);

    for (const r of rows) {
        const blockers = edges.get(refOf(r)).map((ref) => {
            const b = byRef.get(ref);
            return b
                ? { task: ref, title: b.title || null, status: b.status || 'open', note: b.note || null }
                : { task: ref, title: null, status: 'missing', note: null };
        });
        r.blockers = blockers;
        r.waitingOn = blockers.filter(b => b.status !== 'completed').map(b => b.task);
        r.blocked = r.waitingOn.length > 0;
        r.cycle = cycles.get(refOf(r)) || null;
    }
    return rows;
}

/**
 * Every node that is on a cycle, mapped to the members of its cycle.
 *
 * Tarjan's strongly connected components, iterative so a long chain cannot run
 * the stack out. A component of more than one node is a cycle, and so is one
 * node naming itself.
 */
function findCycles(edges) {
    const index = new Map();
    const low = new Map();
    const onStack = new Set();
    const stack = [];
    const out = new Map();
    let next = 0;

    for (const start of edges.keys()) {
        if (index.has(start)) continue;
        const work = [{ v: start, i: 0 }];
        index.set(start, next); low.set(start, next); next++;
        stack.push(start); onStack.add(start);
        while (work.length) {
            const top = work[work.length - 1];
            const succ = edges.get(top.v) || [];
            if (top.i < succ.length) {
                const w = succ[top.i++];
                if (!edges.has(w)) continue;            // a missing blocker
                if (!index.has(w)) {
                    index.set(w, next); low.set(w, next); next++;
                    stack.push(w); onStack.add(w);
                    work.push({ v: w, i: 0 });
                } else if (onStack.has(w)) {
                    low.set(top.v, Math.min(low.get(top.v), index.get(w)));
                }
                continue;
            }
            work.pop();
            if (work.length) {
                const parent = work[work.length - 1].v;
                low.set(parent, Math.min(low.get(parent), low.get(top.v)));
            }
            if (low.get(top.v) !== index.get(top.v)) continue;
            const comp = [];
            let w;
            do { w = stack.pop(); onStack.delete(w); comp.push(w); } while (w !== top.v);
            const selfLoop = comp.length === 1 && (edges.get(comp[0]) || []).includes(comp[0]);
            if (comp.length > 1 || selfLoop) {
                comp.reverse();
                for (const n of comp) out.set(n, comp);
            }
        }
    }
    return out;
}

/** Why a blocked task is not ready, in one sentence a model or a person can act on. */
function blockedWords(task) {
    if (task.cycle) {
        return `that task is in a dependency cycle (${task.cycle.join(' → ')} → ${task.cycle[0]}), `
            + 'so it can never become ready — dismiss one of them, or pass force: true to start it anyway';
    }
    const waiting = (task.blockers || []).filter(b => b.status !== 'completed');
    const named = waiting.map(b => (b.status === 'missing'
        ? `a task TGXCode cannot find (${b.task})`
        : `"${b.title || 'untitled'}" (${b.task}, ${b.status})`));
    return `that task is waiting on ${named.join(' and ')} — finish ${waiting.length === 1 ? 'it' : 'them'} `
        + 'first, or pass force: true to start it anyway';
}

/**
 * The first message a started task's session gets: the prompt as filed, then
 * where its prerequisites landed, then the acceptance checklist, then whatever
 * the starter added. Each part only when there is something to say.
 */
function taskPrompt(task, extra = '') {
    const parts = [String(task.prompt || '').trim()];
    const blockers = task.blockers || [];
    if (blockers.length) {
        const lines = blockers.map((b) => {
            const name = b.title || b.task;
            if (b.status === 'missing') return `- ${b.task} — no longer exists`;
            return `- ${name} — ${b.status}${b.note ? `: ${b.note}` : ''}`;
        });
        parts.push(['## Depends on', '', 'This task was filed to follow these:', '', ...lines].join('\n'));
    }
    const acceptance = task.acceptance || [];
    if (acceptance.length) parts.push(acceptanceSection(acceptance));
    const more = typeof extra === 'string' ? extra.trim() : '';
    let out = parts.join('\n\n');
    if (more) out += `\n\n---\n\n${more}`;
    return out;
}

/** The checklist, alone. web/transcript/suggestions.js mirrors this for Edit first. */
function acceptanceSection(acceptance) {
    return [
        '## Acceptance criteria',
        '',
        'The task is done when every item below holds. Check each one before you finish, '
            + 'and say in your final message how each is met.',
        '',
        ...acceptance.map(a => `- [ ] ${a}`),
    ].join('\n');
}

module.exports = {
    MAX_ITEMS, MAX_CRITERION, MAX_REF,
    cleanAcceptance, cleanBlockedBy, resolveRef, annotate, findCycles,
    blockedWords, taskPrompt, acceptanceSection,
};
