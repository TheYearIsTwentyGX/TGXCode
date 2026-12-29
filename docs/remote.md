# Reaching this from a phone

The app's premise is watching sessions you are not sitting in front of, and until
now that stopped at the edge of the desk. This is how it reaches further.

Two halves, and they are independent:

- **The bridge** now authenticates and tells local from remote apart. That part is
  done and needs no configuration.
- **The transport** — how a phone reaches the bridge at all — is a deployment
  choice, and this document is the runbook for it.

The phone itself is the native Android app in `~/Other/tgxcode-mobile` (`~/Projects/tgxcode-mobile` on the current machine), a client of
the API in [`docs/api.md`](api.md). There was a phone-shaped web page at `/m` for a
while and it has been removed; everything below is about getting the bridge within
reach, which is the same problem either way.

## The constraint this is designed around

There is no port forwarding available here: the connection is AT&T Community
Wi-Fi for Apartments. It is also worth being blunt about what that network *is* —
`10.11.64.0/24`, shared with the building, with client isolation misconfigured in
both directions. You can see your neighbours; they can see you.

So "just bind the LAN" is not a mild convenience with a small caveat. It is
offering a service that can start processes on this machine to a subnet full of
strangers. The bridge refuses to do it without a second, explicit environment
variable, and this document does not recommend it.

Everything below keeps the bridge bound to `127.0.0.1`.


## What runs here: a named Cloudflare Tunnel

The phone gets an ordinary HTTPS URL, `https://tgxcode.com`, and needs nothing
installed. That matters most for a native Android client, which would otherwise
inherit a VPN dependency.

Free, and nothing to host — `cloudflared` runs on the machine with the bridge and
dials *out*, so there is no port to forward and no server to pay for. The tunnel
lives in the Cloudflare account, not on a machine, which is what makes moving it
cheap: see *Moving to a new machine* below.

### Use a domain whose DNS you do not mind moving

Cloudflare Tunnel needs the hostname to live in a Cloudflare zone, and on the free
plan that means the **whole zone's** DNS moves to Cloudflare. Keeping your existing
DNS and delegating only a subdomain is not a free path: partial (CNAME) setup is
Business plan, subdomain zones are Enterprise.

So do not move a domain that carries mail you cannot afford to lose. `twentygx.com`
is the example to avoid: its MX is `149900537.pamx1.hotmail.com`, the legacy
Windows Live custom-domain service, which is no longer provisioned — if that record
is ever lost there is no documented way to get a new one, only a move to paid
Microsoft 365. A second domain registered at Cloudflare costs a few dollars a year
and takes the question off the table entirely. That is what `tgxcode.com` is.

### Measured: a named tunnel streams, a quick tunnel does not

This is worth being precise about, because the distinction is the difference
between the phone feeling live and the phone looking broken — and the open
`cloudflared` issues only ever tested the half that fails.

| `/api/events` | Loopback | Quick tunnel | Named tunnel |
|---|---|---|---|
| `hello` | 0.04s | **never** | **0.29s** |
| Pings at 25s / 50s | on time | never | on time |
| Chunks in ~75s | 9 | **0** | **36** |
| `X-Accel-Buffering: no` echoed | yes | stripped | stripped |

A **quick** tunnel (`cloudflared tunnel --url …`, `*.trycloudflare.com`) buffers
completely: HTTP 200, `text/event-stream`, and zero bytes for 75 seconds while the
immediate `hello` and three pings are all held. That reproduces
[cloudflared#1449](https://github.com/cloudflare/cloudflared/issues/1449) and
[#199](https://github.com/cloudflare/cloudflared/issues/199).

A **named** tunnel on a real hostname streams properly — 36 chunks spread across
75 seconds, pings landing at 25.28s and 50.28s. Both strip the
`X-Accel-Buffering` header, so that header is not what makes the difference and
there is no config knob to reach for; the buffering lives in the quick-tunnel path
specifically.

**So the named tunnel is the supported setup, and SSE works on it.** Do not judge
this transport by a quick tunnel — that is a test of a different code path.

Those numbers were taken without Cloudflare Access in front. Whether SSE still
streams once Access is switched on has **not been measured**, because Access does
not exist on this hostname yet — see *Verify it* under Access below.

**A client should keep the fallback anyway**, and the Android app does: watch for
`hello` and switch to polling if it does not arrive within six seconds. It costs
nothing when the stream works (it never engages) and it is what makes a quick tunnel,
a corporate proxy, or some hotel network degrade into "a couple of seconds behind"
instead of "silently frozen". Polling was measured through the same tunnel at 62ms
for the board and 42 bytes for an empty transcript delta, so the degraded mode is
barely degraded. `docs/api.md` has the cadence.

### What exists, and where

In the Cloudflare account, shared by every machine that has ever run it:

- **Tunnel** `claude-sessions`, id `8fc8f334-b1fa-483f-8110-1fe6d2a4458e`. The
  name predates the rename and is only a label; nothing reads it but `cloudflared`.
- **Hostname** `tgxcode.com` — the apex, on a domain bought for this and nothing
  else. A CNAME to the tunnel, created once by `tunnel route dns`.

On the machine running the bridge (`<user>` below is that machine's Linux user):

- **Credentials** `~/.cloudflared/<tunnel-id>.json` and the login certificate
  `~/.cloudflared/cert.pem`.
- **Config** `~/.cloudflared/config.yml`, pointing at `http://127.0.0.1:45888`.
  `service install` copies it to `/etc/cloudflared/config.yml`, and **that copy is
  the one the service reads** — edit the home one and the service will not notice.
- **Binary** `/usr/local/bin/cloudflared`, mode 755.
- **Service** `cloudflared.service` under systemd, running
  `/usr/local/bin/cloudflared --no-autoupdate --config /etc/cloudflared/config.yml tunnel run`.
- **`TGXCODE_ORIGINS=https://tgxcode.com`** exported from `~/.profile`.

The machine this was first set up on (`dylan_hays`, Tailscale name `tg-dylanh`)
ran `cloudflared` straight out of `~/.local/bin` with no service. The current one
(`twentygx@TwentyGX`, WSL2 with systemd) runs it as above. The tunnel, the hostname
and the DNS record carried over untouched.

### Moving to a new machine

**A new machine needs no new tunnel.** The tunnel and its DNS route are in the
account; the machine only needs credentials for it and something running it. The
symptom of a machine move with nothing running is `https://tgxcode.com` answering
**Cloudflare error 1033** — "Argo Tunnel error", meaning Cloudflare has the route
but no `cloudflared` is connected to the tunnel behind it.

1. **Get `cloudflared`** into `~/.local/bin/cloudflared` (the `.deb` or the static
   binary from Cloudflare's releases — whichever; only the file matters here).

2. **Authorise the machine.** Opens a browser; pick the `tgxcode.com` zone. Writes
   `~/.cloudflared/cert.pem`.

   ```bash
   cloudflared tunnel login
   ```

3. **Fetch the existing tunnel's credentials** rather than creating a tunnel:

   ```bash
   cloudflared tunnel token --cred-file ~/.cloudflared/8fc8f334-b1fa-483f-8110-1fe6d2a4458e.json claude-sessions
   ```

4. **Write `~/.cloudflared/config.yml`.** A single service needs no `hostname`
   match — whatever is routed to the tunnel reaches the bridge, and the DNS route
   is the only thing that decides what that is:

   ```yaml
   tunnel: 8fc8f334-b1fa-483f-8110-1fe6d2a4458e
   credentials-file: /home/<user>/.cloudflared/8fc8f334-b1fa-483f-8110-1fe6d2a4458e.json
   edge-ip-version: "4"
   ingress:
     - service: http://127.0.0.1:45888
   ```

   `credentials-file` must be an absolute path: the service runs as root, for whom
   `~` is somewhere else.

   `edge-ip-version: "4"` was load-bearing on the first machine, which had no working
   IPv6 route — `cloudflared tunnel list` failed dialling Cloudflare over v6 while
   the same call succeeded over v4, and without the pin every reconnect burned a
   timeout first. It is harmless where v6 works. It must be a **string** — an int
   is rejected by the config parser.

   **`--url` on the command line does not override `ingress`.** It is echoed in the
   startup `Settings:` line, which makes it look like it took effect, but the config
   file's ingress rules are what route. To test against a different port, edit the
   config; do not trust the flag.

5. **Install it as a system service.** WSL needs systemd for this (`/etc/wsl.conf`
   with `[boot] systemd=true`). The obvious command fails:

   ```console
   $ sudo cloudflared service install
   sudo: cloudflared: command not found
   ```

   because sudo's `secure_path` does not include `~/.local/bin` — and a system
   service should not be running a binary out of a home directory that is mode
   `0700` anyway. Install the binary system-wide, and name the config explicitly so
   the service is built from yours:

   ```bash
   sudo install -m 755 ~/.local/bin/cloudflared /usr/local/bin/cloudflared
   sudo cloudflared --config /home/<user>/.cloudflared/config.yml service install
   systemctl status cloudflared
   ```

   The unit runs with **`--no-autoupdate`**, so updates are manual: repeat the
   `install` line with a newer binary and `sudo systemctl restart cloudflared`.

6. **Tell the bridge the hostname**, or every request comes back
   `403 {"error":"unexpected host"}` — the DNS-rebinding guard, which has no way to
   know about your domain until you say so. In **`~/.profile`**:

   ```bash
   export TGXCODE_ORIGINS=https://tgxcode.com
   ```

   That file rather than the app, because the Windows shell starts the bridge with
   `wsl.exe bash -lc`, and a login shell reads `~/.profile` (unless a
   `~/.bash_profile` or `~/.bash_login` exists — then that one, and this line belongs
   there instead). Setting it in `app/main.js` would work too and would need a
   rebuild, which is worse. **A running bridge does not pick this up**; it applies
   at next start.

   **Not every start is a login shell**, and this is the one that bites.
   `scripts/restart-bridge.sh` starts `bridge/launch.sh` with the *caller's*
   environment — an agent's session, `npm run land`, cron, a terminal that never
   read `~/.profile`. A bridge started from one of those without the variable
   answers every tunnel request `403 unexpected host`, and the phone goes dark until
   somebody restarts from a login shell:

   ```bash
   bash -lc 'cd ~/Projects/TGXCode && bash scripts/restart-bridge.sh'
   ```

   `bridge/launch.sh` now closes that: when neither `TGXCODE_ORIGINS` nor its old
   name is set, it reads the value out of `~/.profile` in a subshell and exports
   only that. A variable set to empty on purpose is left alone. So the profile line
   is still the place to put it, and every start path honours it.

7. **Check it end to end:**

   ```bash
   curl -s https://tgxcode.com/api/health     # "ok": true, "remote": true
   ```

8. **Pair the phone** — *Settings → Connect a phone*, with `https://tgxcode.com` in
   *Reachable at*. The link is pasted into the Android app; see step 5 of the
   Tailscale setup below for what the link carries — it is the same link.

### Put Cloudflare Access in front of it

This is the real cost of not using Tailscale, and it is not the money. A tailnet
means only your own devices can reach the bridge at all. A public hostname means
anyone who finds it reaches the door, and the only thing behind that door is one
bearer token that never expires. Access puts a second, independent credential at
Cloudflare's edge, so a request without it never reaches this machine.

**Do not switch Access on until the Android app sends the service-token headers,
and the phone has that build.** The moment the policy is saved, every request
without them is turned away at the edge, and a phone that does not send them is
locked out with nothing on this machine to tell you why. Build and install the app
first, enter the client id and secret in it, *then* create the application.

Free for up to 50 users. Menu names below are the Zero Trust dashboard's as of
2026-10; Cloudflare renames things, so trust the shape over the words.

#### 1. Create a service token for the phone

*Zero Trust → Access controls → Service credentials → Service Tokens → Create
Service Token.* Name it for the device (`pixel`, say), pick the longest **Service
Token Duration** offered, and **Generate token**.

You get a **Client ID** (ends `.access`) and a **Client Secret**. The secret is
shown **once** — copy both into the app's settings, or a password manager, before
leaving the page.

While you are there: *Notifications → Add → Expiring Access Service Token* mails
you a week before it lapses. A token that expires is the phone locked out again,
so turn it on.

#### 2. (Optional) Enable one-time PIN for a browser

Only if you also want to open `https://tgxcode.com` in a phone browser.
*Zero Trust → Integrations → Identity providers → Add new identity provider →
One-time PIN.* Access then mails a code to any address a policy allows.

#### 3. Create the application

*Zero Trust → Access controls → Applications → Create new application →
Self-hosted and private → Add public hostname*, and pick `tgxcode.com` from
**Domain**, leaving the subdomain and path empty so it covers everything —
`/api/*`, `/api/events`, `/pair` and the page itself.

**Session Duration:** the longest the dropdown offers. It governs the
`CF_Authorization` cookie a browser login gets (the default is 24 hours). The
phone app's service token does not depend on it — it sends its headers on every
request — but a browser does, and **a session that expires mid-use is a redirect
to the Access login page**: a navigation lands on the login form, and a `fetch` or
the `/api/events` stream gets a cross-origin redirect it cannot follow, so the page
looks frozen or 401-ish until it is reloaded.

#### 4. Policies on that application

Under **Access policies**, add:

- **Phone app** — Action **Service Auth**, Include **Service Token** → the token
  from step 1. *Service Auth*, not *Allow*: with *Allow*, Access ignores the
  headers and asks for a login the app cannot complete.
- **(Optional) Me, in a browser** — Action **Allow**, Include **Emails** → your
  address. Pairs with the one-time PIN from step 2.

Leave **Block** and **Bypass** out. Applications are deny-by-default, so anything
matching neither policy is refused.

**Strict service token authentication** (*Access controls → Access settings →
Manage service tokens*) is worth knowing about. With it on, a failed request gets
`401`/`403` instead of a redirect, no `CF_Authorization` cookie is handed back, and
**Allow policies are ignored** — so it rules out the browser policy above.
Cloudflare turns it on, irrevocably, for organisations created on or after
2026-10-05. The account `tgxcode.com` lives in is older, so it should be off; check
before relying on the browser policy.

#### 5. Verify it

From any machine, after saving:

```bash
# Without the token: Access answers, not the bridge — a 302 to
# <team>.cloudflareaccess.com (or a 401/403 with strict mode on). Never JSON.
curl -si https://tgxcode.com/api/health | head -5

# With it: the bridge's own JSON.
curl -s https://tgxcode.com/api/health \
  -H "CF-Access-Client-Id: <client id>" \
  -H "CF-Access-Client-Secret: <client secret>"
# {"ok": true, "remote": true, …}

# And the live channel — `event: hello` should arrive within a second, then a
# ping every 25s. Ctrl-C after the second ping.
curl -sN https://tgxcode.com/api/events \
  -H "CF-Access-Client-Id: <client id>" \
  -H "CF-Access-Client-Secret: <client secret>" \
  -H "Authorization: Bearer $(cat ~/.local/share/tgxcode/token)"
```

The last one is the measurement that has not been made: the SSE table above is
without Access. If `hello` never arrives through Access but does without it, the
app's polling fallback will keep it working, and this document should get a new
row.

#### What Access changes for a client, and what it does not

- **Two more headers on every request**: `CF-Access-Client-Id` and
  `CF-Access-Client-Secret`, on `/api/*`, on the `/api/events` stream and on
  `/pair` alike. Access authenticates each request; there is no "first request".
  `docs/api.md` §*Cloudflare Access* is the client contract.
- **The bridge token is still required.** Access is in front of the bridge, not
  instead of it. The bridge does not know Access exists, does not validate the
  `Cf-Access-Jwt-Assertion` header Access adds, and still answers `401` to a
  request without its own token.
- **Local/remote classification does not change.** `bridge/auth.js` decides from
  the socket, the `x-forwarded-*` headers `cloudflared` sets, and the `Host` it was
  addressed to. Access adds `Cf-Access-*` headers, which nothing reads, and
  rewrites none of the three — so a request through the tunnel is `remote` with or
  without Access, as it should be.
- **Pairing needs nothing.** *Settings → Connect a phone* builds the link from
  *Reachable at* and the token; neither involves Access. The Android app parses the
  token out of the link and never fetches `/pair`. A phone *browser* opening the
  link meets the Access login first (the Allow policy), then the bridge's own
  handshake.

The refusals in the bridge still apply behind all of this — no pty, no
`bypassPermissions`, no restart — but they are a third line now, not the first.

### Dev servers on the phone

The phone can open a dev server running here — Vite on 5173, say — as
`https://5173.tgxcode.com`, in a WebView inside the app. The request comes through
this same tunnel to the bridge, which sends it on to `127.0.0.1:5173` by looking at
the hostname (`bridge/preview-proxy.js`; `docs/api.md` §*Dev servers on the phone*
is the contract). One level of subdomain only, because the free Universal SSL
certificate covers `*.tgxcode.com` and nothing deeper. It costs nothing.

**What it exposes.** Only ports that a session is running a web server on (the dev
server chips the phone already shows, and only those that answered as HTTP), or a
project command marked `web: true` that is running. Never the bridge, a development
bridge, DevBrowser, the desktop preview's control endpoint, a database a session
holds, or anything else listening. Getting in takes the phone's pairing token,
traded for a one-minute, one-use ticket and then a 12-hour cookie that opens that
one port's subdomain and nothing else. The bridge token itself never goes into the
WebView, and a request that carries it to a dev server is refused. Every answer is
marked `Cache-Control: private, no-store` so Cloudflare cannot hand an authenticated
page to somebody else. *Settings → Browser preview → Let the phone open dev servers*
is the switch: on by default; off answers 403 on every such hostname at once.

**What turning it off does not do** is sign a phone out of a page it has already
opened; it blocks it while it is off. To revoke, rotate the token — delete
`~/.local/share/tgxcode/token`, restart the bridge, pair the phone again — which
invalidates every preview cookie along with the pairing.

**Setup.** The bridge needs nothing new: the domain comes from `TGXCODE_ORIGINS`,
which is already `https://tgxcode.com` (`TGXCODE_PREVIEW_PROXY_SUFFIX` overrides it).
Cloudflare needs three changes, all yours to make — the bridge changes nothing in
Cloudflare or in `/etc`:

1. **Point every subdomain at the tunnel.** One wildcard CNAME, proxied:

   ```bash
   cloudflared tunnel route dns claude-sessions '*.tgxcode.com'
   ```

   (`claude-sessions` is the tunnel's name; its id is
   `8fc8f334-b1fa-483f-8110-1fe6d2a4458e`, which works in its place.) The quotes keep
   the shell from expanding the `*`. In the dashboard it shows as a `CNAME` named `*`
   to `8fc8f334-….cfargotunnel.com`, orange-clouded.

2. **Let the tunnel route those names to the bridge.** Look at the config the service
   actually reads:

   ```bash
   sudo cat /etc/cloudflared/config.yml
   ```

   If its `ingress:` is the single catch-all `- service: http://127.0.0.1:45888` (as
   `~/.cloudflared/config.yml` is), **nothing needs changing**: a catch-all sends every
   hostname routed to the tunnel to the bridge, the new ones included. If it has
   `hostname:` rules, add the `*.tgxcode.com` rule **above the catch-all** (rules are tried in order,
   and the catch-all must stay last):

   ```yaml
   ingress:
     - hostname: tgxcode.com
       service: http://127.0.0.1:45888
     - hostname: "*.tgxcode.com"
       service: http://127.0.0.1:45888
     - service: http_status:404
   ```

   Then restart the service, and make the same edit to `~/.cloudflared/config.yml` so
   the two do not drift:

   ```bash
   sudo systemctl restart cloudflared
   systemctl status cloudflared
   ```

   Do not set `originRequest.httpHostHeader`: the bridge routes on the `Host` the phone
   sent.

3. **Bypass the cache for those names**, as a second layer behind the bridge's
   `no-store`. Cloudflare caches by file extension (`.js`, `.css`, images) and ignores
   cookies in its cache key. *Dashboard → tgxcode.com → Caching → Cache Rules → Create
   rule*:
   - **Rule name:** `No cache for dev-server previews`
   - **If incoming requests match… → Custom filter expression → Edit expression:**
     `(ends_with(http.host, ".tgxcode.com"))`
   - **Cache eligibility:** *Bypass cache*
   - **Deploy.**

   Cache Rules are on the free plan. The apex `tgxcode.com` is not matched (no leading
   dot), and it needs no rule: the bridge's API answers `no-store` already.

4. **Cloudflare Access is still off** (*Put Cloudflare Access in front of it*, above).
   That was true before this and is unchanged by it: what stands in front of a
   preview is the pairing token, traded for the per-port cookie. Access on the apex
   leaves previews alone. Access on `*.tgxcode.com` would also put its login in front
   of the WebView, which the app cannot satisfy with its service-token headers on
   every sub-request — so not that one, for now.

**Check it** with a dev server running (5173 here), from anywhere:

```bash
# No cookie: the bridge's 401 page, never cached.
curl -si https://5173.tgxcode.com/ | grep -iE '^(HTTP|cache-control|cf-cache-status)'

# A ticket, then the page with it.
TOKEN=$(cat ~/.local/share/tgxcode/token)
URL=$(curl -s -X POST https://tgxcode.com/api/preview/proxy/ticket \
  -H "Authorization: Bearer $TOKEN" -H 'X-TGXCode-Client: 1' \
  -H 'Content-Type: application/json' -d '{"port":5173}' | python3 -c 'import json,sys; print(json.load(sys.stdin)["url"])')
curl -s -c /tmp/jar -L "$URL" | head -5
curl -si -b /tmp/jar https://5173.tgxcode.com/ | grep -iE '^(HTTP|cache-control|cf-cache-status)'
rm /tmp/jar
```

The first answers `401` and the last `200`, both with `cache-control: private,
no-store`, and `cf-cache-status` is `DYNAMIC` or `BYPASS`, never `HIT`. A `404` with a
cookie means the port is not one the phone may open: check that its chip shows on
the board, or that the command says `web: true`.

**Live reload** works when the dev server's client connects back to the page's own
origin. Vite's sometimes aims at `:5173` directly, which the phone cannot reach; then
HMR stays disconnected and the page still works; reload it by hand.

## The alternative: `tailscale serve`

**Not set up on the current machine** — its Windows side has no Tailscale. This
is the alternative to the tunnel above, and what ran on the first machine; it is
kept because it is the stronger privacy story (only your own devices can reach the
bridge at all) at the price of a VPN app on the phone.

Free, no server to pay for, no port forwarding, and outbound-only — it makes an
outbound connection and relays through Tailscale's DERP servers when direct NAT
traversal fails, which is the shape you want when neither end has a reachable
address.

**Why the bridge never has to leave loopback.** WSL runs with
`networkingMode=mirrored`, so Windows reaches the bridge on `127.0.0.1` — this is
how the Electron shell already talks to it. `tailscale serve` runs on the *Windows*
side and proxies to that same loopback address. The socket stays where it is; only
Tailscale is exposed, and only to your own devices.

**On a Linux host the same argument is shorter.** There is no boundary to cross:
`tailscale serve --bg --https=443 http://127.0.0.1:45888` runs on the machine the
bridge is on, proxying to the same loopback socket. Everything below that says
"from PowerShell" is then just a shell, and `tailscale.exe` is `tailscale` —
`/api/pairing` already looks on `PATH` before it looks on the Windows host, so
*Settings → Connect a phone* needs no change.

### Setup

1. **Check Tailscale is up.** The bridge's public name is
   `<machine>.<tailnet>.ts.net` — on the first machine that was
   `tg-dylanh.taild5c420.ts.net`.

   ```powershell
   tailscale status
   ```

2. **Enable HTTPS certificates for the tailnet**, once, in the admin console
   (*DNS → HTTPS Certificates*). If `tailscale status --json` reports
   `CertDomains: null`, it is not done, and `--https=443` will not work until it
   is.

   It matters for more than comfort: it is the difference between a token that only
   Tailscale can see and one that anything on the path can read. It is also what
   FCM push will need if it is ever built — see the note in `docs/api.md`.

3. **Publish the bridge**, from a Windows shell:

   ```powershell
   tailscale serve --bg --https=443 http://127.0.0.1:45888
   tailscale serve status
   ```

   Until certificates are enabled you can prove the plumbing over plain HTTP, which
   is how the chain below was verified:

   ```powershell
   tailscale serve --bg --http=8099 http://127.0.0.1:45901   # a dev bridge
   tailscale serve --http=8099 off                           # and away again
   ```

   **This path was confirmed working** on the first machine. A request to
   `http://tg-dylanh.taild5c420.ts.net:8099/api/health` from the Windows host
   reaches the WSL bridge and comes back with `"remote": true`, with `root` and
   `home` withheld — so Tailscale's `x-forwarded-*` headers are arriving and the
   classification in `bridge/auth.js` is reading them correctly against the real
   proxy. The refusals fire over the same path: `/api/terminals/*` and
   `bypassPermissions` both 403 while `/api/sessions` and `/api/overview` are fine.

4. **Install Tailscale on the phone** and sign in to the same tailnet.

5. **Pair the phone.** In the desktop window, open *Settings → Connect a phone*.
   **Show QR** draws the link as a code to scan; it comes down after a minute, and
   anybody who can see the screen meanwhile can scan it too.
   It asks the bridge what this machine is actually called — `/api/pairing` shells
   out to `tailscale` on `PATH`, or `tailscale.exe` on the Windows host when there
   is none — so the link comes prefilled and correct, and the note
   underneath tells you whether `tailscale serve` is already pointing at this port
   or still needs running. Or build it by hand:

   ```bash
   echo "https://$(/mnt/c/Program\ Files/Tailscale/tailscale.exe status --json \
     | python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))'
     )/pair?token=$(cat ~/.local/share/tgxcode/token)"
   ```

   Get that link onto the phone and paste it into the Android app's settings form,
   which keeps the token and sends it as `Authorization: Bearer` from then on. The
   app never fetches `/pair`; it only wants the token out of the query. Opening the
   link in a phone browser still works too — it trades the token for a year-long
   `HttpOnly` cookie — but that only signs *that browser* in, and there is no longer
   a phone page for it to be signed in to.

   **If the app says it is not paired**, the token is wrong, mistyped, or from before
   the bridge last created one. The bridge log says so plainly:
   `rejected GET /api/sessions from <ip> — no valid token`.

6. **Test it properly — with Wi-Fi off.** On the same Wi-Fi you may be talking
   directly over the LAN and learn nothing. Cellular is the test.

### Is the free tier enough?

Yes, with a lot of room. The Personal plan allows 6 users and unlimited *user*
devices; the per-plan caps apply to *tagged* infrastructure devices and to a
1,000-minute-per-month ephemeral-node pool, and this uses neither — one user, two
devices.

Bandwidth has no published cap, and only DERP-relayed traffic is rate-limited at
all. This pair will probably land on DERP, since one end is behind the apartment
NAT and the other is on cellular CGNAT. It does not matter: the payload is JSON
deltas and SSE events, the `overview` channel is deduplicated server-side and sends
nothing when nothing has changed, and the one bandwidth-hungry surface — terminal
streaming — is refused remotely anyway.

### Do not use `tailscale funnel`

`serve` publishes to your tailnet. `funnel` publishes to the internet. The bridge
can start processes on this machine; it should not be on the public internet behind
a single bearer token.

## Last resort: binding the LAN

```bash
TGXCODE_HOST=0.0.0.0 TGXCODE_ALLOW_REMOTE_BIND=1 npm run dev
```

The token is required, the remote refusals apply, and every remote request is
logged. It is still the shared building subnet, over plain HTTP, and it only works
at home. Two variables, so it cannot happen by accident.

## What a phone can and cannot do

The rule, from `docs/plans/14-bridge-security.md` §C: a phone should be able to
watch, and to answer what a session is blocked on. It should not be able to reach
past the app into the machine.

**Allowed:** reading sessions and transcripts, the live board, answering
permissions, plans and questions (and, once you switch it on, an agent's ask for a
secret: see *A secret typed on a phone*), sending messages, stopping a turn, starting an
ordinary session, refreshing the quota reading, and answering the questions an
orchestrator's brief puts to the user — the answer travels as an ordinary `/send`,
and `POST /api/sessions/:id/orchestrator/decisions/:decisionId/answered` only
records that it was given, which is a write to the app's own state and nothing
further.

That last one is the newest and the one worth justifying, since it is a non-GET
that starts a process. `POST /api/quota/refresh` runs the quota beacon — a
few-second `claude` in a directory the user has already named and trusted, which
the bridge performs unattended on a timer anyway. It is allowed because the `GET`
beside it is open precisely so somebody can decide from a phone whether there is
room to start something, and a stale percentage is the whole problem with doing
that. It is not the class of thing `/api/runs` and `/api/commands/run` are
refused for: those execute whatever a repository declares, this executes one
fixed operation with nowhere new to reach, and only one can be in flight at a
time so it cannot be turned into a fan of processes.

**Answering an agent's new-project card is allowed, unless it makes a public
repository.** `create_project` (docs/api.md §*New projects*) raises a card listing
every effect: the folder, git, the repository and its visibility, every seed file's
text, and the session it starts with its first message and mode. A phone may deny any
of them, and may approve one that makes **no repository or a private one**:
`POST /api/projects/asks/:id/approve`. That looks like a contradiction of the
`POST /api/fs/mkdir` and `POST /api/github/publish` rows below, and the difference is
who proposes and what can be seen. Those routes let a phone *reach in*: name a folder,
push whatever a directory holds without seeing it. Here an agent on this machine
proposes, the phone only consents, and what reaches GitHub is exactly the seed files
the card shows, in a folder that did not exist before. It is the same act as approving
a tool call that runs `mkdir`, which a phone already may. Three limits keep it there:
the session it starts is held to the phone's own mode rule (`dontAsk` and
`bypassPermissions` cannot be approved remotely, and the tool never offers
`bypassPermissions` at all); asking for a project, `POST /api/projects/ask`, and the
dry run `GET /api/projects/check` are refused remotely; and **a public repository is
approved at the desk** — 403 with `remote: true`, and `remoteApprove: false` on the
ask so the card shows Deny alone. Publishing is the one effect on the card that cannot
be taken back, and a leaked token should not be able to make anything public. With
nobody watching, a card is denied at once unless a push endpoint is registered, when
it waits `push.holdMinutes` like any other ask. `projects.autoApproveUnder`, which
skips the card for a plain project under a chosen folder, is user-only and set at the
desk (`PUT /api/prefs` is refused remotely), and never applies to a repository.

**`POST /api/projects/new` is allowed remotely**, unless the desk turns
`projects.fromPhone` off (it is on by default). It is a person on the phone making a
new, empty project folder, with `git init` if they ask, and nothing else: no GitHub,
no files, no session. That is less than a phone can already do by starting a session
in an existing folder and approving its `mkdir`. The path rules are create_project's,
which are stricter than `POST /api/fs/mkdir`'s: new or empty, not inside another
repository, and realpath'd inside the roots. `/api/fs/mkdir` stays refused, because
it is the desktop picker's route and there is no reason to widen it as well. The
switch is user-only and set at the desk, so a leaked token cannot turn it back on.

**`POST /api/notify`, which `tgx notify` calls, is allowed remotely.** It files a loud
notification row of type `external` and pushes it like any other. A phone posting one
mostly notifies itself, but a script on another machine behind the same pairing
(a CI job, a home-automation hook) is the case the route is for, and refusing it
would push those callers to `/send`, which is more power, not less. It grants
nothing beyond being noticed: the text is data, clipped to 500 characters, never run
or rendered as markup, and a `sessionId` must name a session that exists. What it
can do is buzz a phone, so it is rate-limited, **30 a minute for the whole bridge**,
not per caller, because a flood is a flood whoever sends it. A setting of the user's
(Settings › Push, *Other*) can still silence it.

**`POST`, `GET` and `DELETE /api/notify/requested` are allowed remotely too**, for the
same reasons: a requested notification (`notify_user`) is data, clipped to 80 and 200
characters, about a session that must exist. The phone needs them to arm "tell me when
this turn ends" and to cancel it. What one can do is buzz the phone louder than
anything else, so the rationing is tighter than `/api/notify`'s: the same text for the
same session is refused for 15 minutes, and there are at most 3 per session and 12 for
the whole bridge in any 10 minutes. The user's own switches (Settings › Push,
*An agent sends a notification you asked for*, and the per-browser one beside the
desktop switch) silence it.

**A ticket for a dev server, `POST /api/preview/proxy/ticket`, is allowed too**, the
one exception under `/api/preview/`. The rest of that prefix drives the preview in a
window on this desktop; a ticket drives nothing. It is good once, for a minute, for
one port that is already a detected dev server or a running web command, and it
opens only that port's subdomain (*Dev servers on the phone*). The subdomains' own
traffic never reaches the refusals at all: it is routed by hostname before the API,
behind the switch, a per-port cookie and the port allowlist.

**A session's budget, `PUT /api/sessions/:id/budget`, is allowed too.** A phone may
already start turns and stop them, so capping what they spend is no new power;
raising a cap is the same as sending another message.

**PR autopilot's toggle, `POST /api/autopilot`, is allowed too**, and its sibling,
**Merge when ready**, is not (table below). Turning Auto-fix on has the bridge send the
PR's own session a message when the PR moves. A phone can already send that session
any message through `/send`, so the toggle grants nothing a phone did not have. Three
things bound it:

- the wake goes out in the session's own mode, so it cannot escalate one;
- it reaches only the session that raised the PR;
- it stops after the attempt cap (3 by default, 10 at most).

**Firing a schedule's API trigger, `POST /api/schedules/:id/fire`, is allowed too**, on
the terms `POST /api/schedules/:id/run` already has, and for the same reason a phone may
press Run now: the run is local, and nothing about it is chosen from the phone except
a short text. Four things bound it:

- **It cannot escalate.** The run uses the schedule's stored mode, and the caller is
  passed to `modeRefusal`, so a remote caller gets a 403 for a schedule in
  `bypassPermissions` or `dontAsk` — the rule `PATCH` already applies to the stored mode,
  so a phone cannot fire what it could not have started or armed.
- **It reaches nothing new.** The directory, prompt and mode were fixed at the desk (or
  by a remote under the rule above), inside `TGXCODE_ROOTS`. Only `api`-triggered rows
  accept it, so a schedule nobody opted in cannot be poked.
- **The one new input is bounded and quoted.** At most 4000 characters, and the agent
  sees it only inside a nonce-marked block that is defanged (markers, and `@path` file
  mentions) and labelled as data by the bridge's own words around it — see
  `docs/api.md` §Event and API triggers.
- **It is capped and recorded.** The global create limit applies, every call is a
  delivery on the schedule's card, and `eventId` makes a retry safe.

A leaked token could already send any words to any session through `/send` and start
sessions with `POST /api/sessions`; this grants less than either.

**Refused, with a 403 from the route rather than a missing button:**

| | Why |
|---|---|
| `bypassPermissions`, `dontAsk` | Runs everything unasked. A deliberate choice at the desk, not one tap away on a device that might be in someone else's hand. Refused on send too, so a session cannot be escalated after the fact — and on `POST /api/sessions/:id/wake` when the session already runs in one of them, since a wake-up resumes it in its own mode and would otherwise be a remote send in that mode. `permissionMode: "keep"` on send follows the wake-up's rule for the same reason: it resolves to the session's current mode, and when that is one of these two a remote caller gets the same 403, so a phone cannot keep a mode it could not have set. (A named mode is refused before the session is looked up; `"keep"` needs the session, so it is refused after, and an unknown id is a 404.) |
| `/api/terminals/*` | A raw pty. Everything else is mediated by the app; this is a shell, and a leaked token that reaches it has the machine. |
| `/api/devservers/stop` | Acts on processes the person at the desk is using. |
| `/api/accounts/*`, **every method** | Signs in to a login on this machine, or renames, re-points, checks or deletes one. The GETs under it are refused too: they hold the address of a sign-in in progress. `GET /api/accounts` itself stays open, because choosing which account a chat runs on is as fair from a phone as choosing its model, but it leaves out the email and organisation. |
| `/api/restart`, **both methods** | Restarts the bridge, pulling the checkout first (a bundled bridge has none, and only restarts) — the same processes, plus a `git pull` into the checkout the desk is running. The GET is refused too: it is the restart journal, which names the checkout and what a restart decided about it, and a phone has no use for it. |
| `/api/shell-build*`, **both methods** | Builds an installer for the desktop this bridge runs on, and publishes it to the feed that desktop installs from. The GET names the checkout's branch and commit and only means something compared with a shell on that desktop. |
| `POST /api/claude-version/update` | Runs Claude Code's updater on this machine, replacing the binary every session here starts. `GET /api/claude-version` stays open: which version is installed is harmless, and a phone is a reasonable place to notice sessions running an old one. `GET /api/codex-version` is open for the same reason and has no update route beside it, and so is `GET /api/runtimes`, which says which runtimes are installed and at what version. |
| `POST /api/wispr/press` | Types on this machine's keyboard — a Wispr Flow chord, into whichever window has the focus. From anywhere else that is a keyboard nobody is at, and `GET /api/wispr` answers `available: false` to a remote caller so its page never draws the button. |
| `/api/sessions/:id/reveal`, `POST /api/fs/open`, `/api/devbrowser/*` | Drives windows on the host's desktop — Windows' under WSL, the local one on a Linux machine; the refusal does not care which. Pointless from a phone either way — and `/api/fs/open` hands that desktop a path out of a transcript to launch, which is a thing to do while sitting in front of it or not at all. It is also the reason a remote page is served no `tgx-host` meta tag: with nowhere for a path to point, the transcript draws it as text rather than as a link whose click would 403. |
| `POST /api/sessions/:id/handoff` | Starts a turn in a session nobody is looking at, and wakes one that has no process at all. Reasonable for an agent on this machine that just changed something the other session depends on; not reasonable to reach in for from a phone, where a leaked token would mean every session on the machine spending tokens on words nobody typed. Note that a phone *may* still send to a session through `/send` — the difference is that a person is choosing the session and the words, one at a time. |
| `POST /api/sessions/:id/orchestrator/{spawn,next,send,answer,read,stop,close,summary}`, `POST /api/sessions/:id/report` | An orchestrator's own tools, and a worker's. They start sessions in fresh worktrees, answer those sessions' prompts and hand them work — the `handoff` row above several times over, on the machine's behalf rather than a person's. Reading the payload, changing its settings, dismissing an item, recording a decision's answer, Resume, Move to main checkout and Move to… (`…/orchestrator/move`, and cancelling one) stay open: a phone is a reasonable place to watch an orchestrator, answer what it asked, and restart one the usage cutoff stopped. Moving one ends its process and changes where the next message starts it, but it starts nothing and touches no files, so it is no more than a Stop. `read` is refused although its `digest` mode only reads, because `ask` mode sends a message and the route is one route; the desktop's worker drawer reads progress through it, so a desktop page opened remotely shows "could not read its progress" there and nothing else. |
| `POST /api/sessions/:id/open` | `tgx open`: raises the desktop window and shows a session there. A window nobody is in front of is the row above's reason. An `/api/events` stream from a remote caller is never counted as a desktop window either, whatever it says. |
| `POST /api/sessions/:id/open-file` | Opens a repository file in its default program — a window on this machine's desktop, which is the row above's reason. It has a second one the others do not: pointed at a `.ps1` or an `.exe` in the checkout, Windows will run it, and at a `.desktop` or an `.AppImage`, so will a Linux desktop. That is strictly less than `/api/terminals/*` already grants and is refused for the same reason. Its sibling `GET /api/sessions/:id/diff` is **not** refused — a diff is a read, its bytes already reach a phone inside the tool results it renders, and it is scoped to the session's own repository root rather than only to the allowed roots. A file extension denylist was once considered and rejected here, on the grounds that it would refuse opening the script you were editing; that was wrong about what the denylist costs, and the route now applies `isLaunchable` — see `docs/api.md`. It refuses nothing, it *reveals* the file in its folder instead of launching it, so the cost is a click. The remote refusal on this route stands regardless: it is about whose desktop the window appears on, not about what the file is. |
| `POST /api/sessions/:id/checkpoints/:cid/restore` | Writes a file checkpoint back over a working tree on this machine, deleting what the checkpoint lacks. It is undoable (an undo checkpoint is taken first) and previewed, but the preview is the point: a restore is a decision for somebody looking at the files, and a leaked token should not be able to roll a checkout back. Its neighbours `GET …/checkpoints` and `GET …/checkpoints/:cid/preview` are **not** refused, for `GET …/diff`'s reason: reads, scoped to the session's own repository. |
| `POST /api/projects/ask`, `GET /api/projects/check`, and `POST /api/projects/asks/:id/approve` for a **public** repository | Asking for a new project is an agent on this machine calling `create_project`, and the dry run names paths on it; neither is a phone's. Approving a card that makes a public GitHub repository is refused for the reason in *Allowed* above: it cannot be taken back. Approving any other project card, denying one, and `GET /api/projects/asks` stay open. |
| `POST /api/fs/mkdir` | Writes to the filesystem. `GET /api/fs` stays allowed, and the asymmetry is the point: reading the tree answers "where could a session start", and a phone may already start one. Creating a directory is reaching past the app into the machine. A phone's way to make a new project is `POST /api/projects/new` instead (see above), which the desk can switch off. |
| `POST /api/sessions` with `worktree` | Starting an ordinary session stays allowed; starting one in a *new worktree* is not. It runs `git worktree add`, which creates a directory and a branch in a repository on this machine — the `POST /api/fs/mkdir` row above, plus a ref. Refused whatever the mode, before the create limit is charged, and before the directory is even resolved, so the answer says nothing about whether `cwd` is a repository. |
| `POST /api/pr-review/fix` that needs a new worktree | The same rule, reached another way. Fixing a review finding runs on the pull request's branch: where a worktree already has it checked out, a remote caller may start the session there, as it may start any session; where the bridge would have to fetch the branch and `git worktree add` it, the request is refused exactly as `worktree` on `POST /api/sessions` is. The mode refusal and the create limit apply as they do there. |
| `POST /api/github/publish` | Creates a repository under the account `gh` is logged in as on this machine, and pushes this machine's files to it. Both are outward-facing, and the files are what a phone cannot see before sending. The `GET /api/github/*` reads stay allowed, the issue routes in the next row excepted: which account and which organisations, and what a directory is. |
| `GET /api/github/issues`, `GET /api/github/issues/:number` | The exception among those reads. They return the titles, bodies and comments of a repository's issues, private ones included, through the user's own `gh` login, and spend its API quota. The only client is the desktop's New session dialog; there is no mobile web and the phone app has no picker. It is not a hard boundary, since somebody with the token can start a session that runs `gh`, but that goes through a transcript and the permission rules. Opening it later is easy; taking it from a client that came to rely on it is not. |
| `POST /api/autopilot/merge` | Merge when ready: `gh pr merge --auto`, as the account `gh` is logged in as on this machine. It writes to GitHub on the user's behalf and lands code on a branch other people build from, which a phone cannot take back, and a leaked token should not be able to do it. The toggle beside it stays open (see above), as do `GET /api/autopilot` and the `autopilot` field on the PR reads. Independent of remoteness, it is refused on every bridge for a PR any `test` session raised, before `gh` is asked anything. |
| `POST /api/worktrees/remove` | Deletes a directory and possibly a branch on this machine. The bridge only removes worktrees it judges clean, pushed, finished and unused, but removing one is still a decision for somebody looking at that machine. `GET /api/worktrees` stays allowed, because listing what is there is a read. |
| `POST /api/worktrees/setup` | Runs the project's worktree setup command on this machine, and pressing it **approves** that command to run on its own in later worktrees (bridge/worktree-prep.js). Running a command and consenting to one are both for somebody at the machine. Refused at `remoteRefusal` and again in the route. `GET /api/worktrees/prep` stays open as a read — without the steps' output (`tail`), which is a terminal's output, and the `worktree-prep` event never carries it. `setup: true` on `POST /api/sessions` is unreachable remotely, since any `worktree` there is refused. |
| `POST /api/sessions/:id/flags` with `removeWorktree: true` | Archive with worktree: the removal half of `POST /api/worktrees/remove`, plus the project's cleanup command. Refused before anything is archived, even for an unknown id; plain archiving stays allowed. |
| `POST /api/sessions` with `attempts` | One prompt run several ways makes a worktree per attempt, so it is the `worktree` row above several times over. Refused first, before the list is even checked. |
| `POST /api/attempts/:id/keep` with `removeWorktrees: true` | Archive with worktree for every losing attempt. Refused before anything is decided; a plain keep, which only archives and stops the losers' turns, stays allowed, as archiving and Stop are. `GET /api/attempts` and `GET /api/attempts/:id` stay open as reads. |
| `PUT /api/prefs` | The mkdir clause with a longer reach: it writes a file in the user's home directory, and one of the keys in it — `quota.beaconDir` — names a directory this app then starts `claude` in. `GET /api/prefs` stays allowed, so the asymmetry is on the method rather than the path: how somebody wants a transcript folded is not a capability, and a phone has a use for the answer. |
| `/api/claude-config`, **every method** | Claude Code's own settings, and the one family where the *read* is refused too. The contrast with `/api/prefs` above is the whole entry: that file is this app's own and its worst key names a directory; these files name hook commands, permission rules and the values of environment variables, and no client off this machine configures the CLI. So there is nothing to weigh against caution, and a leaked token should not be able to read them. The refusal is on the prefix with no method test, so whatever is added under it later is refused by default rather than by somebody remembering to. If a phone ever needs one of these reads, the answer is a narrower route — not a deleted refusal. |
| `/api/commands-config`, **every method** | The editor for a project's `.tgxcode/` command files, and the second family where the read is refused too. The contrast here is not with another feature but with the route one line away: `GET /api/commands` *is* readable remotely, because what a project declares is in its repository already and that payload has never carried `env`. This one serves the files themselves — including `commands.local.json`, which is gitignored precisely because it is where somebody puts a variable with a token in it — and a write puts an arbitrary shell string into a checked-in file. Prefix, no method test, for the reason above. The two rules disagreeing is the design, and `test/refusals.test.js` pins them adjacent so a tidy-up cannot quietly make them agree. |
| `POST /api/phone-installs`, `POST /api/phone-installs/:id/cancel` | Filing an APK for the phone names a file on this machine and makes its bytes downloadable from anywhere the token reaches — the agent that built it is on this machine, and so is that decision. Cancelling is the desk taking one back; a phone that wants to give one up posts `cancelled` to the status route instead. Everything the phone needs stays open, because the phone is who the feature is for: the list, the APK download, and `POST /api/phone-installs/:id/status`. |
| `POST /api/sudo/:id/answer`, `POST /api/sudo/devices`, `POST /api/sudo/devices/link` — **always**; `POST /api/sudo/:id/approve`, `POST /api/sudo/devices/:id/check` and `POST /api/sudo/devices/claim` unless Settings › Sudo › *Let a linked phone approve* is on; `claim` also over a connection that is not `secure` | Root, the largest thing a token could reach through this app. **A password never crosses the network**: typing one into a card, and saving one, happen only at the desk, whatever any switch says. A phone approves instead with a **device key** of its own, which the bridge uses to open the saved password; it gets that key only by claiming a one-time code that a desktop window holding a key shows on its screen (minting the code is local-only as well). The token is not enough for any of it — every agent on this machine can read the token, and an approval it could make by itself would be no approval at all — so a leaked token cannot approve, link a phone, or learn a code. Off by default; turning it on is a choice made at the desk, in a section a project file cannot set. `GET /api/sudo`, `POST /api/sudo/:id/deny` and `DELETE /api/sudo/devices[/:id]` stay open: seeing that something wants root, refusing it, and forgetting a device grant nothing. `POST /api/sudo/ask` — the askpass helper's own route — is refused remotely whatever the setting. **Only `claim` checks the transport.** Its response carries the phone's key, so a remote `claim` that is not `who.secure` (the first `X-Forwarded-Proto` is `https`, or the host is `*.ts.net` — the rule `/api/secrets` applies to a remote answer) is refused with `403 {secure: false}` before the code is read, and loopback is allowed. Like the secrets rule it guards against an accident, not an attacker: `secure` is a header the bridge is told. `approve` and `check` do not check it, so a key sent to them over plain `http://` crosses a LAN in clear text; the phone client refuses that itself. `check` answers only whether a key opens its device: it hands the password to nothing, returns nothing but `{ok: true}`, and counts a wrong key on the same per-device lock as `approve`, so it is no better a place to guess a key. A linking code is typed on the phone, never scanned: no QR carries one. See docs/manual.md §*Approving sudo* and docs/api.md §*Linking a phone*. |
| `/api/secrets*`, **every method**, except `GET /api/secrets`, `POST /api/secrets/asks/:id/deny`, and `POST /api/secrets/asks/:id/answer` while Settings › Secrets › *Let the phone answer them too* is on | Secret values: setting, changing, deleting, revealing one, and the wrapper's fetch that hands them to a command. A leaked pairing token should not be able to read a project's API keys or replace them, so none of that is reachable remotely and there is no switch to make it so. A prefix with exceptions rather than a list, so a route added under it later is refused until somebody decides otherwise. Typing a secret into the desktop's preview is under it with no exception of its own (`/api/secrets/preview/*`, `/api/secrets/uses/*`, `PUT /api/secrets/:NAME/origins`): a phone sees that ask and can neither allow nor deny it, because the page it is about is on the desk's screen. The list (names and dates, never values) and denying an ask stay open: neither grants anything. Answering an ask is the one exception that carries a value, and see the section below for why it is off by default. See docs/manual.md §*Secrets*. |
| `/api/claude-docs`, **every method** | Claude Code's `CLAUDE.md` files, refused on the same terms as the row above and for a stronger version of the same reason. A project's is repository source; a user's describes the machine — what is installed, which ports are in use, which instance not to touch. And writing one is not changing a setting: it changes what every session started on this machine is told before its first message, which is the largest thing on this list that is not a shell. Prefix, no method test, same as above. |
| `/api/codex-config`, **every method**, and `/api/codex-config/hooks` | Codex's `config.toml` and hooks, on exactly `/api/claude-config`'s terms: the hook commands are named, and the file is where MCP server environments and provider headers live (the route sends only the names of keys it has no control for, but a write is still a change to what every Codex session may do — `approval_policy`, `sandbox_mode`). A prefix with no method test. |
| `/api/mcp-servers`, **every method**, the GETs included | The MCP page. The entries hold tokens — masked in every response, but the commands, URLs and names are still a map of what this machine trusts — and a write (through `claude mcp` or Codex's config writer) decides what every later session may run. Prefix, no method test. |
| `/api/subagents`, **every method**, the GETs included | The Subagents page, for the Skills reason: a subagent's body is instructions a model follows and its `tools` what it may run. Prefix, no method test. |
| `/api/skills`, **every method**, the GETs included | The Skills page. A write puts instructions where every session's model reads them, an import fetches a stranger's repository onto this machine (with `git clone`), and a search runs `npx` here. Even the list names every path a skill lives at. No client off this machine manages skills, so this is a prefix with no method test, like `/api/claude-docs`. |

Independent of remoteness, and applying to every caller: a session can only start
inside `TGXCODE_ROOTS` (default `$HOME`), `/api/fs` only lists and
`/api/fs/mkdir` only creates inside the same roots, and session creation is capped
at 8 a minute. `GET /api/sessions/:id/diff` and `POST /api/sessions/:id/open-file`
are narrower still: inside those roots **and** inside the session's own repository
root, with the path a client sends re-derived rather than trusted and re-checked
with every symlink on it resolved, so a link written into a checkout cannot lead
out of one.

`POST /api/fs/open` is the one path-taking route those roots do **not** bound,
deliberately: it opens rather than writes, opening `/tmp/…` and `/mnt/c/…` is the
common case, and anything a caller could be induced to open it could have written
inside `$HOME` first. What bounds it instead is this table and a refusal to launch
the file types Windows would execute — the same refusal `open-file` defers to, for
a different reason: that one is already inside a repository, and the point there is
that a checkout is exactly where a `.ps1` an agent has just written would be.

## Push to a phone

The bridge can POST to a phone when something wants you (`bridge/push.js`,
docs/api.md §*Push to a phone*). It changes the local/remote split in three places.

**Registering an endpoint is open to a remote caller**, because the Android app
registers its own UnifiedPush endpoint, and it has to be able to remove and test what
it registered. `GET /api/push`, `POST /api/push/endpoints`,
`DELETE /api/push/endpoints/:id` and `POST /api/push/endpoints/:id/test` are therefore
not in the table above. A paired phone and a leaked token look the same to the bridge,
so the routes are narrowed for every remote caller rather than trusted for one:

- **Only `https:` on a public host name.** No IP literal, no `localhost`, no `.local`,
  `.internal`, `.lan` or `.home.arpa` name. Otherwise registering an endpoint would be
  a way to make the bridge send POSTs to this machine or its network: a fixed small
  body, but still a request from inside to a service that trusts its LAN.
- **Checked again at every connection.** A remotely registered endpoint is connected
  through a DNS lookup that refuses loopback, private, link-local, CGNAT and multicast
  answers. A name that resolved publicly when it was registered and points inside now
  (DNS rebinding) fails rather than connects. A tailnet ntfy (100.64/10) is refused
  for the same reason; register it at the desk.
- **The list is masked.** A remote `GET /api/push` sees each URL as the host and the
  last four characters. An ntfy topic URL is the right to read every push sent to it,
  so a leaked token should not be a way to subscribe. The access token for a
  self-hosted ntfy is never returned to anyone.

A local caller may register any http(s) URL, a LAN ntfy included. That is the ordinary
self-hosted case, and the desk is where that decision belongs.

**What a push says, and how long an ask waits, are desk-only.** Both are the `push`
section of the settings file (user-only), written through `PUT /api/prefs`, which is
already refused remotely. The content level defaults to `minimal` (what kind, the
session id, a fixed headline) because the payload leaves the machine: through the
ntfy server, or through the UnifiedPush distributor, where it is encrypted to the
phone's keys (RFC 8291) when the app provided them.

**What is pushed follows the notification categories** (`notifications` in the
settings file, `bridge/notify-rules.js`), which are desk-only for the same reason:
push sends only rows the log files as `loud`, and a category turned off, a muted
project or a worker turn routed to its orchestrator files its row quiet. The `push`
section's own `asks`, `failed` and `finished` switches stay a second, phone-only
filter, so a category off means neither the desktop nor the phone hears of it. An
ask whose category is off is also not held for a push (`holdWhen: "endpoint"`): none
is coming, so the runner denies it at once, as it would with no endpoint.

Unread turns, Mark unread and `GET /api/attention` are **open to a remote caller**,
like `POST /api/notifications/read`. They are reading state the phone is meant to
share with the desk, and the worst a hostile caller could do is put a dot on a
row.

**What a leaked token gains here** is a place to send minimal-content pushes: the
kind of thing that happened and a session id, which it could already read in full
from `/api/sessions`. It can also remove the real phone's endpoint, which costs
notifications and nothing else: an ask with no endpoint left is denied at once, as
before push existed.

**No Allow or Deny buttons in a push.** ntfy can put buttons on a notification that
make an HTTP request (`Actions: http, …`). The request would have to carry this
bridge's URL and a credential, and ntfy stores the action with the message (ntfy.sh
caches it for twelve hours) and delivers it to every subscriber of the topic, where
the topic name is the only secret.

- **Allow** cannot be made safe that way. The bearer token never expires and grants
  everything. Even a capability scoped to one ask would be readable by the push
  server's operator and anyone with the topic name, and it would approve an arbitrary
  tool call. Under minimal content, the person tapping it cannot even see what that
  call is.
- **Deny** with a capability scoped to one ask and good for one use *would* be safe,
  since leaking it can only refuse that ask. It is left out for now because it needs
  the bridge to know its own public URL, and it needs a route that authenticates by
  capability rather than by token, which is a new class of credential for this
  document to justify. A push opens the app, and the app answers through
  `/api/sessions/:id/permission` with the token it already holds.

## A secret typed on a phone

A paired phone may answer an agent's `request_secret` ask, once you turn it on at the
desk. **It is off by default, because of who can read the value on the way.**

The path through the tunnel is phone → TLS → Cloudflare's edge → tunnel → `cloudflared`
→ plain HTTP over loopback → bridge. Nothing crosses a network in clear text, but it is
**not end-to-end**: Cloudflare terminates TLS, so the value is readable at its edge. The
bearer token, every transcript and a linked phone's sudo device key travel the same
way (a sudo password no longer does: a phone approves with its key and never sends
one; and the bridge does not refuse a key sent over plain HTTP, so a LAN bind without
TLS exposes it — the phone client is what refuses), so this is not a new kind of exposure, but a credential for some other service is a
new thing to expose, and that is the owner's to weigh. `tailscale serve` terminates TLS
on this machine, so through it only this machine can read the value.

There is no app-level encryption on top. Cloudflare carries the bearer token as well,
so encrypting to a key the bridge offers over the same connection would protect nothing;
doing it properly needs a key pinned at pairing, which is a project of its own.

What a remote answer may do, with the switch on:

- **Fill in a pending ask, and only that.** The name and project come from the ask, not
  the body, and the answer returns `{ok: true}`. A caller cannot name its own target.
- **Never replace a value.** A name set while the ask waited, by the desk or by another
  ask, stays as it is. Without this an open ask would be a way to overwrite what
  `PUT /api/secrets/:NAME` refuses.
- **Only over a connection that arrived encrypted** (`who.secure`). Measured through
  the named tunnel: `Secure` on the `/pair/forget` cookie, which reads the same flag,
  and absent over loopback. This guards against an accident rather than an attacker, and
  by the time it refuses a plain-HTTP origin the value has already crossed, so the
  client checks its own origin before sending.

**What a leaked token gains from this** is small. It could already message a session
and approve its tools, which is a stronger position. With the switch on it can also
cause an ask and answer it, setting a new name to a value of its choosing. It cannot
read or overwrite anything through this route. **That token is the only credential a
remote caller needs today**: it never expires, it identifies no particular device, and
Cloudflare Access is not switched on in front of `tgxcode.com` (*Put Cloudflare Access
in front of it*, above, is the runbook). Turning Access on is worth doing before this
switch, and does not depend on it.

## Authentication, in one paragraph

A token is created on first run at `~/.local/share/tgxcode/token`, mode
`0600`. Every `/api/` route requires it except `/api/health`, which stays open
because the Windows shell pings it before it could know a token and it gives away
only counts. It is accepted as `Authorization: Bearer`, as `?token=`, or as the
`tgx_token` cookie (or `cs_token`, its name before the rename), and any one of the three being valid is enough.

A local browser is spared a login step because the bridge serves its own UI: a page
fetched over loopback comes back with the cookie set and the token in a `<meta>`
tag. That is why nothing in `web/` had to change — `fetch` and `EventSource` both
send same-origin cookies already.

**This changes the `curl` examples.** Anything hitting the API now needs:

```bash
curl -s http://127.0.0.1:45899/api/sessions \
  -H "Authorization: Bearer $(cat ~/.local/share/tgxcode/token)"
```

## Environment variables

| Variable | Default | What it does |
|---|---|---|
| `TGXCODE_HOST` | `127.0.0.1` | Interface to bind. Never defaults to anything else. |
| `TGXCODE_ALLOW_REMOTE_BIND` | unset | Required in addition to `HOST` to bind a non-loopback interface. |
| `TGXCODE_ROOTS` | `$HOME` | Colon-separated roots a session may start in, and the limit of `/api/fs`. |
| `TGXCODE_ORIGINS` | empty | Extra allowed hostnames and browser origins, for a proxy on a hostname this code cannot guess — `https://tgxcode.com` here. Loopback and `*.ts.net` need no entry. Kept in `~/.profile`; when it is unset, `bridge/launch.sh` reads it from there, so a restart from a non-login shell keeps it. |
| `TGXCODE_PREVIEW_PROXY_SUFFIX` | the hostnames in `TGXCODE_ORIGINS` | Comma-separated domains whose `<port>.<domain>` subdomains reach a dev server (*Dev servers on the phone*). Empty turns that off. IP addresses and `*.ts.net` names are never used. |

## If something is wrong

**Everything 401s.** The cookie is missing or stale. Open the pairing URL again;
`/pair` accepts a valid cookie *or* a valid `?token=`, so a stale one does not have
to be cleared first.

**403 "unexpected host".** The bridge only answers to loopback, `*.ts.net`, a bare
IP, or a hostname in `TGXCODE_ORIGINS`. This is the DNS-rebinding guard.
If it was working through the tunnel and stopped after a restart, the bridge came
up without `TGXCODE_ORIGINS`: check `tr '\0' '\n' </proc/<pid>/environ | grep
ORIGINS` for the bridge's pid (`/api/health` has it) and restart from a login
shell — see step 6 of *Moving to a new machine*.

**`https://tgxcode.com` shows Cloudflare error 1033.** No `cloudflared` is
connected to the tunnel. `systemctl status cloudflared` on the machine that should
be running it; after a machine move, see *Moving to a new machine*.

**The app gets HTML, a 302 to `cloudflareaccess.com`, or a non-JSON 401/403.**
That is Cloudflare Access refusing the request before it reaches the bridge — the
service-token headers are missing, wrong, or the token has expired. The bridge
never answers `/api/` with HTML.

**`https://5173.tgxcode.com` says "Open this from the app" (401).** No cookie, or
an expired one, or the token was rotated since: open the preview again from the app,
which fetches a new ticket. **"No such dev server" (404)** means the port is not on
the board as a session's HTTP dev server, nor a running `web: true` command. **"Phone
access is off" (403)** is the switch in Settings → Browser preview. **Cloudflare
error 1033 or a DNS failure on a subdomain** means the wildcard route (step 1 of
*Dev servers on the phone*) is missing.

**403 "forbidden origin".** A browser sent an `Origin` the bridge does not
recognise. Same fix.

**The board is frozen but the page works.** The live channel is being buffered —
this is the `cloudflared` symptom above. Check what is in front of the bridge.

**The banner says remote when you are at the desk.** Something in front of the
bridge is adding `x-forwarded-*` headers, or you reached it by a name that is not
loopback. Both genuinely mean "not a direct local connection", and the bridge errs
towards withholding powers rather than granting them.
