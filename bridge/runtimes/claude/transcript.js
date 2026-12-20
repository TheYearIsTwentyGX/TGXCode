'use strict';

// The Claude transcript reader: Claude Code's on-disk transcripts, turned into
// something a conversation view can render.
//
// Layout of a project directory (~/.claude/projects/<escaped-cwd>/):
//
//   <session-id>.jsonl                     the transcript, one JSON object per line
//   <session-id>/tool-results/<id>.txt     tool output too large to inline
//   <session-id>/subagents/agent-<id>.jsonl        a subagent's own transcript
//   <session-id>/subagents/agent-<id>.meta.json    {agentType, description, toolUseId}
//
// The transcript interleaves conversation entries (`user`, `assistant`) with
// bookkeeping entries (`ai-title`, `mode`, `file-history-snapshot`, …). Only the
// former reach the UI; the latter feed session metadata.
//
// **This is one side of a seam.** It used to be the whole of bridge/transcript.js.
// It is the Claude half now, and bridge/transcript.js is what the rest of the
// bridge imports: it re-exports every name below, plus the parts that were never
// Claude's — where a directory is (bridge/places.js), the wrappers the bridge
// itself writes into a turn (bridge/envelopes.js), reading a JSONL file still
// being written (bridge/jsonl.js) — and `readerFor(runtime)` picks a reader.
//
// What a reader is, for a second runtime to match: `scanMeta(file)` gives the
// session list its row, and `buildEvents(entries, ctx)` gives the conversation
// view its events, in the **same event kinds** — `user`, `assistant`,
// `thinking`, `tool`, `tool-result`, `system`, `compact`, `agent-done` and the
// rest `web/` already draws — so that the UI renders a conversation without
// knowing which CLI wrote it. Everything else exported here is a helper a reader
// for another format may or may not have; READER in bridge/transcript.js lists
// the ones the seam promises.

const fs = require('fs');
const path = require('path');

const { parseLines } = require('../../jsonl');
const {
    isUnder, worktreeRootOf, branchOf, worktreeNameOf, projectRootOf, isCheckout,
} = require('../../places');
const {
    HANDOFF_TAG, ORCH_INBOX_TAG, ORCH_MESSAGE_TAG,
    isHandoff, parseHandoff, isOrchestratorInbox, parseOrchestratorInbox,
    isOrchestratorMessage, parseOrchestratorMessage, parseAttachmentNote,
} = require('../../envelopes');
const { describeTool } = require('./tools');
const { parseSuggestion } = require('../../mcp-calls');

// Entries that carry conversation content. Everything else is bookkeeping.
const CONTENT_TYPES = new Set(['user', 'assistant', 'system']);

// Bookkeeping entries we mine for session metadata, cheapest signal last.
const TITLE_TYPES = ['custom-title', 'agent-name', 'ai-title'];

// How many entries to parse looking for the launch cwd before giving up. The
// first conversation entry carries one, so the budget is only ever spent on a
// transcript that has none — where parsing every line of a file that runs to tens
// of megabytes, for a field that is not in it, would cost more than the whole scan.
const CWD_PARSE_LIMIT = 5;

// The cwd and branch Claude Code stamps on every entry. Both sit near the *end* of
// a line, after `message`, so a search from the front finds whatever a prompt or a
// tool result quoted first; the scan reads them with lastIndexOf instead.
const CWD_FIELD = '"cwd":"';

// How many pull requests to keep per session. A session raises one or two; this
// is only here so that a transcript which somehow names dozens cannot inflate
// every summary the session list sends.
const PR_LIMIT = 10;

// The permission mode a session was last seen in. Two entries state it and they
// mean slightly different things: a `permission-mode` line is the interactive UI
// being toggled, while the field on a prompt is the mode that turn actually ran
// under — the only one written for a session driven headless, as this app drives
// them. Neither supersedes the other, so the scan takes whichever comes last.
const PERM_FIELD = '"permissionMode":"';
// `default` is the CLI's name for the mode this app calls `manual`: ask about
// everything. Anything else unrecognised is left alone for the client to ignore.
const MODE_ALIASES = { default: 'manual' };

// ---------------------------------------------------------------------------
// Metadata scan (drives the session list)
// ---------------------------------------------------------------------------

/**
 * Extract list-level metadata from a transcript. Uses cheap substring tests to
 * avoid JSON.parse on the large `assistant`/`user` lines — with 700+ files and
 * 300MB of transcripts, parsing everything to count messages is the slow path.
 */
function scanMeta(filePath) {
    let text;
    try {
        text = fs.readFileSync(filePath, 'utf8');
    } catch {
        return null;
    }

    const meta = {
        sessionId: path.basename(filePath, '.jsonl'),
        cwd: null,
        gitBranch: null,
        version: null,
        sessionKind: null,
        title: null,
        titleSource: null,
        firstPrompt: null,
        lastPrompt: null,
        model: null,
        permissionMode: null,
        // Started in Code Mode (experimental): the CLI writes `{"type":
        // "repl-mode","replMode":true}` at the start and again with every append.
        // The flag bridge/server.js reads to resume it with the opt-in.
        codeMode: false,
        userMessages: 0,
        assistantMessages: 0,
        toolCalls: 0,
        // Messages from other Claude sessions. Counted separately from
        // userMessages and deliberately not added to it — see the skip below.
        // The count is what lets the bridge notice a new one arriving without
        // reading the file twice, and the last sender is what the row says.
        peerMessages: 0,
        lastPeerTs: null,
        lastPeerFrom: null,
        // Handoffs from another session, delivered through this bridge rather
        // than over Claude Code's own socket. Counted apart from both
        // userMessages and peerMessages: it is not a turn the user took, and it
        // is not the CLI's transport either. See HANDOFF_TAG.
        handoffs: 0,
        lastHandoffTs: null,
        lastHandoffFrom: null,
        firstTs: null,
        lastTs: null,
        lastUserTs: null,
        worktree: null,
        inWorktree: false,
        // When the last worktree-state entry was written, as an ISO timestamp, or
        // null if there is none. The entry has no timestamp of its own in every
        // build seen so far, so it borrows the latest one before it — the
        // EnterWorktree or ExitWorktree call that wrote it. What a bridge-side
        // override of the directory is measured against: a real move made after
        // the override supersedes it. See Orchestrators#cwdOverride.
        worktreeStateTs: null,
        prs: [],
        // The suggested follow-ups raised in here, in the order they were
        // raised. Collected on the way past for the same reason peerMessages is:
        // this is the only pass that reads every transcript, and a task is
        // otherwise findable only by parsing the one conversation you have open.
        //
        // These are a derived index, not a second copy — the tool call in the
        // transcript stays the only record of the offer, so a deleted session
        // takes its tasks with it. See docs/api.md GET /api/suggestions.
        suggestions: [],
        bytes: text.length,
    };

    const titles = {};
    const peerIds = new Set();
    let cwdTries = 0;

    // Where the session has been working, as evidence rather than a verdict. An
    // agent that makes its own worktree — `git worktree add` and a `cd` in Bash,
    // which the LTCDataPlus instructions used to recommend — writes no
    // worktree-state entry, so the only record of it is the cwd on every entry
    // that follows. Three kinds of evidence, each kept with the line it was on,
    // and the latest one wins after the loop:
    //
    //   inAt       the last entry recorded inside a worktree
    //   outAt      the last *prompt* recorded outside every worktree
    //   explicitAt the last worktree-state entry, which says it outright
    //
    // Only a prompt counts as leaving. The shell wanders mid-turn — into the main
    // checkout to find a file, into ~/.claude/plans — and comes back, and a row
    // that flipped to the checkout because the transcript happened to end on one
    // of those would be the bug this is here to fix, the other way round.
    const trail = { in: null, inAt: -1, outAt: -1, outCwd: null, explicitAt: -1 };
    let lineNo = -1;
    let lineCwd = null;
    let lineWorktree = null;

    for (const line of text.split('\n')) {
        lineNo++;
        if (!line) continue;

        // The cwd this entry was recorded in. Ahead of everything else because
        // attachments carry one too, and the classification below skips them.
        // The substring is only a candidate; a change is confirmed with a real
        // parse, and changes are rare, so nearly every line costs one lastIndexOf.
        if (line.includes(CWD_FIELD) && !line.includes('"isSidechain":true')) {
            const cand = lastField(line, 'cwd');
            if (cand !== lineCwd) {
                const o = safeParse(line);
                if (o && typeof o.cwd === 'string' && o.cwd !== lineCwd) {
                    lineCwd = o.cwd;
                    lineWorktree = worktreeRootOf(lineCwd);
                }
            }
            if (lineWorktree) {
                trail.inAt = lineNo;
                trail.in = { path: lineWorktree, branch: lastField(line, 'gitBranch') || null };
            }
        }

        // A message from another session, in either of the shapes peerOriginOf
        // describes. Ahead of the conversation classification because one of
        // those shapes is an `attachment`, which is bookkeeping by every other
        // measure and would never be looked at down there.
        //
        // Counted by distinct `msg_id` rather than by line: one message can reach
        // disk twice, and this count is what the bridge watches to decide that
        // something new arrived. Counting the same message twice would notify
        // twice. The gate is a substring so the parse only happens on the handful
        // of lines that could possibly be one.
        if (line.includes(PEER_ORIGIN_MARK)) {
            const parsed = safeParse(line);
            const o = peerOriginOf(parsed);
            if (o) {
                peerIds.add(o.msg_id || `${parsed.uuid || peerIds.size}`);
                meta.peerMessages = peerIds.size;
                const at = matchField(line, 'timestamp');
                if (at) meta.lastPeerTs = at;
                meta.lastPeerFrom = o.name || o.from || meta.lastPeerFrom;
            }
        }

        // A message you sent mid-turn that the turn folded in. It is a turn you
        // took, so it counts and it moves lastUserTs, but it is an `attachment` on
        // disk and would never reach the classification below. Counted only where
        // the line names the message it came from, or says a person sent it: an
        // older build also wrote a `user` entry for the same message, and those
        // attachments carry neither, so counting them would count it twice.
        if (line.includes('"queued_command"')) {
            const parsed = safeParse(line);
            const att = parsed && parsed.attachment;
            if (att && (att.source_uuid || (att.origin && att.origin.kind === 'human'))
                && foldedUserEntry(parsed)) {
                meta.userMessages++;
                if (parsed.timestamp) meta.lastUserTs = parsed.timestamp;
            }
        }

        // A handoff from another session. Here for the same reason as the block
        // above — it is what the bridge watches to notice one arriving — and one
        // line is one handoff, since this bridge wrote it and wrote it once.
        //
        // The gate is a substring and the parse is real, because the tag can
        // legitimately appear inside a message somebody quoted it into, and
        // parseHandoff is what knows the difference between a handoff and a
        // conversation about one.
        if (line.includes(HANDOFF_TAG)) {
            const parsed = safeParse(line);
            const h = parsed && parseHandoff(userText(parsed));
            if (h) {
                meta.handoffs++;
                const at = matchField(line, 'timestamp');
                if (at) meta.lastHandoffTs = at;
                meta.lastHandoffFrom = h.fromTitle || h.from || meta.lastHandoffFrom;
            }
        }

        // A suggested follow-up. Ahead of the classification below because that
        // block `continue`s, and this lives on an `assistant` line — the same
        // reason the peer block sits where it does.
        //
        // The gate is the tool-name suffix, so the parse only happens on the
        // handful of lines that could hold one. A line that merely quotes the
        // name — this repo's own transcripts discuss the tool — costs one parse
        // and yields nothing, because suggestionsIn checks the structure.
        if (line.includes(SUGGEST_TOOL_SUFFIX)) {
            for (const s of suggestionsIn(safeParse(line))) meta.suggestions.push(s);
        }

        // Cheap classification first. Conversation lines are the big ones and we
        // only need counts and timestamps from them.
        const isUser = line.includes('"type":"user"');
        const isAssistant = !isUser && line.includes('"type":"assistant"');

        if (isUser || isAssistant) {
            // Sidechain traffic lives in separate files, but guard anyway.
            if (line.includes('"isSidechain":true')) continue;

            const ts = matchField(line, 'timestamp');
            if (ts) {
                if (!meta.firstTs) meta.firstTs = ts;
                meta.lastTs = ts;
            }
            // The launch cwd is what pins a session to a project, and everything
            // below leans on it, so it is worth a real parse of one entry rather
            // than a substring test: matchField takes the first `"cwd":"` on the
            // line, which a message that quoted one would win.
            if (!meta.cwd && cwdTries < CWD_PARSE_LIMIT) {
                cwdTries++;
                const o = safeParse(line);
                if (o && o.cwd) meta.cwd = o.cwd;
            }
            // The latest, not the first: a session that started on one branch and
            // moved to another is on the second. Claude Code refreshes this field
            // lazily, so it can trail a move by hundreds of entries — which is why
            // a worktree's branch is read off disk below rather than from here.
            const branch = lastField(line, 'gitBranch');
            if (branch) meta.gitBranch = branch;
            if (!meta.version) meta.version = matchField(line, 'version');
            if (!meta.sessionKind) meta.sessionKind = matchField(line, 'sessionKind');

            if (isUser) {
                // A tool_result is mechanically a user message; don't count it as one.
                if (line.includes('"type":"tool_result"')) continue;
                // A message from another session is meta, and stays meta: it is
                // not a turn you took, so it must not reach userMessages or
                // lastUserTs, which the rail sorts on. It is counted above this
                // loop's classification instead, where both of its shapes land.
                if (line.includes('"isMeta":true')) continue;
                // Nor is a background task reporting in. Counting it would both
                // inflate the turn count and, because lastUserTs is what the
                // session list sorts on, let a finishing agent reorder the rail.
                // Worth a real parse rather than a substring test: the tag can
                // legitimately appear inside a message somebody quoted it into,
                // and these lines are rare enough that the cost never shows.
                if (line.includes(NOTIFICATION_TAG)) {
                    const parsed = safeParse(line);
                    if (parsed && isTaskNotification(userText(parsed))) continue;
                }
                // Nor is a handoff from another session, and this one is easy to
                // get wrong. A peer message stays out of both counts for free,
                // because Claude Code flags it `isMeta` and the skip above
                // catches it. A handoff arrives down stdin as an ordinary user
                // message with no such flag, so without this it counts as a turn
                // the user took *and* moves lastUserTs — which the rail sorts on,
                // so one agent handing work to another would quietly reorder the
                // session list. Same shape as the clause above, and a real parse
                // for the same reason.
                if (line.includes(HANDOFF_TAG)) {
                    const parsed = safeParse(line);
                    if (parsed && isHandoff(userText(parsed))) continue;
                }
                // The orchestrator's wrappers, for the same reason: a nudge
                // arrives every time a worker reports, and counting it would
                // pull the orchestrator to the top of the rail each time.
                if (line.includes(ORCH_INBOX_TAG) || line.includes(ORCH_MESSAGE_TAG)) {
                    const parsed = safeParse(line);
                    const t = parsed && userText(parsed);
                    if (t && (isOrchestratorInbox(t) || isOrchestratorMessage(t))) continue;
                }
                meta.userMessages++;
                // A prompt given outside every worktree: the one kind of entry
                // that says the session has come home. See `trail` above.
                if (lineCwd && !lineWorktree) {
                    trail.outAt = lineNo;
                    trail.outCwd = lineCwd;
                }
                // A real parse rather than matchField: the field sits after
                // `message` on the line, so a prompt that quoted one — this
                // app's own transcripts talk about permission modes — would win
                // the substring search. The gate keeps that cost off the many
                // prompt lines that carry no mode at all.
                if (line.includes(PERM_FIELD)) {
                    const parsed = safeParse(line);
                    if (parsed && typeof parsed.permissionMode === 'string') {
                        meta.permissionMode = modeName(parsed.permissionMode);
                    }
                }
                // When *you* last spoke. The session list sorts on this rather
                // than on file activity, so rows don't reshuffle every time an
                // agent writes a line.
                if (ts) meta.lastUserTs = ts;
                if (!meta.firstPrompt) {
                    const parsed = safeParse(line);
                    const t = parsed ? userText(parsed) : null;
                    if (t) meta.firstPrompt = commandText(t).slice(0, 400);
                }
            } else {
                // A Code Mode script's calls are filed as virtual assistant
                // entries after it: each is a tool call, none is a message. The
                // script itself (`REPL`, and the virtual `REPL` row a failed one
                // leaves) and `Poll`, which waits for one, are the machinery
                // around the calls and not calls of their own, so a script that
                // ran two commands counts two. See SCRIPT_TOOL.
                if (!line.includes('"isVirtual":true')) meta.assistantMessages++;
                if (line.includes('"type":"tool_use"') && !isScriptMachinery(line)) meta.toolCalls++;
                // Not from a row Claude Code made up: a Code Mode script's inner
                // calls are written as assistant entries of model `<synthetic>`,
                // and the label would read that for the rest of the session.
                const m = matchField(line, 'model');
                if (m && !isSyntheticModel(m)) meta.model = m;
            }
            continue;
        }

        if (line.includes('"type":"repl-mode"')) {
            const o = safeParse(line);
            if (o && o.type === 'repl-mode') meta.codeMode = o.replMode === true;
            continue;
        }

        // Small bookkeeping lines: parse them, they're cheap.
        if (line.includes('-title"') || line.includes('"type":"agent-name"')
            || line.includes('"type":"last-prompt"') || line.includes('"type":"worktree-state"')
            || line.includes('"type":"pr-link"') || line.includes('"type":"permission-mode"')) {
            const o = safeParse(line);
            if (!o) continue;
            switch (o.type) {
                case 'custom-title': titles['custom-title'] = o.customTitle; break;
                case 'ai-title': titles['ai-title'] = o.aiTitle; break;
                case 'agent-name': titles['agent-name'] = o.agentName; break;
                case 'last-prompt': meta.lastPrompt = (o.lastPrompt || '').slice(0, 400); break;
                case 'permission-mode':
                    if (typeof o.permissionMode === 'string') {
                        meta.permissionMode = modeName(o.permissionMode);
                    }
                    break;
                case 'worktree-state':
                    // A null session is the record of *leaving* one. Which worktree
                    // it was is still worth keeping — it names the project — so
                    // only the "in it now" part is cleared.
                    trail.explicitAt = lineNo;
                    meta.worktreeStateTs = (typeof o.timestamp === 'string' && o.timestamp)
                        || meta.lastTs || null;
                    meta.inWorktree = Boolean(o.worktreeSession);
                    if (o.worktreeSession) {
                        meta.worktree = {
                            name: o.worktreeSession.worktreeName,
                            branch: o.worktreeSession.worktreeBranch,
                            path: o.worktreeSession.worktreePath,
                            originalCwd: o.worktreeSession.originalCwd,
                        };
                    }
                    break;
                case 'pr-link': {
                    // Every PR the session raised, not just the last one. This
                    // was an assignment for a long time, which silently dropped
                    // all but the newest: a session that opens a PR, lands it and
                    // opens another is ordinary, and the header showed one of two.
                    //
                    // Keyed by url because the same PR is written back more than
                    // once — first-seen order is the order they were raised, which
                    // is the order worth reading them in. Capped because this ends
                    // up in every session summary the rail sends.
                    if (!o.prUrl || meta.prs.length >= PR_LIMIT) break;
                    if (meta.prs.some(p => p.url === o.prUrl)) break;
                    meta.prs.push({
                        number: o.prNumber, url: o.prUrl, repo: o.prRepository || null,
                    });
                    break;
                }
            }
        }
    }

    for (const t of TITLE_TYPES) {
        if (titles[t]) { meta.title = titles[t]; meta.titleSource = t; break; }
    }
    if (!meta.title && meta.firstPrompt) {
        meta.title = firstLine(meta.firstPrompt, 80);
        meta.titleSource = 'prompt';
    }
    if (!meta.title) { meta.title = 'Untitled session'; meta.titleSource = 'none'; }

    // Which project a session belongs to, and only then which directory to show
    // for it. Doing it the other way round — read the directory, derive the project
    // from it — is what put a session in a project called "vendor": `cwd` follows
    // the shell, a `cd` inside a Bash call moves it, and reading the last one in
    // the file caught an agent that had fetched a library into web/vendor and had
    // not come home yet.
    //
    // A worktree session belongs to the checkout that owns it, or every worktree
    // becomes a project of its own in the rail. The worktree-state entry says which
    // checkout, authoritatively, and is the only thing that knows for a session
    // that has roamed. Failing that the trail of directories gives the checkout,
    // and the on-disk convention maps a worktree back to its owner.
    if (meta.worktree && meta.worktree.originalCwd) {
        meta.projectCwd = projectRootOf(meta.worktree.originalCwd);
    } else {
        const root = trailCheckout(text) || meta.cwd;
        meta.projectCwd = projectRootOf(root);
        if (meta.projectCwd !== root) {
            meta.worktree = { name: worktreeNameOf(root), branch: meta.gitBranch,
                path: root, originalCwd: meta.projectCwd };
            // Nothing recorded a departure, and the trail leads here.
            meta.inWorktree = true;
        }
    }

    // Then whether it is in a worktree *now*, which is a different question from
    // which project it belongs to and is answered by the latest evidence rather
    // than the first. `trailCheckout` stops at the first checkout on the trail, so
    // a session launched in its project and walked into a worktree by Bash — no
    // EnterWorktree, so no worktree-state — was filed as the main checkout on the
    // launch branch for the rest of its life.
    //
    // Evidence from another project is dropped: a session here that `cd`s into
    // some other repository's worktree to review it must not start wearing it.
    const inAt = trail.in && projectRootOf(trail.in.path) === meta.projectCwd ? trail.inAt : -1;
    const outAt = trail.outCwd && isUnder(trail.outCwd, meta.projectCwd) ? trail.outAt : -1;
    const inferred = () => ({
        name: worktreeNameOf(trail.in.path),
        branch: branchOf(trail.in.path) || trail.in.branch,
        path: trail.in.path,
        originalCwd: meta.projectCwd,
    });
    if (inAt > trail.explicitAt && inAt > outAt) {
        meta.worktree = inferred();
        meta.inWorktree = true;
    } else if (outAt > trail.explicitAt && outAt > inAt) {
        // Left, and the worktree is kept as the record of where it was — the
        // same thing an explicit exit does above. Only the one it was last in:
        // an older record for some other worktree is not where it came from.
        if (inAt > trail.explicitAt) meta.worktree = inferred();
        meta.inWorktree = false;
    }

    // The worktree while the session is in one — the row should say which — and the
    // project once it has left. Whether it has left is the one thing the transcript
    // states outright, which beats guessing it from a directory the shell may have
    // been parked in when the session ended.
    meta.cwd = (meta.inWorktree && meta.worktree)
        ? meta.worktree.path
        : meta.projectCwd;

    return meta;
}

function modeName(mode) {
    return MODE_ALIASES[mode] || mode;
}

// Pull "key":"value" out of a raw line without parsing the whole object. Only
// used for fields we know are plain strings without escapes worth caring about.
/** A model name Claude Code writes on entries no model produced. */
function isSyntheticModel(m) {
    return typeof m === 'string' && m.startsWith('<') && m.endsWith('>');
}

function matchField(line, key) {
    const needle = '"' + key + '":"';
    const i = line.indexOf(needle);
    if (i === -1) return null;
    const start = i + needle.length;
    const end = line.indexOf('"', start);
    if (end === -1) return null;
    const v = line.slice(start, end);
    return v.includes('\\') ? null : v;
}

// The same, from the *last* occurrence: for the fields Claude Code writes after
// `message`, where the first one on the line may be something a prompt quoted.
function lastField(line, key) {
    const needle = '"' + key + '":"';
    const i = line.lastIndexOf(needle);
    if (i === -1) return null;
    const start = i + needle.length;
    const end = line.indexOf('"', start);
    if (end === -1) return null;
    const v = line.slice(start, end);
    return v.includes('\\') ? null : v;
}

/**
 * The checkout a session belongs to, read off the trail of directories its
 * entries were recorded in.
 *
 * A session's cwd follows the shell, so the file holds a trail rather than one
 * directory: the project, plus wherever a `cd` inside a Bash call left things —
 * a vendor directory a library was fetched into, a jobs/tmp scratch space,
 * ~/.claude/plans. Neither end of the trail is reliably the project. What is
 * reliable is that the project is a checkout, so the first directory on the trail
 * that is one wins: a session launched in its project matches on the first entry,
 * and one launched in ~ matches as soon as it walks in.
 *
 * Walks the raw text rather than the parsed entries — one linear pass that stops
 * at the answer, and in the common case stops on the first entry.
 */
function trailCheckout(text) {
    const needle = '"cwd":"';
    const seen = new Set();
    let at = 0;
    while (true) {
        const i = text.indexOf(needle, at);
        if (i === -1) return null;
        const start = i + needle.length;
        const end = text.indexOf('"', start);
        if (end === -1) return null;
        at = end;
        const dir = text.slice(start, end);
        // `seen` is what keeps this to a handful of stat calls on a file with
        // thousands of entries, nearly all of them naming the same directory.
        if (dir.includes('\\') || seen.has(dir)) continue;
        seen.add(dir);
        if (isCheckout(dir)) return dir;
    }
}

function safeParse(line) {
    try { return JSON.parse(line); } catch { return null; }
}

function firstLine(s, max) {
    const line = String(s).split('\n').find(l => l.trim()) || String(s);
    const t = line.trim();
    return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

function userText(entry) {
    const c = entry.message && entry.message.content;
    if (typeof c === 'string') return stripEnvelope(c);
    if (!Array.isArray(c)) return null;
    const parts = [];
    for (const b of c) if (b.type === 'text' && b.text) parts.push(b.text);
    return parts.length ? stripEnvelope(parts.join('\n')) : null;
}

// User messages arrive wrapped in bookkeeping tags (system reminders, stdout
// captures). Strip them for display purposes.
//
// **A command invocation is deliberately left in.** `buildEvents` runs
// `parseCommand` over the result to draw the command chip, so taking the tags
// off here would leave it nothing to read. `buildEvents` takes them out of a
// `user` event's `text` itself, after parsing (`stripCommandTags`). Somewhere
// that wants the command as text rather than as a chip — a title, a search
// haystack — calls `commandText`.
function stripEnvelope(s) {
    return String(s)
        .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
        .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, '')
        .trim();
}

// ---------------------------------------------------------------------------
// Full transcript parse (drives the conversation view)
// ---------------------------------------------------------------------------

/**
 * Turn a transcript into an ordered list of render events.
 *
 * Tool calls and their results live in separate entries (assistant emits
 * `tool_use`, the following user entry carries `tool_result`); we stitch them
 * into a single event so the UI can render one collapsible block per tool call.
 */
function buildEvents(entries, ctx = {}) {
    const events = [];
    const toolsById = new Map();
    // Calls that became a card instead of a tool block, so their result can be
    // dropped rather than emitted as a patch aimed at a node that was never
    // rendered. The tool answers with a fixed sentence and the card shows the
    // arguments, so there is nothing in the result a reader would want.
    const cardToolIds = new Set();
    // Peer messages already drawn, by `msg_id` — see peerOriginOf for why one
    // message can reach disk twice.
    const seenPeerIds = new Set();
    let lastAssistantModel = null;
    // Code Mode (experimental). See SCRIPT_TOOL for the shape on disk.
    //   scripts   REPL id → its event, for the calls it ran and its output
    //   early     REPL id → inner calls seen before it: a live `host-row` is
    //             written ahead of the REPL entry that ran it
    //   evals     an auto-mode script's eval number → REPL id, for the
    //             `poll_events` that carry its output
    //   failed    a `repl-error-…` row's id → the REPL id whose error it is
    const scripts = new Map();
    const early = new Map();
    // `ctx.scripts` is the live tail's memory of both across its chunks — the
    // output of a script dispatched in one usually lands in a later one.
    const memory = ctx.scripts || { evals: new Map(), last: null };
    const evals = memory.evals;
    // `Poll` calls, which wait for a dispatched script's output: never drawn.
    // Their result is that output, and it goes on the script.
    const polls = memory.polls || (memory.polls = new Set());
    const failed = new Map();
    // Calls first seen here in their virtual row, whose `host-row` (and so
    // whose drawing) may be in an earlier chunk. Their result is also sent as a
    // patch, after everything else: see the virtual-row branch.
    const late = new Set();
    const latePatches = [];
    // The script a virtual row with no `ranByToolUseId` belongs to: the last one.
    // A script's failure and its `searchTools` lookups are filed that way.
    let lastScript = memory.last;
    // An inner call goes straight after its script once that is out, and waits
    // for it otherwise. One whose script never shows in this chunk is emitted
    // at the end, so a live tail that splits the two still draws it.
    const pushInner = (ev) => {
        if (!ev.ranBy || scripts.has(ev.ranBy)) { events.push(ev); return; }
        if (!early.has(ev.ranBy)) early.set(ev.ranBy, []);
        early.get(ev.ranBy).push(ev);
    };
    // Something for an event drawn in an earlier chunk, or in this one.
    const patch = (toolId, ts, fields) => {
        const target = toolsById.get(toolId);
        if (target) {
            if (fields.result && target.result) fields = { ...fields, result: { ...target.result, ...fields.result } };
            Object.assign(target, fields);
            // As the client does with a patch: a call that finished in the
            // chunk that drew it has its span on it, or the row shows none.
            if (fields.durationMs == null && fields.resultTs && target.ts) {
                target.durationMs = Date.parse(fields.resultTs) - Date.parse(target.ts);
            }
        } else {
            events.push({ id: `${toolId}:result`, kind: 'tool-result', toolId, ts, ...fields });
        }
    };
    // For a folded message that also reached disk as a `user` entry — an older
    // build's habit; see foldedUserEntry. By the uuid we sent it with where the
    // attachment names one, by its words where it does not. Built only when there
    // is something to check, since most transcripts have no folds at all.
    let userIds = null;
    const alreadyAUserEntry = (f) => {
        if (!userIds) {
            userIds = new Set();
            for (const x of entries) {
                if (x.type !== 'user') continue;
                userIds.add(x.uuid);
                const t = userText(x);
                if (t) userIds.add(`text:${t}`);
            }
        }
        if (f.sourceUuid) return userIds.has(f.sourceUuid);
        return userIds.has(`text:${userText(f)}`);
    };

    for (let e of entries) {
        // A message folded into a running turn is drawn as the user message it
        // is. Rewritten here, first, so every branch below treats it as one.
        const folded = foldedUserEntry(e);
        if (folded) {
            if (alreadyAUserEntry(folded)) continue;
            e = folded;
        }

        // Before the content-type gate, because an `attachment` is bookkeeping by
        // every other measure and would never get this far otherwise.
        const peerOrigin = peerOriginOf(e);
        if (peerOrigin) {
            // One message, one card, however many entries the CLI wrote for it.
            const key = peerOrigin.msg_id || null;
            if (key && seenPeerIds.has(key)) continue;
            if (key) seenPeerIds.add(key);
            const peer = parsePeerMessage(userText(e), e);
            if (peer) {
                events.push({ id: e.uuid, kind: 'peer-message', ts: e.timestamp, ...peer });
                continue;
            }
        }

        // A call a running script made, written while it runs. The virtual
        // rows that say the same thing with its result only come once the
        // script ends, so this is what a live tail can show meanwhile.
        if (e.type === 'host-row') {
            const b = e.block;
            if (!b || typeof b !== 'object') continue;
            if (b.type === 'tool_use' && typeof b.id === 'string' && !toolsById.has(b.id)
                && b.name !== SCRIPT_TOOL) {
                const ev = innerCall(b, e);
                toolsById.set(b.id, ev);
                pushInner(ev);
            } else if (b.type === 'tool_result' && typeof b.tool_use_id === 'string'
                && !String(b.tool_use_id).startsWith(SCRIPT_ERROR_PREFIX)) {
                // Its content is a placeholder ("Its result was not saved"); the
                // virtual row has the real one. Only whether it finished.
                const t = toolsById.get(b.tool_use_id);
                if (!t || t.status === 'pending') {
                    patch(b.tool_use_id, e.timestamp, { status: b.is_error ? 'error' : 'ok', resultTs: e.timestamp });
                }
            }
            continue;
        }
        // An auto-mode script's output, delivered after the call returned
        // `(dispatched #N)`.
        if (e.type === 'attachment' && e.attachment && e.attachment.type === 'poll_events') {
            for (const env of e.attachment.envelopes || []) {
                const out = parseScriptEvent(env);
                const id = out && evals.get(out.evalId);
                if (!id) continue;
                patch(id, e.timestamp, scriptOutcome(out, e.timestamp));
            }
            continue;
        }

        if (!CONTENT_TYPES.has(e.type)) {
            if (e.type === 'system' || e.type === 'attachment') { /* handled below */ }
            continue;
        }
        if (e.isSidechain) continue; // subagent traffic is loaded on demand

        if (e.type === 'system') {
            const ev = systemEvent(e);
            if (ev) events.push(ev);
            continue;
        }

        const content = e.message && e.message.content;

        if (e.type === 'assistant') {
            // `<synthetic>` is what a Code Mode script's inner calls are filed
            // under; no model wrote them.
            const model = e.message && e.message.model;
            if (model && !isSyntheticModel(model)) lastAssistantModel = model;
            if (!Array.isArray(content)) continue;
            // A call a script made, filed after it as a virtual row. Drawn as
            // that script's, with `ranBy`, and never twice: the live `host-row`
            // for it may have been drawn already.
            if (e.isVirtual) {
                for (const b of content) {
                    if (!b || b.type !== 'tool_use' || typeof b.id !== 'string') continue;
                    // The script's own failure, as a call of its own. It is the
                    // script's outcome, so it is told to the script.
                    const ranBy = e.ranByToolUseId || lastScript;
                    if (b.name === SCRIPT_TOOL || b.id.startsWith(SCRIPT_ERROR_PREFIX)) {
                        if (ranBy) failed.set(b.id, ranBy);
                        continue;
                    }
                    const known = toolsById.get(b.id);
                    if (known) { known.input = b.input || known.input; continue; }
                    // Not drawn in this chunk. On a live tail its `host-row` was,
                    // in an earlier one, and a client keeps the first event it
                    // gets for an id and drops a repeat — so the result this row
                    // carries would never reach it. The event still goes out, for
                    // a reader that has not drawn the call, and its result goes
                    // out again as a patch. Claude Code writes these rows only
                    // when the script ends, which is when a question answered
                    // minutes earlier first has its answers on disk.
                    const ev = innerCall(b, e, ranBy);
                    toolsById.set(b.id, ev);
                    late.add(b.id);
                    pushInner(ev);
                }
                continue;
            }
            let n = 0;
            for (const b of content) {
                n++;
                if (b.type === 'thinking' && b.thinking) {
                    events.push({
                        id: `${e.uuid}:think:${n}`, kind: 'thinking', ts: e.timestamp,
                        text: b.thinking,
                    });
                } else if (b.type === 'text' && b.text && b.text.trim()) {
                    events.push({
                        id: `${e.uuid}:text:${n}`, kind: 'assistant', ts: e.timestamp,
                        text: b.text, model: e.message.model,
                    });
                } else if (b.type === 'tool_use') {
                    // A suggested follow-up is a card, not a tool call. It is
                    // mechanically a tool call and could render as one, but a
                    // collapsed grey block saying `suggest_session` is exactly
                    // how an offer goes unread — and there is nothing to inspect
                    // in it anyway, because the arguments *are* the content.
                    //
                    // Emitted from the call rather than waiting for the result,
                    // for the reason the subagent link below gives: the result
                    // adds nothing and waiting only delays the card.
                    const suggestion = parseSuggestion(b, e);
                    if (suggestion) {
                        cardToolIds.add(b.id);
                        events.push(suggestion);
                        continue;
                    }
                    // Machinery, not a call: see `polls`.
                    if (b.name === POLL_TOOL) {
                        polls.add(b.id);
                        if (polls.size > 50) polls.delete(polls.values().next().value);
                        continue;
                    }
                    const ev = {
                        id: b.id, kind: 'tool', ts: e.timestamp,
                        name: b.name, input: b.input || {},
                        status: 'pending', result: null, agent: null,
                    };
                    // A subagent's transcript exists from the moment it starts,
                    // which is exactly when watching it is worth something. Link
                    // it at the call, not at the result — waiting for the result
                    // would mean an agent is only visible once it is over.
                    const spawned = ctx.subagentsByToolUse
                        && ctx.subagentsByToolUse.get(b.id);
                    if (spawned) ev.agent = agentRef(spawned);
                    toolsById.set(b.id, ev);
                    events.push(ev);
                    if (b.name === SCRIPT_TOOL) {
                        scripts.set(b.id, ev);
                        lastScript = memory.last = b.id;
                        const waiting = early.get(b.id);
                        if (waiting) { early.delete(b.id); events.push(...waiting); }
                    }
                }
            }
            continue;
        }

        // e.type === 'user'
        //
        // `isMeta` means "not something the user typed", and skipping it is right
        // for everything it marks. A message from another session is marked too —
        // which is why one used to render as nothing at all — but it is caught at
        // the top of this loop now, before anything here can drop it.
        //
        // The one belt-and-braces case: an entry with the wrapper but no `origin`
        // to recognise it by, which is possible because whether `origin` reaches
        // disk is Claude Code's business rather than a contract.
        if (e.isMeta && !isPeerMessage(userText(e))) continue;

        if (Array.isArray(content)) {
            const resultBlocks = content.filter(b => b.type === 'tool_result');
            if (resultBlocks.length) {
                for (const b of resultBlocks) {
                    if (cardToolIds.has(b.tool_use_id)) continue;
                    // A `Poll`'s result: the outputs of the scripts it waited
                    // for, each put on its script. Known by its call, or, when
                    // the call is in a chunk this read did not see, by the
                    // delivery header only a Poll result opens with.
                    if (polls.has(b.tool_use_id)
                        || (!toolsById.has(b.tool_use_id) && isEventDelivery(resultText(b, e)))) {
                        polls.delete(b.tool_use_id);
                        for (const out of polledScriptEvents(resultText(b, e))) {
                            const id = evals.get(out.evalId);
                            if (id) patch(id, e.timestamp, scriptOutcome(out, e.timestamp));
                        }
                        continue;
                    }
                    // A script that failed: its error, on the script.
                    if (String(b.tool_use_id).startsWith(SCRIPT_ERROR_PREFIX) || failed.has(b.tool_use_id)) {
                        const ofScript = failed.get(b.tool_use_id) || e.ranByToolUseId || lastScript;
                        // Its own output usually said so already, `<error>` and all;
                        // this is for the script whose output did not.
                        const known = ofScript && toolsById.get(ofScript);
                        if (ofScript && !(known && known.result && known.result.error)) {
                            const text = resultText(b, e) || 'The script failed.';
                            patch(ofScript, e.timestamp, { status: 'error',
                                result: { error: text, refusal: isScriptHookRefusal(text) ? 'hook' : null } });
                        }
                        continue;
                    }
                    const payload = resultPayload(b, e, ctx);
                    if (toolsById.has(b.tool_use_id) && toolsById.get(b.tool_use_id).name === SCRIPT_TOOL
                        || (!toolsById.has(b.tool_use_id) && isScriptResult(e))) {
                        Object.assign(payload, scriptPayload(payload, e));
                        const evalId = e.toolUseResult && e.toolUseResult.asyncDispatched
                            ? e.toolUseResult.evalId : null;
                        if (evalId != null) {
                            evals.set(String(evalId), b.tool_use_id);
                            // Kept small: only the latest few are still waiting.
                            if (evals.size > 20) evals.delete(evals.keys().next().value);
                        }
                    }
                    const target = toolsById.get(b.tool_use_id);
                    // A script's call finished when its live row said so; the
                    // virtual row with its result is stamped when the script ended.
                    if (target && target.ranBy && target.resultTs) payload.resultTs = target.resultTs;
                    if (target) {
                        Object.assign(target, payload);
                        if (target.ts && payload.resultTs) {
                            target.durationMs = Date.parse(payload.resultTs) - Date.parse(target.ts);
                        }
                        if (late.has(b.tool_use_id)) {
                            // Without `resultTs`: this row is stamped when the
                            // script ended, and the call's own end came with its
                            // `host-row` result, which a client already applied.
                            const { resultTs, ...fields } = payload;
                            latePatches.push({ id: b.tool_use_id + ':result', kind: 'tool-result',
                                toolId: b.tool_use_id, ts: e.timestamp, ...fields });
                        }
                    } else {
                        // The call itself was in an earlier chunk — this happens on
                        // every live tail. Emit a patch the client applies to the
                        // tool block it already rendered. A script's call's row is
                        // stamped when the script ended, so it says nothing of when
                        // the call did; its `host-row` result said that already.
                        if (e.isVirtual) delete payload.resultTs;
                        events.push({
                            id: b.tool_use_id + ':result', kind: 'tool-result',
                            toolId: b.tool_use_id, ts: e.timestamp, ...payload,
                        });
                    }
                }
                continue;
            }
        }

        if (e.isCompactSummary) {
            events.push({
                id: e.uuid, kind: 'compact', ts: e.timestamp,
                text: userText(e) || 'Conversation compacted',
            });
            continue;
        }

        const text = userText(e);

        const notification = parseTaskNotification(text);
        if (notification) {
            // Whether there is a transcript to open, decided here rather than in
            // the client. Not every one of these is about a subagent: a background
            // *shell* reports the same way, and its `tool-use-id` names a Bash call
            // with nothing filed under `subagents/`. The UI cannot work that out on
            // its own in time — its list of agents is fetched after the transcript
            // is drawn, so a row would either offer a button that 404s or offer
            // none at all on first render. The directory is right here.
            const spawned = ctx.subagentsByToolUse
                && notification.toolUseId
                && ctx.subagentsByToolUse.get(notification.toolUseId);
            events.push({
                id: e.uuid, kind: 'agent-done', ts: e.timestamp, ...notification,
                hasTranscript: !!spawned,
            });
            continue;
        }

        // The belt-and-braces path for a peer message: an entry carrying the
        // wrapper but no `origin` to be recognised by at the top of the loop.
        // Anchored at the start, so an agent quoting a message it received is
        // still a turn somebody took — the same trade the notification tag makes
        // a few lines up.
        const peer = parsePeerMessage(text, e);
        if (peer) {
            events.push({
                id: e.uuid, kind: 'peer-message', ts: e.timestamp, ...peer,
            });
            continue;
        }

        // A handoff this bridge delivered. Beside the peer message rather than
        // folded into it: they arrive by different transports and the card says
        // different things, and one of them is a format we do not own.
        const handoff = parseHandoff(text);
        if (handoff) {
            events.push({
                id: e.uuid, kind: 'handoff', ts: e.timestamp, ...handoff,
            });
            continue;
        }

        // The orchestrator's wrappers: the bridge nudging an idle orchestrator,
        // and an orchestrator instructing a worker. See ORCH_INBOX_TAG.
        const inbox = parseOrchestratorInbox(text);
        if (inbox) {
            events.push({ id: e.uuid, kind: 'orchestrator-inbox', ts: e.timestamp, ...inbox });
            continue;
        }
        const orchMsg = parseOrchestratorMessage(text);
        if (orchMsg) {
            events.push({ id: e.uuid, kind: 'orchestrator-message', ts: e.timestamp, ...orchMsg });
            continue;
        }

        const images = Array.isArray(content)
            ? content.filter(b => b.type === 'image').map(imageRef)
            : [];
        // Files this turn carried. An image is usually *both* — inlined so the model
        // saw it without a Read, and listed so there is something to open — which is
        // why these are two fields rather than one: the thumbnail is what was sent,
        // the card is the file on disk.
        const attached = parseAttachmentNote(text);
        const raw = attached ? attached.text : (text || '');
        // The command is parsed off the raw text and then its tags come out of
        // `text`, so a client that renders `text` as the message does not draw
        // a paragraph of `<command-message>` bookkeeping. A pure invocation is
        // therefore `text: ""` with `command` set — every renderer here already
        // draws a command turn from `command`, and the phone has to.
        const command = parseCommand(raw);
        const body = command ? stripCommandTags(raw) : raw;
        if (!body && !command && !images.length && !attached) continue;

        events.push({
            id: e.uuid, kind: 'user', ts: e.timestamp,
            text: body, images,
            files: attached ? attached.files : [],
            command,
            origin: e.origin && e.origin.kind,
            // The chain entry this turn follows, which is what branching from it
            // keeps history up to: `--resume-session-at` truncates *after* the
            // uuid it is given, so the edited turn's own id would keep the turn
            // it is meant to replace. Null on the first turn of a conversation,
            // which has nothing before it to keep.
            parent: e.parentUuid || null,
        });
    }

    // Calls whose script is in an earlier chunk, or not written yet.
    for (const waiting of early.values()) events.push(...waiting);
    // After those, so a call that is only drawn here is drawn before its patch.
    events.push(...latePatches);

    return { events, model: lastAssistantModel };
}

// ---------------------------------------------------------------------------
// Code Mode (experimental)
// ---------------------------------------------------------------------------
//
// In Code Mode the model calls one tool, `REPL`, with a JavaScript program, and
// the program calls the real tools. The transcript files that as:
//
//   the REPL call       `{code, description}`, in an ordinary assistant entry
//   its result          `<repl-output>` with `<log>`, `<result>` or `<error>` in
//                       ask modes; `(dispatched #N)` in auto mode, the output
//                       following in a `poll_events` attachment
//   each call it made   a virtual assistant/user pair after it (`isVirtual`,
//                       `ranByToolUseId` naming the REPL call, model
//                       `<synthetic>`, ids `toolu_cc_…`). The result's `content`
//                       is "" and the real one is in `hostContent`
//   while it runs       `host-row` entries for each call, ahead of the REPL entry
//   if it failed        a virtual `REPL` row, id `repl-error-…`, whose result is
//                       the error
//
// The reader draws the REPL call as a script (the UI calls it Script) whose
// calls carry `ranBy` with its id, and puts its output and error on it.

const SCRIPT_TOOL = 'REPL';
// The tool that waits for a dispatched script's output, in auto mode.
const POLL_TOOL = 'Poll';

/**
 * Whether a raw assistant line is a script's own call or a `Poll`, rather than
 * a call a script made. Quotes inside a tool's input are escaped on disk, so
 * only a real `name` field matches.
 */
function isScriptMachinery(line) {
    return line.includes(`"name":"${SCRIPT_TOOL}"`) || line.includes(`"name":"${POLL_TOOL}"`);
}
const SCRIPT_ERROR_PREFIX = 'repl-error-';

/** A tool event for a call a script made. */
function innerCall(b, e, ranBy = e.ranByToolUseId) {
    return {
        id: b.id, kind: 'tool', ts: e.timestamp, name: b.name, input: b.input || {},
        status: 'pending', result: null, agent: null,
        ranBy: ranBy || null,
    };
}

/** A REPL result whose call is in an earlier chunk: told by its `toolUseResult`. */
function isScriptResult(e) {
    const r = e.toolUseResult;
    return !!(r && typeof r === 'object' && typeof r.code === 'string' && 'result' in r);
}

/** The text of a tool result, `hostContent` first where the content was left empty. */
function resultText(b, e) {
    const block = hostBlock(b, e) || b;
    if (typeof block.content === 'string') return block.content;
    if (Array.isArray(block.content)) {
        return block.content.filter(c => c && c.type === 'text').map(c => c.text).join('\n');
    }
    return '';
}

/**
 * The block in an entry's `hostContent` for this result, where the result's own
 * `content` is empty — a Code Mode inner call's, which the CLI files with
 * `content: ""` and the output beside it. Null otherwise.
 */
function hostBlock(b, e) {
    const empty = b.content === '' || b.content == null
        || (Array.isArray(b.content) && !b.content.length);
    if (!empty || !e || !Array.isArray(e.hostContent)) return null;
    return e.hostContent.find(h => h && h.type === 'tool_result' && h.tool_use_id === b.tool_use_id) || null;
}

const XML_ENTITIES = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&#39;': "'", '&apos;': "'" };
const unescapeXml = (t) => t.replace(/&(lt|gt|amp|quot|apos|#39);/g, (m) => XML_ENTITIES[m]);

/** Every `<tag>…</tag>` body in `text`, unescaped. */
function tagBodies(text, tag) {
    const out = [];
    const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g');
    for (const m of text.matchAll(re)) out.push(unescapeXml(m[1]).replace(/^\n|\n$/g, ''));
    return out;
}

/**
 * A script's output out of `<repl-output>` or a `repl-eval` event: `{log,
 * value, error}`, each a string or null. Null when the text is neither.
 */
function parseScriptOutput(text) {
    if (typeof text !== 'string' || !/<(repl-output|event)\b/.test(text)) return null;
    const log = tagBodies(text, 'log');
    const value = tagBodies(text, 'result');
    const error = tagBodies(text, 'error');
    return {
        log: log.length ? log.join('\n') : null,
        value: value.length ? value.join('\n') : null,
        error: error.length ? error.join('\n') : null,
    };
}

/** The `name="value"` attributes of an opening tag's inside. */
function tagAttrs(inside) {
    const out = {};
    for (const m of inside.matchAll(/([\w-]+)="([^"]*)"/g)) out[m[1]] = m[2];
    return out;
}

/**
 * A `repl-eval` envelope: its output, eval number and run time (`ms`, or null),
 * or null. The attributes are read off the opening tag alone, so an `eval="…"`
 * in the script's own output cannot pass for its number.
 */
function parseScriptEvent(env) {
    if (typeof env !== 'string') return null;
    const open = /^\s*<event\b([^>]*)>/.exec(env);
    const attrs = open ? tagAttrs(open[1]) : {};
    if (attrs.kind !== 'repl-eval' || !/^\d+$/.test(attrs.eval || '')) return null;
    const out = parseScriptOutput(env);
    const ms = Number(attrs.ms);
    return out ? { ...out, evalId: attrs.eval, ms: attrs.ms && Number.isFinite(ms) && ms >= 0 ? ms : null } : null;
}

/**
 * The script outputs a `Poll` result delivered, as parseScriptEvent gives them.
 *
 * In auto mode the CLI usually hands a dispatched script's output to the model
 * as the result of the `Poll` call waiting for it, not in the `poll_events`
 * attachment, which it then writes empty (`deliveredVia: "poll_tool"`). The
 * result opens by naming the nonces of the events it delivers; an `<event>`
 * with any other nonce, or none, is text quoted inside an event's body, and
 * the CLI says to treat it so. Each authentic event runs to the next one.
 */
const NONCE_LIST = /^\s*<system>authentic event nonces for this delivery:([^<\u2014]*)/;
function polledScriptEvents(text) {
    const m = typeof text === 'string' && NONCE_LIST.exec(text);
    if (!m) return [];
    const nonces = new Set(m[1].split(/[\s,]+/).filter(n => /^[\w-]+$/.test(n)));
    const starts = [];
    for (const t of text.matchAll(/<event\b([^>]*)>/g)) {
        if (nonces.has(tagAttrs(t[1]).nonce)) starts.push(t.index);
    }
    const out = [];
    starts.forEach((at, i) => {
        let env = text.slice(at, i + 1 < starts.length ? starts[i + 1] : text.length);
        const end = env.lastIndexOf('</event>');
        if (end >= 0) env = env.slice(0, end + '</event>'.length);
        const ev = parseScriptEvent(env);
        if (ev) out.push(ev);
    });
    return out;
}

/** Whether a tool result's text is a delivery of events: what only `Poll` returns. */
function isEventDelivery(text) {
    return typeof text === 'string' && NONCE_LIST.test(text);
}

/**
 * Claude Code refusing a whole script in auto mode because a PreToolUse hook
 * rewrote one of its calls. The hook that rewrites calls here is TGXCode's own
 * secrets hook (bridge/secret-hook.js), which wraps a Bash command naming a
 * secret. In the ask modes the rewrite runs; in auto mode, which checks a
 * script as a whole before it starts, the CLI refuses it with this text and
 * nothing in the script runs. Matched on its opening, which names both halves.
 */
const HOOK_REFUSAL = /This code was NOT run\. In Code Mode, auto mode doesn't run code after a hook changed/;
function isScriptHookRefusal(text) {
    return typeof text === 'string' && HOOK_REFUSAL.test(text);
}

/** What a script's output makes of its event: the fields to merge. */
function scriptOutcome(out, ts) {
    const text = [out.log, out.error || out.value].filter(Boolean).join('\n\n');
    return {
        status: out.error ? 'error' : 'ok', resultTs: ts,
        // How long the script ran, where its event says: an auto-mode script's
        // result came back at dispatch, so the call's own span is not it.
        ...(out.ms != null ? { durationMs: out.ms } : {}),
        result: { text, log: out.log, value: out.value, error: out.error, dispatched: false,
            refusal: isScriptHookRefusal(text) ? 'hook' : null },
    };
}

/**
 * A REPL result's payload, made readable: its log, value and error apart, and
 * `dispatched` while an auto-mode script's output is still to come.
 */
function scriptPayload(payload, e) {
    const r = payload.result || {};
    const tur = e.toolUseResult && typeof e.toolUseResult === 'object' ? e.toolUseResult : {};
    if (tur.asyncDispatched) {
        return { result: { ...r, text: '', log: null, value: null, error: null, dispatched: true, refusal: null } };
    }
    const out = parseScriptOutput(r.text);
    if (!out) {
        return { result: { ...r, log: null, value: r.text || null, error: null, dispatched: false,
            refusal: isScriptHookRefusal(r.text) ? 'hook' : null } };
    }
    const done = scriptOutcome(out, payload.resultTs);
    return { status: payload.status === 'error' ? 'error' : done.status, result: { ...r, ...done.result } };
}

/**
 * Where a branch from one of your turns would cut the conversation.
 *
 * The send route calls this rather than trusting a parent the client read off an
 * event: the pair (the turn, and what comes before it) is one fact, and letting a
 * client supply both halves is letting it get them out of step. Read through
 * `buildEvents` so "a turn" here is exactly a row the transcript draws as yours.
 *
 * @returns {null | {parent: string|null, last: boolean}} null when no turn of
 *   yours has that id. `last` is whether any turn of yours comes after it —
 *   the runner uses it to decide whether the CLI's drop guard can be asked for,
 *   because that guard refuses a cut that discards any other turn at all.
 */
function branchPoint(file, uuid) {
    let buf;
    try { buf = fs.readFileSync(file); } catch { return null; }
    const { events } = buildEvents(parseLines(buf).entries);
    const turns = events.filter(ev => ev.kind === 'user');
    const i = turns.findIndex(ev => ev.id === uuid);
    if (i < 0) return null;
    return { parent: turns[i].parent, last: i === turns.length - 1 };
}

function imageRef(b) {
    const src = b.source || {};
    return {
        mediaType: src.media_type || 'image/png',
        // Transcripts inline base64; hand it straight to the UI as a data URI.
        dataUri: src.data ? `data:${src.media_type || 'image/png'};base64,${src.data}` : null,
    };
}

// A background task finishing is delivered as a *user* message, because that is
// the only channel into a conversation there is. It is not something you said,
// and treating it as though it were is wrong twice over: it puts words in your
// mouth, and it moves the session up a rail that is sorted by when you last
// spoke — so an agent finishing quietly reorders your list.
//
// Anchored at the *start* of the message rather than matched anywhere in it,
// because quoting one of these back into a conversation is a thing people do,
// and a quote really is a turn you took.
//
// Two openings are accepted. The transcript normally holds the bare tag; the
// preamble is addressed to the agent and added when its prompt is assembled, so
// it does not reliably reach disk. Matching only the preamble — which is what
// this did at first — matches nothing at all.
// Deliberately missing its closing bracket, so the tag still matches if it ever
// grows attributes.
const NOTIFICATION_TAG = '<task-notification';
const NOTIFICATION_PREFIX = '[SYSTEM NOTIFICATION - NOT USER INPUT]';

function isTaskNotification(text) {
    const t = String(text || '').trimStart();
    if (!t.includes(NOTIFICATION_TAG)) return false;
    return t.startsWith(NOTIFICATION_TAG) || t.startsWith(NOTIFICATION_PREFIX);
}

// The tool bridge/mcp.js provides, as the CLI names it once it has been
// resolved through an MCP server. Matched on the suffix — see bridge/mcp-calls.js,
// which reads a Codex session's calls the same way. This constant is only the
// cheap pre-filter scanMeta runs over raw lines.
const SUGGEST_TOOL_SUFFIX = '__suggest_session';

/**
 * Every suggested follow-up on one transcript entry.
 *
 * The whole-entry counterpart to parseSuggestion, for scanMeta — which has a
 * line rather than the interleaved content blocks buildEvents walks. Both go
 * through parseSuggestion so there is one definition of what a card is and what
 * it carries; a second extraction here is how the index and the conversation
 * would start disagreeing about the same tool call.
 */
function suggestionsIn(entry) {
    if (!entry || entry.type !== 'assistant') return [];
    const content = entry.message && entry.message.content;
    if (!Array.isArray(content)) return [];
    const out = [];
    for (const b of content) {
        if (!b || b.type !== 'tool_use') continue;
        const s = parseSuggestion(b, entry);
        if (s) out.push(s);
    }
    return out;
}

// A message from another Claude session is the same problem as a task
// notification, and gets the same treatment: it arrives as a *user* entry —
// there is still no other channel into a conversation — and it is not something
// you said. Claude Code also marks it `isMeta`, which is why buildEvents used to
// drop these on the floor; a session that got messaged showed nothing at all.
// See the guard there for what changed and what did not.
//
// What lands on disk is three parts, and only the middle one is the message:
//
//   Another Claude session sent a message:
//   <cross-session-message from="uds:/run/user/1000/cc-socks/1234.sock"
//                          from-name="dedupe-prod-a4" from-mode="prompting">
//   …the message…
//   </cross-session-message>
//
//   This came from another Claude session — not typed by your user, but …
//
// Both wrappers are addressed to the model rather than to a reader, and the
// trailer in particular is a paragraph of standing instructions about permission
// laundering that would be absurd to render under somebody's name.
//
// **`origin` is the copy to believe, and the text is the fallback.** The entry
// carries `origin: {kind:"peer", from, name, body, msg_id, verifiedPeerPid, …}`
// where `body` is the message with none of the wrapper and `name` is the peer
// name — the thing `SendMessage` takes as `to`, so it is what a reply needs.
// That is exact, where pulling the middle out of the prose is a parse the next
// CLI release could quietly break. The parse stays as the fallback because
// whether `origin` reaches disk is Claude Code's business, not a contract.
const PEER_TAG = '<cross-session-message';

// The openings seen in front of the tag. Anchoring on one of these, or on the
// tag itself, is what keeps a *quoted* message from being taken for a received
// one: an agent pasting a message it got back into a conversation is a turn
// somebody took, exactly as for a task notification.
const PEER_PREFIXES = [
    'Another Claude session sent a message',
    'A peer session sent a message while you were working',
];

// A message arrives in one of two shapes, depending on what the session was
// doing when it landed, and both have to be recognised or half of them vanish:
//
//   idle      the message is delivered straight away and becomes a `user` entry
//             carrying `origin: {kind:"peer", …}`.
//   mid-turn  it is queued, and the transcript records
//             `{type:"attachment", attachment:{type:"queued_command", origin, …}}`
//             — and if the running turn absorbs it, **no `user` entry is ever
//             written**. That is the case this was found in: an agent replied to
//             a message that, without this, nothing had drawn.
//
// Both carry the same `origin`, so both are the same event with the same
// `msg_id`, which is what buildEvents deduplicates on.
const PEER_ORIGIN_MARK = '"kind":"peer"';

/** The peer origin on an entry, whichever shape it came in, or null. */
function peerOriginOf(entry) {
    if (!entry) return null;
    if (entry.origin && entry.origin.kind === 'peer') return entry.origin;
    const att = entry.type === 'attachment' && entry.attachment;
    if (att && att.type === 'queued_command' && att.origin && att.origin.kind === 'peer') {
        return att.origin;
    }
    return null;
}

/**
 * A message the user sent mid-turn, as the `user` entry it would have been.
 *
 * Typed while Claude is working — in a terminal, or handed over by the runner at a
 * tool boundary (see _handOver in bridge/runner.js) — a message waits in the CLI's
 * queue and is folded into the running turn after the current tool round. What
 * reaches disk then is `{type:"attachment", attachment:{type:"queued_command",
 * prompt, source_uuid?, origin?}}` and **no `user` entry at all**, the same shape
 * the peer message above arrives in. Without this, the one message most likely to
 * have changed what the agent did next would be the one the conversation leaves out.
 *
 * Only a person's prompt qualifies. A peer message has its own path above; a task
 * notification or any other origin is the machine talking and stays as it was.
 * Measured against 2.1.280: the attachment is written at the fold, never for a
 * message that ran as its own turn. Older builds wrote it at queue time *as well
 * as* the `user` entry, which is what buildEvents' duplicate check is for.
 */
function foldedUserEntry(entry) {
    const att = entry && entry.type === 'attachment' && entry.attachment;
    if (!att || att.type !== 'queued_command') return null;
    if (entry.isMeta || entry.isSidechain) return null;
    if (att.commandMode && att.commandMode !== 'prompt') return null;
    const kind = att.origin && att.origin.kind;
    if (kind && kind !== 'human') return null;
    const content = typeof att.prompt === 'string' || Array.isArray(att.prompt) ? att.prompt : null;
    if (!content) return null;
    const folded = { ...entry, type: 'user', message: { role: 'user', content },
        origin: att.origin, sourceUuid: att.source_uuid || null };
    const text = userText(folded);
    if (text && (isTaskNotification(text) || isPeerMessage(text))) return null;
    return folded;
}

function isPeerMessage(text) {
    const t = String(text || '').trimStart();
    if (!t.includes(PEER_TAG)) return false;
    return t.startsWith(PEER_TAG) || PEER_PREFIXES.some(pre => t.startsWith(pre));
}

/**
 * Pull the sender and the message out of a peer message, or null if it isn't one.
 *
 * @param {string} text the entry's user text
 * @param {object} [entry] the whole entry, for its `origin` — see above
 */
function parsePeerMessage(text, entry) {
    const origin = peerOriginOf(entry);
    if (origin && typeof origin.body === 'string') {
        return {
            from: origin.from || null,
            fromName: origin.name || null,
            text: origin.body.trim(),
        };
    }
    if (!isPeerMessage(text)) return null;

    const t = String(text);
    const at = t.indexOf(PEER_TAG);
    const open = /<cross-session-message([^>]*)>/.exec(t.slice(at));
    if (!open) return null;
    const attr = (name) => {
        const m = new RegExp(`${name}="([^"]*)"`).exec(open[1]);
        return m ? m[1] : null;
    };
    // Everything between the tags, which is also what drops the trailer. A
    // closing tag is expected but not required: a truncated final line is a
    // routine thing to read here, and half a message beats none.
    const rest = t.slice(at + open[0].length);
    const close = rest.lastIndexOf('</cross-session-message>');
    return {
        from: attr('from'),
        fromName: attr('from-name'),
        text: (close === -1 ? rest : rest.slice(0, close)).trim(),
    };
}

/** Pull the useful fields out of a task notification, or null if it isn't one. */
function parseTaskNotification(text) {
    if (!isTaskNotification(text)) return null;
    const tag = (name) => {
        const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text);
        return m ? m[1].trim() : null;
    };
    const num = (name) => {
        const v = tag(name);
        return v && /^\d+$/.test(v) ? Number(v) : null;
    };
    const taskId = tag('task-id');
    if (!taskId) return null;   // structurally not one of these after all
    return {
        taskId,
        // The id of the Task call that spawned it — the same key subagent
        // transcripts are filed under, so the UI can offer to open it.
        toolUseId: tag('tool-use-id'),
        status: tag('status') || 'completed',
        summary: tag('summary'),
        result: tag('result'),
        tokens: num('subagent_tokens'),
        toolUses: num('tool_uses'),
        durationMs: num('duration_ms'),
    };
}

// Slash-command invocations arrive as XML-ish tags inside a user message.
//
// The tag carries the leading slash — `<command-name>/context</command-name>` —
// and every renderer puts one back on, so the name is stored without it and
// there is one answer to whether it is there. Left in, the log drew `//context`.
// `<command-args>` is absent for a command that takes none.
function parseCommand(text) {
    if (!text) return null;
    const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(text);
    if (!name) return null;
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text);
    return { name: name[1].trim().replace(/^\/+/, ''), args: args ? args[1].trim() : '' };
}

// The tags a slash-command invocation is written in, removed whole. Only
// called once `parseCommand` has found a `<command-name>`: prose that merely
// mentions one of these tags is somebody saying something, not bookkeeping.
function stripCommandTags(text) {
    return String(text)
        .replace(/<(command-[a-z-]+)>[\s\S]*?<\/\1>/g, '')
        .trim();
}

/**
 * A user message as text, with a command invocation written the way it was typed.
 *
 * The conversation view renders a command from the parsed `{name, args}` and
 * never looks at the raw text, so for a long time nothing noticed that the tags
 * survive `stripEnvelope`. Everywhere that treats a prompt *as prose* did: the
 * first line of `<command-message>foo</command-message>\n<command-name>…` is the
 * whole of the first tag, so a session started by a slash command — which is
 * every scheduled run — took that as its title.
 *
 * Not folded into `stripEnvelope` for the reason given on it: deleting the tags
 * would lose the command rather than render it.
 */
function commandText(text) {
    const cmd = parseCommand(text);
    if (!cmd) return text;
    return `/${cmd.name}${cmd.args ? ' ' + cmd.args : ''}`;
}

/** The renderable half of a tool call: status, output, diff, subagent link. */
function resultPayload(block, entry, ctx) {
    const structured = entry.toolUseResult;
    const ev = {
        status: block.is_error ? 'error' : 'ok',
        resultTs: entry.timestamp,
    };

    // A Code Mode inner call's result is filed with `content: ""` and the real
    // one in `hostContent` beside it: read that, or Read, Write, MCP and
    // ExitPlanMode rows come up blank.
    const host = hostBlock(block, entry);
    if (host) {
        block = { ...block, content: host.content };
        if (host.is_error) ev.status = 'error';
    }

    let text = '';
    if (typeof block.content === 'string') text = block.content;
    else if (Array.isArray(block.content)) {
        // An image is described by `images` below and fetched on demand, so it
        // is left out of the text rather than standing in it as `[image]` —
        // which used to be all a Read of a screenshot showed.
        text = block.content
            .filter(c => c.type !== 'image')
            .map(c => (c.type === 'text' ? c.text : `[${c.type}]`))
            .join('\n');
    }

    // A script's `searchTools` lookup, filed with no text and its matches as
    // the structured result.
    if (!text && host === null && entry.isVirtual && Array.isArray(structured)) {
        text = JSON.stringify(structured, null, 2);
    }

    // Output too large to inline was spilled to a file; expose the path so the
    // UI can offer to load it rather than showing only the 2KB preview.
    const spill = /Full output saved to: (\S+)/.exec(text);
    ev.persistedPath = spill ? spill[1]
        : (structured && structured.persistedOutputPath) || null;

    // `toolUseResult` is an object for a call that produced structure and a bare
    // string — "Error: …" — on every error path. The fields above get away with
    // reading straight through it because a string answers `undefined` to every
    // property they want. The two below ask first, because what they are looking
    // for is exactly what an error case would plausibly carry, and an accidental
    // guard is one refactor away from not being one.
    const struct = structured && typeof structured === 'object'
        && !Array.isArray(structured) ? structured : null;

    ev.result = {
        text,
        stdout: structured && typeof structured.stdout === 'string' ? structured.stdout : null,
        stderr: structured && typeof structured.stderr === 'string' ? structured.stderr : null,
        patch: structured && structured.structuredPatch ? structured.structuredPatch : null,
        filePath: structured && (structured.filePath
            || (structured.file && structured.file.filePath)) || null,
        interrupted: !!(structured && structured.interrupted),
        backgroundTaskId: (structured && structured.backgroundTaskId) || null,
        // What you picked, for an AskUserQuestion. Keyed by the exact question
        // text — Claude Code's choice, not ours — with the chosen option label
        // as the value, several of them joined for a multi-select, or a typed
        // sentence when the answer went through "Other".
        //
        // The other half of that result, `questions`, is a verbatim echo of the
        // call's own input and is deliberately left behind: carrying it would
        // double the payload to repeat what the client already has.
        //
        // Without this the record of a decision showed the choices and not the
        // choice — every option drawn with the same mark, because the one fact
        // worth reading back was dropped here.
        answers: struct && struct.answers && typeof struct.answers === 'object'
            && !Array.isArray(struct.answers) ? struct.answers : null,
        // The plan that was *approved*, which is not always the plan that was
        // proposed: approving with a note appends `## Note from the user` to it
        // (see _answerConversation in runner.js) and editing it rewrites it.
        // `input.plan` keeps the proposal; this is what was agreed to, and the
        // note exists nowhere else.
        //
        // Carried whenever it is there rather than only when it differs from
        // the input. A field whose presence depends on whether the call and its
        // result were read in the same pass is the kind of difference a second
        // client cannot discover, and docs/api.md would have to describe two
        // shapes instead of one.
        plan: struct && typeof struct.plan === 'string' ? struct.plan : null,
        // Written only when true, so its absence is not "not edited" arriving
        // as a fact — it is the usual case saying nothing.
        planWasEdited: !!(struct && struct.planWasEdited),
        // The images a result carried — a Read of a PNG, a browser screenshot —
        // described but not included. Each is ~400 KB of base64 in the
        // transcript, re-sent on every load and every live tail if it rode
        // along here, and almost none are ever looked at; the client asks
        // `/tool-image` for one when its dropdown is opened. See toolResultImage.
        images: resultImages(block, struct),
    };

    // A Task/Agent call writes its own transcript keyed by the tool_use id.
    if (structured && structured.agentId) {
        ev.agent = {
            agentId: structured.agentId,
            agentType: structured.agentType || null,
            description: structured.description || null,
            model: structured.resolvedModel || null,
            isAsync: !!structured.isAsync,
            durationMs: structured.totalDurationMs || null,
            tokens: structured.totalTokens || null,
            toolUses: structured.totalToolUseCount || null,
        };
    }
    // A transcript on disk means the UI can open the subagent as its own view.
    const spawned = ctx.subagentsByToolUse && ctx.subagentsByToolUse.get(block.tool_use_id);
    if (spawned) {
        // The result's own account of itself wins where it has one, and the meta
        // file fills the gaps. Merged field by field rather than by spreading:
        // the result records absent fields as null, and a plain spread would let
        // those nulls overwrite values the meta file does know.
        const ref = agentRef(spawned);
        const own = ev.agent || {};
        ev.agent = { ...ref, ...own };
        for (const [k, v] of Object.entries(ref)) {
            if (ev.agent[k] == null) ev.agent[k] = v;
        }
        ev.agent.hasTranscript = true;
    }

    return ev;
}

/**
 * `{mediaType, width, height}` per image block in a tool result, in order.
 * Dimensions are what Claude Code recorded for a Read, and null for anything
 * else (an MCP screenshot says nothing about its size).
 */
function resultImages(block, struct) {
    if (!Array.isArray(block.content)) return [];
    const dims = struct && struct.file && struct.file.dimensions;
    const imgs = block.content.filter(c => c && c.type === 'image');
    return imgs.map(c => ({
        mediaType: (c.source && c.source.media_type) || 'image/png',
        // Only a single-image result can be matched to the one `file` it describes.
        width: imgs.length === 1 && dims && dims.displayWidth || null,
        height: imgs.length === 1 && dims && dims.displayHeight || null,
    }));
}

// The id formats Claude Code writes (`toolu_…`, and MCP's own), and nothing
// that could reach outside a JSON string when it is spliced into a needle.
const TOOL_USE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The `n`th image a tool result carried, read back out of the transcript.
 *
 * From the transcript, not from the file the Read named: that file may have
 * changed or gone since, and what is worth showing is what Claude saw.
 * Found with a byte search for the id rather than by parsing the file — a
 * transcript with screenshots in it runs to tens of megabytes, and only one
 * line of it is wanted. Every occurrence is tried, not just the first: the
 * needle can also turn up quoted inside some other entry's text.
 *
 * @returns {null | {mediaType: string, data: Buffer}}
 */
function toolResultImage(file, toolUseId, n = 0) {
    if (!TOOL_USE_ID.test(String(toolUseId || ''))) return null;
    if (!Number.isInteger(n) || n < 0) return null;
    let buf;
    try { buf = fs.readFileSync(file); } catch { return null; }
    const needle = Buffer.from(`"tool_use_id":"${toolUseId}"`);
    for (let at = buf.indexOf(needle); at >= 0; at = buf.indexOf(needle, at + needle.length)) {
        const start = buf.lastIndexOf(10, at) + 1;
        let end = buf.indexOf(10, at);
        if (end < 0) end = buf.length;
        let entry;
        try { entry = JSON.parse(buf.subarray(start, end).toString('utf8')); } catch { continue; }
        const content = entry && entry.message && entry.message.content;
        if (!Array.isArray(content)) continue;
        let block = content.find(b => b && b.type === 'tool_result' && b.tool_use_id === toolUseId);
        // A Code Mode inner call keeps its images in `hostContent`; see hostBlock.
        if (block) block = hostBlock(block, entry) || block;
        if (!block || !Array.isArray(block.content)) continue;
        const img = block.content.filter(c => c && c.type === 'image')[n];
        const src = img && img.source;
        if (!src || src.type !== 'base64' || typeof src.data !== 'string') return null;
        return { mediaType: src.media_type || 'image/png', data: Buffer.from(src.data, 'base64') };
    }
    return null;
}

/**
 * The identity of a subagent, as it travels with a tool event. Only identity —
 * size and mtime change constantly and this payload is re-sent on every tail.
 */
function agentRef(spawned) {
    return {
        agentId: spawned.agentId,
        agentType: spawned.agentType,
        description: spawned.description,
        spawnDepth: spawned.spawnDepth,
        hasTranscript: true,
    };
}

// System entries a reader actually wants to see. Everything else — turn timings,
// thinking-token counters, plugin reload chatter — is bookkeeping.
const NOTABLE_SYSTEM = new Set(['permission_denied', 'away_summary']);

function systemEvent(e) {
    const sub = e.subtype || '';
    const text = typeof e.content === 'string' ? e.content
        : (e.message && typeof e.message.content === 'string' ? e.message.content : '');

    // A hook that blocked the turn is worth showing; a hook that ran cleanly is not.
    if (sub === 'stop_hook_summary') {
        const failed = (e.hookErrors && e.hookErrors.length) || e.preventedContinuation;
        if (!failed) return null;
        return {
            id: e.uuid || sub + ':' + e.timestamp, kind: 'system', ts: e.timestamp,
            subtype: sub, isError: true,
            text: (e.hookErrors || []).join('\n')
                || e.stopReason || 'A stop hook prevented the turn from continuing.',
        };
    }

    const isError = e.level === 'error' || /error|failed|denied|blocked/i.test(sub);
    if (!isError && !NOTABLE_SYSTEM.has(sub)) return null;
    if (!text) return null;

    return {
        id: e.uuid || sub + ':' + e.timestamp, kind: 'system', ts: e.timestamp,
        subtype: sub, text: stripEnvelope(text), isError,
    };
}

// ---------------------------------------------------------------------------
// Subagents
// ---------------------------------------------------------------------------

/**
 * Map tool_use id -> record, for every subagent a session spawned.
 *
 * The size and mtime come along because a subagent has no other liveness signal:
 * its transcript is a plain file nobody closes, so "was it written to recently"
 * is how the UI tells a working agent from a stalled one.
 */
function readSubagentIndex(sessionDir) {
    const out = new Map();
    const dir = path.join(sessionDir, 'subagents');
    let files;
    try { files = fs.readdirSync(dir); } catch { return out; }
    for (const f of files) {
        if (!f.endsWith('.meta.json')) continue;
        let meta;
        try { meta = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
        if (!meta.toolUseId) continue;
        const agentId = f.replace(/^agent-/, '').replace(/\.meta\.json$/, '');
        const file = path.join(dir, `agent-${agentId}.jsonl`);
        // The meta file is written when the agent starts, so the transcript may
        // not exist for a moment. That is a running agent with nothing to show.
        let st = null;
        try { st = fs.statSync(file); } catch { /* not written yet */ }
        out.set(meta.toolUseId, {
            toolUseId: meta.toolUseId,
            agentId,
            agentType: meta.agentType || null,
            description: meta.description || null,
            spawnDepth: meta.spawnDepth || 1,
            file,
            bytes: st ? st.size : 0,
            mtimeMs: st ? st.mtimeMs : 0,
        });
    }
    return out;
}

const NEWLINE = Buffer.from('\n');

/**
 * Parse a subagent transcript from `from` bytes on, into render events.
 *
 * Returns {events, offset, size, reset}. `offset` only advances past lines that
 * ended in a newline, so a caller can hand it straight back to follow the file
 * as the agent writes — the same contract SessionIndex.readSince offers.
 */
function readSubagentTranscript(file, from = 0, ctx = {}) {
    let st;
    try { st = fs.statSync(file); } catch { return null; }
    if (st.size < from) return { events: [], offset: 0, size: st.size, reset: true };
    if (st.size === from) return { events: [], offset: from, size: st.size, reset: false };

    let buf;
    try {
        const fd = fs.openSync(file, 'r');
        buf = Buffer.alloc(st.size - from);
        fs.readSync(fd, buf, 0, buf.length, from);
        fs.closeSync(fd);
    } catch { return null; }

    const { entries, consumed } = parseLines(buf);
    // A last line still missing its newline is worth showing — an agent that
    // finished without one would otherwise lose its final message — but it is
    // not counted as consumed, so the next read picks it up again in full.
    if (consumed < buf.length) {
        const { entries: partial } = parseLines(Buffer.concat([buf.subarray(consumed), NEWLINE]));
        entries.push(...partial);
    }

    // Subagent entries are all flagged isSidechain; clear it so buildEvents keeps them.
    for (const e of entries) e.isSidechain = false;
    const { events } = buildEvents(entries, ctx);
    return { events, offset: from + consumed, size: st.size, reset: false };
}

// How much of a transcript's tail to read when all we want is the last thing
// that happened. Bounded, because this is polled while an agent runs and the
// file it is polling can be tens of megabytes.
const ACTIVITY_TAIL_BYTES = 64 * 1024;

/** The tail of a transcript as lines, or null. Bounded by ACTIVITY_TAIL_BYTES. */
function tailLines(file) {
    let st;
    try { st = fs.statSync(file); } catch { return null; }
    if (!st.size) return null;

    const from = Math.max(0, st.size - ACTIVITY_TAIL_BYTES);
    let buf;
    try {
        const fd = fs.openSync(file, 'r');
        buf = Buffer.alloc(st.size - from);
        fs.readSync(fd, buf, 0, buf.length, from);
        fs.closeSync(fd);
    } catch { return null; }

    const lines = buf.toString('utf8').split('\n');
    if (from > 0) lines.shift();   // reading from an offset lands mid-line
    return lines;
}

/**
 * The last few things a transcript shows the agent doing, oldest first.
 *
 * This is how a card says what a session is up to without anybody subscribing to
 * it. Reading the tail is what makes that affordable: no offsets to keep, no
 * watcher per session, and it costs the same on a forty-megabyte transcript as
 * on a new one. It also works for a session running in a terminal, which has no
 * runner here to ask.
 *
 * One headline per assistant message — the last interesting block in it — rather
 * than one per block, because a message that calls four tools is one step as far
 * as a reader is concerned.
 */
function recentActivity(file, want = 3) {
    const lines = tailLines(file);
    if (!lines) return [];

    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < want; i--) {
        if (!lines[i]) continue;
        const e = safeParse(lines[i]);
        if (!e || e.type !== 'assistant') continue;
        const content = e.message && e.message.content;
        if (!Array.isArray(content)) continue;
        for (let j = content.length - 1; j >= 0; j--) {
            const b = content[j];
            if (b.type === 'tool_use') { out.push({ text: describeTool(b), ts: e.timestamp }); break; }
            if (b.type === 'text' && b.text && b.text.trim()) {
                out.push({ text: firstLine(b.text, 70), ts: e.timestamp });
                break;
            }
        }
    }
    return out.reverse();
}

/**
 * The last thing a transcript shows the agent doing — the subagent equivalent of
 * the working pulse in the session rail. Returns {text, ts} or null.
 */
function lastActivity(file) {
    return recentActivity(file, 1)[0] || null;
}

/**
 * The items out of a `TodoWrite` call's input, whatever shape they arrived in.
 *
 * Two shapes occur on disk and neither is announced. The key is `todos`, except
 * when it is `tasks` — `web/app.js` has read `i.tasks || i.todos` for as long as
 * it has rendered the block, so both are accepted here and the client stops
 * guessing. And the array is sometimes a *string* holding the array's JSON:
 * there is a transcript on this machine whose `input.todos` is
 * `"[{\"content\": …}]"`, and until this repair that whole session reported no
 * progress at all.
 *
 * The `Array.isArray` test has to run *after* the parse. A `JSON.parse` that
 * succeeds into `"nope"` or `{}` is precisely the failure a naive repair
 * introduces.
 */
function todoInput(input) {
    let items = input && (input.todos !== undefined ? input.todos : input.tasks);
    if (typeof items === 'string') {
        try { items = JSON.parse(items); } catch { return []; }
    }
    return Array.isArray(items) ? items : [];
}

/**
 * The current todo list out of a transcript's tail: {items, ts} or null.
 *
 * The newest TodoWrite in the tail is the current list — the tool is called with
 * the whole list every time, so the most recent call is the whole answer and
 * there is nothing to accumulate. Read from the same buffer the headlines come
 * from, so a card costs one read rather than two.
 *
 * A session whose last TodoWrite has scrolled out of the tail reports null and
 * simply shows no list. Widening the window to chase it would make every card
 * more expensive to spare the oldest ones a missing line.
 */
function todoList(file) {
    const lines = tailLines(file);
    if (!lines) return null;

    for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i] || !lines[i].includes('TodoWrite')) continue;
        const e = safeParse(lines[i]);
        if (!e || e.type !== 'assistant') continue;
        const content = e.message && e.message.content;
        if (!Array.isArray(content)) continue;
        for (let j = content.length - 1; j >= 0; j--) {
            const b = content[j];
            if (b.type !== 'tool_use' || b.name !== 'TodoWrite') continue;
            const items = todoInput(b.input);
            if (!items.length) continue;
            return { items, ts: e.timestamp };
        }
    }
    return null;
}

/**
 * How far through its todo list a session is: {done, total, …} or null.
 *
 * Returns the same five keys `bridge/tasks.js` returns off the task directory,
 * so the two sources behind one documented field cannot disagree about their
 * shape. They did: this one had `ts` and no `idle`, the directory had `idle` and
 * no `ts`, and `docs/api.md` described a third thing that was neither.
 */
function todoProgress(file) {
    const list = todoList(file);
    if (!list) return null;

    const { items, ts } = list;
    const active = items.find(t => t && t.status === 'in_progress') || null;
    const done = items.filter(t => t && t.status === 'completed').length;
    return {
        done,
        total: items.length,
        // What it is on right now, which is the useful half of a todo list you
        // are only glancing at.
        current: active ? (active.content || active.activeForm || null) : null,
        // Worth knowing that nothing is moving: a list with work left and
        // nothing in progress is a session that has stopped, not one that is
        // between steps.
        idle: !active && done < items.length,
        ts,
    };
}


module.exports = {
    parseLines, scanMeta, buildEvents, branchPoint, readSubagentIndex, readSubagentTranscript,
    toolResultImage, lastActivity, recentActivity, todoProgress, todoList, todoInput,
    describeTool, stripEnvelope, firstLine, stripCommandTags, parseCommand, commandText,
    parsePeerMessage, trailCheckout,
    SCRIPT_TOOL, POLL_TOOL, SCRIPT_ERROR_PREFIX, isScriptHookRefusal,
    parseScriptEvent, polledScriptEvents, isEventDelivery,
};
