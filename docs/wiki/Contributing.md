# Contributing

Issues and patches are welcome. TGXCode is used *while* it's being worked on, often by several
agents at once, so a few rules protect the window someone has open with real work in it. The
full version is [`CLAUDE.md`](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/CLAUDE.md).
It's written for agents and humans alike.

## The rules that matter

- **Never touch port 45888.** That's the everyday instance. Work on your own:

  ```bash
  npm run dev            # a bridge on 45899 (or the next free port) plus a window titled "dev :<port>"
  npm run dev:headless   # the bridge only
  ```

  To stop your bridge, use <kbd>Ctrl</kbd>+<kbd>C</kbd> or kill it **by port**. Never use
  `pkill -f bridge/server.js`, which matches every bridge.
- **Don't kill the session host** (`bridge/host.js`). It holds every live turn on its port.
  Restarting a bridge is safe. Killing the host isn't.
- **Work in a git worktree, never in the main checkout.** Several agents edit the same files.
- **No dependencies and no build step.** `"dependencies": {}` stays empty. The bridge uses only
  Node built-ins, and `web/` is served straight off disk, so an edit shows on refresh. Browser
  libraries are committed, prebuilt, under `web/vendor/`
  ([`docs/vendoring.md`](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/vendoring.md)).
- **`docs/api.md` is a contract.** The Android app reads it and can't read the code. If your
  change moves the wire surface (a route, a field, an event, a status code), update the
  document in the same commit.
- **UI changes go in `web/`, for the desktop only.** There's no mobile web UI.
- **Screenshots come from `npm run screenshots`**, which uses invented demo data on an
  isolated bridge. Never take pictures from a real window with real work in it.
- **Clean up the sessions you start.** Mark test sessions as tests, and delete them when
  you're done.

## Tests

```bash
npm test               # starts a bridge on a free port, runs everything, stops it
npm test -- 45901      # against a bridge you already have running
```

They're quick. `test/run.js` lists them. The `UNIT` array runs without a bridge and the
`LIVE` array needs one. Add a new test file to the right array.

## Landing

```bash
npm run land -- --status   # what would land, and whether it can
npm run land               # merge the PR, fast-forward the main checkout, restart if bridge/ changed
```

Write commit messages as prose: an imperative, sentence-case subject that describes the change
as a user meets it, and a body that says why.

## This wiki

The wiki is written in [`docs/wiki/`](https://github.com/TheYearIsTwentyGX/TGXCode/tree/main/docs/wiki)
and reviewed like any other change. **Don't edit it in GitHub's wiki editor.** The next publish
replaces those edits.

- **Keep pages as guides.** Say what something is, when to use it, how, and the gotchas. Then
  link to the manual or the API document for depth, instead of copying them.
- **Link with full URLs** (`https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/…#anchor`),
  which work from the wiki. Link between wiki pages by page name (`[text](Page-Name)`).
- **`npm run wiki:check`** resolves every link and anchor and looks for anything private. It's
  part of `npm test`, so renaming a manual heading that the wiki links to fails the tests.
- **`npm run wiki:keys`** regenerates the [keyboard shortcut](Keyboard-Shortcuts) tables
  from `bridge/keymap.js`.
- **`npm run wiki:publish`** mirrors `docs/wiki/` to the wiki once the change is on `main`.
  Add `-- --dry-run` to see what would change first.
