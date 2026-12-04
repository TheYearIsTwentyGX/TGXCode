# Installing

TGXCode has two parts. The **bridge** is a Node process with no dependencies. It reads your
sessions, runs the agents and serves the interface. The **window** is a small Electron shell
pointed at it. On Linux both run on one machine. On Windows the window is a Windows app and
the bridge and sessions run inside WSL2.

## Before you start

You need:
- Linux (or WSL2).
- Node.
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code), installed and logged in. Run `claude` once to log in.
- `git`, `curl` and `python3`.
- Optionally, `gh` (logged in with `gh auth login`) for anything to do with pull requests.

The README's [Requirements](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/README.md#requirements)
table lists every tool and what it's used for.

## The quick way

`scripts/setup.sh` does the whole install on Linux or WSL and skips anything already done,
so it's safe to rerun when something fails halfway:

```bash
curl -fsSL https://raw.githubusercontent.com/TheYearIsTwentyGX/TGXCode/main/scripts/setup.sh | bash
```

`--dry-run` shows what it would do. When it finishes, it lists what it couldn't do for you,
such as logging in to Claude Code.

## Linux, by hand

```bash
git clone https://github.com/TheYearIsTwentyGX/TGXCode.git
cd TGXCode
npm run build   # packages an AppImage into dist/
npm start
```

You don't have to install the window at all. Run `npm run bridge` and open
`http://127.0.0.1:45888` in any browser. The interface is identical. All you give up is the
window coming forward when you click a notification.

## Windows with WSL2

The window reaches the bridge on `127.0.0.1`. That address is only the same on both sides
when WSL **mirrors** Windows' networking, so this is the step people miss. In
`%USERPROFILE%\.wslconfig`:

```ini
[wsl2]
networkingMode=mirrored
```

Then run `wsl --shutdown` and start WSL again. You also need Node on the Windows side,
because the app is packaged there. The full walkthrough is in the README under
[Windows (WSL2), by hand](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/README.md#windows-wsl2-by-hand).

**Gotcha:** `install.ps1` closes a running TGXCode before it installs the new one. Save what
you're doing first.

## Updating

There are two kinds of code here, and they update differently:

- **`bridge/` and `web/`** are read straight from your checkout. Pull, then restart the
  bridge. The quickest way is **Restart bridge** at the foot of the quota pill's popover.
  Your running turns survive a restart. A refresh is enough for a change that only touches
  `web/`.
- **The window itself** only changes when `app/` changes. Run `npm run release:local` or
  press **Build update** in *Settings → Updates*. The app then offers **Restart to update**.

See the manual's [Updating the desktop app](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#updating-the-desktop-app)
and [Picking up new code](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#picking-up-new-code).

## Optional extras

- **A nightly restart.** A cron entry restarts the bridge at midnight, so it's always
  running the latest checkout. It lives in your crontab, not the repository. See
  [The nightly one, and how to tell whether it ran](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#the-nightly-one-and-how-to-tell-whether-it-ran).
- **The quota status line** for Claude Code in a terminal:
  `node scripts/install-quota-statusline.js`.
- **The phone:** see [The phone](The-Phone).
- **The `tgx` command:** see [The `tgx` command](The-tgx-Command).

## Moving to another machine

Three directories are yours rather than the repository's. Copy them across before the first
launch:
- `~/.tgxcode/`: settings.
- `~/.local/share/tgxcode/`: schedules, snippets, drafts and the API token.
- `~/.claude/projects/`: the transcripts.

## Working on TGXCode itself

Keep your everyday window on port 45888 and work on a separate instance:

```bash
npm run dev            # a bridge on 45899 (or the next free port) plus a window titled "dev :<port>"
npm run dev:headless   # the bridge only; edit web/ and refresh
```

See [Contributing](Contributing).
