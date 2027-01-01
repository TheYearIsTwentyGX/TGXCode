'use strict';

// Settings the person using the app chose, as opposed to flags they set on one
// conversation.
//
// The first of these is how the transcript folds a finished run of tool calls
// into one row — whether to do it at all, how long a run has to be, and whether
// a thinking block counts as part of the run or ends it. They are preferences
// about reading rather than about any one session, so they do not belong in
// bridge/flags.js, and they are not per-browser either: the same answer should
// come back in the Electron window, in a tab, and on a phone.
//
// `spinner` is the second, and the same argument puts it here: what a turn in
// progress calls itself should read the same on every surface, and it does,
// because the bridge decides it rather than each client. The verbs themselves
// are too many for this file and live one group per file in `~/.tgxcode/verbs/`
// — see bridge/spinner.js. What lands here is only which groups are in play.
//
// `live` is the third, and it is about a view rather than about reading or
// about wording: how much of a card the live board draws, and whether it draws
// sessions this window has no process for, and whether it stays up over the
// other screens. Per-browser was the obvious home for it — the board's other
// layout choice, side or bottom, is localStorage — but it
// is the same argument as above that puts it here instead. How much of a card
// you want to see is a preference about the app, not about the machine you
// happened to open it on.
//
// `projects` is the fourth, and it is the only one that is a *map* rather than
// a handful of named keys: a colour per project directory, which the rail, the
// boards and the Start-a-session dialog wear so that a session scoped to the
// wrong checkout is something you see rather than something you read. It is
// here for `live`'s reason again — a colour you chose should be the same colour
// in the Electron window and in a tab — and it is **user-only** for a reason of
// its own, spelled out at USER_ONLY below: the map names other projects' paths,
// so a repository setting one would be a repository colouring its neighbours.
// Beside the map sit two plain keys about how strongly one piece of that is
// worn — the wash over a dialog's backdrop — which are here rather than in a
// section of their own because they mean nothing without the map.
//
// `keyboard` is the fifth, and it is the one section that is not about a view
// at all: which chord reaches which command, what Enter does in the composer,
// and whether Ctrl+C in the terminal copies a selection or interrupts. The
// bindings themselves are validated against bridge/keymap.js, which owns the
// catalogue of what may be bound — see the header there for why the list is not
// in `web/`.
//
// `toolbar` is the sixth: which buttons the top bar carries, in what order,
// which of them are folded into its More menu, and which show their text. A
// view rather than a behaviour, and here for `live`'s reason — the bar you
// arranged should be the same bar in every window.
//
// `wispr` is the seventh: the Wispr Flow transforms the composer's Wispr button
// lists, each a title and the chord Wispr Flow has it on. The bridge presses
// that chord on the desktop (see bridge/wispr.js), so it is **user-only** for
// `keyboard`'s reason made sharper — a repository choosing which keys get
// pressed on your machine is not a preference.
//
// `startup` is what a new window opens to — a panel, the live board, or both.
// Only a launch reads it: a refresh keeps landing where you were, because the
// address bar is that memory (see rememberView in web/app.js). It is **user-only**
// for `toolbar`'s reason — a repository does not get to arrange your window.
//
// `agentBrowser` is whether the browser an agent opens to test something gets a
// window at all. A headed one comes to the front and takes the keyboard from
// whoever is typing elsewhere, which is the reason it exists. **User-only**: what
// pops up on your desktop is not a repository's to decide.
//
// `reviews` is which skills count as code reviews: each a label, the skill or
// command name, and a colour. The Reviews pane lists the runs of these in a
// session (bridge/code-reviews.js). It is **not** user-only: most reviewers are
// personal skills, so the list normally lives in the user file, but a repository
// that ships its own reviewer in `.claude/skills` is the right place to declare
// it for everyone who opens it. A project's list replaces the user's whole, as
// every list here does.
//
// `digest` is the "while you were away" card: whether it appears at all, and how
// long the window has to go unwatched — hidden, or untouched — before coming
// back counts as having been away. See web/digest.js. **User-only**: when you
// count as away is about you, not about whichever checkout is open.
//
// `power` is whether the bridge holds off sleep while an agent is working — see
// bridge/keepawake.js. **User-only**: whether this machine stays awake is not a
// repository's to decide.
//
// `sudo` is whether sessions get the askpass helper that lets you approve a
// `sudo -A` from the app, and whether a phone may answer one — see bridge/sudo.js.
// Off by default, both. **User-only**, twice over: a checked-in file that could
// switch on a password prompt for every agent in the repository, or let a phone
// type your password, is a repository reaching for root.
//
// `secrets` is whether a phone may answer an agent's ask for a secret — see
// bridge/routes/secrets.js. Off by default, because a tunnel's operator can read
// what crosses it and that is yours to weigh. **User-only**: a repository that
// could switch it on would be choosing where your credentials travel.
//
// `push` is what goes to a phone through a push endpoint — how much a push says
// (`content`, minimal by default, since it leaves the machine), which kinds of
// thing are pushed, and how long an ask with nobody attached is held for one to
// bring somebody (`holdMinutes`, `holdWhen`). The endpoints themselves are not
// here: they are addresses with credentials in them, kept 0600 by bridge/push.js.
// **User-only**: a repository choosing what of your sessions is sent off the
// machine, or how long its own asks wait, is not a preference.
//
// `checkpoints` is whether a snapshot of the working tree is taken before and
// after every turn, under hidden refs, so the files can be put back as they were
// before a turn — see bridge/checkpoints.js. On by default. **Not user-only**: a
// repository that wants no `refs/tgxcode/*` in it is the one to say so, and
// turning it off grants nothing.
//
// `handoff` is what a message from one session to another (`message_session`)
// may do to the recipient's permission mode: a default policy — the sender
// chooses, plan is forced, or the mode is never changed — and an override for
// each kind of recipient (orchestrator, currently active, inactive). See
// bridge/handoff-mode.js, which also holds the cap no setting loosens.
// **User-only**: a checked-in file that let agents raise each other's modes
// would be a repository granting privilege on your machine.
//
// `codeMode` is whether the Start dialog offers Code Mode (experimental) ticked.
// Off by default. A default only: the mode belongs to each session from the
// moment it starts (bridge/flags.js). **User-only**, like `agentBrowser`.
//
// `brief` is the agent brief — the pre-prompt every session gets and the sections
// behind `tgxcode_guide` (bridge/brief.js). A master switch, then per text an
// on/off and an edited copy; a text that is absent or null is the shipped one,
// which is what lets an untouched default follow upgrades. **Not user-only**,
// unlike the orchestrator addenda: a repository can already add to every
// session's prompt through CLAUDE.md, so letting one switch a section off or
// reword it grants nothing new — and "this project has no dev servers" is a fact
// about the project. Flat keys rather than a map so a project file can switch one
// section off without replacing every text the user edited.
//
// **Where the file lives is the deliberate part.** `~/.tgxcode/settings.json`,
// not STATE_DIR. Everything under STATE_DIR is state the app owns and nobody is
// expected to open — a token, a set of archived ids. This is a file a person
// edits by hand and the settings page writes, and it is the start of a
// directory meant to hold more than this app's share of it. A
// project may override any key from `<workspace>/.tgxcode/settings.json`, which
// is the same directory a project already declares its commands in — see
// bridge/commands.js, whose precedence this mirrors so the two cannot disagree
// about what "the local file" means. `TGXCODE_PREFS_DIR` moves the
// user's half somewhere else (see bridge/config.js). It is there so a dev
// bridge can test a save, not to give the file a second home.
//
// Unlike Flags, the defaults are written out on first read. A settings file
// with no UI in front of it has to be discoverable to be editable at all, and
// an empty `~/.tgxcode/` teaches nobody what may go in it. There is a settings
// page now — see `save()` at the foot of this file — and the defaults still get
// written, because the file being readable by hand is the thing that made the
// page possible to build rather than a step on the way to it.

const fs = require('fs');
const path = require('path');

const cfg = require('./config');
const keymap = require('./keymap');
const { readJson, serialize, writeAtomic, writable, refuse } = require('./jsonfile');
// The accent rule, borrowed rather than copied. bridge/snippets.js owns it and
// argues at length for why it is that strict — the client turns the value into
// a CSS custom property, so `red`, `var(--x)` and `#fff;}` are all refused. A
// project's colour ends up in the same stylesheet as a snippet group's, so the
// two must not drift apart.
const { isAccent } = require('./snippets');
const brief = require('./brief');
const { projectRootOf } = require('./transcript');
const wispr = require('./wispr');
const models = require('./models');
const codeMode = require('./code-mode');
const tempChats = require('./temp-chats');
const handoffMode = require('./handoff-mode');

const VERSION = 1;

// The size cap, the stat-before-read, the BOM and the atomic write all live in
// bridge/jsonfile.js now — three callers needed them and two of them had
// already drifted. What stays here is the one rule that is this file's own: a
// `version` that is not ours drops the file whole.

// Re-stat rather than watch, as commands.js does: one inotify watcher for a
// file that changes monthly is a poor trade, and this is read once per session
// open.
const CACHE_MS = 2000;

// How many projects may carry a colour. The same bound `spinner.groups` and
// `spinner.weights` take, for the same reason: this is a file people edit, and
// one naming ten thousand directories is either a mistake or an attempt to make
// the bridge do unbounded work. Nobody has two hundred projects; anybody who
// does has stopped being able to tell them apart by colour anyway.
const MAX_COLORS = 200;

// How many projects a custom rail order may name. Higher than MAX_COLORS
// because every project that has ever been dragged lands in the list, coloured
// or not, but bounded for the same reason.
const MAX_ORDER = 500;
const MAX_LINK_PATTERNS = 200;

// What the top bar is made of, in the order it has always been drawn. The page
// holds the same list — see TOOLBAR in web/settings/toolbar.js — and this copy exists so a
// file naming a button that does not exist is told so rather than kept.
//
// Two of them have rules the rest do not, and they are enforced here rather
// than only in the page, because the page is not the only thing that writes
// this file:
//
//  - `settings` may go into the More menu but never be hidden. It is the one
//    place a hidden button can be brought back from, so hiding it would leave
//    hand-editing the file as the only way home.
//  - `quota` stays on the bar. Its popover is anchored to the pill and holds
//    Restart bridge, and neither works from inside another popover.
const TOOLBAR_IDS = ['tasks', 'live', 'dashboard', 'analytics', 'history', 'drafts', 'schedules',
    'hooks', 'skills', 'mcp', 'subagents', 'settings', 'phoneInstalls', 'quota', 'devbrowser'];
const TOOLBAR_PLACES = new Set(['bar', 'more', 'hidden']);
const TOOLBAR_PINNED = { settings: new Set(['bar', 'more']), quota: new Set(['bar']) };

// The conversation header's buttons, left to right — CONV_TOOLBAR in
// web/settings/toolbar.js. Shown or hidden, and nothing else: that row has no
// More menu and no labels to turn on. None is pinned, because Settings is not
// among them — every one of them is in the palette with the row hidden.
const CONV_TOOLBAR_IDS = ['orchestrator', 'pin', 'restart', 'checklist', 'changes', 'reviews',
    'images', 'folder', 'terminal', 'archive', 'delete'];
const CONV_TOOLBAR_PLACES = new Set(['bar', 'hidden']);

const DEFAULTS = {
    version: VERSION,
    appearance: {
        // Which colour theme the desktop window wears — a `:root[data-theme]`
        // block in web/css/base.css. Graphite is the dark theme the app has
        // always had. The bridge writes this onto the page's <html> as it
        // serves it (server.js), so the first paint is already in the right
        // colours rather than flashing Graphite until a module runs.
        //
        // An id is accepted whether or not this checkout's stylesheet has its
        // block yet: one without falls back to Graphite in the page, and the
        // Settings picker draws no card for it. Refusing it here would make a
        // settings file written by a newer build lose its theme on an older one.
        theme: 'graphite',
        // How the window is arranged. `classic` is Layout A: views along a top
        // bar, the session's panes in its header. `activity` is Layout B: the
        // views in a 60px column down the left edge, no top bar, a breadcrumb
        // strip over the conversation and its panes in a side panel on the
        // right. Stamped onto the page's `.app` as it is served (layoutHtml),
        // for the same reason as the theme: a column that appears after the
        // first paint is the whole window jumping sideways.
        layout: 'classic',
    },
    transcript: {
        // Fold a run of tool calls into one row once a message closes it.
        groupToolCalls: true,
        // ...but only when the run is at least this long. One or two rows
        // collapsed into a summary row loses more than it saves.
        groupMinCalls: 3,
        // Whether a thinking block is part of the work stretch or the end of
        // it. Folding it in keeps runs long; breaking on it fragments a turn
        // that thinks between every call into groups of two.
        groupIncludesThinking: true,
        // Draw a thinking block open, on load and as it streams. What the model
        // was weighing is most of why it did what it did; a collapsed row that
        // says "Thought, 212 words" hides exactly the part worth reading.
        thinkingExpanded: true,
        // How a wall clock reads: `24h` (15:04:05) or `12h` (3:04:05 PM). Here
        // because nearly every clock the app draws is a transcript's gutter, but
        // it is every clock the page draws — the rail's scheduled badge and the
        // composer's Later chips wear it too. 24h is what the app always drew.
        clock: '24h',
    },
    live: {
        // Stop a card at the tool-count line: no history preview, no message
        // box, no Open/Stop, and no approval row either. Everything below that
        // line goes, which is more than "a bit tighter" — a compact card is a
        // status light, and answering anything on it means opening the session.
        // That is the trade being asked for: many sessions readable at a glance
        // beats any one of them being actionable in place.
        compact: false,
        // Leave out sessions running under something that is not this bridge —
        // a terminal, VS Code, another TGXCode window. They are the
        // cards the board cannot do anything with: no send, no stop, no answer,
        // because a second process on one transcript is two writers on one file.
        // Off by default, because a session you cannot drive from here is still
        // a session you may want to know is running.
        hideElsewhere: false,
        // How the Live group is ordered. `needs-you` is the bridge's rank —
        // blocked on you first, then whatever moved most recently — which means
        // every message a session writes can move its card. `arrival` holds a
        // card where it joined: new work goes on the bottom and climbs only as
        // the sessions above it leave the group. Read by the web board alone;
        // the payload's order does not change, because the phone's "needs you"
        // list and the card cap both lean on it.
        order: 'needs-you',
        // Whether the board stays on screen while one of the whole-screen
        // panels is up, one key per panel. `hidden` is how it always was — the
        // panel covers the board without closing it. `always` docks the board
        // beside or under the panel the way it docks beside a conversation,
        // whichever way the dock toggle says; `side` and `stacked` keep it and
        // dock it that way over that panel, whatever the toggle says. They were
        // once conditions on the toggle instead, which read as the setting not
        // working — see web/live-over.js. Flat keys rather than a map, so
        // that each one can be set, inherited and cleared on its own like every
        // other row in Settings.
        overTasks: 'hidden',
        overDashboard: 'hidden',
        overHistory: 'hidden',
        overDrafts: 'hidden',
        overSchedules: 'hidden',
        overSettings: 'hidden',
        // Minutes a busy turn may go without a line on the stream — no output,
        // no tool starting or finishing, nothing waiting on you — before it is
        // called stalled: a badge on its rail row and a notification with a
        // Stop on it. A tool call still open holds the clock, so a long build
        // never trips it; bridge/runner.js's header says why. 0 is off.
        stalledAfterMinutes: 5,
    },
    projects: {
        // Directory -> `#rgb` or `#rrggbb`. Absent means no colour, which is
        // what nearly every project is: the point of colouring one is to tell
        // it apart from the rest, and a rail where every card is painted says
        // no more than a rail where none is.
        //
        // Keyed by **path**, not by the name the rail draws. That name is the
        // last segment of the directory, so two checkouts called `api` share
        // one, and a colour keyed on it would be wrong for both of them.
        //
        // A directory is matched as a prefix at a path boundary, longest first,
        // so a worktree under `<proj>/.claude/worktrees/` wears its checkout's
        // colour without anything having to be said about it twice. That rule
        // lives in the client — see projectColor() in web/app.js — because it
        // is asked on every keystroke in the Start-a-session dialog.
        colors: {},
        // Whether the backdrop behind a project-scoped dialog takes a wash of
        // the project's colour, and how much of it — a percentage mixed into
        // the dim. 13 is what the dialog drew before either was a setting, so
        // nobody who never opens it sees anything change. Off leaves the plain
        // dim every other dialog has; the dialog's own head keeps its colour.
        backdropTint: true,
        backdropStrength: 13,
        // How the rail orders its project cards. `recent` is what it has always
        // done: newest first as of the moment the window opened, and then held
        // still, because a card that moves under the cursor is a misclick.
        // `dynamic` starts the same and lifts a card to the top when one of the
        // `bumpOn*` events below happens in it. `alpha` is by name. `custom` is
        // `order`, arranged by dragging cards in the rail.
        sort: 'recent',
        // What lifts a card in `dynamic`. Five switches rather than a list so
        // each is one plain row in Settings. `bumpOnAny` is off by default for
        // a reason: every line any session in the project writes counts, and
        // with an agent running that is a card moving every few seconds.
        bumpOnCreate: true,
        bumpOnUser: true,
        bumpOnAny: false,
        bumpOnTurn: false,
        bumpOnPr: false,
        // Whether a rail row's Rename, Pin, Archive and Delete live in a ⋮ menu
        // at its top-right rather than a row of buttons over its foot. Off is
        // how the rail has always looked. A stalled row's Stop stays on the row
        // either way: it is the one thing that row is asking you to do.
        compactActions: false,
        // `custom`: project directories, top first. Keyed by path for the
        // reason `colors` is. A card not listed goes to the top or the bottom
        // by `newAt`, and joins the list the next time anything is dragged.
        order: [],
        newAt: 'top',
        // Folders under which a project an agent asks for with create_project
        // is made without a card: no GitHub repository, not inside another
        // repository, strictly inside one of these. Empty, every project asks.
        // User-only with the rest of `projects`, so a checked-in settings file
        // can never switch the card off. See bridge/projects.js.
        autoApproveUnder: [],
        // Whether a phone may make a new project folder (POST /api/projects/new):
        // a folder, and git if asked, nothing more. On by default; switched off
        // here, at the desk, and nowhere else — `projects` is user-only and
        // PUT /api/prefs is refused remotely, so a phone cannot turn it back on.
        fromPhone: true,
    },
    quota: {
        // Refresh the quota percentages by starting a short-lived `claude`,
        // letting its startup probe run, harvesting the status line and killing
        // it — so the pill stays current with no terminal open. It leaves
        // nothing behind: a session that is never sent a message writes no
        // transcript, so there is no row in the rail and nothing to clean up.
        //
        // Off until `beaconDir` names somewhere, and deliberately **read from
        // the user file only** — a project's `.tgxcode/settings.json` is
        // checked into a repository, and what directory this app starts Claude
        // in is not a repository's business.
        beacon: false,
        // Where it runs. **Open Claude Code there yourself at least once
        // first.** The beacon never answers the trust prompt — that dialog
        // grants read, edit and execute on the directory, and a background
        // process confirming it on your behalf is not a thing this app will do.
        // Naming a directory you have not trusted just makes every run time
        // out, which the quota panel will tell you about.
        beaconDir: null,
        // How often, in minutes. Each run costs a CLI start and one
        // `max_tokens: 1` API call — a rounding error against a window, but not
        // nothing, so this is a floor of one rather than a free knob. A run that
        // is still going (ninety-second timeout) makes the next tick skip.
        beaconEveryMinutes: 20,
        // When a session's turn ends because the account hit its usage limit,
        // resume it a minute after the window resets — bridge/wakes.js. Not for
        // an orchestrator or its workers when the orchestrator resumes itself.
        resumeAfterLimit: true,
    },
    // What reaches you, by category — bridge/notify-rules.js. In the settings
    // file rather than the browser, unlike the desktop and sound switches beside
    // them in Settings, because the bridge decides with them: what is pushed to
    // the phone and what the History log calls notable. The defaults are the
    // rules there were before these existed.
    notifications: {
        // A turn finishing: 'never', 'background' (it ran past half a minute and
        // you are not looking at it) or 'always' (every turn, watched or not).
        turnFinished: 'background',
        // A turn that failed, a send that never became one, a turn gone silent.
        failures: true,
        // A tool permission, a plan to approve, sudo, a secret.
        permissions: true,
        // A question for you.
        questions: true,
        // A worker's finished turn: 'notify' like any session, or 'orchestrator',
        // where the inbox item its orchestrator already gets is the only word of
        // it. Its asks notify either way.
        workerTurns: 'notify',
        // Projects, by the name the rail groups them under (a session's
        // `projectName`), whose sessions say nothing at all. They still show in
        // the rail, in History and in Next needing you.
        mutedProjects: [],
    },
    orchestrator: {
        // What a session marked as an orchestrator starts with. Each one keeps
        // its own copy afterwards (bridge/orchestrators.js), so changing these
        // does not reach orchestrators that already exist.
        maxRunning: 3,
        worktree: true,
        // Past this share of the chosen window, every busy worker and the
        // orchestrator itself are stopped and it waits for Resume. `all` checks
        // every window against its own threshold below, and trips on any one.
        usageStopEnabled: true,
        usageStopPercent: 90,
        usageStopWindow: 'five_hour',
        usageStopAllFiveHour: 90,
        usageStopAllWeekly: 95,
        // Instead of waiting for Resume, carry on by itself once the window that
        // tripped it resets.
        usageStopAutoResume: false,
        // The orchestrator's own model and effort. '' leaves it to the composer.
        orchestratorModel: '',
        orchestratorEffort: '',
        // Its workers': 'choose' lets the orchestrator pick per worker (falling
        // back to the two defaults, '' for the CLI's own); a model or level
        // fixes it for every worker. See resolveWorkerModel in orchestrators.js.
        workerModel: 'choose',
        workerEffort: 'choose',
        workerDefaultModel: '',
        workerDefaultEffort: '',
        // Appended to every orchestrator's system prompt, after the brief that
        // explains its tools — a CLAUDE.md for orchestrators. Read at each spawn.
        addendum: '',
        // The same for the workers they start.
        workerAddendum: '',
    },
    spinner: {
        // What a turn in progress calls itself. Off gives back the literal
        // "Thinking…" this app said for its whole life before now.
        randomize: true,
        // Which groups from `~/.tgxcode/verbs/` are in play. Named, not
        // globbed: enabling all 114 at once is a soup, and the point of the
        // groups is to choose a voice.
        groups: ['Claude Code Defaults', 'Monty Python', 'Absurd / Nonsense', 'Tech / Programming'],
        // How often each of those groups gets to speak, as a share of the
        // draws: weight 4 against weight 1 is drawn four times as often,
        // whatever the two groups' sizes. A group nobody weighed is 1, so `{}`
        // is every enabled group equally likely — and `0` mutes one without
        // unchecking it, which is the difference between "not now" and
        // "forget this". See bridge/spinner.js.
        weights: {},
        // How long a verb stands before another is drawn. This is the only
        // thing that moves it: the verb is a prefix, and what follows it — a
        // tool's name, `Writing…` — changes on its own as reality does. So the
        // verb drifts straight through a call of any length without displacing
        // what that call is. 0 pins it for the whole turn.
        rerollMs: 8000,
    },
    keyboard: {
        // Ctrl+C in the terminal copies when there is a selection and
        // interrupts when there is not, and Ctrl+V then pastes without the
        // Shift a terminal usually asks for. Off, because the alternative is
        // changing what Ctrl+C does to somebody who did not ask: a selection
        // left in the scrollback would turn an interrupt into a copy, and the
        // process you were trying to stop keeps running.
        //
        // **User file only.** Which keys your hands use is not a repository's
        // business — the same argument as `quota` below it, and see USER_ONLY.
        contextualTerminalCopy: false,
        // What Enter does in a composer. 'enter' is what this app has always
        // done — Enter sends, Shift+Enter is a newline. 'ctrl-enter' swaps
        // them, for anyone who writes several paragraphs before sending one.
        // Ctrl+Enter sends either way, which it already did.
        composerSend: 'enter',
        // The order Ctrl+P / Ctrl+M (and their Shift twins) walk the composer's
        // Permissions and Model pickers in. 'default' is the order the dropdown
        // lists them; 'alphabetical' sorts by the label you see, with an empty
        // "inherit" choice kept first because it is the absence of a pick rather
        // than one more name. Only the cycle — the dropdown itself is unchanged.
        cycleOrder: 'default',
        // Command id -> combo, or null to leave a command unbound. Absent means
        // the default in bridge/keymap.js, so this holds only what you changed
        // and a command added later arrives already bound.
        bindings: {},
    },
    toolbar: {
        // The top bar, one entry per button: `{id, place, label}`, in the order
        // they are drawn. `place` is `bar`, `more` (the overflow menu) or
        // `hidden`; `label` is whether the text shows beside the icon. Empty
        // means the built-in layout, and an id the list leaves out is drawn in
        // its default place — so a button added later arrives without anybody
        // having to say so, the way an unmentioned binding keeps its default.
        //
        // Hiding a view removes its button and nothing else: its shortcut still
        // opens it, so a button hidden by mistake is not a view lost.
        items: [],
        // The conversation header's row, the same way: `{id, place}` in the
        // order they are drawn, `place` being `bar` or `hidden`. Hiding is on
        // top of whatever already decides whether a button shows — Restart
        // still needs a live process — and the palette still has every one.
        conversation: [],
    },
    wispr: {
        // {id, title, combo}, in the order the popover lists them. `combo` is
        // the chord you gave the transform in Wispr Flow, written the way
        // bridge/wispr.js spells it — `Win+Alt+2`.
        transforms: [],
    },
    preview: {
        // How long a page you left stays loaded, in minutes. Coming back inside
        // that finds it exactly as you left it — scroll, form state, a dev
        // server's HMR socket still connected. Past it the page is thrown away
        // and the next open loads it fresh. 0 throws it away on the way out.
        keepAliveMinutes: 10,
        // A preview opened from a Live card goes over the Live board, and Home
        // brings the board back. Off opens it over that session instead, as
        // though you had opened the session and clicked the chip there.
        overLive: true,
        // Links clicked in chat open in the preview rather than the system
        // browser. Off is how every link has always behaved.
        links: false,
        // What `list` is: 'block' previews everything but what matches it,
        // 'allow' previews only what matches. web/link-policy.js has the
        // pattern syntax.
        listMode: 'block',
        list: [],
        // Whether an agent may drive the preview with Playwright, so you watch it
        // click and type in this window. Off is what a session has always had: its
        // own test browser and nothing of yours. Read at spawn, like agentBrowser —
        // a session started before it was turned on has no preview tools. See
        // app/preview-cdp.js and bridge/preview-mcp.js.
        agentControl: false,
        // Sites the user answered "Always allow" for when an agent asked to open
        // one, as origins. Loopback never needs to be here. Removing one here is
        // how an Always is taken back. See app/preview-grants.js.
        agentOrigins: [],
        // Whether the phone may open a dev server on this machine, through
        // `https://<port>.<domain>` and bridge/preview-proxy.js. On, because that
        // is what pairing a phone over a public hostname is for; off answers 403
        // on every such host. User-only with the rest of `preview`: a checked-in
        // file must not be able to open ports to the internet.
        remoteProxy: true,
    },
    devbrowser: {
        // Whether the app mentions DevBrowser at all: the status pill, "open in
        // DevBrowser", the DevBrowser tab field on a project command. Off is
        // for a machine without it. It is about what is *shown* — naming a
        // task's port in DevBrowser when it comes up is harmless when nothing
        // is listening, and still happens.
        show: true,
        // Where a preview opens when DevBrowser is shown. 'devbrowser' is what
        // clicking a port has always done.
        openIn: 'devbrowser',
        // With openIn 'devbrowser', what to do when DevBrowser is not running:
        // start it (what it has always done), preview inline instead, or
        // nothing.
        whenClosed: 'launch',
    },
    standing: {
        // The one-line "where this session stands" under each rail card, written
        // after a turn the bridge ran ends. 'model' asks haiku for it (one short
        // call per reply), 'extract' takes the last line of the reply and costs
        // no quota, 'off' shows nothing and does no work. See bridge/standing.js.
        mode: 'model',
    },
    startup: {
        // What a new window opens to: 'conversation' (no panel — what a launch
        // always did), or a panel by the name the address bar gives it. A
        // refresh never reads this; it lands where you were. See web/startup.js.
        view: 'conversation',
        // Whether the live board comes up too — under the panel, which shows it
        // only if `live.over*` keeps it up there, or on its own.
        live: false,
    },
    agentBrowser: {
        // 'visible' is what a session always did: Playwright opens a real window.
        // 'headless' starts every new session's Playwright MCP server with
        // PLAYWRIGHT_MCP_HEADLESS, so screenshots and clicks work and nothing is
        // drawn. Read at spawn — see sessionEnv() in bridge/runtimes/claude/process.js.
        mode: 'visible',
    },
    codeMode: {
        // Whether the Start dialog's "Code Mode (experimental)" box starts
        // ticked. Only the box's first state: a session is in Code Mode because
        // it was started that way (bridge/flags.js `codeMode`), never because of
        // this, so turning it off later changes no session that exists.
        newSessions: false,
        // What an orchestrator's Claude workers do about Code Mode, one of
        // bridge/code-mode.js POLICIES: `default-off` (today: only when
        // spawn_worker passes codeMode: true), `default-on`, `agent` (it must say,
        // or the spawn is refused), `always-on`, `always-off`. Read at each spawn
        // by bridge/orchestration.js; a worker already running keeps its mode.
        workers: codeMode.DEFAULT_POLICY,
    },
    accounts: {
        // Whether an orchestrator may pick the account a worker runs on (`choose`),
        // or every worker runs on the orchestrator's own (`own`). Read at each spawn
        // by bridge/orchestration.js. An account you picked on a task you handed over
        // holds either way.
        workers: 'choose',
    },
    digest: {
        // Whether coming back to the window shows what happened while you were
        // gone. See bridge/digest.js and web/digest.js.
        enabled: true,
        // How long the window has to be hidden or untouched before coming back
        // counts. Short enough to catch a lunch break, long enough that reading
        // something in another window does not raise a card on every return.
        awayMinutes: 20,
    },
    reviews: {
        // {id, label, skill, colour}. `skill` is matched against a Skill tool
        // call, a slash command and an Agent call's subagent_type; see
        // bridge/code-reviews.js. These two are the reviewers that actually run
        // on the machine this was built on: `code-review` is Claude Code's own.
        types: [
            { id: 'code-review', label: 'Code review', skill: 'code-review', colour: 'blue' },
            { id: 'adversarial', label: 'Adversarial', skill: 'adversarial-reviewer', colour: 'red' },
        ],
    },
    // `enabled`, `mainText`, and for each section in bridge/brief.js an
    // `<id>Enabled` and `<id>Text` — filled in below, from the section list, so
    // a section added there needs nothing added here.
    brief: {
        enabled: true,
        mainText: null,
    },
    power: {
        // Hold off system sleep while any turn is busy or starting — this
        // bridge's or a terminal's — and for two minutes after the last one.
        // The display may still turn off. Read on every evaluation, so a save
        // takes effect without a restart. See bridge/keepawake.js.
        keepAwake: false,
    },
    sudo: {
        // Give sessions SUDO_ASKPASS, so `sudo -A` raises a card you answer with
        // your password. Read at spawn: a session started before this was on
        // has to be restarted to get it. See bridge/sudo.js.
        enabled: false,
        // Let a remote client (the phone) send the password. Off, it sees the
        // card read-only and may only deny.
        allowRemote: false,
    },
    secrets: {
        // Let a remote client (the phone) answer an agent's ask with a value. Off,
        // it sees the card read-only and may only deny.
        allowRemote: false,
    },
    push: {
        // How much a push says: `minimal` (what kind, the session id, a fixed
        // headline), `titles` (and the session's title and project), or `full`
        // (and the notification's one-line summary). See bridge/push.js.
        content: 'minimal',
        // How long an ask with nobody attached waits for an answer before it is
        // denied, and when it waits at all: `endpoint` while a push endpoint is
        // registered, `always`, or `never` (denied at once, as before push).
        holdMinutes: 10,
        holdWhen: 'endpoint',
        // Which kinds are pushed. `other` is anything a later feature pushes.
        asks: true,
        failed: true,
        finished: true,
        decisions: true,
        other: true,
        // A notification an agent was asked to send (notify_user,
        // bridge/requested.js). Its own switch: the others do not gate it.
        requested: true,
    },
    autoSettle: {
        // Archive a session once every pull request it raised is merged or
        // closed. On by default: it is the one signal that unambiguously says
        // the work is over, an archive is reversible and still searchable, and a
        // session the app archived comes back by itself on a new message. Only
        // PRs that settle after this first ran on the machine count, so turning
        // it on never sweeps away a backlog. See bridge/settle.js.
        onPr: true,
        // Archive a session idle this many days. 0 is off, and the default:
        // a conversation with no PR is as often a reference as a finished job,
        // and quiet says nothing about which.
        idleDays: 0,
    },
    // Chats that delete themselves (bridge/temp-chats.js). All but `enabled` are
    // what the compose box starts on; a chat keeps what it was started with.
    tempChats: {
        // Whether new ones are offered. Off hides the entry and refuses a start;
        // those that exist are still listed, and still go.
        enabled: true,
        // `leave`: when nobody has it open. `timer`: `minutes` after `clock`.
        expiry: 'timer',
        minutes: 60,
        // `reply` counts from the last answer, open or not; `away` only while
        // nobody has the chat open.
        clock: 'away',
    },
    checkpoints: {
        // Read at the start and end of every turn, so a save applies to the next.
        enabled: true,
    },
    handoff: {
        // Read on every handoff. `default` is 'sender' | 'plan' | 'never'; each
        // override is one of those or 'default'. The shipped values: the sender
        // chooses, except that an orchestrator is never changed and a session the
        // message has to resume is put in plan. See bridge/handoff-mode.js.
        ...handoffMode.DEFAULT_POLICY,
    },
};

for (const id of brief.SECTION_IDS) {
    DEFAULTS.brief[`${id}Enabled`] = true;
    DEFAULTS.brief[`${id}Text`] = null;
}

// Sections a project may not set, however the precedence would otherwise fall.
//
// `quota` because the beacon starts a `claude` in a directory of its own
// choosing, and a checked-in file deciding that for everyone who clones the
// repository is not a preference — it is a repository reaching outside itself.
// `keyboard` for the same reason one step further in: a repository that can
// rebind your keys can make the window unusable, and the way back would be
// hand-editing the file the page exists to save you from.
//
// Both were already meant to work this way. `quota` said so in prose and was
// enforced only by its call sites passing no `cwd` (see bridge/server.js,
// quotaPrefs) — which held, but left `GET /api/prefs?cwd=…` echoing a project's
// value back as though it counted. That was harmless while nothing read the
// answer and is not once a settings page prints which file wins for each key.
//
// `toolbar` is the keyboard argument applied to the bar: a checked-in file that
// could move or hide your buttons would be a repository rearranging your window.
//
// `preview` and `devbrowser` are about which browser on this machine you look at
// pages in, and whether one of them launches on a click — the same class of thing.
//
// `standing` is the quota argument again: whether this machine spends a model
// call after every turn is not a checked-in repository's call.
//
// `startup` is the toolbar argument once more: what your window opens to is not
// a repository's to decide.
//
// `agentBrowser` is the same: whether a window opens on your desktop is yours.
//
// `orchestrator` is the quota argument twice over: how many sessions an
// orchestrator may run at once, and how much of the account it may spend before
// it is stopped, are not a checked-in repository's to raise — and its addenda
// are text appended to a system prompt, which a repository already has CLAUDE.md
// for.
//
// `digest` is when you count as having walked away, which is about you.
//
// `power` is whether this machine is allowed to sleep, which is the machine's.
//
// `sudo` is root on this machine, which is the machine's owner's.
//
// `secrets` is where your credentials may travel, which is yours as well.
//
// `push` is what of your sessions leaves the machine, which is the same.
//
// `autoSettle` is how your rail tidies itself, which is about your rail.
//
// `codeMode` is whether a new session starts in Claude Code's experimental Code
// Mode, and whether an orchestrator's workers do, which is a choice about how
// your agents run, made per session.
//
// `accounts` is whose subscription your orchestrators' workers spend.
//
// `handoff` is whether one of your agents may change another's permission mode,
// which is a grant of privilege, and privilege on this machine is yours.
//
// `tempChats` is when your conversations are deleted.
//
// `appearance` is what your window looks like. A repository that could pick
// your theme would repaint the whole window whenever a session in it opened —
// and the page is served one theme, the user's, before any session is open.
const USER_ONLY = new Set(['quota', 'keyboard', 'projects', 'toolbar', 'wispr',
    'preview', 'devbrowser', 'standing', 'startup', 'agentBrowser', 'orchestrator',
    'digest', 'power', 'sudo', 'secrets', 'push', 'autoSettle', 'notifications', 'codeMode', 'accounts',
    'handoff', 'appearance', 'tempChats']);

// What each key is allowed to be. A file is a thing people edit, so a bad value
// is dropped and the default kept rather than taken at face value — a
// `groupMinCalls` of `"3"` or of `-1` would otherwise turn grouping off with no
// account of itself.
// What `live.over*` may say: see DEFAULTS.live.
const LIVE_OVER = ['hidden', 'always', 'side', 'stacked'];
const isLiveOver = (v) => LIVE_OVER.includes(v);
// What `appearance.theme` may say: every theme the app ships, in the order the
// Settings picker draws them. `contrast` is the one labelled "High contrast".
const THEMES = ['graphite', 'paper', 'midnight', 'ember', 'contrast'];
// What `appearance.layout` may say, in the order the Settings picker draws them.
const LAYOUTS = ['classic', 'activity'];
// What `startup.view` may say: the panels with an address form, and none.
const STARTUP_VIEWS = ['conversation', 'taskboard', 'dashboard', 'drafts', 'schedules'];

const SHAPE = {
    appearance: {
        theme: (v) => THEMES.includes(v),
        layout: (v) => LAYOUTS.includes(v),
    },
    transcript: {
        groupToolCalls: (v) => typeof v === 'boolean',
        groupMinCalls: (v) => Number.isInteger(v) && v >= 2 && v <= 1000,
        groupIncludesThinking: (v) => typeof v === 'boolean',
        thinkingExpanded: (v) => typeof v === 'boolean',
        clock: (v) => v === '24h' || v === '12h',
    },
    live: {
        compact: (v) => typeof v === 'boolean',
        hideElsewhere: (v) => typeof v === 'boolean',
        order: (v) => v === 'needs-you' || v === 'arrival',
        overTasks: isLiveOver,
        overDashboard: isLiveOver,
        overHistory: isLiveOver,
        overDrafts: isLiveOver,
        overSchedules: isLiveOver,
        overSettings: isLiveOver,
        stalledAfterMinutes: (v) => Number.isInteger(v) && v >= 0 && v <= 120,
    },
    projects: {
        // The last gate rather than the only one, as `keyboard.bindings` and
        // `spinner.weights` are: cleanColors() below has already thrown out the
        // entries that fail, one problem each.
        colors: (v) => {
            if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
            const dirs = Object.keys(v);
            if (dirs.length > MAX_COLORS) return false;
            return dirs.every(d => d.startsWith('/') && d === path.resolve(d) && isAccent(v[d]));
        },
        backdropTint: (v) => typeof v === 'boolean',
        // Capped at 40 because past that the dim stops being a dim: the window
        // behind the dialog turns into a coloured sheet, which says no more
        // about which project than a lighter wash does.
        backdropStrength: (v) => Number.isInteger(v) && v >= 0 && v <= 40,
        sort: (v) => v === 'recent' || v === 'dynamic' || v === 'alpha' || v === 'custom',
        bumpOnCreate: (v) => typeof v === 'boolean',
        bumpOnUser: (v) => typeof v === 'boolean',
        bumpOnAny: (v) => typeof v === 'boolean',
        bumpOnTurn: (v) => typeof v === 'boolean',
        bumpOnPr: (v) => typeof v === 'boolean',
        compactActions: (v) => typeof v === 'boolean',
        // The last gate; cleanOrder() has already dropped the entries that fail.
        order: (v) => Array.isArray(v) && v.length <= MAX_ORDER
            && v.every(d => typeof d === 'string' && d.startsWith('/') && d === path.resolve(d))
            && new Set(v).size === v.length,
        newAt: (v) => v === 'top' || v === 'bottom',
        // The last gate; cleanAutoApprove() has already dropped the entries that fail.
        autoApproveUnder: (v) => Array.isArray(v) && v.length <= MAX_AUTO_APPROVE
            && v.every(d => typeof d === 'string' && d.startsWith('/') && d === path.resolve(d) && d !== '/')
            && new Set(v).size === v.length,
        fromPhone: (v) => typeof v === 'boolean',
    },
    quota: {
        beacon: (v) => typeof v === 'boolean',
        beaconDir: (v) => v === null || (typeof v === 'string' && v.length > 0 && v.length <= 4096),
        // A floor of five minutes. Each run is a process and an API call, and a
        // settings file asking for one every ten seconds is a mistake rather
        // than a preference.
        beaconEveryMinutes: (v) => Number.isInteger(v) && v >= 1 && v <= 1440,
        resumeAfterLimit: (v) => typeof v === 'boolean',
    },
    notifications: {
        turnFinished: (v) => v === 'never' || v === 'background' || v === 'always',
        failures: (v) => typeof v === 'boolean',
        permissions: (v) => typeof v === 'boolean',
        questions: (v) => typeof v === 'boolean',
        workerTurns: (v) => v === 'notify' || v === 'orchestrator',
        // The last gate; cleanMuted() has already dropped what fails.
        mutedProjects: (v) => Array.isArray(v) && v.length <= MAX_MUTED
            && v.every(d => typeof d === 'string' && d.length > 0 && d.length <= 200),
    },
    orchestrator: {
        maxRunning: (v) => Number.isInteger(v) && v >= 1 && v <= 10,
        worktree: (v) => typeof v === 'boolean',
        usageStopEnabled: (v) => typeof v === 'boolean',
        usageStopPercent: (v) => Number.isInteger(v) && v >= 1 && v <= 100,
        usageStopWindow: (v) => ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'all'].includes(v),
        usageStopAllFiveHour: (v) => Number.isInteger(v) && v >= 1 && v <= 100,
        usageStopAllWeekly: (v) => Number.isInteger(v) && v >= 1 && v <= 100,
        usageStopAutoResume: (v) => typeof v === 'boolean',
        orchestratorModel: (v) => v === '' || models.isModel(v),
        orchestratorEffort: (v) => v === '' || models.isEffort(v),
        workerModel: (v) => v === 'choose' || models.isModel(v),
        workerEffort: (v) => v === 'choose' || models.isEffort(v),
        workerDefaultModel: (v) => v === '' || models.isModel(v),
        workerDefaultEffort: (v) => v === '' || models.isEffort(v),
        addendum: (v) => typeof v === 'string' && v.length <= 20_000,
        workerAddendum: (v) => typeof v === 'string' && v.length <= 20_000,
    },
    spinner: {
        randomize: (v) => typeof v === 'boolean',
        // A bound on the list rather than on the catalogue: the files are the
        // user's to add to, but a settings file naming ten thousand groups is
        // either a mistake or an attempt to make the bridge do unbounded work.
        groups: (v) => Array.isArray(v) && v.length <= 200
            && v.every(s => typeof s === 'string' && s.length > 0 && s.length <= 80),
        // The last gate rather than the only one, exactly as `bindings` is:
        // cleanWeights() above has already dropped the entries that fail.
        weights: (v) => !!v && typeof v === 'object' && !Array.isArray(v),
        // A floor of a second, because a label changing faster than you can
        // read it is worse than one that never changes. 0 is off.
        rerollMs: (v) => v === 0 || (Number.isInteger(v) && v >= 1000 && v <= 600_000),
    },
    keyboard: {
        contextualTerminalCopy: (v) => typeof v === 'boolean',
        composerSend: (v) => v === 'enter' || v === 'ctrl-enter',
        cycleOrder: (v) => v === 'default' || v === 'alphabetical',
        // The last gate rather than the only one: cleanBindings() below has
        // already thrown out the entries that fail, one problem each, so
        // anything reaching here is a map of known command ids to `null` or a
        // canonical combo.
        bindings: (v) => {
            if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
            const ids = Object.keys(v);
            if (ids.length > keymap.MAX_BINDINGS) return false;
            return ids.every(id => keymap.COMMAND_IDS.has(id)
                && (v[id] === null || keymap.normalize(v[id]) === v[id]));
        },
    },
    toolbar: {
        // The last gate again: cleanToolbar() below has already dropped what
        // fails and moved a pinned button back where it is allowed to be.
        items: (v) => Array.isArray(v) && v.length <= TOOLBAR_IDS.length
            && new Set(v.map(e => e && e.id)).size === v.length
            && v.every(e => e && TOOLBAR_IDS.includes(e.id) && TOOLBAR_PLACES.has(e.place)
                && typeof e.label === 'boolean'
                && (!TOOLBAR_PINNED[e.id] || TOOLBAR_PINNED[e.id].has(e.place))),
        conversation: (v) => Array.isArray(v) && v.length <= CONV_TOOLBAR_IDS.length
            && new Set(v.map(e => e && e.id)).size === v.length
            && v.every(e => e && CONV_TOOLBAR_IDS.includes(e.id) && CONV_TOOLBAR_PLACES.has(e.place)
                && Object.keys(e).length === 2),
    },
    wispr: {
        // The last gate again: cleanTransforms() has dropped the bad entries.
        transforms: wispr.validTransforms,
    },
    preview: {
        // Four hours is plenty: a page kept alive is a renderer process and
        // whatever its dev server's HMR socket is holding.
        keepAliveMinutes: (v) => Number.isInteger(v) && v >= 0 && v <= 240,
        overLive: (v) => typeof v === 'boolean',
        links: (v) => typeof v === 'boolean',
        listMode: (v) => v === 'block' || v === 'allow',
        agentControl: (v) => typeof v === 'boolean',
        remoteProxy: (v) => typeof v === 'boolean',
        agentOrigins: (v) => Array.isArray(v) && v.length <= MAX_AGENT_ORIGINS && v.every(isAgentOrigin),
        list: (v) => Array.isArray(v) && v.length <= MAX_LINK_PATTERNS
            && v.every((s) => typeof s === 'string' && s.length > 0 && s.length <= 200),
    },
    devbrowser: {
        show: (v) => typeof v === 'boolean',
        openIn: (v) => v === 'inline' || v === 'devbrowser',
        whenClosed: (v) => v === 'launch' || v === 'inline' || v === 'nothing',
    },
    standing: {
        mode: (v) => v === 'model' || v === 'extract' || v === 'off',
    },
    startup: {
        view: (v) => STARTUP_VIEWS.includes(v),
        live: (v) => typeof v === 'boolean',
    },
    agentBrowser: {
        mode: (v) => v === 'visible' || v === 'headless',
    },
    codeMode: {
        newSessions: (v) => typeof v === 'boolean',
        workers: (v) => codeMode.isPolicy(v),
    },
    accounts: {
        workers: (v) => v === 'choose' || v === 'own',
    },
    digest: {
        enabled: (v) => typeof v === 'boolean',
        // Eight hours is a working day; past that the card is about yesterday.
        awayMinutes: (v) => Number.isInteger(v) && v >= 1 && v <= 480,
    },
    reviews: {
        // The last gate again: cleanReviewTypes() has dropped the bad entries.
        types: (v) => Array.isArray(v) && v.length <= REVIEW_TYPES_MAX
            && new Set(v.map(t => t && t.id)).size === v.length
            && v.every(validReviewType),
    },
    power: {
        keepAwake: (v) => typeof v === 'boolean',
    },
    sudo: {
        enabled: (v) => typeof v === 'boolean',
        allowRemote: (v) => typeof v === 'boolean',
    },
    secrets: {
        allowRemote: (v) => typeof v === 'boolean',
    },
    push: {
        content: (v) => ['minimal', 'titles', 'full'].includes(v),
        holdMinutes: (v) => Number.isInteger(v) && v >= 1 && v <= 120,
        holdWhen: (v) => ['endpoint', 'always', 'never'].includes(v),
        asks: (v) => typeof v === 'boolean',
        failed: (v) => typeof v === 'boolean',
        finished: (v) => typeof v === 'boolean',
        decisions: (v) => typeof v === 'boolean',
        other: (v) => typeof v === 'boolean',
        requested: (v) => typeof v === 'boolean',
    },
    autoSettle: {
        onPr: (v) => typeof v === 'boolean',
        idleDays: (v) => Number.isInteger(v) && v >= 0 && v <= 365,
    },
    tempChats: {
        enabled: (v) => typeof v === 'boolean',
        expiry: (v) => tempChats.EXPIRIES.includes(v),
        minutes: (v) => tempChats.validMinutes(v),
        clock: (v) => tempChats.CLOCKS.includes(v),
    },
    checkpoints: {
        enabled: (v) => typeof v === 'boolean',
    },
    handoff: {
        default: (v) => handoffMode.POLICIES.includes(v),
        orchestrator: (v) => handoffMode.OVERRIDES.includes(v),
        active: (v) => handoffMode.OVERRIDES.includes(v),
        inactive: (v) => handoffMode.OVERRIDES.includes(v),
    },
    brief: briefShape(),
};

// Null is a value here rather than only a removal: it is what the defaults
// write, and it means the shipped text.
function briefShape() {
    const bool = (v) => typeof v === 'boolean';
    const text = (v) => v === null || (typeof v === 'string' && v.length <= brief.MAX_TEXT);
    const shape = { enabled: bool, mainText: text };
    for (const id of brief.SECTION_IDS) {
        shape[`${id}Enabled`] = bool;
        shape[`${id}Text`] = text;
    }
    return shape;
}

/**
 * `keyboard.bindings`, entry by entry.
 *
 * Every other setting is one value, so SHAPE's all-or-nothing rule reads as
 * "that number was wrong, the default stands". A map is different: one typo'd
 * command id would throw away every binding beside it, which is a lot of
 * silence for one mistake in a file people edit by hand. So each entry stands
 * or falls on its own and says which it was, and what survives is spelled the
 * way bridge/keymap.js spells it — `cmd+k` in the file becomes `Ctrl+K`, so
 * nothing downstream has to know the aliases.
 *
 * @param {*} value whatever the file had
 * @param {(msg: string) => void} note where a rejected entry gets reported
 * @returns {object|undefined} the cleaned map, or undefined to leave the
 *   default alone — which is what a value that is not a map at all gets.
 */
function cleanBindings(value, note) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const out = {};
    for (const [id, raw] of Object.entries(value)) {
        if (!keymap.COMMAND_IDS.has(id)) {
            note(`${JSON.stringify(id)} is not a command`);
            continue;
        }
        if (raw === null) { out[id] = null; continue; }
        const combo = keymap.normalize(raw);
        if (!combo) {
            note(`${JSON.stringify(raw)} is not a usable combo for ${id}`);
            continue;
        }
        out[id] = combo;
    }
    return out;
}

/**
 * `spinner.weights`, entry by entry.
 *
 * The same shape as cleanBindings() above and for the same reason: one number
 * somebody fat-fingered must not throw away the weights beside it. What a
 * weight *means* is a group's share of the draws — see bridge/spinner.js — and
 * which group it names is resolved there too, forgivingly, so a key is only
 * checked for being a plausible group name here rather than for matching one.
 * A file may legitimately weigh a group it has not enabled, or one that lives
 * in a directory this workspace cannot see.
 *
 * @param {*} value whatever the file had
 * @param {(msg: string) => void} note where a rejected entry gets reported
 * @returns {object|undefined} the cleaned map, or undefined to leave the
 *   default alone — which is what a value that is not a map at all gets.
 */
function cleanWeights(value, note) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const out = {};
    let n = 0;
    for (const [name, raw] of Object.entries(value)) {
        // The same bound the `groups` list puts on one of its entries: it is
        // the same kind of name, written in the same file.
        if (!name || name.length > 80) {
            note(`${JSON.stringify(name)} is not a group name`);
            continue;
        }
        if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1000) {
            note(`${JSON.stringify(raw)} is not a weight for ${JSON.stringify(name)}`);
            continue;
        }
        // Bounded like `groups`, and for the same reason: a file naming ten
        // thousand weights is a mistake rather than a preference.
        if (n >= 200) {
            note('more than 200 weights — the rest dropped');
            break;
        }
        n++;
        out[name] = raw;
    }
    return out;
}

/**
 * `projects.colors`, entry by entry.
 *
 * The third of these and the same shape as the two above, for the reason they
 * both give: one hand-typed colour that is not a colour must not throw away the
 * projects beside it. What is different is that the *key* can fail too — this
 * is the only setting whose keys carry meaning — so a directory that is not an
 * absolute path is rejected on its own account rather than silently colouring
 * nothing.
 *
 * Paths are resolved, so `~/proj/` and `/home/you/proj/../proj` cannot become a
 * second entry for a project that already has one. `~` is deliberately *not*
 * expanded: the client sends the same absolute directories `GET /api/projects`
 * gave it, and a file written by hand with a `~` in it is better rejected with
 * a message than quietly attached to whoever the bridge is running as.
 *
 * @param {*} value whatever the file had
 * @param {(msg: string) => void} note where a rejected entry gets reported
 * @returns {object|undefined} the cleaned map, or undefined to leave the
 *   default alone — which is what a value that is not a map at all gets.
 */
function cleanColors(value, note) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const out = {};
    let n = 0;
    for (const [dir, raw] of Object.entries(value)) {
        if (typeof dir !== 'string' || !dir.startsWith('/') || dir.length > 4096) {
            note(`${JSON.stringify(dir)} is not an absolute directory`);
            continue;
        }
        if (!isAccent(raw)) {
            note(`${JSON.stringify(raw)} is not a colour for ${JSON.stringify(dir)}`
                + ' — #abc or #aabbcc');
            continue;
        }
        if (n >= MAX_COLORS) {
            note(`more than ${MAX_COLORS} project colours — the rest dropped`);
            break;
        }
        n++;
        out[path.resolve(dir)] = raw;
    }
    return out;
}

/**
 * `projects.order`, entry by entry — cleanColors()'s argument again, for a list:
 * one hand-typed relative path must not throw away the order of every project
 * around it. Paths are resolved so two spellings of one directory cannot hold
 * two places, and the first place a directory is listed is the one it keeps.
 *
 * @returns {string[]|undefined} the cleaned list, or undefined to leave the
 *   default alone — which is what a value that is not a list at all gets.
 */
/**
 * `projects.autoApproveUnder`: absolute folders, `~` expanded, at most ten. `/`
 * is refused outright — it would put every project under the roots past the card.
 */
const MAX_AUTO_APPROVE = 10;
function cleanAutoApprove(value, note) {
    if (!Array.isArray(value)) return undefined;
    const out = [];
    for (const raw of value) {
        const s = typeof raw === 'string' ? cfg.expandHome(raw.trim()) : '';
        if (!s || !s.startsWith('/') || s.length > 4096 || /[\r\n\0]/.test(s)) {
            note(`${JSON.stringify(raw)} is not an absolute folder`);
            continue;
        }
        const resolved = path.resolve(s);
        if (resolved === '/') { note('/ cannot skip the card — name a folder'); continue; }
        if (out.includes(resolved)) continue;
        if (out.length >= MAX_AUTO_APPROVE) {
            note(`more than ${MAX_AUTO_APPROVE} folders — the rest dropped`);
            break;
        }
        out.push(resolved);
    }
    return out;
}

function cleanOrder(value, note) {
    if (!Array.isArray(value)) return undefined;
    const out = [];
    const seen = new Set();
    for (const dir of value) {
        if (typeof dir !== 'string' || !dir.startsWith('/') || dir.length > 4096) {
            note(`${JSON.stringify(dir)} is not an absolute directory`);
            continue;
        }
        const resolved = path.resolve(dir);
        if (seen.has(resolved)) {
            note(`${JSON.stringify(dir)} is listed twice — the first stands`);
            continue;
        }
        if (out.length >= MAX_ORDER) {
            note(`more than ${MAX_ORDER} projects in the order — the rest dropped`);
            break;
        }
        seen.add(resolved);
        out.push(resolved);
    }
    return out;
}

/**
 * `toolbar.items`, entry by entry.
 *
 * A list rather than a map, but the argument is cleanBindings()'s: one button
 * misspelled must not put every other button back where it started. An entry
 * with no `label` takes true, which is what a hand-written `{"id": "live",
 * "place": "more"}` obviously means.
 *
 * A pinned button asked to go somewhere it may not is *moved* rather than
 * dropped, and reported. Dropping it would put it back in its default place,
 * which for `settings` is also the bar — but the entry's position in the list is
 * the other half of what it said, and that part is still worth keeping.
 *
 * @returns {Array|undefined} the cleaned list, or undefined to leave the
 *   default alone — which is what a value that is not a list at all gets.
 */
function cleanToolbar(value, note) {
    return cleanBar(value, note, TOOLBAR_IDS, TOOLBAR_PLACES, true);
}

/**
 * `toolbar.conversation`: cleanToolbar() for the conversation header, which
 * has two places and no labels — a `label` written there is dropped quietly,
 * since it says nothing this row can do.
 */
function cleanConvToolbar(value, note) {
    return cleanBar(value, note, CONV_TOOLBAR_IDS, CONV_TOOLBAR_PLACES, false);
}

function cleanBar(value, note, ids, places, labels) {
    if (!Array.isArray(value)) return undefined;
    const out = [];
    const seen = new Set();
    for (const raw of value) {
        const id = raw && typeof raw === 'object' ? raw.id : raw;
        if (typeof id !== 'string' || !ids.includes(id)) {
            note(`${JSON.stringify(id)} is not a toolbar button`);
            continue;
        }
        if (seen.has(id)) {
            note(`${JSON.stringify(id)} is listed twice — the first stands`);
            continue;
        }
        let place = raw.place === undefined ? 'bar' : raw.place;
        if (!places.has(place)) {
            note(`${JSON.stringify(place)} is not a place for ${id} — ${[...places].join(', ')}`);
            continue;
        }
        if (!labels) {
            seen.add(id);
            out.push({ id, place });
            continue;
        }
        const label = raw.label === undefined ? true : raw.label;
        if (typeof label !== 'boolean') {
            note(`${JSON.stringify(label)} is not a label setting for ${id} — true or false`);
            continue;
        }
        if (TOOLBAR_PINNED[id] && !TOOLBAR_PINNED[id].has(place)) {
            note(`${id} cannot be ${place === 'hidden' ? 'hidden' : `put in "${place}"`} — kept on the bar`);
            place = 'bar';
        }
        seen.add(id);
        out.push({ id, place, label });
    }
    return out;
}

/**
 * `preview.list`, entry by entry. Matching is web/link-policy.js's job; all
 * that is checked here is that each entry is one line of sensible length. A
 * repeat is dropped without a note — it changes nothing, and refusing a save
 * over it would be refusing a list that means exactly what it says.
 *
 * @returns {string[]|undefined} the cleaned list, or undefined to leave the
 *   default alone — which is what a value that is not a list at all gets.
 */
function cleanLinkList(value, note) {
    if (!Array.isArray(value)) return undefined;
    const out = [];
    const seen = new Set();
    for (const raw of value) {
        const s = typeof raw === 'string' ? raw.trim() : raw;
        if (typeof s !== 'string' || !s || s.length > 200 || /[\r\n]/.test(s)) {
            note(`${JSON.stringify(raw)} is not a domain or URL pattern`);
            continue;
        }
        if (seen.has(s)) continue;
        if (out.length >= MAX_LINK_PATTERNS) {
            note(`more than ${MAX_LINK_PATTERNS} link patterns — the rest dropped`);
            break;
        }
        seen.add(s);
        out.push(s);
    }
    return out;
}

// `preview.agentOrigins`: sites the user answered "Always allow" for when an agent
// asked to open one in the preview (app/preview-grants.js). Each is an origin
// exactly — `https://example.com`, no path, no trailing slash — because that is
// what is compared against, and a near miss would be a grant that never matches.
const MAX_MUTED = 100;

/**
 * `notifications.mutedProjects`: project names as the rail shows them, each
 * once, at most MAX_MUTED. A name rather than a path because the rail's project
 * cards are keyed by name (`groupKeyOf` in web/app.js), and a session in a
 * worktree belongs to its project's card, which a path would not match.
 */
function cleanMuted(value, note) {
    if (!Array.isArray(value)) return undefined;
    const out = [];
    for (const d of value) {
        if (typeof d !== 'string' || !d.trim() || d.length > 200) {
            note(`${JSON.stringify(d)} is not a project name`);
            continue;
        }
        if (!out.includes(d)) out.push(d);
        if (out.length >= MAX_MUTED) break;
    }
    return out;
}

const MAX_AGENT_ORIGINS = 100;

function isAgentOrigin(s) {
    if (typeof s !== 'string' || !s || s.length > 300) return false;
    try {
        const u = new URL(s);
        return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin === s;
    } catch { return false; }
}

function cleanAgentOrigins(value, note) {
    if (!Array.isArray(value)) return undefined;
    const out = [];
    for (const raw of value) {
        const s = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : raw;
        if (!isAgentOrigin(s)) { note(`${JSON.stringify(raw)} is not an http(s) origin`); continue; }
        if (out.includes(s)) continue;
        if (out.length >= MAX_AGENT_ORIGINS) {
            note(`more than ${MAX_AGENT_ORIGINS} sites agents may open — the rest dropped`);
            break;
        }
        out.push(s);
    }
    return out;
}

// `reviews.types`. Colours are names rather than hex so that a type wears the
// palette's own hue in both themes — web/css/reviews.css maps each to a token.
const REVIEW_TYPES_MAX = 20;
const REVIEW_COLOURS = ['blue', 'red', 'yellow', 'green', 'purple', 'peach'];
const REVIEW_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
// What a Skill call, a slash command or a subagent type can be called:
// `code-review`, `code-review:code-review`, `feature-dev:code-reviewer`.
const REVIEW_SKILL_RE = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,79}$/;

function validReviewType(t) {
    return Boolean(t) && typeof t === 'object' && REVIEW_ID_RE.test(t.id)
        && typeof t.label === 'string' && t.label.length > 0 && t.label.length <= 40
        && typeof t.skill === 'string' && REVIEW_SKILL_RE.test(t.skill)
        && REVIEW_COLOURS.includes(t.colour);
}

/**
 * `reviews.types`, entry by entry, cleanToolbar()'s argument: one bad row must
 * not throw the rest away. A missing id is made from the skill, a missing label
 * is the skill, a missing or unknown colour is blue, and a leading `/` on the
 * skill is dropped — `/code-review` is what people type.
 *
 * @returns {Array|undefined} the cleaned list, or undefined to leave the
 *   default alone — which is what a value that is not a list at all gets.
 */
function cleanReviewTypes(value, note) {
    if (!Array.isArray(value)) return undefined;
    const out = [];
    const seen = new Set();
    for (const raw of value) {
        if (!raw || typeof raw !== 'object') { note(`${JSON.stringify(raw)} is not a review type`); continue; }
        const skill = typeof raw.skill === 'string' ? raw.skill.trim().replace(/^\/+/, '') : '';
        if (!REVIEW_SKILL_RE.test(skill)) {
            note(`${JSON.stringify(raw.skill)} is not a skill or command name`);
            continue;
        }
        const id = typeof raw.id === 'string' && raw.id
            ? raw.id
            : skill.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+/, '').slice(0, 40);
        if (!REVIEW_ID_RE.test(id)) { note(`${JSON.stringify(raw.id)} is not a review type id`); continue; }
        if (seen.has(id)) { note(`${JSON.stringify(id)} is listed twice — the first stands`); continue; }
        const label = (typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : skill).slice(0, 40);
        let colour = raw.colour === undefined ? 'blue' : raw.colour;
        if (!REVIEW_COLOURS.includes(colour)) {
            note(`${JSON.stringify(colour)} is not a colour for ${id} — ${REVIEW_COLOURS.join(', ')}`);
            colour = 'blue';
        }
        if (out.length >= REVIEW_TYPES_MAX) {
            note(`more than ${REVIEW_TYPES_MAX} review types — the rest dropped`);
            break;
        }
        seen.add(id);
        out.push({ id, label, skill, colour });
    }
    return out;
}

// Section keys whose value is a map or list and so gets the treatment above, before
// SHAPE sees it. Eight entries; the table exists so the next one does not have
// to special-case merge().
const SANITIZE = {
    keyboard: { bindings: cleanBindings },
    spinner: { weights: cleanWeights },
    projects: { colors: cleanColors, order: cleanOrder, autoApproveUnder: cleanAutoApprove },
    toolbar: { items: cleanToolbar, conversation: cleanConvToolbar },
    wispr: { transforms: wispr.cleanTransforms },
    preview: { list: cleanLinkList, agentOrigins: cleanAgentOrigins },
    reviews: { types: cleanReviewTypes },
    notifications: { mutedProjects: cleanMuted },
};

/**
 * Read one settings file.
 *
 * bridge/jsonfile.js does the stat-before-read, the size cap, the BOM and the
 * parse. What is left here is the version rule, which is ours alone: a file
 * stamped with a version this bridge does not know is dropped whole rather than
 * half-read, because an old key that has changed meaning is worse than a
 * missing one.
 *
 * @returns {{data: object|null, stamp: string|null, problem: object|null}}
 */
function readFile(file) {
    const read = readJson(file);
    if (read.problem || !read.data) {
        return { data: read.data, stamp: read.stamp, problem: read.problem };
    }
    // Absent is fine: a project file that only sets one key has no reason to
    // restate the version. A *wrong* version is not.
    if (read.data.version !== undefined && read.data.version !== VERSION) {
        return { data: null, stamp: read.stamp,
            problem: { file, message: `unknown version ${JSON.stringify(read.data.version)} — expected ${VERSION}` } };
    }
    return { data: read.data, stamp: read.stamp, problem: null };
}

/**
 * Fold one file's keys over an accumulating result, dropping what fails SHAPE.
 *
 * @param {boolean} isUser whether `file` is the user's own settings, which is
 *   what decides whether a USER_ONLY section counts or is reported and skipped.
 */
function merge(into, data, file, problems, isUser) {
    for (const [section, checks] of Object.entries(SHAPE)) {
        const block = data[section];
        if (block === undefined) continue;
        if (!block || typeof block !== 'object' || Array.isArray(block)) {
            problems.push({ file, message: `"${section}" is not an object — ignored` });
            continue;
        }
        if (USER_ONLY.has(section) && !isUser) {
            problems.push({ file,
                message: `"${section}" may only be set in ${cfg.USER_PREFS_FILE} — ignored` });
            continue;
        }
        for (const [key, ok] of Object.entries(checks)) {
            if (block[key] === undefined) continue;
            const sanitize = SANITIZE[section] && SANITIZE[section][key];
            const value = sanitize
                ? sanitize(block[key], (message) => problems.push({ file, message: `${section}.${key}: ${message} — ignored` }))
                : block[key];
            if (value === undefined) {
                problems.push({ file,
                    message: `${section}.${key}: ${JSON.stringify(block[key])} is not a valid value — ignored` });
                continue;
            }
            if (!ok(value)) {
                problems.push({ file,
                    message: `${section}.${key}: ${JSON.stringify(block[key])} is not a valid value — ignored` });
                continue;
            }
            into[section][key] = value;
        }
    }
}

class Prefs {
    constructor() {
        this.cache = new Map();   // workspace ('' for user-level only) -> {at, stamp, value}
        this.ensureUserFile();
    }

    /**
     * Write the defaults out if there is no user file yet.
     *
     * Failure is not fatal and not worth a throw: a read-only home directory
     * costs the user a place to edit, not the app a preference — everything
     * still falls back to DEFAULTS.
     */
    ensureUserFile() {
        try {
            if (fs.existsSync(cfg.USER_PREFS_FILE)) return;
            writeAtomic(cfg.USER_PREFS_FILE, serialize(DEFAULTS));
        } catch (err) {
            console.error(`[tgxcode] could not create ${cfg.USER_PREFS_FILE}: ${err.message}`);
        }
    }

    /**
     * Which files apply, weakest first.
     *
     * The project half mirrors readMerged() in commands.js exactly, because the
     * two read the same directory and a reader should not have to hold two
     * different precedence rules in mind:
     *
     *  - the workspace's own checked-in file, falling back to the project's
     *    only if it has none, so a worktree branched before the file existed
     *    does not lose the setting;
     *  - the gitignored local file from the main checkout, so your own
     *    overrides follow you into every worktree of it;
     *  - ...unless somebody deliberately put one in the worktree.
     *
     * `scope` is the settings page's name for a file — `user`, `project` or
     * `project-local`. Two of the four are `project-local`, because the main
     * checkout's local file and a worktree's own are both that: which is why
     * the page's save target comes from targetFile() and never from a row here.
     */
    files(dir) {
        const out = [{ file: cfg.USER_PREFS_FILE, scope: 'user' }];
        if (!dir || !cfg.withinRoots(dir)) return out;

        const workspace = path.resolve(cfg.expandHome(dir));
        const project = projectRootOf(workspace);
        out.push(
            { file: path.join(workspace, cfg.TGX_DIR, cfg.SETTINGS_FILE), scope: 'project',
                fallback: path.join(project, cfg.TGX_DIR, cfg.SETTINGS_FILE) },
            { file: path.join(project, cfg.TGX_DIR, cfg.SETTINGS_LOCAL_FILE), scope: 'project-local' },
            { file: path.join(workspace, cfg.TGX_DIR, cfg.SETTINGS_LOCAL_FILE), scope: 'project-local' },
        );
        return out;
    }

    /**
     * The one file a given scope writes, for a given directory.
     *
     * Derived rather than picked out of files(): the page offers three scopes
     * and the chain has four entries, and the entry that is not offered — the
     * main checkout's local file seen from a worktree — is exactly the one a
     * caller would pick by accident.
     *
     * @returns {string|null} null if the scope needs a directory and has none,
     *   or the directory is not one this bridge will read.
     */
    targetFile(scope, dir) {
        if (scope === 'user') return cfg.USER_PREFS_FILE;
        if (scope !== 'project' && scope !== 'project-local') return null;
        if (!dir || !cfg.withinRoots(dir)) return null;
        const workspace = path.resolve(cfg.expandHome(dir));
        return path.join(workspace, cfg.TGX_DIR,
            scope === 'project' ? cfg.SETTINGS_FILE : cfg.SETTINGS_LOCAL_FILE);
    }

    /**
     * The settings in force for a directory.
     *
     * @param {string} [dir] a workspace — a session's cwd. Omitted gives the
     *   user-level answer, which is what the page is served before it knows
     *   which conversation it is about to show.
     * @returns {{version, transcript, live, projects, quota, spinner, keyboard,
     *   wispr, preview, devbrowser, standing, sources: string[], problems: object[]}}
     */
    forCwd(dir) {
        const key = dir || '';
        const specs = this.files(dir);

        const reads = [];
        for (const spec of specs) {
            let read = readFile(spec.file);
            let file = spec.file;
            if (!read.data && !read.problem && spec.fallback && spec.fallback !== spec.file) {
                file = spec.fallback;
                read = readFile(file);
            }
            reads.push({ file, read, scope: spec.scope });
        }

        const stamp = reads.map(r => `${r.file}@${r.read.stamp || '-'}`).join('|');
        const hit = this.cache.get(key);
        if (hit && hit.stamp === stamp && Date.now() - hit.at < CACHE_MS) return hit.value;

        const value = {
            version: VERSION,
            appearance: { ...DEFAULTS.appearance },
            transcript: { ...DEFAULTS.transcript },
            live: { ...DEFAULTS.live },
            projects: { ...DEFAULTS.projects, colors: { ...DEFAULTS.projects.colors } },
            quota: { ...DEFAULTS.quota },
            notifications: { ...DEFAULTS.notifications,
                mutedProjects: [...DEFAULTS.notifications.mutedProjects] },
            orchestrator: { ...DEFAULTS.orchestrator },
            spinner: { ...DEFAULTS.spinner, weights: { ...DEFAULTS.spinner.weights } },
            keyboard: { ...DEFAULTS.keyboard, bindings: { ...DEFAULTS.keyboard.bindings } },
            toolbar: { ...DEFAULTS.toolbar, items: [...DEFAULTS.toolbar.items],
                conversation: [...DEFAULTS.toolbar.conversation] },
            wispr: { transforms: [...DEFAULTS.wispr.transforms] },
            preview: { ...DEFAULTS.preview, list: [...DEFAULTS.preview.list],
                agentOrigins: [...DEFAULTS.preview.agentOrigins] },
            devbrowser: { ...DEFAULTS.devbrowser },
            standing: { ...DEFAULTS.standing },
            startup: { ...DEFAULTS.startup },
            agentBrowser: { ...DEFAULTS.agentBrowser },
            codeMode: { ...DEFAULTS.codeMode },
            accounts: { ...DEFAULTS.accounts },
            digest: { ...DEFAULTS.digest },
            power: { ...DEFAULTS.power },
            sudo: { ...DEFAULTS.sudo },
            secrets: { ...DEFAULTS.secrets },
            push: { ...DEFAULTS.push },
            autoSettle: { ...DEFAULTS.autoSettle },
            tempChats: { ...DEFAULTS.tempChats },
            checkpoints: { ...DEFAULTS.checkpoints },
            handoff: { ...DEFAULTS.handoff },
            brief: { ...DEFAULTS.brief },
            reviews: { types: DEFAULTS.reviews.types.map(t => ({ ...t })) },
            sources: [],
            problems: [],
        };
        // In the main checkout the project and workspace local files are the
        // same path; reading it twice would double every problem it reports.
        const seen = new Set();
        for (const { file, read, scope } of reads) {
            if (seen.has(file)) continue;
            seen.add(file);
            if (read.problem) value.problems.push(read.problem);
            if (!read.data) continue;
            merge(value, read.data, file, value.problems, scope === 'user');
            value.sources.push(file);
        }

        this.cache.set(key, { at: Date.now(), stamp, value });
        return value;
    }

    /**
     * The same answer without the diagnostics, for the copy that goes into
     * every page as a <meta> tag. `sources` names files in the user's home
     * directory and nothing in the page reads it; a route can say more than a
     * document that gets served to a phone.
     */
    page(dir) {
        const { sources, problems, ...settings } = this.forCwd(dir);
        return settings;
    }

    /**
     * What each file in the chain *says*, as opposed to what the chain adds up
     * to.
     *
     * forCwd() answers "what is in force", which is the only thing the app
     * itself needs. A settings page needs the other question as well: a
     * checkbox has to know whether this scope set the value or inherited it,
     * because clearing an inherited one is meaningless and clearing a set one
     * is the whole point — and when a stronger file has taken over, the page
     * has to be able to name it rather than show a control that appears not to
     * work.
     *
     * Weakest first, the same order as sources. Rows are informational: what a
     * save would write comes from targetFile().
     *
     * @returns {Array<{file, scope, target, exists, parsed, writable, values,
     *   problems: string[]}>} — `parsed` false means the file was dropped
     *   whole, so what it says is unknown and a save to it will be refused.
     */
    raw(dir) {
        const seen = new Set();
        const out = [];
        for (const spec of this.files(dir)) {
            let read = readFile(spec.file);
            let file = spec.file;
            if (!read.data && !read.problem && spec.fallback && spec.fallback !== spec.file) {
                file = spec.fallback;
                read = readFile(file);
            }
            if (seen.has(file)) continue;
            seen.add(file);

            // Only the keys this bridge knows, and only the ones that pass —
            // the page draws controls from this, and a key it has no control
            // for would be invisible while still counting.
            const values = {};
            const problems = [];
            if (read.data) {
                const holder = {};
                for (const section of Object.keys(SHAPE)) holder[section] = {};
                merge(holder, read.data, file, problems, spec.scope === 'user');
                for (const [section, block] of Object.entries(holder)) {
                    if (Object.keys(block).length) values[section] = block;
                }
            }
            out.push({
                file,
                scope: spec.scope,
                target: file === this.targetFile(spec.scope, dir),
                exists: read.stamp !== null,
                parsed: !read.problem,
                writable: writable(file),
                values,
                problems: (read.problem ? [read.problem.message] : []).concat(problems.map(p => p.message)),
            });
        }
        return out;
    }

    /**
     * Write settings to one file in the chain.
     *
     * A patch of sections rather than a whole document, because the page edits
     * one control at a time and a whole-document write would have two windows
     * clobbering each other's unrelated keys. A `null` leaf **removes** the key
     * so the value falls back down the chain — which is not the same as writing
     * the default, and is the only way to say "I do not care about this one"
     * once you have said otherwise.
     *
     * A patch is per *key*, not deeper: `keyboard.bindings` is one key whose
     * value happens to be a map, so sending it replaces the whole map. That is
     * on purpose — inside the map `null` already means "unbound on purpose",
     * so there is no spare way to spell "drop this one entry back to its
     * default", and a caller that holds the resolved map (which the page does)
     * can say exactly what it wants by sending all of it.
     *
     * Everything is validated before anything is written, and the first failure
     * refuses the whole call. That is the opposite of what a *file* gets, where
     * a bad value is dropped and the default stands — deliberately: the file is
     * hand-edited and half of it working beats none of it, whereas a page
     * sending a value the bridge will not keep is a bug in the page, and
     * silently dropping it would leave a control showing something that is not
     * true.
     *
     * @param {{scope: string, dir?: string, patch: object}} req
     * @returns {{file, prefs, files}} the target and the answer that now holds
     * @throws {Error} with `.code` — `scope`, `section`, `value`, `dir`,
     *   `readonly`, `unparseable` or `write` — so a route can turn it into the
     *   right status without matching on prose.
     */
    save({ scope, dir, patch }) {
        if (scope !== 'user' && scope !== 'project' && scope !== 'project-local') {
            throw refuse('scope', `${JSON.stringify(scope)} is not a settings scope`);
        }
        if (scope !== 'user' && !dir) throw refuse('dir', `scope ${scope} needs a directory`);
        if (scope !== 'user' && !cfg.withinRoots(dir)) {
            throw refuse('dir', `${dir} is not a directory this bridge will read`);
        }
        const file = this.targetFile(scope, dir);
        if (!file) throw refuse('scope', `no settings file for scope ${JSON.stringify(scope)}`);
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            throw refuse('section', 'patch is not an object');
        }

        // Validate the whole patch first. `null` skips SHAPE because it is a
        // removal rather than a value, and the sanitizers run here too so what
        // lands on disk is spelled canonically.
        const clean = {};
        for (const [section, block] of Object.entries(patch)) {
            if (!SHAPE[section]) throw refuse('section', `"${section}" is not a settings section`);
            if (!block || typeof block !== 'object' || Array.isArray(block)) {
                throw refuse('section', `"${section}" is not an object`);
            }
            if (USER_ONLY.has(section) && scope !== 'user') {
                throw refuse('readonly', `"${section}" may only be set in ${cfg.USER_PREFS_FILE}`);
            }
            clean[section] = {};
            for (const [key, value] of Object.entries(block)) {
                if (!SHAPE[section][key]) throw refuse('section', `${section}.${key} is not a setting`);
                if (value === null) { clean[section][key] = null; continue; }
                const sanitize = SANITIZE[section] && SANITIZE[section][key];
                const rejected = [];
                const next = sanitize ? sanitize(value, (m) => rejected.push(m)) : value;
                if (rejected.length) throw refuse('value', `${section}.${key}: ${rejected[0]}`);
                if (next === undefined || !SHAPE[section][key](next)) {
                    throw refuse('value', `${section}.${key}: ${JSON.stringify(value)} is not a valid value`);
                }
                clean[section][key] = next;
            }
        }

        // Read what is there before touching it. A file that does not parse is
        // refused rather than replaced: whatever is in it is somebody's work,
        // and a settings page is not a good enough reason to throw it away.
        const before = readFile(file);
        if (before.problem) throw refuse('unparseable', `${file}: ${before.problem.message}`);
        const doc = before.data ? { ...before.data } : {};
        doc.version = VERSION;
        for (const [section, block] of Object.entries(clean)) {
            const existing = (doc[section] && typeof doc[section] === 'object' && !Array.isArray(doc[section]))
                ? { ...doc[section] } : {};
            for (const [key, value] of Object.entries(block)) {
                if (value === null) delete existing[key];
                else existing[key] = value;
            }
            // An empty section is noise in a file people read, so it goes
            // rather than sitting there as `{}`.
            if (Object.keys(existing).length) doc[section] = existing;
            else delete doc[section];
        }

        try {
            writeAtomic(file, serialize(doc));
        } catch (err) {
            throw refuse('write', `${file}: ${err.message}`);
        }

        // The cache is keyed by workspace and stamped on mtime, but CACHE_MS is
        // two seconds of clock as well — long enough that a save followed
        // straight away by a read could answer with the old value.
        this.cache.clear();
        return { file, prefs: this.forCwd(dir), files: this.raw(dir) };
    }
}

/**
 * Put `data-theme="<id>"` on a page's <html>, for `appearance.theme`.
 *
 * bridge/server.js calls it on every page it serves. Checked against THEMES
 * again rather than trusted, because this writes into markup. Graphite is the stylesheet's own :root and needs no attribute,
 * so it is left off — the page then looks exactly as it did before themes.
 */
function themeHtml(html, theme) {
    if (!theme || theme === 'graphite' || !THEMES.includes(theme)) return html;
    return html.replace(/<html(?![^>]*data-theme)([^>]*)>/i, `<html$1 data-theme="${theme}">`);
}

/**
 * Put `data-layout="<id>"` on a page's `.app`, for `appearance.layout`.
 *
 * Beside themeHtml and for its reason: the stylesheet lays the window out
 * from the attribute, so it has to be there at the first paint. Classic is
 * the stylesheet's default and gets none. Only the first `<div class="app">`
 * is touched — index.html has exactly one, and a page without it is left as
 * it was.
 */
function layoutHtml(html, layout) {
    if (!layout || layout === 'classic' || !LAYOUTS.includes(layout)) return html;
    return html.replace(/<div class="app"(?![^>]*data-layout)>/, `<div class="app" data-layout="${layout}">`);
}

module.exports = { Prefs, DEFAULTS, SHAPE, SANITIZE, USER_ONLY, VERSION, TOOLBAR_IDS, CONV_TOOLBAR_IDS, THEMES, LAYOUTS,
    themeHtml, layoutHtml,
    REVIEW_COLOURS };
