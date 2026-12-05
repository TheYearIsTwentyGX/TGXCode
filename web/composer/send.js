// Sending from the live composer: sizing the box, turning the send controls on
// and off together, the optimistic chip a message shows until the transcript has
// it, and whether Enter sends. Moved out of app.js as it was.
//
// Imports app.js and its siblings, which import it back. That is safe only
// because nothing here reads an imported binding while the module evaluates —
// every use is inside a function called later. Keep it that way: a top-level
// `const X = someImport(...)` runs before app.js's body and throws in the
// temporal dead zone, and only loading the page shows it. state.js, dom.js,
// api.js, boot.js and format.js import nothing, and icons.js only dom.js, so
// reading those at load is fine; nothing else here is.

import { post } from '../api.js';
import { BOOT_PREFS } from '../boot.js';
import { dom, toast } from '../dom.js';
import { state } from '../state.js';
import { applyRunner, lockedNow, restoreToComposer, saveDraft, scrollToEnd } from '../app.js';
import { renderUser } from '../transcript/rows.js';
import { clearAttach, readyAttachments, revokePreviews } from './attachments.js';
import { live } from './slash.js';
import { renderPins } from '../snippets/pins.js';
import { openSessionSoon } from '../transcript/conversation.js';
import { branchFor, cancelBranch } from './branch.js';
import { enter } from '../motion.js';
import { syncComposerFind } from './find.js';
import { agentOf } from '../capabilities.js';

// ── composer ─────────────────────────────────────────────────────────────

/**
 * Size a textarea to its contents.
 *
 * `height: auto` first so the box can shrink again — scrollHeight never reports
 * less than the height already set, so measuring without clearing it makes a
 * textarea that only ever grows.
 */
export function grow(ta, min, max) {
    ta.style.height = 'auto';
    ta.style.height = Math.max(min, Math.min(max, ta.scrollHeight)) + 'px';
}

// Never below the button height, so an empty composer stays centred.
//
// Also where find-in-message hears about a value written from code — a send
// clearing the box, a draft loaded on switching session — since every such
// write is followed by this and none of them fires `input`.
export const autoGrow = () => { grow(dom.input, 38, 220); syncComposerFind(); };


/**
 * Every way of sending from this composer turns on and off together.
 *
 * The pinned snippets are in it because each one is an ordinary message with a
 * written-out text, so it goes into the same transcript by the same path — which
 * is the argument the LGTM button's line here used to make on its own, back when
 * there was exactly one of them.
 */
export function enableSend(on) {
    dom.btnSend.disabled = !on;
    if (dom.btnSteer) dom.btnSteer.disabled = !on;
    dom.btnSnippets.disabled = !on;
    // Drawn by Preact, so turned off by a render that reads dom.btnSend rather
    // than by writing to its buttons.
    renderPins();
    // Attaching needs a session for the same reason sending does — the file goes into
    // *that* session's checkout — so it turns on and off with them.
    dom.btnAttach.disabled = !on;
    // And so does scheduling, which is a send with a time on it.
    dom.btnLater.disabled = !on;
}

// ── optimistic sends ─────────────────────────────────────────────────────
// A message you have just sent is not in the transcript yet, and cannot be: the
// bridge never writes transcripts, `claude` appends the user entry itself, and the
// bridge only learns of it on the next poll of the file. On a cold start — spawning
// the process and resuming a long transcript before it reads its first line — that
// is seconds, which looks exactly like a Send that did nothing. So the row is drawn
// here at the click, and the real one takes its place when it arrives.

// How long a drawn-but-unconfirmed row may stand. Long enough to clear a cold start
// and a poll; erring long costs nothing, because the row is right and only
// unconfirmed.
const PENDING_MS = 30000;

/**
 * Draw the message that has just been sent, ahead of the transcript.
 *
 * Only ever one at a time: pressing Enter twice in the same moment sends a second
 * message the bridge queues, and a queued message is already shown as a chip.
 */
function showPendingSend(sessionId, text, files, previews) {
    if (state.pendingSend) return revokePreviews(previews);
    // The real renderer, so the swap when the transcript catches up is one node for
    // another and not a reflow. No `ts`: clockOf gives an empty gutter for a missing
    // one, and the marker on it says what that means. Sending the local clock
    // instead would print a time the transcript is then free to disagree with —
    // a cold start really does record the entry a second or more later.
    // The object URLs and the file list, so the row that appears the instant you press
    // Enter is the row the transcript will replace it with — thumbnail, cards and all —
    // rather than a bare line of text that grows a screenshot a second later.
    const node = renderUser({
        kind: 'user', text, ts: null,
        images: (previews || []).map(url => ({ dataUri: url })),
        files: (files || []).map(f => ({ relPath: f.relPath, name: f.name, size: null })),
    });
    node.dataset.pending = '1';
    dom.log.append(node);
    enter(node, { as: 'arrive' });
    state.pendingSend = {
        sessionId, node, previews, timer: setTimeout(clearPendingSend, PENDING_MS),
    };
    state.pinned = true;
    scrollToEnd(false);
}

/**
 * Take the pending row down, however it ended.
 *
 * Nothing here has to hand the text back: a row that is retired because the
 * transcript arrived has been replaced by the real thing, and every other route —
 * a refused POST, a send-failed, a session that went away — either restores the
 * composer itself or still holds the text in state.unsent.
 */
export function clearPendingSend() {
    const p = state.pendingSend;
    if (!p) return;
    clearTimeout(p.timer);
    state.pendingSend = null;
    p.node.remove();
    // The row was the last thing holding these; the transcript's own copy of the
    // image comes from the transcript.
    revokePreviews(p.previews);
}

export async function sendMessage(opts = {}) {
    const { text: override = null, canned = false } = opts;
    let { fork = false, steer = false } = opts;
    const text = override != null ? override : dom.input.value.trim();
    // Attachments only ride on a message that came out of the box. A canned send — a
    // snippet that sends itself, a follow-up card — must not walk off with a screenshot
    // you staged for something else, by the same argument that leaves the half-typed
    // text alone.
    const files = override == null ? readyAttachments(live) : [];
    // A screenshot with nothing typed under it is a message: "look at this" is the
    // whole content of it.
    if ((!text && !files.length) || !state.current) return;
    const sessionId = state.current.sessionId;

    // Edit and branch. A canned send is not the message you were editing, so it
    // goes to this session as usual and leaves the branch waiting for the one that is.
    const branch = canned ? null : branchFor(sessionId);
    if (branch && branch.first) return branchAsNewSession(text, files, opts);
    if (branch) fork = true;
    // A branch is a copy, and there is nothing running in a copy to interrupt:
    // the edited turn goes there as an ordinary send.
    if (fork) steer = false;

    // The lock is a rule, not a disabled button. Greying out the buttons left
    // Enter — and every internal caller, a snippet included — going straight past it
    // into the two-writers case the whole thing exists to prevent. Branching is
    // exempt: a fork is the way out, and it writes to a new transcript rather
    // than this one.
    if (!fork && lockedNow()) {
        toast('This session is running elsewhere. Branch off a copy, or choose '
            + '“Send anyway”.', 'warn');
        dom.lockFork.focus();
        return;
    }

    // Only a message that came out of the box empties the box — and only then is
    // the saved draft gone with it. A canned send leaves a half-written message
    // where it was, rather than dropping it on the way past.
    // Taken before the strip is emptied, because emptying it is what would revoke them.
    const previews = files.length
        ? live.attach.filter(a => a.previewUrl).map(a => a.previewUrl)
        : [];

    if (override == null) {
        dom.input.value = '';
        autoGrow();
        saveDraft(sessionId, '');
        clearAttach(live, { revoke: false });
    }

    // Drawn in the same frame the box empties, so the message moves from one to the
    // other rather than vanishing. Only a message that goes straight to the process,
    // though: one the bridge queues must not appear at the foot of the log, because
    // the foot of the log is *after* output that is still streaming above it — and a
    // queued message already has somewhere to be seen, as a chip on the composer.
    // The runner state is the same thing the button reads to decide whether it says
    // Queue or Send. The bridge's own answer is better, but it only arrives after
    // the await, and waiting for it is the delay this exists to remove. A fork is
    // left out because the copy gets its own transcript, and this log with it.
    const runner = state.runner;
    // A steer while a turn runs is a chip until the interrupted turn ends and it
    // goes out, so it is drawn there and not here; idle, it is a Send.
    const willQueue = Boolean(runner
        && (runner.state === 'busy' || runner.state === 'starting'));
    if (!fork && !willQueue) showPendingSend(sessionId, text, files, previews);
    // No row was drawn, so nothing is going to hand these back.
    else revokePreviews(previews);

    enableSend(false);

    // Whether the bridge took it — sent or queued. Callers that need to know
    // (the orchestrator page records a decision as answered only once its answer
    // is on its way) read the return; everyone else ignores it.
    let sent = false;
    try {
        const r = await post(`/api/sessions/${sessionId}/send`, {
            text,
            // Paths, not bytes: every one of these is already on disk, written by the
            // attachments route before its chip appeared.
            attachments: files,
            fork,
            // The turn to branch from. The bridge works out where to cut from it,
            // and refuses it without `fork`.
            ...(branch ? { fromUuid: branch.uuid } : {}),
            // Steer now: interrupt the running turn and make this the next one.
            ...(steer ? { steer: true } : {}),
            model: dom.model.value || null,
            effort: dom.effort.value || null,
            permissionMode: dom.perm.value,
        });
        // Only a message that actually went to the process needs holding here:
        // if it died before answering, this is the only surviving copy of what
        // was typed. A queued one is still on the bridge, which hands the whole
        // queue back on failure. Canned text is not worth holding at all — it is
        // a button press away, and it is long.
        if (!r.queued && !canned) state.unsent.set(sessionId, text);
        sent = true;
        applyRunner(r.status);
        if (r.steered) sayHowSteered(r);
        if (!r.queued) {
            state.pinned = true;
            scrollToEnd(false);
        } else {
            // Our reading of the runner was behind the bridge's — another window
            // sent a moment ago, or the session is being held somewhere else. The
            // chip is the honest home for a queued message, so the row gives way.
            clearPendingSend();
        }
    } catch (err) {
        clearPendingSend();   // it never reached the bridge; the log must not claim it did
        // The files are still on disk, so handing their metadata back is enough to put
        // the chips where they were.
        if (!canned) restoreToComposer(text, files);
        // The same send again. The text is back in the box (or, canned, in `opts`),
        // and a branch is still in state, so this repeats exactly what was asked.
        toast(`Could not send: ${err.message}`, 'error', {
            action: { label: 'Retry', onClick: () => sendMessage(opts) },
        });
    } finally {
        enableSend(Boolean(state.current));
    }
    return sent;
}

/**
 * What a Steer now came to, when the chip alone would not say it. An interrupt
 * needs no words — the turn ends and the steering chip goes out. A card answered
 * with the message, or a process that had to be restarted, does.
 */
export function sayHowSteered(r) {
    const who = agentOf().name;
    if (r.steered === 'denied') {
        toast(`${who} was waiting on you, so your message went in as the answer to that card.`, 'info');
    } else if (r.steered === 'killed') {
        toast(`${who} did not answer the interrupt, so its process was restarted. Your message goes first.`, 'warn');
    }
}

/**
 * Branch from turn 1: there is nothing before it to keep, so the copy is simply a
 * new session in the same folder with the edited text as its first message.
 */
async function branchAsNewSession(text, files, opts) {
    const cur = state.current;
    dom.input.value = '';
    autoGrow();
    saveDraft(cur.sessionId, '');
    clearAttach(live, { revoke: true });
    enableSend(false);
    try {
        const r = await post('/api/sessions', {
            cwd: cur.cwd,
            prompt: text,
            // Same folder, so the same attachments directory: the paths resolve.
            attachments: files,
            model: dom.model.value || null,
            effort: dom.effort.value || null,
            permissionMode: dom.perm.value,
            // A probe's branch is a probe.
            ...(cur.test ? { test: true } : {}),
            // And a Code Mode session's is one.
            ...(cur.codeMode ? { codeMode: true } : {}),
        });
        cancelBranch();
        openSessionSoon(r.sessionId);
    } catch (err) {
        restoreToComposer(text, files);
        toast(`Could not start the session: ${err.message}`, 'error', {
            action: { label: 'Retry', onClick: () => sendMessage(opts) },
        });
    } finally {
        enableSend(Boolean(state.current));
    }
}

/** A turn that never started: give the text back, and offer the way forward. */
export function handleSendFailure(f) {
    // Everything the process was holding, in send order — the turn it died on
    // plus whatever was still queued behind it. Only what somebody typed: the
    // bridge leaves its own messages out of `unsent`, and owedBack makes sure.
    const owed = owedBack(f.unsent);
    const text = owed.length
        ? owed.join('\n\n')
        : (state.unsent.get(f.sessionId) || '');
    state.unsent.delete(f.sessionId);
    // The turn never started, so nothing is coming to replace the row. This arrives
    // as an event rather than as a refused POST — a process that died on the write,
    // a session already held in a terminal — and can be about a session that is not
    // the one on screen, hence the check.
    if (state.pendingSend && state.pendingSend.sessionId === f.sessionId) {
        clearPendingSend();
    }

    const onCurrent = state.current && state.current.sessionId === f.sessionId;
    if (text) {
        if (onCurrent) restoreToComposer(text);
        else saveDraft(f.sessionId, text);   // waiting when they come back
    }

    if (f.kind === 'busy-elsewhere' && onCurrent && text) {
        toast(`${f.message} Your message is back in the box.`, 'warn', {
            action: { label: 'Branch off a copy', onClick: () => sendMessage({ fork: true }) },
        });
    } else if (onCurrent && text && f.kind !== 'branch-refused') {
        // The text is in the box, so sending the box is sending it again — and a
        // branch still in state branches again. Not offered for a refused branch:
        // the CLI refuses the same cut the same way every time, and ✕ on the
        // banner is the way on from there.
        toast(`${f.message} Your message was put back.`, 'error', {
            action: { label: 'Retry', onClick: () => sendMessage() },
        });
    } else {
        toast(text ? `${f.message} Your message was put back.` : f.message, 'error',
            { ms: 9000 });
    }
}


/**
 * Is this text one the bridge wrote into a conversation, rather than one a
 * person typed? The envelopes of bridge/envelopes.js and a wake-up's heading —
 * anchored at the start, as the transcript's own parsers are.
 *
 * The bridge already keeps these out of everything it hands back (`origin` on a
 * queue entry, Runner#_splitOwed). This is the client's half of the same rule,
 * for the strings that come back without an origin — a Stop's `dropped`, a
 * `send-failed`'s `unsent` — and for a bridge older than the rule: an
 * `<orchestrator-inbox>` nudge pasted into somebody's composer reads as a
 * message they wrote.
 */
const BRIDGE_TEXT = /^\s*(?:<orchestrator-inbox[\s>]|<orchestrator-message[\s>]|<session-handoff[\s>]|\(TGXCode wake-up you set at )/;
export function isBridgeText(text) {
    return BRIDGE_TEXT.test(String(text || ''));
}

/** Of texts handed back by the bridge, the ones owed to the composer. */
export function owedBack(texts) {
    return (texts || []).filter(t => t && !isBridgeText(t));
}

/**
 * Does this Enter send, or break the line?
 *
 * `keyboard.composerSend` picks between two shapes. `'enter'` is the chat
 * convention and what this app has always done: Enter sends, Shift+Enter is a
 * newline. `'ctrl-enter'` swaps them, which is what you want when a message is
 * three paragraphs and Enter sending it halfway through is a real cost.
 *
 * Ctrl/Cmd+Enter sends in both. It used to be the only way and fingers
 * remember, and it is unambiguous under either mode.
 *
 * Alt+Enter is a newline throughout, and `isComposing` keeps an IME's Enter for
 * the IME — it is picking a candidate, not finishing a message.
 */
export function enterSends(e) {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return false;
    if (e.altKey) return false;
    if (e.ctrlKey || e.metaKey) return true;
    if (e.shiftKey) return false;
    return BOOT_PREFS.keyboard.composerSend !== 'ctrl-enter';
}

/**
 * The strip under the composer. Empty in the usual mode — Enter sends, as it does
 * everywhere — and only said when Enter has been made a newline, which is the
 * mode somebody would otherwise trip over.
 */
export function paintComposerHint() {
    dom.composerHint.textContent = BOOT_PREFS.keyboard.composerSend === 'ctrl-enter'
        ? 'Ctrl+Enter to send'
        : '';
}
