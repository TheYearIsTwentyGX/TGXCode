# 29 — Several Claude and Codex accounts

**Effort:** L, in five stages · **Depends on:** nothing · **Used by:** 28's first-run wizard ·
**Touches:** new `bridge/accounts.js`, `bridge/account-homes.js`, `bridge/account-login.js`,
`bridge/routes/accounts.js`, `web/settings/accounts.js`; both `bridge/runtimes/*/process.js`,
`bridge/flags.js`, `bridge/usage.js`, `bridge/codex/quota.js`, `scripts/quota-statusline.py`,
`web/quota.js`, `web/new-session/dialog.js`, `app/main.js`, the orchestrator modules, `docs/api.md`

> Design note. The user asked for logins managed inside the app: several per provider, a
> choice when a chat starts, a choice per orchestrator worker with a switch to force the
> orchestrator's own, and login links opened in the preview with the code pulled for you.
> S0, the spike, and S1 to S3 are done; *S0 findings* says what was measured. The three questions
> it left for the user are answered under *Decided*.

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
  the sign-in view can read without reading the page. After that, a paste box.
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

- **A `claude` typed in an account's terminal pane** makes a session with no flag, so the
  app resumes it on the built-in account.
- **`settings.json` is shared**, so an `env` block or `apiKeyHelper` in it outranks a login
  on every account.
- **Codex set to keep its login in the system keyring** has still not been looked at. Two
  accounts might share one entry there.
- **An agent's own memory and plans are reached through the links.** Only the login files
  are denied to it. Still to be tried by hand with a real second account.
- **Removing an account closes its idle processes** and refuses while anything else runs in
  its directory, which it reads from `/proc`. Without one it sees only this bridge's own.

## S2 as built

`bridge/account-login.js` runs the sign-in, `web/account-login.js` is its dialog,
`web/settings/accounts.js` the Settings group, and `app/login-view.js` the view the page is
shown in. What turned out differently from the plan above:

- **The last page's address is enough by itself.** It holds `code` and `state`, and asking
  the CLI's own listener for it finishes the sign-in. So the bridge replays it, for Claude
  and Codex alike, and only when it is this attempt's `redirect_uri` with this attempt's
  `state`. A `code#state` pasted from Claude's other page goes to `claude_oauth_callback`.
- **A refused code ends the sign-in.** The CLI gives up on the attempt, so there is nothing
  to retry; the dialog offers to start again.
- **An account exists only once somebody has signed in to it.** Until then its directory
  carries a marker, and a later sign-in clears away any that was abandoned.
- **`claude auth status --json` exits 1 when signed out**, with the same JSON on stdout. The
  answer is read, not the exit code.
- **The page is in the dialog, not in the preview pane.** The preview keeps its cookies and
  an agent can drive it. The view has a cookie jar in memory, one per attempt. The endpoint
  an agent drives lists only guests in the preview's own session, and everything it can do
  to a page, typing a secret included, goes through that list. `test/preview-cdp.test.js`
  holds that.
- **There is no terminal fallback.** `claude auth login` in a pane would need the account's
  directory in its environment before the account exists, and the paste box covers the case
  it was for.

**Not measured**, because each needs a real second account: a sign-in carried to its end, the
names `claude auth status` gives to who signed in (`email`, `orgName` and
`subscriptionType` are assumed), and the view on a real desktop build.

## S3 as built

`bridge/account-quota.js` keeps a meter per added account and files each reading under the
account its process was started on. The built-in accounts keep their meters, files and
beacon, and the fields they always had on `GET /api/quota`.

- **`get_usage` is described after all**, in the types the Agent SDK publishes
  (`SDKControlGetUsageResponse`): percentages 0-100, ISO reset times, and `skip_behaviors`,
  without which the CLI reads a week of transcripts to answer. It is marked experimental, so
  the reader takes only the fields it knows and calls anything else no reading. **Still not
  seen from a signed-in account.**
- **The beacon is the second choice**, and can meet a folder-trust prompt: trust is in the
  account's own `.claude.json`. One failure stops the automatic tries until Refresh.
- **A terminal's status line** files by `CLAUDE_CONFIG_DIR`, so one open on an added account
  no longer writes over the built-in one's numbers.
- **A new account is called "Account 2"**, not after who signed in. A name goes to phones and
  to orchestrators, and whose login it is does not.

## S4 as built

`resolveWorkerAccount` in `bridge/orchestrators.js` decides, `spawn` in
`bridge/orchestration.js` applies it, and `prefs.accounts.workers` is the setting.

- **A worker nobody chose for runs on the orchestrator's account**, not on the default.
- **An account past the cutoff is refused at spawn.** Starting there would have paused
  everything a moment later, which an orchestrator looking for room elsewhere could not have
  meant. It holds with one account per provider too.
- **The brief lists names and not percentages.** It is written once, when the process
  starts; `get_usage` has the numbers of the moment.
- **A template stores a Claude account**, as it stores no provider.

## Decided

By the user:

1. **The pill** follows the open chat's account, with a coloured dot for each other one.
2. **Workers:** the orchestrator may choose by default. The user can switch to *Always the
   orchestrator's account*.
3. **Shared:** accounts share chats, settings, skills and MCP servers.
