# Running several attempts

When you aren't sure which agent or model will do a job best, run it several ways at once
and keep the best result.

## How

1. In *Start a session*, tick **Create a worktree** and set **Run** to 2, 3 or 4 ways.
2. Give each attempt its own **agent and model**, for example Claude Opus, Claude Sonnet and
   Codex.
3. Start. Each attempt runs in its own worktree, on its own branch (`<name>-1`, `<name>-2`,
   and so on), all from **the same commit**.

The attempts fold into one group in the rail, *Tried 3 ways · <name>*. A session's header
says *attempt 2 of 3*.

## Compare

**Compare** puts the attempts side by side. For each one it shows:
- its state;
- what it changed since the shared commit: lines, files, commits, and anything uncommitted;
- what it cost;
- its turns.

**Changes** opens an attempt with its diff showing.

## Keep this one

**Keep this one** asks first. Then it stops any other attempt that's still working and
**archives** them all. Nothing is deleted. Tick **Also remove their worktrees** to clean up
as well:

- **A losing attempt's branch is never deleted**, so every commit it made is still there.
- **An attempt with uncommitted changes, or one still running, keeps its worktree.** Compare
  says which ones and why.
- You can change your mind and keep a different attempt later.

## Gotchas

- **Start as an orchestrator isn't offered** with several attempts.
- **If one attempt fails to start**, for example because Codex is signed out, the others
  still run.
- **Each attempt costs a full run.** A [budget](Usage-Quota-and-Budgets) puts a ceiling on
  each one.

## Go deeper

- [Run it several ways, keep the best](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#run-it-several-ways-keep-the-best)
- [Attempts](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#attempts) in the API
