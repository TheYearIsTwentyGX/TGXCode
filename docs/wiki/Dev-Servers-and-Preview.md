# Dev servers and the preview

When an agent starts a web server, you want to see the page. TGXCode notices the port for
you. There's nothing to configure.

## Port chips

![A dev server's page in the browser preview](https://raw.githubusercontent.com/TheYearIsTwentyGX/TGXCode/main/docs/screenshots/preview.png)

The second chip row under a conversation's title lists the ports the session brought up.
**Green** means the port is answering right now. A couple of recently stopped servers are
shown greyed out, so a server that went away is visible instead of silently missing.

- **Click a chip** to open its page, either in the window's own **browser preview** or in
  [DevBrowser](https://github.com/TheYearIsTwentyGX/dev-browser), as
  *Settings → Browser preview* says.
- **The button on the end stops the server.** The first click arms it and the second one
  stops it, because the chips sit side by side.

Port chips are also on the Live board's cards, and project commands that run a server have a
**Preview** button.

## The browser preview

The preview is a small browser inside the window. It has back and forward, reload, a
screenshot to the clipboard, an element picker, and **Phone / Tablet / Desktop** viewports.
**Maximize** hides everything but the top bar. <kbd>Esc</kbd> leaves Maximize, and pressing it
again closes the preview.

**Gotcha:** a port that accepts connections but isn't a web server, such as a database, can't
be previewed, and its chip says so.

## Letting an agent drive it

With **Settings → Browser preview → Let agents drive the preview** on, an agent can click,
type and take screenshots in the page you're watching. Ask for it ("click through the signup
form in the preview") and watch.

Gotchas:
- **It's off by default**, and agents are told to use a browser of their own for their own
  testing. This one is for showing you.
- **It needs a recent desktop build.** Settings says if yours is too old.
- **A session gets the tools when it starts.** Restart one that was already running.

## Worktrees and ports

Two worktrees both starting a server on port 3000 will fight over it. A worktree TGXCode
creates gets **ten ports of its own** in `TGXCODE_WORKTREE_PORT`, so point your dev server at
that. See [Worktrees](Worktrees).

## Go deeper

- [How dev servers are found](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#how-dev-servers-are-found)
- [The browser preview](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#the-browser-preview)
- [Letting an agent drive it](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#letting-an-agent-drive-it)
