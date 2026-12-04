# Worktrees

A git worktree gives a session its own copy of the repository on its own branch, so several
agents can work on one project without overwriting each other. A worktree that TGXCode makes
also comes **ready to build**: your local files, its own ports and your setup command.

## When TGXCode makes one

- You tick **Create a worktree** in *Start a session*.
- An orchestrator starts a worker.
- You press **Fix this** on a review.
- You run a task several ways ([Running several attempts](Running-Several-Attempts)).

Worktrees fold under their checkout in the rail.

## Local files: `.worktreeinclude`

A fresh worktree has no `.env` or other gitignored local config. List those files in
`.worktreeinclude` at the repository root, using `.gitignore` syntax:

```
.env
config/local.json
```

They're copied in from the main checkout. This is the same file and the same rules Claude
Code uses for its own worktrees. Only files that are both listed **and** gitignored are
copied, and nothing is overwritten.

**Gotcha:** don't list `node_modules` here. The copy is capped at 20,000 files and 512 MiB.
Installing dependencies belongs in setup.

## Ports: `TGXCODE_WORKTREE_PORT`

Each worktree gets **ten ports of its own**, starting at a multiple of ten between 21000 and
22999. The first is in `TGXCODE_WORKTREE_PORT`, and `TGXCODE_WORKTREE_PORT_COUNT` says how
many there are. Both are set for the setup step, project commands, terminals and the session.
Point your dev server at the first:

```json
{ "run": "npm run dev -- --port=$TGXCODE_WORKTREE_PORT" }
```

**Gotcha:** never use `TGXCODE_PORT`. That's the bridge's own port.

## Setup: `.tgxcode/worktree.json`

```json
{ "version": 1,
  "setup":   { "run": "npm ci", "timeout": 600 },
  "cleanup": { "run": "docker compose down" } }
```

Setup runs in a **Setup** tab in the worktree's terminal pane. The session starts straight
away, but **its first message waits until setup ends**, whether it succeeded, failed or timed
out. A failure is reported. It never blocks you.

**A setup command only runs by itself after you've approved its exact text**, the way direnv
works. Tick *Run setup* in the dialog, or press *Run setup* in the worktree panel. If the
command changes, for example when you pull someone else's edit, it needs approving again.
Orchestrator workers only ever run an approved command.

## The worktree panel and the janitor

The project's **⋮ → Worktrees** panel shows each worktree's ports and how its last setup
went, with **Rerun setup**. It also offers to remove worktrees that are done with. The
**janitor** removes a worktree only when that's safe: merged, pushed and clean. It runs
`cleanup` first, and a failing cleanup keeps the worktree.

When you archive a session whose worktree is merged, pushed and clean, the toast offers
**Remove worktree**.

## Go deeper

- [Worktrees that arrive ready](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#worktrees-that-arrive-ready)
- [The worktree janitor](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#the-worktree-janitor):
  exactly when a worktree may be removed.
