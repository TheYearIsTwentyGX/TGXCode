# 25 — MCP servers, subagents, and MCP elicitation

Three gaps that other Claude Code front ends had closed:

- No page listed the MCP servers a session would load, or let you change them.
- No page wrote `.claude/agents`.
- An MCP server that asked the person for input mid-call never reached them.

Bridge: `bridge/mcp-servers.js`, `bridge/subagents.js`, `bridge/elicitation.js`,
`bridge/trash.js`, `bridge/routes/mcp-servers.js`, `bridge/routes/subagents.js`.
Pages: `web/mcp/`, `web/subagents/`, `web/transcript/elicitation.js`.
Contract: `docs/api.md` §*MCP servers*, §*Subagents*, and the elicitation ask under
`POST /api/sessions/:id/permission`.

## Elicitation: what happened before, measured

**Claude Code 2.1.333 forwards every MCP `elicitation/create` over stream-json.** It
arrives as:

```
control_request {subtype: "elicitation", mcp_server_name, message, mode: form|url,
                 url?, elicitation_id?, requested_schema?, property_order?, title?,
                 display_name?, description?}
```

It expects `{action: accept|decline|cancel, content?}` back. Its MCP client advertises
`elicitation: {}`, so servers do elicit. The bridge answered every `control_request`
other than `can_use_tool` with an error, and the CLI turns an error into
`{action: "cancel"}`.

**Run against a fixture server** (`test/fixtures/elicit-mcp.js`, driven with
`claude -p --no-session-persistence --strict-mcp-config`):

- The old error reply reached the server as `elicitation cancel: null`.
- The new reply reached it as `elicitation accept: {"plan":"pro","seats":3}`.

**Codex sends `mcpServer/elicitation/request`** and got `-32601` from the `default:`
branch. Its request and response shapes are in the 0.172.0 schema. The adapter is
tested against them, not against a live turn. A live turn needs Codex's own home,
which holds its auth, and the work was not allowed to write there.

So elicitation is an ask now: `kind: "elicitation"`, beside tool, plan and question.

## Decided

**Elicitation reuses `pendingPermission`.** It does not get a channel of its own. That
gives it everything the other asks already have:

- the hold and the push when nobody is attached
- notifications and the multi-window 409
- surviving a restart in the session host
- the waiting label, the boards, and the settle wake

The cost is the one-ask-per-process rule. An elicitation that arrives while another ask
is up supersedes it, and the superseded one is cancelled. In Claude that needs parallel
tool calls, one asking permission while another elicits, which is rare enough to accept.

**How each answer reaches the server:**

| What happened | MCP action |
|---|---|
| Submit | `accept`, with the content checked against the fields first. A bad answer is a 400 and the card stays up |
| Decline | `decline` |
| Cancel | `cancel` |
| Anything the bridge does by itself (no viewer, stop, superseded) | `cancel`. Nobody said no, so it is not a `decline` |

**Never delegated.** A worker's elicitation is a form for a person, often asking for
something only they know.

- The orchestrator gets an inbox `update` saying the worker is waiting, and nothing it
  can answer.
- The no-viewer rule applies to it as to anybody's ask.
- It is pushed even though the worker's other asks are not.

**Untrusted text.** Everything in an elicitation came from an MCP server, so the card
draws it as text and caps the lengths. A `url` is shown with its host and opened only
when Open is pressed. A schema the card cannot draw is declined, with a notice saying
so, rather than drawn as half a form. That covers nested objects and Codex's device
verification.

**MCP: Claude Code's CLI writes Claude's servers.**

- Add is `claude mcp add-json -s <scope> <name> -`, with the JSON on stdin. Remove is
  `claude mcp remove -s <scope> <name>`. An edit is a remove and an add, and the old
  entry goes back if the add fails.
- Why the CLI:
  - Every running session rewrites `~/.claude.json` through its own merge-on-save.
  - The CLI validates the entry and owns which scope is which file.
  - It keeps us right when that layout changes. `test/mcp-servers.test.js` runs the real
    CLI against scratch files when one is installed, to catch exactly that.
- Stdin, because argv is visible to `ps`.
- `add-json -` refuses stdin when it sees `CLAUDE_CODE_CHILD_SESSION`. That is its guard
  against a model adding a server the permission prompt would not show. A bridge started
  from a session inherits the variable, so the bridge strips the session markers before
  it runs `claude mcp`. The write is a person's, from a form that showed them the server.

**The one hand edit is the on/off switch.** No CLI covers it.

- `/mcp disable` writes `projects[<key>].disabledMcpServers`, and so does the bridge:
  that one array, re-reading the file and comparing its stamp immediately before an
  atomic rename, with retries.
- It is best-effort. A `claude` that rewrites the file from a stale copy afterwards
  could still undo it. Claude Code's merge-on-save makes that unlikely; nothing here
  prevents it.
- `<key>` is Claude's own: the nearest `.git` up from the project, and for a linked
  worktree the main checkout. This was measured, because `claude mcp add -s local` from
  a worktree lands on the main checkout's entry.

**Codex goes through its app-server**, as `codex-config.js` does: `config/read` to list,
`config/value/write` on `mcp_servers.<name>` to write. `value: null` removing a server
was measured against a scratch `CODEX_HOME`, not assumed.

**Secrets never leave masked.** The bridge masks:

- `env` and header values
- the value after a credential-named flag
- URL passwords and query values
- strings under credential-named keys

An edit sends the masked object back to mean "keep it", and the bridge puts the stored
value in its place. Args carry the index they were masked at, so inserting one before
them keeps the right value.

**Stamps per entry, not per file.** Claude rewrites `~/.claude.json` on every start, so
a file stamp would refuse almost every save.

**Status is on request.** `claude mcp list` starts every stdio server and waits up to
30 s on each, so it runs behind a button, with a minute's cache. Names it reports that
no file explains (claude.ai connectors, managed servers) are listed as *Elsewhere*.

**Subagents: the Skills pattern, pointed at files.** Each agent is addressed by the
absolute path the list gave. It must sit in a root and not be a symlink. Writes are
stamped, and delete moves the file to `agents-trash`.

- A form save rewrites only the frontmatter keys whose value changed, in place. `color`,
  `hooks`, comments and the body survive an edit made here.
- The Source view writes the whole file.

**`CLAUDE_CONFIG_DIR` is honoured, by these two modules only.** Claude Code reads
`.claude.json` and `agents/` from there when it is set. It is also how a dev bridge
points them at scratch files: the worktree guard refuses a different `HOME`.

## Not done

- **A live Codex turn that elicits.** The reason is above.
- **OAuth sign-in for an MCP server** (`claude mcp login`, Codex's
  `mcpServer/oauth/login`). The page shows *needs sign-in* and leaves that to a terminal.
- **Project `.mcp.json` approval** (`enabledMcpjsonServers` / `disabledMcpjsonServers`
  in settings). Its state shows as *pending* or *rejected* in the status check. Approving
  is still Claude Code's own prompt.
