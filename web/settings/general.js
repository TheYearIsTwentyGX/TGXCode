// The SETTINGS table — one row per key in `~/.tgxcode/settings.json` — and the
// row builders that turn a row into a control.
//
// The builders return Preact vnodes, written the way web/rail.js settled (htm
// templates, keyed list children, no hand edits to a node Preact owns), and
// renderSettings draws them into the panel's body. Every control still saves on
// change and the redraw after the save is still what shows the stored answer;
// what changed is that the redraw is a diff, so a click, a focus or a
// half-typed number survives a save of some other key.
//
// **Two kinds of control.** A checkbox, a radio or a select is controlled —
// Preact compares `checked` and a select's `value` with the DOM, so the redraw
// after a refused save puts the old answer back. A box you type into (a number,
// a path, a weight) is uncontrolled, keyed on the stored value, because a
// controlled one would be reset under your hands by any unrelated redraw; see
// settingsRevert() for the cases where the key has to be moved by hand.
//
// Imports from app.js, which imports this — safe because nothing here reads an
// app.js binding while the module evaluates, only when a function is called.
// Keep it that way: a module-level `const` built from an app.js `const` throws,
// because every module under web/settings/ evaluates before app.js's body runs.

import { html, useEffect, useState } from '../vendor/preact.js';
import { get } from '../api.js';
import { shortPath } from '../format.js';
import { canPreviewUrls } from '../preview.js';
import { state } from '../state.js';
import { EFFORTS, MODELS } from '../models.js';
import {
    paintBackdropTint, refreshPairUrl, renderProjectBackdrop, renderProjectColors,
    renderProjectOrder,
} from '../app.js';
import { renderSnipSettings } from '../snippets/settings.js';
import { renderWisprSettings, wisprAvailable } from '../composer/wispr.js';
import { claudeConfigCard } from './claude-config.js';
import {
    renderSettings, saveSetting, saveSettings, SCOPE_NAMES, settingOrigin, settingsTargetRow,
} from './index.js';
import { foldLabelV, isOpen, LONG } from './fold.js';
import { renderClaudeDocs } from './memory.js';
import { codexInstalled, renderCodexConfig } from './codex-config.js';
import { mutedProjectsList, notifyCard } from './notifications.js';
import { pushCard } from './push.js';
import { renderCmdConfig } from './project-commands.js';
import { accountsCard } from './accounts.js';
import { several } from '../accounts.js';
import { PRESETS } from '../temp-chat.js';
import { secretsCard } from './secrets.js';
import { sudoPanel } from './sudo.js';
import { briefCard } from './brief.js';
import { reviewTypesCard } from './review-types.js';
import { renderKeymap } from './shortcuts.js';
import { renderConvToolbarSettings, renderToolbarSettings } from './toolbar.js';
import { windowCard, windowSettingsAvailable } from './window.js';
import { layoutPicker, themePicker } from './appearance.js';
import { updatesCard, updatesSettingsAvailable } from './updates.js';
import { bridgeModeAvailable, bridgeModeCard } from './bridge-mode.js';

// Whether this window can be driven by an agent (web/preview-agent.js): the
// desktop shell, new enough. Read here rather than imported from that module,
// which imports notifications.js, which reaches back here before this file has
// run — and SETTINGS below is built while this file loads.
const canDrivePreview = Boolean(window.claudeShell && window.claudeShell.previewAgent);

// Here rather than beside paintRailSort() in app.js, which draws the rail head's
// menu from it, because SETTINGS below reads it while this module evaluates —
// and that is before app.js's body has run, so a `const` there is not yet set.
//
// The four ways `projects.sort` can order the project cards, in the menu's order.
export const RAIL_SORTS = [
    ['recent', 'Most recent — static', 'Newest first as of when the window opened, then held still'],
    ['dynamic', 'Most recent — dynamic', 'Newest first, and a project moves up when something happens in it'],
    ['alpha', 'Alphabetical', 'By project name'],
    ['custom', 'Custom', 'Drag a project’s heading to place it'],
];
const RAIL_SORT_OPTIONS = RAIL_SORTS.map(([v, label]) => [v, label]);

// The controls, in the order they are drawn. A key in bridge/prefs.js is one
// row here and nothing else — no per-setting function, no switch — which is the
// only way a settings page stays true as the file grows.
//
// `userOnly` mirrors USER_ONLY in bridge/prefs.js. It is drawn rather than
// hidden at a project scope, because a section that vanishes reads as a bug and
// a section that says why it is disabled teaches the rule.
// The four answers to "does the board stay up over this panel, and how?", in
// the order the radios and the All views buttons draw them. See DEFAULTS.live
// in bridge/prefs.js for what each one means, and web/live-over.js for the rule.
const LIVE_OVER_OPTIONS = [
    ['hidden', 'Hidden'], ['always', 'Always'], ['side', 'Side-by-Side'], ['stacked', 'Stacked'],
];
const LIVE_OVER_ROWS = [
    ['overTasks', 'Tasks'], ['overDashboard', 'Dashboard'], ['overHistory', 'History'],
    ['overDrafts', 'Drafts'], ['overSchedules', 'Schedules'], ['overSettings', 'Settings'],
].map(([key, label]) => ({ key, type: 'radio', label, options: LIVE_OVER_OPTIONS }));

// The three policies for `handoff` (bridge/handoff-mode.js), in the words the
// request for them used.
const HANDOFF_POLICY_OPTIONS = [
    ['sender', 'Sender chooses permission mode'],
    ['plan', 'Force Plan Mode'],
    ['never', 'Never change permission mode'],
];

// The categories the groups below are filed under. Settings draws one at a
// time: the contents list names them all and expands only the selected one, and
// the body shows only that category's groups under its heading. Seventeen
// groups in one flat scroll was a column to read down; seven places to go is
// something to scan.
//
// A group names its category with `category`; the order here is the order of
// the list, and SETTINGS keeps a category's groups together so they draw in
// the order written. `tocTitle` is the shorter name a group takes in the
// contents, where its category already says the rest.
export const SETTINGS_CATEGORIES = [
    { key: 'workspace', title: 'General' },
    { key: 'accounts', title: 'Accounts' },
    { key: 'live', title: 'Live & sessions' },
    { key: 'toolbar', title: 'Toolbar' },
    { key: 'input', title: 'Input' },
    { key: 'browsers', title: 'Browsers' },
    { key: 'claude', title: 'Claude Code' },
    { key: 'codex', title: 'Codex' },
    { key: 'projects', title: 'Projects' },
    { key: 'connect', title: 'Connections' },
];

// Most groups are built from `rows`. The rest are not, and say how they are
// drawn instead: `render` (built by hand with el() — Claude Code, whose
// content only the bridge has), `node` (written out in
// web/index.html, because none is backed by the settings file — one is a store
// of its own, one is per-browser storage and the last is a task rather than a
// setting; renderSettings moves the markup into place, so it takes its turn in
// this order), or `card` (a Preact component of its own — Claude Code's
// Memory and Project commands among them, which also draw what only the
// bridge has).
//
// `render` and `node` are handed to Preact as foreign DOM (see Foreign in
// index.js). `card` and `rows` groups are Preact all the way down.
export const SETTINGS = [
    {
        title: 'On startup', section: 'startup', category: 'workspace', userOnly: true,
        note: 'What a new window opens to. A refresh keeps whatever was open.',
        rows: [
            { key: 'view', type: 'radio',
                label: 'Open to',
                options: [
                    ['conversation', 'Conversation'], ['dashboard', 'Dashboard'],
                    ['taskboard', 'Tasks'], ['drafts', 'Drafts'], ['schedules', 'Schedules'],
                ] },
            { key: 'live', type: 'bool',
                label: 'Live board on',
                note: 'Over another screen it shows only where Live board › visibility '
                    + 'keeps it up; otherwise it is on underneath, there when you '
                    + 'close that screen.' },
        ],
    },
    {
        title: 'Reading', section: 'transcript', category: 'workspace',
        rows: [
            { key: 'clock', type: 'choice',
                label: 'Clock',
                options: [
                    ['24h', '24-hour · 15:04'],
                    ['12h', '12-hour · 3:04 PM'],
                ],
                note: 'Every time the app shows, not only the transcript’s.' },
            { key: 'groupToolCalls', type: 'bool',
                label: 'Fold finished runs of tool calls',
                note: 'Once a message closes a run, it becomes one row you can open.' },
            { key: 'groupMinCalls', type: 'int', min: 2, max: 1000,
                label: 'Shortest run worth folding',
                note: 'At least 2.' },
            { key: 'groupIncludesThinking', type: 'bool',
                label: 'A thinking block is part of the run',
                note: 'Off, a thinking block ends the run.' },
            { key: 'thinkingExpanded', type: 'bool',
                label: 'Show thinking expanded',
                note: 'Thought blocks open as they arrive. One you close stays closed '
                    + 'while the window is open.' },
        ],
    },
    {
        title: 'Appearance', section: 'appearance', category: 'workspace', userOnly: true,
        rows: [
            { key: 'theme', type: 'themes', wide: true,
                label: 'Theme',
                note: 'The colours of this window and every other one on this bridge.' },
            { key: 'layout', type: 'layouts', wide: true,
                label: 'Layout',
                note: 'Where the views and the session’s panes sit. Both have the same buttons and shortcuts.' },
        ],
    },
    {
        title: 'While you were away', section: 'digest', category: 'workspace', userOnly: true,
        note: 'A card in the corner when you come back: what finished, failed or is waiting on you.',
        rows: [
            { key: 'enabled', type: 'bool',
                label: 'Show what happened while you were away' },
            { key: 'awayMinutes', type: 'int', min: 1, max: 480,
                when: (p) => p.digest && p.digest.enabled === true,
                label: 'Count as away after, in minutes',
                note: 'How long the window has to be hidden, or go untouched, before '
                    + 'coming back to it shows the card.' },
        ],
    },
    {
        title: 'Tidying up', section: 'autoSettle', category: 'workspace', userOnly: true,
        note: 'Settling archives a session for you and says why in the conversation. A settled '
            + 'session is still searchable, and comes back by itself when it gets a new message. '
            + 'Hide finished in the rail hides the same sessions for now; this files them away.',
        rows: [
            { key: 'onPr', type: 'bool',
                label: 'Settle a session when its pull requests are merged or closed',
                note: 'On by default. Only PRs that land after this first ran count, so turning it on '
                    + 'never archives a backlog. Pinned sessions, orchestrators and anything running '
                    + 'are left alone, and a session’s snooze menu can say Never.' },
            { key: 'idleDays', type: 'int', min: 0, max: 365,
                label: 'Settle a session idle this many days',
                note: '0 is off, the default: a quiet conversation is as often a reference as a '
                    + 'finished job. 14 is a sensible start.' },
        ],
    },
    {
        title: 'Temporary chats', section: 'tempChats', category: 'workspace', userOnly: true,
        note: 'For a question that does not need a project. A temporary chat has no directory of yours, '
            + 'sits in its own section of the rail, and deletes itself for good. What you pick here is what '
            + 'a new one starts on; each can be started differently, and keeps what it was started with.',
        rows: [
            { key: 'enabled', type: 'bool',
                label: 'Offer temporary chats',
                note: 'In the menu beside New session. Turning this off keeps the ones you have until they go.' },
            { key: 'expiry', type: 'choice',
                when: (p) => p.tempChats && p.tempChats.enabled === true,
                label: 'Disappear',
                options: [['timer', 'After a time'], ['leave', 'When I leave the chat']],
                note: 'Leaving is opening another chat or closing the window. Reloading the window is not, '
                    + 'nor is a board or Settings over the chat.' },
            { key: 'minutes', type: 'minutes', min: 1, max: 10080,
                when: (p) => p.tempChats && p.tempChats.enabled === true && p.tempChats.expiry === 'timer',
                label: 'After',
                note: 'A custom time can be anything from a minute to 10080, a week.' },
            { key: 'clock', type: 'choice',
                when: (p) => p.tempChats && p.tempChats.enabled === true && p.tempChats.expiry === 'timer',
                label: 'Counted from',
                options: [['away', 'When I leave the chat'], ['reply', 'The last response']],
                note: 'From leaving, the timer does not run while the chat is open, and coming back starts '
                    + 'it again. From the last response, it runs whether the chat is open or not.' },
        ],
    },
    {
        title: 'File checkpoints', section: 'checkpoints', category: 'workspace',
        note: 'A snapshot of the working tree before and after each turn, so a turn’s menu can put '
            + 'the files back as they were before it.',
        rows: [
            { key: 'enabled', type: 'bool',
                label: 'Checkpoint files each turn',
                note: 'Kept as hidden git refs under refs/tgxcode/, never on a branch, never in your '
                    + 'index or stash, and not pushed by git push. git log --all does show them. '
                    + 'Repositories over 100,000 files or 100 MB of untracked files are skipped. '
                    + 'Turning this off keeps the checkpoints already taken.' },
        ],
    },
    {
        title: 'Power', section: 'power', category: 'workspace', userOnly: true,
        note: 'A sleeping PC freezes WSL, and every running turn with it.',
        rows: [
            { key: 'keepAwake', type: 'bool',
                label: 'Keep this computer awake while an agent is working',
                note: 'Only while a turn is running — here or in a terminal — and for two '
                    + 'minutes after the last one. The display can still turn off. Closing '
                    + 'a laptop lid may still put it to sleep, depending on its power settings.' },
        ],
        status: () => html`<${KeepAwakeStatus} />`,
    },
    {
        title: 'Sudo', section: 'sudo', category: 'workspace', userOnly: true,
        note: 'Agents run sudo -A, and an orange card shows the exact command for you to approve or '
            + 'deny — with your password, or with a saved one (below). A typed password goes to that '
            + 'one sudo and is not kept unless you tick Remember.',
        rows: [
            { key: 'enabled', type: 'bool',
                label: 'Approve sudo commands from TGXCode',
                note: 'Restart a running session to give it this. Within one Bash command, sudo '
                    + 'reuses the password for your sudoers timestamp_timeout (usually 15 minutes).' },
            { key: 'allowRemote', type: 'bool',
                when: (p) => p.sudo && p.sudo.enabled === true,
                label: 'Let a linked phone approve',
                note: 'A phone you link below approves with a key of its own; your password is never '
                    + 'sent to it or from it. Off, a phone sees the card and can only deny it.' },
        ],
        status: () => sudoPanel(),
    },
    {
        // `section` is the key in the settings file, shared with Projects below; `anchor`
        // is what the page and its contents list tell the two apart by.
        title: 'New projects', section: 'projects', anchor: 'new-projects', category: 'workspace', userOnly: true,
        note: 'When you ask an agent for a new project, it calls create_project and a card shows the '
            + 'folder, git, any GitHub repository, the seed files and the session it will start. '
            + 'Nothing is made until you approve it.',
        rows: [
            { key: 'autoApproveUnder', type: 'list', wide: true,
                label: 'Skip the card under these folders',
                placeholder: '~/Projects/Teach',
                note: 'One folder per line. A project strictly inside one is made without a card, '
                    + 'as long as it makes no GitHub repository and is not inside another repository; '
                    + 'the asking session still gets a row saying what was made. GitHub always asks. '
                    + 'Saved when you leave the box.' },
            { key: 'fromPhone', type: 'bool',
                label: 'Let the phone app create new project folders',
                note: 'Start a session › New project on the phone makes one folder inside the allowed '
                    + 'roots, and runs git init if asked. No GitHub, no files. Only this machine can '
                    + 'change this.' },
        ],
    },
    // The logins, by a component of their own: the list is the bridge's and not a
    // settings file's.
    { title: 'Accounts', section: 'accounts', category: 'accounts', card: () => accountsCard() },
    {
        title: 'Orchestrators', section: 'accounts', anchor: 'worker-accounts', category: 'accounts', userOnly: true,
        when: () => several('claude') || several('codex'),
        rows: [
            { key: 'workers', type: 'choice',
                label: 'Worker accounts',
                options: [
                    ['choose', 'The orchestrator chooses'],
                    ['own', 'Always the orchestrator\u2019s account'],
                ],
                note: 'Choosing, an orchestrator sees what each account has left and picks one for each '
                    + 'worker; it uses its own when it does not say. A worker on the other provider, where '
                    + 'it has no account, uses that provider\u2019s default. A task you hand over with an '
                    + 'account picked keeps it. Applies to workers started from now on.' },
        ],
    },
    {
        title: 'Live board', section: 'live', category: 'live',
        rows: [
            { key: 'compact', type: 'bool',
                label: 'Compact cards',
                note: 'Cards stop at their tool-count line: no preview, message box, buttons or '
                    + 'approval row.' },
            { key: 'hideElsewhere', type: 'bool',
                label: 'Leave out sessions running elsewhere',
                note: 'Sessions under a terminal or another window — the cards this '
                    + 'board cannot drive. It says how many it left out.' },
            { key: 'order', type: 'radio',
                label: 'Order of the Live group',
                options: [['needs-you', 'Needs you first'], ['arrival', 'Order of arrival']],
                note: 'Order of arrival puts new work at the bottom, so nothing reorders while you '
                    + 'read. Pinned and Recent activity are unaffected.' },
            { key: 'stalledAfterMinutes', type: 'int', min: 0, max: 120,
                label: 'Call a silent turn stalled after, in minutes',
                note: 'A working session with no output, no tool running and nothing '
                    + 'waiting on you for this long gets a Stalled badge and a '
                    + 'notification. An open tool call — a long build — never counts. '
                    + '0 turns it off.' },
            { type: 'heading', label: 'Live board visibility',
                note: 'Whether the board stays up over each screen. Always follows the board’s '
                    + 'own dock toggle.' },
            { type: 'all', label: 'All views', keys: LIVE_OVER_ROWS.map(r => r.key),
                options: LIVE_OVER_OPTIONS,
                note: 'Sets every screen below at once.' },
            ...LIVE_OVER_ROWS,
        ],
    },
    {
        title: 'Spinner', section: 'spinner', category: 'live',
        note: 'What a turn in progress calls itself while it works.',
        rows: [
            { key: 'randomize', type: 'bool',
                label: 'A themed verb in front of the work',
                note: 'Off gives back the literal “Thinking…”.' },
            { key: 'rerollMs', type: 'int', min: 0, max: 600000, step: 1000,
                label: 'Milliseconds a verb stands for',
                note: '0 pins one for the whole turn. Otherwise 1000 to 600000.' },
            { key: 'groups', type: 'groups', wide: true,
                label: 'Verb groups in play',
                note: 'From ~/.tgxcode/verbs/, and a project’s own. Hover a group to see its '
                    + 'verbs. The number is its weight against the others; 0 mutes it.' },
        ],
    },
    {
        title: 'Quota', section: 'quota', category: 'live', userOnly: true,
        note: 'Keeps the quota percentages current with no terminal open, by running claude '
            + 'briefly in the background, and what a session does at the limit.',
        rows: [
            { key: 'beacon', type: 'bool',
                label: 'Refresh quota in the background',
                note: 'Does nothing until a directory is named below.' },
            { key: 'beaconDir', type: 'path',
                label: 'Directory it runs in',
                note: 'Open Claude Code there yourself at least once first — the beacon '
                    + 'never answers the trust prompt, so an untrusted directory just '
                    + 'makes every run time out.' },
            { key: 'beaconEveryMinutes', type: 'int', min: 1, max: 1440,
                label: 'How often, in minutes',
                note: 'Each run is one short API call.' },
            { key: 'resumeAfterLimit', type: 'bool',
                label: 'Resume sessions after the usage limit resets',
                note: 'A session whose turn ended on the usage limit carries on by itself a '
                    + 'minute after the window resets. The wake shows above its composer, where '
                    + 'you can cancel it. Orchestrators that resume themselves are left to it.' },
        ],
    },
    {
        title: 'Orchestrators', section: 'orchestrator', category: 'live', userOnly: true,
        note: 'What a new orchestrator starts with. Each keeps its own copy afterwards.',
        rows: [
            { key: 'maxRunning', type: 'int', min: 1, max: 10,
                label: 'Workers running at once',
                note: 'More are queued, and start as running ones finish their turn.' },
            { key: 'worktree', type: 'bool',
                label: 'Start each worker in its own worktree' },
            { key: 'usageStopEnabled', type: 'bool',
                label: 'Stop everything past a usage threshold',
                note: 'Stops the orchestrator and every running worker.' },
            { key: 'usageStopWindow', type: 'choice',
                label: 'Of which window',
                note: 'All limits checks the five-hour and weekly windows against their own '
                    + 'thresholds below, and stops at whichever is passed first.',
                options: [
                    ['five_hour', 'Five-hour'], ['seven_day', 'Weekly'],
                    ['seven_day_opus', 'Weekly, Opus'], ['seven_day_sonnet', 'Weekly, Sonnet'],
                    ['all', 'All limits'],
                ] },
            { key: 'usageStopPercent', type: 'int', min: 1, max: 100,
                label: 'Threshold, in percent',
                note: 'For a single window.' },
            { key: 'usageStopAllFiveHour', type: 'int', min: 1, max: 100,
                label: 'All limits: five-hour, in percent' },
            { key: 'usageStopAllWeekly', type: 'int', min: 1, max: 100,
                label: 'All limits: weekly, in percent' },
            { key: 'usageStopAutoResume', type: 'bool',
                label: 'Carry on when the window resets (for new orchestrators)',
                note: 'Instead of waiting for Resume: the orchestrator wakes a minute after the '
                    + 'window that stopped it resets, and is told which workers were cut off '
                    + 'mid-turn so it can set them going again.' },
            { key: 'orchestratorModel', type: 'choice',
                label: 'Orchestrator model',
                note: 'What the orchestrator itself runs on. The composer’s pick leaves it to the '
                    + 'model selector, as for any session; a model here wins over the selector, '
                    + 'which then shows it.',
                options: [['', 'The composer’s pick'], ...MODELS.map(m => [m.id, m.label || m.id])] },
            { key: 'orchestratorEffort', type: 'choice',
                label: 'Orchestrator effort',
                options: [['', 'The composer’s effort'], ...EFFORTS.map(e => [e, e])] },
            { key: 'workerModel', type: 'choice',
                label: 'Worker model',
                note: 'Let it choose: the orchestrator is told which models there are and when each '
                    + 'fits, and picks per worker. A model here is used for every worker whatever it '
                    + 'asks for. A task you hand it keeps the model you picked either way.',
                options: [['choose', 'Let the orchestrator choose'], ...MODELS.map(m => [m.id, m.label || m.id])] },
            { key: 'workerEffort', type: 'choice',
                label: 'Worker effort',
                options: [['choose', 'Let the orchestrator choose'], ...EFFORTS.map(e => [e, e])] },
            { key: 'workerDefaultModel', type: 'choice',
                label: 'Worker model when it does not choose',
                options: [['', 'The default model'], ...MODELS.map(m => [m.id, m.label || m.id])] },
            { key: 'workerDefaultEffort', type: 'choice',
                label: 'Worker effort when it does not choose',
                options: [['', 'The default effort'], ...EFFORTS.map(e => [e, e])] },
            { key: 'addendum', type: 'text',
                label: 'Instructions for every orchestrator',
                note: 'Added to each orchestrator’s system prompt, after the brief that explains '
                    + 'its tools — a CLAUDE.md for orchestrators. Takes effect when its process '
                    + 'next starts.',
                placeholder: 'e.g. Have every worker open a pull request when it is done.' },
            { key: 'workerAddendum', type: 'text',
                label: 'Instructions for every worker',
                note: 'The same, for the workers they start.' },
        ],
    },
    {
        title: 'Messages between sessions', section: 'handoff', category: 'live', userOnly: true,
        note: 'What a message from one session to another (message_session) may do to the '
            + 'recipient’s permission mode. Whatever is chosen, a sender can never set a mode more '
            + 'permissive than its own, nor Bypass permissions. The recipient’s card says which mode '
            + 'it ended up in, and why.',
        rows: [
            { key: 'default', type: 'choice',
                label: 'When a session messages another',
                note: 'Sender chooses: the sender may pass a mode, or inherit, which leaves it as it '
                    + 'is — and leaving it out means inherit.',
                options: HANDOFF_POLICY_OPTIONS },
            { type: 'heading', label: 'By recipient',
                note: 'Each one can follow the default above or have a rule of its own. An '
                    + 'orchestrator follows its own rule whether it is running or not.' },
            { key: 'orchestrator', type: 'choice',
                label: 'Orchestrator',
                options: [['default', 'Use default'], ...HANDOFF_POLICY_OPTIONS] },
            { key: 'active', type: 'choice',
                label: 'Currently active',
                note: 'This window has a process for it — idle, starting or mid-turn. A session '
                    + 'mid-turn keeps its mode for the message either way; it is not changed under '
                    + 'the turn it is running.',
                options: [['default', 'Use default'], ...HANDOFF_POLICY_OPTIONS] },
            { key: 'inactive', type: 'choice',
                label: 'Inactive',
                note: 'No process, so the message resumes it, likely with nobody watching. An idle '
                    + 'process is shut down after fifteen minutes, or sooner when more than four '
                    + 'are open, which makes its session inactive.',
                options: [['default', 'Use default'], ...HANDOFF_POLICY_OPTIONS] },
        ],
    },
    {
        title: 'Toolbar', section: 'toolbar', category: 'toolbar', userOnly: true, toolbar: true,
        note: 'The buttons along the top: views on the left, the machine’s state and Settings on '
            + 'the right. A hidden view still opens from its shortcut.',
        rows: [],
    },
    {
        // `toolbar.conversation`, under a section of its own so it has its own
        // card, contents entry and palette row — the key itself is in `toolbar`.
        title: 'Conversation toolbar', section: 'conversationToolbar', category: 'toolbar',
        userOnly: true, convToolbar: true,
        note: 'The buttons at the top right of a conversation: Changes and Terminal beside the '
            + 'title, the rest in its ⋯ menu. A hidden one is still in the command palette.',
        rows: [],
    },
    {
        title: 'Keyboard', section: 'keyboard', category: 'input', userOnly: true, keymap: true,
        rows: [
            { key: 'contextualTerminalCopy', type: 'bool',
                label: 'Contextual Ctrl+C in the terminal',
                note: 'With a selection, Ctrl+C copies it and clears it — so a second '
                    + 'Ctrl+C still interrupts. With no selection it interrupts as '
                    + 'always. Turning this on also makes plain Ctrl+V paste, instead '
                    + 'of Ctrl+Shift+V. Only while the terminal has the focus.' },
            { key: 'composerSend', type: 'choice',
                label: 'Composer send',
                options: [
                    ['enter', 'Enter sends · Shift+Enter for a newline'],
                    ['ctrl-enter', 'Enter for a newline · Ctrl+Enter sends'],
                ],
                note: 'Ctrl+Enter sends either way.' },
            { key: 'cycleOrder', type: 'choice',
                label: 'Picker cycle order',
                options: [
                    ['default', 'As the dropdown lists them'],
                    ['alphabetical', 'Alphabetical'],
                ],
                note: 'The order Ctrl+P and Ctrl+M step through Permissions and Model, '
                    + 'and Shift walks it backwards. The dropdowns keep their own order.' },
        ],
    },
    // The window's frame, which the desktop shell keeps rather than the
    // settings file — see web/settings/window.js. Not in a browser.
    {
        title: 'Window', section: 'window', category: 'workspace',
        when: () => windowSettingsAvailable(),
        card: () => windowCard(),
    },
    // The desktop shell's own updates, kept by the shell like the frame above —
    // see web/settings/updates.js. Not in a browser.
    {
        title: 'Updates', section: 'updates', category: 'workspace',
        when: () => updatesSettingsAvailable(),
        card: () => updatesCard(),
    },
    // Which bridge the desktop shell runs, kept by the shell too — see
    // web/settings/bridge-mode.js.
    {
        title: 'Bridge', section: 'bridge', category: 'workspace',
        when: () => bridgeModeAvailable(),
        card: () => bridgeModeCard(),
    },
    {
        title: 'Snippets', section: 'snippets', category: 'input', node: 'setGSnippets',
        after: () => renderSnipSettings(),
    },
    // `when` leaves a group out, contents entry and all: on a host with no Wispr
    // Flow there is nothing for these to configure.
    {
        title: 'Wispr Flow', section: 'wispr', category: 'input', node: 'setGWispr',
        when: () => wisprAvailable,
        after: () => renderWisprSettings(),
    },
    {
        title: 'Browser preview', section: 'preview', category: 'browsers', userOnly: true,
        rows: [
            { key: 'keepAliveMinutes', type: 'int', min: 0, max: 240,
                label: 'Minutes to keep a page you left',
                note: 'Come back inside this and the page is as you left it — scroll, '
                    + 'form state, the dev server’s live reload still connected. After '
                    + 'it the page is thrown away and loads fresh. 0 throws it away as '
                    + 'soon as you leave.' },
            { key: 'overLive', type: 'bool',
                label: 'Open over the Live board',
                note: 'A port clicked on a Live card covers the board, and Home brings '
                    + 'it back. Off opens that card’s session and previews over it, '
                    + 'with the board still docked beside it.' },
            { key: 'links', type: 'bool',
                label: 'Open links from chat in the preview',
                note: 'A link in a message opens here instead of in your browser. '
                    + 'Ctrl-, Shift- or middle-click still sends it to the browser. '
                    + 'A site other than a local port needs the desktop app, and a '
                    + 'link it leads to on another site still leaves for the browser.'
                    + (window.claudeShell && !canPreviewUrls
                        ? ' This app was packaged before that was possible: rebuild it '
                            + '(install.ps1) and other sites open here too.'
                        : '') },
            { key: 'listMode', type: 'radio',
                when: (p) => p.preview && p.preview.links === true,
                label: 'Which links',
                options: [['block', 'All but the list'], ['allow', 'Only the list']],
                note: 'The list below is a blocklist or an allowlist. An empty '
                    + 'allowlist previews nothing.' },
            { key: 'list', type: 'list', wide: true,
                when: (p) => p.preview && p.preview.links === true,
                label: 'Domains and URLs',
                placeholder: 'github.com\n*.internal.example\nlocalhost:5173/admin',
                note: 'One per line. example.com is that site and its subdomains, '
                    + '*.example.com subdomains only, and anything with a / is a URL '
                    + 'prefix. Lines starting with # are ignored. Saved when you '
                    + 'leave the box.' },
            { key: 'agentControl', type: 'bool',
                label: 'Let agents drive the preview',
                note: 'When you ask an agent to use the preview, it can click, type and take '
                    + 'screenshots in the page you see here, through Playwright, while you watch. '
                    + 'Local pages need no asking; any other site asks you first, in the preview. '
                    + 'A bar over the page says when an agent is connected, with Stop. Applies to '
                    + 'sessions started from now on.'
                    + (canDrivePreview ? ''
                        : window.claudeShell
                            ? ' This app was packaged before that was possible: rebuild it (install.ps1).'
                            : ' Needs the desktop app — a page in a browser cannot be driven.') },
            { key: 'agentOrigins', type: 'origins', wide: true,
                when: (p) => p.preview && p.preview.agentControl === true,
                label: 'Sites agents may open',
                empty: 'None yet. When an agent asks to open a site, “Always allow” puts it here.',
                note: 'Sites you answered “Always allow” for. Remove one and an agent has to ask '
                    + 'again. Local pages are always allowed and are not listed.' },
            { key: 'remoteProxy', type: 'bool',
                label: 'Let the phone open dev servers',
                note: 'Your paired phone can open the pages your sessions’ dev servers serve, over '
                    + 'the internet, at an address like https://5173.tgxcode.com. Only ports a session '
                    + 'is running a web server on, or a project command marked as a web app, are '
                    + 'reachable, and only from the app on a phone you paired; nothing else on this '
                    + 'computer is. Whatever those pages can do — read their data, change it — the '
                    + 'phone can do too. Off refuses every such address at once. Turning it off does '
                    + 'not sign a phone out of a page it already opened: to take that back, rotate the '
                    + 'access token — delete ~/.local/share/tgxcode/token, restart the bridge, and '
                    + 'pair the phone again.' },
        ],
        status: () => html`<${PhoneAccessStatus} />`,
    },
    {
        title: 'Session status line', section: 'standing', category: 'live', userOnly: true,
        note: 'A line under each session in the rail saying where its last turn left things. '
            + 'Sessions in a terminal do not get one.',
        rows: [
            { key: 'mode', type: 'choice',
                label: 'Write it by',
                options: [['model', 'Asking a model'], ['extract', 'Taking the last reply'],
                    ['off', 'Off']],
                note: 'Asking a model is one short haiku call per reply, never repeated for '
                    + 'the same reply. Taking the last reply costs nothing and reads worse; '
                    + 'it is shown in italics.' },
        ],
    },
    {
        title: 'DevBrowser', section: 'devbrowser', category: 'browsers', userOnly: true,
        note: 'The separate browser app on this machine that shows one tab per port.',
        rows: [
            { key: 'show', type: 'bool',
                label: 'Show DevBrowser in this app',
                note: 'The status pill, “Open in DevBrowser” on a preview, and the '
                    + 'DevBrowser tab field on a project command. Off, every port opens '
                    + 'in the preview here. A task still names its port in DevBrowser '
                    + 'when it comes up; with DevBrowser not running that does nothing.' },
            { key: 'openIn', type: 'choice',
                when: (p) => p.devbrowser && p.devbrowser.show !== false,
                label: 'Open previews in',
                options: [['devbrowser', 'DevBrowser'], ['inline', 'This window']],
                note: 'Where clicking a port or a running task shows its page.' },
            { key: 'whenClosed', type: 'choice',
                when: (p) => p.devbrowser && p.devbrowser.show !== false
                    && p.devbrowser.openIn === 'devbrowser',
                label: 'When DevBrowser is not running',
                options: [['launch', 'Start it'], ['inline', 'Preview here instead'],
                    ['nothing', 'Do nothing']],
                note: 'Starting it opens a window; “do nothing” only says it is closed.' },
        ],
    },
    {
        title: 'Agent test browser', section: 'agentBrowser', category: 'browsers', userOnly: true,
        note: 'The browser an agent opens through Playwright to look at a page it is testing.',
        rows: [
            { key: 'mode', type: 'choice',
                label: 'Show its window',
                options: [['visible', 'Yes'], ['headless', 'No — run it headless']],
                note: 'Headless draws no window, so it cannot come to the front or take the '
                    + 'keyboard while you type. Screenshots and clicks still work. Applies to '
                    + 'sessions started from now on; one already running keeps its browser.' },
        ],
    },
    {
        title: 'Code Mode', section: 'codeMode', category: 'claude', userOnly: true,
        note: 'Claude Code\u2019s experimental mode in which the agent writes one JavaScript '
            + 'program that calls its tools, instead of calling them one by one.',
        rows: [
            { key: 'newSessions', type: 'bool',
                label: 'Start new sessions in Code Mode',
                note: 'Only whether the box in Start a session starts ticked. A session is in '
                    + 'Code Mode for life once started that way, and stays as it is when this '
                    + 'changes. Needs a Claude 5.5 model or later on a first-party login.' },
            { key: 'workers', type: 'choice',
                label: 'Orchestrators starting workers',
                options: [
                    ['default-off', 'Off unless the orchestrator asks'],
                    ['default-on', 'On unless the orchestrator says no'],
                    ['agent', 'The orchestrator must choose each time'],
                    ['always-on', 'Always on, whatever it asks'],
                    ['always-off', 'Always off, whatever it asks'],
                ],
                note: 'For the Claude workers an orchestrator starts; a Codex worker never uses Code '
                    + 'Mode. \u201cMust choose\u201d refuses a spawn that does not say. \u201cAlways on\u201d '
                    + 'starts a worker on a model older than 5.5 as an ordinary session and says so '
                    + 'in the spawn result. Applies to workers started from now on.' },
        ],
    },
    // Claude Code's own settings — a different owner's files, and a group
    // drawn by a `card` rather than from `rows` or from markup. It has to be:
    // what it draws comes from the bridge at load time rather than from a table
    // here, because the whole point is that a key this app has never heard of
    // still gets a control. See claudeConfigCard().
    {
        title: 'Claude Code', section: 'claude', category: 'claude', tocTitle: 'Settings',
        card: () => claudeConfigCard(),
    },
    // The same owner's other files, drawn from the bridge for the same reason: what it
    // draws is a document that only the bridge has. Directly under the group
    // above rather than a tab inside it, because those are settings with a
    // precedence chain and these are instructions that add up — one control
    // cannot mean both things. See renderClaudeDocs().
    {
        title: 'Claude Code · Memory', section: 'memory', category: 'claude', tocTitle: 'Memory',
        card: () => renderClaudeDocs(),
    },
    // Which skills count as code reviews — the Reviews pane's list. A `card`
    // because it is a list of rows edited as a draft and saved whole; see
    // web/settings/review-types.js.
    {
        title: 'Code reviews', section: 'reviews', category: 'claude', tocTitle: 'Code reviews',
        card: () => reviewTypesCard(),
    },
    // What every session is told about TGXCode, and the sections behind its
    // guide tool. A `card` because each text is a draft with its own Save, and
    // the preview is the bridge's; see web/settings/brief.js.
    {
        title: 'Agent brief', section: 'brief', category: 'claude', tocTitle: 'Agent brief',
        card: () => briefCard(),
    },
    // Codex's own settings, only where there is a Codex. Drawn from what the
    // bridge reads back through Codex; see web/settings/codex-config.js.
    {
        title: 'Codex', section: 'codex', category: 'codex', tocTitle: 'Settings',
        when: () => codexInstalled(),
        card: () => renderCodexConfig(),
    },
    {
        title: 'Projects', section: 'projects', category: 'projects', node: 'setGProjects',
        userOnly: true,
        // The rail's project order, drawn above the colours — see
        // renderProjectOrder(). Separate from `rows` because some of these are
        // only live in one mode, which the plain row list has no way to say.
        orderRows: [
            { key: 'sort', type: 'choice',
                label: 'Project order in the rail',
                options: RAIL_SORT_OPTIONS,
                note: 'Static keeps the order the window opened with. Dynamic starts '
                    + 'the same and moves a project to the top when one of the events '
                    + 'below happens in it. Custom is yours: drag a project’s heading '
                    + 'in the rail, or use Move in its ⋮ menu.' },
            { key: 'bumpOnCreate', type: 'bool', mode: 'dynamic',
                label: 'Move up when a session starts',
                note: 'A new session in the project.' },
            { key: 'bumpOnUser', type: 'bool', mode: 'dynamic',
                label: 'Move up on a message from you',
                note: 'Anything you send in any of its sessions.' },
            { key: 'bumpOnAny', type: 'bool', mode: 'dynamic',
                label: 'Move up on any message',
                note: 'Every line any session in the project writes, Claude’s included. '
                    + 'Expect the rail to jump around a lot while agents are working.' },
            { key: 'bumpOnTurn', type: 'bool', mode: 'dynamic',
                label: 'Move up when an agent finishes',
                note: 'A turn completing in any of its sessions.' },
            { key: 'bumpOnPr', type: 'bool', mode: 'dynamic',
                label: 'Move up when a pull request changes',
                note: 'A review, a build, a merge — anything that changes a PR’s state '
                    + 'in the rail.' },
            { key: 'newAt', type: 'choice', mode: 'custom',
                label: 'Where new projects go',
                options: [['top', 'Top'], ['bottom', 'Bottom']],
                note: 'A project you have not placed yet. It keeps that place once '
                    + 'you drag anything.' },
            { key: 'compactActions', type: 'bool',
                label: 'Compact session actions',
                note: 'Put Rename, Pin, Archive and Delete in a ⋮ menu at the top right '
                    + 'of each session, instead of a row of buttons over it on hover.' },
        ],
        // Ordinary rows, drawn into the markup group because the group is not
        // built from `rows` — see renderProjectBackdrop().
        rows: [
            { key: 'backdropTint', type: 'bool',
                label: 'Tint the backdrop behind a dialog',
                note: 'Start a session and a schedule wash the screen behind them in '
                    + 'the project’s colour. Off gives the plain dim every other dialog '
                    + 'has; the dialog’s own head keeps its colour either way.' },
            { key: 'backdropStrength', type: 'range', min: 0, max: 40, unit: '%',
                label: 'Backdrop tint strength',
                note: 'How much of the colour goes into the dim.',
                preview: (n) => paintBackdropTint(n) },
        ],
        after: () => { renderProjectOrder(); renderProjectBackdrop(); renderProjectColors(); },
    },
    // The commands this project declares, which are the buttons in the
    // conversation header. A `card` of its own rather than `rows`, for the same
    // reason as Claude Code's two — what it draws is a pair of files only the
    // bridge has read — and
    // filed with Projects, because it is about a project rather than this window.
    {
        title: 'Project commands', section: 'commands', category: 'projects', tocTitle: 'Commands',
        card: () => renderCmdConfig(),
    },
    // Per project, like the commands above it, and drawn by a component of its
    // own for the same reason: what it shows is a store only the bridge reads.
    {
        title: 'Secrets', section: 'secrets', category: 'projects',
        card: () => secretsCard(),
    },
    {
        title: 'Notifications', section: 'notify', category: 'connect', card: () => notifyCard(),
    },
    // The categories: in the settings file rather than this browser, because the
    // bridge decides with them — what the History log calls notable and what is
    // pushed to the phone (bridge/notify-rules.js). The switches above are about
    // whether this browser can say anything at all; these are about what is
    // worth saying, everywhere.
    {
        title: 'What notifies', section: 'notifications', category: 'connect', userOnly: true,
        note: 'For every window and the phone alike. A session still shows in the rail, '
            + 'in History and in Next needing you whatever is set here.',
        rows: [
            { key: 'turnFinished', type: 'choice',
                label: 'A turn finishing',
                note: 'The default speaks up for a turn that ran over 30 seconds, never for '
                    + 'the session already in front of you. Every turn includes those.',
                options: [['background', 'Over 30 seconds, when not watching'],
                    ['always', 'Every turn'], ['never', 'Never']] },
            { key: 'failures', type: 'bool',
                label: 'A turn failing or getting stuck',
                note: 'A failed turn, a message that never ran, and a turn gone silent.' },
            { key: 'permissions', type: 'bool',
                label: 'A permission, plan, sudo or secret to answer',
                note: 'Off, an unattended ask is not held for a push to the phone either.' },
            { key: 'questions', type: 'bool',
                label: 'A question for you' },
            { key: 'workerTurns', type: 'choice',
                label: 'An orchestrator worker finishing a turn',
                note: 'Its orchestrator gets every turn in its inbox either way. Its permissions '
                    + 'and questions still reach you.',
                options: [['notify', 'Notify me'], ['orchestrator', 'Its orchestrator’s inbox only']] },
        ],
        status: () => mutedProjectsList(),
    },
    // Push to a phone: endpoints from bridge/push.js and the `push` section of
    // the settings file, in one card — see web/settings/push.js.
    {
        title: 'Push', section: 'push', category: 'connect', card: () => pushCard(),
    },
    {
        title: 'Connect a phone', section: 'pair', category: 'connect', node: 'setGPair',
        after: () => refreshPairUrl(),
    },
];

/**
 * One control, with the two sentences that make it honest: whether this scope
 * set the value, and whether something stronger has taken it over.
 *
 * The label reads down the left and the control sits at the right edge, with
 * the "Clear" or "default" line under it — so the controls form one column the
 * eye can run down, and the column does not move with the length of a label.
 *
 * A row marked `wide` breaks that shape on purpose: the spinner groups are a
 * hundred-odd checkboxes and no right-hand column is the right width for them,
 * so the text and the Clear go across the top and the control gets the full
 * width underneath.
 *
 * A vnode keyed by the row's key, since every caller puts it in a list — the
 * Projects group draws its rows with this too, into containers of its own
 * (renderProjectOrder in app.js).
 */
export function settingRow(group, row, locked) {
    const s = state.settings;
    const section = group.section;
    const target = settingsTargetRow();
    const explicit = !!(target && target.values && target.values[section]
        && target.values[section][row.key] !== undefined);
    const effective = s.data[section] ? s.data[section][row.key] : undefined;
    const value = explicit ? target.values[section][row.key] : effective;

    const origin = settingOrigin(section, row.key);
    // "Stronger" means later in the chain, and the chain is the array order.
    const files = s.data.files || [];
    const overridden = !!(origin && target && origin.file !== target.file
        && files.indexOf(origin) > files.indexOf(target));

    const disabled = locked || !target || (target.exists && !target.parsed) || !target.writable;
    const save = (v) => saveSetting(section, row.key, v);
    // One control writes two keys: the spinner groups carry a weight each, and
    // `spinner.weights` is a key of its own rather than something folded into
    // the list. Nothing else needs this, which is why it is an extra argument
    // and not a change to what `save` means.
    const saveKey = (key, v) => saveSetting(section, key, v);

    // A wide row folds — the verb groups are a hundred-odd pills. See fold.js.
    const fold = row.wide ? settingFoldSummary(row, value) : null;
    const foldKey = `general:${section}.${row.key}`;
    const open = !fold || isOpen(foldKey, fold.long);

    const text = html`<div class="settings-row-text">
        <div class="settings-row-label">${fold ? foldLabelV(foldKey, open, row.label) : row.label}${
            settingTip(row.note)}</div>
        ${!open ? html`<div class="set-fold-sum">${fold.text}</div>` : null}
        ${open ? settingDesc(row.note) : null}
        ${overridden ? html`<div class="settings-row-warn">${
            `Overridden by ${SCOPE_NAMES[origin.scope]} — `}<code>${shortPath(origin.file)}</code>${
            ' wins, so this has no effect here.'}</div>` : null}
    </div>`;

    // `is-origin` is what settings.css keeps out of sight until the row is
    // hovered or focused: at User scope nearly every row says Clear, and forty
    // of them down the right edge were most of the noise on the page.
    const side = html`<div class="settings-row-side is-origin">${explicit
        ? html`<button class="linkish" type="button" disabled=${disabled}
            title="Remove this key so the value falls back"
            onClick=${() => save(null)}>Clear</button>`
        : html`<span class="settings-row-from">${
            origin ? `from ${SCOPE_NAMES[origin.scope]}` : 'default'}</span>`}</div>`;

    if (row.wide) {
        return html`<div key=${row.key} class=${open ? 'settings-row is-wide' : 'settings-row is-wide is-folded'}>
            <div class="settings-row-head">${text}${side}</div>
            ${open ? html`<div class="settings-row-wide">${
                settingControl(row, value, disabled, save, saveKey)}</div>` : null}
        </div>`;
    }
    const control = settingControl(row, value, disabled, save, saveKey);
    return html`<div key=${row.key} class="settings-row">
        ${text}
        <div class="settings-row-ctl">${control}${side}</div>
    </div>`;
}

/** What a folded wide row says in place of its control. Only the verb groups are wide. */
function settingFoldSummary(row, value) {
    if (row.type !== 'groups') return null;
    const cat = state.settings.spinner;
    const total = cat && cat.groups ? cat.groups.length : 0;
    const on = Array.isArray(value) ? value.length : 0;
    return { long: total > LONG, text: `${on} of ${total} chosen` };
}

/**
 * A row's description, as the ⓘ beside its label and as the line under it.
 *
 * Both are always drawn, and the Descriptions picker in the panel's head says
 * which one shows — by `data-notes` on #settings, read by settings.css — so
 * switching is a class flip rather than a redraw, and the groups built by hand
 * (web/index.html, notifications.js) take part by carrying the same two classes
 * without knowing about the picker at all. See paintSettingsNotes() in index.js.
 *
 * The tip is CSS off `data-tip` rather than a `title`: a native tooltip takes a
 * second to appear and never appears for the keyboard, and this one does both.
 */
export function settingTip(note) {
    return note ? html`<button class="set-tip" type="button" aria-label=${note} data-tip=${note}></button>` : null;
}

export function settingDesc(note) {
    return note ? html`<div class="settings-row-note settings-desc">${note}</div>` : null;
}

/** A title partway down a group, for a run of rows that belong together. */
export function settingHeading(row) {
    return html`<div key=${`heading:${row.label}`} class="settings-subhead">
        <h3 class="settings-subhead-title">${row.label}${settingTip(row.note)}</h3>
        ${row.note ? html`<p class="settings-group-note settings-desc">${row.note}</p>` : null}
    </div>`;
}

/**
 * Buttons that set several rows to one value — not a setting of its own, so
 * nothing is stored for it. A button reads as pressed when every row it covers
 * already says its value, which is the only honest thing it can claim.
 */
export function settingAllRow(group, row, locked) {
    const target = settingsTargetRow();
    const disabled = locked || !target || (target.exists && !target.parsed) || !target.writable
        || state.settings.saving;
    const values = row.keys.map((key) => {
        const own = target && target.values && target.values[group.section];
        if (own && own[key] !== undefined) return own[key];
        return state.settings.data[group.section] ? state.settings.data[group.section][key] : undefined;
    });
    return html`<div key=${`all:${row.label}`} class="settings-row">
        <div class="settings-row-text">
            <div class="settings-row-label">${row.label}${settingTip(row.note)}</div>
            ${settingDesc(row.note)}
        </div>
        <div class="settings-row-ctl">
            <div class="seg" role="group" aria-label=${row.label}>
                ${row.options.map(([v, text]) => html`<button key=${v} class="seg-btn" type="button"
                    disabled=${disabled} aria-pressed=${String(values.every(x => x === v))}
                    onClick=${() => saveSettings(group.section,
                        Object.fromEntries(row.keys.map(k => [k, v])))}>${text}</button>`)}
            </div>
        </div>
    </div>`;
}

/**
 * One group that is built from `rows`, as a card. The groups with a `render`
 * or a `node` are put in place by renderSettings instead.
 */
export function settingsCard(group) {
    const s = state.settings;
    const locked = group.userOnly && s.scope !== 'user';
    // A row's own `when` leaves it out while another setting makes it
    // meaningless, and is asked of the merged answer rather than of the
    // file being edited — a choice nothing would consult is not worth a row.
    // renderSettings runs again after every save, which is what brings it
    // back the moment the setting it depends on changes.
    const rows = group.rows.filter(row => !row.when || row.when(s.data)).map(row =>
        (row.type === 'heading' ? settingHeading(row)
            : row.type === 'all' ? settingAllRow(group, row, locked)
                : settingRow(group, row, locked)));
    return html`<section key=${group.anchor || group.section} class="settings-group"
        id=${`set-g-${group.anchor || group.section}`} data-locked=${locked ? '' : undefined}>
        <h2 class="settings-group-title">${group.title}</h2>
        ${group.note ? html`<p class="settings-group-note">${group.note}</p>` : null}
        ${locked ? html`<p class="settings-locked">${'Set for you alone, in '}<code>~/.tgxcode/settings.json</code>${
            ' — a checked-in file cannot change these. '}<button class="linkish" type="button"
            onClick=${() => { s.scope = 'user'; renderSettings(); }}>Switch to User</button></p>` : null}
        ${rows}
        ${group.keymap ? renderKeymap(locked) : null}
        ${group.toolbar ? renderToolbarSettings(locked) : null}
        ${group.convToolbar ? renderConvToolbarSettings(locked) : null}
        ${group.status ? group.status() : null}
    </section>`;
}

/**
 * What keep-awake is doing right now, under its checkbox: holding, and why, or
 * why it cannot. Read from /api/health — the bridge is what holds the lock, so it
 * is the only thing that knows — on mount and every ten seconds while Settings is
 * open. Says nothing while the setting is off and nothing is wrong.
 */
function KeepAwakeStatus() {
    const [ka, setKa] = useState(null);
    useEffect(() => {
        let live = true;
        const load = () => get('/api/health')
            .then(h => { if (live) setKa(h.keepAwake || null); })
            .catch(() => {});
        load();
        const t = setInterval(load, 10_000);
        return () => { live = false; clearInterval(t); };
    }, [state.settings.data && state.settings.data.power && state.settings.data.power.keepAwake]);
    if (!ka) return null;
    let text = null;
    if (ka.unsupported) text = `Not available on this machine: ${ka.unsupported}.`;
    else if (ka.error && ka.enabled) text = `Could not hold the lock: ${ka.error}.`;
    else if (ka.holding && ka.lingerUntil) text = 'Keeping the PC awake for a couple of minutes after the last turn.';
    else if (ka.holding) text = `Keeping the PC awake — ${ka.reason || 'an agent is working'}.`;
    return text ? html`<p class="settings-group-note">${text}</p>` : null;
}

/**
 * Which dev servers the phone can reach right now, under the switch. Read from
 * GET /api/preview/proxy (bridge/preview-proxy.js), on mount and every ten
 * seconds while Settings is open, because the list is ports coming and going.
 */
function PhoneAccessStatus() {
    const [st, setSt] = useState(null);
    useEffect(() => {
        let live = true;
        const load = () => get('/api/preview/proxy')
            .then(r => { if (live) setSt(r); })
            .catch(() => {});
        load();
        const t = setInterval(load, 10_000);
        return () => { live = false; clearInterval(t); };
    }, [state.settings.data && state.settings.data.preview && state.settings.data.preview.remoteProxy]);
    if (!st) return null;
    let text;
    if (!st.suffix) {
        text = 'Phone access: no public hostname is set up on this computer, so nothing is reachable. '
            + 'docs/remote.md, “Dev servers on the phone”, has the steps.';
    } else if (!st.enabled) {
        text = 'Phone access: off.';
    } else if (!st.ports.length) {
        text = 'Phone access: no dev server is running, so nothing is reachable.';
    } else {
        text = `Phone access: ${st.ports.map(p => p.port).join(', ')} — at https://<port>.${st.suffix}.`;
    }
    return html`<p class="settings-group-note">${text}</p>`;
}

/**
 * Remount every typed-into box from what is stored.
 *
 * Those boxes are uncontrolled (`defaultValue`) so that an unrelated redraw —
 * renderSettings runs twice for every save, and again whenever one of the
 * editor groups finishes loading — cannot put the stored value back over what
 * somebody is typing. They are keyed on the stored value, so a save that moves
 * it remounts them with the new one; this is for the saves that did not move
 * it: refused, dropped because another was running, or a number that was not
 * one. The snippet editor's `revs` is the same idea (web/snippets/settings.js).
 */
export function settingsRevert() {
    state.settings.rev++;
    renderSettings();
}

/** Minutes: the temporary chats' presets, and Custom for a number of your own. */
function MinutesPick({ row, value, disabled, save }) {
    const preset = PRESETS.some(([m]) => m === value);
    const [custom, setCustom] = useState(!preset);
    const own = custom || !preset;
    return html`<span class="settings-minutes">
        <select class="settings-select" disabled=${disabled} aria-label=${row.label}
            value=${own ? 'custom' : String(value)} onChange=${(e) => {
                setCustom(e.target.value === 'custom');
                if (e.target.value !== 'custom') save(Number(e.target.value));
            }}>
            ${PRESETS.map(([m, label]) => html`<option key=${m} value=${String(m)}>${label}</option>`)}
            <option value="custom">Custom…</option>
        </select>
        ${own ? html`${settingControl({ ...row, type: 'int', label: `${row.label}, in minutes` }, value, disabled, save)}
            <span>minutes</span>` : null}
    </span>`;
}

/** The input itself, by type. Each one saves on change; none of them is a draft. */
function settingControl(row, value, disabled, save, saveKey) {
    const rev = state.settings.rev;
    if (row.type === 'bool') {
        // Controlled: Preact compares `checked` with the DOM rather than with
        // its last render, so the redraw after a refused save puts it back.
        return html`<label class="settings-check">
            <input type="checkbox" checked=${value === true} disabled=${disabled}
                aria-label=${row.label} onChange=${(e) => save(e.target.checked)} />
            <span class="settings-box"></span>
        </label>`;
    }
    if (row.type === 'int') {
        return html`<input key=${`int:${rev}:${value ?? ''}`} class="settings-num" type="number"
            defaultValue=${value ?? ''} min=${row.min} max=${row.max} step=${row.step || 1}
            disabled=${disabled} aria-label=${row.label}
            onChange=${(e) => {
                const n = Number(e.target.value);
                if (!Number.isInteger(n)) { settingsRevert(); return; }
                save(n);
            }} />`;
    }
    if (row.type === 'minutes') return html`<${MinutesPick} row=${row} value=${value} disabled=${disabled} save=${save} />`;
    if (row.type === 'path') {
        // A path is the one field somebody types rather than picks, so it
        // commits on blur or Enter instead of per keystroke.
        return html`<input key=${`path:${rev}:${value || ''}`} class="settings-text" type="text"
            spellcheck=${false} defaultValue=${value || ''} disabled=${disabled}
            aria-label=${row.label}
            onChange=${(e) => save(e.target.value.trim() || null)} />`;
    }
    if (row.type === 'themes') return themePicker(value, disabled, save);
    if (row.type === 'layouts') return layoutPicker(value, disabled, save);
    if (row.type === 'choice') {
        // `value` on the select rather than `selected` on an option: Preact
        // compares a select's value with the DOM, but an option's `selected`
        // only with its last render, which would leave a refused choice showing.
        // A value no option has falls to the first, as the browser would.
        const known = row.options.some(([v]) => v === value);
        return html`<select class="settings-select" disabled=${disabled} aria-label=${row.label}
            value=${known ? value : row.options[0][0]}
            onChange=${(e) => save(e.target.value)}>
            ${row.options.map(([v, text]) => html`<option key=${v} value=${v}>${text}</option>`)}
        </select>`;
    }
    if (row.type === 'radio') {
        return html`<div class="settings-radios" role="radiogroup" aria-label=${row.label}>
            ${row.options.map(([v, text]) => html`<label key=${v} class="settings-radio">
                <input type="radio" name=${`set-${row.key}`} value=${v}
                    checked=${v === value} disabled=${disabled}
                    onChange=${() => save(v)} />
                <span>${text}</span>
            </label>`)}
        </div>`;
    }
    if (row.type === 'range') {
        return html`<${SettingRange} key=${`range:${rev}:${value ?? ''}`}
            row=${row} value=${value} disabled=${disabled} save=${save} />`;
    }
    if (row.type === 'list') {
        // One entry per line, committed on blur like a path. An empty box is
        // the default rather than an empty list written into the file.
        const text = Array.isArray(value) ? value.join('\n') : '';
        return html`<textarea key=${`list:${rev}:${text}`} class="settings-text settings-list"
            spellcheck=${false} rows=${Math.min(12, Math.max(4, text.split('\n').length + 1))}
            defaultValue=${text} disabled=${disabled} placeholder=${row.placeholder || ''} aria-label=${row.label}
            onChange=${(e) => {
                const lines = e.target.value.split('\n').map(l => l.trim()).filter(Boolean);
                save(lines.length ? lines : null);
            }}></textarea>`;
    }
    if (row.type === 'origins') {
        // A list nobody types into: entries arrive from an answer in the preview,
        // and the only edit is taking one back. An empty list is the default.
        const list = Array.isArray(value) ? value : [];
        if (!list.length) return html`<p class="settings-origins-empty">${row.empty || 'None.'}</p>`;
        return html`<ul class="settings-origins">
            ${list.map(origin => html`<li key=${origin}>
                <code>${origin}</code>
                <button class="linkish" type="button" disabled=${disabled}
                    onClick=${() => {
                        const next = list.filter(o => o !== origin);
                        save(next.length ? next : null);
                    }}>Remove</button>
            </li>`)}
        </ul>`;
    }
    if (row.type === 'text') {
        // Free text over several lines, committed on blur like a list. Kept as
        // written, blank lines and all; an empty box is the default.
        const text = typeof value === 'string' ? value : '';
        return html`<textarea key=${`text:${rev}:${text}`} class="settings-text settings-list"
            rows=${Math.min(14, Math.max(4, text.split('\n').length + 1))}
            defaultValue=${text} disabled=${disabled} placeholder=${row.placeholder || ''} aria-label=${row.label}
            onChange=${(e) => save(e.target.value.trim() ? e.target.value : null)}></textarea>`;
    }
    if (row.type === 'groups') return settingGroups(value, disabled, save, saveKey);
    return html`<span>${String(value)}</span>`;
}

/**
 * A slider and the number beside it.
 *
 * Dragging shows the number and, where the row has one, what it does — but
 * saves only on release, so a drag across the track is one write and not
 * forty. The number shown mid-drag is this component's own; the key its caller
 * gives it puts it back to the stored value whenever that moves.
 */
function SettingRange({ row, value, disabled, save }) {
    const [live, setLive] = useState(null);
    const shown = live ?? value ?? row.min;
    return html`<label class="settings-range">
        <input type="range" min=${row.min} max=${row.max} step=${row.step || 1}
            defaultValue=${value ?? row.min} disabled=${disabled} aria-label=${row.label}
            onInput=${(e) => {
                setLive(e.target.value);
                if (row.preview) row.preview(Number(e.target.value));
            }}
            onChange=${(e) => save(Number(e.target.value))} />
        <output>${`${shown}${row.unit || ''}`}</output>
    </label>`;
}

/**
 * Everything in a verb group, as a tooltip.
 *
 * A group name is a theme and not a description — "Absurd / Nonsense" and
 * "Kaomoji" tell you nothing about what a turn will actually call itself — so
 * the whole list goes in, alphabetised by the bridge. Wrapped to a readable
 * width because a native tooltip does not wrap on its own, and 185 verbs on one
 * line is a tooltip wider than the screen.
 */
function verbTooltip(group) {
    const verbs = Array.isArray(group.verbs) ? group.verbs : [];
    if (!verbs.length) return group.name;
    const lines = [];
    let line = '';
    for (const verb of verbs) {
        const next = line ? `${line} · ${verb}` : verb;
        if (next.length > 72) { lines.push(line); line = verb; } else { line = next; }
    }
    if (line) lines.push(line);
    return `${group.name} — ${verbs.length} verb${verbs.length === 1 ? '' : 's'}\n${lines.join('\n')}`;
}

/**
 * A group's share of the draws, as something short enough for a pill.
 *
 * The bridge sends the number because the bridge is where the draw happens —
 * see the note on `GET /api/spinner/groups`. Rounding rather than a decimal:
 * this is next to a name in a wrapped pill, and the question it answers is
 * "which of these am I actually going to hear from", not "to what precision".
 */
function shareLabel(share) {
    if (share === null || share === undefined) return '';
    if (share === 0) return 'muted';
    const pct = Math.round(share * 100);
    return pct < 1 ? '<1%' : `${pct}%`;
}

/**
 * The spinner groups, as checkboxes over what the directory actually holds,
 * each chosen one carrying how often it gets to speak.
 *
 * `GET /api/spinner/groups` exists because there was no settings page and the
 * only other answer to "what may I put in that list?" was to go and read a
 * directory. Now that there is one, this is where that route pays for itself.
 *
 * **Only a chosen group gets a weight box.** There are a hundred-odd pills here
 * and a number on every one of them would be a wall; a weight also means
 * nothing until the group is in play. So the unchecked pills are exactly what
 * they were, and the dozen you picked grow a box and a percentage — which is
 * the number worth showing, since a weight on its own says nothing without the
 * others to read it against.
 *
 * **The chosen ones come first, and then the order stops moving.** Alphabetical
 * over a hundred and fifteen pills buries the dozen that are actually in play
 * somewhere in the middle of the wall, and those are the ones you came here to
 * read. But sorting on every render would make the list move under the cursor:
 * tick a group and it leaps to the top, drawing your next click onto whatever
 * slid into its place. So the order is settled once — on opening the panel, on
 * changing project or scope — and held in `state.settings.groupOrder` for as
 * long as you are working in it. A group ticked now goes to the top the next
 * time you come in, which is soon enough.
 *
 * Each pill is keyed by its group's name, so a tick keeps the pill — and its
 * focus — rather than drawing a new one in its place.
 */
function settingGroups(value, disabled, save, saveKey) {
    const cat = state.settings.spinner;
    const enabled = new Set(Array.isArray(value) ? value : []);
    if (!cat || !cat.groups || !cat.groups.length) {
        return html`<div class="settings-groups-none">No verb groups found for this directory.</div>`;
    }
    const weights = (cat && cat.weights) || {};
    const st = state.settings;
    if (!st.groupOrder) {
        // A stable partition: the route hands these over alphabetically, so
        // each half keeps that order and only the split is new.
        st.groupOrder = [
            ...cat.groups.filter(g => enabled.has(g.name)),
            ...cat.groups.filter(g => !enabled.has(g.name)),
        ].map(g => g.name);
    }
    // Drawn in the pinned order, with anything the order has not heard of on
    // the end — a group that appeared in the directory since it was fixed.
    const rank = new Map(st.groupOrder.map((name, i) => [name, i]));
    const ordered = [...cat.groups].sort((a, b) =>
        (rank.has(a.name) ? rank.get(a.name) : rank.size) - (rank.has(b.name) ? rank.get(b.name) : rank.size));
    const toggle = (name, on) => {
        const next = new Set(enabled);
        if (on) next.add(name); else next.delete(name);
        save([...next]);
    };
    // A map goes over whole — `spinner.weights` is replaced by a save, not
    // merged into, the same as `keyboard.bindings`. Unchecking a group leaves
    // its number alone on purpose: the checkbox is how a group is turned off,
    // and losing what you had set would make it destructive.
    const weigh = (name, raw) => {
        const next = { ...weights };
        const n = Number(raw);
        if (raw === '' || !Number.isFinite(n) || n === 1) delete next[name];
        else next[name] = Math.min(1000, Math.max(0, n));
        // An empty map is the same answer as no key, and no key is the tidier
        // file — the same reason a save drops an emptied section.
        saveKey('weights', Object.keys(next).length ? next : null);
    };
    const weighed = cat.groups.some(g => enabled.has(g.name) && g.weight !== 1 && g.weight !== null);
    const rev = st.rev;

    // The weight box commits on blur or Enter rather than per keystroke, like
    // the path field: typing "12" through "1" would otherwise save a weight of
    // 1 on the way past and re-render under your hands.
    const pick = (g) => {
        const on = enabled.has(g.name);
        const weight = g.weight === null || g.weight === undefined ? '' : `${g.weight}`;
        return html`<div key=${g.name} class="settings-group-pick" title=${verbTooltip(g)}>
            <label class="settings-group-toggle">
                <input type="checkbox" checked=${on} disabled=${disabled}
                    onChange=${(e) => toggle(g.name, e.target.checked)} />
                <span class="settings-box"></span>
                <span class="settings-group-name">${g.name}</span>
                <span class="settings-group-count">${`${g.count}`}</span>
            </label>
            ${on ? html`<input key=${`w:${rev}:${weight}`} class="settings-group-weight"
                type="number" min="0" max="1000" step="any" defaultValue=${weight}
                disabled=${disabled} title="How often this group speaks, against the others"
                onChange=${(e) => weigh(g.name, e.target.value.trim())} />` : null}
            ${on ? html`<span class=${`settings-group-share${g.share ? '' : ' is-muted'}`}
                >${shareLabel(g.share)}</span>` : null}
        </div>`;
    };

    // The foot says what the spinner will actually draw from, which is not the
    // same as what is enabled when a name matches no file — or when a group is
    // enabled and weighed 0. The row's own Clear covers `groups`; without Even
    // them out there is no way to put every weight back to 1 from the page.
    return html`<div class="settings-groups">
        ${ordered.map(pick)}
        <div key="foot" class="settings-groups-foot">${
            `${cat.pool} verb${cat.pool === 1 ? '' : 's'} in the pool.`}${
            weighed ? ' ' : null}${
            weighed ? html`<button class="linkish" type="button" disabled=${disabled}
                title="Put every group back to an even share"
                onClick=${() => saveKey('weights', null)}>Even them out</button>` : null}</div>
    </div>`;
}
