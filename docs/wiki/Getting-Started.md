# Getting started

## Your first session

Press <kbd>Ctrl</kbd>+<kbd>N</kbd> (or **Start a session**), pick a directory on the left,
write what you want on the right, and start it with **Start** or
<kbd>Ctrl</kbd>+<kbd>Enter</kbd>. The message box is the composer's, so `/`, `@`,
snippets and attachments work there too.

**A new session starts in plan mode.** The first message is the one written with the least
idea of what it will touch, so the agent comes back with a plan for you to approve before it
changes anything. Approve it and the work carries on. The plan card and the permission modes
are on [Permissions, secrets and sudo](Permissions-Secrets-and-Sudo).

The dialog can also:
- **create a worktree** for the session ([Worktrees](Worktrees));
- **start the session as an orchestrator** ([Orchestrators and workers](Orchestrators-and-Workers));
- **run the task several ways** at once ([Running several attempts](Running-Several-Attempts));
- **start from an open GitHub issue**: picking one writes the first message and asks for
  `Closes #N` on the pull request;
- **pick the agent**, Claude or Codex ([Claude and Codex](Claude-and-Codex)).
- **make a new folder** (Browse › **New folder**), with git set up in it and, if you
  like, published to GitHub. An agent can
  do the same when you ask it for a new project, after you approve a card
  ([Orchestrators and workers](Orchestrators-and-Workers#sessions-that-talk-to-each-other)).

Sessions you start in a terminal show up as well, and stream as they go.

## The rail

The left-hand column lists every session on disk, grouped by project.

- **Order.** Sessions are sorted by when *you* last wrote in them, not by when anything last
  happened. That way a busy agent doesn't keep pushing your other sessions around. The order
  is taken once, when the page loads, and then held, so rows don't jump under the cursor.
  Reload to re-sort.
- **A green dot** means the transcript moved in the last 90 seconds.
- **Pin** keeps a session at the top. **Archive** tucks it away without deleting anything.
  Only the trash icon deletes, and it asks first.
- **Hide finished** hides sessions whose pull requests have all merged or closed.
- Worktrees fold under their checkout. Scheduled runs fold into a **Scheduled** section.

The manual explains the reasoning in
[The rail is sorted on load, and then left alone](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#the-rail-is-sorted-on-load-and-then-left-alone)
and [Archiving never deletes — deleting does](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#archiving-never-deletes--deleting-does).

## The conversation

Your messages and the agent's replies, with one folding block per tool call. A run of tool
calls folds into one line, such as *16 tool calls · Bash ×6 · Read ×7*. Edits show as diffs.

Under the title are three rows:
- **subagents**: click one to read its transcript, and press <kbd>Esc</kbd> to come back;
- **pull requests**: each with its status;
- **dev servers**: see [Dev servers and the preview](Dev-Servers-and-Preview).

## The composer

![The @ menu open in the composer, offering files and running sessions](https://raw.githubusercontent.com/TheYearIsTwentyGX/TGXCode/main/docs/screenshots/composer-mention.png)

- <kbd>Enter</kbd> sends and <kbd>Shift</kbd>+<kbd>Enter</kbd> starts a new line. *Settings →
  Keyboard* can swap them.
- **`@`** tags a file in the session's directory or another running session. Type `@[` for
  sessions only and `@"` for files only.
- **The permission mode, model and effort** sit under the box. <kbd>Ctrl</kbd>+<kbd>P</kbd>
  and <kbd>Ctrl</kbd>+<kbd>M</kbd> cycle the mode and the model.
- **Snippets** (<kbd>Ctrl</kbd>+<kbd>/</kbd>) are messages you send often, with
  `{{placeholders}}`. **LGTM** comes pinned. It tells the agent to put the change on a pull
  request, run the checks, merge, and file anything it noticed as a follow-up task.
- Writing while the agent is busy is fine: see
  [Sending, queueing and steering](Sending-Queueing-and-Steering).

## The board

![The task board: Needs you, Working, Suggested and Idle](https://raw.githubusercontent.com/TheYearIsTwentyGX/TGXCode/main/docs/screenshots/task-board.png)

<kbd>Ctrl</kbd>+<kbd>2</kbd> opens the task board. It has four columns over everything
outstanding:
- **Needs you**: a permission, plan or question waiting, or a turn that failed;
- **Working**;
- **Suggested**: tasks agents filed for later;
- **Idle**.

The count in the title bar is how many things are waiting on you. <kbd>Alt</kbd>+<kbd>N</kbd>
jumps straight to the next one.

The other views are a keystroke away. <kbd>Ctrl</kbd>+<kbd>3</kbd> is **Live**, every session
running right now. <kbd>Ctrl</kbd>+<kbd>4</kbd> is the **Dashboard**, uncommitted work and
open pull requests per project. <kbd>Ctrl</kbd>+<kbd>K</kbd> is the command palette, which
searches sessions, views and every button. The full list is on
[Keyboard shortcuts](Keyboard-Shortcuts).

## Gotchas

- **One writer at a time.** If the same session is mid-turn in a terminal, sending from here
  has two processes appending to one transcript. The rail shows a session is active but
  doesn't stop you.
- **Stop asks first, then insists.** The first click interrupts the turn politely, and the
  session can be resumed. For a few seconds the button then reads **Force stop**, which kills
  the process.
- **Content comes from the transcript**, so updates arrive one message at a time, not one
  token at a time.

The whole tour is in the manual's
[Using it](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#using-it)
section.
