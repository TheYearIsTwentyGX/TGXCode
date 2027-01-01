// The sessions rail, drawn with Preact.
//
// **Why Preact, and why here first.** renderRail() used to empty #rail and build
// every card and row again, and it runs on every `sessions-changed` broadcast —
// several times a minute on a busy machine. A click whose mousedown and mouseup
// straddled a rebuild never fired, because the button pressed was no longer in the
// document; hover went with the node, so a row's hover-only buttons blinked; the
// `breathe` on a running row started over; focus and the ⋮ menu's anchor were
// lost. The fixes piled up as patchers that edited rows in place to avoid the
// rebuild. Keyed reconciliation is the general answer to all of them: a render
// diffs against the last one, a row that did not change keeps its node, and a
// re-sort moves nodes rather than making new ones.
//
// **What is vendored.** `vendor/preact.js` is htm 3.1.1's `preact/standalone.module.js`
// — htm and Preact 10 in one ~13KB ESM file, imported normally like xterm.js (it
// ends in an `export{…}`; it is not the UMD shape diff2html needs a <script> for).
// The bundle carries no version string: htm 3.1.1 was built against `preact@^10.2.0`
// and published 2022-04-26, so it is some 10.x no newer than 10.7.1. It contains no
// eval, so the `default-src 'self'` CSP is satisfied. Licences in
// `vendor/LICENSE.preact` (htm is Apache-2.0, Preact MIT).
//
// **How it is written.** No JSX and no build step — `html\`…\`` tagged templates,
// which htm turns into `h()` calls at runtime. State is not in Preact: it stays in
// app.js's `state`, and `drawRail()` is a plain synchronous render of it, so the
// callers of renderRail() did not change. The row and card builders are ordinary
// functions returning vnodes rather than components, because none of them holds
// state of its own; what matters is the `key` on each root — `sessionId` on a row,
// the group key on a card.
//
// **What it does not fix.** Electron 31 is Chromium 126, which has no
// `Element.moveBefore`, so a row that genuinely changes position is moved with
// insertBefore — and a focused element that moves loses focus. Rows that stay put
// keep it, which is nearly all of them nearly all of the time.
//
// Markup and class names are exactly what the imperative version built, so
// web/styles.css did not change.
//
// This imports from app.js, which imports this — safe because nothing here reads
// an app.js binding at module top level, only when a function is called.

import { html, render } from './vendor/preact.js';
import { state } from './state.js';
import { dom } from './dom.js';
import { can } from './capabilities.js';
import { BOOT_PREFS } from './boot.js';
import { ago, clip, hhmm, hourOpts } from './format.js';
import { ICON, PR_ICON } from './icons.js';
import {
    projectColor,
    elsewhere, awayWords, prWords, prUnknownWhy, inProjectCard, groupKeyOf, rankOf,
    setFlags, askDelete, showSnoozeMenu, snoozeWords, settledWords, startRename, cancelRename, commitRename, toggleGroup, onRailDragStart, onRailDragEnd,
    showProjMenu, closeProjMenu, showStripMenu, renderRail,
} from './app.js';
import { openSession } from './transcript/conversation.js';
import { stalledBadge, StopButton } from './boards/parts.js';
import { flipAll } from './motion.js';
import { allShut } from './rail-nav.js';
import { openAttempts } from './attempts.js';
import { isUnread } from './attention.js';
import { isActivity } from './layout.js';
import { tempWords } from './temp-chat.js';

/**
 * Draw the rail into #rail. Called only by renderRail() in app.js, which paints
 * what lives outside the rail around it.
 *
 * @returns {number} how many sessions are finished, for the Hide finished button
 */
export function drawRail() {
    drawn.length = 0;
    const { tree, finished } = railTree();
    // A session that moves — new activity lifting it, a pin, a drop — slides to
    // its place, and one that appears fades in. Web Animations only, so nothing
    // Preact owns is written to. Not mid-drag: the order there follows the
    // pointer, and sliding behind it would lag.
    //
    // Only when the rows drawn are not the rows drawn last time. Most renders are
    // a meta line changing — an activity word, a badge, the ⋮ menu opening — and
    // flipAll measures every row twice to find that nothing moved. While a
    // filter is typed, the rows it lets back in are not news, so they appear
    // rather than fade in on every keystroke.
    const order = drawn.join('\n');
    const moved = order !== lastOrder;
    lastOrder = order;
    if (state.railDrag || !moved) render(tree, dom.rail);
    else {
        flipAll(dom.rail, () => dom.rail.querySelectorAll('[data-id]'), (n) => n.dataset.id,
            () => render(tree, dom.rail), { enterNew: !state.query });
    }
    return finished;
}

// The cards the last render drew, top-level and nested, for Collapse/Expand
// all. Each is `{ key, holdsOpen }`: `holdsOpen` is a card whose state lives in
// `schedOpen` (default shut) rather than `collapsed` — see `isOpen`.
let drawnCards = { top: [], nested: [] };

const shutNow = (g) => (g.holdsOpen ? !state.schedOpen.has(g.key) : state.collapsed.has(g.key));

/** Is every card of this kind on screen shut? False when there are none. */
export function railAllShut(nested = false) {
    return allShut(drawnCards[nested ? 'nested' : 'top'], shutNow);
}

/**
 * Shut every card of this kind, or open them all when every one is shut
 * already — the same toggle the rail head's button and an Alt+click on a
 * heading both make.
 */
export function toggleAllGroups(nested = false) {
    const open = railAllShut(nested);
    for (const g of drawnCards[nested ? 'nested' : 'top']) toggleGroup(g.key, !open, g.holdsOpen);
    renderRail();
}

// The session ids strip() drew, in the order it drew them, and the same for the
// render before. See drawRail.
const drawn = [];
let lastOrder = null;

// Messages waiting on a clock, by session: `{n, next}`. Built once per render
// rather than scanned for again on every row. See dueBadge.
let dueBy = new Map();

function railTree() {
    drawnCards = { top: [], nested: [] };
    dueBy = new Map();
    for (const m of state.later) {
        if (m.state !== 'pending') continue;
        const d = dueBy.get(m.sessionId);
        if (!d) dueBy.set(m.sessionId, { n: 1, next: m.at });
        else { d.n++; if (m.at < d.next) d.next = m.at; }
    }
    if (!state.sessions.length) {
        return {
            finished: 0,
            tree: html`<div key="empty" class="rail-empty">${
                state.query ? 'Nothing matches that filter.' : 'No sessions on disk yet.'}</div>`,
        };
    }

    // Held order, not the order the bridge sent. See rememberOrder.
    let ordered = [...state.sessions].sort((a, b) => rankOf(a) - rankOf(b));

    // The activity layout's chips (web/layout.js): counted always, so a switch
    // of layout finds them right, and applied only there — the classic rail has
    // no chips to say a filter is on. The session on screen stays, for the
    // reason Hide finished keeps it below.
    const live = ordered.filter(s => !s.archived);
    const needs = live.filter(needsYou);
    const running = live.filter(s => isRunning(s) && !needsYou(s));
    dom.railChipAllN.textContent = String(live.length);
    dom.railChipNeedsN.textContent = String(needs.length);
    dom.railChipRunningN.textContent = String(running.length);
    const chip = isActivity() && !state.query ? state.railChip : 'all';
    if (chip !== 'all') {
        const keep = new Set((chip === 'needs' ? needs : running).map(s => s.sessionId));
        if (state.current) keep.add(state.current.sessionId);
        ordered = ordered.filter(s => keep.has(s.sessionId));
        if (!ordered.length) {
            return {
                finished: 0,
                tree: html`<div key="empty" class="rail-empty">${
                    chip === 'needs' ? 'Nothing is waiting on you.' : 'Nothing is running.'}</div>`,
            };
        }
    }

    // Snoozed: out of every other card, into a fold of their own until they
    // wake (bridge/settle.js). A filter still finds them there.
    const snoozed = ordered.filter(s => s.snoozed && !s.archived);
    // Chats that delete themselves, whatever else they are. See web/temp-chat.js.
    const temp = ordered.filter(s => s.temp);
    const pinned = ordered.filter(s => s.pinned && !s.snoozed && !s.temp);
    const archived = ordered.filter(s => s.archived && !s.pinned);
    // Scratch sessions gathered in one place, because the point of labelling one
    // is to be able to find it again and delete it. Only a development bridge
    // sends any, so the everyday window never grows this card.
    // `hideDone`: drop the rows whose work has landed. Only from the project
    // cards — pinning is something you did on purpose, archived is already out of
    // the way, and the test card exists to be emptied by hand.
    //
    // Two things are never hidden. The session on screen, because a row leaving
    // from under the conversation you are reading is the rail disagreeing with the
    // main pane about where you are. And nothing at all while a search is running,
    // for the reason `isOpen` gives for forcing groups open: a filter must not hide
    // its own results, and somebody typing the title of a merged session is looking
    // for exactly that.
    //
    // Nor is an orchestrator, finished or not. It outlives any one pull request —
    // a merged PR is a batch of its work landing, not the orchestrator being
    // done — and its row carries the inbox badge and the Workers card, so hiding
    // it would hide the very thing you come back to. Left out of the count too,
    // since the count is what the button would hide.
    const hiding = state.hideDone && !state.query;
    // Workers nested under an orchestrator included: they are hidden like any
    // other finished session, so the button that hides them counts them too.
    const finished = ordered.filter(s => inProjectCard(s) && !s.orchestrator && prDone(s));
    const gone = new Set(hiding
        ? finished.filter(s => !state.current || state.current.sessionId !== s.sessionId)
            .map(s => s.sessionId)
        : []);

    // An orchestrator's workers are drawn under it rather than among the
    // project's rows: they are its work, they come in batches, and they usually
    // live in worktrees of their own that would otherwise scatter them. Only
    // while the orchestrator's own row is drawn — every card can carry the
    // nested Workers card, and Hide finished never takes an orchestrator, so that
    // is any orchestrator in the list. A worker whose orchestrator was deleted is
    // drawn where any other session would be, rather than nowhere.
    const hosts = new Set(ordered.filter(s => s.orchestrator).map(s => s.sessionId));
    const workersOf = new Map();
    const nestedWorker = (s) => !!s.worker && hosts.has(s.worker.orchestratorId)
        && !s.pinned && !s.archived && !s.snoozed;
    for (const s of ordered) {
        if (!nestedWorker(s) || gone.has(s.sessionId)) continue;
        const id = s.worker.orchestratorId;
        if (!workersOf.has(id)) workersOf.set(id, []);
        workersOf.get(id).push(s);
    }
    // And only while you are looking at that orchestrator — or at one of its own
    // workers, so the card does not vanish the moment you click into a worker
    // from it. Elsewhere its workers are not in the rail at all: they are its
    // business, a dozen of them under every orchestrator is the clutter this
    // nesting exists to prevent, and the orchestrator's dock lists them all. A
    // filter shows every Workers card, for the reason `isOpen` gives: a search
    // must not hide its own results.
    const here = state.current
        ? state.sessions.find(s => s.sessionId === state.current.sessionId) || state.current
        : null;
    const focused = !here ? null
        : here.orchestrator ? here.sessionId
        : here.worker ? here.worker.orchestratorId
        : null;
    const after = new Map([...workersOf]
        .filter(([id]) => state.query || id === focused)
        .map(([id, list]) => [id,
            groupCard(`orch:${id}`, 'Workers', list, { nested: true, defaultOpen: true })]));
    const rest = ordered.filter(s => inProjectCard(s) && !nestedWorker(s));
    // A test orchestrator's workers are test sessions too, and belong under it
    // like any other's rather than a second time in this card.
    const test = ordered.filter(s => s.test && !s.temp && !s.pinned && !s.archived && !s.snoozed && !nestedWorker(s));

    const cards = [];

    // Pinned first, across every project — that is the point of pinning.
    if (pinned.length) cards.push(groupCard('pinned', 'Pinned', pinned, { after }));
    if (temp.length) cards.push(groupCard('temp', 'Temporary chats', temp, { after }));

    const groups = new Map();
    for (const s of rest) {
        const key = groupKeyOf(s);
        // `cwd` is the group's *directory*, which the key is deliberately not:
        // the key is the project's name, so the collapse state written against it
        // survives a checkout being moved. A colour is keyed on the path instead
        // — see projectColor() — so the card has to carry one, and it takes it
        // from the first session filed under the name. Two checkouts sharing a
        // basename therefore share a colour, which is the same collision that
        // already puts them in one card.
        if (!groups.has(key)) {
            groups.set(key, {
                label: s.projectName || 'unknown',
                cwd: s.projectCwd || s.cwd || '',
                list: [],
            });
        }
        groups.get(key).list.push(s);
    }
    const custom = BOOT_PREFS.projects.sort === 'custom';
    for (const [key, { label, cwd, list }] of orderGroups([...groups])) {
        // Sessions a schedule started fold into their own subsection inside the
        // project card. They are the same work in the same directory — so a card
        // of their own at the foot of the rail, the way test sessions get one,
        // would file them away from the project they are about — but there can
        // be a great many of them and they are all alike, and a fortnight of
        // nightly reviews between you and the conversation you are looking for
        // is what the rail exists to prevent.
        const shown = list.filter(s => !gone.has(s.sessionId));
        // A project with nothing left to show goes with its rows. An empty card
        // is a heading claiming a count it is not drawing, which is the one thing
        // `all` below is there to avoid.
        if (!shown.length) continue;
        const sched = shown.filter(s => s.schedule);
        // One prompt run several ways folds into a subsection of its own,
        // between the Scheduled one and the rest: they are one piece of work
        // being decided, and a single heading that says so beats four rows
        // that look alike. See foldAttempts.
        const tried = foldAttempts(shown.filter(s => !s.schedule), after);
        const plain = tried.rest;
        const leads = [
            sched.length ? groupCard(`sched:${key}`, 'Scheduled', sched, { nested: true, after }) : null,
            ...tried.cards,
        ].filter(Boolean);
        cards.push(groupCard(key, label, plain, {
            // What makes this card a *project* rather than Pinned or Archived:
            // the ⋮ menu and the colour both hang off it, and neither belongs on
            // a card that is not about a directory.
            project: { key, name: label, cwd },
            draggable: custom,
            // The project heading still counts what it contains, subsection
            // included: a card saying 3 above a shut section holding 11 is
            // wrong about the project, which is what the heading names. Hidden
            // rows are counted for the same reason — the project has them, and
            // the button in the rail head is where the hiding is accounted for.
            all: list,
            after,
            lead: leads.length ? leads : null,
        }));
    }

    if (test.length) {
        const tried = foldAttempts(test, after);
        cards.push(groupCard('test', 'Test sessions', tried.rest,
            { after, all: test, lead: tried.cards.length ? tried.cards : null }));
    }
    // Shut until opened, like Scheduled: the point of snoozing is not seeing it.
    if (snoozed.length) cards.push(groupCard('snoozed', 'Snoozed', snoozed, { after, shut: true }));
    if (archived.length) cards.push(groupCard('archived', 'Archived', archived, { after }));

    // Said out loud rather than left to look like a rail that has lost its
    // sessions — the same promise the live board makes when `hideElsewhere`
    // empties it. The button above is still lit, but an empty column is read
    // before the control that caused it.
    if (!cards.length && gone.size) {
        cards.push(html`<div key="all-hidden" class="rail-empty">${
            `${gone.size === 1 ? 'One session is' : `All ${gone.size} sessions are`} finished, `
            + 'and hidden. Press Hide finished to see them.'}</div>`);
    }

    return { tree: cards, finished: finished.length };
}

/**
 * Fold the attempts of one prompt run several ways into a nested card per group.
 *
 * Only while two or more of a group are in `list`: once one is kept the others
 * are archived and leave the card, and a subsection holding one row is a
 * heading for nothing. The kept one then sits among the project's rows with its
 * `kept` tag. Rows in the card are in attempt order, not activity order, so #1
 * is always first.
 *
 * @returns {{rest: Array, cards: Array}} the rows left over, and the cards
 */
function foldAttempts(list, after) {
    const by = new Map();
    for (const s of list) {
        if (!s.attempt) continue;
        if (!by.has(s.attempt.groupId)) by.set(s.attempt.groupId, []);
        by.get(s.attempt.groupId).push(s);
    }
    const folded = new Set();
    const cards = [];
    for (const [gid, rows] of by) {
        if (rows.length < 2) continue;
        for (const s of rows) folded.add(s.sessionId);
        const a = rows[0].attempt;
        cards.push(groupCard(`try:${gid}`, `Tried ${a.of} ways · ${a.name}`,
            rows.slice().sort((x, y) => x.attempt.index - y.attempt.index),
            { nested: true, after, compare: gid }));
    }
    return { rest: list.filter(s => !folded.has(s.sessionId)), cards };
}

/**
 * The project cards in the order `projects.sort` asks for.
 *
 * `recent` and `dynamic` are the held ranks — the same list; the difference is
 * only whether bumpGroup is allowed to change them. `custom` places each card
 * by its directory's index in `projects.order`, and a card the list does not
 * name yet goes above or below all of those by `newAt`, keeping its held rank
 * among the other unnamed ones so that several new projects still arrive in a
 * sensible order.
 *
 * While a card is being dragged, `custom` reads the order the drag has reached
 * instead of the saved one — the drag previews through the same render as
 * everything else, so a broadcast mid-drag redraws the rail without dropping
 * the card being carried. See onRailDragOver.
 *
 * @param {Array<[string, {label: string, cwd: string}]>} groups
 */
function orderGroups(groups) {
    const p = BOOT_PREFS.projects;
    const rank = ([key]) => state.groupOrder.get(key) ?? 0;
    if (p.sort === 'alpha') {
        return groups.sort((a, b) => a[1].label.localeCompare(b[1].label, undefined,
            { sensitivity: 'base', numeric: true }) || rank(a) - rank(b));
    }
    if (p.sort === 'custom') {
        const order = (state.railDrag && state.railDrag.order) || p.order || [];
        const at = new Map(order.map((d, i) => [d, i]));
        const unlisted = p.newAt === 'bottom' ? Infinity : -Infinity;
        const pos = (g) => at.has(g[1].cwd) ? at.get(g[1].cwd) : unlisted;
        return groups.sort((a, b) => (pos(a) - pos(b)) || rank(a) - rank(b));
    }
    return groups.sort((a, b) => rank(a) - rank(b));
}

/**
 * Is a rail group open?
 *
 * Two sets, because the two kinds of group want opposite defaults and one set
 * cannot express both. `state.collapsed` holds the *shut* keys, so a project
 * seen for the first time defaults open — which is right for a project and
 * wrong for the Scheduled subsection, whose whole point is to be out of the way
 * until you go looking. `state.schedOpen` holds the *open* ones instead, so a
 * project that starts running a schedule tomorrow does not silently grow eleven
 * rows in the rail.
 *
 * Inverting per-kind rather than seeding a default at first sight, because
 * seeding writes to storage during a render and gets the answer wrong exactly
 * once — on the render where the key first appears.
 *
 * A filter that matches inside a shut group must not hide its own results, so a
 * live query forces every group open. The heading still toggles while filtering;
 * it takes effect once the filter clears.
 */
function isOpen(key, nested) {
    if (state.query) return true;
    return nested ? state.schedOpen.has(key) : !state.collapsed.has(key);
}

/**
 * Whether a group's open state lives in `schedOpen` (default shut) rather than
 * `collapsed` (default open). A nested card is shut until asked for, except an
 * orchestrator's Workers, which are the thing you came to look at.
 */
const shutByDefault = (opts) => !!opts.shut || (!!opts.nested && !opts.defaultOpen);

/** One of web/icons.js's ICON glyphs, as a vnode. Its icon() is the DOM twin. */
function icon(name, size = 15) {
    return html`<svg width=${size} height=${size} viewBox="0 0 24 24" fill="none"
        aria-hidden="true" dangerouslySetInnerHTML=${{ __html: ICON[name] }}></svg>`;
}

/**
 * A rail group: a card whose heading shuts it. `key` is what the open/shut
 * state is remembered under, and what the card is keyed by across renders.
 *
 * `opts.lead` is a vnode rendered above the rows — a nested card, in the one
 * case there is. `opts.all` is the list the *heading* counts, when that is wider
 * than the rows beneath it. `opts.nested` marks a card that sits inside another,
 * which changes both how it is drawn and where its open/shut state lives: see
 * `isOpen`.
 */
function groupCard(key, label, list, opts = {}) {
    const open = isOpen(key, shutByDefault(opts));
    drawnCards[opts.nested ? 'nested' : 'top'].push({ key, holdsOpen: shutByDefault(opts) });
    const counted = opts.all || list;
    const live = counted.filter(s => s.active || (s.runner && s.runner.state === 'busy')).length;
    const bodyId = `group-${key.replace(/[^\w-]/g, '_')}`;
    // Only a project card has a directory, so only a project card can have a
    // colour or a menu. Pinned, Archived, Test and the nested Scheduled
    // subsection get neither — there is nothing for either to be about.
    const accent = opts.project ? projectColor(opts.project.cwd) : '';

    // `custom` order: the heading is the handle. Only the heading, so a row
    // dragged out of the card is still nothing — rows are not reordered here.
    // A card with no directory (`unknown`) has nothing to be keyed by in
    // `projects.order`, so it cannot be placed.
    const drag = opts.project && opts.draggable && !!opts.project.cwd;
    const carried = drag && state.railDrag && state.railDrag.cwd === opts.project.cwd;
    // The ⋮ menu is fixed and lives outside the rail; `state.projMenu` is how the
    // button knows it is the one the menu belongs to.
    const menuOpen = !!opts.project && !!state.projMenu && state.projMenu.key === key;

    // The ⋮ button is a sibling of the head rather than a child of it, because
    // the head is itself a <button> and a button inside a button is not a thing
    // the browser will build. It is positioned over the card's top-right corner
    // instead, with the head padded to keep the count out from under it.

    return html`
        <section key=${key}
            class=${'rail-group' + (opts.nested ? ' nested' : '') + (opts.compare ? ' try-group' : '')
                + (carried ? ' dragging' : '')}
            data-key=${key}
            data-cwd=${opts.project ? opts.project.cwd : null}
            data-tinted=${accent ? '1' : null}
            style=${accent ? `--proj-accent: ${accent}` : null}>
            <button class="group-head" type="button"
                aria-expanded=${String(open)}
                aria-controls=${bodyId}
                draggable=${drag ? 'true' : null}
                title=${drag ? 'Drag to reorder projects' : null}
                onClick=${(e) => {
                    // Alt+click: every card of this kind at once, the convention
                    // file trees use for the same thing. A nested heading folds
                    // the nested cards (Scheduled, Workers) and leaves the
                    // projects alone, so it never shuts the card it sits in.
                    if (e.altKey) return toggleAllGroups(!!opts.nested);
                    toggleGroup(key, open, shutByDefault(opts)); renderRail();
                }}
                onDragStart=${drag ? (e) => onRailDragStart(e, opts.project.cwd) : null}
                onDragEnd=${drag ? onRailDragEnd : null}>
                ${drag ? html`<span class="group-grip">${icon('grip', 13)}</span>` : null}
                <span class="twist">${icon('caret', 13)}</span>
                <span class="group-label" title=${label}>${label}</span>
                ${live ? html`<span class="live">${`${live} live`}</span>` : null}
                <span class="count">${String(counted.length)}</span>
            </button>
            ${opts.project ? html`
                <button class="group-menu-btn" type="button"
                    aria-haspopup="menu" aria-expanded=${String(menuOpen)}
                    aria-label=${`More for ${label}`} title=${`More for ${label}`}
                    onClick=${(e) => {
                        e.stopPropagation();
                        if (menuOpen) closeProjMenu();
                        else showProjMenu(opts.project, e.currentTarget);
                    }}>${icon('dots', 15)}</button>` : null}
            ${opts.compare ? html`
                <button class="try-compare" type="button" title="Compare these attempts side by side"
                    onClick=${(e) => { e.stopPropagation(); openAttempts(opts.compare); }}>Compare</button>` : null}
            ${open ? html`
                <div class="group-body" id=${bodyId}>
                    ${opts.lead || null}
                    ${list.map(s => (opts.after && opts.after.has(s.sessionId)
                        ? [strip(s), opts.after.get(s.sessionId)] : strip(s)))}
                </div>` : null}
        </section>`;
}

/** "9:00", or "Mon" when it is not today — the row's short form of a snooze. */
function snoozeShort(until) {
    const d = new Date(until);
    const today = new Date();
    if (d.toDateString() === today.toDateString()) return hhmm(d.toISOString());
    return d.toLocaleDateString(undefined, { weekday: 'short' });
}

/** A turn in flight, or starting. */
const isRunning = (s) => !!s.runner && (s.runner.state === 'busy' || s.runner.state === 'starting');

/** Stopped on a permission, a plan or a question — the bridge words the activity "Waiting for you: …". */
const needsYou = (s) => isRunning(s) && /^Waiting for you\b/.test(s.runner.activity || '');

/**
 * The row's state in a word, for the activity layout's meta line ("Plan ready ·
 * 38m"). The classic row says the same with its dot and a `needs you` tag, so
 * the stylesheet shows this only in the activity layout.
 */
function stateWord(s, running, asks, stalled) {
    if (asks) return /^Waiting for you: a plan\b/.test(s.runner.activity || "") ? "Plan ready" : "Needs you";
    if (stalled) return null;   // the stalled badge says it louder
    return running ? 'Running' : null;
}

function strip(s) {
    drawn.push(s.sessionId);
    const running = s.runner && (s.runner.state === 'busy' || s.runner.state === 'starting');
    // Blocked on a permission, a plan or a question — bridge/runner.js words the
    // activity "Waiting for you: …". It was the activity text, the one part of
    // the line that is cut first, so the most urgent state a row can be in read
    // "Waitin…". A tag instead, among the ones that are never cut.
    const asks = running && /^Waiting for you\b/.test(s.runner.activity || '');
    // Busy and silent past the threshold — bridge/runner.js's header has the rule.
    const stalled = running && !!s.runner.stalled;
    const current = state.current && state.current.sessionId === s.sessionId;
    const queued = (s.runner && s.runner.queued) || 0;
    const away = elsewhere(s);
    const when = ago(s.lastUserTs || s.lastTs);
    const renaming = !!state.railRename && state.railRename.id === s.sessionId;
    const compact = !!BOOT_PREFS.projects.compactActions;
    // A finished turn you have not looked at, or a Mark unread — the bridge's
    // `attention` list (web/attention.js). A dot ahead of the title, where the
    // eye lands first, rather than another tag in a meta line that is cut.
    const unread = isUnread(state.attention, s.sessionId);
    const word = stateWord(s, running, asks, stalled);
    const goes = s.temp ? tempWords(s.temp) : null;

    // A row, not a button: it holds its own pin and archive controls, and
    // nesting buttons is not allowed.
    //
    // Pinning is a state worth seeing without hovering, so it gets a tag in the
    // meta line now that the buttons are hover-only. `test` is only ever set on a
    // development bridge, and worth saying on the row: a labelled session is one
    // somebody meant to throw away. A background agent is a different sort of
    // thing from a session somebody is sitting in front of, and only the registry
    // knows. The PR glyph goes ahead of the worktree name and the activity, which
    // are the two things this line is allowed to squeeze out; the time is the one
    // the list is ordered by, so the order reads as sorted. A queue count goes
    // ahead of the activity because the activity is the one part of the row that
    // may be cut short — it is the least specific thing on it. A stalled badge goes up
    // with the tags rather than where the pulse was, for the opposite reason:
    // it is the one thing on the line that must not be cut.
    const meta = html`
                <span class="strip-meta">
                    ${s.pinned ? html`<span class="tag-pin" title="Pinned">${icon('pin', 11)}</span>` : null}
                    ${s.test ? html`<span class="tag-test">test</span>` : null}
                    ${goes ? html`<span class="tag-temp" title=${goes.tip}>${icon('hourglass', 11)}${goes.text}</span>` : null}
                    ${s.snoozed ? html`<span class="tag-snooze" title=${snoozeWords(s.snoozed)}>${
                        icon('snooze', 11)}${s.snoozed.until ? snoozeShort(s.snoozed.until) : null}</span>` : null}
                    ${can('send', s) ? null : html`<span class="tag-runtime"
                        title=${`Read-only here: written by ${s.runtime || 'another program'}`}>${s.runtime || 'read-only'}</span>`}
                    ${orchestratorBadge(s)}
                    ${s.attempt ? html`<span class=${`try-tag${s.attempt.kept ? ' kept' : ''}`}
                        title=${`Attempt ${s.attempt.index} of ${s.attempt.of} (${s.attempt.label}): ${s.attempt.name}`}
                        >${s.attempt.kept ? 'kept' : `#${s.attempt.index}`}</span>` : null}
                    ${(s.live && s.live.kind === 'bg')
                        ? html`<span class="tag-bg" title="A background agent">bg</span>` : null}
                    ${stalled ? stalledBadge() : null}
                    ${asks ? html`<span class="tag-ask" title=${s.runner.activity}>needs you</span>` : null}
                    ${word ? html`<span class="strip-word">${word}</span>` : null}
                    ${word ? html`<span class="dot strip-word-dot">·</span>` : null}
                    ${prBadge(s)}
                    ${s.worktree ? html`<span class="wt">${s.worktree.name}</span>` : null}
                    ${s.worktree ? html`<span class="dot">·</span>` : null}
                    <span title=${`You last wrote here ${when} ago`}>${when}</span>
                    <span class="dot">·</span>
                    <span>${`${s.userMessages} ${s.userMessages === 1 ? 'turn' : 'turns'}`}</span>
                    ${queued ? queuedBadge(queued) : null}
                    ${dueBadge(s.sessionId)}
                    ${stalled || asks ? null : activityBits(running ? s.runner : null)}
                </span>`;

    // Renaming swaps the button for a plain box around the input: an input inside
    // a button is not something the browser will let you type into.
    return html`
        <div key=${s.sessionId} class="strip"
            data-id=${s.sessionId}
            data-state=${stripState(s)}
            title=${away ? awayWords(away) : null}
            data-pinned=${String(!!s.pinned)}
            data-archived=${String(!!s.archived)}
            data-renaming=${renaming ? 'true' : null}
            data-stalled=${stalled ? 'true' : null}
            data-asks=${asks ? 'true' : null}
            data-unread=${unread ? 'true' : null}
            aria-current=${current ? 'true' : null}>
            ${renaming
                ? html`<div class="strip-main">${renameInput(s)}${meta}</div>`
                : html`<button class="strip-main" type="button" onClick=${() => openSession(s.sessionId)}>
                    <span class="strip-title" title=${s.title}>${unread
                        ? html`<span class="unread-dot" role="img" aria-label="Unread" title="A turn finished since you last looked"></span>`
                        : null}${s.title}</span>${standingLine(s, running)}${meta}</button>`}
            ${compact ? stripMenuButton(s) : null}
            <div class="strip-actions">
                ${stalled ? html`<span class="strip-stop" onClick=${(e) => e.stopPropagation()}>
                    <${StopButton} cls="mini stop" sessionId=${s.sessionId} hard=${true}
                        reset=${s.runner.activity} /></span>` : null}
                ${compact ? null : html`<button class="mini" type="button" title="Rename"
                    onClick=${(e) => { e.stopPropagation(); startRename(s); }}
                >${icon('pencil')}</button>
                ${s.temp ? null : html`<button class=${'mini' + (s.pinned ? ' on' : '')} type="button"
                    title=${s.pinned ? 'Unpin' : 'Pin to the top'}
                    aria-pressed=${String(!!s.pinned)}
                    onClick=${(e) => { e.stopPropagation(); setFlags(s, { pinned: !s.pinned }); }}
                >${icon('pin')}</button>`}
                ${s.archived || s.temp ? null : html`<button class=${'mini' + (s.snoozed ? ' on' : '')} type="button"
                    title=${s.snoozed ? `${snoozeWords(s.snoozed)}. Wake or change…` : 'Snooze…'}
                    aria-haspopup="menu"
                    aria-expanded=${String(!!state.projMenu && state.projMenu.snooze === s.sessionId)}
                    onClick=${(e) => { e.stopPropagation(); showSnoozeMenu(s, e.currentTarget); }}
                >${icon('snooze')}</button>`}
                ${s.temp ? null : html`<button class="mini" type="button"
                    title=${s.archived ? (s.settled ? `${settledWords(s.settled)}. Restore from archive` : 'Restore from archive') : 'Archive'}
                    onClick=${(e) => { e.stopPropagation(); setFlags(s, { archived: !s.archived }); }}
                >${icon(s.archived ? 'unarchive' : 'archive')}</button>`}
                ${can('delete', s) ? html`<button class="mini danger" type="button" title="Delete permanently"
                    onClick=${(e) => { e.stopPropagation(); askDelete(s); }}
                >${icon('trash')}</button>` : null}`}
            </div>
        </div>`;
}

/**
 * An orchestrator's tag: how many inbox items it has not read, or that the usage
 * cutoff paused it. Up with the other tags, which are the part of the line that
 * is never cut short.
 */
function orchestratorBadge(s) {
    const o = s.orchestrator;
    if (!o) return null;
    if (o.paused) return html`<span class="tag-orch paused" title="Paused by the usage cutoff">paused</span>`;
    return html`<span class="tag-orch" title=${o.inbox
        ? `Orchestrator — ${o.inbox} inbox item${o.inbox === 1 ? '' : 's'} unread`
        : 'Orchestrator'}>${o.inbox ? `orch ${o.inbox}` : 'orch'}</span>`;
}

/**
 * The row's ⋮, with `projects.compactActions` on: the four buttons above as a
 * menu, which showStripMenu() in app.js draws into the project cards' menu
 * element. A sibling of `.strip-main` for `group-menu-btn`'s reason — that is a
 * <button>, and a button inside a button is not a thing the browser will build.
 */
function stripMenuButton(s) {
    const open = !!state.projMenu && state.projMenu.sessionId === s.sessionId;
    return html`<button class="strip-menu-btn" type="button"
        aria-haspopup="menu" aria-expanded=${String(open)}
        aria-label=${`More for ${s.title}`} title="More"
        onClick=${(e) => {
            e.stopPropagation();
            if (open) closeProjMenu();
            else showStripMenu(s, e.currentTarget);
        }}>${icon('dots', 15)}</button>`;
}

/**
 * Where the session's last turn left things, in one line — bridge/standing.js.
 *
 * Not while a turn runs: the line is about the reply before this one, and the
 * activity in the meta line is the better answer then. A line that came from the
 * reply itself rather than the model is set in italics, so the two can be told
 * apart at a glance.
 */
function standingLine(s, running) {
    const st = s.standing;
    if (!st || !st.text || running) return null;
    if (BOOT_PREFS.standing && BOOT_PREFS.standing.mode === 'off') return null;
    const when = st.at ? `${ago(st.at)} ago` : '';
    const how = st.source === 'model' ? 'Summarised after the last turn' : 'The last line of the last reply';
    return html`<span class="strip-standing" data-source=${st.source}
        title=${`${st.text}\n${how}${when ? `, ${when}` : ''}`}>${st.text}</span>`;
}

/**
 * The title's place while it is being renamed. Enter and a click away both keep
 * the name; Escape drops it. Emptying it gives the transcript's name back.
 *
 * The value is read from `state.railRename` and written back on every keystroke,
 * so the `sessions-changed` renders that arrive mid-word pass the same value and
 * leave the node, its caret and its focus where they were.
 */
function renameInput(s) {
    return html`<input class="strip-rename" type="text" maxlength="200"
        aria-label=${`Rename ${s.title}`}
        placeholder="Name this session"
        value=${state.railRename.draft}
        ref=${focusOnce}
        onInput=${(e) => { if (state.railRename) state.railRename.draft = e.currentTarget.value; }}
        onKeyDown=${(e) => {
            if (e.key === 'Enter') { e.preventDefault(); commitRename(s); }
            else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelRename(); }
        }}
        onBlur=${() => commitRename(s)} />`;
}

// Inputs already focused, so a re-render's ref call does not select the text
// out from under somebody typing. A WeakSet rather than a mark on the node,
// which Preact owns.
const focused = new WeakSet();

function focusOnce(node) {
    if (!node || focused.has(node)) return;
    focused.add(node);
    node.focus();
    node.select();
}

/** Three states where there used to be two. `active` is the mtime fallback. */
function stripState(s) {
    if (s.runner && (s.runner.state === 'busy' || s.runner.state === 'starting')) return 'running';
    if (elsewhere(s)) return 'elsewhere';
    return s.active ? 'active' : 'idle';
}

/**
 * What a row says about the turn it is running: its separator and the activity
 * line, as a pair.
 *
 * Only the words. That a session is working at all is said by the dot at the head
 * of the meta line, which is the part that has to survive a narrow rail — this
 * text is last in a row that does not wrap, so it is the first thing to go.
 *
 * `detail` before `activity`, and that is the one place in the app that unpicks
 * the label. Everywhere else has room for `Percolating… Reading runner.js`;
 * twenty-odd characters does not, and clipping it there would spend them all on
 * the spinner verb and cut the tool name off the end — the decorative half
 * surviving at the expense of the informative one. `detail` is that label
 * without its verb, and it is null exactly when the verb is all there is to
 * say, so the rail still shows a verb whenever nothing more specific is
 * happening.
 */
function activityBits(runner) {
    if (!runner) return null;
    return [
        html`<span class="dot dot-act">·</span>`,
        html`<span class="pulse"><span class="pulse-t">${
            clip(runner.detail || runner.activity || 'Working', 22)}</span></span>`,
    ];
}

/** The rail's copy of web/boards/parts.js's queuedBadge(); keep the two saying the same thing. */
function queuedBadge(queued) {
    return html`<span class="wait"
        title=${`${queued} message${queued === 1 ? '' : 's'} waiting to be sent`}
        >${`+${queued} queued`}</span>`;
}

/**
 * Messages written for this session and waiting on a clock.
 *
 * Its own badge rather than folded into the one above, because the two facts do
 * not mean the same thing to somebody scanning the rail: a queued message goes the
 * moment the turn ends, and this one goes at the hour it says. Showing the hour is
 * the whole point — "something arrives here at 02:00" should be answerable without
 * opening the session, which is the one thing nobody is going to do at 02:00.
 */
function dueBadge(sessionId) {
    const d = dueBy.get(sessionId);
    if (!d) return null;
    const pending = d.n;
    const nextAt = d.next;
    return html`<span class="due"
        title=${`${pending} message${pending === 1 ? '' : 's'} scheduled; the next at `
            + new Date(nextAt).toLocaleString(undefined, hourOpts())}
        >${`\u{1F550} ${hhmm(nextAt)}${pending > 1 ? ` +${pending - 1}` : ''}`}</span>`;
}

/**
 * Is there nothing left open on this session's pull requests?
 *
 * `merged` and `closed` are the last two in the bridge's `ATTENTION_ORDER`, below
 * every live state, so a session reduces to one of those two words only when none
 * of its PRs is still going. The single word is therefore already the "all of
 * them" test and the counts do not need consulting — which is the same reason the
 * ranking lives on the bridge and is not copied here.
 *
 * A session with no PRs is not finished, it is unmeasured, and has no entry here
 * at all; nor is one whose PRs could not be reached, which is `unknown`. Both keep
 * their rows, which is the distinction `prBadge` already draws in colour.
 */
function prDone(s) {
    const agg = state.railPrs.get(s.sessionId);
    return !!agg && (agg.status === 'merged' || agg.status === 'closed');
}

/**
 * What a session's pull requests have come to, as one glyph.
 *
 * The same glyph set and the same colour table as the header chip, at 11px — one
 * PR vocabulary, learned once. Which of several PRs it draws is the bridge's call
 * (`ATTENTION_ORDER` in `pulls.js`); having a second copy of that ranking here is
 * how the two would drift.
 *
 * Drawn from `prs` on the summary, which is free, so the glyph appears with the
 * rail and gains its colour when the `prs-changed` payload arrives — exactly what
 * `prLink` does in the header. A session with no PRs draws nothing at all, which
 * is not the same as one whose PRs could not be reached: that one is grey.
 */
export function prBadge(s) {
    if (!s.prs || !s.prs.length) return null;
    const agg = state.railPrs.get(s.sessionId) || null;
    const status = (agg && agg.status) || 'unknown';
    return html`<span class="tag-pr" data-status=${status} title=${prBadgeTip(s, agg)}>${
        icon(PR_ICON[status] || 'pr', 11)}</span>`;
}

/**
 * The glyph is recognisable without being read; the words are here.
 *
 * Same three-part shape as the header's tooltip — what it is, what the one word
 * left out, then which PRs are being talked about. The breakdown is skipped for a
 * session with one PR, where it would only say the headline twice.
 */
function prBadgeTip(s, agg) {
    const numbers = s.prs.map(p => `#${p.number}`).join(' · ');
    const plural = `${s.prs.length} pull request${s.prs.length === 1 ? '' : 's'}`;

    // Before the first payload lands, and after one that could not answer: the row
    // knows how many PRs there are and nothing about them, and says exactly that.
    if (!agg) return `${plural}\nAsking GitHub…\n${numbers}`;
    if (agg.status === 'unknown') return `${plural}\n${prUnknownWhy()}\n${numbers}`;

    const breakdown = Object.entries(agg.counts)
        .sort((a, b) => b[1] - a[1])
        .map(([status, n]) => `${n} ${prWords(status)}`)
        .join(' · ');

    return [
        agg.label || prWords(agg.status),
        agg.total > 1 ? `${plural} — ${breakdown}` : null,
        numbers,
    ].filter(Boolean).join('\n');
}
