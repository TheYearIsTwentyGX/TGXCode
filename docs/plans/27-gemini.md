# 27 — Running Gemini sessions beside Claude and Codex ones

**Effort:** XL, in nine PRs · **Depends on:** 23 (the runtime seam), 24, 25 ·
**Touches:** `bridge/runtimes/`, `bridge/sessions.js`, `bridge/runner.js`,
`bridge/mcp.js`, `bridge/orchestration.js`, `bridge/budget.js`, `bridge/skills.js`,
`bridge/mcp-servers.js`, the indexes, `web/new-session/*`, `web/skills/*`, `web/mcp/*`,
`web/hooks/*`, `web/quota.js`, `docs/api.md`, new `bridge/gemini/*`, new
`bridge/runtimes/gemini/*`, new `test/gemini-*.test.js`

> Roadmap. Nothing here is built yet. Codex (plan 23) took the same road, and this
> plan reuses its decisions wherever Gemini allows. The sections below are written
> against Gemini CLI **0.74.1** as *read*: its docs and its bundled source. None of it
> has been *measured* yet. G1 runs it, and where a measurement contradicts this plan,
> the measurement wins and the section is changed to match, as plan 23 did.

## Why

Plan 23 made TGXCode about *a coding agent that runs in a directory and needs a human
now and then*, not about Claude Code. Codex fitted that shape. Google's Gemini CLI fits
it too. The goal is the one plan 23 set:

- start a Gemini session from the same dialog;
- watch it in the same transcript view;
- answer its approvals from the same cards;
- queue, schedule, orchestrate and hand off to it as to the others.

Where Gemini cannot do something, the UI should not pretend it can.

## What this rests on

`@google/gemini-cli@0.74.1` (npm, 2026-12-17), unpacked with `npm pack` into a scratch
directory and read, both `bundle/docs/` and the bundled source. The protocol code is
`packages/cli/src/acp/` in `bundle/gemini-MWEZKRBQ.js`, the module `bundle/gemini.js`
loads; the core is in the `chunk-*.js` beside it. Nothing was installed or run, and
there was no `~/.gemini` on the machine.

**Where the docs and the code disagree, the code wins.** They disagree more than once:

- **Folder trust.** The docs say off by default. The settings schema says on.
- **`cli-reference.md`** lists `--experimental-zed-integration` (gone) and a
  `gemini update` command (none exists).
- **The flash alias** in the docs is stale.
- **The bundled changelog** stops at 0.71.0.

**Cadence.** One stable minor a week, cut on Tuesdays, plus a daily nightly. From npm:

| Version | Released |
|---|---|
| 0.60.0 | 2026-09-15 |
| 0.72.0 | 12-02 |
| 0.73.0 | 12-08 |
| 0.74.0 | 12-15 |
| 0.74.1 | 12-17 |

That is fourteen minors in thirteen weeks, Codex's pace or faster, and
0.75.0-preview.1 is already out. The snap `gemini-cli` is community-packaged, not
Google's, and lags; the install hint is npm (or Homebrew).

## What Gemini offers a client like this one

Three ways in, and again only one is the right one:

- **`gemini -p --output-format stream-json`** prints JSONL for one headless run (`init`,
  `message`, `tool_use`, `tool_result`, `error`, `result`). It is one turn per process,
  with no approval channel. With no TTY the policy engine turns every "ask the user"
  into **deny**, so writes and shell commands fail unless the mode or a policy allows
  them. It is Gemini's `codex exec --json`: fine for a one-shot text job, nothing more.
- **The IDE companion** is a protocol the CLI speaks *to* an editor's extension. The CLI
  is the client there, not something we can drive.
- **`gemini --acp`** is the Agent Client Protocol: JSON-RPC 2.0 over stdio,
  `protocolVersion: 1`. It is what Zed and JetBrains use. `--experimental-acp` still
  works and is marked deprecated. This is the one we want.

What 0.74.1 implements, from `GeminiAgent`:

- **Agent methods:**
  - `initialize`, `authenticate`;
  - `session/new`, `session/load`, `session/prompt`, `session/cancel` (a notification);
  - `session/set_mode`, `unstable_setSessionModel`, `unstable_closeSession`.
- **Defined in the bundled SDK but not handled:** `session/fork`, `session/list`,
  `session/resume` and `session/set_config_option`. They answer method-not-found.
- **`initialize` advertises:**
  - `loadSession: true` and `sessionCapabilities.close`;
  - `promptCapabilities {image, audio, embeddedContext}`;
  - `mcpCapabilities {http, sse}`;
  - `authMethods`: `oauth-personal`, `gemini-api-key`, `vertex-ai`, `gateway`;
  - `agentInfo {name: "gemini-cli", version}`.
- **`session/update` kinds actually sent:** `agent_message_chunk`,
  `agent_thought_chunk`, `tool_call`, `tool_call_update`, `usage_update {used, size}`,
  `available_commands_update`, and `user_message_chunk` (only while `session/load`
  replays history). The schema also defines `plan`, `current_mode_update` and
  `session_info_update`; Gemini never sends them. A mode change arrives as an
  `agent_message_chunk` whose text is `[MODE_UPDATE] <mode>`
  (`handleApprovalModeChanged`).
- **Agent → client requests:** `session/request_permission`. Gemini also uses
  `fs/read_text_file` and `fs/write_text_file`, but only with a client that advertises
  `fs`, and we won't. `terminal/*` is never used: shell commands always run locally.
- **`session/prompt` is answered at the end of the turn:**

  ```
  {stopReason: end_turn | cancelled | max_turn_requests | max_tokens,
   usage {inputTokens, outputTokens, cachedReadTokens?, thoughtTokens?, totalTokens},
   _meta.quota {token_count, model_usage[{model, token_count}]}}
  ```

  A rate limit is JSON-RPC error `429`, raised after `general.maxAttempts` retries (10 by
  default); each retry is announced as a thought chunk carrying `_meta.retry`.

**The stability problem is Codex's, and the policy is Codex's.** ACP itself is a
versioned open protocol, and `--acp` is no longer called experimental. But two of the
methods we need are `unstable_*`, the storage format has just changed (below), and a
minor ships every week. So:

- **Pin a tested range** in `bridge/gemini/README` and in `TESTED` in
  `bridge/gemini/protocol.js`, with a test that fails when the two disagree. Outside it
  the bridge shows a banner and does not refuse.
- **Vendor the schema as a reference.** Commit `schema.json` from
  `npm pack @agentclientprotocol/sdk@<the version Gemini bundles>` under
  `docs/acp-schema/<version>/`, so the next upgrade is a diff. Gemini's own `_meta`
  extensions are written down here, since no schema has them.
- **Tolerate what we do not know.** An unknown `session/update` kind or JSONL record is
  logged once and dropped. Neither should throw.

## Decisions

### D1 — Plan 23's seams, widened to any number of runtimes

Gemini gets a process adapter and a transcript reader behind `bridge/runtimes/`, as
Codex did. **But the seam is narrower than it looks.** Plan 23 built it for two
runtimes, and about forty places outside `bridge/runtimes/` decide by
`runtime === 'codex'` or by file name. A third runtime falls through each of them to
whichever side the `else` picks. Each assumption is wrong for Gemini.

**"Not Claude, so Codex":**

- `orchestration.js` checks a non-Claude worker's model against Codex's `model/list`.
- The runner's `limits` event carries no runtime, and `server.js` feeds every one to
  Codex's meter.
- `mcp.js` describes a non-Claude orchestrator's workers in Codex's terms.

**"Not Codex, so Claude":**

- `budget.js` gives anything not Codex a budget in dollars.
- `mcp-servers.js` would write an unknown runtime's server into Claude's config.
- The slash-palette route serves Claude's commands to anything not Codex.
- The indexes (search, images, spend, turns, tasks, PR reviews) treat any file that is
  not a Codex rollout as Claude JSONL.

**Hard-coded two-item lists:** the Agent picker, the skills, MCP and hooks pages, and
the `spawn_worker` enum.

So the first code PR (G2) is plan 23's Phase 1 again: a refactor with no Gemini in it
that sends every reader through `readerFor`, turns each two-way branch into registry
data, and adds `GET /api/runtimes` so clients stop keeping a list of their own. Its exit
check is the same: `npm test` passes unchanged.

### D2 — Content still comes from the file

`docs/api.md`'s invariant holds: **content comes from the transcript file, liveness
from the process.** Gemini writes:

- `~/.gemini/tmp/<slug>/chats/session-<YYYY-MM-DDTHH-MM>-<id8>.jsonl`. `<slug>` is the
  slugified basename of the cwd, plus `-1`, `-2` on a collision, recorded in
  `~/.gemini/projects.json`. Each project directory holds a `.project_root` marker.
  Older releases used a sha256 directory, which Gemini migrates.
- A subagent's transcript goes under `chats/<parentId>/`.

**The file is an append log, not a list of messages.** Gemini moved from rewriting a
`.json` to appending `.jsonl` recently; it still reads a `.json` and converts it to
`.jsonl` on resume. Each line is one of:

- the metadata record `{sessionId, projectHash, startTime, lastUpdated, kind, directories, summary}`,
  where `projectHash` is `sha256(cwd)`;
- a message `{id, timestamp, type: user | gemini | info | error…, content, displayContent?}`,
  where a `gemini` message adds `thoughts[]`, `tokens {input, output, cached, thoughts, tool, total}`,
  `model` and `toolCalls[]`;
- `$set`, which changes metadata;
- `$patch`, which fills in a message's content or a tool call's result later;
- `$rewindTo`, a `/rewind` that drops a message and everything after it.

A message re-appended under the same id replaces the earlier one. The reader replays
the log exactly as Gemini's own `createJsonlRecordAccumulator` does, including legacy
`.json`.

Reading the file still beats asking the process, for plan 23's reasons:

- the sidebar can list sessions without starting processes;
- `sessions.js` is built on watching files.

ACP also has no `session/list` to ask. How promptly a line lands after the stream is
unmeasured (*Still open* 2).

`GEMINI_CLI_HOME` stands in for the home directory (`homedir()` in
`core/utils/paths`). So the store is `$GEMINI_CLI_HOME/.gemini`, not `$GEMINI_CLI_HOME`,
which is how tests and recordings keep off the user's real one.

### D3 — One `gemini --acp` per conversation

ACP lets one process hold many sessions. We run one per conversation anyway, for plan
23's reasons:

- `MAX_LIVE` keeps its meaning;
- host release and adoption work per session;
- a crash takes one conversation down.

`bridge/host.js` relays bytes and needs no change. There is an extra reason here.
Gemini starts the servers in the user's `mcpServers` once for its base config and again
for every session's config, so a shared process would not save as much as it looks.

### D4 — Capabilities, plus a list of modes

Gemini reports this capability object (`docs/api.md` §*`runtime` and `capabilities`*):

```
fork:false  branchFromTurn:false  planMode:true  askUser:false  peers:false
tasks:true  scratchpad:false  slashCommands:true  steer:false  steerNow:true
images:true  allowForSession:false  send:true  delete:true  updateCheck:true
```

and `agent {name: "Gemini", product: "Gemini CLI", resume: ["gemini", "--resume"]}`.
Gemini's resume is scoped to a project, so Copy resume command prefixes `cd <cwd> &&`.

One thing does not fit a boolean: **which permission modes a runtime offers.** Gemini
has no reviewer, so our `auto` has nothing to map to. Capabilities are booleans where
"missing means true", so a list cannot go there without changing what clients may
assume. Sessions and `/api/runtimes` gain a sibling, `modes: string[]`. It is absent
when all six are offered; Gemini's leaves out `auto`. The chip draws from it.

### D5 — Permission modes stay ours

Gemini's modes are `default`, `autoEdit`, `yolo` and `plan`. Plan mode is on unless
`general.plan.enabled` is false. Over ACP the edit mode is spelled `autoEdit`; on the
command line and in settings it is `auto_edit`.

| Ours | Gemini | Notes |
|---|---|---|
| `manual` | `default` | The policy engine asks before edits and shell commands. |
| `acceptEdits` | `autoEdit` | |
| `auto` | — | Not offered (D4). |
| `plan` | `plan` | Read-only, except plan files in the plans directory. Ends in `exit_plan_mode`. |
| `dontAsk` | `autoEdit`, and the adapter answers every remaining ask with `cancel` | Ours, not Gemini's. Whether a cancelled ask ends the turn is *Still open* 3. |
| `bypassPermissions` | `yolo` | Refused under `security.disableYoloMode`, an admin's secure mode, or an untrusted folder (D7). The existing `setPermissionMode` rejection reverts the chip with a notice. |

**`session/set_mode` takes effect live, with no restart and no new process.** That is
easier than either other runtime. Claude needs a control request and Codex a value on
the next turn. Gemini echoes every change back as `[MODE_UPDATE] <mode>`, which also
reports the change `exit_plan_mode` makes itself.

### D6 — Sign-in is the user's, and the adapter never touches it

**The adapter never sends `authenticate`.** It looks harmless and is not:

- It writes `security.auth.selectedType` into the user's `settings.json`.
- When the method it is given differs from the configured one, it runs
  `clearCachedCredentialFile()`. That signs the user out.

**Not every failure is clean.** A signed-out `session/new` fails with `-32000`
("Authentication required", or "Gemini API key is missing"). But with
`selectedType: oauth-personal` and no stored credentials, Gemini starts a browser login
**while starting up, before it answers `initialize`**. With `NO_BROWSER=true` it falls
back to a user-code flow that reads stdin, which is the protocol channel.

So the adapter:

- checks the files before it spawns, and fails `gemini-signed-out` without starting
  anything;
- strips `NO_BROWSER` from the child's environment;
- gives `initialize` a timeout as a backstop.

**The checks it reads**, never the credentials themselves:

- `selectedType`, from the user, system and workspace settings;
- for an OAuth login, whether `oauth_creds.json` exists;
- for an API key, `GEMINI_API_KEY` in the environment or in `~/.gemini/.env`;
- for Vertex, its variables;
- the env order Gemini itself uses when none is set.

A banner says what to run in the terminal pane: `gemini`, and pick *Sign in with
Google*, or put `GEMINI_API_KEY` in `~/.gemini/.env`.

### D7 — Folder trust: trusted inside TGXCode's roots

In code, **folder trust is on by default**. The settings schema defaults
`security.folderTrust.enabled` to true; the docs say false and are stale. In an
untrusted folder an ACP session:

- forces the `default` mode, and refuses `set_mode` to `autoEdit` or `yolo`;
- ignores the workspace's `.gemini/settings.json` and `.env`;
- **starts no MCP servers**, so the tgxcode tools would be missing;
- runs no hooks and no custom commands.

**Decided:** the adapter passes `--skip-trust` only when the session's cwd is inside
TGXCode's configured roots (`cfg.withinRoots`). Those are folders the user already chose
to work in through TGXCode, which is how `claude -p` treats a folder too. Anywhere else
Gemini's own trust applies, and a notice says what is off and how to trust the folder
(`/permissions` in `gemini`, or `trustedFolders.json`). TGXCode never writes
`trustedFolders.json`.

### D8 — The tgxcode MCP server, and the id it cannot be told

The servers go in `session/new` and `session/load` as `mcpServers`:

```
{name: "tgxcode", command: <node>, args: [mcp.js, "--port", P, …],
 env: [XDG_DATA_HOME, XDG_CACHE_HOME]}
```

`preview` goes beside it when it is on. Gemini merges them over the user's own servers
by name (`newSessionConfig`), so nothing is written to `~/.gemini/settings.json`. Gemini
names the tools `mcp_tgxcode_<tool>`, not `mcp__tgxcode__<tool>`.

Gemini still asks before an MCP tool runs. That ask carries
`toolCall._meta["gemini-cli"].mcp {server_name, tool_name}`, so the adapter answers its
own servers' asks `proceed_always_server` without a card. That is Gemini's form of
`--allowedTools mcp__tgxcode__*`.

**The gap.** Gemini mints a session's id inside `session/new`, after the server's argv
is fixed, as Codex does. Unlike Codex, **it sends nothing per call**: it calls
`mcpClient.callTool({name, arguments}, undefined, opts)`, with no `_meta`. So
`--session-from-call` cannot work.

**Recommended: a new opt-in flag, `mcp.js --session-pending <placeholder>`.**

- mcp.js resolves the placeholder once, through a small bridge route backed by the
  pool's placeholder → minted re-key (`bridge/minted.js`).
- The mapping goes in the runner's note, so host adoption keeps it.
- A resume knows its id and passes `--session <id>` as today.

**The fallback**, if that turns out awkward: `session/load` the new id straight after
the mint with the real `--session`. That costs one MCP restart per new session
(*Still open* 7).

### D9 — The brief, without a system prompt

ACP has no system-prompt field. The available routes all fail:

- `GEMINI_SYSTEM_MD` *replaces* Gemini's whole system prompt, which is rejected.
- A `SessionStart` hook would need the user's settings, and does not fire under ACP
  anyway.

**Decided:** the brief goes with a session's first prompt as an ACP embedded
`resource` (`embeddedContext: true`, URI `tgxcode://brief`).

- The reader hides it, as it hides Claude's reminders and Codex's harness messages.
- It goes again with the first prompt after a chat compression, which could otherwise
  summarise it away. This is the one place Gemini's brief is weaker than the others'.
- `runner.js` does not pass the runtime to `briefFor` today; it has to.

## Phases

Nine PRs. Each one is independently testable and leaves `npm test` green.

| PR | What | Needs | Runs beside | Needs an account? |
|---|---|---|---|---|
| G0 | This plan | — | — | No |
| G1 | Spike, client, fixtures | G0 | G2a | Partly |
| G2a | The seam to N runtimes: bridge | G0 | G1 | No |
| G2b | The seam to N runtimes: web | G2a | G1, G3 | No |
| G3 | Gemini read-only | G1, G2a | G2b, G6, G7 | Only through G1's recordings |
| G4 | Driving Gemini | G2b, G3 | G6, G7, G8 | Yes, for the live check |
| G5 | TGXCode's machinery on Gemini | G4 | G8 | Yes |
| G6 | Version, sign-in, quota | G1, G2a | G3–G5, G7 | No |
| G7 | Skills, `GEMINI.md`, hooks, settings, MCP manager | G2a | G3–G6 | No |
| G8 | Reading beside the transcript | G3 | G4, G5 | Recordings only |

**Tests never touch a real home.** Every Gemini test sets these to a `mkdtemp` **before
its first `require`**, and asserts that the resolved Gemini home is inside it, as
`test/codex-config.test.js` does:

- `HOME`, `USERPROFILE` and `GEMINI_CLI_HOME`;
- `GEMINI_CLI_TRUSTED_FOLDERS_PATH` and `GEMINI_CLI_SYSTEM_SETTINGS_PATH`;
- `XDG_DATA_HOME` and `XDG_CACHE_HOME`.

Some things bypass `GEMINI_CLI_HOME`, so recordings must also mind them:

- `~` expansion;
- the keychain (an API key saved through `/auth`);
- `.env` discovery, which walks up from the cwd before checking `$HOME`;
- the sandbox policy file under `os.homedir()`;
- `/etc/gemini-cli/`.

The recordings therefore pass the key in the environment, never through `/auth`, and
run with a cwd one level down in a scratch directory of their own.

### G1 — Spike, client, fixtures

- `bridge/gemini/README`; `protocol.js` (`TESTED` and the method, request and update
  lists); `client.js`, which spawns `gemini --acp` (`GEMINI_BIN`, which is
  `TGXCODE_GEMINI_BIN` or `gemini`) and does `initialize`.
- `bridge/codex/rpc.js` moves to `bridge/jsonrpc.js`, since ACP is the same framing.
  `bridge/codex/rpc.js` re-exports it, so nothing that requires it changes.
- `test/fixtures/gemini/`: `record.js` drives the real handshake, as Codex's recorder
  does, and scrubs `$HOME`, emails and keys. `stub.js` replays strictly and `walker.js`
  replays and carries on.
- The vendored ACP schema.
- **Recorded without an account:** the handshake, signed-out (both the `-32000` and the
  refusal to spawn), and the model list.
- **Recorded with one:** a plain turn, two turns, a command approval, an edit approval,
  an interrupt, a plan, the tgxcode MCP tools, images, a subagent, a retry, and a
  `session/load` replay. Each scenario keeps the JSONL Gemini wrote beside its
  `.ndjson`.
- Recordings use a scratch install (`npm i --prefix <scratch>`, named by
  `TGXCODE_GEMINI_BIN`) and a scratch `GEMINI_CLI_HOME` whose `settings.json` sets
  `privacy.usageStatisticsEnabled: false`, which is on by default with no environment
  override. Sign-in for them is a scratch-home Google login or an API key given through
  `request_secret`; never the user's `~/.gemini`.

**Exit check:** fixtures exist for each event kind G3 and G4 map, and each *Still open*
question has an answer written here.

### G2a — The seam to N runtimes, bridge half

No Gemini behaviour, as plan 23's Phase 1 had no Codex behaviour.

- **Readers through the seam.** `sessions.js`'s `isCodex(rec)` dispatches,
  `turn-index`, `search-index`, `image-index`, `spend-index`, `spend-history`, `tasks`,
  `pr-reviews`, the branch point in `routes/session.js` and the user turns in
  `routes/checkpoints.js` all go through `readerFor(runtime)`, or through a file →
  runtime lookup where they only have a file.
- **"Not Claude, so Codex" made explicit:**
  - `orchestration.js` checks a worker's model against *its runtime's* list.
  - The `limits` event names its runtime.
  - The `mcp.js` description, the `windowsFor` set and `get_usage`'s text are keyed by
    runtime.
- **"Not Codex, so Claude" made explicit:**
  - `budget.js` takes the unit from the runtime.
  - `mcp-servers.js` refuses a runtime it has no writer for.
  - The slash-palette route asks the runtime for its palette.
- **The registry gains what clients and the rest of the bridge were keeping by hand:**
  - `budgetUnit`;
  - `modes`;
  - a models provider and a quota provider per runtime;
  - the enums in `skills.js`, `mcp.js` and `attempts.js`;
  - the dispatch in `/api/models` and `/api/quota`.
- **`GET /api/runtimes`**, in `docs/api.md` in the same commit.

**Exit check:** `npm test` passes **unchanged**. Four tests use `"gemini"` as their
example of an unknown runtime (`codex-schedules`, `skill-import-targets`,
`codex-orchestrator`, `runtimes`). They stay true until G3 and G4 register it, which
then move them to another name.

### G2b — The seam to N runtimes, web half

The Agent picker, `new-session/ways.js`, the skills, MCP and hooks pages, the settings
categories, the transcript's "who said it", the slash palette's cache key and the
version pills read `/api/runtimes` and registry fields instead of two-item lists. The
picker gains the install gate it never had: a runtime that is not installed is drawn
disabled, with how to install it.

### G3 — Gemini, read-only

Gemini goes in `READ_ONLY`, with `send: false` and `delete: false`, as Codex did in its
Phase 2.

- `bridge/runtimes/gemini/{transcript,tools}.js`.
- `bridge/gemini/records.js`, the accumulator.
- `bridge/gemini/items.js`, the tool-kind table the live adapter will share.
- `config.js` gains `GEMINI_HOME`, honouring `GEMINI_CLI_HOME`, and
  `TGXCODE_GEMINI_SESSIONS_DIR`.
- `sessions.js` indexes `tmp/*/chats`. A session's project comes from `projects.json`
  and `.project_root`, its title from the metadata's `summary` or else its first
  prompt. Subagent sessions are filed under their parent and never listed.
- `web/transcript/tools.js` learns Gemini's tool names, and `changes.js` takes line
  counts from the diffs Gemini records.

**Exit check:** a Gemini session started in a terminal shows up in the rail and reads
correctly, with no Gemini process started by the bridge.

### G4 — Driving Gemini

These are the runner's behaviours, mapped onto ACP. Most of plan 23's widenings
(`handshakeGates`, `init.minted`, turns as requests, `decisions`) fit Gemini as they
are.

| Ours | Gemini |
|---|---|
| Argv and env | `gemini --acp`, plus `--skip-trust` per D7. The env is Codex's (no PORT vars, no `*_SESSION_ID`, askpass, `TGXCODE_SECRETS_PORT`), minus `NO_BROWSER`, `TERM_PROGRAM` and `GEMINI_CLI_IDE_*`. The last would add include directories. |
| Handshake (gates the queue) | Check sign-in from files (D6). Then `initialize {protocolVersion: 1, clientCapabilities: {}}`, with no `fs` and no `terminal`, so Gemini reads and writes files itself as it does in a terminal. Then `session/new {cwd, mcpServers}`. A `set_mode` follows when ours is not `default`, and a `set_model` when one was chosen. |
| New session | `session/new` mints `randomUUID()` and takes no id from us, so `mintsId: true`. `init {minted}` is built in `read` from the reply's shape, and the create route already waits for it. |
| Resume | `session/load {sessionId, cwd, mcpServers}`. **It streams the whole history back as `session/update` before it replies** (`streamHistory`). `read` drops updates until the load reply, and stays pure so adoption can replay it. |
| Send a turn | `session/prompt {sessionId, prompt: [text, image…]}`. A turn is a request; its reply is the `turn-end`, carrying `usage`. Text starting with `/` or `$` is matched against Gemini's ACP commands first. |
| Busy and the activity label | `tool_call` → `tool-start`; `tool_call_update` completed or failed → `tools-done`; `agent_message_chunk` → `writing`; `agent_thought_chunk` → `thinking`, except a retry notice, which is `retry`. A `[MODE_UPDATE]` chunk moves the mode chip and is never text. |
| Hand a message to the running turn (`_handOver`) | **Not possible.** A second `session/prompt` aborts the first (`this.pendingPrompt?.abort()`), and Gemini's model steering exists only in its own TUI, as an experiment. The adapter emits no `lifecycle` events, so `_handOver` never fires and the queue holds a message until `turn-end`. `steer: false`. |
| Stop, steer now | `session/cancel`, then wait for the prompt to answer `{stopReason: "cancelled"}`, then send the next. A pending permission request is answered `{outcome: {outcome: "cancelled"}}`, which ACP requires of a client that cancels. "Not currently generating" means there was nothing to stop, and counts as success. With no answer in time, `reason: 'timeout'` and the process is killed, never `refused`. |
| Approval card | `session/request_permission {options[], toolCall {kind, title, content, locations, _meta}}`. The card draws `decisions` from `options`, so `allowForSession: false` (below). The request's id goes in the note's `pending`, as Codex's does. |
| AskUserQuestion | **Not possible.** ACP mode removes the `ask_user` tool (`if (!interactive \|\| isAcpMode) extraExcludes.push(ASK_USER_TOOL_NAME)`). The model asks in prose and the composer answers. `askUser: false`. |
| MCP elicitation | **Not possible.** Gemini's MCP client registers only `roots`. |
| Plan card | `exit_plan_mode` arrives as a permission ask offering only Allow and Reject. The card shows the plan file named by the tool's `plan_path`. Approve is `proceed_once`, after which Gemini changes mode itself and says so in `[MODE_UPDATE]` (*Still open* 4). Revise is a reject, with the feedback sent as the next turn: a `followUp`, as Codex's plan card is. |
| Model | The `new` and `load` replies carry `models {availableModels, currentModelId}`. `unstable_setSessionModel` switches the model **live**; it is not persisted and not validated. If it comes back method-not-found, the fallback is Codex's: replace the process with `-m`. The pickers fill from `gemini models list -o json`, cached, which needs no session (*Still open* 11). The documented aliases `auto`, `pro`, `flash` and `flash-lite` are the floor. |
| Effort | Not on ACP. Thinking is set by `modelConfigs` in settings (`thinkingBudget`, `thinkingLevel`). `/api/models` answers `efforts: []`, and the picker hides. |
| Images | `{type: "image", mimeType, data}`, base64. Whether a `resource_link` to the staged file works instead, which would keep base64 out of the host's 8 MiB log, is *Still open* 5. |
| Context use | `usage_update {used, size}` → `context`. |
| `classifyError` / exit | ENOENT → `no-gemini`. `-32000` → `gemini-signed-out`, and the message is handed back. The final `429` → `usageLimit`. A turn can sit through ten silent retries first, which the stall clock has to allow. |
| Delete | `gemini --delete-session <id>`, run in the session's cwd, since sessions are per project. Gemini also removes its own artifacts for the session. We never `rm` its files. `delete: true` (*Still open* 11). |

**Approval decisions**, from Gemini's options:

- **`proceed_once`** ("Allow") → once.
- **`proceed_always`** ("Allow for this session"), **`proceed_always_server`** and
  **`proceed_always_tool`** (for MCP tools) → session.
- **`proceed_always_and_save`** → *persistent*: "for all future sessions", written into
  Gemini's policy files. Gemini offers it only when the user has turned on
  `security.enablePermanentToolApproval`. The button says so and gets no shortcut, as
  Codex's execpolicy amendment does.
- **`cancel`** ("Reject") → deny. The tool fails with "canceled by the user".
- `security.disableAlwaysAllow` removes every "always" option. The card draws what is
  there.

**Exit check:** the runner test's three assertions pass against the Gemini walker:

1. nothing is left in flight;
2. the next message is delivered;
3. the stopped turn is not delivered again.

An approval also survives `npm run dev` being restarted, including a `session/load`
replay, and a test pins that `authenticate` is never written.

### G5 — TGXCode's machinery on Gemini

- **MCP and the brief:** injection and `--session-pending` (D8), and the brief resource
  (D9).
- **`bridge/mcp-calls.js`** learns `mcp_<server>_<tool>`, so `suggest_session` makes its
  card and its task.
- **`runtime: "gemini"`** on drafts, schedules, orchestrator tasks and attempts.
  `spawn_worker` and `create_project` take their enum from the registry.
- **A Gemini worker's model** is checked against Gemini's list.
- **The orchestrator brief** says which runtime it runs on. `windowsFor` leaves Gemini
  out, since it has no windows.
- **Dev-server attribution:** `TGXCODE_SESSION_ID` on a resume, where the id is ours to
  give. A brand-new session's commands go unattributed until its first restart.
- **The PR gate:** a Gemini schedule reviews with the ordinary prompt, as Codex did
  before `review/start`, and reads `VERDICT:` from the last message. Gemini has no
  review mode.

### G6 — Version, sign-in, quota

- **`bridge/gemini/version.js`:** `gemini --version` against npm's
  `@google/gemini-cli` dist-tags and `TESTED`, shaped like `codex/version.js`, with no
  update button.
  - The TUI updates itself (`general.enableAutoUpdate`, on by default). `--acp` never
    does. So the installed version moves whenever the user runs `gemini` in a terminal,
    and `staleSessions` and the banner are how anyone finds out.
- **`bridge/gemini/quota.js`:** sign-in state from files (D6), and tokens used.
  - **No windows.** Code Assist does have a per-model quota (`retrieveUserQuota`,
    `remainingFraction` buckets), but it is fetched inside Gemini with Gemini's OAuth
    token, and nothing of it reaches an ACP client. Reading that token ourselves is not
    on.
  - The meter is `runtimes.gemini` on `/api/quota`.

### G7 — Skills, `GEMINI.md`, hooks, settings, the MCP manager

- **Skills.** Gemini reads the agentskills.io `SKILL.md`, as Claude and Codex do. Its
  tiers, from lowest precedence:
  - built-in (`bundle/builtin/`);
  - each extension's;
  - the user's `~/.gemini/skills` and `~/.agents/skills`;
  - the workspace's `.gemini/skills` and `.agents/skills`.

  Within a tier, `.agents` wins.

  **A project's `.agents/skills` is therefore read by Codex and Gemini both**, and
  `~/.agents/skills` by Gemini, though nothing in TGXCode lists it today. So a root, and
  every row, gains `runtimes: [...]`. `runtime` stays as its first entry for clients
  that read only that.

  The Skill Manager gains a Gemini target: `~/.gemini/skills` for user scope,
  `.agents/skills` for project scope. Installing for Codex and Gemini into one project
  writes once, since `resolveTargets` already de-duplicates by directory. A skill is
  turned on by the model's `activate_skill`, which asks first, so it is an ordinary
  card.
- **`GEMINI.md`.** `~/.gemini/GEMINI.md` and the project's own become a `gemini-md`
  entry in `claude-docs.js`. `context.fileName` can make Gemini load other names instead
  (`AGENTS.md`, `CLAUDE.md`), and the editor says which it loads. There is no
  `save_memory` tool in 0.74. The model edits `GEMINI.md`, or a private `MEMORY.md`
  under `tmp/<slug>/memory/`.
- **Hooks.** Gemini's events are `BeforeTool`, `AfterTool`, `BeforeAgent`, `AfterAgent`,
  `BeforeModel`, `BeforeToolSelection`, `AfterModel`, `SessionStart`, `SessionEnd`,
  `Notification` and `PreCompress`. Their shape in `settings.json` is Claude's, with
  timeouts in ms. They run only in a trusted folder.

  **Under ACP only some fire.** `BeforeAgent`, `AfterAgent`, `BeforeModel`,
  `AfterModel`, `PreCompress` and `SessionEnd` do. `BeforeTool`, `AfterTool`,
  `Notification` and `SessionStart` do not: ACP's tool path skips the scheduler they
  live in. The Hooks page gets a read-only Gemini tab that says which of a user's hooks
  will run in a TGXCode session. No hook run reaches an ACP client, so there are no
  hook-run rows.
- **Settings.** Gemini's settings are JSON with comments allowed, not TOML, so a
  curated tab reads and writes them with stamps (`jsonfile.js`).
  - **Keys:** `model.name`, `general.sessionRetention`, `general.enableAutoUpdate`,
    `privacy.usageStatisticsEnabled`, `general.plan.enabled`, `useWriteTodos`,
    `security.enablePermanentToolApproval`, `security.folderTrust.enabled`,
    `context.fileName` and `tools.sandbox`. `modelConfigs`, where thinking lives, is
    read-only.
  - **A file with comments is refused** rather than stripped. The system layers
    (`/etc/gemini-cli/…`) are shown overriding.
  - **Retention is on by default:** 30 days, cleaned up **on every launch, `--acp`
    included**. Gemini deletes its old sessions itself, and the sidebar loses them. The
    tab says so; TGXCode never changes it.
- **The MCP manager.** Lists the user's and the project's `mcpServers`, with
  extensions' read-only. Adds and removes go through `gemini mcp add|remove`, always
  with an explicit `-s`, since the default scope is the project.

### G8 — Reading beside the transcript

Codex's *Reading beside the transcript*, for Gemini:

- search through the Gemini reader;
- spend as tokens only, in a card of its own (no prices; a Google-login plan is not
  billed per token);
- images from `inlineData` parts;
- the retention notice.

## Parity at a glance

✅ direct · 🟡 works, differently · ❌ not possible with Gemini today

| Feature | | How, or why not |
|---|---|---|
| Warm process per conversation, queue, host adoption | ✅ | D3 |
| Transcript view | ✅ | The JSONL accumulator, D2 |
| Tool approvals | ✅ | `request_permission` options as `decisions` |
| Approvals surviving a bridge restart | ✅ | The note records the JSON-RPC id |
| Stop / steer now | ✅ | `session/cancel`, then the next prompt |
| Mid-turn message | ❌ | A second prompt aborts the first; steering is TUI-only |
| AskUserQuestion | ❌ | `ask_user` is removed under ACP |
| MCP elicitation | ❌ | Gemini's MCP client does not offer it |
| Plan mode | 🟡 | An `exit_plan_mode` permission ask; Revise is the next turn |
| Permission modes | 🟡 | Live `set_mode`; no `auto` (D5) |
| Model | ✅ | Live `unstable_setSessionModel`, with a restart fallback |
| Effort | ❌ | Thinking is a settings matter |
| Images | ✅ | ACP image blocks |
| Fork, branch from a turn | ❌ | No ACP method. Copying the JSONL with `$rewindTo` would write into Gemini's store; measure first |
| tgxcode MCP tools, suggestion cards, handoff | 🟡 | `mcpServers` on the session; the id through `--session-pending` (D8) |
| Brief | 🟡 | An embedded resource on the first prompt, re-sent after a compression (D9) |
| Checklist / boards | ✅ | `write_todos`, whose five statuses map onto TodoWrite's three plus a marker |
| Subagents | 🟡 | `invoke_agent` rows; their transcripts filed under the parent |
| Slash commands | 🟡 | Six over ACP (`memory`, `extensions`, `init`, `restore`, `about`, `help`). Custom commands and MCP prompts are not available there |
| Quota | 🟡 | Sign-in and tokens; no windows reach a client |
| Scheduling, PR gate | 🟡 | `runtime` on rows; a review is an ordinary turn |
| Orchestrators, workers | ✅ | Re-keyed on mint like Codex's |
| Delete | ✅ | `gemini --delete-session` |
| Skills | ✅ | Same format; `.agents/skills` shared with Codex |
| Settings, memory, hooks, version | 🟡 | JSON settings we can write; hooks read-only and partly silent under ACP |
| Peers, scratchpad | ❌ | As for Codex |

## Risks

- **The rate of change, which is the big one.** Weekly minors, `unstable_*` methods, a
  storage format that has just moved, docs behind the code, and a CLI that updates
  itself from the TUI. The mitigations are plan 23's:
  - pin and banner;
  - a vendored schema;
  - replay fixtures;
  - tolerance of the unknown;
  - capabilities that turn off at runtime.

  **Budget an upgrade pass about every two minors**, which is roughly fortnightly.
- **Sign-in.**
  - `authenticate` signs the user out (D6).
  - A login can start before `initialize`.
  - `NO_BROWSER` reads stdin.

  Each has a guard and a test.
- **Folder trust is on by default** and silently disables MCP and the modes (D7).
- **Gemini deletes sessions after 30 days**, on every launch including ours.
- **The history replay on `session/load`** lights up busy, or fills the host log, if it
  is not gated.
- **Telemetry and account terms.** Usage statistics are on by default; that is the
  user's setting. We show it and do not change it. Scratch homes turn it off.
- **Sandboxing.** `tools.sandbox` or `GEMINI_SANDBOX` re-executes the CLI inside a
  container, where every path differs. Unsupported in v1, with a notice.
- **The no-dependencies rule.** The JSON-RPC client is hand-written and shared with
  Codex. `@agentclientprotocol/sdk` is a schema to read, never a package to install.
- **The phone.** `runtime: "gemini"`, `modes`, `/api/runtimes`, the Gemini meter and the
  new `send-failed` kinds are wire surface. Each lands in `docs/api.md` with the PR that
  adds it.

## Still open

What G1 must measure. Answers are folded into the sections above and indexed in a
*Measured on 0.74.x* table here.

1. Does a `session/new` with no prompt leave a chat file? If it does, the sidebar gains
   empty rows and the model list cannot come from a throwaway session.
2. How promptly do JSONL lines, and `$patch` lines, land after the stream? D2 depends on
   it.
3. Does a cancelled permission end the turn? `dontAsk` and the plan card's Revise depend
   on it.
4. Which mode does approving `exit_plan_mode` leave the session in, with no interactive
   choice to make?
5. Does a `resource_link` to a staged image reach the model as an image?
6. Under `--acp`, does the launcher relaunch itself as a child (it does by default, for
   memory), and do signals from the host reach the child? `GEMINI_CLI_NO_RELAUNCH` is
   the lever.
7. Does `--session-pending` hold up, or is D8's reload fallback needed?
8. How is a chat compression recorded on disk?
9. How does an MCP tool call look in the JSONL?
10. How large is a `session/load` replay in the host's log?
11. Do `gemini models list -o json` and `gemini --delete-session` need sign-in?
12. What does starting the user's MCP servers twice per session (D3) cost?
