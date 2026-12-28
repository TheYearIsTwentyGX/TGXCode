# 28 — One installer, bridge included

**Effort:** L, in six stages · **Depends on:** the shell updater (`app/updater.js`) ·
**Touches:** `app/main.js`, new `app/bridge-deploy.js` and `app/wizard/*`,
`bridge/config.js`, `bridge/launch.sh`, `bridge/restart.js`, `bridge/routes/bridge.js`,
`bridge/shell-build.js`, the `process.execPath` call sites, `scripts/restart-bridge.sh`,
`package.json` (`build.extraResources`), new `scripts/bundle.js`, new `release:github` in `scripts/release.js`,
`docs/api.md`, README §Install

> Design note. The user asked whether one installer could do the whole setup, bridge
> included, and chose to read a design before anyone builds it. S0 (the spike), S1
> (bundled mode) and S2 (updates) are done. *S0 findings*, *S1 as built* and *S2 as built*
> below say what each found and where the code differs from this design.

## Why

Today a new machine takes `scripts/setup.sh`'s nine steps: apt packages, `gh`, a
clone, nvm, Claude Code, Node on Windows, `.wslconfig`, a build, and the cron line.
Then there are two things nobody can script: logging in to Claude Code and
`wsl --shutdown`. That suits someone who will work on TGXCode. It does not suit
someone who only wants to use it. They need a Windows Node and electron-builder only
to package a shell that never changes for them, and a git checkout they will never
commit to.

A GitHub release build makes this worse. It bakes no `config.json`, so on first launch
it looks for a bridge in `~/Other/claude-sessions`, which on a stranger's machine is
nothing at all.

## Goal and non-goals

**Goal.** One download, `TGXCode-Setup-<v>.exe` or `TGXCode-<v>.AppImage`, takes a
fresh Windows or Linux machine to a working window. The only steps left to the user
are the ones that must be theirs: UAC prompts, a reboot, choosing a Linux password
(typed into the wizard), and signing in.

**Non-goals.**
- **Replacing the checkout setup.** Working on TGXCode from a checkout, with land,
  the dev instance, live `web/` edits and the nightly restart, stays first-class and
  unchanged. This machine stays in checkout mode.
- Non-apt distros, macOS, Windows 10 without mirrored networking, and a `.deb`. Each
  of these gets a clear refusal, not support.
- Signing, in the first version (see *Security*).

## D1 — Two install modes, named, not guessed

- **Bundled.** `bridge/`, `web/` and a Node binary ship inside the app. The shell
  copies them to a versioned folder and runs them from there.
- **Checkout.** Today's setup: `bridgeDir` names a git checkout, and the shell starts
  `bridge/launch.sh` in it.

The shell decides from an explicit `mode` in the profile's `config.json`, not from
whether `bridgeDir` holds a `.git`. Testing for `.git` means a `wsl.exe` round trip
before the splash. It also reads a tarball download or a broken checkout as "bundled"
without saying so. The precedence:

1. `TGXCODE_DIR` in the environment: checkout, as an override for anyone running
   the shell by hand. (`npm run dev` does not need it: it starts its own bridge from
   the checkout, and a window on a non-default port adopts whatever answers there.)
2. `mode` in the profile's `config.json`.
3. A `bridgeDir` in any `config.json` with no `mode`: checkout. Every install that
   exists today has one, so none of them moves on its own.
4. Nothing at all: bundled, through the first-run wizard, which writes
   `{"mode":"bundled"}` when it finishes.

Settings gets a *Bridge* row that shows the mode and switches it. Switching to
checkout asks for the folder. Switching to bundled starts the deploy step.

The bridge knows its own mode from a `bundle.json` beside `bridge/`, holding
`{version, commit, node}`, which the bundler writes. `cfg.BUNDLED` is true when that
file is present. `/api/health` gains `bundled: bool` and `bundleVersion`. That is a
wire change, so it goes into `docs/api.md` in the same commit.

## D2 — Shipping the bridge

**What ships.** `scripts/bundle.js` makes `bridge-bundle.tar.gz` and
`bridge-bundle.json` (version and sha256). electron-builder ships both as
`extraResources`. The tarball holds:
- `bridge/` and `web/`;
- `bin/tgx`;
- `package.json`, which the Codex clients read for a version;
- `scripts/restart-bridge.sh`;
- `scripts/quota-statusline.py` and `install-quota-statusline.js`.
  `bridge/beacon.js` requires the first by path, so leaving it out breaks the quota
  beacon quietly;
- `app/preview-cdp.js`, which `bridge/preview-mcp.js` requires (found by S0);
- `node/` (D3) and `bundle.json`.

That is about 8 MB and 400 files before Node. A test (*Tests*) walks the bridge's `require` graph
and every `path.join(__dirname, …)` it can find, and fails when something the bridge
reads at runtime is missing from the tarball.

**Where it goes.** The same place on both hosts:

```
~/.local/share/tgxcode/app/
  1.0.512/           one folder per version, never changed after it is written
  1.0.519/
  current -> 1.0.519
```

The shell starts `~/.local/share/tgxcode/app/current/bridge/launch.sh`. Node resolves
symlinks for the main module, so `cfg.ROOT` is the version folder, not `current`. A
running bridge therefore keeps reading its own version's files, even after `current`
moves on. README's *Moving from another machine?* table should say to leave `app/`
behind.

**On Windows: a stream into `wsl.exe tar`, not a copy over `\\wsl.localhost`.** The
shell pipes the tarball into

```
wsl.exe -d <distro> -- sh -c 'set -e; d="$HOME/.local/share/tgxcode/app"; mkdir -p "$d/.incoming"
  t="$(mktemp -d "$d/.incoming/XXXXXX")"; tar -xzf - -C "$t"
  mv -T "$t" "$d/<v>"; ln -sfn "<v>" "$d/.current.new"; mv -T "$d/.current.new" "$d/current"'
```

after it has checked the sha256 against `bridge-bundle.json`. A copy over the share
loses on every point that matters:

| | `\\wsl.localhost` copy | `wsl.exe tar -x` from stdin |
|---|---|---|
| Speed | About 400 small files over 9P, each a round trip | One process, one stream |
| Exec bits | Lost. `secret-hook` and `sudo-askpass` are run as executables, so they break quietly | Kept by tar |
| The `current` symlink | Cannot be made from Windows | `ln` and `mv -T` |
| Atomic switch | No | `rename(2)` of the symlink |
| Needs `$HOME` and the user name | Yes, worked out from Windows | Resolved inside |
| Half-written result | Left in place | Left in `.incoming/` and swept next time |

**On Linux: extract, do not run from the AppImage mount.** An AppImage is mounted at
`/tmp/.mount_XXXXXX`, under a new name on every launch, and the mount goes when the
app exits. That rules it out for anything that outlives the window:
- `bridge/host.js` is meant to outlive every bridge;
- each live `claude` has `mcp.js` on its command line by absolute path;
- the bridge itself stays up after the window closes.

So Linux takes the same versioned folder, extracted with `tar` directly.

**Folders are kept while anything runs from them.** A session's `--mcp-config` names
`<version>/bridge/mcp.js`, and its `--settings` names `<version>/bridge/secret-hook`,
for the life of that `claude`. The session host runs the `host.js` it started with.
Garbage collection keeps three folders: `current`, the previous one (for rollback),
and any whose path appears in some `/proc/*/cmdline`. It deletes the rest, and runs
after each deploy.

**Adopting the right bridge.** `servesConfigured()` in `app/main.js` compares
`health.root` against `bridgeDir`. In bundled mode it accepts any root under
`app/`. A root that is not `current` means "restart onto the new version when idle"
(D6), not "a squatter to reclaim".

## D3 — Node: ship a Linux Node binary, on both hosts

**For WSL, three options:**

| | Ship `node` in the bundle | nvm at first run | The distro's apt `nodejs` |
|---|---|---|---|
| Size | About 34 MB more in the installer (brotli or xz; 52 MB as gzip), 154 MB on disk (S0 measured Node 26.15.1). `node` alone, though S0 recommends adding npm for `npx`, 12 MB more (*S0 findings*, item 6) | None | None |
| Network at install | None | GitHub and nodejs.org | The Ubuntu mirror |
| Version | Exactly the one tested | Whatever `--lts` resolves to that day | Ubuntu 24.04 ships 18, which is end-of-life |
| Licence | MIT. Its `LICENSE` lists the bundled OpenSSL, ICU, V8 and libuv terms, so ship it alongside | MIT, and nothing is redistributed | Nothing is redistributed |
| Security fixes | Arrive with our releases | `nvm install` by hand | apt |
| Root | Not needed | Not needed | Needed |

**Recommendation: ship it.** Use the current Active LTS (this machine runs 26),
`linux-x64` only. Check it at bundle time against nodejs.org's signed
`SHASUMS256.txt`. It lives at `<version>/node/bin/node`, and `launch.sh` prefers it in
bundled mode. That is the only change to `launch.sh`, so checkout mode still finds
nvm. The 34 MB buys an install that works offline and a Node the suite actually ran
on. Security fixes depend on us releasing, and the stages below keep releases cheap.

**For Linux, `ELECTRON_RUN_AS_NODE` was the brief's suggestion. It does not hold up.**
The version is fine: the installed Electron 45.8.2 carries Node 24.24.0, and S0 ran
the `LIVE` suite against the bundle on Node 24.21 with every test passing. Two other
problems sink it.

1. **`process.execPath` is written into long-lived children.** It appears in
   `host-client.js` (`host.js`), `runtimes/claude/process.js` and
   `runtimes/codex/process.js` (`mcp.js`, `preview-mcp.js`), `secrets.js` and
   `brief.js` (`secret-exec.js`), `sudo.js` (`sudo-askpass`) and `shell-build.js`.
   Under Electron it is the Electron binary inside the AppImage mount, which is gone
   once the window closes. Copying Electron out does not help, because it needs
   `icudtl.dat` and its `.pak` files beside it, which is most of the app.
2. **The variable leaks.** Every child above needs `ELECTRON_RUN_AS_NODE=1` in its
   environment, and the MCP servers inherit it through `claude`, the same environment
   as the agent's Bash tool. Any Electron app an agent then runs in a session,
   TGXCode's own `npm run dev` included, silently starts as plain Node.

So Linux ships the same `node` binary. `setsid`, Unix sockets and `script(1)` then
behave exactly as they do in WSL, because it is the same binary.

Either way, the call sites above should read `cfg.NODE` rather than
`process.execPath`. It is the same value in checkout mode, and the shipped binary's
path in bundled mode. That makes the choice one line, and makes a test able to
assert it.

## D4 — The first-run wizard

The wizard is a page in the shell, shown in place of the splash whenever bundled
mode finds a step unmet. Each step has a **check**, which is cheap, idempotent and
run on every launch, and an **action** with a *Retry*. The shell keeps progress in
`wizard.json` in the profile, so a reboot or a crash resumes at the first failing
check. Logic and I/O are split, as in the updater: `app/wizard/steps.js` is pure and
takes an injected `run(cmd, args, {stdin})`. On Windows, in order:

1. **WSL present.** Check `wsl.exe --status`. If it is missing, run
   `wsl.exe --install --no-distribution` elevated, through the same `RunAs` fallback
   `launchInstaller` uses. Windows then needs a reboot. The wizard writes a
   `HKCU\…\RunOnce` entry, which needs no admin, so the app reopens at step 2, and it
   offers *Restart now* or *Later*.
2. **A distro.** Use the default distro if it is apt-based (`/etc/os-release`
   `ID_LIKE` has `debian`). Otherwise offer to install Ubuntu with
   `wsl.exe --install -d Ubuntu --no-launch`, so the distro's own first-run prompt
   never appears. `wsl -l` prints UTF-16LE, which the parser and its fixtures have to
   expect. The wizard then makes the account itself:
   - **The form.** A username, pre-filled from the Windows username, lowercased and
     stripped to what Linux allows; a password; and a confirmation. The username must
     match `^[a-z_][a-z0-9_-]{0,31}$` and not be a reserved name (`root`, `daemon`,
     `bin`, `sys`, `nobody` and the rest of the distro's `/etc/passwd`). The form says
     that this is the Linux account's password, used for `sudo`, and is separate from
     Windows.
   - **Create it as root.** `wsl.exe -d <d> -u root -- useradd -m -s /bin/bash -G sudo <name>`.
     The password goes in with `chpasswd`, the `name:password` line written to
     **stdin**, never argv, where it would show in `ps` or `/proc/*/cmdline` on either
     side. (The name is safe in argv because the pattern above admits no shell
     metacharacters.)
   - **Make it the default.** Merge `[user]` / `default=<name>` into `/etc/wsl.conf`
     (keep other keys and sections, replace only an existing `default=`), then
     `wsl --terminate <d>` so it takes effect. `ubuntu.exe config --default-user
     <name>` does the same, but only Store distros ship that launcher, and it would
     need a second path for any other distro. *Use `wsl.conf`*: it works on every
     distro, and the wizard can read it back to check.
   - **The password.** It lives only in the wizard's memory, for that one call. It is
     never written to `wizard.json`, logs, `shell.log`, crash reports or the journal.
     The renderer sends it to main over IPC once, the field is cleared straight
     after, and nothing echoes it back, errors included.
   - **An account already there.** For an existing distro, skip the form and only
     check that its default user is not root. If it is, offer to run the form.
3. **Packages.** These are `git`, `curl`, `python3`, `util-linux`, `iproute2` and
   `procps`; Ubuntu's WSL image has all of them. If any are missing, run
   `wsl.exe -d <d> -u root -- apt-get install -y …`. That needs no password, so the
   wizard first shows the exact command and acts only on *Install*.
4. **Mirrored networking.** This is `setup.sh`'s `merge_wslconfig`, ported to JS with
   its rules intact. It merges, keeps a `.bak`, keeps CRLF and matches keys
   case-insensitively, and `test/setup.test.js`'s cases are reused against the port.
   Builds below 22621 are refused with the reason. `wsl --shutdown` is applied
   automatically only when `wsl -l --running` lists nothing but this distro and no
   bridge is answering. Otherwise the wizard asks, because it ends every WSL process.
5. **Deploy the bridge** (D2), and **start it**. This step now comes before the
   sign-ins, because the bridge does not need `claude` signed in to run, and once it
   is up the in-app terminal pane exists.
6. **Claude Code.** Check `claude --version`. If missing, run Anthropic's native
   installer (`curl -fsSL https://claude.ai/install.sh | bash`) as the user, with its
   output shown.
7. **Claude login.** Open an in-app terminal pane running `claude`, and say "follow
   the sign-in, then `/exit`". Check that `~/.claude/.credentials.json` exists and is
   not empty, which is `setup.sh`'s check.
8. **GitHub** *(optional, skippable)*. `gh` from GitHub's apt repo, through
   `-u root` as in step 3. Then `gh auth login` in a terminal pane.
9. **Codex** *(optional, skippable)*. The `codex` binary from its GitHub release
   into `~/.local/bin`, since bundled mode has no npm. Then `codex login` in a
   terminal pane.

On Linux, steps 1, 2 and 4 drop out, so the account step goes with them: the user
already has one. Step 3 uses `pkexec apt-get`, or prints the
command when there is no polkit agent.

**What cannot be automated, and why:**
- Enabling WSL needs administrator rights and a reboot. The UAC prompt and the
  reboot are the user's.
- Virtualization turned off in firmware. No software can switch it on. The wizard
  recognises the error from `wsl --install` and says to enable it in the BIOS or UEFI
  settings.
- The Linux username and password. They are still the user's choice, so the wizard
  asks for them and never invents one, but they are now typed into the wizard's form
  and not into a separate console.
- Every sign-in: Claude, GitHub and Codex. Each is an OAuth flow in a browser, by
  design. The wizard opens the terminal and checks the result. It never handles a
  token.
- `wsl --shutdown` when something else is running in WSL. Only the user knows
  whether that work can be ended.

## D5 — Updates ship the bridge too, with no channel of its own

The installer and updater flow stays as it is: the same `latest.yml`, the same NSIS
installer and the same sha512 checks. The bridge version is locked to the shell
version, because they ship in one file. The new step happens at launch: when the
bundled `bridge-bundle.json` version differs from `current`, the shell deploys it
(D2). That covers a downgrade too, so *Install older version* rolls back both halves
together.

**How the bridge restarts.** After the switch, the bridge that is running is still
the old version. The shell runs the new version's `scripts/restart-bridge.sh` through
`bridgeShell()`. The script already gives what is needed:
- it refuses while any turn is `atRisk`, and exits 3;
- hosted turns survive, because `host.js` holds them;
- it appends to the journal.

Two changes make it work in bundled mode. With no `.git` under `REPO`, it skips the
dirty-`bridge/` check and refuses `--pull`. And it starts `launch.sh` from its own
`REPO`, which is now the new version. An exit 3 makes the shell retry every five
minutes until it succeeds, and the quota popover's *Restart bridge* says
"new version waiting".

**When `host.js` changes.** Nothing new is needed. The old host keeps running from
the old version folder, which GC keeps because it is in `/proc/*/cmdline`. The new
bridge adopts it while `PROTOCOL` matches. The host exits after ten idle minutes, and
the next bridge starts the new `host.js`. If `PROTOCOL` changes, the new bridge
spawns turns directly, as it already does, until the old host goes. `host.js` should
keep changing as rarely as it does now.

**What replaces the midnight cron.** Nothing does. In bundled mode the code on disk
changes only when the app updates, and the restart after deploy covers that. The
cron exists to pick up commits a checkout gained, and a bundle gains none. The wizard
does not install a cron, and `--cron` stays a checkout-only option of `setup.sh`.

**Rollback.**
- *Automatic:* if the new bridge does not answer `/api/health` within the 40 s
  `ensureBridge` already allows, the shell points `current` back at the previous
  folder and restarts again. The next launch then says "the bridge in 1.0.519 did not
  start; still on 1.0.512", the same kind of notice as `pending.json`.
- *By hand:* *Install older version* in Settings → Updates, as today, which brings
  its own bridge.
- *Last resort:* `ln -sfn 1.0.512 ~/.local/share/tgxcode/app/current`, written down
  in the manual.

The Linux updater is still disabled (`updaterDisabledReason`), so on Linux the bridge
updates when the user replaces the AppImage. AppImage self-update is S5 below.

## D6 — Checkout-only features in bundled mode

| Feature | Bundled mode |
|---|---|
| `npm run land`, the **Land** button | Unaffected. It comes from the TGXCode repo's own `.tgxcode/commands.json`, so it appears only in a session whose project is a TGXCode checkout |
| **Dev instance** button, `npm run dev` | The same. `npm run dev` starts its bridge from the checkout and runs the installed exe on another port, which adopts it whatever the mode, so a bundled install can still run a dev window off a checkout |
| `.tgxcode/commands.json` in general | Unaffected. It is per project, not per install |
| **Build update** (`POST /api/shell-build/release`) | **Hidden.** It answers 409 `bundled`. There is no checkout to build from |
| "Shell out of date" (`GET /api/shell-build`) | **Hidden.** It answers `{bundled: true}` with no hash. Shell and bridge come from one build, so the comparison means nothing |
| *Restart bridge* in the quota popover (`POST /api/restart`) | **Adapted.** It restarts without pulling, and the row names the version, not a checkout |
| `restart-bridge.sh` dirty check and `--pull` | **Adapted.** Skipped and refused respectively when there is no `.git` (D5) |
| The midnight cron | **Not installed** (D5) |
| Worktree guard (`cfg.IS_WORKTREE`, exit 4) | Unaffected. A bundle path never contains `.claude/worktrees/` |
| `servesConfigured` checkout match | **Adapted** (D2) |
| Shell-build hashing of `app/` | **Not used.** `build-info.json` is still written, for the updater |
| `wiki:*`, `screenshots`, `release:local`, `setup.sh` | Not shipped. They are repo tooling |
| The splash's "edit config.json" advice | **Adapted.** It offers *Run setup again* instead |
| `bin/tgx` | Shipped. The wizard offers to link it into `~/.local/bin` |

The three API changes (`/api/health`, `/api/shell-build`, `/api/restart`) go into
`docs/api.md` in the stage that makes them.

## D7 — GitHub Releases: a local `release:github`

The user chose a **local `npm run release:github`**, run from their machine, over an
Actions workflow. It extends `scripts/release.js` and reuses its staging, its
versioning and its guard against a branch or dirty build. It builds the Windows
installer and the AppImage, runs `scripts/bundle.js`, writes `app/build-info.json`,
tags a version above the current commit count, and uploads to a public release,
because the app holds no token.

**The risk.** `gh` is signed in as the user in every session this app starts
(CLAUDE.md, *Isolate shared state*), so any agent can run a script that publishes
with that login. What it publishes, every installed copy fetches and runs. An Actions
workflow behind a protected environment would have put a person's approval in GitHub,
which an agent cannot give itself. The local route has no such gate, so these controls
stand in for it:

- **A CLAUDE.md rule.** Agents run `release:github` only with the user's explicit
  approval, as they already treat `release:local`.
- **An `ask` permission rule** for it in `.claude/settings.json`, so the harness
  prompts even where the rule is forgotten.
- **The script refuses** a tree that is not clean `main`, whatever the flags.
- **A typed confirmation** in a TTY: the user types the version to publish. An agent
  has no TTY, so it cannot answer, and a non-TTY run publishes nothing.
- **`--dry-run`**, which builds, hashes and prints what would be uploaded.

The first two are policy, and the last three are mechanism. None stops someone who
edits the script or calls `gh release` directly, so this is protection against an
agent's mistake, not against a determined one.

**What the local route gives up.**
- *No clean runner.* The build uses whatever is on this machine, so a stale
  `node_modules` or Electron cache can leak into a release. The script should
  reinstall devDependencies with `npm ci` and clear `dist/` before it builds.
- *Both platforms from one machine.* The AppImage builds in this WSL distro, and the
  Windows installer through `powershell.exe` from the Windows-side staging directory
  `release.js` already uses. The Windows side has to be reachable, and the two builds
  cannot run in parallel.
- *No record of the build.* An Actions run is a log. Here the script should print the
  commit, both sha256 values and the Node checksum result, and put them in the release
  notes.

**How `bundle.js` runs.** Once, before either build, from the same tagged `main`
commit, so the Windows and Linux installers carry an identical `bridge-bundle.tar.gz`.
It downloads Node and checks it against `SHASUMS256.txt` before it unpacks.

`release:local` and the folder feed stay as the way the user tests a build on this
machine.

**As built, for the shell alone** (scripts/release-github.js, docs/manual.md
§Updating the desktop app). `--dry-run` checks and prints without building, and
`--dry-run --build` builds and hashes too. The staging directory is removed before
the build. There is no lockfile for `npm ci`, so the clean install is a fresh
`npm install` into an empty staging directory. The notes carry the full commit and
the installer's sha256. The release goes up as a draft, `latest.yml` last, and is
published only after the asset names are checked. The AppImage, `bundle.js` and the
Node checksum line come with S1 and S4.

## Security

- **SmartScreen.** An unsigned installer downloaded in a browser carries the Mark of
  the Web. It gets *Windows protected your PC*, and only *More info → Run anyway*
  gets past it. Every new download from the release page does this, and reputation
  builds slowly for unsigned files. Updates the app fetches itself carry no Mark of
  the Web and are not stopped. The release page and the README should say this
  plainly, with the sha256.
- **Trust in the publisher.** sha512 in `latest.yml` proves the file arrived intact,
  not who made it. Whoever can publish a release can run code as every user,
  Windows-side and inside WSL. With step 3's `wsl -u root`, that means root in the
  distro during setup, though not after it. D7's controls matter most here, and they
  are policy and a typed confirmation, not an approval in GitHub. Node's checksum is verified at build, so the binary is no weaker than
  nodejs.org's own.
- **No new listening surface.** The bundled bridge is the same loopback bridge, with
  the same token and the same `TGXCODE_ALLOW_REMOTE_BIND` rule.
- **Signing, later.** Authenticode through a cloud signing service, or an OV
  certificate, removes the SmartScreen wall once reputation builds. electron-builder
  then also checks `publisherName` on update, which binds updates to the signer and
  not just the feed. It is a cost and an identity decision, so it is stage S6 and not
  a prerequisite.
- **Licence.** README says "all rights reserved". Public releases distribute the
  code anyway, so that line should be decided before S4 publishes anything.

## Tests

**What existing tests already cover:**

| Test | What it covers here |
|---|---|
| `update-feed`, `updater` | Feed parsing, versions, sha512, install on quit, downgrade refusal |
| `host` | Turns surviving a bridge restart |
| `restart` | The restart script, spawned detached |
| `setup` | `.wslconfig` merging, the cases the JS port must also pass |
| `platform` | Host detection |
| `shell-build` | The hash and version, and the release refusals |
| `legacy` | Old env names and the directory move, which the bundle folder sits beside |
| The whole `LIVE` suite | The bridge itself |

**New tests:**

- **`bundle`** builds the tarball and checks it in three ways. Every file reachable
  from `bridge/server.js`'s `require` graph and its `__dirname` paths is in it. The
  exec bits on `secret-hook`, `sudo-askpass` and `launch.sh` are kept. And
  `bundle.json` is right.
- **The `LIVE` suite against an extracted bundle.** `npm test -- --bundle` extracts
  to a temp `XDG_DATA_HOME`, starts that bridge with the shipped `node` and no `.git`,
  and runs everything. This is the test that catches a missing file or a checkout
  assumption.
- **`bridge-deploy`**, with a stub `wsl.exe` (`TGXCODE_WSL_BIN`, a script that runs
  `sh -c` locally under a temp `HOME`), drives these cases:
  - a fresh deploy;
  - the same version, which is a no-op;
  - a new version, with the symlink switch;
  - a checksum mismatch, which is refused;
  - a tar killed midway, which leaves `current` alone;
  - GC that keeps a folder named in a fake `/proc` cmdline;
  - automatic rollback after a bridge that never answers.
- **`wizard`** runs each step's check and action against the stub `wsl.exe`, with
  fixtures for:
  - `--status` with WSL missing, on WSL 1 and on WSL 2;
  - `-l -q` in UTF-16LE;
  - a non-apt distro;
  - virtualization off;
  - a Windows build below 22621.

  It also runs against a stub `claude` (`TGXCODE_CLAUDE_BIN`) and a stub installer URL
  served from loopback. And it checks the resume from `wizard.json` after a
  simulated reboot.
- **The account step**, against the same stub `wsl.exe`, which asserts that:
  - the password arrives on stdin and appears in no argv and no environment of any
    spawned process;
  - `wizard.json`, the logs and `shell.log` never contain it, even after a failed
    `useradd`;
  - `wsl.conf` is merged, not replaced, and a second run changes nothing;
  - bad and reserved usernames are refused before anything is spawned;
  - an existing non-root default user skips the form.
- **`mode`** covers D1's precedence table, and `servesConfigured` with versioned
  roots.
- **`restart` gains** the no-`.git` cases: the dirty check is skipped and `--pull` is
  refused.
- **By hand, once per stage that touches setup:** a Windows 11 VM with nested
  virtualization (Windows Sandbox cannot run WSL), from a fresh install to a first
  turn, including the reboot.

## Stages

Each stage ships on its own and leaves checkout mode exactly as it is.

| Stage | What | Size | Ships as |
|---|---|---|---|
| S0 | Spike: extract by hand, run on the shipped Node, `LIVE` suite against it; list every checkout assumption it hits; record Electron's Node version | S, about a day | This note, amended |
| S1 | Bundled mode for a machine that already has WSL and `claude`: `bundle.js` as a test, `extraResources`, D1's mode, D2's deploy, D6's gates, `docs/api.md`, on Windows and Linux, plus the S0 list below | M–L | A release build that works with no checkout |
| S2 | Updates: deploy on version change, restart when idle, GC, rollback, the notice | M | Updates that carry the bridge |
| S3 | The wizard, steps 2–9: distro, packages, `.wslconfig`, Claude Code, sign-ins in the terminal pane | M–L | A machine with WSL installed goes from download to first turn |
| S4 | `release:github` with D7's controls, both platforms; then WSL install with elevation, reboot and `RunOnce` resume | M | The all-in-one installer, from a bare Windows 11 |
| S5 | Linux self-update: `latest-linux.yml`, AppImage replacement | S–M | Parity on Linux |
| S6 | Signing | S of code, plus the decision | No SmartScreen wall |

## S0 findings

**What was run.** `scripts/bundle.js` built commit `d3a06b1` as `1.0.937`, with Node
v26.15.1 (the Active LTS, *Lithium*, of 2026-12-17) checked against `SHASUMS256.txt`.
It was extracted the D2 way into a temp `XDG_DATA_HOME`, at `tgxcode/app/1.0.937/`
with a `current` symlink and no `.git` above it. It was started through
`current/bridge/launch.sh` on port 45907. `PATH` held the shipped `node`, `claude` and
`/usr/bin`, `NVM_DIR` pointed nowhere, and `XDG_CACHE_HOME`, `TGXCODE_PREFS_DIR` and
`CODEX_HOME` were temp directories too.

**What worked as it is.**
- **The suite.** `npm test -- 45907` passed everything, `UNIT` and all six `LIVE`
  files, and the bridge logged no error.
- **A real turn.** A test session ran Bash and answered, and was deleted afterwards.
  Its `claude` names `<v>/node/bin/node`, `<v>/bridge/mcp.js` and
  `<v>/bridge/secret-hook`. Each is the version folder's real path, not `current`,
  because `process.execPath` and the main module are both resolved. So D2's rule
  of keeping any folder named in `/proc/*/cmdline` works.
- **Host handoff.** The bridge was restarted mid-turn with the bundle's own
  `current/scripts/restart-bridge.sh`. The new bridge adopted the host (`attached:
  1`, `atRisk: 0`), and the turn finished. `restart-bridge.sh` needs no change to run
  from a bundle: `git status` fails quietly, so the dirty check finds nothing.
- **Exec bits.** `secret-hook`, `sudo-askpass` and `launch.sh` keep theirs. Run with
  `PATH=/usr/bin:/bin`, the first two reach their `.js` through the node path they
  are given. `bundle.js` takes modes from the git index, not the disk, so a Windows
  checkout cannot drop them.
- **The beacon** finds `scripts/quota-statusline.py` at `<v>/scripts/`.
- **Electron.** The installed shell is Electron 45.8.2, with Chrome 156.0.8078.159 and
  Node 24.24.0. The `LIVE` suite passed against the bundle on Node 24.21.0 as well.
  D3's case against `ELECTRON_RUN_AS_NODE` stands on `execPath` and the leak, not on
  the version.
- **`process.execPath`** needs no change for bundled mode. Every call site is
  correct when the shipped `node` starts the bridge. `cfg.NODE` is still worth
  having so that a test can assert the value, but it no longer blocks S1.

**Checkout assumptions found.** Each is an S1 item.

1. **`bridge/preview-mcp.js` requires `../app/preview-cdp`.** That file is outside
   `bridge/` and was missing from D2's list. `bundle.js` now ships it, and its
   require check is what found it.
2. **`servesConfigured` can never match a bundle.** `health.root` is the resolved
   folder, `…/app/1.0.937`, so it never equals a configured `…/app/current`. On
   45888 the shell would take its own bridge for a squatter. D2's change is
   required: accept a root whose parent is `<data>/tgxcode/app`, and use
   `bundleVersion` from D1 to tell whether it is current.
3. **`POST /api/restart` answers 409 `not-a-repo`.** `restart.blockers()` runs
   `git.workingState` on `cfg.ROOT`. D6's change is confirmed: skip the git
   blockers when `cfg.BUNDLED`, and refuse `pull`.
4. **`restart-bridge.sh` should test for `$REPO/.git`, not for git failing.**
   `git -C` walks upwards, so if `~` is a dotfiles repo the dirty check reads that
   repo and can print its files or skip the restart. The journal's `rev=` is empty
   on a bundle, so the version should go there instead.
5. **`launch.sh` takes the first `node` on `PATH`.** A distro whose apt `nodejs` is 18
   would run the bridge on that. The spike put the shipped `node` first by hand. D3's
   "prefers it in bundled mode" is required, not tidying.
6. **No `npx`.** `preview-mcp.js` looks for `npx` beside `execPath`, then on `PATH`,
   to run Playwright MCP, and skill search runs `npx skills find`. A machine with no
   system Node loses both. Either ship npm, which adds 12 MB and 2,400 files and
   needs symlinks in the tarball, or have both features say that they need Node.
   *Ship npm*, because the preview browser is a headline feature.
7. **`bin/tgx` is `#!/usr/bin/env node`.** With no `node` on `PATH` it fails with
   `env: 'node': No such file`. D6's link into `~/.local/bin` has to be a two-line
   wrapper that runs `current/node/bin/node current/bin/tgx`, not a symlink.
8. **The quota status line pins a version folder.** `install-quota-statusline.js`
   writes the absolute path of `quota-statusline.py`, taken from its own resolved
   `__dirname`, into `~/.claude/settings.json`. That is `app/<v>/…`, which GC deletes
   two releases later, and then the status line breaks quietly. It should write the
   `current/` path. `web/quota.js` and Settings also tell the user to run
   `node scripts/install-quota-statusline.js`, which a bundle cannot do. They need a
   button, or the bundled command.
9. **`/api/shell-build` is wrong on a bundle, not only meaningless.** It reports
   `1.0.1-dev…` with a null commit, and its hash covers only `app/preview-cdp.js`, so
   the page would show "Shell out of date". D6's hide is confirmed.
10. **`/api/health` `version` is the constant `1.0.0`.** Only `bundle.json` has the
    real version, so D1's `bundleVersion` is needed.
11. **Socket path length.** The host socket is `<XDG_DATA_HOME>/tgxcode/host-<port>.sock`,
    and above 107 bytes the bridge runs with no host and says so in one log line.
    Real installs are well short. The spike's first run, from a deep scratch
    directory, was not, so `npm test -- --bundle` must extract into a short
    `mktemp -d`.
12. **The `LIVE` tests read the token from `~/.local/share/tgxcode/token`,**
    whatever `XDG_DATA_HOME` says. The spike copied the token in. `--bundle` needs
    the tests to honour `XDG_DATA_HOME`.
13. **Size, and the archive format.** Node 26's `bin/node` is 154 MB, not 110 MB, and
    everything else is 8 MB. The tarball is 52 MB as gzip, 34 MB as xz, and 34 MB as
    brotli at quality 11, which takes five minutes, or 39 MB at quality 9, which
    takes 46 s. NSIS cannot shrink an archive that is already compressed, so a
    `.tar.gz` adds 52 MB to today's 122 MB installer. *Ship `bridge-bundle.tar.br`*:
    Node's `zlib` writes and reads it, so it needs no dependency. The shell
    decompresses it and pipes plain tar into `wsl.exe tar -x`, or `tar -x` on
    Linux, so the distro needs no brotli. On disk each version is 162 MB, and GC's
    three folders come to about 490 MB.
14. **`SHASUMS256.txt` is fetched over HTTPS, but its signature is not checked.**
    `bundle.js` should verify `SHASUMS256.txt.sig` against the Node release keys,
    pinned in the repo.

**`scripts/bundle.js` is kept.** It writes D2's tarball and `bridge-bundle.json`
under `dist/bundle/`, with no dependencies. Its tar writer is byte-for-byte
reproducible for a given `--version`: sorted entries, uid 0 and the commit's time.
Node is cached in `~/.cache/tgxcode/node/`. Before it writes anything it resolves
every relative `require` and every literal `path.join(__dirname, …)` under `bridge/`.
That check becomes the core of the `bundle` test. S1 still has to switch it to
brotli, add the signature check, and settle npm.

**S1, revised.** The size stays M–L, and the scope moves:
- **In:** items 2–8, 10 and 12–14 above, the `bundle` test built on `bundle.js`'s
  check, and `npm test -- --bundle`.
- **Out of the critical path:** the `cfg.NODE` refactor. It is optional, and it is
  done only if the `bundle` test wants to assert the value.
- **Unchanged:** D1's mode, D2's deploy, D6's gates, `extraResources` and
  `docs/api.md`.

## S1 as built

Two pull requests: the bundle and the bridge's half (#348), then the shell's mode, deploy,
Settings card and packaging. docs/manual.md §The bridge that comes with the app describes it
for someone using it. This section lists what differs from the design above, and why.

**The bundle**
- **Brotli at quality 6** with a 16 MB window, 42 MB in 3 s, for `release:local`. Quality 11
  takes about five minutes for a tenth less, so only `release:github` uses it.
- **npm ships, without its docs and man pages.** It is not on anyone's `PATH`:
  `bridge/npx.js` runs it by path when the bridge is bundled, and puts the shipped node on
  that child's `PATH` only.
- **Signatures are checked** with `gpgv` against eight releaser keys pinned in
  `scripts/node-release-keys.asc`. A Node release signed by someone new fails the build
  until their key is added.
- **`.complete`, the last entry**, holds the version. `tar` takes a stream cut between two
  files for the end of the archive, so its exit code does not prove that everything arrived.
- **`--ref HEAD` for a release version.** A version is deployed once and never looked at
  again, so uncommitted `web/` edits must not travel under a commit's number.

**The mode**
- **Rule 4 needs a bundle in the build.** `npm run build` and `install.ps1` carry none, and
  fall back to the old default directory as they always did.
- **An exception on Linux.** Nothing there ever wrote `config.json`, so rule 3 protects no
  Linux install. With no config and a checkout at `~/Other/claude-sessions`, it stays checkout.
- **The mode is written after the first bundled start**, since there is no wizard yet to do it.
- **`release:github` used to bake in the builder's own `bridgeDir`.** It no longer does.

**The deploy**
- **`wsl.exe --exec`, not `--`.** D2's one-liner does not work from Windows. Without `--exec`,
  `wsl.exe` joins its arguments and hands them to the distro's shell, which expands `$HOME`
  and `$t` before `sh -c` sees them. Measured from a Windows Node. Checkout mode's
  `bash -lc` calls are unchanged.
- **It asks first where data lives,** in a login shell, because `XDG_DATA_HOME` may be set
  in `~/.profile` and because `health.root` has its links resolved.
- **Measured here:** 0.14 s to find nothing to do and 1.2 s to deploy, through the real
  `wsl.exe`.

**The switch, and a bug it found.** Settings runs the target's own `restart-bridge.sh`, so
hosted turns carry on. The shell's older way to take the everyday port back asked
`/api/shutdown` with no token, and has been answered 401 since there has been one. It now
runs the same script. `stopBridgeIfIdle` had the same fault, so closing the window never
stopped the bridge. That has since been decided to be the behaviour: the bridge outlives
the window, and both `stopBridgeIfIdle` and `/api/shutdown` are gone.

**Checked.** The suite; `npm test -- --bundle`; the deploy and restart from a Windows Node
through the real `wsl.exe`; the shell under Electron on Linux for a first start, an update,
a port held by a checkout, a config from before the mode, a switch each way and a damaged
build; and the packaged `TGXCode.exe`, run from its unpacked folder on a dev port with a
profile of its own.

**Not checked:** the NSIS installer itself, a machine with no Node or checkout, and an AppImage.

**Left for S2,** and done there: restarting onto a new version when idle, deleting old
versions, going back when one does not start, and the notice in the quota popover.

## S2 as built

One new module, `app/bridge-update.js`, with no Electron in it: which bridge to restart onto,
when, and what to do if it does not come up. The scripts it needs are in
`app/bridge-deploy.js`. docs/manual.md §The bridge that comes with the app describes it for
someone using it. What differs from D5, or was not settled there:

**The restart**
- **At launch it comes before the page.** `web/` is part of the bundle, so a page loaded from
  the old bridge would be the old version's. When the restart has to wait, the window opens
  on the old one, and the page offers to reload once the new one answers.
- **It looks every minute, not every five.** A look is one `/api/health`. The script is only
  run when `atRisk` is 0. If it still exits 3, it is asked again after five minutes, or as
  soon as nothing is running.
- **Closing the window does not bring the new version in,** because the bridge outlives it.
  With the window closed nothing retries, and the next launch picks it up.
- **Terminal panes and header commands end with the old bridge,** as with every restart. D5
  asks about `atRisk` only, so they are not waited for: a terminal can stay open for days.

**Going back**
- **Only for a version that has never answered here.** `.trying` names it until a bridge
  has. One that ran yesterday and does not today is more likely a full disk, and the
  older one would stop at that too.
- **`previous` is the last version that ran,** not merely the last one deployed. Two updates
  in a row with no restart between them do not lose the working one.
- **A failed version is remembered, in `.failed`.** D5 did not say so, but the app still
  carries it, and would have deployed it and waited 40 seconds at every launch. The next
  update clears it, and so does *Try again* in the Bridge card. It is a file in `app/` and not in
  the profile, so that going back by hand can write it too.
- **When the older one does not start either,** the new one is not blamed, and the next
  launch tries it again.
- **`restart-bridge.sh` stops a bundled bridge that did not answer.** One that got there late
  would have taken the port from the version put back.

**Deleting versions.** After a bridge has answered, and at each launch, not after each deploy:
an answer is what proves that the versions left are enough. It keeps `current`, `previous`,
and any folder on a command line in `/proc`. It deletes nothing if the running bridge is not
among those, since it then cannot see what is running.

**When `host.js` changes,** it is as D5 says, and tested with a real host carried through three
updates. **When `PROTOCOL` changes, D5 was not enough.** Turns in the old host do not count
as `atRisk`, so the restart would have gone ahead, and the new bridge cannot attach to them:
they would have run on with nobody to answer a permission prompt. A bundle's
`restart-bridge.sh` compares its own protocol with the host's and, when they differ, waits for
every turn.

**The notice** comes from the bridge: `bundleNext` in `/api/health`, the version `current` names
when that is not the one running. A browser sees it too, not only the desktop window.

**Checked.** The suite; `npm test -- --bundle`; restart, going back and deleting from a
Windows Node through the real `wsl.exe`, including a restart that finished after its `wsl.exe`
was killed; and the shell under Electron 45.8.2 on a headless Linux display, with real bundles:
a first start, closing the window, an update, one that waited for a turn, one that did not
start, *Try again*, and the start after that.

**Not checked:** an update through the NSIS installer into a bundled install, on Windows.

## Still open

Each comes with a recommendation.

1. **Ship Node, or download it during the wizard?** *Ship it* (D3). 34 MB is cheaper
   than an install that fails offline or behind a proxy.
2. **Should this machine move to bundled?** *No.* It stays checkout, which is what
   D1's rule 3 gives it. Bundled is for everyone else, and a checkout user can try it
   from Settings.
3. **Should the wizard install apt packages with `wsl -u root` and no password?**
   *Yes, with the command shown and an explicit button.* Asking for a sudo password
   in a terminal pane is no safer, and it is a worse first impression.
4. **Should Windows 10, or 11 before 22H2, be supported with NAT-mode localhost
   forwarding?** *Not now.* Refuse with the reason. Mirrored networking is also what
   the phone over Tailscale depends on.
5. **One version for shell and bridge, with no bridge-only channel?** *Yes.* A web or
   bridge fix then costs a full installer download, roughly 110 MB, which the app
   fetches in the background. Revisit only if that hurts.
6. **Actions or local `release:github`?** *Decided: local* (D7), with agents running
   it only on the user's approval. Revisit Actions if releases ever come from anyone
   but the user. Keep `release:local` for the folder feed.
7. **Public releases and the licence.** *Decided: MIT* (LICENSE, README §Licence). S4 needs public releases; S1–S3 can be tested through the folder feed alone until then.
8. **Where the versions live.** *`~/.local/share/tgxcode/app/`*, beside the state the
   bridge already keeps. The alternative is `~/.local/lib/tgxcode/`, which would keep
   the "copy this folder to move machines" advice simple. The README note is enough.
9. **Ask for the Linux account in the wizard?** *Yes* (D4 step 2), over leaving it to
   the distro's console. One form, no second window, and the password never touches
   argv. The cost is that the wizard briefly holds a password, which the handling
   rules there keep to one call in memory. Still to decide: whether to offer a
   passwordless account with `sudo` through the wizard's own `-u root` calls. It is
   simpler, but a distro with no sudo password is a standing choice the user did not
   make, so *no*.
