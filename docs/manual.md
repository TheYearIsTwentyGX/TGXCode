# TGXCode — manual

Everything the app does, at length: the panes, the settings, the rules that are
not obvious from looking at them, and how two instances of the bridge coexist.

[`README.md`](../README.md) is the short version — what this is, how to install
it, and how the pieces fit together. Start there if you have not already.

---

## Using it

| | |
|---|---|
| **Left rail** | Every session on disk, grouped by project. Worktrees fold under the checkout that owns them. Sessions a schedule started fold into a **Scheduled** section inside their project's card, shut until you open it — they are the same work in the same directory, but a fortnight of nightly reviews between you and the conversation you want is what the rail exists to prevent. Each is named after the schedule and the day it ran. A green dot means the transcript changed in the last 90 seconds — something is working. |
| **Ordering** | Sessions within a project go by when *you* last wrote, not by last activity. Sorting on activity meant a busy agent kept bumping its session to the top and shuffling the rest out from under the cursor. The timestamp on each row is the one it sorts by. The project cards themselves are ordered by the button beside *Hide finished*: most recent and then held still (the default), most recent and moving up when something happens, alphabetical, or custom — drag a project's heading. See *The rail is sorted on load*. |
| **Hide finished** | The filter at the head of the rail hides sessions whose pull requests are all merged or closed, with a count of how many it is hiding — the rail's standing question is what is still going on. Orchestrators are never hidden: a merged PR is a batch of their work landing, not the orchestrator finishing, and their workers stay nested under them. Remembered per browser. |
| **Pin / archive** | Hover a row for its two buttons, or use the ones beside the session title. Pinned sessions sit in their own group at the top, across projects. Archived ones collapse into a group at the bottom. |
| **Conversation** | Your turns, Claude's replies with syntax-highlighted code, and one collapsible block per tool call. A run of tool calls between one message and the next folds into a single row — *16 tool calls · Bash ×6 · Read ×7* — which opens to the rows themselves; see *Folded tool calls*. Edits render as diffs, and output too large to inline loads on demand. |
| **Plans & questions** | When Claude presents a plan or asks a multiple-choice question, the turn stops on a card at the foot of the transcript. A plan can be approved, approved with a note to bear in mind, or sent back with what to change; approving picks the mode the work continues in. Questions are answered by picking, with an *Other* row for none-of-the-above. |
| **Subagents** | The first chip row under the title, one per subagent, with a light for how it is going and a line of what it is doing. Click to switch the pane over to it; `Esc` or the breadcrumb comes back. |
| **Pull requests** | Every PR the session raised, on the line under the title, each with a glyph and a colour for where it has got to — draft, open, approved, changes requested, checks running or failing, conflicting, merged, closed. Hover for the status in words, the title, and how the checks stand. Merged and closed ones stay, dimmed, so the line is the session's whole PR history rather than only its newest. The **Auto-fix** chip beside an open one wakes the session when its checks fail, it gets a review or it conflicts, and holds **Merge when ready**; see *PR autopilot*. |
| **Dev servers** | The second chip row. Green means the port is answering right now; click to show its page — in DevBrowser, starting it if it isn't running, or in the window's own browser preview, as Settings → DevBrowser says. See *The browser preview*. The button on the end shuts the server down — one click arms it, the next signals. |
| **Task board** | `Ctrl+2`, or *Tasks* in the top bar (unless you moved or hid it — see *The bar*) with a count of how many sessions are blocked on you. Four columns over everything outstanding: **Needs you** (a permission, a plan or a question waiting, or a turn that failed), **Working**, **Suggested** — every open task from every session, not only the conversation you have open — and **Idle**. Archived sessions are not on it; that is what archiving is for. A task card starts the work or opens it to read; a session card opens the conversation, and the button that appears on hover archives it. Idle leads with what has moved today and *Show all* pages in the rest. Nothing on it reorders while you read — see *The rail is sorted on load*. |
| **Dashboard** | `Ctrl+4`, or its button in the top bar, with a count of how many places are unfinished. It lists, per project, every directory holding uncommitted changes and every pull request still open, with the sessions that worked there as links back into the conversation. |
| **Open folder** | The folder button by the title shows the session's working directory in the host's file manager — on Linux whatever `xdg-open` picks, and from WSL, Windows File Explorer through the `\\wsl.localhost` share. |
| **Composer** | Sends to the session, resuming it in place — the same transcript a terminal would append to. |
| **Snippets** | Messages you send often, behind the icon beside *Send* — and on the Start-a-session box too. Each one says where it lands (replace the box, add to the end, insert at the cursor), whether it sends itself, and which permission mode it sends under; `{{placeholders}}` in the text become a small form to fill in first. They sit in coloured groups, in an order you set by dragging or with the arrows, and any of them can be **pinned** to a button of its own. **LGTM** ships pinned: it sends a written instruction to put the change on a pull request if it is not on one already, run the project's checks, merge once they pass, and file anything it noticed along the way as a suggested task — and to stop and say so if something blocks it. One click, no confirmation over the top; the session still asks for what its permission mode makes it ask for, and a half-typed message in the box survives the press. **Right-click any snippet** — a row in the list or a pinned button — to use it once some other way than the way it is set up: the LGTM text in the box to edit rather than sent, or a snippet that normally just sits there sent as it is. It changes nothing about the snippet. Edit them under *Snippets* in Settings. |
| **Send queue** | Write while an agent is working and the message waits, listed above the composer in send order. When the agent next starts a tool call it is handed to the running turn, which reads it after that step — the chip is marked ↳ and the header says *read after the current step*. A waiting message can be expanded, reordered, pulled back for editing, or dropped; a handed one can still be pulled back or dropped until the turn reads it, but no longer reordered. `Shift+Tab` out of the composer to work through them without the mouse. |
| **Suggested** | The panel beside the transcript. An agent that notices work outside what it was asked to do files it there, with the prompt already written. Each one folds to its title, and the ⤢ on a row opens it at full width to read; *Start* runs it, *Edit first* opens it in the Start dialog, *Dismiss* puts it away. *Hide* collapses the whole panel to a strip. |
| **Quota pill** | The 5-hour and weekly windows in the header, yellow near a limit and red at one. When a window gets worse it flashes a ring in that colour rather than toasting — `claude` reports a limit on every turn while it holds, and a toast per turn was a column of identical warnings. The pill itself is the short form, *5h 34% 7d 12%*; the popover has each window's bar and its *resets in* figure, which counts down every second, in seconds inside the last hour. The popover gives each window a pace line, *at this rate 100% at 14:20*, and an amber notch on the pill means one is on course to run out before it resets (*How fast the quota is going*). With Codex installed, its meter sits beside Claude's (*Codex, the second runtime*). With a second account (*Settings → Accounts*) the pill is the open chat's account by name, with a dot for each other one: green, yellow near a limit, red at one, grey when nothing is known. The popover then has every account. The pill stays up with no reading, because its popover holds **Restart bridge**. |
| **Claude version** | A yellow badge that appears only when Claude Code is behind — `Claude ↑ <version>` when a newer one is out on your update channel, or *N on old Claude* when sessions are still running a binary older than the one installed. Its popover links those sessions and has **Update now** (`claude update`, on this machine only); right-click it for *Update to …* or *Open changelog*. Running sessions keep their binary until their process ends. |
| **Skills, MCP, Subagents** | Three whole-screen pages in the More menu, beside Hooks, for the files the agents load: every skill with an importer that scores what a skill will run, every MCP server both runtimes load, and Claude Code's `.claude/agents`. See *The Skills page*. |
| **Mentions** | `@` in the composer lists the other sessions running on this machine and inserts the one you pick as `@[name]` — the name an agent addresses it by. |

Shortcuts: `Enter` send (or `Ctrl+Enter`, and *Settings → Keyboard* swaps the
two), `Ctrl+1`–`Ctrl+9` the nine things the main pane can show, `Ctrl+F` find
in the conversation with `F3`/`Shift+F3` for the next and previous match,
`Ctrl+H` find and replace in the message you are writing (`Ctrl+Alt+F` for
find alone), `Ctrl+B` / `Ctrl+I` / `Ctrl+E` bold, italic and code there (*Formatting
the message* has the rest),
`Ctrl+K` the command palette (sessions, views and every header button in one
searchable list; press it again with words typed to hand them to the rail's
filter), `Ctrl+Shift+K` the rail filter, `Ctrl+N` new session, ``Ctrl+` `` the terminal, `Ctrl+/`
snippets, `Ctrl+P` / `Ctrl+M` cycle the composer's permission mode and model
(`Shift` for backwards), `Alt+↑` / `Alt+↓` the session above or below in the
rail (as drawn, so shut cards and Hide finished are skipped), `Alt+PgUp` /
`Alt+PgDn` the previous or next message you sent — none of the four while you
are typing in a field — `Esc` leave a subagent or close whatever is on top,
`Ctrl+R` reload, `Ctrl+±` zoom, `F12` devtools.

![The command palette: a session, a view and two searches for one word](screenshots/palette.png)

Every one of those but the last three can be remapped — see *Settings*. The last
three belong to the Electron shell rather than the page, which is why they
cannot.

In the send queue, `Shift+Tab` from the composer reaches the message you wrote
last, and from there: `↑`/`↓` pick, `Alt+↑`/`Alt+↓` move it (not once it has
been handed to the running turn), `Space` show it in full, `Enter` take it back to
the composer to reword, `Esc` drop it.

### Subagents are sessions too

Claude Code writes a subagent's conversation to its own file, next to the
transcript that spawned it:

```
<session-id>/subagents/agent-<id>.jsonl        the subagent's conversation
<session-id>/subagents/agent-<id>.meta.json    {agentType, description, toolUseId}
```

So a subagent gets the same treatment a session does — it is rendered by the
same code, and it streams while it runs. The chip row lists them in the order
they were spawned; clicking one switches the pane over to it and starts tailing
its file. Both panes stay mounted, so the session keeps streaming behind you and
neither loses its scroll position.

**Status comes from two places, because it has to.** Whether an agent is still
going is in the *parent* transcript — a `Task` call with no result yet is an
agent still running — and the app already has those events, so the light changes
the moment the call returns without asking the bridge anything. What the agent is
*doing* is only in the agent's own file, so the bridge tails the last 64KB of it
and reports the last thing that happened. That is the line on the chip.

The two together also catch the case neither can catch alone: a call with no
result whose file has not been touched in 90 seconds is not working, it is a
session that went away mid-call. The light stops pulsing and the chip says how
long it has been idle, rather than showing green for something that has stopped.

**A subagent finishing is not a turn you took.** Claude Code delivers that news
as a *user* message, because a conversation has no other channel — so left alone
it renders as though you had personally pasted a block of XML at yourself. It gets
its own event instead, showing the summary, what the run cost, and a way into the
transcript. The same entry is skipped when counting turns and when working out
when you last spoke, which matters more than it sounds: the rail sorts on that,
so an agent finishing would otherwise reorder your session list on its own.

These are recognised by the message *starting* with `<task-notification>` — or
with the `[SYSTEM NOTIFICATION - NOT USER INPUT]` preamble, which is addressed to
the agent when its prompt is assembled and does not reliably reach disk. Anchored
at the start rather than matched anywhere, because quoting one of these back into
a conversation is a thing people do, and a quote really is a turn you took.

Subagents don't take messages — the composer greys out while you are reading one.
A subagent that spawned its own subagents shows them inside its transcript, at
the `Task` call that spawned them, rather than flattening them into the session's
chip row where they did not happen.

### Suggested follow-ups

Agents notice things. "There's a shortcoming here, but that's outside the scope
of this PR" is a sentence every long session produces at least once, and until
now it went nowhere: the agent had already written the prompt for the session
that would fix it, and there was no way to hand that over.

So sessions this app starts get a tool they would not otherwise have —
`suggest_session`, from a small MCP server in `bridge/mcp.js` that the
runner attaches with `--mcp-config`. The agent calls it with a prompt, a reason,
and optionally a directory; the call lands in the transcript like any other tool
call; the panel beside the conversation draws it as a task you can start in one
click.

**It sits beside the transcript rather than in it.** The log is a record of what
happened; an offer is the one thing in the pane that has not happened yet, and it
is a decision waiting on you rather than an event. Inline it interrupted the
reading and scrolled away; in the aside it stays put and stays optional. Each
task folds to its title — all of them, whatever you have decided about them, so
the panel reads as a list of what is on offer rather than a column of prompts —
and the panel itself folds to a strip, so a session that suggested six things is
not permanently narrower than one that suggested none. Whether the panel is open
is remembered across sessions, like the terminal pane's height; which tasks you
opened is not, because they are long and folding them again is the point.

**The ⤢ on a row opens the task at a readable width.** 300px is right for
scanning a list and wrong for reading a prompt written to brief an agent that has
none of your context — those run to paragraphs, and judging one means reading all
of it rather than the first two lines. The same three buttons are in the dialog as
on the card, because a dialog you have to close before you can act on what it told
you is a dialog that made you read twice. *Copy prompt* puts the source on the
clipboard rather than the rendered markdown.

**The server stores nothing, and that is the design.** The offer is already in the
transcript, which is the copy that survives a restart, shows up in a second
window, and can be read out of a session this bridge does not own — the same way
a pending plan already is. A second copy would only be something to drift.

What *is* the app's is what you did about it. Started or dismissed is a decision
you made rather than something the agent said, so it lives in
`~/.local/share/tgxcode/suggestions.json` beside `flags.json`, and it is
pruned when the transcript goes. Both are undoable: dismiss is the easy one to
hit by accident, and the suggestion is still sitting in the transcript either way.

A started suggestion runs in `plan` mode regardless of the mode it was raised in.
A prompt written by one agent for another has had no human read it as an
instruction yet, and the first thing the new session should do is say what it
intends to do about it.

The directory is only named on a task that would run somewhere other than where
the conversation is happening. Almost none do, and repeating the same path down
the panel is noise saying nothing — but one pointed at a different checkout is
worth knowing about before you start it.

**A task no longer needs its conversation open to be found.** The rescan that
already reads every transcript collects the offers as it goes — `scanMeta` puts
them on `meta.suggestions`, cached with the rest of the index — and
`GET /api/suggestions` answers with every one of them across every session, each
carrying the decision joined on from `suggestions.json`. The aside beside a
transcript reads that same route scoped to one session rather than lifting the
cards out of the event stream, so there is one answer about a task rather than
two that can disagree.

**They still die with their transcript.** The index is derived and nothing else:
delete a session and its tasks go with it, decisions included. Keeping one alive
past its session would mean copying the title, the reason and the prompt into
state this app owns, and content coming from anywhere but Claude Code's
transcripts is the line held everywhere else here. Being findable without the
conversation being *open* was the actual complaint; outliving the conversation
*existing* was not.

The tool is on `--allowedTools`, so filing one never raises an approval card —
a permission prompt for "may I suggest this?" is noise. Only sessions the bridge
starts have it; a session you started in a terminal will not.

### Sessions can talk to each other

Claude Code gives every running session a name and an inbox of its own, and an
agent reaches another with `SendMessage({to: "<name>"})`. That is all its own
work — the socket, the delivery, the loop guards. **This app dials no socket**, and
for this feature it builds no transport either: what it does is make the
conversation visible, which it was not. (It does build one transport of its own, for
the case `SendMessage` cannot cover at all — a session that is not running. That is
the next section, and it goes nowhere near this socket.)

- **`@` in the composer** opens a menu with two groups, **Files** first and
  **Sessions** under it. Files are searched in the session's working directory (in
  the Start-a-session dialog, the directory typed above the box) and sessions are
  the ones actually running, from Claude Code's own process registry. A row picked
  from Sessions is inserted as `@[name]`. The name is the whole address — there is no
  separate addressing syntax — so getting the exact one into the message is the
  entire job. Rows show the title you know the session by and the name that gets
  inserted, since those are often not the same thing.
- **Files** are matched as you type after the `@`: a file whose *name* matches
  comes before one that only has the text in its folder names, and a fuzzy match
  (`mnts` finds `mentions.js`) comes last. Each row shows the file's name and, dimmed
  beside it, the folder it is in. A bare `@` shows the top of the tree. Picking a file
  inserts `@relative/path ` — relative to the session's directory, which is what
  Claude Code resolves by itself and reads into the message — and a path with a
  space in it goes in as `@"my folder/a file.txt" `, the quoted form Claude Code
  also parses. **Picking a folder inserts `@folder/` and keeps the menu open on what
  is inside it**, so you can walk down a tree with the arrow keys and Enter.
  Inside a git repository the list is what git knows about, so `.gitignore` is
  honoured and `node_modules` and build output never appear; in a plain folder the
  list skips `node_modules`, `.git`, `Library` and caches, and stops at twenty
  thousand entries (the menu says nothing about it — type more of the name).
- **Type `@[`** to ask for sessions only, and `@"` to ask for files only. An `@`
  in the middle of a word — an email address — opens nothing, and the menu ends at
  the first space after a plain `@word`; to search sessions by a title that has a
  space in it, use `@[`.
- **The brackets are ours, not the CLI's.** Nothing parses them; the agent reads
  them as prose. They exist so a session mention cannot be mistaken for
  `@path/to/file`, which the CLI *does* resolve on its own.
- **A message that arrives now renders.** It used to render as nothing at all:
  Claude Code delivers one as a user message flagged `isMeta`, and
  `bridge/transcript.js` skipped those wholesale, so a session that had been
  messaged showed an empty gap where the message was. It is now recognised by its
  `<cross-session-message>` wrapper and drawn as what it is, with the sender
  named and a way into their session.
- **It is still not a turn you took.** Peer messages stay out of the turn count
  and out of `lastUserTs`, which the rail sorts on — otherwise two agents
  talking would quietly reorder your session list.
- **The notification is filed by the bridge**, not the page, because a message
  can land in a session with no window open on it and no process of ours anywhere
  near it. That is noticed in the transcript during the index rescan, which is
  the only place that knows.

One thing to know if messages seem to vanish: Claude Code has a
`crossSessionInbound` setting — `accept`, `hold`, or `refuse`. On `hold` an
inbound message waits for an interactive approval that a headless session has
nobody to give, so it never arrives. That is the CLI's setting in your own
`~/.claude/settings.json`, and not something this app writes.

### And they can hand each other work

The paragraph above is still true of `SendMessage`, and it stops at a wall: **the
address only exists while the session does.** A name comes from
`~/.claude/sessions/<pid>.json`, so a session that finished an hour ago cannot be
reached at all — and since only four runners stay live and one is evicted after
fifteen idle minutes, that is the ordinary state of a session rather than an edge
case. The agent that just changed an API had no way to tell the session that owns
the mobile client, because that session stopped when its turn ended.

So there is one transport here after all, and it is worth being precise about what
it is. It is not the peer socket — that is still Claude Code's, still versioned,
still not dialled from here (see ROADMAP §Deliberately not doing). It is
`POST /api/sessions/:id/handoff`, over the path this app already owned: **the
bridge could always wake an idle session and did not know it.** `pool.ensure`
spawns `claude --resume` when there is no process, which is what the composer has
been doing every time you typed into a session that had stopped. A handoff is that
same wake, addressed by session id rather than by a name that has expired, and
reachable by an agent.

- **`message_session` and `list_sessions`** join `suggest_session` in
  `bridge/mcp.js`. The list is the counterpart to the `@` menu above and answers
  the opposite question: not "who can receive a message right now" but "who could
  be *given* work", which is nearly everybody.
- **Suggested tasks can be picked up by agents too.** `find_tasks` searches every
  session's suggestions with what became of each — *open*, *started* (naming the
  session doing it), *completed* or *dismissed*. `start_task` takes one up, either
  as a new session of its own or claimed for the caller to run as a subagent;
  `set_task_status` marks it completed (with a note — usually the PR), dismissed,
  or open again; and `schedule_session` starts a session later, once or on a cron,
  where it appears in the Schedules panel marked as made by that session. A
  completed task reads *Done* with its note, the pull request made a link.
- **Tasks can wait on each other.** `suggest_session` takes `blockedBy` (the refs
  of earlier tasks; each call's reply prints its own) and `acceptance` (what must
  be true for it to be done). `find_tasks` with `ready: true` is the queue: open
  tasks whose blockers are all *completed*. A dismissed or missing blocker still
  blocks, because ready promises the work underneath exists. `start_task` refuses
  a waiting task by name unless `force: true`. The started session gets the
  acceptance criteria under its prompt as a checklist, with each blocker's note
  (usually its PR) above them. On the task board, in the aside and in an
  orchestrator's **Task queue**, a waiting task is greyed in place with what it
  waits on, and its Start becomes *Start anyway*. A dependency cycle cannot come
  from ordinary filing, but one from a forged ref is drawn as broken rather than
  refused, since the call is in the transcript either way.
- **`install_on_phone` puts an APK on your phone without adb.** An agent that has
  built an Android app hands the `.apk` to the bridge, and the TGXCode app on the
  phone downloads and installs it itself — no USB, no wireless debugging to keep
  switching back on. The desktop shows a toast that follows it from *queued* to
  *installed* (with Cancel while nothing has reached the phone yet). A phone that is
  not connected picks it up when it next is, for 24 hours; Android asks you to tap
  Install the first time an app arrives this way. See `docs/api.md` §*Phone installs*.
- **The phone pill in the bar says where every install got to.** It sits beside the
  quota pill (move it, or put it in the More menu, under *Settings → Toolbar*) whenever something went to the phone in the last day: a count (or the
  download's percentage) while one is in flight, and yellow with *Stalled*, *Failed*
  or *Tap Install* when one needs you. Click it — or the toast, or *Phone installs*
  in the palette — for the last twenty, newest first, each with its state and how
  long it has been there ("downloading · 3m, no update for 2m"), a progress bar
  while it downloads, what the phone said, and **Retry**, **Cancel** and **Copy**.
  Opening the list counts as having seen a failure; the pill stops shouting about it.
- **An install the phone went quiet on recovers by itself.** After 90 seconds
  without a word from the phone it reads *stalled*; after 3 minutes the bridge puts
  it back in the queue for the next phone that connects, and on the third time it
  gives up and marks it failed so a person looks. Retry starts it over with a fresh
  three tries. An agent can ask about one later with `phone_install_status` rather
  than filing the same build again.
- **A woken session resumes in plan mode; one you are working in keeps its own.**
  *Settings → Messages between sessions* decides, per kind of recipient, whether a
  handoff may touch the mode: *Sender chooses permission mode*, *Force Plan Mode*
  or *Never change permission mode*, with a default and an override each for an
  **orchestrator**, a **currently active** session (this window has a process for
  it) and an **inactive** one (no process, so the message resumes it). Shipped:
  the sender chooses, orchestrators are never changed, and inactive sessions are
  put in plan — so a session woken for the message checks the claim, comes back
  with a plan and lands in *needs you* on the board rather than having edited a
  checkout nobody was watching. Where the sender chooses, `message_session` takes
  `permissionMode`; leaving it out, or `inherit`, keeps the mode.
- **A sender cannot hand out more than it has.** It may not set a mode above its
  own (`plan` < `manual` < `acceptEdits` < `auto` < `dontAsk` <
  `bypassPermissions`), and no message ever sets Bypass permissions. A request
  over that is not watered down to something nobody asked for: the mode is left
  as it was, the message is still delivered, and both ends are told. A session
  mid-turn keeps its mode too, because switching it would change your turn under
  you. The recipient's card says which mode it was put in, or that it was left,
  and why.
- **A session in plan mode cannot hand off**, and that turns out to be the right
  shape rather than a limitation. Plan mode routes every tool that is not plainly
  read-only through an approval card whatever is on `--allowedTools` — measured,
  not assumed. So the sender this feature exists for still works, because an agent
  that has just *changed* something was never in plan mode; and a session woken
  *in plan* by a handoff cannot pass the work on to a third one, which is the
  containment the wrapper asks for in prose, enforced. A recipient left in another
  mode *can* hand on; the wrapper still tells it not to, and the rate limit below
  is what stops a loop.
- **The sender is told to stop there.** The tool's own reply says so, the wrapper
  around the message says so, and the bridge enforces it: one handoff per pair per
  minute, twenty an hour. Two agents that each think the other should know
  something will otherwise wake each other for as long as the machine allows, and
  every round costs a process and a turn. See `bridge/handoff.js`.
- **It renders as work arriving, not as something you typed.** Its own wrapper and
  its own card, deliberately not Claude Code's — reusing `<cross-session-message>`
  would have drawn a card for free and never fired a notification, because the
  count behind that is gated on a field only the CLI writes. Half-working silently
  is worse than a parallel path.
- **And it is not a turn you took either**, for the same reason peer messages are
  not — but it takes real code to hold that line here. A peer message gets it free
  from the `isMeta` flag the CLI sets; a handoff arrives down stdin as an ordinary
  user message, so without an explicit gate in `scanMeta` one agent handing work to
  another would quietly reorder your rail. `test/handoff.test.js` is mostly about
  that one fact.
- **A handoff that did not land is not reported as delivered.** This is the one
  place the bridge waits on a spawn. When `claude --resume` is refused — a session
  id still locked by a process that was killed — the composer's answer is to hand
  your text back for another go; a handoff has nobody to hand it back to, and the
  sender is a sentence away from telling you it passed the work on. So the route
  watches for a few seconds and the tool reports the truth.
- **Local callers only.** A phone may still send to a session by hand, one message
  at a time; what it may not do is hand a token to something that wakes every
  session on the machine.

### Moving an orchestrator to another directory

An orchestrator belongs where you started it: usually its project's main checkout,
or a plain directory holding several repositories it works across. It can still end
up in one of its workers' worktrees: an agent that `cd`s into a worktree in Bash,
without EnterWorktree, gets recorded there, and the bridge resumes a session wherever
its transcript says it is working. After that it is stuck. Every line the process
writes is recorded in the worktree, so the transcript always says the worktree.
ExitWorktree refuses, because there is no EnterWorktree to undo. A `cd` back does not
outlast the tool call. Changing the mode or model starts the new process in the same
place.

Its settings popover (the gear on the orchestrator page) says where it runs. In a
worktree it offers **Move to main checkout**; anywhere, **Move to…** opens a path
box with your recent project directories offered. After you confirm, the bridge
records that directory as where the orchestrator runs. It ends the live process if
there is one, and the next message starts it there, resuming the same conversation.
Messages already waiting move across and go first. The directory it leaves — a
worktree, its branch, any worker in it — is left alone. The path has to be absolute,
exist, and be inside the allowed roots.

The orchestrator can ask for this itself, with its `move_session` tool, when you
tell it to change directory or when it notices it is stuck. Whoever asks, a move
asked for during a turn waits for the turn to end: the popover says *Moves to … when
its turn ends* with a **Cancel**, and anything you send meanwhile is held and becomes
its first turn in the new directory. A second move replaces a waiting one. If the
directory is gone by then, the move is dropped and you are told. If the process has
background tasks running, you are asked again, because ending the process stops them.

Claude Code finds a conversation to resume from any directory — `claude --resume`
searches every project directory under `~/.claude/projects` — so the target need not
be where the session started. The move is refused only if the transcript is not
there at all.

The move is kept by the bridge, not written into the transcript. It holds until the
orchestrator really enters or leaves a worktree with EnterWorktree or ExitWorktree,
which is a decision of its own and wins. Turning off the orchestrator role or
deleting the session also clears it. A `cd` into a worktree afterwards no longer
moves where it resumes.

### Which models an orchestrator and its workers run on

The orchestrator's settings popover (the gear on the orchestrator page) has two
lines for this, and Settings › Orchestrators has the same six choices as the
defaults a new orchestrator starts with.

**Orchestrator runs on.** *The composer's pick* is the default: the orchestrator
is an ordinary session here, and the model selector under its composer decides. Pick
a model (or an effort) instead and that wins — the bridge starts the orchestrator's
process with it whatever a message asks for, and the composer's selector shows it.
The two are one control from then on: changing the composer's selector on that
orchestrator saves the new choice as its setting, and choosing `inherit` there hands
it back to the composer. A change applies the way a composer model change does: at
once when the orchestrator is idle, when its turn ends when it is busy.

**Workers run on.** *What the orchestrator chooses* is the default. Its brief and its
`spawn_worker` tool list the models with a line on when each fits — a cheaper,
faster one for renames, docs and small fixes, the strongest for design-heavy,
security-sensitive or tricky debugging work — and it picks per worker. When it does
not say, *When it does not say* decides, and leaving that on the default model means
the CLI's own. Pick a model there instead and every worker runs on it, whatever the
orchestrator asked for; it is told in the reply when it was overridden, so it does
not plan around a choice that did not hold. Effort works the same way, separately.

A task you hand an orchestrator (from a draft or the Start dialog) keeps the model
and effort you picked for it under either policy; only a field you left on `inherit`
falls to the policy. A model name nobody offers is refused with the list rather than
starting a worker that fails.

Each worker's model and effort shows on its row on the orchestrator page and in its
peek, and in what `list_workers` and `read_worker` tell the orchestrator. The list of
models is `bridge/models.js` — the composer, the Start dialog and the settings all
draw from it.

### Which account workers run on

With more than one Claude or Codex account signed in, Settings › Accounts has **Worker
accounts**. *The orchestrator chooses* is the default: it sees what each account has left
and can name one for each worker, and a worker it says nothing about runs on its own
account. *Always the orchestrator's account* takes the choice away; it is told when it asks
for another. A worker on the other provider then uses that provider's default. A task you
hand over with an account picked keeps it under either.

The usage cutoff watches every account the orchestrator and its open workers run on. One
passing its line pauses the whole orchestration, and the reason names it. A worker is not
started on an account that is already past the line. Only you can change the setting.

### Starting a session

*Start a session* (`Ctrl+N`) is two panes. On the left is **where**: the working
directory box, with *Recent* and *Browse* under it, *New folder* in Browse, and
*Clone from GitHub…* (or *Publish to GitHub…*, for a directory with no `origin`) at
the foot. Paths are written from `~`, and you can type one that way. A long recent
path keeps its end (`~/…/worktrees/foo`), since the end is what tells two
checkouts apart. On the right is **what**. The template and the name come first.
Below a line are the options for starting it, two to a row: *Create a worktree*
and *Run N ways*, then *Start as an orchestrator* and *Code Mode*. In schedule
mode, the schedule's trigger, budget and gate come after those. At the bottom,
just above the buttons, is the first message. It is written in the same box as
the composer's, with the same `/` and `@` menus, snippets, formatting (*Aa*) and
paperclip, and Agent, Model, Effort and Permissions sit under it as they do under
the composer. The dialog is centred and has a fixed size that follows the window
(up to 1280×860), so nothing in it moves as you type or switch modes. The message
box takes whatever height the form leaves, so a short form gives a tall box. A
long form, such as schedule mode, presses the box down to about three lines and
then scrolls, and text longer than the box scrolls inside it.

**Enter is a newline in the first message, and `Ctrl+Enter` starts the session**,
from anywhere in the dialog. In schedule mode, or while editing a template, it
saves instead, and the footer says which. While you edit a template, *Save changes*
is the footer's filled button. `Esc` closes a menu or a filter, never
the dialog, so a first message cannot be lost to a stray key. The paperclip is
there only when you are starting: a draft or a schedule keeps no files.

The focus opens in the first message. `Tab` goes on to the settings, the options
and the footer; `Shift+Tab` goes back through the name and the template to the
directory. In a narrow window the two panes stack, with the directory on top. The
first message stays at the bottom, and only the form between them scrolls, so the
dialog still opens at its top.

### Find and replace in the message

`Ctrl+H` opens a bar above the composer with *Find* and *Replace*;
`Ctrl+Alt+F` opens it with *Find* alone, and the › at its left end shows or
hides *Replace* either way. A one-line selection in the box becomes the query.
Every match is marked in the box, the current one with a yellow edge, and the
counter says where you are (*3 of 12*), *No results*, or *Invalid regex* — with
the reason on hover — for a pattern that does not compile, which then does
nothing else.

- **`Enter` / `Shift+Enter`** in Find, or **`F3` / `Shift+F3`** from the bar or
  the box, step through the matches, wrapping at either end. **`Esc`** closes the
  bar and leaves the current match selected in the box.
- **`Aa` Match case, `ab|` Whole word, `.*` Regex** — also `Alt+C`, `Alt+W`,
  `Alt+R` while the bar has the focus. A regex is JavaScript's, with `^` and `$`
  meaning a line of the message, and the replacement takes `$1`, `$<name>`, `$&`
  and `$$` as `String.prototype.replace` does. Without *Regex*, both fields are
  literal, `$` included. Whole word only refuses an edge where a word would be
  cut, so `foo(` still finds `foo(x)`.
- **`Enter`** in Replace (or *Replace*) replaces the current match and moves to
  the next; **`Ctrl+Alt+Enter`** (or *Replace all*) replaces every one.

**Each replace is one `Ctrl+Z`** in the box, *Replace all* included however many
matches it covered: the edit goes in the way typing does, so the draft is saved,
`/` and `@` completion react, and the box resizes exactly as if you had typed it.
The counter stops at 10 000 and says *10000+*, which keeps a huge paste
responsive; *Replace all* is not capped.

**Why not `Ctrl+F`.** The composer has the focus most of the time, so a `Ctrl+F`
that searched the box whenever the caret was in it would, in practice, stop
searching the conversation. `Ctrl+F` is still the conversation's find everywhere
but inside this bar, where it goes back to the bar's own field. Both message
chords can be rebound under *Settings → Keyboard → Composer*, and neither fires
from the terminal, where `Ctrl+H` is backspace.

### Formatting the message

A message is Markdown: your own turns are drawn through the same renderer as the
agent's, and the agent reads the marks as formatting. **Aa**, beside the box,
shows a row of tools for writing them, in the composer and in the Start-a-session
dialog; the window remembers whether it is out. The shortcuts work either way.

| Tool | Shortcut | Writes |
|---|---|---|
| Bold | `Ctrl+B` | `**text**` |
| Italic | `Ctrl+I` | `*text*` |
| Strikethrough | `Ctrl+Shift+X` | `~~text~~` |
| Inline code | `Ctrl+E` | `` `text` `` |
| Code block | `Ctrl+Shift+C` | a fence; *Lang* beside the button sets its language |
| Link | `Ctrl+Shift+L` | `[text](url)` |
| Numbered list | `Ctrl+Shift+7` | `1. ` |
| Bulleted list | `Ctrl+Shift+8` | `- ` |
| Task list | | `- [ ] ` |
| Quote | `Ctrl+Shift+9` | `> ` |
| Heading | | `## ` |
| Table | | a two-column table |

- **A selection is wrapped; the same tool again unwraps it.** With nothing
  selected the marks go in around the caret, and the shortcut at the end of a bold
  run steps out past it, so `Ctrl+B`, type, `Ctrl+B` works. Over several lines,
  each line is marked inside its own list or quote marker, and inline code becomes
  a block. Italic takes in the whole of a half-selected word, since the renderer
  draws no italic inside one.
- **The line tools** apply to every line the selection touches. The three lists
  replace one another, and numbering carries on from the item above.
- **Link** on selected text leaves `url` selected to type or paste over; on a
  selected address it leaves the caret where the text goes. In a finished link it
  takes the link off.
- **A newline inside a list or quote carries it on**, with the next number or an
  unticked box, and on an empty item steps out one level, then out of the list.
  The newline is whichever key makes one: `Shift+Enter`, or `Enter` under
  *Composer send* → *Ctrl+Enter sends*, and always in the Start dialog, where
  `Ctrl+Enter` starts the session. An
  `Enter` that sends still sends.
- **`Tab` / `Shift+Tab`** nest and un-nest a list item with its children. Where
  there is nothing to do (the first item, one already nested as far as it goes,
  ordinary text) `Tab` moves focus as before, and while the `/` or `@` menu is up
  it picks from that.
- **Each of these is one `Ctrl+Z`.** Inside a code block the newline and `Tab` are
  left alone. None of the chords fires outside a message box, so `Ctrl+Shift+C`
  still copies in the terminal.

`Ctrl+K` is the command palette, which is why Link is not on it. The chords are
under *Settings → Keyboard → Formatting* and can be rebound there.

### The send queue holds messages back on purpose

A turn takes minutes, and the next thing you want to say arrives long before it
ends. The CLI would accept several messages down its stdin at once — but the
moment one is written it is gone: it cannot be reordered, taken back, or even
looked at. That is why nothing was ever shown for it.

So the bridge keeps them instead, in `Runner.queue`. What you get for that is a
queue you can actually work with — expand a message, drag it earlier, pull it back
into the box to reword, or drop it.

**It reaches the running turn at the next tool step.** A terminal folds a message
typed mid-turn into that turn when the current tool round ends, so the model reads
"stop, wrong file" beside the tool result rather than after every wrong file has
been edited. The bridge does the same: when the agent starts a tool call, it writes
every waiting message to the CLI's own queue (`_handOver` in `bridge/runner.js`).
While the model is only writing text nothing is handed over — the message would just
be the next turn, and keeping it here keeps it editable for longer. When the turn
ends with messages still waiting, the next one starts a turn of its own.

A handed message stays on the list, marked ↳, until the CLI says it started it.
Until then it is still yours: dropping it or pulling it back asks the CLI to cancel
it (`cancel_async_message`), and only removes the chip if the CLI agrees. If the
turn got there first the route answers 409 and the chip stays — a chip that vanished
for a message Claude then read anyway would be the one lie this list must not tell.
It can no longer be reordered, because the CLI's queue has no order to change.

The line the app will not cross is pretending. Once the turn has read a message it
leaves the list, because it is in the transcript and no button here can recall it.
Everything that stays visible is genuinely still cancellable:

- **Reordering** is committed to the bridge on drop, and a message that flushed
  mid-drag keeps its place rather than dragging the rest of the queue with it.
  Handed messages cannot be dragged.
- **Stop** drops the queue whichever way it ends the turn, soft interrupt or hard
  kill, since stopping means stopping — but the messages were never sent anywhere,
  so they come back to the composer instead of vanishing.
- **A process that dies** hands back everything it was holding, the turn it died
  on and the queue behind it, in the order you wrote them.
- **Only what you typed comes back.** A message TGXCode wrote — an orchestrator's
  inbox nudge or message, a handoff, a wake-up, a schedule's prompt — is drawn as a
  chip with a word saying whose it is and no *Edit*, and when a Stop or a death
  catches it on the queue it is dropped with a note rather than pasted into your
  composer. An orchestrator whose message to a worker was dropped hears so in its
  inbox.
- **A message being sent is not a chip.** Before a turn, a file checkpoint may hold
  the message for a moment while it snapshots the tree; the session shows as busy
  (*Saving a checkpoint*), not as a message waiting.
- **A model, effort or permission change** replaces the process; the queue moves
  across, because those messages belong to you, not to the process. So does
  **Restart process** (see *Picking up new code*).

**Effort** sits next to *Model* in the composer and in *Start a session*, and is
kept on drafts, scheduled messages and schedules the same way. It is `claude
--effort`: `low` to `max`, or `inherit` to leave it to `effortLevel` in
`~/.claude/settings.json`, which *Settings* can edit too. Choosing `inherit` on a
session running at `high` does take it back — the next message starts a process
without the flag. The transcript does not record effort, so a session you open
with nothing running shows `inherit` until its process reports otherwise.

When a message cannot wait for the next step, Steer now (below) interrupts the turn
and sends it first.

Rows in the rail carry a `+N queued` badge, so a session you queued work for and
walked away from says so from the outside.

**One chip is one tab stop.** The obvious markup — a text button plus *Edit* plus
*×* on every row — puts `Shift+Tab` out of the composer on the drop button of the
last message, which is both surprising and the one control there you would least
like to hit blind. So the row itself is the focusable thing, its buttons are out
of the tab order, and everything they do has a key on the row: `Enter` to reword,
`Esc` to drop, `Space` to read it in full. The two you want mid-turn — *I said
that wrong* and *never mind* — are the unmodified keys. Dropping from the keyboard
moves the focus to the row that took the dropped one's place, or to the composer
if that was the last one, because focus falling to the body would leave the next
`Esc` closing something else entirely.

### Steer now gets a message in front of the agent at once

The send queue hands a message over when a tool *starts*, and it is read when
that tool *ends*, so while the model only writes, or through one ten-minute build, a correction waits with the rest. While a
turn runs the composer offers **Steer now** beside *Queue* (`Ctrl+Shift+Enter`,
rebindable under *Shortcuts*), and every chip offers it too. It ends the turn with
the same soft interrupt Stop sends — the running tool is cancelled, the process
kept — and sends your message as the next turn (`Runner#steer` in
`bridge/runner.js`). The difference from Stop and then Send is the queue: Stop
hands it back to the box, Steer now leaves it queued behind your message, in order.
The interrupted turn is not sent again, and nothing is put in front of your words —
both CLIs already tell the model it was interrupted. A steering chip has a purple
rule and ↯, and the line above the chips says *Interrupting Claude to send this
next…* until it goes. When it is idle there is nothing to interrupt, and Steer now
is Send.

**Background work keeps running.** Steer now interrupts the agent's current step, its
reply or the command it is waiting on, and nothing it sent off: a subagent or command
started in the background, by this turn or an earlier one, carries on and reports when it
is done. In Code Mode a subagent the script is waiting on is moved to the background
first, so it carries on too. Claude Code's plain interrupt would end every one of them
(each reports back as *killed*); TGXCode asks it to spare them, as Esc does in the
terminal. While any are running the status line says *N background tasks · Stop them*,
which is how to end them. Force stop still kills the process, and them with it.

The cases that are not just "interrupt and send":

- **A card waiting on you.** Claude is blocked on the answer, so the message *is*
  the answer: the card is turned down with your words as the reason, which is the
  CLI's own "no, do this instead", and the model reads them inside the same turn
  with nothing cancelled. A plan card is revised with them, exactly as *Revise*
  does. With files attached, on an elicitation, or on Codex, whose decline carries
  no words, the card is declined and the turn interrupted as usual.
- **Twice in quick succession.** A second steer before the first has gone out joins
  it: one interrupt, one turn, your two messages in the order you typed them.
- **Held.** A spent budget, a worktree's setup step and a pending move keep the
  queue back whether it steers or not, and the chip line says which, at once — a
  Steer now that seems to do nothing is the one outcome this must not have.
- **A worker.** Your message goes ahead of whatever its orchestrator had queued,
  which stays queued behind it, and the orchestrator gets a note saying what you
  told it.
- **An interrupt that does not land.** A process too busy to read its control
  channel is killed, as Stop would on its second press, and a fresh one resumes
  the session with your message first and the queue behind it. A newline is
  written first if the kill tore the transcript's last line, so the next process
  does not glue your message onto it.
- **Codex** is interrupted (`turn/interrupt`) and sent a new turn, rather than
  steered with `turn/steer`, which Codex reads only after a running command ends.
  A message Codex had already taken into the running turn stays there — it is in
  what the steering turn reads, but gets no turn of its own — because Codex cannot
  give an accepted steer back.
- **A message Claude gives back is re-sent under a new id.** The CLI silently
  ignores a message whose id it has seen before, so a reclaimed message sent under
  its old one simply never ran. Found by the live check, not the stub.

### And Send later holds one until an hour you choose

Some instructions are only true in the middle of the night. The one this was built
for: an agent taking screenshots has to modify app data to get them, and the
go-ahead should arrive at 2am, when disturbing that data costs nothing and nobody
is going to notice.

The clock beside **Send** takes the message you have written and holds it. Pick
*in 30 minutes*, *tonight at 02:00*, or an exact time; it leaves the box the way a
sent message does and comes back as a chip above the queue, which reads
bottom-to-top as what you are typing, what is attached, what goes next, and what
goes in the night. Cancel it with the ×, or press **Send now** to stop waiting.
A rail row carries a 🕐 badge with the time, so a session with something due
overnight says so from the outside.

**The mode is the part to get right, and it is on the face of every chip.** When
no window is open, a session that asks for permission is denied automatically —
twice, and then the turn stops. That is a good rule while you are asleep and a
useless one for a message whose whole content is *you may now do the thing*, so a
scheduled message carries its own permission mode and the popover offers
`bypassPermissions` first. It is a real choice with a real cost: the turn it
starts has no permission gate and nobody watching it. Making it per message, in
front of you, and printed on the chip afterwards is the most this app can do about
that.

Three things it will not do:

- **Deliver a message more than an hour late.** The bridge is not up
  continuously — machines sleep, bridges restart — and a slot missed while it was
  down is found on the way back up. But an instruction seven hours late is the
  wrong instruction, so past an hour the message is marked *missed*, you get a
  notification, and nothing is sent. The text is still on the chip.
- **End a turn to deliver one.** If the session is mid-turn and the message would
  change its permission mode, delivering would replace the process and kill the
  turn. It waits for idle instead. A message that would not change anything simply
  joins the send queue, and reaches the running turn at its next tool step like
  anything you typed.
- **Send one twice.** If the bridge stops between taking a message and hearing
  back, the message is marked *failed* rather than retried — `claude` writes your
  message to the transcript the moment it is submitted, so it may well have
  arrived, and re-running work you already paid for is the more expensive mistake.

A stopped session is resumed to receive one, which is the point: the agent you
left at midnight is the agent that reads it.

### Schedules can start on an event

A schedule's **Starts** field (in the schedule dialog) is *on a schedule* by default, the
clock. Two other choices replace the clock:

- **When a pull request changes.** Tick the events — opened, ready for review,
  labelled, review requested, merged — and narrow them with filters: repository
  (blank is this checkout's), authors, base and head branch (`*` is a wildcard),
  labels, drafts or not, title or description containing. Every matching event starts
  its own run. There is no webhook: the bridge notices a pull request change when its
  PR refresher next lists that repository, which is **20 seconds to 20 minutes** later.
  The first time it lists a repository it is only taking a baseline, so pull requests
  that were already open do not fire.
- **When called through the API.** `POST /api/schedules/<id>/fire` with the bridge
  token starts a run, and the dialog shows the `curl` line for the schedule. An optional
  `text` is passed to the agent; an `eventId` makes a retried call start nothing new.
  A phone may call it, but not for a schedule in `bypassPermissions` or `dontAsk`.

What an event carries (a PR's title and description, the API text) is written by
somebody else, so the agent receives it quoted inside marked data with the bridge's
own note saying not to take instructions from it. Use `{{pr}}`, `{{prUrl}}`,
`{{prBranch}}`, `{{prBase}}`, `{{prAuthor}}` and `{{repo}}` in the prompt; `{{prTitle}}`
points at the quoted block rather than pasting the title in. A triggered run never
comments on or labels a pull request itself.

**Deliveries** on the card lists what reached the schedule, newest first. Each entry
says whether it fired (with a link to the session), or why not: filtered out (and
which filter), paused, found too late, or could not start. An event the trigger does
not listen for, or from another repository, is not listed. As with the clock, only the
everyday bridge fires an ordinary schedule, and only a dev bridge started with
`TGXCODE_SCHEDULE_ON_DEV=1` fires a test one. `docs/api.md` §Event and API triggers has
the details.

### How fast the quota is going

"62% used" does not answer the question you are asking, which is whether the rest will
last. The quota popover therefore puts a **pace line** under each window, Claude's and
Codex's:

```
Weekly                                          62%
████████████░░░░░░░
read 3 min ago                     resets in 2d 4h
4% ahead of an even pace · at this rate 100% at 14:20   estimate
```

- **Pace** is where an even burn would be by now. Five hours into a seven-day window an
  even burn has used 3%, so at 10% you are seven points ahead of it.
- **At this rate** is when the window reaches 100% if use carries on as it has lately,
  given only when that comes before the reset; otherwise the line says *won't run out
  before reset*. Hover it for the rate, what it was worked out from, and where the
  window will stand at the reset. The rate is a straight-line fit over the
  last few readings, so a single odd reading does not swing it. With too few readings it
  falls back to the window's own average so far.

When a window is on course to run out before it resets, the pill gets an amber notch
and the line turns amber. **It is an estimate, and always says so.** A burst of work an
hour ago and nothing since looks like a steep rate, which is why it is worded "at this
rate" and never as a forecast. It uses the official percentages and nothing else: no
token counting, no guess at what a turn costs. The readings it is fitted to are kept in
memory, so after a bridge restart it falls back to the average until new ones arrive.

### Wake-ups bring a session back by itself

An agent can set a timer that resumes **its own** session later, in the same
conversation — the `wake_me_up` tool ("TGXCode: Wake Me Up"). It is for work that
has to wait on something slow: *check the CI run in 45 minutes*, *see whether the
deploy finished at 17:30*. The agent writes the message it will be woken with,
ends its turn, and comes back when the time arrives; a stopped session is resumed
for it, and one that is mid-turn gets it queued behind the turn, like anything you
type. `schedule_session` is different: it starts a *new* session with none of
this one's context.

A wake-up shows as a chip above the composer, beside your Send later messages,
tagged ⏰ *wake-up* with the reason the agent gave; the rail's 🕐 badge counts it
too. The × cancels it and **Wake now** delivers it early. It runs in whatever mode
the session already runs in — nothing about it is chosen by the agent — and an
agent may hold three at once.

**After the usage limit, sessions carry on by themselves.** When a turn ends
because the account hit its usage limit, TGXCode sets a wake-up for a minute after
that window resets, tagged ⏰ *after limit*, which resumes the session with *The
usage limit reset; carry on where you left off.* A second limit stop moves it
rather than adding another, and if the session gets going again before then —
you sent it something and the turn went through — the wake-up is withdrawn. Turn
it off under *Settings → Quota → Resume sessions after the usage limit resets*.

**With that off, one session can still be told to carry on.** A turn stopped by the
limit says *Hit the usage limit* under the composer, with **Resume at reset** and the
time beside it. Pressing it sets the same ⏰ *after limit* wake-up for that session
alone, and then the line says when it will resume. The setting decides what happens
by default; the button is for the one conversation you want back.

Orchestrators already resume themselves after their usage cutoff, and tell
themselves which workers were cut off. So no limit wake-up is set for an
orchestrator, or for its workers, while that orchestrator is paused or has
*Carry on by itself when the window resets* on — one "carry on" is enough.

Unlike a Send later message, a wake-up is never marked *missed* for being late: if
the bridge was down when it was due, it goes when the bridge comes back, because
"carry on" does not stop being true.

### Finished sessions settle, and any session can be snoozed

**Settling** is the app archiving a session for you. When every pull request a
session raised is merged or closed, the everyday bridge archives it within half a
minute and adds a *Settled* row to the conversation saying which PR did it. It is
on by default (Settings → *Tidying up*), and only counts PRs that land after it
first ran, so turning it on never archives a backlog — *Hide finished* still covers
those. *Settle a session idle this many days* is off (0) by default.

A settled session is an archived one: searchable, openable, in the Archived card,
whose Restore button's tooltip says why it is there. **It comes back by itself when
it gets a new message**, from you, a terminal, an orchestrator or a wake-up. One you
archived yourself does not: only the app's own decision is ever undone by the app.
Pinned sessions, orchestrators, test sessions, attempts still being compared, and anything running or waiting on you
are never settled, and a session's snooze menu has *Never auto-settle*.

**Snoozing** puts a session aside until a time — an hour, tomorrow at 9:00, Monday
at 9:00 — or until something happens. It leaves the project cards, the live board
and the taskboard for a shut *Snoozed* card at the foot of the rail, and comes back
early on an approval, a question, a plan, an error or a new message, so a snooze
never hides something waiting on you. The clock button on a row (or the row's ⋮ with
compact actions) does it; a short toast offers Undo after a snooze or an archive.

Only the everyday bridge settles. A dev bridge does with `TGXCODE_SETTLE_ON_DEV=1`
**and** a state directory that is not the real one — `npm run screenshots -- --keep`
passes the variable through to its isolated demo bridge, which is the way to try it.

### Temporary chats delete themselves

For a question that does not deserve a workspace. Click the arrow beside **New
session** and choose **Temporary chat…**. There is no directory to pick: each chat
runs in an empty one of its own, and sits under **Temporary chats**, just below
Pinned, with the time it has left.

Settings → **Workspace** → **Temporary chats** turns the feature off and sets what the
box starts on. The box can change both for one chat:

- **Disappears**: when you leave it, or after 5 minutes to 7 days.
- **Counted from**: the last response, whether or not you are looking; or the last time
  you had the chat open, in which case the timer waits while you are on it.

"Leaving" is opening another session or closing the window. Settings or a board on
top of the chat is not leaving, and a reload has 30 seconds to come back. A timer
never cuts off a running turn or an unanswered question. Leaving a chat that is set to
go when you leave stops its turn.

Deleting is permanent: the transcript, the chat's directory and its notifications go.
Its tokens stay in the spend figures. Claude Code keeps some files of its own that this
does not touch: connection logs under `~/.cache/claude-cli-nodejs`, and the session's
`file-history`, `session-env` and scratchpad directories. The last of these can hold
files the agent wrote there.

### The rail is sorted on load, and then left alone

The bridge returns sessions ordered by when *you* last wrote in them, and it
recomputes that whenever anything changes. The rail takes that order once, at
load, and then holds it: a session taking a message does not climb past its
neighbours, and — under the default project order, *Most recent — static* — it
does not drag its project card to the top of the rail either.
Rows staying where you last saw them matters more than the list being perfectly
ordered at every instant — the alternative moves things out from under the
cursor while you are reading them. Reload to re-sort.

A session that appears *after* that first load is genuinely new rather than
merely busy, so it goes to the top of its group, and a project with no sessions
in it yet gets a new card at the top of the rail. Neither disturbs the position
of anything already placed.

**The project order is yours to change**, with the button beside *Hide finished*
(`projects.sort`, and its other keys in *Settings → Projects*). *Most recent —
dynamic* starts the same way but lets a card move to the top when something
happens in it — by default a session starting or a message from you, and
optionally any line written, a turn finishing or a pull request changing; the
last few move cards constantly while agents run, which is why they are off.
*Alphabetical* is by project name. *Custom* is the order you drag the project
headings into, with a new project drawn at the top or the bottom as
`projects.newAt` says. The rows *inside* a card keep the held-still rule in every
mode.

**The task board holds the same rule, per column.** It has the stronger version of
the same problem: a board with every session on it, redrawn every three seconds
while agents work, would be a page of cards swapping places under the cursor. So
position within a column is taken once and then held, and the one thing that can
move a card is *changing column* — which is the news the board exists to carry,
not noise. When it does, it lands at the top of its new column, so a session that
has just become blocked on you is the first thing in *Needs you* and nothing
already placed shifts to make room. A card that goes idle and comes back does not
get a fresh place: it returns to the rank it had, because appearing at the top of
*Working* reads as a new session, and it is not.

### Archiving never deletes — deleting does

Archiving moves a session out of the way and nothing else. The transcript is
untouched, the session still opens and still answers, and a filter that matches
an archived session expands the group so the result is not silently hidden.
Pinning and archiving are mutually exclusive — asking for a session to sit at the
top *and* be tucked away is a contradiction, so each clears the other.

The trash icon, on a row or in the conversation header, is the one control that
does destroy something. It asks first, in a dialog that names the session and its
turn count, because the thing worth checking is *which* conversation. Confirming
removes the transcript and the sidecar directory beside it — the session's
subagent transcripts and any spilled tool output — and nothing else. A session
with a turn in flight is refused rather than deleted out from under the turn;
stop it first.

These flags are the only state this app owns *about a conversation*; everything
else it shows is derived from Claude Code's own files, which it never writes to.
They live in `~/.local/share/tgxcode/flags.json`, and flags for
transcripts that no longer exist are pruned automatically. Settings — how you
want the app itself to behave — are a separate file you are meant to open; see
*Folded tool calls*.

### Worktrees that arrive ready

A worktree the app makes — *Create a worktree* in the new-session dialog, an
orchestrator's worker, *Fix this* on a review — is prepared before the session in it
gets to work:

- **Local files.** What the repository's `.worktreeinclude` names is copied in from
  the main checkout: the same file, and the same rules, Claude Code uses for the
  worktrees it makes. `.gitignore` syntax, and only files that are both matched and
  gitignored — so `.env` and `config/local.json`, never a tracked file. Nothing is
  overwritten and no symlink is followed out of the repository. It is capped at
  20,000 files and 512 MiB: **`node_modules` belongs in setup** (`npm ci`), not here.
- **Ports.** Ten of its own, starting at a multiple of ten in 21000–22999, as
  `TGXCODE_WORKTREE_PORT` and `TGXCODE_WORKTREE_PORT_COUNT` in the setup step,
  project commands, terminals and the session. Point dev servers at them
  (`"run": "npm run dev -- --port=$TGXCODE_WORKTREE_PORT"`) and two worktrees stop
  fighting over 3000. Never `TGXCODE_PORT` — that is the bridge's.
- **Setup.** `.tgxcode/worktree.json` declares it:

  ```json
  { "version": 1,
    "setup":   { "run": "npm ci", "timeout": 600 },
    "cleanup": { "run": "docker compose down" } }
  ```

  It runs in the worktree as a *Setup* tab in its terminal pane. **The session starts
  straight away, but its first message waits in the queue until setup ends** —
  succeeded, failed or timed out — and a row at the top of the conversation says
  which. A failure never blocks the session.

**A setup command runs by itself only after you approve its exact text**, the way
direnv works. Tick *Run setup* in the new-session dialog, or press *Run setup* in the
worktree panel, and that text is approved for this project on this machine. Change
the command (or pull a change to it) and it is unapproved again until somebody runs
it. Orchestrator workers only ever run an approved command. Nothing from a phone can
run or approve one.

The worktree panel (project ⋮ → Worktrees) shows each worktree's port block, how its
last setup went — click a failed one for its last lines — and **Rerun setup**.
`cleanup` runs before the janitor removes a worktree; removing confirms it first, and
a failing cleanup keeps the worktree.

**Archive with worktree.** Archive a session whose worktree is merged, pushed and
clean, and the toast offers *Remove worktree*: the janitor's removal, with this
session no longer counted as being in it, cleanup first.

### Run it several ways, keep the best

When you are not sure which agent will do a job best, run it on several. In Start a
session, where *Create a worktree* is offered, set **Run** to 2, 3 or 4 ways. Each
attempt gets a row of its own with an agent and a model, for example Claude Opus,
Claude Sonnet and Codex. The worktree box ticks itself and stays ticked, because
every attempt needs its own: the name you give becomes `<name>-1` … `<name>-4`, each
on its own branch, all from the **same commit**. Start as an orchestrator is not
offered, and the single Agent / Model / Effort pickers under the message step aside.

Start opens **Compare**. Each attempt has a card showing its state, what it changed
since that shared commit (lines added and removed, files, commits, anything still
uncommitted), what it has cost, and its turns. **Changes** opens that session with
the changes drawer showing, so each diff is one click away, *Since your last
message* included. In the rail the attempts fold into one group, *Tried 3 ways ·
<name>*, with a **Compare** button on its heading. A session's header also says
*attempt 2 of 3*, and clicking that opens Compare.

**Keep this one** asks before it acts. It stops any other attempt still working and
archives them all; nothing is deleted. Tick *Also remove their worktrees* to send
each one through the worktree janitor. For a losing attempt the janitor drops two of
its usual demands: it need not be pushed or have a merged pull request. It also
**never deletes its branch**, so every commit it made is still there. Everything else
holds. An attempt with uncommitted changes, or one still running, keeps its worktree,
and Compare says which ones and why. Commit or discard that work, then remove it from
the worktree panel, which shows it as a *superseded attempt*. You can keep a
different attempt later. The one you now keep comes back out of the archive, and the
one you kept before goes in.

If one attempt fails to start, for example Codex is signed out, the others still run.
The toast names the failure, and its empty worktree is left on disk, as a failed
single start's is.

### Budgets for unattended work

A schedule that runs at 2 AM, an orchestrator's workers and a set of attempts all spend
with nobody watching. Give them a **budget** and the bridge stops them once it is spent:

- **A schedule.** *Stop a run once it has spent* in the schedule dialog. Each run gets
  the cap, and the card shows it.
- **Workers.** *Stop a worker past $ … or … Codex tokens* in an orchestrator's
  settings. The orchestrator can give one worker a lower cap through `spawn_worker`,
  never a higher one.
- **Any session.** Click *budget…* beside the cost in the conversation header and type
  an amount; empty clears it. A new budget counts only what is spent from then on.

**The unit is per agent.** A Claude session is measured in **API-equivalent dollars**:
its tokens at API list prices, the same figure the header and Analytics show. On a
Claude subscription that is an estimate, not what you pay. TGXCode cannot tell which
plan you are on, so every budget field says so. A Codex session is measured in tokens,
because Codex is never priced here.

A percentage of the five-hour or weekly window would read better on a subscription,
but those windows are shared by every session on the account and by claude.ai, so one
session's share of them cannot be measured. For "stop everything at 90% of my window",
use the orchestrator's usage cutoff.

**When the budget is spent**, the turn is interrupted the way Stop interrupts it, and
anything queued goes back to the composer. A loud notification says *Worker "X" hit its
$5.00 API-equivalent budget*, and it reaches the phone if push is on. For a worker, the
orchestrator gets a note in its inbox too. That happens once. After that, anything sent
to the session waits on its composer instead of starting a turn, until you raise or
clear the budget, which sends it.

The spend is read at the end of every turn and, for budgeted sessions only, every 30
seconds or so while a turn runs. It can therefore overshoot by whatever one stretch of
a turn costs.

### Code Mode (experimental)

Claude Code has an experimental **Code Mode**: instead of calling tools one at a time,
the agent writes a short JavaScript program that calls them, and runs it. Tick **Code
Mode (experimental)** in Start a session to use it. **Settings › Code Mode** decides
whether the box starts ticked; it is off by default.

**Orchestrators starting workers** (also in Settings › Code Mode) says what happens when
an orchestrator starts a Claude worker with `spawn_worker`. It never reaches a Codex
worker, and applies to workers started after you change it:

- *Off unless the orchestrator asks* (the default): Code Mode only when it passes
  `codeMode: true`.
- *On unless the orchestrator says no*: Code Mode unless it passes `codeMode: false`.
- *The orchestrator must choose each time*: a Claude spawn that passes neither is
  refused with an error telling it to choose, and the orchestrator's brief says so.
- *Always on* / *Always off*: what the orchestrator passes is ignored, and the
  `spawn_worker` result says the setting overrode it.

Code Mode needs a 5.5 model or later. If the setting turns it on for a worker whose
model is known to be older, the worker starts as an ordinary session and the result says
so; where TGXCode cannot tell the model (the CLI's default), the worker starts in Code Mode
and the result says it could not tell.

**A session is in Code Mode for life.** Claude Code fixes the mode when the session is
made and refuses to resume a Code Mode session without it. TGXCode therefore keeps the
choice with the session and passes it on every resume, fork and restart, and shows it
as a *Code Mode* chip in the conversation header, which cannot be toggled. A session
started in Code Mode somewhere else (a terminal, the Agent SDK) is recognised from its
transcript and resumed the same way.

It needs a Claude 5.5 model or later and a first-party login. When Claude Code says no,
the reason it gives arrives as a notice, the session carries on with the ordinary tools,
and the chip goes. If a Code Mode session is ever resumed without the mode, Claude Code
refuses. Your message comes back to the composer with that reason, and the session is
marked so that sending again resumes it.

**In the transcript**, each program is a **Script** row: its description, the
JavaScript when opened, and what it printed and returned. The calls it made sit under
it in the same box, indented on a rail that drops from the script's dot, each with its
own output; times line up on the right at both levels. In auto mode a script runs on
its own, and its output and run time fill in when it finishes. The `Poll` calls that
wait for that output are not shown: what they bring back is on the script.

**While it runs**, the status line and the Live card say *Running script…* whenever the
script has no call of its own in flight, and the call's name while one is. Claude Code's
stream never mentions the script itself, so TGXCode reads it from the transcript, and
the label can trail it by a second. The Live board's tool count, and the tally an
orchestrator reads about a worker, count the calls a script made, not the script.

**A subagent the script waits on holds the whole turn.** Outside Code Mode, Claude Code
moves a subagent to the background when you write to it; inside a script it does not, so
TGXCode does. Send a message while one runs and the subagent is moved to the background
(the CLI's Ctrl+B): the script gets a launch receipt instead of the report, the agent
reads your message at once, and the report arrives later on its own. A notice says so, and
the status line keeps a note until the report is in. To get the session back without
writing anything, use **Move subagent to background** on the status line. The agent's
brief also asks it to start subagents in the background, so this is needed less often.
**Steer now moves them as well**, before it interrupts, so a steer no longer costs the
subagent's work (§*Steer now*).

**Secrets in Code Mode.** The secrets hook wraps each Bash command that names a secret,
and in the ask modes that works inside a script as it does anywhere. In auto mode Claude
Code checks a script as a whole and will not run one after a hook has changed any of its
calls. So a Code Mode session is told, in its brief, to call the `secret-exec` wrapper
itself, which leaves the hook nothing to change. If an agent forgets, the script is
refused and nothing in it runs: the Script row and a notice say that it was the secrets
hook, and what to do (have the agent use the wrapper, or switch to Default or Accept
edits).

**The agent brief** a Code Mode session gets speaks of scripts: `$` for the shell,
`file()`, `edit()` and `write()` for files, `tools.X(...)` for the rest, `searchTools`
and `describeTool` to reach TGXCode's own tools, every call awaited, and still one
permission card per call. Tick *As a Code Mode session* under the preview in Settings ›
Agent brief to see it; the `codeMode` condition is what the template tests.

**Known gap:** another TGXCode window says a Code Mode session runs "under the SDK".
Claude Code refuses Code Mode to a client that names itself, so a Code Mode session
starts without `CLAUDE_CODE_ENTRYPOINT=tgxcode` and registers as `sdk-cli`, which is
what a second window sees while this one runs it.

### The `tgx` command

`bin/tgx` drives the app from a shell or a script. It is plain Node with no
dependencies. Link it onto your PATH (`ln -s "$PWD/bin/tgx" ~/.local/bin/tgx` from the
checkout) or call it by path.

| Command | Does |
|---|---|
| `tgx sessions [--all] [-q text]` | One line per session: id, `live` or `-`, project, title. Archived ones only with `--all` |
| `tgx send <id> "message"` | Sends to a session in the permission mode it is already in |
| `tgx new --cwd <dir> "prompt"` | Starts a session and prints its id. `--title`, `--model`, `--effort`, `--mode`, `--test` |
| `tgx fire <scheduleId>` | Runs a schedule now, as its Run now button does. `--api --text "…"` fires an API-triggered one with a payload |
| `tgx notify "text"` | Raises a TGXCode notification, which reaches History, the desktop and push. `--title`, `--session <id>`. At most 30 a minute |
| `tgx open <id>` | Brings the desktop window forward on that session. With no window open it prints the page's URL and opens it in a browser (`--no-browser` only prints) |

A session id can be shortened to any prefix that matches only one session. `--json`
prints the bridge's answer unchanged. The exit codes are for scripts: 0 ok, 1 bad
usage, 2 refused, 3 no bridge on that port, 4 not authorised, 5 not found, 6 anything
else.

**Which bridge** it talks to: `--port`, else `TGXCODE_PORT`, else 45888. `--verbose`
says which, and which checkout that bridge serves. Run from a worktree, it refuses
45888 unless you name it with `--port`, the rule `scripts/restart-bridge.sh` keeps, so
an agent in a worktree reaches its own dev bridge rather than your window.

### Folded tool calls

Between one message and the next an agent may make thirty tool calls, and a
transcript that prints all of them is a wall of `Read`/`Bash`/`Edit` to scroll
past on the way to the sentences that say what happened. So once a message
closes a run of them, the run folds into one row — the same row a tool call
draws, reading *16 tool calls* with a tally of what they were and how long they
took. Open it and the rows are there, unchanged, each still opening to its own
output.

An MCP tool is named the way you would say it, here and everywhere else the app
names a tool — the row, the fold's tally, the activity line, permission cards,
notifications, search hits and the Images pane: `mcp__tgxcode__next_message`
reads *TGXCode: Next Message*. Hover the name for the raw one, which is what a
permission rule or a hook matcher is written against; the hooks editor keeps
names raw for that reason.

Only once the run is **closed**. While the calls are still arriving they are the
work you are watching, so they stay where they are and fold the moment the agent
speaks again.

The settings that control it are in `~/.tgxcode/settings.json` — written out with the
defaults the first time the bridge runs, so it is there to edit:

```json
{
  "version": 1,
  "transcript": {
    "groupToolCalls": true,
    "groupMinCalls": 3,
    "groupIncludesThinking": true,
    "thinkingExpanded": true,
    "clock": "24h"
  }
}
```

`groupMinCalls` is how long a run has to be before folding it is worth it — one
or two rows collapsed into a summary loses more than it saves.
`groupIncludesThinking` decides whether a thinking block is part of the work
stretch or the end of it; folding it in keeps runs long, and breaking on it
fragments a turn that thinks between every call. `thinkingExpanded` draws each
thinking block open, on load and as it streams (Settings → Reading → Show
thinking expanded); a block you close yourself stays closed until the window
reloads, and turning it off goes back to collapsed rows. `clock` is `"24h"` (`15:04:05`)
or `"12h"` (`3:04:05 PM`), and it is every clock the app draws, not only the
transcript's — Settings → Reading → Clock.

A project can override any of these in `<checkout>/.tgxcode/settings.json`, the
same directory it declares its commands in and with the same precedence — see
`docs/api.md` under `GET /api/prefs`. A value that is not what the key allows is
ignored and the default stands, rather than being taken at face value.

There is a settings page — **Settings** in the bar, or `Ctrl+8` — and the file is
still the interface. The page names the exact file it is about to write, saves
one key at a time, and says for each control whether this scope set the value or
inherited it, and which file has taken it over when a stronger one has. See
*Settings* below.

### Cutting the live board down

The same file has a `live` block, for the board behind **Live** (`Ctrl+3`) — three
keys, all at their quietest by default:

```json
{
  "version": 1,
  "live": {
    "compact": false,
    "hideElsewhere": false,
    "order": "needs-you"
  }
}
```

`compact` stops every card at its tool-count line. Everything under that line
goes — the few lines of history, the message box, the Open and Stop buttons, and
the Allow/Deny row of a session waiting on permission. What is left is the title,
what it is doing, the task bar and the counts, which is a card you read rather
than one you act on. That is the trade: a screenful of sessions at a glance,
against having to open one to answer it. Clicking anywhere on a card still opens
it, so nothing is unreachable — only a click further away.

`hideElsewhere` leaves out sessions running under something that is not this
bridge: a terminal, VS Code, a background agent, another TGXCode window.
They are the cards this window cannot do anything with — it will not send into
them, because two processes appending to one transcript is how a transcript gets
corrupted — so if what you want from the board is only what you can drive from
here, this is the switch. The subtitle still counts what it left out; the board
never quietly shrinks.

`order` decides how the **Live** group is sorted. `needs-you`, the default, puts
anything waiting on you first and then whatever moved most recently — which
means a card can move every time its session writes something. `arrival` turns
the group into a queue: a session that starts working joins at the bottom, keeps
its place however busy it is (an approval it is waiting on included), and moves
up only as the sessions above it finish. One that finishes and is later given
more work rejoins at the bottom. Pinned and Recent activity are ordered as
before. In Settings it is *Live board → Order of the Live group*.

Both are read from **your** file rather than a project's, even though a project
may set them. The board is the one view that is not about a single session — it
draws cards from every project on the machine at once, so letting whichever
conversation happens to be open decide how the rest are drawn is a setting that
appears to change on its own.

### A turn that has gone quiet

`live.stalledAfterMinutes` (default `5`) is how long a working session may go
without a word — no output, no tool starting or finishing, nothing waiting on you
— before the app calls it stalled. Its rail row then says **stalled** in red where
the activity was, with a **Stop** button that shows without hovering, and a
notification with a *Stop turn* button goes up if the window is not on it. Stop
here is the hard one: a process that has said nothing for minutes is the one least
likely to answer a polite interrupt, and the conversation is on disk either way.

An open tool call holds the clock, so a long build or test run never trips it. The
other side of that rule is that a tool that itself hangs is not caught — this is for
the turn that is silent *between* tools. `0` turns it off. Unlike the board keys
above, a project's own file may set it, for a project whose turns are quiet for
longer on purpose. In Settings it is *Live board → Call a silent turn stalled after*.

An existing `~/.tgxcode/settings.json` will not have grown the block: the
defaults are only written out when there is no file at all. Add it by hand, or
tick the two boxes under *Settings → Live board*, which writes them for you and
repaints the board without a reload. A file edited by hand still needs one.

### Keeping the board up over other screens

Opening Tasks, the Dashboard, History, Drafts, Schedules or Settings normally
covers the board. Six more `live` keys let it stay, docked beside or under that
screen the way it docks beside a conversation — `overTasks`, `overDashboard`,
`overHistory`, `overDrafts`, `overSchedules` and `overSettings`, each one of:

- `"hidden"` — covered, as before. The default.
- `"always"` — kept, docked whichever way the board's dock toggle says.
- `"side"` — kept, docked beside that screen.
- `"stacked"` — kept, docked under that screen.

The last two are layouts, and they win over the dock toggle for as long as that
screen is open: the toggle shows the arrangement in force and is greyed out until
you leave, because flipping it would only change how the board sits beside a
conversation. So the board can sit beside your conversations and under Tasks
without touching the toggle in between.
*Settings → Live board → Live board visibility* has a radio row per screen, and
an **All views** row whose buttons set all six at once.

### What a turn in progress calls itself

While a turn runs, every surface that shows it working — the status line, the
rail, the boards, the Android app — says the same thing, because they all read
one label off one SSE message. For most of this app's life that label was
`Thinking…`, replaced by a tool's name while a tool ran. Now it has two halves:

```
Percolating…
Percolating… Reading runner.js
Percolating… Running: npm test
```

The **verb** comes from whichever themed groups you have enabled and drifts on
its own clock — it is what says the session is alive. What follows it is
whatever is specifically happening, and it changes when reality does. Neither
half has to give way to the other, which is what lets the verb keep moving
through a call of any length while that call keeps its name.

The collection is [wynandw87/claude-code-spinner-verbs][verbs] — 3,639 verbs
across 114 groups, the 185 Claude Code itself ships among them.
`scripts/import-spinner-verbs.js` turns its README into
`bridge/spinner-verbs.json`, which is written out on first run as one file per
group:

```
~/.tgxcode/verbs/
  Claude_Code_Defaults.json
  Monty_Python.json
  Tech_Programming.json
  …114 files
```

```json
{
  "Category": "Tech / Programming",
  "Verbs": ["Dockerizing", "Kubernetizing", "Terraforming"]
}
```

**The `Category` is the name, and the filename is an index into it.** They are
written down twice because a category may contain characters a filename may not
— `Tech / Programming` is why `Tech_Programming.json` exists — and because a
group that says what it is survives being renamed or handed to somebody else.
Settings refer to the `Category`, forgivingly: `"Tech / Programming"`,
`"Tech_Programming"` and `"tech-programming"` all find it.

So **adding a group is dropping a file in**, and **removing a verb is deleting a
line**. A group you delete stays deleted: the directory is only ever seeded when
it is missing altogether, never file by file, because the alternative is your
edits undoing themselves on the next run. A project can ship its own groups in
`<checkout>/.tgxcode/verbs/`, and they win over the ones in your home directory.

Which groups are *in play*, and how often each of them speaks, is a setting in
the same file as the rest:

```json
{
  "spinner": {
    "randomize": true,
    "groups": ["Claude Code Defaults", "Monty Python", "Absurd / Nonsense", "Tech / Programming"],
    "weights": { "Monty Python": 4, "Claude Code Defaults": 0 },
    "rerollMs": 8000
  }
}
```

Only the groups named there are ever opened, so the size of the directory costs
nothing. `randomize: false` gives back `Thinking…` and nothing else changes.

**A draw is two steps: a group by its weight, then a verb inside it.** A group
nobody weighed is `1`, so `weights: {}` is every enabled group equally likely,
and `4` against `1` is drawn four times as often — whatever the two groups'
sizes. `0` mutes a group without unchecking it, which is the difference between
"not now" and "forget this"; unchecking one leaves its number alone for when you
want it back. Names are matched the way they are everywhere else here, so
`"Tech / Programming"`, `"Tech_Programming"` and `"tech-programming"` all weigh
the same group.

That second step had to exist. For its first life this drew from one flat pool,
which made a group's share of the labels its *verb count* over the total — and
the counts are an artefact of how long each list happened to be upstream, not a
statement about how often you want to hear from it. Fifteen groups enabled here
gave `Claude Code Defaults` 32% of every label on the strength of having 185
entries, while `Monty Python` got 1.9% and a group added by hand was drowned six
to one by the defaults nobody chose. Choosing a voice is what the groups are
for, so the shares are now the setting and the counts are just counts.

`rerollMs` is how long a verb stands before the next is drawn, and it is the
only thing that moves it — the half after it changes on its own as the work
does. `0` pins one verb for the whole turn.

A verb is only worn by work. A question waiting on you, an API retry, starting
up and going idle say what they are and nothing else.

`GET /api/spinner/groups?cwd=` lists what you have, with a count each, the share
of the draws each one is getting, and the reason any group failed to load. It was
built as the discoverable half of a setting with no page in front of it; now it
is what the Settings panel draws its checkboxes from, and hovering one lists the
verbs inside it. A group you have chosen also carries a box for its weight and
the percentage that weight works out to — the number is meaningless on its own,
and the point of showing the share is that you can see what a change did before
you go looking for it in a label.

The chosen groups are drawn first, and then the order stops moving. Alphabetical
over a hundred and fifteen pills buries the dozen actually in play somewhere in
the wall, and those are the ones you opened the panel to read; but re-sorting as
you tick would make the list jump under the cursor and put your next click on
whatever slid into the gap. So the split is settled on the way in — opening the
panel, changing project or scope — and a group you tick now goes to the top the
next time you come in.

Two things worth knowing. The session rail has room for about twenty characters,
which is not enough for both halves, so it shows the one that carries
information: the tool's name while a tool runs, and the verb whenever nothing
more specific is happening. Every wider surface draws the whole label. And
twenty-three of the groups are full sentences rather than words, which truncate
in the rail for the same reason — the groups enabled by default are all short.

[verbs]: https://github.com/wynandw87/claude-code-spinner-verbs

### Settings

**Settings** in the bar (or the ⋯ menu, if you moved it there), or `Ctrl+8`.
Every key in `~/.tgxcode/settings.json` with a control in front of it — the
reading settings above, the live board, the browser preview and DevBrowser,
project colours, the spinner, the quota beacon, the keyboard, the toolbar,
Wispr Flow and the while-you-were-away card — alongside editors for Claude Code's own settings and memory and for
the project's commands, plus two
groups that are not in that file: **Notifications**, which is per-browser, and
**Connect a phone**, which is a task rather than a setting. Both used to be
buttons in the top bar.

The groups are filed under categories — General, Live & sessions, Toolbar, Input, Browsers,
Claude Code, Codex, Projects and Connections — listed down the left. Only the selected
category shows: its groups are drawn in the page and listed under it, and the
others are a heading each until you pick one (Keyboard and Snippets are under
Input). Clicking a group scrolls to it. The category you were in is remembered
until the window is reloaded, and anything that links into Settings opens the
right one. In a narrow window the list becomes a row of category chips above the
groups.

![Settings, on the Orchestrators group](screenshots/settings.png)

The file stayed the only interface for a long time and that was defensible while
there were three keys in it. At sixteen, across six blocks, with a precedence
chain of four files and validators that silently drop what they do not like,
"go and read `bridge/prefs.js`" had become the answer to too many questions —
and the one thing the file cannot tell you is which of the four files a value
came from.

So the panel answers both questions at once. A **scope** selector picks which
file you are editing — *User*, *Project — shared* (checked in, for everyone who
clones the repo) or *Project — local* (gitignored, yours) — beside a **project**
selector that does not depend on what the rail happens to be showing. Under
them it names the exact path it is about to write. Each control says whether
this scope set the value or inherited it, offers *Clear* to remove a key so it
falls back rather than pinning a default, and names the file that has taken over
when a stronger one has.

Nothing here is a draft: every control saves on change, one key at a time. A
settings page with a Save button has a state where what you see and what is in
force disagree, and the failure mode of that is a preference you believe you
set. It also means two windows editing different settings do not clobber each
other, and a save reaches the other window over the live channel rather than
waiting for a reload.

**Four things on this page do have a Save button.** Two are documents: the JSON
tab in *Claude Code*, and the text box in *Claude Code · Memory*. The rule above
is about a **control** — a checkbox that reads "on" for a setting that is off is
what it prevents. A document somebody is typing into is a draft by nature; there
is no keystroke at which a paragraph is finished, and saving per keystroke would
write broken JSON forty times a minute and half-sentences into a file every
session reads.

The other two are structured records whose half-typed state would *run*:
**Hooks** in *Claude Code*, and **Project commands**. A hook with half a command
in it is a hook that fires; a `commands.json` that does not parse contributes no
buttons at all. So both are drafts with *Revert* and *Save* — Hooks' Save is
*Review and save*, which first lists what will start and stop running — see
*Hooks* and *Project commands* below. All four keep the rule's intent the other
way round, by saying at all times whether what you are looking at is what is on
disk.

**Seven sections are yours alone** — the quota beacon, the keyboard, project
colours, the toolbar, Wispr Flow, the browser preview and DevBrowser — and a
project file that sets one is ignored and says so. What directory this app starts
`claude` in is not a repository's business, and a repository that could rebind
your keys could make the window unusable with hand-editing a file as the only way
back. The toolbar is the same argument applied to your buttons, and Wispr Flow a
sharper one: its transforms name chords the bridge presses on your desktop. The
preview and DevBrowser decide which browser on this machine you look at pages in. Colours are yours for a different reason: the list is keyed by
directory, so it names *other* projects, and a repository setting one would be a
repository colouring its neighbours.

#### Project colours

Nearly every checkout on this machine is the same project in a different
worktree, and the thing that decides which one a session belongs to is a
directory typed into a box. That made scoping a session wrongly a mistake with
no tell until it had already run.

So a project can be given a colour, and everything that names a project wears
it: the rail's project cards, the drafts board's and task board's project
columns, the dashboard's project cards, and — where it matters most — the dialog
that starts a session or writes a schedule, which takes it on its heading, the
row you picked, and the screen behind it. That backdrop tint can be turned off or
made stronger or fainter under *Settings → Projects* (`projects.backdropTint`,
`projects.backdropStrength`).

Two ways to set one, and they are the same picker:

- the **⋮** on a project's card in the rail, which appears when you hover it;
- the **Projects** group in Settings, which lists every project the bridge knows
  and is where you would colour several at once.

Six colours from the app's own palette, and a picker for anything else. **No
colour** clears it, which is what almost every project is: the point of
colouring one is to tell it apart from the rest, and a rail where every card is
painted says no more than a rail where none is. Nothing is a draft here either —
the swatch saves on the press, and the rail behind the dialog recolours as you
go.

**A worktree wears its checkout's colour.** The list is keyed by project root and
a directory matches on the path above it, so anything under
`<project>/.claude/worktrees/` is coloured without being listed, and the longest
match wins if you colour a worktree of its own. A directory that merely starts
with the same letters — `claude-sessions-elsewhere` against `claude-sessions` —
does not match; the boundary is part of the rule.

**The dialog no longer picks a project for you.** It used to fill the box from
whichever session was open, and failing that from the most recently active
project, so the commonest way to scope something wrongly was not noticing it had
been answered. It now opens empty and says *No project selected* in its heading
until you choose. Everything that meant a particular project still passes one —
editing a draft or a schedule, the split button beside **New session**, the
Start on a suggested task — so only the guessing went.

#### Keys

The *Keyboard* group holds three settings — two that each swap a pair of keys,
and the order the composer pickers cycle in — and then the shortcut table.

**Contextual Ctrl+C in the terminal.** Off by default. On, `Ctrl+C` copies the
selection and clears it when the terminal has one, and interrupts as always when
it does not — so a second `Ctrl+C` still interrupts, which is the whole reason
it clears. Plain `Ctrl+V` then pastes, instead of `Ctrl+Shift+V`. Only while the
terminal has the focus; `Ctrl+Shift+C` and `Ctrl+Shift+V` keep working either
way. Off by default because the alternative is changing what `Ctrl+C` does to
somebody who did not ask: a selection left in the scrollback would turn an
interrupt into a copy, and the process you were trying to stop keeps running.

**Composer send.** `Enter` sends and `Shift+Enter` is a newline, which is what
this app has always done — or the reverse, for when a message is three
paragraphs and `Enter` sending it halfway through is a real cost.
`Ctrl+Enter` sends under both.

**Picker cycle order.** `Ctrl+P` steps the composer's permission mode and `Ctrl+M`
its model, with `Shift` walking backwards. By default they step in the order the
dropdown lists them; *Alphabetical* sorts by the label you read instead, keeping
the model's empty "inherit" first, since it is the absence of a choice. The
dropdowns themselves keep their own order either way. The permission cycle skips
`dontAsk` and `bypassPermissions` — a chord pressed by accident should not hand
a session everything — though from either one it still steps out. The model is
remembered per session.

**The shortcut table** covers every one: the views; *Start a session*,
*Filter sessions*, the *Terminal* (``Ctrl+` ``) and the four walks (next and
previous session, next and previous message); the composer's *Snippets*
(`Ctrl+/`), the four picker cycles and the two message finds; the nine formatting
chords (*Formatting the message*); and the three find shortcuts. *Change* listens for a chord and swallows it, so binding
`Ctrl+4` does not open the dashboard on the way past; *Unbind* leaves a command
with no shortcut, which is a thing you can ask for and is not the same as
resetting it; *Reset* puts it back to the default by removing the override
rather than by writing the default down, so a default that changes later is not
pinned to today's.

A chord has to carry `Ctrl` or `Alt`, or be a function key. These fire while the
composer has the focus, and the composer is a text box — bind a bare letter and
that letter stops being typeable, with hand-editing the settings file as the
only way back. A chord another command already holds is refused with the name of
that command rather than saved into a conflict.

Bindings name **physical** keys: `Ctrl+Shift+3` is the 3 key, whatever your
layout puts there, because `Shift+3` arrives as `#` on a US keyboard and `£` on
a UK one and a binding written against the character works on one and silently
fails on the next. `Ctrl` and `Cmd` are one modifier.

What the table does *not* cover: arrow keys in a menu, `Enter` in a text field,
`Escape`, the `Y`/`A`/`N` letters on a card that already has the focus. Those
are widget semantics rather than shortcuts, and remapping them means breaking
keyboard navigation. Nor the Electron shell's `Ctrl+R`, `F12` and zoom, which
live in the packaged executable rather than the page.

#### The bar

The bar has two groups. On the left, after the search box, the views are one
segmented control: **Sessions** (the conversation, lit while nothing covers it;
a click or `Ctrl+1` closes whatever view does), then Tasks, Live, Dashboard and
Schedules, then **More ▾**. On the right are the window's state pills (version,
phone installs, quota, DevBrowser) and Settings last. Analytics, History,
Drafts, Hooks, Skills, MCP and Subagents start in More.

The *Toolbar* group is that row, one line per button in the order the bar draws
them. Drag a row by its grip, or use ↑/↓, to move it: a view moves among the
views and a pill among the pills, and Settings stays at the right-hand end. The
select next to each one sends it to the **Bar**, into the **More menu**, or out
of sight with **Hidden**. **Show label** turns a view's word on or off; with it
off the button shows its icon. Settings starts with its label off. When the
window is too narrow for every word, the views show their icons instead, and
after that buttons move into More from the end.

Hiding a view removes its button and nothing else, so its shortcut still opens
it. A count does not disappear into the menu either: the More button shows the
total of the counts it holds, turns yellow when one of them is urgent, and
lights up while one of its views is open. Two buttons cannot be put away.
Settings can go into the menu but cannot be hidden, since it is where a hidden
button is brought back from. The quota pill stays on the bar, since its popover
holds Restart bridge. *Reset to default* puts the whole bar back.

The phone-installs pill can go anywhere, but wherever it is it only appears
while something was sent to the phone in the last day. In the More menu it is a
row only then, and its count of installs still moving or failed is added to More's,
yellow when one has stalled, failed or is waiting for a tap. Hidden, the install
toasts still come, and clicking one — or *Phone installs* in the palette — opens
the list under More, or under the bar's right-hand end if More is not showing. A layout
saved before the pill could be placed puts it just before the quota pill, where
it always sat.

Like the keys, this is kept in your own settings file only, as `toolbar.items`,
and a project's file cannot change it.

#### The card layout

Settings › Appearance › *Layout* has two cards. **Cards**, the default, is the
bar above, and every section of the window is a card of its own on the page
ground: the bar, the rail, an orchestrator's Overview, the conversation, and
whatever is open beside it. In High contrast each card has a line round it.

The conversation has the row to itself until something opens beside it; then it
is 600px wide, and its prose keeps to about 760px while tool rows, diffs and the
composer use the card's width. Beside it, in this order whatever order you open
them in: **Changes**, **Reviews**, **Suggested**, the checklist, images,
**Terminal** and **Preview**. Several can be open; they share the rest of the row
equally, at least 240px each. When they cannot all have that, the conversation
gives up to 80px, and after that they stack top and bottom in one column. The
toggles beside the conversation's title open and close them, Changes, Reviews,
Suggested (a lightbulb), Terminal, Preview, each with its count; each card's ×
closes it too. **Live** in the bar opens the Live Board as a 300px card pinned
at the right, with a ring on Live while Sessions stays the current view.

An orchestrator's **Overview** is a card between the rail and the conversation
and takes whatever the row leaves. When side cards are open and there is no
room for it, it folds to a 56px strip: what needs you, a dot per worker, the
tasks done and the merge order. Click the strip to open the Overview anyway; it
folds again when the row changes. The Overview toggle, first among the
conversation's toggles, hides it and brings it back.

**Resizing the cards.** Every gap between two cards, except under the bar, is a
handle: the pointer turns into a resize cursor over it, and a line shows in the
gap. Drag it to move the edge, and the two cards either side change size. Each
card has a floor: the rail 220px (and at most 480), the conversation 520, a side
card 240 wide (120 tall when stacked), the Live Board 240 (and at most 640). An
Overview dragged under its 320px folds to its strip and stays folded, here and
after a reload. Drag the strip out to open it again, or click it. Side cards
dragged among themselves keep their proportions rather than their widths, so a
third card opening takes an even share. **Double-click a handle** to put that edge
back where it was. From the keyboard, Tab to a handle and use the arrow keys
(16px a press, 64 with Shift), Home and End for its limits, and Enter to reset it.

A dragged width is what the card asks for, not a guarantee. When the window
narrows, whatever you widened gives way first, then the Overview folds and the
side cards stack as above, so widening something never folds or stacks the row.
The sizes are kept in this window's local storage (`tgx.card.*`), not in your
settings file, and the activity layout keeps its own (`tgx.card.activity.*`). At
980px and narrower only the rail's handle is left, since there is no row to share.

In a window 980px wide or less the side cards lie over the conversation's right
side, below its header, instead of narrowing it. In the desktop app, the bar
card stops short of the window's own buttons, and the gap above the cards
drags the window like the bar does.

The value kept is still `appearance.layout: "classic"`, so settings files from
before the cards keep meaning the default.

#### The activity layout

**Activity bar**, the other card under *Layout*, is the same cards without the
bar across the top. It moves the bar's buttons into a card of their own, a 60px
column down the left edge, as icons: Sessions, Tasks, Live, Dashboard, Schedules, Skills and MCP, then ⋯
for the rest, with the quota as a ring and Settings at the foot. Each button
keeps its tooltip, its shortcut and its count on the corner. The *Toolbar*
settings apply to the column too; Skills and MCP start in it rather than in
More, since a column has height to spare, unless you have placed them
yourself. A window too short for every icon puts them into ⋯ from the end.

There is no top bar. The rail gets a *Sessions* heading with a filled **+**,
the filter field, and three chips: **All**, **Needs you** (stopped on a
question, plan or permission) and **Running**. The chips are a glance, not a
setting, and are not kept. Each row's meta line starts with its state in a
word: *Needs you*, *Plan ready*, *Running*. The version, phone and DevBrowser
pills sit at the foot of the rail.

At the top of the conversation's card is a 48px strip: *project › title* and the
branch, then the servers pill, the PR, a **Ctrl+K** pill for the command palette,
the card toggles and ⋯. The model, turns, context and path are left out of it. As
the card narrows the strip gives up the branch and the Ctrl+K pill, then the words
of the PR, Auto-fix and servers pills (their icons stay, and their tooltips), then
the project's name, so the title keeps its room.

Everything beside the conversation works as it does in the card layout: the same
side cards in the same order, the Overview and its strip, **Live** in the column
opening the Live Board as a card at the right, the handles between the cards, and
the side cards over the conversation at 980px and narrower. The column stays 60px;
the rail beside it is 272px until you drag it. Each layout remembers its own
widths, since the activity layout's rail is narrower and its row 38px shorter, so
a width dragged in one would be the wrong one in the other.

It is kept as `appearance.layout` (`"classic"` or `"activity"`), in your own
settings file only, and applies to every window on the bridge as soon as it is
saved.

#### The conversation toolbar

The *Conversation toolbar* group, right after *Toolbar*, covers the buttons at
the top right of an open conversation. The card toggles sit there as one control:
Changes, Reviews, Suggested, Terminal and Preview, after the Overview on an
orchestrator. The rest are rows of the ⋯ menu after it, in three groups:
Orchestrator, Pin and Restart process, then Checklist, Images and Open folder,
then Archive and Delete. Each row has **Shown** or **Hidden**, and ↑/↓ moves a button within
its own group (never into another one). Hiding is applied after the usual rules,
so a shown Restart still appears only while the session has a process, and a
shown Orchestrator still never appears on a worker. When every button in a group
is hidden, the group goes, and so does its divider; with nothing left in it, so
does ⋯. A hidden button's action is
still in the command palette, and Terminal keeps its shortcut (each row says
so). *Reset to default* shows everything again. This is kept as
`toolbar.conversation`, in your own settings file only.

#### Claude Code's own settings

The group below the app's own edits a different owner's files:
`~/.claude/settings.json`, a project's `.claude/settings.json` and
`.claude/settings.local.json`, and — read-only, and reported even when it is
absent — an administrator's `/etc/claude-code/managed-settings.json`. Permission
rules, hooks, the model, the environment, plugins, worktree defaults. It has its
own scope tabs, because that chain is four files where the app's own is three,
and its own **JSON** tab.

Three things about it are deliberately unlike every other group on the page,
and all three come from not owning the format:

**Nothing is hidden.** Claude Code ships no schema anyone can read — it is one
bundled binary — so the list of keys with a control in front of them is
hand-written and always a little behind. So an *Also in these files* card carries
everything the list does not: a key holding a bool, a number or a string gets a
plain control chosen by what it already is, and anything larger gets a line of
JSON and a way through to the JSON tab. A value the page does not recognise is
shown as it is rather than corrected — `askUserQuestionTimeout` is the string
`never` on this machine, and a page that assumed a number would have offered to
replace it with zero.

**Permission lists add up rather than override.** `allow`, `deny` and `ask`
combine across every file, so the twenty-eight rules in your own file and the
twenty-five in a project's are all in force. Each row therefore edits *this
file's* entries and lists the others read-only, attributed to the file they came
from. It is also the answer to a question that used to need two editors open.

**A save reaches the next session, not the ones running.** Claude Code reads
these files when a session starts. The group says so, with a count of how many
sessions are live, because "I changed it and nothing happened" is otherwise the
next thing that happens. And because `claude` writes these files itself — a
theme from `/config`, a permission you approved mid-turn — a write that would
replace a whole key carries the stamp of the file it was read from and is
**refused** rather than allowed to clobber. Nothing is merged: a conflict says
what is on disk now and leaves the decision to you.

The JSON tab is not a fallback bolted on. It is what makes the rest honest —
with it there, no key in those files is beyond reach, and it is the only thing
in the app that can repair a settings file that no longer parses. It has a
**Save** button: a document being typed into is a draft by nature, and the
no-drafts rule exists to stop a *control* disagreeing with what is in force.

**Hooks** are editable here too, and are the group's other draft. They were
read-only at first, on the grounds that writing a shell command that runs on
every tool call should not be as casual as ticking a box — and that is still the
answer, so the editor keeps an explicit save. *Review and save* turns the footer
into the list of what will start and stop running, `Event · matcher → command`,
so the command is read once, deliberately, before it is armed; a hook that only
moved is not reported as removed and re-added. The draft is seeded from the file
you are editing, never the merged view — hooks from every scope all run, so a
merged seed would make each inherited hook fire twice — and the other scopes'
hooks are listed read-only underneath as *also run*. If the hooks change on disk
while you edit, a banner offers *keep mine* or *take theirs*. The bridge checks
only shape: a group with no hooks, a hook with no type, a command hook with no
command. See `docs/plans/20-claude-config.md`.

Two things stay out. `~/.claude.json` is sixty-six kilobytes whose largest key
is a feature-flag cache — app state, not a settings file. And a project's
`.mcp.json` is not ignored by default and commonly carries tokens, so it wants
its own decision rather than a row here.

#### Claude Code's memory

The group below that one edits the same owner's *instructions* rather than their
settings: `~/.claude/CLAUDE.md` and the open project's own. It is the file people
edit most often, and until now the one thing on this page you had to leave the
app for — from the window you sit in to watch those sessions run.

A text box in a monospace font, a **Preview** that renders it, a byte count
against the limit, and **Expand** for a full-height editor, because twenty-three
kilobytes of markdown in a settings column is a keyhole. That editor closes by
its ✕, *Close*, or a whole click outside it — press *and* release on the
backdrop, so a text selection dragged past the edge does not count — and never by
`Escape`, like every other dialog here: it is holding a file you are part-way
through writing, which is the case that rule is for. Not a vendored code
editor: a few hundred kilobytes of one, with no build step to prune it, to edit
a markdown file is a poor trade, and the one thing it would have earned — seeing
the headings as headings — is the Preview toggle.

**The two files add up.** This is the one way the group is unlike every other
scope selector on the page, and the reason it is a separate group rather than a
tab inside the one above. Those files are a chain, where the strongest one to
mention a key wins; Claude Code reads *both* of these and joins them, so nothing
here is ever overridden. Each tab therefore says that the other file applies as
well, with its size, instead of the "overridden by … — this has no effect here"
sentence that would be a flat lie.

**An edit reaches the next session and never the ones running** — which is a
stronger claim than the settings group makes. Those files are read when a
session starts; these are read when a session starts *and put in its context*,
so a session already going is not waiting to notice the change, it is holding
the old text until it ends.

The rest is the same discipline as the JSON tab, for the same reasons: a save
carries the stamp of the file it was read from and is **refused** rather than
allowed to clobber something written since, and a refusal keeps what you typed
and shows you what is on disk beside it. Nothing is merged — prose has no
sensible union — so a conflict is yours to look at. A symlink is reported and
never written through, and a file past 256KB is named and its size given rather
than opened, because a box seeded with the first 256KB of a larger file would
delete the rest on the first save.

`CLAUDE.local.md` and a project's `.claude/CLAUDE.md` are not here. Neither
exists on this machine, and the route is shaped to take another scope when one
does.

#### Project commands

The buttons a project declares in `.tgxcode/commands.json` (or the gitignored
`commands.local.json` beside it) used to be editable only in a text editor, and
a file that did not parse contributed *nothing* — a header with no buttons and
the reason in a tooltip. This group edits either file, as a form or as JSON, and
validates against the same rules the reader applies, so a mistake is named
before it is saved rather than discovered as missing buttons. Like Hooks it is a
draft: *Revert*, and *Save* — or *Create the file* when there is none yet. Each
command folds to its name. See `docs/plans/21-command-editor.md`.

#### Agent brief

Every session this bridge starts is told, in a couple of hundred words appended to
its system prompt, that it is running inside TGXCode: that you may be reading on a
phone, what the `tgxcode` tools are for, where attachments and scratch files go,
and which longer **sections** it can read on demand with the `tgxcode_guide` tool —
sessions and handoffs, suggested tasks, scheduling, phone installs, dev servers and
previews, project commands, the agent test browser, and (for a worker) working for
an orchestrator. The short part costs tokens on every session; the sections cost
nothing until an agent asks for one, which is why the detail lives there.

The group has a master switch, the main text, and each section with its own switch
and text. A text is a draft with *Save* and *Revert*; **Reset to default** puts the
shipped text back, and from then on that text follows upgrades again — an edited one
does not. At a project scope the same button reads **Use inherited** and removes
that file's copy. A project may switch a section off or reword it (a repository can
already add to the prompt through CLAUDE.md, so this grants nothing new), and does
so key by key, so it never takes your edited texts with it.

What a session is told depends on what is on for it. A section that needs a feature
— project commands needs a `.tgxcode/commands.json` with something in it; working
for an orchestrator needs the session to be a worker — is neither listed nor
readable where that feature is off, and switching a section off drops the main
brief's line about it too. Inside a text, `{{#if devbrowser}}…{{else}}…{{/if}}`
keeps a passage only when a condition holds (`!` negates). A condition is a feature
— `devbrowser`, `headless`, `projectCommands`, `worker`, `orchestrator` — a section
id, or `sections` (any section available); `{{sections}}` in the main text becomes
the list. A tag alone on its line takes the line with it. A tag that does not
balance is kept as literal text rather than guessed at, and the group lists it as a
problem.

The **Preview** at the foot is what a session in the project selected at the top of
the panel is sent, as an ordinary session, a worker or an orchestrator, with the
word count and the features as chips. What a condition left out is struck through,
so a missing line can be traced to the switch that removed it. An orchestrator gets
the same brief as an ordinary session, followed by its own (Settings → Orchestrators adds to that one).

Changes reach a session the next time its `claude` starts — a new session, or the
next message to one whose process has exited — not one mid-turn.

#### Wispr Flow

Only on a host where Wispr Flow can be reached (Windows, via WSL); elsewhere the
group and the composer button are not drawn. Wispr's *transforms* rewrite the
selected text in the focused window when you press the chord you gave each one.
List them here — a name and the chord, written like `Win+Alt+2` — and the
composer's Wispr button offers them: pick one, and the page selects the message
box's text and the bridge presses that chord on your desktop. The bridge only
ever presses a chord configured here, never one a request names, which is also
why this section is user-only.

#### The two groups that are not settings-file settings

The last two groups came out of the top bar, which had collected a button each
for them.

**Notifications** is the bell's old popover, and is per-browser — see
*Notifications* above for what it decides and why it is not shared.

**Connect a phone** was a dialog. It builds the pairing link: a host, because
this page is served on 127.0.0.1 and that is the one address useless to a phone,
and the link itself with a Copy beside it. The note under the host says what is
still missing for *that* address rather than how tunnelling works in general —
reaching a `.ts.net` name does nothing until `tailscale serve` points at this
port, and that is the step people forget. See *Reaching it from a phone*.

**Show QR**, beside Copy, draws that same link as a QR code to scan with the
phone's camera. The link carries the token, so nothing is drawn until you press
it, and the code goes after a minute, on Hide, when the host changes and when you
leave the page. It is offered only where the link is: a window served the token
over loopback, never a remote one. Drawn in the page, so the link is sent to no
QR service.

Both are written into `web/index.html` rather than built from the settings
table, because their controls are wired once at load; the panel moves them into
place so they still take their turn in the order the table lists.

**Window** is not a settings-file setting either, for a different reason: *Use
system titlebar* belongs to the desktop app, which stores it itself, and the
group only appears there. See *The titlebar*.

**Updates** is the same again: the desktop app does the checking and keeps these
itself. See *Updating the desktop app*.

### The Skills page

**Skills**, in the More menu beside Hooks (or the palette, or `?view=skills`), is
every skill on this machine, Claude's and Codex's, as files. A skill is a directory
with a `SKILL.md` in it for both runtimes, so one list serves both, grouped by
runtime and by where each skill lives:

| | Claude Code | Codex |
|---|---|---|
| **Yours** | `~/.claude/skills` | `$CODEX_HOME/skills` |
| **The project's** | `.claude/skills` | `.agents/skills`, `.codex/skills` |
| **Read-only** | a plugin's skills; claude.ai's synced ones | Codex's own `.system` skills |

The list comes from the disk, not from asking each runtime what it would load.
Asking Codex would start a process on every page load, and it would hide the skills
Codex has turned off, which are the ones somebody comes here looking for.

**A read-only row says why**, and offers **Copy to my Claude skills** (or Codex skills) instead of an editor.
Each of those directories is rewritten by somebody else: a plugin's at its next
update, the synced ones at the next claude.ai sync, `.system` with the next Codex
release. An edit there would be thrown away later without a word, so the bridge
refuses one.

**The editor writes one file whole**, carrying the stamp it was read at. If the file
changed on disk meanwhile the save is refused, your text is kept, and the page shows
what is there now: the Memory editor's rule. **Delete** moves the skill to
`~/.cache/tgxcode/skills-trash/` rather than removing it, since a skill is somebody's
writing and the button is one misclick from Edit.

#### Importing a skill, and its Safety score

**Import** is a view of its own, because the preview is what it is for. Search
[skills.sh](https://skills.sh) (`npx skills find`, run as a subprocess so the app
keeps no dependencies), or paste a source: `owner/repo`, `owner/repo@skill`, a GitHub
URL, or a raw `SKILL.md` URL.

**Nothing is written until Install, and Install installs exactly what you saw.** The
bridge fetches the source into a staging directory and lists every skill found, every
file in each with its size and hash, and the text of what is small enough to show.
Every file can be opened before you decide. Every skill starts unticked, even the one
a search result named. Install shows the exact directories it will create and sends
back a digest of the preview. The bridge hashes the staged files again and refuses
unless they still match. So a staging directory changed in between, or a client that
skipped the preview, is refused rather than trusted. The fetch itself runs nothing it
fetched: a shallow clone with git hooks, submodules and LFS off. A staging directory
lasts 30 minutes.

**Each skill has a Safety section**: a score from 0 to 100, marked on a green, yellow
and red bar, and the factors that make it up. A skill used to be refused outright at
500 files or 5 MB. That turned away a real skill, mostly design assets, while saying
nothing about what matters, which is what a skill will *run*. Size is now one factor
among several, each capped so that no pile of images can outweigh what runs code:

- **Hooks** declared in the frontmatter weigh the most: 60 for the first. A hook runs
  a command on an event every time, in every session that has the skill loaded, with
  no model deciding to. It gets a row of its own showing the command.
- **Pre-approved tools** (`allowed-tools`): everything, or Bash with no pattern,
  weighs most; edit tools, web tools and MCP tools less; reading tools nothing.
- **A download piped into a shell**, anywhere in a text file.
- **Scripts, executables and binaries**, and text files too large to preview.
- **The file count and total size**, from 50 files and 1 MB.

Below 25 is green and 60 or more is red. A skill that is only a `SKILL.md` scores 0,
and a typical tool skill with a few scripts and Bash pre-approved lands in yellow.
Because the first hook alone is worth 60, any skill with a hook is red. That follows
from the weights, not from a special case, so the marker and the level can never
disagree.

**A red skill asks again, in full screen.** Install opens a warning that lists why, and
only its confirm button installs. The bridge refuses a red install that does not carry
that confirmation, so a client that skips the warning gets a refusal. The warning lists
every place the skill is about to go: a hook installed into five projects runs in five
times the sessions, and the screen says so before you agree to it once for all of them.

**One import can go to several places.** *Install into* is a grid: Claude Code and Codex
across the top, and down the side *Everywhere* (`~/.claude/skills`, `$CODEX_HOME/skills`)
followed by every project the page's own project picker knows. Tick any mix, such as both
agents globally, global Claude Code plus Codex in one project, or Claude Code in a set of
projects. **Both agents, globally** and **This project, both agents** only set the ticks.
Past eight projects a filter appears, and it never hides a ticked one. *Will create* lists
every folder, grouped by place, with the count (2 skills × 3 places = 6 folders).

**A clash anywhere stops the whole install before anything is written.** If any chosen place
already has a skill of that name, the bridge refuses and names every clash. Those places are
outlined in *Will create*, each with a **replace here** tick of its own; the
*Replace … everywhere* tick above covers them all. A replaced skill goes to the trash.

**A place that cannot be written is reported, not undone.** Once the checks pass, each
place is written whole or not at all, and a failure in one does not stop the others. A
read-only project directory or a full disk fails only its own folders. Undoing the rest
would mean more writes on the same failing disk, and the places do not depend on each
other. The view stays open with what happened at each place. Only the failed places stay
ticked, and the preview is kept, so fix the cause and press Install again.

### The MCP page

**MCP**, in the More menu beside Skills, lists every MCP server Claude Code and Codex
load. You can add, edit, switch off, remove and check each one, or paste a server's JSON
in with **Import JSON**. It is not about TGXCode's own server (`bridge/mcp.js`), which the
app attaches to its sessions by itself.

| Where it lives | Runtime | |
|---|---|---|
| `~/.claude.json`: the user list, and a project's local list | Claude Code | editable |
| the project's `.mcp.json` | Claude Code | editable |
| a plugin's | Claude Code | read-only |
| `~/.codex/config.toml` | Codex | editable |
| a project's `.codex/config.toml` | Codex | read-only |
| known only to `claude mcp list` (claude.ai connectors, managed servers) | Claude Code | shown as *Elsewhere* |

**Claude Code's own CLI writes Claude's servers** (`claude mcp add-json`, `claude mcp
remove`). Every running `claude` rewrites `~/.claude.json` as it saves, and the CLI
knows which scope is which file, so going through it stays right when that layout
changes. The server's JSON goes in on stdin, so a token never shows up in `ps`. An edit
is a remove and then an add, and if the add is refused the old entry is put back.
Codex's servers go through Codex's app-server, the way its settings do.

**The on/off switch is the one hand edit.** No CLI covers it, so the page writes the
project's `disabledMcpServers` in `~/.claude.json`, as `/mcp disable` does. It re-reads
the file just before writing and retries if a running `claude` got there first. That
is best-effort: a `claude` that saves from an older copy afterwards could put the old
value back, and nothing here can lock the file against it.

**Secrets stay masked.** Env and header values, the value after a flag named like a
key or token, URL passwords and query values all arrive masked. The form shows them as
*set*, with **Replace**. Saving sends the masked value back, meaning "keep it", and the
bridge puts the stored one in its place, so the page never holds a token. A removed
server is kept in `~/.cache/tgxcode/mcp-trash/`.

**Check status is a button, not a poll.** `claude mcp list` starts every stdio server
and waits up to 30 seconds on each, so the page asks only when you press it, and keeps
the answer a minute. A server needing sign-in says *needs sign-in*. That sign-in, and
approving a project's `.mcp.json`, stay in a terminal.

A change reaches the next session and not the ones running, which loaded their
servers when they started.

### The Subagents page

**Subagents**, in the More menu beside MCP, writes Claude Code's `.claude/agents/*.md`:
yours (`~/.claude/agents`), the open project's, and the plugins', which are read-only
with a copy offered instead. A Codex session has no equivalent, so this page is Claude
Code's alone.

**A form, with the source one click away.** Name, description, tools and model are
fields, and the body is the agent's system prompt. A save rewrites only the
frontmatter keys you changed, each in its own line, and leaves the rest alone: `color`,
`hooks`, `permissionMode`, comments and the body's bytes survive an edit made here.
Choosing *Every tool the session has* removes the `tools` line, which is what Claude
Code reads as every tool. **Source**
shows the whole file and saves it whole. Saves are stamped as on the Skills page, and
Delete moves the file to `~/.cache/tgxcode/agents-trash/`.

### Cloning a repository from GitHub

**Clone from GitHub…** sits under the working-directory box in *Start a session*, beside
*Publish to GitHub…*, which goes the other way. Take the repository either of two ways:

- **Type it.** `owner/repo`, `owner\repo`, `https://github.com/owner/repo` (with or
  without `.git`), `git@github.com:owner/repo.git`, or a link to a branch
  (`…/tree/<branch>`, which fills in the Branch box). Half a second after you stop typing it
  is looked up with `gh repo view`, and the line under the box says what it found — private or
  public, the default branch, the description — or that the repository was not found *or*
  that your GitHub account cannot see it (GitHub does not say which, and neither does
  this). A URL on another host (GitLab, Bitbucket, your own server) is cloned with plain
  `git`, over https or ssh only, with git's own credentials rather than gh's.
- **Pick it.** The list holds every repository the logged-in `gh` account can reach: its own, ones
  it collaborates on, and every organisation's, private ones included, newest push first,
  with visibility, description and when it was last pushed to. It loads fifty at a time as
  you scroll. The search box looks at names and descriptions across the whole account,
  not only what has loaded. The first search on a very large account reads every page from GitHub and
  takes a few seconds; the next one is instant.

**Where it goes** is a parent folder and a folder name. The parent starts as the folder you last
cloned into, else `~/Projects` (or the first of a few similar names that exists, else your home
directory); the name starts as the repository's. It has to be inside the allowed roots. The
bridge refuses a folder that already holds files, and refuses a parent that is inside another
repository's working tree — a checkbox appears to say you meant it, because it is occasionally
right (vendoring a project) and usually a mistake.

**Clone** runs `gh repo clone`, so private repositories use gh's login, and lists what it did: found,
cloned, checked out. A failure shows git's own message and leaves no half-made folder behind. *Use this folder* then makes it Start's
working directory. A project here is just a directory a session has run in, so there is
nothing else to register; start the session and it appears in the rail.

Cloning writes to this machine's disk, so it is refused to a phone or any other remote caller,
as publishing is. Listing and looking up repositories is not.

### An agent making a new project

Ask an agent for a new project — *"start a workspace for photosynthesis using the teach
skill in `~/Projects/Teach/photosynthesis`, with a private GitHub repo"* — and it calls
the `create_project` tool rather than doing it in Bash. Nothing is made yet: a **New
project** card comes up in that agent's conversation (and in Needs you, on the board,
and as a notification) listing everything that would happen:

- **the folder**, in full, and how many folders above it would be made;
- **git**: `git init` on `main`, and one `Initial commit` of the seed files;
- **GitHub**: the repository name and its visibility. A **public** one turns the card
  red, with a band saying anyone can see it, and the button reads *Create public repo*;
- **the seed files** the agent wants to write (a README, a CLAUDE.md), each one opening
  to show its text. At most 20, 16 KiB each, 64 KiB in all;
- **the session it starts there**: Claude or Codex, the model, the permission mode,
  and its first message, which can be a skill (`/teach photosynthesis`). For Codex the
  skill is looked up in the new folder first, so `/name` is sent as the skill rather
  than as text.

**Create project** makes it and starts the session; the card is replaced by a line with
*Open its session*. The new session's first row says it was created by the asking
session at your request, with a button back to it, and the asking session gets a row
pointing at the new one. The project is on the rail and in Start a session's Recent
list as soon as its session writes its transcript, a second or two later. **Deny**
makes nothing and tells the agent not to ask again.

The bridge holds the agent to a few rules before you ever see a card, and the agent
gets a sentence it can fix instead: the path is under the allowed roots (your home by
default), with no `.` or `..` in it, and the deepest folder that exists is resolved
through symlinks and must still be inside them; the folder is new or empty; it is not
inside another repository unless the agent passed `allowNested` (the card then says
so); a GitHub name is free and the owner is your gh account or one of its
organisations; the session's mode is no more permissive than the asking agent's own,
and never *bypass*. The path is checked once more just before anything is made, so a
folder that filled up while the card waited stops it. A failure partway — gh refusing,
a push that fails — is listed step by step, and **nothing that was made is deleted**:
the session still starts in the folder, and the agent is told what to tell you.

**From the phone** you may deny any card and approve one that makes no repository or a
private one: the card shows every file that would be pushed. A public repository is
approved at the desk. With nobody watching, the card is denied at once, unless a push
endpoint is set up, when it waits `push.holdMinutes` like any other ask.

**Settings › New projects › Skip the card under these folders** lists folders (one per
line, `~` allowed) under which a project with **no GitHub repository**, not nested in
another repository, is made without a card. The asking conversation still gets a row
saying what was made. It is off (empty) by default, set only in your own settings, and
never applies to GitHub. It is meant for a folder you already treat as a scratch
shelf, such as `~/Projects/Teach`: the worst it does is make an empty folder you can
delete.

The card is a consent check, not a sandbox: an agent with Bash can still run `mkdir`
and `gh repo create` itself, under the usual permission prompts. The tool's
description and the agent brief tell agents to use it only when you asked for a new
project. To make one yourself, Start a session › Browse › **New folder** does the same
by hand: name it, leave **Set up git** ticked to run `git init -b main` in it, and
tick *and publish to GitHub* to put it on GitHub too. *Set up git* starts ticked
when the folder you are browsing is not in a repository, which makes a new project
(untick it for a plain folder). Inside a repository it is off and greyed (*inside a git
repository already*), and Create makes a plain subfolder, as it always did. A
refusal (the folder is not empty, it is outside your allowed roots) shows in red
under the buttons, and the name stays in the box.

### Starting from a GitHub issue

**From an issue…**, in *Start a session*, lists the open issues of the working
directory's repository, with a box that searches them. Picking one
writes the first message, names the session `#12 Fix the login`, and suggests a
worktree called `issue-12-fix-the-login`. Whatever you had already typed stays above
the issue, and picking a second issue replaces the first rather than adding to it.

**The repository is the directory's `origin`**, always named to `gh` outright. Left to
itself, `gh` may pick a fork's parent and list somebody else's issues under this
project's name. The button appears only where there is something to list: a GitHub
`origin` and a signed-in `gh`. It is not offered when making a schedule or a template,
because both outlive the issue.

**An issue is somebody else's writing, so it goes in as data.** Anyone who can open or
comment on an issue wrote part of that message. The bridge composes it, not the page,
so there is one place where the issue's text meets an instruction. The title, body and
comments go between two marked lines, and the message tells the agent that nothing
between them comes from you, whatever it says. Outside the markers is only what the
bridge built itself: the number, the repository and the link. The message ends by
asking for `Closes #12` in the pull request.

Nothing is written to GitHub, so no comment, label or assignee is added. The list
reads private repositories through your own login, so it is refused to a phone or any
other remote caller.

### Test sessions

A session can be marked **test**, which means only a development bridge lists it;
the everyday window on 45888 never shows it. Both instances read the same
transcripts, so this label is the only thing keeping an agent's scratch work out
of a list of real conversations.

The **Test session — dev only** checkbox in the Start a session dialog appears
only on a dev bridge. Over the API it is a field on create, or a flag afterwards:

```bash
TOKEN=$(cat ~/.local/share/tgxcode/token)

curl -sX POST http://127.0.0.1:45899/api/sessions \
  -H "Authorization: Bearer $TOKEN" \
  -H 'X-TGXCode-Client: 1' -H 'Content-Type: application/json' \
  -d '{"cwd":"/home/you/project","prompt":"…","test":true}'

curl -sX POST http://127.0.0.1:45899/api/sessions/$ID/flags \
  -H "Authorization: Bearer $TOKEN" \
  -H 'X-TGXCode-Client: 1' -H 'Content-Type: application/json' \
  -d '{"test":true}'
```

Labelled sessions gather in a **Test sessions** card at the foot of the rail, so
the ones left behind are easy to find and delete. Delete them; the label is a way
to keep them out of sight until you do, not a substitute for cleaning up.

### The titlebar

In the desktop app the top bar *is* the window's titlebar — there is no separate
native row above it, which gives the window back about 30 pixels. The window
controls sit at the bar's right end on Windows and Linux (minimise,
maximise/restore, close) and the traffic lights at its left on macOS. They are
the system's own buttons drawn over the bar, not copies, so Windows still shows
its Snap Layouts flyout when you hover maximise, and screen readers still name
them. Their colours come from the app's theme and follow it; their height
follows the zoom (Ctrl + / Ctrl −), within limits so they stay usable.

**Moving the window.** Any blank part of the bar drags the window — the
wordmark, the gaps, the dev badge, and the empty strip between the search box and
the buttons. That strip is always at least 64 pixels wide: when the window gets
narrow, buttons go into the ⋯ More menu before the strip shrinks below that,
so there is always somewhere to grab. Dragging from a blank part is the system's
own move, so everything it does still works — Aero Snap to an edge, Snap Layouts,
double-click to maximise or restore (on macOS, whatever *Double-click a window's
title bar to* is set to), and right-click for the window menu on Windows.

You can also drag by a button. Press a button and let go without moving and it
is a click; press and move more than about four pixels and the window moves with
the pointer instead, and the click is cancelled. A maximised window restores as
you drag it, keeping the pointer at the same place along the bar, as a native
titlebar does. Text boxes are the exception: dragging in the search box selects
text, as it always has. The window controls are never drag handles.

Dragging by a button is done by the app rather than the system, so it is not
quite the same as dragging by a blank part:

- No Snap Layouts, no snapping to the left or right half, and no Aero Shake.
  Letting go with the pointer at the top edge of the screen does maximise the
  window, which is the one piece of snapping the app copies.
- It follows the pointer at the display's refresh rate rather than with the
  system's own move loop, so on a slow machine it can lag a pointer moved fast.

**On a narrow window** the controls' room comes out of the bar, so the buttons
go into More sooner than they did. Below about 1100 pixels the wordmark keeps
only its ◆, and below 1000 the search box gets narrower, so the quota and
version pills stay clear of the controls down to about 900 pixels. Narrower
than that — the bar already ran off the window's edge there before — they can
end up under the controls; widen the window or zoom out (Ctrl −).

**When the window is in the background** the bar dims, as a native titlebar
does. The window's title is still set (it is what the taskbar and Alt-Tab show),
and full screen hides the controls and gives their room back to the bar.

**Going back to the system titlebar.** *Settings → Window → Use system titlebar*
puts the native titlebar back above the bar. It takes effect when you restart
TGXCode — a window cannot change its frame while it is open. The choice is
stored by the desktop app (`shell-prefs.json` in its profile folder), not in
`~/.tgxcode/settings.json`, because it is about this window rather than about
the bridge. If the custom bar is ever what is broken, starting the app with
`TGXCODE_SYSTEM_TITLEBAR=1` in its environment does the same without reaching
Settings. In a browser tab none of this applies and the group is not shown.

Platform notes. Windows is where this is built and tested. macOS and Linux use
the same code — Electron's caption-button overlay on Linux, the traffic lights on
macOS — but neither has been tried on a real desktop yet. Some Linux window
managers draw nothing for a window without a frame, or will not move one from
the app's drag regions; on those, turn on *Use system titlebar*.

### The icon

`app/icon.ico` is generated by `npm run icon` — signed distance fields for the
shapes, a hand-rolled PNG encoder, and a PNG-in-ICO container, so the project
keeps its zero dependencies. Below 32px the caret inside the bubble is dropped;
at that size it is mud, and the silhouette is what identifies the app anyway. The
`.ico` is committed, so a normal build never regenerates it.

### Permissions

When Claude wants to run something the mode does not already cover, the turn
stops and a card appears at the foot of the transcript with the tool name and its
input rendered the way the tool block will render once it has run:

```
┌ Bash — permission needed ───────────────── 1:42 left ┐
│  rm -rf dist                                          │
│  [ Allow ]  [ Allow Bash all session ]  [ Deny ]      │
└───────────────────────────────────────────────────────┘
```

`Y`, `A` and `N` answer it from the keyboard; the card takes focus on arrival if
the window is focused. **Allow … all session** means this tool for this session
only — a permanent allowlist belongs in Claude Code's own settings, not here.

So the mode under the composer now decides how *often* you are asked, not what is
possible:

- **auto** (default) — Claude judges each call, which is the mode these sessions
  normally run in interactively.
- **acceptEdits** — file edits go through, most other tools ask.
- **manual** — asks about everything.
- **plan** — nothing is changed at all; the turn ends with a plan to read.
- **bypassPermissions** — everything runs, unasked. Convenient and unguarded;
  pick it deliberately.

Changing the mode takes effect on the next message.

The control belongs to the session in front of you, not to the window: opening a
conversation puts it on the mode that session is running in, or — for one with no
process of its own — the mode its transcript was last seen in, read back from
disk. A mode you pick and do not send is remembered against that session for as
long as the window is open, so looking away and back does not quietly drop it —
until the mode moves underneath it, as approving a plan does, which is a decision
about the same thing and a newer one.

**Start a session** starts in **plan** instead, because the first message of a
session is the one written with the least idea of what it will touch. Switch the
composer to another mode once you have read the plan back.

One thing to know about the edges: a card on screen **waits as long as you do**.
There is no countdown and nothing is ever answered on your behalf for having
taken too long — an approval that expires while you are reading it is worse than
a turn that stays blocked. If no window is open at all the ask is denied
immediately, which is what the app did before any of this existed, and two of
those in a row stop the turn rather than let it spin.

Approvals ride a control channel on the same stream that carries the session, and
that channel is not a documented, stable surface. If the installed `claude` turns
out not to support it, the app says so once and falls back to permission modes
alone; sending never breaks over a protocol difference.

### Approving sudo

Agents run commands through Claude Code's Bash tool, which has no terminal, so a
plain `sudo` cannot ask for a password and fails. Turn on **Settings › Sudo ›
Approve sudo commands from TGXCode** and an agent can type `sudo -A …` instead. A
card appears in the session showing the exact command, and so does an entry on Needs
you, the Live board, the notification log and a desktop notification. You approve or
deny it.

The card is **orange**, with a shield and a `ROOT` pill, so it cannot be mistaken
for the yellow card of an ordinary permission. What it asks for is the machine.

![A sudo card with a saved password: the sudo command, as root, in the project's directory, the whole Bash command it is part of, and Hold to approve half-way through its hold](screenshots/sudo-saved.png)

You can approve it in two ways:

- **Type your password** into the card. It goes to that one sudo. Tick **Remember on
  this window** to save it as well (below).
- **With a saved password**, approving is **Hold to approve**: press and hold for a
  second, or hold Space. A click does nothing, and so does a press that lets go
  early. A card that appears under your cursor, or Enter typed into a box that just
  lost focus, cannot approve root. The button is never focused for you.

![A sudo card with nothing saved on this window: a password field, Remember on this window, Approve and Deny](screenshots/sudo-typed.png)

It is **off by default**. Turning it on changes what an agent can do on this machine,
and you should make that decision once, yourself, rather than have an upgrade make
it. It reaches **sessions as they start**: restart a running session (or send it a
message after it has gone idle and been recycled) to give it the helper. Turned
off, new asks are refused at once from every session, old ones included.

**What to expect.**

- **The brief tells agents about it**: use `sudo -A`, give the Bash call a long
  timeout, and do not retry a denial. An agent that types plain `sudo` gets sudo's
  own "a terminal is required" error. On sudo-rs, the default `sudo` on recent
  Ubuntu, the helper is only used with `-A`.
- **One approval covers the rest of that Bash command.** With no terminal, sudo
  caches your password per *parent process*, and every Bash call is a fresh shell.
  So `sudo -A apt update && sudo -A apt upgrade` asks once, and the agent's next Bash
  call asks again. The cache lasts sudo's `timestamp_timeout`: 15 minutes unless
  your sudoers says otherwise, and 0 means you are asked for every single sudo.
  That is why the card shows the whole Bash command under the sudo one when they
  differ: approving the first sudo in it approves the rest.
- **A wrong typed password** comes back as the same card with "That password was not
  accepted", up to sudo's three tries.
- **There is no countdown.** sudo waits as long as the helper does, and the helper
  waits for you. Otherwise it ends when the agent's Bash call is stopped or times
  out (2 minutes unless the agent asked for longer; the brief tells it to ask for
  10), and the card goes by itself.
- **Nobody watching** (no window, no phone) means the ask is denied at once, as a
  permission prompt is.

#### Saving the password

**Settings › Sudo › Saved password** saves it. sudo checks it first, by running
`sudo -S -k -v` with the password on stdin and then `sudo -k` so nothing stays
cached. A wrong one is not saved. Ticking *Remember on this window* on a card does
the same, and checks the password *before* it reaches the waiting sudo, so a typo
costs none of that sudo's tries. After three wrong passwords in five minutes the
check pauses, so typos cannot trip `pam_faillock` and lock your account.

![Settings › Sudo: the two switches, the saved password's note, this window and a linked Pixel 8, Forget everywhere, and Link a phone](screenshots/settings-sudo.png)

**Where it is kept, and where its key is not.** The bridge keeps the password only as
ciphertext: `AES-256-GCM` in `~/.local/share/tgxcode/sudo/devices-<port>.json`, mode
0600 in a 0700 directory. **The key that opens it is not on this machine's disk.**
Each approving device gets its own random 32-byte key once, in the response that
creates it:
- **this window** keeps it in page memory only;
- **a linked phone** keeps it in its keystore.

To approve, the device sends its key back. The bridge opens the password with it,
hands it to the one sudo that asked, and drops it. A reload or a restart of the app
loses the window's key, and the first sudo after that asks for the password again
(tick Remember to set the window up again). A bridge restart loses nothing: the
ciphertext is on disk and the window still has its key.

**If sudo turns a saved password down** (you changed it, most likely), the same sudo
asks again, and the card says so: "sudo did not accept the saved password, so it has
been removed from every device." Every copy is removed at once, the window's and
every linked phone's. The password is never handed out again without someone typing
it, so a changed password costs one failed sudo attempt, not one per device.

![A sudo card after a saved password was turned down: the warning, then the password field with Remember ticked](screenshots/sudo-failed.png)

Each device has **Forget**, and **Forget everywhere** removes them all. A device that
has not approved anything for 30 days is dropped at the next save, and at most four
windows are kept.

#### From the phone

The phone **never sends a password**, and the bridge refuses one from any remote
caller whatever the settings say. Instead, with **Let a linked phone approve** on, a
phone approves with a key of its own:

1. In Settings › Sudo on the computer, in a window that holds a key, choose **Link a
   phone…**. It says what linking grants. Then choose **Show a code**.
2. Type the eight-character code into the TGXCode app on the phone. It works once
   and expires in five minutes. Five wrong tries void it.

![Settings › Sudo showing a one-time link code and how long it is good for](screenshots/settings-sudo-link.png)

The bridge makes the phone's copy of the password from the window's, under a new key
that only the phone gets. Only a window that holds a key can make a code, so nothing
holding just the bridge token can link a phone. The phone's key crosses the network
once, when the code is redeemed. It is sent again with each approval and is never
the password itself.

With the switch off, a phone sees the card read-only, "Approve at the computer", and
can deny it.

#### Threat model

What this protects, and what it does not, plainly.

**Encryption on this machine does not protect anything from your agents, unless its
key is somewhere they cannot read.** Agents run as you. Everything TGXCode can read,
they can read too:
- the state directory;
- the bridge token;
- a key file, whatever its permissions;
- a keyring reachable over D-Bus (Linux has no per-application access control for
  it);
- Windows DPAPI, which any process of yours can call, from WSL included, through
  `powershell.exe`.

A password saved under any of those would be one an agent could read without you,
and that is worse than the old card, where it had to wait for you to type it. That
is why the key lives on the approving device and nowhere here. The file under
`~/.local/share/tgxcode/sudo/` is ciphertext under random keys, with no hash and no
key derived from the password, so it cannot be cracked offline either. An agent
that edits the file can delete entries, or plant one under a key it knows. But a
planted entry can only hold a password the agent already knows, so it gains
nothing.

**Your agents hold the bridge token.** If the token were enough to approve, saving a
password would let any agent approve its own `sudo -A`. That includes an honest one
that is only wrong, for example one testing this feature with the curl examples in
CLAUDE.md. So **approving takes the device key, not the token**: an approve without
one is `401`, and so is linking a phone. Wrong keys are counted and logged (by
device id and count, never the key). Five in ten minutes lock that device for the
rest of the window, and Settings shows it, so trying is loud as well as hopeless.

**Who can raise an ask.** The helper presents a per-session key from its
environment, `<sessionId>.<HMAC(bridge token, sessionId)>`. It is not the bridge
token and does not reveal it. It is never on a command line (environment only,
which other users cannot read), and it is checked before anything is shown. But an
agent can read its own environment, and any process running as you can read
another's, so the key alone proves little and the bridge does not rely on it.

**Why the command shown can be trusted.** The helper sends one thing, its own pid.
The bridge then reads `/proc` itself and believes only what it reads there:

1. that pid is yours and its environment holds the very key the request presented
   — so it is a process of that session, not one the caller pointed at;
2. its parent is a process named `sudo` (or `sudo-rs`, `sudo.ws`, `sudoedit`)
   running with **effective uid 0** — which a process of yours cannot be unless it
   is a setuid program; and
3. the command on the card is **that sudo's own argv**, NUL-separated, so word
   boundaries survive. The agent's description of what it is doing is not
   consulted at all.

So an agent that calls the route with a made-up command gets a 403: its parent is
its shell, not a root sudo. An agent that runs `sudo -A something-else` gets a card
showing `something-else`. A saved password is released only to the helper of the
ask you approved, after it passed those checks.

**`sudo -s`, `sudo -i`, `sudo bash -c …`** are shown as typed and flagged **runs a
shell**, with a line saying that approving it approves whatever that shell goes on
to run, which the card cannot see. The same flag goes on `sh`, `zsh`, `env … bash`
and `su`. Deny these unless you know why the agent needs a root shell.

**Where the password goes, and where it does not.** A typed password goes from the
card, in one request body, to the helper waiting on that ask, which prints it once on
stdout for the sudo that started it. A saved one goes from the vault to the same
place. Neither appears in an event on `/api/events`, the notification log, a log
line or settings. Neither is ever on disk except as the vault's ciphertext. A device
key is in exactly one response, the one that made it, and after that only in the
approving request's header. `test/sudo.test.js` and `test/sudo-vault.test.js` assert
all of that on every run, searching every event, response, log line and file for the
password in raw, base64 and hex, and for every key.

**What it does not protect against.** A process that runs as you and *wants* your
password can still get it, saved or not:
- it can trace the helper while the helper holds the password (it runs as you);
- it can edit `bridge/` or `web/` and wait for the next approval, or the next time
  you type the password;
- it can replace `sudo` on the agent's `PATH`;
- on WSL, it can read the Windows-side window's memory through `powershell.exe`;
- it can simply wait for the next time you use a terminal.

sudo has never defended against code already running as the same user, and this does
not change that. What it does is three things:
- it keeps an honest agent, one that is merely wrong about what it is about to run,
  from getting root without you seeing exactly what it asked for, and approving it
  deliberately;
- it keeps the password out of every place the app writes things down;
- it keeps a saved password from being something an agent can open or use on its
  own.

Two residual edges on step 2, for completeness:
- A setuid program reached through a symlink named `sudo` would pass the name check.
  But it would also have to run our helper as its child, which no setuid program
  but sudo does.
- A sudo replaced on disk by root is out of scope by definition.

**Remote.** `POST /api/sudo/ask` is refused to remote callers outright. So are typing
and saving a password, and starting a link, whatever the settings. Approving needs a
linked phone's key and the phone switch. See docs/remote.md.

**What was verified, on Ubuntu with sudo-rs 0.2.13** (sudo.ws 1.9.17 installed
beside it):
- `sudo -A` reaches the helper, and plain `sudo` with no terminal does not (sudo.ws
  does use it without `-A`);
- the helper's parent is a root sudo whose argv and the helper's cwd are readable
  from another process of yours, while sudo's own exe and cwd links are not;
- a real agent session ran `sudo -A whoami` with a ten minute timeout, the card
  showed it, a deny reached the agent, and it did not retry;
- a wrong password came back as attempt 2, and killing the command withdrew the card.

The saved password was tested with a stub sudo and the real helper:
- saving, approving with and without a key, the lockout, a stale password dropped
  from every device, linking and claiming a phone, and the leak sweep;
- in a browser: a click and a short press send nothing, and a one-second hold sends
  one approval, with the key only in its header and in no URL, storage or page
  markup.

**Not verified on this machine, because nobody typed the real password:**
- the approve path's last step: sudo accepting a correct password from the helper
  (the helper's stdout is exactly the password and a newline, which is what both
  sudos read);
- `sudo -S -k -p '' -v` accepting the real password at save time;
- the cache's per-parent scope, which comes from sudo-rs's and sudo's documentation.

To check the save path by hand, save your password in Settings › Sudo. It should say
sudo accepted it, and `sudo -n true` in a new terminal should still ask for one.

### Secrets

An agent that needs an API key, a token or a password can ask for it **by name**
instead of asking you to paste it into the chat. It calls `request_secret` with a
name like `STRIPE_TEST_KEY` and a sentence saying what it is for. A card appears in
the session, and on Needs you, the notification log and as a desktop notification.
You type the value into a masked field and press **Save**, or **Deny**. The agent is
told only that the secret is set.

```
┌ Secret — the agent asks for a value ───────────────────────┐
│  STRIPE_TEST_KEY                                           │
│  To run the payment tests against Stripe's test mode.      │
│  Saved for ~/shop. The agent uses it as $STRIPE_TEST_KEY … │
│  [ ••••••••••• ]                                           │
│  [ Save ⏎ ]  [ Deny ]                                      │
└────────────────────────────────────────────────────────────┘
```

From then on the agent writes `$STRIPE_TEST_KEY` in a Bash command. The command runs
with the value in its environment, and **the value is replaced with
`[secret:STRIPE_TEST_KEY]` in everything the command prints**. The same goes for its
URL-encoded, base64 and hex forms, so `curl -v` echoing an `Authorization:` header,
or a `Basic` credential built from it, comes back redacted too.

**Settings › Secrets** lists a project's secrets by name, with **Reveal** (shown to
you for 30 seconds), **Update**, **Delete**, and a row to add one yourself before an
agent asks.

**Answering from your phone is off until you turn it on**, with **Let the phone answer
them too** in Settings › Secrets. Off, the phone shows the ask and can deny it, and the
value can only be typed at this computer. Decide this knowing where the value goes: if
your phone reaches this computer through a Cloudflare Tunnel, as `tgxcode.com` does,
the value is encrypted on the network, but **Cloudflare decrypts it on the way through
and could read it**. With Tailscale, only this computer can. Very sensitive values are
better typed at the desk either way. On or off, a phone can never read a value, change
or delete one, or replace one that is already set: it can only fill in the name a
waiting agent asked for. Answering from the phone also needs a phone that is connected
when the agent asks, because an ask raised with nothing connected is denied at once.

**Where they are kept.** One file per project in
`~/.local/share/tgxcode/secrets/`, readable only by you (`0600` in a `0700`
directory). The project is the main repository, so every worktree of it shares one
set. It is kept outside the repository on purpose. A file inside it, however well
ignored, is one `git add -f`, one `git clean -fdx`, one zip of the checkout or one
Read call away from somewhere it should not be. Nothing is written to your checkout.

**How it works.** Every session TGXCode starts is given a `PreToolUse` hook on Bash
(`bridge/secret-hook.js`, through `claude --settings`). When a command mentions
`$NAME` for a secret the project has, the hook rewrites it to

```
'<node>' '<bridge>/secret-exec.js' STRIPE_TEST_KEY -- 'npm test'
```

That wrapper (`bridge/secret-exec.js`) fetches the value from the bridge over
loopback with the token. It runs the original command in `bash -c` with the value
exported, and redacts what comes back as it streams. If a name is not set, or the
bridge cannot be reached, it **refuses to run the command** rather than run it with
`$NAME` empty.

**What the agent and the transcript see.** The model's own tool call is kept as it
wrote it, `$STRIPE_TEST_KEY` and all. The rewrite is recorded beside it, carrying
names only. Neither ever contains the value, so nothing in
`~/.claude/projects` does unless the command printed it in a form the redaction does
not recognise.

**What changes for the agent.** A command that uses a secret runs in a child shell.
A `cd` inside it does not carry over to the next Bash call, and shell functions
Claude Code's snapshot defined are not there. A script is given a secret by
mentioning it in the command (`API_KEY="$API_KEY" ./deploy.sh`), or in a comment on
it.

**Permissions are unchanged.** The hook rewrites a command and never approves one. A
command that would have raised a card still does, showing the command as the agent
wrote it and which secrets it gets. One side effect, in the safe direction: an allow
rule like `Bash(npm test:*)` does not match the wrapped command, so a secret-using
`npm test` asks where a plain one would not.

From the phone you can see the names and deny an ask. Entering, changing or revealing
a value is the desk's alone.

#### Typing one into a page in the preview

When an agent drives the browser preview (§*Letting an agent drive it*), it can have a
secret typed into a field with `browser_fill_secret`, and is told only that it was typed.
A password for a sign-up form is the usual case.

**You are asked the first time on each site.** The card shows the site's address, the
secret's name, and whether the field is a password field or a visible one, where the value
will show on your screen. **Check the address: that site receives the value.** Your answers:

- **Allow in this session**: that session, that secret, that site.
- **Always allow here**: kept with the secret, and listed in Settings › Secrets.
- **Deny**: not asked again for ten minutes.

This is separate from letting the agent *open* the site, and local pages ask too. A phone
shows the card but cannot answer it.

**Sites**, on a secret's row in Settings › Secrets, edits the list. Some services give each
customer an address of its own, as Workday does; `https://*.myworkdayjobs.com` there covers
them all. The card only ever offers the exact site. Use a wildcard only where one company
owns every address under it, never on shared hosting such as `https://*.github.io`.

It types into password, text, email, phone, URL and search inputs and text areas, in the
page itself or a frame from the same site. It refuses a page that is not `https` (unless it
is on this computer), a value shorter than 8 characters or with a line break in it, and a
field too short to hold the value.

**What the agent gets back from the page has the value replaced** with `[secret:NAME]`
(in a password field, with `[password]`): snapshots, the console, the address, network requests, and what its scripts return. For a
screenshot, a field showing the value is covered with dots while the picture is taken. If
the page has written the value out as text, the screenshot is refused. This also holds for
other sessions in the same project, since the page may outlive the one that typed it.

Not covered: a script the agent writes to scramble the value or send it away; a page that
draws it as a picture, or shows it in a frame from another site; a session from *another*
project that is later pointed at the same page; and a screenshot you take yourself. A
password *you* type into a page is masked too, by other means and with other gaps
(§*Letting an agent drive it*).

#### What this protects against, and what it does not

**It stops a secret ending up in a transcript, a tool result or a command by
accident.** That is the common failure: a key pasted into chat, echoed while
debugging, or printed by a verbose tool. Each of those now lands as `[secret:NAME]`
or never happens.

**It does not stop an agent that sets out to get the value.** An agent runs as you.
It can read the bridge token (`~/.local/share/tgxcode/token`) and call the routes
with it. It can print the value in a form the redaction does not know (reversed, one
character per line, XORed, compressed), or send it off the machine in a request. The
agent's Read and Edit tools are denied the store directory, and Bash commands that
name it are refused. Both are there to catch a mistake, and neither survives an
agent trying. **Give a secret only to a session you would trust with it in plain
sight**, and prefer keys that are scoped and revocable: a test-mode key, a token
with one permission.

Values shorter than 8 characters are redacted only in their raw form; their encoded
forms would match too much ordinary output. In a base64 form, the four-character
groups that mix the value with what surrounds it are left as they are, so the first
and last byte or two of the value can still be recovered from them —
`printf %s "user:$KEY" | base64` comes back as `dXNlcjpl[secret:KEY]Ug==`. And a value that is a common word will
be redacted wherever that word appears.

**What was verified, on CLI 2.1.312.** A hook given through `--settings` fires on
a session started with `-p`. Its `updatedInput`, with no `permissionDecision`, is what
runs. It still goes through the permission flow, evaluated against the rewritten
command: a command outside the working directory was denied with no rule for it,
and denied when the only allow rule named the original command. The transcript kept
the model's original `tool_use` and recorded the hook's output beside it.
`test/secrets.test.js` covers the rest on every run: names, file modes, the shared
store, the hook's rewrite and its quoting, redaction across reads and encodings, the
wrapper refusing to run, and the routes' local/remote split.

### Plans and questions

Two of the things that come down that same channel are not permissions at all —
they are Claude talking to you — and each gets a card of its own.

![A plan waiting for approval: Approve, Approve with auto-accept, Approve with feedback, Keep planning](screenshots/plan.png)

**A plan** arrives when a session in plan mode is ready to start. The plan is
rendered as the document it is, and approving it decides two things at once:

```
┌ Plan — ready to start ────────────────── 14:53 left ┐
│  ## Add a --version flag                            │
│  • Read the version from package.json…              │
│  • Handle the flag before subcommand dispatch…      │
│                                                     │
│  [ Approve ]  [ Approve — auto-accept edits ]       │
│  [ Approve with feedback ]  [ Keep planning ]       │
└─────────────────────────────────────────────────────┘
```

The second thing is the mode. A session sitting on this card is *in* plan mode,
where the work it is asking to do would be refused — so approving switches the
mode as it starts and the selector under the composer follows. Approving without
that would agree to a plan and then block every edit in it.

Plain **Approve** (`Y`) continues in **auto**, the mode these sessions run in
when you are sitting in front of one: Claude judges each call and asks when one
warrants it. `A` blanket-accepts edits instead, which is the deliberate second
choice rather than the default.

Two of the four buttons are a sentence rather than a verdict, and they reach the
model by different routes because the protocol gives them different routes:

- **Keep planning** (`N`) is feedback, not a refusal. What you write goes back as
  the tool's error, which is where the model reads a refusal — so "too broad, do
  the parser first" produces a different plan rather than the same one again.
  Sent back empty it just says to keep going.
- **Approve with feedback** (`F`) is "yes, and…". The note is appended to the
  plan itself, and Claude Code echoes it back to the model under *Approved Plan
  (edited by user)* — so a condition you attach to a yes becomes part of what was
  agreed to, which is where it belongs. An allow carries no message of its own;
  that was measured, not assumed.

**A question** is Claude's multiple-choice ask, rendered as a form: radios for one
answer, checkboxes where several are allowed, an **Other** row on every question
for when none of them fit, and each option's preview shown as you hover or pick
it. Send stays disabled until every question has an answer — Claude asked them
all, and leaving some to guesswork is what this card exists to avoid. **Skip**
answers nothing and lets it carry on unaided.

Neither card expires — a plan is something you read, and being made to re-read it
because a countdown ran out while you were thinking is its own kind of rude. They
once waited fifteen minutes; now they wait.

Before this, both were denied outright — they arrive flagged as needing an
interactive prompt, which for any other tool means "a dialog this app cannot
draw". For these two it is exactly the dialog it can draw.

### When an MCP server asks you for something

An MCP server can stop in the middle of a tool call and ask the person for input:
a few values on a small form, or a page to visit, such as a sign-in. That is MCP
*elicitation*. Both runtimes pass it on. For a long time neither request reached you:
Claude's was answered *cancel* without being shown, and Codex's was refused. Now it is a card in the same
place as a question, above the composer:

- **A form**: the server's message and its fields. These are text, numbers, yes/no,
  a choice from a list, or several choices. **Submit** sends the values, **Decline**
  says no, and **Cancel** puts it away without choosing, so the server may ask again.
- **A page**: the server's message and the URL with its host spelled out. The page
  is opened only when you press **Open**, never on arrival.

**Everything on the card came from the server**, so it is drawn as plain text, never
as markdown or HTML, and its lengths are capped. **The bridge checks the answer
too**, not only the card. Types, required fields, choices and bounds are checked, and
anything the form did not ask for is dropped. A wrong value is refused and the card
stays up. A form the card cannot draw faithfully, such as a nested object, is declined
with a notice saying so, rather than drawn as half a form.

It is an ask like the others, so it waits as long as you do, survives a bridge
restart, shows on the boards as *needs you*, and is held and pushed to the phone when
no window is open. When the bridge has to answer for you, because the turn was stopped
or nobody was there, it answers *cancel*, not *decline*: nobody said no. **A worker's
elicitation is never handed to its orchestrator.** It is usually asking for something
only you know. The orchestrator is told the worker is waiting, and the card is pushed
to you even though the worker's other asks are not.

### Notifications

*Settings* → **Notifications** decides what reaches you about a session you are
not watching — a desktop notification, a short chime, or both. Clicking one
opens that session.

These two switches are the one part of the settings page that is **per-browser**,
kept in its own storage rather than in `~/.tgxcode/settings.json`: whether a
notification can fire at all is something each browser decides, so a permission
granted in one says nothing about another, and a shared preference would show
ticked on one surface while being silently overruled on the next.

There was a bell in the top bar, which was a switch and a status light at once.
The switch moved here with every other switch. What went with the bell is the
at-a-glance reading of whether anything would fire — so if the app has gone
quiet, this is now the place that says why.

Two different things get announced, and they are not held to the same standard.

**Something waiting on you always speaks up** — a plan, a question, or a
permission. The turn is stopped until it is answered, so there is nothing to be
gained by holding back and no duration to wait for.

**A turn finishing** is rationed, because a notification that fires too often
gets switched off and takes the one that mattered with it. It only speaks up if
it **failed** — the one ending you cannot discover by waiting — or if it ran for
**over 30 seconds**. Never for the session already open in a focused window, in
either case: you can see it.

At most one chime per session per ten seconds, so a draining queue is one sound
rather than five. A send that never became a turn always says so.

**Those are the defaults, and *Settings* → What notifies changes them.** Unlike the
two switches above, these are in `~/.tgxcode/settings.json` (`notifications`,
user file only), because the bridge decides with them: what History counts as
notable and what is pushed to the phone follow the same categories as the
toast. A turn finishing can be *over 30 seconds, when not watching* (the rule
above), *every turn*, or *never*. Failures, permissions (a tool, a plan, sudo, a
secret) and questions each switch on their own. An orchestrator worker's
finished turn can go to **its orchestrator's inbox only**: the inbox gets every
worker turn anyway, so the toast was a duplicate. The worker's asks still reach
you. A project can be muted from the ⋮ on its rail card; nothing from its
sessions reaches you, asks included, though they still show in the rail, in
History and in Next needing you.

**Unread turns, and Next needing you.** A turn that finished since you last
looked at its conversation puts a dot on its rail row, and opening the
conversation clears it. The bridge keeps this, so a second window and the
phone agree. **Mark unread** in a row's ⋮ menu, or in the palette, puts the dot
back. **`Alt+N`** (the palette's *Next needing you*) goes to the session that
has waited longest: one with an ask first, then an unread one. Pressing it again
moves on to the next.

A permission or a plan carries **Allow** and **Deny** buttons on the toast
itself, answerable without switching to the app. Chromium allows exactly two
(`Notification.maxActions`), which is why **Allow all session** is not among
them — it is the rarest of the three and the one most worth reading the card
before choosing. A question gets no buttons at all: its answer is a choice among
options that will not fit on a toast. Clicking the body always opens the card,
where every answer lives.

Those buttons are the only reason `web/sw.js` exists. Actions are not available
on a plain notification — only on the persistent kind, shown through a service
worker registration. It holds no cache and installs no `fetch` handler, so it
never serves a request and cannot serve a stale one; editing `web/` and
refreshing behaves exactly as it did before. What it buys is that a button press
is handled in the worker rather than the page, so answering does not depend on
the window being open, focused, or still on that session.

The three sounds mean three different things, since the point of a sound is to
be understood without looking: two notes up for a turn that finished, one flat
low note for one that failed, and two notes on the same pitch — a knock — for
something waiting on you.

The thirty seconds is wall clock, timed from the moment the bridge marked the
runner busy rather than read off the turn's result. The two normally agree to
within milliseconds, but the result's duration falls back to the CLI's *API*
time when the wall-clock field is missing, and a threshold should not rest on a
number that can quietly change meaning.

Two limits worth knowing. **The page is what listens**, not the Electron shell, so
a window that is closed hears nothing — the tray and a shell-side subscriber are
in `plans/02-notifications-and-shell.md`. And a desktop's own do-not-disturb
drops notifications without a word — Windows **Focus Assist**, or GNOME and KDE's
equivalents; **Try it**, in that group, is there so you can tell that apart from
the app being wrong.

One more on Linux: clicking a notification asks the shell to raise its window,
and whether it *can* is the compositor's decision rather than this app's. Most
X11 window managers allow it; Wayland compositors generally do not, and turn the
request into an attention hint on the dock instead. See `raise()` in
`app/main.js` — there is no API that overrides this, and the point of the policy
is that there is not.

In a browser, the first tick of *Show a desktop notification* is what asks
permission — the click is the gesture browsers require, and a prompt nobody
invited is the one people press Block on. The packaged app grants it already.

#### Requested notifications

Ask an agent to tell you about something — "let me know when the training run
finishes" — and it sends a **requested notification** with the `notify_user` tool.
These are the loud ones, and nothing above applies to them:

- **They ignore the categories, a muted project and worker routing.** You asked
  for this one, in that session, so none of the settings for ambient noise get a
  say. They are filed in History like any other row.
- **They have their own switch, per browser**: *Notifications you asked an agent
  for*, under *Settings* → Notifications, set to *Show, with the attention sound*
  (the default), *Show, silently* or *Off*. It is independent of *Show a desktop
  notification* and *Play a sound*, so "desktop notifications off, except the ones
  I asked for" is those two unticked and this one left alone. The toast stays up
  until you dismiss it and shows even for the session in front of you. The
  attention sound is three rising notes, twice, and louder than the others.
- **On the phone** they go out at ntfy's highest priority with a 🔔, gated only by
  *Settings* → Push › *An agent sends a notification you asked for*. The Android
  app's encrypted endpoint always gets the title and message; an ntfy topic gets
  them at the content level you chose there (see *Push to a phone*).
- **An agent cannot spam you with them.** The same title and message twice in 15
  minutes is refused, and there are at most three per session, twelve in all, in
  any ten minutes. The tool's own text tells the agent to use it only when you
  asked.

For a job that runs in the turn itself, the agent can arm one for **when the turn
ends**, which fires however the turn ends, error included; it survives a bridge
restart. For a job in the background, the agent checks back with `wake_me_up` and
sends it once the job is done. The tool tells the agent where it went (how many
phone endpoints, how many open windows), and if it reached nothing the agent is
told to say so.

### Push to a phone

*Settings* → **Push** sends one HTTP POST to your phone when something wants you,
so you hear about it without TGXCode open there. Two kinds of endpoint:

- **An ntfy topic**: `https://ntfy.sh/<a long random name>`, or a topic on your own
  ntfy server with its access token. Subscribe to the same topic in the ntfy app
  (Android or iPhone) and that is the whole setup.
- **UnifiedPush**: the Android app registers its own endpoint when it pairs, and it
  shows up in the list labelled with the phone's name.

**Test** sends one at once and says whether it got through. Each endpoint shows when
it last delivered, or what is failing and when it will next try. A failing endpoint
backs off quietly (30 seconds, doubling, up to half an hour). Anything that would
have been pushed meanwhile is dropped, because an "approval waiting" an hour late is
worse than none.

**What gets pushed** is what the Notifications rules already count as worth
interrupting you for: an ask, a failed or stuck turn, a turn that ran past 30
seconds, a decision an orchestrator's brief puts to you, and a pull request PR
autopilot wakes a session for (checks failed, a review, a conflict) or gives up on —
plus a requested notification, whatever the other switches say. Each can be
switched off. A worker's asks are not pushed: its orchestrator answers them. Test sessions
are not pushed either.

**What a push says** defaults to **Minimal**: "Approval waiting" and which session,
by id. Nothing else leaves the machine. **With titles** adds the session's title
and project, and **With a summary** adds one line, such as the tool and the first
line of its command. Transcript text is never sent. Keep in mind that anyone who
knows an ntfy.sh topic's name can read it. A UnifiedPush push to the Android app is
encrypted to the phone's own keys, which is why a requested notification always
carries its text there and only at *With a summary* on ntfy: who wrote the text
does not change who can read the topic.

**There are no Allow or Deny buttons in a push.** A button would have to carry a
credential through the push service, which keeps it and hands it to every
subscriber. Tapping a push opens the app, and you answer there.

**Asks wait for you.** Without push, an ask raised with no window or phone attached
is denied at once, since there is nobody to ask. With an endpoint registered, it is
**held** instead, 10 minutes by default (*Hold it for*), and the push goes out. If
nobody answers by then it is denied with the same message as before. A window or
phone that connects during the hold takes the deadline off, and the card then waits
as long as you do. A bridge restart keeps the deadline it was given. *Hold an ask*
can also be **Always** (even with no endpoint) or **Never** (the old behaviour).

### While you were away

Come back to a window after twenty minutes or more — it was hidden, or nobody
touched it — and a card appears in the top-right corner saying what happened in
the meantime: sessions **waiting on you** first, each one click from its
conversation, then turns that failed or stalled, turns that finished (with each
session's standing line), pull requests opened, merged or closed, schedules that
ran, worker reports to an orchestrator, and follow-ups filed. Rows past five in a
group fold behind *+N more*.

It does not block anything. Clicking a row opens it and leaves the card up, so you
can work down it; ✕ or Esc dismisses it. Going away again before you dismiss it
widens the same card rather than stacking a second one. An ask answered while the
card is up — here, in another window, or from a phone — leaves the card at once.

"Away" is one rule: the time since the last pointer, key or wheel event, or since
the window was hidden. The moment is kept in the browser, so a window opened in
the morning shows the night before. **Settings → While you were away** has the
threshold and an off switch. A merged PR's time is GitHub's when the bridge has
it; otherwise it is when the bridge noticed, and the card marks that with ≈.

### How dev servers are found

A long session mentions dozens of ports, most of them history. The bridge scans
Bash traffic and ranks candidates by whether the port is **answering right now**,
whether the agent's last action was to start or kill it, and whether the name
DevBrowser has for it matches the session's worktree. That last signal is the
strongest — it is why naming ports pays off:

```bash
devbrowser title 5006 "add-company-flow"
```

Live ports are always offered; a couple of recently-dead ones are shown greyed
out so a server that has gone away is visible rather than silently missing.

A port a session's own processes hold is found even if the conversation never
names it. If an orchestrator starts a server inside one of its workers'
worktrees, it counts as the worker's. On the live board an orchestrator's card
also shows its workers' servers, and idle sessions keep theirs current.

### Stopping one

The chip's end button ends the server. Two clicks, because the chips are
identical in size and sit shoulder to shoulder — the first arms it and the chip
says `Stop?` where it said `Open`, the second signals. Moving off the chip, or
waiting four seconds, calls it off.

What gets signalled comes from the socket, not the transcript: `ss` says which
pids hold the port, they get a `SIGTERM`, and only if the port is still answering
2.5s later a `SIGKILL`. Signals go to those pids alone and never to their process
group, because a server started in the foreground of a Bash call shares a group
with the shell `claude` is waiting on.

Two things are never stopped this way, however they got hold of a port: another
**TGXCode bridge** — killing one takes its turns with it, since `claude`
reads the closed stdin as end-of-input — and a **`claude`** process, which *is* a
turn. Both are named and left alone. A port with no Linux process behind it says
so too: with WSL mirrored networking a Windows-side server answers on 127.0.0.1
but has no pid on this side, and the chip reports that rather than guessing.

### The browser preview

A dev server's page, inside this window, with DevBrowser's toolbar: Home, Back,
Forward, Reload, a screenshot to the clipboard, the element picker, the address
bar, and the Fit / Phone / Tablet / Desktop viewports with a portrait–landscape
toggle. At the right end: *Output* (a task's terminal tab), *Open in DevBrowser*,
and *Maximize*, which leaves only the top bar and the preview's own toolbar.
`Esc` leaves Maximize, then leaves the preview.

It opens from three places, as long as the port answers HTTP — a port that
accepts connections but is not a web server (a database, a debugger) is
nothing a browser can show, and the chip says so:

- a **dev-server chip** in the conversation's servers pill (*● 2 servers ▾*, at
  the end of the breadcrumb under the title);
- a **port chip on a Live card** — over the board, or over that card's session
  with the board still docked beside it (*Open over the Live board*);
- a **project task** — its **Preview** button, beside *Stop* in the task's
  terminal tab, or the task's own button in the conversation header once it is
  running (its tooltip ends in what a click will do). Preview is blue when the
  page is ready. While the server is still coming up it waits, and a click
  there opens the page by itself once it answers. Clicking a task that is
  not running starts it and shows its log as
  before, then opens the page once the server answers — in this window only:
  a server finishing its compile never launches DevBrowser by itself.
  The app keeps asking until the server answers, however long its first page
  takes. A task that shows its log when you expected the page has not answered
  yet, and the page opens by itself once it does. For a server whose first page
  is slow, set *Web app* to *Straight away* on the command (`"web": true` in
  `commands.json`). The preview then opens as soon as the port is taken, and the
  page loads in front of you.

Home keeps the page loaded. Come back inside *Minutes to keep a page you left*
(Settings → Browser preview, default 10) and it is as you left it — scroll, form
state, the dev server's live reload still connected; after that it loads fresh.
A task that stops takes its kept page with it. A page an agent is connected to,
or whose site is waiting on your Allow or Deny, is kept however long that takes;
its clock starts again, from the beginning, once the agent lets go.

**The address bar** shows the page's real address and follows it — its own
links, a single-page app's route changes, an agent driving it. The scheme is
left off where it is the expected one: `pcpartpicker.com/list` is
`https://pcpartpicker.com/list`, and a local dev server reads
`localhost:5173/admin`. Plain `http://` on any other site is shown, because that
one is worth noticing. Click into the bar and you get the whole URL to edit.
What you can type:

- `:5173` or `5173/admin` — a local port's page, the same one its chip opens;
- `/admin`, or `admin/users` — a path on the page you are on;
- `localhost:3000/x` — a local address, over http;
- `example.com/docs` — a site, over https unless you type `http://`.

A site you type is your own navigation, the same as clicking a link to it in
chat: it opens in a page of its own (the page you were on stays), with no asking.
Typing the site you are already on navigates that page. In a window that cannot
show other sites (see below) it goes to your browser.

**Getting back to a page.** The **Pages** button, left of the address bar, lists
every page the preview holds — local ports and sites — with its title, address,
which session opened it, and an *Agent* tag on the one an agent is controlling
(*Asking* while its site waits on you). Click one to put it on screen. The same
list is the **Preview · n pages** chip at the front of the dev-server chips in
any conversation's servers pill, and *Show preview pages* in the palette (`Ctrl+K`), which also
lists each page as *Show preview: …*.

Where a click goes is Settings → DevBrowser. *Show DevBrowser in this app* off
takes the pill, the button and the command editor's DevBrowser field away and
sends everything to the preview. On, *Open previews in* picks DevBrowser or this
window, and with DevBrowser picked, *When DevBrowser is not running* picks
between starting it, previewing here instead, and doing nothing.

**The full toolbar needs the rebuilt desktop app.** The page is held in an
Electron `<webview>`, which only a shell built with this change has. In an older
shell, or in a plain browser tab on `npm run dev:headless`, it is an `<iframe>`
instead — and a page of another origin in an iframe cannot be sent back or
forward, captured or inspected, so those four buttons are greyed out with a
tooltip saying why. Everything else works the same. F12 inside a `<webview>`
opens DevTools for the page being previewed, not for the app.

#### Links from chat

*Open links from chat in the preview* (Settings → Browser preview, off by
default) sends a link clicked in a message, a plan or a review to the preview
instead of your browser. A link to a local port — `http://localhost:5173/admin`
— opens that port's page, the same one its chip opens. Ctrl-, Shift- or
middle-click still goes to the browser.

*Which links* makes the list under it a blocklist (*All but the list*, the
default) or an allowlist (*Only the list*; empty, it previews nothing). One entry
per line:

- `example.com` — that site and its subdomains;
- `*.example.com` — subdomains only;
- anything with a `/` — a URL prefix, e.g. `github.com/TheYearIsTwentyGX/`, with
  or without `https://`;
- `localhost:5173` — a port, where it matters;
- a line starting with `#` is a note.

A link the list keeps out goes to the browser; nothing is refused outright.

**A site that is not a local port needs the rebuilt desktop app.** The shell
refuses to load anything but loopback in the preview unless the page has told it
the site was asked for, and only a shell built with this change can be told. In
an older shell or a plain browser tab those links go to the browser as before.
Once a site is open you can browse around it; a link from it to another site
still leaves for the browser, and so does a sign-in that hops through one.

#### Sign-in pop-ups

A page that opens a window of its own, such as *Continue with Google* or another
*Sign in with…*, gets a real pop-up beside the preview. It shares the preview's
cookies, so you stay signed in when it closes. The page still talks to it, which
is what most sign-ins need. The rule is the one a browser shows you. A window the
page asks for, with a size, a name or a blank page to fill in, opens here. A
link that opens a new tab (`target=_blank`) still goes to your browser. The
pop-up can't open windows of its own, can't hand anything to another app, and
closes with the preview page that opened it. Pop-ups don't open while an agent is
driving the page (see below). To sign in, do it yourself first; the agent keeps
the cookies.

The preview, and only the preview, reports itself as plain Chrome: its user agent
leaves out `Electron`. The app's own window still says what it is. **Both need the
rebuilt desktop app.** An older shell drops every pop-up and `target=_blank` link
from the preview without a word.

**Google sign-in does not work in the preview.** Google still recognises an
embedded browser and answers "This browser or app may not be secure". We chose not
to disguise the preview any further. When a page, or a pop-up it opened, lands on
that refusal, the shell closes the pop-up. The preview then shows a one-line hint:
use the site's own email sign-in, which doesn't go through Google, and works here.
If the site emails you a sign-in link, don't click it: the mail app opens it in your
system browser, which signs in that browser instead. **Paste the link into the
preview's address bar.** *Don't show again* turns the hint off for this window. The
hint shows for a page's own redirect to Google with any shell; for a pop-up it needs
the rebuilt desktop app.

Copying a signed-in browser's cookies into the preview was considered and dropped.
docs/plans/26-preview-sign-in.md says why.

#### Letting an agent drive it

*Let agents drive the preview* (Settings → Browser preview, off by default) lets
an agent click, type and take screenshots in the page you see here, while you
watch. It is for when you ask for it — "show me the checkout flow in the
preview", "click through the form so I can see it" — and agents are told so: for
their own testing they keep using a browser of their own.

To try it:

1. **Rebuild the desktop app** (`install.ps1`) — the shell holds the page, and an
   older shell has nothing for an agent to connect to. Settings says so if yours is
   too old.
2. Tick *Let agents drive the preview*.
3. **Start or restart the session** you want to use it from. A session gets the
   tools when it starts, so one that was already running has not got them.

Then ask. The agent opens the page with `open_in_preview` and drives it with the
`preview` tools (Playwright's — `browser_snapshot`, `browser_click`,
`browser_type`, …). While it is connected, a blue bar under the toolbar says
*Agent is controlling this page* with the site it is on, and **Stop** disconnects
it; the page stays as it is.

For a password, it uses `browser_fill_secret`, which types one of the project's secrets
without showing it to the agent and asks you once per site (§*Secrets*).

**A password you type yourself is masked too.** In the agent's snapshots every filled
password field reads `[password]`, whatever it holds and whoever filled it, and an empty
one reads empty. It stays that way when the page's *show password* button turns it into a
text field, and such a field is covered with dots in the agent's screenshots. The value is
also replaced in console messages, network requests, addresses and what the agent's scripts
return. The page is not affected, and the agent can still fill in a password field; it
sees what it typed in its own call and `[password]` when it reads the page.

Not covered:

- **Outside the field, a value shorter than 8 characters or made only of letters.** It is
  masked in snapshots, but a script, the console or a request can show it. Replacing every
  "admin" on a page would break more than it hides.
- **A password the page was already showing as text when the agent first connected**,
  unless the field is marked as one (`autocomplete="current-password"` or `new-password`).
- **A page that shows a password in a second, separate text field**: a short one or a plain
  word is not recognised there in a snapshot.
- **A screenshot of a page that writes the password out as ordinary text**, or shows it in
  a frame from another site.
- **A value the page's own script puts in the field**, outside the field. The page had it
  already.
- **An agent that sets out to get it**, with a script that returns it changed.

**Your keyboard stays where you put it.** An agent clicking, typing or navigating
does not move the focus, so you can go on writing in the composer beside it, and
the page still behaves as if it had the focus. Click into the page yourself and
your keys go there, as ever. A few keys cannot be sent to the page this way
(`ContextMenu`, `Pause` and the numpad's `5` without NumLock), and the agent is
told so. This part is the shell's: an app built before it still takes the keyboard
on every click and keystroke until you update the desktop app.

**Several pages at once.** Each address an agent opens on a site gets a tab of its own, so
it can have several forms on the go, and move between them without changing the one you
are looking at. A link you click never takes over a tab an agent opened; hover over a tab
to see which session opened it. A local port keeps one tab. An agent sees the tabs you
opened too. It cannot close any, so close the ones you are done with: at twelve it has to
stop and ask.

**Reloading the window (`Ctrl+R`) closes every page in the preview.** They open again at
the same addresses, but anything typed in them is lost, and the agent is told so. While an
agent is on any of them the app asks before it reloads. That question is the shell's: an
app built before it reloads at once.

Leaving the preview does not lose the page. While an agent is on a page you are
not looking at, the conversation that opened it — or every conversation, when
nobody is known to have — leads its dev-server chips with a blue *Agent is
using the preview: pcpartpicker.com* chip, and **Show** brings the page back.
The servers pill itself turns blue and reads *Agent in preview* meanwhile, so
it shows without being opened.
The Pages list has it too, tagged *Agent*.

**Sites other than local pages ask you first.** `localhost` and `127.0.0.1` need
no asking. For anything else a yellow bar appears in the preview — *Agent wants
to open pcpartpicker.com* — with **Allow once** (until the app quits), **Always
allow**, and **Deny**. If the window is in the background you get a notification
too, and one reminder ten minutes later if it is still waiting; clicking it brings
the window forward with the preview on screen — on that site's page if one is
open, else the page the agent is on. The bar waits for
you however long that takes: the agent is told you have not answered yet, and if
you allow it later the page opens by itself. Two requests for the same site are
one bar. A Deny is not asked again for ten minutes.

The same check covers where the page goes on its own while an agent drives it: a
link it clicks, a form, a popup or a redirect to a site you have not approved is
stopped and asks, rather than loading — or escaping to your browser. A popup to a
site you have approved loads in the page itself, never in a window of its own: a
window would be out of the agent's sight and outside these checks. With no
agent connected, the preview behaves exactly as before.

*Sites agents may open*, under the checkbox, lists every *Always allow*, each with
**Remove**.

What an agent cannot do: open a page without asking for it (`open_in_preview`, or a new
tab, which asks you the same way), close one, reach anything in the window but the preview's pages, or
connect without the token the window minted — the endpoint is on `127.0.0.1` on
the machine the window runs on, refuses web pages, and changes every time the
setting is switched on or the app starts. One agent at a time: a second one
connecting takes over from the first.

### What the dashboard counts

A finished conversation is not finished work. The rail is full of sessions that
have been quiet for days and are still holding a worktree with eleven modified
files in it, or a pull request nobody merged. That is what this screen is for,
and it reads none of it from the transcripts:

- **Uncommitted changes** come from `git status --porcelain=v2` in the
  directories sessions were working in. A **directory** is the row, not a
  session, because a worktree is what holds uncommitted work — several sessions
  share one, and a session that has left a worktree still left its changes in it.
- **Open pull requests** come from one `gh pr list --state open` per repository.
  Being absent from that list *is* the answer to "has it been merged": a PR the
  transcripts mention that is not open any more needs nothing from you. This board
  stops there. A conversation header wants the opposite — it keeps a merged PR on
  screen as the record that the work landed — so it asks after that one PR by
  number, once, and remembers the answer for good: merged and closed are the two
  states nothing can move a PR out of. Both go through `bridge/pulls.js`, and both
  read the same snapshot, so the extra question costs one call per settled PR ever
  — it is written to disk, so a restart does not buy it again.

Nothing on this board, or in the rail, or in a conversation header, calls `gh` on
the path of a request. A refresher in the bridge does that on a timer and pushes a
`prs-changed` event when the answer moves; `bridge/pr-store.js` decides which
repositories are worth asking about and holds the last answer. It replaced three
sixty-second client polls that between them re-listed every repository every minute
forever, awake or idle. The trade is written down in that file's header: a PR can be
twenty minutes stale on a repository nobody is working in, and anything a
conversation on this machine can see is picked up within a minute.

A workspace shows the PRs raised from the branch it has checked out, and only
those — a session that raises a PR from a worktree and then leaves reports the
*project* as its directory, and hanging the PR there would file it under a
branch it has nothing to do with. PRs still open with nothing on disk answering
for them get a row of their own, marked *no working directory left*.

Two things stop this reporting nonsense. A worktree that was removed leaves its
directory behind whenever anything untracked was in it, and because those
directories live *inside* the project, git answers about the parent repository
instead — so each directory must be its own checkout root (`rev-parse
--show-toplevel`) or it is skipped. And everything here shells out, so all of it
is cached: working trees for 15 seconds, GitHub for a minute.

### PR autopilot wakes the session that raised the PR

A pull request whose checks fail, which gets a review, or which starts conflicting
changes colour on the rail, and until now told nobody who could fix it. **Auto-fix**
closes that gap. It is a chip beside each pull request, in the conversation header
and under the PR's row on the dashboard. Its panel turns it on for that PR, with a
number of **Attempts** (3 by default). From then on, when the PR's state moves, the
session that raised it is woken with what it needs:

- **Checks failed**: once every check has finished, once per pushed commit, with the
  failing checks' names and the tail of the failed runs' logs.
- **Conflicting** with its base: once per head and base pair, never for a draft, with
  an instruction to rebase.
- **Review feedback**: each new review or comment once, inline ones with their
  `path:line`.

The wake is a wake-up like an agent's own (*Wake-ups bring a session back by itself*).
It is queued behind a running turn, sent in the session's own mode, and dropped if,
by the time it fires, the PR has merged, closed, or been switched off.

**It is off by default, for each pull request**, and it acts only while the session
that turned it on still owns the PR on this machine. It stops after its attempts, or
on merge or close, or when that session is gone, and says so loudly, on the chip and as
a notification. Turning it on again starts the count afresh.

**Whose comments count** is the delicate part. `gh` is your login, and so is every
agent's on this machine. Your own review is the most important there is, but agents
post as you too, and counting all of it would wake a session about its own words
forever. So:

- **Somebody else's** reviews, inline comments and plain comments count. A bot's plain
  comment, such as a deploy preview or a coverage table, does not. A bot's review or
  inline comment, from a code-review bot, does.
- **Yours** count only as a formal review (*Request changes*, or a comment review with
  a body) and the inline comments attached to one. A plain conversation comment from
  your login never counts, because that is where agents post their status.
- **Anything carrying a marker this app writes** never counts, the nightly PR review's
  own comments included. That is what stops it waking itself in a loop.

When it is first turned on, the comments already there are taken as read, except the
latest review that requested changes. That review is usually why you turned it on.

**What GitHub said goes in as data.** Anyone who can comment on the PR wrote part of the
wake. So it is quoted between marked lines, with anything that looks like a marker or an
`@` mention defused and its length capped, and the instruction above says nothing inside
comes from you.

**Merge when ready**, in the same panel, is `gh pr merge --auto`: GitHub merges the PR
once its required checks and reviews pass. Pick the method or leave it on *Repository
default*. It is the one part of this that writes to GitHub, so a phone cannot press it,
and it is refused for any PR a test session owns, on every bridge. The toggle is open to
a phone, which could tell the session the same thing by message anyway. docs/api.md
§*PR autopilot* has the routes, and docs/remote.md the reasoning.

### Spend outlives its transcripts

Claude Code deletes transcripts older than `cleanupPeriodDays`, 30 days by default, and
Analytics reads spend out of them. So a 90-day range used to lose its oldest two months
without a word. The bridge now keeps each transcript's per-day, per-model totals for
every finished day in `~/.local/share/tgxcode/spend-history.json`. That is state, not
cache, because nothing can rebuild it.

A saved record is read only when its transcript is gone. A transcript still on disk
always speaks for itself, and a moved transcript is not counted twice. A range that
includes saved days says so under the chart: *Includes $… from transcripts since
deleted*, with the dates and the number of sessions. Those sessions are in the totals
but not in the list below, since nothing of them is left to open. Only numbers and paths
are kept, never titles or text, because what the transcript said went with it, as its
owner asked.

### What this session changed

The drawer behind the header's **Changes** button answers "what did this agent
actually change", which otherwise meant scrolling a transcript looking for `Edit`
blocks. It holds two lists, and **they are meant to disagree**:

- **Changed by this session** is derived from the transcript, so it is about the
  conversation. It keeps files that were edited and have since been committed, and
  files edited in a directory that has since been removed, and it is right about a
  session that ran in a terminal months ago. The line counts are the ones the diffs
  in the conversation show — the patch Claude Code recorded with the call — not a
  re-diff of a file that has moved on.
- **Working tree** is `git status` in the session's directory, so it is about the
  directory. It holds whatever anybody else changed, and it drops what this
  session changed and then reverted.

**Clicking a row in either list opens its diff** in the app's own viewer
(`GET /api/sessions/:id/diff`, drawn with diff2html). **Right-click** a row for the
other two things: **Open** launches the file in the host's default program, and
**Jump To** scrolls the conversation to the first edit that touched it — which is
what a click used to do, and what makes a long transcript navigable by file rather
than by time. A working-tree row offers Jump To only when this session edited that
file.

A session that delegates its work to `Task` subagents has no `Edit` calls of its
own — those are in the agents' own transcripts — so those are folded in and marked
*agent*; Jump To on one opens that agent's pane, since there is no call in this
conversation to jump to. What no list can hold is a `Bash` running `sed -i`:
nothing in the transcript says which file it touched, which is one more reason the
tree is shown beside the transcript's answer rather than instead of it.

It refetches when a turn ends rather than on a timer — between turns nothing
changes — and `git status` is cached for 15 seconds, shared with the board below.

#### Only what changed since your last message

Above the first list, **Whole session** and **Since your last message** switch what
it covers. The second answers the question you have when a turn ends: what did it do
just now? It covers the edits made after the last message that started a turn. The
working tree has no turns, so its list is the same either way.

Edits are placed by where they sit in the transcript, not by their timestamps, so an
edit stamped in the same instant as your message still lands on the right side of it.
A subagent's edits have no place in the conversation's order and go by time. Opening
a file under this scope shows only that turn's patches as the agent recorded them,
Codex's included, rather than everything the file has been through.

**Each file can be ticked as viewed**, and the drawer counts *3 of 9 viewed*. The tick
belongs to the change, not the file name, so the next edit to that file unticks it.

#### Commenting on the diff

Reading a diff used to end at reading it. Saying "this line is wrong" meant typing the
path and the line number into the composer yourself. Now, in the diff viewer, **click a
line number** to comment on that line, **shift-click** another to extend the range, or
**drag** across several. A box opens over the diff.

Comments collect per session as chips in the Changes drawer, and survive closing the
viewer, closing the drawer and reloading. They are kept in this browser only. **Send N
comments** sends them as one ordinary message: a line of instruction, then for each
comment the `path:line` it is about, the lines it was written against, quoted, and what
you said. It goes the way a typed message goes, queued behind a running turn, to Codex
as to Claude, and the comments are cleared only once the bridge has taken it.

Three choices make the message say what you meant:

- **A line is cited by its number in the file as it is now**, which is the file the
  agent will open. Only a range of removed lines alone is cited by its old numbers,
  and the message says so.
- **The quote is taken when you write the comment.** The agent is often still working
  while you review, and a comment that re-read its lines at send time would cite
  whatever had moved into them. A comment whose lines no longer match stays in the
  list but is no longer drawn against the diff.
- **The quote comes from the diff, not from the page.** The viewer highlights, escapes
  and marks words in what it draws, so its text is no longer the diff. The agent is
  quoted the diff itself.

### Putting the files back as they were before a turn

Edit and branch take a *conversation* back to an earlier turn. **Restore files to
before this turn…** takes the *files* back. It is on a turn's menu, on the button on
its row, and on the menu of its tick in the turn rail. It offers only turns that have a
checkpoint, and a turn whose checkpoint was skipped says why.

**Before every turn this bridge starts, and after it ends, the working tree is saved.**
Each snapshot is a commit on a hidden ref, `refs/tgxcode/checkpoints/<session>/…`,
covering the whole repository the session is in. It covers whatever changed the files,
not only what the agent's edit tools touched: a `sed -i`, a code generator, an `npm
install` rewriting the lockfile, another program, and every Codex session.

Claude Code has `/rewind` snapshots of its own, but they are no help here. Under `claude
-p`, which is how every session here runs, they are off unless a variable turns them on.
They back up only what Edit and Write touched, they are deleted with old transcripts,
and their format is undocumented and still changing.

**A restore always shows you what it will do first**: the files it would change and the
diff. If the files move after that preview, the restore is refused and the dialog asks
again, so it never writes over something it did not show you. Before writing, it saves
one more checkpoint of the tree as it is, and the toast that follows offers **Undo**.

**What it never touches**: your index, HEAD, any branch, the stash, and anything git
ignores. Snapshots are built in a temporary index of their own, and a restore writes
files out without `reset`, `checkout` of a branch, `stash` or `clean`. Afterwards `git
status` shows the restored content as unstaged changes, which is what it is.

A few limits are worth knowing:

- **Only turns this bridge started** have checkpoints. A turn run in a terminal does
  not, and neither does a message handed into a running turn, since it is not a turn of
  its own.
- **A very large repository is skipped, not half-saved.** Over 100,000 files, more than
  100 MB of untracked files, or one untracked file over 25 MB, and there is no
  checkpoint. A snapshot that left the big file out would *delete* it on restore. The
  snapshot before a turn may hold the turn back about 2.5 seconds at most. Past that the
  turn goes ahead, and that checkpoint is marked skipped.
- **The refs are hidden, not invisible.** `git push` and a clone never carry them, but
  `git push --mirror` would. `git log --all` shows them as side commits; add
  `--exclude='refs/tgxcode/*'` before `--all` to hide them. About fifty turns are kept
  per session, plus ten undo points. A deleted session's go with it, and a removed
  worktree's with the worktree.

*Settings → File checkpoints* turns it off. Checkpoints already taken stay until they
are pruned. The routes are under docs/api.md §*File checkpoints*.

### The session's own task list

Its sibling panel, on the other side of the transcript: the checklist the agent
keeps for *itself*, with what it has finished. Where the drawer above is a record
of what happened, this is the part that has not happened yet, which is why it sits
on the left and is **on by default**. Clicking an item jumps to the call that last
touched it, and an item's description — where it has one — is in its tooltip.

Two formats feed it, and they are not equally rich. Newer builds keep a directory
at `~/.claude/tasks/<session-id>/`, one small JSON file per task, with ids,
descriptions and dependencies; others write a `TodoWrite` call into the transcript
holding the whole list, with none of those three. `bridge/tasks.js` reads the
first and falls back to the second, normalises both to one item shape, and never
writes either — the same rule as everything else under `~/.claude`.

It arrives on the same follow the transcript does, pushed when the list actually
moves, because a task list moves *during* a turn and watching step 3 of 7 become
step 4 is the whole point. Nothing polls it.

### Every image in the chat

*Images* in the header's ⋯ menu (or *Show images* in the palette) opens the **Images**
pane beside the transcript, where the Changed drawer and Reviews sit. It has
**every image the conversation holds, once each**, newest first, as a grid of
thumbnails:

- pictures you attached to a message, pasted, dropped or picked;
- images a tool handed back: a Read of a PNG, a browser or DevBrowser screenshot,
  anything an MCP tool returned as a picture;
- the same from the session's subagents, whose screenshots otherwise sit in a pane
  you would have to open one agent at a time.

**Duplicates are one tile with a ×N on it.** Two images are the same when their
bytes are the same, so a screenshot you attached and Claude then Read is one
picture, and so is a file read three times over a long session. The tooltip says
what it came from, its size and how many times it appeared.

**Click a tile and it opens large**, in the same preview a tool result's image
opens in, with Copy and Save. Opened from here, the bar also has **‹ 1 of 3 ›** for
stepping through each place the picture appeared, and **Jump to message**, which
closes the preview and scrolls the conversation to that place. It loads the earlier
part of a long transcript first if it has to. An image from a subagent jumps to the
call that started that agent.

The pane fills in as images arrive: it asks again a moment after the transcript
grows, and again when a turn ends, which is when a subagent's screenshots are
finished. Nothing is fetched while it is shut. It is cached on the bridge, so a
session full of screenshots costs a full read once and a `stat` after that. Images
named in Claude's own markdown are not included: the page will not load a remote
picture, and a local path is a file, not something the chat showed. Nor are
scratchpad files Claude never read. See `GET /api/sessions/:id/images` in
docs/api.md.

### The columns slide, and hold their place

All the columns beside the transcript — the task list, **Suggested**, **Changed**,
**Reviews** and **Images** — are the same width, and none of them jumps. A column arriving or leaving slides,
and the transcript and the composer slide with it rather than being shoved across
in a single frame.

The part that matters more is what *doesn't* move. Going from one conversation to
another used to tear both asides down and rebuild them, so two conversations that
both kept a task list still made the whole pane jump out and back — four times
over, once the turn rail was counted. A column now holds its place while the new
conversation's answer is on the wire, showing an empty box rather than the last
conversation's contents, and only leaves if the new conversation turns out not to
need it. Switching between two conversations with the same columns open moves
nothing at all.

Under `prefers-reduced-motion` none of it animates: the slide duration is read
from the stylesheet, so it reports zero and the columns appear and disappear the
way they used to.

**Claude Code stopped offering the task tools by default.** Opus 4.8, Sonnet 5 and
newer models are not given `TaskCreate`/`TaskUpdate` or `TodoWrite` unless
`CLAUDE_CODE_ENABLE_TODO_TOOLS=1` is set — so this panel, and the progress bars on
the boards, were drawing a list nothing had written since the day that landed. The
bridge therefore sets it for the sessions it starts. `TGXCODE_TODO_TOOLS=0`
in front of the bridge opts out, and `/api/health` reports which way it went.

Two limits worth knowing: it reaches only sessions **this app starts**, so one you
run in your own terminal keeps no list unless you set the variable yourself; and it
takes effect at the next process start, so a session already running is unaffected.

## Codex, the second runtime

Almost nothing this app does is about Claude in particular. The rail, the approval
cards, the send queue, schedules, workers and the PR gate are about *a coding agent
that runs in a directory and needs a human now and then*, and OpenAI's Codex CLI is
that too. So a Codex session starts from the same dialog, reads in the same
transcript view, asks in the same cards and runs from the same schedule rows. Where
Codex cannot do something, the control is not drawn. It is never drawn and then
refused.

The design, with what was measured against Codex along the way, is
[`docs/plans/23-codex.md`](plans/23-codex.md). `bridge/codex/README` covers the
protocol client and how to move to a new Codex version.

### Setting Codex up

```bash
npm i -g @openai/codex
codex login            # codex login --device-auth where no browser opens
```

The bridge runs `codex` from PATH, or whatever `TGXCODE_CODEX_BIN` names. There is
nothing to configure in TGXCode. Once Codex is installed, *Start a session* has an
**Agent** picker, Claude or Codex, beside Model and Effort. A draft and a schedule
have it too, and *Run it several ways* has one per attempt. A template does not,
because a template has no field to keep the choice in. The quota pill gains a Codex
meter, and Settings gains a Codex group.

**Signed out is caught before the turn starts.** A Codex that is not signed in
spends about thirteen seconds retrying before it fails a turn. So the bridge asks
Codex whether it is signed in as it opens the conversation. If it is not, your
message goes back to the composer with the reason, and nothing is half-started. The
Codex half of the quota pill shows a sign-in mark, and its popover says to run
`codex login` and then press Refresh.

**Which Codex.** The bridge talks to `codex app-server` over JSON-RPC, and that
protocol changes between minor versions. So each bridge is tested against a range,
which is written in `bridge/codex/README`. A Codex outside that range still runs. A
pill says *Codex 0.x untested*, and its popover gives the tested range. The same pill
appears when a newer Codex is out. Unlike Claude's badge it has no **Update now**:
Codex arrives by npm, brew or a release tarball, and the popover says how to update
rather than guessing which one you used.

### How a Codex session differs

Most of it does not. The queue, Stop, a message handed to the running turn, images,
fork, branch from a turn, worktrees, schedules, orchestrator workers and
orchestrators, suggestion cards, `message_session` handoffs, search, the Images pane
and archiving all work the same way. A Codex reply is labelled *Codex* rather than
*Claude*. The rest of the differences come from Codex itself:

- **Models come from Codex.** The Model picker lists what `model/list` says your
  account can use, so nothing here hard-codes a Codex model. The default depends on
  the account and changes between versions. A model the account cannot use fails at
  the *end* of the turn, with Codex's own error.
- **The permission modes are ours, and each turn carries its own.** The mode chip
  keeps the same names. The bridge turns each into Codex's approval policy and
  sandbox, and sends both with every turn. So a mode change needs no restart and
  applies from the next turn on, while a turn already running keeps its mode.

  | Mode | What Codex is told |
  |---|---|
  | **manual** | Ask before anything but known-safe reads, in a read-only sandbox |
  | **acceptEdits** | Edits inside the workspace run; anything beyond it asks |
  | **auto** | As acceptEdits, but **Codex's own reviewer agent** answers the asks instead of you |
  | **plan** | Read-only, in Codex's plan mode |
  | **bypassPermissions** | Never ask, no sandbox |

  The `approval_policy` and `sandbox_mode` in your `config.toml` therefore do not
  govern sessions started here. They are what a `codex` in a terminal gets.
- **A plan is not a request to approve.** A Codex plan turn ends with a plan and
  nothing waiting on it. The card looks the same, but its buttons send the next turn:
  **Approve** sends "Implement the plan", with your note if you wrote one, in the mode
you chose, and **Keep planning**
  sends your note as another plan turn. Typing past the card puts it away.
- **Questions come two ways.** In plan mode Codex can ask a question and wait, which
  is the usual question card. Otherwise it usually asks without waiting: the options
  arrive in a message, the turn ends, and picking one sends it as the next turn.
  Sometimes it just asks in plain words. If it then waits on a long `sleep` for your
  reply, the composer hands your answer to the running turn, as it would any message.
- **The checklist is flat.** Codex's `update_plan` fills the task list and the boards'
  progress bars, but it has no task ids and no dependencies.
- **The slash palette lists skills.** Codex dropped custom prompts in March 2026, so
  skills are all there is. A chosen skill is sent as Codex's own skill input, `$name`.
- **Subagents appear in the chip row**, named after their task, because Codex
  encrypts the prompt it gives a spawned agent.
- **Spend is counted in tokens.** There is no Codex price table here, and a ChatGPT
  plan is not billed by the token. Analytics gives Codex a card of its own beside
  Claude's dollars, and a Codex budget is a token budget (*Budgets for unattended
  work*).
- **A scheduled PR review uses Codex's reviewer.** A Codex schedule gated on open pull
  requests runs Codex's review mode over each PR's commits rather than a prompt, so
  every finding carries a priority. Any P0 or P1 is `BLOCK`, any P2 `CONCERNS`, and
  otherwise `CLEAN`. The verdict line says it was mapped from Codex's priorities.
- **Not there:** `@` mentions and peer messages (Codex has no session registry to
  find a peer in; `message_session` still works), the scratchpad, deleting the session
  from this app, and the Reviews pane's skill-run history. The rail's status line is
  still written by Claude Haiku when `claude` is installed.

Clients see none of this as "is it Codex?". Each session carries `capabilities`, and a
control whose flag is false is hidden. docs/api.md §*`runtime` and `capabilities`* is
the contract.

### A Codex approval offers Codex's own answers

A Claude card always has the same three buttons. A Codex card draws one button for
each answer Codex offers for that request, because Codex's answers are not the same
three. A command under **manual** typically offers:

```
┌ Bash — permission needed ───────────────────────────────────────────┐
│  touch two.txt                                                      │
│  [ Allow Y ]  [ Always allow `touch` — saved to Codex's rules,      │
│               in every session  persistent ]                        │
│  [ Deny and stop the turn N ]                                       │
└─────────────────────────────────────────────────────────────────────┘
```

**A button marked *persistent* is the one to read twice.** It writes a rule into
Codex's own execpolicy, which outlives this session and this app, and every `codex`
on the machine follows it from then on. Take it back by editing Codex's rules, not
from here. For that reason it has no key: an answer that outlasts the card is never
one keystroke. Elsewhere `Y` is the one-off allow, `A` the allow for this session
where Codex offers one, and `N` the refusal. The refusal is the one that ends the
turn when that is all Codex offers (Codex calls it `cancel`).

A file change offers Allow, Allow these files for this session, and Deny. A request
for network access can offer a host rule, persistent like the command one. A request
for extra permissions offers this turn, this session, or Deny.

**A pending Codex approval survives a bridge restart**, as a Claude one does. The
session host keeps the Codex process, and the next bridge redraws the card and
answers the same request.

### Codex's quota, settings, AGENTS.md and hooks

**The meter takes its windows from Codex.** Codex reports each window's length, and
the meter draws what it reports. Do not expect Claude's five-hour and weekly pair: a
ChatGPT Free account has one 30-day window. The popover shows each window's reading,
its age and its pace, as for Claude (*How fast the quota is going*). An orchestrator's
usage cutoff watches whichever account its sessions spend. Codex's windows share one
threshold, *Codex: stop at … % of any Codex window* (default 90), and an all-Claude
orchestration is never paused for a Codex window.

**Settings → Codex** has controls for the keys in `~/.codex/config.toml` worth one:
the model, reasoning effort, approval policy, sandbox mode, web search and
`[features]`. Reads and writes go through Codex's app-server, so this app never parses
or writes TOML itself, and comments and layout survive a save. Three things differ
from the Claude Code group:

- **Only your own file is written.** Codex refuses writes to any other. When a
  project's `.codex/config.toml` overrides a key, the row says which file wins and
  still edits yours.
- **"Not set" is a choice.** Picking it removes the key, and Codex's own default
  applies again. The control says what is in force meanwhile.
- **Every read and write starts a Codex process**, about a second each. The group
  shows what it last read while it asks again.

**Memory** gains an **AGENTS.md** tab beside CLAUDE.md, for `~/.codex/AGENTS.md` and the
project's own, with the same stamps and refusals. Two things are Codex's own. An
`AGENTS.override.md` beside the file is read *instead of* it, so the tab says Codex
is not reading what you are editing, and does not edit the override for you. And by
default Codex reads only the first 32 KB of a project's instructions, so the tab warns
when the file is longer.

**Hooks** shows Codex's hooks beside Claude's, read-only: each one's command, matcher,
source file, and whether Codex trusts it. Codex runs a new or changed hook only after
you accept it in Codex's own `/hooks`. The page says which hooks will not run, and has
no button to trust one, because approving a command that runs on every tool call does
not belong in a button over another program's file format. A hook that fails shows in
the transcript as it does for Claude. Codex does not write hook runs to its own file,
though, so the bridge keeps the failures it heard (`STATE_DIR/codex-hooks/`), and a
turn nothing was listening to has none to show.

## On a phone

The premise of the app is watching sessions you are not sitting in front of, and the
phone takes that one step further. That surface is the native Android app in
`the Android client repository` — a separate repository, and a client of this bridge exactly
as the desktop is.

**It is a client, not a second version of this app.** Everything it shows comes over
the same API, written down as a contract in [`docs/api.md`](api.md); it adds no
code here, and cannot read `bridge/`. So a feature the phone needs is a field in that
document rather than a page in `web/`. There was a phone-shaped web page at `/m` for a
while and it has been removed — it had drifted behind the API, and maintaining a
second web UI to sit beside a native one bought nothing.

**Getting there.** Open *Settings → Connect a phone* for a pairing link, and paste
it into the app, or press **Show QR** and scan it. It keeps the token and sends it as a header; the link is only how the
token travels.

Reaching the bridge from outside your network is a deployment choice, and
[`remote.md`](remote.md) is the runbook. The short version is
`tailscale serve`: free, no port forwarding, and **the bridge never binds
anything but `127.0.0.1`**. On Linux the proxy is simply on the same machine as
the bridge; from WSL it runs on the Windows host and talks to Windows loopback,
which mirrored networking makes the same socket. Either way the bridge stays
where it is. That matters on any network you do not control.

**What a phone will not let you do.** It can watch, send, answer permissions, plans
and questions, attach a file of up to 10MB, and start an ordinary session. It cannot
open a terminal, shut the bridge down, stop a dev server, open an attachment on the
desktop, or start anything in `bypassPermissions` — the bridge refuses those with a
403 rather than the UI merely omitting a button, so the rule holds for any client that
holds a valid token. The
reasoning is in `plans/14-bridge-security.md` §C and the table in
`remote.md`.

**One thing worth knowing.** An ask is denied outright when no client is connected —
there is nobody to ask — unless a push endpoint is registered (*Push to a phone*,
above). Then the ask is held for ten minutes and the push goes out, so the phone no
longer has to stay connected to be reachable.

### Dev servers on the phone

A dev server a session is running here can be opened on the phone — the real page,
working, not a picture of it — at `https://<port>.tgxcode.com`. The phone app asks
the bridge for a one-minute ticket, opens the page in its own WebView, and from then
on that page talks to the dev server through the same Cloudflare tunnel as
everything else. The desktop window does not need to be open.

What the phone can reach is narrow on purpose: a port a session's dev server is
serving a web page on (the chips you see on its card), or a project command marked
`web: true` while it runs. Nothing else listening on the machine, and never the
bridge itself. Each page gets its own cookie for its own port, and the app's access
token never goes into the page.

*Settings → Browser preview → Let the phone open dev servers* turns it off and on (on
by default). Under it, *Phone access* lists the ports reachable right now. Turning
it off refuses every such page at once; it does not sign out a phone that already
opened one, and rotating the access token does (delete
`~/.local/share/tgxcode/token`, restart the bridge, pair again).

Bodies are not rewritten, so a page that hard-codes `localhost:5173` somewhere loses
that piece on the phone — most often live reload, which then needs a manual reload.
The Cloudflare side (a wildcard DNS record and a cache rule) is in
[`remote.md`](remote.md) §*Dev servers on the phone*, and the contract the app reads
is [`api.md`](api.md) §*Dev servers on the phone*.

## Two instances

Port **45888** is the everyday app — the window you leave open with real
sessions in it. Port **45899** is for working on this codebase: `npm run dev`
starts a bridge there (or the next free port, so two agents can each have one)
and opens a window titled `dev :45899` with an amber badge, so the two are never
mistaken for each other. It refuses to bind 45888 at all.

Both read the same `~/.claude/projects`, so a session started in one appears in
the other — they are two views of the same transcripts. What is separate is the
*process*, and that is the point:

**Killing a bridge no longer kills the turns running under it.** `claude` reads
stdin for its input, so when whoever holds that pipe exits, it treats it as
end-of-input and stops mid-turn. Running it detached with its output on a file
descriptor does not change that — both were tried and measured. So the pipe is
held by something else: the **session host**, `bridge/host.js`, a small process
per port that starts `claude` for the bridge and relays its input and output. When
a bridge exits, the host keeps its sessions running, and the next bridge on the
same port picks them up, approval cards included. `/api/health` names the host
(`sessionHost`) and counts the turns a restart *would* still end (`atRisk`): those
started while no host could be reached.

Killing the host itself does end everything it holds, and it is the one process
that is shared by everything on its port. Hence two ports still: a dev bridge has
its own host, and nothing done to it can reach the everyday one's.

`pkill -f bridge/server.js` matches every bridge, including the everyday one.
To stop your own, Ctrl-C the `npm run dev` that started it, or kill it by port:

```bash
kill "$(ss -ltnp 2>/dev/null | grep :45899 | grep -oP 'pid=\K\d+' | head -1)"
```

### Which checkout is on the port

Two ports keep the *processes* apart. They did not, for a while, keep the *code*
apart — and the way that failed is worth writing down, because every step of it
looked reasonable.

The bridge handed its own environment to every session it started, so an agent
working on this codebase inherited `TGXCODE_PORT=45888`. Nothing then had
to mention a port for the mistake to happen: `bash bridge/launch.sh` in a worktree
bound the everyday one. It came up reporting `dev: false`, because that flag is
derived from the port. And the desktop shell, which starts a bridge only when
nothing answers, adopted it. The result is a window that looks exactly like the
everyday app — no amber badge, no `dev` in the title — serving a branch's `web/`
out of a worktree that may be weeks stale. A change merged to `main` is then
simply absent from a window that has been reloaded a dozen times, and every
instinct says to look at the merge.

So the port alone is not identity. `/api/health` reports `root`, the checkout the
bridge is running out of, resolved from `__dirname` because that is what decides
what gets served:

```bash
curl -s http://127.0.0.1:45888/api/health | python3 -m json.tool | grep root
```

Four guards, arranged so that no single one has to hold:

| Where | What |
| --- | --- |
| `bridge/server.js` | Refuses to bind 45888 when running out of `.claude/worktrees/` — exit 4, before the socket, so no way of starting a bridge gets around it. |
| `bridge/runner.js`, `bridge/terminal.js` | Sessions and terminal panes no longer inherit `TGXCODE_PORT`. The variable is the bridge's own business. |
| `scripts/restart-bridge.sh` | Refuses the everyday port from a worktree, *before* killing anything — otherwise the guard above turns a takeover into an outage. `--status` still works anywhere. |
| `app/main.js` | Verifies `root` against its configured `bridgeDir` before adopting a bridge on 45888, and takes the port back if it does not match. |

Taking the port back means running the right checkout's own
`scripts/restart-bridge.sh`, the same as any other restart. Turns in the session host
carry on under the new bridge. One running outside it (`atRisk`) would end, so the
script refuses, and the window waits for it, saying how many and why, and claims the
port the moment that work lands. A development instance is exempt from
the check: it is pointed at a port deliberately and serves whichever checkout
started it, which is the entire point of having one.

### The bridge that comes with the app

A release build carries a copy of the bridge, `web/` and a Node to run them, so it
works on a machine with no checkout. Such a machine still needs WSL (on Windows),
`claude`, and the packages under README §Requirements. If you work on TGXCode you want
the other mode, a checkout, and an install that has one stays on it.

*Settings → Bridge* shows which one is in use and switches. Switching to a checkout asks
for its folder and checks that a bridge can start there before it changes anything. Either
way the bridge restarts and running sessions carry on. If the new one does not come up,
the old one is put back and the card says why. If a turn is running that a restart would
end, the choice is saved and takes effect the next time the app starts.

**How it is decided**, first match wins:

1. `TGXCODE_DIR` in the environment: that checkout.
2. `"mode"` in `config.json`, `"bundled"` or `"checkout"`. The one in the profile
   (`%APPDATA%\tgxcode`, or `~/.config/tgxcode`) wins over the one baked into the app.
3. A `"bridgeDir"` and no mode: that checkout. `install.ps1` has always written one.
4. Neither: the app's own, if this build carries one, and the profile then says so. A
   build that carries none, or a Linux machine with a checkout at
   `~/Other/claude-sessions`, uses that directory, as before.

**Where it goes.** `~/.local/share/tgxcode/app/<version>/`, with `current` pointing at the
one to start. The app puts it there on the first start and after each update: it checks
the archive's sha256, unpacks it beside the others, and moves `current` only once the
whole of it has arrived. On Windows it is streamed into `tar` through `wsl.exe`, which
takes a second or two. The `node` in there is only for the bridge. Sessions and terminals see
your own `PATH`, and `npx`, for the preview browser and skill search, falls back to the
shipped npm.

**After an update** the app restarts the bridge onto the new version when it next opens,
before the window loads. Running turns carry on in the session host. Terminal panes and
commands run from the header end, as with any restart. A turn that a restart would end
(`atRisk` in `/api/health`) is waited for: the window opens on the old version and looks
again every minute. The quota popover's *Restart bridge* row and the Bridge card say
that a version is waiting, and pressing the row does it now. Closing the window never
restarts anything, since the bridge outlives it. If the page was already open when the
bridge changed, it offers to reload.

**If the new version does not start**, meaning that nothing answers within 40 seconds, the
app stops it, points `current` back at the version before and starts that. It says so
once, and the Bridge card says so for as long as it is true, with *Try again*. It does not try
that version again by itself. The next update clears it. What the bridge printed is at the
end of `~/.cache/tgxcode/restart-45888.log`. This is only for a version that has never run
on this machine. When one that has run before stops starting, the older one would most
likely fail too, so the app shows its output and leaves the choice to you.

**Old versions** are deleted once a bridge has answered. Each is about 165 MB. What stays is
the current one, the one before it, and any that a running process was started from: a
session keeps its version's folder for as long as its `claude` runs. In the same folder,
`previous` is the version to go back to, `.trying` names one that has not answered yet and
`.failed` one that did not start.

**Going back by hand**, when a version starts but does not work, is a last resort for when
*Install older version* in Settings → Updates cannot help. In a terminal, inside WSL on
Windows:

```bash
cd ~/.local/share/tgxcode/app
to="$(readlink previous)" && readlink current >.failed && ln -sfn "$to" current
bash current/scripts/restart-bridge.sh
```

The second line also records the version you left as one that failed, so the app does not
put it back at its next start. If there is no `previous`, `ls` shows what else is there.
*Try again* in the Bridge card, or the next update, moves forward again.

**Building one.** `npm run release:local` puts the bridge in every build, and still bakes
in this checkout's path, so your own install does not move. For another machine, leave the
path out. On Linux it is a flag, because a plain `npm run build` is for the checkout it is
run from:

```bash
npm run release:local -- --feed 'D:\try' --no-checkout   # a Windows installer
npm run build -- --with-bundle                           # an AppImage
```

`--no-bundle` builds the shell alone. The Node is downloaded once and checked against
nodejs.org's signed checksums each time, so a build needs the network. To try a bundle with
no build at all, `node scripts/bundle.js`, then start the shell with
`TGXCODE_BUNDLE_DIR=dist/bundle`. `--version` gives a second one a newer number, to try an
update. `mode` and `bridge-deploy` are its tests, and `npm test --
--bundle` runs the live suite on a bundled bridge.

### Updating the desktop app

With a checkout, the window around the page is the only installed part of TGXCode.
`bridge/` and `web/` are read from the checkout, so they need no update; `app/` and the
packaging fields of `package.json` do. (An app that runs its own bridge gets all of it
from the same update.) The app can now take that update itself, instead of
`install.ps1` closing it and running an installer wizard.

**The short version.** Land the change, then either press **Build update** in
*Settings → Updates* or run this in WSL. Neither closes anything:

```bash
npm run release:local
```

The app picks it up on its next check (or *Check now*), downloads it, and offers
**Restart to update**. A `↑` on the Settings button says when something is waiting.
Otherwise it installs as you quit. Live sessions are not affected either way: they
run in the bridge, which keeps running, and the new window picks it up.

**How the app knows it is behind.** Each build carries a hash of the `app/` it came
from, and the bridge hashes the checkout's. When they differ, the card says so and
offers the build. A version number could not answer this: it moves on every commit,
including the ones that only touch `web/`.

**Where it looks.** *Settings → Updates → Where to look*:

- **Folder** — `%LOCALAPPDATA%\TGXCode-updates` unless you name another, which may be
  a share or a synced drive. `release:local` publishes to the folder the app is set to.
- **GitHub releases** — the latest release of a public repository, by default
  `TheYearIsTwentyGX/TGXCode`. `npm run release:github` publishes there; see below.
- **Off.**

**Versions.** `<major>.<minor>` comes from `package.json` and is yours to change. The
patch is the commit count, worked out at build time and never committed, so a build
of `main` is always newer than the last. A build of a branch or of uncommitted `app/`
edits is `-dev`; `release:local` will not publish one to the real folder, because the
everyday app would install it, unless you pass `--feed <folder>` to send it elsewhere
or `--allow-dev` to mean it.

**What is checked, and what is not.** The installer's sha512 has to match `latest.yml`
when it lands and again right before it runs, and `latest.yml` may only name a file
in its own folder. That catches a damaged or half-copied file. It does not make a
hostile feed safe: builds are unsigned, so whoever can write to that folder or publish
to that repository can run code as you. Being unsigned costs nothing day to day — an
installer the app fetched itself carries no Mark of the Web, so SmartScreen does not
stop it. Only one you download in a browser and open by hand gets *Windows protected
your PC*, where *More info → Run anyway* gets past it.

**Going back.** A feed older than what is installed is reported and never fetched by
itself; *Install older version* is the only way, and it asks first. The last three
builds stay in the folder, each with its own `latest.yml` saved as
`TGXCode-Setup-<version>.exe.yml`; copy one over `latest.yml` to put that build on offer.

**When an install does not finish.** If the installer cannot start, or Windows asks for
elevation and you say no, the app stays open on the version it was and says so. If it
started and the version did not change, the next launch says the update did not finish.
The case nothing here can cover is the installer failing partway through: it removes the
old copy before it writes the new one, so the app may not start. The installer is still in
`%LOCALAPPDATA%\tgxcode-updater`, and running it, or `install.ps1`, puts things right. Your
profile is untouched either way, and so is anything in the bridge.

**When the app does not come back.** After *Restart to update* the installer starts the
new version itself. In case it does not, a hidden helper waits for the installer to
finish and starts the app if it is not open, and a new version that finds the old one
still closing waits for it rather than quitting. What the helper saw is in
`%LOCALAPPDATA%\tgxcode-updater\relaunch.log`. Installing as you quit leaves the app
closed, as you asked.

**Your settings survive.** localStorage is in `%APPDATA%\tgxcode`, which an install
leaves alone. So is `config.json` there, which the first launch of an updatable build
copies from the one baked into the app, so that no update can move the bridge. To
move it, use *Settings → Bridge*, edit that file, or run `install.ps1 -BridgeDir …`,
which writes it.

**A dev window** (`npm run dev`) shows the card and installs nothing, and a dev bridge's
*Build update* is not offered. To try the flow on a branch, publish somewhere else:
`npm run release:local -- --feed 'D:\try'`. On Linux the card says to use `npm run
build`, which rebuilds in place.

**Getting onto it the first time** takes one last `npm run build` (or `.\install.ps1`),
which closes the app and runs the wizard as it always did, because a shell with no
updater cannot fetch one. `install.ps1` keeps working after that.

**Publishing to GitHub releases** is `npm run release:github`, run by the user from
WSL. It is the route recorded in docs/plans/28-all-in-one-installer.md D7, chosen
over an Actions workflow. It is the GitHub version of `release:local`, with the same
staging, version and `build-info.json`, and it is what an app reads when *Where to
look* is **GitHub releases**:

```bash
npm run release:github -- --dry-run          # check, and print what it would do
npm run release:github -- --dry-run --build  # also build and hash, still publish nothing
npm run release:github                       # build, confirm, publish
```

**It refuses rather than publish anything doubtful.** It needs `main`, a clean tree
(untracked files count), HEAD on `origin/main`, and a version with no `-dev`. There
is no `--allow-dev`, `--feed` or `--no-bundle`. It also refuses if a release or tag for that
version already exists, or if `build.publish` in `package.json` names a repository
other than the one the app reads by default. Every refusal is listed at once.

**What it does.** It clears the Windows-side staging directory
(`%LOCALAPPDATA%\TGXCode-release`), and refuses if it cannot, so a file left
locked there cannot leak an old build into a release. It then builds the NSIS
installer as `release:local` does, in a fresh staging directory with a fresh
`npm install`. There is no lockfile, so `npm ci` has nothing to install from. Two things
differ: no checkout path is baked in, because yours means nothing on another machine, and
the bridge is compressed as far as it goes, which takes about five minutes. It
uploads three assets under the names the app asks for:
`releases/latest/download/latest.yml`, then the installer `latest.yml` names
(`TGXCode-Setup-<version>.exe`), plus its `.blockmap`. The release is tagged
`v<version>` at the exact commit. The notes give the full commit, the installer's
sha256, the Node it carries with that one's sha256 and signer, the SmartScreen note, and
the commits since the previous `v*` tag.

**The order, so that no app sees half a release.** The release is created as a draft
with the installer and blockmap, then `latest.yml` is uploaded last. The asset names
are checked, and only then is the draft made a normal release marked latest. A draft
is invisible to `releases/latest`, and GitHub makes the tag on publish. If any step
fails, the release is deleted, with its tag if one was made.

**It asks first.** In a terminal it prints the version, commit and assets, and you
type the version to publish. With no terminal it refuses unless `--yes` is passed.
`--yes` is for your own scripts.

**Agents run it only with your explicit approval.** Every installed copy set to
GitHub releases fetches and runs what this publishes, and `gh` is signed in as you in
every session. CLAUDE.md therefore forbids agents to run it, or `gh release
create/upload/edit/delete`, without your approval of that release in the
conversation. `.claude/settings.json` lists those commands under `permissions.ask`,
so the harness prompts too, `--dry-run` included, because an `ask` rule outranks
any `allow`. This guards against an agent's mistake, not a determined one: none of
it stops someone who edits the script or calls the GitHub API directly.

**It ships the Windows installer only.** The AppImage joins it in a later stage of the
installer plan. The repository's releases have to be public, because the app holds no token. The
code is MIT-licensed (see `LICENSE`). The app downloads the whole installer each
time; electron-updater's differential downloads would read this same feed, at the
cost of one dependency.

### The shell's own log

A packaged build has no console, so what the main process prints goes nowhere.
An uncaught exception in it is written to `shell.log` in the shell's profile
(`%APPDATA%\tgxcode\shell.log` on Windows, `~/.config/tgxcode/shell.log` on
Linux; one rotation kept as `shell.log.1`), with every page that was open at the
time: the window, each preview `<webview>` and pop-up, by URL. That list is what
says which action did it. Most errors still get Electron's error box as well.
The one that does not is "Render frame was disposed before WebFrameMain could
be accessed", which is logged and survived (app/frame-guard.js).

### Picking up new code

The bridge runs whatever was on disk when it started, so it keeps running old
code until you restart it. `npm run land` now does that for you when the merge it
lands touched `bridge/` — see *Working on this with agents* below — so this is mostly for
changes that reached the checkout some other way.

**The quickest way is at the foot of the quota popover** — click the quota pill
in the header, then *Restart bridge*: it fast-forwards the checkout this bridge
is serving and restarts it, and the row says which checkout that is. When something
is in the way it says so rather than doing half of it — turns running outside the
session host, a pull
that would not fast-forward, uncommitted `bridge/` code — and offers to cancel,
to hand the checkout to a session, or to go ahead anyway. That third choice is
the confirmation the script asks for at a terminal, moved somewhere it can be
answered; see `POST /api/restart` in `docs/api.md`.

It restarts *this* bridge, whichever that is, so a dev instance in a worktree
picks up its own branch and not main. One wart: the replacement comes back in its
own session, so a bridge started by `npm run dev` is no longer stoppable with
Ctrl-C in that terminal — kill it by port instead.

**A bridge restart does not give a running session new tools.** Each session's
`claude` starts its own copy of `bridge/mcp.js` when it launches and keeps that
tool list for as long as it lives, and the session host keeps it alive across
bridge restarts on purpose. So a tool TGXCode gained since (`install_on_phone`,
say) is invisible to a session that was already running. Press **Restart
process** — the circular arrow beside the pin in the conversation header, also in
the command palette — and the bridge ends that session's process and starts a
fresh `claude --resume` of the same conversation straight away, in the same
directory and with the same model, effort and permission mode. Messages waiting in
its queue move across and go first. The button is there only while the session
has a process; one with none starts fresh on its next message anyway.

It will not cut anything short. While a turn is running, or a question or approval
card is waiting on you, it says to wait for the turn to finish or stop it first. If
the process still has background tasks running, it asks before going ahead,
because ending the process stops them.

For a terminal, add this to `~/.bashrc`:

```bash
alias restart-bridge='bash ~/src/tgxcode/scripts/restart-bridge.sh'
```

Then `restart-bridge` from anywhere. It touches only the everyday port, refuses
while a turn is in flight outside the session host (`--force` overrides; turns in
the host survive the restart and are not counted), takes `--pull` to fast-forward
from origin first, and `--status` to just report what is running. Any open
window reconnects on its own.

#### The nightly one, and how to tell whether it ran

There is a midnight entry in `crontab -l` — written down here because it is
installed on the machine and nowhere in this repo:

```
SHELL=/bin/bash
MAILTO=""
0 0 * * * /path/to/tgxcode/scripts/restart-bridge.sh >/tmp/bridge.log 2>&1
```

The path in it is absolute and belongs to this machine; on a new one, re-create
the entry rather than expecting the repo to carry it.

`MAILTO=""` means cron mails nothing, and `/tmp` is a tmpfs that WSL empties on
every shutdown, so that redirect is not a record of anything — by morning it is
usually gone. The script therefore keeps its own, appended, next to the bridge's
log:

```bash
tail ~/.cache/tgxcode/restart-45888.log
```

One line per event: a `start` line, then one word for the outcome —
`restarted`, `skipped-dirty`, `skipped-declined`, `skipped-busy`,
`refused-worktree`, `failed-pull`, `failed-start`. So `grep skipped-dirty` is a
real question to ask of it, and the last several nights are all still there.
`bridge-45888.log` next to it is the running bridge's own stdout and is
truncated on every restart, which is why it cannot answer this.

Two readings worth knowing:

- **A `start` line with no outcome after it** — the script was killed part-way.
- **No `start` line at all for that night** — cron never fired, which on this
  machine usually means WSL was not running at midnight. That is a different
  problem from a skip, and used to be indistinguishable from one. On a Linux
  machine that is left on, this reading mostly stops happening; on a laptop that
  sleeps, a systemd timer with `Persistent=true` catches up on wake where cron
  does not. The script does not care which starts it.

A dirty main checkout does **not** stop the nightly run any more, unless the
dirty files are under `bridge/`. That is the only directory a restart actually
loads: the bridge `require`s it once at startup, whereas `web/` is read from disk
per request and so is already live either way, and docs, tests and scripts are
not read by the bridge process at all. Uncommitted `bridge/` code with nobody to
confirm with is left alone and journalled as `skipped-dirty` — put `--yes` in the
crontab if you would rather it loaded whatever is on disk.

## Working on this with agents

`.claude/settings.json` pins `worktree.baseRef` to `head`, so a new worktree
branches from local HEAD. The global default is `fresh`, which branches from
`origin/<default-branch>`. The pin dates from when this repo had no remote; it has
one now — `origin` is `github.com/TheYearIsTwentyGX/TGXCode`, and `main` tracks
`origin/main` — so either setting resolves. `head` is kept because it bases a
worktree on the checkout in front of you, which is the predictable thing while
several agents are committing to main.

When the work is finished, `npm run land` from the worktree merges its PR and
fast-forwards this checkout, which is otherwise a step agents cannot take: a
worktree-isolated session is refused `git -C` against a directory outside its own
tree. It deletes the branch on origin once merged — never `main` or `staging`,
and not with `--keep-branch`; the local branch stays with its worktree. If the merge changed `bridge/`, it then restarts the everyday bridge so the
new code is what is running. Turns in the session host survive that; if any turn
would not, the restart is refused and land says so rather than forcing it.
`--no-restart` stops after the pull. Run from the **Land** button, the pane closes
along with the old bridge — the restart carries on without it, and its outcome is
the last line of `~/.cache/tgxcode/restart-45888.log`.

Two other things that trip agents up here:

- **Start them in this directory.** `EnterWorktree` needs a git repository at the
  working directory. An agent launched in `~` reports "not in a git repository
  and no WorktreeCreate hooks are configured", which reads like a missing hook
  but is really just the wrong cwd. Nothing needs configuring — `cd` here first.
- **One build at a time.** `install.ps1` wipes and rebuilds its staging
  directory, so two agents packaging at once will pull the executable out from
  under each other.

## Screenshots

The pictures in the README and a few in this manual are made by a script, not taken
by hand, so they can be remade when the interface changes:

```bash
npm run screenshots                         # all of them, into docs/screenshots/
npm run screenshots -- --only hero,preview  # some
npm run screenshots -- --out /tmp/shots     # somewhere else; nothing in the repo changes
npm run screenshots -- --keep               # leave the demo bridge up and print its URL
npm run screenshots -- --theme paper        # in another theme, as <name>-paper.png
npm run screenshots -- --layout activity    # in the activity layout, as <name>-activity.png
```

`--theme` puts `data-theme` on the page from the init script rather than saving
`appearance.theme`, so the demo's settings file, and the Settings pictures, stay
as they are. Graphite writes the plain names. `--layout` cannot do the same,
because the page arranges itself from the saved preference as it loads, so it
saves `appearance.layout` into the demo's throwaway settings before the first
shot. The two combine, as `<name>-activity-<theme>.png`.

**Nothing of yours is in them, and nothing of yours can be.** The script starts a
bridge of its own on a free port (never 45888) with a temporary `HOME`, state, cache
and settings directory under `/var/tmp` — not `/tmp`, because the session list hides
anything that ran there — and a token of its own, then fills it from
`scripts/screenshots/seed.js`: two invented projects (a to-do list and a weather
board) as real git repositories with worktrees, the conversations that would have
produced them, an orchestrator with four workers, and the pull requests a bridge
would have cached from GitHub. **Every conversation is made up.** The files and
git history are real, because the Changes drawer, the dashboard and dev-server
detection read a working tree; the transcripts apply their edits to those files for
the same reason.

**No `claude` is started.** `TGXCODE_CLAUDE_BIN` points at
`scripts/screenshots/stub-claude.js`, which speaks just enough stream-json to leave
three workers where a picture needs them: one in the middle of a tool call, one
blocked on a permission, one waiting for a plan to be approved. Those states are
produced by the bridge's real runner against the stub; the cards you see are the
real cards. What is faked, in full: the transcripts, the quota percentages (written
as the status line would have), the pull requests' statuses (written into the
bridge's cache — the demo repositories have no remote), and the answers from the stub.

Three guards stand between the demo and a public repository, and a hit in any of
them stops the run rather than writing a picture:

1. `seed.js` scans every file it writes for other users' home directories, email
   addresses and token-shaped strings, and for whatever you have excluded — see
   below.
2. Before a picture is kept, the text actually on the page — what is inside the
   viewport, and what is typed into a field — is scanned for the same patterns, and
   for the running user's name, home directory and the temporary directory the demo
   lives in.
3. The temporary directory's name never reaches the page to begin with: the paths
   the UI prints are rewritten in the DOM to the demo user's (`/home/demo/…`) before
   any script of the page runs.

**Excluding what is yours.** A project, a hostname or a name that must never appear
in a picture goes in `TGXCODE_SHOTS_EXCLUDE` (comma-separated) or in
`~/.cache/tgxcode/screenshots/exclude.txt` (one per line, `#` for comments) — not in
the repository, which is public and would then name them. They are matched
case-insensitively, as whole words, by the first two guards. Your own username and
home directory are always checked for on the page.

`test/screenshots.test.js` runs the first of these against planted violations, so a
guard that has stopped firing fails a test rather than a review.

**Setup.** Capturing needs Playwright, which this repository does not depend on and
will not — `dependencies` is empty on purpose. It is found as `$PLAYWRIGHT_PATH`,
as an installed package, or under `~/.cache/tgxcode/screenshots`;
`npm run screenshots -- --setup` installs `playwright-core` and Chromium's headless
shell there, writing nothing into the checkout. If Chromium then reports a missing
shared library — on WSL and in containers it is usually `libnspr4`, `libnss3` or
`libasound2` — and you have no root, fetch them without installing:

```bash
mkdir -p ~/.cache/tgxcode/chromium-libs && cd ~/.cache/tgxcode/chromium-libs
apt-get download libnspr4 libnss3 libasound2     # or libasound2t64 on newer Ubuntu
for f in *.deb; do dpkg -x "$f" .; done
LD_LIBRARY_PATH=$PWD/usr/lib/x86_64-linux-gnu npm run screenshots
```

`TGXCODE_SHOTS_CHROME` names a Chromium executable outright.

**Adding a picture** is an entry in `scripts/screenshots/shots.js`: a name, and a
function that drives the page to the state worth showing and returns a PNG.
Captures are 1440×900 at 2× and scaled down to the published width, so text stays
sharp; each is re-encoded losslessly and, only if it is still over 380 KB,
reduced to 256 colours. There is no phone picture on purpose — the phone is a
native app, and the web UI has no mobile variant.

## Notes and limits

- **How Claude usage is billed depends on Anthropic's plan terms, and those have
  moved.** TGXCode runs every Claude session as `claude -p --input-format stream-json
  --output-format stream-json` (`bridge/runtimes/claude/process.js`), and the one-line
  "where it stands" summary on each rail card is a short `claude -p` call too
  (`bridge/standing.js`). Anthropic's help article
  [*Use the Claude Agent SDK with your Claude plan*](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan),
  dated October 30, 2026 and read on November 30, 2026, puts `claude -p` in the same
  group as the Agent SDK. In its own words:

  - *Update June 15, 2026*: "We've paused the previously-announced changes to Claude
    Agent SDK usage." "For now, nothing has changed: Claude Agent SDK, `claude -p`, and
    third-party app usage still draw from your subscription limits."
  - *Update October 7, 2026*: "Claude Max, Ultra, and Team plans now include monthly
    API credits." "They cover the Claude API, Claude Managed Agents, and the Claude
    Agent SDK and `claude -p` when you run them with an API key from your linked
    Claude Console organization." For a plan sign-in: "Nothing changes for your plan:
    the Claude Agent SDK and `claude -p` still draw from your subscription limits."

  So, as of that page, `claude -p` signed in with a plan draws from your subscription
  limits, and the previously announced changes to Agent SDK usage are paused. The page
  gives no date for them to resume. Check the article itself before relying on this.
- **Reasoning is usually blank.** Claude Code writes the signature of a thinking
  block but strips its text — across the 6,898 blocks on this machine only 29
  kept any. Newer sessions do keep it, and those render; older ones show nothing
  because there is nothing there.
- **Content comes from the transcript file, never from the process.** That is
  what makes a session running in your terminal look identical to one started
  here. The trade-off is that updates arrive per message rather than per token.
- **Stop asks first, then insists.** The first click interrupts the turn over the
  control channel: the process stays alive, nothing is left half-written, and the
  session is resumable. For a few seconds afterwards the button reads **Force
  stop**, which kills the process — the old behaviour, and still the thing to
  reach for when the polite path does not take. The status line says which one
  happened, because the outcomes differ.
- **Stop ends the turn, not the work it sent off.** Subagents and commands running
  in the background keep going after the first click, as they do after Esc in the
  terminal, and report later. They have a stop of their own: *N background tasks ·
  Stop them* on the status line, idle or busy. Claude Code would otherwise end them
  with every interrupt, and does so for a client with no such stop, because a
  runaway one would have no other way to end. Force stop ends them all, with the
  process. A Stop the bridge makes itself (an orchestrator stopping a worker,
  archiving) still ends everything.
- **The bridge outlives the window.** Closing or quitting the app never stops it,
  so running turns carry on, schedules still fire and a phone can still connect.
  The next launch reuses what is already listening on 45888 — but only after
  checking it is serving the configured checkout; see *Which checkout is on the
  port*. To stop the bridge yourself, kill it by port, inside WSL on Windows:

  ```bash
  kill "$(ss -ltnp 2>/dev/null | grep :45888 | grep -oP 'pid=\K\d+' | head -1)"
  ```

  Schedules and the phone stop with it until something starts it again: opening
  the app, or `scripts/restart-bridge.sh` (the nightly cron entry runs it, if you
  have one). The script only restarts; it has no option that stops. Turns in the
  session host keep running through the kill (see *Two instances*).
- **One writer at a time.** Sending from here while the same session is mid-turn
  in a terminal would have two processes appending to one transcript. The rail
  flags active sessions; it does not stop you.
