# 29 — Several Claude and Codex accounts

**Effort:** L, in five stages · **Depends on:** nothing · **Used by:** 28's first-run wizard ·
**Touches:** new `bridge/accounts.js`, `bridge/account-homes.js`, `bridge/account-login.js`,
`bridge/routes/accounts.js`, `web/settings/accounts.js`; both `bridge/runtimes/*/process.js`,
`bridge/flags.js`, `bridge/usage.js`, `bridge/codex/quota.js`, `scripts/quota-statusline.py`,
`web/quota.js`, `web/new-session/dialog.js`, `app/main.js`, the orchestrator modules, `docs/api.md`

> Design note. The user asked for logins managed inside the app: several per provider, a
> choice when a chat starts, a choice per orchestrator worker with a switch to force the
> orchestrator's own, and login links opened in the preview with the code pulled for you.
> S0, the spike, is done; *S0 findings* says what was measured. Three questions are still
> with the user, under *Still open*.

## The idea

One config directory per account, chosen by environment variable when a session's process
starts: `CLAUDE_CONFIG_DIR` for Claude, `CODEX_HOME` for Codex. Both CLIs document this,
and T3 Code's docs describe the same approach (its source was not read).

```
~/.claude, ~/.codex                 the "default" account, used with the variable unset
~/.local/share/tgxcode/accounts/    0700
  claude/<id>/                      CLAUDE_CONFIG_DIR
  codex/<id>/                       CODEX_HOME
```

An added account keeps its **login** to itself and shares the **rest** with the default
home through symlinks. Everything here that lists, searches or resumes a conversation
reads one projects directory, so sharing leaves all of it alone, and a chat can move to
another account and carry on.

`accounts.json` in the state directory holds `{id, runtime, label, color, createdAt,
signedIn, checkedAt, identity: {email, org, plan}}` per account and a default per runtime.
It holds no token. A session's account is a flag beside its title (`bridge/flags.js`); no
flag is the built-in default, so no existing session changes.

## Rules

- **Tokens belong to the CLIs.** The bridge never opens `.credentials.json` or
  `auth.json`. Who is signed in comes from `claude auth status --json` and Codex's
  `account/read`. Login URLs, codes and `state` values are never logged.
- **Never spend another account by surprise.** A session whose account was removed is
  refused with "pick an account". Nothing switches account by itself when a limit is hit.
- **The default account is not special-cased by path.** Its variable stays unset:
  `CLAUDE_CONFIG_DIR=~/.claude` is *not* the same thing, because `.claude.json` would then
  be looked for inside it.
- **Inherited credentials are dropped for an added account.** `ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` all outrank a login.

## Login

One attempt per provider at a time: `starting → waiting → done | failed | cancelled`.

- **Claude:** the control request `claude_authenticate` gives an `automaticUrl`, which
  returns to the CLI's own localhost listener, so there is no code to copy. The
  `manualUrl` is the fallback: its last page has `code` and `state` in its address, which
  the preview can read without reading the page. After that, a paste box, then
  `claude auth login` in a terminal pane.
- **Codex:** `account/login/start` with `chatgpt`, which returns to `127.0.0.1:1455`, or
  `chatgptDeviceCode`, which gives a code to type.
- **The login tab needs its own cookies.** `persist:preview` may already be signed in as
  the first account and would add it a second time. It must also be out of reach of an
  agent driving the preview. Both are in `app/main.js`, so they need a new desktop build;
  until then login opens in the normal browser.
- Google refuses embedded browsers (26), so *Open in my browser* is always offered.
- 28's wizard calls the same routes for the `default` account.

## Stages

| Stage | What |
|---|---|
| S0 | The spike below |
| S1 | Accounts, their homes, and a session's choice. Nothing visible with one account |
| S2 | Login, Settings › Accounts, the Start dialog's picker |
| S3 | Quota per account, and the pill |
| S4 | Orchestrators: an account per worker, the force-own switch, the cutoff per account |

## S0 findings

Measured on Claude Code 2.1.358 and Codex 0.180.0, in temporary homes with nothing signed
in. Turns ran against small local stand-ins for the two APIs, so no quota was spent and no
real login was touched. A Codex binary was unpacked in a scratch folder, not installed.

**The control requests are real**, over `claude -p --input-format stream-json`:
- `claude_authenticate {loginWithClaudeAi: true}` answers
  `{manualUrl, automaticUrl}`. The second has `redirect_uri=http://localhost:<port>/callback`.
- `get_usage` answers `{session, subscription_type, rate_limits_available, rate_limits,
  behaviors}` without a turn. Signed out, `rate_limits` is null. **Its shape signed in is
  not measured**, and neither is finishing a login: both need a real second account.
- Codex's two login types answer `{loginId, authUrl}` and `{loginId, verificationUrl,
  userCode}`, and `account/login/cancel` works.

**Symlinks survive.** No CLI replaced one:

| Shared | How it was written | Result |
|---|---|---|
| Claude `settings.json` | `claude plugin disable`, `marketplace add` | Written through, even before the target existed |
| Claude `plugins/`, `projects/`, `sessions/` | Installing a plugin, three turns | Written through |
| Codex `config.toml` | `config/value/write` | Written through |
| Codex `session_index.jsonl` | `thread/name/set` | Written through |
| Codex `sessions/`, `archived_sessions/` | Turns, `thread/archive` | Moved between them correctly |

**One conversation, two accounts.** A Claude session started in the default home, resumed in
an added one and resumed back kept its whole history in one transcript. A Codex thread did
the same. Two Codex processes in different homes ran at once with every database passing
`integrity_check`, and a thread open in one was refused in the other ("already has an active
writer"), so sharing `thread-writer-locks/` keeps that protection.

**Three rules came out of it.**
1. **A shared directory must exist before it is linked.** A link to a missing directory
   breaks the CLI: its `mkdir` fails with `ENOENT`. A link to a missing *file* is fine.
2. **Codex's databases go through `CODEX_SQLITE_HOME`, not links.** Their names carry a
   schema number (`state_5.sqlite`), so a list of links would miss the next one and split
   the state in two. The variable puts all of them in the default home.
3. **`.claude.json` stays private.** The CLI writes through a link to it, so linking would
   not break, but the file holds `oauthAccount`: two accounts would overwrite each other's
   identity.

**MCP servers: merge, under the CLI's lock.** They live in `.claude.json`, so a private file
means carrying them over. Three ways were tried:
- *Symlink the file.* Rejected by rule 3.
- *Pass `--mcp-config ~/.claude.json`.* It works and copies nothing, but misses a project's
  local servers, and a `claude` typed in a terminal pane would have none.
- *Merge.* Chosen. Only `mcpServers` and `projects[*].mcpServers` are written, by an
  atomic rename while holding `.claude.json.lock`, the directory the CLI itself locks
  with. Merged while a session was running, the servers, `oauthAccount` and
  `hasCompletedOnboarding` all survived it, and the next start listed both scopes.

A server that signs in with OAuth keeps its token with the login, so it needs signing in
once per account.

**Not checked:** a finished login, quota numbers for a signed-in account, and an MCP server
with OAuth.

## S1 as built

`bridge/accounts.js`, `bridge/account-homes.js` and `bridge/routes/accounts.js`. The runner
asks for the account's environment at every spawn and lays it over the adapter's; the
session's terminal pane and the standing line ask the same way. Known limits:

- **Nothing adds an account yet.** That is S2, with the picker. Until then drafts,
  templates and schedules start on the default, and so do workers until S4.
- **A `claude` typed in an account's terminal pane** makes a session with no flag, so the
  app resumes it on the built-in account.
- **`settings.json` is shared**, so an `env` block or `apiKeyHelper` in it outranks a login
  on every account.
- **Codex set to keep its login in the system keyring** has not been looked at. S2 should
  check it before offering a second Codex account.
- **An agent's own memory and plans are reached through the links.** Only the login files
  are denied to it. To be tried by hand with a real second account in S2.
- **Removing an account closes its idle processes** and refuses while anything else runs in
  its directory, which it reads from `/proc`. Without one it sees only this bridge's own.

## Still open

1. **The pill:** follow the open chat's account, with a dot for each other one
   (*recommended*), or show every account's numbers?
2. **Workers by default:** may the orchestrator choose (*recommended*), or always its own
   account?
3. **Shared or separate:** share chats, settings, skills and MCP servers (*recommended*), or
   keep each account apart? Apart, a chat could not move between accounts, and
   `bridge/sessions.js` would have to index several projects directories. S1 keeps the
   choice in one place, `bridge/account-homes.js`.
