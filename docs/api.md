# The bridge API

What a client needs to know to talk to the bridge. `web/app.js` (desktop) is one
client; the native Android app in `~/Other/tgxcode-mobile` is the other, and this
document exists so that it is a *client* rather than a rewrite.

There used to be a third — a phone-shaped web page at `/m` — and it is gone. The
phone surface is the Android app now, so a feature the phone needs is a field in
here, not a page in `web/`.

Anything a client needs and cannot get from here is a gap in the API, and belongs
fixed here rather than worked around in the client.

**The app was called Claude Sessions until the rename to TGXCode.** Every name a
client can see changed with it, and every old one is still accepted, so a client
built against the old names keeps working:

| Was | Is | Old name still… |
|---|---|---|
| `X-Claude-Sessions-Client: 1` | `X-TGXCode-Client: 1` | accepted by the CSRF guard |
| cookie `cs_token` | cookie `tgx_token` | read; never set; expired by `/pair/forget` |
| `~/.local/share/claude-sessions/` | `~/.local/share/tgxcode/` | a symlink to the new directory |
| `CLAUDE_SESSIONS_<X>` variables | `TGXCODE_<X>` | read when the new one is unset |
| `/api/health` `app: "claude-sessions"` | `app: "tgxcode"` | reported by an older bridge |
| `<meta name="cs-token">`, `cs-prefs`, `cs-keymap`, `cs-host` | `tgx-token`, `tgx-prefs`, `tgx-keymap`, `tgx-host` | read by `web/` beside the new |
| MCP tools `mcp__claude-sessions__*` | `mcp__tgxcode__*` | in transcripts written before it |
| `live.entrypoint` `"claude-sessions"` | `"tgxcode"` | on sessions started before it |

**This file is the contract, not a summary of one.** The Android client adds no
code to this repository and cannot read `bridge/`; it is written against this
document alone. So a change to the wire surface that is not written down here does
not fail a test — it produces a client that renders the wrong thing and a session
spent finding out why. Field *types* are given wherever a name alone would mislead,
because that is the mistake this file has actually made: four fields were listed by
name and turned out to be objects. See CLAUDE.md §*Leave `docs/api.md` true before
you land*.

## The invariant that shapes everything

**Content comes from the transcript, never from the process.**

The bridge drives `claude` over stdio, but it never renders what comes back. Every
message, tool call and result a client displays is re-read from Claude Code's own
`.jsonl` transcript on disk. That is what makes a session started in a terminal
look identical to one started here, and it is why there is no de-duplication
problem to solve.

The one sanctioned exception is **liveness** — `runner-status`, `permission-request`
and friends are state *about* a turn, not content *of* it.

A client that renders from a token stream reintroduces exactly the problem this
design avoids. Do not.

## Authentication

A token is created on first run at `~/.local/share/tgxcode/token`
(mode `0600`), 32 random bytes as base64url. Every `/api/` route requires it except
`GET /api/health`.

Three accepted forms, and **any one of them being valid is enough** — a stale
credential in one slot does not shadow a good one in another:

| Form | Use |
|---|---|
| `Authorization: Bearer <token>` | The normal one. What an Android client should send. |
| `?token=<token>` | For `EventSource`, which cannot set headers. In practice only used by the pairing handshake. |
| `Cookie: tgx_token=<token>` | What browsers use after pairing. `cs_token`, the name from before the rename, is still read but never set. |

Failure is `401` with `{"error": "unauthorized", "hint": …}`.

### `X-TGXCode-Client: 1` on every write

**Every non-GET `/api/` route except `/api/health` also requires the header
`X-TGXCode-Client: 1`**, and refuses without it with
`403 {"error": "missing client header"}`. It is checked before the token, so a
request that is missing it fails the same way whether or not the token was good.

**`X-Claude-Sessions-Client: 1`, the name from before the rename, is accepted in its
place** — either one satisfies the guard. A client should send the new one. The
desktop's own clients send both for now, because a bridge started before the rename
only knows the old name and `web/` goes live before that bridge restarts; a client
that must talk to such a bridge can do the same.

It is a CSRF guard, not a secret: the value is a constant published in this
repository, and the point is only that a form post or an image tag from another
origin cannot set a custom header without a preflight. Nothing in `web/` mentions
it in prose because `web/api.js`, `web/terminal.js` and `web/sw.js` each carry it
in their own `HEADERS` constant.

It is the first thing a new client trips over, because the read surface works
perfectly without it and then the *entire* write surface 403s at once —
`/api/subscribe` included, which makes it look like the live channel is broken
rather than the header missing. Send it on every request and the distinction never
comes up.

Sending it on a GET is harmless and simplest.

### `X-TGXCode-Viewer: <id>` on a poll, if you show asks

Optional, and only for a client that **polls instead of holding `/api/events` open**
and can put an ask in front of a person. It keeps that client counted as a viewer, so
the bridge holds asks open for it rather than auto-denying them. The full rule is under
*The live channel*, §*Polling counts as watching only if you say so*.

On `GET /api/sessions/:id` and `GET /api/sessions/:id/since` it also counts as having
that session open for the next 30 seconds, which is what keeps a **temporary chat** from
deleting itself while it is being read (§*Temporary chats*).

### One more refusal that is not about the token

A **remote** request addressed to a host the bridge does not recognise is
`403 {"error": "unexpected host", "host": …}`, before auth. Loopback names, any
`.ts.net` name, a bare IP address, and anything in `TGXCODE_ORIGINS`
are recognised; a name that resolves to `127.0.0.1` from somewhere else is the
DNS-rebinding case this closes. A client reaching the bridge through a proxy on a
new hostname needs that hostname in `TGXCODE_ORIGINS` — the symptom is a 403 that no
amount of correct token fixes.

### Cloudflare Access, when it is in front

`https://tgxcode.com` reaches the bridge through a Cloudflare Tunnel, and Cloudflare
Access can be put in front of that hostname (`docs/remote.md` §*Put Cloudflare
Access in front of it*). When it is, a request has to get past Access at
Cloudflare's edge before the bridge ever sees it, and the contract for a client is:

**Send both of these on every request to that origin**, alongside everything above:

| Header | Value |
|---|---|
| `CF-Access-Client-Id` | the service token's Client ID — a string ending `.access` |
| `CF-Access-Client-Secret` | the service token's Client Secret |

*Every* request means every one: all of `/api/*`, the `/api/events` stream, polling,
`GET /api/health` (open as far as the bridge is concerned, but Access does not know
that), and `/pair` if a client ever fetches it. Access authenticates each request on
its own; there is no first request that unlocks the rest, and a client should not
rely on the `CF_Authorization` cookie Access may hand back — with strict service
token authentication on it hands back none. The simplest correct implementation is
one interceptor on the HTTP client that both the request path and the SSE
connection go through.

The values are per bridge origin, entered by the user next to the origin and token,
and optional: a bridge reached over loopback, `adb reverse` or Tailscale has no
Access in front, and sending the headers there is harmless — the bridge ignores
them. A client should send them when they are configured and omit them when not.

**The bridge's own token is still required.** Access is in front of the bridge, not
instead of it: `Authorization: Bearer <token>` and `X-TGXCode-Client: 1` are needed
exactly as without Access, and a request that passes Access without the bridge
token is the bridge's ordinary `401 {"error": "unauthorized"}`. Access does not
change local/remote either — a tunnel request is `remote` with or without it.

**What a blocked request looks like.** Access answers it, not the bridge, so the
response is **never the bridge's JSON**:

- with no headers, or (on most accounts) wrong ones: a `302` whose `Location` is on
  `<team>.cloudflareaccess.com`, typically `…/cdn-cgi/access/login/tgxcode.com?…`.
  An HTTP client that follows redirects ends on that login page instead — a `200`
  with `Content-Type: text/html` from a different host.
- with *strict service token authentication* on (the default for Cloudflare
  accounts created from 2026-10-05): a `401` or `403` with an HTML or empty body.

So the rule a client implements: **an `/api/` response that is a redirect to another
host, a `text/html` page, or a `401`/`403` whose body is not JSON came from Access,
not from the bridge.** Show that as its own error — "Cloudflare Access blocked this
request: check the service token" — rather than "not paired", which would send the
user to re-paste a token that is fine. The bridge's own `401` and `403` are always
`application/json` with an `error` field, so the two never overlap. Turning off
automatic redirects (OkHttp `followRedirects(false)`) makes the first case the
easiest to see.

The same rule catches the tunnel being down: Cloudflare answers `530` with an HTML
"error 1033" page when no `cloudflared` is connected. That one is not Access and not
the token — the bridge machine is unreachable.

On `/api/events`, a block arrives as one of those responses in place of `200
text/event-stream`. A client whose fallback switches to polling when `hello` does
not arrive should check for it first: polling through the same Access is blocked
the same way, and the error, not the fallback, is what the user needs to see.

**Access must not be switched on until the user has an app build that sends these
headers**, with the values entered. Turning it on first locks the phone out, with a
response the bridge never sees and so never logs. That ordering is written into the
runbook in `docs/remote.md` as well.

Whether `/api/events` still streams promptly through Access has not been measured —
the SSE numbers in `docs/remote.md` are for the named tunnel without it. Keep the
polling fallback either way.

### Pairing a device

```
GET /pair?token=<token>   →  303 to /, Set-Cookie: tgx_token=…; HttpOnly; SameSite=Lax; Max-Age=31536000
POST /pair/forget         →  303, both tgx_token and the old cs_token expired
```

`Secure` is added when the request arrived over HTTPS (or the host is a `.ts.net`
name). This is what keeps the token out of URLs and history after the first open.

A native client does not need the handshake — it should store the token and send the
header. **It does still depend on this URL's shape**, because pasting the link the
desktop's *Settings → Connect a phone* builds (`<origin>/pair?token=<token>`) is how the
token gets onto a device at all. Parse the token out of the query and never fetch the
route. The `303` target is the desktop page and means nothing to a native client; it
was `/m` until the phone web view was removed, so do not key on it.

### Local browsers

A page fetched over loopback with no `Origin` is served with the cookie set and the
token injected as `<meta name="tgx-token" content="…">`. That is why nothing in
`web/` sends an explicit credential.

A local page is also served `<meta name="tgx-host" content="…">`: URI-encoded JSON
`{distro: string, home: string}` — the name of the WSL distribution the bridge runs
in, and its home directory. It is there so a client can build the
`\\wsl.localhost\<distro>\home\…` form of a Linux path for a link's `href` and hover
text, and it is for **display only**.

The tag is **omitted entirely for a remote caller**, and omitted when the bridge is
not running under WSL. The reasoning is `/api/health`'s for `root` and `home`: a path
on this machine is not something an off-machine client can act on, and
`POST /api/fs/open` refuses it anyway. A client that does not find the tag should
render paths as plain text rather than guess a distribution name.

The translation that is *acted* on is never this one — see `POST /api/fs/open`.

The web client also links paths an agent wrote the Windows way —
`\\wsl.localhost\<distro>\…`, `\\wsl$\<distro>\…` and `C:\…` — and hands them to
`POST /api/fs/open` verbatim; `tgx-host` is used only to show their Linux form on hover.
It links relative paths too (`migrations/x.sql`, `web/app.js:120` — a slash and a file
extension, or a trailing slash, are required), and sends those with the `sessionId` of
the transcript on screen.

### The host the bridge opens files on

The bridge runs on Linux either way — it is a Linux process under WSL too, so
`process.platform` is `linux` on both — but what it can hand a path to is not the
same, and four routes differ because of it:
`POST /api/fs/open`, `POST /api/sessions/:id/open-file`,
`POST /api/sessions/:id/reveal` and `POST /api/sessions/:id/attachments/open`.

| | WSL | Linux |
|---|---|---|
| Opens a file with | `explorer.exe` | `xdg-open` |
| Reveals a folder with | `explorer.exe` | `xdg-open`, or `org.freedesktop.FileManager1` to select a file |
| Path handed over | `wslpath -w` output | the Linux path unchanged |
| `tgx-host` meta tag | served | not served |
| Unregistered file type | `200`, Windows shows its own dialog | `502`, nothing opened |

**There is no route that reports which host this is**, and adding one has been
deliberately avoided: `tgx-host` already distinguishes them for the only purpose a
client has — whether to draw a Windows path — and a second signal would be one more
thing to keep true. A client should branch on the presence of `tgx-host`, or better,
on nothing at all: every field above is well-defined on both hosts, and a client that
renders `path`/`winPath` as opaque text is correct on either.

## Local vs remote

Every request is classified. `remote` is true if **any** of: the socket is not
loopback; `x-forwarded-*` headers are present on a loopback connection; or the
request was addressed to a host that is not loopback. Three signals OR'd, so a
proxy that changes its behaviour degrades into withholding powers rather than
granting them.

`GET /api/health` reports `remote` so a client can say so in its UI. Plan 14-C asks
for this by name, and a client should honour it: you should never be unsure whether
the thing you are about to approve is running on a machine you are sitting at.

**Refused for remote callers** (403, with `{"error": …, "remote": true}`):
`POST /api/sudo/ask` (the askpass helper's route — always); `POST /api/sudo/:id/answer`,
`POST /api/sudo/devices` and `POST /api/sudo/devices/link` (**always** — a password never
crosses the network); `POST /api/sudo/:id/approve` and `POST /api/sudo/devices/:id/check`
**unless `sudo.allowRemote` is on** (`POST /api/sudo/:id/deny`, `GET /api/sudo`,
`DELETE /api/sudo/devices[/:id]` and, while `sudo.allowRemote` is on,
`POST /api/sudo/devices/claim` stay open — §*Approving sudo*); `POST /api/sudo/devices/claim`
over a connection that is not encrypted (`403 {secure: false}`, §*Linking a phone*);
everything under `/api/secrets` except `GET /api/secrets`, `POST /api/secrets/asks/:id/deny`, and `POST /api/secrets/asks/:id/answer` **while `secrets.allowRemote` is on** (§*Secrets*);
`permissionMode` of `bypassPermissions` or `dontAsk` on create, on send (named, or
resolved from `"keep"`), on
**saving or starting a draft**, and on **saving a snippet**; all
of `/api/terminals/*`; all of `/api/runs/*`; `POST /api/commands/run`; all of
`/api/commands-config*`;
`/api/restart` (both methods); `/api/shell-build*` (both methods); `POST /api/claude-version/update`; `/api/devservers/stop`; `/api/devbrowser/*`; `/api/preview/*` **except `POST /api/preview/proxy/ticket`** (§*Dev servers on the phone*);
`POST /api/sessions/:id/reveal`; `POST /api/sessions/:id/open-file`;
`POST /api/sessions/:id/checkpoints/:cid/restore` (the list and the preview stay open);
`POST /api/sessions/:id/handoff`; `POST /api/fs/mkdir`; `POST /api/github/publish`; `POST /api/github/clone`;
`POST /api/projects/ask` and `GET /api/projects/check` (§*New projects*; approving a card is open, except one that makes a **public** repository);
`GET /api/github/issues` and `GET /api/github/issues/:number` (§*Issues*);
`POST /api/worktrees/remove`; `POST /api/autopilot/merge` (§*PR autopilot* — the
toggle, `POST /api/autopilot`, stays open);
the orchestrator tools — `POST /api/sessions/:id/orchestrator/{spawn,next,send,answer,read,stop,close,summary}`
and a worker's `POST /api/sessions/:id/report` (reading an orchestrator, changing its
settings, dismissing an item, recording the answer to a decision —
`POST …/orchestrator/decisions/:decisionId/answered` — Resume, Move to main checkout
and Move to… (`POST …/orchestrator/move-to-checkout`, `POST`/`DELETE …/orchestrator/move`),
`GET /api/orchestrators`
and handing one a task — `POST …/orchestrator/tasks` and `…/tasks/:itemId/withdraw` —
stay open, with a task's mode and worktree refused as starting a session refuses them;
so does `POST /api/sessions/:id/restart`, for any session);
`POST /api/fs/open`;
`POST /api/wispr/press`;
`PUT /api/prefs`;
**every method of `/api/claude-config` and anything under it, the GET included** — which covers the Hooks page's `/api/claude-config/hook-script` and `/api/claude-config/hook-sources`;
**every method of `/api/claude-docs` likewise**;
**every method of `/api/codex-config` and `/api/codex-config/hooks`** likewise;
**every method of `/api/skills` and anything under it** (see §*Skills*);
**every method of `/api/mcp-servers` and anything under it** (see §*MCP servers*);
**every method of `/api/subagents` and anything under it** (see §*Subagents*);
`POST /api/sessions/:id/attachments/open`;
`POST /api/phone-installs` and `POST /api/phone-installs/:id/cancel` (the list, the
APK download, the status report and `…/retry` stay open — the phone is who they are
for; see §*Phone installs*).

`/api/push` and `/api/push/endpoints*` are **not** refused — the phone registers its
own UnifiedPush endpoint — but they are **narrower for a remote caller**: a remote
registration must be `https:` on a public host name (`400` otherwise), the bridge
refuses to connect one to a private address however its name resolves, and
`GET /api/push` masks every endpoint's `url`. See §*Push to a phone*.

The two attachment uploads are **not** refused — a phone has nowhere else to put a
photo — but a remote caller's cap is **10MB** rather than 25MB; see
`POST /api/sessions/:id/attachments` below.

The draft routes are otherwise fully open to a remote caller, deliberately: setting
work up at the desk and releasing it from a phone when quota frees up is the case the
feature exists for. What a phone cannot do is *widen* a mode — the check runs when the
draft is written and again when it is started, so a `bypassPermissions` draft saved
locally still refuses to start remotely.

The snippet routes are open on the same reasoning and with the same one exception,
and the exception matters more here. A snippet may carry `autoSubmit: true` together
with a `permissionMode`, and those two together are a single pinned toolbar button
that sets the mode and sends — which is exactly the "one tap away on a phone that
might be in someone else's hand" the refusal exists for. So a phone may write, edit,
reorder and delete snippets freely, and may not save one naming either of the two
modes. It is refused twice over: here, so the snippet cannot be stashed, and again by
`POST /api/sessions/:id/send` when it is used.

The template routes are open on the drafts' terms, with one more exception: a
template with a non-null `worktree` cannot be written remotely (`403`), because
`POST /api/sessions` refuses a worktree from a remote caller and a template saved that
way could never be used there. `resolve` is open, since it only reads, and git runs
only in a directory inside the allowed roots.

Note that `PUT /api/prefs` above is local-only and the snippet routes are not, which
looks inconsistent and is not. That route is refused because it writes a file in the
user's home directory or inside a checkout, and one of its keys names a directory the
app then starts `claude` in. Snippets are written to the state directory, execute
nothing, and their `projects` list is a display filter.

`/api/prefs` has the same shape of asymmetry, and it is on the method rather
than the path: reading how somebody wants a transcript folded is not a
capability, and a phone has a use for the answer. *Saving* is the `mkdir` clause
with a longer reach — it writes a file in the user's home directory, and one of
the keys in it names a directory this app then starts `claude` in.

**`/api/claude-config` is the one route family where the read is refused too**,
and the contrast with `/api/prefs` is deliberate rather than an oversight. Those
files are Claude Code's own: they name hook commands, permission rules and the
*values* of environment variables, and no client that is not on this machine
configures the CLI — so there is nothing to weigh against caution, and a leaked
token should not be able to read them. The refusal is on the **prefix with no
method test**, so anything added under it later is refused by default rather
than by somebody remembering to. If a phone ever needs one of these reads, the
answer is a narrower route, not a deleted refusal.

`/api/claude-docs` is refused on the same terms, and the argument only gets
stronger: a project's `CLAUDE.md` is repository source, and a user's describes
the machine — what is installed, which ports are in use, which instance not to
touch. Being able to *write* one is the ability to change what every session on
this machine is told before its first message, which is a larger capability
than any single setting on the route above. `/api/claude-docs` also serves
Codex's `AGENTS.md`, on the same terms.

`/api/codex-config` and everything under it is refused as `/api/claude-config` is,
for the same reasons: hook commands, and a file that holds MCP server
environments and provider headers.

`/api/commands-config` — the editor for those same files — is refused on the
prefix instead, **both methods**. The merged read stays open because what a
project declares is in its repository already and that payload has never carried
`env`; the raw read serves `commands.local.json`, which is the private file where
an environment variable with a token in it actually lives.

Note the asymmetry around `/api/fs` and `/api/commands`: `GET /api/fs` and
`GET /api/commands` stay readable remotely, so those refusals are on the exact path
rather than the prefix. Reading the tree answers "where could a session start", and a phone may
already start one; reading what a project declares gives away nothing that is not
in its repository. Creating a directory, or running one of those commands, is
reaching past the app into the machine.

`GET /api/sessions/:id/diff` is the same shape of asymmetry one route further
down: `POST /api/sessions/:id/open-file` beside it is refused and the diff is not,
because launching a program on the host desktop is reaching past the app into the machine and
reading a diff is not. It is repository-scoped rather than only roots-scoped, which
is what makes that safe to say.

`GET /api/sessions/:id/scratchpad` and `…/scratchpad/file` are readable remotely on
the same argument. They are outside the roots, because the scratchpad is under
`/tmp`, but they are scoped more tightly than roots would scope them: to the
scratchpad directories of that one session id, re-derived on every read, with
symlinks refused.

`GET /api/sessions/:id/reviews` and `…/reviews/:runId` are readable remotely, like the
transcript they are read from: they read only that session's transcript and the
subagent transcripts filed under its id.

`GET /api/sessions/:id/images` and `…/images/:key` are readable remotely on the same
terms as `…/tool-image`: they read only that session's transcript and its subagents',
and serve the same four raster types.

`GET /api/file-search` is readable remotely as well — it names files under the
allowed roots and reads none of them — and is roots-scoped for the session form
too, not only for `?cwd=`.

`GET /api/slash-commands` is readable remotely for the same reason, and is a
different route from `GET /api/commands` despite the name — one is what the CLI
will accept in the composer, the other is what the repository declares in
`.tgxcode/`. It is still roots-scoped, so a `?cwd=` outside them is refused for
every caller.

**For every caller:** a session may only start inside `TGXCODE_ROOTS`
(default `$HOME`); `/api/fs` lists and `/api/fs/mkdir` writes only inside the same
roots; `GET /api/sessions/:id/diff` and `POST /api/sessions/:id/open-file` reach
only inside those roots **and** only inside the session's own repository root;
session creation is capped at 8 per minute (`429`). A leading `~` in any
path — a session's `cwd`, `/api/fs?path=`, a mkdir `parent` — means `$HOME`, as it
would in a shell.

## Reading

### `GET /api/health`

The only unauthenticated route. Counts, a pid, and:

```json
{ "ok": true, "app": "tgxcode", "version": "1.0.0", "port": 45888, "dev": false,
  "bundled": false, "bundleVersion": null, "bundleNext": null, "remote": false, "authRequired": true,
  "permissionModes": ["auto","acceptEdits","plan","manual","dontAsk","bypassPermissions"],
  "permissionModeKeep": true,
  "sessions": 120, "clients": 1, "pollingViewers": 0, "live": 4, "busy": 3, "atRisk": 0,
  "sessionHost": { "pid": 5031, "protocol": 1, "startedAt": 1790098455020, "attached": 3 },
  "keepAwake": { "enabled": true, "holding": true, "since": 1790098460000,
                 "reason": "2 agents working", "lingerUntil": null } }
```

`app` is the string `"tgxcode"` — `"claude-sessions"` from a bridge that predates the
rename.

`bundled` is a boolean: this bridge came inside the desktop app (`bundle.json` beside
`bridge/`, written by `scripts/bundle.js`) and not from a git checkout. `bundleVersion` is
**a string or null**: the app version it came with, such as `"1.0.519"`, and `null` from a
checkout or when that file cannot be read. Both are absent from a bridge that predates
them, which is a checkout. `bundleNext` is **a string or null**: the version a restart
would bring, such as `"1.0.523"`, when an app update has put one in place that is not
running yet. It is `null` when there is none, always `null` from a checkout, and absent
from a bridge older than the field. The desktop app restarts the bridge onto it by itself
once `atRisk` is 0, while its window is open, so **`bundleVersion` can change under a
connected client**: read it again when `/api/events` reconnects, and reload anything that
was served by the bridge. It can also go back to null with `bundleVersion` unchanged or
older, when the new version did not start and the app put the old one back. `version` is the same string as `bundleVersion` on a bundle
and the constant `"1.0.0"` on a checkout, so **do not compare `version` to tell two
bridges apart**. What a bundle answers differently is under `POST /api/restart`,
`GET /api/shell-build` and `POST /api/shell-build/release`; everything else is the same.

`busy` is a number: turns in flight. `atRisk` is a number, never more than `busy`:
the turns a restart of this bridge would **end**. A turn running in the session host
(`bridge/host.js`) survives a restart and is picked up by the next bridge on the same
port, so it counts in `busy` and not in `atRisk`. Anything deciding whether a restart
is safe should read `atRisk`, and fall back to `busy` when the field is absent, since
that is an older bridge with no host.

`clients` is a number: open `/api/events` streams. `pollingViewers` is a number: polling
clients currently holding a viewer lease (see §*Polling counts as watching only if you say
so* under *The live channel*). Between them they decide whether an ask is held open or
auto-denied. Absent on a bridge from before the lease existed.

`sessionHost` is **an object or null**: `{pid, protocol, startedAt, attached}`, where
`pid` and `startedAt` (epoch ms) belong to the host process, `protocol` is a number and
`attached` is how many processes this bridge is relaying through it. `null` means this
bridge starts `claude` directly, the way every bridge did before the host existed, so
every busy turn is at risk. See §*A bridge restart does not end a turn* under *Things
that will bite*.

`keepAwake` is **an object**: whether this bridge is holding off system sleep for
working agents (the `power.keepAwake` setting under `GET /api/prefs`). Absent on a bridge
from before the setting existed.

| Field | Type | |
|---|---|---|
| `enabled` | **boolean** | The setting, as of the last time the bridge evaluated it — at most 30 seconds stale, and immediate after a `PUT /api/prefs` to this bridge. |
| `holding` | **boolean** | Whether the lock is held right now. Can be `true` with nothing busy: the lock lingers for two minutes after the last turn ends. |
| `since` | **number or null** — epoch ms | When the current lock was taken. `null` when not holding. |
| `reason` | **string or null** | Human-readable — `"2 agents working"`, or `"finishing up"` during the linger. For display, not for parsing. `null` when not holding. |
| `lingerUntil` | **number or null** — epoch ms | When the lock will be released if nothing starts working first. `null` unless lingering. |
| `unsupported` | **string, or absent** | Why this host cannot hold a lock at all — today only `"systemd-inhibit not found"` on a Linux host. Set once the bridge has tried. |
| `error` | **string, or absent** | Why the last attempt to hold the lock failed (the helper exited or was not found). The bridge retries no sooner than a minute later. |

"Working" means a turn this bridge runs is busy or starting, or a session elsewhere (a
terminal, VS Code) that Claude Code's own registry reports busy. Each bridge decides on
its own, so two bridges may both hold a lock for one terminal session; that is harmless.

`root`, `stableRoot` and `home` are strings included only for local callers. `root` is the
directory this bridge is running out of, with symlinks resolved. `stableRoot` is the path
to write down when something has to find this install later: the same as `root` on a
checkout, and on a bundle the `…/tgxcode/app/current` link, because a bundle's `root` is
one version's folder (`…/tgxcode/app/1.0.519`), which a later update deletes. Read `permissionModes` rather
than hardcoding the list; a remote client should drop `bypassPermissions` and
`dontAsk` from what it offers, because the bridge will refuse them.

`permissionModeKeep` is **`true`, or absent** on a bridge from before it: whether
`POST /api/sessions/:id/send` accepts `permissionMode: "keep"` (§*`POST
/api/sessions/:id/send`*). It is not one of `permissionModes`, and is not accepted
anywhere that list is.

`todoTools` is a boolean: whether this bridge sets `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`
on the sessions it starts (`TGXCODE_TODO_TOOLS=0` in front of the bridge turns
that off). It is worth reading before drawing an empty task list as "no tasks": Claude
Code stopped offering the task tools to current models by default, so `false` means a
session's list will usually be empty for that reason rather than because the agent chose
not to keep one. It says nothing about sessions this bridge did not start — one run from
somebody's own terminal keeps no list unless they set the variable themselves.

### `GET /api/projects`

`{projects: [{cwd, name, sessions, mtimeMs, active}]}` — one entry per directory
sessions have run in, newest first. `sessions` is how many there are, `active` how
many were written to in the last 90 seconds, `mtimeMs` the newest of them. Sessions
whose directory is under a temp path contribute nothing. This is what fills the
project filter on `GET /api/sessions?project=`.

### `GET /api/sessions?q=&project=&limit=`

`{ sessions: [summary], ready: bool }`. A summary is:

| Field | Type |
|---|---|
| `sessionId`, `title`, `titleSource`, `cwd`, `projectCwd`, `projectName`, `gitBranch`, `model`, `permissionMode`, `version`, `sessionKind`, `lastPrompt` | strings, any of them null |
| `firstTs`, `lastTs`, `lastUserTs` | ISO 8601 strings or null |
| `userMessages`, `assistantMessages`, `toolCalls`, `bytes`, `mtimeMs` | numbers. In a Code Mode session (§*Code Mode*) `toolCalls` counts the calls its scripts made, never the `REPL` script or `Poll` around them, and `assistantMessages` leaves out the virtual entries those calls are filed in |
| `pinned`, `archived`, `test`, `active` | bools. These flags live in one file every bridge on the machine shares, and a bridge picks up another's change within about a second — so a session labelled `test` on a development bridge is hidden from the everyday bridge's lists too. (Until this release a bridge read them only at startup, so a test session started after the everyday bridge did was listed there, unlabelled.) **`archived` is also true for a Codex thread Codex itself has archived** — see §*Codex archived threads* |
| **`worktree`** | **object or null** — `{name, branch, path, originalCwd}` |
| **`account`** | **string**, always present — the `id` of the account the session runs on (§*Accounts*): the runtime's own name for the built-in one, and possibly one no longer in the list. Absent from an older bridge; read absent as the `runtime` |
| **`codeMode`** | **bool**, always present — the session runs in Claude Code's experimental **Code Mode** (§*Code Mode*). True when it was started with `codeMode: true` here, or its transcript says it was started in Code Mode anywhere else. Fixed for the session's life: show it, never offer to change it. Always `false` on a Codex session |
| **`snoozed`** | **object or null** — `{until: number\|null, at: number}`, epoch ms. `until` null means "until something happens". **A snoozed session is still in this list**; the web rail moves it into a shut *Snoozed* card and out of every other card, and a client should do the same. See §*Settling and snoozing* |
| **`settled`** | **object or null** — `{reason: "pr-merged"\|"pr-closed"\|"idle", at: number, pr?: {repo: string\|null, number: number}}`. Set only on a session **the app archived** (`archived` is then true); a session you archived by hand has `settled: null`. See §*Settling and snoozing* |
| **`autoSettle`** | **`"never"` or null** — `"never"` keeps this session out of auto-settle |
| **`temp`** | **object or null** — `{expiry: "leave"\|"timer", minutes: number, clock: "reply"\|"away", expiresAt: number\|null}` on a chat that deletes itself. `expiresAt` is epoch ms, null whenever no countdown is running. Null on every other session; absent from an older bridge. See §*Temporary chats* |
| **`schedule`** | **object or null** — `{id, title}`, both strings; see below |
| **`later`** | **object or null** — `{pending, nextAt}`, both numbers; see below |
| **`standing`** | **object or null** — `{text, source, at}`: `text` a string of at most 80 characters, `source` `"model"` or `"extract"`, `at` epoch ms; see below |
| **`orchestrator`** | **object or null** — `{inbox: number, workers: number, paused: boolean}` on a session marked as an orchestrator: unread inbox items, open workers, and whether the usage cutoff stopped it. Null otherwise. See §*Orchestrators* |
| **`worker`** | **object or null** — `{orchestratorId: string, title: string\|null, closed: boolean}` on a session an orchestrator started. Null otherwise. A worker whose orchestrator is gone keeps the field; draw it as an ordinary session |
| **`attempt`** | **object or null** — `{groupId: string, name: string, index: number, of: number, label: string, kept: boolean\|null}` on a session started as one attempt of a prompt run several ways (§*Attempts*). `index` is 1-based and `of` the group's size; `label` is the runtime and model (`"Claude · Opus"`, `"Codex · default"`). `kept` is `null` while the group is undecided, then `true` on the one kept and `false` on the others. Null on every other session. A Codex attempt carries it under its minted id once the create call has answered, and not before. **Anything that archives idle sessions on its own should skip an undecided attempt (`kept: null`)**: it is idle because it is waiting to be compared. Once decided, the kept one follows the ordinary rules and the others are already archived |
| `prs` | array of `{number, url, repo}`, empty if none |
| `runtime` | string — the CLI that wrote this conversation: `"claude"`, or `"codex"` for a Codex thread. See §*`runtime` and `capabilities`* |
| **`capabilities`** | **object** of booleans — what a client may offer on this session, **on every row whether or not a process is live**. Same object as on `GET /api/sessions/:id`. Absent from a bridge older than Codex sessions, where every flag is true |
| `agent` | **object** `{name: string, product: string, resume: [string] \| null}` — what to call this session's agent, and the argv that reopens it in a terminal (§*`runtime` and `capabilities`*). Absent from an older bridge, where it is `{name: "Claude", product: "Claude Code", resume: ["claude", "--resume"]}` |
| **`context`** | **object or absent** — `{usedTokens: number, windowTokens: number\|null}`, how full the model's context window was after the session's last request, read from its transcript. Present on Codex sessions that have run a turn; **absent for Claude**. See §*Context use* |
| **`live`** | **object or null** — see below |
| **`runner`** | **object or absent** — six fields plus `runtime` and `capabilities`, see below |

**`schedule` is an object, not an id**, and its presence changes `title`. It is
`{id, title}` when a schedule started this session and `null` for everything else,
which is nearly everything. `id` is the row in `GET /api/schedules`; `title` is that
schedule's *resolved* name — a schedule's own `title` is nullable and falls back to the
first line of its prompt, and this field has already done that, so it is never empty.

When it is present, **`title` is composed** rather than read from the transcript:
`"<schedule title> - <M/D/YY>"`, dated from `firstTs`, with `titleSource: "schedule"`.
A headless scheduled run gets none of Claude Code's own title entries, so without this
every run of a schedule is titled with the same slash command and a fortnight of them
is indistinguishable. **A title the user set by hand wins** — `custom-title` and
`agent-name` are left alone, and the field is then absent from `titleSource` while
`schedule` is still there. A client that wants the schedule's name without the date
reads `schedule.title`; one that wants to group scheduled runs tests `schedule` for
null and needs nothing else. A name given through `POST /api/sessions/:id/flags`
(`titleSource: "user"`) wins over the composed one too.

#### Codex archived threads

`codex archive` moves a thread's rollout to `$CODEX_HOME/archived_sessions/`. The
bridge indexes that directory beside `sessions/`, so such a thread is listed, read,
searched and counted like any other, with **`archived: true`** on its row (and on its
tasks in `GET /api/suggestions`). Draw it where you draw any archived session. It stays
sendable: resuming it un-archives it in Codex first, and the row follows.

`POST /api/sessions/:id/flags` works on it and **never moves Codex's file**.
`{archived: false}` shows the row as not archived, and the bridge remembers that until
Codex itself un-archives the thread, so a later `codex archive` counts again. A pinned
row is never `archived`; unpinned, it goes back.

**`later` is the count and the clock, not the messages.** `{pending, nextAt}` when this
session has messages waiting to be delivered to it — the number still `pending`, and the
epoch ms of the soonest — and **`null`** when it has none, which is nearly every session.
It is here so a rail can say "something arrives here at 02:00" without a second fetch,
since opening the session is the one thing nobody is going to do at 02:00. The messages
themselves are `GET /api/sessions/:id/later`.

Note the shape of the staleness: this is computed per request, but the session list is
not pushed when a message is delivered — `later-changed` is. So a client that draws a
badge from this field and never refetches will show a message that has already gone.
`web/app.js` draws its badge from the `later-changed` payload instead and leaves this
field for clients that fetch sessions and nothing else.

**`standing` is one line on where the session's last turn left things** — "PR #150
opened, waiting on review", "blocked: needs DB password" — for a rail to show under the
title. `source: "model"` means a short haiku call wrote it; `"extract"` means it is the
last prose line of the final reply, used when `standing.mode` is `"extract"`, when the
turn ended in an error, or when the model call failed. `at` is when it was written.

It is **`null` far more often than not**, and a client must treat that as normal:

- **Only sessions this bridge ran a turn for get one.** It is written about fifteen
  seconds after a `turn-complete`, so a session in a terminal never has one, and a
  bridge-run session has one only once a turn has ended since the feature existed.
- **A line outlives the turn it described** until the next turn the bridge runs ends.
  A session continued in a terminal keeps its old line; compare `at` with `lastTs` if
  that matters to you.
- It is `null` for every session while `standing.mode` is `"off"`.
- It is not pushed on `sessions-changed`. A change arrives as `standing-changed`, below.

A client should not show it while `runner.state` is `busy`: it describes the previous
reply, and `web/app.js` hides it then.

`titleSource` says where `title` came from: `user` (a name set through
`POST /api/sessions/:id/flags`, which beats everything below), `custom-title`,
`agent-name`, `ai-title` (Claude Code's own entries), `thread-name` (a Codex thread's
name, from Codex's `session_index.jsonl`, last rename wins), `schedule` (composed as above), `prompt` (the first line
of the first user message, with a slash-command invocation unwrapped to
`/name args` rather than left as its `<command-message>` tags), `registry` (the live
process's label), or `none`.

**`worktree` is an object, not a name.** `{name, branch, path, originalCwd}`, where
`originalCwd` is the checkout the worktree was branched from — which is what makes a
worktree session belong to its owning project in a rail rather than becoming a project
of its own. Null for a session that has never been in one.

**It is not only `EnterWorktree`.** A worktree is also recognised from the working
directory Claude Code stamps on each entry, for an agent that ran `git worktree add` and
`cd`'d into it without telling Claude Code — which writes no record of its own. Only
directories under `<project>/.claude/worktrees/` count, and only worktrees of the
session's own `projectCwd`. The latest evidence wins: a later `cd` into another worktree
beats an older `EnterWorktree`, and a *prompt* given back in the main checkout reads as
having left (a tool call that merely visits the checkout mid-turn does not). A session
that has left keeps `worktree` as the record of where it was, and `cwd` then equals
`projectCwd` — so `cwd === worktree.path` is the test for "in it now", not the presence
of `worktree`. **An orchestrator moved with `POST …/orchestrator/move` (or
`…/move-to-checkout`) has `cwd` equal to where it was moved, whatever its trail says**,
until a later EnterWorktree (§*Orchestrators*). The other fields are read off that
directory rather than the trail: `projectCwd` is the checkout owning the worktree it was
moved into, or else the directory itself (so `/api/sessions?project=` and
`/api/projects` file it there too); `worktree` is `null` unless the directory is inside a
worktree, and then that worktree; `gitBranch` is that worktree's or checkout's branch
(read from its `HEAD`; `null` for a plain directory or an unreadable one) — the same on
`/api/sessions`, the dashboard, the task board and the `session` of a `/api/suggestions`
row. Where it was moved from is `location.override.from` in the orchestrator payload. `worktree.branch` is read from the worktree's `HEAD` on disk when the
worktree still exists.

**`gitBranch` is the latest branch recorded, not the first.** Claude Code refreshes that
field lazily and it can trail a branch change by hundreds of entries, so for a session in
a worktree prefer `worktree.branch`.

**`live` is Claude Code's own process-registry entry, not a flag.** Present as an
object when there is a process — including one running in a terminal or VS Code, which
this bridge knows nothing else about — and `null` otherwise:
`{sessionId, pid, procStart, cwd, kind, entrypoint, name, nameSource, addressable,
peerProtocol, status, version, startedAt, updatedAt, running}`. `kind` is
`"interactive"`, `"bg"`, or whatever Claude Code adds next; `entrypoint` is `"cli"`,
`"vscode"`, `"tgxcode"` (us — `"claude-sessions"` on a session started before the rename; `"sdk-cli"` on a Code Mode session we run, because Claude Code refuses Code Mode to a named entrypoint), …; `name` is the session's *address* for
cross-session messaging and `addressable` says whether it is listening. Treat truthiness
of `live` as "there is a process" and `live.running` as "and it is still alive" — the
registry file outlives the process that wrote it.

### There are three different `runner` shapes

The same field name carries **three different shapes** depending on which payload you
read it off. Nothing errors when you read a field that is not there; you get
`undefined` forever. So check which one you are holding:

| Where | `runner` is |
|---|---|
| `GET /api/sessions/:id` · `runner-status` event · the `status` a write returns | **the whole thing** — every field in §*`runner-status`* below |
| `GET /api/sessions` · `GET /api/dashboard` | **six fields, plus the two every runner carries**: `{state, activity, detail, queued, claudeVersion, stalled, runtime, capabilities}` — `stalled` a bool, `runtime` a string, `capabilities` an object (§*`runtime` and `capabilities`*). (Five until `stalled` was added; a client written against five reads it as `undefined`, which is falsy and therefore the right answer for an old bridge. `runtime` and `capabilities` are newer still: absent from an older bridge, where the runtime is `"claude"` and every capability is true) |
| a `GET /api/overview` / `taskboard` card | **eight fields**: `{state, activity, queued, busySince, retry, error, errorKind, stalled}` — `stalled` a bool |
| absent entirely | there is no process of ours for that session |

The narrowing is deliberate — the rail draws several hundred rows and wants a label and
a badge, not a queue and an ask for each — but it is invisible at the call site, which
is what makes it worth a table.

**The practical consequence: `runner.pendingPermission` is `undefined` on every payload
except the three in the first row.** A client that reads it off a session summary to
decide whether to draw an ask dot draws it never and reports no error — this was a real
bug in a real client, not a hypothetical. **To find out which sessions are blocked, read
`GET /api/overview` and use the card's `ask` field** — not `card.runner`, which does not
carry it either. `ask` is the whole ask object, so a tool ask can be answered straight
from the card.

`prs` is every pull request the session raised, in the order it raised them:
`[{number, url, repo}]`, empty for a session that raised none. Read from the
transcript, so it is free and it is history — what has *become* of those PRs is a
separate request: `GET /api/sessions/:id/prs` for one session, or `GET /api/prs`
for a status per session across the whole list, both below. It is an array because
a session that lands one PR and opens another is ordinary; it was a single `pr`
object until August 2026, which silently kept only the newest.

### `GET /api/sessions/:id[?tail=N | ?turns=K]`

`{ summary, events: [...], offset, runtime, capabilities, runner, suggestions, prefs, budget }`.

`budget` is `BudgetStatus` or null: what this session may spend, if it has a cap
(§*Budgets*). `spent` here comes from the last spend reading, which may be a turn old.

`runtime` is a string and `capabilities` an object of booleans — see
§*`runtime` and `capabilities`* just below. **Both are present whether or not a
process is live**, unlike `runner`, which is null when there is none; read them here
rather than off `runner`. They are on every form of this route — a full read,
`?tail=N` (`tail=0` included) and `?turns=K`.

`prefs` is the settings in force **for this conversation's directory** — see
`GET /api/prefs`. It travels with the transcript rather than being fetched
separately because a client that draws the transcript before the settings arrive
has drawn it the wrong way, and nothing re-renders history.

`suggestions` maps the id of a `suggestion` event to what was already done about
it — `{status: "started"|"dismissed"|"completed", startedId: string|null,
via: "session"|"subagent"|null, note: string|null, at: ms}`. An entry written by a
bridge from before `via` and `note` existed has neither key, so read a missing one
as null. The suggestion itself is in
the transcript; only the decision is the app's, so only the decision is sent
separately. See `POST /api/sessions/:id/suggestions/:toolUseId`.

The suggestions themselves arrive as `suggestion` events in `events`, but a client
drawing them as a list should read `GET /api/suggestions?session=<id>` instead —
same fields, and it does not depend on how much of the transcript was asked for.

`offset` is a **byte position in the transcript file**, not an event count. Hold it;
it is what resumes the live tail.

`?tail=N` returns only the last N events and adds
`truncated: { dropped, total }` (both numbers: events withheld, events in the whole
transcript). Mobile clients should use it — a 60-turn session is
~1,800 events and half a megabyte of JSON, and none of the first 1,500 is why
someone opened their phone. `N` is an integer ≥ 0. `truncated` is present **only when
something was withheld**: a `tail` at least as long as the transcript returns every
event and no `truncated`, exactly as if `tail` had not been sent. A negative or
non-numeric `N` is ignored the same way.

**`?tail=0` means "none of them", not "no limit".** It is the liveness read for a
client that polls instead of streaming (see *The live channel*), and returns:

- `events: []`;
- `offset` — **the same byte position a full read returns**, so `/since?offset=`
  from it gives what is new and nothing twice;
- `runner` — the **whole** runner status, `pendingPermission` included (the only
  cheap way to see one session's ask without the stream);
- `summary`, `suggestions` and `prefs`, as on a full read;
- `truncated: {dropped: total, total}` whenever the transcript has any events at all.

That last field is literally true and useless here. **Read only `runner`, `offset`
and `summary` off a liveness read**; never merge its `events` or its `truncated` into
a conversation you already hold, or you will draw "1,800 earlier events — load all"
over a transcript that is all there. The field is kept rather than dropped for
`tail=0` because dropping it would make its absence mean two different things —
"nothing was withheld" and "everything was" — and both existing clients already read
the shape as it is. A few hundred bytes against half a megabyte for the full read.

`?tail=N` still parses the whole file on the bridge and only sends less. **`?turns=K`**
reads less as well: it returns the events from the start of the Kth-last turn to the
end of the file, and adds two fields. `K` is at least 1. It takes precedence over
`tail` if both are sent.

- **`turns[]`** — the whole conversation's rail, in file order, whatever was loaded.
  Each entry is a turn, a plan or a question:
  `{kind: "turn"|"plan"|"question", id string, offset number, ts ISO string or null, …}`.
  - `kind: "turn"` adds `text` string (clipped to 460 chars) · **`command` object or
    null** — `{name, args}` as on a `user` event · `images` number (a count, not the
    images).
  - `kind: "plan"` / `"question"` adds `name` (`"ExitPlanMode"` / `"AskUserQuestion"`) ·
    `status` `"pending"|"ok"|"error"` · `input` object — `{plan}` (clipped to 200) for
    a plan, `{questions: [{header, question}]}` for a question · `result`
    `{text, planWasEdited}` or null. Enough to draw the tick and its tooltip, not the
    card.
  - `id` is the id the same moment has as an event (`user` event id, `tool` event id),
    so a client can tell which entries it has loaded.
  - `offset` is a byte position that a window may start at. **A plan's or question's
    `offset` is that of the turn it belongs to,** not its own line, so no window starts
    halfway through a turn.
  - **On a Codex session** a turn's `offset` is its `turn_context` line, which Codex
    writes as the turn starts and ahead of the message that started it. A message
    steered into a running turn is a `turn` of its own (as a folded message is for
    Claude) with the **same `offset` as the turn it joined**. A plan is `name: "plan"`
    and a question `name: "request_user_input"`, with the same `input` and `result`
    shapes as above; `command` is always null. A forked Codex thread's index holds
    only its own turns: the history it inherited arrives in the window that starts at
    0.
- **`window {start, startTurn}`** — `start` is the byte offset `events` begins at (0
  when the whole transcript was returned) and `startTurn` is the index into the turns
  (`kind: "turn"` entries only) of the first one included.

`turns[]` is the index as of this request. Marks for anything that arrives later come
on the live tail as ordinary events, so add them from there. `offset` works exactly as
without `turns`.

Use `?turns=K` over `?tail=N` when you can: the index is cached per transcript in
`~/.cache/tgxcode/turns/` and grows incrementally, so a warm open of a 50 MB transcript
is milliseconds rather than a full parse. The desktop opens with `?turns=8`.

### `runtime` and `capabilities`

Every session was written by one agent CLI, its **`runtime`**: a string, fixed for the
life of a session. Two values exist:

- **`"claude"`** — Claude Code. Every feature in this document.
- **`"codex"`** — an OpenAI Codex thread, read from its rollout file under
  `$CODEX_HOME/sessions/` (default `~/.codex/sessions/`, or `archived_sessions/`
  beside it, §*Codex archived threads*), and **driven** over
  `codex app-server`: the bridge starts one app-server per conversation, sends to it,
  steers it, stops it, and draws its approvals, questions and plans as the cards
  below. Start one with `runtime: "codex"` on `POST /api/sessions`. What it cannot
  do yet is `false` in its capabilities (see the table's last rule).

These two fields are how a client stays correct across both without asking which one
it is looking at. **Take the list of runtimes from `GET /api/runtimes`**, not from a
list of your own: a third is planned (Gemini, `docs/plans/27-gemini.md`), and a client
that reads that route offers it the day the bridge does.

**`capabilities`** is an object of booleans saying which features a session on that
runtime supports. **Hide a control whose capability is false; do not branch on
`runtime`.** That is the whole contract — a runtime added later works in a client
written today, as long as the client reads the flags.

| Flag | The feature it governs |
|---|---|
| `fork` | branching off a copy of the conversation (`fork: true` on `POST …/send`) |
| `branchFromTurn` | editing an earlier turn and continuing from there (`fromUuid` on `POST …/send`) |
| `planMode` | the `plan` permission mode, and the plan card (`kind: "plan"` asks) |
| `askUser` | the question card (`kind: "question"` asks) |
| `peers` | messages between live sessions: peer-message events, `@` mentions, `GET /api/sessions/addressable` as a target |
| `tasks` | the session's checklist (`GET /api/sessions/:id/tasks`) and the task boards |
| `scratchpad` | the per-session scratch directory (`GET /api/sessions/:id/scratchpad`) |
| `slashCommands` | the slash palette (`GET /api/slash-commands`) |
| `steer` | a message sent while a turn runs is handed to that turn (`handed` on a queue entry) rather than waiting for it to end |
| `steerNow` | **Steer now**: `steer: true` on `POST …/send` and `POST …/queue/:qid/steer` interrupt the running turn and send the message next, ahead of the queue (§*Steer now*). Distinct from `steer`, which is the hand-over at the next tool step |
| `images` | images attached to a turn reach the model inline |
| `allowForSession` | the "allow always" answer on a tool ask (`decision: "allow-always"`) |
| `send` | **any message at all**: the composer, `POST …/send`, `…/later`, `…/wake`, `…/handoff`, `…/attachments`. False means the session can only be read — draw no composer, no Edit-and-resend, no queue, no mode or model picker |
| `updateCheck` | the bridge compares the process's version with its CLI's releases and says when one is older: the session is then in `staleSessions` of `GET /api/claude-version` (Claude) or `GET /api/codex-version` (Codex). **Look the session id up in both** rather than choosing by `runtime`. False: show `runner.claudeVersion` as it is, labelled with `agent.product`, and call nothing old |
| `delete` | `DELETE /api/sessions/:id`. False for a runtime whose transcripts are another program's store (a Codex rollout has projections in Codex's own databases) |

- **Every flag is `true` for `"claude"`**, `send`, `delete` and `updateCheck` included. For
  **`"codex"`**: `fork`, `branchFromTurn`, `planMode`, `askUser`, `tasks`,
  `slashCommands`, `steer`, `steerNow`, `images` and `send` are `true` (`fork`, `branchFromTurn`,
  `tasks` and `slashCommands` since Phase 4 of the Codex work; before it they were
  `false`); `peers` and `scratchpad` are `false` because Codex has no equivalent;
  `allowForSession` is `false` because a Codex tool ask carries its own `decisions`
  (§`POST /api/sessions/:id/permission`) and a card draws those instead of the
  generic "allow always"; and `delete` is `false` because a rollout is Codex's store,
  with projections of it in Codex's own databases; `updateCheck` is `true`, against
  Codex's own releases (`GET /api/codex-version`; it was `false` before that route).
  (A bridge from before this change sent Claude's object without `send` and `delete`,
  and every Codex flag `false`; by the next rule, the missing ones mean true.)
- **A flag a client does not recognise is ignored**, and **a flag that is missing
  means `true`** — an older bridge sends no `capabilities` at all, and everything it
  offers works. New flags will be added; none will be renamed.
- **Where they appear:** top level on `GET /api/sessions/:id`; on **every session
  summary** (`GET /api/sessions` rows, and `summary` on `GET /api/sessions/:id`); and
  on every `runner` object that has a process behind it — the whole `runner-status`
  payload and the narrow `runner` on `GET /api/sessions` and `GET /api/dashboard` rows.
  (The overview and task-board cards' eight-field `runner` does not carry them.) A
  session with a live runner has the same object in both places; read the summary's
  when there is no runner.
- **The object is the same for every session on one runtime**, so a client may cache
  it by `runtime`.
- **A write a session cannot take is refused `409`** with
  `{error: string, capability: string, runtime: string}` — `capability` the flag that
  is false (`"send"`, `"fork"`, `"branchFromTurn"` or `"delete"`), `error` a sentence
  fit to show. Refused this way: `POST …/send`, `…/later`, `…/wake`, `…/handoff` and
  `…/attachments` (`send`); `POST …/send` with `fork: true` (`fork`) or a `fromUuid`
  (`branchFromTurn`); and `DELETE /api/sessions/:id` (`delete`). The checks that come first on those routes
  still come first — a refused mode is `403` and an unknown id `404` before this. The
  routes that need a live process (`stop`, `restart`, `permission`, `queue`) answer
  as they do for any session with none.
- **A Codex session is otherwise an ordinary session**: send, queue, stop, pin,
  archive, rename (`flags`), the terminal pane, `range`, `since`, `changes` and the
  `turns[]` index all work.
- **`agent`** — **object** `{name: string, product: string, resume: [string] | null}`, beside `runtime` on
  `GET /api/sessions/:id`, on every session summary and on the full `runner-status`
  payload (**not** on the narrow `runner` of `GET /api/sessions` and
  `GET /api/dashboard` rows — read the row's own `agent` there). What to call the
  agent: `name` is who speaks (`"Claude"`, `"Codex"` — the transcript's reply
  heading, "waiting for Codex's next step"), `product` the program a version
  belongs to (`"Claude Code"`, `"Codex"`). Label with these rather than a table of
  runtime names of your own. `resume` is the argv that reopens the session in a
  terminal **with the session id appended** — `["claude", "--resume"]`,
  `["codex", "resume"]` — or `null` for a runtime with no such command; run it in
  the session's `cwd`, because `claude --resume` finds a session through the
  directory it is run in. Added after `name` and `product`: an `agent` object
  without it means no resume command is known. Absent from an older bridge: then
  it is Claude's, `{name: "Claude", product: "Claude Code", resume: ["claude", "--resume"]}`.
- **`modes`** — **string[] or absent**, beside `capabilities` wherever that is sent
  except the narrow `runner` of `GET /api/sessions` and `GET /api/dashboard` rows: the
  permission modes (`permissionMode` values) a session on this runtime can be put in,
  **present only when that is fewer than all six**. Absent means every mode. Draw only
  these in a mode picker. It is a list rather than a capability because a capability
  is a boolean whose absence means true. Neither `"claude"` nor `"codex"` sends it
  today; a runtime with no reviewer will leave out `"auto"`. Like `capabilities`, the
  same for every session on one runtime.
- **Codex's version rides in `runner.claudeVersion`**, the field that has always
  meant "the version of the CLI running this process". `GET /api/claude-version`'s
  `staleSessions` counts Claude runners only, and `GET /api/codex-version`'s counts
  Codex runners only.
  What its events look like is under *Codex sessions*, after the event kinds.

#### Context use

`{usedTokens, windowTokens}` says how full the model's context window is, today for
Codex only. `usedTokens` is the **last** model request's total, which is what the next
one starts from, not the conversation's running total (that counts every request again
and passes the window within a few turns). `windowTokens` is the model's window, or
**null** when Codex does not say — show the count alone then.

It comes in two places: `runner.context` while a process is live, and `summary.context`
from the transcript otherwise. **Prefer the runner's when it is non-null.** A change in
`runner.context` arrives as a `runner-status` event. `web/` draws `NN% context` in the
conversation header, tinted from 80%.

### `GET /api/sessions/:id/range?from=A&to=B`

`{ events, from, to }` — the events in bytes `[A, B)` of the transcript, for the
stretch above a window opened with `?turns=K`. Pass the window's `start` as `B`, and
`A` either from an earlier `turns[]` entry's `offset` or as `0`.

**Both ends must be 0 or an `offset` from `turns[]`,** so a stretch never begins
halfway through a line. Anything else is `400 {"error":"from and to must be turn
offsets"}`, and so is `from > to`. `404` if the session is unknown.

A stretch is parsed on its own, so a result whose call is in an *earlier* stretch
comes as a `tool-result` patch, exactly as on the tail. Going the other way, the
stretch loaded first can hold a result for a call in this one. That result arrived
as a patch with nothing to patch, so **keep unmatched `tool-result` patches** and apply
them once the call arrives, or the call shows as pending forever.

Event kinds, all with `id` (string), `kind` (string) and `ts` (ISO 8601 string).
Types are given because several of these were once listed by name alone and read as
strings by a client that then rendered `[object Object]`:

| kind | Carries |
|---|---|
| `user` | `text` string — the message with its bookkeeping tags removed, **including a slash command's `<command-*>` tags**: a turn that is only a command has `text: ""` and is drawn from `command` (before October 2026 the tags were left in `text`, so an older bridge sends them; strip `<command-[a-z-]+>…</…>` yourself if you must support one) · `images[]` `{mediaType, dataUri}` · `files[]` `{relPath, name, size}` · **`command` object or null** — `{name, args}` · **`parent` string or null** — the `parentUuid` of the turn's entry, i.e. the chain entry it follows; `null` on the first turn of a conversation, which is the one turn `fromUuid` cannot branch from (see `POST /api/sessions/:id/send`). Absent from a bridge older than branching, so treat absent as unknown rather than as `null` · `origin` string or absent — Claude Code's own `origin.kind`, passed through: `"human"`, `"peer"`, or an agent type. Not a closed set the bridge controls, so treat anything other than `"human"` as "not the person" rather than switching on it. A Codex review's opening message (the instructions of `review/start`, which the PR gate sends) is `"review"`. A message **folded into a running turn** is a `user` event too, even though on disk it is a `queued_command` attachment with no `user` entry. It sits between the tool calls where the turn read it, its `ts` is when it was *sent* (so it can be earlier than the tool block before it), and its `origin` is `"human"` or absent |
| `assistant` | `text` string (markdown) · `model` string or null |
| `thinking` | `text` string |
| `tool` | `name` string · `input` object · `status` — see below · `result` object or null · **`agent` object or null** · `persistedPath` string or null · `durationMs` number or null · `resultTs` ISO string once resolved · **`ranBy` string, present only on a call a Code Mode script made** — the `id` of that script's `tool` event (§*Code Mode*) |
| `tool-result` | `toolId` string, plus every field of a resolved `tool` — a **patch**, see below |
| `system` | `subtype` string · `isError` bool · `text` string |
| `agent-done` | `taskId`, `toolUseId`, `status` (`"completed"` unless the notification said otherwise), `summary`, `result` — all strings or null — plus `tokens`, `toolUses`, `durationMs`, numbers or null, and `hasTranscript`, a boolean. **`toolUseId` is not on its own a subagent you can open.** A background shell reports itself through the same notification and its `toolUseId` names a `Bash` call, which has nothing filed under `subagents/`; `GET /api/sessions/:id/subagent` then answers `404`. Offer a way in only when `hasTranscript` is true |
| `suggestion` | `prompt` string · `why`, `title` strings or null · `cwd` string · `acceptance` string[] · `blockedBy` string[] (as filed: `<sessionId>:<toolUseId>` or a bare `<toolUseId>` meaning the same session) — follow-up work an agent offered rather than did. Both arrays are always present, often empty |
| `peer-message` | `from` (socket address), `fromName` (the peer's name, which is its address), `text` |
| `handoff` | `text` string — work another session handed this one, which is what woke it · `from` (the sending session's id), `fromTitle`, `fromProject`, `title`, all strings or null · `mode` string or null — the permission mode the message was delivered in · `modeNote` string or null — one sentence, written by the bridge, saying why (the setting, the sender's choice, or the cap); draw it as is. Both null on a handoff from before they were recorded, which was delivered asking for `plan` |
| `orchestrator-inbox` | `count` number · **`counts` object or null** — `{<kind>: n}` over the inbox item kinds (`plan`, `permission`, `ask`, `question`, `update`, `done`, `turn`, `note`, `task`); `null` on a nudge written before the bridge recorded it · `summary` string or null — the prose the model was sent, e.g. `"1 plan to approve, 2 turn reports"`, the fallback when `counts` is null. The bridge waking an idle orchestrator; nobody typed it |
| `orchestrator-message` | `text` string — an instruction from the orchestrator this session is a worker for · `from` (the orchestrator's session id), `fromTitle`, strings or null |
| `compact` | `text` string |

`handoff`, `orchestrator-inbox` and `orchestrator-message` arrive as ordinary user
messages on disk but are **not counted as turns**: they do not move `userMessages`,
`lastUserTs` (which the session list sorts on) or `firstPrompt`. The same holds for a
Codex session (`runtime: "codex"`): the rollout reader recognises all three and emits
these kinds, with the same fields, never a `user` event with the markup in its `text`.

**`tool.status` is `"pending"`, not absent, while a call is running**, and `"ok"` or
`"error"` once it resolves. A client switching on it needs three cases, and the third
is not a missing key.

**`tool.result`** is `{text, stdout, stderr, patch, filePath, interrupted,
backgroundTaskId, answers, plan, planWasEdited, images}`. `text` is the tool output flattened
to a string and is the one to show; `stdout`/`stderr`/`filePath` are strings or null;
`interrupted` is a bool.

**`tool.result.images` describes images, it does not carry them** — an array of
`{mediaType: string, width: number|null, height: number|null}`, one per image the
result held, in order, and `[]` (never absent) when there were none. A `Read` of a PNG
and a browser screenshot are the usual sources. Image blocks are left out of `text`, so
a `Read` of a picture has `text: ""` — show the images instead of an empty result.
`width`/`height` are the size Claude Code recorded for a single-image `Read` and null
otherwise; use them to reserve space. **`mediaType` is the type of the bytes, which is
not always what the path says**: Claude Code re-encodes a large PNG as a JPEG before
sending it, so a `Read` of `shot.png` can have `mediaType: "image/jpeg"`. Name a saved
copy by `mediaType`. Fetch the bytes with
`GET /api/sessions/:id/tool-image` (below) when the user actually opens the call: each one is
hundreds of kilobytes, which is why they are not inline the way a user turn's `images`
are.

**`tool.result.patch` is a structured diff, not a string** — the `structuredPatch`
Claude Code records for an edit, an array of hunks:

```json
[{ "oldStart": 12, "oldLines": 3, "newStart": 12, "newLines": 4,
   "lines": ["     const x = 1;", "-    return x;", "+    return x + 1;"] }]
```

Each entry in `lines` already carries its own leading `+`, `-` or space; do not add
one. Null for a tool that produced no diff.

**`tool.result.answers` is what was picked, not what was offered** — an object, or
null for every tool but `AskUserQuestion`. Keys are the **exact** `question` strings
from `input.questions[]`; values are strings. **There is no index anywhere**, and a
question with no key here was not answered — the object carries only the questions
that were. So match on the text and show nothing for a question that is absent;
do not fall back to position, because "this key was rewritten" and "this question
went unanswered" look identical from here, and guessing by position attributes one
question's answer to another.

**Parsing a value is not a split.** One string carries all three cases with nothing
to tell them apart: a single choice is the option's `label` verbatim; a multi-select
is the chosen labels joined `", "`; and an answer typed into the tool's "Other" box
is a sentence that matches no label at all. Measured over 414 real answers on one
machine: 83% one label, 4% several joined, 13% free text, and 1% a label followed by
typed words. **Do not split on `", "`** — 187 of those 414 questions had an option
label containing a comma of its own (`"Bar, count, cycling (Recommended)"`), so
splitting shreds them. Consume whole labels off the
**front** of the string, longest-first, for as long as the front keeps being a label
followed by end-of-string or `,\s*`; whatever remains is what the person typed.
Both halves of that matter. Front-anchored, because the picks are joined first and
the typed answer pushed on the end — searching the whole string instead marks a
label somebody quoted mid-sentence to argue against it. Longest-first, because one
label is often a prefix of another (`"Approve"` / `"Approve with feedback"`).

**One case is not recoverable, and no client should pretend otherwise.** Ticking an
option and adding a condition in the "Other" box produces the same bytes as typing
that whole sentence into "Other" alone. `"Hard delete, but make them confirm"` is
therefore read as the option plus a note, which is what the real answers support —
but it is a reading, not a fact, so show the typed words either way rather than
letting the mark stand on its own.

**`tool.result.plan` is the approved plan, not the proposed one** — a string, or null
for every tool but `ExitPlanMode`. `input.plan` is what was put forward; this is what
was agreed to. They differ when the plan was edited before approval, or approved with
a note, which appends a `## Note from the user` section. `planWasEdited` is a bool
saying which happened, and is only ever true — its absence is the ordinary case, not
a recorded `false`.

On `status: "error"` both are null and `result.text` is the reason. That is usually
the person's own words and can be shown as such, but three canned strings are not and
should not be presented as feedback: `"Not yet — keep planning."`, `"The question was
dismissed unanswered. Use your own judgement and carry on."` and `"Stopped from
TGXCode before this was approved."` — the last meaning the turn was stopped
while the ask was still open, so nobody answered it at all.

**`tool.agent` is a subagent descriptor, not a name** — `{agentId, agentType,
description, model, isAsync, durationMs, tokens, toolUses}` from the result, plus
`spawnDepth` and `hasTranscript: true` when a transcript for it exists on disk. Null
for an ordinary tool call. `hasTranscript` is what says the subagent can be opened as
its own view; see `agent` on `POST /api/subscribe`.

#### Codex sessions

A session with `runtime: "codex"` uses the **same event kinds** — `user`, `assistant`,
`thinking`, `tool`, `tool-result`, `system`, `compact` — read from Codex's rollout file
rather than Claude Code's transcript (`bridge/runtimes/codex/transcript.js`). Draw them
with the same code. What differs is which tool `name`s appear and what their `input`
and `result` hold; a client that draws unknown tools generically (name, first string of
`input`, `result.text`) shows all of them legibly, and these are worth a row of their
own:

| `name` | `input` | `result` |
|---|---|---|
| `exec_command` — a command Codex ran | `{command: string, cwd: string\|null, actions: [{type, command, name, path}]}` — `command` is the script as typed, with Codex's `/bin/bash -lc '…'` wrapper and its quoting undone; `actions` is Codex's own reading of it (`type` `"read"`, `"search"`, `"list"` or `"unknown"`; the rest strings or null) | `{text: string, exitCode: number\|null, interrupted: bool}` — `text` the combined output. **`status` is `"error"` for a non-zero exit**, as a failing `Bash` is |
| `apply_patch` — a patch to one or more files | **`{changes: [{path, kind, movePath, diff}]}`** — one entry per file: `path` absolute, `kind` `"add"`, `"delete"` or `"update"`, `movePath` a string or null (a rename's new path), **`diff` a unified diff string** (`@@` hunks, `+`/`-`/space lines). Not `result.patch`: there is no structured patch on a Codex row, and one call can touch several files | `{text: string}` — what the tool printed; `"Declined"` for a declined patch |
| `plan` — a plan turn's plan | `{plan: string}` markdown | `{text: ""}`. **Nothing was approved**: a Codex plan turn ends with the plan and asks nothing, so a review of it should say "proposed", not "approved" |
| `request_user_input` — the blocking question | `{questions: [{id, header, question, options: [{label, description}], multiSelect: false}]}` — AskUserQuestion's shape | `{text, answers}` — `answers` keyed by question text exactly as `AskUserQuestion`'s is. Its answer is a separate line on disk, so it can arrive later as a `tool-result` patch |
| `update_plan` — the checklist | `{explanation: string\|null, plan: [{step: string, status: "pending"\|"in_progress"\|"completed"}]}` — the whole list as of this call, as `TodoWrite`'s input is. Codex 0.172.0 writes it to disk only inside the code-mode script that called it; the bridge reads it out of that, and a call whose argument was not a literal is not drawn. `GET …/tasks` reads the same rows | `{text: ""}` |
| `Agent` — a spawned agent (a `SubAgentActivity` item) | `{description: string, prompt: "", subagent_type: null, agentPath: string\|null, threadId: string\|null}` — `description` the task name Codex gave it (`heron_reply` for `/root/heron_reply`); the prompt is encrypted on disk, so it is always `""` | `{text: string}` — `""`, or `"Interrupted"`. **`status` is `"pending"` while the agent runs**, and its end arrives later as a `tool-result` patch on the same id. **`id` is the agent's thread id**, which is the `toolUseId` `GET …/subagent` takes. `tool.agent` is the subagent descriptor below |
| `mcp_tool_call` — a call to an MCP server's tool, ours included | **`{server: string\|null, tool: string\|null, arguments: object\|null}`** — **the server and tool are separate fields**, not Claude's `mcp__<server>__<tool>` name. `{server: "tgxcode", tool: "message_session"}` is the call a Claude session writes as `mcp__tgxcode__message_session`, with `arguments` as its `input`; draw and match it as that name (the desktop does) | `{text: string}` — the tool's text content, or its error |
| `web_search`, `dynamic_tool_call`, `view_image`, `image_generation`, `sleep`, `spawn_agent` | kind-specific objects of strings and numbers (`spawn_agent` is one of the agent tools — `wait`, `sendInput`, `closeAgent`… — named in `input.tool`) | `{text: string}` |

- **A Codex `suggest_session` call is a `suggestion` event, not a tool row** — the same
  card, with the same fields, a Claude session's makes, and its task is on
  `GET /api/suggestions` the same way. Its `id` is the Codex item id.
- **A Codex session has the tgxcode MCP tools** (`suggest_session`, `message_session`,
  `wake_me_up`, a worker's `report_to_orchestrator`, …), run without a card, exactly as a
  Claude session's are.
- **An unknown Codex item kind is a `tool` named after the kind** (camelCase, e.g.
  `"somethingNew"`), with the item's fields as `input` and `result: {text: ""}`. It is
  never dropped and never an error.
- **Every Codex tool row arrives finished, but two.** Codex writes an item to disk when
  it completes, so a `tool` on a Codex session is `"ok"` or `"error"` when it first
  appears. The exceptions are a `request_user_input` answer and an `Agent` row's end,
  which are `tool-result` patches. There is no other running state to draw from the file.
- `tool.durationMs` and `tool.resultTs` are set from Codex's own start and end times.
  `tool.persistedPath` is absent. **`tool.agent` is null except on an `Agent` row**,
  where it is `{agentId, agentType, description, model, isAsync: false, durationMs,
  tokens: null, toolUses: null, spawnDepth}` plus `hasTranscript: true` when the agent's
  own rollout is on disk: `agentId` the thread id, `agentType` Codex's nickname for it
  (`"Anscombe"`) or null, `description` the task name. The agent's own thread is not a
  session — it is never listed and `GET /api/sessions/:id` 404s on it — and is read
  through the parent: `GET …/subagents` lists it with `toolUseId` the thread id, and
  `GET …/subagent?toolUseId=<thread id>` (and `agent` on `POST /api/subscribe`) reads its
  own lines, without the copy of the parent's history its rollout opens with.
- **An attached image is in the `user` event's `images`**, and the `<image …>` tags
  Codex writes around it are not in `text` (before this release they were).
  `view_image`'s `input.path` is a plain path (it was a `file://` URL). Its `result`
  has no `images`; the picture is in `GET …/images`, and `GET …/tool-image` serves it
  by the row's `id`.
- **A hook that went wrong is a `system` event**, `isError: true`, with `subtype`
  `"hook_failed"` (exited non-zero or errored), `"hook_blocked"` (refused the prompt or
  tool) or `"hook_stopped"`, `id: "hook:<16 hex>"`, and `text` markdown naming the event,
  what the hook said and its `hooks.json` or `config.toml`. A hook that ran cleanly is no
  event. **Codex writes nothing about hooks to the rollout**, so these come from what the
  bridge heard live and kept: they are on a full read, a window and `since`, and are sent
  on the follow stream as a `tail` of their own whose `offset` has not moved. A thread
  run in a terminal, or while no bridge was listening, has none. A `since` poll can
  repeat one it already gave you, or (if the rollout does not grow after it) not carry it
  until the next full read: key rows by `id`.
- **An interrupted turn is a `system` event**, `subtype: "interrupted"`,
  `isError: false`, `text: "Interrupted."` — Codex records a stop as a line of its own,
  and it can land just before the row of the command it killed.
- `user` events have `origin: "human"` and `files: []`. **`id` is a uuid** (Codex's
  message id without its `msg_` prefix), which is what `fromUuid` takes. **`parent` is
  the id of the Codex turn the message is in**, not a chain entry, and `null` on the
  conversation's first input — so, as for Claude, `parent: null` means "nothing before
  it to keep". A message folded into a running turn has that turn's id, so a branch from
  it drops the whole turn. **`command` is `{name, args}` for a skill**: a message that
  ran one (`$name args`, or a skill input from the palette) has `text: ""` and the
  skill's name, without the `$`, in `command.name` — draw it as you draw a Claude slash
  command; otherwise `command` is null. The harness's own messages — Codex's instructions and its `<environment_context>` — are
  not events, as Claude's `<system-reminder>` is not. A question the model asked
  without waiting for the answer is an `assistant` event.
- **A forked thread opens with its parent's history.** Codex writes only the child's
  own lines into a fork's rollout and points into the parent's; a read from offset 0
  (a full read, `?turns=K` whose window starts at 0, `range?from=0`) prepends the
  parent's events up to the fork. `offset` is always into the child's own file.

**A `user` event for a slash command has bookkeeping XML in `text`.** The bridge
strips `<system-reminder>` and `<local-command-stdout>` and nothing else, so a
`/foo bar` turn arrives with `text` of
`"<command-message>…</command-message><command-name>/foo</command-name><command-args>bar</command-args>"`
and the parsed `command` beside it. Render from `command` when it is present —
`{name: "foo", args: "bar"}`, the name with its leading slash **already removed**, so
put one back; `args` is `""` for a command that takes none — and strip the
`<command-…>` tags out of `text` yourself if you show it at all. A client that does
neither renders a slash command as `/[object Object]`, which is how this got noticed.

### A tool call resolves in one of two ways

A `tool` event arrives once as a call and again with its result. Render idempotently
by `id` and patch in place.

**Which of the two you get depends on whether the call and its result landed in the
same read**, and on a live tail they usually do not:

- **A full read** (`GET /api/sessions/:id`) stitches the result into the `tool` event
  itself, so the second copy carries `status`, `result` and `durationMs`.
- **A tail** whose chunk holds the result but not the call cannot stitch, and emits a
  separate **`tool-result`** event instead: `id` of `<toolUseId>:result`, `kind` of
  `tool-result`, `toolId` pointing at the `tool` event already on screen, and the
  resolved fields alongside. Apply it to that block.

**A client with no `tool-result` case leaves every tool spinning for the whole of a
live turn** and looks perfectly fine on a finished session, because a full read never
produces one — which is why it is easy to ship without noticing. `web/app.js` handles
it.

### Code Mode

Claude Code's experimental **Code Mode** has the model call one tool, `REPL`, with a
JavaScript program, and the program calls the real tools (`Bash`, `Read`, MCP tools…).
A session is in it or not for its whole life — Claude Code pins the mode when the
session is made and refuses to resume a Code Mode session without it — so the bridge
keeps it per session (`codeMode` on the summary) and passes it on every start, resume
and fork. Start one with `codeMode: true` on `POST /api/sessions`. An orchestrator's
workers are started in it, or not, under the user's `prefs.codeMode.workers`
(§*The tool routes*, *Code Mode for workers*).

In the events of a Code Mode transcript:

- **A script is a `tool` event with `name: "REPL"`** (draw it as *Script*). `input` is
  `{code: string, description: string}`. Its `result` adds four fields to the usual
  ones: **`log`** (what the script printed), **`value`** (what it evaluated to, as
  Claude Code formatted it), **`error`** (why it failed) — each a string or null — and
  **`dispatched`**, a bool. `text` is `log` and `error` or `value`, joined, for a client
  that shows one string. `status` is `"error"` when the script failed. **`refusal`** is
  `"hook"` or null: `"hook"` when Claude Code refused the whole script in auto mode
  because a hook had changed one of its calls ("This code was NOT run. In Code Mode, auto
  mode doesn't run code after a hook changed its call…"). Nothing in it ran. The hook is
  TGXCode's secrets hook, which wraps a Bash command naming a secret; say so, and that the
  agent should call the `secret-exec` wrapper itself or the session should leave auto
  mode. A `notice` of kind `code_mode_hook` says the same live.
- **`dispatched: true`** means the script was handed off (auto mode) and its output has
  not been written yet. It arrives later as a **`tool-result` patch on the script**
  (`toolId` is the script's `id`), with `status`, `resultTs`, `dispatched: false`, the
  four fields filled, and **`durationMs`: how long the script ran**, from Claude Code's
  own count. Take `durationMs` from the patch when it carries one; the span from the
  call to `resultTs` is when the output was delivered, not how long the script took. On
  a full read it is already merged. Claude Code delivers the output either in a
  `poll_events` attachment or, in most real runs, as the result of the `Poll` call
  waiting for it; both reach you as this patch. A script whose output never came (the
  turn was stopped while it ran) keeps `dispatched: true` and the `status` it was
  dispatched with, `"ok"`; it is never `"pending"`.
- **`Poll` calls are not events.** `Poll` is auto mode's wait for a dispatched script's
  output; it has no input and its result is that output, which goes on the script. A
  client that drew Poll rows stops getting them: no `tool` event named `Poll` and no
  `tool-result` for one. A client that kept them out of its counts already has nothing
  to change.
- **Each call the script made is an ordinary `tool` event carrying `ranBy`**, the
  script's `id`, with its own `result` filled as for any call. Draw it under its script.
  On a full read the calls follow their script; **on a live tail a call can arrive one
  chunk before the script that made it**, so place it by `ranBy` and move it when the
  script turns up. A call drawn while the script runs may resolve twice: first a
  `tool-result` with only `status` and `resultTs`, when the call finishes, then, **when
  the whole script ends**, one with `result` and **no `resultTs`** (keep the first: the
  second is stamped with the script's end, not the call's). Claude Code writes a call's
  result to disk only when its script ends, which can be minutes after the call
  finished if the script waits on something else. The tail may also repeat the call's
  own `tool` event, already carrying the result, beside that patch; keep the event you
  drew first for an id and apply the patch.
- **A question answered from TGXCode has its answers before the script ends.** For an
  `AskUserQuestion` call this bridge answered, a `tool` event or `tool-result` patch
  with `status: "ok"` and no `result.answers` gets **`result: {text, answers}`** from
  the answers the bridge sent: `answers` keyed by question text, one string per
  question (several picks joined with `", "`), as Claude Code writes them, and `text`
  the bridge's own line (`Answered: "<question>"="<answer>", …`), not Claude Code's.
  Other result fields are absent until the script's end brings the real result, which
  replaces it. Kept in the bridge's memory, so after a bridge restart in the middle
  the answers show only once the script ends. A question answered elsewhere (a
  terminal) shows its answers only once the script ends.
- A `searchTools` call (a script looking an MCP tool up) is one of these calls; its
  `result.text` is the matches as JSON.
- The `REPL` rows Claude Code writes for a script's own failure (`repl-error-…`) are not
  events: the error is on the script.
- The `model` of a transcript never reads `<synthetic>`, the name Claude Code files a
  script's calls under.

On the stream, a refusal is a `notice` with `kind: "code_mode"` (§*Events*), and a
resume Claude Code refused is a `send-failed` with `kind: "code-mode"`.

While a script runs, the runner says so: **`detail` is `"Running script…"`** (§*`runner-status`*)
whenever a script is running and none of its calls is in flight — before its first call,
between two, or for a script that makes none. stream-json never shows the script itself,
so the bridge reads it from the transcript, once a second while the turn is busy; the
label can trail the script's start or end by about a second. A running script also stops
the stall clock, as an open tool call does.

A long command a script waits on (Claude Code reports it as a `task_started` with
`is_backgrounded: false`) is not counted in `background`, and its end is not an
`agent-done`; if it passes its timeout and moves to the background, it is counted from
then on like any background command.

**A subagent a script waits on** (`task_started` with `is_backgrounded: false` and
`task_type: "local_agent"`, on a script call's `toolu_cc_` id) holds the whole turn
until it ends. It is listed in `runner-status` **`foreground[]`**, and can be moved to the
background — the CLI's Ctrl+B, the stream-json `background_tasks` request — with
`POST /api/sessions/:id/background`. The script's call then returns at once with a
launch receipt (`{isAsync: true, status: "async_launched", …}`) instead of the report,
the turn goes on, and the report arrives later as a task notification, like a subagent
started with `run_in_background`. Nothing is stopped. **A message handed to the running
turn (`queue[].handed`) does this by itself**, for every subagent in `foreground[]`, so
the agent reads the message at its next step rather than after the subagent; a `notice`
with `kind: "subagent_backgrounded"` then says so, because the script got a receipt where
it expected a report. A foreground *command* in a script is left alone, as the CLI leaves
it alone for a message, and so is a subagent the model called itself (the CLI moves that
one for a queued message on its own).

**Steer now moves them too, before it interrupts**, and its interrupt spares background
work, so the subagent outlives the steer and reports later (§*Steer now*). A plain
interrupt in Claude Code kills every running subagent of the session — one a script waits
on, one moved to the background, and one started with `run_in_background` — reported as a
task notification with `status: "killed"`; Steer now never sends one, and Stop sends one
only when the client does not ask to spare them (`spareBackground` on `POST …/stop`).

Counts — `toolCalls` on a summary and a Live board card, the tool tally in a worker's
digest — are the calls scripts made, never the script or `Poll` around them.

### `GET /api/sessions/:id/tool-image?toolUseId=<id>&n=<i>`

**Raw image bytes, not JSON**: `200` with `Content-Type` set to the image's type and
`Cache-Control: private, max-age=86400` (the bytes behind an id never change). `n`
indexes `tool.result.images`, default `0`. `toolUseId` is the `tool` event's `id`.

Read out of the transcript, not from the file the `Read` named, so it shows what
Claude saw even if that file has since changed or been deleted. The session's own
transcript is searched first, then its subagents', so a `tool` event from
`GET /api/sessions/:id/subagent` is fetched with the *parent* session's id and the
same parameters.

`404 {error: "image not available"}` for an unknown session, id or index, and for any
type other than `image/png`, `image/jpeg`, `image/gif` or `image/webp`. SVG is never
served: it is a document that can run script, from the app's own origin. Open to
remote callers, like the transcript it is part of. It needs the token like any other
route. A browser `<img>` on loopback gets it from the cookie; a phone has to send the
header, so it cannot pass the URL to a plain image loader that does not let it add one.

### `GET /api/sessions/:id/images`

Every image in the conversation, **once each**: the Images pane. Never the bytes —
each entry has a `url` to fetch them from.

```
{ sessionId: string,
  images: [{
    key: string,                      // sha256 of the decoded bytes, 64 hex characters
    source: "user" | "tool",          // of the first occurrence
    toolUseId: string | null,         // first occurrence's tool call, when source is "tool"
    n: number | null,                 // its index in that call's result.images
    uuid: string | null,              // first occurrence's transcript entry
    at: string | null,                // ISO timestamp of the first occurrence
    mediaType: string,                // as the transcript declared it
    bytes: number,                    // decoded length
    width: number | null, height: number | null,   // read off the image's own header
    label: string,                    // "Your message", a Read's file name, or the tool's display name
    url: string,                      // "/api/sessions/:id/images/:key"
    count: number,                    // every time these bytes appeared
    occurrences: [{
      uuid, at, source, toolUseId, n, label,      // as above, for this one
      agent: string | null,           // the Agent call's tool_use id, if it was in a subagent
      anchor: { kind: "user" | "tool", id: string, offset: number } | null }] }] }
```

- **What counts.** An `image` block in a `user` entry: one at the top level of the
  message (something you attached) or one inside a `tool_result` (a Read of an
  image, a browser screenshot, any MCP tool that returned one). In the session's own
  transcript and in each subagent's. Not counted: `api-request-blob` entries, which
  repeat the request that carried a result; a Read's `toolUseResult.file.base64`,
  which repeats the block beside it; images named in assistant markdown; scratchpad
  files that the conversation never read.
- **On a Codex session** the same list is read from the rollout: an `input_image` in
  your message (an attached file included), or in a tool's output — what `view_image`,
  or a script that passed a picture on, put in front of the model — in the thread's own
  rollout and its spawned agents'. A result Codex only recorded and never showed the
  model is not counted. For a tool's image, `toolUseId` and a `tool` anchor are the
  `id` of the Codex `tool` event that made it (`view_image`, `mcp_tool_call`…), and
  `uuid` is null; where no call can be named, `toolUseId` is null and the anchor is the
  message that turn answered. A forked thread lists its own images only. (Generated
  images, `image_generation_call`, are read from Codex's schema and have not been
  seen.) An older bridge listed none for Codex.
- **Dedup.** Two blocks are the same image when the sha256 of their **decoded bytes**
  is the same, whatever kind of block they were in. One screenshot attached twice and
  Read once is one entry, `count: 3`, three `occurrences`.
- **Order.** `images` is **newest first by first occurrence** (its `at`), the way the
  pane draws it. `occurrences` within an entry are oldest first, so `occurrences[0]`
  is the first occurrence and the top-level fields repeat it. At most 200 occurrences
  are listed per image. `count` keeps counting past that.
- **`anchor`** is where to scroll for that occurrence. It is the same shape as a
  review's `anchor`, and the same warning applies: `offset` is a byte offset in the
  session's own transcript, not a window boundary. `kind: "user"` means `id` is a
  `user` event's id. `kind: "tool"` means `id` is a `tool` event's id. For an image
  in a subagent it is the Agent call that spawned it. `null` when the agent cannot be
  traced back to the session's transcript.
- **`url`** is the route below. The `tool-image` route serves the same bytes for an
  occurrence with a `toolUseId`, so either works.

**Incremental and cached.** Each file is read from where the last request stopped,
so a transcript that has not grown costs one `stat` per file. A transcript rewritten
from the start (it shrank, or its first line changed) is re-indexed from scratch.
There is **no live event**. Ask again when a turn ends, or when `tail` brings new
events (the desktop waits 1.5 s after the last one). `404` means the session id is
unknown. Open to remote callers, like `tool-image`.

### `GET /api/sessions/:id/images/:key`

**Raw image bytes, not JSON**, for one `key` from the list above. `200` with
`Content-Type` set to the image's type and `Cache-Control: private, max-age=31536000,
immutable`, because the URL is named by the bytes' own hash. The bytes are read back
out of the transcript and hashed again before they are sent. So a transcript
rewritten since the list was fetched answers `404` rather than a different picture.

`404 {error: "image not available"}` for an unknown session or key, a key that is not
64 lowercase hex characters, and any type other than `image/png`, `image/jpeg`,
`image/gif` or `image/webp`. The same token rules as `tool-image` apply: a phone has
to send the header.

### `GET /api/sessions/:id/since?offset=N`

`{ events, offset, reset }`. The catch-up call. `reset: true` means the transcript
shrank — it was compacted or forked — and the client should reload from scratch.

This is how a phone client resumes after a network change, and it is much cheaper
than refetching.

### `GET /api/search?q=&kinds=&project=&limit=&perSession=`

Full text across every session's transcript: what you said, what Claude said, and,
when asked, tool calls and their output. Not the same question as
`GET /api/sessions?q=`, which matches a session's *title*, prompts and directory;
this matches the words inside it.

| Parameter | Meaning |
|---|---|
| `q` | **required**, at most 200 characters. Words, all of which must be in the **same message** (not merely the same session), case-insensitive. A `"quoted phrase"` is kept whole. No other syntax: `key:value` is two literal words. Missing or blank is `400 {"error":"q is required"}`; too long is `400` too |
| `kinds` | comma-separated, any of `user`, `assistant`, `tool`. Default `user,assistant`. Unknown names are dropped; if none are left the default applies. Thinking is never searched |
| `project` | a `projectCwd` to restrict to, as on `GET /api/sessions` |
| `limit` | sessions returned, default 30, clamped to 1–100 |
| `perSession` | hits returned per session, default 5, clamped to 1–20 |

Response:

```
{ query: string, terms: [string], kinds: [string],
  sessions: [{ sessionId: string, runtime: string, agent: {name: string, product: string},
               title: string|null, projectName: string|null,
               cwd: string|null, projectCwd: string|null, mtimeMs: number|null,
               test: boolean, turns: number,
               hitCount: number, more: number,
               hits: [{ turnId: string|null, turnOffset: number, turnNo: number,
                        eventId: string, kind: "user"|"assistant"|"tool",
                        ts: string|null,
                        segments: [{ text: string, hit: boolean }] }] }],
  matched: number, truncated: boolean, pending: number, elapsedMs: number }
```

- **`runtime` and `agent`** are the session summary's (§*`runtime` and
  `capabilities`*). An `assistant` hit is `agent.name` speaking — label it with that,
  not with "Claude". An older bridge sends neither, and searched no Codex session.
- **Order is the rail's order** — by when you last spoke in the session, newest
  first — not relevance. Hits within a session are in transcript order.
- **`matched` counts every session with a hit; `sessions` holds at most `limit` of
  them**, and `truncated` is true when some were left out. Say so rather than
  presenting the list as complete. Likewise `hitCount` is every matching message in
  the session, `hits` at most `perSession` of them, and `more` the difference.
- **`segments` is the snippet, already cut**, about 200 characters around the first
  match, `…` segments at a cut end, whitespace collapsed. `hit: true` segments are the
  matched words in their original case. Render each as text — put the `hit` ones in a
  highlight element — and never as HTML: it is transcript text and can contain markup.
- **`turnId` is a turn-index id**: the `id` of an entry in `turns[]` from
  `GET /api/sessions/:id?turns=K`, with `kind: "turn"`. `turnOffset` is that entry's
  `offset`, so it is a valid `from` for `/range`. To open a session at a hit: open it
  windowed as usual, and if `turnOffset` is below the window's `start`, load
  `/range?from=<turnOffset>&to=<start>` first, then scroll to the event `eventId`
  (or to the turn, if the event is not on screen). `turnId` is **null** for text that
  comes before the first message of your own — a compaction summary, a scheduled
  run's opening — and `turnOffset` is then `0`. `turnNo` is 1-based, 0 for that case.
- **`eventId` is an event `id`** as `/range` and the tail return them: a user turn's
  uuid, `<uuid>:text:<n>` for an assistant message, the `tool_use` id for a tool.
- **Eventually consistent: `pending`.** The bridge keeps an incremental index under
  its cache directory and brings it up to date with each transcript as a query reads
  it — but within a time budget (a little over half a second), because a query runs
  on the bridge's one thread. Sessions it could not catch up in time are still
  searched as far as they are indexed, and counted in `pending`. On a cold index (a
  fresh install, or after the index format changes) that can be most of them for the
  first minute or two while a background pass fills it in; ask again and the number
  falls. `pending: 0` means every session was searched up to its end. Tell the user
  when it is not 0.
- **Which sessions:** exactly those `GET /api/sessions` would list. Sessions under a
  temporary directory are never searched; `test` sessions only on a development
  bridge, as with `/api/dashboard`. Subagent transcripts are not searched.
- **On a Codex session** the turns, `turnId`s and `eventId`s are those of its rollout,
  the same ones `?turns=K` and `/range` give. A message that ran a skill is found by
  `$name args`. A forked thread is searched for its own lines only; what it inherited
  is found in the parent.
- **What is stored is clipped**: each message to its first 16 000 characters, each
  tool call to about 1 200 (input and output together). Words beyond those points
  are not found. A tool result over 1 MB on one line is not indexed at all.
- Open to remote callers, like the rest of the read routes.

### `GET /api/sessions/:id/prs`

`{ prs: [...], gh: {ok, error}, checkedAt, repo }` — what has become of the pull
requests this session raised, one entry per PR in `summary.prs`, same order.

`repo` is a string `"owner/name"` or null: the GitHub repository the session's
checkout's `origin` points at. It is present even when `prs` is empty — it is the
repository a bare `#N` in this conversation refers to by default, which is what
`GET /api/pr-owners` is looked up against. Null when the checkout has no GitHub
remote or no longer exists. A remote you just changed can take up to ten minutes
to show here (the lookup is memoised).

`checkedAt` is an ISO string or null: the most recent moment any repository was
successfully listed. Null means nothing has been listed yet — a bridge that has
only just started, on a machine with no cache file.

Each carries `number`, `url`, `repo`, `title`, `branch`, `updatedAt`, a resolved
`status`, a `label` naming that status in words, `detail`: extra lines the one
status had to leave out, for a tooltip — and `review` and `autopilot`.

`autopilot` is PR autopilot's state for that PR — an object or `null` (never turned on):
`{on: boolean, sessionId: string|null, attempts: number, maxAttempts: number,
stopped: null|"merged"|"closed"|"cap"|"owner-gone", lastWake: null|{at: number (epoch ms),
reasons: ("checks-failed"|"review"|"conflicting")[], attempt: number},
merge: null|{at: number (epoch ms), method: "squash"|"merge"|"rebase", ok: boolean, error: string|null}}`.
`on` with `stopped` non-null means it was on and has stopped by itself; it does not
restart until turned on again. Present on every PR, including one this bridge may not act
for. See §*PR autopilot*.

`review` is the nightly review's verdict on that PR — an object or `null`:
`{verdict, count, counts: {critical, warning, note}, sha, at, sessionId, source, stale}`.
A Codex gate's review (`runtime: "codex"`, see `POST /api/schedules`) has findings
tagged `[P0]`–`[P3]`. They are parsed by priority: P0 and P1 `critical`, P2 `warning`,
P3 `note`. Read back from the rollout after its process is gone, its `verdict` comes
from the structured priorities Codex kept beside the text.

`verdict` is `"BLOCK"`, `"CONCERNS"`, `"CLEAN"` or `null` (the review had no VERDICT
line); `count` is how many findings parsed out of it (all three severities); `sha`
the commit it reviewed (a full SHA from the bridge's own record, a 12-character prefix
from a PR comment) or null; `at` epoch ms or null; `sessionId` the session that wrote
it when this bridge ran it, else null; `source` `"session"` or `"github"` (read from
the PR comment — see `GET /api/pr-review`); `stale` true when the PR's head is known
and is not the reviewed commit. `null` means no review is known — **or not read yet**:
the first ask after a restart starts reading the review session's transcript and
answers `null`, and `pr-reviews-changed` follows when it lands. The findings
themselves are `GET /api/pr-review`.

`status` is one of `open`, `draft`, `approved`, `changes`, `checks-failed`,
`checks-pending`, `conflicting`, `merged`, `closed`, or `unknown`. A PR is
regularly several of those at once — open *and* approved *and* conflicting — so
one is chosen by what most needs doing about it: settled states first, then draft,
then a review asking for changes, a failing check, a conflict, a check still
running, an approval, and plain open last. `resolveStatus` in `bridge/pulls.js` is
the whole rule and `test/pulls.test.js` pins the ordering.

Two answers are deliberately withheld rather than guessed. A repository with no CI
reports no check state at all — an empty rollup is not a pending one. And GitHub
reports mergeability as `UNKNOWN` until it has computed it, which is common on a
freshly-pushed branch, so nothing is said about conflicts until it does.
The exception is a PR that was already known to conflict and reads `UNKNOWN` only
because its base moved (another PR merged): with the same head and base, the last
answer is held, so a `conflicting` PR does not flicker to `open` while GitHub
recomputes it.

`unknown` means the bridge has no answer for that PR *yet*, and it covers three
cases, only one of which is a problem: gh could not be reached, the PR's repository
has not been listed yet, or the PR is settled and the one `gh pr view` that
resolves it has not run. The client is expected to keep showing the PR, since it
has the number and the link from the summary already, and simply not colour it.

**`gh.ok` is what says whether GitHub is reachable — `unknown` does not.** The last
two cases report `unknown` with `gh.ok: true`, and on a first run with no cache
file that is every merged PR on the machine for one pass. A client that renders
`unknown` as "GitHub could not be reached" will say so, wrongly, every time a
bridge starts cold. Use `gh.error` for the wording and fall back to something that
does not blame the network.

**This route does not shell out.** It reads a snapshot that a background refresher
in the bridge keeps current, so it answers in memory and never waits on GitHub. It
stays a separate route from the summary because the two go stale on different
clocks, not because it is slow. See *How the bridge keeps PR status fresh* under
`GET /api/prs`.

### `GET /api/prs`

`{ sessions: {...}, gh: {ok, error}, checkedAt }` — one *aggregate* status per
session, for a list that wants a glyph per row and cannot afford a request per row.

This is also the payload of the `prs-changed` event, byte for byte. Fetch it once
when a client starts, to have something to draw; after that the event carries the
same shape and the fetch is not needed again.

`sessions` is **an object keyed by session id, not an array**, and a session with
no pull requests is **absent from it rather than null** — the client already knows
which those are from `prs` on the summary. Each value is an object:

| Field | Type |
|---|---|
| `status` | string — one of the same ten values `GET /api/sessions/:id/prs` uses |
| `label` | string or null — the winning PR's own label, in words |
| `total` | number — how many pull requests the session raised |
| **`counts`** | **object** — `{[status]: number}` over all of them, e.g. `{"merged": 2, "draft": 1}`. Only the statuses actually present appear as keys |

**The ranking here is not the one `resolveStatus` uses, and that is deliberate.**
A client that assumes one precedence and is served the other draws the wrong glyph
and reports no error, so both are written out:

- **One PR** (`/api/sessions/:id/prs`): settled states *first*, because for a merged
  PR nothing else is worth saying, and draft above anything wrong with the code,
  because nobody is being asked to act on a draft yet.
- **A session's whole set** (`/api/prs`): settled states *last*, because they are
  the ones that no longer need saying, and a broken PR above a draft, because it is
  the one waiting on you now. In full, least settled first:
  `conflicting`, `checks-failed`, `changes`, `draft`, `checks-pending`, `open`,
  `approved`, `unknown`, `closed`, `merged`.

`unknown` sits above the two settled states on purpose: with one PR unreachable and
one merged, "all merged" is a claim that cannot be made. `ATTENTION_ORDER` and
`aggregate` in `bridge/pulls.js` are the whole rule and `test/pulls.test.js` pins
both orderings.

Cost: none worth planning around. It reads a snapshot in memory. It used to fan out
one `gh pr list` per repository and one `gh pr view` per already-settled PR while
the caller waited — which is why older versions of this document told you to fetch
it after the session list had painted, and warned that the first call after a
restart could take seconds. Neither is true any more.

#### How the bridge keeps PR status fresh

A background refresher in the bridge is the only thing that calls `gh` about a pull
request. It runs every 30s and, on each pass, decides per *repository* whether to
list it — the repository is the unit, because one `gh pr list --state open` answers
every open PR on it at once, so "refresh the PRs that changed" is not a question
that can be asked.

A repository is listed when any of these holds:

| Trigger | Interval |
|---|---|
| Never listed | immediately — bridge start, or a newly-linked PR |
| Any open, non-draft PR reads mergeability `UNKNOWN` (or carries a stale answer) | 20s — so in practice the next pass; after 7 lists in a row it drops to 2 min |
| A PR left its open list in the last 3 min — merged, most likely, so the base moved | 20s |
| The head of a branch its open PRs target moved — checked with `git ls-remote`, at most once a minute per repository, which does not count against GitHub's API rate limit, and not while the last listing failed | listed on that pass, then 20s for 3 min, as above |
| A session whose PRs live in it has a transcript newer than the last listing, or a turn running | 60s floor |
| Any of its open PRs has a check in flight | 2 min |
| One of its PRs is on autopilot (§*PR autopilot*), turned on and not stopped | 2 min |
| Otherwise | 20 min |
| The last listing failed | 1 min, then 2, then 5, then 20 |

**So a PR can be up to twenty minutes stale on a repository nobody is working in.**
That is the deliberate trade for not calling `gh` sixty times an hour per repository
forever. Anything a conversation *can* see — a PR raised, pushed to or merged from a
session on this machine — is picked up within a minute of it happening, and a build
finishing within two. A merge made anywhere else — in the GitHub UI, or by another
developer — moves the base branch, and that is noticed within about a minute
without spending any API calls; what still waits for the idle floor is a review or
a comment on a repository nobody is working in. A merge seen either way keeps the
repository on the short interval for three minutes, which is how long GitHub usually takes to
recompute its siblings' mergeability — so a conflict that merge caused shows in
about a minute rather than on the idle floor. `npm run land` forces a listing as
soon as it has merged.

A failed listing **keeps the pull requests it last read successfully** and reports
`ok: false` alongside them. This matters to any client that acts on absence: an
empty list from a failed call is indistinguishable from a repository with nothing
open, and treating the two alike is how a review sweep concludes it has reviewed
everything. Check `gh.ok` before drawing a conclusion from an empty `prs`.

Settled pull requests — merged or closed — are resolved once and written to disk, so
a restart does not pay for them again. The store lives at
`$XDG_CACHE_HOME/tgxcode/prs.json` and is a cache: deleting it costs one
round of `gh` calls and loses nothing.

`?refresh=1` on `GET /api/dashboard` is the only way to make the refresher run out
of turn, apart from turning autopilot on (`POST /api/autopilot`), which lists that PR's
repository at once. There is no per-route refresh here.

### `GET /api/pr-review?repo=owner/name&number=N`

The latest nightly review of one pull request, parsed into findings. `400` without a
well-formed `repo` and a positive integer `number`.

```
{ repo, number, pending: boolean,
  review: null | {
    verdict, title, scope, summary, raw,
    findings: [{ severity, title, file, line, endLine, body }],
    counts: { critical, warning, note }, stale,
    sha, at, sessionId, source, running } }
```

- `verdict` — `"BLOCK"` / `"CONCERNS"` / `"CLEAN"` / `null`, read the same tolerant way
  the gate reads it (`verdictOf` in `bridge/schedule.js`).
- `title` and `scope` — the `## Adversarial Review: …` heading and the `**Scope:**`
  line, or null; `summary` — the `### Summary` section's markdown, or null.
- `findings[]` — in the order the review lists them. `severity` is `"critical"`,
  `"warning"` or `"note"`, from the `### Critical Findings` / `### Warnings` /
  `### Notes` section the item sits in. `title` is a one-line plain-text title;
  `body` the item's whole markdown, sub-bullets included. `file` is the first path the
  item names (`src/a.ts:12-30` → `"src/a.ts"`), or null; `line` and `endLine` numbers
  or null.
- `raw` — the review's whole text, always. **Parsing is best-effort**: the review is
  prose a model wrote to a template, and a review that does not follow it has
  `findings: []`. Show `raw` then, rather than "no findings".
- `source` — `"session"` when this bridge ran the review: its record is the
  `reviewed` entry on the `open-prs` schedule (see *The pull-request gate*) and the
  text is that session's final message. `"github"` when it did not — the PR wears a
  `review-*` label but this bridge has no finished review of it (another machine ran
  it, or its entry was pruned) — and the text is the gate's PR comment, the one
  beginning `> Automated review of`, with that line taken off. `sessionId` is null
  then.
- `running` — a newer review of this PR has started and not finished; what is shown
  is the previous one.
- `counts` and `stale` as on the `review` summary of `GET /api/sessions/:id/prs`.

`review: null, pending: true` means the review's transcript is being read; ask again
after `pr-reviews-changed`. `review: null, pending: false` means none is known.

**This route never waits on GitHub.** The `"github"` reviews are read by the PR
refresher in the background — a few `gh pr view` calls per pass, only for labelled
PRs, again only when the PR's `updatedAt` or its verdict label moves — and kept in
`$XDG_CACHE_HOME/tgxcode/pr-reviews.json`. A labelled PR the refresher has not
reached yet answers `null` until it does. Nothing here writes to GitHub.

### `GET /api/pr-owners`

`{ owners: {...}, prs: {...}, checkedAt }` — which conversation raised each pull
request: the reverse of `summary.prs`. A client uses it to turn a `#151` written
in a message into "raised in *that* chat", with a way to open it.

**Both objects are keyed `"owner/name#N"`, not by number** — a number means
nothing without its repository. Look a mention up under the repositories the
conversation is about (`repo` from `GET /api/sessions/:id/prs`, plus the `repo`
of each of its own `prs`), never across every repository: an unrelated project's
#151 is not the one the message meant.

`owners` maps each key to **an array of objects**, most recently active first,
with each session at most once:

| Field | Type |
|---|---|
| `sessionId` | string |
| `title` | string or null — the session's title, resolved as on the summary |
| `projectName` | string or null — the same label the summary carries |
| `projectCwd` | string or null |
| `archived` | boolean |
| `mtimeMs` | number — the transcript's mtime, the sort key |

More than one entry is ordinary — a PR re-linked by a follow-up conversation, or
a conversation that crossed into a worktree. The asking client's own session can
be one of them; it is not filtered out here.

`prs` maps a key to `{title (string or null), status (string), label (string or
null)}` — the same `status` values `GET /api/sessions/:id/prs` uses — **only when
the PR status store already has an answer**. A key absent from `prs` is not an
error; draw the mention without a status. This route never asks GitHub.

- The whole index is walked, not the 500 sessions `/api/sessions` returns, because
  the session that raised a PR is often an old one. Test sessions are included
  only on a dev bridge, as everywhere else.
- A `pr-link` that named no repository is filed under its checkout's `origin`. One
  that still cannot be placed is **left out**, never keyed under `null`.
- The answer is kept for up to **30 seconds**, and dropped early when the session
  index changes. There is no event for it: refetch on `prs-changed`, or when the
  copy you hold is older than you are happy with.

`checkedAt` is an ISO string: when this answer was built.

### `GET /api/origin?cwd=<dir>`

`{ url: string | null }` — the web page for the `origin` remote of the checkout at
`cwd`, for an "open in browser" action. The desktop rail's project ⋮ menu is the
caller.

- `url` is always `https://host/owner/repo`, whatever the remote is spelt as: an
  scp-style `git@host:owner/repo.git` or an `ssh://` remote is rewritten to https
  (the ssh port is dropped — it is not the web one), a trailing `.git` or `/` is
  removed, and **credentials in an `https://user:token@host/…` remote are
  stripped**. Any host, not only GitHub.
- `null` when there is no `origin`, `cwd` is not a git checkout, or the remote has
  no web page (a local path, `file://`). Not an error: a 200 either way.
- `403 {"error": "that directory is outside the allowed roots"}` when `cwd` is
  missing or outside the bridge's allowed roots.
- Allowed to remote callers.
- Memoised per directory for ten minutes, so a remote changed with `git remote
  set-url` can take that long to show here. A publish through
  `POST /api/github/publish` forgets the memo for its directory, so the new origin
  shows at once.

### `GET /api/sessions/:id/tasks`

The session's own task list — the checklist the agent keeps for itself, with
per-item status.

```
{ sessionId, source, items: [...], done, total, current, idle, ts, truncated }
```

| field | type |
|---|---|
| `source` | **`"directory"`, `"todo"`, or `null`** — which of two places answered; `null` when neither did |
| `items[]` | **array of objects** — see the item table below |
| `done` | number — items with `status: "completed"` |
| `total` | number — `items.length` |
| `current` | string or null — the in-progress item's `activeForm`, falling back to its `subject` |
| `idle` | boolean — work is left and *nothing* is in progress: a list that has stopped, not one between steps |
| `ts` | **ISO 8601 string or null** — see the note below; null for `source: "directory"` |
| `truncated` | number — items dropped past the 200-item cap, `0` normally |

One item:

| field | type |
|---|---|
| `id` | **string or null** — see below; always null for `source: "todo"` |
| `subject` | string — what the task is |
| `description` | string or null — a sentence or two of detail; always null for `source: "todo"` |
| `activeForm` | string or null — the present-tense phrasing, written for a status line |
| `status` | **`"pending"`, `"in_progress"` or `"completed"`** — a closed set |
| `blocks` | array of strings — ids of tasks this one blocks; always `[]` for `source: "todo"` |
| `blockedBy` | array of strings — ids blocking this one; always `[]` for `source: "todo"` |

**The two sources are not equally rich, which is what `source` is for.** A
`directory` list (from `~/.claude/tasks/<session-id>/`, written by the
`TaskCreate`/`TaskUpdate` tools) has ids, descriptions and dependencies. A `todo`
list (reconstructed from the newest `TodoWrite` call in the transcript) has none
of those three. **A Codex session's list is always `source: "todo"`**: it is the newest
`update_plan` call in the rollout's tail, each step as an item with `subject` and
`activeForm` both the step's text, and its statuses (`inProgress` on Codex's wire) in
the same closed three. The task boards' `tasks` count reads the same list. A client that draws a description affordance on a `todo` list is
drawing something that can never be filled.

**`id` is null for `source: "todo"`, and that is not an omission.** TodoWrite is
called with the whole list every time and carries no ids, so anything this API
invented would be positional and unstable across pushes — a client keying its
DOM or its storage on one would silently mis-associate items the moment the agent
inserted a step. Do not synthesise one from the index.

**TodoWrite's `content` arrives as `subject`.** One name field, not two, so there
is nothing to guess. (Two malformed shapes are also repaired rather than passed
on: the key is accepted as `tasks` as well as `todos`, and a `todos` that arrived
as a JSON *string* holding the array is parsed. Both occur in real transcripts.)

**`status` is a closed set.** Anything outside those three values is normalised
to `"pending"` rather than passed through, so a client's switch never falls
through to nothing.

**`ts` is only ever non-null for `source: "todo"`** — it is the timestamp of the
TodoWrite entry. The directory format records no times at all, so `ts` must not
be used to judge how fresh a `directory` list is.

**An empty list is a 200, not a 404.** A session that kept no task list answers
`{source: null, items: [], total: 0, …}`. Only an unknown session id is a 404
(`{"error": "session not found"}`) — an empty answer and a missing session are
different things.

Items are in the order the agent keeps them: numerically by `id` for
`directory`, call order for `todo`. Answered from a ~1s cache. **There is no
write side** — this app reads `~/.claude/tasks/` and never writes it.

**This route is wider than the `tasks` field on a board card.** `/api/overview`
and `/api/taskboard` carry only the five-field aggregate (`{done, total, current,
idle, ts}`) and **no items**; a client that wants the list has to ask here.

**The list moves mid-turn**, which is the whole reason to show it — so the
`task-list` event under *The live channel* is the live path, and polling this at
the end of a turn is not the same thing.

### `GET /api/sessions/:id/changes[?refresh=1][&scope=session|turn]`

`{ dir, checkedAt, git: {...}, edits: [...], scope, since, agents: {total, edited}, added, deleted }`
— what this session changed, in the two ways that question has an answer. Both are
sent because **neither is a better version of the other**, and the client is
expected to draw them as two lists rather than reconcile them.

`edits` is the transcript's answer, and so is about the *conversation*: it holds
files the session edited and has since committed, files it edited in a directory
that no longer exists, and files a subagent edited on its behalf. Each entry
carries `path` (absolute, its identity), `relPath` (relative to the repository
root where it is inside one, absolute where it is not), `added`, `deleted`, an
`edits` count, `firstTs`/`lastTs`, and one of two ways back to it:

- `toolId` — the `tool_use` id of the **first** edit in this transcript, so a
  client can jump to where the file started changing rather than where it stopped.
- `agent` — `{toolUseId, agentType, description}`, set only when *every* edit came
  from a subagent, so there is no call in this transcript to jump to. Where both
  touched a file, `toolId` wins and `agent` is null.

Each entry also carries **`toolIds: string[]`** — the `tool_use` id of every edit
this transcript made to the file, oldest first, so a client holding the conversation
can draw exactly those edits' patches and no others. A subagent's edits are **not**
in it (they are in the subagent's transcript), so it is `[]` on a row where `agent`
is set, and shorter than `edits` where both touched the file.

Counted from the structured patch Claude Code recorded with the call, not by
re-diffing a file that has moved on since. Only `Edit`, `Write`, `MultiEdit` and
`NotebookEdit` count, and they are recognised **by tool name**: `ExitPlanMode`
results carry a `filePath` too — the plan file — and keying on that field instead
lists approved plans as edited code. A `Bash` running `sed -i` is invisible here
by necessity, which is one of the reasons the tree is shown beside this.

`git` is the working tree as it stands, and so is about the *directory*: it holds
whatever anybody else changed and drops what this session changed and put back.
`{ok: true}` carries `branch`, `upstream`, `ahead`, `behind`, `root`, the counts
`staged`/`unstaged`/`untracked`/`conflicts`/`files`, `dirty`, and `sample` — up to
400 files, with `truncated` saying how many were left out. Each sample entry has
`path` (relative to the repository root), `status` (the porcelain-v2 XY code), and
`added`/`deleted`/`binary` from `git diff --numstat`. Untracked files have no
counts at all: they are not in `git diff`, and the status code already says they
are new.

`{ok: false}` is an answer rather than an error, and `reason` is one of
`no-directory`, `not-a-repo`, `left-behind` (the directory is inside a repository
but is not a checkout of its own — a removed worktree whose untracked files kept
it on disk) or `status-failed`. Sessions run outside a repository are ordinary.

`agents` says how many subagents the session spawned and how many of them changed
a file, so a client can explain a count that looks too small.

**`scope`** is `"session"` (the default: every edit the session ever made) or
`"turn"`: only the edits made **since the latest message that started a turn** — one
you sent, or one an orchestrator sent its worker; the same moments the turn rail
marks. Anything else is a `400 {error}`, checked before the session is looked up.
Under `turn`, `edits` keeps only files with an edit in that turn, and every count on
an entry (`added`, `deleted`, `edits`, `firstTs`/`lastTs`, `toolIds`) and the
top-level `added`/`deleted` are recounted from those edits alone. The conversation's
own edits are placed by **transcript order**, not timestamp, and belong to the turn
the call was made in even if its result lands after the next message. A subagent's
edits share no order with the conversation, so they are placed by time: kept when
stamped at or after `since.ts`. **`git` ignores `scope`** — the working tree has no
turns — so the tree list is the same under both.

**`since`** is `{id: string, ts: string|null}` — the message that started the
current turn (`id` is the event id the transcript gives it) — or `null` when the
conversation has no such message yet, in which case `scope=turn` returns everything,
as `session` does. Sent under both scopes. The response echoes `scope`.

`refresh=1` drops the cached `git status` **for this directory only** — a 15s TTL
otherwise, shared with `/api/dashboard`, which asks the same question of the same
directories. Its own route rather than a field on the summary for the reason
`/prs` gives: it shells out, and the session list must never wait on that.

A client that wants the content behind one of those rows asks
`GET /api/sessions/:id/diff`, below.

### `GET /api/sessions/:id/diff?path=<p>[&mode=<m>][&context=<n>]`

`{ ok, path, absPath, root, mode, status, added, deleted, binary, diff, bytes, truncated, checkedAt }`
— the unified diff of one file, as text. This is the **tree's** answer, the same side
of `/changes` that `git` is; the transcript's answer is the `patch` already on every
edit tool's result over `/api/events`, which a client holding the conversation can
assemble itself and which is the only answer left once a file has been committed.

`path` is what `/changes` gave you — `git.sample[].path`, relative to the repository
root, or an `edits[].relPath`, which is absolute for a session that ran outside a
repository. Either form works; an absolute one must still resolve inside the
session's own repository root. **It is re-derived rather than trusted:** joined to a
root the bridge worked out for itself, resolved, checked against that root and
against the allowed roots, and then resolved with **every symlink on it followed**
and checked again against the real root. That last step is not the same as asking
whether the file is a link: a leaf inside a symlinked *directory* is not itself a
link, and checking only the leaf leaves `escape/etc/passwd` lexically inside a
repository that contains `escape -> /`. Every git argument is then recomputed from the resolved path,
never the string you sent.

`mode` is one of:

| `mode` | what it diffs |
| --- | --- |
| `worktree` (default) | everything uncommitted, staged and unstaged together, against `HEAD` — what the row's `+N −M` is counting |
| `staged` | the index against `HEAD` |
| `unstaged` | the working tree against the index |

Anything else is a `400`, rather than a silent fall back to the default. An
untracked file is in none of the three, so it is diffed against `/dev/null` and comes
back as one whole-file addition whatever `mode` says. A repository with no commit yet
falls back to the index, as `/changes`' line counts do.

`context` is lines of surrounding code, `0`–`25`, default 3 — the one thing a
per-file view offers that the drawer cannot. Out-of-range values are clamped.

**Failures are answers, not errors.** `{ok: false}` arrives with `200` and a `reason`
of `no-directory`, `not-a-repo`, `left-behind`, `no-such-file`, `outside-repo` or
`diff-failed`, plus `error` where git said something. `outside-repo` in particular is
an ordinary result a client draws, not a refusal: a `403` is reserved for a path
outside `TGXCODE_ROOTS`, and it carries `{error, path, roots}`. A missing
`path` or an unrecognised `mode` is a `400`, **checked before the session is looked
up**, so the difference between `400` and `404` cannot be used to enumerate session
ids. `404` is only "session not found".

`binary: true` arrives with `ok: true` and an empty `diff` — it is a fact about the
file rather than a failure, and it is known from `git diff --numstat` before a diff is
asked for at all.

`diff` is capped at **2 MB**, cut on a line boundary so a half-line never reaches a
parser; `truncated` is **how many bytes were left out**, not a boolean, matching
`git.truncated` on `/changes`. `bytes` is the length of what was sent. A diff too
large for the bridge to read at all is `{ok: false, reason: 'diff-failed'}` saying so,
rather than a truncated diff claiming to be whole.

**Not cached, deliberately.** `/changes` shares a 15s `git status` with
`/api/dashboard` because a board asks about forty directories on a timer; a diff is
asked for once, by a person who wants it as it is now. There is no `refresh=1` — ask
again.

**Readable remotely**, unlike its neighbours, and the omission from the refusal list
is deliberate: it is a read, its bytes already reach a phone inside the tool results
it renders, and it is scoped to the session's own repository so a leaked token cannot
walk it to `~/.ssh`.

### File checkpoints: `GET /api/sessions/:id/checkpoints`, `GET …/checkpoints/:cid/preview`, `POST …/checkpoints/:cid/restore`

Before every turn this bridge starts, and after it ends, the bridge snapshots the
session's working tree (the whole repository its `cwd` is in) to a commit under a
hidden ref, `refs/tgxcode/checkpoints/<sessionId>/<cid>`. A restore writes one back.
This works the same for `runtime: "claude"` and `"codex"`; there is no capability
flag for it. It does **not** cover turns started anywhere else (a terminal, VS Code),
turns from before this feature, or a message folded into a running turn.

**What a checkpoint never touches:** the user's index, HEAD, any branch, the stash,
or any file git ignores. The snapshot is `git add -A` into a temporary copy of the
index (`GIT_INDEX_FILE`), `write-tree`, `commit-tree` (no hooks run), `update-ref`.

**Limits.** A repository with more than 100,000 files, or more than 100 MB of
untracked files, or one untracked file over 25 MB, gets no checkpoint (`skipped`,
reason `too-many-files` or `too-large`), rather than one that leaves those files out:
restoring a checkpoint that lacked a file would delete it. The snapshot before a turn
may hold the turn back for **at most about 2.5 s**, and only until the tree is
written: the commit and ref follow after the turn has gone, so a `checkpoints-changed`
can arrive a moment after the turn starts. Past the cap, the turn goes anyway
and its checkpoint is `skipped` with reason `timeout`. Every other snapshot (after a
turn, before a restore, a preview) has 15 s. While the snapshot holds a turn back, its
message is reported as being sent (`state: "busy"`), not as a queued chip — see
*A message being sent is not in `queue[]`* under §*`runner-status`*.

**Off switch:** the `checkpoints.enabled` setting (§`GET /api/prefs`), on by default.
Off stops new checkpoints; those already taken stay until pruned.

#### `GET /api/sessions/:id/checkpoints`

`200 {enabled: boolean, checkpoints: Checkpoint[]}`, oldest first. `enabled` is the
setting for the session's directory. `404` for an unknown session. **Readable
remotely.**

`Checkpoint` is `{id: string, kind: "before"|"after"|"undo", turn: string|null,
at: number (epoch ms), top: string|null, skipped: null|{reason: "timeout"|"too-large"|"too-many-files"|"not-git"|"git-failed"|"overlapped", detail: string}}`:

- **`id`** is `"<seq>-<kind>"`, e.g. `"7-before"`. Treat it as opaque.
- **`turn`** is the `id` of the `user` event (§`GET /api/sessions/:id`) the
  checkpoint belongs to, or null. A `before` checkpoint is the tree just before that
  turn started; an `after` one is the tree when it ended; an `undo` one is the tree
  just before a restore, and has `turn: null`. **A turn's Restore is the newest
  `before` with that `turn` and `skipped: null`.** A `before` with `skipped` set means
  one was attempted and not taken, so say that rather than hiding the action
  silently. No `before` at all means none was attempted. On Codex sessions `turn` is
  resolved through the Codex turn the message started; it can be null for a moment
  after a turn starts.
- **`top`** is the repository root the checkpoint is of. A worktree session's is the
  worktree.
- `skipped.reason` `"overlapped"` is an `after` checkpoint thrown away because the
  next turn started while it was being taken.

The list changes on `checkpoints-changed` (§*The live channel*).

#### `GET /api/sessions/:id/checkpoints/:cid/preview`

What restoring `cid` would do to the working tree as it is now. **Readable
remotely**, like `GET …/diff`: it is a read of the session's own repository.

`200 {checkpoint: Checkpoint, base: string, files: PreviewFile[], patch: string, truncated: boolean}`

- **`base`** is the git tree id of the working tree as it was read for this
  preview. Hand it back to `restore` unchanged.
- **`PreviewFile`** is `{path: string, change: "modify"|"create"|"delete"|"type",
  additions: number|null, deletions: number|null, binary: boolean, outside: boolean}`.
  `path` is relative to `top`. `change` is what the **restore** would do: `create`
  brings back a file deleted since, `delete` removes a file created since, `type`
  undoes a file/link/mode change. `additions`/`deletions` count lines from now to
  the checkpoint, and are null when `binary`. **`outside`** is true when the file
  changed since this session last left the tree (its latest `after`, or the tree its
  last restore left). Such a change was made by something other than this session.
  Show it, so the person can untick it. Submodule entries are never listed or moved.
- **`patch`** is a unified diff from now to the checkpoint, the same files, cut at
  about 2 MB at a file boundary (`truncated: true`). The file list is always whole.
- An empty `files` means the tree already matches.

Errors are `{error: string, code?: string}`:

- `404` `{code: "not-found"}`: no such `cid` in this session.
- `410` `{code: "skipped"|"gone"}`: no checkpoint was taken then; the ref was pruned
  or deleted; or `top` is gone.
- `409` `{code: "no-safety"}`: the tree as it is now is over the limits above, so
  neither a preview nor a restore can be done.

#### `POST /api/sessions/:id/checkpoints/:cid/restore`

Body `{base: string, paths?: string[]}`. **Local only:** a remote caller gets
`403 {error, remote: true}` before anything else, the id unchecked.

1. **Refused** (nothing written) with `{error, code}`:
   - `409` `busy`: a turn is running or starting in this session.
   - `409` `in-progress`: a merge, rebase, cherry-pick or revert is in progress in
     `top`.
   - `404` and `410`: as for the preview.
   - `400` `bad-request`: `base` is not a tree id, or `paths` is not an array of
     strings, or names a path the restore would not change.
2. An **`undo` checkpoint** of the tree as it is now is taken. If it cannot be (the
   limits, a timeout), the restore is refused `409 no-safety`. A restore is never
   done without a way back.
3. If that tree is not `base`, the files changed since the preview: `409 stale`, and
   nothing is written. Preview again.
4. The checkpoint's content is written over the working tree. That covers every file
   the preview listed, or only `paths`. Files the checkpoint has are written with
   `git checkout-index -f` from a temporary index. Files it lacks are unlinked, never
   following a symlink, never outside `top`, never under `.git`, and directories left
   empty are removed. **Never** `reset`, `checkout <branch>`, `stash` or `clean`. The
   real index, HEAD and every branch are untouched, so `git status` afterwards shows
   the restored content as unstaged changes. Ignored files are untouched.

`200 {restored: number, files: PreviewFile[] (without outside), skipped: string[], undo: {id: string}}`

- **`skipped`** lists paths that could not be removed: a directory where the
  checkpoint has a file, or a path that leads out of the repository.
- **`undo.id`** is the checkpoint to restore to put everything back. That is the same
  route: preview `undo.id` for its `base`, then restore it. Doing so takes its own
  undo checkpoint, so redo works the same way.

`checkpoints-changed` follows, refused or not (a refused restore may have taken its
undo checkpoint). Any other failure is `500 {error}` naming the undo checkpoint that
holds the files as they were.

#### Checkpoints in the repository

They are ordinary git objects under ordinary refs in the repository's **common**
directory, so a worktree's checkpoints live in the main repository.

- **Pushing never sends them by default.** That covers `git push`,
  `push origin <branch>|HEAD`, `--all` (branches only), `--tags`, `--follow-tags` and
  `push.default=matching`. Clones and fetches with default refspecs do not bring
  them either. **`git push --mirror`, or an explicit `refs/*` refspec, would**, and
  the bridge installs no hook to stop that.
- **`git log --all`, gitk and IDE graph views do show them**, as side commits off the
  HEAD they were taken on, titled `TGXCode checkpoint: …`. To hide them, use
  `git log --exclude='refs/tgxcode/*' --all`.
- **gc** keeps a checkpoint's objects while its ref exists. A pruned one's objects
  are collected by the next `git gc` after `gc.pruneExpire` (two weeks by default).
  No reflog entries are written.
- **Pruning:**
  - After each new checkpoint, the newest 100 `before`/`after` and the newest 10
    `undo` per session are kept.
  - Every checkpoint of a session is dropped on `DELETE /api/sessions/:id`.
  - Every checkpoint taken in a worktree is dropped when `POST /api/worktrees/remove`
    (or Archive with worktree) removes it.
  - At start-up, the checkpoints of sessions the index no longer knows are dropped,
    once they are a day old.

### `GET /api/sessions/:id/reviews`

The code reviews this session ran: every run of a skill, slash command or subagent
whose name is one of the session's project's `reviews.types` (see the `reviews`
section of `GET /api/prefs`). Oldest first.

```
{ sessionId,
  types: [{ id, label, skill, colour }],      // what counted, for this session's project
  reviews: [{
    id, type: { id, label, colour }, skill, via, forked, status,
    startedAt, endedAt,
    anchor: { kind, id, offset },
    target: { pr, range, files: [string], effort, text },
    verdict, counts: { critical, warning, note },
    findingSource, title }] }
```

- **`id`** is the run's id: the Skill or Agent `tool_use` id, or the uuid of the user
  entry that typed the command. It is what `/reviews/:runId` takes.
- **`via`** — `"skill"` (Claude ran the Skill tool), `"command"` (you, or a client,
  sent `/name`), or `"agent"` (an Agent/Task call whose `subagent_type` is the
  type's `skill`, or whose prompt names it as `/name` or "the `name` skill").
  Matching is by exact name, case-insensitive: `code-review` is not
  `code-review:code-review`.
- **`forked`** — the skill ran in a fork of its own (`code-review` does). Its findings
  then come from the fork's transcript; nothing changes for a client.
- **`status`** — one of:
  - `"running"`: not finished, and the session is mid-turn here or its transcript was written in the last 90 seconds;
  - `"done"`;
  - `"rejected"`: the call was declined at the permission prompt;
  - `"error"`: the call failed, or the command was unknown;
  - `"incomplete"`: a forked skill or agent whose result never arrived, in a session that has gone quiet.

  A run with no end marker (an inline skill, a slash command) is `"done"` once its
  session goes quiet.
- **`startedAt` / `endedAt`** — ISO strings. `endedAt` is null while running. For an
  inline run it is the last assistant entry before your next prompt.
- **`anchor`** — where the run starts in the transcript. `kind: "tool"` means `id`
  is a tool event's id; `kind: "turn"` means it is a user event's id. **`offset`
  is a byte offset but not a window boundary**, so do not pass it to `/range`.
  To reach a row that is not loaded, load from the last `turns[]` mark whose
  `offset` is at or before it.
- **`target`** — what was reviewed, as far as the arguments and result say. Every
  field may be null or empty:
  - `pr`: a PR number, from `134 high`, `PR 117`, `#45`, `--target 162`, a
    `/pull/N` URL, or a result that opens "Reviewed PR #N".
  - `range`: `a..b` or `a...b`.
  - `files`: path-like arguments.
  - `effort`: `low` … `max`, or the effort ReportFindings reported.
  - `text`: the trimmed arguments, at most 200 characters.

  All null and empty means the current diff.
- **`verdict`** — `"BLOCK"`, `"CONCERNS"`, `"CLEAN"` or `null`.
  - From a `VERDICT:` line, read as `GET /api/pr-review` reads it, plus
    `VERDICT: clean` / `issues`, which are mapped to `CLEAN` / `CONCERNS`.
  - A review that reported through the ReportFindings tool and reported nothing
    is `"CLEAN"`.
  - `code-review` otherwise gives no verdict. Show the counts.
- **`findingSource`** — where the findings came from, most structured first:
  - `"tool"`: the fork's ReportFindings call, or its retry when the call was refused.
  - `"json"`: a ```` ```json ```` array in the result.
  - `"text"`: parsed from the review's markdown, the way `GET /api/pr-review` does it,
    with more heading words and a flat `file:line — summary` list understood.
  - `"none"`: nothing parsed. Show `raw` from `/reviews/:runId`, not "no findings".
- **`title`** — from an `## Adversarial Review: …`, `## Code Review: …` or `## Review: …`
  heading, else null.

**This is read lazily and incrementally.** Nothing is indexed until a client asks.
After that, a transcript that has not grown since the last request costs one
`stat`. There is **no live event for it**. Ask again when a turn ends
(`turn-complete`, or `runner-status` going idle), or, for a session this bridge is
not running, when `tail` brings new events (the desktop waits 1.5 s after the last
one). `404` means the session id is unknown.

### `GET /api/sessions/:id/reviews/:runId`

One review in full: everything in its row above, plus `summary`, `findings` and `raw`.
`404 {"error": "no such review"}` when the run is unknown, or when its skill is
not one of the types (a run stops being a review when its type is removed).

```
{ sessionId,
  review: { …the row above…,
    summary: string | null,
    findings: [{ severity, title, file, line, endLine, body, category, confidence }],
    raw } }
```

- **`findings[]`** — critical first, then warning, then note. Within a severity,
  the review's own order.
  - `severity` is `"critical"`, `"warning"` or `"note"`: `GET /api/pr-review`'s three.
  - **Severity from the ReportFindings tool**: `high` → critical, `medium` →
    warning, `low` → note. That tool rarely gives one, and then `confidence`
    decides: `CONFIRMED` → warning, `PLAUSIBLE` → note. Nothing is critical
    unless the reviewer said so.
  - `title` is the tool's `short_summary`, else the first sentence of its
    `summary`, else the text item's bold lead or first sentence. **It may hold
    markdown code spans**, so render it as inline markdown.
  - `file` (string or null), `line` and `endLine` (numbers or null): `file` is
    relative to the repository the review ran in.
  - `body` is markdown. For a ReportFindings finding it is the `summary`, then
    `**How it fails:**` and the `failure_scenario`.
  - `category` (string or null): ReportFindings' own, e.g. `"correctness"`.
  - `confidence`: `"CONFIRMED"`, `"PLAUSIBLE"` or null.
- **`raw`** — the review's whole text, at most 200 KB: a forked skill's result, the
  last review-looking assistant text of an inline run, or an agent's handback.
  Always present, even when `findings` is full.
- **`summary`** — a `### Summary` section's text, when the review has one.

### `GET /api/sessions/:id/scratchpad`

This lists the files in the session's scratchpad, where the agent keeps its probe
scripts, SQL, PR bodies and message drafts. Most of those files never show up in
`/changes`, because an agent usually writes them with `Bash` rather than an edit
tool.

```
{ checkedAt,
  dirs:  [{ key, path, where }],
  files: [{ dir, path, size, mtimeMs }],
  truncated }
```

- **`dirs`** lists every scratchpad this session has, and there can be several. A
  scratchpad lives at `<tmp>/claude-<uid>/<project-slug>/<sessionId>/scratchpad`.
  A session that entered a worktree is running under a new project slug, so it gets
  one scratchpad per worktree.
  - `key` is the slug. It is what the client sends back to name a directory.
  - `path` is the absolute directory.
  - `where` is the worktree name, or `null` for the main checkout.
  - The main checkout comes first, then the worktrees alphabetically.
- **`files[].dir`** is a `key` from `dirs`. `path` is relative to that directory,
  `/`-separated, and may contain subdirectories.
  - Newest first.
  - Capped at 400 files, which sets `truncated: true`.
  - Walked at most 4 levels deep.
  - Symlinks are not listed.
  - The sibling `tasks/` directory holds background-agent output and is not listed.
- **Empty `dirs` is normal.** `/tmp` does not survive a reboot, so any session
  older than the last restart has no scratchpad. Neither does a session that never
  wrote one.
- `404` means the session id is unknown.

### `GET /api/sessions/:id/scratchpad/file?dir=<key>&path=<rel>`

This returns one file's contents.

```
{ path, dir, checkedAt, ok,
  absPath, size, mtimeMs, binary, truncated, text }
```

- **The client never sends an absolute path.** `dir` must be one of this session's
  `key`s, and `path` must resolve inside that directory, both lexically and
  through `realpath`.
- **Missing parameters are a `400`.** That is `{error: "path is required"}` or
  `{error: "dir is required"}`, checked before the session lookup. An unknown
  session is a `404`.
- **Other failures are a `200` with `ok: false`,** the same as `/diff`:
  - `reason: "outside"` means `../`, an absolute path, or a symlink out of the
    directory.
  - `reason: "no-such-file"` means an unknown `dir` key, a missing file, or a
    directory.
  - `reason: "read-failed"` also carries `error`.
- **`binary: true`** means a NUL byte appeared in the first 8 KB. It comes with
  `text: ""`.
- **`text` is capped at 1 MB,** decoded as UTF-8. `truncated: true` means the file
  (whose full size is in `size`) was longer than that.
- **There is no open route here.** To open a scratchpad file on the host, post its
  `absPath` to `POST /api/fs/open`, which skips the roots check for exactly this
  kind of path and is local-only.

### `POST /api/sessions/:id/open-file`

`{path}` → `{ok, how, file, path}` — opens one of the session's files in whatever
program the **host desktop** opens that kind of file with. `POST /api/sessions/:id/reveal`
for the folder, this for the file.

There are two hosts and the difference is visible in the answer; see
*The host the bridge opens files on* below. Under WSL this hands the file to
`explorer.exe`, and on a Linux host to `xdg-open`.

`how` is `"open"` or `"reveal"`, and it says what *happened* rather than what was
asked for. A file the host would **run** rather than open — the `isLaunchable` list
`POST /api/fs/open` uses, `.ps1`, `.exe`, `.lnk`, `.desktop` and the rest — is
revealed in its folder instead, with `why: "executable"`. That is not a refusal and
not an error: it
is `200`, and the folder is the same information with none of the execution. A
checkout is exactly where a `.ps1` an agent wrote ten minutes ago would be, which is
why this route defers to that list even though its path is one the bridge computed.

`path` takes the same forms as the diff route's and is re-derived exactly the same
way. A path that leaves the tree is `403 {"error": "that file is outside this
session's working directory"}` — and it is the **same 403 whether the file is absent
or out of bounds**, because the difference between those two answers is an existence
oracle for everything on the machine. An empty `path` is `400`, again before the
session lookup.

`file` in the answer is always the Linux path. **`path` is the path as it was handed
to the host's file manager**, which is host-dependent and is the one field on this
route a client must not assume the shape of:

| Host | `path` |
|---|---|
| WSL | the Windows form, `\\wsl.localhost\…`, from `wslpath -w` |
| Linux | the same Linux path as `file` |

`502` with `ok: false` means the launch itself failed, and what counts as a failure
differs because the two openers differ in how much they will tell you:

- **Under WSL**, only a missing `explorer.exe` or a `wslpath` that could not
  translate. A file type with **no** registered handler still reports `ok: true`:
  Windows shows its own "how do you want to open this" dialog, and that is a success.
- **On Linux**, `xdg-open`'s exit codes are specified and are believed, so a file
  type nothing is registered for *is* a `502`. Nothing appeared on screen, and saying
  otherwise would be a lie a client cannot check.

One limitation worth knowing rather than working around, and it is WSL-only: Windows
joins an argument vector into a single command line and Explorer parses its own,
comma-separated. A filename containing a comma therefore opens the wrong thing or
nothing. It cannot escape the tree — the path is validated before `wslpath` sees it,
and `execFile` uses no shell — so this is a visible failure on an unusual filename,
not a hole. `xdg-open` takes an argument vector and does not have this problem.

**Local only.** A remote caller gets
`403 {"error": "opening a file only makes sense on the machine itself"}`. The window
it opens is on this machine's desktop, which a phone cannot look at.

### `GET /api/models`

`{models: [{id: string, label: string, note: string}], efforts: [string]}` — the
models and effort levels the app offers, from `bridge/models.js`. The desktop's model
and effort pickers (composer, Start dialog, orchestrator settings, Settings ›
Orchestrators) are built from this same list, which the page receives in a
`tgx-models` `<meta>` tag (URI-encoded JSON, as `tgx-prefs`), and so are the model
list in an orchestrator's brief and `spawn_worker`'s description and validation. `id`
is the value to send (an alias the CLI resolves — `"opus"`, not `"claude-opus-…"`);
`note` is one line on when that model fits. Order is the order to show them in.
Open to a paired remote caller. A client should still offer `inherit` (send `null`)
first — it is not in the list because it is not a model.

**`?runtime=codex`** asks Codex instead: the bridge starts a short-lived
`codex app-server`, calls `model/list` (every page), and caches the answer for ten
minutes (a failure for one; `&refresh=1` skips the cache). **Never hard-code a Codex
model** — which exist, and which is the default, depend on the Codex account and move
between Codex versions, and a turn naming a model the account cannot use fails at the
end of the turn rather than when it is sent. The response:

```
{ runtime: "codex",
  models: [{ id: string, label: string, note: string, default: bool,
             efforts: [string], defaultEffort: string | null, images: bool }],
  efforts: [string],
  error?: string }
```

`models` holds only what Codex does not mark hidden, in Codex's order; `default` is
true on the account's default model, which is what `inherit` gets. `efforts` per
model is what that model accepts (`"low"`, …, `"max"`, and newer words such as
`"ultra"`); the top-level `efforts` is every level any model offers, for a picker
drawn before a model is chosen. Send any of these strings as `effort` on a Codex
session; the bridge passes a Codex effort through rather than checking it against
Claude's five. `error` is present, with `models` and `efforts` empty, when Codex
could not be asked — not installed, not on PATH, or refusing; say it rather than
showing an empty picker. `?runtime=claude` (or none) is the response above. A
runtime `GET /api/runtimes` does not list, or one with no model list, is
`400 {error: "unknown runtime: …"}`.

### `GET /api/prefs?cwd=<path>&files=1`

`{ version, appearance: {…}, transcript: {…}, live: {…}, projects: {…}, quota: {…}, spinner: {…},
keyboard: {…}, toolbar: {…}, wispr: {…}, …, digest: {…}, sources: [string], problems: [{file, message}] }` — how the person using the app
wants it to behave. `sources` is file paths, weakest first; each `problems` entry
is an **object**, `{file, message}`, naming the file that carried a value the key
does not allow and what was wrong with it.

`?files=1` adds `files`, which is the *other* question — not "what is in force"
but "what does each file in the chain say on its own". One entry per file, weakest
first:

| Field | Type | |
|---|---|---|
| `file` | string | absolute path |
| `scope` | string | `"user"`, `"project"` or `"project-local"` |
| `target` | bool | whether `PUT` with that `scope` and this `cwd` writes *this* file |
| `exists` | bool | |
| `parsed` | bool | false means the file was dropped whole, so what it says is unknown and a `PUT` to it is refused |
| `writable` | bool | the file, or the nearest directory that would have to be created |
| `values` | object | only the keys this bridge knows and that passed validation, nested `{section: {key: value}}` |
| `problems` | [string] | messages for this file alone, without the `{file, message}` wrapper |

Two of the four chain entries have `scope: "project-local"` — the main
checkout's local file and the workspace's own — which is why `target` exists and
why a client must never derive the save target from a row. Only the settings
page asks for this; a client that just wants the settings in force does not need
it, and "in force" cannot distinguish a value you set from one you inherited.

`~/.tgxcode/settings.json` is the user's own, written out with the defaults on
first run so it can be found and edited. A project overrides any key from
`<workspace>/.tgxcode/settings.json`, with the same precedence as project
commands: the workspace's checked-in file (falling back to the main checkout's),
then `settings.local.json` from the main checkout, then one in the workspace.
`sources` lists the files that were actually read, weakest first.

A bridge started with `TGXCODE_PREFS_DIR` set uses that directory in place
of `~/.tgxcode`, for reads and saves alike, so the user file's path in `sources`
and `target` is under it. This exists so a development bridge can test a save
without touching the real file; no field changes because of it.

A value that is not what the key allows is dropped and reported in `problems`
rather than taken at face value; the default stands. Without `?cwd=` you get the
user-level answer, which is also what every page is served in a `tgx-prefs`
`<meta>` tag (minus `sources` and `problems`).

**Twenty-three sections may only be set in the user's own file**: `appearance`, `quota`, `keyboard`,
`projects`, `toolbar`, `wispr`, `preview`, `devbrowser`, `standing`, `startup`, `agentBrowser`,
`orchestrator`, `digest`, `power`, `sudo`, `secrets`, `push`, `autoSettle`, `notifications`,
`codeMode`, `accounts`, `handoff` and `tempChats`. A project file that carries one is ignored and says so in
`problems`. What directory this app starts `claude` in, and which keys your
hands use, are not a repository's business — and a repository that could rebind
your keys could make the window unusable with hand-editing the file as the only
way back. `projects` is there for a third reason: the map is keyed by absolute
path and so names *other* projects, and a repository setting one would be a
repository colouring its neighbours. `toolbar` is the `keyboard` argument
applied to the top bar: a checked-in file should not be able to rearrange your
window. `quota` was documented this way before it
was enforced this way; it is enforced now, so `?cwd=` no longer echoes a
project's value back as though it counted. `wispr` is there because the bridge
presses its chords on the desktop, and a repository choosing which keys get
pressed on your machine is not a preference. `preview` and `devbrowser` decide
which browser on this machine you look at pages in and whether a click launches
one, which is the same class of thing. `startup` is the `toolbar` argument again:
what your window opens to is not a repository's to arrange. `agentBrowser` is the same: whether a window
opens on your desktop is yours. `orchestrator` caps how much of the account an
orchestrator may spend, which is not a checked-in file's to raise. `digest` is when
you count as having walked away, which is about you. `power` is whether this machine
may sleep, which is the machine's. `sudo` is root on this machine. `handoff` decides
whether one agent may change another's permission mode, which is a grant of privilege.
`appearance` is what your window looks like: a repository that could choose it would
repaint the window whenever one of its sessions opened.

`appearance` has two keys. `theme {string}`, one of `"graphite"`, `"paper"`,
`"midnight"`, `"ember"` or `"contrast"` (labelled *High contrast*), default
`"graphite"` — the colour theme of the desktop window. Any other string is refused
with `400` (`code: "value"`). **It is presentation in the desktop client alone**:
no payload changes with it. Every id is accepted even by a build whose stylesheet
lacks that theme, which then draws Graphite, so a settings file written by a newer
build keeps its value on an older one. The bridge also writes it onto each page it
serves as `data-theme="<id>"` on `<html>` (nothing for `graphite`), so the first
paint is in the right colours; a client that only reads the `tgx-prefs` `<meta>`
gets the same value there. A client with themes of its own may follow it or not —
the Android app does not need to.

`layout {string}`, `"classic"` or `"activity"`, default `"classic"` — how the
desktop window is arranged: the views along a top bar, or in a column down the
left. Refused with `400`
(`code: "value"`) for any other string, and like `theme` it is presentation in
the desktop client alone; no payload or route changes with it. The bridge writes
it onto each page it serves as `data-layout="activity"` on the `<div class="app">`
(nothing for `classic`), so the first paint has the right grid. The Android app
can ignore it.

`transcript` today: `groupToolCalls` (fold a run of tool calls into one row once
a message closes it), `groupMinCalls` (how long a run has to be — at least 2),
`groupIncludesThinking` (whether a thinking block is part of the run or the end
of it), `thinkingExpanded` (bool, default `true` — draw thinking blocks open;
applied by the client, the bridge sends the same events either way), `clock` (string, `"24h"` or `"12h"`, default `"24h"` — how a wall clock
reads: `15:04:05` or `3:04:05 PM`). **`clock` is applied by the client, not the
bridge** — every timestamp in every payload is the same ISO string or epoch
milliseconds whatever it says. The desktop applies it to every clock it draws,
not only the transcript's.

`live` is about the desktop live board: `compact` (bool — a card stops at the
tool-count line, with no history preview, no message box, no Open/Stop and no
approval row), `hideElsewhere` (bool — leave out cards whose session is running
under something that is not this bridge, i.e. `reason: "elsewhere"`; the board
says how many it left out rather than dropping them silently). Both default
`false`. `order` (string, `"needs-you"` or `"arrival"`, default `"needs-you"`)
is how the board orders its Live group: `needs-you` is the order
`/api/overview` sends; `arrival` holds each card where it joined, new ones at the
bottom, moving up only as the cards above leave the group. **It is applied by the
client, not the bridge** — `sessions` in the overview payload is in the
needs-you order whatever this says, so a client that honours `arrival` keeps its
own record of when each session id first appeared.

`stalledAfterMinutes` (integer 0–120, default `5`) is not about the board: it is how
long a busy turn may say nothing before `runner-status` calls it `stalled` and
`runner-stalled` fires. `0` turns that off. **Unlike the rest of `live`, it is read
for the session's own directory**, so a project's file may lengthen it for a project
whose turns are legitimately quiet.

Six more `live` keys say whether the board stays on screen while a whole-screen
panel is open, one per panel: `overTasks`, `overDashboard`, `overHistory`,
`overDrafts`, `overSchedules`, `overSettings`. Each is a string, one of
`"hidden" | "always" | "side" | "stacked"`, default `"hidden"`:

| Value | Over that panel, the board is… |
|---|---|
| `hidden` | covered (the behaviour before these keys existed) |
| `always` | docked beside or under the panel, whichever way the board's dock toggle is set |
| `side` | docked beside the panel, whatever the dock toggle says |
| `stacked` | docked under the panel, whatever the dock toggle says |

`side` and `stacked` were once conditions — kept only while the dock toggle
matched, covered otherwise. The values kept their names when they became layouts,
so a stored file needs nothing; a client that drew the old rule hides the board
where the web client now shows it.

The dock toggle itself is per-browser (`localStorage`), not a pref. Any other
string, including `"bottom"`, is refused with `400` (`code: "value"`). The
Settings page's "All views" buttons are not a key — they send all six in one
`PUT /api/prefs` patch.

Note that the page reads these from its `<meta>` copy, which is the **user-level**
answer — the board draws sessions from every project at once, so a project's
`<workspace>/.tgxcode/settings.json` can set `live` and will see it echoed back
on `?cwd=`, but it does not change what the board draws. A client that builds its
own cards has no reason to read `live` at all — the Android app does not.

`projects` is twelve keys: `colors`, a map described below; seven about the
order of the rail's project cards, described after it; and two plain ones
about how the desktop wears a colour — `backdropTint {boolean}`, default `true`,
and `backdropStrength {integer 0–40}`, default `13`, a percentage of the
project's colour mixed into the dim behind the Start-a-session dialog. `false`
gives that dialog the plain dim every other dialog has. Both are presentation in
the desktop window alone, so a client with no such backdrop has no reason to
read them; a value out of range, a string, or a fraction is dropped with one
`problems` line and the default holds. They are user-only like the rest of the
section.

The twelfth, `compactActions {boolean}`, default `false`, is how the desktop
rail draws a session row's Rename, Pin, Archive and Delete: `false` is a row of
buttons over the row on hover, `true` is one ⋮ at the row's top-right that opens
a menu of them. Presentation only, like the backdrop pair; a non-boolean is
dropped with one `problems` line.

`colors` is an **object**:
`{"<absolute project directory>": "<#rgb or #rrggbb>"}`. It is a colour a person
gave a project so that a session scoped to the wrong checkout is visible rather
than only readable — the desktop wears it on the rail's project cards, the
drafts and task boards' project columns, the dashboard's project cards, and the
dialog that scopes a new session or a schedule. A project with no entry has no
colour, which is most of them, and `{}` is how it ships.

**A directory is matched as a prefix at a path boundary, longest first.** The map
is keyed by *project root*, so `/home/you/proj` also answers for
`/home/you/proj/.claude/worktrees/spike` and for any other subdirectory of it —
which is what lets a worktree wear its checkout's colour without being listed
separately. The boundary is part of the rule: `/home/you/proj` does **not**
answer for `/home/you/project`. Longest wins, so a worktree given a colour of its
own keeps it. This resolution is the client's to do; the bridge stores the map
and validates it, and takes no view on which directory you are asking about.

**The value is a literal colour, and the validation is strict for a reason.** A
client sets it as a CSS custom property, so `red`, `var(--x)` and `#fff;}` are
all refused — the same rule and the same argument as a snippet group's `accent`
(see `POST /api/snippet-groups`). Keys must be absolute and are stored resolved,
so `/home/you/proj/` and `/home/you/proj/sub/..` cannot become two entries for
one project. At most 200 entries are kept. A bad key or a bad value is dropped
with one `problems` line rather than costing the map, exactly as
`keyboard.bindings` and `spinner.weights` are.

**The rail's project order** is seven keys. They are how the desktop orders its
project cards; the bridge orders nothing by them, and `GET /api/sessions` is
still newest-first whatever they say. A client with a project list of its own
may honour them or not.

| key | type | default | meaning |
|---|---|---|---|
| `sort` | `"recent"` \| `"dynamic"` \| `"alpha"` \| `"custom"` | `"recent"` | `recent`: newest first as of when the window opened, then held still. `dynamic`: the same start, and a card moves to the top when one of the `bumpOn*` events happens in it. `alpha`: by project name. `custom`: by `order` |
| `bumpOnCreate` | boolean | `true` | `dynamic`: a session starts in the project |
| `bumpOnUser` | boolean | `true` | `dynamic`: a user message in any of its sessions (`lastUserTs` advancing) |
| `bumpOnAny` | boolean | `false` | `dynamic`: any line written in any of its sessions (`lastTs` advancing) — moves cards constantly while agents run |
| `bumpOnTurn` | boolean | `false` | `dynamic`: a `turn-complete` in any of its sessions |
| `bumpOnPr` | boolean | `false` | `dynamic`: a session's entry in `prs-changed` differs from the last one |
| `order` | array of strings — absolute project directories, top first | `[]` | `custom`: the hand-arranged order. Keyed by path like `colors`, and by the *project root* (`projectCwd`), not a worktree. Stored resolved; a relative path or a duplicate is dropped with one `problems` line and the rest kept (a `PUT` carrying one is refused with `400 value`). At most 500 |
| `newAt` | `"top"` \| `"bottom"` | `"top"` | `custom`: where a project `order` does not name yet is drawn. The desktop writes it into `order` the next time anything is dragged |

One more `projects` key has nothing to do with the rail: **`autoApproveUnder`**, an
array of at most 10 absolute folders (`~` expanded, stored resolved, `/` refused),
default `[]`. A `create_project` ask for a path strictly inside one of them, with no
GitHub repository and not inside another repository, is made **without a card**
(§*New projects*). User-only like the rest of `projects`: a project's own settings
file cannot set it.

And **`fromPhone`**, a boolean, default `true`: whether a phone may make a new
project folder with `POST /api/projects/new` (§*New projects*). `false` refuses a
remote caller with `403`; the desk is unaffected.

`order` is one key like the maps are, so a `PUT` naming it replaces the whole
list. The desktop sends the whole list after every drag, including projects
that were not on screen at the time, which keep their places.

Like those two, `colors` is a **map**, so a `PUT` naming it replaces the whole
thing rather than merging into it: there is no spelling for "clear this one
entry", because leaving the key out *is* that. Send all of it. Clearing the last
colour is `{"projects": {"colors": null}}`, which removes the key from the file —
and the section with it, when neither backdrop key is set there either.

User file only — see the three-section paragraph below.

`spinner`: `randomize` (whether a turn in progress wears a themed verb in front
of what it is doing, or says only what it is doing as before), `groups` (which
groups from `~/.tgxcode/verbs/` are in play, named by their `Category` — at most
200), `weights` (**object**, `{[group]: number}` — how often each group gets to
speak), `rerollMs` (how long a verb stands before the next is drawn; `0` pins one
for the whole turn, else 1000–600000). The verbs themselves are not here — they
are a directory, and `GET /api/spinner/groups` lists it.

**`weights` is a share of the draws, not a multiplier on a group's size.** A
verb is picked in two steps — a group by its weight, then a verb uniformly
inside that group — so weight `4` against weight `1` is drawn four times as
often whatever the two groups' counts are. A group the map does not name weighs
`1`, making `{}` an even split; `0` means never drawn, and its verbs leave the
pool. A number must be finite and 0–1000, keys are group names of 1–80
characters matched the same forgiving way `groups` entries are
(`"Tech / Programming"` = `"Tech_Programming"` = `"tech-programming"`), and at
most 200 entries are kept — a bad entry is dropped with one `problems` line
rather than costing the map. Weights naming a group that is not enabled are kept
and ignored, so unchecking a group does not forget its number; a weight naming a
group in no directory at all is one `problems` line from
`GET /api/spinner/groups`.

Like `keyboard.bindings`, `weights` is a **map**, so a `PUT` naming it replaces
the whole thing rather than merging into it — there is no spelling for "drop
this one entry back to its default", since removing the key *is* that. Send all
of it.

`quota` is about the background refresh that keeps the percentages current with
no terminal open: `beacon` (bool), `beaconDir` (**string or null** — where the
short-lived `claude` runs; nothing happens until it names somewhere you have
already trusted), `beaconEveryMinutes` (int, 1–1440). See `GET /api/quota` for
what the refresh itself reports. And one about hitting the limit: `resumeAfterLimit`
(bool, default `true`) — when a session's turn ends on the usage limit, set a `limit`
wake-up that resumes it a minute after the window resets (§*Wake-ups* under
`GET /api/later`). User file only.

`notifications` is what is worth interrupting you for, by category
(`bridge/notify-rules.js`). The defaults are the fixed rules that applied before these
settings existed. **User file only.** The desktop and sound switches in the same
Settings panel are *not* here: they are per browser (localStorage), because whether a
notification can show at all is each browser's business. These decide what is worth
saying anywhere. The bridge reads them for the log's `loud`, for push and for the
`notify` level on events (§*Notification levels*).

| Key | Type | Default | |
|---|---|---|---|
| `turnFinished` | `"never"` \| `"background"` \| `"always"` | `"background"` | a turn finishing. `background`: past 30 seconds, and never for the session in front of you. `always`: every turn, watched or not |
| `failures` | bool | `true` | a failed turn, a send that never ran, a turn gone silent (`stalled`), a session stopped by its budget (`budget`, §*Budgets*) |
| `permissions` | bool | `true` | a tool permission, a plan, sudo, a secret. Off also means an unattended ask is not held for a push (§*Push*), since none will be sent |
| `questions` | bool | `true` | a question (`AskUserQuestion`) |
| `workerTurns` | `"notify"` \| `"orchestrator"` | `"notify"` | a live orchestrator worker's finished or failed turn. `orchestrator`: says nothing itself, because the `turn` item its orchestrator's inbox already gets is the notification. Its asks are unaffected |
| `mutedProjects` | **array of strings**, at most 100 | `[]` | project **names**, as a session's `projectName` and the rail's cards spell them (not paths). Everything from a muted project's sessions is `never`, asks included. A `PUT` with an empty or non-string entry is refused (`code: "value"`); a file with one drops that entry |

`keyboard` is about keys, and is four keys of its own:

| Key | Type | |
|---|---|---|
| `contextualTerminalCopy` | bool, default `false` | in the integrated terminal, `Ctrl+C` copies the selection and clears it when there is one and interrupts when there is not, and plain `Ctrl+V` pastes instead of `Ctrl+Shift+V`. Only while the terminal has the focus. |
| `composerSend` | `"enter"` (default) or `"ctrl-enter"` | what Enter does in a composer. `"enter"`: Enter sends, Shift+Enter is a newline. `"ctrl-enter"`: the reverse. `Ctrl+Enter` sends under both. |
| `cycleOrder` | `"default"` (default) or `"alphabetical"` | the order `composer.permissionMode` / `composer.model` (and their `…Prev` twins) step the composer's pickers in. `"default"`: the order the dropdown lists them. `"alphabetical"`: sorted by the option's label, case-insensitive, with an empty value (the model's "inherit") kept first. The dropdowns themselves are not reordered. |
| `bindings` | **object**, `{[commandId]: string \| null}` | which chord reaches which command. A missing id means the default; `null` means deliberately unbound. Keys must be ids `GET /api/keymap` lists, and values must be canonical combos it would accept — anything else is one entry dropped with one `problems` line, not the whole map. At most 100 entries. |

User file only, and `bindings` is a **map**, so a `PUT` naming it replaces the
whole thing rather than merging into it — inside the map `null` already means
"unbound on purpose", so there is no spare spelling for "drop this one entry
back to its default". Send all of it.

`toolbar` is how the desktop page lays out its top bar and the button row in a
conversation's header. It has two keys. The first, `items`, is the top bar, an
**array of objects** `[{id, place, label}]` in the order the bar draws them:

| Field | Type | |
|---|---|---|
| `id` | string | one of `tasks`, `live`, `dashboard`, `analytics`, `history`, `drafts`, `schedules`, `hooks`, `settings`, `phoneInstalls`, `quota`, `devbrowser` |
| `place` | `"bar"`, `"more"` or `"hidden"` | on the bar, in its More menu, or not drawn. Missing means `"bar"` |
| `label` | bool | whether the name shows beside the icon. Missing means `true`. Only the views have an icon, so it means nothing on `phoneInstalls`, `quota` or `devbrowser` |

The default is `[]`, which means the built-in layout. An id the list leaves out
is drawn in its default place, so a button added later shows up without anyone
having to list it. Entries are cleaned one at a time, as `keyboard.bindings`
is: an unknown or repeated id, a `place` outside the three, or a `label` that is
not a bool costs that entry and adds one `problems` line. Two buttons are
**pinned**. `settings` may be `"bar"` or `"more"` but never `"hidden"`, because
it is where hidden buttons are brought back from. `quota` is always `"bar"`,
because its popover holds Restart bridge. A file that asks otherwise is
**moved** back to `"bar"` with a `problems` line. A `PUT` that asks otherwise is
refused with `400`, the way any value the file would have had to correct is.

Hiding a view removes its button and nothing else: its shortcut in
`keyboard.bindings` still opens it. User file only, and `items` is one key, so
a `PUT` sends the whole list. The Android app draws no such bar and can ignore
this section.

The second key, `conversation`, is the row of buttons at the top right of an open
conversation. It is an **array of objects** `[{id, place}]`, two fields and no
`label`:

| Field | Type | |
|---|---|---|
| `id` | string | one of `orchestrator`, `pin`, `restart`, `checklist`, `changes`, `reviews`, `images`, `folder`, `terminal`, `archive`, `delete` |
| `place` | `"bar"` or `"hidden"` | shown or not. Missing means `"bar"`. There is no `"more"`: this row has no overflow menu |

The default is `[]`, which shows every button, as before the key existed. An id
the list leaves out is shown in its default position. The order counts only within
the three groups the row is drawn in (`orchestrator` `pin` `restart` · `checklist`
… `terminal` · `archive` `delete`), and a button never moves into another group.
Entries are cleaned one at a time, as `items` is. In a file, a `label` on an entry
is dropped without a `problems` line. A `PUT` with a `label` is accepted and stored
without it, and a `"more"` place is refused with `400`. None of the buttons is pinned.
`"hidden"` is applied on top of the page's own rules, so `restart` still shows only
while the session has a process, and `orchestrator` still never shows on a worker.
Every hidden button stays in the command palette. User file only, and a `PUT` sends the whole list.

`wispr` is the Wispr Flow transforms the composers' Wispr button lists, and is one
key:

| Key | Type | |
|---|---|---|
| `transforms` | **array of objects**, `[{id: string, title: string, combo: string}]`, default `[]` | in the order the popover lists them. `id` is 1–40 of `a-z`, `0-9` and `-`, unique in the list, and is what `POST /api/wispr/press` names; a client makes it up when a transform is added and keeps it. `title` is 1–60 characters, trimmed. `combo` is the chord the transform has in Wispr Flow: modifiers `Win`, `Ctrl`, `Alt`, `Shift` (read case-insensitively, with `Super`/`Meta`/`Cmd` as aliases for `Win`) and one key name from `GET /api/keymap`'s `keys`, stored canonically in that modifier order — `win+alt+2` comes back `Win+Alt+2`. It needs a modifier unless the key is `F1`–`F12`. **`Win` is its own modifier here**, unlike in `keyboard.bindings`, where Ctrl and Cmd are one. At most 20 entries. |

User file only. In a file a bad entry is dropped alone with one `problems` line; in a
`PUT` it refuses the whole call, as every value does. The array is one key, so a
`PUT` naming it replaces the list whole — send all of it, and `null` to empty it.

`preview` is the desktop page's in-window browser preview, and is eight keys:

| Key | Type | |
|---|---|---|
| `keepAliveMinutes` | **integer 0–240**, default `10` | how long a preview page stays loaded after you leave it. Coming back inside that finds it as you left it; after it the page is discarded and the next open loads it fresh. `0` discards it as soon as you leave. |
| `overLive` | **bool**, default `true` | a port clicked on a Live card opens its preview over the Live board. `false` opens that card's session and previews over it, leaving a docked board beside it. |
| `links` | **bool**, default `false` | a link clicked in rendered markdown (a message, a plan, a review) opens in the preview rather than the system browser, subject to `listMode` and `list`. |
| `listMode` | **`"block"` or `"allow"`**, default `"block"` | what `list` is: `"block"` previews every link except those matching it, `"allow"` only those matching it. An empty allowlist previews nothing. |
| `list` | **array of strings**, default `[]`, at most 200, each 1–200 characters with no line break | domain and URL patterns. `example.com` matches that host and its subdomains, `*.example.com` subdomains only, and an entry containing `/` is a URL prefix with an optional scheme. `#` entries are comments. Entries are trimmed and repeats dropped silently; in a file a bad entry is dropped alone with one `problems` line, in a `PUT` it refuses the whole call. The array is one key: a `PUT` replaces it whole, and `null` empties it. Matching is the client's (`web/link-policy.js`); the bridge only checks shape. |
| `agentControl` | **bool**, default `false` | whether agents may drive the preview with Playwright (§*An agent driving the preview*). **Applied by the bridge when it spawns `claude`**, like `agentBrowser`: on, each session started from then on gets the `preview` MCP server and the `open_in_preview` tool, both auto-approved. A session already running keeps what it was started with. The desktop window also reads it, to start or stop the shell's endpoint. |
| `agentOrigins` | **array of strings**, default `[]`, at most 100, each an http(s) **origin exactly** (`"https://example.com"` — no path, no trailing slash) | the sites the user answered *Always allow* for when an agent asked to open one in the preview. Loopback never needs to be here. In a file a bad entry is dropped alone with one `problems` line (a trailing `/` is forgiven there); in a `PUT` it refuses the whole call. One key: a `PUT` replaces it whole, and `null` empties it. Written by the desktop window when the user answers *Always allow*; removing an entry is how an Always is taken back. |
| `remoteProxy` | **bool**, default `true` | whether a paired phone may open this machine's dev servers at `https://<port>.<domain>` (§*Dev servers on the phone*). `false` answers `403` on every such host, to pages, sockets and `/__tgx/enter` alike, and `403 {error, off: true}` to `POST /api/preview/proxy/ticket`. Read on every request, so it takes effect at once. **Turning it off does not revoke a cookie a WebView already holds**: back on, that cookie works again until it expires. Rotating the bridge token is what revokes them. User-only, with the rest of `preview`. |

`devbrowser` is whether DevBrowser is part of the app, and where a "show me this
port" click goes. Three keys:

| Key | Type | |
|---|---|---|
| `show` | **bool**, default `true` | `false` removes every mention of DevBrowser from the desktop page — the status pill, the preview's "Open in DevBrowser", the DevBrowser tab field in the command editor — and every port opens in the in-window preview. It does **not** stop the bridge naming a task's port in DevBrowser when it comes up (`devbrowser` on a project command); that is a no-op with DevBrowser closed. |
| `openIn` | **`"devbrowser"` or `"inline"`**, default `"devbrowser"` | where a click on a port or a running task shows its page. Only consulted when `show` is `true`. |
| `whenClosed` | **`"launch"`, `"inline"` or `"nothing"`**, default `"launch"` | with `openIn: "devbrowser"`, what happens when DevBrowser is not running: start it (what a click always did), preview in the window instead, or nothing but a note that it is closed. The client passes `ifClosed: "none"` to `POST /api/devbrowser/open` for the last two. |

Both sections are **user file only**, and both are read only by the desktop page —
a client with no browser of its own has nothing to consult them for. The defaults
are the behaviour from before either existed: a click goes to DevBrowser, and
launches it if need be.

`standing` decides how the one-line `standing` on a session summary is written. One
key, **user file only** — whether this machine spends a model call after every turn is
not a checked-in repository's decision:

| Key | Type | |
|---|---|---|
| `mode` | **`"model"`, `"extract"` or `"off"`**, default `"model"` | `"model"` asks haiku for the line once per reply, through `claude -p --no-session-persistence` (so it leaves no transcript), never twice for the same reply. `"extract"` takes the last line of the reply and costs no quota. `"off"` does no work, and every summary carries `standing: null` until it is turned back on. Rows already written are kept, so turning it back on shows them again. |

`startup` is what a new desktop window opens to. **User file only**, and **applied
by the client, not the bridge** — nothing the bridge sends changes because of it:

| Key | Type | |
|---|---|---|
| `view` | **`"conversation"`, `"taskboard"`, `"dashboard"`, `"drafts"` or `"schedules"`**, default `"conversation"` | The panel to open. `"conversation"` opens none, which is what a launch always did. History is not offered: it has no address form to restore. |
| `live` | **bool**, default `false` | Switch the live board on too. Under a panel it is visible only where that panel's `live.over*` keeps it up; otherwise it is on underneath. With `view: "conversation"` it is the board on its own. |

The web client applies it only on a *launch*: a navigation whose timing type is not
`reload`, at an address with no query string and no `#/session/<id>` hash. A refresh,
an address that names a view or session, and a notification deep link all win over
it. Once applied, the address is rewritten to `?view=…&live=1` as though the window
had been left that way, so a later refresh keeps it.

`agentBrowser` is whether the browser an agent tests with gets a window. **User
file only**, and **applied by the bridge when it spawns `claude`**, not by a client:

| Key | Type | |
|---|---|---|
| `mode` | **`"visible"` or `"headless"`**, default `"visible"` | `"headless"` sets `PLAYWRIGHT_MCP_HEADLESS=true` in the environment of each session the bridge starts, so the Playwright MCP server launches its browser without a window. `"visible"` sets nothing and leaves the bridge's own environment in charge. Read at spawn: a session already running keeps the browser it has until its `claude` is restarted. Sessions started outside this bridge (a terminal, VS Code) are unaffected. |

`codeMode` is whether **Start a session** offers Code Mode already ticked, and what an
orchestrator's workers do about it. **User file only.** `newSessions` is read by the
client alone: the bridge never starts a session in Code Mode because of it, only because
a create call said `codeMode: true`. `workers` is applied by the bridge, at each
`spawn`.

| Key | Type | |
|---|---|---|
| `newSessions` | **boolean**, default `false` | The first state of the dialog's *Code Mode (experimental)* box. A session's mode is fixed when it starts; changing this changes no session. |
| `workers` | **`"default-off"` \| `"default-on"` \| `"agent"` \| `"always-on"` \| `"always-off"`**, default `"default-off"` | Whether the Claude workers an orchestrator starts are in Code Mode (§*Code Mode*), against the `codeMode` its `spawn` passed. `default-off`: only when it passed `true`. `default-on`: unless it passed `false`. `agent`: it must pass `true` or `false` on every Claude worker; one that does not is refused (`400`, below). `always-on` / `always-off`: what it passed is ignored. Any other string is refused on save (`400`) and read as `"default-off"` from a hand-edited file. Read at each spawn, so it reaches workers started after the change and none already running; a queued spawn keeps what it was queued with. A Codex worker is never in Code Mode, whatever this says. |

`accounts` is which account an orchestrator's workers may run on. **User file only**:
neither a project's file, nor an orchestrator's settings, nor any of its tools reaches it.

| Key | Type | |
|---|---|---|
| `workers` | **`"choose"` \| `"own"`**, default `"choose"` | `choose`: the one `spawn` names, else the orchestrator's own. `own`: always the orchestrator's own. An account the user picked on a task holds under both. Applied by the bridge at each `spawn` (§*Orchestrators*, *Accounts for workers*). |

`autoSettle` is when the bridge archives a session on its own (§*Settling and
snoozing*). **User file only**, and **applied by the bridge**, by the everyday
bridge alone:

| Key | Type | |
|---|---|---|
| `onPr` | **boolean**, default `true` | Archive a session once every pull request it raised is merged or closed, and the latest of them moved after auto-settle first ran on this machine (`settleSince`) or after the session last came out of an archive. |
| `idleDays` | **integer 0–365**, default `0` (off) | Archive a session with no activity for this many days, counted from those same moments at the earliest. |

`tempChats` is the temporary chats feature (§*Temporary chats*). **User file only**, and
**applied by the bridge** at each start: a chat keeps what it was started with.

| Key | Type | |
|---|---|---|
| `enabled` | **boolean**, default `true` | Whether a new one may be started. Off refuses `temp` on `POST /api/sessions` with `403`; chats that exist are still listed and still delete themselves. |
| `expiry` | **`"leave"` \| `"timer"`**, default `"timer"` | Used when the start names none. |
| `minutes` | **integer 1–10080**, default `60` | The same, for the timer's length. |
| `clock` | **`"reply"` \| `"away"`**, default `"away"` | The same, for what the timer counts from. |

`checkpoints` is whether the bridge snapshots a session's working tree before and
after each turn it runs (§*File checkpoints*). **Applied by the bridge**, at the start
and end of each turn, so a save applies from the next one. **Not user-only**: a
project file may turn it off for its repository.

| Key | Type | |
|---|---|---|
| `enabled` | **boolean**, default `true` | Take checkpoints. Off takes none; those already taken stay until pruned, and can still be restored. |

`handoff` is what a message from one session to another (`POST …/handoff`, the
`message_session` tool) may do to the recipient's permission mode — §`POST
/api/sessions/:id/handoff` has the whole rule. **User file only**, and **applied by the
bridge**, read on every handoff. A policy is `"sender"` (the sender's `permissionMode`
counts, capped), `"plan"` (always put in plan) or `"never"` (the mode is never changed);
an override is one of those or `"default"`, which defers to `default`:

| Key | Type | |
|---|---|---|
| `default` | **`"sender"` \| `"plan"` \| `"never"`**, default `"sender"` | The policy for a recipient whose override is `"default"`. |
| `orchestrator` | **`"default"` \| `"sender"` \| `"plan"` \| `"never"`**, default `"never"` | A recipient marked as an orchestrator. Wins over the two below. |
| `active` | same, default `"sender"` | A recipient this bridge holds a live process for: idle, starting or mid-turn. |
| `inactive` | same, default `"plan"` | A recipient with no process, or a stopped or failed one, which the handoff resumes (`woke: true`). |

`digest` is the desktop's "while you were away" card. **User file only**, and
**applied by the client** — the bridge stores it and `GET /api/digest` does not read
it, so a phone is free to use its own rule or ignore the section:

| Key | Type | |
|---|---|---|
| `enabled` | **boolean**, default `true` | Whether coming back to the window shows the card at all. |
| `awayMinutes` | **integer 1–480**, default `20` | How long a window has to go hidden or untouched before the next sign of life counts as a return. |

`power` is whether the bridge keeps the computer awake while agents work. **User file
only**, and **applied by the bridge** — a client only displays it; what the bridge is
actually doing is `keepAwake` in `GET /api/health`:

| Key | Type | |
|---|---|---|
| `keepAwake` | **boolean**, default `false` | Hold off system sleep (not display sleep) while any turn is busy or starting — this bridge's, or a terminal's that Claude Code reports busy — and for two minutes after the last one ends. Under WSL the bridge runs a `powershell.exe` that calls `SetThreadExecutionState(ES_CONTINUOUS \| ES_SYSTEM_REQUIRED)`; on a Linux host, `systemd-inhibit --what=sleep:idle`. Takes effect without a restart. A closed laptop lid may still sleep the machine, per its power settings. |

`sudo` is whether agents can ask you to approve a sudo — §*Approving sudo*. **User
file only**, and **applied by the bridge**:

| Key | Type | |
|---|---|---|
| `enabled` | **boolean**, default `false` | Give each session `SUDO_ASKPASS`, so `sudo -A` raises a sudo ask. **Read when a session's process starts**: turning it on reaches sessions started (or restarted) afterwards; turning it off refuses new asks at once, from every session. |
| `allowRemote` | **boolean**, default `false` | Let a **linked phone** approve (`POST /api/sudo/:id/approve` with its device key), and let a phone be linked (`POST /api/sudo/devices/link`, `…/claim`). **It no longer lets a remote caller send a password**: `POST /api/sudo/:id/answer` is refused to every remote caller. Off, a remote client may see and deny an ask but not approve it. |

`secrets` is whether a phone may answer an agent's ask for a secret — §*Secrets*.
**User file only**, and **applied by the bridge**:

| Key | Type | |
|---|---|---|
| `allowRemote` | **boolean**, default `false` | Let a remote caller answer an ask with a value (`POST /api/secrets/asks/:id/answer`). Off, a remote client may see and deny an ask but not answer it. **Read on every request.** `PUT /api/prefs` is refused remotely, so it can only be changed at the desk. |

`push` is what a push to a phone says, which kinds are pushed, and how long an ask
with nobody attached is held — §*Push to a phone*. **User file only**, and **applied
by the bridge**, read on every event (a save needs no restart):

| Key | Type | |
|---|---|---|
| `content` | **`"minimal"` \| `"titles"` \| `"full"`**, default `"minimal"` | How much a push carries. |
| `holdWhen` | **`"endpoint"` \| `"always"` \| `"never"`**, default `"endpoint"` | When an unattended ask is held rather than denied at once. `"never"` is the behaviour before push. |
| `holdMinutes` | **integer 1–120**, default `10` | The hold; an ask's `holdUntil`. |
| `asks`, `failed`, `finished`, `decisions`, `other` | **boolean**, default `true` | Which kinds are pushed. `failed` covers a stalled turn too; `other` covers `pr` (PR autopilot's wakes and its giving up) and any kind a later feature pushes. |

`reviews` is which skills count as code reviews — what `GET /api/sessions/:id/reviews`
picks out of a transcript. **A project may set it** (a repository that ships its own
reviewer in `.claude/skills` is where it would be declared), and **applied by the
bridge**: the reviews route reads the session's own project's value, so a client
never filters.

| Key | Type | |
|---|---|---|
| `types` | **array of `{id, label, skill, colour}`**, at most 20, default the two below | `id` matches `^[a-z0-9][a-z0-9_-]{0,39}$` and is unique; `label` a string of 1–40; `skill` the skill, command or subagent type it matches, `^[A-Za-z0-9][A-Za-z0-9:_.-]{0,79}$` (a leading `/` is dropped on save); `colour` one of `"blue"`, `"red"`, `"yellow"`, `"green"`, `"purple"`, `"peach"` — a name, not a hex value, so each client maps it to its own palette. |

The default is `[{id: "code-review", label: "Code review", skill: "code-review", colour: "blue"},
{id: "adversarial", label: "Adversarial", skill: "adversarial-reviewer", colour: "red"}]`.
Like every list here it is **replaced whole**: a project's `types` is the whole list for
that project, not an addition to yours. A save is checked entry by entry — a bad entry is
dropped and reported in `problems`, a missing `id` is made from `skill`, a missing `label`
is the skill, an unknown `colour` becomes `"blue"`.

`brief` is the agent brief: the pre-prompt every session the bridge starts is given,
and the sections behind the `tgxcode_guide` MCP tool (`bridge/brief.js`). **A project
may set it**, key by key, and it is **applied by the bridge** when it spawns `claude` —
read at every spawn, new or resumed, so a change reaches a session the next time its
process starts. The keys are flat so a project can switch one section off without
replacing the texts you edited:

| Key | Type | |
|---|---|---|
| `enabled` | **bool**, default `true` | `false` sends no brief at all, and `tgxcode_guide` answers that the guide is off. An orchestrator's or worker's own role brief is sent either way. |
| `mainText` | **string (≤ 8000) or null**, default `null` | the main brief, appended with `--append-system-prompt`. `null`, absent or whitespace-only means the text the bridge ships, so an untouched default follows upgrades; a string replaces it whole. |
| `<id>Enabled` | **bool**, default `true` | one per section, for `<id>` in `sessions`, `tasks`, `scheduling`, `phone`, `servers`, `commands`, `browser`, `orchestration`. |
| `<id>Text` | **string (≤ 8000) or null**, default `null` | that section's text, with `null` meaning the shipped one, as `mainText`. |

A `PUT` with `null` removes the key, which at user scope is "reset to the default" and at a
project scope is "inherit". A text may carry `{{#if name}}…{{else}}…{{/if}}` blocks (`!name`
negates) and, in `mainText`, `{{sections}}` for the list of available sections; the names
and the rules are `GET /api/brief`'s. The bridge does not validate the template on save —
an unbalanced tag is kept as literal text and reported by `GET /api/brief` in `problems`.

### `GET /api/wispr`

`{available: boolean}` — whether a Wispr Flow chord pressed through this bridge can
reach anything, which is what decides whether a client draws the Wispr button and
the settings for it at all. `false` on a Linux host (Wispr Flow has no Linux build)
and `false` for a **remote** caller, whatever the host: the answer is about the
caller, and a remote one is refused the press. A client that gets `false` should
draw nothing rather than a disabled button.

### `GET /api/keymap`

`{ commands: [{id, group, label, default}], keys: [string] }` — the shortcuts the
web UI answers to and may be rebound, and the closed set of key names a combo
may end in.

`default` is a canonical combo, `group` is a heading the settings page groups by,
and `label` is what to call the command to a person. `keys` is every name the
last segment of a combo may be: `A`–`Z`, `0`–`9`, `F1`–`F12`, `Up`, `Down`,
`Left`, `Right`, `Enter`, `Escape`, `Tab`, `Space`, `Backspace`, `Delete`,
`Insert`, `Home`, `End`, `PageUp`, `PageDown`, and the punctuation keys under
their `KeyboardEvent.code` names (`Minus`, `Equal`, `Slash`, `Comma`, …).

**A combo names physical keys, not characters.** `Ctrl+Shift+3` means
`code === "Digit3"` with Ctrl and Shift, because `Shift+3` arrives as `#` on a US
layout and `£` on a UK one and a binding written against the character works on
one keyboard and silently fails on the next. **Ctrl and Cmd are one modifier**,
spelled `Ctrl`; `Cmd+`, `Meta+`, `Command+` and `Super+` are accepted when
reading a file and never written back. Modifiers are written in the order
`Ctrl+Alt+Shift+`.

**A binding has to carry Ctrl or Alt, or be a function key.** These fire while
the composer — a `<textarea>` — has the focus, so binding a bare letter would
make that letter untypeable with hand-editing the settings file as the only way
back. `Shift+F3` is legal; `Shift+K` is not.

**The catalogue grows; a client keys on `id` and never on position or count.**
Four walks — `session.next` / `session.prev` (`Alt+Down` / `Alt+Up`, the next or
previous row in the rail as drawn) and `turn.next` / `turn.prev`
(`Alt+PageDown` / `Alt+PageUp`, the next or previous message you sent) — are the
exception to "fires while the composer has the focus": the web UI ignores them
while the focus is in an `<input>`, `<textarea>`, `<select>` or editable element,
in the terminal, or on a widget that has already answered the key (a queued
message moves itself with `Alt+Up`), because Alt and an arrow belong to the field
there.
`composer.steer` (`Ctrl+Shift+Enter`, Steer now) is local the other way: it acts
only in the composer, which it steers with, and on a focused queue chip, which it
promotes, and does nothing anywhere else. While it is bound to its default,
Ctrl+Shift+Enter is not also a Ctrl+Enter send.

The `format.*` commands (group `Formatting`: `format.bold`, `.italic`, `.strike`,
`.code`, `.codeBlock`, `.link`, `.numberedList`, `.bulletList`, `.quote`) write
Markdown into the message box that has the focus — the conversation's composer or
the Start dialog's — and do nothing anywhere else. Nothing about the message on the
wire changes: it is the same `text`.

`attention.next` (**`Alt+N`**, "Next needing you") opens the session that has waited
longest for you: the first entry of `GET /api/attention`'s `asks`, then of its `unread`,
that is not the session on screen. The walk continues from where the last press landed,
so pressing it again moves on, even though opening an unread session takes it off the
list. It fires from a text field (the composer is where you are when you wonder who
else is waiting) but not from the terminal, where `Alt+N` is readline's. It is not
cmux's `Ctrl+Shift+U` because on a Linux desktop that chord is IBus's Unicode entry
and never reaches the page from a text field.

The same catalogue is in a `tgx-keymap` `<meta>` tag on every page, percent-encoded
like `tgx-prefs`, because the first key somebody presses can land before a fetch
could answer.

### `GET /api/spinner/groups?cwd=<path>&verbs=1`

`{ randomize (bool), rerollMs (number), enabled: [string],
weights: {[group]: number}, pool (number),
groups: [{name, file, count, source, weight, share}], problems: [{file, message}] }`
— which spinner verb groups exist and which are in force. `enabled` is group
names, `weights` is the map in force from `spinner.weights`, and `problems`
entries are **objects**, as on `/api/prefs`.

`?verbs=1` adds `verbs: [string]` to every group entry, sorted. Off by default
because it is 3,639 strings across the bundled catalogue and a caller that
wanted counts should not pay for them; the settings page asks for it to put a
group's contents in its tooltip, which is the difference between choosing a
voice and guessing from a name.

`groups` is one entry per group available to `cwd` — `{name, file, count,
source, weight, share}`, where `name` is the `Category` inside the file and
`source` is the directory it came from. A project's `<workspace>/.tgxcode/verbs/`
wins over the user's `~/.tgxcode/verbs/`, so a repo can ship its own group
without anybody editing their home directory.

`weight` and `share` are **`null` for a group that is not enabled** — it has no
share of anything, which is a different statement from a share of zero. For an
enabled group, `weight` is what `spinner.weights` says (`1` when it says
nothing, `0` for a muted one) and `share` is that weight over the total, `0` to
`1`. Both come from the bridge rather than being left to the caller because the
bridge is where the draw happens: a client recomputing a share would be a second
implementation of the algorithm, and the two would disagree the first time this
one changed.

`enabled` is what settings ask for and `pool` is how many distinct verbs that
actually amounts to — the two disagree when a name matches no file, which is
what `problems` then says, and when a group is enabled but weighed `0`, which is
deliberate and says nothing. A group whose filename and `Category` differ still
works, and is reported here rather than left a mystery.

This is the discoverable half of `spinner.groups`, and it was built when there
was no settings page and the only answer to "what may I put in that list?" was
to go and read a directory. There is one now, and this is what its checkboxes
are drawn from — which is why the panel needed no route of its own. Read-only.
Not local-only either: the names and contents of verb groups are not a
capability worth refusing a phone.

### `GET /api/brief?cwd=<path>&role=<role>&codeMode=1&session=<id>`

The agent brief as a session in `cwd` with that role would be sent it — what the
Settings preview draws. `role` is `"worker"` or `"orchestrator"`; anything else, or
none, is an ordinary session. **`codeMode=1`**, or a `session` that runs in Code Mode
(§*Code Mode*), composes the brief a Code Mode session is given: the same sections, with
the tool guidance written for scripts and the sections listed by id only. Both are
optional; an unknown `session` is an ordinary one. Read-only, and **not local-only**, for `/api/prefs`'s
reason: it is the settings, read.

| Field | Type | |
|---|---|---|
| `enabled` | bool | `brief.enabled` in force |
| `text` | string | exactly what `--append-system-prompt` carries ahead of any role brief; `""` when off |
| `words` | number | of `text` |
| `role` | string or null | as understood |
| `main` | object `{edited: bool, source: string, parts: [{text, on: bool, why?: string}]}` | `source` is the template in force (the shipped one unless edited); `parts` is it rendered, in order, with `on: false` for what a condition left out and `why` naming the condition (`"devbrowser"`, `"!headless"`, `"else of phone"`). Joining the `on` parts gives `text` before whitespace is tidied. |
| `sections` | array of objects | one per section, in listing order: `{id, title, summary: string, requires: [string], enabled: bool, edited: bool, missing: [string], available: bool, source: string, text: string, parts: […]}`. `available` is `enabled && every requires is on && brief.enabled`; `missing` names the `requires` features that are off. `text` is rendered whether or not it is available. |
| `features` | object `{devbrowser, headless, previewControl, projectCommands, worker, orchestrator, sudo, codeMode}`, each bool | what the conditions test: `devbrowser.show`; `agentBrowser.mode === "headless"`; `preview.agentControl`; the project declares at least one command; the role; `sudo.enabled`; and whether the session runs in Code Mode (from `codeMode`/`session` above, never a setting). The `preview` section requires `previewControl`. |
| `featureNames` | object, feature → string | a one-line description of each feature, for a UI |
| `problems` | [string] | template problems, prefixed with the text they are in (`"Main brief: …"`, `"Scheduling: …"`): an unclosed `{{#if}}`, a stray `{{/if}}` or `{{else}}` (each kept as literal text), an unknown condition name (treated as off), an unknown `{{variable}}` (kept as text) |

The variables are `{{sections}}` (the list of available sections, one line each) and
`{{sectionIds}}` (their ids, comma-separated), in the main text only, and
`{{secretExec}}` anywhere: the start of a call to the secrets wrapper, `'<node>'
'<bridge>/secret-exec.js'`, spelled exactly as the secrets hook writes it.

A condition is a feature name, a section id (true when that section is available — so a
main-brief line about a section goes when the section does), or `sections` (true when any
is). A tag alone on its line removes the line with it.

### `GET /api/brief/guide?cwd=<path>&role=<role>&topic=<id>&session=<id>`

What the `tgxcode_guide` MCP tool returns: **always `200`** with `{ok: bool, text: string}`.
With a `topic` that is available, `ok: true` and the section's rendered text. Without one,
`ok: true` and the list of available topics. An unknown topic, one that is switched off or
needs a feature that is off, or a brief that is off altogether, is `ok: false` with a
sentence saying which and the list — an answer for the model, not a failure of the call.
The tool passes its own working directory, role and session id, so this is gated at read
time as well as in the listing the session was started with, and a Code Mode session reads
the sections written for it (`codeMode=1` does the same without a session).

### `GET /api/sessions/:id/devservers`

Returns `{ports: [...], total, elsewhere}`: the localhost ports this session's
agent brought up, for the chip strip above the conversation.

Which session a port belongs to is decided by the kernel, not by the transcript.
`ss` gives the pid holding the port, and from that pid:

1. **`/proc/<pid>/environ` names a session.** `claude` sets
   `CLAUDE_CODE_SESSION_ID` for every command an agent runs, and a server keeps
   that environment after its launching shell has exited. A session's own
   terminal pane sets `TGXCODE_SESSION_ID`, which takes precedence. When a
   session is named, the port is `ours` exactly when it is this session. Two
   sessions in the same checkout are told apart this way.
2. **No session is named** (a server started by hand outside any agent). The port
   is `ours` when `/proc/<pid>/cwd` lies inside this session's workspace, meaning
   the worktree or checkout above it.

**One exception to rule 1: an orchestrator's server in a worker's worktree is the
worker's.** When the named session is an orchestrator and the process is running in
the worktree of one of its workers (`cd <worker's worktree> && node server.js` in
the orchestrator's own shell), the port belongs to that worker everywhere: its
`ours`, `session`, the `session` on `GET /api/devservers/owner`, its board card and
the phone proxy. The orchestrator's own route no longer lists it, and counts it in
`elsewhere` if its transcript names the port. Only into a worktree under
`.claude/worktrees/` that the orchestrator is not itself working in, and only from
an orchestrator down to its own worker. Of several workers in one worktree, the one
it was created for has it, then the earliest spawned.

A port this session's processes hold is found **even if the transcript never
mentions it**. Such a port comes back with `source: "process"`. There is one
exception: a port inside the kernel's ephemeral range
(`/proc/sys/net/ipv4/ip_local_port_range`, typically 32768–60999) is not picked up
from the socket table alone. Browsers, debuggers and MCP servers that
`listen(0)` land there, and none of them is a dev server. Ports the transcript
does name are not subject to that rule.

Why neither simpler approach works:

- **Transcript evidence alone.** It can only say that a session *mentioned* a
  port, while "is it listening" is a fact about the whole machine. A
  `curl localhost:5001` in one session used to light up green as soon as another
  worktree's server took 5001.
- **Walking the holder's parents to find the owning `claude`.** A backgrounded
  dev server is reparented to init as soon as its launching shell exits.

Each port carries these fields:

- `port`, `title`, `listening`, `stopped`, `source`, `evidence`.
- `session` (**string or null**): the session the holder belongs to — the id in its
  environment, or the worker's under the exception above.
- `workspace` (**string or null**): where the holder is running.
- `ours`.
- `foreign`: held by another session or workspace, or, for a dead port, last seen
  held by another session.
- `unverified`, `protectedBy`.
- `titledElsewhere`: **deprecated, always `false`.**

`title` is DevBrowser's name for the port when it has one, otherwise the name from
a `devbrowser title` command in the transcript. **It is only a label.** Titles are
keyed by port and ports get reused, so titles no longer affect whether a port is
shown or how it ranks.

`http` (**bool**) says whether the port answers HTTP. The check is a `GET /` on
127.0.0.1 that got any status line back, `404` and `500` included, within about
600 ms. It decides whether a browser preview can show the port, because
`listening` is only a TCP connect and a database or a language server accepts
connections too. `http` is always `false` for a port that is not listening.
Answers are cached per port for about ten seconds, so a server that has just
started can read `false` briefly.

Two cases the kernel cannot settle:

- **No Linux process holds it.** Under WSL mirrored networking, a Windows-side
  server answers on 127.0.0.1 with no pid on this side. These ports fall back to
  the session's own transcript, and only to its strong evidence: a startup banner
  or a `--port` it passed, never a bare mention. They come back with
  `unverified: true`.
- **The port is dead.** Nothing holds it any more. A dead port is kept only if
  this session has strong evidence for it, and only if the bridge did not last see
  it held by another session. The bridge keeps that last holder in memory for as
  long as it runs.

`protectedBy` marks a port held by a bridge or by a `claude` process. These ports
are never offered. The everyday instance runs in the main checkout, so without
this rule a session there would be shown a green chip, and a stop button, for the
app it is being displayed in.

`elsewhere` counts the live ports this session mentioned that another session or
workspace is holding. The UI shows that count instead of leaving the strip
looking empty.

### `POST /api/devbrowser/open`

`{port, title?, path?, ifClosed?}` → switches DevBrowser to a tab for `port`,
creating it if need be, and raises its window. `title` names the tab on the way in
(capped at 64 characters); `path` is the page within the port. Local callers only,
like every `/api/devbrowser/*` route.

`ifClosed` is `"launch"` (the default) or `"none"`. With `"launch"`, a DevBrowser
that is not running is started first, and the answer carries `launched: true`.
With `"none"`, nothing is started: the answer is **`200 {ok: false, running: false,
launched: false}`** — not an error, but the signal to fall back (the desktop page
previews in its own window, or does nothing, by `devbrowser.whenClosed`). Any other
value is read as `"launch"`.

Otherwise `200 {ok: true, launched, status}` on success and `502 {ok: false,
launched, status, error}` when DevBrowser refused or could not be reached. An
invalid `port` is `400`.


### `GET /api/peers`

`{ peers: [{name, nameSource, sessionId, cwd, kind, entrypoint, status, startedAt,
title, project}], at }` — the live sessions an agent could send a message to,
newest first.

Read from Claude Code's own process registry rather than from the session index,
because they answer different questions: the index is about transcripts and hides
some of them (test sessions on the everyday bridge, anything under `/tmp`), while a
background agent with no indexed transcript is still perfectly able to receive a
message. `title` and `project` are joined on where there is an indexed transcript
and are null where there is not.

**`name` is the address.** `SendMessage({to: "<name>"})` is how one session reaches
another and there is no other form of address, which is what this route is for:
getting the exact name in front of somebody. Only sessions that are running *and*
have an inbox are listed.

For the sessions that are *not* running — which is most of them — see
`GET /api/sessions/addressable` below. The two routes look similar and answer
different questions, and the difference is the whole reason both exist.

### `GET /api/sessions/addressable?q=&project=&from=&limit=`

`{ sessions: [{sessionId, title, cwd, projectName, branch, lastActive, state, self}],
ready }` — who an agent could **hand work to**, most recently active first.

The counterpart to `GET /api/peers`, and worth reading beside it. That route answers
"who can receive a message right now", so it lists live processes with an inbox:
Claude Code's peer transport needs one, and a name only exists while a process does.
This answers "who could be *given* work", which is nearly everybody — a handoff goes
through `pool.ensure`, so a session with no process is resumed rather than
unreachable. Since a runner is evicted after fifteen idle minutes and only four stay
live, having no process is the ordinary state of a session, and most of this list is
sessions `/api/peers` cannot see at all.

`state` is what a handoff would run into, and it is three answers where the taskboard
gives two:

| | |
|---|---|
| `idle` | no turn in flight. A handoff resumes it. The usual case. |
| `working` | a turn is running, or messages are queued. A handoff is queued behind it. |
| `elsewhere` | a process, but not one of ours — a terminal, VS Code, a background agent. `claude --resume` refuses it, so a handoff is refused too. |

`?from=` marks the caller's own row `self`, so the tool offering this list can rule
out the one session it must not pick. Archived sessions are left out: filing one away
says it is finished, and an agent looking for somewhere to send work should not
reopen it.

### `GET /api/overview`

The live board: `{ at, ready, sessions: [card], recent: [card], hidden, recentHidden,
waiting, running }`, already ordered needs-you-first. A card is:

| Field | Type |
|---|---|
| `sessionId`, `title`, `projectName`, `cwd`, `model`, `permissionMode` | strings, any of them null |
| `reason` | `"ask"`, `"error"`, `"here"`, `"elsewhere"`, `"pinned"` or `"recent"` |
| `pinned`, `test` | bools |
| `lastTs`, `lastUserTs` | ISO 8601 strings or null |
| `toolCalls`, `userMessages` | numbers |
| **`worktree`** | **object or null** — as on a session summary |
| **`prs[]`** | **array of objects** — `{number, url, repo}`, as on a session summary; empty `[]` if none, never null. Part of `sig`. **Status is not here** — colour it from `prs-changed` / `GET /api/prs`, keyed by `sessionId`, which do not move `sig`. The web board draws the glyph on `recent` and `pinned` cards only |
| **`live`** | **object or null** — the registry entry, as on a session summary |
| **`runner`** | **object or null — eight fields**, not the `runner-status` payload: `{state, activity, queued, busySince, retry, error, errorKind, stalled}`. `stalled` is a bool — see §*`runner-status`*. `lastActivityAt` is deliberately not here: the card's signature would change on every line the turn streams |
| **`ask`** | **object or null** — the *whole* ask (`runner.pendingPermission`), so a tool ask is answerable from the card. Same shape as `permission-request`. **Or a sudo ask** (`runner.sudoAsk`, `kind: "sudo"`) when that is all the session is waiting on — answered with `POST /api/sudo/:id/…`, never with `/permission`. A sudo ask's `askFor` is always `"you"`: an orchestrator has no password to give. **Or a secret ask** (`runner.secretAsk`, `kind: "secret"`), answered with `POST /api/secrets/asks/:id/…` (§*Secrets*), `askFor` always `"you"`. **Or a secret-use ask** (`runner.secretUseAsk`, `kind: "secret-use"`), answered at the desk only (§*Typing a secret into the preview*), `askFor` always `"you"`. **Or a project ask** (`runner.projectAsk`, `kind: "project"`), answered with `POST /api/projects/asks/:id/…` (§*New projects*), `askFor` always `"you"` |
| **`askFor`** | **`"you"`, `"orchestrator"` or null** — null exactly when `ask` is. `"orchestrator"` only on a worker card whose orchestrator is carrying it (`orchestratorId` set) and is still handling its asks; it becomes `"you"` once the ask is *stuck* — the orchestrator paused, or not working (not `busy`/`starting`, or itself waiting on an ask) and the ask's `askedAt` at least 3 minutes old. The orchestrator page's rule (`needsYou`). It moves with the clock alone, and moves `sig` when it does. Either way the ask is answerable from the card; the first answer wins and the orchestrator is told |
| **`orchestratorId`** | **string or null** — on a worker card, the orchestrator whose card it is drawn inside (that card's `workers.ids` lists it). Null for every other card, including a worker whose orchestrator is not on the board, archived or gone — that one is an ordinary card |
| **`workers`** | **object or null** — on an orchestrator's card when it carries workers, null otherwise: `{ids: string[], queued: [{id, title, at}], idle: number, finished: number, own: boolean, paused: boolean, quiet: [{id, title, state, at, standing}]}`. Set on an orchestrator card in `sessions` that carries active workers or queued spawns, **and** on any orchestrator card — in `sessions` or in `recent` — that has quiet workers (below); the second kind has `ids: []`, `queued: []` and `own: true`. `ids` are the session ids of its *active* open workers — a reason of `ask`, `here`, `error` or `elsewhere` — whose cards are elsewhere in `sessions`, ordered asks that are yours first, then errors, then asks the orchestrator has, then by when each was started. `queued` are spawns waiting behind the orchestrator's `maxRunning` and have no session yet (`title` a string or null, `at` epoch ms, or 0 when the spawn recorded none). **`quiet`** is an array of objects, its *quiet* workers — open ones with no active reason, and closed ones — which have **no card of their own anywhere on the board**: `id` string (a session id), `title` string or null, `state` `"idle"` (open) or `"finished"` (closed), `at` epoch ms or null (the session's last activity, `lastTs` else file mtime), `standing` string or null (the session's `standing.text`). Idle first, then finished, newest first within each, **at most 20**. `idle` and `finished` are the uncapped counts of those same two kinds, so `idle + finished - quiet.length` is how many were left off the list. A *pinned* worker, or one whose session is missing (deleted, or a test session the bridge is not listing), is in neither the list nor the counts — see below. An archived one is listed: closing a worker archives its session by default, so most `finished` rows are archived sessions, which still open. `own` is false when the orchestrator is on the board only because of its workers — it has no reason of its own, or only `pinned`, which does not count. Part of `sig`, and so are the worker cards it lists: a change on any of them, or on a `quiet` row, moves this card's `sig`. (Until this release `quiet` did not exist, `idle` counted pinned workers too, and the quiet workers were also cards in `recent`.) |
| **`headlines[]`** | **array of objects**, not strings — `{text, ts}`, oldest first, up to three |
| `tasks` | object or null — **five fields, and no items**: `{done: number, total: number, current: string\|null, idle: boolean, ts: string\|null}`. `current` is the in-progress task's `activeForm`. `idle` is true when work is left and *nothing* is in progress — a list that has stopped, not one between steps. `ts` is ISO 8601 and non-null only when the answer came from a `TodoWrite` in the transcript rather than from `~/.claude/tasks`. **The items are not here** — `GET /api/sessions/:id/tasks` has them. (Previously documented as `{done, total, current, ts}`, which was true of only one of the two sources: the directory returned `idle` and no `ts`, the transcript the reverse.) |
| **`devservers`** | **array of objects or null** — `{port: number, title: string or null, owned: bool, http: bool, sessionId?: string}`, listening ports only, attributed and probed exactly as on `/api/sessions/:id/devservers`. **An orchestrator's card with `workers` set also lists its workers' servers**, active and quiet (uncapped by `quiet`'s 20), after its own; those entries carry `sessionId`, the worker that owns the server, and entries of the card's own session have no `sessionId`. A port appears once per card. An active worker's server is therefore on two cards, the worker's own (without `sessionId`) and the orchestrator's. `owned` means DevBrowser's title for the port is this session's worktree or project name. It is a hint for whether opening a tab should also name it, and says nothing about whose server it is; `null` until the first probe has run (an orchestrator's card is non-null as soon as any of its workers has one) |
| **`standing`** | **object or null** — `{text, source, at}`, exactly as on a session summary (`text` a string of at most 80 characters, `source` `"model"` or `"extract"`, `at` epoch ms), and null as often. Part of `sig`, so a new line moves the card's fingerprint and an `overview` push follows it. The web board draws it on full and compact cards alike, and hides it while `runner.state` is `busy` |
| `sig` | string — see below |

Every card also carries `sig`, a short hash of the rest of the card. The board is pushed
once a second and almost all of it is identical to the push before, so a client that keeps
its nodes can compare `sig` and rebuild only the cards that moved — which is what the web
UI does. Treat it as opaque: it is a fingerprint, not an identifier, and its only promise
is that it changes when something else on the card does.

`waiting` is the count worth putting on a badge: cards with an `ask` whose `askFor` is
`"you"`. A worker's ask its orchestrator is still handling is not counted for its first
3 minutes (see `askFor`), though the worker card still carries it. `running` counts
`here` and `elsewhere` cards, leaving out an orchestrator whose `workers.own` is false.

**Orchestrators carry their workers.** An orchestrator with any active open worker or a
queued spawn is on the board whatever its own state — the common case is an orchestrator
sitting idle while its workers run — with `workers` set and a `reason` borrowed from them
when it has none of its own that is stronger: `ask` if a worker's ask is yours, else
`error` if a worker failed, else `here`. No new `reason` values. The worker cards stay in
`sessions`, each with `orchestratorId`, so a client that ignores both fields sees exactly
the cards it saw before plus the orchestrator's; the web board lifts them out and draws
them as rows inside the orchestrator's card. The 24-card ceiling counts an orchestrator
and the workers it carries as one, so neither is ever cut without the other, and an
orchestrator on the board this way is never also in `recent`.

**A quiet worker is drawn once, inside its orchestrator.** When an orchestrator's card is
anywhere on the board — in `sessions` for any reason, or in `recent` — every one of its
idle or closed workers is left out of `sessions` and out of `recent`, and is listed only in
that card's `workers.quiet`. This is the one way a session the bridge would otherwise have
put in `recent` is missing from it, and it is decided before `recent` is capped: an
orchestrator that the 12-card cap cuts takes its quiet workers with it, and only the
orchestrator is counted in `recentHidden`. Two exceptions keep a worker as a card of its own:

- **its orchestrator is not on the board** — archived, deleted, not recent enough, or a
  test session on the everyday bridge — when the worker is an ordinary card, in whichever
  group it would have been in, as before; and
- **it is pinned** — the user chose to keep it in view, so it stays in `sessions` with
  `reason: "pinned"`, `orchestratorId: null`, and is not in `workers.quiet` or its counts.

So a client can draw `sessions` and `recent` as they arrive and each worker appears once.
`waiting`, `running`, `hidden` and `recentHidden` are all counted after this, over the
cards actually sent.

`sessions` is "running now, plus pinned" and is the answer to *who is blocked on me*.
`recent` is a second list, of sessions with nothing running but touched recently, for a
surface that also has to answer *what was I doing yesterday* — a board of nothing but
pinned cards is what the mornings looked like without it. It is a separate array rather
than more reasons in `sessions` so that a client reading only `sessions` keeps getting
exactly what it got before.

"Nothing running" means no turn, not no process. A recent session this bridge started
usually still has its idle `claude`, so its card carries `live.running: true` **and** a
`runner` with `state: "idle"` — the runner is what says the process is ours. Only a recent
card this bridge holds no process for has `runner: null`. (Until this was fixed every recent
card had `runner: null`, so a client applying the rule "`live.running` and no runner means
elsewhere" called the bridge's own idle sessions another window's.)

"Recently" is not a rolling window, which is wrong at both ends of a day. Before noon it
reaches back to noon yesterday — or to noon Friday on a Monday; after noon, only to
midnight. Measured on `lastTs`, so an agent that worked until 2am counts as last night's
work. Archived sessions are left out, anything already in `sessions` cannot appear
here, and nor can a quiet worker of an orchestrator that is on the board (it is in that
orchestrator's `workers.quiet` instead — see above). Capped at 12 with the remainder in `recentHidden`, as `sessions` is capped at 24 with
`hidden`.

`devservers` is refreshed for **every session the board draws**: cards in `sessions`,
cards in `recent`, and the workers folded into an orchestrator's card. A server usually
outlives the turn that started it, so an idle session's chips appear and disappear with
the server, not with the turn. The pass runs about every 15 seconds while anything is
subscribed to `overview`; with nothing subscribed, each `GET /api/overview` starts one
without waiting for it, so a client that polls sees its result on a **later** poll.

The probe costs a whole transcript read the first time it sees a session and only the
bytes appended since on every pass after; port detection folds forward, so there is
nothing to recompute from the beginning. Idle sessions' first reads are rationed to one
per pass. Until a session's turn comes it is matched against the socket table alone,
which already finds every server its own processes hold (`source: "process"` on the
per-session route) outside the ephemeral range; a hand-started server known from its
transcript can take a few minutes to appear after a bridge restart.

**One difference from the per-session route:** a port with no process on this side
(`unverified` there — a Windows-side server under WSL) is claimed on the transcript's
word alone, so a session gains one only while its own card is in `sessions` (or when a
ticket is asked for with its id). A `recent` card or a quiet worker keeps one it already
had, and takes no new one.

Also pushed as the `overview` SSE event, so most clients never call this — but it is
the right answer to "what is happening right now", and anything that wants that
should read it rather than growing a second answer.

### `GET /api/taskboard?idle=`

Everything outstanding, in one payload: open suggested tasks beside every un-archived
session, grouped by what state it is in.

```json
{
  "at": 1787161000629, "ready": true,
  "needs":   [sessionCard],
  "working": [sessionCard],
  "suggested": [task],
  "idle":    [sessionCard],
  "counts": { "needs": 1, "working": 3, "suggested": 3, "idle": 57 },
  "idleHidden": 46
}
```

`suggested` is `GET /api/suggestions?status=open` verbatim — the same rows, the same
fields, `blocked`, `blockers` and `acceptance` included — so a client draws a task the
same way wherever it meets one. A blocked task stays in the column; the desktop
greys it in place and says what it waits on. A `sessionCard` is
a trimmed `/api/overview` card: no `headlines` and no `devservers`, because both cost a
transcript read or a port probe per session and this board is several times wider than
that one. What is left is state, which is free.

Its `tasks` is the same five-field aggregate an overview card carries, documented above,
and carries no items — and it is only ever non-null in the `working` column, because that
is the only one it is asked for. `GET /api/sessions/:id/tasks` is where the items are.

Which column a session is in is `column(s, runner)` in `bridge/taskboard.js`, and it is
deliberately the same predicates in the same order as `why()` in `overview.js`:

| | |
|---|---|
| off the board | `archived` — that is what archiving is for — and `snoozed`, unless it is in `needs` (an ask or an error wakes a snoozed session, so this only covers the moment before the wake lands) |
| `needs` | a pending permission (tool, plan or question), or a runner in `error` |
| `working` | runner `busy` or `starting`, or a queue behind a stopped turn, or a live registry entry with no runner of ours — a terminal, VS Code, a background agent |
| `idle` | everything else |

Two differences from the live board, both because every session gets a card here.
`pinned` is not a state: on the live board a pin is a *reason to draw a card at all*, and
here a pinned idle session is simply idle. And nothing falls through to nothing.

**`counts.idle` is the total, not what was returned.** The idle column leads with the same
working-hours window the live board's recent group uses (`recentSince`, shared rather than
reimplemented), and `idleHidden` says how many that left out. A count describing only the
visible slice would read as "this is everything" on a machine with several hundred
un-archived sessions.

`?idle=all` drops the window and returns all of them, newest first, with `idleHidden: 0`.
It is answered here and **never pushed**: it is what one button asks for once, the rows it
brings back are idle by definition, and pushing several hundred of them every few seconds
to every window is the cost the window exists to avoid. Any other value of `?idle=` means
`recent`; there is nothing to get wrong, so there is no 400.

Test sessions appear only on the development bridge, exactly as in the session list.
**A task from an archived session is still returned**, carrying `archived: true` — the
reasoning is under `/api/suggestions` and it is about tasks, not sessions.

Also pushed as the `taskboard` SSE event, which is how the UI reads it; the route is for
the first load, for the Show-all button, and for anything that would rather poll.

### `GET /api/drafts`

Sessions set up but not started — a working directory, a first message, a model and a
permission mode, held until somebody presses Start.

```json
{
  "at": 1787328400656,
  "drafts": [
    { "id": "9640eae3-2c96-4a21-aa94-b7d262950ec0",
      "cwd": "/home/dylan_hays/Other/claude-sessions",
      "projectName": "claude-sessions",
      "prompt": "Add a CSV export to the reports page",
      "title": null, "model": "opus", "effort": "high", "permissionMode": "plan", "test": true,
      "createdAt": 1787328400891, "updatedAt": 1787328401276 }
  ],
  "counts": { "total": 1 }
}
```

**A draft is the body of `POST /api/sessions`**, plus an id, two timestamps and a
`title`. That is the whole idea: pressing Start runs the create call that was written
down, so a client that can build one form can do both, and nothing about the session is
decided at start time that was not decided when it was saved.

One exception, and it is one-way: **`attachments` is not stored.** The create call
takes it and a draft does not, so a file cannot be set up now and sent later. It is
left out rather than forgotten — the bytes live in a checkout, and a draft that
referred to them would be a promise about a directory nobody is watching.

`title` is the one field that is **not** part of the create call, and it does not survive
the start — there is nothing to hand it to, because a session names itself from its first
message like every other session. It names the *draft*, on a board that may hold a
dozen, and it is dropped when the draft is. Leave it `null` and clients show the first
line of `prompt`, which is what `web/app.js` does; set it when the first line makes a bad
label.

| Field | Type |
|---|---|
| `id` | string, a UUID |
| `cwd` | string — **expanded and checked when it was saved**, so never a `~`, always inside the allowed roots at the time of writing |
| **`projectName`** | string — derived, not stored. The same label the rail and the session list use (`projectName` in `bridge/sessions.js`), computed on the bridge so three clients cannot disagree about which project a directory belongs to |
| `prompt` | string, non-empty, already trimmed |
| **`title`** | **string or null.** `null` means *derive it* — take the first line of `prompt`. It is not an empty heading and it is not the string `"null"`; a client that renders it raw shows nothing where the name should be |
| **`model`** | **string or null.** `null` is `inherit` — the session picks for itself. Not `""` |
| **`effort`** | **string or null** — `low`, `medium`, `high`, `xhigh` or `max`, what `claude --effort` takes. `null` is `inherit`: no flag, so Claude's own `effortLevel` decides. Stored as written; an unknown level is dropped to `null` when it is started, not when it is saved. Absent on a row written before the field existed, which reads as `null` |
| `permissionMode` | string, one of the six in `POST /api/sessions/:id/send` |
| **`runtime`** | **string**, `"claude"` or `"codex"` — the CLI the draft starts on (§*`runtime` and `capabilities`*). Never null: a row written before the field existed reads `"claude"`. With `"codex"`, `model` and `effort` are Codex's (`GET /api/models?runtime=codex`). Absent from an older bridge, which saved every draft as Claude's whatever was picked |
| **`account`** | **string or null** — the account it starts on (§*Accounts*). `null` is the runtime's default on the day it starts, not the one when it was saved. An id that is not on the list, or is the other runtime's, is `400` when saved. Changing `runtime` without sending `account` clears it. If the account is removed later the id stays, and starting the draft answers `400 {error}` rather than run on another, and keeps the draft |
| `test` | boolean — the flag the started session will get, not a property of the draft |
| `createdAt`, `updatedAt` | numbers, epoch ms. `createdAt` never moves; every write bumps `updatedAt` |

Ordered **newest `updatedAt` first**, which is the order to draw them in — editing a
draft moves it to the front. Ties break newest-first too, so a burst saved in the same
millisecond does not come back reversed.

`counts.total` is the length of `drafts`, always: unlike `/api/taskboard`'s idle column
there is no window and nothing is held back, so the two cannot disagree.

Test-flagged drafts are **not** filtered on the everyday bridge, unlike test *sessions*.
A draft is not visible work — it has no transcript and no process — and hiding one you
had ticked would mean losing it. The flag only decides what the session becomes.

Also pushed as the `drafts-changed` SSE event, which is how the UI reads it. That event
carries this same payload, so a client never has to come back here after the first load.

### `GET /api/templates[?cwd=<path>]`

Session templates: a create call kept for starting from again, with placeholders in
the first message and the worktree name. A template is **not** consumed by use, and
using one starts nothing by itself. See `POST /api/templates/:id/resolve` below.

```json
{
  "at": 1791908859400,
  "templates": [
    { "id": "b617115f-69dd-44c3-8dd7-8637dc2a22b5",
      "name": "Feature work",
      "project": "/home/dylan_hays/Other/claude-sessions",
      "projectName": "claude-sessions",
      "cwd": null,
      "prompt": "Implement {{task}} on {{branch}}",
      "model": null, "account": null, "effort": null, "permissionMode": "auto",
      "worktree": { "name": "{{task}}", "base": null },
      "orchestrator": true, "test": false,
      "builtins": ["branch"], "asks": ["task"],
      "createdAt": 1791908859273, "updatedAt": 1791908859273 }
  ],
  "counts": { "total": 1 }
}
```

| Field | Type |
|---|---|
| `id` | string, a UUID |
| `name` | string, non-empty, at most 100 characters. What the picker lists it as |
| **`project`** | **string or null.** `null` is a global template, offered everywhere. A string is an absolute directory with no trailing `/`: the template applies there, anywhere under it, and in that project's worktrees (`<project>/.claude/worktrees/<name>`, which are siblings rather than children). It does not have to exist on this machine |
| `projectName` | string or null. Derived from `project`, not stored |
| **`cwd`** | **string or null.** Where a session from this template starts. `null` means it uses whatever the client's directory box holds, or `project`. Expanded and checked against the allowed roots when it was saved, like a draft's |
| `prompt` | string, possibly `""`. A *skeleton* holding `{{name}}` placeholders, not something to send as it is |
| `model`, `effort` | string or null, exactly as on a draft |
| **`account`** | **string or null.** The id of a **Claude** account (§*Accounts*), as a template has no `runtime` and what it starts is Claude. `null` is the default on the day. It may name an account removed since, which `POST /api/sessions` then refuses |
| `permissionMode` | string, one of the six |
| **`worktree`** | **`{name: string, base: string \| null}` or null.** `name` is a *pattern* that may hold placeholders, so it is not yet a valid worktree name. `resolve` fills it and turns it into one |
| `orchestrator` | boolean. The `orchestrator` field of `POST /api/sessions` |
| `test` | boolean, the flag the started session gets |
| **`builtins`** | **string[]**, derived. The placeholders the bridge fills itself that this template uses, a subset of `branch`, `date`, `project` |
| **`asks`** | **string[]**, derived. Every other placeholder name in `prompt` or `worktree.name`, once each, in order of first appearance. These are the questions a client asks before `resolve` |
| `createdAt`, `updatedAt` | numbers, epoch ms |

Ordered newest `updatedAt` first. `?cwd=` narrows the list to the global templates and
the ones whose `project` applies to that directory. Without it, every template is
returned, which is what the desktop picker uses, grouped by project.

**Placeholders** are `{{name}}` with `name` a run of word characters (spaces inside
the braces are allowed). It is the same syntax snippets and schedule prompts use.
There is no escaping, no default value and no filter: anything that does not match is
plain text.

Stored in `templates.json` in the state directory, shared by every bridge on the
machine and merged on write, like drafts. Not in a project's `.tgxcode/`.

Also pushed as `templates-changed`, carrying this same payload, unfiltered.

### `GET /api/later`

Messages written now and delivered to a session that **already exists**, at a time you
picked. Where a draft is a `POST /api/sessions` held back, one of these is a
`POST /api/sessions/:id/send` held back.

```json
{
  "at": 1790086932143,
  "messages": [
    { "id": "fcaf1abd-2c91-4648-ae9a-895916fd4de6",
      "sessionId": "8ee90bfa-bfab-47d6-aba0-ba2482a2cc47",
      "cwd": "/home/dylan_hays/Other/claude-sessions",
      "projectName": "claude-sessions",
      "text": "You may now modify app data to get the screenshots.",
      "attachments": [],
      "model": null, "effort": null, "permissionMode": "bypassPermissions",
      "at": 1790112000000, "state": "pending", "late": false, "test": false,
      "createdAt": 1790086931954, "updatedAt": 1790086931954,
      "sentAt": null, "error": null, "kind": "message", "reason": null }
  ],
  "counts": { "total": 1, "pending": 1 }
}
```

**Read the section on `permissionMode` below before building a client for this.** It is
the field that decides whether the feature works at all, and the obvious default is the
one value that cannot.

| Field | Type |
|---|---|
| `id` | string, a UUID |
| `sessionId` | string — the session this will be delivered to. Always a session that existed when the message was written; a message whose session is later deleted is deleted with it |
| `cwd` | string — where that session was working when this was written. **Display only**: the delivery re-resolves the directory from the session itself, so a checkout that moved is a recorded failure rather than a message sent somewhere else |
| **`projectName`** | string — derived, not stored, exactly as on a draft |
| `text` | string. May be `""` when `attachments` is non-empty — a screenshot with nothing typed under it is a message |
| **`attachments`** | **array of objects**, `[{path, relPath, mediaType}]`, each of the last two a string or null; `[]` for most messages, at most 5. Files already written by the attachments route. Re-derived against the session's own directory at delivery, so one tidied away in the meantime is dropped rather than failing the message |
| **`model`** | **string or null.** `null` is `inherit`. Not `""` |
| **`effort`** | **string or null** — `low`, `medium`, `high`, `xhigh` or `max`, what `claude --effort` takes. `null` is `inherit`: no flag, so Claude's own `effortLevel` decides. Stored as written; an unknown level is dropped to `null` when it is delivered, not when it is saved. Absent on a row written before the field existed, which reads as `null` |
| **`permissionMode`** | string, one of the six in `POST /api/sessions/:id/send`, and **never absent** — see below |
| `at` | number, epoch ms — when it is due |
| **`state`** | string, one of `pending` · `delivering` · `sent` · `missed` · `failed`. `delivering` is a claim a tick holds and is normally seen only for a moment; a client should draw it as in-progress rather than as a state of its own |
| **`late`** | **boolean** — derived per request, and `true` only on a `pending` row that is now past its window. The window lives on the bridge, so a client cannot compute this; without it a chip would say "in −20 minutes" about a message that is never going to be delivered |
| `test` | boolean — **copied off the target session's own `test` flag** when the message was written, not chosen by the caller. It decides which bridge delivers the row; see below |
| `createdAt`, `updatedAt` | numbers, epoch ms. `createdAt` never moves |
| `sentAt` | **number or null**, epoch ms — when it was handed to the process. `null` until then |
| `error` | **string or null** — why it is `missed` or `failed`, in a sentence fit to show |
| **`kind`** | **string**, one of `message` · `wake` · `limit` · `autopilot`. `message` is a send-later written in a composer. `wake` is a **wake-up** a session set for itself with the `wake_me_up` tool; `limit` is one the bridge set because the session's turn ended on the usage limit; `autopilot` is one the bridge set because a pull request on autopilot moved (§*PR autopilot*). See *Wake-ups* below. Any other value, or the field absent (a row from before it existed), reads as `message` — so a bridge older than `autopilot` delivers such a row as a plain message, with the one-hour grace |
| **`reason`** | **string or null** — on a `wake`, the one line the session gave for it; on a `limit`, which limit (`"five-hour usage limit"`); on an `autopilot`, `"owner/name#N: checks failed, new review feedback"`. Always null on a `message` |

Ordered **soonest `at` first** — the order they will happen in, which is the order to
read them in. Delivered and missed rows keep their place in that order rather than
moving to an end.

`counts.pending` counts only `state: "pending"`, so it is what a badge should draw;
`counts.total` includes the week of history described under retention.

#### `permissionMode` is the feature, not a detail of it

A permission ask raised while **no client is attached to `/api/events`** is denied
immediately, and two denials stop the turn — see *Being connected is load-bearing*. A
message delivered at 02:00 therefore does not run unattended in `auto`; it stalls on the
first tool call and gives up, and the only sign is a session that did nothing in the
night.

So: **the mode is stored per message, is required on create, and is never defaulted at
delivery.** `web/app.js` offers `bypassPermissions` first and remembers the last choice.
A client that omits the field gets a `400` rather than a silent `auto`, which is the one
place this deliberately departs from `POST /api/sessions/:id/send`.

The mode is also applied on the way in: delivering with a model, effort or mode that differs
from the session's current one replaces the process, exactly as a `/send` with a changed
mode does. That is why the tick **waits for the session to be idle** in that case rather
than delivering behind the turn — replacing the process ends the turn in flight, and
killing a 2am turn to deliver a message meant to help it would be the worst thing this
could do. A message whose mode already matches is simply queued behind the turn.

#### Which bridge delivers, and when it gives up

**One hour of grace.** A message more than an hour past its time is marked `missed` and
**not delivered**, with a loud notification. That is far tighter than the schedule tick's
12-hour catch-up on purpose: a *session* started seven hours late is merely late, but an
*instruction* seven hours late is the wrong instruction, and this one arrives carrying
the permission to act on itself.

**The everyday bridge delivers real messages and a dev bridge delivers `test` ones**, the
same symmetric rule the schedule tick applies — but here the flag is not something a
caller sets. It is copied off the target session, so it says no more than "the bridge
that owns this session is the one that delivers to it". Unlike schedules this needs no
`TGXCODE_SCHEDULE_ON_DEV`: a scheduled message can only speak to a session that
already exists, so there is no unattended-agent-in-the-user's-checkout hazard for that
variable to guard.

**A message interrupted mid-delivery is marked `failed` and never retried.** If the
bridge stops between claiming a message and hearing back, the message may already be in
the transcript — `claude` writes its user entry at submission — so re-sending it would
re-run work that has already happened. The `error` says so.

**Retention.** `sent`, `missed` and `failed` rows are kept for **seven days** and then
dropped, and every row for a session goes when the session is deleted. So a client must
treat this list as something that shrinks underneath it.

#### Wake-ups

A row with `kind` `wake`, `limit` or `autopilot` is a **wake-up**: it resumes the same session, in the
same conversation, at `at`. They are rows in this same list — same chip, same cancel
(`DELETE /api/later/:id`), same `Send now` — and differ from a message in four ways a
client should know:

- **Never `missed`.** The one-hour grace does not apply; a wake-up is delivered however
  late it is, because "carry on" does not stop being true, and a limit wake that is late
  because the bridge was down is exactly the one that must still go. `late` is always
  `false` on one.
- **Delivered to the session as it is.** With a process up, the wake-up goes to it
  without changing its mode, model or effort, so it is **queued behind a running turn**
  rather than waiting for idle. `permissionMode`, `model` and `effort` on the row are what
  the session was running when it was set, and are used only to resume it when it has no
  process. Not chosen by any caller.
- **The text it arrives as.** A `wake` is delivered as
  `(TGXCode wake-up you set at 3:05 PM, for 3:50 PM — <reason>)`, a blank line, then
  `text`. A `limit` is delivered as its `text`, which is
  `The usage limit reset; carry on where you left off.` An `autopilot` is delivered as
  its `text`, which opens `(TGXCode PR autopilot: …)` — see §*PR autopilot*.
- **Removed once delivered**, never kept as `sent` — the transcript has it. So a wake-up
  leaves this list when it fires, and `later-changed` says so. A delivery that fails is
  kept as `failed`, like a message.

A **`limit`** wake is set when a turn ends with `lastResult.usageLimit` (§*`runner-status`*),
for **one minute after** that window's reset, one per session (a second limit stop moves
it). It is removed without being delivered when a later turn on that session finishes
without an error, when `quota.resumeAfterLimit` is turned off (§`PUT /api/prefs`), or —
at fire time as well as when it is set — when the session is an orchestrator, or a worker
of one, whose orchestrator is paused or has its usage cutoff on with auto-resume: that
flow resumes them itself. Such a removal files no notification.

An **`autopilot`** wake is set with `at` = now and is due at once. It is removed without
being delivered when its PR is turned off, stops, merges or closes before it goes (checked
again at fire time). `POST /api/sessions/:id/wake`'s list and cancel do not include it;
`DELETE /api/later/:id` does.

At most **3 pending `wake` rows per session** (`409` past that, from
`POST /api/sessions/:id/wake`), inside the 20-per-session ceiling below.

Also pushed as the `later-changed` SSE event, carrying this same payload.

### `GET /api/sessions/:id/wake`

→ `{wakes: [...]}` — this session's **pending** `wake` and `limit` rows, as
`GET /api/later` shapes them, soonest first. `[]` for an unknown id.

### `POST /api/sessions/:id/wake`

`{prompt, in?, at?, reason?}` → `{wake}`, the row as `GET /api/later` shapes it. What the
`wake_me_up` MCP tool calls; a client may call it too.

- `prompt` (string, required, at most 20000 characters) — the message the session is
  woken with; stored as `text`.
- **Exactly one of `in` and `at`.** `in` is a duration string: `"45m"`, `"2h"`,
  `"1h30m"`, `"90s"`, `"2 days"`; a bare number is minutes. `at` is a **local** date and
  time (`"2026-09-25T09:00"`), a clock time alone (`"17:30"`, `"5:30pm"`) meaning the
  next time the clock reads that, or a number of epoch ms. A date with no time is refused.
  The result must be at least a minute away and within 30 days.
- `reason` (string, optional, cut at 300 characters) — stored as `reason`.

The mode, model and effort are the session's current ones (its live process, else the
mode it was last seen in) and cannot be given. `test` is copied off the session.

`400` for a missing prompt or an unreadable, too-near or too-far time; `403`
(`{error, remote: true}`) for a remote caller when the session's mode is
`bypassPermissions` or `dontAsk`, the pair refused remotely everywhere else; `404` for an
unknown session; `409` past 3 pending wake-ups for this session.

### `POST /api/sessions/:id/resume-at-reset`

`{}` → `{wake}`. This is **Resume at reset**: the button under a turn that stopped on the
usage limit. It sets the session's one `limit` wake-up for a minute after the window
resets, the same row `quota.resumeAfterLimit` sets by itself, and replaces any it already
had, so pressing it twice gives one wake. The row carries **`manual: true`** (absent on
every other row), which means it is delivered even with `quota.resumeAfterLimit` off.
An automatic one is dropped at fire time when that setting is off.

The reset time comes from the turn's own `usageLimit.resetsAt`, else the latest reset among
the `rejected` windows of the account it runs on (`accounts` in `GET /api/quota`). Responses:
- `404` for an unknown session;
- `409 {error}` when the session's last turn (`runner.lastResult.usageLimit`, so only while
  this bridge holds its runner) did not stop on the limit, when no reset time is known, or
  when its orchestrator resumes it itself (`usageStop.autoResume`, or a paused orchestrator);
- the same `403` as `POST …/wake` for a remote caller on a `bypassPermissions`/`dontAsk` session.

It sends `later-changed`.

### `DELETE /api/sessions/:id/wake/:wakeId` and `DELETE /api/sessions/:id/wake`

→ `{ok: true, cancelled}` — cancel one of this session's pending wake-ups by id, or with
no id every one (`wake` and `limit`), `cancelled` being how many went. **Scoped to the
session**: an id belonging to another session is a `404`, not a cancel, so one session
cannot cancel another's. `DELETE /api/later/:id` cancels any row with no such check.

### `GET /api/sessions/:id/later`

→ `{messages: [...]}`, the same rows as above filtered to one session. Nothing else
differs; it exists so a conversation view does not have to hold the whole list.

`404` for an unknown session. An empty `messages` is the normal answer.

### `GET /api/snippets?cwd=<path>`

Canned messages, and the groups they are drawn in. What replaced the one hard-coded
LGTM button on the composer.

```json
{
  "at": 1787328400656,
  "snippets": [
    { "id": "seed-lgtm",
      "title": "LGTM",
      "body": "LGTM — take it from here and land it.\n\n- If this work is not on a pull request yet…",
      "hint": "open a PR for this work if there is not one, run the checks, and merge it once they pass",
      "trigger": "LGTM",
      "groupId": null,
      "params": [],
      "insert": "overwrite", "autoSubmit": true, "permissionMode": null,
      "pinned": true, "order": 0, "projects": [],
      "undeclared": [], "unused": [],
      "createdAt": 1787328400891, "updatedAt": 1787328400891 },
    { "id": "6b1f0e2c-6b8a-4f0e-9a1d-2c4b7e5a0f31",
      "title": "Review a branch",
      "body": "Review {{branch}} against main, and cap it at {{count}} findings.",
      "hint": null,
      "trigger": null,
      "groupId": "d4c0a1b2-77e3-4a55-8c19-0f2b6d3e91aa",
      "params": [
        { "name": "branch", "label": "Branch", "type": "text",
          "required": true, "default": null },
        { "name": "count", "label": "How many at most", "type": "integer",
          "required": false, "default": "5" }
      ],
      "insert": "cursor", "autoSubmit": false, "permissionMode": "plan",
      "pinned": false, "order": null,
      "projects": ["/home/dylan_hays/Other"],
      "undeclared": [], "unused": [],
      "createdAt": 1787328401276, "updatedAt": 1787328401276 }
  ],
  "groups": [
    { "id": "d4c0a1b2-77e3-4a55-8c19-0f2b6d3e91aa", "name": "Review",
      "accent": "#d0bcff", "order": 0,
      "createdAt": 1787328400891, "updatedAt": 1787328400891 }
  ],
  "counts": { "snippets": 2, "groups": 1, "pinned": 1 }
}
```

| Field | Type |
|---|---|
| `id` | string, a UUID — except for the shipped ones, whose ids are stable strings like `seed-lgtm` |
| `title` | string, non-empty, trimmed. What the row and the pinned button say |
| `body` | string, non-empty — **and not trimmed**, unlike a draft's `prompt`. An `insert` of `append` or `cursor` makes leading and trailing whitespace part of what the snippet means |
| `hint` | string or null — the sentence a pinned button shows on hover. Null means *use the first line of the body*, which is a guess; a hint is a decision |
| **`trigger`** | **string or null.** A word that, typed in a composer and followed by Tab, is replaced by this snippet's body at the cursor. Trimmed, **no whitespace**, at most **32** characters, and **unique case-insensitively** across snippets — so `LGTM` and `lgtm` cannot both exist. Matching is case-insensitive too. Expanding a trigger always inserts at the cursor and **never sends**, whatever `insert` and `autoSubmit` say; a snippet with `params` asks for them first, as any other use does. Uniqueness is enforced per bridge at write time, so two bridges can in principle leave two snippets holding one word — expand the first in display order. **May be absent from a row on disk** written by a build older than this field; it reads as `null` here, but see the note on older bridges below |
| `groupId` | string or null. Null is ungrouped, which is a place in the popover rather than a group with no name. **May name a group that is not in `groups`** — draw it ungrouped and leave the field alone; another bridge may be about to write that group, and it heals itself |
| `params` | array of `{name, label, type, required, default}`, possibly empty — see below |
| `insert` | `overwrite`, `append` or `cursor` — where the body lands in the compose box |
| `autoSubmit` | boolean. True sends it; false leaves it in the box |
| **`permissionMode`** | **string or null.** One of the six in `POST /api/sessions/:id/send`, or `null` for **inherit** — leave the mode selector exactly where the user left it. `null` is not `auto`: `auto` is a choice to *move* the selector. Only meaningful when `autoSubmit` is true, and kept regardless, so turning `autoSubmit` off and on again does not lose the mode |
| `pinned` | boolean — gets a button of its own in the composer toolbar, beside the snippets icon |
| **`order`** | **integer or null.** Null means *sort me alphabetically*, and sorts **after** everything carrying a number. Nulls are never interleaved with numbers: an explicit order is a decision and null is the absence of one |
| `projects` | array of absolute paths, already expanded, possibly empty. Empty is everywhere — see the matching rule below |
| **`undeclared`, `unused`** | **arrays of strings, derived rather than stored.** `undeclared` names the `{{placeholders}}` in `body` that no param declares; `unused` names the params nothing references. **Neither is an error** and no route refuses on either — they are here so an editor can say so quietly, computed on the bridge so three clients cannot disagree about what counts |
| `createdAt`, `updatedAt` | numbers, epoch ms. `createdAt` never moves |

A **param** is `{name, label, type, required, default}`.

| Field | Type |
|---|---|
| `name` | string matching `[A-Za-z_]\w*`, unique within the snippet. This is its identity: `{{name}}` in the body is what refers to it |
| `label` | string or null. Null means *use the name*, so a parameter is never an unlabelled box |
| `type` | `text`, `integer`, `decimal`, `date`, `time` or `datetime`. **The list is meant to grow**, so treat an unrecognised type as `text` rather than failing — that is what this bridge does with one, so a snippet written on a newer build stays editable on an older one |
| `required` | boolean — may not be left empty when the dialog is confirmed. A `default` only pre-fills, so the two do not cancel out: a required param with a default is one you can clear and must then refill |
| `default` | string or null, **untrimmed**. Always a string whatever the `type`, because the substitution is textual — an `integer` default is `"5"` |

A **group** is `{id, name, accent, order, createdAt, updatedAt}`. `accent` is a
`#rgb` or `#rrggbb` colour, or null. Strict, because of where it ends up: the client
sets it as a CSS custom property on the group's card, so anything looser would be a
declaration in the page's stylesheet rather than a colour.

**Placeholders are declared, not discovered.** `{{x}}` becomes a question only because
a param is named `x`; anything else is **left in the message verbatim**. That is
`fillPrompt`'s rule for schedules, down to the expression — `\{\{\s*(\w+)\s*\}\}` — and
it is there for the same reason: `{{` is not reserved punctuation in prose, and blanking
what nothing declares would quietly delete part of a message somebody wrote. A typo'd
`{{brnach}}` arriving in the session as itself is a bug you can see. An unanswered param
falls back to its `default` and then to the placeholder — **never to the empty string**.

**`projects` is a prefix match at a path boundary.** A snippet applies when the
composer's working directory *is* one of the listed paths or lies *underneath* one:
`/home/me/proj` matches `/home/me/proj/web` and does **not** match `/home/me/proj-old`,
which is a different repository sharing fourteen characters. Empty means everywhere.
Case-sensitive. Prefix rather than "the same project" deliberately: a project's root is
derived from git, and a filter built on that would change what the popover contains when
a directory stops being a repository. The cost is worktrees, which are siblings rather
than descendants and need their own entry.

`?cwd=` applies that filter here, for a client that would rather not implement it — but
`counts` is deliberately left whole, so a popover can say how many are hidden rather
than shortening its list in silence. **The `snippets-changed` event is never filtered**,
so a client that narrows its first load must narrow the event too, or its list widens
the moment anybody edits anything.

Ordered the way it should be drawn, and the bridge decides that so the popover, the
pinned strip and the editor cannot come to three answers: explicit `order` ascending,
then everything unnumbered alphabetically by title, then by id so a tie never depends on
where a row sat in the array. Two rows genuinely can share an `order` — the file is
hand-editable, and two bridges number independently.

**On first run the store seeds itself with `LGTM`**, the button this feature replaced,
pinned and set to send itself, with the trigger `LGTM`. The trigger arrived after
seeding did, and the seed rule below means it reaches **only stores seeded from then
on**: an existing `LGTM` row is never rewritten to add one — set it in the editor. Seeded **once ever**: the file records which shipped
snippets it has been offered, so deleting it is permanent and a later release adding a
second shipped snippet will not bring it back. Deleting
`~/.local/share/tgxcode/snippets.json` outright is how to get the shipped ones
again.

Global — not per-session and not per-project. `projects` is the only scoping and it
hides rather than partitions. That includes triggers: a client should expand only the
snippets it would show for the composer's directory.

**Older bridges and `trigger`.** The file is shared by every bridge on the machine, and
a bridge from before triggers drops the field from every row the next time it writes.
The document version was deliberately **not** bumped for it: an older bridge reads any
other version as an empty store and its next write would replace the whole file. A
bridge that knows about triggers always writes the key (`null` included), and when it
merges a newer row that lacks the key it keeps the trigger it holds. So a trigger can
read as `null` for a while after an older bridge writes, and comes back the next time
a newer bridge that still holds it saves anything.

Also pushed as the `snippets-changed` SSE event, which is how the UI reads it. That
event carries this same payload, so a client never has to come back here after the
first load.

### `GET /api/schedules`

Sessions that start on a clock — everything `POST /api/sessions` takes, plus a cron
expression and an optional gate, held and fired by the bridge itself.

```json
{
  "at": 1787669481083,
  "schedules": [
    { "id": "1e18868c-2a44-4e4b-9be7-f049c34e2072",
      "enabled": true,
      "title": "adversarial review",
      "cwd": "/home/dylan_hays/LTCDataPlus",
      "projectName": "LTCDataPlus",
      "prompt": "/adversarial-reviewer --diff {{range}}",
      "model": null, "effort": null, "permissionMode": "dontAsk", "test": false,
      "cron": "0 2 * * 2-6",
      "once": false,
      "cronText": "Tue–Sat at 2:00 AM",
      "cronForm": { "kind": "weekly", "days": [2, 3, 4, 5, 6], "hour": 2, "minute": 0 },
      "nextRunAt": 1787727600000,
      "spent": false,
      "gate": { "kind": "git-commits", "ref": "origin/main", "fetch": true },
      "reviewed": {}, "reviewedCount": 0, "reviewsInFlight": 0,
      "sweepSlotAt": null, "sweepUntil": null,
      "lastSlotAt": 1787641200000,
      "lastFiredAt": 1787641203115,
      "lastSessionId": "c7e384e8-1a5c-495f-b02c-7d48a7d63095",
      "lastOutcome": "CLEAN",
      "lastSkipReason": null,
      "lastError": null,
      "lastMarker": "c9e5dcd56a7031f2b0f8e4a1d9c7b6e5f4a3b2c1",
      "runs": 14,
      "createdBy": null,
      "createdAt": 1787328400891, "updatedAt": 1787641203118 }
  ],
  "counts": { "total": 1, "enabled": 1 }
}
```

**A schedule is a draft that is never consumed, plus a cron expression and a gate.**
The same create-call fields, validated the same way — so a client that can build the
drafts form can build this one with two fields added.

**`prompt` may contain placeholders, and they are filled at fire time, not stored
expanded.** `{{range}}` is the one that matters: it becomes `abc123def456..789abc012def`,
the commits that have landed since the previous run. Also `{{head}}`, `{{since}}`,
`{{count}}`, `{{ref}}` and `{{date}}` (ISO `YYYY-MM-DD`). A placeholder this list does not
name is **left in the text verbatim** rather than blanked — a prompt is prose, and `{{`
is not reserved punctuation in it. With no usable marker `{{range}}` narrows to
`<head>~1..<head>`, never to the whole history and never to an empty string.

**The prompt a scheduled session receives is not the stored `prompt`.** On top of the
placeholder substitution above, the bridge **appends a note telling the agent it is
running unattended** — that a schedule started the session rather than a person, that
no question it asks will be answered before it finishes, and that its findings belong
in the transcript. It is appended and never prepended, so the head of the stored
prompt is still the head of what was sent.

This applies to every scheduled run: the tick, the pull-request drain, and
`POST /api/schedules/:id/run`. "Run now" is included on purpose — that button exists
to produce a session identical to the one the clock produces.

A client showing "what will run" is therefore showing the stored text, which is the
right thing to show and edit; it is just not byte-for-byte what the session is sent.

| Field | Type |
|---|---|
| `id` | string, a UUID |
| `enabled` | boolean. `false` is paused, not deleted — it keeps its history and its marker, and is skipped by the tick. **The bridge itself clears this** on a `once` schedule whose slot has passed, so a client must treat it as something that changes underneath it rather than only in response to a `PATCH` |
| **`title`** | **string or null.** `null` means *derive it* — take the first line of `prompt`. Not an empty heading, not the string `"null"` |
| `cwd` | string — expanded and checked when it was saved, and **checked again at fire time**, so a directory that has since moved costs one run rather than being trusted from disk |
| **`projectName`** | string — derived, not stored. The same label the rail uses |
| `prompt` | string, non-empty, already trimmed. See placeholders above |
| **`model`** | **string or null.** `null` is `inherit`. Not `""` |
| **`effort`** | **string or null** — `low`, `medium`, `high`, `xhigh` or `max`, what `claude --effort` takes. `null` is `inherit`: no flag, so Claude's own `effortLevel` decides. Stored as written; an unknown level is dropped to `null` when it is delivered, not when it is saved. Absent on a row written before the field existed, which reads as `null` |
| `permissionMode` | string, one of the six in `POST /api/sessions/:id/send` |
| **`runtime`** | **string**, `"claude"` or `"codex"` — the CLI every run starts on. Never null; a row from before the field existed reads `"claude"`. A Codex run's verdict is read from its last `agentMessage`, as a Claude run's is from its last reply (see `lastOutcome`). Absent from an older bridge |
| **`account`** | **string or null** — the account every run starts on, as on a draft: `null` is the default at the time of each run. If the account is removed, each run fails and says so |
| `test` | boolean — the flag the started session will get |
| `cron` | string, **five space-separated fields in the bridge's local timezone**: minute hour day-of-month month day-of-week. `*`, `N`, `a-b`, `*/n` and comma lists. Day-of-week 0 and 7 are both Sunday. **No** names (`MON`), `@daily`, `L`, `#` or `?` — those are refused, not ignored. When day-of-month and day-of-week are both restricted, a day matching **either** fires, which is crontab(5)'s rule |
| **`once`** | **boolean.** `true` is a one-time schedule: cron has no year field, so the expression names a date (`0 17 29 8 *`) and this is what stops it coming round again next August. **It switches itself off the moment its slot passes** — `enabled` goes `false` whether the run happened or was missed. Pressing `POST /:id/run` does *not* spend it, because Run now does not touch `lastSlotAt`. A `once` on a repeating expression is accepted and coherent: it runs at the next slot and then stops. With an `open-prs` gate a spent one-time keeps a `sweepUntil` in the future for as long as its batch is still draining, so **`enabled: false` and an open window is a real, transient state** and not a contradiction — the row is finishing the slot that disabled it |
| **`cronText`** | **string or null** — derived. `cron` in English, e.g. `"Tue–Sat at 2:00 AM"`. Falls back to the raw expression for shapes it cannot phrase, so it is safe to render directly. `null` only if `cron` is unparseable, which a stored row cannot be. Reads the `once` flag: the same dated expression is `"once, on 29 August at 5:00 PM"` with it and `"29 August every year at 5:00 PM"` without |
| **`cronForm`** | **object** — derived, and the *same expression as controls* so a client can draw a schedule picker without parsing cron. A tagged union on `kind`, one of: `{kind: "minutes", every}` · `{kind: "hours", every, minute}` · `{kind: "daily", hour, minute}` · `{kind: "weekly", days, hour, minute}` (`days` is an **array of numbers**, 0=Sunday, ascending) · `{kind: "monthly", day, hour, minute}` · `{kind: "date", month, day, hour, minute}` (1-based `month`) · `{kind: "custom"}`. All values are numbers. **`custom` is a real answer, not an error** — it means no picker row represents this expression (`0 9,17 * * 1-5`, or the day-of-month/day-of-week OR) and a client should offer the raw text instead of approximating. `kind` is `"date"` whether or not `once` is set; the flag is what says which of the two it means. Never null for a stored row |
| **`nextRunAt`** | **number or null**, epoch ms — derived, computed per request. `null` when the schedule is paused **or** when the expression matches no future date (`0 0 30 2 *` parses and never fires). Those two are different states, and **`enabled` does not tell them apart on its own** — see `spent` below |
| **`spent`** | **boolean** — derived, computed per request. `true` when this schedule will not fire again. **This is the field that separates *paused* from *finished*,** and nothing else on the row does: the bridge clears `enabled` on a one-time schedule the moment its slot passes, so a spent row and one you paused by hand carry the same `enabled: false` and the same `nextRunAt: null`. Two ways to be `true`: an expression with no future date at all, which is `true` even while `enabled` is; and a `once` row the bridge switched off, which is `once && !enabled && lastSlotAt != null` — all three, because cron has no year field (so a `once` can sit on a repeating expression and have a real next slot until it has taken one) and because arming a spent one again resets its slot cursor rather than clearing it. `POST /:id/run` does not set it, since Run now leaves `lastSlotAt` alone. **A spent `once` with an `open-prs` gate can still be working** — see `sweepUntil` — so a client filing rows by lifecycle should check `reviewsInFlight` and the sweep window before it calls one finished |
| **`gate`** | **object or null**, and one of **two shapes** — `null` means fire every time the clock says so. `{kind: "git-commits", ref: string, fetch: boolean}` fires one session when `ref` has moved; `ref` is anything `git rev-parse` accepts and `fetch` defaults to `true`, fetching only that ref's remote, never `--all`, never tags. `{kind: "open-prs", includeDrafts: boolean, post: boolean}` fires **one session per open pull request** — see *The pull-request gate* below. Both booleans default to `true` |
| **`reviewed`** | **object** — the pull-request gate's marker, `{"<owner>/<name>#<number>": {sha, at, sessionId, outcome, posted, postError}}`. Empty `{}` for every other kind of schedule. **On the wire this is a TAIL, not the store**: the twenty most recent by `at`, with `reviewedCount` giving the real size. A client that treated it as complete would decide a pull request was unreviewed because it fell off the end |
| `reviewedCount` | number — how many entries the store actually holds |
| `reviewsInFlight` | number — reviews started and not yet finished. What a card says during a sweep |
| **`sweepSlotAt`, `sweepUntil`** | **number or null**, epoch ms. A pull-request slot does not do all its work at once: it opens a *window*, and the batch drains over the ticks that follow. These are that window. `null` on every other kind of schedule, and on a PR schedule that is not mid-sweep |
| **`lastSlotAt`** | **number or null**, epoch ms — the cron slot already satisfied. This, not `lastFiredAt`, is what makes firing idempotent; a client should treat it as bookkeeping rather than as "when it last ran" |
| **`lastFiredAt`** | **number or null**, epoch ms — when a session was actually started. `null` if it has never run. A slot that skipped does **not** move this |
| **`lastSessionId`** | **string or null** — the session the last run produced. Safe to link to; it may 404 briefly right after a run, for the reason `POST /api/sessions` gives |
| **`lastOutcome`** | **string or null** — how the last *run* ended: `"BLOCK"`, `"CONCERNS"`, `"CLEAN"`, `"error"`, or `"done"`. The first three are lifted from a `VERDICT:` line in the session's final message; `"done"` means it finished and said nothing of the sort, which is the ordinary case for most prompts and **not** a failure. `null` before the first run finishes |
| **`lastSkipReason`** | **string or null** — why the last slot passed *without* starting a session: `"nothing-new"` (the gate found no commits), `"missed"` (the slot was older than the 12-hour catch-up cap), `"error"`, `"rate-limited"`. `null` when the last slot did run. **A card that treats `null` here as "fine" and ignores the rest will show a broken schedule as healthy** |
| **`lastError`** | **string or null** — the message behind an `error` or `missed` skip |
| **`lastMarker`** | **string or null** — the full SHA reviewed up to, and the `since` half of `{{range}}`. **Seeded when the schedule is created**, so the first run covers what arrives afterwards rather than the repository's whole history. Advanced **only** when a session actually starts: a skip, a refusal or a failed spawn leaves it exactly where it was |
| `runs` | number — sessions actually started, ever. Skips do not count |
| **`createdBy`** | **object or null** — `{sessionId: string, title: string or null}`, the session that made this schedule through `POST /api/schedules` with `from` (the `schedule_session` agent tool). `null` for one made in the dialog. Set once, at create; `PATCH` never changes it. `title` is the session's title *when the schedule was made* and may since have changed — link by `sessionId` |
| `createdAt`, `updatedAt` | numbers, epoch ms. `createdAt` never moves |
| **`trigger`** | **object**, never null — what starts it. `{kind: "cron"}` is the clock, and every schedule made before this field existed reads that way. `{kind: "pr", …}` and `{kind: "api"}` are events — see *Event and API triggers* below for the full shape. **When `trigger.kind` is not `"cron"`, `cron` means nothing**: it is stored as `"0 0 31 2 *"` (31 February — it parses, so older bridges keep the row, and it never matches, so no clock fires it), `cronText` describes the trigger instead (`"when a pull request is opened or labelled in owner/name"`, `"when called through the API"`), `cronForm` is `null`, `nextRunAt` is `null` and `spent` is `false`. Absent from a bridge older than this field, which a client should read as `{kind: "cron"}` |
| **`lastDelivery`** | **object or null** — the newest event that reached the schedule, `{at: number (epoch ms), event: string, status: string, reason: string or null}`; the fields mean what they mean on a delivery (below). `null` for a schedule nothing has reached, which is every clock-only one. The full list is `GET /api/schedules/:id/deliveries` |

Ordered **newest `updatedAt` first**. Note that a *run* bumps `updatedAt`, so the order
moves on its own here in a way the drafts list's does not.

Test-flagged schedules are not filtered on the everyday bridge, for the reason drafts are
not. The flag decides what the session becomes, and — see below — which bridge may fire it.

**Only the everyday instance fires schedules.** Several bridges share `schedules.json` by
design, so a development bridge lists, edits and runs-on-demand but its tick does nothing.
With `TGXCODE_SCHEDULE_ON_DEV=1` a dev bridge fires schedules with `test: true`
and only those. A client cannot see which bridge it is talking to beyond `dev` in
`/api/health`, and should not need to.

Also pushed as the `schedules-changed` SSE event, carrying this same payload.

#### The pull-request gate

`{kind: "open-prs"}` is a different shape of schedule and the difference is worth
stating plainly: **a branch gate fires one session and a pull-request gate fires
one per pull request.**

A PR is due when its current head SHA is not the SHA in `reviewed`. Keyed on the
SHA and not on `updatedAt`, because `updatedAt` moves when somebody leaves a
comment — which would buy a full review session for a pull request whose code has
not changed.

**A slot opens a window rather than doing the work.** Twenty concurrent `claude`
processes is not a thing to do to a laptop at 2 AM, and the create limit would
refuse most of them, so the slot sets `sweepUntil` and the batch drains across the
ticks that follow — at most two starts per tick, at most three reviews in flight,
and never spending the last of the shared create budget (a sweep that did would
`429` the next Start *you* pressed). Anything still unreviewed when the window
closes is reported as `lastSkipReason: "sweep-expired"` with a count, never
dropped silently.

`{{range}}` for a PR run is `<mergeBase>..<head>`, computed per pull request.
Two dots and a merge base, both deliberate: two dots against the *tip* of the base
branch would include whatever other people landed on it since the branch diverged,
and three dots — right for `git diff`, and what GitHub's Files-changed tab shows —
means the *symmetric difference* to `git log`. The prompt is prose and the session
may reach for either command, so the range has to mean one thing to both. The base
comes from each PR's own `baseRefName`, which on these repositories is regularly
not `main`.

**What the bridge writes to GitHub when a review finishes**, if `gate.post` is
true and the schedule is not a `test` one:

- a review **comment** carrying the report, prefixed with the head SHA it was
  looking at so a re-review is legible in the timeline;
- one of `review-clean` / `review-concerns` / `review-blocked`, **and the other two
  removed** — a pull request wearing both `review-blocked` and `review-clean` is
  worse than one wearing neither. The labels are created on first use.

It is a *comment*, never an approval, and that is a constraint rather than a
choice: GitHub refuses to let an account approve its own pull request, and on this
machine every open PR is authored by the account `gh` is authenticated as.
`review-clean` is the "ready to merge" signal instead.

**A `test: true` schedule never posts.** A development bridge fires test schedules
on purpose and `gh` is the same credentials either way, so without that rule
testing this feature would comment on real pull requests. `posted` reads
`skipped-test` in that case. `gate.post: false` is the same switch for an ordinary
schedule that wants the reviews without writing anything.

`posted` on a reviewed entry is `null` before the turn ends, then one of `ok`,
`failed`, `skipped-test`, `seeded` (never reviewed — recorded at create time so
the first run does not review the whole backlog), or `interrupted` (the bridge
stopped mid-review; the findings are in the transcript and were never posted).
**A failed post never unwinds the entry** — the review is the artefact and posting
is delivery, so re-running a whole session to retry a comment would spend minutes
of quota re-deriving text that already exists. It raises a loud notification
instead.

**Reading the findings back.** The bridge keeps no copy of the review: the `reviewed`
entry's `sessionId` is the record, and the text is that session's final message.
`GET /api/pr-review` parses it, the `review` field on `GET /api/sessions/:id/prs` and
`GET /api/dashboard` summarises it, and `POST /api/pr-review/fix` starts a session on
the PR's branch to act on it. A PR this bridge did not review falls back to the PR
comment, read in the background.

#### Event and API triggers

A schedule can start on an event instead of a clock. **Each event is its own run**, and
the same event seen twice — a second pass, a second bridge, a retried call — starts
nothing the second time, because every event has an id and the delivery log refuses an
id it already holds.

The `trigger` field, by `kind`:

- **`{kind: "cron"}`** — the clock, as always.
- **`{kind: "api"}`** — `POST /api/schedules/:id/fire` starts a run. See that route.
- **`{kind: "pr", events: string[], repo: string or null, authors: string[], base: string or null, head: string or null, labels: string[], draft: boolean or null, titleContains: string or null, bodyContains: string or null}`** — a pull request changed.
  - `events` is a non-empty subset of `opened`, `ready_for_review` (draft → ready), `merged`, `labeled` (one event per label added) and `review_requested` (one per reviewer added). Sent as an array or a comma-separated string; always returned as an array, in that order.
  - `repo` is `owner/name`; `null` means the repository of the schedule's `cwd`, from its `origin`.
  - `authors` and `labels` match if any one matches, case-insensitively; empty means any. For a `labeled` event it is the label just added that must be in `labels`, not one the PR already wore.
  - `base` and `head` are branch names where `*` is a wildcard and nothing else is special.
  - `draft`: `true` only drafts, `false` only ready PRs, `null` either.
  - `titleContains` and `bodyContains` are case-insensitive substrings, at most 200 characters. The body costs one `gh pr view` per event that passed every other filter, so it is asked for last.
  - Refused with `400` on create or `PATCH`: an unknown kind or event, no events, a `repo` not shaped `owner/name`, a login that is not one, more than 20 authors or labels.

**PR events are eventually consistent: 20 seconds to 20 minutes.** There is no webhook.
The bridge's PR refresher (the same one behind `prs-changed`) already lists every
repository in play on a clock, and the difference between two successive lists of a
repository *is* the event stream. How soon a change is seen depends on how often that
repository is listed: about a minute when a session here is active on it, 20 seconds
just after a merge, and at worst the 20-minute idle floor. A repository a `pr` trigger
watches is listed even when no session is about it. Consequences a client should know:

- **The first list of a repository is a baseline**, not a burst of `opened`. Neither is
  a list after a failed one.
- **A change that comes and goes between two lists is never seen** — a label added and
  removed within the interval, say.
- `merged` is a PR that left the open list and that `gh pr view` then says is `MERGED`;
  one closed without merging is no event.
- Events found while the bridge was down are found on its first pass back. One whose PR
  was last updated more than 12 hours earlier is recorded as `stale` and not run, by the
  clock's catch-up rule.
- At most 100 open PRs per repository are listed, as for everything else here.

**Only the bridge that may fire a row records its events**, by the clock's rule: the
everyday bridge for ordinary rows, and a dev bridge with `TGXCODE_SCHEDULE_ON_DEV=1` for
`test` rows only. A bridge that may not fire a row records nothing for it, since its
record would be the dedup that stopped the right bridge running the event. **A `test`
row never fires on the everyday bridge**, from an event or from `/fire`.

**The event's data reaches the agent as data.** The prompt a triggered run is sent is,
in order: the stored `prompt` with placeholders filled **only from values that cannot
carry an instruction** — `{{pr}}`, `{{prUrl}}` (a github.com URL), `{{repo}}`,
`{{prBranch}}`/`{{prBase}}`/`{{ref}}` (only if plainly a branch name, else empty),
`{{prAuthor}}` (only if a login), `{{head}}` — while `{{prTitle}}` becomes "(the title
is in the event data below)"; then a note in the bridge's words saying what happened
and that the block that follows is data, naming the block's nonce; then the block — the
PR title, the label or reviewer added, and the description, or the API caller's text —
between `<<<GITHUB DATA <nonce> BEGIN>>>` / `<<<EXTERNAL DATA <nonce> BEGIN>>>` markers,
every line quoted with `> `, anything shaped like a marker defanged to `‹‹‹`/`›››`, and
every `@` that would read as a file mention (start of text, or after whitespace) turned
into a fullwidth `＠`, because `claude` expands `@path` even inside a quote. Capped at
about 6 KB. The unattended note comes last, as on every scheduled run.

**An event run never writes to GitHub from the bridge.** Unlike the `open-prs` gate it
posts no comment and sets no label; what the agent does is the prompt's business.

#### Deliveries

Every event that reached a schedule, fired or not, is a **delivery**:

| Field | Type |
|---|---|
| `id` | string — the event id. `pr:<owner>/<name>#<n>:opened` and `…:merged` (once in a PR's life); `…:labeled:<label>@<updatedAt>`, `…:review_requested:<login>@<updatedAt>` and `…:ready_for_review@<updatedAt>`, so a label taken off and put back is a new event; `api:<eventId>`, or `api:<uuid>` when the caller sent none |
| `at` | number, epoch ms — when the bridge saw it |
| `source` | `"pr"` or `"api"` |
| `event` | string — one of the five PR events, or `"api"` |
| **`subject`** | **object** — for `pr`: `{repo, number, url, title, author, branch, base, headSha, draft, label, reviewer}`, strings or null except `number` (number) and `draft` (boolean); for `api`: `{text}`, what the caller sent (`""` for nothing). **`title`, `label` and `text` are untrusted text from somebody else**: render them escaped, never as markup |
| **`status`** | **string** — `pending` (recorded, waiting for the create budget), `starting`, `fired`, `skipped`, `failed` |
| **`reason`** | **string or null** — why it did not fire: `filtered` (a filter refused it; `detail` says which), `disabled` (the schedule was paused), `stale`, `expired` (pending for more than 12 hours), `interrupted` (the bridge stopped while it was `starting`; it is not re-run), `rate-limited`, `error`. `null` when it fired |
| `detail` | string or null — a sentence, e.g. `"author mallory is not one of alice, bob"` |
| `sessionId` | string or null — the session it started |
| `firedAt` | number or null, epoch ms |

An event whose type the trigger does not listen for, or from another repository, is not
that schedule's business and is **not** recorded. At most three runs start per schedule
per pass, and none while the shared create limit is near its end; the rest stay
`pending` and the schedule tick (30 s) starts them. The log keeps 100 per schedule.

### `GET /api/schedules/:id/deliveries`

`→ {id, trigger, deliveries[]}`, newest `at` first, the shape above. `404` for an unknown
id. Not part of the `schedules-changed` payload, which carries `lastDelivery` only:
refetch on that event while the list is showing.

### `POST /api/schedules/:id/fire`

`{text?: string, eventId?: string}` → `{sessionId, delivery}`. Start a run of an
`api`-triggered schedule now, as an event.

- **`text`** is at most 4000 characters and reaches the agent only inside the wrapped
  block described under *Event and API triggers*. Absent is `""`.
- **`eventId`** is an idempotency key, 1–128 characters. A second call with the same key
  starts nothing and answers **`200 {duplicate: true, delivery}`** with the first call's
  delivery, `sessionId` included. Without one, every call is its own event.

Not Run now under another name: Run now skips the gate and is a press; this is recorded
as a delivery, deduped, and obeys the clock's rule about which bridge may fire the row.
It does not skip the permission-mode refusal or the create limit.

Refusals:

- `404` unknown id.
- `409 {error, reason: "not-api"}` when `trigger.kind` is not `"api"`.
- `409 {error, reason: "wrong-bridge"}` when this bridge may not fire the row: a `test`
  row on the everyday bridge, an ordinary row on a dev bridge, or any row on a dev bridge
  without `TGXCODE_SCHEDULE_ON_DEV=1`. Nothing is recorded.
- `409 {error, delivery}` when the schedule is paused; recorded as `skipped`/`disabled`.
- `400` for a `text` that is not a string or is too long, or a bad `eventId`; also when
  the run could not start (a directory that no longer resolves), with `delivery`
  recorded as `failed`.
- `403 {error, remote: true, delivery}` for a schedule in a mode a remote caller may not
  start (`bypassPermissions`, `dontAsk`) — the rule `/run` applies. See docs/remote.md.
- `429` past the create limit. **Not recorded**, so a retry may reuse the `eventId`.

### `GET /api/schedules/describe?cron=<expr>&once=1`

What an expression means, without saving anything. This is where a "runs Tue–Sat at
2:00 AM" line under an input box comes from — **do not ship a second cron parser in a
client**, or it will eventually disagree with the one that actually fires.

```json
{ "cron": "0 2 * * 2-6",
  "text": "Tue–Sat at 2:00 AM",
  "form": { "kind": "weekly", "days": [2, 3, 4, 5, 6], "hour": 2, "minute": 0 },
  "next": 1787727600000 }
```

`once=1` is optional and says the caller is asking about a *one-time* schedule, which
changes `text` and nothing else — a dated expression means two different things with
the flag and without it, and this route has no row to read it off. Any other value,
including its absence, is `false`.

`form` is the same tagged union as `cronForm` on a schedule, documented under
`GET /api/schedules` — the expression as controls. **Composing cron in a client is
fine; parsing it is what this route is for.** A picker builds five fields out of
numbers it already has, which cannot misread anything; going the other way — deciding
that `0 0-6/2 * * *` is or is not "every 2 hours" — is the judgement that has to match
the process that fires. So: compose on the way out, and read `form` on the way back in.

`text` is never null here. `next` is a number or `null`, and `null` is a real answer:
the expression parses and matches no future date. `400` with `{error}` for anything
`cron` cannot parse, and that message is written to be shown to a person.

### `GET /api/dashboard?refresh=1`

What is still in flight: work written to disk but not committed, and pull requests
that are open but not merged. A different question from the session list — a worktree
with eleven modified files and no commit does not show up as activity, which is
exactly why it gets lost.

```json
{ "ready": true, "checkedAt": "2026-08-21T…Z", "dirty": 3, "open": 2,
  "gh": { "ok": true, "repos": 4, "error": null },
  "projects": [ { "cwd": "…", "name": "claude-sessions", "repo": "owner/repo",
                  "dirty": 2, "open": 1, "workspaces": [ … ] } ] }
```

A workspace is `{dir, kind, name, git, prs[], sessions[], moreSessions, lastTs}`.
`kind` is `checkout`, `worktree`, or `gone` — a row that exists only because a
transcript named a still-open PR whose directory has since been removed, in which case
`dir` is null. `git` is either `{ok: false, reason}` (`not-a-repo`, `left-behind`,
`status-failed`, `gone`) or a parsed `git status`: `{ok: true, branch, upstream, ahead,
behind, staged, unstaged, untracked, conflicts, files, dirty, detached, sample[]}`,
where `sample` is up to ten `{path, status}` entries — enough to recognise the change,
not a whole `git status`.

`prs[]` are the whole `pulls.js` record, plus `matched` — `"branch"` (the workspace
has that branch checked out) or `"session"` (only a transcript connects them) — plus
the resolved `status` and `label` that `GET /api/sessions/:id/prs` documents, from
the same `resolveStatus`, plus the same `review` summary (object or null) and the same
`autopilot` summary (object or null). Those two are the ones to draw from: this route used to
carry the raw record alone, so a client had to invent its own reading of `draft` and
`reviewDecision`, and `web/app.js` did — with the result that a merged PR, one
conflicting with its base and one with a failing build all rendered identically
while the other two surfaces showed three different glyphs. `detail` is **not**
here; ask `GET /api/sessions/:id/prs` if you want the tooltip lines.

The record, field by field — it was documented by reference before, which is the
"write the type, not the field name" mistake this document is supposed to avoid:

| Field | Type |
|---|---|
| `number` | number |
| `title`, `url` | strings |
| `branch` | string — the **head** ref name |
| **`headSha`** | **string or null** — the head commit. What a scheduled review keys "have I seen this pull request as it stands" on; `updatedAt` cannot serve, because a comment moves it |
| **`base`** | **string or null** — the base ref name, and on these repositories regularly **not** `main`: pull requests here stack, so one may target another branch's worktree. A diff computed against a fixed ref would attribute somebody else's commits to the PR |
| **`labels`** | **array of strings** — names only. gh returns objects; the id is a node id nothing here can use, and the full array would be hundreds of bytes per PR on a payload carrying a hundred of them |
| **`reviewRequests`** | **array of strings** — who has been asked to review: a user's login or a team's slug. `[]` for none, and on a record cached before the field existed it may be **absent**, which reads the same. Schedule triggers diff it between two lists to see `review_requested` |
| `draft` | boolean |
| **`reviewDecision`** | **string or null** — `"APPROVED"`, `"CHANGES_REQUESTED"`, `"REVIEW_REQUIRED"`, or null for none |
| `author` | string or null — a login, falling back to a display name |
| `createdAt`, `updatedAt` | ISO strings or null |
| `state` | string — `"OPEN"`, `"MERGED"`, `"CLOSED"` |
| `mergeable` | string — `"MERGEABLE"`, `"CONFLICTING"`, `"UNKNOWN"`. `UNKNOWN` says nothing, deliberately |
| **`mergeableStale`** | **boolean, or absent** — `true` when GitHub answered `UNKNOWN` and `mergeable` is the previous answer carried over, because head and base have not moved since. Absent (not `false`) on a fresh answer. A carried `CONFLICTING` still resolves `status` to `conflicting`; the bridge re-lists the repository within about 30 seconds until a fresh answer replaces it |
| **`checks`** | **object or null** — `{total, failed, pending, passed}`. **`null` means the repository has no CI**, which is not the same as zero of everything, and a client that renders it as "0 checks passed" is saying something untrue |
| `repo` | string — `owner/name` |
| **`status`**, **`label`** | **strings** — the resolved one-word status and its wording, exactly as `GET /api/sessions/:id/prs` defines them |

**A failed `gh` no longer empties the list.** The store keeps the pull requests it
last read successfully and reports the error beside them, so a hiccup no longer
looks like "nothing is open" — which used to last a full minute, and was a blank
panel for a reader and a trap for anything deciding what to act on. `gh.ok` is still
the field to check before concluding anything from an empty `prs`.

`sessions[]` are chips — `{sessionId, title, lastTs, userMessages,
active}` — capped at six per workspace with `moreSessions` counting the rest, and
carrying the same narrow `runner` as `GET /api/sessions` (six fields plus `runtime` and
`capabilities`) where one is live.
A chip carries **no `schedule`**, so a client cannot tell a scheduled run from any
other here; its `title` is still the composed one, so the schedule's name and the date
it ran are in the text even though the field is not there to group on.

Only unfinished rows survive: a workspace with a clean tree and no open PR is dropped,
and so is a project left with no workspaces. `gh` fails once for everything rather than
per repository, because they all fail the same way — `gh` missing, or a login that
expired.

**This route shells out to `git`, so it is slow and it is cached** — working trees
for 15s. It no longer shells out to `gh` at all: pull requests come from the store
described under `GET /api/prs`.

`?refresh=1` drops the working-tree cache *and* forces a pass of the PR refresher,
awaiting it — so it is the slowest thing here and the only way to make the bridge
ask GitHub out of turn. It is a button, not a poll. A client that wants to know when
PRs move should listen for `prs-changed` instead.

### `GET /api/notifications?scope=&type=&sessionId=&limit=`

Everything that reached out to you, after the fact. It exists because `broadcast()`
has no replay buffer and Windows' own notification centre swallows toasts, so
"something pinged me and I have no idea what" had no answer.

The envelope is
`{ notifications: [row], unread: number, read: {all, sessions} }`, newest row first.

A row is:

```json
{ "id": "1786722343125-a1b2c3d4", "at": 1786722343125, "type": "permission",
  "sessionId": "…", "title": "Rename the runner", "project": "claude-sessions",
  "cwd": "…", "summary": "Bash: npm test", "detail": "…", "loud": true,
  "requestId": "…", "outcome": null, "outcomeAt": null, "anchorId": "…",
  "notify": "background", "routed": null, "read": false }
```

`notify` (`"never"` | `"background"` | `"always"`, or null on a row no category covers
and on rows filed before it existed) is the level the row was filed under
(§*Notification levels*). `routed` is `"orchestrator"` on a worker's turn that went to
its orchestrator's inbox instead of to you (`notifications.workerTurns`), else null. A
row at `never` is filed **not `loud`**: History's Notable view, the badge and push all
leave it out.

`type` is one of `permission`, `plan`, `question`, `finished`, `failed`, `stalled`, `agent-done`,
`peer-message`, `handoff`, `schedule-findings`, `schedule-failed`, `schedule-missed`,
`later-failed`, `later-missed`, `budget` (a session passed its budget and was stopped,
§*Budgets*; in the `failures` category, so loud unless that or its project is muted), `external` (posted with `POST /api/notify`; always loud,
`sessionId` often null), `requested` (a notification the user asked an agent to send,
§*Requested notifications*; always loud at `notify: "always"`, never routed, and
`title` is the **agent's** title, not the session's, with `summary` its message).
Treat an unknown `type` as a plain row.
`summary` is clipped to 200 characters and `detail` to 400.

**`sessionId` may be `null`, and it is on two of the three schedule types.** Every row
used to be about a session, so a client could treat `sessionId` as always present and
`title` as always the session's. A schedule can fail *without* producing a session — a
missed slot, a ref it could not resolve, a working directory that has moved — and those
are exactly the rows worth raising. On such a row `title` is the schedule's name and
there is nothing to navigate to, so **a client that links the whole row to
`/api/sessions/<sessionId>` must check for `null` first**. `schedule-findings` does
carry one; the other two do not.

**The two `later-` types always carry one**, and that is not an accident of this
implementation: a scheduled message is written against a session that exists, so there
is always somewhere for the row to open. `title` on those is the *session's* title, not
a schedule's. `later-missed` means the bridge was not running when the message was due
and more than an hour had passed by the time it could be; `later-failed` means a
delivery was attempted and did not land, or was interrupted mid-flight. In every case
the message survives in `GET /api/later` with its `error` set, so nothing anybody wrote
is lost.
`outcome` and `outcomeAt` are filled in later, on the row that already exists, when an
ask is answered — so a row is mutable and a client holding one should patch it rather
than assume it is final. `anchorId` is a `toolUseId` where there is one, so a client
can scroll the transcript to what the notification was about. `requestId` is set for
the three ask types only.

**`read` is not stored on the row — it is computed for you.** A row records one thing
that happened; whether it is still news is a question about the reader, and the answer
is kept as a watermark per conversation. It is stamped on the response so that a
client rendering a list does not have to reimplement the comparison. `read` on the
envelope is that state itself — `{all: number, sessions: {sessionId: number}}`, all of
them epoch milliseconds — and the rule is
`read = row.at <= max(all, sessions[row.sessionId] ?? 0)`.

**`loud` means "this cleared the bar for interrupting somebody", not "a toast appeared
on your screen"** — the bridge cannot know whether you were looking straight at that
session, which is the one thing the page knows and it does not. `?scope=notable` (the
default) returns only the loud rows; `?scope=all` also returns the quiet ones — a
six-second turn, a subagent finishing — which nothing ever notified about but which
answer "what has been going on". `limit` defaults to 200 and is capped at 1000. Test
sessions are included on a dev bridge only, same rule as `GET /api/sessions`.

**`unread` counts the whole log, not the page.** It is the number of `loud` rows that
are not `read`, across every row the bridge holds — so a client can render the badge
from it directly rather than counting the rows it happened to fetch, which is what the
desktop UI used to do and why the badge quietly stopped being true past 300 rows.

`DELETE /api/notifications` empties the log and broadcasts `notifications-cleared`.
There is no per-row delete. It does not touch the read watermarks, and does not need
to: with no rows left there is nothing for them to apply to.

### `POST /api/notifications/read`

Mark rows read. Two gestures, and the body says which:

```json
{ "all": true }              // I have seen everything up to now
{ "sessionId": "…" }         // I have seen this conversation up to now
```

Returns `{ok: true, moved: bool, unread: number, read: {all, sessions}}`. **`moved`
is whether `unread` changed, not whether a watermark did** — repeating the call
advances the timestamp every time and that means nothing, whereas a loud row going
from unread to read is the only thing another client would have to repaint for. Every
navigation in the desktop UI posts a `sessionId` and most of them have nothing to
clear. Sending neither key is a `400`; it is not a third gesture.

**Watermarks are monotonic and never move backwards.** Re-opening a chat you were in
an hour ago cannot un-read the rows filed since, and two clients racing cannot undo
each other. A `sessionId` watermark covers that conversation only; `all` is a floor
under every conversation, including ones with no watermark of their own.

Allowed from a phone, unlike most write routes — see `docs/remote.md`. Marking
something read is the whole point of having History on a second device, and the worst
a hostile caller could do with it is clear a badge.

A move broadcasts `notification-read`. Nothing is broadcast when `moved` is false.

History is kept in `~/.local/share/tgxcode/notifications.jsonl`, appended a
line at a time so that two bridges writing at once interleave instead of clobbering,
and pruned to 1000 rows or 14 days, whichever bites first. The watermarks live beside
it in `notification-reads.json`, which is rewritten whole — safe there, where it would
not be for the log, because the file is merged in before it is replaced and the later
of two timestamps always wins. Watermarks older than the log's own 14 days are dropped
on load; every surviving row is newer than one of those, so it could not have applied.

A `{sessionId}` mark also clears that conversation's **unread turn** (below), and sends
`attention` if the lists moved.

### Unread turns

A session is **unread** when its newest `finished` or `failed` row is newer than its
`sessions` watermark, or when it was marked unread after that watermark. The rail draws a
dot, and it is the second half of `GET /api/attention`. **Shared through the bridge,
not per client**, so a turn read on the phone is read on the desktop and the reverse.
Rules a client should know:
- **Short turns count.** Unread is not loud: a six-second turn nobody was notified about
  is still something you have not seen.
- **Opening History (`{all: true}`) does not clear it.** Only the conversation's own
  `{sessionId}` mark does. Seeing a list of what happened is not reading it.
- **A worker turn routed to its orchestrator (`routed`) is never unread.** The
  orchestrator is its reader.
- **The first start does not light up history.** `notification-reads.json` gains
  `turnsFrom`, set on the first load that knows about unread turns (the earliest wins in
  a merge between bridges). Turns before it are read.
- `DELETE /api/notifications` empties the rows the state is made from, so it clears every
  dot. Marks made with Mark unread survive it.
- **Snooze does not touch it.** A snoozed session (`snoozed` on the summary) can be unread
  and stays in `unread`. The desktop keeps its dot but leaves it out of Next needing you
  until the snooze ends, because a snooze says "not now". Its asks are walked as usual, and
  an ask wakes the snooze anyway.

The desktop marks the session on screen read when a turn lands on it in a focused window,
and when the window regains focus.

### `POST /api/notifications/unread`

`{sessionId}` → `{ok: true, moved: boolean, attention: <GET /api/attention>}`. **Mark
unread**: the conversation reads as unread until it is next opened (a `{sessionId}` read
mark later than this one). Stored as `unreadMarks[sessionId] = at` in
`notification-reads.json`, a value that only rises, so it survives the max-wins merge
between bridges where moving the watermark back would not. `moved` is false when
it was already marked. `400` without a `sessionId`, `404` for an unknown session. It sends
`attention`. **Allowed from a phone**, like `/read`. It does not touch the History badge,
which counts rows, not conversations.

A session with a pending ask is listed under `asks` rather than `unread`, so marking one
unread shows no dot until the ask is answered.

### `GET /api/attention`

Who is waiting on you (`bridge/attention.js`). These are the lists the desktop's Next
needing you (`Alt+N`) walks and its rail dots are drawn from:

```
{ at: number,                                  // epoch ms
  asks:   [ { sessionId: string,
              kind: "tool" | "plan" | "question" | "elicitation" | "sudo" | "secret" | "secret-use" | "project",
              since: number } ],               // epoch ms the ask was raised
  unread: [ { sessionId: string, at: number } ] }   // epoch ms of the turn, or of the Mark unread
```

- **`asks`**: one entry per session, its oldest pending ask, **oldest first**. Includes
  asks of orchestrator workers (they still reach you). Assembled from the live runners'
  `pendingPermission`, plus sudo, secret, secret-use and project asks, so a session whose ask was raised before
  this bridge adopted it shows up as soon as the runner is adopted.
- **`unread`**: sessions with an unread turn or a Mark unread (§*Unread turns*), **oldest
  first**, excluding any already in `asks`.
- Deleted sessions are left out. Test sessions are left out except on a dev bridge, the
  `GET /api/sessions` rule.
- Computed per request from the log, the watermarks and the runners. There is no store
  of its own. **Readable from a phone.**

The **`attention`** event carries the same body, debounced (≈150 ms) and sent only when
`asks` or `unread` changed. It fires on a turn filed, an ask raised or resolved (any
kind), a `{sessionId}` read mark and a Mark unread. It is not sent on reconnect, so
fetch the route when the stream opens.

### Notification levels

Every event that can notify carries **`notify`**: `"never"` | `"background"` |
`"always"`. These are `turn-complete` (plus `routed`), `permission-request`, `sudo-ask`,
`secret-ask`, `secret-use-ask`, `project-ask`, `send-failed` and `runner-stalled`. The bridge works the level out from
`notifications` in the settings (§`PUT /api/prefs`): the category, a muted project, a
routed worker turn. The client does the half only it can do:
- **`never`**: no toast, no sound. The card, the rail and History still show it.
- **`background`**: today's rule for the event. A finished turn past 30 s; a failure
  always; an ask, stall or failed send unless that session is on screen in a focused
  window.
- **`always`**: even when watching, and even a short turn.

**A `requested` row is the exception to all of this**: it is filed at `always`
whatever the categories, `mutedProjects` or `workerTurns` say, because the user asked
for it. Its only off switches are its own (§*Requested notifications*).

An event without `notify` comes from an older bridge: treat it as `background`. The log
row's `loud` follows the same level (`never` is never loud; a `background` turn is loud
past 30 s; `always` is always loud), and **push sends only loud rows**, so the phone
follows the categories without rules of its own.

### `GET /api/digest?since=<ms>`

What happened since a moment **the caller** names — the desktop's "while you were
away" card, and the same question a phone asks when it comes back to the
foreground. The bridge keeps nothing per client: `since` is when *you* stopped
looking, which only the client knows. Every input is a store the bridge persists
(the notification log, schedules, orchestrator inboxes, the PR cache, transcripts),
so the answer is the same before and after a bridge restart.

**`since`** is required: an integer, epoch **milliseconds**. `400` if it is missing
or not an integer, if it is in the future, or if it is older than the notification
log keeps (14 days) — that response also carries `oldest` (epoch ms), the earliest
`since` that would be accepted. Refused rather than clamped, so a client bug does not
quietly turn into "the last fortnight". Open to a remote caller, like
`GET /api/notifications`. Test sessions are included only on a dev bridge, by the
same rule.

```
{ since: number, now: number, total: number,
  counts: { waiting, failed, finished, prs, schedules, suggestions, reports },   // numbers
  waiting: […], failed: […], finished: […], prs: […],
  schedules: […], suggestions: […], reports: […] }
```

Each list is **newest first and capped at 50**; `counts` are the totals *before* the
cap, so `counts.finished - finished.length` is how many were left out. `total` is the
sum of `counts`. All times are epoch ms unless the field says ISO.

| Group | Item shape | |
|---|---|---|
| `waiting` | `{sessionId, title: string\|null, project: string\|null, kind: "tool"\|"plan"\|"question"\|"sudo"\|"secret"\|"secret-use"\|"project", tool: string\|null, requestId: string\|null, askedAt: number\|null}` | **Live, not "since"**: every ask pending *now*, whenever it was raised. An ask raised and answered while you were away is not here; one raised before you left still is. Answer it with `POST /api/sessions/:id/permission` (a `"sudo"` row: §*Approving sudo*, and watch `sudo-resolved`; a `"secret"` row: §*Secrets*, and watch `secret-resolved`; a `"project"` row: §*New projects*, and watch `project-resolved`); watch `permission-resolved` and `runner-status` to drop a row the moment it is answered elsewhere |
| `failed` | `{id, sessionId: string\|null, title, project: string\|null, type, summary: string\|null, at, anchorId: string\|null}` | Notification rows of type `failed`, `stalled`, `schedule-failed`, `schedule-missed`, `later-failed`, `later-missed`. `id` and `anchorId` are the notification row's, so a client can open it exactly as it opens a History row. **`sessionId` may be null** (a schedule that never produced a session) |
| `finished` | `{sessionId, title, project: string\|null, turns: number, lastAt: number, standing: {text, source: "model"\|"extract", at}\|null}` | `finished` notification rows grouped **one entry per session**; `turns` is how many, `lastAt` the newest. `standing` is the session's current standing line, as on `/api/sessions` rows. A finish re-emitted by a bridge adopting a turn after a restart (two within 5 s) is counted once |
| `prs` | `{repo, number, url, title: string\|null, change: "opened"\|"merged"\|"closed", at: number, approx: boolean}` | From the PR cache, so only repositories some session has touched. `opened` is GitHub's `createdAt`. For `merged`/`closed`, `at` is GitHub's `mergedAt`/`closedAt` when the cache has it; otherwise it is **when this bridge noticed** the PR had settled, and `approx` is `true` — draw that as approximate, it can be well after the fact |
| `schedules` | `{id, title, lastFiredAt: number, lastSessionId: string\|null, lastOutcome: string\|null, lastError: string\|null, runs: number, findings: string\|null}` | Schedules whose **last** run fired since `since`; a schedule that fired twice appears once. `findings` is the summary of a `schedule-findings` row for that run, when a review found something |
| `suggestions` | `{sessionId, id, title: string\|null, ts: string (ISO), status: "open"\|"started"\|"dismissed"\|"completed", from: string\|null}` | Follow-ups filed with `suggest_session` since `since`. `id` is the tool-use id, as in `GET /api/suggestions`; `from` the title of the session that filed it |
| `reports` | `{orchestratorId, orchestratorTitle: string\|null, workerId, workerTitle: string\|null, kind: "question"\|"update"\|"done", text, at}` | Worker `report_to_orchestrator` items from every orchestrator's inbox. Turn-end, ask and note items are left out — those are in the other groups |

A client that wants a card only when there is something to say checks `total`.

### `GET /api/suggestions?session=&project=&status=&ready=&q=&limit=`

`{ suggestions: [task], ready: bool }`, newest first. A task is

```json
{
  "id": "toolu_…", "kind": "suggestion", "sessionId": "…",
  "ts": "2026-08-19T15:53:51.009Z",
  "title": "Task persistence", "why": "…", "prompt": "…", "cwd": "/home/…",
  "acceptance": ["npm test passes"], "blockedBy": ["toolu_…"],
  "status": "open", "startedId": null, "via": null, "note": null, "at": 0,
  "blockers": [{ "task": "…:toolu_…", "title": "Add the schema",
                 "status": "completed", "note": "https://github.com/…/pull/7" }],
  "waitingOn": [], "blocked": false, "cycle": null,
  "archived": false,
  "session": { "title": "…", "projectName": "claude-sessions",
               "projectCwd": "/home/…", "worktree": null, "test": false }
}
```

Everything down to `blockedBy` is the offer, and is exactly what the `suggestion` event
carries — same fields, same parse, so a client can draw a row and an event with
one code path. Everything below it is the join: `status` is `open`, `started`,
`completed` or `dismissed`, with `startedId`, `via`, `note` and `at` meaningful only
for a decision that was actually taken. `?status=` filters on it and takes a
comma-separated list (`?status=open,started`); an unknown value is a 400 naming the
four.

- `startedId` is a string or null. It is the session doing the work, and it is kept
  when a started task is marked `completed`. With `via: "subagent"` it is the session
  that *claimed* the task and ran it inside itself, not a session of its own.
- `via` is `"session"`, `"subagent"` or null. Null covers a dismissal, and a task
  started by a bridge from before this field existed.
- `note` is a string of up to 500 characters, or null. On a completion it usually
  holds a pull request URL. It came from an agent, so show it as text, and make it
  a link only if the whole note is a URL.

**Dependencies.** An agent files the tasks a task waits on in `blockedBy` and what
"done" means in `acceptance`, as arguments of its `suggest_session` call. They
live in the transcript with the prompt; nothing new is stored. What each one is
waiting on is worked out when this list is read, over **every** task — including
ones in archived, test or temp sessions and ones the query filters out — so a
filtered page still answers for its blockers.

- `acceptance` is `string[]`, up to 20 items of up to 300 characters each.
- `blockedBy` is `string[]`, up to 20, exactly as filed. A bare tool-use id
  means a task filed by the same session.
- `blockers` is `[{task: string, title: string|null, status:
  "open"|"started"|"completed"|"dismissed"|"missing", note: string|null}]`, one per
  `blockedBy` entry with the ref made whole (`<sessionId>:<toolUseId>`). `missing`
  means no task answers to the ref: its session was deleted, or the ref was wrong.
  `note` is the blocker's own note, usually its pull request.
- `waitingOn` is `string[]`: the refs of the blockers that are not `completed`.
- `blocked` is `bool`: `waitingOn` is not empty.
- `cycle` is `string[]` or null: the refs of the dependency cycle this task is on.
  A task on a cycle is always `blocked`. It never clears on its own, so draw it as
  broken rather than waiting.

**Only `completed` resolves a blocker.** `open`, `started`, `dismissed` and
`missing` all keep the dependent `blocked`. *Ready* promises that the work this
task builds on exists. A dismissed blocker was explicitly not done, and a missing
one cannot be checked. Those are cases for a person to decide, not for an agent
working down the queue to build on. The way past is `force` on the start routes
(below), or Start anyway on a card.

**A cycle is shown, not refused.** `suggest_session` never refuses over
`blockedBy`. A refused call is still a `tool_use` in the transcript, and this list
is built from those, so a refusal would not keep the task out. Ordinary filing
cannot make a cycle anyway, because a call can only name tasks that exist before
it.

`?ready=1` (or `true`) is the queue: `status` `open` and `blocked` false. It
replaces `?status=` rather than narrowing it. It is unrelated to the top-level
`ready` in the response, which still says whether the index has read every
transcript.

A task's `blocked` changes when one of its blockers is decided about, which is a
`suggestion-changed` push naming the *blocker*. A client holding rows that name
that ref in `blockers` should refetch them.

**`completed` is said, not detected.** Nothing can tell that a started session's
work is finished — a turn ending is not the task ending — so it is recorded when the
agent that did the work says so (the `set_task_status` tool), or when you do.

`?q=` is a text search. It keeps a task only if **every** whitespace-separated word
of it appears, in any case, somewhere in the task's `title`, `prompt`, `why` or its
source session's title. This is the task board's search box, run on the bridge.

`?session=<id>` narrows to one conversation, which is what the aside beside a
transcript asks for — it reads these rows rather than lifting them out of the
event stream, so the panel and a cross-session view agree by construction.
`?project=` matches `projectCwd`, as on `GET /api/sessions`. Temp sessions are
left out and test sessions only appear on the development bridge, both exactly as
in the session list.

**A task from an archived session is still returned**, carrying `archived: true`
so a caller can group or dim it. *Dismissed* is already the gesture for "not
this"; if archiving hid tasks there would be two ways to dismiss, one of them
invisible, and an outstanding task is the loose end you most want to still find
after filing a conversation away.

**A task lives and dies with its transcript.** The offers are collected by the
index rescan — `scanMeta` puts them on `meta.suggestions`, and they are cached
under `CACHE_VERSION` with the rest of it — so this route reads no transcripts of
its own and holds no copy of one. Deleting a session therefore deletes its tasks,
and `prune()` drops their decisions with them. Keeping a task alive past its
session would mean writing `title`/`why`/`prompt` into state this app owns, and
content coming from anywhere but Claude Code's transcripts is the line the app
holds everywhere else (ROADMAP.md, *The three constraints*). What the index buys
is that a task is findable without its conversation being **open** — which was the
actual complaint — not that it outlives the conversation existing.

There is no push for a task being *filed*. A client watching one conversation
sees the `suggestion` event on its tail; anything watching all of them refetches,
and `sessions-changed` is the signal that the index moved.

### `POST /api/suggestions/:sessionId/:toolUseId/start`

`{permissionMode?, cwd?, extra?, model?, effort?, test?, prompt?, from?}` →
`{sessionId, …, test: bool, task}`. It takes up a task as a session of its own:
`:sessionId` is the session that filed the task and `:toolUseId` is the task's `id`.
The response carries what `POST /api/sessions` returns, and `task` is the row as
`GET /api/suggestions` would now return it, with `status: "started"`.

It creates the session **and** records `{status: "started", startedId, via:
"session"}` in one step. Doing this as `POST /api/sessions` followed by
`POST /api/sessions/:id/suggestions/:toolUseId` leaves the task offered beside the
session already doing it whenever the second call fails. The web client's Start
button uses this route for that reason. A `suggestion-changed` push follows.

- `permissionMode` defaults to **`plan`**, which is what the Start button does. The
  remote refusal on `bypassPermissions` and `dontAsk` applies here too: `403` with
  `{error, remote: true}`.
- `cwd` defaults to the task's `cwd`, and after that to its source session's
  project. It is resolved against the allowed roots; a directory outside them, or
  one that does not exist, is a `400`.
- `extra` (string) is added after the task's prompt, separated by a line holding
  only `---`. The task's own prompt stays at the top of the new session's first
  message.
- `prompt` is **only a fallback**. Send the prompt the card is showing. It is used
  only when the bridge has not yet indexed the task, which is what happens with a
  task filed a moment ago, and even then the decision store is still asked whether
  the task is taken.
- The new session is a test session when the source session is one, or when
  `test: true` is sent.
- The new session's first message is the task's prompt, then a `## Depends on`
  section listing each blocker with its status and note (only when there are
  blockers), then a `## Acceptance criteria` section with the criteria as a
  `- [ ]` checklist (only when there are some), then `extra` under its `---`.
  A task with neither section starts exactly as before.
- `acceptance` (string[]) goes with `prompt`, as a fallback for a task not yet
  indexed.
- `force: true` starts a task that is `blocked`. Without it, a blocked task is
  refused (below).

Refusals:

- `404 {error}`: no such task.
- `409 {error, status, startedId}`: the task is not `open`. The message names what
  it is and who has it. This is the guard against a scheduled run starting the same
  task twice; to start a task again anyway, undo it first (`status` absent on the
  per-session route).
- `409 {error, status, blocked: true, waitingOn: [{task, title, status}], cycle}`:
  the task is `blocked` and `force` was not sent. `error` names each blocker with
  its ref and status, or the cycle, and says `force: true` starts it anyway.
  `waitingOn` here is objects, not the bare refs the row carries. A task filed too
  recently to be indexed has no blockers worked out yet and is not refused.
- `429`: more than the per-minute session-create limit.

### `GET /api/slash-commands?session=<id>` · `GET /api/slash-commands?cwd=<path>`

What slash commands a working directory can run, for a composer that completes
them: `{ cwd, at, exact, source, commands: [{ name, description?, argumentHint? }] }`.

Addressed either way because both callers exist — a composer knows a session id
and a dialog that has not started one knows only a path. The session form
resolves the cwd exactly as `POST /api/sessions/:id/send` does, which a client
cannot do for itself, having no way to ask whether a path still exists. The
`cwd` form is roots-scoped like `GET /api/fs`.

The list is whatever the CLI reported in its `system`/`init` message, **minus
`terminal_slash_commands`** — commands whose UX is bound to a terminal, which
that field exists to let remote UIs hide. Filtered here rather than by the
client, so every surface gets it. `description` and `argumentHint` are read from
the command's own frontmatter and are simply absent for the built-ins, which
have no file.

**It is corrected against the files on disk, so it is never older than about 30
seconds for skills and commands.** An init only arrives when a process starts in that
exact directory, so a skill installed since would otherwise be missing from every
list. The user's `.claude/skills/<name>/SKILL.md` and `.claude/commands/**/*.md`
(`$CLAUDE_CONFIG_DIR` when set) and the project's are re-read, and the answer is the CLI's list
with those that have no file now taken out (only names the bridge saw a file behind
when the list was taken, so built-ins, bundled skills and plugin commands are never
touched) and those the list lacks put in. A skill with `user-invocable: false` is
left out, as the CLI leaves it; one with `disable-model-invocation: true` is
offered, because that only stops the model. **Plugin skills (`plugin:skill`) are
neither added nor removed this way** — they are the CLI's word. No field changed
shape: a name that came from disk looks like any other, and `source`/`exact` still
describe where the *base* list came from. A client that holds the list should
fetch again after about 30 seconds, as the desktop window does, or on a
`slash-commands` event (which is still only sent when an init changes the list).

`source` is `runner` (a process reported it this bridge lifetime), `cache`
(read back from disk at startup), `fallback` (another directory's list, with
`exact: false`) or `none`. An unknown directory is `commands: []` and 200, never
a 404: the caller pressed a key, and an empty list is a real answer.

**A Codex session's palette is its skills.** For a session whose `runtime` is
`"codex"`, or with `runtime=codex` beside `cwd` (a dialog about to start one), the
answer comes from Codex's own `skills/list` for that directory — the repo's
(`.agents/skills`, `.codex/skills`), the user's, the admin's and Codex's `system`
skills, disabled ones left out — as `{cwd, at, exact, source: "codex", commands:
[{name, description?, scope?}], error?}`. `scope` is `"repo"`, `"user"`, `"system"` or
`"admin"`; there is no `argumentHint`. The bridge asks a short-lived `codex app-server`
and keeps the answer 30 seconds, so the first `/` in a directory can take a second or
two. If Codex could not be asked, `exact` is `false`, `error` says why, and `commands`
is the last list it gave (or `[]`) — still a 200. **Send a chosen skill as text,
`/name args`, exactly as a Claude command**: the bridge turns it into Codex's skill
input (`{type: "skill"}` beside the text `$name args`), and it reads back as a `user`
event with `command {name, args}`. Cache a Codex directory's list apart from the
Claude list for the same directory: they are different lists. The `slash-commands`
event is not sent for Codex lists.

### `GET /api/file-search?session=<id>&q=<text>` · `GET /api/file-search?cwd=<path>&q=<text>`

Files and directories under a working directory that match what was typed after
an `@`, for a composer that completes them. Response:

```
{ cwd: string,                 // the directory searched, absolute
  git: boolean,                // true: listed with git, so .gitignore was honoured
  truncated: boolean,          // the listing was cut at a cap; deep paths may be missing
  results: [ { path: string,       // relative to cwd, "/"-separated, no leading "./"
               name: string,       // the last segment
               parent: string,     // the rest of path, "" at the top level
               isDirectory: boolean } ] }
```

`q` is optional. Rows are best-first: a basename that is the query, then one that
starts with it, then one that contains it, then a path segment that does, then a
fuzzy (subsequence) match — a directory ranks with the files in it, shallower
before deeper, and modification time breaks ties. **An empty `q` is the top of
the tree** (entries directly under `cwd`, directories first), and **a `q` ending in
`/` that names a directory is that directory's direct children** in the same order,
which is how a client drills in. A `q` containing `/` is matched against the whole
path. Case is ignored. `limit` defaults to 50 and is capped at 100.

What is listed: inside a git work tree, `git ls-files --cached --others
--exclude-standard` (so every ignore rule applies, and files deleted from disk are
dropped), plus the directories that hold them. Outside one, a breadth-first walk that
skips `node_modules`, `.git`, `Library`, `Temp`, caches and similar, does not follow
symlinks (a symlink to a directory is listed as an entry and not entered), and stops
at 20,000 directory entries or 1.5 s — `truncated: true` then. A listing is cached
per directory for about five seconds, so a file created a moment ago may not appear
until the next keystroke after that.

Addressed by session or by directory, like `GET /api/slash-commands`, and for the
same reason. **Both forms are roots-scoped**: a `cwd` — or a session's directory —
outside `TGXCODE_ROOTS` is `403 {error, path, roots}` for every caller. A read, so
**open to a remote caller**, like `GET /api/fs`. Refusals: `400` with neither
`session` nor `cwd`; `404` for an unknown session, or a directory that does not
exist or is a file (`{error, path}`).

What a client should insert for a chosen row is the CLI's own `@` syntax, relative
to `cwd`: `@<path> ` for a file, `@"<path>" ` when the path has whitespace in it,
and `@<path>/` for a directory (the CLI reads `@dir/`; a client keeps its menu open
on it and sends a further query ending in `/`).

### Accounts

A session runs on one **account**: a Claude or Codex login on the machine the bridge is
on. Each runtime has a **built-in** one, whose `id` is the runtime's name (`"claude"`,
`"codex"`): the login there always was. With nothing else added those two are the whole
list, and a client can leave accounts out of its interface. Others are added by signing in
(below). Drafts, schedules, attempts and templates carry an `account`. An orchestrator's
workers run on the orchestrator's, or on one it picks (*Accounts for workers*, under
§*Orchestrators*). What each has left is in
`accounts` on `GET /api/quota`.

Accounts share their chats, settings, skills and MCP servers. A chat can move from one to
another and keep its history.

`GET /api/accounts` → `{accounts: Account[]}`, Claude's first, the built-in one first in each runtime.

| `Account` field | Type |
|---|---|
| `id` | string. What `account` takes and holds everywhere |
| `runtime` | `"claude"` \| `"codex"` |
| `label` | string, never empty. `"Main"` for a built-in one until renamed |
| `color` | `"#rrggbb"` or null |
| `builtin` | bool. Cannot be removed |
| `isDefault` | bool. New sessions of its runtime start on it. Exactly one per runtime |
| `signedIn` | bool, or **null: not known**, which is not the same as signed out. A built-in one is null until it is checked or signed in to from here |
| `checkedAt` | epoch ms of the last look at the login, or null |
| `plan` | string or null |
| `email`, `org` | string or null. **Absent for a remote caller**: whose login it is stays on the machine, and an organisation is by default named after the email |
| `createdAt` | epoch ms, or null for a built-in one |

`PATCH /api/accounts/:id` — `{label?: string, color?: "#rrggbb" | null, isDefault?: true}` →
`{account: Account}`. `400` for an empty label, another colour format or `isDefault: false`
(make another one the default instead); `404 {error, code: "unknown-account"}`.

`DELETE /api/accounts/:id` → `{removed: string, defaultId: string}`: forgets the account
and deletes its directory with its login. Chats, settings and skills stay. Processes that
are idle on it are closed first, which can take a few seconds. `409 {error, code: "in-use"}`
while a turn, background work or a terminal is running on it; `400 {error, code: "builtin"}`
for a built-in one; `404` as above.

`POST /api/accounts/:id/check`, no body → `{account: Account}`: asks the CLI who is signed
in and stores the answer (`signedIn`, `checkedAt`, `plan`, `email`, `org`). It starts a
process, so it takes a second or more. `502 {error, code: "check-failed"}` when the CLI is
missing or would not say, and nothing is changed; `404` as above.

Everything under `/api/accounts/`, reads included, is **refused to a remote caller**
(`403 {error, remote: true}`). Only `GET /api/accounts` itself is open.

#### Signing in

The bridge runs the CLI's own sign-in and passes its address on. The provider then sends
the browser back to the CLI, which listens on the bridge's machine, so usually nothing has
to be copied. A new account is on the list only once its sign-in is done.

| Route | Body → answer |
|---|---|
| `POST /api/accounts/login` | `{runtime?: "claude" \| "codex", account?: string, label?: string, method?: "browser" \| "device"}` → `{login: Login}`, answered once there is an address to open, or with a `failed` one. `account` signs in again to one there is; without it a new one is added, named `label` or "Account 2" and so on. `runtime` is `"claude"` when absent. `"device"` is Codex only |
| `GET /api/accounts/login` | → `{logins: Login[]}` |
| `GET /api/accounts/login/:id` | → `{login: Login}` |
| `POST /api/accounts/login/:id/answer` | `{answer: string}` → `{login: Login}`. For when the last page did not open: its whole address, or for Claude the `code#state` it shows |
| `DELETE /api/accounts/login/:id` | → `{login: Login}`, cancelled. One that had already ended is returned as it is |

| `Login` field | Type |
|---|---|
| `id` | string |
| `runtime`, `method` | as sent |
| `state` | `"starting"` \| `"waiting"` \| `"finishing"` \| `"done"` \| `"failed"` \| `"cancelled"`. The last three are final |
| `accountId` | string: the account it signs in to. With `isNew`, not on the list until `done` |
| `isNew` | bool |
| `url` | string or null: the page to open. **Only while `waiting`**, as are the next two |
| `manualUrl` | string or null: Claude's other page, which ends by showing a code to paste |
| `userCode` | string or null: what to type on `url`, with `"device"` |
| `error`, `code` | string or null: why it `failed`, in words and as a code |
| `startedAt`, `expiresAt` | epoch ms. It fails with `timeout` at `expiresAt`, 15 minutes on |

| Status | `code` | When |
|---|---|---|
| 409 | `login-running` | One is open for that runtime already; it is in the answer as `login` |
| 409 | `too-many` | No room for another account |
| 404 | `unknown-account`, `unknown-login` | |
| 400 | `account-runtime` | `account` is the other runtime's |
| 400 | `bad-answer` | Not an address or code this sign-in ends on. Still `waiting` |
| 400 | `wrong-state` | From another sign-in. Still `waiting` |
| 409 | `not-waiting` | Answered, ended or not started yet |
| 409 | `finishing` | Too late to cancel |
| 502 | `unreachable` | The CLI is no longer listening |

A `failed` login's `code` can also be `timeout`, or `duplicate`: a new account turned out to
be one already on the list. A code the provider refuses ends the sign-in; start another.
**The addresses and codes are secrets while they last.** They are in these answers and
nowhere else: no event carries them, and the bridge does not log them.

`POST /api/sessions/:id/account` — `{account: string}` → `{sessionId, account, applied: "now" | "after-turn"}`.
Moves the session. `"after-turn"`: a turn or background work is running on the old
account, and the next start after it ends is on the new one. The summary's `account` says the
new one at once. `400` with `unknown-account` or `account-runtime`; `404` for no such
session. Allowed from a remote caller.

**A session whose account was removed** is never moved to another. Its summary keeps the
old `account`, which is then not in the list, and `POST …/send` answers
`409 {error, code: "account-missing"}`. Offer the list and call the route above. Where the
bridge itself was sending (a schedule, a wake-up) it is a `send-failed` with
`kind: "account-missing"`.

### `GET /api/quota`

How much of the subscription quota is gone, and when it comes back. On a quota
plan `costUsd` in the transcripts is `0`, so this is the only answer to "can I
start another one of these".

```
{ version: 1,
  now: number,                     // unix seconds, the bridge's clock
  windows: [ { type, label, shortLabel, windowSecs, usedPercent, usedPercentAt,
               usedPercentSource, resetsAt, status, statusAt,
               isUsingOverage, overageStatus, overageResetsAt,
               overageDisabledReason, surpassedThreshold, pace } ],
  events:  [ { type, label, from, to, usedPercent, at } ],
  statusLine: { present: boolean, capturedAt: number|null, path: string },
  beacon:  { enabled, suppressed, dir, everyMinutes, running,
             at, ok, probed, reaped, reason, screen, ms },
  runtimes: { codex?: <CodexMeter, below> },
  accounts: [ <AccountUsage, below> ] }
```

`windows`, `events`, `statusLine` and `beacon` are **Claude's**, and with several Claude
accounts the built-in one's. Each account's own windows are in `accounts`. Every other runtime's
meter is under **`runtimes`**, keyed by runtime (absent from an older bridge; `{}`
when there is nothing to show).

An **array**, not an object keyed by window — the order is meaningful (5-hour
first, then the weekly ones, then anything unrecognised) and a client should
render it as given.

| Field | Type |
| --- | --- |
| `type` | string — `five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`, `seven_day_overage_included`, `overage`, or `unspecified` for an event the CLI sent with no window named. **Not a closed set** — render an unknown one from `label` rather than dropping it |
| `label` / `shortLabel` | string — humanised (`5-hour` / `5h`). For an unknown `type` both are the raw id |
| `windowSecs` | number or null — the window's length in seconds (`18000` for `five_hour`, `604800` for the weekly ones). Null for `overage`, `unspecified` and any type the bridge does not know, which therefore get no `pace` |
| `pace` | **object or null** — *an estimate*, §*Pace* below |
| `usedPercent` | **number 0–100, or null.** Null means nobody has said, which is *not* zero. Note the scale: the CLI's own `rate_limit_event` carries `utilization` as a 0–1 fraction and the bridge multiplies it here |
| `usedPercentAt` | number, unix seconds, or null — **when that percentage was learned**, per window. Not one timestamp shared by the response: two windows here can be stamped hours apart, because they are written by whichever terminals happen to be open and each holds a reading of its own age. It also advances only when the percentage itself *changes* — a terminal re-reporting the same 3% has learned nothing, so a steady number ages and eventually greys by design |
| `usedPercentSource` | `"statusline"`, `"stream"`, `"asked"` (the CLI was asked; only on an added account), or null |
| `resetsAt` | number, unix seconds, or null |
| `status` | `"allowed"`, `"allowed_warning"`, `"rejected"`, or **null when never observed — or when the last turn to observe it was about a window that has since reset.** Null is not "allowed" — a window the status line reported and no turn ever did has a percentage and no status. A turn's reading is dropped once its `resetsAt` passes, taking `status`, `statusAt` and every overage field with it, so a window that rejected and went onto overage stops saying so the moment it resets rather than at the next turn. A window that only an expired turn had seen is left out of `windows` altogether |
| `isUsingOverage` | boolean — false once the observed window has reset (see `status`) |
| `overageStatus` | same three strings, or null — null once the observed window has reset |
| `surpassedThreshold` | number 0–1, or null — the threshold the account crossed |
| `events[].from` | string, or **null** for a window first observed already in trouble |

**`usedPercent` can be stale, and a client must show its age.** The percentage
has two possible sources and neither is continuous. The stream's
`rate_limit_event` only carries `utilization` once you are near a limit — on the
ordinary `allowed` path it sends a reset time and no percentage at all. The rest
of the time the number comes from `scripts/quota-statusline.py`, which harvests
`rate_limits.{five_hour,seven_day}.used_percentage` out of the Claude Code
status line — and the status line is rendered only by the interactive TUI, so
nothing this bridge spawns produces one. A day spent entirely inside the app
leaves the percentage frozen at whatever a terminal last saw, while `status` and
`resetsAt` stay current from the stream.

So: compare `usedPercentAt` against `now` and say how old the reading is.
`web/app.js` greys it past 30 minutes. Presenting an old percentage as current
is the one failure this shape exists to prevent — do not render a bare number.

**A window can disappear, and a client must let it.** One whose `resetsAt` has
passed is dropped rather than shown: its percentage describes a period that has
ended, and 25% of a window that is over says nothing about the window you are in
now. So treat `windows` as the whole truth on every snapshot — do not keep the
last-seen entry for a type that stopped appearing, and do not carry a value
across a reset. Absent means *unknown*, which is the same claim `usedPercent:
null` makes and needs the same rendering. A window comes back with a real
percentage the first time a terminal reports the new period.

`statusLine.present` is false when the harvester has never run, which is what
lets a client offer the setup step (`node scripts/install-quota-statusline.js`)
rather than showing an empty gauge. `statusLine.capturedAt` is the freshest
per-window stamp in that file, so it does **not** advance merely because some
terminal re-rendered and re-confirmed a number nobody has changed. Do not read
it as "the harvester is alive": on a quiet account it legitimately stops moving
while everything is working. `beacon.at` is the liveness signal.

#### `accounts`: each account's usage

Every account on `GET /api/accounts`, in its order, whether or not anything is known about
it. Absent from an older bridge. With one account per runtime it repeats what the fields
above say.

| `AccountUsage` field | Type |
|---|---|
| `id`, `runtime`, `label`, `color`, `builtin`, `isDefault`, `plan` | as on `Account` (§*Accounts*). No email and no organisation, for any caller |
| `signedIn` | bool or null, as on `Account`; for Codex, what its last reading said |
| `windows` | array, `[]` when nothing is known. A Claude account's are shaped as `windows` above, a Codex one's as `runtimes.codex.windows`. `pace` included |
| `capturedAt` | unix seconds of the newest `usedPercentAt` in it, or null |
| `refreshing` | bool: it is being asked now. Always false on a built-in one |
| `error` | string or null: why it could not be asked last time. Always null on a built-in one, whose is in `beacon` or `runtimes.codex` |

A turn's reading goes to the account its process was started on, so a chat moved
mid-turn still counts that turn where it ran. An added account is asked when its last reading
is over ten minutes old. Per-model weekly windows other than Opus and Sonnet are not reported.

#### Pace

`pace` answers "will I run out?" from the official percentages alone
(`bridge/quota-pace.js`). Every window carries it, Claude's and Codex's, and it is
`null` whenever there is nothing honest to say: no `windowSecs` or `resetsAt`, the
first 5% of a window, a window already at 100% or `rejected`, or a reading older than
the window's start.

```
{ estimate: true,              // always; say so ("at this rate", "estimate")
  expectedPercent: number,     // where an even burn would be now, 0–100
  aheadBy: number,             // usedPercent − expectedPercent; negative is behind
  ratePerHour: number,         // percentage points an hour, ≥ 0
  hitsLimitAt: number | null,  // unix seconds it reaches 100% at that rate, only if before resetsAt
  atResetPercent: number,      // where that rate leaves it at the reset, ≤ 100
  basis: "recent" | "window",  // see below
  readings: number,            // readings the rate was made from
  since: number }              // unix seconds of the oldest of them
```

`hitsLimitAt: null` means **won't run out before the reset** at this rate. The desktop
marks the pill when any window has a `hitsLimitAt`.

**Basis.** The bridge keeps the last eight readings per window **in memory** and
fits a least-squares slope through them when they span at least ten minutes
(`"recent"`). Otherwise, or when the slope is negative, it uses the window's average
since it opened (`"window"`: `usedPercent` over elapsed time). A reset starts the
readings again. Because usage only rises within a window, an older reading higher than
a newer one is dropped as contradicted. A bridge restart empties the ring, so `pace`
falls back to `"window"` until readings build up. Readings are taken whenever the
payload is built, and once a minute, so a status-line harvest that changed on disk is
seen without an event. **Eventually consistent:** a `quota` event fires when a reading
or the pace moves, not on a clock.

**`beacon` says why the number is or is not moving**, and a client should show
it rather than leaving a stale reading unexplained. The beacon starts a
short-lived `claude` in a directory the user has named, purely so its startup
quota probe runs and the status line can be harvested — see `bridge/beacon.js`.

| Field | Type |
| --- | --- |
| `enabled` | boolean — on *and* pointed at a directory. Off is the default and means the percentage only refreshes while a terminal is open |
| `suppressed` | `"dev-bridge"` or null. A development bridge does not run the beacon even when `enabled` is true: the reading is account-wide, so the everyday instance owns the probe, and a worktree bridge doing it too spends quota to measure quota. `TGXCODE_BEACON_ON_DEV=1` overrides it. When this is set, `at`/`ok` describe some older run and will not advance |
| `dir` | string or null — where it runs. The user names it in `~/.tgxcode/settings.json`, **user file only**: a project's `.tgxcode/settings.json` is checked into a repository and cannot set this |
| `everyMinutes` | number or null — floor of 5 |
| `running` | boolean — a run is in flight right now |
| `at` | number, unix seconds, or absent — when the last run finished |
| `ok` | boolean or absent. **Absent means it has never run**, which is not the same as failing. True means **this run's own reading landed**, proved by a receipt file that only this run could write. It previously meant only that the shared harvest file changed while the run was up — which any other open terminal causes — so a run blocked behind a folder-trust dialog, having rendered nothing at all, reported success |
| `probed` | boolean — the status line rendered at least once. This splits the two failures that used to be indistinguishable, and the client's advice should differ: `ok:false, probed:false` means it never got that far and `screen` names the dialog somebody has to go and answer; `ok:false, probed:true` means the CLI came up fine and its quota probe never answered, which is nothing the user can act on |
| `reaped` | number or absent — **process groups** killed before this run, belonging to beacons left behind by bridges that are no longer running. One leaked beacon counts as two, so do not read it as a count of beacons. Normally 0; a number that stays non-zero means something is still leaking them and is worth reporting, not a status to draw for its own sake |
| `reason` | string, present when `ok` is false. Read it with `probed`: a timeout with `probed:false` is a dialog waiting in a TUI nobody can see, and with `probed:true` it is the probe itself never answering |
| `screen` | string or absent — a one-line readable tail of that TUI, so the dialog can be named. Escape sequences are stripped and it is capped at 400 chars |
| `ms` | number or absent — how long the run took. A healthy one is a few seconds |

A failing beacon is **not** an error condition for a client: the previous
reading stands and ages visibly. Draw the reason, do not raise anything.

**Readable by a remote caller**, deliberately: it names no session, no path and
no machine, and deciding from a phone whether there is room to release a draft is
the same case the draft routes are open for.

#### `runtimes.codex` — the Codex meter

**Present only where Codex is installed** (`codex --version` runs) and has been asked
at least once. Absent means draw nothing about Codex.

```
{ signedIn: boolean | null,        // false: show "Sign in to Codex: run `codex login`"
  accountType: string | null,      // "chatgpt" | "apiKey" | "amazonBedrock" | "gcp" | …
  planType: string | null,         // "free", "plus", "pro", …: not a closed set
  windows: [ { type: "primary" | "secondary", label: string, shortLabel: string,
               windowDurationMins: number | null, windowSecs: number | null,
               usedPercent: number, usedPercentAt: number, resetsAt: number | null,
               status: "rejected" | null, pace: <Pace> | null } ],
  credits: { hasCredits: boolean, unlimited: boolean, balance: string | null } | null,
  limitReached: string | null,     // Codex's rateLimitReachedType, when it has hit one
  at: number | null,               // unix seconds of the last reading
  error: string | null }           // why the last attempt failed; the reading is the last good one
```

- **Do not assume Claude's five-hour and weekly shape.** Which windows exist depends on
  the plan: a ChatGPT Free account has **one** window of 43200 minutes (30 days) and no
  second one. Draw whatever `windows` holds, labelled from `label`/`shortLabel`, which
  are made from `windowDurationMins` (`"30-day"`/`"30d"`, `"5-hour"`/`"5h"`; unknown
  length `"Usage limit"`/`"Limit"`). `windows` can be **empty** while signed in (an API
  key has none).
- **`signedIn` is `false` only when Codex's `account/read` says `account: null`.**
  `windows` is then empty. `null` means Codex could not be asked (`error` says why). No
  email or account id is ever sent.
- `usedPercent` is 0–100, `usedPercentAt`, `resetsAt` and `at` are unix seconds, as in
  `windows` above. A window whose `resetsAt` has passed is left out. `status` is
  `"rejected"` at 100% and null otherwise; there is no warning level.
- **Where it comes from:** a short-lived `codex app-server` (`account/read`,
  `account/rateLimits/read`) at bridge start, on refresh, and every ten minutes when
  nothing newer has landed; plus `account/rateLimits/updated` pushed by live Codex
  conversations after their turns. Asking spends no quota and creates no session, so a
  development bridge does it too. Each change is a `quota` event.

### `POST /api/quota/refresh`

Harvest a percentage **now**, rather than waiting out `beacon.everyMinutes`.
Body is ignored. Like every non-GET under `/api/`, it needs
`X-TGXCode-Client: 1`.

```
200 { ok: boolean, quota: <the GET /api/quota payload> }
409 { error: string, needsSetup?: true, running?: true, quota: <same> }
```

**`?runtime=codex`** refreshes the Codex meter instead and leaves Claude's alone: it
asks Codex now (a few seconds; one in flight is shared, not refused) and answers
`200 {ok, quota}`, `ok: false` with `quota.runtimes.codex.error` when Codex could not
be asked, or `409 {error, notInstalled: true, quota}` where there is no `codex`. Open
to a remote caller like the rest of this route. `?runtime=claude` is the same as no
parameter; any other value is `400 {error: "unknown runtime: …"}`.

**`?account=<id>`** asks one account, and wins over `runtime`. A built-in id is the same as
its runtime. For an added one the answer is `200 {ok, quota}`, `ok: false` with that account's
`error` in `quota.accounts` when it could not be asked; it can take half a minute, or 90 seconds
where it falls back to the beacon. `404 {error, code: "unknown-account"}`.

What follows is about the built-in Claude account's.

The response carries the **whole quota payload**, so one round trip both runs
the refresh and returns what it produced — do not follow it with a `GET
/api/quota`. `ok` is the run's own outcome, and it being false is not an error:
read `quota.beacon.reason`, `quota.beacon.probed` and `quota.beacon.screen`
exactly as you would after an automatic run. **A 200 with `ok: false` is the
normal way a blocked run reports itself.**

Two refusals, and neither is a failure worth an alarm:

| Status | Body | Means |
| --- | --- | --- |
| `409` | `needsSetup: true` | No `quota.beaconDir` is configured, so there is nowhere to run. Offer the setup step; retrying will not help |
| `409` | `running: true` | A run is already in flight — a double press, or the timer got there first. A reading is already on its way |

It runs the same beacon the timer runs — being an interactive TUI for a few
seconds is still the only way to make a status line render — so it costs one CLI
start and one `max_tokens: 1` request, takes a few seconds, and **pushes the
automatic interval out by a full period.** Pressing this is not followed by a
scheduled run a minute later.

Two deliberate differences from the timer. It ignores `quota.beacon`, which
governs the *automatic* clock only: a machine that has named a trusted directory
and left the timer off is exactly the one where a manual refresh is the point,
so only `beaconDir` is required. And it is **not** suppressed on a development
bridge, where `beacon.suppressed` is `"dev-bridge"` and the timer never fires —
that gate exists to stop a worktree bridge spending quota on a clock nobody
asked about, and a caller pressing a button has asked.

**Allowed to a remote caller**, which is a decision rather than an omission. The
GET beside it is open for deciding from a phone whether there is room to start
something, and a stale number is the whole problem with doing that — so a phone
that can read the percentage can ask for a current one. It is not the class of
thing `/api/commands/run` and `/api/runs` are refused for: those run whatever a
repository declares, and this runs one fixed operation, in a directory the user
named and trusted, that the bridge already performs unattended on a timer. Only
one can be in flight at a time, so it cannot be turned into a fan of processes.

### `GET /api/analytics?days=N`

Tokens, and what they would have cost at Anthropic's API list prices, per day, per
project, per session and per model. **Every dollar figure is API-equivalent, not a
bill.** On a subscription nobody is charged it; it is the price of the same tokens
bought one request at a time. `basis` is always `"api-equivalent"`, and a client that
shows a figure should say so.

Read out of the transcripts' `message.usage`, so it covers every session on the
machine, including ones started in a terminal and history from before this app. It
does not come from `turn-complete`'s `costUsd`, which exists only for turns this bridge
ran. Each request first brings the index up to date (a stat per transcript when
nothing changed, which takes a few hundred ms warm). So a terminal session is current
as of the request, with no event announcing it. After a bridge starts, the first full
pass over a cold cache takes several seconds, and a request that arrives during it
waits for it.

**Deleted transcripts keep counting.** Claude Code removes transcripts older than its
`cleanupPeriodDays` (30 by default). The bridge freezes each closed day's totals per
transcript as it reads them (also when it starts and every six hours, with nobody
asking) and counts the frozen figures once the file is gone, a session deleted from an
app included. `frozen` says what in the range came from there. What was deleted before
a bridge with this ran is not recovered, and neither is the part of a transcript written
after the last time it was read.

`days` is 1–365, default 30. Anything else falls back to 30.

```
{ basis: "api-equivalent",
  pricingAsOf: string,            // "YYYY-MM-DD" — the price table's date
  generatedAt: number,            // epoch ms
  days: number,
  totals: Totals,                 // the range
  allTime: Totals,                // every day on record, ignoring `days`
  daily: [ { date: "YYYY-MM-DD", ...Totals, frozen: boolean } ],
                                  // exactly `days` rows, oldest first, ending today; a
                                  // quiet day is all zeros. `frozen`: some of the day's
                                  // figures come from transcripts since deleted
  projects: [ { cwd: string|null, name: string, sessions: number, ...Totals } ],
  sessions: [ { sessionId, title: string|null, projectCwd: string|null,
                projectName: string, lastDay: "YYYY-MM-DD", ...Totals } ],
  models: [ { model: string, ...Totals } ],
  unpricedTokens: number,         // = totals.unpricedTokens
  frozen: null | {                // null when nothing in the range is from a deleted
    from: "YYYY-MM-DD",           // transcript. Otherwise the first and last such day,
    to: "YYYY-MM-DD",             // how many sessions they belong to, and how much of
    sessions: number,             // `totals` they are. Already counted everywhere above:
    costUsd: number,              // never add it again
    tokens: number },
  codex: null | {                 // Codex sessions, in tokens only. See below. One such
                                  // key per runtime other than Claude (GET /api/runtimes)
    totals: Totals, allTime: Totals,
    daily: [...], projects: [...], sessions: [...], models: [...],
    frozen: null | {...} } }      // shaped as above

Totals = { input, output, cacheRead, cacheWrite, tokens, messages, costUsd, unpricedTokens }
```

- **Dates are the bridge's local calendar days.** A message lands on the local date of
  its transcript timestamp.
- **A session with no transcript left is counted but not listed.** It is in `totals`,
  `daily`, `projects` (including that project's `sessions` count) and `models`, and
  never in `sessions`, so every `sessionId` there can still be opened. The project
  totals can therefore exceed the sum of the listed sessions.
- **`frozen` and `daily[].frozen` are absent from an older bridge**; read absent as
  nothing frozen.
- **`projects`, `sessions` and `models` cover the range only,** and are sorted by
  `costUsd` descending. `sessions` holds the top 50. A project is keyed by its
  `projectCwd`, and two different directories can share a `name`, so tell them apart
  by `cwd`.
- **`tokens`** is `input + output + cacheRead + cacheWrite`. `input` is the *uncached*
  input only, so on a long session it is tiny next to `cacheRead`.
- **`messages`** counts API responses, not transcript lines. Claude Code writes each
  content block of a response as its own line with the same `message.id`, and those
  lines are counted once.
- **A session's subagents are included in it,** and so is every copy of a session
  whose transcript was split by entering a worktree.
- **`unpricedTokens`** are tokens on a model the price table does not know. They are
  in `tokens` but contribute nothing to `costUsd`, so a non-zero value means the cost
  is an undercount.
- `model` is the id without its snapshot date or context marker
  (`claude-haiku-4-5-20251001` → `claude-haiku-4-5`).
- Sessions under `/tmp` are left out, as are test sessions except on a development
  bridge. This matches `/api/sessions`.
- **Codex is never priced, and is in none of the figures above.** A ChatGPT plan is not
  billed per token and the bridge has no price table for its models, so Codex sessions
  are rolled up on their own under **`codex`**: the same `totals`, `allTime`, `daily`,
  `projects`, `sessions` (top 50) and `models` shapes, over Codex sessions alone, sorted
  by `tokens`. In every one of those `Totals`, `costUsd` is `0` and `unpricedTokens`
  equals `tokens`. **Show the tokens and no money**: that `0` is "not priced", not free.
  `codex` is `null` when no Codex session has used a token, and absent from an older
  bridge, which counted none. **Every runtime other than `"claude"` gets a key like
  it, named by its `runtime`**, in tokens only; there is one, `codex`, today.
- **Codex's tokens** come from the `token_usage_record` lines of its rollouts, which
  Codex 0.172.0 writes; a rollout from an older Codex counts nothing. `input` is Codex's
  `input_tokens` less the cached and cache-written ones, so `tokens` is Codex's input
  plus output (reasoning included in output). A spawned agent's tokens are in the
  session that spawned it.

### `GET /api/analytics/sessions/:id`

One session's all-time spend, for a conversation header. It re-reads that session's
transcripts before answering. A session with some of its transcripts deleted (an older
copy left in a worktree's project directory, a subagent's) still includes them, from
the frozen history; one with none left is a `404`.

```
{ basis: "api-equivalent" | "tokens", pricingAsOf: string, sessionId: string,
  totals: Totals, firstDay: "YYYY-MM-DD"|null, lastDay: "YYYY-MM-DD"|null,
  models: [ { model: string, ...Totals } ], budget: BudgetStatus | null }
```

`budget` is the session's cap, if it has one (§*Budgets*).

**`basis: "tokens"` is a Codex session**: `costUsd` is `0` everywhere because nothing
was priced. Show the token count and no dollar figure. `pricingAsOf` is still sent and
means nothing then. (An older bridge answered `404` for a Codex session.)

Returns `404 {error}` for a session the index does not hold. A session created a moment
ago (see `POST /api/sessions`) 404s here until its transcript appears.

### `GET /api/runtimes`

Every runtime a session on this bridge can be on, **in the order to offer them**, the
default first. Build the Agent picker, the skills and MCP tabs, and a budget field from
this rather than from a list of your own.

```
200 {
  default: string,              // the runtime a session gets when none is named: "claude"
  runtimes: [{
    runtime: string,            // "claude", "codex"; the value POST /api/sessions takes
    agent: { name: string, product: string, resume: [string] | null },
                                // as on a session (§`runtime` and `capabilities`)
    capabilities: object,       // the same object every session on it carries
    modes?: [string],           // present only when not all six modes are offered
    budgetUnit: "usd" | "tokens" | null,
                                // what a budget on it counts: `budget.usd` (API-equivalent
                                // dollars) or `budget.tokens`; null: it takes no budget
    installed: string | null,   // its `--version`, cached as the version routes cache it;
                                // null where the CLI is not on this machine
    readOnly: boolean           // true: sessions on it are read and never started here
  }]
}
```

- **`installed: null` means do not offer it** for a new session: draw it disabled, and
  say how to install it. Existing sessions on it are still listed and readable.
- **`readOnly: true`** is a runtime the bridge can show but not start (its
  `capabilities.send` is then `false` too); leave it out of a Start dialog.
- `capabilities`, `agent` and `modes` are the same objects a session on the runtime
  carries, so a client may key a cache by `runtime` from here.
- **Open to remote callers.** It names installed programs and their versions, as
  `GET /api/claude-version` does, and nothing about any session or file. Absent from
  an older bridge (`404`); there the runtimes are `"claude"` and `"codex"`.

### `GET /api/claude-version[?refresh=1]`

Whether Claude Code is current, in both senses that matter: is the installed binary
behind the registry, and are any live sessions still running a binary older than the
installed one. Claude Code updates itself, and a process keeps the binary it started
on — so after an auto-update the second is common and the first is not.

```
200 {
  installed: string | null,     // `claude --version`, e.g. "2.1.280"; null if it could not be run
  latest: string | null,        // the newest on `channel`, from the npm registry; null if never reached
  channel: 'stable' | 'latest' | 'rc',   // autoUpdatesChannel in force; unset reads as 'latest'
  tag: 'stable' | 'latest' | 'next',     // the npm dist-tag `channel` was compared against
  behind: boolean,              // installed < latest. False when either is unknown
  staleSessions: [{ id: string, version: string }],  // live processes older than `installed`
  checkedAt: number | null,     // epoch ms of the last registry attempt
  error: string | null,         // why the last registry attempt failed; `latest` is then the last good answer
  updating: boolean,            // a POST .../update is running
  lastUpdate: { ok: boolean, at: number, output: string } | null
}
```

**`behind: false` does not mean current** when `latest` is null or `error` is set: it
means the bridge could not tell. Draw "cannot check" rather than "up to date" then.

The registry is asked at most hourly (at startup, then on a timer) and
`installed` is cached for five minutes; `?refresh=1` asks both again now. The
`rc` → `next` mapping is our reading of the registry, not something the CLI
reports; a channel whose tag the registry lacks falls back to `latest`.

`staleSessions` is derived from `runner.claudeVersion`, so it only ever names sessions
with a live process. **Open to remote callers** — which version is installed is not
sensitive, and a phone is a reasonable place to notice that sessions are on an old
binary.

### `GET /api/codex-version[?refresh=1]`

The same question about Codex, against **Codex's own releases** (npm's `latest`
dist-tag for `@openai/codex`), plus whether the installed one is inside the range this
bridge was tested with.

```
200 {
  installed: string | null,     // `codex --version`, e.g. "0.172.0"; null where there is no codex
  latest: string | null,        // npm's `latest`; null if never reached
  tag: 'latest',
  behind: boolean,              // installed < latest. False when either is unknown
  staleSessions: [{ id: string, version: string }],  // live Codex processes older than `installed`
  tested: { min: string, below: string },   // tested versions: >= min, < below
  outsideTested: 'older' | 'newer' | null,  // warn when set; it may still work
  howToUpdate: string,          // a sentence to show; may contain `code` in backticks
  checkedAt: number | null,     // epoch ms of the last registry attempt
  error: string | null          // why it failed; `latest` is then the last good answer
}
```

`installed: null` means draw nothing. As with Claude's, `behind: false` does not mean
current when `latest` is null or `error` is set. The same caching and `?refresh=1`.
Open to remote callers. **There is no update route:** Codex is installed by npm, brew or
a release tarball, so a client says how (`howToUpdate`) and runs nothing. Each change is
a `codex-version` event.

### `GET /api/codex-config?cwd=<path>`

**Local callers only — the read as well as the write.** The keys of Codex's
`config.toml` this app has a control for, **read through Codex** (`config/read` and
`experimentalFeature/list` on a short-lived `codex app-server`; the bridge never parses
the TOML). It starts a process, so allow a few seconds.

With no `codex` on this machine: `200 {installed: false}` and nothing else.

```
200 {
  installed: true,
  file: string,                 // the user's config.toml, the only file written
  groups: [{
    title: string,              // "Model", "Permissions", "Tools", "Features"
    keys: [{
      key: string,              // dotted key path, e.g. "model", "features.goals"
      kind: 'model' | 'effort' | 'enum' | 'bool',
      label: string,
      note: string | null,
      options?: [{ value: string, label: string }],   // 'enum' only
      user: any | null,         // what the user's file says; null when unset. Usually a
                                //   string or boolean; `approval_policy` may be an object
                                //   ({granular: …}) — show it, do not coerce it
      effective: any | null,    // what is in force (for `cwd`, if given); null = Codex's default
      origin: { type: string, file: string | null } | null,  // which layer set it:
                                //   'user', 'project', 'system', 'mdm', 'sessionFlags', …
      default?: boolean,        // features only
      stage?: string            // features only: 'stable', 'beta', 'underDevelopment', …
    }]
  }],
  otherKeys: string[],          // keys in the user's file with no control. Names only:
                                //   their values are never sent
  projectLayers: [{ file: string, disabled: string | null }],  // project config.toml files
                                //   for `cwd`; `disabled` says why Codex ignores one
                                //   (an untrusted project)
  againstVersion: string        // the Codex the catalogue was written against
}
```

`model` and `effort` rows have no `options`: offer `GET /api/models?runtime=codex`.
`cwd` outside `TGXCODE_ROOTS` is ignored. `approval_policy` and `sandbox_mode` do
**not** govern sessions TGXCode runs, which send their own on every turn from
`permissionMode`; they apply to Codex run elsewhere. The `note` says so.

`502 {code: "codex", error}` when Codex could not be asked.

### `PUT /api/codex-config`

`{key: string, value: string | boolean | null, cwd?: string}`. Sets one key in the
**user's** `config.toml` through Codex's `config/value/write`, or removes it
(`value: null`). Codex keeps the file's comments and layout. No stamp: one key at a time.
Project files are never written.

`200` is the `GET` payload as it now stands, plus `written: string` (the file) and
`overridden: string | null` (Codex's sentence when a stronger layer still decides the
key). Raises `codex-config`.

| Status | `code` | |
|---|---|---|
| 400 | `key` | not a key in the catalogue (including a `features.*` name Codex would accept) |
| 400 | `value` | not a value that key takes, or one Codex rejected |
| 403 | `readonly`, `write` | Codex would not write the file |
| 409 | `stale` | the file moved under Codex's write; try again |
| 409 | `missing` | Codex is not installed |
| 502 | `codex` | Codex could not be asked |

A running session keeps the settings it started with.

### `GET /api/codex-config/hooks?cwd=<path>`

**Local callers only.** What Codex would run in a directory (`hooks/list`). **Read-only**:
there is no write route, and no way to trust a hook from here (that is `/hooks` in
`codex`). With no `cwd`, or one outside the roots, the home directory is asked about.
`200 {installed: false}` with no Codex; `502 {code: "codex"}` when it could not be asked.

```
200 {
  installed: true,
  cwd: string,                  // the directory asked about
  hooks: [{
    key: string,
    event: string,              // 'preToolUse', 'sessionStart', 'userPromptSubmit', 'stop', …
    handler: string,            // 'command', 'mcpTool', 'prompt', 'agent'
    command: string | null,     // the command; "server.tool" for mcpTool; null otherwise
    matcher: string | null,
    timeoutSec: number | null,
    statusMessage: string | null,
    source: string,             // 'user', 'project', 'plugin', 'system', 'managed' kinds…
    file: string | null,        // the hooks.json or config.toml
    pluginId: string | null,
    enabled: boolean,
    trust: 'managed' | 'trusted' | 'untrusted' | 'modified' | null,
                                // 'untrusted' and 'modified' hooks do NOT run
    managed: boolean
  }],                           // in the order Codex runs them
  warnings: string[],
  errors: [{ file: string | null, message: string }]
}
```

### `POST /api/claude-version/update`

Runs `claude update` on the machine. Body is ignored; needs `X-TGXCode-Client: 1`.

```
200 { ok: boolean, output: string, summary: <the GET /api/claude-version payload, freshly checked> }
409 { error: 'an update is already running', running: true, summary: <same> }
403 { error, remote: true }    // remote caller
```

`ok: false` is the update's own failure (its output is in `output` and in
`summary.lastUpdate`), not an HTTP error. It can take up to three minutes; a
`claude-version` event carries the result to every other window.

**It changes the binary new processes start from and nothing else.** Running sessions
keep theirs — they appear in `summary.staleSessions` afterwards, and move over when
their process next starts. The bridge restarts nothing. **Refused to remote callers**:
it replaces an executable on this machine.

## The live channel

**SSE is best-effort. Polling is the guaranteed path.** Some transports buffer
server-sent events instead of passing them through, and they fail silently: the
request succeeds, the content type is right, and nothing arrives until the
connection closes.

Measured, so a client knows what it is defending against. A Cloudflare **named**
tunnel streams fine — 36 chunks over 75 seconds, `hello` at 0.29s. A Cloudflare
**quick** tunnel (`*.trycloudflare.com`) delivers **zero bytes in 75 seconds** on
the same bridge, holding the immediate `hello` and three pings, while ordinary
requests through it return in 60ms. Both strip the `X-Accel-Buffering: no` header
the bridge sets, so that header is not the lever and the origin cannot fix it.

A client that must work everywhere should detect this and fall back:

- **Detect** on `hello`. The bridge writes it the instant the stream opens, so on
  any working transport it lands in well under a second (0.04s on loopback). If it
  has not arrived in ~6s, the stream will not work at all. Do not try to detect
  this by watching for silence later: a comment line (`: ping`) is invisible to
  `EventSource`, so an idle-but-healthy stream is indistinguishable from a dead one.
- **Fall back** to polling `GET /api/overview`, `GET /api/sessions/:id?tail=0` for
  liveness (see `?tail=N` under `GET /api/sessions/:id` for exactly what it returns,
  and which of it to read), and `GET /api/sessions/:id/since?offset=` for new events.
  **Send `X-TGXCode-Viewer` on those polls**, or you lose every ask — the next
  section. Measured
  through the same tunnel: ~60ms per call, 7KB for the board, **42 bytes** for an
  empty delta. 2.5s for the transcript and half that rate for the board is a
  measured-comfortable cadence. `GET /api/sessions/:id/tasks` is the poll that
  replaces `task-list`, and only while a conversation is open — it is a small
  answer off a 1s cache, so the transcript's cadence suits it.

Liveness becomes a couple of seconds granular rather than instant, which for "has
it finished, does it need me" is a distinction without a difference.

**That cadence assumes a client in the foreground.** A client that has to stay
answerable while backgrounded — a phone service that raises a notification for an ask —
has no visibility gate to stop it, and the cost is standing: the board alone at 7KB
every 5s is ~84KB a minute, **~5MB an hour, indefinitely**, before any transcript
polling. In the background, drop the transcript polls (nothing is on screen to update)
and keep only the board — `GET /api/overview` carries every session's ask in `card.ask`
— at the slowest rate you can live with, **but faster than once every 30s** if you are
relying on the viewer lease below. Twenty seconds is ~1.3MB an hour.

### Polling counts as watching only if you say so

An ask — a tool approval, a plan, a question — is only held open while somebody is in
a position to answer it. With nobody, the bridge **denies it at once**
(`permission_auto_denied` notice) so the turn is not left hanging for a window that is
not coming — **unless a push endpoint is registered** (§*Push to a phone*): then the
ask is held for `push.holdMinutes` (default 10) with `holdUntil` on it, pushed, and
denied with the same notice only if nobody answers by then. "Somebody" is any open
`/api/events` stream, on any session — **or** a polling client holding a viewer
lease. Either one appearing during a hold takes the deadline off (`holdUntil` goes
back to null) and the card then waits as long as any other.

Dropping the stream for polling therefore drops you from the count, and every ask raised
afterwards is auto-denied while your client looks perfectly healthy. To stay counted,
send

```
X-TGXCode-Viewer: <id>
```

on your polls. `id` is any non-empty string up to 128 characters that is stable for the
client — an install id, not a per-request one (the bridge keys the lease on it, so a
fresh id per poll is a fresh lease per poll). The rules:

- **Any authenticated `/api/` request carrying it renews the lease**, GET or not. A
  request refused for its token, or refused to a remote caller, renews nothing.
- **A lease lasts 30 seconds** from the last request that carried it. Poll more often
  than that. Stop polling and, within 30 seconds, asks go back to being auto-denied —
  which is correct for a client that is gone.
- **Only send it if you will show the ask.** That is the whole reason it is opt-in: a
  script, a CLI or a test that sent it would keep asks waiting for an answer nobody is
  going to give.
- `GET /api/health` reports how many are held as `pollingViewers`.
- A bridge from before the lease ignores the header; there, the only way to be counted
  is an open stream. Holding a buffered `/api/events` socket that never delivers
  anything works, because the bridge counts a stream from the moment it opens, and it
  is no longer needed once `pollingViewers` appears in `/api/health`.

`GET /api/events[?shell=1]` — SSE, `text/event-stream`. `shell=1` is for the desktop
window only: it marks the stream as one `POST /api/sessions/:id/open` may raise, and is
ignored from a remote caller. A phone leaves it out. Then tell it what to follow:

```
POST /api/subscribe  { clientId, sessionId, offset, agent, overview, taskboard, requested? }
```

`requested` (bool, optional) says whether this client shows requested notifications
(§*Requested notifications*); the bridge counts the clients that said `true` to tell an
agent where one went (`delivered.windows`). Left as it was when absent, so send it on
every subscribe once you send it at all, and subscribe again when the user changes it.

`clientId` comes from the `hello` event → `200 {ok: true}`, or `404 {error: "unknown
client"}` when that stream has closed (open `/api/events` again and subscribe with the new
`clientId`; a `clientId` is never reused). **Every connection is one client with one
follow**, and a subscribe is the client's **whole** follow state, not a patch:

- **`sessionId` is exactly one session, and following another replaces the first.**
  There is no way to follow two sessions on one stream. A subscribe naming a different
  `sessionId` stops the previous follow (no `tail`, `reset` or `task-list` for it again,
  no farewell event); a subscribe with `sessionId` absent, null or `""` stops the
  session follow and any `agent` follow too. Re-subscribing to the same session restarts
  its follow from the `offset` you send.
- **`offset`** is the byte offset your copy of that transcript ends at: the `offset` of
  `GET /api/sessions/:id` (including `?tail=0`), of `…/since`, or of the last `tail`
  event. **Absent or `0` means "from the start of the file"** — the bridge then pushes the
  whole transcript as `tail` events, which is rarely what a client that has already
  loaded the session wants. An id that matches no session is not an error: nothing
  arrives.
- **`overview` and `taskboard` are booleans, and absent means `false`.** A subscribe that
  leaves `overview` out turns the board off if it was on, so send the follows you want
  *every* time. (`requested` alone is the opposite: absent leaves it as it was.) They are
  separate, orthogonal follows that stay on while a session is open, and independent of
  each other — the two boards answer different questions and a window is rarely reading
  both. Each has its own timer on the bridge, started only while somebody is watching,
  and its own per-client change mark.
- **`agent: {toolUseId, offset}`** follows one subagent's transcript of the followed
  session, and only while `sessionId` is set; without it the subagent follow stops.

#### A second view: a bubble, a widget, a second screen

One stream, one session. A client that draws two things at once — the conversation and a
floating bubble that follows another session, say — has two honest options:

1. **Open a second `/api/events` stream** for the second view. Each stream is its own
   client with its own `clientId`, `hello` and one follow, so the bubble subscribes to *its*
   session without disturbing the first. The costs: it is a second held connection (the
   bridge counts every open stream, which is also what keeps asks from being auto-denied,
   §*Being connected is load-bearing*), and it receives every ungated event again, so
   dedupe by `notification.id`, `requestId` and so on. Send `requested: true` on **one**
   of them only, or `delivered.windows` counts the client twice. The bridge sets no
   limit on streams per token, but each one is a socket and a 25s ping.
2. **Poll `GET /api/sessions/:id/since?offset=N`** for the second session, from the
   offset you last held, on the cadence the live-channel section measured (about 2.5s in
   the foreground). It needs no subscription, works from any transport, and is the same
   call you make to recover after the stream drops: `{events, offset, reset}`, where
   `reset: true` means reload from scratch. Take the first `offset` from
   `GET /api/sessions/:id?tail=0` (`offset` and a full `runner`, no events — read only
   those two; its `truncated` is not news). A polling follow sees a line when the next
   poll lands, not at the stream's ~400ms.

**Every stream gets these whatever it followed**, with no `POST /api/subscribe` flag, so a
bubble needs nothing of its own for them: `runner-status` (full, **for every session the
bridge has a process for**, not only the followed one — the cheapest way to show another
session's state, its `pendingPermission` and `sudoAsk`, and its `permissionMode`),
`permission-request` / `permission-resolved`, `sudo-ask` / `sudo-resolved` /
`sudo-devices`, `secret-ask` / `secret-resolved`,
`secret-use-ask` / `secret-use-resolved`, `project-ask` / `project-resolved`,
`notification` / `notification-resolved` / `notification-read` / `notifications-cleared`,
`attention`, `notice`, `runner-stalled`, `quota`, `sessions-changed`, `session-deleted`,
`session-settle`, `peer-message`, `handoff`, `prs-changed`, `phone_install`, the
`…-changed` list events (`drafts-changed`, `later-changed`, `schedules-changed`, …), and
`hello`. **Gated** — sent only after a subscribe asked for them — are `tail`, `reset`
and `task-list` (the session follow), `agent-tail` and `agent-reset` (the `agent`
follow), `overview` and `taskboard`. `open-session` goes only to desktop streams opened
with `?shell=1` by a local caller, never to a phone. **There is no replay**: an ungated
event sent while a view was not connected is gone, so a view that attaches late
(a bubble appearing over an already-open session) takes its starting point from the same
reads as ever — `GET /api/sessions/:id` for the runner and the offset, `GET /api/attention`
or `GET /api/overview` for the asks — and lets events keep it current from there.

**There is no `Last-Event-ID` replay, and no `id:` field.** Nothing is buffered for
a disconnected client. Recovery is: reconnect, re-subscribe from the offset you
hold, and call `/since`. Design for this rather than around it — on a phone it
happens constantly.

A `: ping` comment arrives every 25s. `X-Accel-Buffering: no` is set.

| Event | Payload |
|---|---|
| `hello` | `{clientId, version}` |
| `tail` | `{sessionId, events, offset}` |
| `reset` | `{sessionId}` — reload from scratch |
| `agent-tail` / `agent-reset` | as above, for a subagent |
| `task-list` | `{sessionId, source, items[], done, total, current, idle, ts, truncated}` — the **whole** `GET /api/sessions/:id/tasks` payload, so there is nothing to refetch. **Not a `POST /api/subscribe` flag of its own**: it rides the transcript follow, because a task list only moves while a turn is running and that is exactly when a client is following one. Sent **once as soon as a session is followed** — an open panel does not wait for the first change — and after that only when the list has actually moved, so a session with a static list is silent. Carries `sessionId`, so a payload for a conversation the client has left is safe to drop |
| `overview` | the board; sent only when it has actually changed |
| `taskboard` | the task board; every ~3s while watched, and only when it has actually changed. Never carries `?idle=all` |
| `drafts-changed` | `{at, drafts[], counts}` — the whole `GET /api/drafts` payload, so there is nothing to refetch. **Not gated by a `POST /api/subscribe` flag**, unlike `overview` and `taskboard`: a draft only changes because somebody changed it, so there is no tick to switch on and every window gets every change. Fires on create, edit, delete, and on anything that consumes one — `POST /api/drafts/:id/start`, a `fromDraft` on `POST /api/sessions` or `POST /api/schedules`, and a `draftId` on `POST /api/sessions/:id/orchestrator/tasks` — or makes one again: taking a task back, or an orchestrator going away with tasks it never started (§*Orchestrators*) |
| `templates-changed` | `{at, templates[], counts}` — the whole unfiltered `GET /api/templates` payload. Ungated, exactly as `drafts-changed` is, and it only fires when somebody creates, edits or deletes a template. A client that fetched with `?cwd=` must filter this itself |
| `later-changed` | `{at, messages[], counts}` — the whole `GET /api/later` payload, so there is nothing to refetch. Ungated, exactly as `drafts-changed` is. Like `schedules-changed` and unlike `drafts-changed` it also fires **without anybody having done anything**: a delivery, a message going past its window, and a failed wake all move it. That is how a chip starts saying "sent 02:00" while nobody is looking at it, and it is the only signal a client gets that a scheduled message has left — the session list is not pushed for it |
| `snippets-changed` | `{at, snippets[], groups[], counts}` — the whole `GET /api/snippets` payload, so there is nothing to refetch. Ungated, exactly as `drafts-changed` is, and like it, it never fires without somebody having done something: a snippet or group created, edited or deleted, and a reorder **that actually moved a row** — a drag that lands where it started pushes nothing. Both arrays every time, because deleting a group re-homes its snippets and sending half the answer would leave a client drawing a card that no longer exists. **Always unfiltered by `cwd`**, so a client that fetched with `?cwd=` must apply the filter itself here or watch its list silently widen |
| `schedules-changed` | `{at, schedules[], counts}` — the whole `GET /api/schedules` payload. Ungated, exactly as `drafts-changed` is. Unlike that one it fires **without anybody having done anything**: a schedule firing, skipping a slot, having its outcome recorded when the turn ends, or an event trigger recording a delivery all push it. So a client that assumed the payload only moves in response to a user action will be wrong here, and pleasantly so — this is how a card starts saying "ran 2h ago — BLOCK" while nobody is looking at it |
| `sessions-changed` | `{at}` — a nudge to refetch the list |
| `attempts-changed` | `{at, groupId: string}` — a group of attempts was started, or one of them kept (§*Attempts*). A nudge: refetch `GET /api/attempts/:groupId` if it is on screen. A keep also sends `sessions-changed`, which is where the rail's `attempt.kept` comes from |
| `session-settle` | `{sessionId: string, action: "settled"\|"restored"\|"snoozed"\|"woke", reason: string, at: number, until?: number\|null}` — a session was auto-settled, taken back out of the app's archive, snoozed, or woken. `reason` is `"pr-merged"`, `"pr-closed"` or `"idle"` for `settled`; `"manual"` for a snooze or wake through `flags`; and for `woke`/`restored` one of `"time"`, `"message"`, `"ask"`, `"question"`, `"plan"`, `"error"`, `"manual"`. `until` only on `snoozed`. Always followed by `sessions-changed`, which is where the rows move; this one is for a toast or a notification. Fires **without anybody having done anything** (a merge, a snooze running out). See §*Settling and snoozing* |
| `prs-changed` | **the whole `GET /api/prs` payload** — `{sessions, gh, checkedAt}` — so a rail has nothing to refetch. Ungated, exactly as `drafts-changed` is, and like `schedules-changed` it fires **without anybody having done anything**: it is a background refresher noticing that a review landed, a build finished, or somebody merged. Fires only when the answer actually moved, so a pass that re-lists a quiet repository and finds it unchanged pushes nothing — this is not a heartbeat and must not be treated as one. It is the *only* signal that PR status changed; there was none before, and clients polled. A client wanting per-PR detail for one session should refetch `GET /api/sessions/:id/prs` on this event, which is cheap and does not shell out |
| `pr-reviews-changed` | `{keys: string[]}` — a nightly review was read or replaced. `keys` are `owner/name#N` and **may be empty** (a gate session just finished and the bridge has not worked out which PR is affected before saying so). A nudge, not a payload: refetch `GET /api/sessions/:id/prs` or `GET /api/dashboard` for the `review` summaries and `GET /api/pr-review` for any findings on screen. Ungated, and it fires without anybody having done anything — a gate session finishing, a transcript read landing after a restart, the refresher reading a PR comment |
| `autopilot-changed` | `{keys: string[]}` — PR autopilot's state moved for these PRs (`owner/name#N`): turned on or off, a wake queued, stopped by the cap, a merge or a close, its owner gone, or a merge requested. A nudge, not a payload: refetch `GET /api/sessions/:id/prs` or `GET /api/dashboard` for the `autopilot` summaries, or `GET /api/autopilot` for all of them. Ungated, and it fires without anybody having done anything — the refresher noticing a PR move |
| `autopilot-wake` | `{sessionId: string, repo: string, number: number, key: string, reasons: ("checks-failed"\|"review"\|"conflicting")[], attempt: number, maxAttempts: number, at: number (epoch ms), laterId: string}` — PR autopilot queued a wake for `sessionId` as the `later` row `laterId` (`kind: "autopilot"`). The row follows on `later-changed`, and the message lands in the session's transcript when it is delivered, behind any running turn. Sent by the bridge that acts for the session (§*PR autopilot*); it does not mean the message has been delivered yet |
| `peer-message` | `{at, sessionId, from, count}` — another session messaged this one. The message itself is in the transcript, so a client tailing it has already drawn it; this is for everything that is not the open pane |
| `handoff` | `{at, sessionId, from, count}` — another session handed this one work, and it was resumed to deal with it. Same shape and same reasoning as above; watched in the transcript rather than reported by the route, so it fires when the message *arrived* rather than when it was queued |
| `suggestion-changed` | `{at, sessionId, toolUseId}` — a suggested follow-up was started, completed, dismissed, or undone, possibly in another window |
| `session-deleted` | `{sessionId: string, title: string\|null, reason?: "expired"\|"left"}` — `reason` is present only when a temporary chat deleted itself (§*Temporary chats*): `"expired"` when its timer ran out, `"left"` when its last viewer went. Absent when somebody deleted the session, a temporary one included. Fires **without anybody having done anything**, possibly for the session on screen |
| `checkpoints-changed` | `{sessionId: string}` — a file checkpoint was taken for this session (before or after a turn, or before a restore), or a restore ran. A nudge: refetch `GET /api/sessions/:id/checkpoints`. Fires for every session this bridge runs, whether or not anyone is watching it |
| `prefs` | the **user-level** settings, in the same shape as the `tgx-prefs` `<meta>` tag: `{version, appearance, transcript, live, projects, quota, notifications, orchestrator, spinner, keyboard, toolbar, wispr, preview, devbrowser, standing, startup, agentBrowser, digest, reviews, power, sudo, brief, tempChats}`, with no `sources` or `problems`. Fired on every `PUT /api/prefs` including your own, so a second window does not sit on a stale copy — two are routinely open here. A project's answer is deliberately not sent: it is the open session's business and arrives with `GET /api/sessions/:id` |
| `claude-config` | `{at: number, scope: 'user'\|'project'\|'project-local'\|'managed'\|'script', file: string}` — the *fact* that one of Claude Code's settings files changed, and deliberately **not** its content. Unlike `prefs` there is no `<meta>` copy for a page to keep in sync and nothing in this app behaves differently because of those files, so the event is a nudge to re-read; pushing the contents of a file whose route is local-only down every open channel would be a poor trade for saving a fetch. Fired on every successful `PUT /api/claude-config`, including your own, and on every successful `PUT /api/claude-config/hook-script` — with `scope: 'script'` and `file` the script's absolute path, a fifth value no settings write produces — **and on a change this bridge did not make**: `claude` writes these files itself, so `theme` or `editorMode` from `/config`, `enabledPlugins` from a plugin toggle, and a rule appended to `settings.local.json` when somebody approves a permission mid-turn all arrive here too. `scope` may then be `managed`, which no `PUT` can produce. **Two caveats a client has to hold.** It is best-effort: the bridge watches directories with `fs.watch`, which throws on some filesystems and silently does nothing on others, so a change can go unannounced — keep treating `409 {code:'stale'}` from `PUT /api/claude-config` as the guarantee, and this only as the convenience that usually saves you from meeting it. And a project's two files are watched only once `GET /api/claude-config?cwd=<dir>` has been called for that directory, only for a small number of directories at a time (least-recently-read dropped first), and not after ten minutes without another read of it; the user file and the managed file are watched throughout. So poll or re-`GET` if you need certainty about a directory you have not asked about |
| `codex-config` | `{at: number, key: string, file: string}` — a key of Codex's `config.toml` was set or removed through `PUT /api/codex-config`, including by you; `key` is the key path. The fact only, never the value; re-read `GET /api/codex-config`. A change made any other way (an editor, `codex` itself) is **not** announced |
| `claude-docs` | `{at, kind, scope, file}` — the same trade for a memory file: the fact one was written, never its contents. `kind` is `"claude-md"` or `"agents-md"`, `scope` is `"user"` or `"project"`. Fired on every successful `PUT /api/claude-docs`, including your own. **A client holding an unsaved draft must not reload on this** — show a conflict and keep what the person typed; the whole draft here is somebody's prose rather than one key |
| `notification` | a whole notification row, just filed — the same shape `GET /api/notifications` returns, `read` included — plus `unread`, the badge count after this row. So an open history view need not refetch, and need not guess whether the new row counts. **A row with `type: "requested"` is one the user asked an agent for: show it as a notification of its own** (§*Requested notifications*). On such a row **`title` is the agent's `title` argument and `summary` is the agent's `message`** — not the session's title, and not a summary the bridge wrote; `GET /api/sessions/:id` has the session's own. Both are whitespace-collapsed and non-empty on every row the bridge files (a blank one is refused with `400` before it is filed), `title` at most 80 characters and `summary` at most 200. Ungated: every stream gets it, whatever it passed to `POST /api/subscribe`. §*Showing one, on any client* says what to draw if either is nonetheless blank |
| `notification-resolved` | `{id, outcome, outcomeAt}` — patch the row with that `id`; fired alongside `permission-resolved` |
| `notification-read` | `{sessionId: string\|null, at: number, unread: number}` — a watermark moved, here or in another window. `sessionId` is `null` when the whole log was marked. Fold `at` into your copy of `read` and repaint |
| `notifications-cleared` | `{at}` — the log was emptied, by this window or another |
| `preview-open` | `{id: string, url: string, sessionId: string or null}` — an agent called `open_in_preview` (§*An agent driving the preview*). **Only a window that can host an agent-driven page answers it**, with `POST /api/preview/open/:id`; every other client — a phone, a browser tab — ignores it and must not answer. Ungated: every stream gets it |
| `runner-status` | see below |
| `runner-stalled` | `{sessionId: string, stalled: boolean, lastActivityAt: number\|null, busySince: number\|null, stalledAfterMs: number, notify: string}` — a busy turn crossed into or out of *stalled* (rule under §*`runner-status`*). Times are epoch ms; `stalledAfterMs` is the threshold in force for that session's directory. Sent once per crossing, never repeated while it stays stalled. `stalled: false` comes from the next line on the stream **or** from the turn ending any way at all — stopped, finished, died — so a client may treat it as "take the badge and the toast down". A `runner-status` carrying the same `stalled` follows (or, on a turn ending, is the same broadcast's next message), so a client that only reads `runner-status` still draws it right; this event exists for the notification. A `stalled: true` also files a loud `stalled` notification row |
| `permission-request` | `{sessionId, ...ask, notify}` — `notify` is the level (§*Notification levels*) |
| `attention` | the whole `GET /api/attention` body, `{at, asks, unread}` — debounced, sent only when the lists move (§`GET /api/attention`). Replace your copy |
| `permission-resolved` | `{sessionId, requestId, outcome, choice?}` — `choice` (string) is present only when the ask carried `decisions`: the `id` of the entry it was answered with, whoever answered it. `outcome` is then still one of the usual words (`allow`, `allow-always` for a `session` or `always` scope, `deny`, …) |
| `sudo-ask` | a **sudo ask**, the object in §*Approving sudo* (`kind: "sudo"`, `id` = `requestId`). Ungated: every stream gets it. **Never carries a password**, and there is no event that does. Also files a `notification` row and pushes a `runner-status` for that session, whose `sudoAsk` is this object. Carries `notify`, the level (§*Notification levels*) |
| `sudo-resolved` | `{id, requestId, sessionId, outcome, reason?}` — `outcome` is `"approved"` (a password was handed to sudo, typed or saved — not necessarily the right one; a wrong one comes back as a new `sudo-ask` with `attempt` one higher, and `savedFailed: true` if it was a saved one), `"denied"` or `"cancelled"` (sudo exited, the Bash call was stopped or timed out; `reason` says which). Take the card down. Its notification row is resolved `allow`, `deny` or `cancelled` |
| `sudo-devices` | `{version: number, saved: bool, devices: [device], linkPending: {expiresAt}\|null}` — the same four fields as `GET /api/sudo` (§*Approving sudo*), sent whenever a device is saved, linked, forgotten, dropped because sudo turned its password down, or refused a key, and whenever a link is started or voided. **Replace your copy only if `version` is at least the one you hold** (§*Ordering: `version`*); drop it otherwise. **If your own device id is not in `devices` of a snapshot whose `version` is above the one your claim's `201` was followed by, your key opens nothing: delete it.** `version` is absent from a bridge before it existed; then confirm with a new `GET` first. Never carries a key, a link code or a password |
| `secret-ask` | a **secret ask**, the object in §*Secrets* (`kind: "secret"`, `id` = `requestId`): an agent asked for a secret by name. Ungated: every stream gets it. **Never carries a value**, and there is no event that does. Also files a `notification` row and pushes a `runner-status` for that session, whose `secretAsk` is this object. Carries `notify`, the level (§*Notification levels*) |
| `secret-resolved` | `{id, requestId, sessionId, name, outcome, reason?}` — `outcome` is `"saved"` (the value is stored; the agent is told it is set), `"denied"` or `"cancelled"` (the agent's tool call went away; `reason` says so). Take the card down. Its notification row is resolved `allow`, `deny` or `cancelled` |
| `secret-use-ask` | a **secret-use ask**, the object in §*Typing a secret into the preview* (`kind: "secret-use"`): an agent wants to type a secret into a site it is not allowed on yet. Ungated. **Never carries a value.** Also files a `notification` row and pushes a `runner-status` with `secretUseAsk`. Answered at the desk only |
| `secret-use-resolved` | `{id, requestId, sessionId, name, origin, outcome, scope?, reason?}` — `outcome` is `"allowed"`, `"denied"` or `"cancelled"`. Take the card down. Its notification row is resolved `allow`, `deny` or `cancelled` |
| `project-ask` | a **project ask**, the object in §*New projects* (`kind: "project"`, `id` = `requestId`): an agent called `create_project` and nothing is made until it is answered. Ungated: every stream gets it. **Carries the seed files' text** (each `content` capped at 4000 characters, `truncated` set when cut). Also files a `notification` row and pushes a `runner-status` for that session, whose `projectAsk` is this object **without** `files[].content`. Carries `notify`, the level (§*Notification levels*) |
| `project-resolved` | `{id, requestId, sessionId, outcome, path, newSessionId?, reason?}` — `outcome` is `"created"`, `"failed"` (approved, and a step after the folder was made failed; `reason` names it — what was made stays), `"denied"` (by a person, or `reason: "nobody answered the card in time"` when a hold ran out) or `"cancelled"` (the agent's tool call went away). `newSessionId` is the session it started, when it started one. Take the card down. Its notification row is resolved `allow` (created or failed), `deny` or `cancelled` |
| `notice` | `{sessionId: string, level: 'warn', kind: string, text: string}` — something worth telling the user that is not a permission ask. Every notice the bridge sends is `level: 'warn'` except `settings_deferred`, `session_moved`, `internal_dropped` and `subagent_backgrounded`, which are `level: 'info'`; treat any level other than `warn` as informational. `kind` is one of `settings_deferred` (a model/effort change held while background work runs — see the send route), `session_moved` and `move_failed` (a move queued for the end of an orchestrator's turn was made, or dropped because its directory had gone — see `POST …/orchestrator/move`), `no_permission_prompt`, `permission_uninteractive`, `elicitation_unsupported` (an MCP server asked for input no card can draw — a nested form, or Codex's device verification — and it was declined), `mode_change_failed`, `permission_auto_denied`, `permission_denied`, `api_retry`, `turn_failed`, `rate_limit`, `budget_stopped` (the session passed its budget and was stopped — §*Budgets*), `budget_held` (a message to a session whose budget is spent is waiting in its queue), `subagent_backgrounded` (`level: 'info'`; a message handed to a running Code Mode turn moved the subagents its script was waiting on to the background, so the script got a launch receipt instead of the report, which follows as a task notification — §*Code Mode*. `web/` toasts it only for the session on screen, and notes it on the status line until the session's `background` is 0), `internal_dropped` (`level: 'info'`; a message the bridge wrote — `queue[].origin` set — left the queue unsent, because the session was stopped or its process ended, and was dropped rather than handed back. **Carries `origins`**, an array of the dropped entries' `origin` strings. An orchestrator's message or a worker's first prompt is also filed to that orchestrator's inbox as a `note`, since it assumed delivery. `web/` toasts it only for the session on screen), `code_mode_hook` (Claude Code refused a Code Mode script in auto mode because a hook changed one of its calls — TGXCode's secrets hook; nothing in the script ran. `text` says so and what to do. **Carries `toolId`**, the script's `tool` event id, which also has `result.refusal: "hook"` — §*Code Mode*. Once per script), `code_mode` (Claude Code's word on Code Mode for this session: it refused the opt-in — model, provider, tool list — or the session is not in Code Mode, or a resume was refused because it is; quoted in `text`. **Only this kind carries `refusal`**, Claude Code's reason code — `not_asked_headless`, `model`, `provider`, `tools`, … — or null. `level` is `error` for a refused resume, `warn` otherwise. The bridge sets the session's `codeMode` to match: on for `not_asked_headless`, off for the rest) — and an unrecognised kind is a plain warning, not an error. **`rate_limit` is not one per limit: it repeats on every turn for as long as the limit holds**, because the CLI sends an identical `rate_limit_event` each time and this one is not deduplicated the way the `quota` event below is. A client that toasts it unconditionally therefore stacks the same warning over and over for an afternoon. `web/app.js` drops this kind entirely and flashes the header quota pill off the `quota` event instead; a client with nowhere to put a persistent indicator should throttle the toast itself. Everything the notice says is also in `GET /api/quota` — `windows[].status` for the current state and `events` for the history |
| `claude-version` | **the whole `GET /api/claude-version` payload**, so there is nothing to refetch. Ungated, no `sessionId`. Sent when the summary moved: the hourly registry check found a newer version, an update finished, or a process started or ended on a version that changes `staleSessions`. Debounced by about a second |
| `codex-version` | **the whole `GET /api/codex-version` payload**. Ungated, no `sessionId`. Sent when it moved, like `claude-version` |
| `quota` | **the whole `GET /api/quota` payload** (`runtimes.codex` included, which moves on its own readings), so there is nothing to refetch. Ungated, like `drafts-changed`. Fires only when a reading actually moved — the CLI sends an identical `rate_limit_event` on every turn and those are dropped rather than pushed. Also when an account is added, renamed or removed, since `accounts` moves with it. Note it carries **no `sessionId`**: quota is account-wide, and which session happened to observe it says nothing. A window that has been near a limit for an hour will therefore push nothing at all, which is why `usedPercentAt` matters more than the arrival time of this event |
| `orchestrator` | **the whole `GET /api/sessions/:id/orchestrator` payload** for one orchestrator (see §*Orchestrators*), so there is nothing to refetch. Sent on any change to it — an item filed, read or settled, a worker started, closed or queued, a worker's `state` or `pending` changing, a worker's PR changing status in the bridge's PR cache, settings, the summary or a decision answered, a pause or a resume — **debounced by about 250 ms**, so a burst is one event carrying the end state. Followed by one `sessions-changed` for the whole burst, which is where the rail counts come from. `enabled: false` means the role was just turned off |
| `standing-changed` | `{sessionId, standing}` — `standing` is `{text, source, at}` exactly as on the session summary (`text` a string, `source` `"model"` or `"extract"`, `at` epoch ms), or null. Patch that row's `standing`; there is nothing to refetch. Fires about fifteen seconds after a `turn-complete`, and only when the line was actually rewritten — a turn whose reply was already summarised sends nothing |
| `turn-complete` | `{sessionId, isError, detail, retries, costUsd, durationMs, numTurns, stopReason, usageLimit, notify, routed}` — the runner's `lastResult` with the session id on it, plus the level (§*Notification levels*) and `routed` (`"orchestrator"` or null). `detail` is null unless `isError`. `usageLimit` as in `lastResult` (§*`runner-status`*) |
| `open-session` | `{sessionId}` — **only to desktop windows** (`/api/events?shell=1`): raise the window and show this session. Sent by `POST /api/sessions/:id/open`, which `tgx open` calls. A client that is not a desktop window never receives it |
| `session-budget` | `{sessionId, budget: BudgetStatus \| null}` — a session's budget was set, changed or cleared (§*Budgets*). Replace the header's budget with it |
| `session-spend` | `{sessionId, totals, basis, budget: BudgetStatus \| null}` — `budget` is the session's cap, if any (§*Budgets*). The rest: `totals` is the `Totals` object of `GET /api/analytics/sessions/:id` and `basis` its `basis`, `"api-equivalent"` or `"tokens"` (a Codex session: show no dollar figure): that session's all-time spend. Sent to every client shortly after a `turn-complete`, once the transcript has been re-read. Replace the header figure with it. Only for turns this bridge ran: a session in a terminal sends nothing, so re-fetch on open |
| `account-login` | `{id: string, runtime: string, state: string, accountId: string, error: string \| null, code: string \| null}` — a sign-in moved (§*Signing in*; the fields are `Login`'s). No address and no code to type: fetch `GET /api/accounts/login/:id` for those. A remote caller gets the event and is refused the route |
| `accounts-changed` | `{at: number}` — an account was added, renamed, made the default or removed, or was found signed in or out. Refetch `GET /api/accounts`; what changed is not in the event. One made by another bridge on the machine sends nothing here |
| `send-failed` | `{sessionId, kind, message, unsent: [text], notify}` — a send that never became a turn; hand the text back to the user. `unsent` is an array of **strings**, in send order, and may be empty. **Only text somebody typed**: a message the bridge wrote (`queue[].origin`) is never in it — it is dropped, and a `notice` with `kind: "internal_dropped"` says so — the event still means the send failed, and `message` is then the whole of it. `kind` is one of `busy-elsewhere` (the session is running somewhere else; offer to branch. On a Codex session it means another Codex process holds the thread — a `codex` in a terminal, most likely — and still did after the bridge waited up to ten seconds for it to let go; a `fork: true` send still works), `branch-refused` (Claude Code would not make the cut a `fromUuid` send asked for — see `POST /api/sessions/:id/send`), `no-claude`, `missing`, `code-mode` (Claude Code refused to resume a session started in Code Mode without it; the bridge has marked the session a Code Mode session, so sending again resumes it), `account-missing` (its account was removed; pick another, §*Accounts*), `unknown`, `exited` (the process ended without answering) or `retired` (the bridge shut the process down with messages still queued); and for a Codex session `codex-signed-out` (Codex has no account signed in — say to run `codex login` in a terminal; nothing was sent) and `no-codex` (the `codex` command was not found). Treat an unrecognised kind as `unknown`. Attachments are **not** carried: a message that had files comes back as its text alone |
| `session-forked` | `{from, to}` — follow the new id |
| `slash-commands` | `{cwd, at}` — that directory's slash commands changed; drop what you cached |
| `worktree-prep` | `{path: string, top: string\|null, prep: Prep}` — a worktree's prep moved: setup or cleanup started or ended, or a step was found unapproved (§*Worktrees that arrive ready*). Ungated, so **without `tail`** on either step (a terminal's output is local-only); read `GET /api/worktrees/prep` for it |
| `run-changed` | `{runId, workspace, commandId, label, state, port, http, exit, stopped, timedOut, at}` — a project command (or a worktree's `.setup`/`.cleanup` step, `timedOut` true when its timeout stopped it) moved; state only, never output. `http` (bool) as in the run record; it can turn `true` in an event of its own, any time after the one that said `listening`, seconds or minutes later. `web` (bool) as in the run record |
| `phone_install` | **the whole record** of one phone install (§*Phone installs*), so there is nothing to refetch — `{id, fileName, size, sha256, label, sessionId, createdAt, state, message, packageName, versionName, updatedAt, progress {bytes, total} or null, stalled boolean, attempts number}`. Sent on create and on every change: a status post (progress heartbeats at most once a second per record), a cancel, a retry, the stall release, and the 24h expiry — and once more, with `updatedAt` unchanged, when a claimed record turns `stalled` — so it can fire without anybody having done anything. Ungated, like `drafts-changed`: every open stream gets it, a phone's included, with no `POST /api/subscribe` flag. **The name is snake_case**, unlike every other event here; it is spelled exactly `phone_install`. There is no replay — a phone that connects later reads `GET /api/phone-installs` for anything still `pending` |
| `commands-config` | `{at, scope, project, file}` — a project's `.tgxcode/` command file was written through `PUT /api/commands-config`. The fact of a change, never its content: these files carry `env` values the route classifies as local-only, and this channel reaches a paired phone. Re-read the file, and re-read `GET /api/commands` for any directory inside `project` — a renamed command's button does not change on its own. It does **not** fire for a hand edit; nothing watches these files, and the `409` on save is what catches that |

`runner-status` is the full shape — the one the two narrower `runner` objects are cut
down from:

| Field | Type |
|---|---|
| `sessionId`, `model`, `permissionMode`, `cwd` | strings or null |
| **`runtime`** | string — the CLI this session runs on: `"claude"` or `"codex"`. See §*`runtime` and `capabilities`* |
| **`capabilities`** | **object** of booleans — `{fork, branchFromTurn, planMode, askUser, peers, tasks, scratchpad, slashCommands, steer, steerNow, images, allowForSession, send, delete, updateCheck}`, all `true` for `"claude"`; a missing flag means true. Same object as on `GET /api/sessions/:id`; see §*`runtime` and `capabilities`* |
| **`agent`** | **object** `{name: string, product: string, resume: [string] \| null}` — what to call this CLI (`"Codex"`/`"Codex"`, `"Claude"`/`"Claude Code"`) and the argv that resumes one of its sessions, id appended; see §*`runtime` and `capabilities`* |
| `effort` | string or null — the `--effort` the process was started with, `null` for none. **Only here**: the transcript does not record it, so no session summary carries it, and a session with no process has nothing to report |
| `state` | `"stopped"`, `"starting"`, `"idle"`, `"busy"` or `"error"` |
| `activity`, `verb`, `detail` | strings or null — see below |
| `error`, `errorKind` | strings or null |
| `queued` | number — how many messages are waiting, handed-over ones included. Always `queue[].length`, so a message being sent (below) is not counted |
| **`queue[]`** | **array of objects** — `{id, text, at, attachments[], handed, steer, origin}`, the messages themselves, because the composer draws a chip per entry and needs the `id` to cancel or reorder it. `attachments` is metadata only; the base64 is read at flush time and never travels here. **`handed`** bool — see below. **`steer`** bool — put at the front by Steer now: it goes out as the next turn once the interrupted one ends. At most one, and always `queue[0]` (§*Steer now*). Absent from a bridge older than Steer now; read absent as `false`. **`origin`** **string or null** — `null` for a message somebody typed; for one the bridge wrote, which kind: `"orchestrator-inbox"` (an orchestrator's inbox nudge), `"orchestrator-message"` (an orchestrator's message to its worker), `"orchestrator-spawn"` (a worker's first prompt), `"handoff"`, `"wake"`, `"limit"`, `"autopilot"` (a Send later wake-up of that kind — a plain Send later `"message"` is the user's and has no origin), `"schedule"` (a schedule's prompt) or `"pr-review"` (a review fix's prompt); treat an unknown string as "the bridge's". **Draw such a chip as the bridge's and never offer to edit it back into the composer**: it is not the user's text, and it is never in a Stop's `dropped` or a `send-failed`'s `unsent` (§*`send-failed`*). Absent from an older bridge; read absent as `null` |
| **`held`** | **string or null** — why the queue cannot be sent even when nothing is running: `"budget"` (the session's budget is spent; raise or clear it), `"setup"` (a prepared worktree's setup step is still running) or `"move"` (an orchestrator is moving the session when this turn ends). `null` when nothing holds it, and always `null` with an empty queue. A client showing a queue should say this next to it, so a message that cannot go yet does not look like one that was lost. Not on the narrow `runner` of list rows |

**A message being sent is not in `queue[]`.** Before a turn is written the bridge may
take a file checkpoint (§*File checkpoints*), which holds the message for up to
`beforeMs` — usually well under a second. That message has been sent as far as a
client is concerned, so it is left out of `queue[]` and `queued`, and the status reads
**`state: "busy"`**, `activity` `"Sending…"`, `detail` `"Saving a checkpoint"`, with
`busySince` the moment it began, until the turn is written and the ordinary busy
status follows. `held` is never set for it. `POST …/send` answers `queued: false` for
such a message. (Until this release it sat in `queue[]` as a chip for the length of
the snapshot, every message and every orchestrator nudge alike.) A Stop in that moment
still hands it back in `dropped` if somebody typed it, since it was never written.

| **`pendingPermission`** | **object or null** — the whole ask, same shape as `permission-request` |
| **`sudoAsk`** | **object or null** — a `sudo -A` waiting on a password, same shape as `sudo-ask` (§*Approving sudo*). Separate from `pendingPermission`, and both can be set at once |
| **`secretAsk`** | **object or null** — a secret the agent asked for with `request_secret`, same shape as `secret-ask` (§*Secrets*). Separate from `pendingPermission` and `sudoAsk` |
| **`secretUseAsk`** | **object or null** — a site the agent wants to type a secret into, in the preview, same shape as `secret-use-ask` (§*Typing a secret into the preview*). Separate from `secretAsk`, and names only |
| **`projectAsk`** | **object or null** — a project the agent asked for with `create_project`, the `project-ask` shape (§*New projects*) **minus `files[].content`**: fetch `GET /api/projects/asks` for the text before drawing the card. Separate from the others |
| `canPrompt` | bool — whether this process supports permission prompts at all |
| `busySince` | number or null — epoch ms, and null unless `state` is `busy` |
| `background` | number — tasks the process started and has not finished: a command run with `run_in_background`, a subagent sent off on its own. **A session can be `idle` with this above zero**, and while it is the bridge will not restart or evict the process (see the send route). On a Codex session every spawned agent counts while it runs, including one its turn is waiting on, and `agent-done` (`status` `"completed"` or `"interrupted"`, `toolUseId` the agent's thread id) says when it stopped. `0` whenever there is no process. Carried over when a bridge adopts a process |
| **`foreground`** | **array of objects** — `[{taskId: string, type: string, since: number}]`, the subagents a Code Mode script is waiting on, which hold the turn until they end (§*Code Mode*). `type` is Claude Code's task type, `local_agent` today; `since` is epoch ms. Empty when there are none, when there is no process, and always on Codex. A `runner-status` is sent when one starts, moves or ends. `POST /api/sessions/:id/background` moves them; a message handed over mid-turn does too. Absent from an older bridge; read absent as `[]`. **Only on the full `runner-status`**, not on the narrower `runner` objects of `/api/sessions` |
| **`pendingSettings`** | **object or null** — `{model, effort}` (each a string or null), a model/effort change the bridge is holding until `background` reaches zero, because applying it restarts the process and would stop that work. When it is applied, a status with the new `model`/`effort` follows |
| `claudeVersion` | string or null — the Claude Code version **of the running process**, from its `system/init` line (e.g. `"2.1.280"`). Null until the process has started and whenever there is none, so an idle session with no process is never "on an old binary": its next message starts whatever is installed then. This is not the summary's `version`, which is the first binary that ever wrote the transcript. Carried over when a bridge adopts a process from the session host. See `GET /api/claude-version` |
| **`context`** | **object or null** — `{usedTokens: number, windowTokens: number\|null}`, the context window as the live process last reported it (Codex's `thread/tokenUsage/updated`, after each model request). Always null for Claude, and null with no process. Not on the narrow `runner` of list rows. See §*Context use* |
| **`retry`** | **object or null** — `{attempt, max, status, at}` while the CLI is retrying a failing API call, which can run for minutes. Cleared when the turn lands |
| **`lastResult`** | **object or null** — `{isError, detail, retries, costUsd, durationMs, numTurns, stopReason, usageLimit}` for the turn that most recently finished. **`usageLimit` is an object or null**: `{resetsAt, window}` when the turn ended because the account hit its usage limit — `resetsAt` epoch **ms** or null (known from the stream's `rejected` rate-limit event; null when only the CLI's "You've hit your … limit" text said so), `window` the `rateLimitType` string or null. Null for every other turn. It is what sets a `limit` wake-up (§*Wake-ups* under `GET /api/later`) |
| **`stalled`** | **bool** — the turn is `busy` and has said nothing for longer than the threshold, with nothing waiting on you and no tool call open. See below. Always `false` when `state` is not `busy` |
| `lastActivityAt` | number or null — epoch ms of the last line the process wrote (any stream-json line, a tool starting or finishing), or of an ask being answered. Null until the process has written one. Not reset between turns: the stall clock uses the later of this and `busySince` |

**A queued message can land inside the running turn.** While a tool call is running,
the bridge hands everything waiting to the CLI (`handed: true`), and the CLI folds it
into that turn once the tool round ends. The model reads it next to the tool result,
the way a message typed in a terminal mid-turn is read. A message sent while the turn
is only writing text, or while nothing runs, waits for the turn to end as before. Three
things follow for a client:

- **One `turn-complete` can answer several messages.** Do not pair them one to one.
- **A handed message sits at the front of `queue[]` and keeps its place there.**
  `reorder` ignores its id. It can still be dropped (`DELETE …/queue/:qid`), because
  the bridge asks the CLI for it back, but that can lose the race and return `409`.
- **It leaves `queue[]` when the turn reads it**, and turns up in the transcript as an
  ordinary `user` event (see below). There is no separate event for the fold.

Handing over happens only when the process has shown it supports it. Builds without the
CLI's command queue keep the old one-turn-at-a-time behaviour, and `handed` is then
always false.

**`stalled` is the bridge's judgement, not the CLI's.** A busy turn is stalled when
all of these hold: `state` is `busy`; `pendingPermission` is null (waiting on a person
is not silence); **no tool call is open** — a `tool_use` with no `tool_result` yet;
and nothing has arrived for `stalledAfterMs`, measured from the later of
`lastActivityAt` and `busySince`. The threshold is `live.stalledAfterMinutes` in
settings (integer 0–120, default 5, `0` off), read for the session's directory.
An open tool call stops the clock outright, so a twenty-minute build is never
stalled; the cost is that a wedged *tool* is not detected by this — only a turn
that is silent between tools. It clears on the next line from the process or when
the turn ends. It is a note on `busy`, not a state: `state` stays `busy`, and the
turn may yet finish on its own. Stopping it is `POST /api/sessions/:id/stop`; the
desktop sends `{hard: true}` for a stalled turn, since a process that has gone
silent is the one least likely to answer an interrupt.


**`activity` is the label to draw.** While a turn works it is composed of two
halves — `verb`, the themed spinner word, and `detail`, whatever is specifically
happening (`Reading runner.js`, `Writing…`) — giving `Percolating… Reading
runner.js`. Both are null outside a working state, and `verb` is null whenever
`spinner.randomize` is off, in which case `activity` is exactly what it was
before spinner verbs existed.

An MCP tool is named the way a person reads it, not raw: `detail` for
`mcp__tgxcode__set_summary` is `Running TGXCode: Set Summary`. The rule — server
before the first `__` after `mcp__`, `claude_ai_` and `plugin_<x>_` prefixes
dropped, words title-cased with acronyms kept upper case — is
`bridge/tool-name.js`, and a client that draws a raw tool name of its own (an
event's `name`) can apply the same rule to match.

Text the bridge writes itself follows it too — a `notice`'s `text`, such as the
`permission_uninteractive` one, names the tool friendly. Text the CLI wrote and
the bridge passes through does not: a `system` event's `text` (a
`permission_denied` line) and a search hit's `text` carry raw names, and the
desktop rewrites every `mcp__…` token in them at render time. A client wanting
the same look applies the rule to each such token.

The halves are on the wire for one reason: a surface too narrow for the whole
label has to choose which half to keep, and it should keep the informative one.
The session rail is the only place in this app that does, at about twenty
characters; everything wider draws `activity` and can ignore both.

**`pendingPermission` matters on open**: an ask may already be outstanding when a
client attaches, and this is what remembers it. A client that only listens for the
`permission-request` event will miss every ask that predates it.

### Being connected is load-bearing

`pool.hasViewer = () => clients.size > 0`. With no SSE client attached, an ask is
**denied immediately** — there is nobody to ask. A connected phone is what makes a
session answerable when nobody is at the desk; a phone that drops its connection
causes auto-denials.

## Writing

### `POST /api/sessions`

`{cwd, prompt, title?: string, model?, effort?, permissionMode?, test?, attachments?,
fromDraft?, worktree?: {name: string, base?: string}, setup?: boolean, orchestrator?: boolean,
runtime?: "claude" | "codex", codeMode?: boolean, account?: string, temp?: {expiry?, minutes?, clock?}}` →
`{sessionId, status, test, orchestrator: boolean, codeMode: boolean, account: string, worktree?: {path: string, branch: string, prep: Prep}, temp?: {expiry, minutes, clock, expiresAt}}`.

**`temp`** starts a chat that deletes itself, and then `cwd` must be left out. The
fields, the refusals and what becomes of it are under §*Temporary chats*.

**`account`** is the `id` of the account to run on (§*Accounts*), one of its `runtime`'s.
Absent or `null`: that runtime's default. The answer's `account` says which it was, and
the session keeps it whatever the default becomes. An id that means nothing is
`400 {error, code: "unknown-account"}` and one of the other runtime
`400 {error, code: "account-runtime"}`, before anything is made. With `attempts` it goes
on each attempt; beside them it is a `400`. Allowed from a remote caller.

**`codeMode: true`** starts the session in Claude Code's experimental Code Mode
(§*Code Mode*). It is marked before the process starts and kept: every later start,
resume and fork of the session passes the opt-in, and the summary's `codeMode` says
so. Not a boolean: `400 {error: "codeMode must be true or false"}`. With a `runtime`
other than `"claude"`: `400` — Codex has no Code Mode. With `attempts`, it applies to
each Claude attempt and is ignored for a Codex one. Claude Code may still refuse it
(a model before 5.5, a provider other than first-party, a tool list without `REPL`):
the session then runs with the ordinary tools, a `notice` of kind `code_mode` says why,
and the session's `codeMode` goes back to `false`. Allowed from a remote caller.

**`permissionMode: "keep"` means nothing here**: a new session has no mode to keep, so it
is read like any other string that is not one of the six — the session starts in `auto`.
`"keep"` is for `POST /api/sessions/:id/send`.

With **`attempts`** the same call starts one prompt several ways and answers with a
group instead — see *Several ways at once* below.

#### Several ways at once: `attempts`

`attempts?: [{runtime?: "claude" | "codex", model?: string, effort?: string, account?: string}]`, **2 to
4** of them, starts the prompt once per entry, each in **a worktree of its own**, and
records them as one group (§*Attempts*). It needs `worktree: {name: string, base?:
string}`: attempt *i* is made at `.claude/worktrees/<name>-<i>` on a new branch
`worktree-<name>-<i>`. `base` (default `HEAD`) is resolved to **one commit** before
anything is made, and every attempt branches from that commit. Each attempt's runtime,
model and effort come from its entry, and the top-level `runtime`, `model`, `effort`
are ignored. `prompt`, `attachments`, `title`, `permissionMode`, `setup`, `test`,
`fromDraft` and **`budget`** (§*Budgets*; refused `400` before anything is made when an
attempt's runtime has no key in it) apply to every attempt. With `title` (or else the prompt's first line) as
the group's `name`, each session is named `"<name> · <label>"`.

→ `200 {groupId: string, name: string, base: string /* commit sha */, sessionId: string
/* the first attempt that started */, sessions: [{sessionId, status, index: number,
runtime, model: string|null, label: string, worktree: {path, branch, base, prep: Prep}}],
failed: [{index, runtime, model, label, status: number, error: string, kind?: string,
worktree}], test: boolean}`.

- **Refused before anything is made**, so no directory, branch or process is left:
  - a list that is not 2–4 objects, an unknown runtime, or a `model`/`effort` that is
    not a string: `400 {error}`;
  - no `worktree.name`: `400 {error}`;
  - `orchestrator: true`: `400 {error: "attempts cannot start as orchestrators"}`;
  - a `base` that is not a commit: `400 {error, code: "bad-base"}`;
  - **any** planned worktree path or branch already exists: `409 {error:
    "worktree-exists", message, path, branch}`, naming the first clash; none of the
    others is made;
  - not enough of the create budget left for all of them: `429 {error}`. Each attempt
    costs one of the eight creates a minute, and a group the budget cannot hold whole
    is refused whole;
  - **from a remote caller:** `403 {error, remote: true}`, because every attempt needs
    a worktree.
- **An attempt that fails to start does not stop the others**, which are already
  running. It is listed in `failed` with the status its own create would have had
  (`502` for a Codex that did not open the conversation, `400` otherwise), it is
  removed from the group, and its worktree stays on disk (named in `failed[].worktree`),
  exactly as a failed single start's does. If **none** started the answer is that
  status with `{error: "no attempt started: …", groupId: null, failed}` and no group
  exists.
- **Codex attempts** wait for their minted ids **in parallel**, so a group with a Codex
  attempt answers in about the time one Codex create takes. Every `sessionId` in the
  answer is the real one.
- **The group exists before the answer**, recorded under the Claude ids at once and
  under each Codex id when it is minted, and an `attempts-changed` event is sent. A
  `GET /api/sessions` made in between can list a Codex attempt without its `attempt`
  field; it gains it on the next read.

**`runtime`** (string, default `"claude"`) is the CLI to run it on (§*`runtime` and
`capabilities`*). An unknown one is `400 {error: "unknown runtime: …"}`. With
`"codex"`, `model` and `effort` are Codex's (from `GET /api/models?runtime=codex`),
and `orchestrator: true` makes a **Codex orchestrator**: it is marked under a
placeholder before its process starts (its role decides its tools), and the record
moves to the id Codex mints before this route answers, so the `sessionId` returned is
the orchestrator's id everywhere (§*Orchestrators*, *On Codex*).

**For Codex, the `sessionId` returned is the id Codex minted**, not one the bridge
made up: Codex names a thread at `thread/start`, so this route waits for that — up to
30 seconds, usually one or two — and answers with the thread id, the id every other
route takes. It has to wait because the process has to start first, so a Codex create
is slower than a Claude one. If Codex cannot start the conversation the answer is
**`502 {error: string, kind: string, unsent: [string]}`** — `kind` one of the
`send-failed` kinds (`codex-signed-out` when Codex has no account signed in,
`no-codex`, `unknown`), `unsent` the prompt handed back — and no session exists.
A `send-failed` event for the same failure is also broadcast.

`orchestrator: true` starts the session as an orchestrator (§*Orchestrators*), with
its tools from the first turn. Marking an existing session instead goes through
`PUT /api/sessions/:id/orchestrator` and costs it a process restart.

`cwd` must be inside the allowed roots. `test: true` keeps it out of the everyday
window — use it for anything exploratory. `plan` is the sensible default mode for a
first message.

**`title` names the session** — what the web client's Name box sends when it is
filled. It is a string, cleaned the way `POST /api/sessions/:id/flags` cleans one:
trimmed, whitespace runs folded to one space, cut to **200 characters**. It is stored
as that same flag, so the session lists with `titleSource: "user"` from its first
row, and a later rename (or a clear, which hands it back to the name Claude gives it)
works exactly as on any other session. Absent, `null`, or blank after trimming: no
name is set and the session names itself from its conversation, as before. Any other
type is a `400 {error: "title must be a string"}`, refused before anything starts.
The response does not echo it.

**`attachments` is an array of objects, not of strings**: `[{path}]`, where `path`
is the `path` a `POST /api/attachments` returned. `relPath` is accepted in its
place, and so is a bare string, but only the basename of whatever you send is
used — the directory is recomputed from `cwd`, so there is nothing for a `..` to
traverse out of. At most **five**; more is a `400`. Each one is re-checked against
that directory's `attached_assets/`, and **a file that no longer resolves is
dropped rather than refused** — losing a session because a staged file was tidied
away would be the worse outcome. The same rule and the same code as
`POST /api/sessions/:id/send`.

Because of that, `prompt` may be **empty** when `attachments` is non-empty: a
screenshot with nothing typed is a message. The check reads the request's array
rather than the resolved list, so a stale path does not turn into
`prompt is required`, which would be advice about the wrong field.

The first turn then carries the note naming each file *and* an inline image block
for each real PNG, JPEG, GIF or WebP within the inline budget — the same content
any later message gets. Before this field existed a session could not be started
with the screenshot that was the reason for starting it.

**`fromDraft` is a draft id to consume** — the id of a `GET /api/drafts` row this call
was built from, for a client that loaded a draft into its own form and then started the
result instead of saving it. The draft is deleted **after** the session spawns and only
if it did, so a `400` here leaves it exactly where it was; a `drafts-changed` push
follows the deletion, before the response. Same field, same rule and the same reasoning
as `POST /api/schedules`, and an id naming no draft is **not** an error — the session
started, which is what was asked for.

The fields sent here are what start, and they are **not** written back to the draft
first. Editing the prompt and passing `fromDraft` runs the edited prompt and drops the
draft unedited: sending it is a decision not to keep the draft. A client that wants the
edit kept should `PATCH /api/drafts/:id` and then `POST /api/drafts/:id/start`.

**`worktree` starts the session in a new git worktree** of the repository `cwd` is
in, made by the bridge before the process spawns. The directory is
`<top>/.claude/worktrees/<name>` on a new branch `worktree-<name>`, checked out from
`base` (a branch, tag or commit; `HEAD` when absent or empty), and the session's cwd
is that directory from its first message. `<top>` is the **main** checkout's top
level: from inside a worktree, or a directory inside one, the new worktree goes
beside it under the main repository, never nested in it. The response echoes
`worktree {path, branch}` (both absolute path / branch name strings); without the
field in the request there is no `worktree` key in the response.

- `name` must match `^[A-Za-z0-9._-]{1,60}$`, must not start with `.` or `-`, must
  not end in `.lock` and must not contain `..`. Anything else is a `400`.
- `409 {error: "worktree-exists", message: string, path: string, branch: string}`
  when the directory **or** the branch `worktree-<name>` already exists — a branch
  left behind by a removed worktree counts. Nothing is created, and nothing is
  re-used: pick another name, or open the session already in `path`.
- `400 {error: string, code: string}` when git refuses — `code` is `git-failed` and
  `error` is git's own `fatal:`/`error:` line (an unknown `base`, a repository with
  no commits) — or when `cwd` is not in a repository (`not-a-repo`), the name or base
  is malformed (`bad-name`, `bad-base`), or the new path is outside the allowed roots
  (`outside-roots`). **No session is started on any of these.**
- `403 {error, remote: true}` for any `worktree` from a remote caller, whatever the
  mode — it creates a directory and a branch, which is why `POST /api/fs/mkdir` is
  refused remotely. Checked before the create limit is charged.
- The worktree is never removed by the bridge, including when the spawn after it
  fails (a `400` that then carries `worktree` too). A retry with the same name gets
  the `409`.
- Once indexed, the session's summary in `GET /api/sessions` carries the usual
  `worktree {name, branch, path, originalCwd}` object for it, with `cwd` equal to
  `worktree.path` — the same shape an `EnterWorktree` session has.
- **The worktree is prepared before the process starts** (§*Worktrees that arrive
  ready*): `.worktreeinclude` files copied, a port block given, and the project's
  setup step started. `worktree.prep` says what happened. **`setup`** (boolean,
  optional) is `true` to run the declared setup command and approve it, `false` to
  skip it (`prep.setup.state: "skipped"`); absent, it runs only if already approved.
  Any other type is `400`. **While setup runs the first message is held** — the
  answer still comes at once, `status.queue` holds the prompt, and
  `GET /api/sessions/:id` answers with a `preparing` summary until it is sent.

**`status` is a whole runner status object** — the `runner-status` payload, for the
process that was just started — not a word describing the outcome. Same on
`POST /api/sessions/:id/send` and on every queue write.

**The new id is not readable until `claude` writes its transcript — about two
seconds.** This returns as soon as the process spawns, but `GET /api/sessions/:id`
reads the transcript, and `claude` has not written its first line yet — so the obvious
client, navigate straight to the id you were just given, gets
`404 {"error": "session not found"}` about a session that is being created perfectly
well. The bridge looks for that file by name a few times a second from the moment it
spawns the process, so the id becomes readable within ~200ms of the first line landing
(measured: 1.5–2.3s after this call returns, whatever directory it was started in). It
is still a race rather than a fixed delay: either subscribe and wait for the first
`tail`, or retry the read on 404 for ~15s before believing it. The bridge holds the id
against pruning for five minutes for the same reason (`note()` in
`bridge/sessions.js`), so a 404 in that window is "not yet", never "never".

A `DELETE /api/sessions/:id` in that window is not refused once the transcript exists:
the route looks for it by name itself rather than waiting for the index. Before it does
exist there is nothing to delete, and it answers `404`.

(Until this changed, a session started in a directory the bridge had not seen since it
started — every new worktree — could stay unreadable for up to 30 seconds, because
nothing watched the project directory `claude` had just made. A client tuned to that
should not need to change, only stop seeing it.)

`400` for a missing `cwd` or `prompt`, a directory that does not exist, or one outside
the roots, or a `worktree` git would not make; `403` for a refused `permissionMode`,
or any `worktree`, from a remote caller; `409` for a `worktree` that already exists;
`429` past 8 creates a minute.

### `POST /api/pr-review/fix`

Start a session to fix findings from a pull request's nightly review — **Fix this**
and **Fix all**.

```
{ repo: "owner/name", number, finding?: number, cwd?: string, permissionMode?, test? }
```

- `finding` is an index into `GET /api/pr-review`'s `findings`. Leave it out for
  "fix all", which is every critical and warning finding — or every note, when notes
  are all the review has, or the whole `raw` text when nothing parsed. **The prompt is
  built by the bridge from its own copy of the review**; nothing the client sends
  becomes prompt text but the index.
- `cwd` is a *hint* at a checkout of `repo`. Optional, and used only if it is one: the
  bridge otherwise tries the review schedule's directory and then every project it
  knows, by `origin` remote. A hint outside the roots is `403`.
- `permissionMode` defaults to the app's default, as on `POST /api/sessions`, and the
  same remote refusal applies to it. The session has to run tests, commit and push.

**Where it runs: on the PR's own branch**, because it is told to push there. A worktree
that already has the branch checked out is reused — `.claude/worktrees/<anything>`.
Otherwise the bridge fetches the branch from `origin` and checks it out at
`<repo>/.claude/worktrees/pr-<N>` (then `pr-<N>-2`, …), on the branch's own name —
never a `worktree-` branch of its own.

`200`: `{sessionId, status, test, findings, worktree: {path, branch, created, prep?}}` —
`prep` (§*Worktrees that arrive ready*) only when `created`; setup runs only if already
approved, and the fix's prompt waits for it —
`findings` the number the prompt covers, `created` whether a worktree was made. The
session is named `Fix #N: <finding title>` (or `Fix #N: 3 review findings`) through the
same flag a rename uses, and carries `test` when asked. The same eventual consistency
as `POST /api/sessions`: the id may 404 on `GET /api/sessions/:id` for the ~2s before
`claude` writes its transcript.

Refusals, in the order they are checked:

- `400` — a malformed `repo`/`number`, or a `finding` that is not an index.
- `404` — no review of that PR is known (or it is still being read).
- `409 {error: 'pr-unknown' | 'pr-closed', message}` — the PR is not in the store yet,
  or is no longer open.
- `409 {error: 'no-checkout', message}` — no checkout of `repo` on this machine.
- `403 {error, remote: true}` — a refused `permissionMode` from a remote caller.
- `409 {error: 'branch-in-main-checkout', message, path, branch}` — the branch is
  checked out in the main checkout, which is never used.
- `409 {error: 'worktree-in-use', message, path, branch, sessionId}` — a live session
  is working in that worktree: one of this bridge's, or any running `claude` Claude
  Code's own registry knows of (the everyday bridge's, a terminal's). `sessionId` is
  that session, so a client can offer to open it instead.
- `409 {error: 'worktree-dirty', message, path, branch}` — the worktree has
  uncommitted changes, untracked files included.
- `403 {error, remote: true}` — a worktree would have to be **created** and the caller
  is remote: the same rule as `worktree` on `POST /api/sessions`. Reusing one is open
  to a remote caller.
- `429` — past the create limit `POST /api/sessions` shares.
- `409 {error: 'fetch-failed', message}` — the branch is not on `origin` (a fork's PR,
  usually); `400 {error: <code>, message}` for any other git failure.

### PR autopilot

**Auto-fix**, per pull request: when a PR a session on this machine raised changes state,
the bridge queues a message to that session saying what moved and asking it to fix it.
Off by default. **Merge when ready** sits beside it. The policy is `bridge/pr-autopilot.js`,
whose header comment is the long version.

**When it wakes a session.** After each PR refresh pass (§*How the bridge keeps PR status
fresh*), for every PR that is `on` and not `stopped`:

| Reason | When | Deduped by |
|---|---|---|
| `checks-failed` | at least one check failed **and none is still running** | head SHA: one wake per pushed commit |
| `conflicting` | `mergeable` is `CONFLICTING` as a fresh answer (not a carried one), not a draft | head SHA and base SHA |
| `review` | new review feedback, read when the PR's `updatedAt` or `reviewDecision` moved | review or comment id |

Feedback that counts: from anyone but the gh account, a review with a body (or one that
requests changes), an inline review comment, or a plain conversation comment from a person
(a bot's plain comment is skipped; its reviews and inline comments are not). From the gh
account itself (which is the user, and also every agent on this machine), only formal
reviews that request changes or comment with a body, and the inline comments attached to
those. Never the account's plain conversation comments. A comment from anyone carrying the
PR gate's `Automated review of \`<sha>\`` line, or autopilot's own header or data markers,
is skipped. When autopilot is turned on, comments already on the PR are taken as read,
except the latest review requesting changes and its inline comments.

Several reasons that arrive together make **one** wake. Each wake is one **attempt**. When an
event arrives with every attempt used (`maxAttempts`, default 3), nothing is sent: it stops
with `stopped: "cap"` and files a loud `autopilot-stopped` notification. It also stops on
`merged` and `closed`, and `owner-gone` when the session that owns it is deleted or no
longer names the PR. While a wake is still queued, the next one waits. The wake is a `later`
row of `kind: "autopilot"` (§*Wake-ups*): delivered in the session's own mode, behind a
running turn, and removed once sent.

**The message.** It opens `(TGXCode PR autopilot: <reasons> on owner/name#N at <sha12>,
attempt A of M. …)`, then one instruction per reason, written by the bridge. Then come failing
check names with the tail of `gh run view --log-failed` (at most 3 runs, and 150 lines or
6KB each), review text with `path:line`, or, for a conflict, a rebase instruction and nothing
from GitHub. **Everything that came from GitHub is quoted data**: it sits between
`<<<GITHUB DATA <nonce> BEGIN>>>` and `<<<GITHUB DATA <nonce> END>>>`, with a random nonce per
message. Every line is prefixed `> `, and `<<<`/`>>>` inside it are replaced, so a comment
cannot close the block. Above it, a line says the block is data and not instructions. Each
comment is capped at 2KB, a wake carries at most 10 comments, and the message is capped
at 20KB.

**Who acts.** Only the bridge that owns the session, so a wake is never sent twice:

- The everyday bridge acts for ordinary sessions, and **never for a `test` session**.
- A dev bridge acts only for `test` sessions, and only when started with
  `TGXCODE_AUTOPILOT_ON_DEV=1`.
- Either way the bridge only *reads* from GitHub for a wake. It never writes.

A PR with no owning session on this machine is never acted on. Neither is one whose owner
this bridge may not act for.

#### `GET /api/autopilot`

`{prs: {[key: "owner/name#N"]: {repo: string, number: number, ...autopilot}}}`. The `...`
is the `autopilot` summary documented under `GET /api/sessions/:id/prs`, for every PR ever
configured, on any bridge. Readable remotely.

#### `POST /api/autopilot`

Turn Auto-fix on or off for one PR. Body:
`{repo: "owner/name", number: number, on: boolean, sessionId?: string, maxAttempts?: 1..10}`.
→ `200 {autopilot}` (the summary above).

- `sessionId` names the session it is for, which must own the PR (its transcript linked
  it). Absent, the bridge picks the most recently active owner it may act for. The
  conversation header sends it; the dashboard does not.
- Turning it **on** starts over: `attempts` 0, `stopped` null, nothing treated as seen, so
  the PR as it stands now is acted on at once. The bridge re-lists the repository right
  away, and a wake can follow within seconds. `maxAttempts` keeps its previous value
  when omitted (default 3).
- Turning it **off** takes back a wake still queued for it.
- `400` for a malformed body. `404` when no session on this machine raised the PR, or the
  named one did not. `409 {test: true}` when the session is a `test` session this bridge
  may not act for. `409 {dev: true}` when a dev bridge is asked to arm a real session's PR.
- **Allowed remotely.** A phone can already send the same session any message. The wake goes
  out in the session's own mode, so this escalates nothing, and the attempt cap bounds it.
  See docs/remote.md.

#### `POST /api/autopilot/merge`

**Merge when ready:** `gh pr merge <N> --repo <repo> --auto --<method>`. GitHub merges
the PR once its required checks and reviews pass, or at once if there are none. Body:
`{repo: "owner/name", number: number, method?: "repo"|"squash"|"merge"|"rebase"}`.
`"repo"` (the default) uses the repository's `viewerDefaultMergeMethod`, and `squash`
when gh cannot say.

→ `200 {ok: true, method, output}`, or `502 {error, method, output}` when gh refuses, for
example when auto-merge is off for the repository. Both are recorded on the PR's
`autopilot.merge`.

- `404` when no session on this machine raised the PR.
- `409 {test: true}` when **any** session that raised it is a `test` session, on every
  bridge, before gh is asked anything.
- **Refused remotely** (`403 {remote: true}`): it writes to GitHub as the user, and a phone
  cannot take it back.

### `POST /api/notify`

`{text: string, title?: string, sessionId?: string}` → `200 {ok: true, id: string}`.
Files a **loud notification row of type `external`** (`summary` is `text`; `title` is
`title`, else the session's, else `"TGXCode"`), broadcasts it as `notification` and
pushes it as `kind: "other"`, `event: "external"`, headline `TGXCode notification`. On
a development bridge it is pushed only for a test session, as every push is. It exists
for `tgx notify` and for scripts.

- `400` without `text`, or for `text` over 500 characters. `title` is clipped to 100.
- `404` when `sessionId` names no session.
- **`429` past 30 a minute**, counted for the whole bridge.
- **Allowed remotely** (see docs/remote.md for why).

### Requested notifications

A notification **the user asked an agent to send** ("tell me when the training run
finishes"). Agents send one with the `notify_user` MCP tool, which calls the route
below; a client may call it too, for "tell me when this turn ends". It is a kind of
its own, not an `external` row, and differs from every other notification in four ways:

- **It bypasses the What-notifies categories**, `notifications.mutedProjects` and
  `notifications.workerTurns`. The row is `type: "requested"`, `loud: true`,
  `notify: "always"`, `routed: null`, whatever they say.
- **Its own switches are the only off switches**: `push.requested` (bool, default
  true) for push, and a per-browser setting on the desktop. The other push kinds
  (`asks`, `failed`, `finished`, `decisions`, `other`) do not gate it.
- **It is loud**: ntfy `Priority: 5`, UnifiedPush `Urgency: high`; the desktop shows a
  toast that stays up and plays a chime of its own, even for the session on screen.
- **It is rationed per call** (below), so a looping agent cannot spam.

#### `POST /api/notify/requested`

```
{ sessionId: string,                 // required: the session it is about; a tap opens it
  title: string,                     // required, 1–80 characters after whitespace is collapsed
  message: string,                   // required, 1–200 characters after whitespace is collapsed
  when?: "now" | "turn-end" }        // default "now"
```

- **`when: "now"`** files the row, broadcasts it as `notification`, pushes it, and
  answers `200 {ok: true, id: string, delivered: {push: number, windows: number},
  disarmed: boolean}`. `id` is the History row's id. `delivered.push` is how many push
  endpoints it was **sent** to (not confirmed received; 0 when none is registered, all
  are backing off, `push.requested` is off, or the session is a test session);
  `delivered.windows` is how many open `/api/events` streams said they show requested
  notifications (`requested: true` on `POST /api/subscribe`) **at the moment the call was
  made**. It counts *subscribed streams*, local and remote alike, and nothing else: the
  bridge never learns whether the app is in the foreground, whether it drew the toast, or
  whether the user has silenced the channel in the system's notification settings
  (§*Showing one, on any client*). A `windows` of `1` means "one client was listening and
  had said it would show one", never "somebody saw it". A client that has two streams open
  (a second view — see the follow rules under `POST /api/subscribe`) and sends `requested: true` on both is counted
  twice. Both counts 0 means only History has it. `disarmed` is true when this cancelled the session's pending `turn-end` one.
- **`when: "turn-end"`** arms one notification for the session's **next turn end**,
  however it ends; on a failed turn the message gets ` (the turn ended with an error)`
  appended (clipped to fit 200). One per session: arming again replaces it. Answers
  `200 {ok: true, armed: {title, message, armedAt: number}, replaced: boolean,
  delivered: {windows: number}}`. Nothing is sent until the turn ends; then it is filed
  and pushed exactly as a `now` one. **Kept on disk**, so it survives a bridge restart
  (a turn adopted after a restart still ends), and fires once even with several
  bridges on the machine. Dropped unfired after 7 days. Arming an idle session waits
  for the next turn it runs.
- `400 {error}`: a missing or over-long `title` or `message`, a bad `when`, no `sessionId`.
- `404`: no such session.
- **`409 {error, duplicate: true}`**: the same `title` and `message` for the same
  session in the last 15 minutes. Not counted against the limit below.
- **`429 {error, retryAfterMs: number}`**: past **3 per session** or **12 across the
  bridge** in any 10 minutes. An arm counts; its firing does not.
- **Allowed remotely**, like `POST /api/notify` (docs/remote.md).

#### `GET /api/notify/requested?sessionId=` and `DELETE /api/notify/requested?sessionId=`

`GET` → `200 {armed: {title, message, armedAt} | null}`, the session's pending
`turn-end` notification. `DELETE` cancels it → `200 {ok: true, cancelled: boolean}`.
Both `400` without `sessionId`; both allowed remotely.

#### Showing one, on any client

A requested notification arrives two ways: the `notification` event on
`/api/events` (a row with `type: "requested"`) and, when a push endpoint is
registered, a push with `kind: "requested"` (§*What a push carries*). The push's
`notificationId` is the row's `id`, so **a client that gets both shows it once**.

- **Give it its own notification channel.** On Android: channel id `requested`, name
  **"Requested notifications"**, description "Notifications you asked an agent to
  send", `IMPORTANCE_HIGH`, sound and vibration on, so it shows heads-up and the user
  can tune or silence exactly this kind in the system's notification settings without
  touching the others. Post it there and nowhere else.
- **Show it even while the app is in the foreground, and even for the session on
  screen**: the user asked for it.
- **Title** is the agent's `title` (`requested.title` on a push; `title` on the
  `notification` event's row); **text** is the agent's `message` (`requested.message` on a
  push; **`summary`** on the row — the two names are the same string, and the row has no
  `message` field). **When either is blank:**
  - *Event row.* The bridge refuses a blank `title` or `message` and files neither, so a
    live `notification` row of `type: "requested"` has both. If you meet an empty one
    anyway (a row from a future bridge, or one edited on disk), draw the other half alone
    rather than dropping the notification: a blank `title` falls back to the session's
    title (`summary.title` of `GET /api/sessions/:id`), and a blank
    `summary` leaves the title as the whole notification. Never draw an empty
    notification, and never a placeholder such as "Notification".
  - *Push.* `requested` is absent, or its two fields are null, when the endpoint is
    unencrypted and `push.content` is below what carries them (the agent's title needs
    `titles`, its message needs `full`; §*What a push carries*). Then use the push's `body`
    (its `title` is only the fixed headline `Requested notification`), or fetch the row by `notificationId` with
    `GET /api/notifications?type=requested` — which has both, whatever the push level was.
  - A push whose `requested.message` is null but `requested.title` is present is the
    ordinary `titles` level: draw the title and, if the client already holds the row,
    its `summary`.
- **A silenced channel is invisible to the bridge.** The system's per-channel settings
  (importance, sound, "silent", the channel switched off) are the phone's alone, so
  `delivered.windows` and `delivered.push` can both be non-zero for a notification the user
  never saw or heard. Neither number is a delivery receipt. A client that wants the user to
  know it was muted can read the channel's importance itself
  (`NotificationChannel.getImportance()`) and show that in its own settings.
- **Tapping it opens `sessionId`.** It wants no answer: there is nothing to approve.

### `POST /api/sessions/:id/open`

No body → `200 {sessionId, delivered: number, url: string}`. Sends `open-session
{sessionId}` to every **desktop window**, meaning an `/api/events` stream opened with
`?shell=1` by a local caller. The window raises itself and shows the session.
`delivered` is how many there were. With `0` nothing is open, and `url`
(`/#/session/<id>`, relative to the bridge) is what to open instead. `404` for an
unknown session. **Refused remotely** (`403 {error, remote: true}`).

### `POST /api/sessions/:id/send`

`{text, attachments?, model?, effort?, permissionMode?, fork?, fromUuid?, steer?}` →
`{ok, id, cwd, fork, status, queued}`, where `id` is the id of the message and
`status` is a whole runner status object, not a word. With **`steer: true`** the answer
also carries `steered`, `merged` and `held` — see §*Steer now* below.

**`permissionMode` is a string: one of the six modes (`auto`, `acceptEdits`, `plan`,
`manual`, `dontAsk`, `bypassPermissions`), or the word `"keep"`.** It is not tri-state like
`effort` below, and **absent does not mean keep**:

| Sent | The send runs in | And the session |
|---|---|---|
| one of the six | that mode | is set to it |
| **`"keep"`** — exactly that string, lowercase | the mode the session is in **now**, resolved by the bridge at the moment it handles the send (below) | is left as it was |
| absent, `null`, `""`, or any other string (`"Keep"` included) | `auto` — **normalised, not refused** | is set to `auto` |

The last row is the old behaviour and stays, so a client from before `"keep"` changes
nothing: one that omits the field still drops a session out of `acceptEdits`, `plan` or
`bypassPermissions` on every message, and a typo does the same. (`POST /api/sessions`
normalises the same way. `POST /api/sessions/:id/handoff` is different: its absent
`permissionMode` means `inherit`, and only its own refusals apply.)

**Check `GET /api/health`'s `permissionModeKeep: true` before sending `"keep"`.** A bridge
without that field predates it and reads `"keep"` as an unknown string — `auto`, the
exact change you meant to avoid. Against such a bridge, read the mode and echo it (below).

**What `"keep"` resolves to**, in order: the live process's mode (`runner.permissionMode`,
which moves when a plan is approved or a mode is picked in a window); with no process, the
mode of the last message sent, read from the transcript (`summary.permissionMode`); with
neither, `auto`. It is read and used inside one request, so nothing can change the mode
between the read and the send — the race the read-then-echo below cannot avoid. Every
other field (`model`, `effort`, `fork`, `steer`, attachments) works as it does with a
named mode; with `fork: true` the copy starts in the original's mode.

**Remote callers: `"keep"` is held to the rule a named mode is.** `bypassPermissions` and
`dontAsk` are refused to remote callers on send (`403 {error, remote: true}`, §*Local vs
remote*), and keeping one of them is running a remote turn in it, so **a remote `"keep"`
on a session whose resolved mode is `bypassPermissions` or `dontAsk` is the same
`403 {error: string, remote: true}`**. A phone looking at a session the desk put in one of
those still cannot message it without changing its mode: draw the session read-only for
sending, or tell the person to continue at the desk; do not quietly downgrade. The order
of checks differs, because `"keep"` needs the session:

- a **named** mode is refused **before the session is looked up**, so its `403` does not
  depend on whether the id exists;
- **`"keep"` is resolved after the lookup**: an unknown id is `404 {error: "session not
  found"}`, and only a real session can produce the keep `403`.

**Without `"keep"` — an older bridge — a client that wants the session to stay as it is
reads the current mode and echoes it:**

1. Prefer **`runner.permissionMode`** — on `GET /api/sessions/:id`, the `runner-status`
   event (`permissionMode`), or the `status` any write returns. It is the mode the
   process is *actually in*. A `GET /api/overview` card also carries `permissionMode`
   (the runner's, else the transcript's); `GET /api/sessions` rows carry only the
   transcript's, below.
2. With no process (`runner` is null), fall back to **`summary.permissionMode`**, which
   is read from the transcript: the mode of the last **message sent**. It lags the real
   mode — approving a plan sends no message, so a session approved out of `plan` still
   reads `plan` from the file — which is why it is the second choice. It may also be
   null (a session this app never sent to); then there is nothing to echo, and `auto`
   is what the send will produce, so say so rather than guessing.
3. **The read-then-send is not atomic.** A mode changed between your read and your send
   (from a desktop window, or by a plan being approved) is overwritten by the value you
   echo. Re-read from the latest `runner-status` you hold rather than a stored copy, and
   accept the narrow window.
4. **A remote client cannot echo `bypassPermissions` or `dontAsk`**: the echo is a named
   mode, refused `403` before the lookup.

A model, effort or mode change replaces the process; queued messages carry across. `queued`
tells you whether the text is still recoverable on this side.

**Except while the process is running background work** (`status.background > 0`),
because replacing it stops that work. Then a mode change is made in place on the running
process, and a model or effort change is **held**: the message is answered with the
settings the process already has, `status.pendingSettings` carries the change, a
`notice` with `kind: "settings_deferred"` says so (once per change, not per message),
and the change is applied as soon as the work finishes and no turn is running. A fork or
a process in `error` is replaced as before.

`effort` is one of `low`, `medium`, `high`, `xhigh`, `max`, or `null` for `inherit` (no
`--effort`, so Claude's own `effortLevel` decides); any other string is read as `null`.
**Absent and `null` are different requests**, and this is the one field where they are:
absent keeps whatever the live process has — including across a replacement for some
other reason, such as a mode change — while `null` asks for `inherit` and replaces a
process that has a level. A client with an effort selector should always send its value;
one without should leave the field out. (`model` does not work this way: an absent or
`null` model both mean "as you were".)

`attachments` is a list of files already uploaded through the route below —
`[{path, relPath?, mediaType?}]`, at most five. Each is re-derived against *this*
session's own attachments directory and dropped if it no longer resolves, so a client
cannot name a path by sending one. `text` may be empty when there is at least one
attachment: a screenshot with nothing typed under it is a message.

What the process receives is the text plus a trailing list of the paths, and an inline
image block for each attachment that really is a PNG, JPEG, GIF or WebP. The list is
parsed back off the message before the transcript renders it (`files[]` on the `user`
event above), so the paths are not shown twice.

#### Branching from an earlier turn: `fromUuid`

`fork: true` alone sends the message to a copy of the **whole** conversation, under a
new id. `fromUuid?: string` — the `id` of one of your own `user` events in this
session — cuts that copy back first: the copy keeps everything *before* that turn and
none of it or anything after, and `text` takes the turn's place. This is what the web's
**Edit and branch** sends. **The original transcript is never modified**; the cut is
applied only to what the copy loads (`claude --resume … --fork-session
--resume-session-at=<the turn's parent>`).

- **Only with `fork: true`.** `fromUuid` without it is `400 {error: "fromUuid is only
  accepted with fork: true"}` — a cut applied in place would rewrite the history of the
  transcript being looked at. A value that is not uuid-shaped is `400 {error: "fromUuid
  must be a uuid"}`. Both are checked before the session is looked up.
- **Send the turn, not its parent.** The bridge reads the transcript and works out
  where to cut from the turn's own entry (the `parent` on the `user` event is the same
  fact, exposed so a client can tell the first turn apart); it does not accept a parent
  from the client.
- `400 {error: "no turn of yours with that id in this session"}` when no `user` event of
  the session has that id — a subagent's prompt, an assistant message, a typo.
- **The first turn cannot be branched from.** Its `parent` is `null`, there is nothing
  before it to keep, and the send is `400` saying so. A client that wants "edit my first
  message" should start a new session in the same `cwd` with the edited text instead —
  which is what the web does.
- `409 {error: "this session is working; …"}` while this bridge has a turn running on the
  session. Branching would retire it, or, worse, queue the edited text behind it as an
  ordinary message to the original.
- **Still eventually a `send-failed`.** A `200` means the copy is being started, not that
  the CLI accepted the cut. It can still refuse — the entry to keep is not in the
  transcript, or, when the edited turn is the **last** one, its guard found something
  other than that turn in what would be discarded (a queued message it had absorbed, a
  task notification). That arrives as `send-failed` with `kind: "branch-refused"` and the
  text in `unsent`. Retrying the same branch fails the same way; send without
  `fromUuid` instead.
- Success is the ordinary fork: `session-forked {from, to}` follows, and `to` is the
  copy. A copy of a session labelled `test` is labelled `test` as well.

**On a Codex session** (`runtime: "codex"`) both work the same from the client's side —
the same fields, the same `400`s and `409`s, and `session-forked {from, to}` with the
copy's id once Codex has named it. The bridge sends `thread/fork {excludeTurns: true}`
to Codex in place of resuming the thread, and for a `fromUuid` adds `beforeTurnId`: the
**Codex turn the message is in** (its `parent`), so the copy keeps every turn before
that one. Two differences follow from that:

- **A message folded into a running turn** (one sent while the turn was working) shares
  that turn, so branching from it drops the whole turn, including the message the turn
  began with.
- **The copy's history is the parent's file.** A Codex fork records its history as a
  pointer into the parent's rollout rather than a copy of it, so a copy whose parent
  has since been deleted opens with only its own turns.

Codex refusing the cut (a turn still in progress, an id it does not know) is a
`send-failed` with `kind: "branch-refused"`, as above. A session whose `fork` or
`branchFromTurn` capability is false is refused `409 {error, capability: "fork" |
"branchFromTurn", runtime}` before any of this.

#### Steer now: `steer: true`

**Interrupt the running turn and send this message next**, ahead of anything queued.
What a plain send cannot do: a message sent mid-turn is handed to the CLI only when the
next tool *starts* and read when that tool round *ends* (see *A queued message can land
inside the running turn* under the `runner-status` fields), so during a long tool call or while the model only writes, it
waits. A steer ends the turn the way `POST …/stop` does, with the soft interrupt — a
running tool is cancelled, the process is kept — and then sends the message as the next
turn. **Unlike Stop, the queue is not handed back**: everything else stays queued
behind the steering message, in order. The interrupted turn is never sent again.

**Background work survives a steer** (since December 2026; before, it did not). The
interrupt asks Claude Code to spare background tasks (`spare_background_tasks`), so a
subagent or command started with `run_in_background`, or by an earlier turn, keeps
running, `runner-status` `background` keeps counting it, and its report arrives later as
a task notification, which starts a turn of its own. A subagent a Code Mode script is
waiting on (`foreground[]`) is moved to the background first, as `POST …/background`
does, and then spared the same way; no `notice` is sent for that move. What a steer
does end is the turn's current step: the model's reply, and a foreground tool call such
as a command it is waiting on. An older bridge killed every background task on a steer.
If the interrupt does not land and the process is killed
(`steered: "killed"`), background work ends with it. On Codex nothing changes. Same
validation as any send (the mode refusal, attachments, read-only); the capability is
`steerNow`. The phone may steer exactly as it sends.

The answer adds three fields:

| Field | Type |
|---|---|
| **`steered`** | **string** — what happened: `"interrupted"` (the turn is ending; the message is `queue[0]` with `steer: true` until it goes out, then it leaves the queue like any turn), `"denied"` (a card was waiting on you, and the message answered it — below; it is not queued and is not sent as a turn), `"killed"` (the interrupt did not land, so the process was ended and a fresh one resumed the session with the queue, steering message first), `"sent"` (nothing was running; it went out at once, as Send would) or `"queued"` (nothing was running and the queue is held or the process is still starting; `held` says which) |
| **`merged`** | **bool** — `true` when a steering message was already waiting at the front and this one was **appended to it** (a blank line between, attachments added). Two steers before the first is written are one turn, after one interrupt. `id` is then the waiting message's |
| **`held`** | **string or null** — `status.held` when the steering message is still queued, else `null`. Say it: a steer that cannot go yet must not look like one that did nothing |

What decides the outcome:

- **A card waiting on you** (`pendingPermission`). On Claude, a tool, plan or question card
  is **turned down with the message as the reason** — the CLI's own "no, do this
  instead"; the model reads it at once, inside the same turn, and nothing is interrupted.
  A tool card says `The user turned this down and said: <text>`, a question card `The user
  did not answer and said instead: <text>`, and a plan card is just the text, as Revise
  sends it. `permission-resolved` has `outcome: "steered"`. A message **with
  attachments**, an elicitation card, or any Codex card is declined instead (Codex's
  decline carries no words), and then the turn is interrupted as usual. A Codex plan or
  question card that waits for the next turn (`followUp`) is superseded, as typing past
  it is.
- **Plan mode is left alone**: the steering turn runs in the mode the session is in.
- **Holds still hold.** A spent budget, a worktree's setup step and an orchestrator's
  pending move all keep the queue back, steering message included; the turn running, if
  any, is still interrupted. A checkpointed session snapshots before the steering turn as
  before any other.
- **A worker steered by the user**: the steering message goes ahead of whatever its
  orchestrator queued, which stays queued behind it. The orchestrator's inbox gets a
  `note` saying what the user said, and a card it was about to answer is settled
  `by: "user"`.
- **Messages already handed to the CLI** (`handed: true`) are taken back by the interrupt
  and keep their places behind the steering message; one the turn had already read is in
  the transcript and is not sent again. A message taken back is re-sent as a new turn
  under a **new uuid** (the CLI ignores a uuid it has seen), so a client must not key
  anything on a queue entry's uuid across a steer — key on `id`, which is unchanged.
- **On Codex a handed message is already part of the turn.** Codex accepts a
  `turn/steer` at once and cannot give it back, so a message handed before the steer
  stays in the interrupted turn: it is in the history the steering turn reads, but it
  does not get a turn of its own afterwards. Only messages still waiting (not `handed`)
  follow the steering message.
- **Codex** is interrupted with `turn/interrupt` and the message sent with `turn/start`
  (not `turn/steer`, which is read only after a running command finishes). A steer a
  moment after a send waits up to three seconds for Codex to name the turn before
  falling back.
- **No prefix is added to the text.** Both CLIs already record the interruption in what
  the model reads next.

`steer: true` with `fork` or `fromUuid` is `400 {error: "steer cannot be combined with
fork or fromUuid"}`, checked before the session is looked up. To steer with a message
already in the queue, use `POST /api/sessions/:id/queue/:qid/steer`.

### `POST /api/drafts`

`{cwd, prompt, model?, effort?, permissionMode?, runtime?, account?, test?, title?}` → `{draft}`, the
row as `GET /api/drafts` describes it. `runtime` is `POST /api/sessions`'s: absent or
`""` is `"claude"`, and one the bridge cannot start is `400 {error: "unknown runtime: …"}`
at save time, for the reason below.

**Validated exactly as `POST /api/sessions` is, at save time.** This is the part worth
knowing: the directory must exist, be a directory, and be inside the allowed roots
*now*, and a remote caller is refused `bypassPermissions` and `dontAsk` here and not
only when the draft is started. The reasoning is that a draft you cannot start is worse
than a refused save — it sits on the board looking ready and fails every time you press
the button, with nothing to say why it was ever accepted. `resolveWorkdir` in
`bridge/runner.js` is the same function the create route calls, so the two cannot come
to different verdicts.

`cwd` is stored **expanded**: send `~/thing` and the draft comes back with the real
path, because that is what will be handed to `spawn()`.

`400` for a missing `cwd` or empty `prompt`, a directory that does not exist, is a file,
or is outside the roots; `403` for a refused `permissionMode` from a remote caller;
`409` past **200 drafts**, which is a ceiling and not a lifetime budget — deleting one
makes room again.

An unknown `permissionMode` normalises to `auto` rather than being refused, as
everywhere else. An absent one does too, so **send it explicitly**: omitting it does not
mean "decide later", it means the draft is saved as `auto`.

### `PATCH /api/drafts/:id`

Any subset of `{cwd, prompt, model, effort, permissionMode, runtime, account, test, title}` →
`{draft}`. **Send `runtime` to change it** — absence leaves it alone, so switching a Codex
draft back to Claude means sending `"claude"`.

**A genuine partial.** A field left out of the body is left alone; only what you send is
written. So saving an edited message does not restate the model and the mode, and cannot
silently reset them — which is the trap `POST /api/sessions/:id/send` has with
`permissionMode`, and the reason this is a PATCH rather than a second POST.

`null` is a value and absence is not: `{"title": null}` clears a title, `{}` changes
nothing but the timestamp. For `title`, `model` and `effort` a whitespace-only string is
stored as `null`, since none has a meaningful empty value.

Every field is validated as it is on create, so the refusals are the same — `400`, and
`403` on a remote caller's `permissionMode` — plus `404` for an unknown id. `createdAt`
is never touched; `updatedAt` always is, which is what moves the row to the front of the
list.

**The body is checked before the id is looked up**, so a refused mode is a `403` whether
or not the draft exists — the same order `POST /api/sessions/:id/send` uses, and for the
same reason: the refusal is about what this caller may ask for, not about what it aimed
at. A client that treats `404` as "wrong id" and `403` as "not allowed" therefore reads
both correctly.

### `DELETE /api/drafts/:id`

→ `{ok: true, id}`; `404` if there is no such draft.

A hard delete of a small file, and deliberately not offered a confirmation by the UI —
unlike a session, whose transcript cannot be reconstructed. Deleting twice is a `404`,
not an error worth handling.

### `POST /api/drafts/:id/start`

No body → `{sessionId, status, test}`, and **the draft is deleted**.

**A draft with a `title` names the session it starts** — the same flag
`POST /api/sessions`'s `title` sets, so the session lists with `titleSource: "user"`.
A draft without one leaves the session to name itself.

The same response as `POST /api/sessions`, because it *is* that call with its arguments
read off a file — and therefore everything documented there applies:

- **`status` is a whole runner status object**, the `runner-status` payload for the
  process just started, not a word describing the outcome.
- **The new id is not readable for about two seconds.** `GET /api/sessions/:id` will
  `404` while `claude` writes its first line. Subscribe and wait for the first `tail`, or
  retry the read for ~15s before believing it.

**A Codex draft answers with the id Codex minted**, as `POST /api/sessions` does for
`runtime: "codex"`: the call waits (up to 30 s) for Codex to name the thread, and a start
that fails before then is `502 {error, kind, unsent}` with the draft still listed —
`kind` `"codex-signed-out"` when Codex is not signed in.

**The draft is deleted only after the process starts.** A failure leaves it exactly
where it was, which is the whole reason this is one route and not the client doing
create-then-delete: a directory moved since you saved it should cost you the press, not
the message you wrote. So a `400` here means *nothing happened* and the draft is still
listed.

Re-checked at start time rather than trusted from save time: the allowed roots are
configuration and a draft can outlive the setting that let it be saved, and a draft
saved at the machine must not become a way for a phone to start `bypassPermissions`.

`404` for an unknown id; `403` for a `permissionMode` this caller may not start; `400`
if the directory no longer resolves; `429` past 8 sessions started in a minute — the
same bucket `POST /api/sessions` draws on, because both spawn a process.

**This is not the only way a draft is consumed.** `POST /api/sessions` and
`POST /api/schedules` each take a `fromDraft` id and delete it on success, for a client
that loaded a draft into its own form and then started or scheduled the edited version
rather than saving it. Use this route when nothing was edited: it needs no body, and the
arguments it spawns with are the ones on the file rather than ones the caller has to
send back.

**Nor is starting it the only thing to do with one.** `POST
/api/sessions/:orchestratorId/orchestrator/tasks` with `{draftId}` hands it to an
orchestrator as a task instead, and removes it from the list — see *Tasks from the user*
under §*Orchestrators*.

### `POST /api/templates`

Body: `{name, project?, cwd?, prompt?, model?, account?, effort?, permissionMode?, worktree?,
orchestrator?, test?}` → `{template}`, in the shape `GET /api/templates` lists.

Checked the way `POST /api/drafts` checks a draft (the same `draftFields`), except
that `cwd` and `prompt` may be left out:

- **`name`** is required, a non-empty string of at most 100 characters → `400`.
- **`cwd`**, if given, must resolve inside the allowed roots → `400`. `~` is expanded.
- **`project`** must be a string or null → `400`. It is *not* checked for existence:
  it is a filter, not where a process starts.
- **`account`** must be the id of a Claude account there is, or null → `400`.
- **`worktree`** must be null or `{name: non-empty string, base?: string}` → `400`.
  From a **remote** caller a non-null `worktree` is `403 {error, remote: true}`,
  because `POST /api/sessions` refuses a worktree remotely and a template that can
  never be started remotely should not be saved from there.
- **`permissionMode`** is normalised, and a mode a remote caller may not start is
  `403 {error, remote: true}`, as for drafts.
- `orchestrator` is true only for the JSON value `true`. Any key not listed here is
  dropped, including a draft's `title`.

`409` at 200 templates. Pushes `templates-changed`.

### `PATCH /api/templates/:id`

A real patch: any subset of the `POST` fields; a key left out is left alone, and `null`
clears (`worktree: null` turns the worktree off). → `{template}`. The same checks as
`POST`, run **before** the id is looked up, so a refused mode or remote worktree is a
`403` whether or not the id exists. `404` for an unknown id. Renaming is a PATCH of
`name`. Pushes `templates-changed`.

### `DELETE /api/templates/:id`

→ `{ok: true, id}`; `404` if there is no such template. Pushes `templates-changed`.

### `POST /api/templates/:id/resolve`

Body: `{cwd?: string, values?: {[name]: string}}` →

```json
{
  "fields": {
    "cwd": "/home/dylan_hays/Other/claude-sessions",
    "prompt": "Implement login redirect on main",
    "model": null, "account": null, "effort": null, "permissionMode": "auto",
    "worktree": { "name": "login-redirect", "base": null },
    "orchestrator": true, "test": false
  },
  "missing": []
}
```

Fills a template's placeholders and returns the fields. **It starts nothing and
changes nothing.** `fields` is meant to be shown to the user and then sent, perhaps
edited, as the body of `POST /api/sessions` (add `attachments` if you have any). Every
refusal on that route still applies, so a template is never a way round one.

- **`cwd`** is the body's `cwd`, else the template's `cwd`, else its `project`, else
  `null`.
- **Built-ins** are filled by the bridge. `{{date}}` is the bridge's local date as
  `YYYY-MM-DD`. `{{project}}` is the last path component of `cwd`, with a
  `/.claude/worktrees/<name>` suffix removed first, so a worktree reports its project.
  `{{branch}}` is the current branch of `cwd`, read with git. It is only filled when
  `cwd` resolves inside the allowed roots and is a repository not on a detached HEAD.
- **`values`** answers the template's `asks`. A non-empty string here also overrides
  a built-in. Values are trimmed, and empty or non-string values are ignored.
- **A placeholder with no value is left in the text exactly as written,** never
  replaced with `""`. Every name still unfilled is listed in `missing` (built-ins
  first), so a client can say so rather than send a prompt with `{{task}}` in it.
- **`worktree.name`** is the filled pattern turned into a valid worktree name:
  lowercased, every run of characters outside `[a-z0-9._-]` made one `-`, leading `.`
  and `-` stripped, cut to 60 characters, and trailing `.`, `-` and `.lock` removed.
  It is **`null`** when the pattern still holds a placeholder or nothing usable is
  left. That is distinct from `worktree: null`, which means the template has no
  worktree. A client must ask for a name before sending it to `POST /api/sessions`,
  which would refuse `{name: null}`.

`404` for an unknown id. Allowed remotely: it only reads. A remote client still gets a
`403` from `POST /api/sessions` if it then sends a non-null `worktree`.

### `POST /api/sessions/:id/later`

`{text, attachments?, model?, effort?, permissionMode, at}` → `{message}`, the row as
`GET /api/later` returns it.

The create lives on the session because a scheduled message is written *against* one.
Everything after this is about one message and takes no session in the path.

**`permissionMode` is required**, and that is the one rule worth reading twice. `/send`
normalises an absent one to `auto`; here an absent one is a `400`, because `auto` is the
single mode that cannot work when nobody is watching and making it the silent default
would mean a feature that fails only at night. See *`permissionMode` is the feature*
under `GET /api/later`.

**`"keep"` is refused here** (`400 {error}`, on this route and on `PATCH /api/later/:id`),
although `/send` takes it. Keeping would put off choosing the mode until delivery, when
there is no caller left to refuse — a phone could schedule into a session the desk later
moved to `bypassPermissions` — and reading it as `auto`, as an unknown word is elsewhere,
would be the silent change `"keep"` exists to prevent. Name the mode.

`at` is epoch ms, must be **in the future** and **within 30 days** — the upper bound is
what makes a typo'd year a refusal rather than a row that sits in the file forever.

`text` may be empty when `attachments` is non-empty, the send route's rule. `attachments`
is `[{path, relPath?, mediaType?}]`, at most five, naming files already uploaded through
`POST /api/sessions/:id/attachments`.

`test` is **not** a field here: it is copied off the session.

`400` for a missing or past `at`, an `at` too far out, an empty message with no
attachment, or a missing or `"keep"` `permissionMode`; `403` for a `permissionMode` a remote caller
may not ask for — `bypassPermissions` and `dontAsk`, the same pair refused everywhere
else, and **checked before the session is looked up**, so a refusal is a `403` whether or
not the id is real; `404` for an unknown session; `409` past **20 pending messages for
one session**, which is a ceiling and not a lifetime budget — cancelling one makes room.

### `PATCH /api/later/:id`

Any subset of `{text, attachments, model, effort, permissionMode, at}` → `{message}`.

**A genuine partial**, `PATCH /api/drafts/:id`'s rule: a field left out is left alone, so
rescheduling does not restate the mode and cannot silently reset it. Every field is
validated as it is on create, and the body is checked before the id is looked up, so the
refusals are the same plus `404`.

`409` when the message is no longer `pending` — `{"error": "that message is sent — it
cannot be changed now"}`. Editing a message already handed to a process would be editing
the past.

`createdAt` is never touched; `updatedAt` always is.

### `DELETE /api/later/:id`

→ `{ok: true, id}`; `404` if there is no such message.

A hard delete, and it is how a message is **cancelled** — there is no `cancelled` state.
That asymmetry is deliberate: "it was sent" and "it was missed" are things you come back
in the morning to read, and a message you thought better of is not. Deleting a message
that has already been delivered clears the record of it and nothing more; the turn it
produced is in the transcript either way.

### `POST /api/later/:id/send`

No body → `{ok: true, message, status, queued, woke}` — deliver it now, whatever its
clock says. **`message` is `null` for a wake-up** (`kind` `wake` or `limit`), which is
removed once delivered rather than kept as `sent`.

**The same function the tick calls**, which is `POST /api/schedules/:id/run`'s rule and
matters for the same reason: "the button delivers what the clock delivers" is only true
if there is one path. That includes the wait-for-idle rule, so pressing this cannot end a
turn either.

- **`status` is a whole runner status object**, the `runner-status` payload for the
  process the message went to — not a word describing the outcome.
- `queued` says whether the message is still waiting behind a turn on this side, exactly
  as `POST /api/sessions/:id/send` uses it.
- `woke` is true when the delivery is what started the process. A woken session is
  watched briefly before this answers, so a `claude --resume` that refuses is a `502`
  here rather than a delivery falsely reported as made.

`404` unknown id. `403` for a `permissionMode` this caller may not send — re-checked
here and not only at write time, because the store is hand-editable and outlives the
process that wrote it. `409` twice over, and both mean *nothing happened, try again*: the
message is not `pending`, or the session is held in a terminal or mid-turn with a mode
this message would change. `502` for a delivery that was attempted and did not land; the
message is marked `failed` and its text is still in the row.

### `POST /api/snippets`

`{title, body, hint?, trigger?, groupId?, params?, insert?, autoSubmit?, permissionMode?,
pinned?, order?, projects?}` → `{snippet}`, the row as `GET /api/snippets` describes it,
`undeclared` and `unused` included.

`400` for a missing `title` or `body`; a `title` over **200** characters or a `body` over
**20000**; an `insert` that is not one of the three; an `order` that is not an integer or
null; a `groupId` naming a group that does not exist; more than **20** params or **20**
`projects`; and a param whose `name` is not `[A-Za-z_]\w*` or repeats an earlier one — a
param's name is its identity, so a duplicate is not a thing that can be stored. Also
`400` for a `trigger` that is not a string or null, contains whitespace once trimmed, or
is over **32** characters. `null`, `""` and whitespace alone all mean *no trigger*.

`403` for a `permissionMode` of `bypassPermissions` or `dontAsk` from a remote caller.

`409` past **200 snippets** — a ceiling and not a lifetime budget, so deleting one makes
room. **Also `409` for a `trigger` another snippet already holds**, compared
case-insensitively: `{"error": "\"LGTM\" is already the trigger for \"LGTM\""}` — the
message names the snippet holding it. Checked after every `400` and the `403`.

**Two fields normalise rather than refuse, and two do not, and the split is deliberate.**
An unrecognised param `type` reads as `text` and an unrecognised group `accent` reads as
no accent, because both are open sets whose worst case is a field that still holds the
right value. An unrecognised `insert` is a `400`, because its three values decide what
happens to text the user has *already typed* and one of them replaces it — there is no
fallback that is both the natural default and harmless. An unrecognised `permissionMode`
becomes `null` (inherit) rather than `auto`, because `auto` would be a silent decision to
move the user's mode selector and `null` is the only value that does nothing.

`body` is stored **exactly as sent**, not trimmed. It must be non-empty *once* trimmed,
which is a different test.

### `PATCH /api/snippets/:id`

Any subset of `{title, body, hint, trigger, groupId, params, insert, autoSubmit,
permissionMode, pinned, order, projects}` → `{snippet}`.

**A genuine partial**, drafts' rule: a field left out is left alone. `null` is a value and
absence is not — `{"groupId": null}` ungroups a snippet, `{}` changes nothing but the
timestamp.

**`params` is the exception, and it replaces rather than merges.** Send the whole array
or do not send the key. A param has no id — its name is its identity, and that name is
also what the body references — so there is nothing to address a partial update to, and
renaming a param while fixing the `{{…}}` that refers to it has to be one save or it can
half-fail.

Every field is validated as it is on create, so the refusals are the same, plus `404` for
an unknown id. A snippet does not clash with its own trigger, so re-sending it — or
changing only its case — is not a `409`; `{"trigger": null}` clears it. **The body is checked before the id is looked up**, so a refused mode is a
`403` whether or not the snippet exists — the same order `PATCH /api/drafts/:id` uses and
for the same reason.

### `DELETE /api/snippets/:id`

→ `{ok: true, id}`; `404` if there is no such snippet.

A hard delete. **Deleting a shipped snippet is permanent** — the store records that it has
offered `seed-lgtm` once and never offers it again, so emptying the list and restarting
does not bring the button back. That is the point: a default that reappears does not read
as a policy, it reads as the delete having failed.

### `POST /api/snippets/reorder`

`{snippets?: [id, …], groups?: [id, …]}` → the whole `GET /api/snippets` payload.

Each array is the new order of the rows it names: they get `order` 0, 1, 2 … in the order
given. **Ids that are not there are ignored**, because a row somebody deleted in another
window mid-drag must not fail the save — and ignored all the way down, so a stranger does
not consume an index either and the numbering stays dense. **A row the body does not
mention keeps the `order` it had**, `null` included, so reordering one group is that
group's ids and touches nothing else and a client holding a stale list cannot renumber
snippets it has never seen.

A snippet's `order` is a global index rather than one within its group, which is not a
compromise: a client buckets by group and sorts inside each, so any sequence putting a
group's snippets in the right relative order is a right answer.

Idempotent. `updatedAt` moves only on rows whose `order` actually changed, and **nothing
is broadcast when nothing moved**. That is not cosmetic: bumping stamps on rows that did
not move would let a client re-sending its current order win the merge against another
bridge's later edit to those same rows.

This is also the right call for an up/down button rather than two `PATCH`es — a swap is
two rows, and doing it as two writes has an instant in the middle where both hold the same
number and two events go out.

`400` if a key that is present is not an array of strings.

### `POST /api/snippet-groups`

`{name, accent?, order?}` → `{group}`.

A sibling path rather than `/api/snippets/groups`, so that `reorder` is the only reserved
word under that prefix and `groups` can never be mistaken for a snippet id.

`accent` is `#rgb` or `#rrggbb`, and **normalises to null** if it is anything else —
strictly, because the client sets it as a CSS custom property, so `red`, `var(--x)` and
`#fff;}` would each be a declaration in the page's stylesheet rather than a colour.

`400` for a missing `name`, a `name` over **200** characters, or an `order` that is not an
integer or null; `409` past **40 groups**.

There is no `GET`: a group is only ever read as part of `GET /api/snippets`, and a route
returning half the popover's data would be one more thing for a client to keep in step.

### `PATCH /api/snippet-groups/:id`

Any subset of `{name, accent, order}` → `{group}`. A genuine partial; `404` for an unknown
id.

### `DELETE /api/snippet-groups/:id`

→ `{ok: true, id, orphaned: 3}`; `404` if there is no such group.

**Its snippets are not deleted, and they keep their `groupId`.** Deleting a container must
not delete its contents: the group is a name and a colour, and the snippets under it are
paragraphs somebody wrote. They draw ungrouped, and recreating a group with the same id
puts them straight back — which is also why the field is left alone rather than nulled, so
one bridge is not rewriting rows on the strength of a deletion another has not seen.
`orphaned` is how many came loose, so a client can say so rather than leaving somebody to
notice.

### `POST /api/schedules`

`{cwd, prompt, cron | at, once?, gate?, trigger?, title?, model?, effort?, permissionMode?, runtime?,
account?, test?, enabled?, seed?, fromDraft?, from?, budget?}` → `{schedule}`, the row as `GET /api/schedules`
returns it.

**`budget`** (`{usd?, tokens?}` or null) caps what each run may spend: `usd` for a
Claude row, API-equivalent, and `tokens` for a Codex row. A budget with no key for the
row's runtime is `400`, here and on `PATCH`, where it is checked against the runtime the
row will have after the edit. See §*Budgets*.

**`trigger`** is the object `GET /api/schedules` documents; absent is `{kind: "cron"}`.
With a `pr` or `api` trigger, `cron` and `at` must be left out (`400` if sent — a
`cron` of exactly `"0 0 31 2 *"` is tolerated, so a client may echo a row back), `gate`
must be absent or null, and `once` is ignored; the bridge stores the never-matching
cron itself. `runtime` is read as on `POST /api/drafts` (absent is `"claude"`, unknown is
`400`); `PATCH` changes it only when sent.

**A `runtime: "codex"` run** starts a Codex thread with the filled prompt. The session it
records (`lastSessionId`, `sessionIds`) is the id Codex minted, and a start that fails
before Codex names it (signed out, say) is recorded as a skip — `lastSkipReason:
"error"`, `lastError` the reason — with the marker left where it was. Its `VERDICT:` line is read from the turn's last
`agentMessage`. A Claude skill named at the head of the prompt (`/adversarial-reviewer …`)
is plain text to Codex, so a Codex prompt wants to be written out in full.

**A `runtime: "codex"` schedule with an `open-prs` gate reviews with Codex's own
reviewer** instead of sending the prompt as a turn. Each pull request's run is
`review/start` with a `custom` target, whose instructions name the range the gate
resolved (`<mergeBase>..<head>`, the same range `{{range}}` is), say how to read a file
at the head without a checkout, and end with the schedule's own prompt, filled, as
further guidance. Its queue chip, before anything is on disk, reads
`Review #N — <title> with Codex's reviewer`. Codex's reviewer writes findings tagged
`[P0]`–`[P3]` and no verdict, so the bridge appends one to the turn's result:
`VERDICT: BLOCK` for any P0 or P1, `CONCERNS` for any P2, `CLEAN` otherwise. The
appended line says it was mapped from Codex's priorities, with the counts. From there
the run is any gate run: `lastOutcome`, `reviewed[…].outcome`, the posted comment
(Codex's text plus that line, under the usual header) and the label all read that
verdict. A `test` schedule still posts nothing. A Codex schedule with any other gate, or
none, is an ordinary turn as above. In the session's transcript the review's
instructions are its opening `user` event, with **`origin: "review"`**, and its title.

**A run is named after its schedule** without a flag being set: a session a schedule
started lists as `"<schedule title> - <M/D/YY>"` with `titleSource: "schedule"` (see
`GET /api/sessions`), where the schedule title is `title` or, when that is null, the
first line of `prompt`. So every run of a recurring schedule carries the same name
and a different date. Unlike `POST /api/sessions`'s `title` and a started draft's,
this is not stored as the session's name, so a rename replaces it and a cleared
rename brings it back.

**`at` stands in for `cron` for a one-time run.** It is an ISO local date-time
string such as `"2026-09-25T09:00"`; a string with an offset, or epoch ms, also
works. The bridge turns it into the dated cron plus `once: true` that a one-time
schedule is made of, so the stored row looks exactly like one saved by the dialog
and has no `at` field. Seconds are dropped. Sending both `at` and `cron` is a `400`.
So is an `at` that is:

- in the past;
- a date with no time (`"2026-09-25"`);
- more than a year away, which a cron with no year cannot express;
- the repeated hour on the night the clocks go back.

Each of these refusals carries an `error` that says which it was. `PATCH` accepts
`at` the same way.

**`from` is the session asking**, as a session id. The agent tools send it, and it
does three things:

- It is recorded as `createdBy: {sessionId, title}` on the row.
- It stands in for a missing `cwd`: the session's project directory.
- The schedule is marked `test` when that session is a test session. That means a
  probe made on a dev bridge can never be fired by the everyday one.

`createdBy` cannot be set from the body directly, and `PATCH` does not change it.

Validated exactly as `POST /api/drafts` is — `cwd` resolved and checked against the
allowed roots, `permissionMode` normalised — plus the two of its own:

- **`cron` must parse *and* match some future date.** `0 0 30 2 *` is syntactically
  fine and fires on February 30th, so it is refused with `400` rather than saved as a
  card that reads "next run: never" for a month.
- **`gate`, when given, must be whole.** `{kind: "git-commits", ref}` with `ref`
  non-empty; `fetch` defaults `true`. `{kind: "open-prs"}` needs nothing beyond the
  kind — `includeDrafts` and `post` both default `true`. An unknown `kind` is `400`,
  not silently dropped: a gate that quietly became "no gate" would turn a schedule
  that reviews new commits into one that starts a session every night regardless.

**A gated schedule resolves its ref before it is stored**, and a ref that cannot be
resolved is a `400`. That is what seeds `lastMarker`, so the first run reviews what
arrives *after* you set the schedule up. It also means a typo'd `orgin/main` costs you
the save rather than a month of silent "nothing new".

`permissionMode` defaults to `auto` as everywhere else. The refusal a remote caller
gets on `bypassPermissions` and `dontAsk` applies here too and matters more: a schedule
in one of those modes is an unattended agent with no permission gate, starting itself
every night. `403` with `{error, remote: true}`.

`once` defaults `false` and is **not** checked against the expression. `once` on a
repeating cron is coherent — it runs at the next slot and stops — and a dated
expression without it is an annual schedule, which is a real thing to want. Nor can a
date in the past be refused here: `0 17 29 8 *` saved on the 30th of August matches
next August, so the bridge sees a perfectly good expression that fires in eleven
months. **A client offering a one-time schedule should refuse a past date itself**,
while it still has the date somebody picked rather than a cron expression that has
forgotten the year.

**An `open-prs` schedule is seeded the same way, and for a sharper reason.** The
create call lists the repository's open pull requests and records each one at its
current head, so the first run reviews what arrives *afterwards*. Without it,
pressing Save would start a review session for every pull request already open —
five, on a machine where that is a normal number. `seed: "all"` asks for exactly
that instead, which is how you say "review everything I have open right now". A
`cwd` with no GitHub origin, or a repository `gh` cannot list, is a `400` rather
than an empty seed: a schedule that cannot see the repository is one that reports
"nothing new" every night and never says why.

**`fromDraft` is a draft id to consume** — the id of a `GET /api/drafts` row, for a
client turning a draft into a schedule. The draft is deleted **after** the schedule
row is written and only if it was: the draft is the copy of that work which still
exists if the save fails, so a refused create leaves it exactly where it was. A
`drafts-changed` push follows the deletion, before the response.

An id naming no draft is **not** an error. The schedule saved, which is what was
asked for, and the two reasons an id goes missing — it was already deleted, or it
belongs to a bridge with a different state directory — are both cases where the
right outcome is the schedule you asked for and no complaint.

It is not stored on the schedule and does not appear on the row; nothing after the
create has a use for it. `PATCH` does not accept it, because converting a draft
happens once.

`409` at 50 schedules. `400` if the directory does not resolve.

### `PATCH /api/schedules/:id`

The same fields, all optional; anything absent is left alone. `→ {schedule}`.

**The run history is not writable here.** `lastMarker`, `runs`, `lastSessionId` and the
rest are ignored if sent — "which commits have already been reviewed" is not something
a client gets to decide, and a PATCH that could rewind the marker would silently make
the next run re-review a month of work.

`enabled: false` pauses without deleting. `enabled: true` **moves the slot cursor to
now**, so a schedule arming after a fortnight off does not immediately fire for every
slot it slept through. No other field does that: an unrelated edit at 01:59 must not
cancel the 02:00 run. That cursor reset is also what makes a spent `once` schedule
re-armable: turning one back on starts it from now, not from the slot it was spent
for — though it will then next match a year later, which is why re-arming one is
usually a matter of editing its date.

**`trigger` moves a schedule between a clock and an event.** Sent alone with a `pr` or
`api` kind, it replaces the cron with the sentinel and clears the gate. Going back to
`{kind: "cron"}` needs a `cron` (or `at`) in the same body — `400` otherwise, since the
sentinel is not a schedule — and moves the slot cursor to now, so the new expression
owes nothing from before. A `cron` or `gate` sent to an event row *without* a `trigger`
is `400`: change the trigger to give it a clock. Deliveries survive a trigger change.

Validation runs *before* the id is looked up, so a refused mode is `403` whether or not
the schedule exists — the order `PATCH /api/drafts/:id` uses, and for the same reason.
`404` for an unknown id.

### `DELETE /api/schedules/:id`

`→ {ok: true, id}`, or `404`. Takes the run history, the marker, the trigger and the
deliveries with it, so
recreating the same schedule afterwards starts its range from scratch. `web/app.js`
confirms first for that reason, where it does not for a draft.

### `POST /api/schedules/:id/run`

`→ {sessionId, sessionIds[], deferred, test, schedule}`. Start a run now, whatever
the clock says.

**`sessionIds` is the real answer and `sessionId` is kept for compatibility.** A
pull-request gate starts one session per PR, so a single id cannot describe what
happened; `sessionId` is `sessionIds[0]` so a client written against the older shape
gets a session it can open rather than `undefined`. `deferred` counts pull requests
that were due but did not fit this run's budget — they drain on the ticks that
follow, so a non-zero `deferred` is progress rather than a failure.

**The same function the tick calls**, which is the point: what this produces is what
tonight would have produced, so it is a trustworthy way to check a schedule before
leaving it alone. Two differences, both deliberate:

- **The gate is skipped**, and when there is nothing new `{{range}}` falls back to
  `<head>~1..<head>` rather than coming out as the empty `<head>..<head>`. You pressed
  a button, so something should happen — and a session told to review an empty range
  correctly reports that there is nothing there, which makes the button useless in the
  two cases anybody presses it. `{{count}}` reads as `the new` in that case rather than
  claiming a number.
- **`lastSlotAt` is not touched**, so tonight's scheduled run still happens.

It does **not** skip the permission-mode refusal or the rate limit. `lastMarker`
advances exactly as a scheduled run's does — otherwise pressing this would make the
next scheduled run re-review the same commits.

`403` `{error, remote: true}` for a mode a remote caller may not start, `429` past the
create limit, `400` for a directory or ref that no longer resolves, `404` for an
unknown id. Every failure is also recorded on the schedule as `lastSkipReason`, so the
card says what happened even if the response was lost.

### `PUT /api/prefs`

`{scope, cwd?, patch}` → `200 {file, prefs, files}`. **Local callers only**, and
the client header like every other write. Saves some of the settings
`GET /api/prefs` reports.

```json
{
  "scope": "user",
  "cwd": "/home/you/proj",
  "patch": { "transcript": { "groupMinCalls": 5 } }
}
```

`scope` is `"user"`, `"project"` or `"project-local"`, and with `cwd` it picks
exactly one file:

| `scope` | file |
|---|---|
| `user` | `~/.tgxcode/settings.json` — `cwd` ignored (under `TGXCODE_PREFS_DIR` instead when the bridge was started with it) |
| `project` | `<cwd>/.tgxcode/settings.json`, which git tracks |
| `project-local` | `<cwd>/.tgxcode/settings.local.json`, which is meant to be ignored — **check the repository actually ignores it**; this one does, since the Settings panel landed, but that is a line in a `.gitignore` and not something the bridge can promise |

`patch` is `{section: {key: value}}` and only the keys it names are touched, so
two clients editing different settings do not clobber each other. **A `null`
value removes the key** so the value falls back down the chain, which is not the
same as writing the default — it is the only way to say "I do not care about this
one" once you have said otherwise. A section left with no keys is removed too,
rather than left as `{}` in a file people read. Unknown keys already in the file
are preserved, and `version` is stamped.

**A key whose value is a map is still one key**, so naming it replaces the whole
map. That is true of all three — `keyboard.bindings`, `spinner.weights` and
`projects.colors` — and of the three lists, `toolbar.items`,
`toolbar.conversation` and `projects.order`, and it is deliberate: a client that holds the resolved map
can say exactly what it wants by sending all of it, and there is no second
spelling that would have to mean "drop one entry". See each one under
`GET /api/prefs`.

The response is the answer that now holds: `file` is what was written, `prefs` is
`GET /api/prefs?cwd=` for the same directory, and `files` is its `files=1` half.
Take those rather than assuming the write landed where it matters — a save into a
file a stronger one already overrides changes nothing about what is in force, and
that is the case a client which assumed success draws wrongly.

**Everything is validated before anything is written, and the first failure
refuses the whole call** — including the valid keys beside it. That is the
opposite of what a *file* gets, where a bad value is dropped and the default
stands, and the difference is deliberate: a file is hand-edited and half of it
working beats none of it, whereas a client sending a value the bridge will not
keep is a bug in the client, and dropping it silently would leave a control
showing something untrue.

Refusals carry a `code` beside the message, so they can be told apart without
matching on prose:

| Status | `code` | |
|---|---|---|
| 400 | `scope` | not one of the three |
| 400 | `dir` | a project scope with no `cwd`, or one outside the allowed roots |
| 400 | `section` | no `patch`, or a section or key this bridge does not have |
| 400 | `value` | a value the key does not allow, or a binding that is not a usable combo |
| 403 | `readonly` | a user-only section (`quota`, `keyboard`, `projects`, `notifications`, …) at a project scope |
| 403 | `unparseable` | the target file does not currently parse. Refused rather than replaced: whatever is in it is somebody's work |
| 403 | `write` | the file or its directory could not be written |

### `GET /api/claude-config?cwd=<path>`

**Local callers only — the read as well as the write.** See §*Refused for remote
callers*.

Claude Code's own settings, as opposed to this app's. `/api/prefs` is
`~/.tgxcode/settings.json`, a format this app defines; this is
`~/.claude/settings.json` and its project siblings, a format it does not.

```
{
  files: [{
    file,       string   absolute
    scope,      string   "user" | "project" | "project-local" | "managed"
    target,     bool     whether a PUT with that scope and this cwd writes this file
    readonly,   bool     true only for "managed"
    exists,     bool
    parsed,     bool     false → `values` is {} and a `patch` write is refused
    writable,   bool     the file, or the nearest directory that would be created
    symlink,    bool     true → every write here is refused
    size,       int      bytes
    stamp,      string or null   opaque; echo it on a write, never parse it
    text,       string or null   the file verbatim, or null when absent or over the cap
    values,     object   {dottedPath: value} — this file alone, unfiltered
    problems,   [string]
    ignored,    bool     project-local only, from `check-ignore`; absent on other rows
    ignoredBy   string or null   "<file>:<line>" of the rule that matched
  }],
  effective:   {dottedPath: {value, scope, file} | {value, merged: true, from: […]}},
  unknown:     [{path, kind, type, preview, scope, file}],
  hooks:       [{scope, file, event, matcher, index, type, command, target, timeout, script}],
  statusLine:  {value, scope, file, ours, command} or null,
  installedPlugins: [string],
  catalogue:   [{title, key, note, rows: […]}],
  hookEvents:  [{name, matcher, values?, blurb}],
  hookTypes:   [{type, required, label}],
  toolNames:   [string],
  catalogueAgainst: string,
  scopes:      [string],
  running:     int,
  problems:    [{file, message}]
}
```

The chain is **four rows for three writable scopes**, weakest first: `user`,
`project`, `project-local`, then `managed` —
`/etc/claude-code/managed-settings.json`, which overrides all three and which no
caller may write. It is reported even when it does not exist, which is almost
everywhere: a client that drew three rows would be wrong in exactly the case
where the answer matters.

`values` is keyed by **dotted path** and holds what that one file says, with
nothing filtered out. A path is a leaf when the catalogue models it — so `env`,
`enabledPlugins` and `hooks` arrive whole rather than exploded — and otherwise
when it is a scalar or an array; plain objects are walked to three levels.

**`effective` is this bridge's reading of Claude Code's precedence, not
something Claude Code told us.** The CLI cannot be asked what it concluded, so a
client that treats this as authoritative is trusting a guess. It is meant to be
*displayed* beside the files it came from.

**`permissions.allow`, `deny` and `ask` add up across files rather than
overriding.** Those three come back as `{value, merged: true, from}`, where
`value` is the union weakest-first with duplicates collapsed and `from` is
`[{scope, file, count, values}]` — one entry per file that contributes, carrying
that file's own entries. Every other path comes back as `{value, scope, file}`,
last-file-wins. A client that draws an "overridden, so this has no effect"
sentence over a `merged` path is telling the user a rule does nothing when it is
one of the rules actually in force.

`unknown` is every key in the files that the catalogue does not model, and it is
the field that keeps this route honest — Claude Code ships no schema anyone can
read, so the catalogue is hand-written and always behind. `kind` is `"scalar"`
when the value is a bool, number, string or null, and otherwise the JSON type
(`"array"`, `"object"`). A `scalar` may be written through `patch`; anything
else has to go through `text`. `preview` is one clipped line of JSON.
`catalogueAgainst` is the Claude Code version the catalogue was read against, so
"there is no control for that" and "this app is out of date" can be told apart.

`hooks` is a flattened summary of **every file's** `hooks` block, weakest file
first, one entry per hook. Claude Code runs the hooks of every scope — a project
hook does not replace a user one, both fire — so this is every hook in force,
not the strongest file's. (Until the hooks editor landed it *was* the strongest
file's alone, which under-reported exactly the case that matters.) Each entry:

| field | type | |
|---|---|---|
| `scope`, `file` | string | the file the hook is in |
| `event` | string | the key under `hooks`, e.g. `PreToolUse` |
| `matcher` | string or null | `null` means no matcher — every tool, or an event that takes none |
| `index` | `{group: int, hook: int}` | the hook's position in that file's `hooks[event]` — group, then hook within it |
| `type` | string or null | `command`, `http`, `prompt`, `agent`, `mcp_tool`, or whatever the file says |
| `command` | string or null | a `command` hook's command, `$HOME` folded back; `null` for every other type |
| `target` | string or null | what the hook does, whatever its type — the command, the URL, the prompt, or `server / tool` — whitespace collapsed, clipped to 200 characters |
| `timeout` | int or null | seconds, when the hook sets one |
| `script` | `{file: string, path: string, exists: boolean, executable: boolean or null}` or null | when a path could be picked out of the command. `file` has `$HOME` folded back, for display; `path` is absolute, and is what `GET /api/claude-config/hook-script` takes. `executable` is `null` when the file does not exist |

`script.exists: false` is the useful part: a hook whose script has been deleted
fails silently and nothing in Claude Code says so. `executable: false` is the
same failure by another route.

The path is the first token of the command with a `/` in it, `~` and `$HOME`
expanded. **`$CLAUDE_PROJECT_DIR` and `${CLAUDE_PROJECT_DIR}` are resolved
against `cwd`** — the project this read is about, which for a user-level hook is
the project it would run in. Read without a `cwd`, a script named through that
variable has no answer and `script` is `null` for it.

`hookEvents`, `hookTypes` and `toolNames` are the catalogue for the hooks
editor, and like the rest of the catalogue they are hints with no authority.
`hookEvents[].matcher` is what the event's matcher is matched against — `"tool"`
(a tool name or regex), `"values"` (one of `values`), `"free"` (a name nobody
can list), or `null` for an event that reads no matcher. `hookTypes[].required`
is the fields a hook of that type is refused without. An event or type not in
these lists is still accepted on a write.

`statusLine.ours` is true when the command names `quota-statusline.py`, i.e.
when `scripts/install-quota-statusline.js` is what put it there.

`installedPlugins` is every plugin id this machine has installed, from
`~/.claude/plugins/installed_plugins.json`, so a client can offer a checkbox for
a plugin the settings file has never mentioned.

`running` is how many sessions have a live process — scoped to `cwd` when one is
given, otherwise every session. It is there for one sentence: a change to these
files reaches the *next* session and not the ones already going.

**This call has a side effect: it starts watching the directory you named.**
From then on a change to that project's two files raises the `claude-config`
event on `/api/events`, so a client showing these settings need not poll. The
user and managed files are watched from startup regardless. It is dropped again
after ten minutes without another read of that directory, or sooner if reads of
other directories push it past the small cap the bridge keeps — so a long-lived
view should re-`GET` rather than assume the watch outlives it. See the
`claude-config` row in §*Server-sent events* for the caveats, of which the
important one is that the watch is best-effort and `409 {code: "stale"}` below
remains the actual guarantee.

### `PUT /api/claude-config`

`{scope, cwd?, stamp?, patch}` **or** `{scope, cwd?, stamp, text}` →
`200 {file, stamp, config}`. Exactly one of `patch` and `text`; sending both, or
neither, is `400 {code: "body"}`. **Local callers only**, and the client header
like every other write. `config` is the whole `GET` payload as it now stands, and
`stamp` is the written file's new stamp — which the *next* write has to send.

`scope` is `"user"`, `"project"` or `"project-local"`, and with `cwd` picks one
file:

| `scope` | file |
|---|---|
| `user` | `~/.claude/settings.json` — `cwd` ignored |
| `project` | `<cwd>/.claude/settings.json`, which git tracks |
| `project-local` | `<cwd>/.claude/settings.local.json` — check `ignored` on that row rather than assuming; on the machine this was written it is ignored by a **global** excludes file, which a clone elsewhere does not inherit |

`"managed"` is `403 {code: "readonly"}`.

Unlike `PUT /api/prefs`, `cwd` is the **workspace itself** and never falls back
to its main checkout: Claude Code reads the `.claude` of the directory it runs
in, so a worktree's own file is the one in force.

#### `patch` — one or more dotted paths

`{"permissions.defaultMode": "plan", "theme": null}`. Only the paths named are
touched, `null` removes a key so it falls back down the chain, and a section
left with no keys is removed rather than written out as `{}`. Existing key order
is preserved and a new key is appended, so a one-key change is one line of diff.

**`hooks` is written whole.** `patch: {hooks: {…}}` replaces the file's entire
`hooks` block and `patch: {hooks: null}` removes it; there is no dotted path into
it (`hooks.Stop` is refused as uncatalogued). Being an object, it always needs
the `stamp`. The block is checked for shape, not wisdom — a hook command is an
arbitrary shell string by design — and refused with `400 {code: "value"}` when:

- it is not an object, has more than 64 events, or an event name is not
  `^[A-Z][A-Za-z]{1,63}$`;
- an event's value is not a non-empty array of at most 64 groups;
- a group is not an object, has a `matcher` that is not a string (≤1024
  characters), or has no non-empty `hooks` array (≤64);
- a hook has no string `type`, or lacks the field its type requires as a
  non-empty string (≤16384 characters): `command` for `command`, `url` for
  `http`, `prompt` for `prompt` and `agent`, `server` and `tool` for `mcp_tool`;
- an optional field is present with the wrong type: `timeout` an integer 1–86400;
  `async`, `asyncRewake`, `once` booleans; `statusMessage`, `if`, `shell`,
  `model` non-empty strings; `args`, `allowedEnvVars` string arrays; `headers` an
  object of strings; `input` an object.

Any other field, any unrecognised `type` and any unrecognised event are kept
exactly as sent. The whole block is refused on the first problem, and the
message does not say which hook — a client that wants to point at the row
should check the same rules itself before sending.

A path is accepted when the catalogue models it, **or** when it already holds a
scalar somewhere in the chain and the new value is the same JSON type — which is
what lets a client edit a key this bridge has never heard of without being able
to turn `switchModelsOnFlag: false` into the string `"false"`. A path nothing in
the chain has is refused: the bridge will keep a key it does not understand, but
it will not invent one.

At most four segments. A segment of `__proto__`, `constructor` or `prototype` is
refused by name — this is a client-supplied path being assigned into an object,
so the refusal is explicit rather than a filter that would silently change which
key got written.

**`version` is never written.** `PUT /api/prefs` stamps its own document, which
is right for a format this app defines; doing it here would put a key Claude
Code does not define into the user's file.

#### `text` — the whole document

Replaces the file. Must parse and must be a JSON **object** — not an array, not
a scalar. Re-serialised to two spaces and a trailing newline, so a
hand-formatted file comes back formatted the way Claude Code writes one; keys
keep their order.

This is the only way to reach a key `patch` refuses, and **the only thing that
can repair a file that no longer parses** — which is why an unparseable target
refuses a `patch` and accepts a `text`. That is narrower than `PUT /api/prefs`,
which refuses both outright, and the difference is deliberate rather than a
typo: refusing here would leave the app declining to fix the one problem only it
can see.

#### `stamp` — the precondition, and when it is required

`stamp` is the opaque token from the `GET`. It exists because **this app is not
the only writer**: `claude` changes `theme`, `editorMode`, `effortLevel` and
`enabledPlugins` from inside a session, and appends to
`.claude/settings.local.json` every time somebody approves a permission
mid-turn.

| the write | `stamp` |
|---|---|
| one scalar path | not needed — the file is read immediately before it is written, so setting one key cannot revert another |
| a whole array or object, or removing a key that holds one | **required** — `permissions.allow` is one key holding twenty-eight rules, and writing the array a page loaded ten minutes ago would silently drop the rule approved since |
| `text` | **required** — it replaces keys the caller may never have looked at |
| a file that should not exist yet | send `stamp: null` |

Omitting it where it is required is `400 {code: "stamp"}`, which is a distinct
answer from sending a wrong one.

**Nothing is merged on conflict.** This bridge does not own the schema, so it
cannot merge safely — `hooks` is an array where order matters, and a naive union
produces a hook that fires twice per tool call. A conflict is refused and a
person looks at it.

#### Refusals

| Status | `code` | |
|---|---|---|
| 400 | `scope` | not one of the three writable scopes |
| 400 | `dir` | a project scope with no `cwd`, or one outside the allowed roots |
| 400 | `body` | both `patch` and `text`, or neither, or an empty patch |
| 400 | `path` | not catalogued and not an existing scalar; more than four segments; an empty or reserved segment; an uncatalogued path holding a collection |
| 400 | `value` | a value the catalogue refuses, or a type change on a generic scalar |
| 400 | `json` | `text` does not parse, or is not a JSON object. The message is the parser's |
| 400 | `stamp` | a whole-collection or whole-document write with no `stamp` |
| 403 | `readonly` | the `managed` scope, or a symlinked target |
| 403 | `unparseable` | the file does not parse **and** the write is a `patch` |
| 403 | `write` | the file or its directory could not be written |
| 409 | `stale` | `stamp` no longer matches. The body carries `stamp` and `text` — the file as it is now |
| 409 | `exists` | `stamp: null` but the file is there. The body carries `stamp` |
| 413 | `size` | larger than a settings file should be |

`409` is neither the caller's mistake nor a file it may not write, which is why
it is not folded into `400` or `403`: the request was well formed and would have
been accepted a moment earlier.

### `GET /api/claude-config/hook-script?cwd=<path>&path=<file>`

**Local callers only**, like everything under `/api/claude-config`. Reads a hook's script
so that the Hooks page can show and edit it. Unlike `/api/claude-docs`, the client names
the file, so the bridge decides whether it may be touched. A `path` is allowed when either:

- it is the script of a hook in a settings file in the chain for `cwd` — the same
  `script.path` that `GET /api/claude-config` reports — **and** it lies inside the
  allowed roots or `~/.claude`. That second condition exists because the first token with
  a `/` in it is sometimes the interpreter (`/usr/bin/env bash …`), and a hook mentioning
  a system binary must not make that binary editable; or
- it is under `~/.claude/hooks/` or `<cwd>/.claude/hooks/`, at any depth. This is where a
  new script is created.

`~` is expanded and `..` is folded away before either test. Any other path gets
`403 {code:'path'}`, including one a hook *used* to name before the file was edited. A
plugin's scripts are not allowed: they are not in the chain, and the plugin's next update
would overwrite an edit.

| field | type | |
|---|---|---|
| `file` | string | the absolute path, resolved |
| `referenced` | boolean | `true` when a hook in the chain names it, `false` for a file allowed only because it is under a `hooks` directory |
| `exists` | boolean | |
| `text` | string or null | the contents. `null` when it does not exist, is `truncated`, or is `binary` |
| `stamp` | string or null | the precondition a `PUT` sends back. `null` when the file does not exist |
| `size` | number | bytes |
| `mode` | number or null | permission bits (`0o755` is `493`) |
| `executable` | boolean | any execute bit is set |
| `truncated` | boolean | larger than `maxBytes`. No text is sent at all, because a Save over a partial text would delete the rest |
| `binary` | boolean | contains a NUL byte. No text, and a `PUT` is refused |
| `symlink` | boolean | a symlink, or a path that resolves outside its directory. Every `PUT` is refused |
| `writable` | boolean | `false` for a symlink, or a file or directory that cannot be written |
| `maxBytes` | number | the cap shared by read and write (256KB) |

### `PUT /api/claude-config/hook-script`

```json
{ "cwd": "/home/me/proj", "path": "/home/me/proj/.claude/hooks/guard.sh",
  "stamp": "1765…:120", "text": "#!/usr/bin/env bash\n…", "executable": true }
```

Replaces a script's contents, or creates the script. The same path rules as the `GET`
apply. The file is written **byte for byte** through a temp file and a rename. `stamp`
works as it does on `PUT /api/claude-docs`: it is **required**, `null` means "create it,
and refuse if it already exists", and a mismatch is refused with the current file in the
body.

**The file's mode survives the write.** A rename replaces the inode, so the old mode is
read and put back. `executable: true` adds the execute bits, and a new file sent with it
is created `0755`. Without it, a new file gets the umask's default, which is a script no
hook can run. A client creating a script should send `true`.

Answers `200` with the same shape as the `GET`, read again after the write. Broadcasts
`claude-config` with `scope: 'script'`.

| Status | `code` | |
|---|---|---|
| 400 | `dir` | `cwd` is outside the allowed roots |
| 400 | `body` | `text` is not a string, or contains a NUL byte |
| 400 | `stamp` | no `stamp` |
| 403 | `path` | not a path this route will touch — see the `GET` |
| 403 | `readonly` | a symlink, a binary, or a file over the cap that is already on disk |
| 403 | `write` | the file or its directory could not be written |
| 409 | `stale` | `stamp` no longer matches. The body carries `stamp` and `text` — the file as it is now, or `null` if it was deleted |
| 409 | `exists` | `stamp: null` but the file is there. The body carries `stamp` |
| 413 | `size` | larger than `maxBytes`. The body carries `maxBytes` |

### `GET /api/claude-config/hook-sources?cwd=<path>`

**Local callers only.** Lists the hooks that come from somewhere other than a settings
file — plugins, skills and agents — so that a client can answer "what runs on this
event?" in full. Everything here is read-only. Each part is listed whether or not it has
hooks for a given event; a client filters by event itself.

```json
{
  "plugins": [{ "id": "superpowers@claude-plugins-official", "name": "superpowers",
                "enabled": false, "file": "…/hooks/hooks.json", "hooks": [ … ] }],
  "skills":  [{ "name": "deploy", "file": "…/SKILL.md", "origin": "user",
                "events": ["PostToolUse"], "yaml": "hooks:\n  PostToolUse: …" }],
  "agents":  [ …the same shape as skills… ]
}
```

- **`plugins[]`** is one entry per installed plugin that has a `hooks/hooks.json`, read
  from `~/.claude/plugins/installed_plugins.json`. `enabled` is `enabledPlugins[id]` from
  the merged settings, so it matches `effective.enabledPlugins` exactly. A plugin missing
  from that map is `false`, and **its hooks do not run**.
  - `hooks[]` uses the row shape of the `hooks` summary in `GET /api/claude-config`, with
    `scope: 'plugin'`. `${CLAUDE_PLUGIN_ROOT}` is substituted into `command` and `target`,
    so `script.exists` can be checked. As a result, `command` shows the resolved path, not
    the variable.
  - A `hooks.json` that does not parse appears with `hooks: []` and `problem` set to a
    string.
- **`skills[]` and `agents[]`** list `~/.claude/skills/*/SKILL.md`,
  `<cwd>/.claude/skills/*/SKILL.md`, `~/.claude/agents/*.md` and `<cwd>/.claude/agents/*.md`,
  plus each plugin's `skills/` and `agents/`. Only files whose frontmatter has a `hooks:`
  key are included.
  - **The YAML is not parsed.** The bridge has no YAML parser. `yaml` is the `hooks:` block
    exactly as written, and `events` is the keys one level under it.
  - In an agent, `Stop` is reported as **`SubagentStop`**, because that is when an agent's
    `Stop` hook runs.
  - `name` is the frontmatter's `name`, or the directory or file name when there is none.
  - `origin` is one of `user`, `project` or `plugin:<id>`.
  - Entries from a plugin carry `enabled`, as on `plugins[]`.

Results are cached for five seconds per `cwd`.


### `GET /api/claude-docs?cwd=<path>`

**Local callers only — the read as well as the write.** See §*Refused for remote
callers*.

The agents' memory files — Claude Code's `CLAUDE.md` and Codex's `AGENTS.md`: the
instructions a session is given before your first message, as opposed to the settings
that decide what it may do. This is
the only route in the bridge that reads or writes a whole file's *contents* —
`/api/fs` lists directories and `/api/fs/mkdir` creates one, and that is the
rest of the filesystem surface.

```
{
  docs: [{
    id,         string   "<kind>:<scope>" — stable, for a client's own keys
    kind,       string   "claude-md" | "agents-md"
    scope,      string   "user" | "project"
    file,       string   absolute
    exists,     bool
    writable,   bool     the file, or the nearest directory that would be created
    symlink,    bool     true → every write here is refused
    size,       int      bytes, not characters
    stamp,      string or null   opaque; echo it on a write, never parse it
    text,       string or null   the file verbatim, or null when absent or over the cap
    truncated   bool     true → the file is past the cap and `text` is null
    overriddenBy string or null   "agents-md" only: the path of a non-empty
                         `AGENTS.override.md` beside the file, which Codex reads
                         instead of it. Always null for "claude-md"
  }],
  maxBytes:     int      the cap, in bytes, on both the read and the write
}
```

**Two kinds, and two rows of each: key on `kind` and `scope` together.** Before Codex
support there was one kind, so a client that found its row by `scope` alone now gets
the `claude-md` one only by the order of the array. `agents-md` rows are
`$CODEX_HOME/AGENTS.md` (default `~/.codex/AGENTS.md`) and `<cwd>/AGENTS.md`, and are
there whether or not Codex is installed — ask `GET /api/codex-version` before offering
them. Codex reads at most 32 KiB of a project's instructions by default
(`project_doc_max_bytes`), so a longer file is written whole and read in part. What
follows about `CLAUDE.md` holds for `AGENTS.md` unless it says otherwise.

**Two scopes, and they are not a chain.** `user` is `~/.claude/CLAUDE.md` and
`project` is `<cwd>/CLAUDE.md`. Claude Code reads **both** and concatenates
them: neither overrides the other, there is no `effective` reading to compute,
and a client that draws an "overridden by … — this has no effect here" label
over either one — the shape `/api/prefs` and `/api/claude-config` really do
have — is telling the user a file does nothing when it is in force. Say that
both apply.

Note where the project file *is*: at the root of the workspace, **not** inside
`.claude/`. That is the one place this family does not mirror the settings files
on the route above, and it is also why the symlink check is against a different
containing directory per scope.

`cwd` is the **workspace itself** and never falls back to its main checkout:
Claude Code reads the `CLAUDE.md` of the directory it runs in, so a worktree's
own file is the one in force.

**A row is absent rather than empty when there is nothing to name.** With no
`cwd`, or a `cwd` outside `TGXCODE_ROOTS`, the answer is the `user` row
alone — not a `project` row pointing at a path no write would accept. So the
array is two or four entries and a client should find its row in it rather than
index into it. This is deliberately *not* a `403`: a directory the bridge will
not read is no reason to refuse a perfectly good user file.

`truncated` is how a file too large to open is reported, and `text` is `null`
rather than clipped. A client must not offer an editor over a truncated row: it
would be seeded with nothing and a save would replace the whole file with it.
`size` and `stamp` are still filled in, so the row can say how big the file is
and why it is not open.

`maxBytes` is the same cap in both directions — a file that can be read here can
be written here. Label a byte counter with this rather than hardcoding a number
that later drifts.

### `PUT /api/claude-docs`

`{kind?, scope, cwd?, stamp, text}` → `200 {file, stamp, docs, maxBytes}`. `kind` is
`"claude-md"` (the default when absent) or `"agents-md"`. **Local
callers only**, and the client header like every other write. `docs` and
`maxBytes` are the `GET` payload as it now stands, so a client can take the
answer wholesale rather than patching its own copy, and `stamp` is the written
file's new one — which the *next* write has to send.

| `scope` | `claude-md` | `agents-md` |
|---|---|---|
| `user` | `~/.claude/CLAUDE.md` — `cwd` ignored | `$CODEX_HOME/AGENTS.md` — `cwd` ignored |
| `project` | `<cwd>/CLAUDE.md`, which git tracks | `<cwd>/AGENTS.md` |

`"project-local"` and `"managed"` are `400 {code: "scope"}`: those are scopes of
`/api/claude-config`, and there is no `CLAUDE.local.md` or administrator's
memory file here.

**`text` is written byte for byte.** No re-indenting, no trailing newline added,
no BOM stripped, no CRLF normalised. `PUT /api/claude-config` re-serialises its
document because it owns a format with a house style; this is somebody's prose,
and reformatting a file it was asked to save would corrupt a diff nobody asked
for. An empty string is a legitimate document — a file that says nothing is not
the same as no file — and there is no way to *delete* one through this route.

#### `stamp` — the precondition, and it is never optional

`stamp` is the opaque token from the `GET`. Sending none at all is
`400 {code: "stamp"}`.

That is stricter than `PUT /api/claude-config`, which lets a single scalar patch
do without one, and the difference is not an oversight. There is no partial
write here: every request replaces the whole document, which is exactly the case
that route *requires* a stamp for. And the window is much wider — a scalar patch
is a control being clicked, where a prose file is a draft by nature and the read
that filled the box was minutes ago.

Send `stamp: null` for a file that should not exist yet; absent and `null` mean
different things and both are meaningful.

| the write | `stamp` |
|---|---|
| any write to a file that exists | **required** — the one from the `GET` that filled the editor |
| creating a file | `null` |
| absent | refused |

**Nothing is merged on conflict**, and there is nothing sensible to merge:
`CLAUDE.md` is prose, so a union of two versions is not a document. A conflict
is refused and a person looks at it.

#### Refusals

| Status | `code` | |
|---|---|---|
| 400 | `kind` | not `"claude-md"` or `"agents-md"` |
| 400 | `scope` | not `"user"` or `"project"` |
| 400 | `dir` | a project scope with no `cwd`, or one outside the allowed roots |
| 400 | `body` | `text` is absent, not a string, or contains a **NUL byte** |
| 400 | `stamp` | no `stamp` was sent |
| 403 | `readonly` | the target is a symlink. Checked with `lstat` on the link, so it is never followed |
| 403 | `write` | the file or its directory could not be written |
| 409 | `stale` | `stamp` no longer matches. The body carries `stamp` and `text` — the file as it is now |
| 409 | `exists` | `stamp: null` but the file is there. The body carries `stamp` |
| 413 | `size` | over `maxBytes`. The boundary is inclusive: exactly the cap is accepted |

A NUL byte is `body` rather than a code of its own — it means something that is
not text arrived, most likely a file picked by mistake, and it groups with "that
is not a string". `claude` reads these files as UTF-8 and what it would make of
a NUL is undefined, so it is refused rather than written.

`409` is neither the caller's mistake nor a file it may not write, which is why
it is not folded into `400` or `403`: the request was well formed and would have
been accepted a moment earlier.

### Skills — `/api/skills`

**Local callers only, every method and every route under the prefix, the GETs included.**
A write puts instructions where a model reads them. An import fetches a stranger's
repository onto this machine. Even the list names every path a skill lives at. A remote
caller gets `403` (see *Local vs remote*). The Skills page is the client;
`bridge/skills.js` and `bridge/skill-import.js` are the implementation, and
`docs/plans/24-skills.md` is the design note.

The routes cover both runtimes. A skill is a directory with a `SKILL.md` in it, and
these are the roots, read from disk:

| `runtime` | `scope` | directory | editable |
|---|---|---|---|
| `claude` | `user` | `~/.claude/skills` (`$CLAUDE_CONFIG_DIR/skills` when set) | yes |
| `claude` | `synced` | `~/.claude/skills/synced/<bucket>` | no — claude.ai's next sync replaces it |
| `claude` | `project` | `<project>/.claude/skills` | yes |
| `claude` | `plugin` | `<installPath>/skills` of each installed plugin | no — the plugin's next update replaces it |
| `codex` | `user` | `$CODEX_HOME/skills` (default `~/.codex/skills`) | yes |
| `codex` | `system` | `$CODEX_HOME/skills/.system` | no — Codex's next release replaces it |
| `codex` | `project` | `<project>/.agents/skills` and `<project>/.codex/skills` | yes |

`project` scope rows appear only when `project` names a directory inside
`TGXCODE_ROOTS`. Anywhere else, the project scope is left out without an error.

**A skill is addressed by `dir`, the absolute directory the list gave you.** The bridge
recomputes the roots on every request. It accepts `dir` only when the parent is one of
the roots, and refuses a symlinked skill directory. A request that names a project-scope
skill must send the same `project` it was listed with.

Errors carry `{error, code}`:

| Status | `code` | |
|---|---|---|
| 400 | `invalid` | a malformed field: bad name, bad path, missing `stamp`, unknown runtime or scope, nothing ticked |
| 400 | `unconfirmed` | an install that includes a red skill without `confirmedRisk: true`. The body also carries `skills: [{folder, score, level}]` |
| 403 | `read-only` | a write to a `plugin`, `synced` or `system` skill. `error` says why |
| 403 | `symlink` | the skill, or a path inside it, is or goes through a symlink |
| 404 | `not-found` | not a skill this bridge manages, a file that is not there, or a staging that expired |
| 409 | `conflict` | a stale `stamp` (the body carries `current`, below), or an install or staged-file read whose bytes no longer match the manifest |
| 409 | `exists` | creating, copying or installing over a skill that is already there |
| 413 | `too-large` | a file over `maxBytes`, a fetched `SKILL.md` over 256KB, or a staging past the runaway-clone ceiling (below) |
| 502 | `fetch` | git or https could not fetch the source, or `npx skills find` failed |
| 503 | `unavailable` | `npx` is not on the bridge's `PATH` |

#### `GET /api/skills?project=<path>`

```json
{
  "project": "/home/me/proj" ,
  "roots": [{ "runtime": "claude", "scope": "user", "dir": "/home/me/.claude/skills",
              "editable": true, "label": "~/.claude/skills", "exists": true }],
  "skills": [{
    "id": "/home/me/.claude/skills/deploy", "dir": "/home/me/.claude/skills/deploy",
    "runtime": "claude", "scope": "user", "root": "/home/me/.claude/skills", "rootLabel": "~/.claude/skills",
    "name": "deploy", "folder": "deploy", "description": "Ship it", "hooks": false, "allowedTools": null,
    "editable": true,
    "files": [{ "path": "SKILL.md", "bytes": 412 }, { "path": "scripts/go.sh", "bytes": 80, "executable": true }]
  }],
  "maxBytes": 262144
}
```

| field | type | |
|---|---|---|
| `project` | string or null | the project resolved, or `null` if none or outside the roots |
| `roots` | array of `{runtime, scope, dir, editable, label, exists, reason?, plugin?}` | every root, whether or not it exists |
| `skills[].id`, `.dir` | string | the same absolute directory, which is how every other route names this skill |
| `skills[].name` | string | frontmatter `name`, else the folder name |
| `skills[].folder` | string | the directory's own name |
| `skills[].description` | string or null | frontmatter `description`, folded to one string |
| `skills[].hooks` | boolean | the frontmatter has a `hooks:` key |
| `skills[].allowedTools` | string or null | frontmatter `allowed-tools`, as written |
| `skills[].editable` | boolean | `false` for `plugin`, `synced` and `system` |
| `skills[].reason` | string, read-only rows only | why it is read-only, as a sentence |
| `skills[].plugin` | string, plugin rows only | the plugin's name |
| `skills[].files` | array of `{path, bytes, executable?, symlink?}` | relative paths with `/` separators, at most 200. A symlink is listed with `bytes: 0` and never followed |
| `skills[].filesTruncated` | `true`, when present | the 200-file cap was hit |

Frontmatter is scanned for top-level keys, not parsed as YAML.

#### `GET /api/skills/file?dir=<dir>&file=<rel>&project=<path>`

Reads one file of a skill. `file` defaults to `SKILL.md`. It must be relative, with no
`..`, `.`, backslash or empty segment.

| field | type | |
|---|---|---|
| `dir`, `file`, `path` | string | the skill, the relative path, and the absolute path |
| `text` | string or null | `null` when `binary` or `truncated` |
| `stamp` | string | the precondition a `PUT` sends back |
| `size` | number | bytes |
| `binary` | boolean | a NUL in the first 8KB |
| `truncated` | boolean | larger than `maxBytes`. No text at all, so a Save cannot cut the file short |
| `editable` | boolean | the skill's root is editable |
| `maxBytes` | number | 262144 (256KB), the cap for both read and write |

#### `PUT /api/skills/file`

```json
{ "dir": "/home/me/.claude/skills/deploy", "file": "SKILL.md", "project": "",
  "text": "---\nname: deploy\n---\n…", "stamp": "1795…:412" }
```

Replaces one text file of an editable skill, or creates it. The write goes through a
temp file and a rename, and the file's mode is kept. **`stamp` is required.** `null`
means "create it, and refuse if it is already there". A stamp that no longer matches
gets `409 {code: "conflict", current}`, where `current` is this route's `GET` shape for
the file as it is now, or `null` if it was deleted. Answers `200` with the `GET` shape,
read again after the write.

#### `POST /api/skills`

```json
{ "runtime": "codex", "scope": "user", "project": "", "name": "my-skill", "description": "What it does" }
```

Creates `<root>/<name>/SKILL.md` from a template with that `name` and `description`.
`scope` is `user` or `project`. A Codex project skill goes to `<project>/.agents/skills`.
`name` must match `^[a-z0-9][a-z0-9-]{0,63}$`. Answers `201 {skill}`, with `skill` shaped
like a row of the list.

#### `POST /api/skills/copy`

```json
{ "dir": "/home/me/.claude/plugins/…/skills/pdf", "project": "",
  "target": { "runtime": "claude", "scope": "user", "name": "pdf" } }
```

Copies any skill, typically a read-only one, into an editable root. `target.name`
defaults to the folder name. A skill containing a symlink is refused (`403 symlink`).
Answers `201 {skill}`.

#### `DELETE /api/skills?dir=<dir>&project=<path>`

Moves an editable skill to `$XDG_CACHE_HOME/tgxcode/skills-trash/<timestamp>-<name>`.
Nothing is deleted outright. Answers `200 {dir, trashed}`.

#### `GET /api/skills/search?q=<text>`

Runs `npx -y skills@1.9.1 find <q>` as a subprocess and parses what it prints. The
version is pinned, so the parsed format is the one that runs. `q` is 1–100 characters,
trimmed. One that starts with `-` is refused with `400 invalid`, because `skills@1.9.1`
accepts `--` but does not honour it (`find -- --help` prints the help), so a dash
cannot be passed safely. Answers are cached per query for 5 minutes. A first search
can take tens of seconds, because `npx` may have to fetch the package.

```json
{ "q": "pdf", "via": "npx skills@1.9.1 find", "at": 1795885601335,
  "results": [{ "source": "anthropics/skills", "skill": "pdf", "installs": "239.6K",
                "url": "https://skills.sh/anthropics/skills/pdf",
                "repoUrl": "https://github.com/anthropics/skills" }] }
```

| field | type | |
|---|---|---|
| `results[].source` | string | `owner/repo` on GitHub |
| `results[].skill` | string | the skill's name, as `skills find` prints it. It may contain spaces |
| `results[].installs` | string or null | as printed, e.g. `"239.6K"` |
| `results[].url` | string or null | the skills.sh page. `null` unless it is an `https://skills.sh/` URL |
| `results[].repoUrl` | string | `https://github.com/<source>` |

**Nothing here installs.** To install a result, stage
`{source: "<source>", skill: "<skill>"}`.

#### `POST /api/skills/import/stage`

```json
{ "source": "anthropics/skills", "skill": "pdf" }
```

Fetches a source into a staging directory under the bridge's cache and describes every
skill in it. **Nothing is written to any skills directory.** `source` is one of:

- `owner/repo`
- `owner/repo@skill`
- `owner/repo/sub/path`
- `https://github.com/owner/repo[/tree/<ref>[/<path>]]`. The ref is split from the path
  against the remote's branches and tags, and the longest match wins.
- `https://skills.sh/owner/repo/skill`
- an https or ssh git URL on another host
- an https URL ending in `SKILL.md`, including a GitHub `blob` URL, which is fetched raw

A repository is fetched with `git clone --depth 1`, with git hooks off, the `file` and
`ext` transports off, no submodules and no LFS. A `SKILL.md` URL is one https GET.
Nothing fetched is run. `skill` is optional: it marks the matching skill with
`match: true`, and does not filter.

**Size and file count are not refused.** Every file is walked and counted, so `files` and
`bytes` are true totals, and they feed the skill's `safety` score instead. (Until November 2026,
5MB or 500 files per skill set `problem` and blocked the install; a
checkout over 200MB was refused.) What remains is one ceiling against a runaway clone:

- more than **20,000 files or 500MB** in the checkout (`.git` aside), or in one skill,
  refuses the whole staging with `413 too-large`;
- a clone whose directory passes **1GB on disk** while it runs, pack included, is killed
  and refused the same way.

A skill containing a symlink, a device or a path nested past 16 levels is still listed,
with `problem` set, and cannot be installed. A staging expires 30 minutes after it was made.

**The answer stays small.** File text is sent inline only for files up to 64KB, and only
until 512KB of text across the whole staging: every `SKILL.md` first, then scripts and
executables, then the rest in path order. Any other text file up to 256KB has
`viewable: true` and is read with `GET /api/skills/import/:id/file`. For taste-skill
(1,631 files, 35MB) the answer is about 850KB.

```json
{
  "id": "Xk2…", "source": "anthropics/skills", "fullName": "anthropics/skills",
  "ref": null, "sub": null, "skill": "pdf", "expiresAt": 1795887401335,
  "digest": "9298…",
  "skills": [{
    "folder": "pdf", "path": "skills/pdf", "name": "pdf", "description": "…",
    "installAs": "pdf", "hooks": false, "allowedTools": "Bash", "bytes": 68603, "match": true,
    "files": [{ "path": "scripts/fill.py", "bytes": 2011, "sha256": "ab…", "executable": true,
                "binary": false, "script": true, "viewable": true, "text": "…" }],
    "warnings": [{ "kind": "executable", "text": "3 executable files" }],
    "safety": {
      "score": 33, "level": "yellow", "requiresConfirm": false,
      "factors": [
        { "factor": "hooks", "label": "Hooks", "value": 0, "contribution": 0, "note": "none declared" },
        { "factor": "allowed-tools", "label": "Pre-approved tools", "value": "Bash", "contribution": 20,
          "note": "without asking: any shell command" },
        { "factor": "scripts", "label": "Scripts", "value": 3, "contribution": 8, "note": "3 files a model could run" }
      ],
      "hooks": [],
      "hooksText": null
    }
  }]
}
```

| field | type | |
|---|---|---|
| `id` | string | names this staging to `install` and `DELETE` |
| `digest` | string | sha256 over every installable skill's `[folder, [[path, sha256, executable]…]]`. `install` must send it back |
| `expiresAt` | number | ms epoch |
| `fullName`, `ref`, `sub` | string or null | what was cloned, at which ref, narrowed to which path. Absent for a `SKILL.md` URL |
| `skills[].folder` | string | the skill's directory name in the source, and the key `install` takes |
| `skills[].path` | string | relative to the fetched root (or `sub`) |
| `skills[].installAs` | string | the directory it would be written as: `folder` when that is a valid skill name, else a slug of its `name` |
| `skills[].match` | `true`, when present | the one `skill` named |
| `skills[].problem` | string, when present | why it cannot be installed |
| `skills[].bytes` | number | every byte of the skill, uncapped |
| `skills[].files` | array of `{path, bytes, sha256, executable, binary, script?, viewable?, text?}` | every file, uncapped. `script` marks a shell, Python, JS, … extension. `viewable: true` marks a non-binary file up to 256KB, whose text the file route serves. `text` is present only for the files sent inline (above), so its absence does not mean the file is unreadable |
| `skills[].warnings` | array of `{kind, text}` | `kind` is `executable`, `scripts`, `binary`, `hooks`, `allowed-tools` or `remote-exec`. A one-line summary each. `safety` is the fuller account |
| `skills[].safety` | object, below | the skill's risk score and what it is made of |
| `skills[].safety.score` | number, 0–100 | the sum of `factors[].contribution`, clamped to 100 |
| `skills[].safety.level` | `"green"`, `"yellow"` or `"red"` | green below 25, yellow 25–59, red from 60 |
| `skills[].safety.requiresConfirm` | boolean | `true` exactly when `level` is `red`. Installing it needs `confirmedRisk: true` |
| `skills[].safety.factors` | array of `{factor, label, value, contribution, note}` | always all nine, in this order: `hooks`, `allowed-tools`, `remote-exec`, `scripts`, `executables`, `binaries`, `unreadable`, `files`, `bytes`. `value` is a number, except for `allowed-tools`, where it is the frontmatter string (`""` when absent). `contribution` is a whole number of points, `0` for a factor that adds nothing. `label` and `note` are display sentences |
| `skills[].safety.hooks` | array of `{event, matcher, type, command, timeout}` | each hook the `SKILL.md` frontmatter declares. `event` (`"Stop"`, `"PreToolUse"`, …), `matcher`, `type` and `command` are strings or `null`; `timeout` is a number of seconds or `null`. A `hooks:` block the bridge cannot read is still one entry, with `event: null` and the raw value in `command` |
| `skills[].safety.hooksText` | string or null | the frontmatter's `hooks:` block as written, up to 8KB, for showing next to an entry it could not read |

The weights, in `bridge/skill-safety.js`'s header: the first hook is 60 points (+5 per
further hook, cap 70), so **any declared hook makes a skill red**. `allowed-tools` is up to
25 (unrestricted `Bash` 20, a scoped `Bash(…)` 6, a file-writing tool 4, a web tool 3, an
MCP tool 2). A text file that pipes `curl`/`wget` into a shell is 30 (+10 each, cap 40).
Scripts are up to 20, executables 10, binaries 10, text files over 256KB 10, and the file
count and size 15 each, growing logarithmically from 50 files and 1MB. Size alone
therefore stops at yellow (30). A client should show `level` and the rows rather than
recomputing anything: the weights can change without a contract revision, the fields
cannot.

#### `GET /api/skills/import/:id/file?skill=<folder>&path=<rel>`

One staged file's text, for a file the stage answer did not carry inline. `skill` is a
`folder` and `path` a `files[].path` from that answer. Only a path the manifest lists can
be named, so nothing outside the staging is reachable. The bytes must still hash to the
manifest's `sha256`, or it is `409 conflict`.

```json
{ "skill": "taste-skill", "path": "scripts/gate.mjs", "bytes": 68221, "sha256": "f5b9…",
  "binary": false, "executable": false, "text": "#!/usr/bin/env node\n…", "truncated": false }
```

`text` is `null` for a binary file, and for one over 256KB, which also has `truncated: true`.

#### `POST /api/skills/import/install`

```json
{ "id": "Xk2…", "digest": "9298…", "skills": ["pdf"],
  "targets": [
    { "runtime": "claude", "scope": "user" },
    { "runtime": "codex", "scope": "project", "project": "/home/me/work/app", "overwrite": true }
  ],
  "overwrite": false, "confirmedRisk": false }
```

Writes the ticked skills into one or more editable roots in one request. `skills` holds
`folder` values. **First the bridge hashes the staged files again and refuses with
`409 conflict` unless they are exactly the manifest `digest` describes**, once for the
request however many destinations it names. So what lands is byte-for-byte what the
client showed. Modes are kept.

**`targets: [{runtime: 'claude'|'codex', scope: 'user'|'project', project?: string,
overwrite?: boolean}]`**, 1 to 64 of them. `project` is an absolute directory, required for
`scope: 'project'`. Each resolves to the root a new skill goes to: `~/.claude/skills`
(`$CLAUDE_CONFIG_DIR/skills` when that is set), `$CODEX_HOME/skills`,
`<project>/.claude/skills`, `<project>/.agents/skills`. Every target is checked before
anything else, so an unknown runtime, a bad scope or a project outside the bridge's roots
is `400 invalid` and nothing is written. Two targets resolving to the same directory are
one destination. A target's `overwrite` must be exactly `true` to count; without the
field it takes the request's `overwrite`.

**The old single target still works.** A body with no `targets` array is read as one
destination, `target: {runtime, scope}` with the top-level `project`. `target` and
`project` are ignored when `targets` is given.

**Clashes are checked at every destination before anything is written.** An existing
`<root>/<installAs>` without `overwrite` for that destination, or a symlink there even
with it, refuses the whole request: `409 {code: "exists", conflicts: [{target, skill, dir,
status: 'exists'|'symlink'|'read-only', error}]}` (`403` with that `code` when a clash is a
symlink or a read-only root, which Replace cannot clear). The staging is kept, so the
client can mark the conflicting destinations and send `overwrite: true` for the ones the
person chose to replace. A replaced skill goes to the trash first.

**`confirmedRisk` must be exactly `true` when any ticked skill has
`safety.requiresConfirm`**, once for the whole request. Otherwise the answer is
`400 {code: "unconfirmed", skills: [{folder, score, level}], destinations: [{runtime, scope,
project?, dir, label}]}` and nothing is written, not even the green skills ticked beside it.
`destinations` is every place the request would have installed into, for the warning to
list. The staging is kept, so the client can show its warning and send the same request with
`confirmedRisk: true`. `1`, `"yes"` and other truthy values do not count. The desktop sends it
only from the full-screen warning a red skill opens on Install, which lists every
destination; a client that cannot show the hook commands, the reasons and the destinations
should not send it. For a skill that is not red, the field is ignored.

**A write that fails after those checks is reported, not rolled back.** Each destination is
written whole or not at all (copied beside it, then renamed into place; a failed replace
leaves the old skill where it was), and the others still go ahead. Answers `200`:

```
{ results: [{ target: {runtime, scope, project?, dir, label}, skill, dir,
              status: 'installed'|'replaced'|'exists'|'failed', trashed?, error? }],
  installed: [{name, dir, trashed?}],   // the rows that were written
  failed: number,                       // rows with status 'failed' or 'exists'
  kept: boolean,                        // true when failed > 0: the staging is still there
  root?: {runtime, scope, dir, label} } // only when there was exactly one destination
```

One row per destination × skill, destinations in request order. `exists` here means a
directory appeared between the check and the write. When nothing failed the staging is
deleted; otherwise it is kept until it expires, and the same `id` and `digest` can be sent
again with only the failed destinations.

#### `DELETE /api/skills/import/:id`

Discards a staging. Answers `200 {ok: true, discarded}`, where `discarded` is `false`
for an id that was already gone.

There is no `/api/events` event for skills. A client re-reads the list after its own
writes.

### MCP servers — `/api/mcp-servers`

**Local callers only, every method and every route under the prefix, the GETs included.**
The entries hold tokens (masked on the way out, below, but the names, commands and URLs
are still a map of what this machine trusts), and a write decides what every later
session may run. A remote caller gets `403`. The MCP page is the client;
`bridge/mcp-servers.js` is the implementation, and `docs/plans/25-mcp-and-subagents.md`
is the design note. (`bridge/mcp.js` is something else: TGXCode's own MCP server.)

| `runtime` | `scope` | where | editable |
|---|---|---|---|
| `claude` | `user` | `.mcpServers` in `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json` when set) | yes |
| `claude` | `local` | `.projects[<key>].mcpServers` in the same file | yes |
| `claude` | `project` | `<project>/.mcp.json` | yes |
| `claude` | `plugin` | an installed or claude.ai-synced plugin's `.mcp.json` / `plugin.json` | no — the plugin's next update replaces it |
| `codex` | `user` | `[mcp_servers]` in `$CODEX_HOME/config.toml`, read through `config/read` | yes |
| `codex` | `project`, `managed`, … | a stronger Codex config layer | no |

`<key>` is Claude Code's own key for the project: the nearest directory up from it that
holds a `.git`, and for a linked worktree **the main checkout** — so a worktree and its
main checkout share local servers and switches. `localKey` in the list says which.

**Claude's servers are written by `claude mcp`**: `add-json -s <scope> <name> -` with the
JSON on stdin (so a token is never on a command line), and `remove -s <scope> <name>`.
An edit is a remove and an add; when the add fails the old entry is added back, and the
route still fails. Codex's are written with `config/value/write` on `mcp_servers.<name>`
(`null` removes). **Switching a Claude server off is per project**:
`projects[<key>].disabledMcpServers`, which is what `/mcp disable` writes; it needs a
`project`, and the bridge writes that one array and nothing else (best-effort against a
running `claude` rewriting the file at the same moment). Codex's switch is
`mcp_servers.<name>.enabled`, for every project.

**Secrets are masked in every response.** `env`, `headers` and `http_headers` values; the
value after an argument flag whose name contains key, token, secret, passw, auth,
credential, cookie or session (and the value of `--flag=value` forms); a URL's password
and every query value; and any string under a key with one of those words in its name.
Each becomes:

```
{ masked: true, length: number, index?: number, prefix?: string, display?: string }
```

`index` on an `args` element is the position it was masked at; `prefix` is the
`--flag=` part kept visible; `display` is a URL with the secret parts as `•••`. **To keep
a value on an edit, send the masked object back as you got it** (or `{keep: true}`) in
the same place; the bridge puts the stored value there. A kept value with nothing stored
behind it is `400 invalid`.

A `runtime` not in the table above is **`400 invalid`** (`unknown runtime "…"`) on every
write, import included, and nothing is written. An absent, `null` or empty `runtime` is
`claude`.

Errors carry `{error, code}` and use the Skills table's codes and statuses, plus `cli`
→ **502** (`claude mcp` refused; `error` is its output with the entry's secrets
scrubbed) and `codex` → **502** (Codex's app-server refused). `unavailable` (503) is no
`claude` on the bridge's `PATH`. `conflict` (409) is a stale `stamp` and carries
`current`, the row as it is now (masked), or `null` when it was removed.

#### `GET /api/mcp-servers?project=<path>`

Claude Code's servers. Fast: files only, nothing started.

```json
{ "project": "/home/me/proj", "localKey": "/home/me/proj",
  "claudeJson": "/home/me/.claude.json",
  "servers": [{ "id": "claude:user::github", "runtime": "claude", "scope": "user",
    "name": "github", "statusName": "github", "file": "/home/me/.claude.json",
    "editable": true, "transport": "stdio", "disabled": false,
    "config": { "type": "stdio", "command": "npx", "args": ["-y", "server-github"],
                "env": { "GITHUB_TOKEN": { "masked": true, "length": 40 } } },
    "stamp": "9c2e41d07a55b3e1" }],
  "problems": [] }
```

| field | type | |
|---|---|---|
| `project`, `localKey` | string or null | the project resolved, and Claude's key for it (above) |
| `servers[].id` | string | `runtime:scope:plugin:name`; stable, for keying a list |
| `servers[].statusName` | string | the name `claude mcp list` uses: `name`, or `plugin:<plugin>:<name>` |
| `servers[].file` | string or null | where it lives (a plugin's directory for plugin rows) |
| `servers[].transport` | `"stdio"`\|`"http"`\|`"sse"`\|`"ws"` | |
| `servers[].disabled` | boolean or **null** | off in this project; `null` with no project, where Claude Code has no answer |
| `servers[].config` | object | the entry as written, masked |
| `servers[].stamp` | string | a hash of this one entry, not the file — Claude rewrites `~/.claude.json` on every start |
| `servers[].reason`, `.plugin` | string, read-only and plugin rows | as for skills |
| `problems` | array of `{file, message}` | a file that would not parse |

#### `GET /api/mcp-servers/codex?project=<path>`

Codex's servers, through a short-lived `codex app-server`, so it is a separate request
that can take a second or two. `{installed: false, servers: []}` without Codex;
otherwise `{installed: true, file, servers}`, rows shaped as above with `runtime:
"codex"`. `config` is the user layer's table as written (Codex's defaults are not shown
as set); a server from another layer is read-only, with `scope` that layer's type.

#### `GET /api/mcp-servers/status?project=<path>&refresh=1`

Health. Runs `claude mcp list` in the project — which **starts every stdio server** to
ask it, up to 30 s each, so this is for a button, not a page load — and Codex's
`mcpServerStatus/list`. Cached for 60 s per project; `refresh=1` runs it again.

```
{ checkedAt: number,
  claude: { [statusName]: { status, text } },
  codex:  { [name]: { status, text } },
  others: [{ name, status, text }],      // in `claude mcp list` but in no file above: claude.ai connectors, managed servers
  errors: { claude?: string, codex?: string } }
```

`status` is `connected`, `needs-auth`, `failed`, `pending` (an unapproved `.mcp.json`
server), `disabled`, `rejected`, `not-configured` or `unknown`; `text` is the CLI's own
words (`✘ Failed to connect — …`), or for Codex the tool count and auth status.

#### `POST /api/mcp-servers`

`{runtime: "claude"|"codex", scope: "user"|"local"|"project", name, config, project?}` →
**201** `{server}`, the new row. `name` matches `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`.
`config` needs a `command` (stdio) or a `url`; a Claude `url` without `type` is `http`.
`local` and `project` need `project`. Codex takes `user` only. `409 exists` when the
name is taken in that scope.

#### `PUT /api/mcp-servers`

`{runtime, scope, name, newName?, config, stamp, project?}` → `{server}`. `stamp` is
required; `config` may carry masked objects to keep values. `newName` renames.
Plugin rows and other Codex layers are `403 read-only`.

#### `DELETE /api/mcp-servers?runtime=&scope=&name=&stamp=&project=`

→ `{name, scope, trashed}`. `stamp` is optional; when given, a changed entry is `409`.
The removed entry is kept, unmasked and mode 0600, at `trashed`
(`$XDG_CACHE_HOME/tgxcode/mcp-trash/<time>-<runtime>-<scope>-<name>.json`).

#### `POST /api/mcp-servers/enabled`

`{runtime, name, enabled: boolean, project?}` → `{name, enabled, changed: boolean}`.
For Claude, `name` is the row's `statusName` and `project` is required (`400`
otherwise). Sessions started afterwards see the change; a running one does not.

#### `POST /api/mcp-servers/import`

`{runtime, scope, project?, servers, name?, overwrite?: boolean, preview?: boolean}`.
`servers` is the pasted text or object: `{mcpServers: {…}}`, `{mcp_servers: {…}}`, a bare
`{name: config}`, or one config (then `name` is required). At most 50.

- `preview: true` → **200** `{preview: true, servers: [{name, ok, reason, exists,
  config}]}`, `config` masked, and nothing written.
- Otherwise → **201** `{added: [name], skipped: [{name, reason}]}`. An existing name is
  skipped unless `overwrite: true`, which removes it first.

### Subagents — `/api/subagents`

**Local callers only, every method and every route under the prefix**, for the Skills
reason: a subagent's body is instructions a model follows and its `tools` decide what
it may run. The Subagents page is the client; `bridge/subagents.js` the implementation.

| `scope` | directory | editable |
|---|---|---|
| `user` | `~/.claude/agents` (`$CLAUDE_CONFIG_DIR/agents` when set) | yes |
| `project` | `<project>/.claude/agents` | yes |
| `plugin` | `agents/` of each installed or claude.ai-synced plugin | no — copy it instead |

An agent is a top-level `*.md` file, **addressed by `file`, the absolute path the list
gave**; the bridge accepts it only when its directory is one of the roots, and refuses
symlinks. Errors and statuses are the Skills table's. Deleting moves the file to
`$XDG_CACHE_HOME/tgxcode/agents-trash/`.

#### `GET /api/subagents?project=<path>`

`{project, roots: [{scope, dir, editable, label, exists, reason?, plugin?}], agents,
maxBytes}`. Each of `agents`: `{id, file, fileName, scope, root, rootLabel, name,
description: string|null, tools: string[]|null, model: string|null, editable, reason?,
plugin?, problem?}`. `tools: null` means no `tools` line — the agent inherits every
tool. `problem` is a sentence when Claude Code would not load it (no frontmatter, or no
`name`/`description`).

#### `GET /api/subagents/file?file=<path>&project=<path>`

`{file, scope, editable, stamp, size, maxBytes, text, truncated, frontmatter: boolean,
fields: {name, description, tools, model}, extraKeys: string[], body: string}`.
`extraKeys` names the other top-level frontmatter keys (`color`, `hooks`, …), which
every form save keeps.

#### `PUT /api/subagents/file`

`{file, project?, stamp, fields?, body?, text?}` → the same shape as the GET. `stamp` is
required: `null` creates and refuses an existing file, a mismatch is `409 conflict` with
`current`.

- **`fields` and/or `body`**: applied to what is on disk. Only the four keys may appear
  in `fields` (`400` otherwise), and **only a key whose value changed is rewritten**, in
  place — every other line, comments and the body included, is kept byte for byte. A
  key sent as `null` or empty is removed (for `tools`, "inherit every tool"). `tools`
  is a list or a comma string, `name` matches `^[a-z0-9][a-z0-9-]{0,63}$`.
- **`text`**: the whole file, as written (the page's Source view).

#### `POST /api/subagents`

`{scope: "user"|"project", project?, name, description?, tools?, model?, body?}` →
**201** `{agent}`. The file is `<name>.md`; `409 exists` when it is there.

#### `DELETE /api/subagents?file=<path>&project=<path>`

→ `{file, trashed}`. `403 read-only` for a plugin's agent.

#### `POST /api/subagents/copy`

`{file, project?, target: {scope?: "user"|"project", name?}}` → **201** `{agent}`: a
copy of any agent (usually a plugin's) into an editable root. A new `name` is written
into the copy's frontmatter too.

### `POST /api/restart`

`{force?, pull?}` → `200 {ok, restarting, pid, port, force, pulled, reach, warnings,
detached, log, journal}`. **Local callers only.** Fast-forwards the checkout this
bridge is serving and hands over to `scripts/restart-bridge.sh`.

**On a bundled bridge** (`bundled: true` in `/api/health`) there is no checkout to pull.
Leaving `pull` out, or `false`, restarts without one: `pulled` comes back `{ok: true,
skipped: true, …}`, no git question is asked, and the only thing that can be in the way
is `busy`. The bridge that comes back is whichever version `stableRoot` names by then,
which is `bundleNext` in `/api/health` when that is not null. A bundled one gets 40
seconds to answer, a checkout's 30. When the update that brought `bundleNext` changed the
session host's protocol, the script counts every turn in flight, hosted or not, and skips
the restart after the `200`: the new bridge could not pick those up. The journal then ends in
`skipped-busy`. `pull: true` is refused with the `409` below and
one problem of kind `bundled`.

**A `200` does not mean it restarted.** It means the script was launched and this
process is about to be killed by it. Nothing can report the outcome, because the
process that would report it is the one being replaced — see §*Things that will bite*
for what to poll instead.

`pulled` is `{ok, skipped, out, error, before, after, changed}` — `before`/`after` are
SHAs or `null`, `changed` is an array of repo-relative paths, `error` is a string or
`null`. `reach` is `{bridge, web, shell}`: three booleans saying whether what arrived
needs a restart at all (`bridge/`), was already live (`web/`, read per request), or
needs a rebuild nobody should run unasked (`app/`, `package.json`). `warnings` is
`{terminals, runs}` — counts of things that die with the bridge. `detached: true` says
the replacement comes back in its own session, so a bridge that `npm run dev` was
watching can no longer be stopped with Ctrl-C in that terminal. `log` and `journal`
are paths on the machine.

`409 {blocked: true, pulled, problems}` when something is in the way. `problems` is an
array of `{kind, text, files?}`, `kind` one of:

| `kind` | what it is | `files` |
|---|---|---|
| `busy` | turns a restart would end: busy, and not in the session host. Turns in the host are not counted; they survive. | — |
| `dirty-bridge` | uncommitted tracked files under `bridge/`, which a restart would load | repo-relative paths |
| `pull` | `git pull --ff-only` failed; `text` is git's own stderr | — |
| `not-a-repo` | the checkout cannot be read as one | — |
| `bundled` | `pull: true` was sent to a bundled bridge, which has nothing to pull | — |

**On a `409` nothing was restarted — but the pull may have succeeded.** `pulled` is
`null` when it was never attempted (something was already in the way) and an object
when it ran, so a client must read it rather than assuming a refusal means nothing
happened. Only `bridge/` counts for `dirty-bridge`: the bridge `require()`s it once at
startup, while `web/` is read per request.

`force: true` means one thing — **go ahead with turns in flight**. It is not a general
override: uncommitted `bridge/` changes are always loaded, because a script started
from a route has no terminal to answer the confirmation at. With `force` there is no
`409`; a failed pull is reported in `pulled` and the restart happens anyway.

`pull: false` skips the fast-forward and restarts on what is already on disk. Sensible
after watching a pull fail, and for a worktree bridge on a branch with no upstream.

`409 {error: 'not the bridge you started', pid}` for a `?pid=` that is not this
process, and `409 {error: 'a restart is already running'}` for a second call — two
would be two kills racing for one port. `500` if the pull removed the script.

### `GET /api/restart`

`→ {pid, port, root, worktree, bundled, busy, atRisk, journal}`. **Local callers only.**
`worktree` and `bundled` are booleans, and `busy` and `atRisk` are numbers, all with their
`/api/health` meanings. `journal` is
up to the last 20 lines of `~/.cache/tgxcode/restart-<port>.log` as strings.

This exists for the case a `POST` cannot report: a restart that refused. The script's
own turn-in-flight guard is still armed on every invocation, so a turn starting between
the route's check and the script's own means it exits without restarting — this process
lives, no `pid` changes, nothing drops, and the only record is that file. Whichever
bridge is up serves it.

### `GET /api/shell-build`

`→ {version, shellHash, commit, branch, dirty, canRelease, release}`. **Local callers
only.** What a desktop shell built from this bridge's checkout would be, for the page to
compare with the shell it is running in — `web/` is live and `app/` is packaged, so the two
drift. A phone has no shell and no use for this; the updater itself lives in the Windows
shell and is not visible through the bridge at all.

- `version` string: what a build would carry. `<major>.<minor>.<commit count>` on a clean
  `main`, `<major>.<minor>.<count+1>-dev.<UTC YYYYMMDDHHmm>` otherwise. It changes on every
  commit, including ones that do not touch the shell, so **do not compare it to decide
  whether a shell is out of date** — compare `shellHash`.
- `shellHash` string: sha256 hex of every file under `app/` (except the build's own
  `config.json` and `build-info.json`) and package.json's `main`, `build`, `devDependencies`.
- `commit` string or null (short hash), `branch` string or null, `dirty` boolean — whether
  `app/` or package.json differ from the commit; other files do not count.
- `canRelease` boolean: whether `POST /api/shell-build/release` could run — a WSL host and
  not a dev bridge.
- `release` object or null: the last build this bridge process started, `{running: boolean,
  startedAt: ms, finishedAt: ms or null, exitCode: number or null, tail: string}`, where
  `tail` is up to the last 40 non-empty lines of output. Forgotten when the bridge restarts.

Answers are remembered for ten seconds, except `release`, which is always current.

**A bundled bridge** answers `{bundled: true, version, commit, shellHash: null, canRelease:
false, release: null}`: `version` and `commit` are strings or null, and are what the
bundle was built as. There is no `branch` or `dirty`. The shell and the bridge came out of
one build, so there is nothing to compare; read `bundled` first and draw no "out of date".
A checkout's answer has no `bundled` key.

### `POST /api/shell-build/release`

`{}` → `202 {release}`, with `release` as above. **Local callers only.** Runs
`scripts/release.js`: packages the Windows shell and publishes it to the updates folder,
without closing or installing anything. A minute or two; poll `GET /api/shell-build`.

`409 {error, bundled: true}` from a bundled bridge, which has no checkout to build from.
`409 {error}` on a host that is not WSL, on a dev bridge (the feed is what the everyday
window installs from), and for a second call while one runs (that one also carries
`release`). Being accepted does not mean it will publish: the script refuses a dev build —
`app/` dirty, or not on `main` — and that surfaces as `exitCode: 3` with the reason in `tail`.

### `POST /api/sessions/:id/handoff`

`{from, text, title?, permissionMode?}` → `{ok, id, sessionId, cwd, woke, status, queued,
mode}`. **Local callers only.**

One session telling another something it needs to know, and waking it to deal with
it. Reached by the `message_session` tool in `bridge/mcp.js`; `:id` comes from
`GET /api/sessions/addressable`.

The wake itself needed nothing new — `pool.ensure` has always spawned
`claude --resume` when there is no process, so `/send` could do this already. What
was missing was an address an agent could use, since a peer name only exists while a
process does. So this is `/send` with four differences, and they are the reason it is
not a flag on `/send`:

- **The mode is the user's setting first and the caller's second.** See *The
  recipient's permission mode* below. Shipped so that a session the handoff has to
  resume still wakes in `plan` and comes back with a plan for you, rather than editing
  a checkout nobody is watching.
- **Refusals a person would never hit.** `400` for handing work to yourself (checked
  before the lookup, so the answer cannot be used to ask which ids are real), `409`
  for a target whose `state` is `elsewhere` — which `/send` only discovers by failing
  a spawn a few seconds later.
- **A rate limit**, `429`: one handoff per sender-recipient pair per minute, twenty
  an hour across the bridge. The sender is a model and the recipient can send back,
  so a ping-pong is a real failure mode rather than a theoretical one. See
  `bridge/handoff.js`.
- **The message is wrapped**, in `<session-handoff>`, so it renders as work arriving
  rather than as something you typed. See `handoffEnvelope` in `bridge/transcript.js`.

`woke` says whether this resumed a stopped session or joined one already up — the one
thing the sender cannot work out for itself.

#### The recipient's permission mode

`permissionMode` is optional: `"inherit"` (the same as leaving it out — keep the
recipient's mode), or one of `plan`, `manual`, `acceptEdits`, `auto`, `dontAsk`,
`bypassPermissions`. Anything else is `400 {error}`, checked before the session is
looked up. What happens to it is decided in `bridge/handoff-mode.js`, in three steps.

**1. What kind of recipient.** `orchestrator` if the session is marked as one (it wins
over the other two); otherwise `active` if this bridge holds a live process for it —
idle, starting or mid-turn — and `inactive` if it has none, or a stopped or failed one,
so that this handoff resumes it. Active and inactive are exactly `woke: false` and
`woke: true`. An idle process is shut down after fifteen minutes (sooner when more than
four are live), which makes a quiet session inactive. `elsewhere` is still `409`.

**2. Which policy.** The `handoff` section of §`GET /api/prefs`: the recipient type's
override, or `default` when that says `"default"`. Shipped: `default: "sender"`,
`orchestrator: "never"`, `active: "sender"`, `inactive: "plan"`.

| Policy | Result |
|---|---|
| `"never"` | The mode is left as it is, whatever was asked. |
| `"plan"` | Put in `plan`, whatever was asked. Always allowed: it only lowers. |
| `"sender"` | `inherit` leaves it. A mode is applied **unless the cap refuses it**. |

**3. The cap**, which no setting loosens. Modes rank, least to most permissive, by what
runs with no person approving it: `plan` < `manual` < `acceptEdits` < `auto` <
`dontAsk` < `bypassPermissions`. A sender may not ask for a mode above its own — its
live process's mode, else the one it was last seen in; with no `from`, or one that is
not a session, the ceiling is `plan`. And `bypassPermissions` is never set by a
handoff, even by a sender in it. **A refused request is not clamped** down to the
sender's mode. The recipient's mode is left as it was, the message is **still
delivered (`200`)**, and both ends are told: the sender in `mode`, the recipient on
its card (`modeNote` on the `handoff` transcript event).

What the cap is and is not: it holds `message_session`, where the bridge's own MCP
server fills in `from` and the agent only picks the mode. It is not a boundary against
a local caller holding the token, which could put any `from` in the body, and could
choose any mode through `POST …/send` anyway. `from` is still provenance; the cap
reads it because the tool is the path agents are given.

**A recipient mid-turn keeps its mode.** `pool.ensure` does not restart or switch a
process whose turn is running for a queued message, so when the decision would have
changed the mode of a `busy` recipient, the mode is left and `reason` is `"busy"`. The
message, and the ones after it, run in that mode until someone changes it. This was
true before this field existed, when the route asked for `plan` and a busy recipient
silently did not get it. Otherwise a mode change on an idle process restarts it with
`--resume` in the new mode, as `/send` does; one running background work is switched
in place instead.

`mode` in the answer:

| Field | Type | |
|---|---|---|
| `recipient` | `"orchestrator"` \| `"active"` \| `"inactive"` | Step 1. |
| `policy` | `"sender"` \| `"plan"` \| `"never"` | Step 2, after `"default"` is resolved. |
| `requested` | string | What was asked: `"inherit"` when absent. |
| `before` | string | The recipient's mode before the handoff. |
| `after` | string | The mode the message is delivered in. |
| `changed` | bool | `after !== before`. |
| `reason` | `"policy-never"` \| `"policy-plan"` \| `"inherit"` \| `"sender"` \| `"cap-sender"` \| `"cap-bypass"` \| `"busy"` | Why `after` is what it is. The two `cap-` reasons mean the request was refused. |
| `note` | string | One sentence saying the same for a reader, e.g. *"Permission mode left as acceptEdits (the sender asked for bypassPermissions, which a message may not set)."* The same sentence is on the recipient's card. |

The remote refusal on `bypassPermissions` and `dontAsk` is checked too, but this route
is local-only, so it never fires.

**A handoff that did not land is not reported as delivered.** `502` when the wake
failed — a session id still locked by a process that was killed, a transcript another
writer holds. This is the one place the route waits: when the send is what started
the process it watches the runner for about five seconds and answers with what
happened. `/send` needs none of that because a person gets their text back in the
composer and can try again; the session that sent a handoff is finishing its turn and
is about to tell the user it passed the work on, so a silent drop is the worst
outcome available.

`from` is **provenance, not authority**. It is whatever the sending session was
started as, so a session that has forked since reports the id it began with. Nothing
downstream uses it to find a session; an unknown one is carried through rather than
refused, and the card simply shows no sender.

Every refusal here is phrased for the model that will read it, because that is who
reads it — a body that only says `429` leaves an agent with nothing to do but try
again.

### `POST /api/sessions/:id/attachments?name=…`

Raw file bytes, one file per request, `Content-Type` as a hint —
→ `{ok, name, path, relPath, dir, bytes, mediaType, renamed}`.

Not JSON: `readJson` caps a body at 4MB and base64 is a third larger than what it
encodes, which would put the real limit under 3MB. The cap here is **25MB**, or
**10MB** for a remote caller, answered from `Content-Length` before the bytes travel
where the client sent one. The smaller remote cap is the whole of what stands between
a leaked token and a checkout; the Android app scales photos down before sending, so
a real one lands well under it.

The file is written to `attached_assets/` at the root of the checkout the session is
working in — the *worktree* root for a worktree session, not the checkout that owns it.
`attached_assets/` is added to the owning checkout's `.git/info/exclude` on first write,
which is local and untracked; no `.gitignore` is ever edited. Nothing prunes the
directory.

`name` is refused rather than sanitised — no separator, no `..`, no control character,
200 bytes — but a leading dot is allowed, unlike `/api/fs/mkdir`, because nothing
browses this directory. An existing name is never overwritten: `shot.png` becomes
`shot-2.png` and `renamed` says so, so a client can relabel its chip.

`mediaType` is sniffed from the bytes, not taken from `Content-Type`, because it is what
decides whether the turn carries an inline image block.

`413` is the cap. `403` is a directory outside the allowed roots.

### `POST /api/attachments?cwd=…&name=…`

The same upload, for a composer whose session does not exist yet — the
Start-a-session dialog. Raw bytes, and the identical response.

Addressed by path because there is nothing else to address it by. The session form
above uses the id only to *find a working directory*; that is the whole of what
decides where the file goes, so this form supplies it directly. Everything from the
directory onward — the roots check, the rename-on-collision, the `.git/info/exclude`
entry, the sniffed `mediaType` — is the same code, not a second copy of it.

`cwd` is expanded (`~` works) and must be inside the allowed roots (`403`), must
exist, and must be a directory (`400` for either). That last pair matters here and
not on the session form: a session id names a directory the bridge chose, and a
`?cwd=` names one the caller typed.

`name` is checked **before** `cwd` is looked at, so a request carrying both a bad
name and a bad directory is refused for the name. `400` for a missing `cwd`, `413`
for the cap (10MB remotely, as above).

**The order a client wants is upload, then create.** Stage each file here, then pass
the returned `path` in `POST /api/sessions`'s `attachments`. There is no way to add
a file to a session's first message after the session exists, because that message
has already been sent.

Drafts and schedules do **not** carry attachments: neither `POST /api/drafts` nor
`POST /api/schedules` accepts the field, and neither record stores it. So the claim
that a draft is exactly the body of `POST /api/sessions` is now one field short, and
this is the field. A client that wants a file on a session it is setting up for later
has to attach it at the moment it starts it.

### `POST /api/sessions/:id/attachments/open`

`{path}` → `{ok, path, file}`. Opens the file in whatever the host desktop opens that
kind of file with. Only the basename is taken from the caller; the directory is
recomputed, so `404` means "not one of this session's attachments" rather than
"missing". Local callers only.

`file` is the Linux path; `path` is the path as handed to the host's file manager,
with the same host-dependent shape as `POST /api/sessions/:id/open-file`.

### `POST /api/wispr/press`

`{id: string}` → `{ok: true, combo: string}`.

Presses a Wispr Flow transform's chord on the Windows desktop, into whichever window
has the focus. `id` names an entry in the user's `wispr.transforms` (see
§`GET /api/prefs`), and the chord is looked up there. **The route never takes a chord
from the request**, so a caller can press what the user set up and nothing else.

The press goes to the focused window, so a client does its own half first: focus the
message box, select the text Wispr should transform (all of it, if nothing is
selected), then call this. Wispr rewrites the selection itself. Nothing in the
response says it did — `ok` means the keystrokes were injected, not that Wispr
answered them. It takes about 0.6 s, most of it PowerShell starting.

| Status | When |
|---|---|
| `200` | pressed |
| `404` | no transform with that `id` in the user's settings |
| `409` | `{error, available: false}` — the bridge is not on the Windows host |
| `502` | PowerShell could not be run, timed out, or Windows injected fewer events than it was given. The last usually means the focused window is running as administrator and the bridge is not. |

**Local only.** A remote caller gets
`403 {"error": "keys can only be pressed on the machine they reach"}`.

### `POST /api/fs/open`

`{path: string, sessionId?: string, reveal?: boolean, probe?: boolean}` →
`{ok: true, how: "open" | "reveal", path: string, winPath: string | null, why?: "directory" | "executable"}`,
or with `probe: true`
`{ok: true, how: "probe", path: string, kind: "file" | "directory", launchable: boolean}`.

Opens a path on the host desktop: the file, in whatever the host opens that kind of
file with, or — with `reveal: true` — the folder holding it, in the file manager.
`path` is a Linux path on the machine the bridge runs on and a leading `~` means
`$HOME`, as everywhere else. `path` in the answer is the resolved Linux path, not the
one you sent. Local callers only.

**`path` may also be the Windows form** — anything starting `\\` (such as
`\\wsl.localhost\Ubuntu\home\…` or `\\wsl$\Ubuntu\…`) or a drive, `C:\…`. Under WSL it
is translated with `wslpath -u` before anything else happens, so every rule below
applies to the Linux path it becomes. It is `400` when the translation fails — a share
for a distribution other than the bridge's, say — and always `400`
(`"Windows paths can only be opened under WSL"`) on a Linux host. Send it exactly as a
transcript wrote it; do not translate it yourself.

**A relative `path` needs `sessionId`** — `migrations/0042.sql`, `./x.sh`, `web/app.js`.
It is resolved against that session's current working directory (for a session that
entered a worktree, the worktree), and failing that against the repository root that
directory is in; the first that exists wins. `400` when `sessionId` is missing
(`"a relative path needs the sessionId it is relative to"`) or names no session
(`"session not found"`); `404` when the path is in neither directory, with an `error`
naming the working directory it looked in. `sessionId` is ignored for an absolute path.
The answer's `path` is the resolved absolute one either way.

**`probe: true` opens nothing.** It resolves and stats the path and says what is
there: `kind` is `"directory"` or `"file"`, and `launchable` is `true` for a file with
an extension on the list below — one that `open` would only reveal. The web client
uses it to decide what a click on a path does: a folder opens; a file offers **Open**
and **Explore here...** (`reveal: true`), with Open greyed when `launchable`. A probe
takes precedence over `reveal` and is `404` for a missing path, like any other call.

Under WSL the opener is `explorer.exe`; on a Linux host it is `xdg-open`, and a
`reveal` of a *file* is handed to the `org.freedesktop.FileManager1` D-Bus interface
so the file is **selected** in its folder rather than the folder merely opened. If no
file manager implements that interface the folder is opened instead, which is what
WSL does in every case. Nothing in the response distinguishes those two outcomes.

Session-free on purpose: this is about the machine rather than a conversation, so a
client with nothing in focus can still open a path a transcript mentioned. Unlike
`POST /api/sessions/:id/attachments/open`, which recomputes the directory and can
therefore only reach files it put there, this route takes the path as given — which
is why the next two paragraphs exist.

**`how` is what happened, not what was asked for, and a client should read it.** Two
kinds of path are revealed even when you asked to open them, and come back
`how: "reveal"` with `why` naming which:

- `why: "directory"` — the path is a folder.
- `why: "executable"` — the extension is one a host would *run* rather than open:
  `.exe .com .bat .cmd .ps1 .psm1 .msi .msp .lnk .url .scr .pif .vbs .vbe .wsf .wsh
  .hta .reg .jar .cpl .msc .scf .appref-ms` (Windows) and `.desktop .appimage .run
  .bin` (a Linux desktop). That is a degrade rather than a refusal: the folder is the
  same information with none of the execution. Note what is deliberately **not** on
  that list — `.js`, `.ts`, `.py`, `.sh`, `.md` all open normally.

  **The list is one set, not a pair chosen by host.** Both halves apply on both
  hosts, so this field does not change meaning when the bridge moves — an entry that
  is inert on the running host costs one extra click, and a client can cache the list
  without asking what it is running on.

There is **no roots check**: unlike `GET /api/fs` and `POST /api/fs/mkdir`, this route
is not bounded by `TGXCODE_ROOTS`. Opening `/tmp/…` and `/mnt/c/…` is the
common case, and a fence at `$HOME` would refuse those while buying little — anything
a caller could be induced to open, it could have written inside `$HOME` first. The
route being local-only, and the launchable list above, are what carry the weight.

**`winPath` is host-dependent, and its name is older than the second host.** It is
the path as handed to the file manager:

| Host | `winPath` |
|---|---|
| WSL | the `\\wsl.localhost\…` or `C:\…` form `wslpath -w` produced |
| Linux | the resolved Linux path — the same string as `path` |

Under WSL it is the authoritative translation, and the `tgx-host` meta tag exists only
so a client can *display* an approximation of it before asking. On a Linux host there
is no translation to be authoritative about, `tgx-host` is not served at all, and a
client should render the path as it stands. It is `null` only when the opener was
never reached.

`400` for a missing `path`. `404` when nothing is at that path. `502` when the opener
could not be run — under WSL `wslpath` or `explorer.exe`, and on Linux `xdg-open`,
which unlike Explorer also reports a file type nothing is registered for.

### `POST /api/sessions/:id/permission`

The one route that answers every kind of ask.

```
{ requestId, decision: "allow" | "allow-always" | "deny",
  choice?, updatedInput?, answers?, feedback?, mode?,
  content?, action? }
```

- **Tool** — `allow`, `deny`, or `allow-always` (this tool, this session only).
  **Or `choice`**, a string: the `id` of one of the ask's `decisions` (below), for
  an ask that carries them. A `choice` says the decision by itself, so `decision`
  may then be left out; when both are sent, `choice` wins. A `decision` without a
  `choice` still works on such an ask, and is mapped onto its list: `allow` is the
  entry with `behavior: "allow"` and `scope: "once"`, `allow-always` the one with
  `scope: "session"`, and `deny` the first `behavior: "deny"` entry that does not
  end the turn, else the one that does. When the list has no such entry the answer
  is refused **`400`**, rather than answered with something stronger or weaker
  than the button said — a list with no session-scoped allow refuses
  `allow-always`.
  **`feedback`** (string) on a tool `deny` — whether it came as `decision: "deny"`
  or as a `choice` whose entry has `behavior: "deny"` — is **"deny with a note"**:
  it is trimmed, cut to **2000 characters**, and sent to the model as the denial's
  message, `Denied from TGXCode. The user says: <feedback>`, so one call refuses the
  tool *and* says what to do instead. Blank or absent `feedback` sends the plain
  `Denied from TGXCode.`; `feedback` on an `allow` is ignored. **Claude** sessions
  carry the message to the model in every case, and a tool ask there has no
  `decisions` list, so nothing in it ends the turn. **Codex** answers a tool ask
  with a bare decision (`decline`, `cancel`, …) and its protocol has no field for a
  reason, so the note is **accepted and dropped**: the call still succeeds, and the
  model is not told. To get words to a Codex agent, send them as the next message.
  The phone sends `POST /api/sessions/:id/permission` with
  `{"requestId": "…", "decision": "deny", "feedback": "use Edit, not Write"}`
  (or `{"requestId": "…", "choice": "<decision id>", "feedback": "…"}`).
  `allow-always` is accepted from remote (paired-phone) callers like the other
  answers: the route has no clause in `remoteRefusal`, and docs/remote.md says a
  push opens the app, which answers through this route with the token it holds.
- **Plan** — `allow` **plus `mode`**. On an ask with `followUp: true` (below) this
  sends the next turn instead: `allow` switches the session to `mode` (or
  `acceptEdits` when none is given and it is in `plan`) and sends *Implement the
  plan.*, with `feedback` after it when there is any; `deny` stays in plan mode and
  sends `feedback` (or *Not yet — revise the plan.*) as the next turn. For every
  other plan ask: this is load-bearing: the session is *in* plan
  mode while the card is up, so approving without changing mode agrees to the work
  and then blocks every edit in it. `auto` is the normal choice, `acceptEdits` the
  deliberate second one. `feedback` on an allow is appended to the plan and echoed
  to the model as *Approved Plan (edited by user)*; on a `deny` it goes back as the
  tool's error, which is where the model reads a refusal — so "too broad, do the
  parser first" produces a different plan rather than the same one again.
- **Question** — `allow` with `answers`, an object keyed by the **exact question
  text** from `ask.input.questions[].question`, **or by the question's `id`** where
  it has one (`ask.input.questions[].id`, a string, present when the runtime
  answers by id). Each value is **a string, or an array of strings** for several
  choices; blank strings are dropped. A key that names no question is ignored, and
  an answer with nothing left in it is `409 {error: "no answers were given"}`.
  Several strings reach a Claude session joined with `", "`, as one string; a Codex
  blocking question gets them as a list, by id. On a `followUp` question, `allow`
  sends the answers as the next turn — each question's text and then its answer — and
  `deny` puts the card away and sends nothing.
- **Elicitation** (an MCP server asking for input; `kind: "elicitation"`, below) —
  `allow` **plus `content`**, an object of field values keyed by `input.fields[].name`,
  is MCP's `accept`. Values are typed as the field says: a string for `string` and
  `enum`, a number for `number` and `integer` (a numeric string is accepted and
  converted), a boolean for `boolean`, an array of option values for `multi`. The
  bridge checks it against the fields — required, type, `format`, bounds, enum
  membership — and an answer that fails is **`400 {ok: false, invalid: true, error}`**
  with nothing sent and the card still up; keys that name no field are dropped. A
  `url`-mode elicitation is accepted with no `content` (it means "I have opened it").
  `deny` is MCP's `decline` (the person said no); `deny` with **`action: "cancel"`** is
  `cancel` (put away without choosing — the server may ask again). An elicitation the
  bridge answers by itself — nobody attached and no hold, a stop, a superseding ask —
  goes back as `cancel`.

`404` means no live process. **`409` means it was already answered** — by another
window, or the desktop's notification buttons. That is an ordinary outcome, not an
error to shout about. **`400`** is an answer that could never be right: no valid
`decision` and no `choice`, a `choice` the ask did not offer (any `choice` on an ask
with no `decisions`), or an old-style `decision` the ask's list has no entry for.
The body is `{ok: false, invalid: true, error}` for the last two, and the card is
still up.

The ask shape (`permission-request`, and `runner.pendingPermission`):

```json
{ "requestId": "…", "kind": "tool" | "plan" | "question" | "elicitation",
  "tool": "Bash", "displayName": "Bash", "input": {…},
  "toolUseId": "…", "description": null, "reason": null,
  "blockedPath": null, "agentId": null,
  "askedAt": 1786722343125, "holdUntil": null,
  "followUp": true, "decisions": [{…}] }
```

**`holdUntil`** — **number (epoch ms) or null, always present.** Non-null only on an
ask raised with nobody attached while a push could bring somebody (§*Push to a
phone*): at that moment the bridge denies it, with the same message and the same
`permission_auto_denied` notice it would have used at once, unless it has been
answered. Draw it as "denied at 14:32 if nobody answers". It **goes back to null**
when a window or a polling client (`X-TGXCode-Viewer`) attaches before then — the card
is somebody's now and waits as long as they do — and a `runner-status` carries the
change. It survives a bridge restart unchanged: the next bridge keeps the deadline
it was given rather than starting a new one, and if it passed while no bridge was up
the ask is denied as soon as the next one is listening. Never set on a worker's ask
that its orchestrator answers.

`followUp` and `decisions` are both **absent unless true / non-empty**; each is
below.

`tool` is the raw name — match on it, and send it back in an allow rule.
`displayName` is the label to draw: for an MCP tool it is always the friendly
form (`mcp__tgxcode__set_summary` → `TGXCode: Set Summary`), whatever the CLI
sent; for anything else it is the CLI's own label, usually the same as `tool`.

**`decisions`** — **array of objects, present only on a tool ask whose runtime
offers its own list of answers** instead of allow and deny (a Codex command
approval's `availableDecisions`; see §*`runtime` and `capabilities`*). **Absent on
every Claude ask**, so a client that ignores it keeps working there. Each entry:

| Field | Type |
|---|---|
| `id` | string — what to send back as `choice` |
| `label` | string — the button's text, the runtime's meaning in words |
| `behavior` | `"allow"` or `"deny"` |
| `scope` | `"once"`, `"session"` (for the rest of this session) or `"always"` — **a rule the runtime keeps beyond this session**, stronger than `allow-always`; the label says so, and a card should not make it look like the everyday allow |
| `endsTurn` | bool — a refusal that also stops the turn (Codex's `cancel`) |

When the list is there, draw one button per entry, in order, and answer with
`choice`.

What a Codex session's tool asks look like:

| `tool` | `input` | `decisions` |
|---|---|---|
| `"exec_command"` (`displayName: "Run a command"`) | `{command: string, cwd: string \| null, network?: object}` — `command` as typed, without Codex's `/bin/bash -lc '…'` wrapper | Codex's `availableDecisions`, in its order. Measured under `manual`: `accept` (Allow, once), `acceptWithExecpolicyAmendment` (scope `always`: *Always allow \`<prefix>\` — saved to Codex's rules, in every session*), `cancel` (deny, `endsTurn`). Others it can send: `acceptForSession` (`session`), `decline` (deny, the turn goes on), `applyNetworkPolicyAmendment` (`always`, allow or deny by its action) |
| `"apply_patch"` (`displayName: "Edit files"`) | `{changes: [{path: string, kind: "add" \| "delete" \| "update", movePath: string \| null, diff: string}], grantRoot?: string}` — `diff` a unified diff, from the item that started the change | always `accept`, `acceptForSession`, `decline`, `cancel` |
| `"permissions"` (`displayName: "More permissions"`) | `{permissions: {fileSystem?: object, network?: object}, cwd: string \| null}` — what Codex is asking to be granted, in Codex's shape | `turn` (allow for this turn, scope `once`), `session`, `decline` |

A `scope: "always"` entry is the one whose effect outlives the card — Codex keeps
it in its own rules until somebody removes it there — so the desktop draws it
outlined with a *persistent* mark and gives it no keyboard shortcut.

**`followUp`** — **bool, present (as `true`) only on an ask nothing is blocked on.**
A Codex plan turn ends in a plan and asks nothing; Codex's async question tool asks
inside a message and the turn goes on. Both are drawn as the ordinary plan or
question card, and **answering one sends the next turn** (see the plan and question
rules above) rather than unblocking this one. So: the session can be `idle` with
this card up; it is never auto-denied for want of a window; a message sent from the
composer while it is up answers it (`outcome: "superseded"`); and nothing is
written to the agent until you answer. A Codex blocking question
(`item/tool/requestUserInput`, `tool: "request_user_input"`) is an ordinary
question ask without `followUp`, with an `id` on each question; an async one has
`tool: "request_user_input_async"`. A card that only knows allow, allow-always and deny still works through
the mapping above, but can be refused `400` where the list has no equivalent.

**`secretNames`** — **array of strings, present only on a Bash ask the secrets hook
wrapped** (§*Secrets*). `input.command` is then the command that runs, unwrapped, and
these are the secrets it runs with in its environment. Say so on the card. An
`updatedInput.command` sent with an `allow` is wrapped again by the bridge.

**An ask that somebody can see does not expire.** A card raised while a client is
attached has `holdUntil: null` and waits as long as you do, and a client that
attaches later finds it on `runner.pendingPermission`. `askedAt` is there so a
client can say how long something has been blocked, which is the number that
matters when the person who should answer is not at the desk.

The case that made expiry seem necessary is handled earlier: an ask arriving with
no client connected is denied immediately, because there is nobody to ask — or,
with a push endpoint registered, held until `holdUntil` for the push to bring
somebody, and denied then.

**Elicitation asks** (`kind: "elicitation"`) are an MCP server asking the person for
input mid-call: Claude Code's `control_request {subtype: "elicitation"}` and Codex's
`mcpServer/elicitation/request`, both of which the bridge used to refuse unseen (Claude
then told the server `cancel`; Codex got `-32601`). `tool` is `"elicitation"`,
`displayName` is `"<server>: input requested"` (or `…: open a link`), `toolUseId` is
null, and `input` is `bridge/elicitation.js`'s:

```
input: { server: string, displayName: string|null, title: string|null,
         message: string,                         // ≤ 4000 characters
         mode: "form" | "url",
         // form:
         fields?: [{ name: string, required: boolean,
                     type: "string"|"number"|"integer"|"boolean"|"enum"|"multi",
                     title: string|null, description: string|null,
                     default?: string|number|boolean|string[],
                     options?: [{value: string, label: string}],   // enum, multi
                     format?: "email"|"uri"|"date"|"date-time",    // string
                     minLength?, maxLength?: number,               // string
                     min?, max?: number }],    // number, integer; item counts for multi
         // url:
         url?: string, host?: string, elicitationId?: string,
         unsupported?: string }
```

- **Everything in `input` came from an MCP server: draw it as text.** Titles are capped
  at 200 characters, descriptions at 1000. A `url` is `http(s)` only; **never open it
  on arrival** — show it with its `host` and open it when the person asks.
- `fields` keep the server's order (Claude's `property_order` where it sends one).
- `unsupported` is set, with the reason, on one no card can draw (a nested schema,
  Codex's `openai/userVerification`). Such an ask is **declined at once and never
  emitted**; the session gets an `elicitation_unsupported` notice instead, so a client
  only meets `unsupported` if it reads a persisted note directly.
- **Never delegated.** A worker's elicitation is not filed for its orchestrator to
  answer (the orchestrator's inbox gets an `update` saying the worker waits on the
  person), is held or cancelled by the same no-viewer rules as any ask, and is pushed
  even though an orchestrator takes that worker's other asks.
- Notification rows file it as type `question`, and the notification-rules category is
  `questions`. A desktop notification offers no buttons: a form does not fit on a toast.
- Codex may decline an elicitation itself before it reaches the bridge under
  `approvalPolicy: "never"` (the `dontAsk` and `bypassPermissions` modes); that path
  was checked against the 0.172.0 schema and the adapter's tests, not a live turn.

**An ask survives a bridge restart**, Claude's and Codex's alike: the process lives
in the session host, and the next bridge redraws the card — same `requestId`, same
`decisions` — and answers the request the agent is still waiting on. A client that
reconnects after a restart finds it on `runner.pendingPermission` as before.

`outcome` values on `permission-resolved`: `allow`, `allow-always`, `deny`,
`answered`, `dismissed`, `declined`, `plan-approved`, `plan-approved-note`, `plan-rejected`,
`auto-denied`, `superseded`, `stopped`, `steered`, `cancelled`, `abandoned`. `steered` is a
card answered by Steer now: for Claude, turned down with the user's message as the reason
(the model reads it at once); otherwise declined before the turn was interrupted. `declined` is an
elicitation the person said no to; an elicitation put away with `action: "cancel"` is
`dismissed`, and one accepted is `answered`.

### Orchestrators

A session marked as an orchestrator starts **worker** sessions and reads what they
produce from an **inbox** the bridge keeps, instead of having it arrive in its
conversation. Workers are ordinary sessions — each in a worktree of its own by
default — whose summary carries `worker`. Only one level: a worker cannot be marked
an orchestrator (`409`), and an orchestrator cannot be a worker.

The orchestrator and its workers drive this through MCP tools the bridge gives them
(`bridge/mcp.js`); the routes below that a client needs are the read side and the
controls. The tool routes are listed at the end for completeness — a client never
needs them, and a remote caller is refused all of them.

**The payload**, from `GET /api/sessions/:id/orchestrator` and the `orchestrator`
event:

```
{ orchestratorId: string, enabled: true,
  runtime: "claude" | "codex",       // what the orchestrator itself runs on
  runtimes: ["claude" | "codex"],   // it and its open workers, deduplicated
  settings: { maxRunning: number (1–10), worktree: boolean,
              orchestratorModel: string|null, orchestratorEffort: string|null,
              workerModel: "choose" | string, workerEffort: "choose" | string,
              workerDefaultModel: string|null, workerDefaultEffort: string|null,
              workerBudget: { usd?: number, tokens?: integer } | null,   // §Budgets
              usageStop: { enabled: boolean, percent: number (1–100),
                           window: "five_hour"|"seven_day"|"seven_day_opus"|"seven_day_sonnet"|"all",
                           limits: { five_hour, seven_day, seven_day_opus, seven_day_sonnet:
                                     number (1–100) | null },
                           codexPercent: number (1–100) | null,
                           autoResume: boolean,
                           autoResumeBy: null | { by: "user"|"agent", at: number,
                                                  reason: string|null } } },
  paused: null | { reason: string, at: number, resumeAt: number|null, by: number|null,
                   interrupted: [string] },
  summary: null | { text: string (markdown, ≤1500 chars), at: number,
                    goal: string|null,
                    decisions: [{ id: string, text: string, options: [string],
                                  workerId: string|null, at: number,
                                  answer: string|null, answeredAt: number|null }],
                    mergeOrder: [number] },
  workers: [{ id, title: string|null, cwd, worktree: null | {path, branch},
              spawnedAt: number, closedAt: number|null,
              state: "idle"|"busy"|"starting"|"stopped"|"error",
              pending: null | "tool"|"plan"|"question"|"elicitation",
              model: string|null, effort: string|null,
              modelSource: null | { model: source, effort: source },
              pr: null | { number: number, url: string|null, repo: string|null,
                           title: string|null, status: string, label: string|null },
              origin: null | origin,
              runtime: "claude" | "codex",
              account: string|null, accountSource: string|null }],
  pendingSpawns: [{ id, title: string|null, at: number, origin: null | origin,
                   starting?: true }],
  openTasks: [{ id, at: number, status: "new"|"read", text: string,
                cwd: string, title: string|null, model: string|null, effort: string|null,
                permissionMode: string, runtime: "claude"|"codex", account: string|null, test: boolean,
                worktree: null | {name: string, base: string|null}, origin: null | origin }],
  unread: number,
  inbox: [item, …],  // newest first, at most 100
  location: null | { cwd: string, projectCwd: string|null, inWorktree: boolean,
                     override: null | { cwd: string, from: string|null, at: number } } }
```

or `{orchestratorId, enabled: false}` for a session that is not one. Times are epoch
ms. **`origin`** is `{from: "draft"|"dialog", draftId: string|null, draftCreatedAt:
number|null, title: string|null}`: where a worker or queued spawn began, when it was a
task the user handed over rather than the orchestrator's own idea (`null` otherwise).
`draftId` and `draftCreatedAt` are the draft's id and `createdAt` as it was handed over,
both `null` for a task from the dialog; they are what Take back restores (below).
`draftCreatedAt` is `null` too on a task filed before it existed. **`openTasks`** is every task not yet
started, taken back or gone, oldest first — kept apart from `inbox` because that is only
the newest 100, and a task left alone for a day must not fall off a client's page. Its
rows are the task's settings without the full prompt; `text` is the first 8000
characters of it. See *Tasks from the user* below.
**`pendingSpawns`** is the queue, oldest first, and then any spawn being started right
now, marked **`starting: true`**: one taken off the queue (or started directly) whose
worktree is still being made. It is not a worker yet — no `workers` row, no runner —
for as long as `git worktree add` takes, and before `starting` existed it was on
neither list for that time, so a client looking then lost it. Its `id` is the session id
the worker will have. It goes away when the worker row appears, or when the start fails
(then a `note` in the inbox says why).
**`settings.usageStop.autoResumeBy`** is who last set `autoResume`, stamped by the
bridge on every `PUT` that sets it (never taken from the client): `by: "agent"` when
the orchestrator did it for itself with its `set_auto_resume` tool, `"user"` for
any other caller — so the page's own toggle always replaces the agent's — with `at`
(epoch ms) and the agent's `reason` (≤200 chars, `null` if none). `null` means it is
still the value the orchestrator started with. A client should say so when `by` is
`"agent"`; the orchestrator's change is also filed as a `note` inbox item (already
`read`, so it does not wake the orchestrator).
**`location`** `{cwd, projectCwd, inWorktree, override, pending}` is where the
orchestrator runs: `cwd` is the live process's directory when
it has one, and otherwise where its next message would start it. `inWorktree` is true
when `cwd` is under `<projectCwd>/.claude/worktrees/` — the condition for offering
*Move to main checkout* (`POST …/orchestrator/move-to-checkout`, below). `override`
`{cwd, from, at}` is the last move while it is still in force — `from` is where it was
moved from, `at` epoch ms — and `null` otherwise. `pending` `{cwd, from, force, at}` is a
move waiting for the current turn to end, `null` when none is (`DELETE
…/orchestrator/move` cancels it). `location` is `null` only for a session the index has not seen
yet. It is computed whenever the payload is, but nothing *fires* the `orchestrator`
event because the session's directory changed, so a client that has had the page open
a while should refetch before acting on it.
**Settings are per orchestrator.** `orchestrator.usageStopAutoResume` and the other
`usageStop*` prefs in `settings.json` are only the defaults a **new** orchestrator
starts with; changing them does nothing to one that already exists. Change an
existing one with `PUT /api/sessions/:id/orchestrator`. The same goes for the six
model prefs below (`orchestrator.orchestratorModel` and so on), where `""` in prefs
is `null` here.

**Models.** Every model and effort value in these settings is one from
`GET /api/models` (below): a model alias (`"opus"`, `"sonnet"`, `"haiku"`, `"fable"`)
or an effort level (`"low"` … `"max"`). A value not on that list is ignored by a `PUT`
— the field keeps what it had — and `null` clears a field that allows it.

- **`orchestratorModel`** / **`orchestratorEffort`** — the orchestrator's **own**
  process. `null` (the default) leaves it to whatever the send asks for, as for any
  session: the composer's picker. Set, **it wins over the `model`/`effort` of every
  `/send`** to this session — the bridge starts the process with it whatever the body
  says — so a client should show it in its model picker for that session, and the
  desktop writes a picker change on such a session back to this setting (a pick of
  `inherit` there clears it). The two are independent: only `orchestratorEffort` set
  leaves the model to the send. A change takes effect on the existing process the way
  a picker change does: replaced at once when it is idle, when its turn ends when it
  is busy, after its background work when it has some. The `PUT` reply says which as
  **`ownModelApplied: "now"|"after-turn"|null`** — `null` when nothing had to change
  (no process yet, or it already runs with it; the next start reads the setting).
- **`workerModel`** / **`workerEffort`** — the policy for its workers. **`"choose"`**
  (the default) lets the orchestrator pick per worker: `spawn_worker`'s `model`/`effort`
  are used when given, else **`workerDefaultModel`** / **`workerDefaultEffort`**, else
  nothing (`null`: the CLI's own default). **A model id or effort level** fixes it:
  every spawn uses it, overriding what the orchestrator asked for, and the spawn reply
  says it was overridden. **A task the user handed over keeps the user's own model and
  effort under either policy**, where they picked one; a field left on `inherit` in the
  task falls to the policy.
- A worker row's **`model`** / **`effort`** is what its live process runs with when it
  has one (the user may have changed it from that session's composer since), else
  what it was started with; `null` is inherit. **`modelSource`** says where each came
  from at spawn: `source` is `"user"` (the task's), `"fixed"` (the setting),
  `"orchestrator"` (its `spawn_worker` argument), `"default"` (the `workerDefault*`
  setting) or `"inherit"`. `null` on a worker started before this existed.
- The orchestrator's brief and its `spawn_worker` tool description list the models
  with a line on when each fits, and say whether the policy is fixed. Both are read
  when its process starts, so a policy changed later is reflected there only after a
  restart — the spawn reply's override note is what keeps the orchestrator honest
  meanwhile.

**A worker of a `test` orchestrator is a `test` session**, and so is a worker started from
a task whose `test` is true — the flag is set at spawn, not asked for, so a client need not
pass it. A worker of an ordinary orchestrator from an ordinary task is not.

A worker's **`pr`** is the newest pull request its transcript links (the last of
the session summary's `prs`), or null. `status` and `label` are what the bridge's
PR cache already holds — the same words as the rail's PR badge (`open`, `approved`,
`changes`, `checks-failed`, `checks-pending`, `conflicting`, `draft`, `merged`,
`closed`) — and `"unknown"` with `title: null` until the cache has seen it. Building
the payload never asks GitHub, so a status can trail the PR by one refresh. When a
refresh moves the status of any worker's PR, the `orchestrator` event fires again
for that orchestrator, so a client drawing `pr.status` from the event alone stays
current; nothing else about the worker has to change.

**The summary is the orchestrator's brief for the user**, written with its
`set_summary` tool. `text` is the prose. The rest is structure a client draws
rather than parses out of the prose, and any of it may be empty — an orchestrator
that has not filled a field leaves it `null` or `[]`:

- **`goal`** — the overall task in one line (≤200 chars).
- **`decisions`** — the questions it needs the *user* to answer (at most 6).
  `options` are short answers it offered (at most 4, may be empty); `workerId` the
  worker a question is about, or null. **`id` is a hash of the question's text**,
  so it stays the same across rewrites of the brief as long as the question does —
  and with it `at` (when it was first asked) and any recorded answer. A question the
  orchestrator leaves out of its next brief is gone: answered, or no longer worth
  asking. `answer`/`answeredAt` are set by the route below and are the only part a
  client writes.
- **`mergeOrder`** — PR numbers in the order the orchestrator wants them landed. A
  number may belong to no worker in the payload (it was opened elsewhere); draw it by
  number.

The orchestrator is told to put its questions here rather than ask them in prose,
and that an answer reaches it as an ordinary message starting `Re: <question>`.

The **inbox** in the payload is the newest 100 items, and the store drops settled
items first once it is full. A client reconstructing a worker's history from it —
when its plan was filed, whether that was approved — must treat a missing item as
unknown, not as never having happened. An **inbox item** is:

```
{ id, workerId: string|null, kind, text: string, at: number, seq: number,
  status: "new"|"read"|"resolved"|"stale",
  requestId: string|null, ask: null | {kind, tool, displayName, input},
  outcome: string|null, by: null | "orchestrator"|"user",
  settledAt: number|null,
  task: null | { prompt: string, cwd: string, title: string|null, model: string|null,
                 effort: string|null, permissionMode: string, test: boolean,
                 worktree: null | {name: string, base: string|null},
                 origin: null | origin } }
```

`settledAt` is when it became `resolved` or `stale` — answered, dismissed or gone —
and null while it is open. Items settled before the field existed have it null too,
so a client cannot treat null as "still open"; `status` says that.

`kind` is `question`, `update` or `done` (a worker's own report), `turn` (the final
message of a turn a worker finished — filed automatically, unless the worker said
`done` in that turn), `plan`, `permission` or `ask` (a worker's ExitPlanMode, tool
permission prompt or AskUserQuestion), `note` (the bridge telling the
orchestrator something, such as that the user answered an ask first), or `task` (work
the user handed over — the only kind with a non-null `task`; see below). `new` is
unread; `read` means the orchestrator pulled it. The three ask kinds carry
`requestId`, and **are still pending on the worker exactly as any ask is**: a window
answers one through `POST /api/sessions/:workerId/permission` as usual, and the item
moves to `resolved` with `by: "user"`. `stale` means the ask went away unanswered —
superseded, stopped, or the worker restarted.

**A worker's asks are not auto-denied with no window open**, unlike every other
session's: its orchestrator is the one expected to answer. And the orchestrator is
never sent a worker's message mid-turn — only a one-line `<orchestrator-inbox
count="N" kinds="plan:1,turn:2">` message, while it is idle, once per new arrival.
An orchestrator's message to a worker reaches the worker wrapped in
`<orchestrator-message from="<orchestratorId>" from-title="…">`. In a transcript
both come back as their own event kinds, `orchestrator-inbox` and
`orchestrator-message` (see the event table), never as `user`.

**Whose usage counts.** Each account has windows of its own, so the cutoff watches one
only while it is being spent: **the accounts the orchestrator and its open workers run on**
(`accounts: string[]` in the payload, account ids; `runtimes` is their runtimes). With more
than one account of a runtime about, the reason names it: `five-hour usage on Work at 93%,
past the 90% cutoff`. Whichever account trips, the whole orchestration pauses. A Codex window past its line never pauses an
all-Claude orchestration, and a Claude window never pauses an all-Codex one. Codex's
windows are `runtimes.codex.windows` on `GET /api/quota`; here they are typed
**`codex:primary`** and **`codex:secondary`**, and since their lengths are the plan's
(one 30-day window on a Free account), every one is held to the single threshold
**`usageStop.codexPercent`** (default `90`; `null` leaves Codex out), whatever `window`
says. A Codex trip's reason reads `Codex 30-day usage at 95%, past the 90% cutoff`, and
auto-resume waits for that window's `resetsAt` the same way.

**The usage cutoff.** When `settings.usageStop.enabled` and the window's
`usedPercent` (from `GET /api/quota`) reaches `percent` — or, with `window: "all"`,
when *any* window reaches its own threshold in `limits` (a `null` threshold leaves
that window out) — the bridge soft-stops the orchestrator and every busy worker,
sets `paused`, refuses new spawns and holds nudges, and sends a `notice` with
`kind: "orchestrator_paused"`. `paused.reason` names every window that was over,
`;`-separated, and `paused.interrupted` lists the session ids (the orchestrator's
own included) that were stopped mid-turn. Messages queued on
any of those sessions are given back rather than dropped: an instruction the
orchestrator queued on a worker returns to the orchestrator's inbox as a `note` item
saying it was not delivered, and anything else comes back as `send-failed`
(`kind: "retired"`) with its text, exactly as a Stop hands it back. `stop` and
`close` from the orchestrator do the same for the worker they stop. The reading is
only as fresh as the quota beacon; see `GET /api/quota`. A reading whose window's
`resetsAt` has passed does not count — it describes a period that is over.

**Lifting it.** Resume always does. With `usageStop.autoResume`, the pause also lifts
by itself: `paused.resumeAt` (epoch ms) is a minute after the *latest* `resetsAt`
among the windows that tripped it, and only the bridge on port `paused.by` acts on it
(every bridge shares the store). It is checked again when it comes due — another
window still over pauses it again, with a new `resumeAt`, and a new `notice`.
`resumeAt` is `null` when auto-resume is off or a tripped window had no reset time;
turning auto-resume on or off while paused starts or stops the clock. Either way of
lifting starts queued spawns and files a `note` in the orchestrator's inbox saying it
was resumed and listing the workers in `interrupted`, so it can tell them to carry
on.

**Tasks from the user.** A draft — or the Start-a-session dialog as it stands — can be
handed to an orchestrator instead of being started. It arrives as a `task` inbox item
and wakes the orchestrator the way any item does (once idle, never mid-turn); **nothing
is started by handing it over.** The orchestrator decides how it fits its plan and
starts it with the `spawn` tool route's `task`, at which point the bridge fills in the
task's `cwd`, `model`, `effort`, `permissionMode` and `test` itself — **the user's
choices win where they made one**; the orchestrator may only fill a gap (a model left
on inherit) and choose the prompt (to add context), the title and the worktree. The
worker's `origin` then says where it came from, and so does its brief. A test task
makes a test worker, as a test orchestrator does.

**A task's `runtime` is the user's too.** A Codex draft (or the dialog with Codex picked)
becomes a task with `runtime: "codex"` and starts a **Codex worker**; its model and effort
are the task's or Codex's default, never a Claude model the orchestrator named or
Settings fixes for workers. Its worker id — in `spawn`'s reply, `list_workers` and the
inbox — is the one Codex minted.

**On Codex.** An orchestrator can run on Codex: `POST /api/sessions` with
`runtime: "codex", orchestrator: true`, or `PUT …/orchestrator {enabled: true}` on an
existing Codex session. What differs:

- **Its id.** A new one is marked under a placeholder and re-keyed to Codex's thread id
  before the create answers. For a few minutes `GET …/orchestrator` still answers for the
  placeholder with the re-keyed payload (its `orchestratorId` is the real id). That is
  for its own MCP server's tool listing, which Codex sends with no thread id. Nothing else
  takes it.
- **Its own model** is the composer's, from Codex's list. `orchestratorModel` and
  `orchestratorEffort` name Claude's models and are not applied to it.
- **Its workers run on Codex** unless `spawn` says `runtime: "claude"`. A Codex worker's
  `model` and `effort` are checked against `GET /api/models?runtime=codex` (an unknown
  one is `400` listing Codex's ids), and `workerModel`/`workerEffort` do not apply to it.
- **Its cutoff** watches Codex's windows, as *Whose usage counts* says.
- **A move** resumes the thread in the new directory: `thread/resume {threadId, cwd}`
  moved it (measured on 0.172.0: commands ran there, files were written there, and the
  rollout's next `turn_context` names it). It needs the thread's rollout instead of a
  Claude transcript; see the move route.

A task is never silently lost. An open one — `new`, or `read` but not started — is never
trimmed from the inbox. Taking it back (below) makes it a draft again, and so does
the orchestrator going away: `PUT …/orchestrator {enabled: false}` and deleting the
session both put every open task back in Drafts (with a `notice` of `kind:
"tasks_lost"` naming any the full drafts store could not take). At most **20** open
tasks per orchestrator; past that, filing is a `409`. A paused orchestrator still takes
one; it is held, like every other item, until the pause lifts.

A task that has been started is `resolved` with `outcome` `"spawned"` (or
`"sent-to-worker"` when the orchestrator folded it into a running worker), `by:
"orchestrator"`; one taken back is `stale`, `outcome: "withdrawn"`, `by: "user"`. A spawn
that fails after claiming it gives it back as `read`.

#### `POST /api/sessions/:id/orchestrator/tasks`

`{draftId?: string, fields?: {cwd, prompt, title?, model?, effort?, permissionMode?,
runtime?, account?, test?, worktree?: {name: string, base?: string}}}` → `{ok: true, item, paused: boolean,
draftRemoved: boolean}`.

- **`draftId` alone** uses the stored draft. **`fields` alone** is a create call from a
  client's own form (the desktop's Start dialog). **Both**: `fields` is what is filed and
  the draft is consumed — a draft opened for editing and sent without saving. With both
  and no `test` in `fields`, the draft's flag is kept.
- Validated as saving a draft is (`POST /api/drafts`): the directory must exist and be
  inside the roots, a prompt is required, and a remote caller is refused
  `bypassPermissions` and `dontAsk` (`403 {error, remote: true}`). A stored draft is
  re-checked the same way.
- **`account`** (an account id) is the user's pick and holds whatever the orchestrator
  asks for or the *Worker accounts* setting says. Left out or null, there is no pick, and
  it is decided as for any worker. One that does not exist or is not the `runtime`'s is `400`.
- **`worktree`** is a hint the eventual spawn honours, name and base both; without it
  the orchestrator's own `worktree` setting decides. Refused to a remote caller (`403`),
  as `POST /api/sessions` refuses it. `orchestrator: true` is a `400` — a worker cannot be
  an orchestrator. A draft's fields and a worktree are all a task carries: there is no
  attachment field.
- The draft is removed **after** the task is filed, so a refusal keeps it. `paused` is
  true when the orchestrator is paused — including when this call paused it, since the
  usage cutoff is checked before filing so that the nudge cannot start a turn past it.
- `404` when the session is not an orchestrator or the draft does not exist; `409` at
  the 20-task cap. Fires `orchestrator`, and `drafts-changed` when a draft went.
- The body is checked before the orchestrator is looked up, so a refused mode is a `403`
  whatever the id.

#### `POST /api/sessions/:id/orchestrator/tasks/:itemId/withdraw`

`{}` → `{ok: true, draft}` — the draft it became, in `GET /api/drafts`'s shape. Its
title is the task's, or failing that the draft's it came from; a worktree hint is not
kept, having no field in a draft.

**The id after Take back.** A task handed over from a draft comes back **as that draft**:
`draft.id` is the id it had before it was sent (the task's `origin.draftId`), and
`createdAt` is when it was first written, so a client that remembered the id —
to `PATCH`, `DELETE` or `…/start` it, or to find it in `GET /api/drafts` — finds it
again rather than a `404`. `updatedAt` is now, so it sorts to the top. Two cases
get a **new** id instead: a task from the Start dialog (`origin.from: "dialog"`), which
was never a draft, and a draft whose old id is somehow held by another draft in the
store by then — the bridge never overwrites one. So treat the returned `draft.id` as
the answer rather than assuming it; it equals `origin.draftId` whenever that was
possible. The same holds for tasks an orchestrator going away puts back in Drafts.
Before October 2026 every Take back made a new id. An orchestrator that had already read the task gets a
`note` saying it was taken back; one that had not is told nothing. `404` for no such
task; `409` once it has been started or is otherwise settled, or when the drafts store
is full; `403` to a remote caller for a mode it could not save as a draft. Fires
`orchestrator` and `drafts-changed`.

#### `GET /api/orchestrators`

`{orchestrators: [{orchestratorId, title: string|null, cwd: string|null,
projectName: string|null, live: boolean, state: string, paused: null | {reason,
resumeAt: number|null}, running: number, maxRunning: number, queued: number,
openTasks: number, workers: number, unread: number, lastActivity: number, test:
boolean}]}` — every orchestrator a task can be sent to, for a picker. **Live ones
first** — `live` means this bridge has a process for it that is not stopped or in error;
`state` is that process's state, or `"stopped"` — then newest `lastActivity` (epoch ms)
first. `running` counts workers mid-turn and starts in progress, against `maxRunning`;
`queued` is pending spawns; `openTasks` tasks not yet started.

**Left out:** archived orchestrators; test ones on any bridge but a development one; and
ones whose `cwd` or `projectCwd` is `/tmp` or under it. The last two are exactly
`GET /api/sessions`'s rules, so an orchestrator listed here is one the session list shows
(archived ones aside, which a task should not go to). `/tmp` is left out because an
orchestrator there is an agent's probe rather than somebody's plan — it cannot make a
worktree, and it is not in the session list, so a task handed to it would go somewhere
the user cannot follow. Until October 2026 `/tmp` ones were listed here though the
session list hid them.

**This route is the answer to "is there an orchestrator to send to".** The desktop asks
it both for the picker and to decide whether Ctrl+K offers "Send draft … to
orchestrator…", rather than looking for `orchestrator` on `GET /api/sessions` rows; a
client offering the action should do the same, so it never offers a picker that opens
onto nothing.

#### `GET /api/sessions/:id/orchestrator`

The payload above. Never 404s: a session that is not one answers `enabled: false`.

#### `PUT /api/sessions/:id/orchestrator`

`{enabled?: boolean, settings?: {…partial settings…}, by?: "agent", reason?: string}`
→ the payload, plus `restarted: "now"|"after-turn"` when it turned the role on.

- `enabled: true` on a session that is not one marks it, starting from the user's
  defaults in `orchestrator` prefs (or `settings`, if sent). Its process is replaced
  when it is next free, because the CLI reads its tool list once at start —
  `restarted` says whether that was now or waits for the turn in flight. `409` for a
  worker; `404` for an unknown session.
- `enabled: false` turns it off. The workers carry on as ordinary sessions and the
  inbox is discarded. **A worker blocked on a plan, question or permission prompt
  has it denied**, whether or not a window is open — a window open on some other
  session is not somebody answering this one, and with the inbox gone nothing would
  point anybody at it. Deleting the orchestrator session does the same.
- `settings` that lower the cutoff below the current reading pause it at once, even
  with nothing of that orchestrator running yet (just after a bridge restart).
- **Every settings save drains the queue** as far as the new settings allow: a
  raised `maxRunning` starts queued spawns now, not when a worker next ends a turn.
  Nothing starts while paused — including a pause the same save just caused.
- `settings` alone merges into the current settings field by field; a bad value
  leaves that field as it was.
- `settings.orchestratorModel` / `orchestratorEffort` are put into effect on the
  orchestrator's process as described under **Models** above; the reply carries
  `ownModelApplied` (`"now"`, `"after-turn"` or `null`) on every settings save.
- `settings.usageStop.autoResume` takes effect now: while paused it starts or stops
  the wake clock (`paused.resumeAt`), no restart. It also stamps
  `settings.usageStop.autoResumeBy` — `by: "agent"` only when the body says
  `by: "agent"` (the orchestrator's `set_auto_resume` tool, which also files a `note`),
  `"user"` otherwise; `reason` is the body's `reason`. An `autoResumeBy` sent inside
  `settings` is ignored. A save that does not set `autoResume` leaves the stamp alone.
  `by`/`reason` are not a permission: this route is open to the user's clients
  anyway, and the label only says whose idea the change was.

#### `GET /api/sessions/:id/orchestrator/inbox`

`{items: [item], unread: number}` — the whole inbox, newest first. About 300 are
kept: only settled items are dropped — never an ask a worker is still blocked on,
even once read. A worker that is closed or deleted has its unanswered asks marked
`stale` (`outcome: "worker-closed"`).

#### `POST /api/sessions/:id/orchestrator/inbox/:itemId/dismiss`

`{}` → `{ok, item}`. Marks it `resolved`, `outcome: "dismissed"`, `by: "user"`. It
does not answer a worker's ask; that is the permission route on the worker.

#### `POST /api/sessions/:id/orchestrator/decisions/:decisionId/answered`

`{text: string}` → `{decision}` (the decision as it now stands, `answer` and
`answeredAt` set). Records that the user answered one of the brief's `decisions`,
so every window can draw it as answered until the orchestrator rewrites its brief
without it. Fires the `orchestrator` event.

**It does not deliver the answer.** The orchestrator only learns it from a message:
send `Re: <the question's text>` followed by the answer with
`POST /api/sessions/:orchestratorId/send` — the desktop sends first and records
second, so nothing is drawn as answered unless it is on its way. A client that calls
only this route has told every window it answered and told the orchestrator nothing.

`400` with no `text`; `404` when the session is not an orchestrator, or when there is
no decision with that id — usually because the orchestrator has already dropped it,
which a client should treat as done. **Open to a paired remote device**, as `/send`
is.

#### `POST /api/sessions/:id/orchestrator/resume`

`{}` → the payload. Clears `paused`, starts queued spawns up to `maxRunning`, and
nudges the orchestrator if anything is waiting. **`409 {error}` while usage is still
over the cutoff** — the error names the window and the reading. Raise or turn off
the cutoff with `PUT …/orchestrator` first, or wait for the window to reset.

#### `POST /api/sessions/:id/orchestrator/move` · `DELETE …/orchestrator/move` · `POST …/orchestrator/move-to-checkout`

`POST …/move {cwd?: string, force?: boolean}` → the payload plus **exactly one of**:

- `moved: {from: string, to: string, restarted: boolean}` — it was idle and has moved;
- `queued: {cwd: string, from: string|null, force: boolean, at: number}` — a turn is
  running, and the move is made when it ends (the same object is `location.pending`);
- `cancelled: {cwd, from, force, at}` — `cwd` is where it already runs and a move was
  queued, so the queued move was dropped instead.

`POST …/move-to-checkout {force?}` is the same with no `cwd`: the target is the project's
main checkout (`projectCwd`). `DELETE …/move` drops a queued move → the payload plus
`cancelled` (the dropped move, or `null` when none was queued); it is never refused for
an orchestrator.

Moves an orchestrator to another working directory. It began as the way out of a worktree
for one that cannot get out by itself: one that got there **without** EnterWorktree — a
`cd` in Bash that the transcript then recorded as where it works (§*Sessions*,
`worktree`). After that every line it writes is recorded in the worktree, so the
transcript always says the worktree. ExitWorktree refuses because there is no
EnterWorktree to undo, and a `cd` does not outlast the tool call. The orchestrator itself
asks for it with its `move_session` MCP tool, which posts here with its own id.

- **The target.** No `cwd` (or `null`, or `""`) is `projectCwd`. Otherwise an absolute
  path (`~` expanded) that exists, is a directory, and is inside the allowed roots — the
  test any session's directory passes. A trailing slash is dropped. `400 {error}`
  otherwise, with the reason (`give the directory as an absolute path…`,
  `Working directory does not exist…`, `Not a directory…`, `…outside the allowed roots…`).
- **Resumability.** `claude --resume <id>` (measured on Claude Code 2.1.304) looks for
  `<id>.jsonl` in **every** directory under `~/.claude/projects/`, not only the one named
  after the cwd it starts in: from the same directory, a subdirectory, a git worktree of
  the same repository, the parent, a sibling and an unrelated repository it resumed the
  conversation with its history, and appended every later turn to the original file.
  So the target does not decide whether it can resume; where the transcript is does. The
  bridge makes the same search, one directory deep under its projects directory, and
  refuses with `409 {error}` naming that directory when the transcript is not there.
  Nothing is copied or edited. **A Codex orchestrator** is resumed by thread id with
  the new `cwd`, which Codex honours; it needs its rollout on disk instead, and is
  `409 {error: "its Codex rollout is not on disk…"}` without one.
- **It is bridge state, not a transcript edit.** The orchestrator record keeps
  `location.override` `{cwd, from, at}`, and from then on the session summary's `cwd` is
  the target, and so is every route that resumes the session: send, handoff, a nudge,
  later-delivery, Restart process.
- **Idle: moved now.** If the session has a live process it is ended, and the next
  message starts a fresh one in the target (`restarted: true`). Messages still waiting in
  its queue move to the new runner and start it there, so nothing is dropped. With no
  process, nothing starts (`restarted: false`).
- **Mid-turn (`busy`, `starting`, or a permission card waiting): queued.** The record
  keeps `pendingMove`, shown as `location.pending`, and the bridge makes the move the
  moment the turn ends — the process is replaced as above. **Messages sent meanwhile are
  held back rather than written to the old process**, and become the new process's first
  turn in the target. A `notice` event follows: `kind: "session_moved"` (`level: "info"`)
  when it was made, or `kind: "move_failed"` (`level: "warn"`) when the target had gone
  by then — the move is dropped and the held messages go to the process that is there. A
  second `POST` replaces a queued move; a `POST` naming where it already runs cancels it.
  A queued move is kept on disk and survives a bridge restart.
- **Background work.** `409 {error, background: number}` while the process has background
  tasks (a `run_in_background` command, a subagent), idle or mid-turn, because ending the
  process stops them; `force: true` moves it anyway. Background work started *after* a
  move was queued without `force` delays the move until that work finishes (or a later
  turn ends with none running), and messages are not held back during that wait.
- **What it leaves is not touched.** A worktree's files and branch, and the workers using
  it, are left as they are.
- **Other refusals.** `404` when the session is not an orchestrator, or is unknown. `409
  {error}` when it already runs in the target (with no move queued), and for
  `move-to-checkout` when the main checkout is no longer on disk. A refusal changes nothing.
- **When the override stops applying:** a `worktree-state` entry written after the
  move ends it, meaning the session really entered or left a worktree with
  EnterWorktree/ExitWorktree since. That is a decision of its own, and an old move
  must not undo it. Turning the orchestrator role off (`PUT …/orchestrator
  {enabled: false}`) or deleting the session drops it with the rest of the record.
  Nothing else clears it. A `cd` into a worktree after the move, the thing that
  caused the problem, no longer moves where the session resumes. A second move
  replaces the first.
- **Open to a paired remote device**, as Resume is: it starts nothing, and what it
  leaves is left alone.

#### `GET /api/sessions/:id/orchestrator/workers` · `GET …/orchestrator/usage`

The first is `{workers, pendingSpawns, maxRunning, paused}` from the payload, and
`accounts: [{id: string, runtime, label: string, only: boolean}]`, every account there is,
`only` true for one that is alone in its runtime and so not worth naming. The
second is `{windows: [Window], cutoff: settings.usageStop|null, paused, runtimes:
["claude"|"codex"], accounts: [AccountUsage], workerAccounts: "choose"|"own"}`:

- `Window` is `{type, usedPercent, usedPercentAt, resetsAt, status, label?, account?: string}`.
  `windows` are the ones the cutoff is judged against (*Whose usage counts*), Codex's typed
  `codex:*` with a `label` such as `"Codex 30-day"`. **`account`** is there only when its
  runtime has more than one account. **`windows` can then hold two of the same `type`**, one
  for each account in use.
- `AccountUsage` is `{id: string, runtime: "claude"|"codex", label: string, plan: string|null,
  signedIn: boolean|null, isDefault: boolean, own: boolean, inUse: boolean, windows: [Window]}`,
  one for every account there is, in use or not. `own` is the orchestrator's, `inUse` one
  it or an open worker runs on. No email or organisation.
- `workerAccounts` is the user's setting (*Accounts for workers*).

#### The tool routes

All `POST`, all refused remotely, all with the orchestrator's id in the path:
`spawn` `{prompt, title?, cwd?, worktree?: boolean|string, permissionMode?, model?,
effort?, task?, runtime?: "claude"|"codex", account?: string, budget?: {usd?, tokens?},
codeMode?: boolean}` (`account` is under *Accounts for workers* below; `budget` is
capped by `settings.workerBudget`, the lower applying; one with no key for the worker's
runtime is `400`; §*Budgets*. `codeMode: true` starts a Claude worker in Code Mode,
§*Code Mode*; a worker never inherits its orchestrator's mode. **What `codeMode` does is
the user's `prefs.codeMode.workers`** — see *Code Mode for workers* below; only a
boolean counts as saying anything, and a Codex worker never starts in Code Mode)
→ `{queued: false, sessionId, title, cwd, worktree, …}` (`worktree` is
`{path, branch, prep: {ports: {base, count}|null, copied: number, setup: string|null}}` or null — `setup` the
step's `state`, run only if approved, the worker's first message waiting for it) or `{queued: true, id,
position, running, maxRunning}`, either with **`runtime`** when the worker runs on Codex
(left out, `runtime` is the orchestrator's own; a task's is the user's and wins; an
unknown one is `400`), and either with **`model`, `effort`** (string or null — what
the worker runs, or will run, with), **`modelSource {model, effort}`** and
**`overridden {model: string|null, effort: string|null}`** — what the orchestrator asked
for that a fixed `workerModel`/`workerEffort` replaced, `null` where nothing was (see
**Models** above). A `model` not in `GET /api/models` is **`400`** with the list in
`error`, as is an unknown `effort`, before a task is claimed — with `task` (a task item's id) `prompt` is optional and
the task's settings apply as described under *Tasks from the user*; `404` for no such
task, `409` once it is started or taken back; `next` `{max?}` → `{items, left}` (marks them
read); `send` `{worker, text?, task?}` → `{ok, queued, state}` — `text` is required
unless `task` is given, whose prompt is then what is sent, and the task is settled
`sent-to-worker`; `answer` `{itemId, decision:
"allow"|"allow-always"|"deny", feedback?, answers?, mode?}` → `{ok}`; `read` `{worker,
mode: "digest"|"tail"|"full"|"ask", turns?, offset?}`; `stop` `{worker, hard?}` →
`{ok, how}`; `close` `{worker, archive?}` → `{ok, worktree}`; `summary` `{text,
goal?, decisions?, mergeOrder?}` → `{summary}`. A worker's own is
`POST /api/sessions/:id/report` `{kind: "question"|"update"|"done", text}` →
`{ok, id}`.

One orchestrator tool is not a `POST` here: **`set_auto_resume {on: boolean,
reason?: string}`** is `PUT /api/sessions/:id/orchestrator` with
`{settings: {usageStop: {autoResume: on}}, by: "agent", reason}`, on the calling
orchestrator's own id. It changes that orchestrator only, never the default for new
ones, and its `get_usage` says who last set it.

**Accounts for workers.** `spawn`'s `account` is an account's id, or its name in any case.
The first of these that applies decides, and the reply says which in **`account {id: string,
label: string, source: "user"|"fixed"|"orchestrator"|"inherit", overridden: string|null,
only: boolean}`**:

1. `user`: the `account` of the `task` it names;
2. `fixed`: the orchestrator's own, when the user's `prefs.accounts.workers` is `"own"`.
   `overridden` is then the different one it asked for;
3. `orchestrator`: the `account` it passed;
4. `inherit`: the orchestrator's own. Before accounts could be picked here this was the
   runtime's default.

Under 2 and 4 a worker on the other runtime, where the orchestrator has no account, runs on
that runtime's default. Refused, with nothing claimed or started: **`400 {error}`** for an
account that is unknown, removed, signed out, of the other runtime, or a name two accounts
share, naming the ones there are; **`409 {error}`** for one already past this orchestrator's
usage cutoff, since a worker on it would pause everything. The second holds with one account
too: an orchestrator on Codex could start a Claude worker past Claude's line, and was then
paused for it. A queued spawn is looked at again as it starts, and one whose account has
gone or run out becomes a `note` holding its prompt. A worker row's `account` is what it runs on now (null when
that was removed) and `accountSource` why it started there (null: nobody chose).

**Code Mode for workers.** `spawn`'s `codeMode` is *what the orchestrator asked*, and
the user's `prefs.codeMode.workers` (§*Settings*) decides what that is worth. Only a
boolean counts: any other value, and a missing one, is "did not say". The decision is
made once, at `spawn` (also for a spawn that names a `task`, and for one that is
queued, which keeps it), on the model the worker will run with, and every `spawn`
reply carries it as **`codeMode {on: boolean, setting: string, asked: boolean|null,
overridden: boolean, support: "older"|"unknown"|null, text: string|null}`**: `on` is
whether the worker was started in Code Mode; `setting` the `workers` value applied;
`asked` what the orchestrator passed; `overridden` true when `always-on` /
`always-off` went against a boolean it passed; `text` a sentence for the orchestrator
(`"Code Mode on (the user's setting: default on)"`, `"NOTE: Code Mode off (the user's
setting: always off; you asked for on) — the setting overrode your codeMode."`), or
null for a Codex worker that was not asked. By setting, on a Claude worker:

| `workers` | passed `true` | passed `false` | passed nothing |
|---|---|---|---|
| `default-off` | on | off | off |
| `default-on` | on | off | on |
| `agent` | on | off | **`400`** |
| `always-on` | on | on | on |
| `always-off` | off | off | off |

`agent` without a choice is **`400 {error}`** whose text tells the orchestrator to pass
`codeMode: true` or `codeMode: false`; nothing is started or queued and a `task` is left
open. A **Codex** worker is never in Code Mode: `on` is false, there is no refusal, and
`text` says the `codeMode` it passed was ignored. **A model older than 5.5** (Code Mode
needs 5.5 or later) is not a failure: when the *setting* turned Code Mode on —
`always-on`, or `default-on` with nothing passed — and the worker's model is known to be
older (a full model id such as `claude-opus-4-8`, which only a task's model can be),
the worker starts as an ordinary session, `on` is false, `support` is `"older"` and
`text` says why. When the model cannot be told (the CLI's own default, `fable`, anything
unrecognised) Code Mode stays on, `support` is `"unknown"` and `text` says so. An
orchestrator's own explicit `true` is never second-guessed. The aliases `opus`, `sonnet`
and `haiku` count as 5.5 or later.

`summary`'s structured fields are each optional: **left out, a field keeps what the
brief had; `null` or empty clears it.** Empty `text` clears the whole summary,
structured fields with it. A decision arrives as a question string or `{text,
options?, worker?}`. `mergeOrder` accepts numbers or strings like `"#212"`.

`read` answers by mode. `digest` is `{text, headline: string|null, fields}` —
`text` is what the orchestrator's model reads, and **`fields` is the same reading
laid out for a page**: `{state: string|null (null: no process), pending:
"tool"|"plan"|"question"|"elicitation"|null, turns: number, model: string|null, effort:
string|null (null: inherit — the live process's when it has one), todo: null | {done, total, now:
string|null}, tools: [{name, n}] (most used first), files: [string] (paths edited),
diffStat: string|null (the output of git diff --stat HEAD), lastMessage: string|null
(at most 3000 chars)}`. **A worker with no transcript yet** (just spawned, still
starting) reads as `{text, headline: null, fields: null}` in `digest` mode, and as
`{text}` alone in `tail` and `full` — `text` says to try again in a few seconds. `tail` is `{text, turns}`, `full` is `{text, offset, next:
number|null, total}`, and **`ask` is not a read**: it sends the worker a message
asking it to summarise itself, and the answer arrives later as a `turn` item. Every
mode but `ask` only reads.

### Other writes

| Route | Body | Notes |
|---|---|---|
| `POST /api/sessions/:id/stop` | `{hard?: boolean, spareBackground?: boolean}` | `{ok, how, dropped[]}` — see below |
| `POST /api/sessions/:id/background/stop` | `{taskId?: string}` | **Stop background tasks** — the per-task stop that lets Stop and Steer now leave them running: every task counted in `runner-status` `background`, or the one whose `taskId` is given (the `taskId` of an `agent-done`, Claude Code's `task_id`). Each gets the CLI's `stop_task`. Answers `{stopped: number}`, how many stops the process took; the tasks then end with `agent-done` `status: "killed"`, and `background` drops as each does, so do not decrement it yourself. The turn, if one is running, carries on. `404 {error}` with no live process; `409 {error}` when no such task is running, and for a runtime that cannot do it (Codex). Open to a remote caller, like `/stop`. The desktop shows it on the status line as "N background tasks · Stop them" whenever `background` is above zero, idle or busy; a phone that offers Stop with `spareBackground: true` should offer this beside it |
| `POST /api/sessions/:id/background` | `{taskId?}` | **Move a Code Mode script's foreground subagent to the background** (§*Code Mode*): every entry of `runner-status` `foreground[]`, or the one whose `taskId` is given. Answers `{moved: number}`, how many Claude Code said it moved; `0` is possible when the subagent ended during the call. `404 {error}` with no live process; `409 {error}` when no such subagent is waiting in the foreground, and for a runtime that cannot do it (Codex). The script gets a launch receipt and the report comes later as a task notification; nothing is stopped, so unlike `/stop` this never loses work. No `notice` is sent for a move asked for here. Open to a remote caller, like `/stop` |
| `POST /api/sessions/:id/restart` | `{force?}` | `{ok, restarted, status}` — replace the live process with a fresh `--resume`; see below |
| `GET/DELETE /api/sessions/:id/queue[/:qid]` | | inspect, drop one, clear. Dropping one answers `{ok, removed, status}`, or `409` if the message has already been sent — including a `handed` one the running turn read first. Clearing answers `{ok, dropped[]}` with only what was actually dropped, so a handed message that lost that race stays out of the list |
| `POST /api/sessions/:id/queue/reorder` | `{ids}` | A `handed` message and a `steer` one keep their places at the front, whatever `ids` says |
| `POST /api/sessions/:id/queue/:qid/steer` | `{}` | **Steer now with a waiting message** (§*Steer now*): it moves to the front and the running turn is interrupted. Answers `{ok, id, status, queued, steered, merged, held}`, the same fields as a steer through `/send`. `404 {error}` with no live process or no waiting message with that id; `409 {error: "that message has already been sent"}` for a `handed` one the running turn read before the CLI would give it back. Read-only sessions (`send` false) are refused as `/send` is. Open to a remote caller, like sending |
| `POST /api/sessions/:id/flags` | `{pinned?, archived?, test?, title?, removeWorktree?, snooze?, autoSettle?}` | `title` is a string to name the session or `null`/`""` to clear the name; it is trimmed, whitespace runs become one space, and it is cut to 200 characters. The name is the bridge's own and is never written to the transcript, so Claude Code's `/resume` does not see it. **`snooze`** is `{until: number|null}` (epoch ms in the future, or null for "until something happens") to snooze, or `null` to wake; `400` for a past, non-numeric or missing `until`, **`409`** for a session that is (or with this call's `archived` would be) archived, and nothing is written on either. **`autoSettle`** is `"never"` or `null`; anything else is `400`. Archiving by hand clears `snoozed` and `settled`; pinning keeps a snooze. On a **temporary chat**, `pinned: true`, `archived: true`, a `snooze` or an `autoSettle` is `400 {error, code: "temp-chat"}`; `title` works. Answers `{ok, sessionId, pinned, archived, test, title, titleSource, snoozed, settled, autoSettle, runsStopped}` — `archived` is what the row now shows, which for a Codex thread archived by Codex can be `true` with no `archived` flag set (§*Codex archived threads*) — **`title` is the name the session now shows**, not the flag: after a clear it is the transcript's or schedule's title again. The name is set when `titleSource` is `"user"`. **`removeWorktree: true`** (only with `archived: true`; `400` otherwise) is *Archive with worktree*: after archiving, the worktree the session is in is removed if the janitor judges it safe with **this session left out** of the live-session test — an idle process of its own is shut down first, a busy one refuses as `live-session` — after the project's approved cleanup command. The answer then carries **`worktree`** `{path: string\|null, removed: boolean, branch?, branchDeleted?, branchKept?, cleanup?: Step, code?: string, reasons?: string[], error?: string}`, the shape and codes of a `POST /api/worktrees/remove` result (`not-a-worktree` for a session in none). The archive stands whatever the removal answer. **Refused to remote callers** with `403 {error, remote: true}` before anything is archived, even for an unknown id |
| `GET /api/sessions/:id/suggestions` | | `{sessionId, suggestions}` — the decisions alone. `GET /api/suggestions?session=` is the offers *and* the decisions |
| `POST /api/sessions/:id/suggestions/:toolUseId` | `{status, startedId?, via?, note?, ifOpen?}` | `status` of `started`, `completed`, `dismissed`, or absent to undo. `completed` keeps the earlier `startedId`/`via` when none is sent. `note` is a string capped at 500 characters. `ifOpen: true` turns the write into a claim: it gets `409 {error, status, startedId}` when a decision is already recorded, and, for `status: "started"`, the start route's `409 {error, status, blocked: true, waitingOn, cycle}` when the task is `blocked`, unless `force: true` is sent too. A write without `ifOpen` is never refused for being blocked |
| `POST /api/suggestions/:sessionId/:toolUseId/start` | `{permissionMode?, cwd?, extra?, force?, …}` | start a task as its own session and mark it started, in one call; `409` with `blocked: true` for a task waiting on unfinished work unless `force` — see above |
| `DELETE /api/sessions/:id` | | hard delete; `409` if a turn is running. A temporary chat's directory goes with it |
| `GET /api/fs?path=` | | directory picker; roots-scoped |
| `POST /api/fs/mkdir` | `{parent, name}` | one new folder; roots-scoped, local callers only |
| `GET /api/pairing` | | local callers only — what this machine is reachable as |

`POST /api/sessions/:id/stop` answers `{ok, how, dropped}`. `404` when the session
has no runner at all. Otherwise `how` says what actually happened, and the three
values are not interchangeable:

- `soft` — the CLI was asked to interrupt itself. The turn stops, the process stays
  alive, and the session is resumable. Escalate by posting again with `hard: true`.
  **Background tasks** (`runner-status` `background`) end with the turn unless the body
  has `spareBackground: true`, in which case they keep running and report later; end
  them with `POST …/background/stop`. Without the field a Stop ends everything, as it
  always did, which is what the bridge's own stops (an orchestrator stopping a worker,
  an archive) use. The desktop's Stop button sends `spareBackground: true`.
- `hard` — SIGTERM then SIGKILL, possibly mid-tool-call. Ends the process, and every
  background task with it, whatever `spareBackground` says.
- `null` with `ok: false` — **there was no process to stop.** Not an error: the
  session's process had already gone, and a client should say so rather than
  claiming a kill. It still matters, because `dropped` can be non-empty here.

`dropped` is an array of **strings** — the text of the messages that were still
waiting, in send order, **typed ones only**: a message the bridge wrote (`origin` on a
`queue[]` entry — a nudge, an orchestrator's message, a handoff, a wake-up) is dropped
without coming back here, and a `notice` with `kind: "internal_dropped"` says so. Never
the turn that was in flight, which is already in the
transcript. Attachments do not come back with them even though the files are still
on disk. They have been taken off the queue, so a client that does not put them
somewhere (the composer, a draft) loses them; that includes the `how: null` case,
which is the one where a session looked stuck and Stop was the obvious thing to
press.

`POST /api/sessions/:id/restart` — body `{force?: boolean}` — replaces the session's
live `claude` with a fresh one that resumes the same conversation. It exists because a
process reads its MCP tool list (`bridge/mcp.js`) once, at launch, and the session host
keeps processes alive across bridge restarts, so a tool the bridge gained since is
invisible to a session that was already running until its process is replaced.

- **`200 {ok: true, restarted: true, status}`** — the process was replaced. The new one
  runs in the directory the session resumes from (the summary's `cwd`, so an
  orchestrator moved with `…/orchestrator/move` restarts where it was moved) with the
  same `model`, `effort` and `permissionMode`; a model/effort change that was held for
  background work (`pendingSettings`) is applied instead. Messages still in the queue
  move across and are sent first. **The new process is spawned before the response
  is sent**, not on the next message, so `status.state` is already `idle` (or `busy`
  when a carried message went straight out). `status` is the full `runner-status`
  payload of the new runner.
- **`200 {ok: true, restarted: false, status}`** — there was no live process, so
  nothing was done; the next message starts a fresh one anyway. `status` is the
  runner's status when the bridge still holds a runner with no process
  (`state: "stopped"` or `"error"`), and **`null`** when it holds none at all.
- **`409 {error, busy: true}`** — a turn is `busy` or `starting`, or the session is
  blocked on an ask or approval card (`pendingPermission`). Never restarted, whatever
  `force` says: the turn would be cut short and the card lost. Wait for the turn to
  finish, or stop it, then ask again.
- **`409 {error, background: number}`** — the process is idle but still running
  background tasks (`status.background > 0`): a `run_in_background` command or a
  subagent. Ending the process stops them. Send `force: true` to restart anyway.
- **`404 {error}`** — no such session.
- It broadcasts the `runner-status` events any replace does (a model change, a move):
  the new runner's at once, the old process's as it exits, and the new runner's again
  after that, so the last one a client hears is the new runner's. There is no event
  of its own.
- **Open to remote callers**, like Resume and *Move to main checkout*: it ends only
  an idle process and starts the same conversation again.

`/api/fs` returns `{path, parent, roots, isGit, truncated, entries[]}`, where each
entry is `{name, path, git}`. Directories only, dotfiles omitted, symlinks to
directories included, sorted, and capped at 500 with `truncated` saying when the
cap bit. `parent` is null at the edge of the roots rather than offering a step the
route would refuse, and `roots` is there so a breadcrumb knows where the trail
stops. A directory that cannot be read comes back **200** with an `error` field
and no entries — the path and the way back up are still good, so a client should
check `error` on success.

`/api/fs/mkdir` makes exactly one directory: `name` is a single segment, and a
slash in it is a `400` rather than an implied `mkdir -p`. Also `400`: an empty
name, `.` or `..`, a leading `.` (the listing hides those, so it would vanish the
moment it was made), a name over 255 bytes, and a `parent` that is not a
directory. `403` for a `parent` outside the roots or an unwritable one, `409` when
a *file* of that name is in the way. Creating one that is already a directory is
**200** with `created: false` — the caller wanted a folder there and there is one.

`/api/pairing` returns `{hosts: [{url, kind}], tailscale: {name, https, running},
served, port}`, by shelling out to `tailscale`. It looks on `PATH` first and falls
back to `tailscale.exe` on the Windows host, so a real Linux Tailscale wins wherever
one exists and no client sees the difference. `served` is
the origin `tailscale serve` is already proxying to this port, or null. Every `url`
is a real value a client can use directly — never a placeholder to be edited. When
nothing can be determined, `hosts` is empty and the caller should ask.

## Temporary chats

A chat with no workspace, that deletes itself (bridge/temp-chats.js). It is an ordinary
Claude session, run in an empty directory the bridge makes for it, with `temp` set on
its summary. **The transcript is hard-deleted, not archived, and nothing asks first.**

**Starting one** is `POST /api/sessions` with `temp: {expiry?: "leave"|"timer", minutes?:
integer 1–10080, clock?: "reply"|"away"}`; `{}` takes all three from the `tempChats`
settings. `prompt` is required. `title`, `model`, `effort`, `permissionMode`, `account`
and `test` mean what they always do. Open to a remote caller, subject to the usual mode
refusal and create limit. Otherwise:

| Answer | When |
|---|---|
| `403 {error, code: "temp-chats-off"}` | the feature is off in Settings |
| `400 {error}` | a field of `temp` is not one of the values above; or any of `cwd`, `worktree`, `setup`, `attempts`, `orchestrator`, `codeMode`, `attachments`, `fromDraft` is sent (`false` and `null` are let through); or `runtime` is one whose sessions cannot be deleted here (Codex) |

Attach files with `/send` once it has started.

**When it goes:**

| `expiry` | `clock` | Deleted |
|---|---|---|
| `leave` | ignored | when nobody has it open |
| `timer` | `reply` | `minutes` after the last turn ended, **even while it is open** |
| `timer` | `away` | `minutes` after the later of that and the last moment somebody had it open. The timer does not run while it is open |

**"Open" is a client following it**: an `/api/events` stream whose last `POST
/api/subscribe` named it, or a poll of it with `X-TGXCode-Viewer` in the last 30
seconds. So a client that reads a temporary chat without doing either is not there, and
an `expiry: "leave"` chat will be deleted under it. Leaving is given 3 seconds after a
subscription moves to another session, 30 after a stream drops, and 2 minutes for a chat
nobody has opened yet. After a bridge restart, a chat nobody has come back to is kept for
60 seconds.

A timer never fires while a turn is running or an ask, a queued message or background
work is outstanding, and `expiresAt` is null meanwhile. Leaving is different: it **stops
the running turn**, then deletes. A chat also open in a terminal is left alone until the
terminal lets go.

Only the bridge that started a chat deletes it, except that the everyday bridge takes one
an hour overdue.

**Where it is listed.** `GET /api/sessions` and `GET /api/overview`, with `projectName`
`"Temporary chats"` and the same `projectCwd` for all of them, so a client that knows
nothing of `temp` draws one ordinary project. Not in `GET /api/projects`, search, the task
board, or the sessions another one can address. Expect it to vanish: `session-deleted`
with a `reason`, and from then on `404`. Draw the countdown from `expiresAt`; the clock is
the bridge's, and nothing a client does at zero matters.

## Settling and snoozing

Two ways a finished session gets out of the way (bridge/settle.js).

**Settling is archiving, done by the app.** There is no third state: a settled
session is `archived: true` with a `settled {reason, at, pr?}` record beside it.
`reason` is `"pr-merged"` (every PR the session raised is merged or closed, at least
one merged), `"pr-closed"` (all closed, none merged) or `"idle"`; `pr` is the one
that moved last. It happens on the **everyday bridge only** (a dev bridge only with
`TGXCODE_SETTLE_ON_DEV=1` and an isolated state directory), every 30 seconds, under
`prefs.autoSettle`. It never touches a session that is pinned, an orchestrator, a
test session, running, queued, holding an ask, live in a terminal, or has
`autoSettle: "never"`, or is an undecided attempt (`attempt.kept === null`,
§*Attempts*). It never sweeps a backlog: a PR counts only if its
`updatedAt` is after the moment auto-settle first ran on the machine, or after the
session last came out of an archive, so a session you restore is not settled again
by the PR that settled it.

**A settled session comes back by itself** on a new user message — sent by this
bridge, or seen in the transcript from anywhere — and `settled` goes. A session
archived **by hand** (`flags` `archived: true`) has `settled: null` and stays
archived whatever arrives. Restoring either is `flags` `archived: false`, or
`pinned: true`.

**Snoozing** (`flags` `snooze`) sets `snoozed {until, at}`. A snoozed session:

- stays in `GET /api/sessions` (the client moves it into a *Snoozed* card);
- is **absent from `GET /api/taskboard` and `GET /api/overview`**, except while it
  has an ask or an error, which wake it;
- wakes when `until` passes (within 30 s), or early on an ask (permission, plan,
  question, sudo, secret), a turn ending in error, a send that failed, or a new
  user message. A turn already running when it was snoozed does not wake it.

Archiving ends a snooze; an archived session cannot be snoozed (`409`).

**Each of these writes a `system` row** into the conversation, from the same
sidecar as the worktree setup note: `{id, kind: "system", subtype, text, ts}` with
`subtype` `"settled"`, `"restored"`, `"snoozed"` or `"woke"` and ids `settle-<ms>`,
`unsettle-<ms>`, `snooze-<ms>` and `wake-<ms>`. They arrive on a live tail like any
other row, and a client that renders `system` rows by `subtype` and `text` needs
nothing new. Each also fires `session-settle` (§*The live channel*).

## Approving sudo

An agent's Bash tool has no terminal, so `sudo` cannot prompt. With `sudo.enabled` on,
each session the bridge starts gets `SUDO_ASKPASS` pointing at the bridge's askpass
helper, and an agent that runs **`sudo -A …`** raises a **sudo ask**: a card showing the
exact command, which the user approves or denies. The design, what was measured about
sudo, and the threat model are in `docs/manual.md` §*Approving sudo*; this is the
contract.

There are two ways to approve:

- **Typed.** The user types their password into the card, and it goes to the waiting
  sudo. **Only from this machine**: `POST /api/sudo/:id/answer` is refused to every
  remote caller, whatever any setting says.
- **Saved.** The user has saved the password, and approves with a **device key**. The
  bridge keeps the password only as ciphertext (`AES-256-GCM`, a random 32-byte key per
  device), and **does not keep the key**: each approving device holds its own, and sends
  it with the approval. A desktop window gets one by saving the password; **a phone gets
  one by being linked from a desktop window** (§*Linking a phone*), and then approves
  with `POST /api/sudo/:id/approve` — the password never crosses the network.

Why a device key and not the bridge token: every agent runs as the user and can read
the token, so an approve route that took only the token would let any agent approve its
own sudo. Nothing a token holder can do produces a device key.

**A client that shows asks should show these.** They arrive on the live channel as
`sudo-ask` / `sudo-resolved`, sit on `runner.sudoAsk` of the full runner status, and on
a board card's `ask` when nothing else is pending — so a phone polling `GET
/api/overview` already sees them, with `ask.kind === "sudo"`. **Answer only with the
routes below** — a sudo ask's `requestId` means nothing to `/permission`. Like a
permission ask, one raised while no client is watching (no SSE stream, no
`X-TGXCode-Viewer` lease) is denied at once.

**Draw it unlike any other ask.** The desktop draws it orange (not the yellow of a
permission card), with a shield and a solid `ROOT` pill, and approving is a one-second
**hold**, never a tap: a tap that lands on a card as it appears must not approve root. A
phone should do the same, or put approval behind a biometric prompt
(`BiometricPrompt`), and should not offer approval from a notification action.

The ask:

```json
{ "id": "SF46dju6Stzl", "requestId": "SF46dju6Stzl", "kind": "sudo",
  "tool": "sudo", "displayName": "sudo", "sessionId": "…",
  "command": "ls -la '/root/a b'", "sudoLine": "sudo -A ls -la '/root/a b'",
  "argv": ["sudo", "-A", "ls", "-la", "/root/a b"],
  "cwd": "/home/me/project", "user": "root", "group": null, "chdir": null,
  "mode": "run", "runsShell": false,
  "context": "sudo -A ls -la '/root/a b' && make install",
  "attempt": 1, "askedAt": 1793220157720,
  "remoteAnswer": false, "remoteApprove": true, "saved": true, "savedFailed": false }
```

| Field | Type | |
|---|---|---|
| `id` = `requestId` | string | Use it in the routes below. |
| `argv` | **array of strings** | The waiting sudo process's own argv, read from `/proc` by the bridge — not anything the agent said. Draw `sudoLine` (the same, shell-quoted) as the thing being approved. `command` is what sudo will run, shell-quoted; empty for `sudo -s`/`-i` with no command. |
| `cwd` | string or null | The directory sudo was run in. `chdir` (string or null) is a `-D`/`--chdir` it will move to first. |
| `user`, `group` | string, string or null | Who it runs as: `-u` (default `root`) and `-g`. |
| `mode` | `"run"`, `"shell"`, `"login"`, `"edit"`, `"list"` or `"validate"` | `-s`, `-i`, `-e`/sudoedit, `-l`, `-v`. |
| **`runsShell`** | bool | **Draw a warning.** True for `-s`/`-i`, or a command that is a shell (`bash -c …`, `sh`, `env … zsh`) or `su`: approving it approves whatever that shell runs, which this card cannot show. |
| `context` | string or null | The whole Bash command the sudo is part of (the parent shell's `-c` script, unwrapped from Claude Code's wrapper). **Show it**: sudo caches the password for the rest of that command, so `sudo -A true && sudo rm …` is approved by approving `true`. Null when the parent is not a shell. |
| `attempt` | number | 1, then one higher each time **the same sudo** asks again — which it does only after a wrong password. Say so on the card. |
| `askedAt` | number | Epoch ms. **No expiry**: the ask lasts as long as sudo waits, which ends when the agent's Bash call is stopped or times out (`sudo-resolved`, `cancelled`). |
| `remoteAnswer` | bool | **Always `false`.** It used to say whether a remote client could send the password; none can now. Kept so an older client draws the card read-only rather than offering a password field that would be refused. |
| **`remoteApprove`** | bool | `sudo.allowRemote`: whether a **linked phone** may approve with its key. When false and you are remote, draw the card read-only — "Approve at the computer" — and offer Deny only. |
| **`saved`** | bool | Some device has a saved password. Whether **you** can approve also needs your own device key to be one of `GET /api/sudo`'s `devices` — see below. |
| **`savedFailed`** | bool | This ask is sudo asking again right after a **saved** password was handed to it, so that password is wrong (changed, most likely). The bridge has already **removed it from every device** that held a copy — your key now opens nothing — and will not hand it out again. Say so: "The saved password was not accepted and has been removed." A phone can only deny; the desktop types it (and can save it again). |

**Can this client approve?** A remote client may approve an ask when all of these hold:
`remoteApprove` is true; it holds a device key; and its device id is in the `devices` of
the latest `GET /api/sudo` or `sudo-devices`. Otherwise draw it read-only with Deny.

### `GET /api/sudo`

```json
{ "enabled": true, "allowRemote": true, "version": 1797786422014, "saved": true,
  "devices": [
    { "id": "kAh4p4rMoMDH", "kind": "window", "label": "Desktop app",
      "createdAt": 1797786366401, "lastUsedAt": 1797786422013,
      "refusedKeys": 0, "lockedUntil": null },
    { "id": "Xq0Tn3c9mZ2L", "kind": "phone", "label": "Pixel 8",
      "createdAt": 1797786380112, "lastUsedAt": null,
      "refusedKeys": 0, "lockedUntil": null } ],
  "linkPending": null,
  "asks": [] }
```

The two settings, the devices that can approve, and every open ask. Open to remote
callers. `version` is a **number** that orders snapshots of `{saved, devices,
linkPending}` (below). A device is `{id: string, kind: "window"|"phone", label: string, createdAt:
number, lastUsedAt: number|null, refusedKeys: number, lockedUntil: number|null}` —
`refusedKeys` is how many wrong keys were tried for that id in the last ten minutes, and
`lockedUntil` (epoch ms) is set while it is locked for it (below). `linkPending` is
`{expiresAt}` while a link code is waiting to be claimed — never the code. **No field of
this response, or of any event, is a key, a code, ciphertext or a password.**

#### Ordering: `version`

`GET /api/sudo` and every `sudo-devices` event carry **`version: number`**. Each is a
**complete snapshot** of `{saved, devices, linkPending}`, and `version` says how new it is:

- **It rises with every change** to what the snapshot reports — a device saved, linked,
  forgotten, dropped or refused a key, a link started, claimed or voided — and **never
  falls**, a bridge restart included. It is **not a count** and not a time you should
  read: compare two of them, nothing else. (Today it is the epoch ms of the last change,
  or one past the previous value when two changes share a millisecond, and starts at the
  bridge's start time — so a restarted bridge's first snapshot is above anything the last
  one sent.)
- **The rule: keep the snapshot with the highest `version` you have seen, and drop any
  that arrives with a lower one.** That one comparison covers both races: a `GET` issued
  before a change but answered after its event, and an event still in flight from before
  your own write.
- **Equal versions** describe the same devices. They can differ only in the fields the
  clock moves without a change — `refusedKeys` falls as refusals age out of ten minutes,
  `lockedUntil` passes, `linkPending` expires — so on a tie take the one you received
  last. `GET /api/sudo` also carries `asks`, `enabled` and `allowRemote`, which have no
  version and are always current; take them from every `GET`.
- **Your own writes**: the write's own `sudo-devices` event is broadcast **before** its
  HTTP response is written, so after `POST /api/sudo/devices/claim` returns `201` the
  newest snapshot you hold (or a `GET` you start afterwards) lists your device. Device ids
  are random and never reused, so once a snapshot with a higher `version` than the one
  that listed your id lacks it, that device is gone: delete the key. A
  `sudo-devices` event that lacks your id at a `version` *lower* than one you hold is an
  old one; drop it.
- **Missed events.** The stream has no replay. After a reconnect, take one `GET /api/sudo`
  and let events with a higher `version` replace it.
- **A bridge from before `version`** sends neither field. Then there is no ordering
  between a `GET` and an event (they travel on different connections); treat "my id is
  not in `devices`" as unproven until a `GET` started after your claim's `201` agrees,
  and confirm an event that lacks your id with a fresh `GET` before deleting anything.
- `linkPending.expiresAt` changes when a link is replaced: a snapshot whose `expiresAt`
  differs from the one a `link` call returned means that link was replaced, claimed or
  voided.

### `POST /api/sudo/:id/approve` — with a saved password

No body. Header **`X-TGXCode-Sudo-Device: <deviceId>.<key>`** — your device id, a dot,
and your key exactly as you were given it (43 characters of base64url). The bridge
opens the saved password with it and hands it to the waiting sudo → `200 {ok: true}`.
Send the key **only in this header**, never in a URL or a body, and never log it.

| Status | Body | Meaning, and what to do |
|---|---|---|
| `200` | `{ok: true}` | Handed to sudo. `sudo-resolved` follows. As with a typed one, "handed" is not "right": a wrong saved password comes back as a new `sudo-ask` with `savedFailed: true`. |
| `401` | `{error, device: "missing"}` | No header, or not of the form above. |
| `401` | `{error, device: "unknown"}` | No such device, or your key does not open it (it was forgotten, or dropped as stale). **Delete your key** and show "Link again". Counted against that device id. |
| `403` | `{error, remote: true}` | A remote caller while `sudo.allowRemote` is off. |
| `409` | `{error}` | The ask was already answered or has gone. |
| `429` | `{error, device: "locked", retryAfter}` | **Five wrong keys for one device id in ten minutes lock it** until `retryAfter` (epoch ms), right key and all. Each wrong key is logged by the bridge (the device id and a count — never the key) and counted in `refusedKeys`. A locked device means someone is trying keys; the desktop shows it. |

To find out whether your key works **without a real ask**, use `…/check` (next): `approve`
needs an open ask, and answers `409` **before it looks at the key** when there is none, so
its `409` says nothing about the key.

### `POST /api/sudo/devices/:id/check` — does my key open my device?

No body. Header **`X-TGXCode-Sudo-Device: <deviceId>.<key>`**, as for `approve`, with
`:id` the same `deviceId`. Answers whether that key opens that device's saved password,
and **does nothing else**: no password is handed to anyone, released to a waiting ask,
returned, logged or kept (the bridge decrypts into a buffer that is zeroed at once, which
is how the AES-GCM tag gets checked); `lastUsedAt` is not touched; a good key sends no
event and does not change `version`. Use it right after linking, so "Linked" means "a key
known to work", and whenever you want to confirm a stored key before showing an Approve
button.

| Status | Body | Meaning, and what to do |
|---|---|---|
| `200` | `{ok: true}` | Your key opens your device. |
| `400` | `{error, device: "mismatch"}` | The header's device id is not `:id`. Not counted. |
| `401` | `{error, device: "missing"}` | No header, or not of the form above. |
| `401` | `{error, device: "unknown"}` | No such device, or your key does not open it. **Delete your key** and show "Link again". **Counted** toward the lock, logged and broadcast exactly as a wrong key on `approve` is. |
| `403` | `{error, remote: true}` | A remote caller while `sudo.allowRemote` is off — `approve`'s rule. A local caller may always check. |
| `429` | `{error, device: "locked", retryAfter: number}` | The device is locked (below). |

**It shares `approve`'s lock.** Wrong keys from `check` and from `approve` are counted
together, per device id: any five in ten minutes lock the device for both routes until
`retryAfter` (epoch ms), right key and all, and they show in `refusedKeys`. So it is no
cheaper a place to guess a key than `approve` is. Do not poll it: once after linking, and
after a key is restored from storage, is enough.

### `POST /api/sudo/:id/answer` — typed, this machine only

`{password: string, remember?: bool, label?: string}` → `200 {ok: true}`. The password
goes to the waiting helper and nowhere else — not into an event, the notification log, a
log line or a file. **Send it from the client that typed it; never relay or store it.**
`400` if `password` is not a string of one line (no `\r`, `\n` or NUL; at most 4096
characters). **`403 {remote: true}` from any remote caller.** `409` when the ask was
already answered or has gone. A `200` means "handed to sudo", not "correct": a wrong
password produces a fresh `sudo-ask` for the same command with `attempt` + 1, up to
sudo's own limit (3 by default).

With **`remember: true`** the bridge first asks sudo whether the password is right
(`sudo -S -k -v`, the password on stdin), **before** it goes near the waiting sudo:

- right → it is handed to the sudo, saved for a new window device, and the answer is
  `200 {ok: true, device, key}` — the only time that key is ever sent; keep it in memory;
- wrong → `422 {error, wrong: true}`, and **the ask stays up** with all of sudo's tries
  left;
- `429 {error, retryAfter}` after three wrong passwords in five minutes (so typos cannot
  trip `pam_faillock`); `503` when there is no sudo; `504` when it did not answer.

### `POST /api/sudo/:id/deny`

No body → `200 {ok: true}`, `409` as above. **Open to remote callers** whatever
`allowRemote` says: refusing grants nothing. The agent's sudo fails with a message telling
it not to retry.

### `POST /api/sudo/devices` — save the password, this machine only

`{password: string, label?: string}` → `201 {device, key}`: a new **window** device, and
its key. The password is checked with sudo first, as for `remember` above (`422`, `429`,
`503`, `504` the same); nothing is saved if it is wrong. `403` from any remote caller.
`label` is one line, at most 60 characters. A window keeps its key in page memory only,
so a reload loses it — saving again makes a new device. At most four windows are kept,
least recently used dropped first, and a window that has not approved anything for 30
days is dropped at the next save.

### `DELETE /api/sudo/devices/:id`, `DELETE /api/sudo/devices`

Forget one device (`200 {ok: true}`, `404` if there is none) or every device and any
pending link (`200 {ok: true, dropped: number}`). **Open to remote callers**: forgetting
grants nothing, so a phone may forget itself. `sudo-devices` follows.

### Linking a phone

A phone gets a device key only through a **one-time code shown on the desktop**: the
person reads it off their screen and types it into the phone. The code is minted only by
a desktop window that holds a key (so it has had the password), only after the person
confirms, and only while `sudo.allowRemote` is on. An agent can neither mint nor see one.

**The code is typed, and only typed.** It is eight characters, written `XXXX-XXXX`,
shown on the desktop and **entered by hand on the phone**. There is **no QR code, no link,
no deep link and no push** that carries it, and no route a phone can ask for one: `link`
answers only a local desktop window holding a key (below), and the phone's only call is
`claim`. Do not offer to scan anything for sudo. (The *pairing* QR in Settings › Connect a
phone, §*Pairing a device*, is a different thing: it carries the bridge token, never a
sudo code or key.)

1. **On the desktop** (Settings › Sudo › *Link a phone…*, then *Show a code*), the window
   calls `POST /api/sudo/devices/link` with its own `X-TGXCode-Sudo-Device` header and no
   body → `200 {code: "Q73C-BA6V", expiresAt: number}`. `403` from a remote caller or with
   `allowRemote` off; `401`/`429` for its key as in *approve*; `409` when four phones are
   linked already. The bridge decrypts the window's copy, seals a new one under a fresh
   key for the phone, and holds both **in memory only** behind the code for **five
   minutes**. One pending link at a time: a new one replaces it.
2. **On the phone**, the person types the code. The phone calls
   **`POST /api/sudo/devices/claim`** with `{code: string, label: string}` (a name for the
   phone, one line, at most 60 characters; the code is case-insensitive, and spaces,
   hyphens, `I`/`L` for `1` and `O` for `0` are forgiven) →
   **`201 {device: {id, kind: "phone", label, createdAt, lastUsedAt}, key: string}`**.
   That response is the **only** time the key exists outside the bridge's memory, and it
   is not kept there afterwards. Only now is the phone's copy written to disk.
3. Errors from claim: `403 {error}` for a wrong or expired code; **the fifth wrong code
   voids the pending link** (`403 {error, locked: true}`) and the person starts again on
   the desktop; `403` while `sudo.allowRemote` is off; **`403 {error, remote: true,
   secure: false}` from a remote caller over a connection the bridge does not take to be
   encrypted** (below) — checked before the code is read, so it neither spends the code nor
   counts as a wrong one: reconnect over HTTPS and claim the same code. A code works once.
   `400` for a body that is not JSON.
4. Then call **`POST /api/sudo/devices/:id/check`** with the new key, so the phone knows
   the key it stored works before the first real ask.

**`claim` is refused over plain HTTP; the rest is not.** `claim` is the one response that
carries a key, so a **remote** caller whose connection the bridge does not take to be
encrypted gets `403 {error: string, remote: true, secure: false}`. "Encrypted" is exactly
`/api/secrets`' rule — the request's `who.secure`, which is true when the first value of
`X-Forwarded-Proto` is `https` (case-insensitive), or the request was addressed to a
`*.ts.net` host — and as there it applies to **remote callers only**: a loopback caller
(not forwarded, addressed to `localhost`/`127.*`/`::1`) is allowed over `http://`. It is
an accident guard, not authentication: `secure` is a header the bridge is told, not a
handshake it saw. `approve`, `check` and the rest check only **where the caller is**
(`remote`, `sudo.allowRemote`) and **whether the credentials are right**, so an `approve`
over plain `http://` still sends the key in the clear. **So the client checks too:** the
Android app refuses to link or approve over plain `http://`, and any client that calls
`claim`, `approve` or `check` should do the same.

**What the phone does with the key.** Store `{deviceId, key}` encrypted with an Android
Keystore key — ideally one that requires user authentication, so approving needs the
fingerprint or PIN. Never log it, put it in a URL, back it up, or send it anywhere but
the approve header. On `401 {device: "unknown"}`, or when a `GET /api/sudo` started after your claim lacks
your `deviceId` in `devices` (or a snapshot with a higher `version` than one that listed
it lacks it — §*Ordering: `version`*), delete it and show "Linked phone removed — link again from
the computer". The key opens only the saved password it was linked from: a password the
user changes and saves again on the desktop needs the phone linked again.

### `POST /api/sudo/ask` — the helper's route, not a client's

Called only by `bridge/sudo-askpass`, held open until the ask is settled. Listed so a
client author knows it is not for them. It does **not** take the bridge token: it takes
`X-TGXCode-Sudo-Key` (the session's key, from the helper's environment) plus
`X-TGXCode-Client`, and a body of `{pid}` — the helper's own pid, from which the bridge
reads and verifies everything else in `/proc`. `401` without a valid key; `403` from a
remote caller, when `sudo.enabled` is off, or when the pid is not a sudo child carrying
that key. `200 {password}` or `200 {denied: true, reason}`.

## Secrets

Values an agent uses without being shown them: an API key, a token, a password. An
agent asks for one **by name** with the `request_secret` MCP tool, which raises a
**secret ask**: a card where the user types the value or denies it. The agent is told
only that it is set. It then writes `$NAME` in a Bash command; a hook the bridge gives
every session wraps that command so the value is put into its environment and
redacted from its output. The design, what was measured and the honest limits are in
`docs/manual.md` §*Secrets*; this is the contract.

**Secrets belong to a project**, keyed by the main repository's root, so every
worktree of a repository shares one set. Every route takes a `cwd` (an absolute path
anywhere in the project) and answers about that project; the answer's `project` is
the root it resolved to. Names are **`^[A-Z][A-Z0-9_]{0,63}$`**, and names that would
change how a command runs are refused (`PATH`, `HOME`, `IFS`, `NODE_OPTIONS`, `LD_*`,
`BASH_*`, `CLAUDE_*`, `TGXCODE_*`, `SUDO_*`, `LC_*` and a few more): `400` with a
sentence. A value is a non-empty string of at most 16 KB with no NUL.

**No event, list or ask ever carries a value.** Four routes return one: `reveal`,
`resolve`, and the preview relay's `preview/resolve` and `preview/armed`, all refused to
remote callers. **A remote client may list names, deny an
ask, and, while `secrets.allowRemote` is on, answer a pending ask, and nothing else.**
It cannot set, change, delete, reveal or fetch, and it can never replace a value that
is already set. **`secrets.allowRemote` is off by default.**

**A client that shows asks should show these.** They arrive on the live channel as
`secret-ask` / `secret-resolved`, sit on `runner.secretAsk` of the full runner status,
and on a board card's `ask` (and a digest `waiting` row) when nothing else is pending,
with `ask.kind === "secret"`. **Answer only with the routes below** — the `requestId`
means nothing to `/permission`. An orchestrator is never asked: `askFor` is always
`"you"`. Raised while no client is watching, an ask is denied at once.

The ask:

```json
{ "id": "q1Yv3kE7xRzA", "requestId": "q1Yv3kE7xRzA", "kind": "secret",
  "tool": "secret", "displayName": "Secret", "sessionId": "…",
  "name": "STRIPE_TEST_KEY", "why": "To run the payment tests against Stripe's test mode.",
  "cwd": "/home/me/shop/.claude/worktrees/pay", "project": "/home/me/shop",
  "exists": false, "askedAt": 1793220157720, "remoteAnswer": false }
```

| Field | Type | |
|---|---|---|
| `id` = `requestId` | string | Use it in the routes below. |
| `name` | string | The secret's name. Draw it as the thing being asked for. |
| `why` | string | The agent's own sentence, at most 500 characters; may be empty. |
| `cwd`, `project` | string, string | Where the agent runs, and the project root the value will be saved under. |
| `exists` | bool | Whether the project already has this name. Usually false: the tool answers at once when it is set. It turns true when the name is set while the ask waits, and a **remote** answer is then refused: draw the ask read-only. The field is computed each time an ask is sent, so `runner.secretAsk` carries the current answer. |
| `askedAt` | number | Epoch ms. **No expiry**: the ask lasts until it is answered, denied, or the agent's tool call goes away (`secret-resolved`, `cancelled`). |
| **`remoteAnswer`** | bool | Whether a **remote** client may send a value — `secrets.allowRemote`, as it was when this copy of the ask was built. When false and you are remote, draw the ask read-only and point at Settings › Secrets on the desk. `secrets.allowRemote` in `GET /api/prefs` is the live answer and outranks it. |

`secret-resolved` is `{id, requestId, sessionId, name, outcome, reason?}`, `outcome`
being `"saved"`, `"denied"` or `"cancelled"`. Take the card down. Its notification row
is resolved `allow`, `deny` or `cancelled`.

### `GET /api/secrets?cwd=`

`{project: string, allowRemote: bool, secrets: [{name, createdAt, updatedAt,
previewOrigins?: [string]}], asks: [ask]}` — the project's names (dates are epoch ms), its
open asks, and `secrets.allowRemote`. `previewOrigins` is the sites a secret may be typed
into without asking (§*Typing a secret into the preview*); **it is absent for a remote
caller**, which is not told where a secret is used.
**Never a value.** Open to remote callers. `400` without an absolute `cwd`.

### `POST /api/secrets/asks/:id/answer`

`{value: string}` → `200 {ok: true}`. The value is saved under the ask's own name and
project, whatever else the body says, and the waiting tool is told it is set. **Send it
from the client that typed it; never relay or store it.** `400` for a value that is not
allowed, `409` when the ask was already answered or has gone.

**From a remote caller it has conditions**, checked in this order, the first two before
the body is read:

| Refusal | When |
|---|---|
| `403 {error, remote: true}` | `secrets.allowRemote` is off, the default |
| `403 {error, remote: true}` | The request did not arrive encrypted: no `X-Forwarded-Proto: https` and not a `.ts.net` name |
| `409 {error}` | The ask was already answered or has gone |
| `409 {error, exists: true}` | **The name is already set.** A remote answer never replaces a value. The ask stays open, for the desk or a deny |

**A client must check its own transport before sending**, because by the time the
bridge refuses a plain-HTTP request the value has already crossed the network. Send a
value only to an `https://` origin. **HTTPS is not end-to-end on a tunnel**: at
`https://tgxcode.com` Cloudflare terminates TLS and can read the body, which is what
the setting exists to make a decision. See `docs/remote.md`. Clear the field before the
request, keep the body out of logs, and do not retry automatically.

### `POST /api/secrets/asks/:id/deny`

No body → `200 {ok: true}`, `409` as above. **Open to remote callers**: refusing grants
nothing. The agent is told not to ask again unless the user says to.

### `PUT /api/secrets/:NAME`

`{cwd, value}` → `200 {ok: true, secret: {name, createdAt, updatedAt}}`. Adds or
replaces. Local only.

### `DELETE /api/secrets/:NAME?cwd=`

`200 {ok: true}`, or `404` when it is not set. Local only.

### `POST /api/secrets/:NAME/reveal`

`{cwd}` → `200 {name, value}`, `404` when it is not set. Local only. For a person
pressing Reveal; drop the value from memory when it is hidden again.

### `POST /api/secrets/ask` — the MCP tool's route, not a client's

`{sessionId, name, why, cwd}`, held open until the ask is settled; `200 {saved: true,
name, existed?}` or `200 {denied: true, reason}`. Local only.

### `POST /api/secrets/resolve` — the wrapper's route, not a client's

`{cwd, names: [string], sessionId}` → `200 {values: {NAME: value}}`, or `404 {error,
missing: [names]}` when any is not set. Local only, token required like every route.
Called by `bridge/secret-exec.js`; the bridge logs which names were used by which
session, never a value.

### Typing a secret into the preview

With `preview.agentControl` on, a session's `preview` MCP server has one tool that is not
Playwright's: **`browser_fill_secret`**, `{target: string, element?: string, name: string}`
(everything but `name` copied from the `browser_type` of the Playwright MCP that is
running). It types a stored secret into a field and answers with a sentence naming the
secret, the kind of field and the site, never the value. The design is in
`bridge/preview-secrets.js`.

- **Which fields:** the focused `<input>` of type `password`, `text`, `email`, `tel`, `url`
  or `search`, or a `<textarea>`, in the page's top document or a frame of the same
  origin. Anything else is refused, and so is a field whose `maxlength` is shorter than
  the value.
- **Which sites:** none until the user allows it, per secret and per origin, apart from
  the approval to *open* a site. `https:` only, or loopback, which asks like any other.
- **Which values:** at least 8 characters, no line breaks or tabs, no leading or trailing
  space.
- **What comes back** from the page to that session is redacted to `[secret:NAME]`. A
  screenshot or PDF is taken with any field that shows the value covered, and refused when
  the page shows it as text; screencasts and page archives are refused. In a password
  field it reads `[password]`, as any value there does (§*An agent driving the preview*).

The first use on a site raises a **secret-use ask** and holds the tool call until it is
answered:

```json
{ "id": "Vb2…", "requestId": "Vb2…", "kind": "secret-use", "tool": "secret-use",
  "displayName": "Secret in the preview", "sessionId": "…", "name": "WORKDAY_PASSWORD",
  "origin": "https://acme.wd5.myworkdayjobs.com", "field": "password",
  "cwd": "/home/me/jobs", "project": "/home/me/jobs", "askedAt": 1798500000000 }
```

| Field | Type | |
|---|---|---|
| `origin` | string | The site, as Chromium reports it. **Draw it prominently**: telling a real sign-in from a look-alike is the whole question. |
| `field` | `"password"` or `"text"` | `"text"` is any field that shows what is typed; say that the value will be visible on screen. |

It arrives as `secret-use-ask`, sits on `runner.secretUseAsk` and a board card's `ask`, and
ends with `secret-use-resolved`, `{id, requestId, sessionId, name, origin, outcome, scope?,
reason?}`: `outcome` is `"allowed"` (with `scope`, `"session"` or `"always"`), `"denied"` or
`"cancelled"`. No expiry. Raised while no client is watching, it is denied at once.

**All of it is local only**, by the same prefix rule as the rest of `/api/secrets`: every
route below answers a remote caller `403`. **A phone shows the ask read-only and points at
the desk**; it can neither allow nor deny it, whatever `secrets.allowRemote` says.

| Route | Body | Answer |
|---|---|---|
| `POST /api/secrets/uses/:id/allow` | `{scope: "session" \| "always"}` | `200 {ok: true}`; `400` for another scope; `409` when it was already answered. `"session"` is that session, secret and origin until the bridge restarts. `"always"` adds the origin to the secret's `previewOrigins`. |
| `POST /api/secrets/uses/:id/deny` | none | `200 {ok: true}` or `409`. The same session is refused there without a card for 10 minutes. |
| `PUT /api/secrets/:NAME/origins` | `{cwd, origins: [string]}` | `200 {ok: true, previewOrigins: [string]}`, replacing the list; `404` when the secret is not set; `400` naming the first entry that is not a site. An entry is an exact origin, or `https://*.example.com` for every subdomain of a name with at least two labels (not that name itself). At most 50. |

Three more are the `preview` server's own, not a client's:
`POST /api/secrets/preview/armed` `{cwd}` → `200 {values: {NAME: value}}`, what it must
redact: every secret of the project that has been typed into the preview or has a site;
`POST /api/secrets/preview/resolve` `{cwd, sessionId, name, origin}` → `200 {value}`,
`404 {error, code: "missing"}`, or `403 {error, code}` with `code` `"ask"` (the user can
still allow it), `"denied"`, `"origin"` or `"value"`; and `POST /api/secrets/preview/ask`,
the same body and `field`, held open → `200 {allowed: true}` or `200 {denied: true, reason}`.

### What the transcript shows

A Bash `tool_use` keeps the command the model wrote, `$NAME` and all. The hook's
rewrite is recorded beside it, as
`'<node>' '<bridge>/secret-exec.js' NAME -- '<the command>'`. Neither carries a value.
**A permission ask for a wrapped command arrives unwrapped**: `input.command` is the
command that runs inside the wrapper, and a `secretNames` array (present only then)
says which secrets it gets. An `updatedInput.command` sent back with the answer is
re-wrapped by the bridge.

## New projects

An agent asked by the user for a new project calls the **`create_project`** MCP tool:
a folder (and the folders above it), `git init`, optionally a GitHub repository, a few
seed files, and a **session started in it** with the agent's prompt as its first
message. That raises a **project ask**, a card listing every effect, and **nothing is
made until the user approves it**. The design is in `bridge/projects.js`; this is the
contract.

**The card is a consent guard, not a sandbox.** An agent with Bash can already `mkdir`
and `gh repo create`. What this guarantees is that *this tool* makes nothing, and
nothing public, without the user having seen exactly what.

**A client that shows asks should show these.** They arrive as `project-ask` /
`project-resolved`, sit on `runner.projectAsk` (without file text), on a board card's
`ask` with `ask.kind === "project"`, and in `GET /api/attention`. **Answer only with the
routes below.** `askFor` is always `"you"`: an orchestrator is never asked. Raised while
no client is watching, an ask is denied at once — unless a push endpoint is registered
(§*Push to a phone*), when it is held for `push.holdMinutes` with `holdUntil` set and
denied (`reason: "nobody answered the card in time"`) if nobody has answered by then.
**As with a tool ask, the deadline comes off** if a client is connected (or a phone's
`X-TGXCode-Viewer` lease is live) when it runs out: `holdUntil` becomes `null` on
`runner.projectAsk` (a `runner-status`, no new event), and the ask waits until it is answered.

The ask:

```json
{ "id": "Zx8…", "requestId": "Zx8…", "kind": "project", "tool": "project",
  "displayName": "New project", "sessionId": "<the asking session>",
  "createdBy": { "sessionId": "<the asking session>", "title": "Orchestrator" },
  "path": "/home/me/Projects/Teach/photosynthesis",
  "creates": ["/home/me/Projects/Teach", "/home/me/Projects/Teach/photosynthesis"],
  "existing": "none", "nested": null, "git": true, "branch": "main",
  "github": { "fullName": "me/photosynthesis", "visibility": "private", "description": null },
  "files": [{ "path": "CLAUDE.md", "bytes": 21, "content": "Teaching workspace.\n", "truncated": false }],
  "session": { "prompt": "/teach photosynthesis", "runtime": "claude", "model": null,
               "permissionMode": "auto", "title": "Teach: photosynthesis" },
  "askedAt": 1793220157720, "holdUntil": null, "busy": false, "remoteApprove": true }
```

| Field | Type | |
|---|---|---|
| `id` = `requestId` | string | Use it in the routes below. |
| `createdBy` | `{sessionId: string, title: string\|null}` | The session that asked. Show it on the card. |
| `path` | string | Absolute, resolved. Draw it in full. |
| `creates` | string[] | The folders mkdir will make, outermost first. Empty when `existing` is `"empty"`. |
| `existing` | `"none"` \| `"empty"` | Whether the folder is new or an empty one already there. |
| `nested` | string or null | The repository this would be inside. Only ever set when the agent passed `allowNested`; show it as a warning. |
| `git`, `branch` | bool, string | `git init -b <branch>`, and one commit `Initial commit` of the seed files when there are any. |
| `github` | `{fullName, visibility: "private"\|"public", description}` or null | The repository `gh repo create` will make, `origin` set, pushed when there is a commit. **Draw `public` prominently** — it is the one effect nobody can take back. |
| `files` | `[{path, bytes, content?, truncated?}]` | Seed files, relative paths. `content` (at most 4000 characters, `truncated` when cut) on the event and `GET /api/projects/asks`, **never on `runner.projectAsk`**. At most 20 files, 16 KiB each, 64 KiB in all. |
| `session` | `{prompt, runtime: "claude"\|"codex", model: string\|null, permissionMode, title: string\|null}` | The session that starts there. `prompt` may be a slash command or skill (`/teach …`); show it whole. `permissionMode` is never above the asking session's own, never `bypassPermissions`. |
| `holdUntil` | number or null | Epoch ms when an unanswered hold is denied. |
| `busy` | bool | Approved and being made. Draw it pending. |
| **`remoteApprove`** | bool | Whether a **remote** client may approve: false exactly when `github.visibility` is `"public"`. When false and you are remote, show Deny only and say it is approved at the desk. |

### `GET /api/projects/asks`

`{asks: [ask], autoApproveUnder: [string]}` — the open asks, **with file text**, and the
user's auto-approve folders. Open to remote callers.

### `POST /api/projects/asks/:id/approve`

No body. Makes it, then answers with what was made — the same object the tool gets:

```
{ ok: bool, path: string, repo: {fullName, url, visibility} | null, sessionId: string | null,
  steps: [{step: string, ok: bool, skipped?: bool, detail: string | null}] }
```

Steps, in order and stopping where noted: `check folder` (only when it fails: the path
is checked again, and a folder that has filled up or appeared since the card stops
everything, untouched), `create folder`, `write files` (when there are any; written
`wx`, never over a file), then either the publish steps of §*Publishing to GitHub*
(`git init`, `commit`, `create repository`, `push`) or `git init` and `commit`, and
last `start session`. **The session is started whenever the folder was made**, even
after a git or GitHub step failed, and `ok` is then false. **Nothing is ever deleted**
on a failure: what was made stays, and the steps say what that is.

| Refusal | When |
|---|---|
| `403 {error, remote: true}` | A **remote** caller, and the ask makes a **public** repository |
| `403 {error, remote: true}` | A remote caller, and the session's mode is one a phone cannot start (`modeRefusal`: `dontAsk`) |
| `409 {error}` | The ask was already answered, has gone, or is already being made |
| `429 {error}` | More than 8 sessions started in the last minute (the create limit) |

The new session is labelled `test` when the asking session is one, and is named
`session.title`. It is a session like any other: `GET /api/sessions/:id` 404s for a
few seconds, as after `POST /api/sessions`. Its **first row** is a bridge `system`
row, `{id: "project-created:<askId>", kind: "system", subtype: "project_created",
from: <asking sessionId>, fromTitle, text}`, laid in at the top from
`STATE_DIR/session-notes` like `worktree_setup`. The asking session gets one too, at
the point it was made: `subtype: "project_created"`, `to: <new sessionId>`, `isError`
when something failed.

### `POST /api/projects/asks/:id/deny`

No body → `200 {ok: true}`. `409` when it has gone or is being made. **Open to remote
callers**: refusing makes nothing. The agent is told not to ask again unless the user
says to.

### `POST /api/projects/ask` — the MCP tool's route, not a client's

`{sessionId, path, prompt, git?, branch?, github?, files?, allowNested?, runtime?,
model?, permissionMode?, title?}`. Local only. **Everything is checked before a card is
raised**, so a mistake is a sentence for the agent and never a card:

| Refusal | When |
|---|---|
| `400` | No `prompt` or `sessionId`; a relative path, or one with a `.` or `..` segment; a folder name with a leading `-` or `.`, or `<>:"\|?*`; a bad seed file (absolute, `..`, into `.git`, listed twice, a file and a folder, over the caps); a bad branch or model; an unknown runtime; `github` with `git: false`; `visibility` other than `private`/`public`; a repository name GitHub refuses; gh not logged in; an owner that is not the gh account or one of its organisations; a mode above the asking session's own, or `bypassPermissions` |
| `403` | Outside the allowed roots, or an existing folder on the way that resolves (symlinks followed) outside them |
| `409` | The path exists and is not an empty folder, is a link, or has a file on the way; it is an allowed root itself; it is inside another repository without `allowNested`; `github` with a nested path; `owner/name` already exists on GitHub |
| `429` | The create limit is used up |

Then: under `projects.autoApproveUnder` (no GitHub, not nested) it is made at once and
answered `{approved: true, auto: true, …the approve object}`; with nobody watching and
no hold, `200 {denied: true, reason}`; otherwise held open until the card is settled:
the approve object plus `approved: true`, or `{denied: true, reason}`. A tool that hangs
up withdraws the card (`project-resolved`, `cancelled`).

### `GET /api/projects/check?path=&allowNested=1`

The path rules alone, touching nothing: `{path, problem: string|null, status, creates,
existing, nested}`. Local only.

### `POST /api/projects/new` — a person's, from the phone or the desk

`{path, git?}` → `{ok, path, steps, repo: null, sessionId: null}`. The phone's Start a
session › New project: a person names the folder and taps Start, so there is **no
card** and no agent — the tap is the approval. It makes the folder (and any missing
ones above it) and, unless `git: false`, runs `git init -b main`. No GitHub, no seed
files, and no session: the client starts that next with `POST /api/sessions`, under
every rule that route applies.

The path rules are `GET /api/projects/check`'s, with no `allowNested`: inside the
allowed roots after realpath, new or an empty folder, not an allowed root itself, no
`.`/`..` segment, and not inside another repository. A problem is `{error, path}` with
check's status (`400`, `403` or `409`). `steps` is `create`'s list (`create folder`,
`git init`); a `git init` failure is still `200`, because the folder exists and a retry
could not make it again — read `ok` and `steps`. `409` with `error` when nothing could
be made, including a second create of the same path already running.

**Open to a phone**, unlike `POST /api/fs/mkdir`, unless **`projects.fromPhone`** is
`false` (default `true`): then a remote caller gets `403` with `remote: true` and a
sentence pointing at Settings › New projects. The desk is never gated by it. It is
user-only with the rest of `projects`, and `PUT /api/prefs` is refused remotely, so a
phone cannot switch it back on.

The desktop's Start a session › Browse › **New folder** calls it too, with
`git: true`, when its *Set up git* box is ticked; the box is ticked by default and
locked off when `GET /api/github/repo-state?cwd=<browsed folder>` says `isGit` or
`insideOther`, because this route would refuse a folder inside a repository. Unticked,
it calls `POST /api/fs/mkdir` as before, which is the one that may make a subfolder
inside a repository. Neither route changed.

## Push to a phone

The bridge can POST to a phone when something wants you, so a client does not have to
hold `/api/events` open (or poll) to hear about an ask. Opt-in: nothing is pushed
until an endpoint is registered. No Firebase. Two kinds of endpoint:

- **`ntfy`** — a topic URL on ntfy.sh or a self-hosted ntfy server. Any device
  subscribed to the topic shows the push (the ntfy app, on Android or iPhone). Set up
  at the desk in Settings › Push.
- **`unifiedpush`** — an endpoint the Android app got from its UnifiedPush
  distributor. The app registers it itself; see *Registering the Android app* below.

**What is pushed:** a notification row (`GET /api/notifications`) that is `loud` —
every ask (`permission`, `plan`, `question`), a `failed` or `stalled` turn, a
`finished` turn only past 30 seconds, and PR autopilot giving up (`autopilot-stopped`)
— plus a decision an orchestrator's brief newly puts to you, and each wake PR
autopilot queues (`autopilot-wake`) — and every `requested` row (§*Requested
notifications*), which ignores the categories and the other kind switches. Not: peer messages, handoffs, subagents finishing, an ask from a worker
its orchestrator answers, or anything about a test session. Each kind can be switched
off (`push.asks`, `push.failed`, `push.finished`, `push.decisions`, `push.other`,
`push.requested` in `GET /api/prefs`). One push per ask; at most 20 a minute per endpoint.

**The settings** are the `push` section of `GET /api/prefs` (user-only, written with
`PUT /api/prefs`, which is refused to a remote caller):

| Key | Type | |
|---|---|---|
| `content` | `"minimal"` \| `"titles"` \| `"full"`, default `"minimal"` | how much a push says; see the payload below |
| `holdWhen` | `"endpoint"` \| `"always"` \| `"never"`, default `"endpoint"` | when an ask with nobody attached is held rather than denied at once: while an endpoint is registered (and asks are pushed), always, or never (the behaviour before push) |
| `holdMinutes` | integer 1–120, default 10 | how long it is held; the ask's `holdUntil` |
| `asks`, `failed`, `finished`, `decisions`, `other` | bool, default true | which kinds are pushed. `other` covers `pr` (PR autopilot) and any kind added later |
| `requested` | bool, default true | requested notifications (§*Requested notifications*). Independent of the five above: with all of them off, a requested one is still pushed |

### `GET /api/push`

```
{ endpoints: [Endpoint],
  settings: { content, holdMinutes, holdWhen,
              kinds: { asks, failed, finished, decisions, other, requested } },
  active: boolean }
```

`Endpoint`:

| Field | Type |
|---|---|
| `id` | string (uuid) — what the routes below take |
| `type` | `"ntfy"` \| `"unifiedpush"` |
| `label` | string or null |
| `url` | string. **Masked for a remote caller** — `https://host/…` and the last four characters — because an ntfy topic URL is the right to read the topic. Whole for a local one |
| `instance` | string or null — the registering client's own id; see below |
| `hasToken`, `hasKeys` | bool. The token itself is never returned |
| `addedAt` | number, epoch ms |
| `addedBy` | `"local"` \| `"remote"` |
| `health` | `{lastOkAt: number\|null, lastError: string\|null, lastErrorAt: number\|null, failures: number, retryAt: number\|null, gone: boolean}` — **in memory, per bridge**: empty after a restart. `retryAt` is set while the endpoint backs off after a failure (30 s doubling to 30 min, or the server's `Retry-After` on a 429); pushes that arrive meanwhile are dropped, not queued. `gone` means a UnifiedPush endpoint answered 404 or 410 (unregistered): nothing is sent to it again until it is re-registered or tested |

`active` is false on a development bridge started without `TGXCODE_PUSH_ON_DEV=1`,
which pushes nothing (and, with it, pushes only test sessions).

### `POST /api/push/endpoints`

```
{ type?: "ntfy" | "unifiedpush",        // default "ntfy"
  url: string,                          // ≤ 2048, http(s), no user:password in it
  label?: string | null,                // ≤ 80, clipped
  instance?: string | null,             // ≤ 128
  token?: string | null,                // ntfy access token, sent as Authorization: Bearer
  keys?: { p256dh: string, auth: string } | null }   // unifiedpush only, base64url
```

`201 {endpoint: Endpoint, replaced: false}`, or **`200 {endpoint, replaced: true}`**
when it replaced an existing entry — one with the same `instance`, or the same `url`.
The replaced entry keeps its `id`. **`400 {error}`** names the field that is wrong;
**`409`** when 8 endpoints are already registered.

**A remote caller may register only `https:` on a public host name**: not an IP
address, not `localhost`, not a name ending `.local`, `.localhost`, `.internal`,
`.lan` or `.home.arpa`, and with a dot in it. And every POST to an endpoint a remote
caller registered goes through a DNS check that refuses a loopback, private,
link-local, CGNAT or multicast address — so a name that resolved publicly when it was
registered and privately now fails (`health.lastError` says so) rather than reaching
this machine. A local caller may register anything, a LAN ntfy included.

### `DELETE /api/push/endpoints/:id`

`200 {ok: true}`, or `404`. Open to a remote caller.

### `POST /api/push/endpoints/:id/test`

Sends a test push now, whatever the endpoint's backoff or `gone` says, and waits for
the answer (up to 10 s): `200 {ok: boolean, status: number|null, error: string|null}`.
`status` is the push server's HTTP status; `error` is `"HTTP 500"`, a socket error
code (`"ECONNREFUSED"`), `"timed out"`, or the private-address refusal. `429` for a
second test of the same endpoint within 5 seconds; `404` for no such endpoint. A
successful test clears `gone`.

### What a push carries

**UnifiedPush** — a `POST` with `TTL: 3600` and `Urgency: high` for asks, decisions and
requested notifications (`normal` otherwise). The body is this JSON, **encrypted** with RFC 8291 (`aes128gcm`,
`Content-Encoding: aes128gcm`, one record of `rs` 4096) when the app registered `keys`,
and plain `application/json` when it did not:

```
{ v: 1,
  kind: "ask" | "failed" | "finished" | "decision" | "pr" | "requested" | "test" | string,
  event: "permission" | "plan" | "question" | "failed" | "stalled" | "finished"
         | "decision" | "pr-wake" | "autopilot-stopped" | "budget" | "external"
         | "requested" | "test" | string,
  sessionId: string | null,           // null only for a test
  requestId: string | null,           // an ask's, for POST /api/sessions/:id/permission
  notificationId: string | null,      // the History row's id, for a push filed from a row
  title: string,                      // a fixed headline, below
  body: string | null,                // null at "minimal"
  session?: { title: string|null, project: string|null },   // "titles" and "full" only
  requested?: { title: string|null, message: string|null }, // kind "requested" only; see below
  at: number,                         // epoch ms, when it was sent
  holdUntil: number | null }          // an ask's deadline; see the ask shape
```

`kind` is what to do with it (an `ask` wants an answer; anything else is news);
`event` is which notification row it came from. **Treat an unknown `kind` as news**:
other features add their own (a pull request's, for one).

The headline is fixed per `event`, ASCII, and says nothing about the session:
`Approval waiting`, `A plan to approve`, `A question for you`, `A turn failed`,
`A turn may be stuck`, `A turn finished`, `A decision is needed`,
`A PR needs attention` (`pr-wake`), `Auto-fix stopped on a PR` (`autopilot-stopped`),
`A budget was spent` (`budget`, sent as `kind: "failed"` and gated by the `failed`
setting), `TGXCode notification` (`external`, from `POST /api/notify`, gated by `other`),
`Requested notification` (`requested`, gated by `requested` alone),
`TGXCode test notification`. A `pr` push's `sessionId` is the session autopilot woke;
at `full` its summary is the PR key and the reasons (`owner/repo#12: checks failed`).

| `content` | adds |
|---|---|
| `minimal` | nothing: kind, event, ids, headline, times |
| `titles` | `session: {title, project}`, and `body` = "title · project" |
| `full` | and a second line in `body`: the notification row's one-line `summary` (≤ 200 characters — for an ask, the tool and the first line of its command; for a failure, the error). Never transcript text |

**A `requested` push** carries `requested: {title, message}`, the agent's own words:
`title` from `titles` up, `message` at `full`, null below. Its `body` is those lines,
then "session title · project". **An encrypted UnifiedPush endpoint (one registered
with `keys`) always gets a requested push at `full`**, whatever `content` says: the
content level exists because an ntfy topic can be read by anyone who knows its name,
and an encrypted push cannot be read by anyone but the phone. Every other endpoint gets
it at the configured level, because who wrote the text does not change who can read
the topic. So the Android app, registered with keys, always has the title and message.

**ntfy** — a `POST` to the topic URL with `Title:` (the headline), `Tags: tgxcode,<kind>`
(`tgxcode,requested,bell` for a requested one, which ntfy shows as 🔔),
`Priority: 5` for a requested one, `4` for asks and decisions and `3` otherwise, and
`Authorization: Bearer` when a token was given. The body is plain text: `body` above, or at `minimal`
`Session <first 8 of sessionId>`.

**There are no action buttons**, and a client should not expect any. An ntfy `http`
action has to carry the bridge's URL and a credential, which the push server stores
and hands to every subscriber of the topic. Allow is never safe to put there; an
ask-scoped, single-use *deny* would be, and may come later. See docs/remote.md
§*Push to a phone*. Answer from the app, with `POST /api/sessions/:id/permission`.

### Registering the Android app

The app is a UnifiedPush application (the `org.unifiedpush.android:connector`
library; a distributor such as the ntfy app does the delivery). The steps:

1. **Register with the distributor** as usual. The connector calls
   `onNewEndpoint(endpoint)` with a `PushEndpoint`: its `url`, and its `pubKeySet`
   (`pubKey` — the P-256 public key, uncompressed, base64url — and `auth`, 16 bytes
   base64url). Those two keys are the Web Push keys of RFC 8291; the connector holds
   the private half and decrypts for you.
2. **Register with the bridge**:
   ```
   POST /api/push/endpoints
   { "type": "unifiedpush",
     "url": "<endpoint.url>",
     "instance": "<a stable id for this install>",
     "label": "<the device's name>",
     "keys": { "p256dh": "<pubKeySet.pubKey>", "auth": "<pubKeySet.auth>" } }
   ```
   with the usual token and `X-TGXCode-Client: 1`. Keep the returned `endpoint.id`.
   **`instance` is the install's own stable id** — generate a UUID once and store it.
   It is what makes re-registering idempotent: the same `instance` replaces the entry
   (same `id`, `200 {replaced: true}`) instead of adding a second one, so call this
   again on **every** `onNewEndpoint`, including the ones a distributor sends when it
   rotates the URL, and after re-pairing with a new token.
   The distributor's URL must be `https:` on a public host (`400` otherwise; see
   above). A distributor on the LAN has to be registered from the desk instead.
3. **On `onUnregistered`**, or when the user turns push off in the app:
   `DELETE /api/push/endpoints/<id>`.
4. **On `onMessage(message)`** the connector hands you the decrypted bytes: the JSON
   above. For `kind: "ask"`, fetch `GET /api/sessions/<sessionId>` and draw
   `runner.pendingPermission` (it may already be answered — then there is none, and
   the notification should be dropped). Show `holdUntil` if it is set. For
   `kind: "requested"`, post to the **Requested notifications** channel
   (§*Requested notifications* › *Showing one, on any client*). Anything else
   is a notification to tap through to the session (`sessionId` null for a test).
5. **Optionally confirm** with `POST /api/push/endpoints/<id>/test`, which comes back
   through the same path within seconds.

Once registered, the app no longer needs the foreground service that held
`/api/events` open to be counted as a viewer: with an endpoint registered, an ask
raised while nobody is attached is **held** (`holdUntil`, 10 minutes by default) rather
than denied, and the push is how the phone hears of it. Polling with
`X-TGXCode-Viewer` while the app is in the foreground still counts as watching, and
takes the deadline off any held ask.

## Phone installs

APKs an agent built on this machine, waiting for the phone to install them. The
phone client downloads the APK from the bridge and installs it itself with
Android's PackageInstaller, so nothing on the phone needs USB or wireless
debugging. An agent files one with the `install_on_phone` MCP tool, which calls
`POST /api/phone-installs` below; the store's rules are in
`bridge/phone-installs.js`'s header.

**A record is a queue entry, not a command.** The bridge never reaches out to a
phone. It files a `pending` record and broadcasts it as `phone_install`. **Any
connected phone client may pick up a pending install**, whether it is connected
now or connects later: on connect, read `GET /api/phone-installs` for anything
`pending`. A phone claims a record by posting `downloading`, and the first phone to
do so wins (see *the claim* below).

The record, on every route and in the event:

| Field | Type |
|---|---|
| `id` | string — a UUID |
| `fileName` | string — the base name of the path the agent gave, e.g. `"app-debug.apk"` |
| `size` | number — bytes |
| `sha256` | string — lowercase hex, of the stored copy, which is exactly what `…/apk` serves |
| `label` | string — what to show; defaults to `fileName`. Never null |
| `sessionId` | string or null — the session that filed it |
| `createdAt`, `updatedAt` | numbers — epoch ms |
| `state` | string — one of `pending`, `downloading`, `installing`, `needs_action`, `installed`, `failed`, `cancelled` |
| `message` | string or null — whatever the last status post said, or why it was cancelled. Replaced, not appended, on every status post |
| `packageName`, `versionName` | strings or null — reported by the phone. Kept when a later post leaves them out |
| `progress` | `{bytes: number, total: number or null}` or null — the last download progress the phone reported. Only ever non-null while `state` is `downloading`; cleared by any other state, a release and a retry |
| `stalled` | boolean — **computed when served, never stored**: `true` when `state` is `downloading` or `installing` and `updatedAt` is more than 90 seconds old. `needs_action` never stalls (it waits on a person, not the phone) |
| `attempts` | number — how many times a phone has claimed it (moved it into `downloading` from any other state) since it was filed **or last retried**: `…/retry` resets it to `0`. A progress heartbeat is not a claim. Records filed before this field existed read `1` if claimed, else `0` |

The states:

| `state` | Meaning | Set by |
|---|---|---|
| `pending` | filed; nobody has claimed it | the bridge only — a client may not post it |
| `downloading` | a phone is fetching the APK | the phone |
| `installing` | the phone handed it to PackageInstaller | the phone |
| `needs_action` | Android is waiting on the person holding the phone (the install prompt, or the "install unknown apps" permission) | the phone |
| `installed` | done. **Final**: nothing leaves it, and only a repeat `installed` is accepted | the phone |
| `failed` | the phone gave up, or it stalled on its third attempt; `message` says why. **Not final**: the phone may move it on to any state it posts (`downloading` only while the APK is stored — see the table below), and the desk's `…/retry` re-queues it | the phone, or the stall release |
| `cancelled` | taken back at the desk, or expired, or the phone gave it up. **Final to the phone, with two exceptions**: it still accepts `installed` (a cancel that crossed an install already done) and a repeat `cancelled`. The desk, or any client, can `…/retry` it while the APK is stored | `…/cancel`, the 24h expiry, or the phone |

#### The transitions, as the bridge enforces them

`POST …/status` is **permissive**: it is a report of what the phone did, so apart from the
three rules marked ⛔ the bridge accepts any client state from any live state, and it does
**not** check that the move makes sense (`pending` → `installing` with no download, or
`needs_action` → `downloading`, goes through). **Rows are the record's current `state`,
columns the `state` posted.** `✓` = `200` with the updated record; a number = refused as
shown. `pending` can never be posted (`400 {error}`, as can any word that is not a state).

| now ↓ / posted → | `downloading` | `installing` | `needs_action` | `installed` | `failed` | `cancelled` |
|---|---|---|---|---|---|---|
| **`pending`** | ✓ claim · ⑴ | ✓ | ✓ | ✓ | ✓ | ✓ |
| **`downloading`** | ✓ heartbeat if you are the claimant · ⑴ | ✓ | ✓ | ✓ | ✓ releases the claim | ✓ |
| **`installing`** | ✓ a **new claim**, attempts +1 · ⑴ | ✓ | ✓ | ✓ | ✓ releases the claim | ✓ |
| **`needs_action`** | ✓ a new claim, attempts +1 · ⑴ | ✓ | ✓ | ✓ | ✓ | ✓ |
| **`failed`** | ✓ a new claim, attempts +1 · **⑴ ⛔ `409` once the APK is gone** | ✓ **even with the APK gone** | ✓ | ✓ | ✓ | ✓ |
| **`cancelled`** | ⛔ `409 {error: "this install was cancelled"}` | ⛔ `409` same | ⛔ `409` same | ✓ the APK is dropped | ⛔ `409` same | ✓ a repeat; replaces `message` |
| **`installed`** | ⛔ `409 {error: "this install already finished"}` | ⛔ `409` same | ⛔ `409` same | ✓ a repeat; replaces `message`, keeps `packageName`/`versionName` | ⛔ `409` same | ⛔ `409` same |

⑴ **`downloading` has two extra checks, in this order**: the APK must still be stored
(`409 {error: "the APK is no longer stored here"}`), and, if the record is claimed and the
request's `X-TGXCode-Viewer` differs from the claimant's, `409 {error: "another phone is
already installing this"}` (no viewer header: no claim check either way). These are the
**only** checks a post makes about the APK or the claimant: **`installing`, `needs_action`,
`installed`, `failed` and `cancelled` are accepted from any phone, claimant or not, with
or without the APK still on the bridge.** The claim is a lock on `downloading` alone.

What follows from the table, and what a client may rely on:

- **`cancelled` accepts only `installed`** (and a repeat of `cancelled`). A phone that
  cancelled, or was cancelled at the desk, and then wants to try again cannot post
  `downloading`, `installing` or `failed`: it **calls `POST …/retry`** (open to remote
  callers), which moves the record to `pending`, and then claims it. The `409`
  deliberately does not tell a phone that already has the APK on disk to keep going: the
  desk said stop. An `installed` post is the exception because it is a fact about the
  phone, not a request.
- **`installed` is always accepted** — from every state, including `cancelled` — and is the
  one report that is never refused for the record's state, so a phone that finished while a
  cancel was crossing it corrects the record rather than being told it was wrong.
- **`attempts` counts claims, which are `downloading` entered from any other state.**
  `installing` never raises it, whatever it came from. So a phone that **retries from its
  own cached copy** — `failed` → `installing` again without downloading — does **not** raise
  `attempts`, and `attempts` is not the number of installs tried. It is also the only counter
  the bridge's give-up rule reads (below), and that rule fires only on **silence**, so a
  phone looping `installing` → `failed` → `installing` while it keeps reporting is never
  given up on by the bridge: **its own retry limit is the client's to keep.** The desk's `…/retry` (and only it) resets `attempts` to `0`.
- **`failed` → `installing` is accepted after the 24h expiry**, with the APK deleted from
  the bridge, because the bridge cannot tell a phone that still holds the file from one
  that does not, and refusing would leave the record claiming the phone had given up on a
  build it is installing. (`downloading` is refused there, since it needs the stored file.)
  The record then moves on exactly as any `installing` one does: `installed` or `failed`
  from the phone, or, if it goes quiet for 3 minutes, **released to `pending`** (or
  `failed` on the third claim) — a `pending` record whose APK is gone, which nothing can
  claim (`downloading` is `409`, `…/retry` is `410`) and which the next hourly sweep
  cancels as `Expired`. A client should therefore treat `installing`-after-`failed` as
  "I have the bytes locally", keep reporting while it works, and expect no help from the
  bridge if it stops.
- **The bridge's own moves**, with the clock they run on:

| Bridge action | From | To | Notes |
|---|---|---|---|
| `…/cancel` (desk only; remote `403`) | `pending`, `downloading`, `installing`, `needs_action`, `failed` | `cancelled` | `message` is cleared to `null`, the claim and `progress` are cleared, the APK **stays** until the sweep. From `cancelled`: `200`, a no-op. From `installed`: `409 {error: "this install already finished"}` |
| `…/retry` (any client) | `downloading`, `installing`, `needs_action`, `failed`, `cancelled` | `pending` | `attempts` → `0`; claim, `progress`, `message` cleared. From `pending`: `200`, no event. From `installed`: `409`. **`410` first, for every other state — including `pending` — when the APK is no longer stored** |
| stall release (every 15s; quiet ≥ 3 min) | `downloading`, `installing` | `pending`, or `failed` if `attempts ≥ 3` | `message` says which. `needs_action` never stalls |
| 24h expiry sweep (startup, then hourly, so up to an hour late) | `pending`, `downloading`, `installing` | `cancelled` | `message` `"Expired: no phone installed it within 24 hours"`. Every state's APK is deleted. `needs_action`, `failed`, `installed`, `cancelled` keep their state |
| 50-record cap | any | *gone* | the oldest records leave when a newer one is filed, whatever their state; their APKs go with them |

- **A phone cannot delete a record, and nobody can.** There is no `DELETE
  /api/phone-installs/…` and no status that removes one. A record leaves only by the
  50-record cap (oldest first, while newer ones are filed), so a finished or failed row
  stays in `GET /api/phone-installs` until that happens. The list returns only the **newest
  20**, so rows 21–50 are reachable by id alone (`GET …/:id`); a client that hides a
  finished row has to remember that itself, keyed on `id`. A phone that wants a tidy list
  hides finished rows locally; the bridge will not.

**Stalls.** A phone that claims a record and then goes away — the app killed, the
network lost — never says so. So the bridge checks every 15 seconds: a `downloading`
or `installing` record whose `updatedAt` is more than 90 seconds old reads
`stalled: true` (broadcast once as it turns), and one with **no update for 3
minutes** is released: back to `pending`, the claim and `progress` cleared, `message`
`"Phone stopped responding; queued again"`, broadcast. A connected phone then picks
it up again through its normal catch-up (a `pending` record, from the event or from
the list). Releases are bounded by `attempts`: when the record goes quiet on its
**third** claim (`attempts >= 3`) it becomes `failed` instead, `message`
`"Phone stopped responding 3 times; giving up. Retry it from TGXCode"`. A phone
that is still working keeps its claim by posting progress heartbeats (below); one
that comes back after being released simply claims it again with `downloading`.

**The APK is copied when the record is filed**, to
`~/.local/share/tgxcode/phone-installs/<id>.apk`, so a rebuild cannot change it
under a download and `sha256` always describes what is served.

**Retention.** The stored APK is deleted as soon as a record reaches `installed`, and
in any case 24 hours after `createdAt`. A `cancelled` record keeps its file until
then so `…/retry` can undo the cancel, but `…/apk` answers `410` for it as if it were
gone. At that point a record
still `pending`, `downloading` or `installing` becomes `cancelled` with `message`
`"Expired: no phone installed it within 24 hours"`; one in `needs_action` keeps its
state (the phone already has the APK and can still report `installed`), and one in
`failed` stays `failed`. The records themselves are kept — the newest 50, per
bridge port — and survive a bridge restart. The sweep runs at startup and hourly.

### `GET /api/phone-installs`

`200 {installs: [record…]}` — the newest 20, **newest first**, finished ones
included. Open to remote callers.

### `GET /api/phone-installs/:id`

`200` the record, or `404 {error}`. Open to remote callers.

### `GET /api/phone-installs/:id/apk`

The APK. Open to remote callers, token-authenticated like every other route.

- `200` with `Content-Type: application/vnd.android.package-archive`,
  `Content-Length`, `Content-Disposition: attachment; filename="<fileName>"`,
  `ETag: "<sha256>"` (quotes included, as HTTP requires), `X-SHA256: <sha256>`
  (bare hex) and `Accept-Ranges: bytes`. Verify the sha256 before installing.
- **`Range: bytes=a-b`** (one range; `a-` and `-n` work too) gets `206` with
  `Content-Range`. A range past the end gets `416`. A multi-range request gets the
  whole file. `If-Range: "<sha256>"` is honoured; a different value gets the whole
  file with `200`.
- `If-None-Match: "<sha256>"` gets `304`.
- `404 {error}` for an unknown id. **`410 {error, state}`** when the record exists
  but its APK has been deleted (installed, or past 24h) **or the record is
  `cancelled`** — stop retrying.

### `POST /api/phone-installs/:id/status`

Body `{state: string, message?: string, packageName?: string, versionName?: string,
progress?: {bytes: number, total?: number}}`. Open to remote callers; needs
`X-TGXCode-Client: 1` like every write. `200` the updated record, which is also
broadcast as `phone_install` (heartbeats throttled — below).

- `state` must be one of `downloading`, `installing`, `needs_action`, `installed`,
  `failed`, `cancelled` — else `400 {error}`. `pending` is refused.
- `message` is trimmed and capped at 1000 characters; `packageName` at 256,
  `versionName` at 128.
- **`progress`** is read only with `state: "downloading"` (ignored otherwise, and any
  other state clears it). `bytes` must be a number `>= 0`, else `400 {error}`;
  `total` defaults to the record's `size` when absent or null, and `bytes` is
  clamped to it.
- **A progress heartbeat.** A `downloading` posted onto a record that is already
  `downloading` (by its claimant, or by a client with no viewer id) is a heartbeat:
  it **always** refreshes `updatedAt` — which is what keeps the record from stalling
  and being released — and updates `progress` (and `message`, if given; a heartbeat
  without them keeps the previous ones). It is written and broadcast **at most once
  per second per record**; a heartbeat inside that second still gets `200` with the
  up-to-date record, but no event. Post one at least every 30 seconds while a
  download is running, and keep posting through a slow `installing` step by
  re-posting `installing` (a state post that is not a heartbeat is never throttled).
- **The claim.** If the request carries `X-TGXCode-Viewer: <id>` (the same id as in
  §*Polling counts as watching only if you say so*), the first `downloading` records
  that id as the claimant, and a `downloading` from a **different** viewer id gets
  `409 {error: "another phone is already installing this"}` — leave the record
  alone. The claimant may re-post `downloading` freely. A post with no viewer
  header can neither claim nor be refused. Posting `failed` releases the claim, as
  do the stall release, `…/cancel` and `…/retry`. Each claim (entering
  `downloading` from another state) adds one to `attempts`. The claim is not on the
  wire; the `409` is how a phone learns it is not the one.
- `409 {error}` for: anything but `installed` after `installed`; anything but
  `installed` or `cancelled` after `cancelled` (a cancel that crossed an install
  already done on the phone is corrected by posting `installed`); `downloading` when the
  APK is no longer stored; and `downloading` from a different viewer than the
  claimant. The complete matrix is §*The transitions, as the bridge enforces them*.
- `404 {error}` for an unknown id.

### `POST /api/phone-installs`

Body `{path: string, label?: string, sessionId?: string}`. **Refused to remote
callers** (`403 {"error": "an APK can only be filed for the phone from the machine
it was built on", "remote": true}`): it names a file on this machine and makes it
downloadable wherever the token reaches. `path` is an absolute path to a regular
file ending in `.apk` that starts with a zip header (`PK\x03\x04`); it is **not**
limited to `TGXCODE_ROOTS`. `label` is capped at 200 characters.

`201` the new record, broadcast as `phone_install`. `400 {error}` for a missing or
relative path, a name not ending in `.apk`, a directory, or a file that is not a
zip; `404 {error}` when nothing is at `path`; `413 {error}` over 1GB.

### `POST /api/phone-installs/:id/cancel`

No body. Sets `cancelled`, clears `message` to `null`, the claim and `progress`; `200`
the record (also broadcast). **The APK is not deleted**: it is kept until the 24h sweep (so
`…/retry` can undo the cancel), while `…/apk` answers `410` for it. Cancelling a cancelled
record is a no-op `200`; an `installed` one is `409 {error}`. **Refused to remote
callers** (`403 … "remote": true`); a phone that wants to give one up posts `cancelled`
or `failed` to `…/status` instead.

### `POST /api/phone-installs/:id/retry`

No body. **Open to remote callers**; needs `X-TGXCode-Client: 1` like every write.
Puts the record back in the queue: a `downloading`, `installing`, `failed`,
`needs_action` or `cancelled` record becomes `pending`, with the claim, `progress`
and `message` cleared and `attempts` reset to `0`. `200` the record, broadcast as
`phone_install` — which is how a connected phone hears there is something to pick
up. A `pending` record is a no-op `200` (no event).

- `404 {error}` for an unknown id.
- `409 {error}` for an `installed` record.
- `410 {error}` when the APK is no longer stored (past 24h, or evicted) — build it
  and file it again.

### The `install_on_phone` MCP tool

Every session the bridge starts has it: `{apk_path: string, label?: string}`. A
relative `apk_path` is resolved against the session's working directory. It files
the APK with the session's id, then polls `GET /api/phone-installs/:id` for up to
90 seconds and returns once the record is `installed`, `failed`, `needs_action` or
`cancelled` — or, after 90 seconds, says it is still queued (it stays so for 24h),
still in progress, or **stalled** when the record reads `stalled: true`.
A phone client sees nothing different about these records.

### The `phone_install_status` MCP tool

Every session has it too, auto-approved (it only reads): `{id?: string}`. With an
`id` it reads `GET /api/phone-installs/:id`; without one it reads
`GET /api/phone-installs` and reports the newest record whose `sessionId` is the
calling session. It says where the install got to in the same words
`install_on_phone` uses, plus progress, `stalled`, `attempts` and how long ago it
was filed and last updated. An error result when there is no such id, or the
session has filed nothing in the newest 20.

## An agent driving the preview

When `preview.agentControl` is on, an agent can drive the browser preview in the
desktop window with Playwright while the user watches. Three pieces, of which only
the last two are the bridge's:

- **The endpoint is the desktop shell's** (`app/preview-cdp.js`), on loopback on the
  machine the window runs on: a Chrome DevTools Protocol endpoint built on each
  preview guest's own debugger, which lists the preview's pages and nothing else. Its
  URL is `http://127.0.0.1:<port>/<token>`, with a fresh random token each time it
  starts; it refuses any request with an `Origin` header or a non-loopback `Host`.
- **The window registers that URL** with `POST /api/preview/agent`, and the bridge
  keeps it in `preview-agent-<bridge port>.json` in its state directory, mode `0600`.
- **Each session's `preview` MCP server** (`bridge/preview-mcp.js`) is Playwright MCP
  (`npx -y @playwright/mcp@latest`) pointed at a relay of its own, which reads that
  file on every connection. Its tools are Playwright MCP's (`browser_snapshot`,
  `browser_click`, `browser_type`, `browser_navigate`, `browser_take_screenshot`, …),
  named `mcp__preview__*`, and one of ours, `browser_fill_secret` (§*Typing a secret into
  the preview*). `browser_tabs` is partly ours too (§*An agent's tabs*). The relay asks the bridge what to redact on every connection, and refuses
  the connection when it cannot.
- **Password fields are masked for the agent**, whoever filled them: a filled one reads
  `[password]` in a snapshot, and its value is replaced with that in the console, network
  and script results when it is at least 8 characters and not only letters. The design is
  in `bridge/preview-passwords.js`. No route carries any of this.

Every route below is **local-only** (403 to a remote caller). A phone has nothing to
do here: it neither hosts the preview nor answers `preview-open`.

**Which sites.** Local pages (`localhost`, `127.0.0.1`, `[::1]`) are always allowed.
Any other origin needs the user's yes, asked in the preview: *Allow once* (until the
app quits), *Always allow* (saved to `preview.agentOrigins`) or *Deny* (refused
without asking again for 10 minutes). An ask never times out; it ends on an answer,
or when every session that asked has stopped. Two requests for one origin are one
ask. A top-level `Page.navigate` (`browser_navigate`), or a link click, form, popup
or server redirect on a page an agent is driving, to an origin not yet approved is
refused at once and raises the ask. The refusals an agent reads, exactly:

- `Navigation to <url> blocked: <host> is not approved for agent control in the TGXCode preview. The user has been asked to approve it, and the prompt stays open until they answer — wait for their answer and retry, or call open_in_preview with the URL, which waits for the decision.`
- `Navigation to <url> blocked: the user denied <host> for agent control.`

With no agent connected, a guest behaves as it always has: a link off an approved
site goes to the system browser, and a redirect is left alone.

### An agent's tabs

Every page the preview holds is a tab to the agent, the ones the user opened included,
and the tabs on the preview's strip are the same pages. `browser_tabs`:

| `action` | What it does |
|---|---|
| `list` | Playwright's own. With no page open it is a plain result, `No pages are open in the preview. Open one with open_in_preview.`; every other tool that needs a page answers that sentence as an error. |
| `select` | Playwright's own. It does not change the page the user is looking at. |
| `new` | `{url: string}`, required. The same `POST /api/preview/open` as `open_in_preview`, so the same approval, and then the page is selected. An error without a `url`, or with an `isolatedContext` other than `"default"`. |
| `close` | Always an error: the user closes pages. |

A page an agent could open for itself does not exist: `Target.createTarget` is refused by
the shell, and `new` does not use it.

When a page has closed since the agent's last call, by the user or because the window
reloaded, the next result of any tool ends with a text block that starts `Closed in the
preview since your last call:` and lists where each page was.

**Which tab an address opens in**, for `open_in_preview` and `new`:

- A local port has one tab. Another path on it navigates that tab.
- On any other site each address has its own. One that is already open, or that a tab was
  opened for, is brought to the front **as it is, not loaded again**; its page may have
  moved on since, and `url` in the answer is where it is now.
- At most 12 tabs opened by agents on sites at once; one more is `failed`.

A link the user clicks never navigates a tab an agent opened. When the window reloads,
the tabs are opened again at their addresses (from `sessionStorage`), without what had
been typed in them.

### `GET /api/preview/agent`

`200 {enabled: bool, registered: bool, at: number or null}` — `enabled` is
`preview.agentControl`; `registered` whether a window's endpoint is on file, and `at`
when it was written (epoch ms). The endpoint itself is never returned.

### `POST /api/preview/agent`

The window's registration: `{endpoint: string}`, exactly
`http://127.0.0.1:<port>/<32–128 hex>` (or `localhost`). `200 {ok: true}`;
`400 {ok: false, error}` for anything else. Accepted whatever the setting says.

### `DELETE /api/preview/agent`

The window withdrew it (the setting went off). `200 {ok: true}`, also when there was
nothing to delete.

### `POST /api/preview/open`

`open_in_preview`. Body `{url: string, sessionId?: string}`. The URL must be http(s)
without credentials (`400 {error}` otherwise). `409 {error}` while
`preview.agentControl` is off. Otherwise the bridge broadcasts `preview-open` and
waits for a window's answer — about 8 seconds for one to say anything, and about 75
seconds once one has said it is asking the user. The answer is
`{ok: bool, outcome, url, error?: string}`, with the status following `outcome`:

| `outcome` | Status | Meaning |
|---|---|---|
| `opened` | 200 | the page is in the preview. `url` is where it is, which is not the one asked for when the site redirected or the page was already open and had moved on. The window waits up to 5 seconds for the page to arrive before it says so |
| `waiting` | 202 | the user has not answered within a minute. The ask stays open and the page opens by itself if they allow it; `error` is the sentence the agent reads. Every URL asked for on that site meanwhile opens, not only the first. Calling again from the same session returns this at once rather than waiting another minute. Also the answer when the window that was asking goes quiet (reloaded, say): the ask is the shell's and outlives the page |
| `denied` | 403 | the user denied that site (`error`: `Not opened: the user denied <host> for agent control.`) |
| `no-window` | 503 | no window answered: none is open, or none can host an agent-driven page |
| `failed` | 409 | the window refused the URL or could not show it, or agents have 12 pages open already (`error` says which) |

### `POST /api/preview/open/:id`

A window's answer to `preview-open` with that `id`: first `{pending: true}` if it is
asking the user, then `{ok: bool, outcome: string, url?: string, error?: string}`.
`200 {ok: true}`; `404 {error}` when nobody is waiting on that id (answered already,
or timed out).

### The `open_in_preview` MCP tool

Listed by the `tgxcode` server only for a session started with
`preview.agentControl` on, and auto-approved: `{url: string}`. It posts
`POST /api/preview/open` with the session's id and reads back the outcome: `opened`
as a plain result, `waiting` as a plain result too (it is not an error, and the text
says not to retry), anything else as an error result with the bridge's sentence.

## Dev servers on the phone

A dev server running on this machine (Vite on 5173, say) can be opened on the phone,
in a WebView, as `https://5173.tgxcode.com/`. That host goes through the same
Cloudflare tunnel as the API, to the same bridge, which routes it **by `Host`** to
`http://127.0.0.1:5173` (or `[::1]:5173` for a server bound there only). Nothing else
is involved: the desktop window need not be open. `bridge/preview-proxy.js` is the
whole of it.

**Which hostnames.** Exactly `<port>.<suffix>`: one label of digits, 1024–65535, no
leading zero, above a configured suffix — never deeper (`a.5173.tgxcode.com` is not
one, and Cloudflare's free certificate would not cover it). The suffixes are
`TGXCODE_PREVIEW_PROXY_SUFFIX` (comma-separated; empty turns the proxy off), or when
that is unset, the hostnames in `TGXCODE_ORIGINS` — `tgxcode.com` on the user's
machine. Any other `Host` is the bridge's, exactly as before. **On a proxy host
nothing of the bridge's is served**: `/api/…`, `/pair` and the page are all the dev
server's paths there, behind the gate below. Only `/__tgx/` is reserved.

**Which ports.** A port is reachable while either

- the board shows it as a session's dev server **and it answered as HTTP**: an entry
  in some card's `devservers` on `GET /api/overview` with `http: true`, including a
  worker's entry on its orchestrator's card; or
- a project command declaring `web: true` is running on it (§*Project commands*).

A port a session holds that did not answer as HTTP (a database, a debugger) is not
reachable, and neither is any other listening port. These are refused even if they
appear on that list: the bridge's own port, `45888`, `45899`–`45918` (development
bridges), the ports in the bridge's port denylist (DevBrowser's `45777`, `5432`,
`6379`, …), the desktop preview's CDP endpoint (§*An agent driving the preview*),
and any port held by a bridge, a `claude` process or a session's preview relay. The
answer is cached for 3 seconds. **It is eventually consistent with the board**: a
session that falls off the board (or a dev server that stops) closes within a few
seconds, cookie or not, and a port that was never on it is opened by asking for a
ticket with that `sessionId` (below), which looks first.

### `POST /api/preview/proxy/ticket`

Normal token auth, and **the one route under `/api/preview/` a remote caller may
use**. Body `{port: integer, sessionId?: string}`. `sessionId` is the session whose
chip was tapped; when the port is not reachable yet, the bridge looks at that
session's dev servers first — and, for an orchestrator, its workers' — so a
just-restarted bridge does not refuse a port the phone can see.

| Status | Body | When |
|---|---|---|
| 200 | `{port: number, ticket: string, url: string, expiresAt: number (epoch ms)}` | `url` is `https://<port>.<first suffix>/__tgx/enter?t=<ticket>`; open it in the WebView |
| 400 | `{error}` | `port` is not an integer in 1024–65535, or the body is not JSON |
| 403 | `{error, off: true}` | `preview.remoteProxy` is off |
| 404 | `{error}` | the port is not reachable (above) |
| 503 | `{error}` | no suffix is configured on this machine |

A ticket is 256 random bits, **good once, for one minute, on its own port's host
only**. Using it on another port's host spends it. At most 64 are outstanding;
issuing more drops the oldest.

**Why this one route is let through for a remote caller**, when every other
`/api/preview/*` route is refused: those drive a page on this desktop, in a window
somebody is sitting at. This one drives nothing. It mints a short-lived credential
for one port that is already a detected dev server or a running web command, and
that credential opens only that port's subdomain. The subdomains themselves never
pass through the remote refusals at all: they are routed by `Host` before the API is
reached, and have their own gate. `GET /api/preview/proxy`, which lists the ports
for Settings, stays local.

### `GET https://<port>.<suffix>/__tgx/enter?t=<ticket>`

Spends the ticket, and answers `302 Location: /` with

```
Set-Cookie: __Host-tgx_proxy=v1.<port>.<expiry>.<mac>; Path=/; Max-Age=43200; HttpOnly; Secure; SameSite=Lax
```

**Host-only** (no `Domain`) and `__Host-`-prefixed, so a page on a sibling
subdomain cannot plant one. It is signed for that exact host and port, with a key
derived from the bridge token, and lasts 12 hours. **Rotating the bridge token
revokes every one**; nothing else does (turning `preview.remoteProxy` off blocks them
while it is off). It needs HTTPS: it is `Secure`, so over plain HTTP the WebView
drops it. A spent, expired or wrong-port ticket gets `401` and a short HTML page.

### Every other request on a proxy host

Checked in this order; each refusal is a small HTML page:

| Status | When |
|---|---|
| 403 | `preview.remoteProxy` is off |
| 404 | the path is under `/__tgx/` (other than `enter`) |
| 400 | **the request carries the bridge token anywhere** — `Authorization: Bearer`, `?token=`, or a `tgx_token`/`cs_token` cookie. Refused, never stripped and forwarded: nothing legitimate sends it here |
| 401 | no valid `__Host-tgx_proxy` cookie for this host and port. **The phone's answer to a 401 is a new ticket** (the cookie expired, or the token was rotated) |
| 404 | the port is not reachable |
| 502 | the dev server did not answer |

Otherwise the request is streamed to the dev server, and its answer back:

- **To the dev server:** `Host: localhost:<port>`; `Origin` (when sent) becomes
  `http://localhost:<port>`, and a `Referer` on the public origin likewise. Dropped:
  `x-forwarded-*`, `forwarded`, `x-real-ip`, `true-client-ip`, `cf-*`, `cdn-loop`,
  hop-by-hop headers, `__Host-tgx_proxy` and the bridge's cookies (the rest of
  `Cookie` is kept). The body and every other header pass through.
- **To the phone:** `Cache-Control: private, no-store`, `CDN-Cache-Control:
  no-store` and `Cloudflare-CDN-Cache-Control: no-store` on **every** response,
  replacing the dev server's (Cloudflare caches by file extension and ignores cookies
  in its key, so a cacheable authenticated `/src/main.js` would be served to anyone).
  `Surrogate-Control` and `Expires` are dropped. A `Location` pointing at
  `localhost`, `127.0.0.1`, `0.0.0.0` or `[::1]` **on the same port** becomes
  `https://<port>.<suffix>/…` (`wss://` for `ws://`); any other is left alone. Each
  `Set-Cookie` loses its `Domain` attribute, so it is host-only on the subdomain, and
  one naming `__Host-tgx_proxy`, `tgx_token` or `cs_token` is dropped.
- **Bodies are never rewritten.** A page that hard-codes `http://localhost:5173` in
  its HTML or scripts fails for that resource on the phone. The common case is HMR:
  Vite's client may aim its socket at the port rather than the page's origin, and then
  live reload does not connect. The page still works; reload it by hand.

**WebSockets** (`Upgrade: websocket`) are proxied on the same terms: the same checks,
the same request rewriting, the `101` relayed with `Cache-Control: no-store` added,
then the bytes piped both ways. A refused upgrade gets the status above and the
socket is closed. An upgrade on any non-proxy host is closed, as it always was.

**For the phone client:**

- Never put the bridge token into the WebView — no cookie, no header, no query.
  The ticket URL is the only thing it is given, and the proxy refuses the token if
  it arrives anyway.
- The WebView's cookie store keeps `__Host-tgx_proxy`; on a `401` page, fetch a new
  ticket and load its `url`.
- `5173.tgxcode.com` and `tgxcode.com` are the same *site*, so `SameSite=Lax` does not
  separate them. What keeps a dev server's page from using a bridge cookie a phone
  *browser* may hold for the apex is the bridge's own checks: that cookie is host-only,
  a cross-origin `Origin` is refused, and every write needs `X-TGXCode-Client`. A
  shadowing `tgx_token` a page plants on the apex does not log the browser out: every
  value of the cookie is tried.

### `GET /api/preview/proxy`

Local only. `200 {enabled: bool, suffix: string or null, suffixes: string[], ports:
[{port: number, url: string, source: "session" | "command", sessionId: string or
null, title: string or null, label: string or null}]}` — what Settings → Browser
preview shows as *Phone access*. `ports` is the reachable list (empty when no suffix
is configured); `url` has no path. A port is listed once, and a `session` entry's
`sessionId` is the session that owns the server: for a worker's server, the worker, even
though its orchestrator's card shows it too.

## Publishing to GitHub

Two directions. **Publish** turns a directory into a GitHub repository; **clone**
(§*Cloning* at the end of this section) turns a repository into a directory. The
desktop opens clone from Start-a-session. Publish: `git init` if needed, starter files,
a first commit, `gh repo create --source --push`, then `gh repo edit` for what
create cannot set. The desktop opens it from the project ⋮ menu (when there is no
origin) and from Start-a-session. Everything goes through the `gh` CLI on the
bridge's machine, logged in as whoever ran `gh auth login` there. There is no
token of its own.

All of these need the token, and the POST needs `X-TGXCode-Client: 1` like every
write. **`POST /api/github/publish` and `POST /api/github/clone` are refused to remote
callers** (`403 {error, remote: true}`). The GETs are allowed remotely, **except the
issue routes** (§*Issues*), which are refused too.

### `GET /api/github/account[?refresh=1]`

`{installed: bool, authed: bool, login: string|null, name: string|null,
orgs: string[], error: string|null}`. Memoised for five minutes, and `?refresh=1`
drops the memo first.

- `installed: false`: there is no `gh` on the bridge's PATH.
- `authed: false` with `installed: true`: gh is there but `gh api user` failed,
  meaning not logged in, an expired token, or no network. `error` is gh's first line.
- `orgs` are the logins from `gh api user/orgs`. If the token lacks `read:org`,
  `orgs` is `[]` and `error` says so while `authed` stays true. Your own account
  still works then.

### `GET /api/github/templates`

`{gitignore: string[], licenses: [{key, name}], error: string|null}`. These are
GitHub's `.gitignore` template names and license keys, memoised for a day. When
GitHub cannot be asked, the lists are empty and `error` is set, still with a 200.

### `GET /api/github/teams?org=<login>`

`{teams: string[]}`, the team slugs you can see in that organisation, memoised for
ten minutes. An empty list is an answer: no teams, or you cannot list them. `400`
when `org` is missing or malformed.

### `GET /api/github/repo-state?cwd=<dir>`

What the directory is right now. Not cached.

```
{ cwd: string, suggestedName: string,
  isGit: bool,                 // cwd is itself a repository root
  insideOther: string|null,    // the root of the repository cwd is *inside*, if any
  hasCommits: bool, branch: string|null, uncommitted: number,
  remotes: [{name, url}],      // fetch URLs
  github: string|null,         // "owner/repo" when origin is on GitHub
  existing: {gitignore: bool, license: bool, readme: bool} }
```

- `insideOther` set means a publish will be refused (409). A repository nested
  in another is almost never what was meant, so the answer is to publish the
  outer one.
- `existing.license` is true for any `LICENSE*` / `LICENCE*` file, not only
  `LICENSE`.
- `403` when `cwd` is missing or outside the allowed roots.

### `GET /api/github/name?owner=<login>&name=<repo>`

`{problem: string|null, taken: bool|null}`. `problem` is why GitHub would refuse
the name (letters, digits, `.`, `-` and `_`, at most 100, not `.`/`..`, not ending
in `.git`). `taken` is null when there is a problem or GitHub could not be asked.
It is a hint for a form. The publish is what decides.

### `POST /api/github/publish`

Body, where everything but `cwd`, `owner` and `name` is optional:

| Field | Type | Default | Meaning |
|---|---|---|---|
| `cwd` | string | | the directory; roots-scoped (`403` outside) |
| `owner` | string | | `login` or one of `orgs` from `/api/github/account` |
| `name` | string | | the repository name |
| `visibility` | `"private" \| "public" \| "internal"` | `"private"` | `internal` for organisations only |
| `description`, `homepage` | string | | passed to `gh repo create` |
| `team` | string | | a team slug granted access; organisations only |
| `disableIssues`, `disableWiki` | bool | `false` | |
| `remote` | string | `"origin"` | the remote name to add |
| `branch` | string | `"main"` | used only when `git init` runs |
| `gitignore` | string | | a template name from `/api/github/templates` |
| `license` | string | | a license key; `[year]` and `[fullname]` are filled from the account |
| `readme` | bool | `false` | writes `# <name>` and the description |
| `commit` | bool | `true` | `git add -A` and commit, when there is anything to commit |
| `commitMessage` | string | `"Initial commit"` | |
| `push` | bool | `true` | `--push`; ignored when there is no commit to push |
| `topics` | string (comma-separated) or string[] | | lowercased, hyphenated, at most 20 |
| `settings` | object | | see below |

`settings` holds booleans that `gh repo edit` applies after the create:
`mergeCommit`, `squashMerge`, `rebaseMerge` (GitHub's default for each is true),
`autoMerge`, `deleteBranchOnMerge`, `allowUpdateBranch`, `discussions`, `template`
(default false), `projects` (default true). Also `squashMessage`, one of
`default | pr-title | pr-title-commits | pr-title-description`. A value equal to
GitHub's default is not sent, so an untouched form makes no edit call. `topics`
is also accepted inside `settings`.

**Starter files are written into the directory, not created on GitHub,** and one
that already exists is never overwritten. It is reported as a skipped step.

Refusals, decided before anything runs, so nothing has changed:

- `400 {error}`: a bad name, an unknown owner, `internal` or `team` on a personal
  account, a bad branch name, a `cwd` that is not a directory, or gh not logged in.
- `409 {error}`: `cwd` is inside another repository, already has a remote called
  `remote`, or is already being published.

Otherwise **200**, whatever happened:

```
{ ok: bool, fullName: "owner/name", url: string|null,
  steps: [{step: string, ok: bool, skipped?: true, detail: string|null}] }
```

- `steps` in order, drawn from `write .gitignore`, `write LICENSE`,
  `write README.md`, `git init`, `commit`, `create repository`, `push`,
  `settings`. Only the steps that apply appear. They stop at the first failure,
  except `settings`.
- **`url` can be set while `ok` is false.** gh creates the repository before it
  pushes, so a failed push leaves a repository that exists, and `url` points at
  it. A client should show it rather than offer a blind retry, which would stop
  at "already exists". `url` is null when nothing was created.
- **A failed `settings` step leaves `ok: true`.** The repository exists and was
  pushed. Only an option was not applied.
- `git` and `gh` run with `GIT_TERMINAL_PROMPT=0` and `GH_PROMPT_DISABLED=1`, so a
  push that wants credentials fails with a message instead of hanging. The push
  gets 120 seconds.
- Afterwards `/api/origin` and the pull-request refresher see the new origin
  straight away.

### Cloning a repository

`gh repo clone owner/repo <dir>` into a folder you choose, so gh's login is used and
private repositories work. A repository on another host gets a plain `git clone`,
restricted to https and ssh, with git's own credentials. The desktop's **Clone from
GitHub** dialog uses the four routes below. A project is just a directory a session
has run in, so there is nothing to register: start a session in `path` afterwards.

#### `GET /api/github/repos[?q=<text>&offset=<n>&limit=<n>&refresh=1]`

The repositories the logged-in gh account can reach, **its own, other people's it
collaborates on, and every organisation's it belongs to, private ones included**
(`gh api user/repos`, `affiliation=owner,collaborator,organization_member`), newest
push first.

```
{ repos: [{fullName, owner, name, description: string|null,
           visibility: "public"|"private"|"internal", private: bool,
           fork: bool, archived: bool,
           pushedAt: string|null, updatedAt: string|null,   // ISO 8601
           defaultBranch: string|null, language: string|null}],
  more: bool,           // another slice exists: ask again with offset += repos.length
  truncated: bool,      // a search stopped at 3000 repositories without reaching the end
  authed: bool, installed: bool, error: string|null }
```

- `limit` is 1–100, default 50. `offset` counts matches, not GitHub pages.
- **Without `q`** only as many GitHub pages (100 each) are fetched as the slice
  reaches into, so the first slice of a large account is one request.
- **With `q`** every page is read, because a match could be on any of them, and the
  rest of the work is memoised: a second search costs nothing. Every
  whitespace-separated term has to appear, in any order, in the full name or the
  description, case-insensitively. The first search on a large account is slow.
- Pages are memoised for five minutes per account. `refresh=1` drops them and the
  account memo.
- Always **200**. Not logged in is `authed: false` with `repos: []`, and a GitHub
  failure is `error` with `repos: []`.

#### `GET /api/github/resolve?input=<text>[&branch=<name>]`

Reads what a person typed and asks the host whether it exists and is visible to this
account. Accepted forms: `owner/repo`; `owner\repo` (a backslash is read as a
separator); `github.com/owner/repo`; `https://github.com/owner/repo`, optionally with
`.git`, a trailing slash, `?query`, `#fragment`, or a page of the repository such as
`/pull/12`; `/tree/<branch>` (the branch, slashes allowed, is taken from it);
`git@github.com:owner/repo.git`; `ssh://git@github.com/owner/repo.git`. A URL on any
**other host** (`https://` or `ssh://`, or `git@host:path`) is accepted as a plain git
clone. Refused: a bare name, `a/b/c`, local paths, `file:`, `ext::` and any other
scheme, `http://` and `git://` outside github.com, anything starting with `-`, a
user or host that could be read as an ssh option.

Always **200**:

```
{ ok: true, kind: "github"|"other",
  fullName: string,        // GitHub's own capitalisation; "host/path" for kind "other"
  name: string,            // the suggested folder name
  branch: string|null,     // from /tree/<branch> or `branch`, confirmed to exist
  url: string, private: bool|null, visibility: string|null, description: string|null,
  defaultBranch: string|null, archived: bool, empty: bool, fork: bool,
  permission: string|null, sizeKb: number|null }       // gh's viewerPermission, diskUsage
| { ok: false, reason: "invalid"|"not-found"|"access"|"auth"|"no-gh"|"no-branch"|"error",
    error: string }
```

- `not-found` covers both a repository that does not exist and one this account
  cannot see; GitHub does not distinguish them and neither does this.
- A `/tree/main/src/lib` link has a branch of `main/src/lib` until it is checked, and
  is shortened from the right until a branch that exists is found.
- For `kind: "other"` the check is `git ls-remote --heads`; `private`, `visibility`,
  `description`, `defaultBranch` and `sizeKb` are null.

#### `GET /api/github/clone-target[?parent=<dir>&name=<folder>&allowNested=1]`

Is this destination usable? Not cached. With no `parent` it only reports
`{defaultParent: string|null}`: the first of `~/Projects`, `~/projects`, `~/Code`,
`~/code`, `~/dev`, `~/src`, `~/repos`, `~/Repos`, `~/workspace` that exists, else the
home directory (the first of those inside the allowed roots; null if none is).

```
{ defaultParent: string|null,
  parent: string|null,     // resolved, `~` expanded
  name: string, path: string|null,   // parent/name
  problem: string|null,    // the sentence to show; null when a clone may go ahead
  nested: string|null,     // root of the repository `parent` is inside, if any
  exists: bool }           // the folder is already there (and empty, or `problem` says why not)
```

`problem` is set for: no `parent`; a `parent` or the resolved target outside the
allowed roots (a symlink leading out of them counts); a `name` that is empty, `.`,
`..`, contains a slash or backslash, a NUL, `< > : " | ? *`, starts with `-` or `.`,
or is over 255 bytes; a `parent` that is not a directory; a target that exists and is
not an empty directory; and a `parent` inside another repository's working tree
**unless `allowNested=1`**. `nested` is reported in that last case either way, so a
client can ask before the user presses Clone.

#### `POST /api/github/clone`

Body:

| Field | Type | Default | Meaning |
|---|---|---|---|
| `repo` (or `input`) | string | | anything `/api/github/resolve` accepts |
| `parent` | string | | the directory to clone into; roots-scoped, `~` works |
| `name` | string | the repository's name | the new folder, inside `parent` |
| `branch` | string | the `/tree/` branch, else the default | passed to `git clone --branch` |
| `allowNested` | bool | `false` | permit a `parent` that is inside another repository |

Resolution and every check above run again before anything is executed, so the
refusals are decided with nothing changed:

- `400 {error}`: unreadable reference, bad folder name or branch, a parent that is
  not a directory, gh not logged in, `no-gh`.
- `403 {error}`: `parent` (or the resolved path) outside the allowed roots.
- `404 {error}`: the repository is not found or not visible to this account, or
  the branch does not exist.
- `409 {error}`: the folder exists and is not empty (or is a file), `parent` is
  inside another repository and `allowNested` is not set, or that folder is already
  being cloned into.

Otherwise **200**, whatever git said:

```
{ ok: bool, fullName: string, url: string, path: string,
  steps: [{step: string, ok: bool, skipped?: true, detail: string|null}],
  branch?: string|null, empty?: bool }     // the last two only when ok
```

- `steps` in order: `find repository`, an optional skipped `note` (archived),
  `clone`, `check out`. They stop at the first failure.
- On failure the `clone` step carries git's message. A folder the clone created is
  removed; an empty folder that was already there is left alone.
- `branch` is `git branch --show-current` afterwards; null with `empty: true` for a
  repository with no commits.
- `git` and `gh` run with `GIT_TERMINAL_PROMPT=0` and `GH_PROMPT_DISABLED=1`, so a
  clone that wants credentials fails with a message instead of hanging. Other hosts
  also get `GIT_ALLOW_PROTOCOL=https:ssh`. The clone is given ten minutes.
- Afterwards `/api/origin` and the pull-request refresher see the new checkout
  straight away.


### Issues

Starting a session from a GitHub issue (the desktop's **From an issue…**). Two GETs
over `gh issue list` and `gh issue view`; nothing here writes to GitHub. **Both are
refused to remote callers** (`403 {error, remote: true}`): they return what a private
repository's issues say.

The repository is the directory's **`origin`** (`owner/name` on github.com), also for a
subdirectory or a worktree of it. A fork lists its own issues, not its parent's.
`cwd` is required and roots-scoped (`403` outside).

#### `GET /api/github/issues?cwd=<dir>&probe=1`

Whether there is anything to offer, without listing: `{available: bool,
repo: string|null, reason: string|null}`. Always **200**. `available` is false with a
`reason` for no GitHub origin, no `gh`, or a `gh` that is not signed in (the account
answer is memoised for five minutes).

#### `GET /api/github/issues?cwd=<dir>[&q=<text>]`

Open issues, in the order `gh` gives them, **at most 100**:

```
{ repo: "owner/name",
  issues: [{ number: number, title: string, labels: string[], updatedAt: string|null }],
  truncated: bool }     // 100 came back, so there may be more
```

`q` (cut to 200 characters) is passed to `gh issue list --search`, so it uses GitHub's
search syntax and reaches past the first hundred. `404 {error}` for no GitHub origin;
`502 {error}` when `gh` fails (not installed, not signed in, issues disabled).

#### `GET /api/github/issues/:number?cwd=<dir>`

One issue, ready to start a session with. It starts nothing: send `prompt` to
`POST /api/sessions`.

```
{ repo: "owner/name", number: number, url: string,
  title: string,          // the issue's own, on one line
  name: string,           // "#<number> <title>", at most 200: a suggested session `title`
  worktreeName: string,   // "issue-<number>-<words>", a valid `worktree.name`
  prompt: string }        // the suggested first message
```

`prompt` is composed by the bridge. Outside the data block it holds only the number, the
repository and the URL, a sentence saying the block is data, and **"When you open a PR,
include `Closes #<number>` in its description."** The title, the body and the comments
are between `<<<GITHUB DATA <nonce> BEGIN>>>` and `…END>>>`, quoted with `> `, with
marker brackets defanged and every `@` that Claude Code would read as a file mention
replaced by a fullwidth `＠`. Minimised comments are left out; a long body or comment
is clipped, and the block is capped at about 16,000 characters with a line saying more
was left out. **A client that edits the prompt should keep the block whole**, and one
that shows it should not render it as the user's own words.

`404`/`502` as for the list. `:number` is a positive integer; anything else in that
segment is a `404` like any unknown route.

## Worktrees that arrive ready

A worktree the bridge creates — `worktree` on `POST /api/sessions`, an orchestrator's
`spawn`, a `POST /api/pr-review/fix` that has to check the branch out — is prepared
before the session in it starts work, in three steps (`bridge/worktree-prep.js`).
A worktree an agent made itself (`EnterWorktree`) is not: Claude Code applies
`.worktreeinclude` to those, and their session's environment is fixed already.

**1. `.worktreeinclude`.** The file at the repository root names gitignored local
files to copy from the main checkout into the new worktree — Claude Code's file, with
Claude Code's semantics: `.gitignore` syntax, and **only a path that both matches a
pattern and is gitignored is copied**, so a tracked file never is. git does the
matching (`ls-files --others --ignored --exclude-from` then `check-ignore`), so
negation, `**` and directory patterns are exactly gitignore's. Nothing is
overwritten (a destination that exists is skipped as `exists`); a symlink is copied as
a link, never followed, and only when its target resolves inside the repository
(`symlink-outside` otherwise); a copy that would land through a symlink in the new
worktree is refused (`dest-escapes`); and an entry that would take the total past
**20,000 files or 512 MiB** is skipped whole (`too-large`) — `node_modules` belongs in
the setup step, not here.

**2. A port block.** Ten consecutive ports, `base` a multiple of ten in
**21000–22999**, free when given and never containing 45888, 45899–45918 or a port on
the bridge's denylist whatever range is asked. Stable once given (a block is not
re-probed — the worktree's own servers hold it), shared between bridges through
`ports.json` (key `wtblock:<path>`), and released when the janitor removes the
worktree or the directory is gone. Exported as
**`TGXCODE_WORKTREE_PORT`** (string, the first port) and
**`TGXCODE_WORKTREE_PORT_COUNT`** (string, `"10"`) to the setup and cleanup steps,
to every project command run in the worktree, to its terminal panes and to its
session's process — set from the block of the child's own directory only, and
stripped when inherited from the bridge's environment. Never `TGXCODE_PORT`, which is
the bridge's own and is stripped from every child as before.

**3. The setup step.** Declared in **`.tgxcode/worktree.json`** — read from the new
worktree, falling back to the main checkout's copy:

```json
{ "version": 1,
  "setup":   { "run": "npm ci", "timeout": 600, "env": { "CI": "1" } },
  "cleanup": { "run": "docker compose down", "timeout": 120 } }
```

| Field | Type | Notes |
|---|---|---|
| `version` | number | `1`; anything else is a problem and nothing runs |
| `setup`, `cleanup` | object or absent | each optional |
| `.run` | string | a bash command line, 1–2000 characters, no NUL; runs in the worktree root |
| `.timeout` | integer seconds | setup 1–1800, default 300; cleanup 1–600, default 120 |
| `.env` | object of string → string | at most 32 keys, names `^[A-Z_][A-Z0-9_]*$` |

Setup also gets `TGXCODE_WORKTREE_SOURCE`, the main checkout's path. A step runs as a
**run** (§*Project commands*) with `commandId` `".setup"` or `".cleanup"` (never a
declared command's id) and label `Setup`/`Cleanup`, so its output is a run stream and
a terminal tab in the worktree like any command's; past its `timeout` it is stopped
(SIGHUP, then SIGKILL) and its run record says `timedOut: true`.

**A step runs on its own only once approved here.** Approval is a SHA-256 of `{run,
env, timeout}` per main checkout, kept in `STATE_DIR/worktree-approvals.json` (up to
twenty texts per project and kind). A person approves by pressing **Run setup** (the
`POST /api/worktrees/setup` route), by sending `setup: true` on `POST /api/sessions`,
or, for cleanup, by removing with `approveCleanup: true` — all local-only. An entry
never approved, or changed since (a `git pull` that edits the command), is
`unapproved` and does not run. Orchestrator and PR-fix worktrees run setup only when
it is already approved.

**The session starts at once; its first message waits for setup.** The request that
made the worktree answers as before, with `worktree.prep` (below). When setup is
running, the session's first message sits in its runner's queue — visible in
`runner-status.queue` and cancellable like any queued message — and is sent when
setup ends, **whether it succeeded, failed or timed out**. A failure never blocks the
session. While held:

- `GET /api/sessions/:id` (and `?turns=`) answers `200` rather than `404`, with a
  minimal `summary` — `{sessionId, title, titleSource, cwd, projectCwd, projectName,
  gitBranch, worktree {name, branch, path, originalCwd}, pinned, archived, test,
  userMessages: 0, runtime, capabilities, agent, preparing}` — and `events: []`,
  `offset: 0`, `turns: []`, `runner`. **`preparing`** is `{path: string, command:
  string, runId: string, startedAt: number}`; it is present only while held. Subscribe
  from offset 0 and the real transcript arrives on the tail once the message is sent.
  Between the release and `claude`'s first line there is the usual ~2 s 404 window.
- When setup ends, a **`system` row** is added at the top of the conversation:
  `{id: "worktree-setup:<runId>", kind: "system", subtype: "worktree_setup", isError:
  boolean, ts, text}` — `text` is markdown saying how setup ended, with its last lines
  on a failure. It is the bridge's own (a sidecar under `STATE_DIR/session-notes`),
  laid into every read from offset 0 and never into a tail past it. A worktree that
  declares setup nobody approved gets the same row (`isError: false`) saying it was
  not run.

**`prep`** — on `worktree` in the `POST /api/sessions` answer, on each
`GET /api/worktrees` row, from `GET /api/worktrees/prep` and in the `worktree-prep`
event — is:

```
{ ports:   {base: number, count: number} | null,
  include: {declared: true, files, bytes, ms, at, copied: string[], skipped: [{path, reason, error?}]} | null,
  setup:   Step | null,
  cleanup: Step | null }
Step = { state: "running" | "ok" | "failed" | "timeout" | "stopped" | "unapproved" | "skipped",
         command: string, timeout?: number, exit?: number|null, signal?: string|null,
         timedOut?: boolean, startedAt?: number, endedAt?: number, durationMs?: number,
         runId?: string, tail?: string[], changed?: boolean, reason?: string, at?: number }
```

`copied` and `skipped` are capped at 200 entries; `reason` is one of `exists`,
`symlink-outside`, `dest-escapes`, `too-large`, `not-a-file`, `error`. `tail` is the
step's last 40 lines, escapes stripped, **left out for a remote caller** (it is a
terminal's output). On the `POST /api/sessions` answer `include` and `setup` are as
above and `ports` is `{base, count}`. The record lives in the worktree's git admin
directory (`.git/worktrees/<name>/tgxcode-prep.json`), so it goes with the worktree.

### `GET /api/worktrees/prep?cwd=<dir>`

`{top: string, path: string|null, prep: Prep|null, config: Config}` for the worktree
`cwd` is in — `path` and `prep` null for the main checkout. Cheap (no `gh`), for the
new-session dialog and a held session. **`config`** is what the project declares:
`{file: string|null, setup: {run, timeout, env: string[], approved: boolean, changed:
boolean}|null, cleanup: (same)|null, problem: string|null}` — `env` is the variable
**names** only; `changed` means other text was approved here but not this one. Readable
remotely, without `tail`. `400` for a bad `cwd`.

### `POST /api/worktrees/setup`

`{cwd: string, path: string}` — run (and approve) setup in the worktree `path` of the
repository `cwd` is in, allocating a port block if it has none. `200 {run: RunRecord,
prep}`; `400 {error, code: "not-a-worktree"}` for the main checkout or a path that is
not one of its worktrees; `404 {error, state: "none"}` when nothing is declared;
`409 {error, state: "running"}` while setup is already running there (or too many runs
are live). **Refused to remote callers:** `403 {error, remote: true}`.


## Attempts

One prompt run two to four ways, to keep the best: started by `POST /api/sessions`
with `attempts`, each attempt a session of its own in a worktree of its own, all
branched from one commit. The store is `bridge/attempts.js`, and its header has the
reasoning. A session's summary says which group it is in (`attempt`, on
`GET /api/sessions`).

### `GET /api/attempts[?cwd=<dir>]`

`{groups: [{id, name, cwd, prompt, base: string|null, test: boolean, createdAt: number,
keptId: string|null, keptAt: number|null, of: number, attempts: [{sessionId, index,
label}]}]}`, newest first. `cwd` narrows it to groups started in that directory. A
`test` group is listed only by a development bridge, as test sessions are. Open to
remote callers.

### `GET /api/attempts/:groupId`

The comparison. `404 {error}` for an unknown group. Open to remote callers.

```json
{ "group": { "id": "…", "name": "Faster CSV export", "cwd": "/home/me/proj",
             "prompt": "…", "base": "<sha>", "test": false, "createdAt": 1796079592000,
             "keptId": null, "keptAt": null, "of": 3 },
  "attempts": [ {
    "sessionId": "…", "index": 1, "label": "Claude · Opus", "runtime": "claude", "model": "opus",
    "kept": null, "title": "Faster CSV export · Claude · Opus", "archived": false,
    "state": "working", "activity": "Editing src/export.js",
    "turns": { "user": 1, "assistant": 5, "tools": 3 },
    "spend": { "basis": "api-eq", "costUsd": 0.0594, "tokens": 132813 },
    "diff": { "files": 1, "added": 3, "deleted": 5, "untracked": 0, "commits": 0,
              "dirty": true, "uncommitted": 1 },
    "worktree": { "path": "…/.claude/worktrees/fast-csv-1", "branch": "worktree-fast-csv-1",
                  "base": "<sha>", "exists": true },
    "lastTs": "2026-11-30T10:00:00.000Z" } ] }
```

- **`state`:** `working` (busy or starting), `needs-you` (an ask is waiting), `idle`,
  `error`, `stopped` (no process: the normal state of a session nobody is using), or
  `gone` (no transcript, for example deleted). `activity` is the runner's line, or
  `null`.
- **`diff`** is measured against `base`, the commit every attempt started from: `git
  diff --numstat <base>` in the worktree, so **committed and uncommitted changes are
  counted together, once**. `files` includes untracked files, whose lines are not
  counted; `untracked` says how many. `commits` is how many commits the attempt made on
  top of `base`; `dirty` and `uncommitted` are `git status`'s. `null` when the worktree
  is gone or could not be read.
- **`spend`** is `GET /api/analytics/sessions/:id`'s figure: `basis: "api-eq"` with
  `costUsd` for Claude, `basis: "tokens"` with `tokens` only for Codex. `null` before
  the first response is written.
- **`turns`** is `{user, assistant, tools}` (the summary's `userMessages`,
  `assistantMessages`, `toolCalls`), or `null` when `gone`.
- **`kept`** is as on the summary's `attempt`.
- Each attempt's diff, file by file, is the session's own `GET /api/sessions/:id/changes`
  and `/diff`, including `scope=turn`.

### `POST /api/attempts/:groupId/keep`

Body `{sessionId: string, removeWorktrees?: boolean}`. Keeps that attempt, in order:

1. Records it as the group's `keptId`. Keeping again later changes the decision.
2. Takes the kept session out of the archive, if it is there.
3. For every other attempt: **stops a turn still running** (softly, as
   `POST /api/sessions/:id/stop` does), then archives it with the same flag as
   `POST /api/sessions/:id/flags {archived: true}`, stopping its project runs the
   same way. Nothing is deleted. An attempt archived by any other path (by hand, or
   by anything that archives idle sessions) is in the same state, and restoring one
   from the Archived card works as it always has.
4. With **`removeWorktrees: true`**, each other attempt's worktree goes through
   Archive with worktree (`removeWorktree` on the flags route): the janitor judges it
   again at that moment and removes it **only if it is safe**. For a losing attempt,
   being unpushed and having no PR does not count against it, and **its branch is
   always kept** (see *The worktree janitor*). **Uncommitted work keeps the worktree**
   (`reasons: ["dirty"]`), and so does a session still running there.

→ `200 {ok: true, groupId, keptId, archived: [sessionId], stopped: [sessionId],
worktrees?: [{sessionId, path, removed: boolean, branch?, branchDeleted?: false,
branchKept?: boolean, cleanup?, code?, reasons?: string[], error?}]}`. `worktrees` is
present only with `removeWorktrees`, one entry per other attempt, in the shape of the
flags route's `worktree`. `sessions-changed` and `attempts-changed` follow.

- `400 {error, code: "not-in-group"}` for a `sessionId` that is not one of the group's
  attempts. `404 {error}` for an unknown group. `400` for a `removeWorktrees` that is
  not a boolean. Nothing is decided on any of them.
- **Remote callers** may keep one, which only archives. With `removeWorktrees: true`
  they get `403 {error: "worktrees can only be removed at the machine they live on",
  remote: true}`, refused before anything is decided.

## Budgets

A **budget** caps what one session may spend before the bridge stops it. It is for
work nobody is watching: a schedule's runs, an orchestrator's workers, attempts. Any
session can be given one.

```
Budget       = { usd?: number, tokens?: integer }       // at least one; usd > 0 and ≤ 10000,
                                                         // rounded to cents; tokens > 0
BudgetStatus = { limit: {usd: number} | {tokens: integer},
                 spent: number | null,      // against the limit, in its unit, net of
                                            // what the session had spent before it was set;
                                            // null when no spend figure was at hand
                 trippedAt: number | null,  // epoch ms it was passed, until changed
                 basis: "api-equivalent" | "tokens",
                 source: { kind: "schedule" | "worker" | "attempt" | "session",
                           id?: string, title?: string|null, orchId?: string } | null,
                 hint?: string }            // usd only: "API-equivalent: on a Claude plan …"
```

- **The unit depends on the runtime.** A Claude session is measured in **`usd`, API-
  equivalent**: its tokens at API list prices, the `costUsd` of
  `GET /api/analytics/sessions/:id`. **On a subscription this is an estimate, not a
  charge**, and the bridge cannot tell which plan you are on, so a client showing a
  dollar budget must say so. `hint` is a sentence that does. A Codex session is
  measured in **`tokens`**, because Codex is never priced. A `Budget` may carry both
  keys; the one matching the session's runtime applies. A budget with no key for the
  runtime is refused `400` wherever it is set. Which key a runtime takes is its
  `budgetUnit` on `GET /api/runtimes`; a runtime whose `budgetUnit` is `null` takes no
  budget, and any budget for it is refused `400` the same way.
- **Not a quota percentage.** The five-hour and weekly windows are account-wide, so
  one session's share of them cannot be measured. The account-wide brake is the
  orchestrator's `usageStop`.
- **When it is checked.** At every turn's end, when the spend is re-read for
  `session-spend`, and during a turn, at most every 30 seconds, while the session's
  `runner-status` says `busy`. A session with no budget is never checked.
- **What passing it does.** A busy turn is **soft-stopped**, the interrupt
  `POST /api/sessions/:id/stop` sends; queued messages are handed back, as `send-failed`,
  as Stop does. The bridge then files **one** notification row of type `budget`, loud unless
  the notification settings silence failures or its project
  (`summary`: `Worker "X" hit its $5.00 API-equivalent budget, so it was stopped.`, or `…, so its next turn will be stopped.` when the turn that passed it had already ended), which
  pushes as `kind: "failed"`, `event: "budget"`. It also broadcasts a `notice` with
  `kind: "budget_stopped"`, `level: "warn"`. For a worker it files a `note` in its
  orchestrator's inbox.
- **Held, not restarted.** While `trippedAt` is set the session's **send queue is held**:
  a message sent to it (yours, an orchestrator's, a later delivery) is accepted and
  stays in `runner.queue`, and no turn starts. The first held send in a minute
  broadcasts a `notice` with `kind: "budget_held"`. Raising or clearing the budget
  re-arms it and sends what was held.
- **During a turn** the check waits until the turn is 5 seconds old. An interrupt that
  reaches the CLI before it has taken the turn's message can wedge the turn.
- **Stored** in `budgets.json` in the state directory, shared by the bridges on the
  machine. Only the bridge running a session acts on it.

Where budgets come from:

| Where | Field | Notes |
|---|---|---|
| `POST /api/schedules`, `PATCH /api/schedules/:id` | `budget: Budget \| null` | Applied to each run as it starts. Must fit the row's runtime after the edit (`400`). On the row as `budget: Budget \| null` |
| `POST /api/sessions` with `attempts` | `budget?: Budget` | Applied to each attempt; a group mixing runtimes needs both keys |
| orchestrator settings (`PUT /api/sessions/:id/orchestrator`) | `settings.workerBudget: Budget \| null` | Every worker's cap |
| `POST /api/sessions/:id/orchestrator/spawn`, the `spawn_worker` tool | `budget?: Budget` | **Can only tighten** `workerBudget`: the lower of the two applies, key by key |
| the `schedule_session` tool | `budgetUsd?: number` | Becomes `budget: {usd}` |
| any session | `PUT /api/sessions/:id/budget` | Below |

### `PUT /api/sessions/:id/budget`

`{budget: Budget | null}` → `200 {sessionId, budget: BudgetStatus | null}`. Sets, changes
or clears (`null`) the session's budget, and re-arms one that tripped, sending anything
its queue held. A new budget
counts only what is spent **from now**: the session's current spend becomes its
baseline. A changed one keeps the baseline it had, so raising `$5` to `$10` means `$10`
in all. `400` for a malformed budget, one with no key for the session's runtime, or a
body without `budget`; `404` for an unknown session. **Allowed remotely**, as `send` and
`stop` are. Broadcasts `session-budget`.

A session's budget is also on `GET /api/sessions/:id`, `GET /api/analytics/sessions/:id`
and `session-spend`, as `budget: BudgetStatus | null`.

## The worktree janitor

Every git worktree of one project, what is in each, and removal of the ones nothing
would be lost from. The desktop opens it from the project ⋮ menu and from a
project's heading on the dashboard. The rules are in `bridge/worktrees.js`'s
header. In brief, a worktree is **safe** when all of these hold:
- it is not the main checkout, and not the checkout the bridge serves
- it is not locked
- it is clean, untracked files included
- its tip is on some remote-tracking ref, or is the head of its PR
- its PR is merged or closed
- no session is in it

**One exception, for a superseded attempt** (§*Attempts*): a worktree recorded as a
not-kept attempt of a group whose `keptId` is set is safe **without** being on a
remote or having a merged or closed PR. Everything else still applies (it must be
clean, unlocked, with no session in it, and an **open** PR still refuses it), and its
**branch is never deleted**, so every commit it made survives. Such a row says
`superseded: true`.

### `GET /api/worktrees?cwd=<dir>[&refresh=1][&except=<sessionId>]`

`cwd` can be any directory in the repository, including a worktree. The answer is
always about the **main** checkout's worktrees. Each row also has **`prep`** (`Prep`,
§*Worktrees that arrive ready*; `null` for the main checkout and a missing directory),
and the answer a top-level **`config`** (the `GET /api/worktrees/prep` shape, for the
main checkout's `.tgxcode/worktree.json`). **`except`** leaves that one session out of
the `live-session` test — what Archive with worktree asks before offering removal.

```json
{ "top": "/home/me/proj", "repo": "owner/name", "prError": null,
  "worktrees": [ {
    "path": "/home/me/proj/.claude/worktrees/x", "name": "x",
    "branch": "worktree-x", "head": "<sha>",
    "main": false, "self": false, "locked": false, "missing": false,
    "lastCommit": "2026-10-12T09:14:00-05:00",
    "dirty": false, "files": 0, "unreadable": false, "pushed": true,
    "pr": { "number": 184, "state": "merged", "url": "…", "title": "…", "head": "<sha>" },
    "prState": "merged",
    "sessions": { "live": false, "count": 2,
                  "recent": [ { "id": "…", "title": "…", "lastTs": "…", "live": false } ] },
    "superseded": false,
    "safe": true, "reasons": [] } ] }
```

- **Worktrees:** `worktrees` is every entry in `git worktree list`, the main checkout
  first, in git's order. Sorting is the client's job.
- **`repo`:** `owner/name` of a GitHub `origin`, or `null`.
- **`prError`:** a string when PRs could not be listed (no GitHub origin, gh missing
  or failing), otherwise `null`. While it is set, every `prState` is `unknown` and
  nothing is safe.
- **`branch`:** a string, or `null` for a detached HEAD.
- **`missing`:** the directory is gone; git calls the entry prunable.
- **`lastCommit`:** the ISO committer date of `head`, or `null`.
- **`files`:** how many paths `git status` lists.
- **`unreadable`:** status could not be read, which counts as not clean.
- **`pr`:** `{number, state, url, title, head}` or `null`. It is the newest PR whose
  head branch is `branch`, in any state. `state` is `open`, `merged` or `closed`, and
  `head` is that PR's head commit.
- **`prState`:** one of `open`, `merged`, `closed`, `none`, `unknown`. It is `none`
  when the PR list was read and no PR has this branch. It is `unknown` when the list
  could not be read.
- **`sessions`:**
  - `live` is true when any of these is in the directory or under it: a running
    registry entry, a pool runner that has not stopped, or a transcript written in
    the last two minutes.
  - A session in a nested worktree does not count against the main checkout.
  - `count` is every session with that cwd or worktree path.
  - `recent` is up to five of them, newest first.
- **`superseded`:** boolean, true for a losing attempt of a decided group (see
  above). On such a row `unpushed`, `pr-none`, `pr-unknown` and `pr-closed` are not
  among `reasons`, and `POST /api/worktrees/remove` keeps its branch.
- **`reasons`:** an array of strings, empty exactly when `safe`. Possible values:
  `main`, `self`, `locked`, `dirty`, `unreadable`, `unpushed`, `pr-open`, `pr-none`,
  `pr-unknown`, `live-session`.
- **Caching:** the PR list is one `gh pr list --state all --limit 200` per repository,
  memoised for 60 seconds. `refresh=1` forgets it first.
- **Bad `cwd`:** `400 {error}` when `cwd` is missing, does not exist, or is outside
  the allowed roots. `400 {error, code: "not-a-repo"}` when it is not in a git
  repository.
- **Remote callers** may use this route.

### `POST /api/worktrees/remove`

Body `{cwd: string, paths: string[], approveCleanup?: boolean}`. Both a single removal
and "remove all safe" go through this route. A safe worktree's live runs are stopped,
then the project's **cleanup** command runs in it if one is declared and approved
(`approveCleanup: true` approves it first — send it only after showing the command);
a cleanup that fails, times out or is stopped keeps the worktree (`code:
"cleanup-failed"`, with `cleanup`). An unapproved one is not run and does not stop the
removal (`cleanup.state: "unapproved"`). A removed worktree's **port block is
released**. `paths` holds 1–100 worktree paths of the repository `cwd`
belongs to.

**Each path is judged again when the request arrives,** against a fresh survey. A
row that was safe when the GET answered can be refused here, and that refusal
applies to that path alone. The paths are handled one at a time, in order. A
worktree that passes is then:
- removed with `git worktree remove` without `--force`, or with `git worktree prune`
  if its directory is already gone
- left with its local branch deleted (`git branch -D`) **only** if its PR is `merged`
  and that PR's head is still the branch tip, and the row is not `superseded`.
  Otherwise the branch is kept.

`200 { results: [ {path, removed: bool, branch?: string|null, branchDeleted: bool,
branchKept: bool, cleanup?: Step, error?: string, code?: string, reasons?: string[]} ] }`,
`cleanup` present when a cleanup command was declared, with one
result per path, in order. A path that was not removed has a `code`:

| `code` | Meaning |
|---|---|
| `not-safe` | The path is not safe. `reasons` lists why, in the same values the GET uses. |
| `not-a-worktree` | The path is not a worktree of this repository. |
| `outside-roots` | The path is outside the allowed roots. |
| `git-failed` | git refused. `error` is git's line. |
| `cleanup-failed` | The cleanup command failed, timed out or was stopped; `cleanup` says how. The worktree is kept. |

Other answers:
- `400 {error}` when `cwd` is bad, or `paths` is empty, over 100, or not all
  non-empty strings.
- **Refused to remote callers:** `403 {"error": "worktrees can only be removed at
  the machine they live on", "remote": true}`.

## Project commands

What a directory declares in `.tgxcode/commands.json`, and the processes started
from it. See `bridge/commands.js` for the file format and where it is read from,
and `docs/plans/17-project-commands.md` for why.

| Route | Body / query | Notes |
|---|---|---|
| `GET /api/commands?cwd=` | | what this directory declares; readable remotely |
| `POST /api/commands/run` | `{cwd, id}` | start one; local callers only |
| `GET /api/runs` | | every run this bridge knows of |
| `GET /api/runs/:id` | | one of them |
| `GET /api/runs/:id/stream` | | SSE byte pipe — see below |
| `POST /api/runs/:id/input` | `{b64}` | bytes to the pty |
| `POST /api/runs/:id/resize` | `{rows, cols}` | |
| `POST /api/runs/:id/stop` | | SIGHUP to the job, SIGKILL after 2s |
| `DELETE /api/runs/:id` | | forget an exited record; `409` if still running |

`GET /api/commands` answers `{workspace, project, projectName, worktree, branch,
commands[], problems[]}`. Each command is `{id, label, command, cwd, port,
devbrowser, web, from, run}` — `command` is the string that will run, with everything
expanded *except* `${port}`, which is not known until one is allocated. `run` is
the live or last record for that command in that directory, or null.

`problems[]` is `{file?, id?, message, informational?}`. A file that will not
parse contributes nothing and reports once; a single bad command is dropped and
its siblings survive. Both are worth showing: silently offering fewer buttons
than the file asks for is how a typo goes unnoticed for a week.

A run record is `{id, workspace, commandId, label, command, cwd, port, http,
web, devbrowser, state, pid, startedAt, listeningAt, exitedAt, exit, stopped,
timedOut, terminalId}` with `state ∈ starting | listening | running | stopping | exited`.
`timedOut` (bool) is only ever true for a worktree's setup or cleanup step, whose
`commandId` is `".setup"`/`".cleanup"` — a run `GET /api/commands` never lists, so a
client drawing buttons by command id should leave it out of them.
`http` (**bool**) is whether the port answers HTTP, so whether a browser preview
can show it. It is probed from the moment the run reaches `listening` until the
first answer, each try waiting up to 10 s. Tries come every second for the first 30 s,
then back off to one every 30 s. Plenty of dev servers bind before their first compile
answers, and a server-rendered page can take seconds to produce its first response. So
a run can be `listening` with `http: false` for a while and then flip. Watch
`run-changed` for it. Once `true`, it stays `true` until the run exits, and it is
always `false` after that.
`web` (**bool**) copies the command's `web` field. `true` means the client should show
the page as soon as the run is `listening`, without waiting for `http`. Both web
clients treat a run as previewable when `state` is `listening` and `http || web`.
`stopped` says somebody pressed Stop, as against the process ending on its own —
worth distinguishing, because SIGHUP escalates to SIGKILL for anything that
shrugs it off, so the signal a run died of says nothing about whether it was
asked to.

**Starting is not idempotent and does not reattach.** One run per
`(cwd, commandId)`; asking for a second is `409` with the live one in the body,
so a client can open its output rather than quietly start nothing. `409` also
covers no free port in the range and too many runs at once. Restart is stop, wait
for `exited`, start.

**A command tends to get the same port back.** Where a port is allocated it is
not simply the lowest free one in the range: the port that command last had wins
if it is still free, and a port another worktree has a claim on — its own
remembered port, a live or recent run record, or a DevBrowser tab carrying its
name — is passed over while anything else is available. A claimed port that
nothing is listening on is still used rather than refused, since a stale claim
should not stop a server starting. So `port` in the record is stable across a
stop and start, and a client should not assume the bottom of the declared range.
See `bridge/ports.js`.

**Runs die with their bridge**, like terminals — and unlike `claude` sessions,
which since the session host (`bridge/host.js`) outlive a bridge restart and are
adopted by the next one. The child's stdout is a pipe whose only reader is the bridge, so one that outlived it
would fill the buffer, block on `write()` and go on holding its port while hung.
A client should say so rather than imply otherwise.

`/api/runs/:id/stream` is byte-for-byte the terminal stream — `opened` (once,
carrying the run record), `data` (`{b64}`), `exit` (`{code, signal}`), base64 in
both directions, `: ping` every 25s. It is a connection of its own for the reason
the terminal one is: a noisy build moves megabytes and has no business sharing
with transcript tailing. **Nothing about a run's output ever appears on
`/api/events`** — that channel carries `run-changed` and `run-changed` only.

## Editing what a project declares

The files behind the section above, as an editor sees them. A different question
from `GET /api/commands` and a different audience, which is why it is a
different route rather than a mode of that one: this answers "what does each
file *say*", where that answers "what buttons does this directory have".

| Route | Body / query | Notes |
|---|---|---|
| `GET /api/commands-config?cwd=` | | the two files, unmerged; **local callers only** |
| `PUT /api/commands-config` | `{cwd, scope, stamp, commands[]}` | replace the array |
| `PUT /api/commands-config` | `{cwd, scope, stamp, text}` | replace the document |

**Both methods are refused to a remote caller, including the read** — which is
the opposite of `GET /api/commands` one section up, and the asymmetry is
deliberate. What a project *declares* is in its repository already and the
merged payload has never carried `env`; these files are where somebody keeps
`{"STRIPE_KEY": "sk_live_…"}`, in a file whose whole premise is that it is
private. The refusal is on the prefix with no method test, so anything added
under it later is refused by default rather than by being remembered.

`cwd` may be any directory in the project. **The project root is what gets
edited** — `projectRootOf()` is applied, and the answer's `project` is the path
actually written, which may not be the one you asked about. A worktree has its
own checked-in `commands.json` that takes precedence for a session running
there, so an edit here does not reach it until the branch picks the change up.
The local file is read from the project root for every worktree, and does.

### The file format

Not written down anywhere before this section, which is why it is here rather
than behind a pointer at `bridge/commands.js`.

```json
{ "version": 1, "commands": [{
    "id": "dev", "label": "Dev server", "run": "npm run dev -- --port=${port}",
    "cwd": "web", "env": {"DEBUG": "1"},
    "port": { "range": [5000, 5099], "env": "PORT" },
    "devbrowser": "${worktree}", "web": true, "disabled": false
}]}
```

`version` must be exactly `1`; anything else and the file contributes nothing.

| Field | Type | | |
|---|---|---|---|
| `id` | string | **required, always** | `^[a-z0-9][a-z0-9._-]{0,31}$` |
| `label` | string | required on a first definition | 1–40 chars, no control characters |
| `run` | string | required on a first definition | ≤ 2000 chars, no NUL |
| `cwd` | string | optional | **relative**, and may not resolve outside the workspace |
| `env` | `{NAME: string}` | optional | ≤ 32 keys, each `^[A-Z_][A-Z0-9_]*$`, values strings |
| `port` | `{range: [lo, hi], env?: string}` | optional | integers 1024–65535, `lo ≤ hi`, span ≤ 1000 |
| `devbrowser` | string | optional | empty falls back to worktree, then branch, then project |
| `web` | boolean | optional | a web app: preview its page once the port is taken, without waiting for it to answer HTTP. Ignored without a `port`, and reported back as `false` |
| `disabled` | boolean | optional | declared, but no button |

Keys not in that table are **kept as written**, by both the reader and the
editor. The reader ignores them; the editor round-trips them rather than
dropping a field somebody added by hand.

**Five placeholders, and a sixth is an error rather than an empty string:**
`${port}`, `${cwd}`, `${project}`, `${worktree}`, `${branch}`. They are expanded
in `run`, `cwd`, `devbrowser` and every `env` value. `${port}` additionally
requires the command to declare a range — **checked against the *merged*
command**, so a `run` in the shared file may use it while the local file
supplies the range.

At most 24 commands per file, and 64KB per file.

**Two files, merged by `id`.** `commands.json` is checked in;
`commands.local.json` is yours and should be excluded from the repository — the
bridge checks and reports when it is not. A local entry whose id the shared file
already declares is an **override** and supplies only what it changes; anything
else is a first definition and needs `label` and `run`. Merging is shallow per
key, except `env`, which merges key by key — so there is no way to *remove* an
inherited variable, only to give it a different value — and `port`, which
replaces wholesale.

### What the read answers

```
{ project, projectName, context, merged[], problems[], files[], limits, placeholders[], patterns }
```

- `context` is `{cwd, project, worktree, branch, port}` — what `${…}` expands to
  at the project root. `port` is always `null` here.
- `files[]` is one row per scope, weakest first, each
  `{scope, file, exists, parsed, stamp, size, writable, symlink, ignored,
  ignoredBy, commands[], text, problem}`. `scope` is `project` or
  `project-local`, the same two words `/api/prefs` uses.
  **`commands[]` is verbatim** — the entries exactly as the file has them,
  unvalidated and including keys this app does not model. That is the point: a
  client that seeded an editor from `merged` instead would write the merged
  answer back, and adding one local override would copy every shared command
  into a private file.
  `exists && !parsed` means the file is there and unreadable; `text` still
  carries the bytes so an editor can repair it, and `problem` is
  `{file, message}` with the parser's own sentence.
  `ignored` is `true`/`false` on the local row and `null` on the shared one, and
  `ignoredBy` names the matching rule as `<file>:<line>`.
- `merged[]` is the two files folded together and validated, each carrying
  `from` — the file that last set it. For showing inherited values, not for
  seeding an editor.
- `problems[]` is `{file?, id?, field?, message, informational?}`.
- `limits` is `{maxCommands, maxFileBytes, maxRunChars, maxEnvKeys,
  maxLabelChars}` and `patterns` is `{id, envKey}` as regular-expression source
  strings. They ride along so a form can label its counters and refuse a bad id
  without a second copy of the bridge's constants going stale.

### What a write has to send

Exactly one of `commands` (an array, replacing that file's own entries) or
`text` (the whole document, and the only thing that can repair one which no
longer parses). `version` is **not** in the body: the writer stamps it, because
a client that could send `version: 7` is a client that can write a file this
bridge then refuses to read. A structured write is serialised with two-space
indent and a trailing newline; a `text` write is stored byte for byte.

**`stamp` is required and `undefined` is a refusal**, unlike
`PUT /api/claude-config` where a single scalar patch may omit it. Every write
here replaces the whole array, so there is no write a read immediately
beforehand could make safe. `null` means "this file should not exist yet", which
is how a page that has never seen one asks to create it — so absent and null
must stay distinguishable in the JSON.

**The write is refused whole.** One bad entry and nothing is written, including
the good entries and including the file itself when it was being created. The
refusal reports *every* problem rather than the first.

| `code` | Status | |
|---|---|---|
| `scope` | 400 | not `project` or `project-local` |
| `dir` | 400 | missing, or outside the allowed roots |
| `body` | 400 | not exactly one of `commands`/`text`; wrong type |
| `stamp` | 400 | the precondition was left out |
| `invalid` | 400 | the document would not load; `problems[]` |
| `json` | 400 | `text` that does not parse, or is not an object |
| `version` | 400 | `text` whose `version` is not 1 |
| `stale` | 409 | changed since it was read; `stamp`, `text`, `commands` |
| `exists` | 409 | `stamp: null` against a file that now exists; `stamp` |
| `size` | 413 | over 64KB serialised |
| `readonly` | 403 | a symlink, or a `.tgxcode` that is one |
| `write` | 403 | not writable, or `.tgxcode` is a regular file |

An `invalid` refusal carries `problems: [{index, id?, field?, message}]`.
`index` is the position in the array you sent, and it is the row key rather than
`id`: an entry with a malformed id has no usable one, and a duplicate id names
two rows.

A success answers `{file, stamp, config}`, where `config` is the same shape the
GET returns — so a client can take the answer wholesale instead of patching its
own copy.

## Decisions locked in for a native client

These are cheap now and expensive later, so they are settled:

- **Bearer token**, which OkHttp sets trivially. The cookie exists for browsers.
- **SSE over HTTP/1.1, not WebSockets** — with a polling fallback, not a protocol
  change, when a transport buffers it. It is what the bridge speaks, and it is
  what survives an HTTP proxy. (One caveat: see the `cloudflared` buffering bug in
  `docs/remote.md` — it is a reason to pick a transport, not to change protocol.)
- **`?turns=K` (or `?tail=N`) on open, `/range` for earlier, `/since?offset=` to resume.** Never refetch a whole
  transcript on reconnect.
- **No dependency on the Electron shell.** There is exactly one native method
  (`app/preload.js` → `revealWindow`) and both of its call sites are already
  feature-guarded. Everything else comes over HTTP.
- **Push is not built.** When it is, it is FCM from the Android app, which needs the
  HTTPS origin that `docs/remote.md` sets up. Until then, a
  client only learns about an ask while it is connected — and see *Being connected
  is load-bearing* above for why that matters more than it sounds.

## Things that will bite

**The write surface 403s without `X-TGXCode-Client: 1`.** Reads work, writes
do not, and the message says `missing client header` rather than anything about auth.
See §*Authentication*.

**Behind Cloudflare Access, a missing header is HTML, not a 401.** `CF-Access-Client-Id`
and `CF-Access-Client-Secret` go on every request to an origin with Access in front,
the event stream included, and a request without them gets Access's redirect or login
page rather than anything from the bridge. See §*Cloudflare Access, when it is in front*.

**A newly created session 404s for about two seconds.** `POST /api/sessions` hands back
an id before `claude` has written a transcript to read. See §`POST /api/sessions`.

**Deleting a session whose process is still shutting down.** `DELETE` unlinks the
transcript, but an exiting `claude` may then write its bookkeeping (`last-prompt`,
`ai-title`) back to the same path — and the session reappears as an empty row with
0 turns. Stop it, wait, then delete; or delete twice. The second delete finds the
rewritten file within half a second; it used to `404` for up to 30 while the bridge had
not noticed it.

**A tool call is not final when you first see it.** It arrives with `status:
"pending"` and no `result`, and resolves later — either as a second copy of the same
`tool` event, or as a separate `tool-result` event when the call was in an earlier
chunk. Anything keyed on first sight, or handling only the first of those two shapes,
will show a permanently spinning tool. See §*A tool call resolves in one of two ways*.

**`runner` on a session summary is not the `runner-status` payload.** Six fields plus
`runtime` and `capabilities`, and `pendingPermission` is not among them. See
§`GET /api/sessions`.

**A bridge restart does not end a turn.** When `/api/health` reports a `sessionHost`,
every `claude` this bridge started runs in that host, and a restart hands it on rather
than killing it. A client reconnecting after the bridge went away will find:

- **The same session still `busy`, or `idle` with its turn finished.** A turn that
  ended while no bridge was up is reported with a `turn-complete` event as the new
  bridge starts, before any client can be connected to hear it. So a client that
  wants to know about it reads `lastResult` from the runner status rather than
  waiting for the event.
- **An approval card on a session nobody has looked at yet.** An ask raised while the
  bridge was down comes back as `pendingPermission` on the runner status and is
  answered on the usual route. It is not auto-denied for want of a window, because
  none has had time to reconnect; it waits, like any card left open.
- **Messages queued before the restart are still queued**, with new ids. Queue ids
  (`q…`) are not stable across a restart, so never keep one from before it.
- **Idle sessions keep their process.** An idle session can still be running a
  background command or subagent, so the bridge does not stop it on the way down.

A turn is still lost when there is no host (`sessionHost: null`), or when the host
itself is killed. The runner then reports `error`, and the next send starts a fresh
process with `--resume` as it always did. `atRisk` in `/api/health` counts exactly the
turns a restart would end.

**A `200` from `/api/fs/open` means Windows was handed the path, not that a window
appeared.** `explorer.exe` reports exit code 1 even when it works perfectly, so its
status says nothing and only a spawn failure is treated as an error. A file type with
no registered handler comes back `ok` and Windows shows its own *how do you want to
open this* dialog — which is the right outcome to report as success. Read `how`
rather than `ok` to find out what the user will actually see.

**`keyboard.bindings` is one key, and `PUT` replaces it whole.** A patch is per
key, and this key's value happens to be a map — so sending
`{"keyboard": {"bindings": {"view.live": "Alt+L"}}}` leaves that as the *only*
binding, not as one added to the rest. Send the whole map. Inside it, `null`
already means "unbound on purpose", which is why there is no per-entry spelling
for "back to the default": leave the id out instead. See §`PUT /api/prefs`.

**`files=1` has two `project-local` rows, and neither is necessarily the one you
would write.** The precedence chain is four files and the settings scopes are
three, because the main checkout's local file and the workspace's own are both
"project-local". Read `target` to find the file a `PUT` with a given `scope` and
`cwd` lands in; deriving it from the scope alone picks the wrong one from a
worktree. See §`GET /api/prefs`.

**A save into a file something stronger overrides changes nothing in force.**
`PUT /api/prefs` answers `200` with the settings that now hold, and they can be
identical to the ones before it — the write happened, and a project-local file
is still winning. Take `prefs` and `files` from the response rather than
assuming your value is now the answer.

**A saved Claude Code setting reaches the next session, not the ones running.**
Claude Code reads those files when a session starts. `PUT /api/claude-config`
returning `200` means the file was written, and a turn already in flight goes on
using what it read at startup — so a client that says "saved" and nothing else
has told the user something they will read as "in effect". `running` on
`GET /api/claude-config` is there to be said out loud. See §`GET /api/claude-config`.

**A `409` from `/api/claude-config` is not an error to retry.** It means the file
changed since the `stamp` you were given — most often because `claude` itself
appended a permission somebody approved mid-turn. The body carries the current
`stamp` and `text`; the fix is to show what is there now and let a person decide,
never to re-send with the fresh stamp, which would do the clobber the
precondition just prevented. There is no merge, deliberately: this bridge does
not own the schema, and `hooks` is an array where order matters. See
§`PUT /api/claude-config`.

**The `claude-config` event is a convenience; the `409` is the contract.** The
bridge watches these files and broadcasts when one moves underneath it, so a
view left open can repaint instead of finding out on its next save. But
`fs.watch` throws on some filesystems and silently does nothing on others, and a
project is only watched after it has been read — so a client that treats a
missing event as proof nothing changed will eventually clobber a permission rule.
Send the `stamp` and handle the `409`; the event only makes meeting it rare. See
the `claude-config` row in §*Server-sent events*.

**`permissions.allow` is a union, not an override.** Three paths — `allow`, `deny`
and `ask` — add up across every file in the chain, so the reflex borrowed from
`/api/prefs` ("the strongest file that mentions a key wins") produces two wrong
behaviours at once: an "overridden, so this has no effect" label over a rule that
is in force, and — worse — a client that seeds an editor from `effective.value`
and writes it back, which copies every inherited rule into whichever file it is
writing. That is not hypothetical; it is what the first version of this app's own
page did. Edit `files[].values` for the scope you are writing, not `effective`.
Look for `merged: true`. See §`GET /api/claude-config`.

**The two `CLAUDE.md` files both apply, and neither wins.** `/api/claude-docs`
returns two rows and they look exactly like the scope rows on the routes above,
which are a precedence chain. These are not. Claude Code reads the user file and
the project file and concatenates them, so the reflex — draw the tabs, label the
weaker one "overridden" — reports that a file has no effect when every line in
it is in force. There is no `effective` field on that route for the same reason:
there is nothing to compute. See §`GET /api/claude-docs`.

**`AGENTS.md` rows are in the same array.** Find a row by `kind` *and* `scope`.
See §`GET /api/claude-docs`.

**A `CLAUDE.md` edit does not reach a session that is already running — ever.**
This is worse than the settings case above, not merely the same. Claude Code
reads these files at startup and puts them *in the context*, so a running
session is not waiting to notice the change; it is holding the old text and will
hold it until it ends. "Saved" therefore means "the next session you start", and
a client that says only "saved" has told the user something they will read as
"in effect". See §`GET /api/claude-docs`.

**A truncated row has no text, and must not get an editor.** A `CLAUDE.md` past
`maxBytes` comes back with `truncated: true` and `text: null` rather than the
first 256KB — unlike `GET /api/sessions/:id/output`, which does clip, because
that feeds a viewer. Seed a text box from a truncated row and the box is empty;
save it and the file is empty. `size` and `stamp` are still there so the row can
explain itself. See §`GET /api/claude-docs`.

**A restart has no completion event.** The process that would send one is the process
being replaced. After a `200` from `POST /api/restart`, poll `GET /api/health` until
`pid` differs from the one the `200` returned — allow 45s, since the script waits 30s
for the replacement to answer. A `pid` that never changes does not mean it is still
working: it means the script decided not to restart, and `GET /api/restart` carries the
journal line saying why. See §`POST /api/restart`.
