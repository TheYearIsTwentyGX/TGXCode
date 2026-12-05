# 26 — Signing in inside the browser preview

Google refuses sign-in inside the preview ("This browser or app may not be secure").
#299 gave the preview real pop-ups and a Chrome user agent, and Google still tells it
apart: an old Chromium, client-hint brands, and so on. We decided not to disguise it
any further.

## What was considered: importing cookies from the user's browser

The idea was to sign in once in a real browser and copy that site's cookies into
`persist:preview`, as some other tools do ("cookies imported from Chrome, Safari,
Firefox…"). The user's rule: build it only if it is a one-click import from the browser
they actually use, which is Chrome or Edge on Windows. Otherwise use the site's email
sign-in. **It cannot be done legitimately, so it was not built.** Researched in
December 2026. Four blockers:

1. **App-bound encryption.** Chrome 127 introduced `v20` cookie encryption on
   Windows, and Chrome 140 made it the default for every cookie. Edge does the same
   from Edge 140. The key is wrapped by the user's DPAPI and then by SYSTEM's. Only the
   browser's own elevation service (`IElevator::DecryptData`) unwraps it, and it
   checks that the caller is the browser. Every tool that decrypts `v20` does one of
   these: injects into the browser, impersonates SYSTEM or `lsass` with admin rights,
   or debugs the browser to read the key from memory. Those are infostealer
   techniques that defeat a security boundary, and there is no supported API or
   export.
2. **The database is locked.** Chrome and Edge hold `Network\Cookies` open
   exclusively while they run, so even the old readable `v10` rows need the browser
   quit first (yt-dlp #7271).
3. **No CDP route.** Since Chrome 136, `--remote-debugging-port` does not work on the
   default profile.
4. **Google would fail anyway.** Device Bound Session Credentials have been
   generally available in Chrome on Windows since Chrome 145/146. Google's session
   cookies are bound to a TPM key and are useless anywhere else.

What would have worked was not seamless, so it was ruled out:
- reading Firefox's plaintext `cookies.sqlite`, plus its `-wal`;
- Chromium on Linux (`peanuts` or the keyring's Safe Storage password);
- a Cookie-Editor JSON or Netscape `cookies.txt` export;
- pasting a `Cookie:` header from DevTools.

If this is ever revived, the design was:
- reading happens in the shell, not the bridge, because the files are on the shell's
  side of WSL;
- a pure-JS read-only SQLite reader, since Electron 31's Node 20 has no
  `node:sqlite`;
- values held only inside one main-process IPC call;
- a native confirmation listing names, domains and expiry;
- no bridge route and no MCP tool;
- the agent CDP endpoint refusing `Network.getCookies` and the like, and redacting
  `Cookie` and `Set-Cookie` in relayed `*ExtraInfo` events.

## What was built: a hint where Google refuses

Most sites have an email sign-in that doesn't involve Google, and it works in the
preview. The one trap: an emailed sign-in *link*, clicked in a mail app, opens the
system browser and signs that in. Pasted into the preview's address bar, it signs in
the preview.

So when the preview reaches Google's refusal, it says so in one line, with *Dismiss*
and *Don't show again*:
- `embeddedSignInRefusal(url)` matches `accounts.google.com` with `/signin/rejected`
  (under `/v3/` or not), and `/signin/oauth/error` whose `authError` (base64) says
  `disallowed_useragent`.
- It matches on the URL only, never on page content. The paths are observed, not
  documented, so a change on Google's side makes the hint silently stop showing.
  Nothing else breaks.
- **A page's own navigation** is caught in `web/preview.js` (`onNavigate`). This needs
  no rebuild.
- **A pop-up's navigation** is caught in `app/main.js` (`openPreviewPopup`), which
  closes the pop-up and sends `preview-signin-refused` with the opener's webContents
  id. That needs the rebuilt shell. `app/preview-grants.js` holds that copy of the
  matcher, and `test/preview-pages.test.js` holds both copies to one table.
