'use strict';

// Whether a Code Mode session's script is running, read from its transcript.
//
// In Code Mode (experimental) the model calls one tool, `REPL`, with a script,
// and the script calls the real tools. stream-json shows those calls as ordinary
// tool starts and **never shows the script itself**: a script that has made no
// call yet — pure JavaScript, a `sleep`, a `searchTools` lookup — or that is
// between two calls, is silence on the stream, which the status line drew as
// Claude thinking. The transcript has the script: its `REPL` call is written as
// it starts and its result when it ends. So for each busy Code Mode session this
// reads the bytes appended since the last look and keeps the set of scripts that
// have started and not ended, and the runner says `Running script…` while one is
// open (Runner#noteScript).
//
// It also catches the one script result that needs saying out loud: Claude Code
// refusing a script in auto mode because a hook changed one of its calls
// (`isScriptHookRefusal`). The hook is TGXCode's secrets hook, and the user would
// otherwise see only an agent that stopped doing what it was asked.
//
// **Only lines that can matter are parsed.** A Code Mode transcript carries large
// bookkeeping lines (`api-request-blob`, attachments of tens of kilobytes), and
// this runs every second per busy session, so a line is tested with substrings
// first, as scanMeta does, and parsed only when it names a script or a script
// is waiting on it.
//
// **Where it starts reading.** The first look at a turn starts a little before
// the end of the file rather than at it, because the script may have started
// in the second before the first look; a script whose call is older than the
// turn is ignored, so one a killed process left open is not taken for running.
//
// The ends of a script, by mode:
//
//   ask modes   its `REPL` tool_result, once it finishes
//   auto mode   the tool_result is `(dispatched #N)` at once, and the end is
//               an `<event kind="repl-eval" eval="N" …>`, in a `poll_events`
//               attachment or, more often, in the result of the `Poll` call
//               waiting for it; until then it is still running

const fs = require('fs');

const { SCRIPT_TOOL, isScriptHookRefusal, parseScriptEvent, polledScriptEvents, isEventDelivery } =
    require('./runtimes/claude/transcript');

// The most read in one look. A turn writes a few kilobytes a second; a jump past
// this is a file replaced or a burst of bookkeeping, and the look skips to near
// the end rather than parse megabytes on the bridge's only thread.
const MAX_READ = 2 * 1024 * 1024;
// How far back the first look of a turn starts.
const FIRST_LOOK = 256 * 1024;
// A script call this much older than the turn's start is not this turn's.
const SLACK_MS = 5000;

const SCRIPT_FIELD = `"name":"${SCRIPT_TOOL}"`;

/**
 * Fold transcript entries into a watch state: scripts opened and closed, and
 * any hook refusal among the results. Pure, for the tests.
 *
 * @param {object[]} entries parsed transcript entries, in order
 * @param {{open: Map<string, number>, evals: Map<string, string>}} st
 *   `open` script id → when its call was written (ms); `evals` an auto-mode
 *   script's eval number → its id
 * @param {number} since ms; a script call written before this is ignored
 * @returns {string[]} the ids of scripts refused because a hook changed a call
 */
function fold(entries, st, since = 0) {
    const refused = [];
    const ended = (ev) => {
        const id = ev && st.evals.get(ev.evalId);
        if (!id) return;
        st.evals.delete(ev.evalId);
        st.open.delete(id);
        if (isScriptHookRefusal([ev.log, ev.error, ev.value].filter(Boolean).join('\n'))) refused.push(id);
    };
    for (const e of entries) {
        if (!e || e.isSidechain) continue;
        const content = e.message && Array.isArray(e.message.content) ? e.message.content : [];
        if (e.type === 'assistant' && !e.isVirtual) {
            for (const b of content) {
                if (!b || b.type !== 'tool_use' || b.name !== SCRIPT_TOOL || typeof b.id !== 'string') continue;
                const at = Date.parse(e.timestamp) || Date.now();
                if (at < since) continue;
                st.open.set(b.id, at);
            }
        } else if (e.type === 'user' && !e.isVirtual) {
            for (const b of content) {
                if (!b || b.type !== 'tool_result') continue;
                // A `Poll` result: the outputs of the scripts it waited for.
                if (st.evals.size && isEventDelivery(textOf(b.content))) {
                    for (const ev of polledScriptEvents(textOf(b.content))) ended(ev);
                    continue;
                }
                if (!st.open.has(b.tool_use_id)) continue;
                const r = e.toolUseResult && typeof e.toolUseResult === 'object' ? e.toolUseResult : {};
                if (r.asyncDispatched && r.evalId != null) {
                    st.evals.set(String(r.evalId), b.tool_use_id);
                    continue;
                }
                st.open.delete(b.tool_use_id);
                if (isScriptHookRefusal(textOf(b.content))) refused.push(b.tool_use_id);
            }
        } else if (e.type === 'attachment' && e.attachment && e.attachment.type === 'poll_events') {
            for (const env of e.attachment.envelopes || []) ended(parseScriptEvent(env));
        }
    }
    return refused;
}

function textOf(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.filter(c => c && c.type === 'text').map(c => c.text).join('\n');
}

/** Whether a raw line could open or close a script, given what is open. */
function mayMatter(line, st) {
    if (line.includes(SCRIPT_FIELD)) return true;
    if (line.includes('"poll_events"')) return st.evals.size > 0;
    if (st.evals.size && line.includes('authentic event nonces')) return true;
    if (!st.open.size || !line.includes('"tool_result"')) return false;
    for (const id of st.open.keys()) if (line.includes(id)) return true;
    return false;
}

/**
 * Fold the complete lines of `buf` into `st`, one at a time — a script's call
 * and its result can be in the same read, and whether the result matters
 * depends on the call before it. Returns the bytes that were whole lines and
 * the scripts refused.
 */
function foldBuffer(buf, st) {
    const refused = [];
    let start = 0;
    while (true) {
        const nl = buf.indexOf(0x0a, start);
        if (nl === -1) break;
        const line = buf.subarray(start, nl).toString('utf8');
        start = nl + 1;
        if (!mayMatter(line, st)) continue;
        let entry;
        // A line cut by where the first look started, or still being written.
        try { entry = JSON.parse(line); } catch { continue; }
        refused.push(...fold([entry], st, st.since));
    }
    return { consumed: start, refused };
}

class ScriptWatch {
    /**
     * @param {{fileOf: (sessionId: string) => string|null}} opts — the
     *   session's transcript path, or null while it has none yet
     */
    constructor({ fileOf }) {
        this.fileOf = fileOf;
        /** sessionId → {file, offset, since, open, evals} */
        this.states = new Map();
    }

    has(sessionId) { return this.states.has(sessionId); }

    drop(sessionId) { this.states.delete(sessionId); }

    /**
     * One look at a busy session. `busySince` is when its turn started (ms).
     *
     * @returns {{running: boolean, refused: string[]}}
     */
    poll(sessionId, busySince = Date.now()) {
        const file = this.fileOf(sessionId);
        if (!file) return { running: false, refused: [] };
        let size;
        try { size = fs.statSync(file).size; } catch { return { running: false, refused: [] }; }

        let st = this.states.get(sessionId);
        if (!st || st.file !== file || size < st.offset) {
            st = { file, offset: Math.max(0, size - FIRST_LOOK), since: (busySince || Date.now()) - SLACK_MS,
                open: new Map(), evals: new Map() };
            this.states.set(sessionId, st);
        }
        if (size - st.offset > MAX_READ) st.offset = size - FIRST_LOOK;

        let refused = [];
        if (size > st.offset) {
            const buf = Buffer.alloc(size - st.offset);
            let fd;
            try {
                fd = fs.openSync(file, 'r');
                fs.readSync(fd, buf, 0, buf.length, st.offset);
            } catch {
                return { running: st.open.size > 0, refused: [] };
            } finally {
                if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ }
            }
            const out = foldBuffer(buf, st);
            st.offset += out.consumed;
            refused = out.refused;
        }
        return { running: st.open.size > 0, refused };
    }
}

module.exports = { ScriptWatch, fold };
