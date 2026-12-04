# Troubleshooting

## The window is blank, or says it can't reach the bridge

The window talks to the bridge on `127.0.0.1:45888`. Check that something is answering:

```bash
curl -s http://127.0.0.1:45888/api/health
```

- **Nothing answers.** Start it with `npm run bridge`, or launch the app, which starts its
  own.
- **On Windows with WSL**, the window and the bridge only share `127.0.0.1` when WSL uses
  mirrored networking. Check `%USERPROFILE%\.wslconfig` has `networkingMode=mirrored`, then
  run `wsl --shutdown` and try again ([Installing](Installing#windows-with-wsl2)).
- **"No node found"** when the app starts the bridge: the bridge is started from a login
  shell, which doesn't read `~/.bashrc`. `bridge/launch.sh` looks for an nvm install itself.
  If Node lives somewhere unusual, put it on the login shell's `PATH`.

## "Port 45888 is in use"

Something else is listening there, usually another bridge. See which process holds it:

```bash
ss -ltnp | grep :45888
```

Stop that one by its pid. **Don't** use `pkill -f bridge/server.js`: it matches every bridge
on the machine, development ones included. A second launch of the app reuses a bridge that's
already listening, as long as that bridge serves the right checkout.

## "Why is the bridge running old code?"

The bridge runs whatever was on disk when it started. After pulling:

- **Restart it.** Press **Restart bridge** at the foot of the quota pill's popover, or run
  `npm run restart`. Running turns survive, because a separate session host holds them.
- **Check which checkout it serves.** If a window shows something you can't explain:

  ```bash
  curl -s http://127.0.0.1:45888/api/health | python3 -m json.tool | grep root
  ```

- **The nightly restart was skipped?** Its log is `~/.cache/tgxcode/restart-45888.log`.
  Uncommitted changes under `bridge/` in the checkout make it skip on purpose.
- **A running session lacks a new tool.** Each session keeps the tools it started with.
  Press **Restart process** in its header.

See [Which checkout is on the port](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#which-checkout-is-on-the-port)
and [Picking up new code](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#picking-up-new-code).

## `401 {"error":"unauthorized"}`

Every `/api/` route except `/api/health` needs the bridge's token, at
`~/.local/share/tgxcode/token`. A 401 means the token was missing or stale. It doesn't mean
the bridge is broken.

- **From a script:** send `Authorization: Bearer $(cat ~/.local/share/tgxcode/token)`. Every
  request that isn't a GET also needs `X-TGXCode-Client: 1`. The [`tgx` command](The-tgx-Command)
  does both for you.
- **From the phone:** open the pairing link again from *Settings → Connect a phone*.
- **In a browser on the same machine** you need nothing. The page gets the token itself.

See [Authentication](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#authentication).

## How is `claude -p` billed?

TGXCode runs every Claude session as `claude -p`, Claude Code's headless mode, and that's how
Anthropic's plan terms group its usage. Those terms have changed during 2026. The manual's
[Notes and limits](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#notes-and-limits)
quotes Anthropic's help article as of when it was last read, and links to it. **Read the
article itself** for what applies to your plan today. The dollar figures in TGXCode are
API-equivalent estimates, not bills ([Usage, quota and budgets](Usage-Quota-and-Budgets)).

## An ask was denied and I never saw it

If no window or phone is connected, an ask is denied at once, because there's nobody to ask.
Two in a row stop the turn. Set up [push](The-Phone#push-notifications) and asks are held for
ten minutes while your phone is told.

## Messages between sessions never arrive

Claude Code's own `crossSessionInbound` setting, in `~/.claude/settings.json`, may be set to
`hold`. That waits for an interactive approval a headless session can't give. Set it to
`accept`.

## The reasoning blocks are empty

Claude Code often saves the signature of a thinking block but not its text. Older sessions
have nothing to show.

## More

- [If something is wrong](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/remote.md#if-something-is-wrong),
  for remote access
- [Things that will bite](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#things-that-will-bite),
  for writing a client
- [Open an issue](https://github.com/TheYearIsTwentyGX/TGXCode/issues)
