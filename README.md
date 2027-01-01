# TGXCode

**A desktop console for the coding agents running on your machine: Claude Code and Codex.**

Claude Code and Codex are terminal tools, and a terminal holds one session at a time.
Once you are running several — a refactor here, a review there, a nightly job you
started and forgot — the question stops being *what is this agent doing* and
becomes *which of these needs me*. TGXCode answers that one.

It lists every session on disk, renders each as a proper conversation with
syntax-highlighted code and collapsible tool calls, and lets you send messages
or start new work. Sessions you started in a terminal appear here too and stream
as they go — TGXCode reads the same transcripts the CLIs write, so there is
no separate world and nothing to opt into.

<p align="center">
  <img src="docs/screenshots/hero.png" width="900"
       alt="TGXCode: the session rail, a conversation with a diff open in the log, and the files the session changed alongside">
</p>
<p align="center"><sub>A session, opened from the rail: the conversation, an edit as a diff, and
everything it changed. <a href="#a-look-around">More pictures below</a> — all of them made from
invented projects.</sub></p>

> **Status.** Built for one person's daily use and run that way every day. It is
> opinionated about workflow, and it assumes Linux (or WSL2). Issues and patches
> welcome; treat the version number as decoration.

## Claude Code and Codex

The two run side by side: one rail, one board, one Start dialog with an **Agent**
switch, and the same cards for permissions, plans and questions. Claude Code is
required. Codex is optional; install it and sign in, and it is there:

```bash
npm i -g @openai/codex   # tested against 0.172–0.174; another version gets an "untested" pill, not a refusal
codex login
```

A Codex session gets the same queue, worktrees, schedules, orchestrator workers,
skills and PR review as a Claude one, and the quota pill shows its meter beside
Claude's. Codex spend is counted in tokens, not dollars, and the Subagents editor
is Claude Code's alone. How a Codex session differs is in
[`docs/manual.md`](docs/manual.md#codex-the-second-runtime), and the design in
[`docs/plans/23-codex.md`](docs/plans/23-codex.md).

---

## What it gives you

The short version, in the order you meet it. The full tour — every pane, every
setting, and the reasoning behind the ones that are not obvious — is in
**[`docs/manual.md`](docs/manual.md)**.

### Running agents

**Start it the way you want.** The Start dialog takes a directory, the agent,
model, effort and permission mode. It can put the session in a fresh worktree,
fill it from a saved template or one of the project's open GitHub issues, or hold
it back as a draft or a schedule. An issue's text goes in as quoted data, never as
instructions.

**Answers without a terminal.** Permission prompts, plans and multiple-choice
questions surface as cards. Approve a plan, approve it with a note, or send it
back with what to change — and pick the permission mode the work continues in.
An MCP server asking for input mid-call gets its form as a card too, not a silent
cancel. [Secrets](docs/manual.md#secrets) are asked for the same way, so the agent
never sees the value, and so is [`sudo`](docs/manual.md#approving-sudo), on an
orange card of its own: type the password, or save it and approve with a hold.

**New projects on request.** Ask an agent for a new workspace and it makes the
folder, git, a GitHub repo if you asked (private by default) and a session there
with its first prompt — after a card shows you every bit of it.
([More](docs/manual.md#an-agent-making-a-new-project))

**Formatting without remembering the marks.** **Aa** beside the box gives bold,
lists, quotes, links and code blocks, with the usual shortcuts, and your message
is drawn formatted in the transcript.
([More](docs/manual.md#formatting-the-message))

**A queue that reaches the turn at its next step.** Write while an agent is busy
and the message waits above the composer. The next time the agent runs a tool,
the turn reads it after that step, the way a terminal does. Reorder, edit or drop
anything still waiting, right up until the turn reads it.
([More](docs/manual.md#the-send-queue-holds-messages-back-on-purpose))
**Steer now** doesn't wait for a step: it interrupts the turn and sends your message
next, with the rest of the queue still behind it. Subagents and commands running in the
background carry on through a steer or a Stop and report later; the status line offers
*Stop them*. In Code Mode, sending or steering moves a subagent the script is waiting on
to the background, so you can talk to the agent without stopping it.
([More](docs/manual.md#steer-now-gets-a-message-in-front-of-the-agent-at-once))

**Send later** holds a message until an hour you pick, and an agent can ask to be
woken later itself, or once the usage limit resets.

### Keeping track

**A board instead of a pile.** Four columns over every session: what is blocked
on you, what is working, what has been suggested, and what has gone quiet. The
title bar counts what is waiting on a human, and `Alt+N` walks to the next one —
an ask first, then a turn you have not read. **Live** shows every running session,
with its asks answerable in place. Notifications are set per kind: never, in the
background, or always. Ask an agent to tell you when something finishes and it
sends a **requested notification** (`notify_user`), loud on the desktop and the
phone even with everything else switched off.

**Finished work tidies itself.** A session whose pull requests all merge or close
is *settled*: archived, with a note saying why, until a new message brings it
back. Any session can be snoozed until a time or until it needs you.
([More](docs/manual.md#finished-sessions-settle-and-any-session-can-be-snoozed))

**Temporary chats, for a question that needs no workspace.** Start one from the
arrow beside New session. It runs in an empty directory and deletes itself when
you leave it, or after a time you choose.
([More](docs/manual.md#temporary-chats-delete-themselves))

**Quota and cost, at a glance.** The quota pill shows Claude's 5-hour and weekly
windows and Codex's meter, with the pace you are on and when you would hit the
limit. Analytics gives tokens and API-equivalent cost by day, project, model and
session. Daily totals outlive Claude Code deleting old transcripts, so a 90-day
range is still whole. With more than one Claude or Codex account signed in, you pick
one per chat and see what each has left, and an orchestrator can pick one per worker.

### Reviewing their work

**What actually changed.** Per session: every file it touched, or only what the
latest turn did, with files to tick off as viewed. Per project: every directory
with uncommitted work and every open pull request, linked back to the session
that raised it. PR status — draft, approved, checks failing, conflicting, merged —
sits on the session title.

**Review the diff, then send it back.** Click a line in a session's diff, or drag
across several, and say what should change. The comments collect as chips and go
to the agent as one message, each citing its file and lines.

**Take the files back to before a turn.** Every turn TGXCode runs leaves a
snapshot of the working tree under hidden `refs/tgxcode/` refs, which never touch
your branch, index or stash and are never pushed. *Restore files to before this
turn* shows the diff first, flags files something else changed, and takes an undo
checkpoint before writing. *Restore and branch from here* goes on to Edit and
branch from that turn.

**Reviews you can act on.** The nightly pull-request review leaves a verdict chip
beside each PR, with *Fix this* and *Fix all*. The Reviews pane lists the code
reviews a session ran, with their findings.

**Dev servers, found not configured.** When a session brings a port up it appears
as a chip. One click shows its page — in the window's own
[browser preview](docs/manual.md#the-browser-preview), or in
[DevBrowser](https://github.com/TheYearIsTwentyGX/dev-browser) — and one more
stops the server.

### Worktrees

**Worktrees that arrive ready to build.** A worktree the app makes gets the
gitignored files your `.worktreeinclude` names (`.env` and friends), ten ports of
its own as `TGXCODE_WORKTREE_PORT`, and your `.tgxcode/worktree.json` setup
command, which the session's first message waits for. The janitor, on a project's
⋮ menu, removes the ones that are merged, clean and unused.
([More](docs/manual.md#worktrees-that-arrive-ready))

**Run it several ways, keep the best.** *Run 3 ways* starts one prompt on several
agents and models — Claude Opus, Claude Sonnet, Codex — each in its own worktree
from the same commit. **Compare** lays them side by side (state, lines changed,
cost, turns), and **Keep this one** archives the rest and removes their clean
worktrees, keeping the branches.
([More](docs/manual.md#run-it-several-ways-keep-the-best))

### Orchestration and tasks

**Work that hands itself on.** Sessions can see each other, message each other,
and pass work along with enough context to resume it. An agent that notices
something outside its brief files it as a suggested task with the prompt already
written, and you start it with one click. Tasks can wait on each other and say
what "done" means. ([More](docs/manual.md#suggested-follow-ups))

**Orchestrators.** Make a session an orchestrator and it spawns and steers worker
sessions toward a goal. Its page shows what needs you, the task queue, each
worker's stage, and the order their pull requests should merge in.
([More](docs/manual.md#and-they-can-hand-each-other-work))

### Automation

**Sessions on a clock, or on an event.** A schedule starts a session on a cron —
a nightly review of open pull requests, a catch-up on a branch's new commits — or
when a pull request is opened, readied, labelled or merged, or when something
calls its `/fire` URL. Its runs land in their own fold of the rail, and a
Deliveries list says what arrived and why it did or did not run.
([More](docs/manual.md#schedules-can-start-on-an-event))

**PR autopilot.** Turn on **Auto-fix** for a pull request and the session that
raised it is woken when checks fail, a review arrives or the branch conflicts, at
most three times. **Merge when ready** sits beside it.

**A ceiling on unattended spend.** Give a schedule, an orchestrator's workers or
any session a budget: API-equivalent dollars for Claude, tokens for Codex. Past it
the turn is stopped and you are told, on the phone too. On a subscription the
dollar figure is list price, not a bill. ([More](docs/manual.md#budgets-for-unattended-work))

**Scripts can drive it.** `bin/tgx` lists sessions, sends to one, starts one,
fires a schedule or raises a notification from a shell, with `--json` and exit
codes. ([Install it](#after-installing))

### The phone

**A phone, when you are not at the desk.** A native Android client speaks the
same API, and pairing is a link you copy or a QR code you scan from Settings. It
can watch, send, and answer permissions and plans; it deliberately cannot open a
terminal, stop the bridge, or run anything unsandboxed. **Push**, over ntfy or
UnifiedPush with no Firebase, says when something is waiting, and an ask then
waits ten minutes for you rather than being denied because no window was open.
A session's dev server opens on the phone too, as the real page, through the same
tunnel and behind its own per-port cookie.
([More](docs/manual.md#on-a-phone))

### Settings and editors

**Both CLIs' configuration, in place.** Settings covers the app, Claude Code's own
settings files, Codex's `config.toml`, and the memory files (`CLAUDE.md`,
`AGENTS.md`). Four pages of their own:

- **Hooks** — what runs when, from every settings file, plugin and skill, with
  ready-made recipes.
- **Skills** — Claude Code's and Codex's. Edit one, or import one behind a preview
  that scores its risk from its hooks, pre-approved tools, scripts and binaries, into
  either agent or both, globally and in any number of projects at once.
- **MCP servers** — every one either CLI loads (yours, the project's, the
  plugins'), with secrets masked, status on request, an on/off switch per project
  and Import from pasted JSON.
- **Subagents** — `.claude/agents` as a form: name, description, tools, model and
  prompt.

**Themes.** Graphite, the dark default; Paper, a light one; Midnight, true black
with a teal accent; Ember, warm browns with amber; or High contrast, black and
white with a line round every surface. Under Settings › Appearance, beside the
**layout**. In both, every section is a card of its own, and Changes, Reviews,
Suggested, Terminal and Preview open as cards beside the conversation. Cards, the
default, has the views along the top; the activity bar has them as icons down the
left, with a breadcrumb strip at the top of the conversation.

**Snippets, templates and project commands.** Canned messages with
`{{placeholders}}`, sessions kept for reuse, and the buttons a project declares in
`.tgxcode/commands.json`.

## A look around

Every picture here is made by `npm run screenshots` from two invented projects and
conversations that never happened — nothing of anyone's is in them. Click one for the
full size.

<table>
<tr>
<td width="50%" valign="top">
<a href="docs/screenshots/task-board.png"><img src="docs/screenshots/task-board.png" alt="The task board, in four columns"></a><br>
<sub><b>The board.</b> Needs you, Working, Suggested, Idle — everything outstanding, across every session.</sub>
</td>
<td width="50%" valign="top">
<a href="docs/screenshots/live-board.png"><img src="docs/screenshots/live-board.png" alt="The live board"></a><br>
<sub><b>Live.</b> Every session running right now, with the asks that are waiting on you.</sub>
</td>
</tr>
<tr>
<td valign="top">
<a href="docs/screenshots/approval.png"><img src="docs/screenshots/approval.png" alt="A permission card at the foot of a conversation"></a><br>
<sub><b>Answers without a terminal.</b> A permission as a card: Allow, Allow for the session, or Deny.</sub>
</td>
<td valign="top">
<a href="docs/screenshots/orchestrator.png"><img src="docs/screenshots/orchestrator.png" alt="An orchestrator's page"></a><br>
<sub><b>Orchestrators.</b> A goal, what needs you, the task queue with what each task waits on, the workers and the order their pull requests should merge in.</sub>
</td>
</tr>
<tr>
<td valign="top">
<a href="docs/screenshots/sudo-saved.png"><img src="docs/screenshots/sudo-saved.png" alt="An orange sudo card with Hold to approve"></a><br>
<sub><b>Sudo.</b> The exact command an agent's <code>sudo -A</code> will run, as root. With a saved password, approving is a one-second hold.</sub>
</td>
<td valign="top">
<a href="docs/screenshots/settings-sudo.png"><img src="docs/screenshots/settings-sudo.png" alt="Settings, Sudo: the saved password and the devices that can approve"></a><br>
<sub><b>A saved password, keyed to the device.</b> The bridge keeps only ciphertext; this window and a linked phone hold the keys, so an agent holding the token cannot approve.</sub>
</td>
</tr>
<tr>
<td valign="top">
<a href="docs/screenshots/composer-mention.png"><img src="docs/screenshots/composer-mention.png" alt="The @ menu open in the composer"></a><br>
<sub><b>The composer.</b> <code>@</code> tags a file in the session's directory, or another running session.</sub>
</td>
<td valign="top">
<a href="docs/screenshots/preview.png"><img src="docs/screenshots/preview.png" alt="A dev server's page in the browser preview"></a><br>
<sub><b>Dev servers.</b> A session's server becomes a chip; one click shows its page in the window.</sub>
</td>
</tr>
<tr>
<td valign="top">
<a href="docs/screenshots/dashboard.png"><img src="docs/screenshots/dashboard.png" alt="Uncommitted work and open pull requests, by project"></a><br>
<sub><b>What actually changed.</b> Uncommitted work and open pull requests, per project, with the session behind each.</sub>
</td>
<td valign="top">
<a href="docs/screenshots/images.png"><img src="docs/screenshots/images.png" alt="An image from a conversation, opened full size"></a><br>
<sub><b>Images.</b> Every picture in a conversation, once each — pasted by you or handed back by a tool.</sub>
</td>
</tr>
<tr>
<td valign="top">
<a href="docs/screenshots/diff-comments.png"><img src="docs/screenshots/diff-comments.png" alt="Review comments being written on a diff"></a><br>
<sub><b>Review comments.</b> Comment on lines of a diff and send them all to the agent as one message.</sub>
</td>
<td valign="top">
<a href="docs/screenshots/elicitation.png"><img src="docs/screenshots/elicitation.png" alt="An MCP server's form as a card above the composer"></a><br>
<sub><b>MCP input.</b> An MCP server asking for something mid-call gets a form, not a silent cancel.</sub>
</td>
</tr>
<tr>
<td valign="top">
<a href="docs/screenshots/mcp.png"><img src="docs/screenshots/mcp.png" alt="The MCP servers page"></a><br>
<sub><b>MCP servers.</b> Claude Code's and Codex's, by scope, with status, a per-project switch and secrets masked.</sub>
</td>
<td valign="top">
<a href="docs/screenshots/subagents.png"><img src="docs/screenshots/subagents.png" alt="A subagent open in its editor"></a><br>
<sub><b>Subagents.</b> <code>.claude/agents</code> as a form: description, tools, model and prompt.</sub>
</td>
</tr>
<tr>
<td valign="top">
<a href="docs/screenshots/new-session.png"><img src="docs/screenshots/new-session.png" alt="The Start a session dialog: directories on the left, the first message and its settings on the right"></a><br>
<sub><b>Starting one.</b> Where on the left; on the right the message, in the composer's own box, and how to start it: a worktree, several attempts, an orchestrator.</sub>
</td>
<td valign="top">
<a href="docs/screenshots/hero-paper.png"><img src="docs/screenshots/hero-paper.png" alt="A conversation and its diff in the light Paper theme"></a><br>
<sub><b>Paper.</b> The light theme, picked under Settings › Appearance alongside the dark default.</sub>
</td>
</tr>
<tr>
<td valign="top">
<a href="docs/screenshots/appearance.png"><img src="docs/screenshots/appearance.png" alt="Settings, Appearance: a card per theme, each drawn in its own colours"></a><br>
<sub><b>Appearance.</b> A card per theme, each drawn in that theme's own colours, and the two layouts under them.</sub>
</td>
<td valign="top">
<a href="docs/screenshots/hero-activity.png"><img src="docs/screenshots/hero-activity.png" alt="The activity layout: icons down the left, the sessions rail, the conversation with a breadcrumb strip, and the Changes card beside it"></a><br>
<sub><b>Activity bar.</b> The other layout: the same cards, with the views down the left.</sub>
</td>
</tr>
</table>

## How it fits together

```
   the shell                                Linux
   ┌───────────────────┐                    ┌──────────────────────────────┐
   │ TGXCode           │  HTTP + SSE        │ bridge  (node, no deps)      │
   │ (Electron)        │ ─────────────────► │   • indexes ~/.claude, Codex │
   │                   │  127.0.0.1:45888   │   • tails transcripts        │
   │ a window, and     │                    │   • runs `claude`, `codex`   │
   │ nothing else      │                    │   • serves web/              │
   └───────────────────┘                    └──────────┬───────────────────┘
            │                                          │
            │ starts on launch (bash, or wsl.exe)      │ spawns
            └──────────────────────────────────────────┤
                                                       ▼
   ┌───────────────────┐                    ┌──────────────────────────────┐
   │ DevBrowser        │ ◄───────────────── │ claude -p --input-format     │
   │ 127.0.0.1:45777   │  open tab :5006    │   stream-json …, or          │
   │                   │                    │ codex app-server             │
   └───────────────────┘                    └──────────────────────────────┘
```

It runs two ways: **on Linux**, where the app and the sessions share a machine,
and **on Windows**, where the window is a Windows executable and the sessions
live in WSL2. That works because WSL can run with `networkingMode=mirrored`, so
`127.0.0.1` is the same loopback on both sides — no port proxy, no firewall rule.
The arrow is the same HTTP either way, which is why there is one app and not two.

**The split matters more than the platform.** All the real work happens in the
**bridge**, a dependency-free Node process: it reads `~/.claude/projects` and
Codex's rollouts at native speed, spawns `claude` and `codex app-server` with the
right environment, and serves the UI. The **Electron shell** starts the bridge and
points a window at it, and adds only what a page cannot do for itself: raise the
window when you click a notification, draw the titlebar, update itself, and let
an agent drive the browser preview.

**Closing the window does not stop the bridge.** Running turns carry on, schedules
still fire and a phone can still connect; the next launch picks it up again. To stop
it, see [`docs/manual.md`](docs/manual.md) §Notes and limits.

Three things follow:

- **Editing `bridge/` or `web/` needs no rebuild.** Restart the app, or press
  Ctrl+R for UI-only changes. You rebuild only when `app/main.js` or
  `package.json` changes.
- **The UI works in any browser.** Run `npm run bridge` and open
  <http://127.0.0.1:45888>. A perfectly reasonable way to use TGXCode if you would
  rather not install a desktop shell at all.
- **The bridge barely knows which host it is on.** One module,
  `bridge/platform.js`, and two callers: what opens a file (`explorer.exe` or
  `xdg-open`), and where DevBrowser keeps its control-server file. Everything
  else — the pty, port ownership, process liveness — is plain Linux on both.

## Requirements

The bridge is dependency-free Node against a fairly plain Linux userland, and it
is specific about which parts it uses:

| | For |
|---|---|
| node | The bridge. `bridge/launch.sh` finds an nvm-managed one if it is not on `PATH`. |
| `claude` | The point. On `PATH`, or named by `TGXCODE_CLAUDE_BIN`. Sessions run as `claude -p`, which Anthropic's plan terms group with the Agent SDK for billing; see [`docs/manual.md`](docs/manual.md) §Notes and limits for what its help article said on 2026-11-30. |
| `codex` *(optional)* | Codex sessions. On `PATH`, or named by `TGXCODE_CODEX_BIN`, and signed in with `codex login`. Tested against 0.172.x through 0.174.x; see [`bridge/codex/README`](bridge/codex/README) for upgrading. |
| `bash` | `launch.sh`, the terminal pane, `restart-bridge.sh`. |
| `util-linux` — `script`, `stty` | The pty. There is no node-pty here and no native modules; `script(1)` *is* the terminal. |
| `iproute2` — `ss` | Which process holds a dev server's port. |
| `procps` — `ps` | The quota beacon. |
| `git`, `curl`, `python3` | Changes and diffs; the health check and restart script. |
| `xdg-utils` — `xdg-open` | Opening a file or folder, on a Linux host. |
| `gh` *(optional)* | Pull requests. |
| `tailscale` *(optional)* | Reaching the bridge from a phone — see [`docs/remote.md`](docs/remote.md). |

`/proc` is read directly for process liveness and a dev server's working
directory, so this wants **Linux specifically** rather than any Unix. On Windows,
add WSL2 with `networkingMode=mirrored`, and PowerShell for the build.

## Install

### A new machine, in one go

`scripts/setup.sh` does everything below, on WSL or plain Linux, skipping
whatever is already done — so it is also safe to rerun when something failed
half-way. Before there is a checkout:

```bash
curl -fsSL https://raw.githubusercontent.com/TheYearIsTwentyGX/TGXCode/main/scripts/setup.sh | bash
```

or `bash scripts/setup.sh` from inside one. `--dry-run` prints what it would do,
`--cron` and `--statusline` add the extras under [After installing](#after-installing),
and `--no-build` stops short of packaging. It clones to `~/TGXCode` unless `--dir`
says otherwise.

It finishes with what it cannot do for you: logging in to Claude Code, and, if
it touched `.wslconfig`, `wsl --shutdown` — which ends every WSL process,
including this one. Two choices it makes that the manual steps leave open:
Windows gets the plain Node package from `winget`, since nobody switches Node
versions on the side that only runs the packager — `--windows-node=nvm` installs
nvm-windows and a Node LTS through it instead; and if TGXCode is already
running it asks before building, because the installer closes it.

### Linux

```bash
git clone https://github.com/TheYearIsTwentyGX/TGXCode.git
cd TGXCode
npm run build       # installs devDependencies, then packages an AppImage into dist/
npm start           # run it
```

Or skip the shell entirely — `npm run bridge`, then open
<http://127.0.0.1:45888>. The UI is identical; what you give up is the window
raising itself when you click a notification.

### Without a checkout

A build can carry the bridge and a Node of its own. The machine it is installed on then
needs only WSL (on Windows), `claude` and the packages under
[Requirements](#requirements). Make one with `npm run release:local -- --feed <folder>
--no-checkout` for Windows or `npm run build -- --with-bundle` for Linux. *Settings →
Bridge* switches between that bridge and a checkout.
[`docs/manual.md`](docs/manual.md) §The bridge that comes with the app has the rest.

### Windows (WSL2), by hand

The bridge runs inside WSL and the window is a Windows Electron app, so there
are two machines' worth of setup. Starting from nothing but an Ubuntu distro
installed in WSL:

**1. Mirrored networking.** The window reaches the bridge on `127.0.0.1`, which
is only the same loopback on both sides when WSL mirrors the host's networking.
In `%USERPROFILE%\.wslconfig`:

```ini
[wsl2]
networkingMode=mirrored
dnsTunneling=true
autoProxy=true
firewall=true
```

then `wsl --shutdown` from PowerShell so the next start picks it up.

**2. Node on Windows as well.** Packaging happens Windows-side (below), so
`install.ps1` runs the *Windows* `npm install` and electron-builder. Node in WSL
alone is not enough to build; install the Windows LTS from nodejs.org (22.12 or
later, which Electron 45 and electron-builder 26 require).

**3. The userland, inside Ubuntu.** Most of the table under
[Requirements](#requirements) ships with Ubuntu already; `gh` usually does not:

```bash
sudo apt update
sudo apt install -y git curl python3 util-linux iproute2 procps xdg-utils gh
```

**4. Node in WSL.** nvm is fine — `bridge/launch.sh` finds it even from the
login shell the Windows app starts the bridge through, which never reads
`~/.bashrc`:

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/master/install.sh | bash
source ~/.bashrc && nvm install --lts
```

**5. Claude Code, logged in.** Install it, then run `claude` once to
authenticate. It has to be on `PATH`, or named by `TGXCODE_CLAUDE_BIN`. For Codex
as well, `npm i -g @openai/codex` and `codex login`.

**6. GitHub, logged in.** `gh auth login` — pull requests, the dashboard and
`npm run land` all go through it.

**7. Clone and build.** From WSL:

```bash
git clone https://github.com/TheYearIsTwentyGX/TGXCode.git
cd TGXCode
npm run build       # runs install.ps1 through powershell.exe
```

or, from PowerShell in the checkout, `.\install.ps1`. Either way it checks that
WSL can start the bridge (if that fails with "no node found", it is step 4),
stages the Electron shell into `%LOCALAPPDATA%\TGXCode-build`, downloads Electron
(~100 MB on the first run), packages it, and runs the installer. Packaging
happens Windows-side on purpose: electron-builder is slow and flaky over the
`\\wsl.localhost` share.

```powershell
.\install.ps1 -NoInstall                    # build the installer, don't run it
.\install.ps1 -BridgeDir '~/src/tgxcode' -Distro Ubuntu
```

**8. Launch TGXCode.** On its first run the bridge creates its API token at
`~/.local/share/tgxcode/token` and listens on 45888.

To try it before building anything, steps 1, 3–5 and 7's clone are enough:
`npm run bridge` in WSL, then open <http://127.0.0.1:45888> in a Windows browser.

The script bakes the bridge location into `app/config.json`. To change it later
without rebuilding, edit that file next to the installed executable, or create
one in `%APPDATA%\tgxcode\` (on Linux, `~/.config/tgxcode/`):

```json
{ "bridgeDir": "~/src/tgxcode", "distro": "Ubuntu" }
```

`distro` is read only on Windows; on Linux there is no relay for it to name.

### After installing

None of these are needed to use the app; each is something the repo cannot set
up for you.

- **The nightly restart.** A cron entry restarts the everyday bridge onto
  whatever code the checkout has. It lives in the machine's crontab, not the
  repo, so a new machine needs it written again (`crontab -e`), with the
  absolute path to your checkout:

  ```
  SHELL=/bin/bash
  MAILTO=""
  0 0 * * * /path/to/tgxcode/scripts/restart-bridge.sh >/tmp/bridge.log 2>&1
  ```

  [`docs/manual.md`](docs/manual.md) §Picking up new code covers how to tell
  whether it ran.
- **The quota status line.** `node scripts/install-quota-statusline.js` points
  `~/.claude/settings.json` at `scripts/quota-statusline.py`; it refuses to
  overwrite a status line you already have.
- **A phone.** Tailscale, then [`docs/remote.md`](docs/remote.md).
- **The `tgx` command.** `bin/tgx` drives the app from a shell: `tgx sessions`,
  `tgx send <id> "…"`, `tgx new --cwd . "…"`, `tgx fire <schedule>`,
  `tgx notify "…"`, `tgx open <id>`, with `--json` and exit codes for scripts. To put
  it on your PATH, link it into a directory that is already there, for example
  `ln -s "$PWD/bin/tgx" ~/.local/bin/tgx` from the checkout. `tgx --help` lists the
  rest, and [`docs/manual.md`](docs/manual.md) §The `tgx` command covers it.

**Moving from another machine?** What is yours rather than the repo's lives in
three places — copy them across before the first launch:

| | |
|---|---|
| `~/.tgxcode/` | Settings, and the spinner's verbs |
| `~/.local/share/tgxcode/` | Schedules, snippets, drafts, the API token and the rest of the bridge's state — everything but the `host-*.sock` sockets, and `app/`, which the app fills in again |
| `~/.claude/projects/` | Claude Code's transcripts |
| `~/.codex/sessions/` | Codex's, if you use it (`$CODEX_HOME/sessions`) |

## Getting around

| | |
|---|---|
| **Left rail** | Every session on disk, Claude and Codex alike, grouped by project and sorted by when *you* last wrote. A dot marks a turn you have not read; *Hide finished* drops sessions whose PRs have all landed. |
| **Conversation** | Your turns and the agent's, with a collapsible block per tool call; edits render as diffs. Side panes hold what it changed, its checklist, its reviews and its images. |
| **Boards** | Tasks, Live, Dashboard, History, Drafts, Schedules, Settings and Analytics, on `Ctrl+2`–`Ctrl+9`; `Ctrl+1` is back to the conversation. |
| **Composer** | Sends to the session, resuming it in place. `/` completes commands and skills; `@` tags a file or another running session. |
| **Command palette** | `Ctrl+K` — sessions, views and actions in one fuzzy list. |

Shortcuts: `Enter` send, `Ctrl+Shift+K` filter the rail, `Ctrl+Shift+F` search
every transcript, `Ctrl+F` find, `Ctrl+N` new session, ``Ctrl+` `` terminal,
`Ctrl+P` / `Ctrl+M` cycle permission mode and model, `Alt+↑` / `Alt+↓` the
previous or next session, `Alt+PgUp` / `Alt+PgDn` your previous or next message,
`Alt+N` the next session needing you, `Esc` back out. Nearly all are rebindable
in Settings.

## Documentation

| | |
|---|---|
| [`docs/manual.md`](docs/manual.md) | Everything the app does, at length |
| [`docs/api.md`](docs/api.md) | The bridge API, written as a contract for other clients |
| [`docs/remote.md`](docs/remote.md) | Reaching the bridge from a phone, and the local/remote split |
| [`docs/plans/`](docs/plans) | The design notes features were built from |
| [`docs/codex-schema/`](docs/codex-schema) | The `codex app-server` schema `bridge/codex/` was written against, one directory per tested version |
| [`docs/vendoring.md`](docs/vendoring.md) | How a browser library gets into `web/vendor/` without a dependency or a build step, and the rules for Preact UI |
| [`docs/screenshots/`](docs/screenshots) | The pictures in this README, regenerated by `npm run screenshots` |
| [The wiki](https://github.com/TheYearIsTwentyGX/TGXCode/wiki) | A task-by-task guide that links into the documents above for depth. Written in [`docs/wiki/`](docs/wiki) and published with `npm run wiki:publish` |
| [`CLAUDE.md`](CLAUDE.md) | Working on this codebase, with or without an agent |

## Development

| | |
|---|---|
| `npm start` | Launch the app. It starts its own bridge on 45888. |
| `npm run dev` | A **separate** instance on 45899 plus its own window — for working on TGXCode without disturbing the one you use. |
| `npm run dev:headless` | The same, bridge only. The fastest loop for UI work: edit `web/`, hit refresh. |
| `npm run bridge` | The bridge in the foreground on 45888. |
| `npm test` | Starts a bridge on a free port, runs everything, stops it. `npm test -- 45901` uses one you already have. `npm test -- --bundle` packages the bridge as the installer ships it and runs the live tests against that. |
| `npm run restart` | Restart the everyday bridge to pick up new code. Turns in the session host survive it; refuses only while a turn is running outside the host. |
| `npm run land` | From a worktree: merge its pull request, delete the remote branch (not `main`/`staging`; `-- --keep-branch` to keep it), fast-forward the main checkout, and restart the everyday bridge if the merge touched `bridge/`. `-- --status` / `-- --dry-run` to look first. |
| `npm run screenshots` | Regenerate `docs/screenshots/` — the README's pictures — from invented demo data on a bridge of its own. Needs Playwright, which is deliberately not a dependency; see [`docs/manual.md`](docs/manual.md) §Screenshots. |
| `npm run build` | Package the app — electron-builder on Linux, `install.ps1` from WSL. |
| `npm run release:local` | Build a shell update for the installed app to pick up; closes nothing. See docs/manual.md §Updating the desktop app. |
| `npm run release:github` | Publish the shell as a GitHub release, the feed the app reads under *GitHub releases*. The user runs it; agents only with the user's approval. `--dry-run` says what it would do. |

Two rules worth knowing before you send a patch:

- **`dependencies` is empty and stays empty.** The bridge uses Node built-ins
  only. `web/vendor/` holds prebuilt, committed bundles (xterm, diff2html,
  Preact, a QR encoder) fetched with `npm pack` — never an `npm install`. A bundler would turn
  `web/app.js` into a build artifact and put a build step between every UI edit
  and a refresh, which is the loop worth protecting.
- **`docs/api.md` is a contract.** A second client — the Android app — reads it
  and cannot read the code. If a change moves the wire surface, that document
  changes in the same commit.

[`CLAUDE.md`](CLAUDE.md) has the rest, including why there are two ports.

### Layout

| Path | |
|---|---|
| `bridge/server.js` | HTTP, the gate every request passes (origin, host, client header, token, `remoteRefusal`), the order the route modules are asked in, static files, and the wiring that hands the modules below their instances |
| `bridge/http.js` | The plumbing every route shares: a JSON reply, a JSON or binary body, and the `NEXT` a route module returns for a request that is not its own |
| `bridge/routes/events.js` | `/api/events` and `/api/subscribe`, and the polled `/api/peers`, `/api/overview`, `/api/taskboard` |
| `bridge/routes/bridge.js` | The process itself: health, restart, the installed Claude Code and updating it, the installed Codex (`/api/codex-version`), `/api/pairing` |
| `bridge/routes/settings.js` | `/api/prefs`, `/api/keymap`, `/api/models`, `/api/spinner/groups`, Claude Code's own settings, both CLIs' memory files, and Codex's settings and hooks |
| `bridge/routes/notifications.js` | The notification history, marking it read, clearing it; `GET /api/attention` and Mark unread |
| `bridge/routes/push.js` | `/api/push*`: the push endpoints (list, register, remove, test); narrower for a remote caller |
| `bridge/routes/digest.js` | `GET /api/digest` — gathers the inputs for bridge/digest.js |
| `bridge/routes/sessions.js` | Sessions as a collection: listing, `addressable`, starting one, `/api/slash-commands`, `/api/file-search`. Asked before `session.js`, which is load-bearing |
| `bridge/routes/suggestions.js` | Suggested follow-ups across every session, and taking one up |
| `bridge/routes/drafts.js` | `/api/drafts`, and the validation a draft shares with a create |
| `bridge/routes/orchestrators.js` | `/api/sessions/:id/orchestrator…` — an orchestrator's payload, role, settings, inbox, Resume, moving it (Move to main checkout, Move to…, a move queued for the end of its turn) and the answers to its brief's decisions, handing it a task (a draft or the Start dialog's fields) and taking one back, and the routes its MCP tools call — plus a worker's `/api/sessions/:id/report` and `GET /api/orchestrators`, the picker's list |
| `bridge/routes/later.js` | `/api/later`, and the wire shape and validation `POST /api/sessions/:id/later` shares |
| `bridge/routes/snippets.js` | `/api/snippets` and `/api/snippet-groups` |
| `bridge/routes/skills.js` | `/api/skills` — the Skills page's list, files, create, copy, delete, search and import. Local callers only |
| `bridge/routes/mcp-servers.js` | `/api/mcp-servers` — the MCP page's lists, status, add, edit, remove, switch and import. Local callers only |
| `bridge/routes/subagents.js` | `/api/subagents` — the Subagents page's list, file, create, edit, copy and delete. Local callers only |
| `bridge/routes/templates.js` | `/api/templates`, validated through drafts' `draftFields`, and `resolve`, which fills a template's placeholders |
| `bridge/routes/schedules.js` | `/api/schedules`: the store, Run now, an event trigger's deliveries, and `/fire` |
| `bridge/routes/dashboard.js` | `/api/dashboard`, `/api/prs` and `/api/pr-owners` |
| `bridge/routes/analytics.js` | `/api/analytics` and `/api/analytics/sessions/:id` |
| `bridge/routes/search.js` | `/api/search` — full text across every transcript, with the same test/temp filtering as the list |
| `bridge/routes/github.js` | `/api/github/*`: account, templates, teams, repo state, name check, publish; repos, resolve, clone-target, clone; issues |
| `bridge/routes/worktrees.js` | `/api/worktrees*`: the worktree janitor's listing, a worktree's prep and Run setup, and the removal and setup refused to remote callers |
| `bridge/routes/attempts.js` | `/api/attempts*`: comparing the attempts of a prompt run several ways, and keeping one, which archives the others and can remove their worktrees through the janitor |
| `bridge/routes/autopilot.js` | `/api/autopilot` (PR autopilot's toggle and state) and `/api/autopilot/merge` (Merge when ready) |
| `bridge/routes/pr-reviews.js` | `/api/pr-review` (the nightly review's findings) and `/api/pr-review/fix` (a session on the PR's branch to fix them) |
| `bridge/routes/accounts.js` | `/api/accounts`: listing, signing in to, renaming and removing Claude and Codex accounts |
| `bridge/routes/quota.js` | `/api/quota` and refreshing it |
| `bridge/routes/session.js` | One session's conversation: read, delete, send, later, wake, handoff, stop, queue, permission, flags, budget, attachments, suggestions, tasks, subagents, images |
| `bridge/routes/checkpoints.js` | A session's file checkpoints: the list, a restore's preview, and the restore (local only) |
| `bridge/routes/session-workspace.js` | One session's directory: dev servers, changes, diff, pull requests, reveal, open-file, its terminal, and the code reviews it ran |
| `bridge/routes/commands.js` | A project's commands, their runs, and the editor's view of the files that declare them |
| `bridge/routes/terminals.js` | A terminal pane's stream, input, size and close — all refused remotely |
| `bridge/routes/machine.js` | Dev servers, DevBrowser and Wispr Flow — the machine outside the app |
| `bridge/routes/preview.js` | `/api/preview/*` (local only): a window registers the shell's CDP endpoint, and `open_in_preview` waits for a window to open the page or ask the user |
| `bridge/routes/phone-installs.js` | `/api/phone-installs*`: filing an APK (local only), the list, the download with `Range`, the phone's status reports and progress heartbeats, cancel, retry |
| `bridge/routes/sudo.js` | `/api/sudo*`: the askpass helper's held-open ask (session key, not the token; local only), the list, a typed answer (local only, optionally remembered), approve with a device key (`X-TGXCode-Sudo-Device`; remote only for a linked phone with `sudo.allowRemote`), deny, saving and forgetting devices, and linking a phone with a one-time code. Wrong device keys are counted, logged by id and count, and lock the device |
| `bridge/routes/secrets.js` | `/api/secrets*`: names (open), the agent's held-open ask, the answer, set, delete and reveal (local only), deny (open), the wrapper's token-auth'd fetch, and typing one into the preview: which sites, the ask and the relay's fetch (local only) |
| `bridge/routes/projects.js` | `/api/projects/*`: create_project's held-open ask (local only), the card's approve (open, except a public repository) and deny (open), the open asks, and a dry run of the path rules (local only) |
| `bridge/routes/files.js` | `/api/fs`, `mkdir`, `open`, `/api/attachments`, and the attachment helpers the session routes share |
| `bridge/events.js` | The `/api/events` stream: connections, the fan-out, the live board's and task board's ticks, transcript follows, the peer list |
| `bridge/viewers.js` | A polling client's viewer lease (`X-TGXCode-Viewer`), so dropping the stream for polling does not auto-deny its asks |
| `bridge/pairing.js` | `/pair` and `/pair/forget` — a pasted link becoming a cookie |
| `bridge/config.js` | Paths, ports, allowed roots — every constant with a reason attached, and the two containment checks that decide whether a path is one a caller may name |
| `bridge/dashboard.js` | Uncommitted changes and open PRs, per project |
| `bridge/git.js` | Every question the bridge asks git about a directory, cached once for all of them |
| `bridge/worktree.js` | Making `.claude/worktrees/<name>` on `worktree-<name>` for a session about to start in it — under the main checkout, never nested, never reused, never removed here (the janitor, below, is the exception) — and finding or checking out a worktree on an existing branch, for fixing a PR |
| `bridge/worktree-prep.js` | Making a new worktree ready to build: `.worktreeinclude` files, a port block, and the project's approved setup command (`.tgxcode/worktree.json`), with the session's first message held until setup ends; cleanup before removal; the approval-by-hash gate |
| `bridge/worktree-include.js` | Copying the gitignored files a repository's `.worktreeinclude` names into a new worktree — git does the matching; never overwrites, never follows a symlink out, bounded |
| `bridge/session-notes.js` | System rows the bridge adds to a conversation that the transcript does not hold (a worktree's setup result), laid back in on every read |
| `bridge/worktrees.js` | The worktree janitor: every worktree of a project with its PR, status and sessions, and the user-initiated removal of the ones that are clean, pushed, merged or closed, and unused, judged again at the moment of removal |
| `bridge/attempts.js` | Groups of sessions started on one prompt several ways, each in its own worktree from one commit, and which one was kept. The janitor asks it which worktrees are superseded attempts |
| `bridge/restart.js` | Pulling this checkout and handing over to `scripts/restart-bridge.sh` — the one mutating git call |
| `bridge/npx.js` | How to run `npx`: the machine's from a checkout, the npm that shipped with the bridge from a bundle |
| `bridge/checkpoints.js` | File checkpoints: the working tree snapshotted under hidden `refs/tgxcode/` refs before and after each turn, restored with an undo checkpoint first, and pruned |
| `bridge/changes.js` | What a session changed, out of its transcript and its subagents' |
| `bridge/scratchpad.js` | A session's scratchpad directories under `/tmp/claude-<uid>/` (one per worktree it entered), listed and read with containment |
| `bridge/pulls.js` | Everything this app asks GitHub about a pull request, what its status *is*, and the review it leaves behind |
| `bridge/github-clone.js` | Cloning an existing repository: reading `owner/repo` / `owner\repo` / URL forms, the logged-in account's repo list, resolving with `gh repo view`, destination checks, `gh repo clone` |
| `bridge/projects.js` | A new project an agent was asked for: the path rules (roots, realpath, new or empty, not nested), seed-file caps, the mode cap, making it (mkdir -p, files, git or `github.publish`, the session) and the card's ask store |
| `bridge/github.js` | Publishing a directory to GitHub: who gh is logged in as, `git init`, starter files, a first commit, `gh repo create --source --push` and `gh repo edit` |
| `bridge/github-issues.js` | A directory's open GitHub issues, and one issue as a first message (its text wrapped as data) and a worktree name |
| `bridge/pr-store.js` | When to ask, and last time's answer kept on disk — so no route ever waits on GitHub. Two lists of a repository, diffed, are the pull request events schedule triggers fire on |
| `bridge/pr-refresh.js` | The clock that fills it: one pass over the repositories in play, and `prs-changed` when the answer moved |
| `bridge/pr-reviews.js` | The nightly review read back: from the gate session's transcript, else the PR comment off the refresher's clock, parsed into findings |
| `bridge/code-reviews.js` | The code reviews a session ran: the skill runs whose skill is a configured review type, with target, verdict and findings (a fork's ReportFindings, a JSON block, or the review's text) |
| `bridge/pr-autopilot.js` | PR autopilot: when an armed PR's checks fail, a review lands or it conflicts, a framed `later` row wakes the session that raised it; the attempt cap, the stop conditions, the `test` rule and `gh pr merge --auto` |
| `bridge/pr-owners.js` | The way back: which conversation raised each PR, keyed `owner/name#N` — `GET /api/pr-owners` |
| `bridge/overview.js` | The live board: what every session is doing right now |
| `bridge/taskboard.js` | The task board: everything outstanding, in a column per state |
| `bridge/sessions.js` | The session index — incremental, cached, watched |
| `bridge/registry.js` | Which sessions have a process, from Claude Code's own registry |
| `bridge/turn-index.js` | Per-session index of turns, plans and questions with byte offsets, so a long session opens from its end |
| `bridge/image-index.js` | Per-session index of every image in a conversation — yours and the tools', the session's and its subagents' — deduplicated by the sha256 of its bytes, read incrementally and cached, with where each one appeared; the Images pane is drawn from it |
| `bridge/skill-runs.js` | Per-session index of every skill, slash command and subagent run — start, end, result text — that the Reviews pane is filtered from |
| `bridge/spend-index.js` | Tokens and API-equivalent cost per session, project and day, read incrementally from `message.usage` and cached; Codex sessions in tokens only, from their rollouts, kept apart |
| `bridge/spend-history.js` | Closed days frozen per transcript in `STATE_DIR/spend-history.json`, so spend survives Claude Code deleting old transcripts; merged between bridges, read only for files that are gone |
| `bridge/budget.js` | Per-session spending caps for unattended work (`STATE_DIR/budgets.json`): API-equivalent USD for Claude, tokens for Codex; checked as spend is re-read, soft-stops the turn and files one notice per trip |
| `bridge/tool-name.js` | A tool's name as a person reads it, for strings the bridge composes (the activity line, approval and notification text); the same function as `web/tool-name.js`, and `test/tool-name.test.js` fails if they disagree |
| `bridge/pricing.js` | API list prices per model, and the cost of one message's usage |
| `bridge/search-index.js` | Per-session full-text index of what you and Claude said (and, clipped, tool calls), built incrementally like the turn index and in the background a slice at a time; the query and its snippets |
| `bridge/transcript.js` | What the bridge imports to read a transcript: re-exports the Claude reader and the modules below, and `readerFor(runtime)` picks a reader |
| `bridge/runtimes/claude/transcript.js` | The Claude transcript reader: `.jsonl` → session-list metadata (`scanMeta`) and render events (`buildEvents`); pairs tool calls with results; reads subagent transcripts |
| `bridge/runtimes/codex/transcript.js` | The Codex rollout reader: `$CODEX_HOME/sessions/**/rollout-*.jsonl` (and `.jsonl.zst`) → the same metadata and the same event kinds, with the harness's own messages stripped and a fork's inherited history read out of its parent |
| `bridge/runtimes/codex/tools.js` | Codex's tool names as the same tables: `plan` and `request_user_input` are asks, `apply_patch` edits files |
| `bridge/places.js` | Which checkout or worktree a directory is, and its branch — read off the disk, for a session of any runtime |
| `bridge/envelopes.js` | The wrappers the bridge writes into a turn (handoff, orchestrator nudge and message, attached-files note), both halves of each |
| `bridge/jsonl.js` | Reading a JSONL file that is still being written |
| `bridge/tasks.js` | A session's own task list — the items, and how far through them it is |
| `bridge/attachments.js` | Files pasted into the composer — where they land, and out of git |
| `bridge/memo.js` | Small notes the UI keeps against a session |
| `bridge/minted.js` | Waiting for a runtime that names its own sessions (Codex) to say the id, so a draft's Start, a schedule's run and an orchestrator's worker are labelled and remembered under it |
| `bridge/runner.js` | One agent process per active conversation: the queue and `inFlight`, approval cards, the stall clock, eviction, host notes and adoption. Everything about the CLI itself goes through its runtime's process adapter |
| `bridge/runtimes/index.js` | The runtimes a session can run on (`claude`, `codex`) and any it can only be read on (none, since Phase 3): each one's process adapter, transcript reader, tool tables, the `capabilities` clients hide controls by, and what the rest of the bridge used to branch on `'codex'` for (budget unit, modes, model list, slash palette, which files are its own). `GET /api/runtimes` serves it |
| `bridge/runtimes/claude/process.js` | The Claude process adapter — argv, the line a turn is written as, stream-json read into busy/idle/tool/ask events, the control verbs, exit classification. Its header is the contract another runtime's adapter implements |
| `bridge/runtimes/codex/process.js` | The Codex process adapter over `codex app-server`: the gated handshake (`initialize`, `account/read`, `thread/start` or `thread/resume`), turns as `turn/start` and `turn/steer` with the permission mode's three settings on each, approvals with Codex's own decisions, both question mechanisms, plan mode's `plan` item as a follow-up card, `localImage` attachments, interrupt, exit classification |
| `bridge/runtimes/claude/tools.js` | Claude Code's tool names as tables: which are plans and questions, which edit files, which are always allowed, and what to call one in progress |
| `bridge/codex/` | Talking to Codex: a JSON-RPC 2.0 client for `codex app-server` (`rpc.js`), the spawn and handshake (`client.js`), and the method lists and tested version range (`protocol.js`) — Phase 0 of docs/plans/23-codex.md. A conversation's app-server is the runner's (`bridge/runtimes/codex/process.js`); `client.js` serves an app-server outside one. Its README says which Codex it was tested against and how to upgrade; the schema it was written from is in `docs/codex-schema/` |
| `bridge/codex/models.js` | `GET /api/models?runtime=codex`: Codex's `model/list`, asked of a short-lived app-server and cached, so no Codex model is ever written down |
| `bridge/codex/plan.js` | Codex's checklist (`update_plan`) read out of its on-disk forms — on 0.172.0 and 0.174.0 only the code-mode `exec` script that called it — as TodoWrite's list, so the checklist panel and the boards take it unchanged |
| `bridge/codex/skills.js` | The slash palette for a Codex session: `skills/list` asked of a short-lived app-server per directory and cached, and the lookup that turns a chosen `/name` into Codex's skill input |
| `bridge/codex/items.js` | Codex's thread items as tool events — one table of item kinds, with the rollout's on-disk form (PascalCase, snake_case, `file://` cwd) translated to the wire's in front of it, so the rollout reader and the live adapter share it |
| `bridge/host.js` | The session host: owns `claude`'s pipes so a turn outlives a bridge restart. A dumb relay, on purpose |
| `bridge/host-client.js` | The bridge's side of it — a hosted `claude` dressed as a ChildProcess, or a plain spawn when there is no host |
| `bridge/terminal.js` | The pty, out of `script(1)` — a shell to type into, or a declared command |
| `bridge/commands.js` | What a project declares in `.tgxcode/` — the two files, the merge between them, and the editor that writes them back |
| `bridge/runs.js` | Running those commands, and keeping the record |
| `bridge/ports.js` | Finding a port that is free *and* unclaimed, holding it, and remembering it |
| `bridge/devservers.js` | Port detection, ranking, and stopping a server |
| `bridge/devbrowser.js` | DevBrowser control client |
| `bridge/explorer.js` | Opens a directory in the host's file manager, a file in whatever the host opens it with, and knows what it will not launch |
| `bridge/wispr.js` | Presses a Wispr Flow transform's chord on the Windows desktop through PowerShell's SendInput, and the chord grammar `wispr.transforms` is written in |
| `bridge/platform.js` | Whether there is a Windows on the other side of this bridge, and the env var that lets a test pretend otherwise |
| `bridge/notifications.js` | The notification log, what is worth raising, and what you have already read, unread turns and Mark unread included |
| `bridge/requested.js` | Requested notifications (`notify_user`): the rate limit and dedupe, and the one armed for a turn's end, kept on disk |
| `bridge/notify-rules.js` | The notification categories (`notifications` in settings): one level per event — never, background or always — for the toast, the log's `loud` and push alike |
| `bridge/attention.js` | Who is waiting on you: pending asks, then unread turns, each oldest first (`GET /api/attention`) |
| `bridge/quota-pace.js` | Pace and time to limit for each usage window, from the official percentages smoothed over a small in-memory ring (an estimate) |
| `bridge/push.js` | Push to a phone: ntfy and UnifiedPush endpoints, what a push says at each content level, RFC 8291 encryption, quiet backoff, the private-address guard, and how long an unattended ask is held (`holdMs`) |
| `bridge/digest.js` | "While you were away": what happened since a time the client names, assembled from stores the bridge already keeps (pure) |
| `bridge/accounts.js` | The Claude and Codex accounts sessions can run on, and which one each does |
| `bridge/account-homes.js` | An added account's directory: its own login, everything else linked to the default home, and the environment that selects it |
| `bridge/account-login.js` | Signing in to an account: runs the CLI's own sign-in, passes its address on, and takes the answer when the last page did not open |
| `bridge/account-quota.js` | What is left of each account's quota: a meter per added account, and every reading filed under the account it came from |
| `bridge/runtimes/claude/client.js` | A `claude` the bridge starts to ask one thing of an account, without a turn |
| `bridge/flags.js` | Pinned, archived and test state, snoozes, and why the app archived a session |
| `bridge/settle.js` | Auto-settle (archive on a merged or closed PR, or after N idle days) and snooze: when each happens, and what wakes a session |
| `bridge/brief.js` | The agent brief: the short pre-prompt every session is given, the sections `tgxcode_guide` reads, the `{{#if}}` syntax, and gating both on the session's settings, project and role |
| `bridge/prefs.js` | Settings from `~/.tgxcode/` and from the project — which file each one came from, and which one a save goes to |
| `bridge/claude-config.js` | Claude Code's *own* settings files — the chain, what each one says, and the preconditions on writing somebody else's format |
| `bridge/claude-version.js` | Installed Claude Code against the registry, and which live sessions are on an older binary |
| `bridge/codex/version.js` | The same for Codex (`GET /api/codex-version`), plus whether it is inside the tested range. No updater: it says how |
| `bridge/codex/review.js` | The PR gate on Codex: the `custom` target's instructions for one pull request's range, and Codex's `[P0]`–`[P3]` findings mapped to the gate's `VERDICT:` (from the text live, from the rollout's `review_output` after) |
| `bridge/codex/quota.js` | The Codex meter (`runtimes.codex` on `GET /api/quota`) and whether Codex is signed in: `account/read` and `account/rateLimits/read` from a short-lived app-server, with live conversations' pushes merged over them |
| `bridge/claude-schema.js` | Which of Claude Code's keys this app has a control for, and what happens to the ones it does not |
| `bridge/codex-schema.js` | The same for Codex's `config.toml`: the few keys and `[features]` flags worth a control, and the closed set of what may be written |
| `bridge/codex-config.js` | `GET`/`PUT /api/codex-config` and its `hooks`: Codex's settings and hooks, read and written through a short-lived app-server so no TOML is parsed here |
| `bridge/codex/hook-log.js` | Codex hooks that failed or blocked, which Codex records nowhere: kept per thread and laid back into the transcript as `system` rows |
| `bridge/claude-docs.js` | The memory files, `CLAUDE.md` and `AGENTS.md` — which one a kind and scope mean, and reading and writing it whole |
| `bridge/hook-scripts.js` | The scripts hooks run — which paths the Hooks page may open, and writing one whole without losing its executable bit |
| `bridge/hook-sources.js` | Hooks from outside the settings files — enabled plugins' `hooks.json`, and skills and agents with `hooks:` frontmatter |
| `bridge/skills.js` | Every skill on disk for Claude Code and Codex — the roots, which are read-only and why, and reading, writing, creating, copying and trashing one |
| `bridge/mcp-servers.js` | Every MCP server Claude Code and Codex load — read from `~/.claude.json`, `.mcp.json`, plugins and Codex's `config/read`, written through `claude mcp` and Codex's `config/value/write`, masked on the way out, health from `claude mcp list` |
| `bridge/subagents.js` | Claude Code's `.claude/agents/*.md` — roots, reading, a frontmatter edit that rewrites only the keys that changed, create, copy, trash |
| `bridge/elicitation.js` | An MCP server's request for input as an ask: both runtimes' requests flattened to fields, and an answer checked against them |
| `bridge/temp-chats.js` | Temporary chats: the record beside each one, when it goes, and the checks made before anything of it is removed |
| `bridge/delete-session.js` | Hard-deleting a session and what the bridge keeps about it, for `DELETE /api/sessions/:id` and for a temporary chat that is up |
| `bridge/trash.js` | Moving a skill, subagent or removed MCP entry into a trash directory under the cache instead of deleting it |
| `bridge/skill-import.js` | Importing a skill: `npx skills find` parsed into results, a source fetched into staging, the hashed preview manifest, and an install that refuses unless the staged bytes are still what was shown, and refuses a red skill without `confirmedRisk` |
| `bridge/skill-safety.js` | The 0–100 safety score of a skill being imported, from its hooks, pre-approved tools, scripts, binaries and size, with the weights in its header |
| `bridge/jsonfile.js` | Reading and writing one small JSON file: the size cap, the BOM, the atomic write, the stamp |
| `bridge/keymap.js` | The shortcuts that may be rebound, and the grammar for writing one down |
| `bridge/models.js` | The models and effort levels every picker offers, with a line on when each fits — the one list the composer, the Start dialog, the orchestrator settings and `spawn_worker` read (`GET /api/models`, and the `tgx-models` `<meta>` tag) |
| `bridge/spinner.js` | What a turn in progress calls itself, out of `~/.tgxcode/verbs/` |
| `bridge/given-answers.js` | The answers the bridge gave a question, laid on its call on every read until the transcript has them: a Code Mode script's call has none on disk until the script ends |
| `bridge/script-watch.js` | Whether a busy Code Mode session's script is running, read from its transcript (the stream never shows the script), for `Running script…`; and the auto-mode refusal a hook-changed call causes |
| `bridge/spinner-verbs.json` | The verb catalogue, and the seed for that directory |
| `bridge/suggestions.js` | What you did about a suggested follow-up |
| `bridge/task-deps.js` | Which suggested tasks wait on which: readiness, cycles, and the prompt a started task gets with its acceptance checklist |
| `bridge/drafts.js` | Sessions set up but not started — a create call, held back |
| `bridge/later.js` | Messages delivered to a session at a time you picked — a send, held back |
| `bridge/standing.js` | The one-line "where this session stands" on a rail card: written after a turn ends, by a short haiku call or from the last reply, cached per reply in `standing.json` |
| `bridge/orchestrators.js` | Which sessions are orchestrators, their workers, the inbox between them, the brief each keeps for the user (goal, open decisions, merge order) and a directory override for one moved back to its main checkout — the store, and the pure rules for inbox order, nudging, the usage cutoff, how a task's settings combine with a spawn's, and which model a worker gets (`resolveWorkerModel`) |
| `bridge/orchestration.js` | Orchestrators in motion: roles and briefs at spawn, filing what workers produce, nudging an idle orchestrator, the cap on running workers, the usage cutoff, tasks from the user (filed, started, taken back, returned to Drafts when the orchestrator goes), moving one out of a worktree it cannot leave, and re-broadcasting one when a worker's PR moves |
| `bridge/worker-read.js` | A worker's transcript for its orchestrator to read: a digest (as text, and as fields for the orchestrator page's drawer), the last few turns, or the whole thing a page at a time |
| `bridge/later-delivery.js` | Delivering one: the tick, the path it shares with `POST /api/later/:id/send`, and owning up to an interrupted delivery, and the timeout that makes the soonest one go on time |
| `bridge/wakes.js` | Wake-ups: `wake_me_up` resuming a session later, and resuming one after the usage limit resets — rows in the scheduled-message store |
| `bridge/snippets.js` | Canned messages and the groups they sit in |
| `bridge/templates.js` | Session templates: a create call kept for reuse, with `{{placeholders}}`, global or scoped to a project |
| `bridge/usage.js` | How much of the 5-hour window and the week are gone, merged from turn events and the status line |
| `bridge/beacon.js` | A `claude` started for four seconds and killed, so the quota percentages refresh with no terminal open |
| `bridge/keepawake.js` | Holds off system sleep while an agent is working (`power.keepAwake`): one `powershell.exe` or `systemd-inhibit` child is the lock, with a stdin watchdog so a killed bridge cannot leak it |
| `bridge/sudo.js` | Approving `sudo -A` from the app: the per-session key, `SUDO_ASKPASS` on a session's environment, reading and verifying the command from `/proc`, and the open asks, which notice when sudo turned a saved password down. `bridge/sudo-askpass` (+ `.js`) is the helper sudo runs |
| `bridge/sudo-vault.js` | The saved sudo password: `AES-256-GCM` per device under a random key the bridge never keeps (`STATE_DIR/sudo/devices-<port>.json`, `0600`), the one-time phone link codes, the wrong-key counter, and checking a password with `sudo -S -k -v` (`TGXCODE_SUDO_BIN` in tests) |
| `bridge/code-mode.js` | Whether an orchestrator's Claude worker starts in Code Mode: the user's `codeMode.workers` setting against what `spawn_worker` passed, the 5.5-model check, and the wording of the result and the brief. Pure |
| `bridge/secrets.js` | Secrets agents use as `$NAME` without seeing them: the per-project store outside the repo (keyed by the main repository, `0600`), name rules, the open asks, and the command rewrite. `bridge/secret-hook` (+ `.js`) is the PreToolUse hook that wraps a Bash command, and leaves alone one already wrapped (a Code Mode agent writes the wrapper itself); `bridge/secret-exec.js` runs it with the values and redacts them from its output |
| `bridge/schedule.js` | Sessions that start on a clock — the store, the cron, and what counts as new since last time |
| `bridge/scheduler.js` | The firing half: the tick, Run now's shared path, a schedule on the wire, and a finished turn attributed back; event triggers turned into deliveries and runs |
| `bridge/schedule-triggers.js` | What else may start a schedule — pull request events and `/fire` — its filters, the event ids that dedup it, the prompt that keeps event data quoted, and the trigger and delivery stores beside `schedules.json` |
| `bridge/untrusted.js` | Text from somebody other than the user (a PR body, an issue, an API payload) wrapped for a prompt: nonce markers, quoted, defanged, `@path` mentions neutralised |
| `bridge/pr-gate.js` | A pull-request schedule's GitHub side — what is due, its range, the sweep's budget, and posting the review. A `test` schedule never posts |
| `bridge/mcp.js` | The tools this app gives a session: offer the next piece of work, find the other sessions, hand one of them a fact, search and take up suggested tasks, schedule a session or wake itself later, install an APK on the phone, ask for a secret, read the agent brief's sections, open a page in the preview, and an orchestrator's tools for its workers (and a worker's for reporting back) |
| `bridge/mcp-calls.js` | An MCP tool call read the same way from a Claude `mcp__<server>__<tool>` block and a Codex `{server, tool}` item, and `parseSuggestion`, which makes a suggestion card of either |
| `bridge/preview-agent.js` | An agent driving the preview, the bridge's half: the endpoint a window registered (a 0600 file per port) and the `preview-open` handshake |
| `bridge/preview-mcp.js` | The `preview` MCP server: Playwright MCP, run against a relay that finds the window's current endpoint on every connection, with one tool added, `browser_fill_secret` |
| `bridge/preview-tabs.js` | An agent's tabs in the preview: what it is told when there is no page or one has closed, and the pages followed through the relay to know it |
| `bridge/preview-secrets.js` | Typing a secret into a page in the preview: a placeholder on the way in, the field check, redaction of everything the page sends back, and covering a visible value for a screenshot |
| `bridge/preview-passwords.js` | Masking password fields in what an agent reads from the preview: `[password]` in Playwright's snapshots, and the value replaced in the rest |
| `bridge/secret-uses.js` | Which sites a secret may be typed into: exact origins and wildcards, this session or always, and the open asks |
| `bridge/preview-proxy.js` | Dev servers on the phone: `https://<port>.<domain>` routed by Host to a local dev server, behind a one-use ticket, a per-port cookie and a port allowlist |
| `bridge/phone-installs.js` | APKs filed for the phone: the copy and its sha256, the state the phone reports, the first-`downloading` claim, progress heartbeats, `stalled` and the 3-minute release of a claim gone quiet, retry, and the 24h retention |
| `bridge/shell-build.js` | What a shell built from this checkout would be — the hash of what gets packaged, the version — and running that build for the page |
| `bridge/handoff.js` | The rules a handoff has to pass: the loop guard, and what waking a session would run into |
| `bridge/handoff-mode.js` | Which permission mode a handoff leaves its recipient in: the user's policy per recipient type, the sender's choice, and the cap no setting loosens |
| `bridge/slash-commands.js` | What slash commands a directory has, for composer completion |
| `bridge/file-search.js` | Files and directories under a working directory for the composer's `@` menu: git or bounded walk, cached, ranked |
| `bridge/auth.js` | The access token, and telling local from remote apart |
| `bridge/tailscale.js` | What this machine is reachable as, for pairing |
| `bridge/launch.sh` | Finds a node, then starts the bridge |
| `bridge/legacy-env.js` | Reads the pre-rename `CLAUDE_SESSIONS_<X>` variables as fallbacks for `TGXCODE_<X>` |
| `bridge/legacy-dirs.js` | Moves `…/claude-sessions` state and cache directories to `…/tgxcode`, leaving a symlink behind |
| `scripts/dev.js` | `npm run dev` — a development bridge and window that refuse the everyday port |
| `scripts/start.js` | `npm start` — finds the built app and launches it, on WSL or Linux |
| `scripts/setup.sh` | A new machine from bare Ubuntu to a built app — packages, Node on both sides, Claude Code, `.wslconfig`, the build |
| `scripts/build.js` | `npm run build` — `install.ps1` from WSL, electron-builder on Linux, where `--with-bundle` packs the bridge in |
| `scripts/release.js` | `npm run release:local` — build the Windows shell, with the bridge in it, without closing the app, and publish it to the updates folder; `--github` is `release:github`; `--info` prints what a build would be |
| `scripts/release-github.js` | `release:github`'s refusals, asset names, release notes and publish order (draft, latest.yml last, then latest), with git and gh passed in |
| `scripts/win.js` | Helpers for reaching the Windows side from WSL |
| `scripts/bundle.js` | The bridge, `web/` and a signature-checked linux-x64 Node with npm as one `.tar.br` for an install with no checkout, into `dist/bundle/`; fails if anything it ships reads a file it does not (docs/plans/28) |
| `scripts/node-release-keys.asc` | The Node releasers' public keys that `bundle.js` checks a download's signature against |
| `scripts/restart-bridge.sh` | `npm run restart` — restart the everyday bridge onto new code, and the nightly cron's entry point |
| `scripts/land.sh` | `npm run land` — merge a worktree's PR, fast-forward the main checkout, restart the bridge if `bridge/` changed |
| `scripts/screenshots/index.js` | `npm run screenshots` — an isolated demo bridge (temporary HOME and state, a free port, never 45888 or the development range, no real `claude`), Playwright's Chromium, and the images written to `docs/screenshots/`. Scans what is on the page for anything private before it keeps a picture |
| `scripts/screenshots/seed.js` | The demo world: two invented projects as real git repositories with worktrees, the conversations that produced them, an orchestrator with workers, and the pull requests the bridge would have cached. Scans everything it wrote for names, hosts, addresses and secrets, and refuses to go on if one is there |
| `scripts/screenshots/transcript.js` | Writes a Claude Code transcript for a conversation that never happened — and applies its edits to the real files, so the Changes drawer and the dashboard agree with it |
| `scripts/screenshots/shots.js` | One entry per picture: how to drive the UI to the state worth showing. The page's paths are rewritten to the demo user's in the DOM before it is captured |
| `scripts/screenshots/stub-claude.js` | Stands in for `claude` during a run: enough of stream-json to leave a session mid-turn, on a permission, or on a plan |
| `scripts/screenshots/png.js` | Re-encodes a capture: per-row filters, deflate 9, and 256 colours by median cut only if it is still over budget |
| `scripts/screenshots/demo/` | The two demo projects' files, as they were before the agents in the demo worked on them |
| `scripts/wiki-check.js` | `npm run wiki:check` — resolves every link and anchor in `docs/wiki/` against this checkout and looks for anything private; `test/wiki.test.js` runs it |
| `scripts/wiki-keys.js` | `npm run wiki:keys` — the wiki's shortcut tables, generated from `bridge/keymap.js` |
| `scripts/publish-wiki.sh` | `npm run wiki:publish` — mirrors `docs/wiki/*.md` into the GitHub wiki once it is on `main`; `--dry-run` shows the pages it would create, change or delete |
| `scripts/import-spinner-verbs.js` | Rebuilds the verb catalogue from upstream |
| `scripts/quota-statusline.py` | Claude Code's status line, harvesting the quota percentages on the way past |
| `scripts/install-quota-statusline.js` | Points `~/.claude/settings.json` at that script, and refuses to clobber one you already have |
| `bin/tgx` | The `tgx` shell command: the HTTP API with the token and client headers, finding the port and refusing the everyday one from a worktree; `--json` and exit codes |
| `web/` | The UI. No build step: edit a file and refresh |
| `web/app.js` | Everything not yet moved out of it: the event stream, the rail's data, the panel machinery the boards open and close through, and the boot and event wiring that calls every module's `wire*()` at the point its listeners always registered. Imports the modules below |
| `web/api.js` | `get`, `post`, `patch`, `put`, `del`, `postFile` — the fetch wrappers every call to the bridge goes through, and the CSRF header they send |
| `web/boot.js` | What the page was handed in `<meta>` tags — `BOOT_PREFS` and its fallback, the host paths, the pairing token — read synchronously at load |
| `web/state.js` | `state`, the page's one mutable store, and `DEFAULT_PERM`. What a surface remembers goes on here, not in a module-level `let` |
| `web/sudo-device.js` | This window's sudo device key, the one exception to that rule: a closure, never in `state`, storage, the DOM or a URL, and sent only as the approve request's header |
| `web/capabilities.js` | `can(flag, summary)`: whether a session supports a feature, from its `capabilities` (a missing flag is true). Every control that a runtime may lack is hidden through this, never by asking which runtime it is. `agentOf(summary)`: what to call its agent (`{name, product}`), for every label that names one |
| `web/agent-name.js` | The bridge's `agent` field read with Claude's names for none — pure, so `test/agent-name.test.js` loads it under node |
| `web/dom.js` | `dom` (every id in index.html, looked up once), `el`, `toast`, and the rules modal dialogs share |
| `web/models.js` | The model and effort lists from the `tgx-models` `<meta>` tag, and filling a `<select>` from them |
| `web/motion.js` | Moving things on and off the page: `present`/`exit`/`enter` (then `hidden` or removal), `grow` and `fill` (height, so the transcript resizes with a dock), `morph`, `flip`, `pose`. Every call names a preset from `PRESETS` (`menu`, `dialog`, `toast`, `dock`…); durations and curves are read from `--dur-*`/`--ease-*` in base.css, and reduced motion keeps a short fade without the movement. See docs/plans/22-ui-overhaul.md |
| `web/tool-name.js` | A tool's name as a person reads it — `mcp__tgxcode__set_summary` → "TGXCode: Set Summary". Display only; `bridge/tool-name.js` is the same function for strings the bridge composes |
| `web/format.js` | Timestamps, durations, paths and model ids as short text. Pure, so the Node tests import it directly |
| `web/icons.js` | `ICON`, the SVG glyphs every surface draws, `PR_ICON`, and `icon()` to make one |
| `web/digest.js` | The while-you-were-away card — deciding when you were away, and drawing what `/api/digest` says happened |
| `web/notifications.js` | Desktop notifications and the chime for a turn that finished or is waiting on you, and the page side of `sw.js` — registering it, and opening the session a notification's button was about |
| `web/quota.js` | The quota pill and the Claude Code version pill, and their popovers, each reading's age and pace included. With several accounts, the open chat's by name and a dot for each other. `loadQuota`/`loadCv` are what a reconnect calls |
| `web/accounts.js` | The accounts as the page knows them: the list, the picker, and moving a chat to another |
| `web/account-login.js` | The sign-in dialog: the page in a view of its own where the shell can, else in your browser |
| `web/attention.js` | Next needing you (`Alt+N`): the walk over the bridge's `attention` lists (pure) |
| `web/restart.js` | Pull and restart — the quota popover's button that fast-forwards the checkout and hands over to `scripts/restart-bridge.sh`, and the dialog for a refusal |
| `web/bundle.js` | What the page says differently when the bridge came with the app: the full command for a script that a checkout runs with `node scripts/…` |
| `web/channels.js` | The dev-server chips in the servers popover: a chip per port the open session started, to open in DevBrowser or stop |
| `web/servers-pill.js` | The "● 2 servers ▾" pill at the end of the conversation's breadcrumb: labels itself from what `commands.js` and `channels.js` drew into its popover, and says when an agent is driving the preview |
| `web/boards/` | The four boards drawn from pushes, in Preact on web/rail.js's pattern: htm templates, keyed children, no hand edits to rendered DOM. Opening and closing each is still app.js's, beside the other panels. Like `settings/`, none may read an app.js binding at top level |
| `web/boards/parts.js` | What the live board and the task board share, as vnodes — status words, the task bar, the queued badge, the ticking turn clock, the Stop button — and `paint()`, which clears a container's static markup before its first render |
| `web/boards/live.js` | The live board's cards. Each is a component that skips its render while the bridge's `sig` for it is unchanged; sending, answering an ask and opening a dev-server chip are its state |
| `web/boards/dashboard.js` | Work in flight — fetching it, the badge, and the projects, workspaces and session chips |
| `web/boards/analytics.js` | Analytics — API-equivalent cost and tokens by day, project, model and session; the conversation header's running total |
| `web/boards/history.js` | The notification history list. Its read state stays in app.js, which openSession and the stream reach into |
| `web/boards/taskboard.js` | The task board — the held order (`tbRememberOrder`/`tbHold`), the four columns, the focused view and acting on a card |
| `web/search.js` | Search transcripts — the full-text panel (Ctrl+Shift+F, or Enter in the bar's filter), results grouped by session, and the jump that opens a session at a hit's turn |
| `web/drafts.js` | The drafts panel — sessions set up but not started — in Preact: opening it, the badge, a column per project once there are two, and Start, Edit, Send to orchestrator and Delete on a card |
| `web/shell-update.js` | The desktop shell's updates as the page sees them: the updater's state, the build's hash against the checkout's, the badge on the Settings button, the pill in the Settings contents and its toasts |
| `web/phone-installs.js` | The phone-installs pill in the bar and its popover (state, progress, Retry/Cancel/Copy), and one toast per APK rewritten in place from the `phone_install` events |
| `web/schedules.js` | The schedules panel — sessions that start on a clock — in Preact: opening it, the badge, Active/Paused/Done bands in a column per project, and Run now, Pause, Edit, Delete and an event trigger's Deliveries on a card |
| `web/snippets/` | Canned messages and the buttons that send them, one module per surface, in Preact on web/rail.js's pattern. Same top-level rule as `composer/`; load-time listeners are in `wireSnippets()` |
| `web/snippets/index.js` | The list — loading it, the `snippets-changed` push that repaints every surface — the rules they share (project scoping, filling placeholders), and `wireSnippets` |
| `web/snippets/popover.js` | The popover on each composer and its keyboard map, choosing a snippet (where the text goes, whether it sends, the right-click overrides, a trigger then Tab), and the fill-in dialog |
| `web/snippets/pins.js` | The pinned buttons beside the composer's snippets icon |
| `web/snippets/settings.js` | The Snippets group in Settings — groups, rows, drag and arrow reordering held in `state.snippets.order` — and the arm-then-confirm delete button other Settings groups borrow |
| `web/snippets/editor.js` | One snippet in the editor dialog, as a component whose state is the form |
| `web/snippets/trigger.js` | Which snippet the word before the caret names, for Tab-to-expand — pure, no imports, so `test/snippet-trigger.test.js` loads it under node |
| `web/settings/` | The Settings panel, one module per group. Drawn with Preact on web/rail.js's pattern, except the editor groups (Claude Code, hooks, Memory, Project commands) and the groups written out in index.html, which are still built with `el()` and hung in the tree as foreign DOM. Every module here evaluates before app.js's body, so none may read an app.js `const` at top level |
| `web/settings/index.js` | Opening and closing the panel, loading and saving `~/.tgxcode/settings.json` a key at a time, the head and the table of contents, and `Foreign` — how a hand-built group sits in the Preact body |
| `web/settings/general.js` | `SETTINGS`, one row per key, and the builders that turn a row into a control (Preact vnodes; typed-into boxes are uncontrolled and keyed on the stored value) |
| `web/settings/claude-config.js` | The Claude Code group — `~/.claude/settings.json` and a project's own, as controls and as JSON; its Hooks row links to the Hooks page |
| `web/hooks/page.js` | The Hooks page — project and scope, the rail of events, and the hooks from plugins, skills and agents |
| `web/hooks/codex.js` | The page's Codex side: what `hooks/list` says would run and whether it is trusted, read-only |
| `web/hooks/editor.js` | The hooks editor on that page — a draft of one file's `hooks` block, its review and the save |
| `web/hooks/script.js` | The script under a command hook, opened, edited or created in place |
| `web/hooks/recipes.js` | Ready-made hooks (and their scripts) that drop into the draft |
| `web/skills/page.js` | The Skills page — the rail by runtime and scope, the file editor with stamp and 409, New skill, copy a read-only skill, delete to trash |
| `web/skills/import.js` | The import view on that page — search via `npx skills find`, a source box, the preview with its Safety section and files by folder, the target, and Install with a full-screen confirm for a red skill |
| `web/mcp/page.js` | The MCP page — the rail by runtime and scope with status dots, the server form with masked values kept, the on/off switch, Import JSON with its preview, Check status |
| `web/subagents/page.js` | The Subagents page — the form (name, description, tools, model, system prompt), the Source view, stamp and 409, New, copy a plugin's, delete to trash |
| `web/settings/appearance.js` | The Appearance group's theme cards (`appearance.theme`), each drawn in its own theme through `data-swatch`, and only for the themes whose colour block `web/css/base.css` has; and the layout cards (`appearance.layout`) |
| `web/layout.js` | The window's arrangement, cards (`classic`) or activity (`appearance.layout`): the attribute on `.app`, and the nodes that change parent (in both, the side cards, the Overview and its switch; in the activity layout, the search box and the header's actions); the rail chips and the Preview toggle |
| `web/cards.js` | The row of cards, in both layouts: which side cards are open, the attributes and widths on `.main` that size the conversation, the side cards, the Overview and the Live Board (and the widths dragged by hand, kept in localStorage per layout), the strip's click-to-open, and the header's card toggles (counts, `aria-pressed`, labels). Watches the cards rather than being called |
| `web/card-plan.js` | `planRow()`: how the row of cards is shared — the conversation fills it, 600px beside cards, 520 at least; side cards 240 at least, else stacked; the Overview a card or a 56px strip — and how the widths dragged by hand fit into that, plus the handles' arithmetic (`movePair`, `overDrag`, `moveSplit`, `railWidth`) and what stands left of the rail in each layout (`LEAD`). Pure, so `test/card-plan.test.js` loads it under node |
| `web/card-resize.js` | The cards' resize handles: one `role="separator"` strip laid over each gap between cards, dragged or stepped with the keys, double-click or Enter to reset; a veil over the terminal and preview while dragging. Sizes kept in localStorage (`tgx.card.*`, `tgx.card.activity.*`) |
| `web/settings/window.js` | The Window group: *Use system titlebar*, kept by the shell rather than in `settings.json`, and drawn only in the desktop app |
| `web/settings/bridge-mode.js` | The Bridge group: whether the app runs the bridge it came with or a checkout's, and switching, which the shell does |
| `web/settings/accounts.js` | The Accounts group: add, rename, colour, make default, sign in again, check, remove |
| `web/settings/updates.js` | The Updates group — where the shell looks for a build, what it found, Restart to update, and Build update |
| `web/settings/memory.js` | The Memory group — the CLAUDE.md and AGENTS.md files — and the full-height dialog on the same file |
| `web/settings/codex-config.js` | The Codex group, shown where Codex is installed: one key saved per change |
| `web/settings/project-commands.js` | The Commands group — a project's `.tgxcode/commands.json`, as a form and as JSON |
| `web/settings/sudo.js` | Settings › Sudo's saved password — save it on this window, the devices that can approve with Forget and Forget everywhere, and Link a phone with its one-time code |
| `web/settings/secrets.js` | The Secrets group — a project's secrets by name, with Reveal (30 seconds), Update, Sites (where it may be typed in the preview), Delete and Add; values are never kept in state |
| `web/settings/brief.js` | The Agent brief group — the switches, each text as a draft with Reset to default, and a preview with what is left out struck through |
| `web/settings/review-types.js` | The Code reviews group — which skills count as reviews, edited as a list and saved whole |
| `web/settings/toolbar.js` | The top bar's layout — the views' segmented control, its More menu, the state pills and Settings — and the conversation header's Changes/Terminal segment and ⋯ menu, with the Toolbar groups that edit them (a component that holds a drag's order until its save is over). `fitBar()` fits the bar to the window: labels go first, then buttons move into More from the end, and back when there is room |
| `web/settings/shortcuts.js` | The Shortcuts group, and the key hints in every title that names a binding |
| `web/settings/notifications.js` | The Notifications group — this browser's switches for `web/notifications.js`, as a component (no longer markup in index.html) |
| `web/settings/push.js` | The Push group — endpoints with their health, Test and Remove, an Add row, and the `push` settings (content level, kinds, the hold) |
| `web/settings/fold.js` | Folding the long rows — permission lists, hooks, plugins, verb groups, shortcuts. Shut once a list is long, open while short; an explicit choice is kept per browser in localStorage |
| `web/transcript/` | The open conversation, kept imperative on purpose: rows are append-only, streamed from SSE, with scroll, width and find marks managed by hand. Like `settings/`, every module here evaluates before app.js's body, so none may read an imported binding at top level |
| `web/transcript/conversation.js` | Opening a session, its header, and appending events to the log through a view — `SESSION_VIEW` or `AGENT_VIEW` — so the main log and the subagent pane share one renderer; folding runs of tool calls |
| `web/transcript/rows.js` | One row per event — the row shell and its copy button, user, assistant and thinking rows, peer messages, handoffs and system lines |
| `web/transcript/tools.js` | Tool calls: the one-line summary, the block, and the body built on first expand (`fillTool`) |
| `web/transcript/image-viewer.js` | The full-size preview behind a tool result's image, with Copy and Save — and, opened from the Images pane, a step through each place it appeared and Jump to message |
| `web/transcript/images.js` | The Images pane beside the transcript: every image in the chat once each, as a thumbnail grid with a ×N for repeats |
| `web/transcript/approvals.js` | A blocked turn — the permission card, the plan pane and the question dock — and answering it |
| `web/transcript/elicitation.js` | The MCP input card in the ask dock: the server's form as native controls, or its link with an explicit Open, answered Submit, Decline or Cancel |
| `web/transcript/sudo.js` | The orange sudo card at the foot of the log: the exact command, as whom and where, the Bash command it is part of, then Hold to approve with a saved password, or a password field (sent once and cleared) with Remember on this window |
| `web/transcript/secret.js` | The secret card: the name an agent asked for, why, and a masked field sent once and cleared |
| `web/transcript/secret-use.js` | The card for typing a secret into a site in the preview: the site, the kind of field, and Allow in this session, Always allow here or Deny |
| `web/transcript/project.js` | The new-project card: the folder, git, the GitHub repository (red when public), each seed file's text and the session it starts, with Create and Deny |
| `web/transcript/review.js` | Reviewing a plan or a question after the fact |
| `web/transcript/subagents.js` | The subagent list and the pane that opens one's transcript |
| `web/transcript/suggestions.js` | Suggested follow-ups — the panel, the dialog that shows one at a readable width, and starting or dismissing one |
| `web/transcript/restore.js` | Restore files to before a turn: which turns have a checkpoint, and the preview-then-restore dialog |
| `web/transcript/changes.js` | What this session changed (the whole session or since your last message), its scratchpad, and the diff viewer (diff2html, read as `window.Diff2Html`, never imported), which also shows a scratchpad file |
| `web/transcript/diff-comments.js` | Review comments as logic, no DOM: a unified diff parsed into lines, a selection turned into a cited, quoted comment, and the one message they are sent as |
| `web/transcript/diff-review.js` | Review comments on the page: line clicks on the diff by delegation, a layer of our own over diff2html's markup, the drawer's chips and Send, and Viewed marks |
| `web/transcript/reviews.js` | The Reviews pane beside the transcript, the dialog with one review's findings (Fix in chat, open the file), and the Run menu |
| `web/transcript/checklist.js` | The session's own task list, the column left of the transcript |
| `web/transcript/layout.js` | The width the log lays itself out at, the composer's insets, and sliding a side column in and out |
| `web/transcript/context-menu.js` | The right-click menu, and the file menu on a changed file |
| `web/transcript/earlier.js` | Opening a long conversation from its end, and loading earlier stretches on the way up |
| `web/transcript/window.js` | Windowing the session log: settled rows wrapped in chunks that leave the document behind a spacer of their measured height while far from the viewport (`ensureAttached`, `layoutTop` for anything that measures a row) |
| `web/transcript/turn-rail.js` | The turn rail, and revealing and flashing a row in the log |
| `web/transcript/find.js` | Ctrl+F over the transcript and its subagents |
| `web/terminal.js` | The terminal pane — a shell, or a run's output |
| `web/composer/` | The message boxes — the one under a conversation and the Start-a-session dialog's — and everything that sends from them. Like `transcript/`, none may read an imported binding at top level; load-time listeners are in a `wire*()` that app.js calls |
| `web/composer/slash.js` | `makeComposer`, the live composer (`live`), the popover machinery `/` and `@` share — selection, paging, the capture-phase keyboard map — and `/` completion |
| `web/composer/mentions.js` | `@` completion over files and the other running sessions, and inserting a mention |
| `web/composer/mention-parse.js` | What is under the caret after an `@`, and the text a chosen file inserts — pure, so `test/mention-parse.test.js` can load it |
| `web/composer/formatting.js` | The composers' formatting tools: the **Aa** row, the shortcuts, and Enter and Tab in a list, each applied through `insertAt` as one undo step |
| `web/composer/markup.js` | The Markdown those tools write — wrapping and toggling, links, code blocks, line prefixes, list continuation and indenting. Pure; `test/composer-markup.test.js` |
| `web/composer/find.js` | Find and replace in the live composer (Ctrl+H, Ctrl+Alt+F): the bar above the box, the marks in a mirror behind its text, and replacing through `insertAt` so each replace is one undo step |
| `web/composer/find-match.js` | The matching under it — compiling the query, Whole word, the 10 000 cap, `$1`/`$<name>` expansion and the Replace all splice. Pure; `test/composer-find.test.js` |
| `web/composer/caret.js` | Scrolling a composer to its caret after an insertion from code — a mirror measures the line, `revealTop` (pure, `test/caret.test.js`) decides the scroll |
| `web/composer/send.js` | Sizing the box, enabling the send controls, the optimistic chip a message shows until the transcript has it, and whether Enter sends |
| `web/composer/branch.js` | Doing an earlier turn over: Edit and resend, and Edit and branch — `state.branchFrom`, the banner above the box, and the turn-1 case that starts a new session instead |
| `web/composer/queue.js` | The send queue's chips — messages typed while a turn runs — reordered, edited back or dropped |
| `web/composer/later.js` | Send later: the popover, the held messages' chips (wake-ups' too), and delivering one now or cancelling it |
| `web/composer/attachments.js` | Files pasted, dropped or picked into either composer, as chips, uploaded or held until the session exists |
| `web/composer/wispr.js` | The Wispr Flow transform buttons, their Settings group, and `wisprAvailable` |
| `web/new-session/` | The Start-a-session dialog. Same top-level rule as `composer/`. Its message box is the composer's own `.input-row`, held to the same tools by `test/composer-parity.test.js` |
| `web/new-session/dialog.js` | Opening and closing it, the working-directory box, the values Start and Save send, and its first-message box (`newC`) |
| `web/new-session/issues.js` | "From an issue…": the issue list and what picking one fills in |
| `web/new-session/ways.js` | "Run N ways" in Start a session: one runtime and model per attempt |
| `web/new-session/picker.js` | The Recent and Browse tabs over one directory, and the New-folder row |
| `web/new-session/mkdir-git.js` | The New-folder row's "Set up git" rules: its default, and which route makes the folder. No imports, so `test/mkdir-git.test.js` loads it |
| `web/github/publish.js` | The Publish to GitHub dialog, opened from the project ⋮ menu and from Start-a-session |
| `web/github/clone.js` | The Clone from GitHub dialog, opened from Start-a-session |
| `web/worktrees.js` | The worktree janitor dialog, opened from the project ⋮ menu and a dashboard project heading. Removing one safe row takes one click; Remove all safe asks first, in the dialog. Each worktree's port block and last setup result, with Run / Rerun setup |
| `web/attempts.js` | The Compare attempts dialog: each attempt's state, diffstat since the shared base, cost and turns, with Keep this one |
| `web/new-session/templates.js` | The template picker, its placeholder boxes, Save as…, and the dialog's edit-a-template mode |
| `web/new-session/recent.js` | The menu on the New button's split half: a temporary chat, and the recent directories |
| `web/temp-chat.js` | The box that starts a temporary chat, and the words that say when one goes |
| `web/new-session/trigger.js` | The schedule picker that composes cron, the event-trigger and gate fields, and the Start, Save-draft and Schedule buttons |
| `web/commands.js` | The project-command buttons in the header's servers popover — `.tgxcode/commands.json` for the session's directory — and the runs they start |
| `web/term-pane.js` | The app's side of the terminal pane: the one `TerminalPane`, open per session, its height and head, and the shell/run tabs |
| `web/markdown.js` | The transcript's markdown renderer |
| `web/pr-refs.js` | A `#151` in a message: whose PR it is (hover card) and the chat that raised it (click) |
| `web/pr-resolve.js` | Whose PR a `#151` is: the rule `web/pr-refs.js` acts on, consulting only the repositories this conversation is about — pure, tested by `test/pr-owners.test.js` |
| `web/pr-autopilot.js` | The Auto-fix chip beside a PR and its panel (the toggle, attempts, last wake, Merge when ready) — on the board and under the conversation header |
| `web/pr-review.js` | The nightly review's verdict chip beside a PR, its findings, and the Fix this / Fix all buttons — on the board and under the conversation header |
| `web/highlight.js` | The syntax highlighter behind it |
| `web/sw.js` | A service worker for one thing only: buttons on a notification. No `fetch` handler |
| `web/preview.js` | The browser preview — a dev server's or a site's page in the window, with DevBrowser's toolbar, the real address, and keep-alive |
| `web/qr.js` | A string as a QR matrix and an SVG of it, over `vendor/qrcode.js` |
| `web/pairing-qr.js` | **Show QR** in Settings › Connect a phone: when it may be offered and when the code comes down |
| `web/link-policy.js` | Which chat links open in the browser preview — the `preview.list` pattern matcher, pure so a test can import it |
| `web/bar-fit.js` | What the top bar gives up in a narrow window — labels (the icons come back in their place), then buttons from the end, never the quota pill — with a band of slack so it does not flicker at the edge and a `reserve` it never gives to a button (the titlebar's drag strip) — and `resolveLayout()`, where a button the saved `toolbar.items` never mentioned lands. Pure, so a test can import it; `fitBar()` measures and moves |
| `web/titlebar.js` | The page's half of the custom titlebar: leaves room for the window controls from the Window Controls Overlay rect, sends the overlay its colours from the theme tokens, dims the bar when the window is in the background, and turns a press that travels on a bar button into a window drag |
| `web/titlebar-drag.js` | Click or window drag? The 4px press state machine behind drag-through, pure so a test can drive it |
| `web/startup.js` | What a new window opens to — turns Settings › On startup into the address a launch restores, and stays out of the way on a refresh. Pure, so a test can import it |
| `web/live-over.js` | Whether the live board stays up over a whole-screen panel and how it docks there, from Settings › Live board visibility — `side`/`stacked` are layouts, `always` follows the dock toggle. Pure, so a test can import it |
| `web/preview-agent.js` | An agent driving the preview, the window's half: starting the shell's endpoint, `open_in_preview`, the Allow once / Always / Deny bar and the "Agent is controlling this page — Stop" banner |
| `web/preview-open.js` | What the window does with `open_in_preview` — open, ask, wait a minute, answer — pure, and tested by `test/preview-open.test.js` |
| `web/preview-picker.js` | The preview's element picker, copied from DevBrowser; runs inside the previewed page |
| `web/preview-pages.js` | The preview's pages as words and lists — what the address bar shows and what typing in it means, the list of pages, which pages the keep-alive must leave alone while an agent needs them, and whether a URL is Google refusing an embedded sign-in (the sign-in hint). Pure, tested by `test/preview-pages.test.js` |
| `web/preview-menu.js` | The way back to a preview page: the chips a conversation's port strip leads with — the pages chip, and "Agent is using the preview: … Show" |
| `web/keys.js` | Which chord means which command, and the one function that decides it |
| `web/orchestrator.js` | An orchestrator's plumbing: loading its payload, the header's role toggle, the one line above the composer (the plain conversation's strip back to the page, or a worker's line up to its orchestrator), and the inbox list and settings form the page reuses |
| `web/palette.js` | The command palette (Ctrl+K), in Preact on web/rail.js's pattern: sessions, views and actions in one fuzzy-matched list, keyboard first. Answers Escape itself, from a capture listener, so the panel behind it stays up |
| `web/palette/` | The palette's parts: `score.js` the fuzzy scorer (pure, tested by `palette-score`), `registry.js` the list any module can add an action to with `registerAction()`, `builtin.js` the entries that ship — each calls the function, or presses the button, that already does the thing |
| `web/orch-picker.js` | Send to orchestrator: the picker over `GET /api/orchestrators` (live ones first, running and queued counts) and the call that hands a draft, or the Start dialog's fields, to one as a `task` inbox item. Used by the Drafts board, the draft editor, the Start dialog and Ctrl+K — whose row is offered only when that same list is non-empty |
| `web/orchestrator-page.js` | The orchestrator page, what an orchestrator opens onto: goal, progress and usage; what needs you (its open decisions, answerable there); tasks you handed it that it has not started, with Take back; a stage matrix of the workers; the merge order; a drawer per worker with its ask, steps and progress; and a resizable split with the real conversation beside it — in the card layout a card of its own instead, folding to a 56px strip when the row has no room |
| `web/orchestrator-model.js` | What the page says, worked out from the payload — each worker's stage and what it is doing, the progress strip, Needs you, the merge order, the usage meters: pure, and tested by `test/orchestrator-view.test.js` and `test/orchestrator-page.test.js` |
| `web/rail-nav.js` | The pure half of the rail's Collapse/Expand all and the keyboard walks (next or previous session or turn), which stop at the ends rather than wrap |
| `web/rail.js` | The sessions rail, drawn with Preact — keyed by session and by group, so an update keeps the rows it did not change. The first surface moved off `app.js`'s rebuild-everything rendering, and the pattern for the next |
| `web/css/` | The stylesheets, by area — once one `styles.css`, split along its section headers so a surface can be worked on without loading the rest. `index.html` links them in the order below, which *is* the cascade: in that order they concatenate back to the old file section for section, so moving a rule between files moves it in the cascade too |
| `web/css/base.css` | The `:root` tokens (palette, radii, fonts, timings), the resets, the top bar and its menus, and the quota pill. First, because every other file reads its variables |
| `web/css/activity.css` | What the activity layout has of its own, all under `.app[data-layout="activity"]`: the bar as a 60px icon column, the rail's head and chips, and the breadcrumb strip on the conversation card, which gives up its words as the card narrows. The cards themselves are `cards.css` |
| `web/css/cards.css` | The cards, in both layouts, in three scopes: what they share under `.app.app` (cards on the page ground, the row's flex rules from `web/cards.js`'s attributes and widths, side-card heads, the resize handles, the Overview strip, and the narrow-window rule that lays side cards over the conversation); the cards layout's bar, rail groups and conversation header under `.app:not([data-layout="activity"])`; and the little the activity layout needs. Linked last |
| `web/css/contrast.css` | The one rule that gives High contrast its line (`--bw`, an outline in `--outline-soft`) round every surface a theme would otherwise tell apart by a tonal step. A list of selectors, 0px in every other theme |
| `web/css/rail.css` | The sessions rail, and the pull-request vocabulary its rows share with the rest of the app |
| `web/css/transcript.css` | The main pane and the conversation: header, log, loading skeleton, suggested follow-ups, what this session changed, the task list, the turn rail, find |
| `web/css/prompts.css` | A blocked turn: the approval card, the plan view, the question dock, the review dialog |
| `web/css/tools.css` | Tool calls, the prose of an answer, and the terminal pane |
| `web/css/composer.css` | The message box, the send queue, slash completion, the unclippable popover, snippets |
| `web/css/dashboard.css` | The empty state, the dashboard, and the live board wherever it docks |
| `web/css/dialogs.css` | Scrims, modals and the fields, pickers and buttons in them; notification history, the delete and restart confirmations, toasts |
| `web/css/worktrees.css` | The worktree janitor dialog. Linked after `dialogs.css` |
| `web/css/attempts.css` | The Compare attempts dialog, the Run N ways row, and an attempt group's rail heading |
| `web/css/boards.css` | The task board, drafts, the schedule builder and the schedules panel |
| `web/css/analytics.css` | The analytics board and the header's cost |
| `web/css/settings.css` | Settings — its groups, the shortcut table, Claude Code's settings and memory files, project commands, the snippet editor and dialogs |
| `web/css/hooks.css` | The Hooks page and its editor. Right after `settings.css`, whose controls the editor is built from and overrides |
| `web/css/skills.css` | The Skills page and its import view |
| `web/css/mcp.css` | The MCP and Subagents pages' additions to the Skills look, and the elicitation card |
| `web/css/narrow.css` | The narrow-desktop-window `@media` block, which reaches into several areas and so comes after the transcript, composer, dialogs, boards and Settings it overrides — but before `viewers.css`, `colours.css` and `preview.css`, so a narrow override for those loses to them at equal specificity. Not phone CSS |
| `web/css/viewers.css` | The right-click menu and the diff viewer's re-theming of `vendor/diff2html.css`, which is linked before every file here so no `!important` is needed |
| `web/css/colours.css` | Project colours across the surfaces above, and Wispr Flow transforms. Late because it overrides them |
| `web/css/preview.css` | The browser preview pane |
| `web/css/orchestrator.css` | An orchestrator's page — overview, splitter, conversation column, worker drawer — and the one line it leaves above the composer elsewhere |
| `web/css/search.css` | The Search transcripts panel. Self-contained, reading only the shared tokens |
| `web/css/digest.css` | The while-you-were-away card (web/digest.js), from existing tokens only |
| `web/css/templates.css` | The template rows in the Start-a-session dialog. Layout only, pending the dialog restyle |
| `web/css/pr-review.css` | The nightly review's verdict chip and its findings, under a dashboard row or the conversation header |
| `web/css/pr-autopilot.css` | The Auto-fix chip and its panel (web/pr-autopilot.js), from existing tokens only. Right after pr-review.css, whose popover host it shares |
| `web/css/reviews.css` | The Reviews pane, the code-review findings dialog and Settings › Code reviews, from existing tokens only. After pr-review.css, whose finding rows it reuses |
| `web/css/images.css` | The Images pane's grid and the image preview's occurrence stepper, from existing tokens only. After reviews.css |
| `web/css/palette.css` | The command palette. Last in the cascade |
| `web/vendor/` | The libraries worth not writing — xterm; diff2html for the diff viewer; and `preact.js`, htm's standalone build (Preact 10 + hooks + htm in one ESM file) for components written without JSX; and `qrcode.js`, the QR encoder behind the pairing code. Checked-in prebuilt bundles, not a `node_modules` |
| `app/main.js` | The Electron shell, and the rules for what a preview `<webview>` may load |
| `app/bridge-mode.js` | Which bridge the app runs, its own or a checkout's: the order that decides it, whether the one on the port is that one, and changing it. No Electron, so `test/mode.test.js` covers all of it |
| `app/bridge-deploy.js` | Puts the bridge that ships in the app into `~/.local/share/tgxcode/app/<version>` and moves `current`, through `wsl.exe` or directly; also deletes old versions, checks a checkout and hands it the port |
| `app/bridge-update.js` | After an update: restarts onto the new bridge once no turn would be ended by it, and goes back to the one before when it does not start |
| `app/frame-guard.js` | Keeps the `<webview>` forwarder of Electron before 33.1 from throwing "Render frame was disposed" (it reads a frame a cancelled cross-site iframe navigation left disposed; inert on the 45 the shell now ships), and the backstop that logs that one uncaught exception to `shell.log` and still shows every other |
| `app/preload.js` | The page's only doors into the shell: raise the window, the preview's two clipboard writes, the titlebar's colours, drag and frame setting, updates, which bridge to run, and agent control of the preview |
| `app/titlebar.js` | The top bar as the window's titlebar: native caption-button overlay (traffic lights on macOS) coloured from the page's theme and resized with the zoom, the window drag a bar button carries, dragging out of maximised, and the *Use system titlebar* way back (`shell-prefs.json` in the shell's profile) |
| `app/update-feed.js` | The updater's pure half: electron-builder's `latest.yml`, semver order, settings validation, the installer's arguments, sha512 |
| `app/updater.js` | The updater's state machine: check, download, verify, install on quit or with a restart, and what the next launch says about it |
| `app/preview-cdp.js` | The CDP endpoint an agent's Playwright drives the preview through — a pretend browser over each preview guest's own debugger, with nothing else in it |
| `app/preview-input.js` | An agent's keys and clicks into the preview without moving the user's keyboard: keys straight to the guest, and the window's focus held through a click |
| `app/preview-grants.js` | Which sites a preview guest may show and an agent may open: loopback, Allow once, Always, Deny, and the asks that wait for the user; also the preview's user agent, and the shell's copy of the Google-refusal match for pop-ups |
| `app/login-view.js` | The view a sign-in page is shown in: its own cookies, where it may go, and which guests an agent may reach |
| `app/make-icon.js` | Generates the packaged shell's icon |

`launch.sh` exists because the shell starts the bridge with `bash -lc` — a
*login* shell, which reads `~/.profile` but not `~/.bashrc`, and nvm installs
itself in `~/.bashrc`. Node is simply absent in that context, so every caller
goes through the script that knows where to look. Cron and systemd hand you the
same empty `PATH` on any machine, which is why the script stayed when the WSL
relay became optional.

## Notes and limits

- **Content comes from the transcript file, never from the process.** That is
  what makes a session running in your terminal look identical to one started
  here. The trade-off is that updates arrive per message rather than per token.
- **Reasoning is usually blank.** Claude Code writes the signature of a thinking
  block but strips its text. Newer sessions keep it and those render; older ones
  show nothing because there is nothing there.
- **A bridge restart no longer ends a turn — as long as the session host is up.**
  `claude` reads stdin for input, so whoever holds that pipe decides how long it
  lives. `bridge/host.js` holds it now, and the next bridge on the same port picks
  the session back up, approval cards and all. A turn started while no host could
  be reached (`sessionHost: null` in `/api/health`) still stops with its bridge,
  and killing the host itself ends everything it holds. That is why development
  still runs on a second port.
- **One writer at a time.** Sending from here while the same session is mid-turn
  in a terminal would have two processes appending to one transcript. The rail
  flags active sessions; it does not stop you.

The rest — what **Stop** does on the first click versus the second, and why the
bridge outlives the window — is in [`docs/manual.md`](docs/manual.md).

## Licence

TGXCode is released under the [MIT Licence](LICENSE). Copyright (c) 2026 Dylan Hays.
