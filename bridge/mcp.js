'use strict';

// The tools this app gives a session that it would not otherwise have.
//
// Three of them started this file, and they exist for the same reason: a
// session knows something the next piece of work needs, and until now had
// nowhere to put it.
//
//   suggest_session  — offer the user a follow-up they can start in one click.
//   list_sessions    — find out which other sessions exist, live or not.
//   message_session  — hand a fact to one of them, waking it if it is idle.
//
// Four more close the loop on the first, so a list of suggested tasks can be
// worked through by an agent and not only by clicks:
//
//   find_tasks        — search suggested tasks, with their status and source.
//   start_task        — take one up, as a new session or inside this one.
//   set_task_status   — say one is done, or dismiss it, or offer it again.
//   schedule_session  — start a session later, once or on a cron.
//   wake_me_up        — resume *this* session later, with a prompt of its own;
//                       also lists and cancels. See bridge/wakes.js.
//   notify_user       — a loud notification the user asked for, now or when
//                       this turn ends. See bridge/requested.js.
//
// And two that reach past the machine:
//
//   install_on_phone      — hand an APK to the TGXCode app on the user's phone,
//                           which installs it itself. See bridge/phone-installs.js.
//   phone_install_status  — look in on one later, rather than guess or file it again.
//
// Two that let an agent use a credential without being shown it:
//
//   request_secret  — ask you for a secret by name; you type it into a card, and
//                     the agent is told only that it is set. See bridge/secrets.js.
//   list_secrets    — the names this project has. Never a value.
//
// One that makes something new on the machine, and only with your say-so:
//
//   create_project  — a new project folder (git, optionally GitHub, a few seed
//                     files) and a session started in it, after you approve a
//                     card that lists all of it. See bridge/projects.js.
//
// And one that is about the app itself:
//
//   tgxcode_guide  — read a section of the agent brief, the longer half of the
//                    pre-prompt every session gets. See bridge/brief.js.
//
// The permission modes those offer stop short of bypassPermissions. That is a
// guardrail on the tool, not a boundary — the agent can read the same token
// this process does — and it exists so the obvious call cannot produce an
// unattended run with every check switched off.
//
// **suggest_session records nothing, and that is still its whole design.** The
// card the user sees is rendered from the `tool_use` entry the CLI writes to the
// transcript — the same way web/app.js already reads a pending ExitPlanMode out
// of a session this bridge does not own. Storing the suggestion here as well
// would be a second source of truth, and the one in the transcript is the one
// that survives a restart, a different window, and this process not being around.
// The only state the app owns is whether you *acted* on a suggestion, which is a
// decision you made rather than something the agent said — that lives in
// bridge/suggestions.js beside flags.json.
//
// **The other two talk to the bridge, and that is the change worth flagging.**
// This file used to be stateless and offline; it is now a client. It still
// stores nothing: `list_sessions` is a read, and `message_session` posts a
// message that ends up in the *target's* transcript, which stays the single
// source of truth for what was said. What moved is only that a tool call here
// can have an effect outside this process.
//
// The bridge's port arrives in `--port`, because bridge/runner.js strips
// TGXCODE_PORT from a session's environment on purpose (see the header
// there). The **token is read from disk here** rather than passed in: argv is
// readable through `ps`, and the whole `--mcp-config` blob sits on the `claude`
// command line.
//
// `--session` is this session's own id, for provenance on a handoff. It is
// fixed at spawn, so a session that later *forks* reports the id it was started
// with; the bridge treats `from` as provenance rather than as an authority for
// exactly that reason.
//
// Spoken protocol is MCP over stdio: JSON-RPC 2.0, one object per line. Written
// out by hand rather than pulled in, because this repo has no node_modules and
// is not about to grow one for three methods. See bridge/runner.js, which passes
// this file to `claude --mcp-config`.

require('./legacy-env');
const fs = require('fs');
const http = require('http');
const path = require('path');
const readline = require('readline');

const cfg = require('./config');

// Named when a client asks for something we don't recognise. MCP wants the
// server to state a version it speaks rather than guess at the client's.
const PROTOCOL_VERSION = '2025-06-18';

// Versions we are happy to be spoken to in. The wire shape of the methods below
// has not changed across them, so agreeing is honest rather than hopeful.
const SPOKEN = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);

// ---------------------------------------------------------------------------
// Who we are
// ---------------------------------------------------------------------------

function flag(name) {
    const i = process.argv.indexOf(`--${name}`);
    return i === -1 ? null : (process.argv[i + 1] || null);
}

const PORT = Number(flag('port')) || 0;
let SESSION_ID = flag('session') || null;
// Take this session's id from each call rather than trusting `--session` alone:
// Codex names a new thread in the same `thread/start` that starts this server, so
// there is no id to give it on the command line, and it sends the thread's id on
// every call as `_meta.threadId` (measured on 0.172.0). Opt-in, so a Claude
// session — whose `_meta` says nothing of the kind — behaves exactly as before.
// See threadConfig in bridge/runtimes/codex/process.js.
const SESSION_FROM_CALL = process.argv.includes('--session-from-call');
// The placeholder a brand-new Codex orchestrator was started under, for the one
// read made before any call has named the thread: `tools/list`, which Codex sends
// without a thread id. Never used to act — every call still waits for its own id.
const PROVISIONAL = flag('provisional') || null;
// 'orchestrator', 'worker' or null — which extra tools to list. See
// bridge/orchestrators.js. Fixed at spawn: the CLI reads the list once.
const ROLE = flag('role') || null;
// Whether `preview.agentControl` was on when this session started, which is when
// bridge/runner.js also gave it the `preview` server. Lists open_in_preview.
const PREVIEW = process.argv.includes('--preview');

// ---------------------------------------------------------------------------
// Talking to the bridge
// ---------------------------------------------------------------------------

/**
 * One request to the bridge, on loopback, with the token off disk.
 *
 * Every failure is returned rather than thrown: what a model can do about "the
 * bridge is not listening" is nothing, and a tool error saying so plainly is
 * more use than a transport exception it has to guess at.
 *
 * @returns {Promise<{ok: boolean, status: number, body: any, error: string|null}>}
 */
function api(method, route, body) {
    return new Promise((resolve) => {
        if (!PORT) {
            resolve({
                ok: false, status: 0, body: null,
                error: 'no bridge port was passed to this tool, so it cannot reach TGXCode',
            });
            return;
        }
        let token;
        try {
            token = fs.readFileSync(cfg.TOKEN_FILE, 'utf8').trim();
        } catch (err) {
            resolve({
                ok: false, status: 0, body: null,
                error: `could not read the access token at ${cfg.TOKEN_FILE}: ${err.message}`,
            });
            return;
        }

        const payload = body == null ? null : Buffer.from(JSON.stringify(body));
        const req = http.request({
            host: '127.0.0.1',
            port: PORT,
            method,
            path: route,
            headers: {
                Authorization: `Bearer ${token}`,
                'X-TGXCode-Client': '1', 'X-Claude-Sessions-Client': '1',
                ...(payload
                    ? { 'Content-Type': 'application/json', 'Content-Length': payload.length }
                    : {}),
            },
        }, (res) => {
            let raw = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { raw += c; });
            res.on('end', () => {
                let parsed = null;
                try { parsed = raw ? JSON.parse(raw) : null; } catch { /* reported as a status */ }
                resolve({
                    ok: res.statusCode >= 200 && res.statusCode < 300,
                    status: res.statusCode,
                    body: parsed,
                    error: null,
                });
            });
        });
        req.on('error', (err) => resolve({
            ok: false, status: 0, body: null,
            error: `could not reach TGXCode on port ${PORT}: ${err.message}`,
        }));
        if (payload) req.write(payload);
        req.end();
    });
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const SUGGEST = {
    name: 'suggest_session',
    title: 'Suggest a follow-up session',
    description: [
        'Hand a piece of follow-up work to the user as a session they can start',
        'with one click, with the prompt already written.',
        '',
        'Use this when you identify work worth doing that is outside the scope of',
        'what you were asked — the refactor you noticed while fixing something',
        'else, the test that should exist, the shortcoming you had to leave alone.',
        'Instead of only mentioning it, file it: the user gets a card in the',
        'conversation offering to start a session on it.',
        '',
        'Write `prompt` as a full first message to an agent that has none of your',
        'context — name the files, say what is wrong and what done looks like.',
        '"Fix the thing we discussed" is useless to the session that receives it.',
        '',
        'This does not start anything. It offers. Do not also start the session',
        'yourself, and do not use this for work you were asked to do now.',
        '',
        'For work that belongs to a session that already exists, use',
        'message_session instead — that reaches the agent that owns the code.',
        '',
        'Filing several tasks that must happen in order? Put each one\'s',
        'prerequisites in `blockedBy`: the reply to each call prints its ref',
        '(`task: <sessionId>:<toolUseId>`), so file them one at a time, first',
        'things first. A task waits until every task it names is completed —',
        'not merely started, and not dismissed — and start_task refuses it until',
        'then. Put the checks that say it is done in `acceptance`; the session',
        'that takes it up gets them as a checklist under its prompt.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            prompt: {
                type: 'string',
                description: 'The first message the new session starts with. Self-contained.',
            },
            why: {
                type: 'string',
                description: 'One line on why this is out of scope for the work you are doing.',
            },
            title: {
                type: 'string',
                description: 'A short label for the card — a few words, not a sentence.',
            },
            cwd: {
                type: 'string',
                description:
                    "Absolute path to run in. Defaults to this session's working directory, "
                    + 'which is almost always right — pass one only for work that belongs in '
                    + 'a different checkout.',
            },
            blockedBy: {
                type: 'array',
                items: { type: 'string' },
                description: 'Tasks this one waits on, as the refs earlier suggest_session '
                    + 'replies and find_tasks print (<sessionId>:<toolUseId>). A bare '
                    + 'toolUseId means a task this session filed. Up to 20.',
            },
            acceptance: {
                type: 'array',
                items: { type: 'string' },
                description: 'What must be true for this to be done, one checkable statement '
                    + 'each ("npm test passes", "docs/api.md documents the new field"). '
                    + 'Up to 20, 300 characters each.',
            },
        },
        required: ['prompt'],
    },
};

const LIST = {
    name: 'list_sessions',
    title: 'List the other sessions',
    description: [
        'Every session TGXCode knows about — including ones that are not',
        'running. Use it to find who owns a piece of code before handing them',
        'something with message_session.',
        '',
        'This is not the same list as ListAgents. That one shows sessions that are',
        'alive right now, because a peer message needs a live inbox. This one shows',
        'sessions whether or not they have a process, because a handoff can wake an',
        'idle one — which is most of them.',
        '',
        '`state` is what a handoff would run into:',
        '  idle       no turn in flight. A handoff resumes it. This is the usual case.',
        '  working    a turn is running, or messages are queued. A handoff is queued',
        '             behind what it is doing.',
        '  elsewhere  running in a terminal or as a background agent, so it cannot be',
        '             resumed from here. A handoff to it is refused.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            query: {
                type: 'string',
                description:
                    'Match against the title, the directory and the branch. Omit to list '
                    + 'everything, most recently active first.',
            },
            project: {
                type: 'string',
                description: 'Absolute path of a project to restrict to.',
            },
            limit: {
                type: 'integer',
                description: 'How many to return. Defaults to 30.',
            },
        },
    },
};

const MESSAGE = {
    name: 'message_session',
    title: 'Hand work to another session',
    description: [
        'Tell another session something it needs to know, and wake it up to deal',
        'with it. It does not have to be running: an idle session is resumed and',
        'your message becomes its next turn.',
        '',
        'Use this when the work you just did creates work somewhere else — you',
        'changed an API and the session that owns the client has to follow, you',
        'renamed a column and the importer still references it, you found the bug',
        'but it lives in a checkout somebody else is holding. Find the session with',
        'list_sessions first.',
        '',
        'Write `text` for an agent that has none of your context. Name the files',
        'you changed, say what changed about them, and say what you expect it to',
        'do. "I updated the API" is useless; "GET /api/sites now returns',
        '{sites:[...]} instead of a bare array, and web/app.js:412 still unwraps',
        'the old shape" is not.',
        '',
        'Which permission mode it runs your message in is mostly the user\'s',
        'setting, not yours. Typically a session that has to be resumed for it is',
        'put in plan mode, so it investigates and comes back with a plan for the',
        'user; one that is already running keeps its mode. Where the setting lets',
        'the sender choose, pass `permissionMode`: `inherit` (the default) leaves',
        'its mode alone, `plan` asks it to come back with a plan. You cannot give',
        'it a mode more permissive than your own, and never bypassPermissions — a',
        'request over that is not applied, and the reply says so. The reply always',
        'says which mode it ended up in and why. You are handing over a fact, not',
        'issuing an order, so plan is the right ask when in doubt.',
        '',
        'One handoff per session. If you have more to say, say it in your reply',
        'rather than sending again; a second message to the same session a minute',
        'later is refused. Do not use this to chat, to ask something you could find',
        'out yourself, or to pass on work you were asked to do now.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            sessionId: {
                type: 'string',
                description: 'The id of the session to hand this to, from list_sessions.',
            },
            text: {
                type: 'string',
                description: 'The message. Self-contained, names the files, says what you expect.',
            },
            title: {
                type: 'string',
                description: 'A short label for the card — a few words, not a sentence.',
            },
            permissionMode: {
                type: 'string',
                enum: ['inherit', 'plan', 'manual', 'acceptEdits', 'auto', 'dontAsk'],
                description: 'The mode to run your message in, if the user\'s setting lets the '
                    + 'sender choose. inherit (the default) leaves the session\'s mode as it is. '
                    + 'Capped at your own mode.',
            },
        },
        required: ['sessionId', 'text'],
    },
};

// A task is addressed by where it came from and which call filed it. Printed by
// find_tasks, so the model copies it rather than assembling it.
const TASK_REF_HELP = 'The task, as the `task:` line find_tasks prints '
    + '(<sourceSessionId>:<toolUseId>).';

// Offered to the model, and deliberately short of bypassPermissions — see the
// header.
const AGENT_MODES = ['plan', 'auto', 'acceptEdits', 'dontAsk'];

// bridge/models.js, the list every picker reads. A leaf with no requires of its
// own: this process is spawned by every `claude` the bridge starts and loads
// nothing it does not need.
const models = require('./models');
// The runtimes a session can run on, for the enums and the text that name them.
// Cheap to require: tool tables and names, never a process adapter.
const runtimes = require('./runtimes');
const RUNNABLE = Object.keys(runtimes.RUNTIMES);
const { EFFORTS } = models;
// Another leaf: dependencies between tasks, and the prompt a started one gets.
const taskDeps = require('./task-deps');

const FIND_TASKS = {
    name: 'find_tasks',
    title: 'Search suggested tasks',
    description: [
        'Search the follow-up tasks sessions have filed with suggest_session —',
        'yours or any other — with what has happened to each.',
        '',
        '`status` is one of:',
        '  open       offered, nobody has acted on it.',
        '  started    taken up; `started in` names the session doing it.',
        '  completed  somebody said it was done (set_task_status), often with a note.',
        '  dismissed  waved away.',
        '',
        'Results are oldest first, so a set of tasks filed in build order reads in',
        'that order. Use `session: "self"` for the ones this session filed.',
        '',
        '`ready: true` is the queue: open tasks whose blockers are all completed.',
        'A task waiting on others shows `waiting on:` with each one and its status;',
        'only completed clears a blocker, so one waiting on a dismissed or missing',
        'task stays waiting until somebody decides. `broken:` means a dependency',
        'cycle, which never clears on its own.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            query: {
                type: 'string',
                description: 'Words that must all appear in the title, the prompt, the reason '
                    + 'or the title of the session that filed it.',
            },
            session: {
                type: 'string',
                description: 'Only tasks filed by this session id, or "self" for this session.',
            },
            project: {
                type: 'string',
                description: 'Absolute path of a project to restrict to.',
            },
            status: {
                type: 'array',
                items: { type: 'string', enum: ['open', 'started', 'completed', 'dismissed'] },
                description: 'Only these statuses. Omit for all of them.',
            },
            ready: {
                type: 'boolean',
                description: 'Only open tasks with nothing left to wait on — what can be '
                    + 'started now. Overrides `status`.',
            },
            limit: { type: 'integer', description: 'How many to return. Defaults to 50.' },
            full: {
                type: 'boolean',
                description: 'Print every prompt in full. Prompts are shortened when more '
                    + 'than three tasks match.',
            },
        },
    },
};

const START_TASK = {
    name: 'start_task',
    title: 'Take up a suggested task',
    description: [
        'Take up an open task from find_tasks. Two ways:',
        '',
        '  as: "session"   start it as a new session of its own, which runs on its',
        '                  own and shows up in the user\'s sidebar. Returns its id.',
        '  as: "subagent"  claim it for this session and get its full prompt back,',
        '                  so you can run it now with your Agent tool. This does not',
        '                  run anything itself — you do.',
        '',
        'Either way the task is marked started, so nobody else takes it up. A task',
        'that is not open is refused, with who has it — do not work around that.',
        'A task waiting on unfinished tasks is refused too, naming them. Do those',
        'first; pass `force: true` only when the user said to start it regardless.',
        'A task\'s acceptance criteria come back under its prompt as a checklist —',
        'the work is not done until each holds.',
        'When the work is done, call set_task_status with status "completed" and a',
        'note saying where the result is (a pull request URL is ideal).',
        '',
        '`extra` is added to the end of the task\'s prompt — instructions of your own,',
        'such as which branch to start from or that it should open a pull request.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            task: { type: 'string', description: TASK_REF_HELP },
            as: { type: 'string', enum: ['session', 'subagent'] },
            extra: {
                type: 'string',
                description: 'Added after the task\'s own prompt.',
            },
            permissionMode: {
                type: 'string',
                enum: AGENT_MODES,
                description: 'For as: "session" only. Defaults to plan, the same as the '
                    + 'Start button: the new session investigates and waits for the user '
                    + 'to approve. Pick another only when nobody will be there to approve.',
            },
            cwd: {
                type: 'string',
                description: 'For as: "session" only. Where to run; defaults to where the '
                    + 'task was filed.',
            },
            force: {
                type: 'boolean',
                description: 'Start it even though tasks it waits on are not completed. '
                    + 'Only when the user asked for that.',
            },
        },
        required: ['task', 'as'],
    },
};

const SET_TASK_STATUS = {
    name: 'set_task_status',
    title: 'Mark a suggested task done, dismissed or open',
    description: [
        'Record what happened to a task.',
        '',
        '  completed  the work is done. Put where it is in `note` — a PR URL.',
        '  dismissed  it should not be done, or is no longer needed. Say why in `note`.',
        '  open       undo: offer it again.',
        '',
        'Mark a task completed only when its work actually exists, not when you have',
        'merely started it — start_task already recorded that.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            task: { type: 'string', description: TASK_REF_HELP },
            status: { type: 'string', enum: ['completed', 'dismissed', 'open'] },
            note: { type: 'string', description: 'One line: the PR, or why. Up to 500 characters.' },
        },
        required: ['task', 'status'],
    },
};

const SCHEDULE = {
    name: 'schedule_session',
    title: 'Schedule a session',
    description: [
        'Start a new session later, unattended: once at a date and time (`at`), or',
        'repeatedly on a cron expression (`cron`). It shows up in the user\'s',
        'Schedules panel, marked as made by this session, and they can edit, pause or',
        'delete it there.',
        '',
        'Only do this when the user asked for something to happen later. Write',
        '`prompt` for an agent with none of your context, and remember nobody will be',
        'watching when it runs — it cannot ask questions, so say what to do when',
        'something is unclear.',
        '',
        'The usual pattern for working through suggested tasks later: file them with',
        'suggest_session (with blockedBy for the order), then schedule a session whose',
        'prompt tells it to call find_tasks with this session\'s id and ready: true,',
        'take each one up with start_task, set_task_status "completed" with the PR URL',
        'as each is finished, and ask find_tasks again — finishing one readies the next.',
        'Put this session\'s id in that prompt — it is printed below.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            prompt: { type: 'string', description: 'The first message the session starts with.' },
            at: {
                type: 'string',
                description: 'When to run, once: a local date and time such as '
                    + '2026-09-25T09:00. Must be in the future and within a year.',
            },
            cron: {
                type: 'string',
                description: 'For a repeating schedule instead: five-field cron in local time, '
                    + 'e.g. "0 2 * * 1-5". Give at or cron, not both.',
            },
            title: { type: 'string', description: 'A short name for the schedule.' },
            permissionMode: {
                type: 'string',
                enum: AGENT_MODES,
                description: 'Defaults to auto. plan would stop at a plan nobody is there to '
                    + 'approve; dontAsk runs without asking and is refused anything not '
                    + 'already allowed.',
            },
            cwd: {
                type: 'string',
                description: "Where to run. Defaults to this session's project.",
            },
            model: { type: 'string', description: 'Model for the run. Defaults to the usual one.' },
            effort: {
                type: 'string',
                enum: EFFORTS,
                description: 'How hard the model thinks. Defaults to the usual one.',
            },
            budgetUsd: {
                type: 'number',
                description: 'Optional cap on what one run may spend, in API-equivalent dollars '
                    + '(list price; not a bill on a Claude subscription). Past it the run is stopped '
                    + 'and the user notified.',
            },
        },
        required: ['prompt'],
    },
};

const WAKE_ME_UP = {
    name: 'wake_me_up',
    title: 'Wake me up later',
    description: [
        'Set a timer that resumes THIS session later, in this same conversation, with a',
        'message you write now. Unlike schedule_session, which starts a new session with',
        'none of your context, this brings you back. Use it to check on something slow',
        '(a CI run, a deploy, a long build) instead of polling or sleeping, or to carry',
        'on at a time the user named.',
        '',
        'Give `in` (a duration: "45m", "2h", "1h30m") or `at` (a local date and time,',
        'e.g. 2026-09-25T09:00, or a clock time like 17:30 for the next one), and',
        '`prompt`: the message you will be woken with — write it so that future you',
        'knows what to check and what to do next. It survives a bridge restart. If you',
        'are mid-turn when it fires it waits for the turn to end. The user sees it above',
        'the composer and can cancel it. Up to 3 at once per session.',
        '',
        'action "list" shows your pending wake-ups (including the one TGXCode sets',
        'itself after a usage-limit stop); action "cancel" cancels one by `id`, or all',
        'of them without one. After setting one, end your turn — do not wait for it.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['set', 'list', 'cancel'], description: 'Defaults to set.' },
            in: { type: 'string', description: 'How long from now, e.g. "45m", "2h", "1h30m". Give in or at.' },
            at: {
                type: 'string',
                description: 'When, in local time: 2026-09-25T09:00, or 17:30 / 5:30pm for the next such '
                    + 'time. Within 30 days.',
            },
            prompt: { type: 'string', description: 'The message this session is resumed with.' },
            reason: { type: 'string', description: 'One line on why, shown to the user beside it.' },
            id: { type: 'string', description: 'For cancel: the wake-up to cancel. Omit to cancel all.' },
        },
    },
};

const NOTIFY_USER = {
    name: 'notify_user',
    title: 'Notify the user',
    description: [
        'Send the user a loud notification on their phone and desktop. Use it ONLY when the',
        'user explicitly asked to be notified, told, pinged or alerted about something ("tell',
        'me when the training run finishes"). Never for progress, for ordinary completion of',
        'the work you were given, or to ask a question (ask in the conversation, or with',
        'report_to_orchestrator if you are a worker). It bypasses the user\'s other notification',
        'settings, so an unrequested one is an interruption they did not want. Send one per',
        'request: duplicates are refused and calls are rate-limited, so do not retry in a loop.',
        '',
        'Write `title` (up to 80 characters) and `message` (up to 200) for the user to read on a',
        'lock screen: what happened and the one number or fact they wanted, e.g. title "Training',
        'finished", message "run-42 done after 3h10m, val loss 0.231. Checkpoint in out/run-42.".',
        '',
        'Waiting for the thing to happen:',
        '  - A job that runs in the foreground of THIS turn (a blocking command): either call',
        '    with when "turn_end" before you start it, which fires when this turn ends however',
        '    it ends (even on an error), or call with when "now" after it returns. Not both: a',
        '    "now" call cancels a pending "turn_end" one.',
        '  - A long or background job (a training run, nohup, run_in_background, a deploy): start',
        '    it so that it leaves a log or exit marker, then call wake_me_up (e.g. in "30m") with',
        '    a prompt saying what to check, and end your turn. When woken, check: if it is done,',
        '    call notify_user with when "now"; if not, set another wake_me_up. Do not sleep or',
        '    poll in a loop for hours, and do not use "turn_end" for a background job, because',
        '    the turn ends long before the job does. schedule_session is the wrong tool here: it',
        '    starts a new session without your context.',
        '',
        'The result says where it was delivered (phone endpoints, open windows). Tell the user',
        'truthfully; if it says it reached nothing, say so.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            title: { type: 'string', description: 'Up to 80 characters.' },
            message: { type: 'string', description: 'Up to 200 characters.' },
            when: {
                type: 'string', enum: ['now', 'turn_end'],
                description: 'now (default), or turn_end: when this session\'s current turn ends.',
            },
            session_id: {
                type: 'string',
                description: 'The session it is about, which a tap opens. Defaults to this session; '
                    + 'an orchestrator may name one of its workers.',
            },
        },
        required: ['title', 'message'],
    },
};

const INSTALL_ON_PHONE = {
    name: 'install_on_phone',
    title: 'Install an APK on the user\'s phone',
    description: [
        'Install an Android APK you built on the user\'s phone, through the TGXCode app',
        'they have on it. Use this instead of `adb install` whenever the target is the',
        'user\'s own phone: it needs no USB, no wireless debugging and no pairing — the',
        'phone downloads the APK from TGXCode and installs it with Android\'s own',
        'installer. Wireless debugging keeps switching itself off; this does not depend',
        'on it, so do not ask the user to turn it on.',
        '',
        'Build first, then pass the path of the finished .apk (e.g.',
        'app/build/outputs/apk/debug/app-debug.apk). The file is copied when you call',
        'this, so rebuilding afterwards does not affect the install in flight.',
        '',
        'Waits up to 90 seconds for the phone and says what happened: installed, waiting',
        'on the user to tap Install on the phone, failed (with the reason), or not picked',
        'up yet — in which case it stays queued for 24 hours and installs when the app',
        'next connects. Do not call it again for the same build just because it is',
        'queued or waiting on the user.',
        '',
        'If it is still going when the wait ends, check on it later with',
        'phone_install_status rather than calling this again.',
        '',
        'Still use adb for an emulator, or when the user asks for adb explicitly.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            apk_path: {
                type: 'string',
                description: 'Path to the .apk on this machine. Relative paths are resolved '
                    + 'against your working directory.',
            },
            label: {
                type: 'string',
                description: 'What the user sees on the phone and the desktop, e.g. '
                    + '"Notes app — debug build with the sync fix". Defaults to the file name.',
            },
        },
        required: ['apk_path'],
    },
};

const PHONE_INSTALL_STATUS = {
    name: 'phone_install_status',
    title: 'Check on a phone install',
    description: [
        'Where an APK you handed to the phone with install_on_phone got to: queued,',
        'downloading (with progress), installing, waiting on the user, installed, failed',
        'or cancelled — and whether the phone has gone quiet on it. Defaults to the latest',
        'install this session filed. Use it instead of calling install_on_phone again.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            id: {
                type: 'string',
                description: 'The install id install_on_phone printed. Defaults to this session\'s latest.',
            },
        },
    },
};

const REQUEST_SECRET = {
    name: 'request_secret',
    title: 'Ask the user for a secret',
    description: [
        'Ask the user for a secret — an API key, a token, a password — by name. They type',
        'the value into a card in TGXCode; you never see it. Once it is set, write it as',
        '$NAME (or "${NAME}") in a Bash command and TGXCode puts the value into that',
        'command\'s environment, and replaces it with [secret:NAME] in what the command',
        'prints. Never echo, log or write a secret to a file, and never ask the user to',
        'paste one into the conversation. Waits until the user answers. If the secret is',
        'already set this returns at once. Secrets belong to the project (every worktree',
        'of a repository shares them).',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            name: { type: 'string', description: 'Upper-case letters, digits and _, e.g. STRIPE_TEST_KEY.' },
            why: { type: 'string', description: 'One sentence the user reads: what it is for, and where to find it.' },
        },
        required: ['name', 'why'],
    },
};

const CREATE_PROJECT = {
    name: 'create_project',
    title: 'Create a new project and start a session in it',
    description: [
        'ONLY when the user asked you, in this conversation, to create a new project, workspace',
        'or repository. Never on your own initiative, never to get a scratch directory, and never',
        'to start work in a folder that already has something in it (use suggest_session for that).',
        '',
        'Makes a new folder (parents too), runs `git init` on main and commits any seed files you',
        'pass, optionally creates a GitHub repository with gh (private unless the user said',
        'public) and pushes, then starts a new TGXCode session there with your prompt as its first',
        'message. The prompt can be a slash command or skill, e.g. "/teach photosynthesis".',
        '',
        'Nothing is made until the user approves a card showing the path, git, the GitHub repo and',
        'its visibility, the seed files and the session you will start. This call waits for that',
        'answer. A public repository is shown in red and can only be approved at their desk.',
        'If they deny it, say so and do not call again unless they ask you to.',
        '',
        'The path must be absolute or start with ~/, be new or an empty folder, and not be inside',
        'another git repository (pass allowNested only if the user asked for that). Mistakes come',
        'back as an error before the user sees anything, so fix and retry those.',
        '',
        'The new session runs in that folder, not here: put everything it needs in the prompt.',
        'Its permission mode defaults to yours and cannot be above it.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            path: { type: 'string', description: 'Where the project goes, e.g. "~/Projects/Teach/photosynthesis".' },
            prompt: {
                type: 'string',
                description: 'The new session\'s first message. A slash command or skill invocation is fine.',
            },
            git: { type: 'boolean', description: 'git init and commit the seed files. Default true.' },
            branch: { type: 'string', description: 'The first branch. Default "main".' },
            github: {
                type: 'object',
                description: 'Only if the user asked for a GitHub repository. Omit it for none.',
                properties: {
                    name: { type: 'string', description: 'Repository name. Defaults to the folder\'s name.' },
                    owner: { type: 'string', description: 'An organisation. Defaults to the logged-in account.' },
                    visibility: { type: 'string', enum: ['private', 'public'],
                        description: 'Default private. Public only if the user said public.' },
                    description: { type: 'string' },
                },
            },
            files: {
                type: 'array',
                maxItems: 20,
                description: 'Small seed files, e.g. a README.md or CLAUDE.md: at most 20, 16 KiB each, 64 KiB in all.',
                items: {
                    type: 'object',
                    properties: {
                        path: { type: 'string', description: 'Relative to the project, with /.' },
                        content: { type: 'string' },
                    },
                    required: ['path', 'content'],
                },
            },
            allowNested: { type: 'boolean', description: 'Allow a project inside another repository. Only if the user asked.' },
            runtime: { type: 'string', enum: RUNNABLE, description: `Default ${runtimes.DEFAULT}.` },
            model: { type: 'string', description: 'Model for the new session. Omit for the default.' },
            permissionMode: {
                type: 'string',
                enum: ['plan', 'manual', 'acceptEdits', 'auto', 'dontAsk'],
                description: 'The new session\'s mode. Defaults to yours; cannot be above yours.',
            },
            title: { type: 'string', description: 'A name for the new session in the rail.' },
        },
        required: ['path', 'prompt'],
    },
};

const LIST_SECRETS = {
    name: 'list_secrets',
    title: 'List this project\'s secrets',
    description: 'The names of the secrets set for this project, usable as $NAME in Bash. Never the values.',
    inputSchema: { type: 'object', properties: {} },
};

const GUIDE = {
    name: 'tgxcode_guide',
    title: 'Read the TGXCode guide',
    description: [
        'Read one section of the TGXCode guide: how the app around this session works',
        'and how to use what it offers — handoffs, suggested tasks, scheduling, phone',
        'installs, dev servers and more. The topics available to this session are',
        'listed at the end of the TGXCode part of your system prompt; call this with no',
        'topic to list them again.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            topic: { type: 'string', description: 'The topic id, e.g. "servers". Omit to list them.' },
        },
    },
};

// ---------------------------------------------------------------------------
// Orchestration — listed only to a session with a role. See
// bridge/orchestration.js for what each call does on the bridge side.
// ---------------------------------------------------------------------------

const WORKER_REF = { type: 'string', description: 'The worker\'s session id, from spawn_worker or list_workers.' };

/**
 * What spawn_worker's description says about models: the list every picker
 * offers (bridge/models.js), how to choose, and — when the orchestrator's
 * settings could be read at tools/list — whether the user has fixed it. A
 * setting changed later is not reflected until the next process; the spawn's
 * reply says when it overrode a choice, which is what keeps that honest.
 */
function modelHelp(settings) {
    const policy = (v, what) => {
        if (!settings) return null;
        return v && v !== 'choose'
            ? `The user has fixed every worker's ${what} to ${v}; passing another is overridden.`
            : `The ${what} is yours to choose per worker.`;
    };
    return [
        'Models you may pass as `model` (anything else is refused):',
        ...models.guideLines(),
        'Use a cheaper, faster model for mechanical work (renames, docs, small fixes) and',
        'the strongest for design-heavy, security-sensitive or tricky debugging work.',
        'Left out, the worker gets the default the user set, or the CLI\'s own.',
        ...[policy(settings && settings.workerModel, 'model'),
            policy(settings && settings.workerEffort, 'effort')].filter(Boolean),
    ];
}

function spawnWorkerTool(settings = null, runtime = null) {
    // An orchestrator on another runtime runs its workers there unless it says
    // otherwise, and that runtime's model ids are its own (Codex's `model/list`),
    // so the Claude enum would refuse every one of them before the bridge could
    // check it. The bridge checks either. `--session-from-call` is Codex's.
    const own = runtime || (SESSION_FROM_CALL ? 'codex' : null);
    const other = !!own && own !== runtimes.DEFAULT && runtimes.readable(own);
    const name = other ? runtimes.agentOf(own).name : null;
    return { ...SPAWN_WORKER,
        description: [SPAWN_WORKER.description, '', ...modelHelp(settings),
            ...(other ? ['', `You run on ${name}, so a worker does too unless you pass runtime: "${runtimes.DEFAULT}".`,
                `A ${name} worker's model is one of ${name}'s own ids (your brief lists them); the`,
                'Claude names above are for a Claude worker.'] : [])].join('\n'),
        inputSchema: { ...SPAWN_WORKER.inputSchema, properties: { ...SPAWN_WORKER.inputSchema.properties,
            model: other
                ? { type: 'string', description: 'Which model the worker runs: a Claude name above for a Claude '
                    + `worker, a ${name} id for a ${name} one. Left out, the default.` }
                : { type: 'string', enum: [...models.MODEL_IDS],
                    description: 'Which model the worker runs. See the list above.' },
            ...(other ? { effort: { type: 'string', description: 'How hard the worker thinks: low, medium '
                + 'or high, and more on some models.' } } : {}),
        } } };
}

const SPAWN_WORKER = {
    name: 'spawn_worker',
    title: 'Start a worker session',
    description: [
        'Start a worker: a new session that does one piece of the work and reports back',
        'to your inbox. By default it gets its own git worktree, so workers never edit',
        'the same checkout. If too many workers are already running it is queued and',
        'started when one finishes its turn — that is not an error.',
        '',
        'Write `prompt` for an agent with none of your context: what to do, which files,',
        'what done looks like, and whether to commit, push or open a pull request.',
        '',
        'To start a task the user handed you (an inbox item of kind task), pass its itemId',
        'as `task`. Its directory, model, effort, permission mode and test flag are used',
        'as the user chose them, and its account if they picked one; `prompt` is then optional — pass it only to add context,',
        'keeping the user\'s words.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            task: { type: 'string', description: 'The itemId of a task item from next_message.' },
            prompt: { type: 'string', description: 'The worker\'s first message. Self-contained. '
                + 'Required unless task is given.' },
            title: { type: 'string', description: 'A short name, shown in the rail.' },
            cwd: { type: 'string', description: 'Where to run. Defaults to your own directory.' },
            worktree: {
                description: 'true (the default setting) for a fresh worktree, false to run in cwd itself, '
                    + 'or a string to name the worktree.',
                anyOf: [{ type: 'boolean' }, { type: 'string' }],
            },
            permissionMode: {
                type: 'string', enum: ['plan', 'auto', 'acceptEdits', 'dontAsk'],
                description: 'Defaults to auto. plan makes the worker send you a plan to approve '
                    + 'with answer_worker before it changes anything.',
            },
            model: { type: 'string' },
            effort: { type: 'string', enum: EFFORTS, description: 'How hard the worker thinks.' },
            runtime: {
                type: 'string', enum: RUNNABLE,
                description: `Which agent the worker runs on: ${runtimes.orList(RUNNABLE
                    .map(n => `${n} (${runtimes.agentOf(n).product})`))}. `
                    + 'Defaults to the one you run on. A task keeps the user\'s pick.',
            },
            account: {
                type: 'string',
                description: 'Which account the worker runs on, by name or id from get_usage. Left out, '
                    + 'your own (on the other provider, its default). It has to be an account of the '
                    + 'worker\'s runtime. The user may have fixed this to your account, which the result says.',
            },
            codeMode: {
                type: 'boolean',
                description: 'Start a Claude worker in Claude Code\'s experimental Code Mode, where it '
                    + 'writes JavaScript that calls its tools. Kept for the life of the worker; needs a '
                    + '5.5 model or later. The user\'s setting decides how much of this is yours: by '
                    + 'default Code Mode is off unless you pass true, but it may be on unless you pass '
                    + 'false, always on or off whatever you pass, or yours to choose — in which case you '
                    + 'MUST pass true or false on every Claude worker and a spawn without it is '
                    + 'refused. Your brief says which; the result says what happened. A Codex worker '
                    + 'ignores it.',
            },
            budget: {
                type: 'object',
                description: 'Optional spending cap. The bridge stops the worker and tells you when it is '
                    + 'spent. {usd} in API-equivalent dollars for a Claude worker (list price, not a '
                    + 'bill on a subscription), {tokens} for a Codex worker. The user\'s worker budget '
                    + 'setting still applies: you can ask for less, never more.',
                properties: { usd: { type: 'number' }, tokens: { type: 'integer' } },
            },
        },
    },
};

const LIST_WORKERS = {
    name: 'list_workers',
    title: 'List your workers',
    description: 'Your workers: state (idle, busy, stopped), what each is waiting on, its worktree, '
        + 'and any spawns still queued.',
    inputSchema: { type: 'object', properties: {} },
};

const NEXT_MESSAGE = {
    name: 'next_message',
    title: 'Read your inbox',
    description: [
        'Take items from your inbox, most urgent first: plans, permission prompts and',
        'questions a worker is blocked on come before updates and turn reports. Each',
        'item is marked read once returned. Items with an itemId and a kind of plan,',
        'permission or ask are answered with answer_worker.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: { max: { type: 'integer', description: 'How many to take. Defaults to 1.' } },
    },
};

const SEND_TO_WORKER = {
    name: 'send_to_worker',
    title: 'Message a worker',
    description: 'Send a worker instructions or an answer to its question. If it is mid-turn it '
        + 'reads this at its next step; if idle, this starts its next turn. Pass task (an itemId '
        + 'of kind task) to fold a task the user handed you into this worker; with no text, the '
        + 'task\'s prompt is sent.',
    inputSchema: {
        type: 'object',
        properties: {
            worker: WORKER_REF, text: { type: 'string' },
            task: { type: 'string', description: 'The itemId of a task item from next_message.' },
        },
        required: ['worker'],
    },
};

const ANSWER_WORKER = {
    name: 'answer_worker',
    title: 'Answer a worker\'s plan, question or permission prompt',
    description: [
        'Answer an inbox item of kind plan, permission or ask. The worker is blocked',
        'until somebody does.',
        '',
        '  plan        allow approves it (the worker leaves plan mode); deny sends it back',
        '              with `feedback` to plan against.',
        '  permission  allow lets the tool call run; allow-always also allows that tool for',
        '              the rest of the worker\'s session; deny refuses it.',
        '  ask         allow with `answers`, keyed by each question\'s exact text; deny to',
        '              dismiss it and let the worker use its own judgement.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            itemId: { type: 'string', description: 'The inbox item, from next_message.' },
            decision: { type: 'string', enum: ['allow', 'allow-always', 'deny'] },
            feedback: { type: 'string', description: 'For a plan: what to change, or a note on approval.' },
            answers: { type: 'object', description: 'For an ask: {"<question text>": "<chosen label>"}.' },
            mode: {
                type: 'string', enum: ['auto', 'acceptEdits', 'manual', 'dontAsk', 'plan'],
                description: 'For an approved plan: the mode to continue in. Defaults to auto.',
            },
        },
        required: ['itemId', 'decision'],
    },
};

const READ_WORKER = {
    name: 'read_worker',
    title: 'Read a worker\'s transcript',
    description: [
        'See what a worker has been doing, cheapest first:',
        '  digest  where it stands, its last message, todo list, files edited, diff stat.',
        '  tail    the last `turns` turns as conversation, one line per tool call.',
        '  full    the whole transcript the same way, 40k characters a page; pass the',
        '          `next` offset it prints to read on.',
        '  ask     have the worker summarise itself; the answer arrives in your inbox.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            worker: WORKER_REF,
            mode: { type: 'string', enum: ['digest', 'tail', 'full', 'ask'] },
            turns: { type: 'integer', description: 'For tail. Defaults to 3.' },
            offset: { type: 'integer', description: 'For full.' },
        },
        required: ['worker'],
    },
};

const STOP_WORKER = {
    name: 'stop_worker',
    title: 'Stop a worker\'s turn',
    description: 'End the turn a worker is running. It stays open and can be messaged again.',
    inputSchema: {
        type: 'object',
        properties: { worker: WORKER_REF, hard: { type: 'boolean', description: 'Kill the process.' } },
        required: ['worker'],
    },
};

const CLOSE_WORKER = {
    name: 'close_worker',
    title: 'Close a worker',
    description: 'Finish with a worker: stops it if running, stops it counting against the limit, '
        + 'and archives it. Its worktree and branch are left alone.',
    inputSchema: { type: 'object', properties: { worker: WORKER_REF }, required: ['worker'] },
};

const GET_USAGE = {
    name: 'get_usage',
    title: 'Check quota usage',
    description: 'What each account has used of its windows (five-hour, weekly), as percentages, and '
        + 'the cutoff at which TGXCode stops this orchestrator and its workers. With more than one '
        + 'account it lists them all, by the names spawn_worker takes.',
    inputSchema: { type: 'object', properties: {} },
};

const SET_AUTO_RESUME = {
    name: 'set_auto_resume',
    title: 'Carry on after a usage stop, or not',
    description: [
        'Turn this orchestrator\'s own auto-resume on or off. On: after the usage cutoff',
        'stops you and your workers, you are woken a minute after the window that tripped',
        'it resets. Off: everything waits for the user to press Resume. Takes effect now,',
        'including while already paused. It changes this orchestrator only, not the user\'s',
        'default for new ones. The user sees that you changed it, and why, and their next',
        'toggle on the page overrides yours.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            on: { type: 'boolean' },
            reason: { type: 'string', description: 'Why, for the user (up to 200 characters).' },
        },
        required: ['on'],
    },
};

const SET_SUMMARY = {
    name: 'set_summary',
    title: 'Update your brief for the user',
    description: [
        'Replace your brief, which the orchestrator page shows the user: `text` is one or two',
        'short paragraphs on what is done, what is in flight and what is waiting on them (up',
        'to 1500 characters). It is rendered as Markdown (bold, italic, `code`, links, lists,',
        'headings, fenced code), as are `goal` and each decision\'s question; keep it light.',
        'The other fields are drawn as structure, and each is optional:',
        'leave one out to keep it as it was, pass null or [] to clear it.',
        '',
        '`decisions` is every question you need the user to answer. Put them here rather than',
        'asking in prose: the page lists them where the user cannot miss them. The answer',
        'comes back as a message starting "Re: <question>"; once you have acted on it, leave',
        'that question out of the next call.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            text: { type: 'string' },
            goal: { type: ['string', 'null'], description: 'The overall task, in one line (up to 200 characters).' },
            decisions: {
                type: ['array', 'null'],
                maxItems: 6,
                description: 'Open questions for the user, as plain strings or objects.',
                items: {
                    anyOf: [
                        { type: 'string' },
                        {
                            type: 'object',
                            properties: {
                                text: { type: 'string', description: 'The question, up to 400 characters.' },
                                options: { type: 'array', items: { type: 'string' }, maxItems: 4,
                                    description: 'Short answers the user can pick with one click.' },
                                worker: { type: 'string', description: 'The worker id it is about, if one.' },
                            },
                            required: ['text'],
                        },
                    ],
                },
            },
            mergeOrder: {
                type: ['array', 'null'],
                items: { type: 'integer' },
                maxItems: 30,
                description: 'Pull request numbers in the order they should be merged.',
            },
        },
        required: ['text'],
    },
};

const MOVE_SESSION = {
    name: 'move_session',
    title: 'Move yourself to another directory',
    description: [
        'Move this orchestrator session to another working directory. Use it when the user',
        'asks you to change your working directory, or when you notice you are stuck in a',
        'worktree you only `cd`-ed into: a `cd` does not outlast the call, and TGXCode',
        'otherwise keeps starting you wherever your transcript last recorded you.',
        'The move happens when this turn ends: your process is replaced by one resumed in',
        '`cwd`, with this conversation intact, and anything sent to you meanwhile is',
        'delivered there. Calling it again replaces the pending move. Nothing is copied or',
        'deleted, and the directory you leave is left as it is.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            cwd: { type: 'string', description: 'Absolute path of the directory to move to (`~` allowed).' },
        },
        required: ['cwd'],
    },
};

const REPORT = {
    name: 'report_to_orchestrator',
    title: 'Report to your orchestrator',
    description: [
        'File something in your orchestrator\'s inbox. It reads its inbox when it is',
        'ready, not immediately.',
        '  question  you are blocked on a decision. End your turn after asking; the answer',
        '            arrives as a message.',
        '  update    progress worth knowing before your turn ends.',
        '  done      the work is finished: what you did and where it is (branch, PR).',
        'Your final message each turn is forwarded anyway, so do not repeat it here.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            kind: { type: 'string', enum: ['question', 'update', 'done'] },
            text: { type: 'string' },
        },
        required: ['kind', 'text'],
    },
};

// The browser preview, for an agent that has been asked to use it. Only listed
// with `--preview`; the tools that then drive the page are the `preview` server's
// (bridge/preview-mcp.js), and this is how a page gets there for them to drive.
// The window decides whether it opens at once (a local page, or a site the user
// approved) or asks the user first; see app/preview-grants.js.
const OPEN_IN_PREVIEW = {
    name: 'open_in_preview',
    title: 'Open a page in the user\'s preview',
    description: [
        'Open a URL in the browser preview inside the user\'s TGXCode window, or bring it to',
        'the front if it is already open, so the `preview` server\'s browser_* tools can drive',
        'it while the user watches.',
        '',
        'Each page on a site gets a tab of its own, so several forms can be open at once. The',
        'browser_* tools stay on the tab they were on: use browser_tabs to list the tabs and',
        'select another. A page that is already open is shown as it is, not loaded again. A',
        'local port has one tab, and another path on it navigates that tab.',
        '',
        'Use the preview only when the user asks you to use it, or for an interactive check',
        'they want to watch. It is the user\'s screen, not a test browser: for your own',
        'testing use a headless browser instead.',
        '',
        'Local pages (localhost, 127.0.0.1) open at once. Any other site needs the user\'s',
        'approval, asked in the preview; this waits up to a minute for the answer. If they',
        'have not answered by then the prompt stays open and the page opens by itself when',
        'they allow it — call this again later to see the outcome, rather than retrying.',
    ].join('\n'),
    inputSchema: {
        type: 'object',
        properties: {
            url: { type: 'string', description: 'An http or https URL.' },
        },
        required: ['url'],
    },
};

async function callOpenInPreview(id, args) {
    const url = typeof args.url === 'string' ? args.url.trim() : '';
    if (!url) return toolError(id, 'Pass the url to open.');
    const r = await api('POST', '/api/preview/open', { url, sessionId: SESSION_ID });
    if (r.error) return toolError(id, r.error);
    const b = r.body || {};
    if (r.ok && b.ok) {
        const moved = b.url && b.url !== url && b.url !== `${url}/` ? ` It is now at ${b.url}.` : '';
        return say(id, `Opened ${url} in the user's preview.${moved} Drive it with the preview server's `
            + 'browser_* tools — take a browser_snapshot first, and if other pages are open, select this one with '
            + 'browser_tabs before that. The user sees every click.');
    }
    // Still being asked is not a failure, and must not read like one: an agent
    // told "error" retries, and retrying is exactly what the answer says not to do.
    if (b.outcome === 'waiting') return say(id, b.error || 'Waiting for the user to answer.');
    return toolError(id, msgOf(r));
}

const ORCHESTRATOR_TOOLS = [SPAWN_WORKER, LIST_WORKERS, NEXT_MESSAGE, SEND_TO_WORKER, ANSWER_WORKER,
    READ_WORKER, STOP_WORKER, CLOSE_WORKER, GET_USAGE, SET_AUTO_RESUME, SET_SUMMARY, MOVE_SESSION];

const TOOLS = [GUIDE, SUGGEST, LIST, MESSAGE, FIND_TASKS, START_TASK, SET_TASK_STATUS, SCHEDULE,
    WAKE_ME_UP, NOTIFY_USER, INSTALL_ON_PHONE, PHONE_INSTALL_STATUS, REQUEST_SECRET, LIST_SECRETS, CREATE_PROJECT,
    ...(ROLE === 'orchestrator' ? ORCHESTRATOR_TOOLS : []),
    ...(ROLE === 'worker' ? [REPORT] : []),
    ...(PREVIEW ? [OPEN_IN_PREVIEW] : [])];

/**
 * TOOLS, with spawn_worker's description finished from this orchestrator's
 * settings. Read once per tools/list, which `claude` asks for at start; a
 * bridge that cannot be reached leaves the policy unsaid rather than wrong.
 */
async function toolsList() {
    if (ROLE !== 'orchestrator') return TOOLS;
    let settings = null;
    let runtime = null;
    const who = SESSION_ID || PROVISIONAL;
    if (who) {
        const r = await api('GET', `/api/sessions/${encodeURIComponent(who)}/orchestrator`);
        if (r.ok && r.body && r.body.settings) settings = r.body.settings;
        if (r.ok && r.body && typeof r.body.runtime === 'string') runtime = r.body.runtime;
    }
    return TOOLS.map(t => (t === SPAWN_WORKER ? spawnWorkerTool(settings, runtime) : t));
}

// What comes back to the model after a suggestion. It says the offer was made
// and, more usefully, says not to go and do it — an agent told only "ok"
// reasonably concludes it should now start the work itself, which is the
// opposite of suggesting it.
const ACCEPTED =
    'Recorded. This is now offered to the user in TGXCode as a follow-up '
    + 'they can start in one click. Do not start it yourself, and do not do the '
    + 'work now — mention it in your reply and move on.';

// ---------------------------------------------------------------------------
// Wire
// ---------------------------------------------------------------------------

function reply(id, result) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function fail(id, code, message) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

/** Text back to the model. */
function say(id, body) {
    return reply(id, { content: [{ type: 'text', text: body }] });
}

/**
 * Refused as a tool error rather than a JSON-RPC one, so the model reads it as
 * "that call was wrong" and can fix it, instead of as a transport failure it can
 * do nothing about.
 */
function toolError(id, body) {
    return reply(id, { isError: true, content: [{ type: 'text', text: body }] });
}

/** What the bridge said went wrong. Its refusals are already written to be read. */
function msgOf(r) {
    if (r.body && typeof r.body.error === 'string') return r.body.error;
    return `TGXCode answered ${r.status || 'nothing'}`;
}

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

// Tasks this process filed, by ref. A task filed a few seconds ago is not in the
// index yet — the rescan is debounced — so checking a blocker against the bridge
// alone would warn about the one this session filed on its previous call.
const filedHere = new Set();

/**
 * Filing never refuses over `blockedBy`. The call is in the transcript whatever
 * this answers, and the board is built from the call, so a refusal would only
 * lie about the card not existing. It warns instead, while the agent can still
 * file a corrected one. See bridge/task-deps.js.
 */
async function callSuggest(id, args, meta) {
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (!prompt) {
        return toolError(id,
            'prompt is required — write the first message the new session should get.');
    }
    // Claude Code names the call it is making in `_meta`; Codex does not.
    const toolUseId = meta && typeof meta['claudecode/toolUseId'] === 'string'
        ? meta['claudecode/toolUseId'] : null;
    const ref = SESSION_ID && toolUseId ? `${SESSION_ID}:${toolUseId}` : null;
    if (ref) filedHere.add(ref);

    const lines = [ACCEPTED];
    lines.push(ref
        ? `task: ${ref} — name it in a later task's blockedBy to make that one wait for this.`
        : 'To name this task in a later task\'s blockedBy, find its ref with find_tasks '
            + 'session: "self".');

    const refs = taskDeps.cleanBlockedBy(args.blockedBy)
        .map(r => taskDeps.resolveRef(r, SESSION_ID));
    const unknown = await unknownTasks(refs.filter(r => r && !filedHere.has(r)));
    if (unknown.length) {
        lines.push(`Warning: no task answers to ${unknown.join(', ')}, so this one will wait `
            + 'until somebody starts it anyway. If that was a mistake, dismiss this task with '
            + 'set_task_status and file it again with the right refs from find_tasks.');
    }
    if (refs.includes(ref)) {
        lines.push('Warning: this task names itself in blockedBy, so it can never become ready.');
    }
    return say(id, lines.join('\n'));
}

/** The refs, of those given, that no task the bridge knows answers to. */
async function unknownTasks(refs) {
    if (!refs.length) return [];
    const out = [];
    const bySession = new Map();
    for (const r of refs) {
        const t = parseTaskRef(r);
        if (!t) { out.push(r); continue; }
        if (!bySession.has(t.sessionId)) bySession.set(t.sessionId, []);
        bySession.get(t.sessionId).push(t);
    }
    for (const [sessionId, wanted] of bySession) {
        const r = await api('GET', `/api/suggestions?session=${encodeURIComponent(sessionId)}`);
        // Cannot tell — say nothing rather than warn about what may be fine.
        if (!r.ok) continue;
        const ids = new Set(((r.body && r.body.suggestions) || []).map(t => t.id));
        for (const t of wanted) if (!ids.has(t.toolUseId)) out.push(`${t.sessionId}:${t.toolUseId}`);
    }
    return out;
}

async function callList(id, args) {
    const params = new URLSearchParams();
    if (typeof args.query === 'string' && args.query.trim()) params.set('q', args.query.trim());
    if (typeof args.project === 'string' && args.project.trim()) {
        params.set('project', args.project.trim());
    }
    const limit = Number(args.limit);
    params.set('limit', String(limit > 0 ? Math.min(Math.floor(limit), 200) : 30));
    // So the list can mark this session, which is the one row the model must not
    // pick. Cheaper than a refusal it has to read and try again after.
    if (SESSION_ID) params.set('from', SESSION_ID);

    const r = await api('GET', `/api/sessions/addressable?${params}`);
    if (r.error) return toolError(id, r.error);
    if (!r.ok) return toolError(id, msgOf(r));

    const rows = (r.body && r.body.sessions) || [];
    if (!rows.length) return say(id, 'No sessions matched.');

    // Rendered rather than handed over as JSON: the model has to *pick* one, and
    // a line per session with the id under it reads better for that than a
    // nested object it has to walk.
    const lines = rows.map((s) => {
        const head = [s.title || '(untitled)', `[${s.state}]`];
        if (s.branch) head.push(s.branch);
        else if (s.projectName) head.push(s.projectName);
        if (s.self) head.push('— this session, you cannot message yourself');
        return `${head.join('  ')}\n    ${s.cwd || ''}\n    sessionId: ${s.sessionId}`;
    });
    const head = `${rows.length} session${rows.length === 1 ? '' : 's'}`;
    return say(id, `${head}, most recently active first:\n\n${lines.join('\n\n')}`);
}

async function callMessage(id, args) {
    const target = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
    const body = typeof args.text === 'string' ? args.text.trim() : '';
    if (!target) {
        return toolError(id,
            'sessionId is required — use list_sessions to find the session you mean.');
    }
    if (!body) {
        return toolError(id, 'text is required — write what the other session needs to know.');
    }

    const r = await api('POST', `/api/sessions/${encodeURIComponent(target)}/handoff`, {
        from: SESSION_ID,
        text: body,
        title: typeof args.title === 'string' ? args.title.trim() : null,
        // Passed through as given: the route validates it and answers a bad one
        // with a sentence, and bypassPermissions is refused there, with a report,
        // rather than here with a schema error.
        ...(typeof args.permissionMode === 'string' && args.permissionMode.trim()
            ? { permissionMode: args.permissionMode.trim() } : {}),
    });
    if (r.error) return toolError(id, r.error);
    // Every refusal the route makes is written for a model to read, so it goes
    // through verbatim rather than wrapped in a second sentence.
    if (!r.ok) return toolError(id, msgOf(r));

    const woke = !!(r.body && r.body.woke);
    const queued = !!(r.body && r.body.queued);
    const how = woke
        ? 'That session had no process, so it was resumed and your message is its first turn.'
        : queued
            ? 'That session is mid-turn, so your message is queued behind what it is doing.'
            : 'That session picked your message up as its next turn.';
    // Which mode it runs in, and why — the user's setting, your choice, or the
    // cap. Written by the bridge (bridge/handoff-mode.js), so it is said as is.
    const mode = (r.body && r.body.mode) || null;
    const capped = mode && (mode.reason === 'cap-sender' || mode.reason === 'cap-bypass');
    const then = mode && mode.after === 'plan'
        ? 'It will come back with a plan for the user rather than a finished change.'
        : 'It decides what to do with it, and asks the user where a decision is theirs.';
    return say(id, [
        `Delivered. ${how}`,
        mode ? `${mode.note}${capped ? ' The mode you asked for was not applied.' : ''}` : '',
        then,
        'Do not send again, and do not do the work yourself — say in your',
        'reply that you handed it over, and move on.',
    ].filter(Boolean).join(' '));
}

/** `<sessionId>:<toolUseId>` → the two halves, or null. */
function parseTaskRef(ref) {
    const s = typeof ref === 'string' ? ref.trim() : '';
    const i = s.indexOf(':');
    if (i <= 0 || i === s.length - 1) return null;
    return { sessionId: s.slice(0, i), toolUseId: s.slice(i + 1) };
}

const SHORT_PROMPT = 400;

function renderTask(t, { full }) {
    const where = t.session && (t.session.title || t.session.projectName);
    const lines = [`${t.title || '(untitled)'}  [${t.status}]`, `    task: ${t.sessionId}:${t.id}`];
    if (where) lines.push(`    filed by: ${where} (${t.sessionId})`);
    if (t.startedId) {
        lines.push(`    started in: ${t.startedId}${t.via === 'subagent' ? ' (as a subagent)' : ''}`);
    }
    if (t.note) lines.push(`    note: ${t.note}`);
    if (t.cwd) lines.push(`    cwd: ${t.cwd}`);
    if (t.why) lines.push(`    why: ${t.why}`);
    if (t.cycle) lines.push(`    broken: dependency cycle ${t.cycle.join(' → ')} → ${t.cycle[0]}`);
    const waiting = (t.blockers || []).filter(b => b.status !== 'completed');
    if (waiting.length) {
        lines.push('    waiting on:', ...waiting.map(b => (b.status === 'missing'
            ? `      ${b.task} — no task answers to this`
            : `      ${b.title || '(untitled)'} [${b.status}] ${b.task}`)));
    } else if ((t.blockers || []).length && t.status === 'open') {
        lines.push(`    ready: all ${t.blockers.length} blocker${t.blockers.length === 1 ? '' : 's'} completed`);
    }
    if ((t.acceptance || []).length) {
        lines.push('    acceptance:', ...t.acceptance.map(a => `      - ${a}`));
    }
    const prompt = String(t.prompt || '');
    const shown = full || prompt.length <= SHORT_PROMPT
        ? prompt
        : `${prompt.slice(0, SHORT_PROMPT)}… (shortened — pass full: true, or narrow the search)`;
    lines.push('    prompt:', ...shown.split('\n').map(l => `      ${l}`));
    return lines.join('\n');
}

async function callFindTasks(id, args) {
    const params = new URLSearchParams();
    if (typeof args.query === 'string' && args.query.trim()) params.set('q', args.query.trim());
    if (typeof args.session === 'string' && args.session.trim()) {
        const s = args.session.trim();
        if (s === 'self' && !SESSION_ID) {
            return toolError(id, 'this session does not know its own id, so "self" cannot be used');
        }
        params.set('session', s === 'self' ? SESSION_ID : s);
    }
    if (typeof args.project === 'string' && args.project.trim()) {
        params.set('project', args.project.trim());
    }
    const status = Array.isArray(args.status)
        ? args.status.filter(v => typeof v === 'string' && v.trim())
        : (typeof args.status === 'string' && args.status.trim() ? [args.status.trim()] : []);
    if (args.ready === true) params.set('ready', '1');
    else if (status.length) params.set('status', status.join(','));
    const limit = Number(args.limit);
    params.set('limit', String(limit > 0 ? Math.min(Math.floor(limit), 200) : 50));

    const r = await api('GET', `/api/suggestions?${params}`);
    if (r.error) return toolError(id, r.error);
    if (!r.ok) return toolError(id, msgOf(r));

    // The bridge answers newest first, for a board. Reversed here because a set
    // of tasks is usually filed in the order it should be built.
    const rows = ((r.body && r.body.suggestions) || []).slice().reverse();
    if (!rows.length) {
        return say(id, r.body && r.body.ready === false
            ? 'No tasks matched yet — TGXCode is still reading transcripts. Try again shortly.'
            : args.ready === true
                ? 'No task is ready: nothing open has all of its blockers completed.'
                : 'No tasks matched.');
    }
    const full = !!args.full || rows.length <= 3;
    const head = `${rows.length} task${rows.length === 1 ? '' : 's'}, oldest first:`;
    return say(id, `${head}\n\n${rows.map(t => renderTask(t, { full })).join('\n\n')}`);
}

function taskRoute(ref) {
    return `/api/sessions/${encodeURIComponent(ref.sessionId)}`
        + `/suggestions/${encodeURIComponent(ref.toolUseId)}`;
}

async function callStartTask(id, args) {
    const ref = parseTaskRef(args.task);
    if (!ref) return toolError(id, `task must look like <sessionId>:<toolUseId>. ${TASK_REF_HELP}`);
    const as = args.as;
    if (as !== 'session' && as !== 'subagent') {
        return toolError(id, 'as must be "session" or "subagent"');
    }
    const extra = typeof args.extra === 'string' ? args.extra.trim() : '';
    const mode = typeof args.permissionMode === 'string' ? args.permissionMode : null;
    if (mode && !AGENT_MODES.includes(mode)) {
        return toolError(id, `permissionMode must be one of ${AGENT_MODES.join(', ')}`);
    }

    if (as === 'session') {
        const r = await api('POST', `/api/suggestions/${encodeURIComponent(ref.sessionId)}/`
            + `${encodeURIComponent(ref.toolUseId)}/start`, {
            extra: extra || null,
            permissionMode: mode,
            cwd: typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : null,
            from: SESSION_ID,
            ...(args.force === true ? { force: true } : {}),
        });
        if (r.error) return toolError(id, r.error);
        if (!r.ok) return toolError(id, msgOf(r));
        return say(id, [
            `Started as session ${r.body.sessionId}, in ${mode || 'plan'} mode.`,
            'It runs on its own; the task is marked started. When its work is done, mark it',
            'completed with set_task_status. Do not do the work yourself as well.',
        ].join(' '));
    }

    // As a subagent: find it, claim it, hand the prompt back. The claim is
    // `ifOpen`, so a second run racing this one is refused rather than both
    // going ahead.
    if (!SESSION_ID) {
        return toolError(id, 'this session does not know its own id, so it cannot claim a task');
    }
    const found = await api('GET', `/api/suggestions?session=${encodeURIComponent(ref.sessionId)}`);
    if (found.error) return toolError(id, found.error);
    if (!found.ok) return toolError(id, msgOf(found));
    const task = ((found.body && found.body.suggestions) || []).find(t => t.id === ref.toolUseId);
    if (!task) return toolError(id, 'no such task — check the ref with find_tasks');
    if (task.status !== 'open') {
        return toolError(id, `that task is already ${task.status}`
            + (task.startedId ? ` (session ${task.startedId})` : ''));
    }
    // The bridge refuses this claim too; asked here first so the answer names
    // the blockers without a write being attempted.
    if (task.blocked && args.force !== true) return toolError(id, taskDeps.blockedWords(task));
    const claim = await api('POST', taskRoute(ref), {
        status: 'started', startedId: SESSION_ID, via: 'subagent', ifOpen: true,
        ...(args.force === true ? { force: true } : {}),
    });
    if (claim.error) return toolError(id, claim.error);
    if (!claim.ok) return toolError(id, msgOf(claim));

    const prompt = taskDeps.taskPrompt(task, extra);
    return say(id, [
        `Claimed "${task.title || 'task'}" for this session; it is marked started.`,
        'Run it now with your Agent tool, giving it exactly the prompt below. When it is',
        `done, call set_task_status with task "${ref.sessionId}:${ref.toolUseId}", status`,
        '"completed" and a note saying where the work is. If you decide not to run it after',
        'all, set it back to "open" so it is offered again.',
        task.cwd ? `The task was filed for ${task.cwd}.` : '',
        '',
        '--- prompt ---',
        prompt,
    ].join('\n'));
}

async function callSetTaskStatus(id, args) {
    const ref = parseTaskRef(args.task);
    if (!ref) return toolError(id, `task must look like <sessionId>:<toolUseId>. ${TASK_REF_HELP}`);
    const status = args.status;
    if (!['completed', 'dismissed', 'open'].includes(status)) {
        return toolError(id, 'status must be "completed", "dismissed" or "open"');
    }
    const r = await api('POST', taskRoute(ref), {
        // `open` is the absence of a decision, which the route spells as null.
        status: status === 'open' ? null : status,
        note: typeof args.note === 'string' ? args.note : null,
    });
    if (r.error) return toolError(id, r.error);
    if (!r.ok) return toolError(id, msgOf(r));
    return say(id, status === 'open'
        ? 'The task is open again and offered to the user.'
        : `Marked ${status}.`);
}

async function callSchedule(id, args) {
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (!prompt) {
        return toolError(id, 'prompt is required — write the message the session starts with.');
    }
    const at = typeof args.at === 'string' && args.at.trim() ? args.at.trim() : null;
    const cron = typeof args.cron === 'string' && args.cron.trim() ? args.cron.trim() : null;
    if (!at && !cron) return toolError(id, 'give at (a date and time) or cron');
    if (at && cron) return toolError(id, 'give at or cron, not both');
    const mode = typeof args.permissionMode === 'string' ? args.permissionMode : 'auto';
    if (!AGENT_MODES.includes(mode)) {
        return toolError(id, `permissionMode must be one of ${AGENT_MODES.join(', ')}`);
    }

    const r = await api('POST', '/api/schedules', {
        prompt,
        at,
        cron,
        title: typeof args.title === 'string' && args.title.trim() ? args.title.trim() : null,
        cwd: typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : null,
        model: typeof args.model === 'string' && args.model.trim() ? args.model.trim() : null,
        effort: EFFORTS.includes(args.effort) ? args.effort : null,
        permissionMode: mode,
        from: SESSION_ID,
        ...(Number.isFinite(args.budgetUsd) ? { budget: { usd: args.budgetUsd } } : {}),
    });
    if (r.error) return toolError(id, r.error);
    if (!r.ok) return toolError(id, msgOf(r));

    const row = (r.body && r.body.schedule) || {};
    const next = row.nextRunAt ? new Date(row.nextRunAt).toString() : 'never';
    const lines = [
        `Scheduled: ${row.title || prompt.split('\n')[0]}`,
        `    id: ${row.id}`,
        `    when: ${row.cronText || row.cron}`,
        `    next run: ${next}`,
        `    runs in: ${row.cwd}, ${row.permissionMode} mode${row.test ? ', test only' : ''}`,
    ];
    if (row.budget && row.budget.usd) lines.push(`    budget: $${row.budget.usd} API-equivalent per run`);
    if (SESSION_ID) lines.push(`    made by this session: ${SESSION_ID}`);
    lines.push('', 'The user can see and change it in the Schedules panel. '
        + 'Tell them it is set, and when.');
    return say(id, lines.join('\n'));
}

/** "Thu 3:05 PM (in 45m)" — a wake-up's time, as the model reads it back. */
function wakeWhen(ms) {
    const mins = Math.max(1, Math.round((ms - Date.now()) / 60_000));
    const span = mins < 90 ? `${mins}m` : mins < 48 * 60 ? `${Math.round(mins / 6) / 10}h` : `${Math.round(mins / 1440)}d`;
    return `${new Date(ms).toString().replace(/:\d\d GMT.*$/, '')} (in ${span})`;
}

function wakeLine(w) {
    const what = w.kind === 'limit' ? 'after the usage limit (set by TGXCode)' : clip(w.text, 100);
    return `- ${w.id}: ${wakeWhen(w.at)} — ${what}${w.reason && w.kind !== 'limit' ? ` [${w.reason}]` : ''}`;
}

function clip(text, n) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

async function callWakeMeUp(id, args) {
    if (!SESSION_ID) return toolError(id, 'this session does not know its own id, so it cannot be woken');
    const route = `/api/sessions/${encodeURIComponent(SESSION_ID)}/wake`;
    const action = args.action || 'set';

    if (action === 'list') {
        const r = await api('GET', route);
        if (r.error) return toolError(id, r.error);
        if (!r.ok) return toolError(id, msgOf(r));
        const ws = (r.body && r.body.wakes) || [];
        if (!ws.length) return say(id, 'No wake-ups pending for this session.');
        return say(id, [`${ws.length} pending:`, ...ws.map(wakeLine)].join('\n'));
    }

    if (action === 'cancel') {
        const one = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : null;
        const r = await api('DELETE', one ? `${route}/${encodeURIComponent(one)}` : route);
        if (r.error) return toolError(id, r.error);
        if (!r.ok) return toolError(id, msgOf(r));
        const n = (r.body && r.body.cancelled) || 0;
        return say(id, n ? `Cancelled ${n} wake-up${n === 1 ? '' : 's'}.` : 'There was nothing to cancel.');
    }

    if (action !== 'set') return toolError(id, 'action must be set, list or cancel');
    const r = await api('POST', route, {
        in: typeof args.in === 'string' ? args.in : undefined,
        at: typeof args.at === 'string' ? args.at : undefined,
        prompt: args.prompt,
        reason: typeof args.reason === 'string' ? args.reason : undefined,
    });
    if (r.error) return toolError(id, r.error);
    if (!r.ok) return toolError(id, msgOf(r));
    const w = (r.body && r.body.wake) || {};
    return say(id, [
        `Wake-up set for ${wakeWhen(w.at)}.`,
        `    id: ${w.id}`,
        `    resumes in: ${w.permissionMode} mode`,
        '',
        'The user can see and cancel it above the composer. End your turn now; you will be '
            + 'resumed with your prompt then.',
    ].join('\n'));
}

/**
 * Where a requested notification went, in words the agent can repeat to the
 * user. `push` is endpoints it was sent to (not confirmed received), `windows`
 * open TGXCode windows that show requested notifications.
 */
function deliveredText(d) {
    const push = (d && d.push) || 0;
    const windows = (d && d.windows) || 0;
    const parts = [];
    if (push) parts.push(`${push} phone push endpoint${push === 1 ? '' : 's'}`);
    if (windows) parts.push(`${windows} open TGXCode window${windows === 1 ? '' : 's'}`);
    return parts.join(' and ');
}

async function callNotifyUser(id, args) {
    const sessionId = typeof args.session_id === 'string' && args.session_id.trim()
        ? args.session_id.trim() : SESSION_ID;
    if (!sessionId) return toolError(id, 'this session does not know its own id; pass session_id');
    const when = args.when == null || args.when === 'now' ? 'now'
        : args.when === 'turn_end' || args.when === 'turn-end' ? 'turn-end' : null;
    if (!when) return toolError(id, 'when must be "now" or "turn_end"');
    const r = await api('POST', '/api/notify/requested', {
        sessionId, title: args.title, message: args.message, when,
    });
    if (r.error) return toolError(id, r.error);
    if (!r.ok) {
        const b = r.body || {};
        if (r.status === 409) return toolError(id, `${msgOf(r)}. It was not sent again; do not retry.`);
        if (r.status === 429) {
            const mins = Math.ceil((Number(b.retryAfterMs) || 60_000) / 60_000);
            return toolError(id, `${msgOf(r)}. Not sent. The next one is allowed in about ${mins} min; `
                + 'send it then only if the user still needs it.');
        }
        return toolError(id, msgOf(r));
    }
    const b = r.body || {};
    if (b.armed) {
        const windows = (b.delivered && b.delivered.windows) || 0;
        return say(id, [
            `Armed: "${b.armed.title}" will be sent when this session's current turn ends, however it ends.`,
            b.replaced ? 'It replaces the one that was armed before.' : null,
            'Do not also call notify_user with when "now" at the end, unless you mean to send it early '
                + '(that cancels this one).',
            windows ? null : 'No TGXCode window currently shows requested notifications; it will still '
                + 'go to any phone push endpoint and to History.',
        ].filter(Boolean).join('\n'));
    }
    const where = deliveredText(b.delivered);
    if (!where) {
        return say(id, [
            'Filed in TGXCode\'s History, but it reached nothing else: no phone push endpoint took it '
                + '(none is registered, or requested pushes are off) and no open TGXCode window shows '
                + 'requested notifications.',
            'Tell the user plainly that the notification could not be delivered, in your reply.',
        ].join(' '));
    }
    return say(id, `Sent to ${where}${b.disarmed ? ' (and the turn-end one that was armed is cancelled)' : ''}. `
        + 'Also filed in History.');
}

// How long install_on_phone waits for the phone, and how often it looks. The
// variables are for the test, which has no minute and a half to spare.
const PHONE_WAIT_MS = Number(process.env.TGXCODE_PHONE_INSTALL_WAIT_MS) || 90_000;
const PHONE_POLL_MS = Number(process.env.TGXCODE_PHONE_INSTALL_POLL_MS) || 1_500;

/** The states worth stopping the wait for: done, or the next move is a person's. */
const PHONE_SETTLED = new Set(['installed', 'failed', 'needs_action', 'cancelled']);

/** "3m", "40s": how long ago an epoch-ms stamp was. */
function agoText(ms) {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.round(s / 60)}m`;
    return `${Math.round(s / 3600)}h`;
}

/** " (1.2 of 4.0 MB)" while a download has reported progress, else "". */
function progressText(p) {
    if (!p || !(p.total > 0)) return '';
    const mb = (n) => (n / 1024 / 1024).toFixed(1);
    return ` (${Math.round((p.bytes / p.total) * 100)}%, ${mb(p.bytes)} of ${mb(p.total)} MB)`;
}

/**
 * What the model reads about where an install got to. `waited` is true at the
 * end of install_on_phone's wait, where "still going" means "after 90s"; from
 * phone_install_status it means "as of now".
 */
function phoneOutcome(rec, { waited = true } = {}) {
    const what = rec.packageName
        ? `${rec.packageName}${rec.versionName ? ` ${rec.versionName}` : ''}`
        : rec.label || rec.fileName;
    const said = rec.message ? ` The phone said: ${rec.message}` : '';
    switch (rec.state) {
    case 'installed':
        return `Installed ${what} on the phone.`;
    case 'needs_action':
        return `Waiting on the phone: the user has to tap Install on the TGXCode notification `
            + `or prompt (Android asks the first time an app is installed through TGXCode, and `
            + `on some updates).${said} Tell the user; it finishes on its own once they tap it, `
            + 'so do not call this again.';
    case 'cancelled':
        return `The install of ${what} was cancelled.${said}`;
    case 'failed': {
        const why = rec.message || 'no reason given';
        // INSTALL_FAILED_UPDATE_INCOMPATIBLE and friends: the copy on the phone was
        // signed with another key, and Android will not update across that.
        const signature = /signature|incompatible|conflict/i.test(why)
            ? ' The phone has a copy signed with a different key, so Android will not update '
                + 'it in place: the user has to uninstall the existing app on the phone (which '
                + 'loses its data) and then you can call install_on_phone again.'
            : '';
        return `The phone could not install ${what}: ${why}.${signature}`;
    }
    case 'pending': {
        // "Phone stopped responding; queued again", after a release.
        const again = rec.message ? ` (${rec.message})` : '';
        const lead = waited
            ? 'No phone picked it up within 90s'
            : `Queued for the phone for ${agoText(rec.createdAt)}, not picked up yet${again}`;
        return `${lead} — it stays queued for 24 hours and installs when the TGXCode app next `
            + 'connects. Tell the user; do not call install_on_phone again for the same build.';
    }
    default: {
        const doing = `${rec.state.replace('_', ' ')}${rec.state === 'downloading' ? progressText(rec.progress) : ''}`;
        if (rec.stalled) {
            return `Stalled: the phone claimed ${what} (${doing}) but has not reported for `
                + `${agoText(rec.updatedAt)}. TGXCode puts it back in the queue after 3 minutes of `
                + 'silence and gives up after 3 tries; the user can also press Retry in TGXCode\'s '
                + 'phone installs panel. Tell the user the phone seems to have stopped — the '
                + 'TGXCode app may have been closed or lost its connection.';
        }
        return `The phone is still working on ${what} (${doing})${waited ? ' after 90s' : ''}. `
            + `It carries on without you; check again with phone_install_status, and the result `
            + 'shows in TGXCode.';
    }
    }
}

async function callInstallOnPhone(id, args) {
    const given = typeof args.apk_path === 'string' ? args.apk_path.trim() : '';
    if (!given) return toolError(id, 'apk_path is required — the .apk you built.');
    const r = await api('POST', '/api/phone-installs', {
        path: path.resolve(given),
        label: typeof args.label === 'string' && args.label.trim() ? args.label.trim() : null,
        sessionId: SESSION_ID,
    });
    if (r.error) return toolError(id, r.error);
    if (!r.ok) return toolError(id, msgOf(r));

    let rec = r.body;
    const until = Date.now() + PHONE_WAIT_MS;
    while (!PHONE_SETTLED.has(rec.state) && Date.now() < until) {
        await new Promise(res => setTimeout(res, PHONE_POLL_MS));
        const g = await api('GET', `/api/phone-installs/${encodeURIComponent(rec.id)}`);
        // A failed poll is not the install failing; the next one may land.
        if (g.ok && g.body) rec = g.body;
    }
    return say(id, `${phoneOutcome(rec)}\n    install id: ${rec.id}`);
}

async function callPhoneInstallStatus(id, args) {
    const want = typeof args.id === 'string' ? args.id.trim() : '';
    let rec;
    if (want) {
        const r = await api('GET', `/api/phone-installs/${encodeURIComponent(want)}`);
        if (r.error) return toolError(id, r.error);
        if (r.status === 404) return toolError(id, `No phone install with id ${want}.`);
        if (!r.ok) return toolError(id, msgOf(r));
        rec = r.body;
    } else {
        const r = await api('GET', '/api/phone-installs');
        if (r.error) return toolError(id, r.error);
        if (!r.ok) return toolError(id, msgOf(r));
        // Newest first, so the first of ours is the latest.
        rec = ((r.body && r.body.installs) || []).find(x => SESSION_ID && x.sessionId === SESSION_ID);
        if (!rec) {
            return toolError(id, 'This session has not filed a phone install recently. Pass the id '
                + 'install_on_phone printed, or call install_on_phone to file one.');
        }
    }
    const lines = [phoneOutcome(rec, { waited: false }), `    install id: ${rec.id}`,
        `    label: ${rec.label}`, `    filed: ${agoText(rec.createdAt)} ago`,
        `    last update: ${agoText(rec.updatedAt)} ago`];
    if (rec.attempts) lines.push(`    attempts: ${rec.attempts}`);
    return say(id, lines.join('\n'));
}

/**
 * A section of the agent brief, composed by the bridge for this directory and
 * role — so what is switched off now is refused now, whatever the listing this
 * process was started with said.
 */
async function callGuide(id, args) {
    const q = new URLSearchParams({ cwd: process.cwd() });
    if (ROLE) q.set('role', ROLE);
    // So a Code Mode session reads the sections written for it.
    if (SESSION_ID) q.set('session', SESSION_ID);
    if (typeof args.topic === 'string' && args.topic.trim()) q.set('topic', args.topic.trim());
    const r = await api('GET', `/api/brief/guide?${q}`);
    if (r.error) return toolError(id, r.error);
    if (!r.ok || !r.body) return toolError(id, msgOf(r));
    return r.body.ok ? say(id, r.body.text) : toolError(id, r.body.text);
}

// ---------------------------------------------------------------------------
// Orchestration calls
// ---------------------------------------------------------------------------

const orchRoute = (sub) => `/api/sessions/${encodeURIComponent(SESSION_ID)}/orchestrator${sub ? `/${sub}` : ''}`;

async function orchCall(id, method, sub, body) {
    if (!SESSION_ID) return { failed: toolError(id, 'this session does not know its own id') };
    const r = await api(method, orchRoute(sub), body);
    if (r.error) return { failed: toolError(id, r.error) };
    if (!r.ok) return { failed: toolError(id, msgOf(r)) };
    return { body: r.body || {} };
}

/** A time the bridge reported, in seconds or milliseconds, as "4m ago". */
function ago(t) {
    const ms = t < 1e12 ? t * 1000 : t;
    const s = Math.round((Date.now() - ms) / 1000);
    return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
}

async function callSpawnWorker(id, args) {
    const { failed, body } = await orchCall(id, 'POST', 'spawn', {
        task: args.task,
        prompt: args.prompt, title: args.title, cwd: args.cwd, worktree: args.worktree,
        permissionMode: args.permissionMode, model: args.model, effort: args.effort,
        runtime: args.runtime, account: args.account, budget: args.budget,
        ...(typeof args.codeMode === 'boolean' ? { codeMode: args.codeMode } : {}),
    });
    if (failed) return failed;
    const runsAt = `${body.runtime && body.runtime !== runtimes.DEFAULT
        ? `on ${runtimes.readable(body.runtime) ? runtimes.agentOf(body.runtime).name : body.runtime}, ` : ''}${modelLine(body)}${accountPart(body.account)}`;
    const cm = body.codeMode && body.codeMode.text ? [`    ${body.codeMode.text}`] : [];
    if (body.queued) {
        return say(id, [`Queued: ${body.running} of ${body.maxRunning} workers are already running, so `
            + `this one (position ${body.position}) starts when one finishes its turn. Nothing to do now.`,
        `    ${runsAt}`, ...overrideLines(body), ...cm].join('\n'));
    }
    return say(id, [
        `Started worker "${body.title}".`,
        `    worker: ${body.sessionId}`,
        `    runs in: ${body.cwd}${body.worktree ? ` (worktree, branch ${body.worktree.branch})` : ''}`,
        `    ${runsAt}`,
        ...overrideLines(body),
        ...cm,
        'Its reports will arrive in your inbox. End your turn when you have nothing else to do.',
    ].join('\n'));
}

/** "model: haiku (yours), effort: default" — from a spawn reply or a worker row. */
function modelLine(b) {
    const why = { user: 'the user\'s pick', fixed: 'fixed by the user', orchestrator: 'yours',
        default: 'the default setting', inherit: null };
    const one = (v, src) => {
        const w = src ? why[src] : null;
        return `${v || 'default'}${w ? ` (${w})` : ''}`;
    };
    const src = b.modelSource || {};
    return `model: ${one(b.model, src.model)}, effort: ${one(b.effort, src.effort)}`;
}

/** Said when a fixed setting replaced what was asked for, so the choice is not assumed to have held. */
function overrideLines(b) {
    const o = b.overridden || {};
    return ['model', 'effort'].filter(k => o[k]).map(k => `    NOTE: you asked for ${k} ${o[k]}, but the `
        + `user has fixed every worker's ${k} to ${b[k]}, so it runs at ${b[k]}.`)
        .concat(b.account && b.account.overridden ? [`    NOTE: you asked for account ${b.account.overridden}, but the user `
            + `has fixed every worker to your own account, so it runs on ${b.account.label}.`] : []);
}

/** ", account: Work (yours)", or nothing where there is one account to be on. */
function accountPart(a) {
    if (!a || a.only) return '';
    const why = { user: 'the user\'s pick', fixed: 'fixed by the user', orchestrator: 'your choice' }[a.source];
    return `, account: ${a.label}${why ? ` (${why})` : ''}`;
}

async function callListWorkers(id) {
    const { failed, body } = await orchCall(id, 'GET', 'workers');
    if (failed) return failed;
    const on = (w) => (body.accounts || []).find(a => a.id === w.account && !a.only);
    const rows = (body.workers || []).filter(w => !w.closedAt);
    const lines = rows.map(w => [
        `${w.title || '(untitled)'}  [${w.state}${w.pending ? `, waiting on a ${w.pending}` : ''}]`,
        `    worker: ${w.id}`,
        `    in: ${w.cwd}${w.worktree ? ` (branch ${w.worktree.branch})` : ''}`,
        `    ${modelLine(w)}${on(w) ? `, account: ${on(w).label}` : ''}`,
    ].join('\n'));
    const head = [`${rows.length} open worker${rows.length === 1 ? '' : 's'}, `
        + `at most ${body.maxRunning} running at once.`];
    if (body.paused) head.push(`PAUSED: ${body.paused.reason}`);
    const spawns = body.pendingSpawns || [];
    const starting = spawns.filter(q => q.starting);
    const queued = spawns.length - starting.length;
    if (queued) head.push(`${queued} spawn(s) queued.`);
    if (starting.length) {
        head.push(`${starting.length} starting (its worktree is being made): `
            + `${starting.map(q => `"${q.title || 'untitled'}"`).join(', ')}.`);
    }
    return say(id, `${head.join(' ')}\n\n${lines.join('\n\n')}`.trim());
}

function renderItem(i) {
    if (i.kind === 'task' && i.task) return renderTaskItem(i);
    const lines = [`[${i.kind}] from worker ${i.workerId || '(TGXCode)'} — ${ago(i.at)}`];
    if (i.requestId) lines.push(`    itemId: ${i.id}  (answer with answer_worker)`);
    lines.push(...String(i.text || '').split('\n').map(l => `    ${l}`));
    return lines.join('\n');
}

/**
 * A task the user handed over: where it came from, the settings that will carry
 * over, and the whole prompt — the item's `text` is capped, `task.prompt` is not.
 */
function renderTaskItem(i) {
    const t = i.task;
    const o = t.origin || {};
    const from = o.from === 'draft' ? `from your draft${o.title ? ` "${o.title}"` : ''}`
        : `from the Start dialog${o.title ? ` ("${o.title}")` : ''}`;
    const settings = [
        `cwd ${t.cwd}`, `model ${t.model || 'inherit'}`, t.effort ? `effort ${t.effort}` : null,
        `mode ${t.permissionMode}`,
        t.account ? `account ${t.account}` : null,
        t.worktree ? `worktree ${t.worktree.name}${t.worktree.base ? ` from ${t.worktree.base}` : ''}` : null,
        t.test ? 'test session' : null,
    ].filter(Boolean).join(', ');
    return [
        `[task] from the user — ${from} — ${ago(i.at)}`,
        `    itemId: ${i.id}  (start it with spawn_worker task: ${i.id})`,
        `    settings: ${settings}`,
        ...String(t.prompt || i.text || '').split('\n').map(l => `    ${l}`),
    ].join('\n');
}

async function callNextMessage(id, args) {
    const { failed, body } = await orchCall(id, 'POST', 'next', {
        max: Number.isInteger(args.max) ? args.max : 1,
    });
    if (failed) return failed;
    const items = body.items || [];
    if (!items.length) {
        return say(id, 'Your inbox is empty. End your turn; you will be told when something arrives.');
    }
    const tail = body.left ? `\n\n${body.left} more waiting.` : '\n\nInbox now empty.';
    return say(id, items.map(renderItem).join('\n\n') + tail);
}

async function callSendToWorker(id, args) {
    const { failed, body } = await orchCall(id, 'POST', 'send', {
        worker: args.worker, text: args.text, task: args.task,
    });
    if (failed) return failed;
    return say(id, body.queued
        ? 'Sent. The worker is mid-turn and will read it at its next step.'
        : 'Sent. The worker is working on it.');
}

async function callAnswerWorker(id, args) {
    const { failed } = await orchCall(id, 'POST', 'answer', {
        itemId: args.itemId, decision: args.decision, feedback: args.feedback,
        answers: args.answers, mode: args.mode,
    });
    if (failed) return failed;
    return say(id, `Answered (${args.decision}). The worker carries on.`);
}

async function callReadWorker(id, args) {
    const { failed, body } = await orchCall(id, 'POST', 'read', {
        worker: args.worker, mode: args.mode || 'digest', turns: args.turns, offset: args.offset,
    });
    if (failed) return failed;
    let text = body.text || '';
    if (body.next != null) {
        text += `\n\n— page ends; pass offset ${body.next} to read on (${body.total} characters in all).`;
    }
    return say(id, text);
}

async function callStopWorker(id, args) {
    const { failed, body } = await orchCall(id, 'POST', 'stop', { worker: args.worker, hard: !!args.hard });
    if (failed) return failed;
    return say(id, body.how ? `Stopped (${body.how}).` : 'It had no process running.');
}

async function callCloseWorker(id, args) {
    const { failed, body } = await orchCall(id, 'POST', 'close', { worker: args.worker });
    if (failed) return failed;
    return say(id, `Closed and archived.${body.worktree ? ` Its worktree is still at ${body.worktree.path}.` : ''}`);
}

async function callGetUsage(id) {
    const { failed, body } = await orchCall(id, 'GET', 'usage');
    if (failed) return failed;
    const line = (w) => {
        const pct = typeof w.usedPercent === 'number' ? `${Math.round(w.usedPercent)}% used` : 'unknown';
        const at = w.usedPercentAt ? ` (as of ${ago(w.usedPercentAt)})` : '';
        const reset = w.resetsAt
            ? `, resets ${new Date(w.resetsAt < 1e12 ? w.resetsAt * 1000 : w.resetsAt).toLocaleString()}` : '';
        return `${w.label || w.type}: ${pct}${at}${reset}`;
    };
    // Grouped by account once a provider has two; a bridge from before has no list.
    const all = body.accounts || [];
    const lines = all.some(a => all.some(b => b !== a && b.runtime === a.runtime))
        ? all.flatMap(a => [`${a.label} (${runtimes.agentOf(a.runtime).name}${a.plan ? ` ${a.plan}` : ''}${[a.own && 'yours',
            a.isDefault && 'the default', a.inUse && !a.own && 'in use by a worker'].filter(Boolean).map(t => `, ${t}`).join('')}), id ${a.id}:`,
        ...(a.signedIn === false ? ['  signed out, so nothing can run on it']
            : a.windows.length ? a.windows.map(w => `  ${line(w)}`) : ['  no usage reading yet'])])
            .concat(body.workerAccounts === 'own' ? 'The user has fixed every worker to your own account.' : [],
                'The cutoff counts the accounts you and your open workers run on.')
        : (body.windows || []).map(line);
    if (!lines.length) lines.push('No usage reading yet.');
    const c = body.cutoff;
    // A bridge from before `runtimes` existed watched Claude's windows alone.
    const rts = Array.isArray(body.runtimes) ? body.runtimes : ['claude'];
    const claude = rts.includes('claude');
    if (c && !c.enabled) lines.push('Cutoff: off.');
    else if (!claude) lines.push('Claude\'s windows: not watched — nothing here runs on Claude.');
    else if (c && c.window === 'all') {
        const each = Object.entries(c.limits || {}).filter(([, v]) => v != null)
            .map(([w, v]) => `${w} ${v}%`);
        lines.push(`Cutoff: everything stops when any of these is passed — ${each.join(', ') || 'none set'}.`);
    } else if (c) lines.push(`Cutoff: everything stops at ${c.percent}% of ${c.window}.`);
    if (c && c.enabled && (rts.includes('codex') || (body.windows || []).some(w => String(w.type).startsWith('codex:')))) {
        lines.push(c.codexPercent == null ? 'Codex windows: no cutoff.'
            : `Codex windows: everything stops at ${c.codexPercent}% of any of them.`);
    }
    if (c && c.enabled) {
        lines.push(c.autoResume
            ? 'After a stop, you are woken a minute after the window resets.'
            : 'After a stop, everything waits for the user to resume it.');
        lines.push(`${autoResumeWho(c.autoResumeBy)} set_auto_resume changes it.`);
    }
    if (body.paused) {
        lines.push(`PAUSED: ${body.paused.reason}${body.paused.resumeAt
            ? ` — carries on at ${new Date(body.paused.resumeAt).toLocaleString()}` : ''}`);
    }
    return say(id, lines.join('\n'));
}

/** Who set auto-resume, as a sentence for `get_usage`. */
function autoResumeWho(by) {
    if (!by) return 'That is the default this orchestrator started with.';
    const who = by.by === 'agent' ? 'you' : 'the user';
    return `Set by ${who}${by.at ? ` ${ago(by.at)}` : ''}${by.reason ? ` (${by.reason})` : ''}.`;
}

async function callSetAutoResume(id, args) {
    if (typeof args.on !== 'boolean') return toolError(id, '`on` must be true or false');
    const body = { settings: { usageStop: { autoResume: args.on } }, by: 'agent' };
    if (typeof args.reason === 'string' && args.reason.trim()) body.reason = args.reason.trim();
    const { failed, body: o } = await orchCall(id, 'PUT', '', body);
    if (failed) return failed;
    const u = (o.settings && o.settings.usageStop) || {};
    let text = `Auto-resume ${u.autoResume ? 'on' : 'off'}.`;
    if (o.paused) {
        text += o.paused.resumeAt
            ? ` You are paused; you will be woken at ${new Date(o.paused.resumeAt).toLocaleString()}.`
            : ' You are paused, and stay paused until the user resumes.';
    } else if (u.enabled === false) {
        text += ' The usage cutoff itself is off, so nothing stops you to begin with.';
    } else {
        text += u.autoResume
            ? ' If the usage cutoff stops you, you will be woken a minute after the window resets.'
            : ' If the usage cutoff stops you, everything waits for the user to resume it.';
    }
    return say(id, `${text} The user can see you changed it.`);
}

async function callSetSummary(id, args) {
    const body = { text: args.text };
    // Only what was passed: a field left out keeps what the brief had.
    for (const k of ['goal', 'decisions', 'mergeOrder']) if (k in args) body[k] = args[k];
    const { failed } = await orchCall(id, 'POST', 'summary', body);
    if (failed) return failed;
    return say(id, 'Summary updated.');
}

async function callMoveSession(id, args) {
    if (typeof args.cwd !== 'string' || !args.cwd.trim()) return toolError(id, '`cwd` must be a directory path');
    const { failed, body } = await orchCall(id, 'POST', 'move', { cwd: args.cwd.trim() });
    if (failed) return failed;
    if (body.queued) return say(id, `Will move to ${body.queued.cwd} when this turn ends.`);
    if (body.cancelled) return say(id, `You already run in ${args.cwd.trim()}; the pending move was cancelled.`);
    return say(id, `Moved to ${body.moved && body.moved.to}. Your next turn runs there.`);
}

async function callReport(id, args) {
    if (!SESSION_ID) return toolError(id, 'this session does not know its own id');
    const r = await api('POST', `/api/sessions/${encodeURIComponent(SESSION_ID)}/report`,
        { kind: args.kind, text: args.text });
    if (r.error) return toolError(id, r.error);
    if (!r.ok) return toolError(id, msgOf(r));
    return say(id, args.kind === 'question'
        ? 'Filed. End your turn now; the answer will arrive as a message.'
        : 'Filed in your orchestrator\'s inbox.');
}

// The secrets tools — bridge/secrets.js. Neither result can carry a value: the
// bridge never sends one on these routes.
const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const SECRET_RETRY_MS = 90_000;
/** The other way to use one, when this session may drive the preview. */
const inPreview = (what) => (PREVIEW ? ` To type ${what} into a page in the preview, use the preview server's browser_fill_secret.` : '');

async function callRequestSecret(id, args) {
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    if (!SECRET_NAME.test(name)) {
        return toolError(id, 'name must be upper-case letters, digits and _, starting with a letter, e.g. TEST_KEY');
    }
    if (!SESSION_ID) return toolError(id, 'this session does not know its own id');
    const body = { sessionId: SESSION_ID, name, why: String(args.why || '').slice(0, 500), cwd: process.cwd() };
    // Held open until the user answers. A bridge that restarts drops it, and the
    // ask is raised again on the next one — the sudo helper's rule, for its reason.
    const started = Date.now();
    let r;
    for (;;) {
        r = await api('POST', '/api/secrets/ask', body);
        if (r.status !== 0 || Date.now() - started > SECRET_RETRY_MS) break;
        await new Promise(res => setTimeout(res, 2000));
    }
    if (r.error) return toolError(id, r.error);
    if (!r.ok) return toolError(id, msgOf(r));
    const b = r.body || {};
    if (b.saved) {
        return say(id, `${name} is ${b.existed ? 'already ' : ''}set. Use it as $${name} in a Bash command; `
            + 'its value is put into that command\'s environment and redacted from its output. '
            + 'Do not echo it or write it to a file.' + inPreview(name));
    }
    return say(id, `The user did not provide ${name} (${b.reason || 'denied'}). Do not ask again `
        + 'unless they say to; tell them what it was needed for.');
}

// create_project — bridge/projects.js. Held open until the card is answered, and
// raised again on the next bridge if this one goes: request_secret's rule.
const PROJECT_RETRY_MS = 90_000;
const PROJECT_FIELDS = ['path', 'prompt', 'git', 'branch', 'github', 'files', 'allowNested',
    'runtime', 'model', 'permissionMode', 'title'];

/** The steps `create` reported, one line each. */
function stepLines(steps) {
    return (steps || []).map(s => `  ${s.ok ? (s.skipped ? '-' : '✓') : '✗'} ${s.step}${s.detail ? `: ${s.detail}` : ''}`);
}

async function callCreateProject(id, args) {
    if (!SESSION_ID) return toolError(id, 'this session does not know its own id');
    const body = { sessionId: SESSION_ID };
    for (const k of PROJECT_FIELDS) if (args[k] !== undefined) body[k] = args[k];
    if (typeof body.path !== 'string' || !body.path.trim()) return toolError(id, 'path is required, e.g. "~/Projects/Teach/photosynthesis"');
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) return toolError(id, 'prompt is required: the new session\'s first message');
    const started = Date.now();
    let r;
    for (;;) {
        r = await api('POST', '/api/projects/ask', body);
        if (r.status !== 0 || Date.now() - started > PROJECT_RETRY_MS) break;
        await new Promise(res => setTimeout(res, 2000));
    }
    if (r.error) return toolError(id, r.error);
    if (!r.ok) return toolError(id, msgOf(r));
    const b = r.body || {};
    if (b.denied) {
        return say(id, `The user did not approve the project (${b.reason || 'denied'}). Nothing was created. `
            + 'Do not ask again unless they say to.');
    }
    const lines = [b.ok
        ? `Created ${b.path}${b.auto ? ' (no card: it is under a folder the user set to skip it)' : ''}.`
        : `The project at ${b.path} was only partly made — tell the user what failed:`];
    lines.push(...stepLines(b.steps));
    if (b.repo) lines.push(`GitHub: ${b.repo.url} (${b.repo.visibility})`);
    if (b.sessionId) {
        lines.push(`New session: ${b.sessionId}. It runs there on its own; do not do its work here. `
            + 'message_session reaches it if the user wants you to hand it something.');
    }
    return b.ok ? say(id, lines.join('\n')) : toolError(id, lines.join('\n'));
}

async function callListSecrets(id) {
    const r = await api('GET', `/api/secrets?cwd=${encodeURIComponent(process.cwd())}`);
    if (r.error) return toolError(id, r.error);
    if (!r.ok) return toolError(id, msgOf(r));
    const names = ((r.body && r.body.secrets) || []).map(s => s.name);
    return say(id, names.length
        ? `Secrets set for this project: ${names.join(', ')}. Use one as $NAME in a Bash command.${inPreview('one')}`
        : 'No secrets are set for this project. Ask for one with request_secret.');
}

const ROLE_CALLS = {
    orchestrator: {
        spawn_worker: callSpawnWorker, list_workers: callListWorkers, next_message: callNextMessage,
        send_to_worker: callSendToWorker, answer_worker: callAnswerWorker, read_worker: callReadWorker,
        stop_worker: callStopWorker, close_worker: callCloseWorker, get_usage: callGetUsage,
        set_auto_resume: callSetAutoResume, set_summary: callSetSummary, move_session: callMoveSession,
    },
    worker: { report_to_orchestrator: callReport },
};

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

async function handle(msg) {
    const { id, method, params } = msg;
    // A notification has no id and takes no response — `notifications/initialized`
    // is the one that actually arrives. Answering it would be a protocol error.
    if (id === undefined || id === null) return;

    if (method === 'initialize') {
        const asked = params && params.protocolVersion;
        return reply(id, {
            protocolVersion: SPOKEN.has(asked) ? asked : PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: 'tgxcode', version: '1.0.0' },
        });
    }

    if (method === 'tools/list') return reply(id, { tools: await toolsList() });

    if (method === 'tools/call') {
        const meta = params && params._meta;
        if (SESSION_FROM_CALL && meta && typeof meta.threadId === 'string' && meta.threadId) {
            SESSION_ID = meta.threadId;
        }
        const name = params && params.name;
        const args = (params && params.arguments) || {};
        if (name === 'tgxcode_guide') return callGuide(id, args);
        if (name === 'suggest_session') return callSuggest(id, args, meta);
        if (name === 'list_sessions') return callList(id, args);
        if (name === 'message_session') return callMessage(id, args);
        if (name === 'find_tasks') return callFindTasks(id, args);
        if (name === 'start_task') return callStartTask(id, args);
        if (name === 'set_task_status') return callSetTaskStatus(id, args);
        if (name === 'schedule_session') return callSchedule(id, args);
        if (name === 'wake_me_up') return callWakeMeUp(id, args);
        if (name === 'notify_user') return callNotifyUser(id, args);
        if (name === 'install_on_phone') return callInstallOnPhone(id, args);
        if (name === 'phone_install_status') return callPhoneInstallStatus(id, args);
        if (name === 'request_secret') return callRequestSecret(id, args);
        if (name === 'list_secrets') return callListSecrets(id, args);
        if (name === 'create_project') return callCreateProject(id, args);
        if (name === 'open_in_preview' && PREVIEW) return callOpenInPreview(id, args);
        const roleCall = ROLE && ROLE_CALLS[ROLE] && ROLE_CALLS[ROLE][name];
        if (roleCall) return roleCall(id, args);
        return toolError(id, `unknown tool: ${name}`);
    }

    // -32601 is JSON-RPC's "method not found". Anything else this client asks
    // for is something we genuinely do not implement, and saying so is better
    // than a silence it has to time out on.
    return fail(id, -32601, `unknown method: ${method}`);
}

const rl = readline.createInterface({ input: process.stdin });

rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
        msg = JSON.parse(line);
    } catch {
        // No id to answer with, so there is nowhere to send an error. Dropping
        // it is what the spec asks for.
        return;
    }
    // Two of the three tools do I/O, so a call can still be in flight when the
    // next line arrives. Nothing here is ordered against anything else — every
    // reply carries its own id — so they are simply left to overlap.
    Promise.resolve()
        .then(() => handle(msg))
        .catch((err) => {
            if (msg && msg.id != null) fail(msg.id, -32603, String((err && err.message) || err));
        });
});

// The CLI closes our stdin when the session ends. Exiting on that rather than
// lingering keeps one of these from outliving the process that started it.
rl.on('close', () => process.exit(0));
