# Skills, MCP servers, subagents, hooks and memory

Claude Code and Codex are configured by a handful of files: MCP servers, subagents, skills,
hooks, settings and `CLAUDE.md`. TGXCode gives each one a page, so you can see what's in
force and change it without hunting through dotfiles.

**One rule for everything on this page: a change reaches the next session, not the ones
already running.** Both agents read their configuration when a session starts. To pick up a
change in a running session, press **Restart process** (the circular arrow in the
conversation header).

## MCP servers

![The MCP servers page](https://raw.githubusercontent.com/TheYearIsTwentyGX/TGXCode/main/docs/screenshots/mcp.png)

One page lists every MCP server that Claude Code and Codex load, grouped by where it's
defined: yours, the project's, or a plugin's. From there you can:
- **Check status** to see which servers start;
- switch a server **on or off per project**;
- edit or add a server, or **Import** one from pasted JSON.

**Gotcha:** secrets in a server's config are **masked** on the page, but the file itself still
holds them. A project's `.mcp.json` is usually checked in, so keep tokens out of it.

### When an MCP server asks you something

![An MCP server's form as a card above the composer](https://raw.githubusercontent.com/TheYearIsTwentyGX/TGXCode/main/docs/screenshots/elicitation.png)

An MCP server can stop mid-call to ask for input. This is called an *elicitation*. TGXCode
shows its form as a card, the way it shows a permission, so the call isn't silently
cancelled. A form too complex to draw is declined, and you're told.

## Subagents

![A subagent open in its editor](https://raw.githubusercontent.com/TheYearIsTwentyGX/TGXCode/main/docs/screenshots/subagents.png)

The Subagents page edits `.claude/agents`, yours or the project's, as a form with name,
description, tools, model and prompt. It's for Claude Code only. Codex has no subagent
files. A plugin's subagents are read-only: copy one to change
it. A deleted subagent goes to a trash folder, not into thin air.

While a session runs, its subagents appear as chips under the title. Click one to read its
transcript as it streams.

## Skills

The Skills page lists the skills each agent can load: yours, the project's, plugins' and the
built-in ones. It can edit, copy and delete them, and search for skills to **import** from a
repository. An import shows a preview first, which scores the skill's risk from its hooks,
pre-approved tools, scripts and binaries. One import can install into several places at
once: Claude Code, Codex or both, globally and in any number of projects. If any of those
places already has the skill, nothing is installed until you choose to replace it there.
Plugin and built-in skills are read-only, because their next update would overwrite an edit.

**Gotcha:** an imported skill is instructions a model will follow. Read it, not just its
score, before you install it.

## Hooks

The **Hooks** page shows what runs when, gathered from every settings file, plugin and skill,
with ready-made recipes to start from. Editing a hook asks you to **Review and save**. That
step lists exactly what will start and stop running before anything is written, because a
hook is a shell command that runs on every tool call.

## Claude Code's and Codex's settings

**Settings → Claude Code** edits Claude Code's own `settings.json`: yours, the project's
shared file and the project's local one. The administrator's managed file is shown read-only.

- **Every key is reachable.** Keys the page has no control for appear in *Also in these
  files*, and the **JSON** tab edits the file directly.
- **Permission lists add up** across files, so each file's rules are shown with where they
  came from.
- **A save never overwrites a change made behind your back.** Claude Code writes these files
  too, so if one changed since you opened it, the save is refused and you're shown both
  versions.

Codex's `config.toml` has its own group beside Claude's.

## Memory (`CLAUDE.md`, `AGENTS.md`)

Settings also edits the memory files: Claude Code's `CLAUDE.md`, yours and the open
project's, and Codex's `AGENTS.md`. Each editor has a **Preview** and an **Expand** button for
a full-height editor. Your file and the project's both apply at once, because the agent reads
both and joins them.

**Gotcha:** a running session holds the old text in its context until it ends.

## Go deeper

- [Settings and editors](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/README.md#settings-and-editors) in the README: the overview.
- [Claude Code's own settings](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#claude-codes-own-settings),
  including hooks
- [Claude Code's memory](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#claude-codes-memory)
- [Subagents are sessions too](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#subagents-are-sessions-too)
- In the API: [MCP servers](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#mcp-servers--apimcp-servers),
  [Subagents](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#subagents--apisubagents),
  [Skills](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#skills--apiskills)
- The design notes: [MCP and subagents](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/plans/25-mcp-and-subagents.md),
  [Skills](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/plans/24-skills.md)
