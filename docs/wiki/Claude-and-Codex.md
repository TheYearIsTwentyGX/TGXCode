# Claude and Codex

TGXCode drives two agent CLIs: Anthropic's **Claude Code** and OpenAI's **Codex**. Both get
the same rail, conversation view, approval cards, send queue, schedules and orchestrators.
Each session belongs to one of them for its whole life.

## Setting up Claude Code

Install Claude Code and run `claude` once to log in. The bridge looks for `claude` on `PATH`,
or wherever `TGXCODE_CLAUDE_BIN` points. That's all.

Two things worth knowing:
- **Every session runs as `claude -p`**, Claude Code's headless mode, with the conversation
  streamed in and out. How Anthropic bills `claude -p` depends on your plan's terms, and
  those have changed over time. The manual's
  [Notes and limits](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#notes-and-limits)
  quotes what Anthropic's help article said when it was last checked. Read the article
  itself before relying on it.
- **A yellow `Claude ↑` badge** appears in the header when a newer Claude Code is out, or
  when sessions are still running an older binary than the one installed. Its popover has
  **Update now**.

## Setting up Codex

Codex is optional. Install it and sign in:

```bash
npm i -g @openai/codex
codex login
```

The bridge looks for `codex` on `PATH`, or wherever `TGXCODE_CODEX_BIN` points. It's tested
against Codex 0.172.x through 0.174.x. Another version still runs, with an "untested" pill.
If Codex is installed but signed out, the quota popover says so, and a Codex session fails
to start with that reason.

To start a Codex session, flip the **Agent** switch in *Start a session* to Codex. The model
list changes to Codex's models.

## What differs

The app doesn't decide what to show based on which agent a session runs. Each session lists
what it can do, and a control the agent can't use is hidden. Today a Codex session:

- **can** do plans, questions, approvals, the send queue (a message sent mid-turn is steered
  into the running turn), Steer now (see
  [Sending, queueing and steering](Sending-Queueing-and-Steering#steer-now) for the one
  difference), images, fork and *Edit and branch* from an earlier turn, the
  session checklist, slash commands, schedules, orchestrator workers and the PR gate;
- **can't** take part in messages between live sessions (`@`-mentioning a running session),
  and has no scratchpad;
- **answers approvals with Codex's own choices** in place of Claude's "allow for the
  session";
- **can't be deleted from TGXCode**, because the transcript is Codex's own store. Archive it
  instead.

The **Subagents** editor is for Claude Code only.

Usage is measured differently, too:
- **Claude** spend is shown in **API-equivalent dollars**, its tokens at list price.
- **Codex** is never priced here. It's counted in **tokens**, and budgets for it are in
  tokens ([Usage, quota and budgets](Usage-Quota-and-Budgets)).
- **The Codex meter** in the quota popover shows whatever windows your Codex plan has,
  which needn't match Claude's five-hour and weekly ones.

## Mixing them

The two meet in a few places:
- **[Running several attempts](Running-Several-Attempts)** can give one attempt to Claude
  Opus, one to Claude Sonnet and one to Codex, then compare.
- **Orchestrators** can run workers on either agent.
- **The MCP servers page and the Skills page** list both agents' configuration side by side
  ([Skills, MCP, subagents, hooks and memory](Skills-MCP-Subagents-Hooks-and-Memory)).

## Go deeper

- [Claude Code and Codex](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/README.md#claude-code-and-codex) in the README: the overview.
- [`runtime` and `capabilities`](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#runtime-and-capabilities):
  the exact list of what each agent supports.
- [The Codex meter](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#runtimescodex--the-codex-meter).
- [The Codex design note](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/plans/23-codex.md):
  what's built and what's left.
