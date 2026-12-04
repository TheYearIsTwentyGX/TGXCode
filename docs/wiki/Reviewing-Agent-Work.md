# Reviewing agent work

Agents change files fast. This page covers three things: seeing what changed, sending your
review back to the agent, and taking the files back if it went wrong.

## What changed

The document icon in a conversation's header opens the **changes drawer**. It has two lists,
and they're meant to disagree:

- **Changed by this session** comes from the transcript. It lists what *this conversation*
  edited, even after it was committed, and even if the directory has since gone.
- **Working tree** comes from `git status`. It shows what is in the directory now, whoever
  changed it.

Click a file to see its diff. Right-click it for:
- **Open**, which opens the file in your usual program;
- **Jump To**, which scrolls the conversation to the edit that touched it.

Switch the list to **Since your last message** to review only what the latest turn did. Tick
files off as viewed as you go.

**Gotcha:** an edit made by a shell command (`sed -i`, a formatter) isn't in the transcript's
list. That's one reason the working tree is shown alongside it.

For the whole project instead of one session, the **Dashboard** (<kbd>Ctrl</kbd>+<kbd>4</kbd>)
lists every directory with uncommitted work and every open pull request, linked back to the
sessions that made them.

## Comment on the diff, and send it back

![Comments being written on lines of a diff](https://raw.githubusercontent.com/TheYearIsTwentyGX/TGXCode/main/docs/screenshots/diff-comments.png)

In a diff, click a line, or drag across several, and write what should change. Comments
collect as chips beside the transcript. When you send them, they go to the agent as **one
message**, with each comment citing its file and lines. If a turn is still running, the
message waits in the queue behind it, like anything else you send.

Use it the way you'd review a colleague's pull request, before the work goes anywhere.

## Take the files back to before a turn

Every turn TGXCode runs, Claude or Codex, first takes a snapshot of the working tree. The
snapshot is stored under hidden `refs/tgxcode/` refs. It never touches your branch, index or
stash, and `git push` never sends it.

On a turn's row (or its tick in the turn rail), **Restore files to before this turn**:
1. shows you the diff first;
2. flags files that something else has changed since;
3. takes an **undo** snapshot before it writes anything, so a restore can itself be undone.

**Restore and branch from here** does the same and then starts *Edit and branch* from that
turn. That gives you a fresh path from the same starting point.

Gotchas:
- **Only turns TGXCode started have snapshots.** Turns run in a terminal or another editor,
  turns from before this existed, and messages folded into a running turn have none.
- **A very large repository** (over 100,000 files, or large untracked files) gets no
  snapshot. A partial snapshot could delete files on restore, so none is taken.
- **You can't restore while a turn is running.** Stop it first.
- Snapshots can be switched off with the `checkpoints.enabled` setting.

## Go deeper

- [Reviewing their work](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/README.md#reviewing-their-work) in the README: the overview.
- [What this session changed](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#what-this-session-changed)
- [What the dashboard counts](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#what-the-dashboard-counts)
- [File checkpoints](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#file-checkpoints-get-apisessionsidcheckpoints-get-checkpointscidpreview-post-checkpointscidrestore):
  exactly what a snapshot holds and when a restore refuses.
