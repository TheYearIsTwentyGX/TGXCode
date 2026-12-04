# TGXCode

**A desktop console for the Claude Code and Codex sessions running on your machine.**

A terminal shows one agent at a time. Once you have several going, such as a refactor, a
review and a nightly job you forgot about, the question changes from *what is this agent
doing* to *which of these needs me*. TGXCode answers that one.

It lists every session on disk, renders each one as a readable conversation, and lets you
answer, steer and start work without a terminal. Sessions you started in a terminal show up
too, because TGXCode reads the same transcripts Claude Code writes. There's nothing to opt
into.

![A session open in TGXCode: the rail, the conversation with a diff, and the files it changed](https://raw.githubusercontent.com/TheYearIsTwentyGX/TGXCode/main/docs/screenshots/hero.png)

*Every picture in this wiki is made by `npm run screenshots` from invented projects.*

## Who it's for

People who run coding agents all day and want them to behave like a team, not a pile of
terminals. It runs on Linux, or on Windows with the sessions in WSL2. It's built for one
person's daily use and is opinionated about workflow.

## This wiki, and the other docs

This wiki is a **guide**: what each part of the app is for, when you'd reach for it, how to
use it, and the traps. When you need the exact rules, follow the links into the reference
documents, which stay the source of truth:

- [`docs/manual.md`](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md): everything the app does, at length, and why.
- [`docs/api.md`](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md): the bridge's HTTP API, written as a contract for other clients.
- [`docs/remote.md`](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/remote.md): reaching the bridge from a phone.

## Map

**Start here**
- [Installing](Installing): Linux, Windows with WSL2, updates.
- [Getting started](Getting-Started): your first session, the rail, the composer, the board.
- [Permissions, secrets and sudo](Permissions-Secrets-and-Sudo): answering an agent without a terminal.
- [Claude and Codex](Claude-and-Codex): the two agents, and how they differ here.

**Daily work**
- [Sending, queueing and steering](Sending-Queueing-and-Steering): talking to an agent that's busy.
- [Reviewing agent work](Reviewing-Agent-Work): what changed, comments on the diff, taking files back.
- [Dev servers and the preview](Dev-Servers-and-Preview): seeing the page an agent is building.
- [Worktrees](Worktrees): worktrees that come ready to build.
- [Pull requests](Pull-Requests): status, auto-fix, merge when ready.
- [Notifications, unread and snooze](Notifications-Unread-and-Snooze): hearing about what matters, and nothing else.

**Running many agents**
- [Orchestrators and workers](Orchestrators-and-Workers): sessions that hand each other work.
- [Running several attempts](Running-Several-Attempts): best of N.
- [Schedules and triggers](Schedules-and-Triggers): work that starts itself.
- [Usage, quota and budgets](Usage-Quota-and-Budgets): what it costs, and a ceiling on it.

**Setup and reference**
- [The phone](The-Phone): the Android app, push, remote access.
- [Skills, MCP, subagents, hooks and memory](Skills-MCP-Subagents-Hooks-and-Memory)
- [Keyboard shortcuts](Keyboard-Shortcuts)
- [The `tgx` command](The-tgx-Command)
- [Troubleshooting](Troubleshooting)
- [Contributing](Contributing)
