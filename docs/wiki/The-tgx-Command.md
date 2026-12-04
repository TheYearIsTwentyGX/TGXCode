# The `tgx` command

`bin/tgx` drives TGXCode from a shell or a script. You can list sessions, send a message,
start a session, fire a schedule, raise a notification or bring the window to a session. It's
plain Node with no dependencies.

## Installing it

Link it into a directory already on your `PATH`. From the checkout:

```bash
ln -s "$PWD/bin/tgx" ~/.local/bin/tgx
tgx --help
```

## What it does

| Command | Does |
|---|---|
| `tgx sessions` | One line per session: id, `live` or `-`, project and title. `--all` includes archived sessions, and `-q text` filters. |
| `tgx send <id> "message"` | Sends to a session, in the permission mode it's already in. |
| `tgx new --cwd <dir> "prompt"` | Starts a session and prints its id. Takes `--title`, `--model`, `--effort`, `--mode` and `--test`. |
| `tgx fire <scheduleId>` | Runs a schedule now. `--api --text "…"` fires an API-triggered one with a payload. |
| `tgx notify "text"` | Raises a TGXCode notification, on the desktop and by push. |
| `tgx open <id>` | Brings the window forward on that session, or opens it in a browser if no window is open. |

A session id can be shortened to any prefix that matches only one session.

## In scripts

- **`--json`** prints the bridge's answer unchanged.
- **Exit codes:**

  | Code | Meaning |
  |---|---|
  | 0 | ok |
  | 1 | bad usage |
  | 2 | refused |
  | 3 | no bridge on that port |
  | 4 | not authorised |
  | 5 | not found |
  | 6 | anything else |

For example, to tell yourself when a long build finishes:

```bash
make release && tgx notify "release build finished" || tgx notify --title "Build failed" "make release exited $?"
```

## Gotchas

- **Which bridge?** `--port`, then `TGXCODE_PORT`, then 45888. `--verbose` says which one it
  used, and which checkout that bridge serves.
- **From a worktree, it refuses 45888** unless you name it with `--port`. An agent in a
  worktree should talk to its own development bridge, not your everyday window.
- **`tgx notify` is rate-limited** to 30 a minute.

## Go deeper

- [The `tgx` command](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#the-tgx-command) in the manual
