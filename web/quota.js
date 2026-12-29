// The quota pill and the Claude Code version pill, and the popovers under
// them: how much of the 5-hour window and the week are gone, and whether the
// installed `claude` is behind. Moved out of app.js as it was; the bridge side
// is bridge/usage.js and bridge/claude-version.js.
//
// **A second meter for Codex**, in the same pill and popover, from the
// snapshot's `runtimes.codex` (bridge/codex/quota.js), and a second version pill
// from `state.codexVersion` (bridge/codex/version.js). Codex's windows are
// whatever its account has — one 30-day window on a Free plan — so nothing here
// assumes five hours or a week: the labels come from the bridge, made out of
// `windowDurationMins`.
//
// **With a second account of either provider** the pill is one account's: the one the
// open chat runs on, by name, with a dot for each other one (`shownAccount`). The popover
// is then a block per account. Until there is one, none of that is drawn and both
// are what they were.
//
// `loadQuota` and `loadCv` are called by connect() in app.js on every
// reconnect, and the `apply*` pair by the event stream, so those names are
// the module's contract with the streaming code.
//
// **Drawn with Preact**, the way web/rail.js settled. These surfaces update from
// the event stream while the popover is open with the pointer on it, and the old
// `textContent = ''`-and-rebuild threw away hover, focus and a click whose
// mousedown and mouseup straddled a snapshot. Five containers are Preact's now —
// #quota-pill-body, #quota-windows, #quota-events, #quota-note and #cv-body —
// each rendered synchronously from `quota`/`state`, list children keyed by window
// type, event, or session id. Markup and classes are what el() built, so the CSS
// did not change.
//
// Everything around those containers is static index.html and is still edited by
// hand, deliberately: the pill button's title, aria-label and flash class, the
// wraps' `hidden`, the Refresh/Restart/Update buttons (restart.js toggles the
// restart button's classes itself), and `present()` on the two menus. None of
// those nodes is Preact's, so writing to them is not the hand-edit rail.js warns
// about.
//
// The one-second countdown used to write `textContent` into the marked nodes. Those
// nodes are Preact's now, so the tick re-renders the pill body (and the panel's
// windows while it is open) — a diff that moves one text node — and still leaves
// the pill's title and accessible name to the thirty-second repaint.
//
// The Update channel row in web/settings/claude-config.js renders
// `cvSettingsNoteV()`, which reads only `state` and touches no DOM, and renderCv
// redraws Settings when `state.cv` moves. There used to be an el() twin swapped
// into that row by hand; it went when the Claude Code group became Preact.
//
// This imports the menus it closes when it opens, `openSession` and friends from app.js, which imports this — safe because
// nothing here reads an app.js binding at module top level, only when a
// function is called.

import { html, render } from './vendor/preact.js';
import { get, post } from './api.js';
import { state } from './state.js';
import { repoScript } from './bundle.js';
import { dom, el, toast } from './dom.js';
import { pad, shortPath } from './format.js';
import { noticeNewBundle, pullAndRestart } from './restart.js';
import { showNewMenu } from './new-session/recent.js';
import { openSession, renderHeader } from './transcript/conversation.js';
import { openContextMenu } from './transcript/context-menu.js';
import { openSettingsAt, renderSettings } from './settings/index.js';
import { showBarMore } from './settings/toolbar.js';
import { isUp, present } from './motion.js';
import { showPhoneInstalls } from './phone-installs.js';
import { runtimeOf, usageLevel, usageText } from './accounts.js';

// ── quota ────────────────────────────────────────────────────────────────
//
// How much of the 5-hour window and the week are gone. Two sources feed the
// snapshot this draws — see bridge/usage.js — and the thing to keep in mind
// here is that **the percentage can be old**. It comes from the status line,
// which only renders in an interactive terminal, so a day spent entirely inside
// this app leaves the number frozen while the stream keeps `status` and
// `resetsAt` current.
//
// So nothing in here shows a bare percentage. Every reading is drawn with its
// age, and a reading past STALE_AFTER goes grey and says so in words. An old
// number presented as current is the one outcome worse than no number, because
// it is the one somebody would plan an afternoon around.

// Past this, the number is presented as a last-known reading rather than as the
// state of the account. Half an hour: long enough that a terminal open in the
// background keeps the pill live, short enough that a stale reading cannot
// quietly survive a working session.
const QUOTA_STALE_AFTER = 30 * 60;

const quota = {
    snap: null,
    // Client clock at the moment `snap` was taken, so ages and countdowns can
    // advance without refetching and without trusting the two clocks to agree.
    at: 0,
    timer: null,
    // The one-second countdown, live only while something is actually counting
    // down. Separate from `timer` because it rewrites text and nothing else —
    // see tickQuotaClocks for why it must not be a faster renderQuota.
    tick: null,
    // The reset we have already refetched for, so a countdown that lands on
    // zero asks the bridge once rather than once a second.
    awaitedReset: 0,
    // A manual refresh is in flight. Held here rather than read off
    // `snap.beacon.running` because the snapshot is only as current as the last
    // fetch, and the button has to change the instant it is pressed.
    refreshing: false,
    // Why the last manual refresh could not be started at all — a 409, not a
    // beacon that ran and failed. That one reports itself through
    // `beacon.reason`, which the panel already draws.
    refreshError: null,
    // The same for Codex's own Refresh, in its section of the popover.
    codexRefreshing: false,
    // And for each added account's, by id.
    asking: new Set(),
    // The account the pill was last drawn for. See followAccount().
    drawnFor: null,
    // The handle that takes the flash back off the pill. Held so that two
    // windows going bad moments apart cannot leave the first one's timer
    // stripping the second one's highlight.
    flashTimer: null,
};

/** Seconds since the snapshot was taken, on this window's clock. */
function quotaDrift() {
    return quota.at ? Math.max(0, (Date.now() - quota.at) / 1000) : 0;
}

/** Age of a server-stamped reading, in seconds, or null if it has no stamp. */
function quotaAge(at) {
    if (!quota.snap || typeof at !== 'number') return null;
    return Math.max(0, (quota.snap.now - at) + quotaDrift());
}

/** Age of a reading, in words. Carries the same rounding trap as fmtLeft:
 *  bucketing on the raw seconds while rounding to minutes prints "60m ago". */
function fmtAge(seconds) {
    if (seconds === null) return '';
    if (seconds < 90) return 'just now';
    const mins = Math.round(seconds / 60);
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.round(seconds / 3600);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.round(seconds / 86400)}d ago`;
}

/**
 * Time until a reset, phrased as a wait rather than a clock time.
 *
 * **Every pair of units comes out of one rounded total**, which is the whole
 * trick. The obvious way — floor the hours, round the leftover minutes — prints
 * "3h 60m" at three hours fifty-nine and a half, because the two units are
 * decided independently and nothing reconciles them. Same shape of bug gives
 * "1d 24h", and "60m 00s" one second under the hour. Round once to the smaller
 * unit, then divide.
 *
 * Seconds are only shown inside the last hour. Above that they would be a
 * flickering digit on a number nobody is watching that closely; below it, the
 * countdown is the thing being watched, which is why tickQuotaClocks exists.
 */
function fmtLeft(resetsAt) {
    if (!quota.snap || typeof resetsAt !== 'number') return '';
    const s = resetsAt - (quota.snap.now + quotaDrift());
    if (s <= 0) return 'due now';

    // Whole seconds first, and everything below buckets on this rather than on
    // `s`: ceil(3599.5) is 3600, which has to read "1h" and not "60m 00s".
    const total = Math.ceil(s);
    if (total < 60) return `${total}s`;
    if (total < 3600) return `${Math.floor(total / 60)}m ${pad(total % 60)}s`;

    // An hour and up, in minutes. No `mins < 60` case to handle — the seconds
    // path above owns everything under the hour.
    const mins = Math.round(total / 60);
    const hours = Math.floor(mins / 60);
    const restMins = mins % 60;
    if (hours < 24) return restMins ? `${hours}h ${restMins}m` : `${hours}h`;

    const days = Math.floor(hours / 24);
    const restHours = hours % 24;
    return restHours ? `${days}d ${restHours}h` : `${days}d`;
}

function quotaBar(pct, stale) {
    // A window with no percentage draws no bar at all rather than an empty one:
    // an empty bar reads as zero used, which is a very different claim from
    // "nobody has told us".
    if (pct === null) return null;
    return html`<span class="q-bar"><i style=${`width:${Math.max(stale ? 0 : 2, Math.min(100, pct))}%`}></i></span>`;
}

/**
 * Codex's meter, `{signedIn, planType, windows, …}`, or null where Codex is not
 * installed (the bridge leaves the key out) and on a bridge too old to say.
 */
const codexMeter = () => (quota.snap && quota.snap.runtimes && quota.snap.runtimes.codex) || null;

/** The windows the pill draws: any with a percentage or a status. */
function quotaShown(windows = (quota.snap && quota.snap.windows) || []) {
    return windows.filter(w => w.usedPercent !== null || w.status);
}

// ── which account ─────────────────────────────────────────────────────────

/**
 * Every account there is a meter for, or null when there is nothing to choose between
 * and the pill is Claude's and Codex's as ever. Codex's built-in one is left out
 * where Codex is not installed.
 */
function quotaAccounts() {
    const all = ((quota.snap && quota.snap.accounts) || []).filter(a => a.id !== 'codex' || codexMeter()
        || quota.snap.accounts.some(b => b.runtime === 'codex' && !b.builtin));
    return all.some(a => !a.builtin) ? all : null;
}

/** The open chat's account, or the default one. */
function shownAccount(all) {
    const s = state.current;
    const runtime = s ? runtimeOf(s) : 'claude';
    return (s && all.find(a => a.id === s.account)) || all.find(a => a.runtime === runtime && a.isDefault) || all[0];
}

/** "Work: 5h 30% · 7d 41% used", or what is wrong with it. */
const accountTitle = (a) => `${a.label}: ${a.signedIn === false ? 'signed out'
    : usageText(a) ? `${usageText(a)} used` : 'no reading yet'}`;

/** The pill for `quotaAccounts()`: one account by name, the rest as dots. */
function drawAccountPill(all) {
    const a = shownAccount(all);
    const shown = quotaShown(a.windows);
    render([
        html`<span key="name" class="q-account"><i class="acct-dot" style=${a.color ? `background: ${a.color}` : ''}></i>
            <span>${a.label}</span></span>`,
        ...(a.signedIn === false ? [html`<span key="out" class="q-signin" aria-hidden="true"></span>`]
            : shown.length ? shown.map(w => pillWindow(w, w.type))
            : [html`<span key="empty" class="q-win"><span class="q-num">—</span></span>`]),
        pillReset(shown, 'reset'),
        html`<span key="others" class="q-others">${all.filter(o => o !== a).map(o => html`<i key=${o.id} class="q-other"
            data-level=${o.signedIn === false ? '' : usageLevel(o)} title=${accountTitle(o)}></i>`)}</span>`,
        quotaRing(shown[0] || null),
    ], dom.quotaPillBody);
}

/** Another chat is open, or this one moved: the pill may be another account's now. */
export function followAccount() {
    const all = quotaAccounts();
    if (all && shownAccount(all).id !== quota.drawnFor) renderQuota();
}

/**
 * The pill's contents, into #quota-pill-body. Its own function because the
 * one-second tick calls it too — without the title and aria-label work in
 * renderQuotaPill, which must not change every second.
 */
function drawQuotaPill() {
    const all = quotaAccounts();
    if (all) { drawAccountPill(all); return; }
    const shown = quotaShown();
    const codex = codexMeter();
    if (!shown.length && !codex) {
        // The same label-then-number shape a window gets below, so an empty pill
        // reads as "quota: nothing yet" rather than as a stray mark in the bar.
        // The dash is already this file's word for a window with no percentage.
        render([html`<span class="q-win" key="empty">
            <span class="q-label">Quota</span><span class="q-num">—</span>
        </span>`, quotaRing(null)], dom.quotaPillBody);
        return;
    }

    const groups = shown.map(w => pillWindow(w, w.type));

    // When the window comes back. The percentage says whether to worry; this
    // says whether to wait, and it is the half you plan an afternoon around.
    //
    // The first window that has one, rather than a hardcoded `five_hour`: the
    // bridge orders the 5-hour window first, so that is what this is in
    // practice, but a machine that only ever reports a weekly window still gets
    // a countdown instead of nothing.
    //
    // data-resets-at is what quotaClockNodes finds. It carries the timestamp
    // rather than the rendered text, so the clock needs to know nothing about
    // the shape of a snapshot.
    const reset = pillReset(shown, 'reset');

    render([...groups, reset, ...codexPill(codex, shown.length > 0), quotaRing(shown[0] || null)], dom.quotaPillBody);
}

/**
 * The pill as the activity layout draws it: a ring round the first window's
 * percentage, the 5-hour one in practice. Rendered in both layouts and shown
 * by the stylesheet in that one, so a layout switch needs no redraw. A stale
 * or missing reading is an empty ring with a dash, as the pill's own number.
 */
function quotaRing(w) {
    const pct = w && w.usedPercent !== null ? Math.round(w.usedPercent) : null;
    const age = w ? quotaAge(w.usedPercentAt) : null;
    const stale = age !== null && age > QUOTA_STALE_AFTER;
    const fill = pct === null || stale ? 0 : Math.max(0, Math.min(100, pct));
    return html`<span key="ring" class=${'q-ring' + (stale ? ' stale' : '')} aria-hidden="true"
        data-status=${(w && w.status) || ''} style=${`--q:${fill}`}>
        <span class="q-ring-num">${pct === null ? '—' : `${pct}%`}</span>
    </span>`;
}

// ── pace ─────────────────────────────────────────────────────────────────
//
// `pace` on a window is bridge/quota-pace.js's estimate: how far ahead of an
// even burn the window is, and when it reaches 100% at the current rate, if
// before the reset. Always worded as an estimate — "at this rate" — because a
// burst of work an hour ago reads as a steep rate until it settles.

/** "14:20", or "Tue 14:20" when it is not today. Unix seconds. */
function clockAt(secs) {
    const d = new Date(secs * 1000);
    const t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString()
        ? t : `${d.toLocaleDateString([], { weekday: 'short' })} ${t}`;
}

/** On course to reach 100% before the window resets. */
const onCourse = (w) => !!(w && w.pace && typeof w.pace.hitsLimitAt === 'number');

/** "4% ahead of an even pace · at this rate 100% at 14:20", as words. */
function paceWords(p) {
    const by = Math.round(Math.abs(p.aheadBy));
    const where = by < 1 ? 'on an even pace'
        : `${by}% ${p.aheadBy > 0 ? 'ahead of' : 'behind'} an even pace`;
    const when = typeof p.hitsLimitAt === 'number'
        ? `at this rate 100% at ${clockAt(p.hitsLimitAt)}`
        : 'won’t run out before reset';
    return `${where} · ${when}`;
}

function paceTitle(p) {
    const basis = p.basis === 'recent'
        ? `the last ${p.readings} readings, since ${clockAt(p.since)}`
        : 'the average since the window opened';
    return `An estimate from the official percentages: ${p.ratePerHour}% an hour, from ${basis}. `
        + `An even pace would be at ${Math.round(p.expectedPercent)}% now; at this rate it reaches `
        + `${Math.round(p.atResetPercent)}% by the reset.`;
}

/** The pace line under a popover row, or nothing when there is none to say. */
function paceLine(w) {
    if (!w.pace) return null;
    return html`<div class=${'q-pace' + (onCourse(w) ? ' warn' : '')} title=${paceTitle(w.pace)}>
        ${paceWords(w.pace)} <span class="q-est">estimate</span>
    </div>`;
}

/** "as of 2m ago" for any reading, which the popover always says. */
function asOf(at) {
    const age = quotaAge(at);
    return age === null ? '' : `as of ${fmtAge(age)}`;
}

/** One window's group in the pill: label, bar, number. */
function pillWindow(w, key) {
    const age = quotaAge(w.usedPercentAt);
    const stale = age !== null && age > QUOTA_STALE_AFTER;
    const pct = w.usedPercent;
    // The notch: on course to run out before the reset. Subtle on purpose — the
    // popover has the words, and the pill is in view all day.
    return html`<span key=${key} class=${'q-win' + (stale ? ' stale' : '') + (onCourse(w) ? ' q-oncourse' : '')}
        data-status=${w.status || ''}>
        <span class="q-label">${w.shortLabel}</span>
        ${quotaBar(pct, stale)}
        <span class="q-num">${pct === null ? '—' : `${Math.round(pct)}%`}</span>
    </span>`;
}

/** The countdown after a meter's windows, for the first that has a reset. */
function pillReset(windows, key) {
    const clock = windows.find(w => typeof w.resetsAt === 'number');
    return clock && html`<span key=${key} class="q-reset" title=${`${clock.label} resets`}>
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2"/>
            <path d="M12 7v5.2l3.4 2" stroke="currentColor" stroke-width="2"
                  stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        <span data-resets-at=${String(clock.resetsAt)}>${fmtLeft(clock.resetsAt)}</span>
    </span>`;
}

/** The Codex half of the pill: its name, then its windows or what is wrong. */
function codexPill(codex, afterClaude) {
    if (!codex) return [];
    const name = html`<span key="codex-name" class=${'q-runtime' + (afterClaude ? ' after' : '')}>Codex</span>`;
    if (codex.signedIn === false) {
        return [name, html`<span key="codex-signin" class="q-signin" aria-hidden="true"></span>`];
    }
    if (!codex.windows.length) {
        return [name, html`<span key="codex-empty" class="q-win"><span class="q-num">—</span></span>`];
    }
    return [name,
        ...codex.windows.map(w => pillWindow(w, `codex-${w.type}`)),
        // One countdown is all the bar has room for beside two meters; Codex's
        // is in the popover and the tooltip. It gets one when it is alone.
        !afterClaude && pillReset(codex.windows, 'codex-reset')];
}

/** Each window in words, for the pill's tooltip and its accessible name. */
function windowTitles(shown, name = '') {
    const titles = [];
    for (const w of shown) {
        const age = quotaAge(w.usedPercentAt);
        const pct = w.usedPercent;
        titles.push(pct === null
            ? `${name}${w.label}: no reading yet`
            : `${name}${w.label}: ${Math.round(pct)}% used${age === null ? '' : ` (${fmtAge(age)})`}`);
        if (typeof w.resetsAt === 'number') {
            titles[titles.length - 1] += `, resets in ${fmtLeft(w.resetsAt)}`;
        }
        if (onCourse(w)) {
            titles[titles.length - 1] += ` — at this rate 100% at ${clockAt(w.pace.hitsLimitAt)} (estimate)`;
        }
        // The word the flash was about, so hovering the pill still explains it
        // once the highlight has faded — and so the accessible name carries it
        // for somebody who never saw the highlight at all.
        if (w.status && w.status !== 'allowed') {
            titles[titles.length - 1] += w.status === 'rejected'
                ? ' — limit reached' : ' — nearly spent';
        }
    }
    return titles;
}

/** The pill: one compact group per window, worst first is not needed — the
 *  server already orders them 5-hour then weekly, which is how people ask. */
function renderQuotaPill() {
    drawQuotaPill();

    const all = quotaAccounts();
    quota.drawnFor = all ? shownAccount(all).id : null;
    if (all) {
        const a = shownAccount(all);
        const said = [windowTitles(quotaShown(a.windows), `${a.label} `).join(' · ') || accountTitle(a),
            ...all.filter(o => o !== a).map(accountTitle)].join(' · ');
        dom.quotaWrap.hidden = false;
        dom.quotaPill.title = said;
        dom.quotaPill.setAttribute('aria-label', `Quota used. ${said}`);
        return;
    }

    const shown = quotaShown();
    const codex = codexMeter();
    if (!shown.length && !codex) {
        // The restart row lives in this popover now, so a local window keeps the
        // pill even with nothing to report — hiding it would hide the only way
        // to restart the bridge from the UI, and a machine with the beacon off
        // or no trusted directory never gets a reading at all. A remote caller
        // cannot restart anything, so for them an empty pill is still empty.
        dom.quotaWrap.hidden = state.remote;
        dom.quotaPill.title = 'No quota reading yet';
        dom.quotaPill.setAttribute('aria-label', 'No quota reading yet. Bridge controls');
        return;
    }
    dom.quotaWrap.hidden = false;

    const titles = windowTitles(shown);
    if (codex) {
        if (codex.signedIn === false) titles.push('Codex: not signed in, run codex login');
        else if (!codex.windows.length) titles.push('Codex: no usage reading');
        for (const w of codex.windows) {
            titles.push(`Codex ${w.label}: ${Math.round(w.usedPercent)}% used`
                + (typeof w.resetsAt === 'number' ? `, resets in ${fmtLeft(w.resetsAt)}` : '')
                + (w.status === 'rejected' ? ' — limit reached' : '')
                + (onCourse(w) ? ` — at this rate 100% at ${clockAt(w.pace.hitsLimitAt)} (estimate)` : ''));
        }
    }

    const summary = titles.join(' · ');
    dom.quotaPill.title = summary;
    // The button's own text is "5h 98% 12m", which is a fine glance and a poor
    // accessible name, and `title` is only a fallback accname that browsers
    // disagree about using. Set here rather than once in the HTML because this
    // function re-runs every 30 seconds on quota.timer, and a name fixed at load
    // is a name that goes stale.
    dom.quotaPill.setAttribute('aria-label', `Quota used. ${summary}`);
}

/** One row per window, into #quota-windows. The tick calls this too while the
 *  panel is open, for the countdowns in it. */
function drawQuotaWindows() {
    const all = quotaAccounts();
    dom.quotaAccounts.hidden = !all;
    dom.quotaHead.hidden = !!all;
    dom.quotaWindows.hidden = !!all;
    render(all ? accountBlocks(all) : null, dom.quotaAccounts);
    if (all) return;
    const windows = (quota.snap && quota.snap.windows) || [];
    if (!windows.length) {
        render(html`<div class="q-row-sub" key="none">
            <span>Nothing observed yet. A turn or an open terminal will fill this in.</span>
        </div>`, dom.quotaWindows);
        return;
    }

    // Left: how old the reading is, always — "as of 2m ago" — since windows are
    // read at different moments by different sources, and amber past half an
    // hour. Or why there is no number. Right: the reset, which comes from the
    // stream and stays current even when the percentage does not. Under both,
    // the pace (bridge/quota-pace.js) when there is one.
    render(windows.map(w => panelWindow(w, w.type, windowAge(w))), dom.quotaWindows);
}

const windowAge = (w) => (w.usedPercent === null
    ? (w.status ? 'no percentage sent' : 'not observed yet') : asOf(w.usedPercentAt));

/** The popover's block for each account, the one the pill shows first. */
function accountBlocks(all) {
    const first = shownAccount(all);
    const bc = (quota.snap && quota.snap.beacon) || {};
    return [...[first, ...all.filter(a => a !== first)].map((a) => {
        const claude = a.id === 'claude';
        const busy = claude ? quota.refreshing || !!bc.running
            : a.id === 'codex' ? quota.codexRefreshing : quota.asking.has(a.id) || a.refreshing;
        const ask = claude ? refreshQuotaNow : a.id === 'codex' ? refreshCodexQuota : () => refreshAccount(a.id);
        const codex = a.id === 'codex' ? codexMeter() : null;
        const error = codex ? codex.error : a.error;
        return html`<section key=${a.id} class="q-block" aria-label=${a.label}>
            <div class="quota-head">
                <i class="acct-dot" style=${a.color ? `background: ${a.color}` : ''}></i>
                <span class="q-block-name">${a.label}</span>
                <span class="q-block-sub">${[a.runtime === 'codex' ? 'Codex' : 'Claude', a.plan, a.isDefault && 'default'].filter(Boolean).join(' · ')}</span>
                <button class=${'quota-refresh' + (busy ? ' busy' : '')} type="button" disabled=${busy || a.signedIn === false || (claude && !bc.dir)}
                    title=${claude && !bc.dir ? 'Needs a directory to run in — see below' : `Ask what ${a.label} has used now`}
                    onClick=${(e) => { e.stopPropagation(); ask(); }}>${busy ? 'Refreshing…' : 'Refresh'}</button>
            </div>
            ${a.signedIn === false ? html`<div class="quota-note"><div class="warn">Signed out. Sign in again under Manage accounts.</div></div>`
                : a.windows.length ? a.windows.map(w => panelWindow(w, w.type, windowAge(w)))
                : html`<div class="q-row-sub"><span>No reading yet. A turn on this account will bring one.</span></div>`}
            ${error && a.signedIn !== false && html`<div class="quota-note"><div class="warn">${error}</div></div>`}
        </section>`;
    }), html`<button key="manage" class="quota-refresh q-manage" type="button"
        onClick=${(e) => { e.stopPropagation(); showQuota(false); openSettingsAt('accounts'); }}>Manage accounts</button>`];
}

async function refreshAccount(id) {
    if (quota.asking.has(id)) return;
    quota.asking.add(id);
    renderQuota();
    try {
        const out = await post(`/api/quota/refresh?account=${encodeURIComponent(id)}`);
        if (out && out.quota) applyQuotaSnapshot(out.quota);
    } catch (err) {
        toast(err.message || 'That account could not be asked', 'warn');
    } finally {
        quota.asking.delete(id);
        renderQuota();
    }
}

/** One window's row in the popover, either meter's. `left` is what it needs saying, if anything. */
function panelWindow(w, key, left) {
    const age = quotaAge(w.usedPercentAt);
    const stale = age !== null && age > QUOTA_STALE_AFTER;
    const pct = w.usedPercent;
    const bar = quotaBar(pct, stale);

    // The reset's title is the absolute time, in clockAt's words like the
    // pace estimate's, so the two compare directly; it comes from resetsAt, not
    // the countdown, so it does not move as the countdown ticks.
    // The reset gets an element of its own rather than being joined into
    // one string, so the countdown is one text node the tick's diff moves
    // and the overage note beside it is left alone.
    return html`<div key=${key} class=${'q-row' + (stale ? ' stale' : '')}>
        <div class="q-row-top">
            <span>${w.label}</span>
            <span class="q-pct">${pct === null ? 'no reading' : `${Math.round(pct)}%`}</span>
        </div>
        ${bar && html`<span class="q-win" data-status=${w.status || ''}>${bar}</span>`}
        <div class="q-row-sub">
            <span class=${stale ? 'warn' : ''}>${left}</span>
            <span class=${w.status === 'rejected' ? 'bad' : w.status === 'allowed_warning' ? 'warn' : ''}>
                ${w.resetsAt ? html`<span class="q-resets" title=${`Resets at ${clockAt(w.resetsAt)}`}>resets in <span data-resets-at=${String(w.resetsAt)}>${fmtLeft(w.resetsAt)}</span></span>` : null}
                ${w.isUsingOverage ? (w.resetsAt ? ' · on overage' : 'on overage') : null}
            </span>
        </div>
        ${paceLine(w)}
    </div>`;
}

/**
 * Codex's section of the popover, into #quota-codex: its windows, or how to sign
 * in. Hidden where there is no Codex. The tick calls this too, for the countdown.
 */
function drawQuotaCodex() {
    // With more accounts Codex's built-in one is a block among theirs.
    const codex = quotaAccounts() ? null : codexMeter();
    dom.quotaCodex.hidden = !codex;
    if (!codex) { render(null, dom.quotaCodex); return; }

    const plan = codex.planType ? `${codex.planType} plan` : codex.accountType;
    const busy = quota.codexRefreshing;
    render([
        html`<div key="head" class="quota-head">
            <span>${plan ? `Codex · ${plan}` : 'Codex'}</span>
            <button class=${'quota-refresh' + (busy ? ' busy' : '')} type="button" disabled=${busy}
                    title="Ask Codex for its current usage"
                    onClick=${(e) => { e.stopPropagation(); refreshCodexQuota(); }}
                >${busy ? 'Refreshing…' : 'Refresh'}</button>
        </div>`,
        codex.signedIn === false && html`<div key="signin" class="quota-note">
            <div class="warn" title="Where no browser opens: codex login --device-auth. Then press Refresh."
                >Sign in to Codex: run <code>codex login</code></div>
        </div>`,
        ...codex.windows.map(w => panelWindow(w, w.type, asOf(w.usedPercentAt))),
        codex.signedIn && !codex.windows.length && !codex.error && html`<div key="none" class="q-row-sub">
            <span>Codex reports no usage windows for this account.</span>
        </div>`,
        codex.limitReached && html`<div key="limit" class="quota-note">
            <div class="warn">${`Limit reached: ${codex.limitReached.replace(/_/g, ' ')}`}</div>
        </div>`,
        codex.credits && codex.credits.hasCredits && html`<div key="credits" class="quota-note">
            ${codex.credits.unlimited ? 'Credits: unlimited'
                : `Credits: ${codex.credits.balance ?? 'available'}`}
        </div>`,
        codex.error && html`<div key="error" class="quota-note"><div class="warn">${codex.error}</div></div>`,
    ], dom.quotaCodex);
}

async function refreshCodexQuota() {
    if (quota.codexRefreshing) return;
    quota.codexRefreshing = true;
    renderQuotaPanel();
    try {
        const out = await post('/api/quota/refresh?runtime=codex');
        if (out && out.quota) applyQuotaSnapshot(out.quota);
    } catch (err) {
        toast(err.message || 'Codex could not be asked', 'warn');
    } finally {
        quota.codexRefreshing = false;
        renderQuotaPanel();
    }
}

function renderQuotaPanel() {
    drawQuotaWindows();
    drawQuotaCodex();

    // The history. Only status changes are kept, so this is short by
    // construction and empty most of the time.
    const all = quotaAccounts();
    const events = (quota.snap && quota.snap.events) || [];
    render(events.length ? [
        // The built-in account's: only that one's are kept here.
        html`<div key="head" class="q-ev-head">${all ? `Limit events on ${all.find(a => a.id === 'claude').label}` : 'Limit events'}</div>`,
        ...events.slice(0, 6).map((ev) => {
            const when = fmtAge(quotaAge(ev.at));
            const what = ev.from ? `${ev.from} → ${ev.to}` : ev.to;
            return html`<div key=${`${ev.type}:${ev.at}:${ev.to}`}>${`${ev.label}: ${what.replace(/_/g, ' ')} · ${when}`}</div>`;
        }),
    ] : null, dom.quotaEvents);

    render(quotaNoteLines(), dom.quotaNote);
}

/** The panel's note: the one thing the user can act on. Keyed by what each line
 *  is, so a line that stays put keeps its node while the ones around it change. */
function quotaNoteLines() {
    const out = [];
    const line = (key, text, cls) => out.push(html`<div key=${key} class=${cls}>${text}</div>`);
    const sl = quota.snap && quota.snap.statusLine;
    const bc = quota.snap && quota.snap.beacon;

    if (sl && !sl.present) {
        line('sl', 'Percentages come from the Claude Code status line, which only runs in a terminal. To turn it on:');
        out.push(html`<code key="sl-cmd">${repoScript('install-quota-statusline.js')}</code>`);
    } else if (sl && sl.present) {
        line('sl', `Updated ${fmtAge(quotaAge(sl.capturedAt))}`);
    }

    // Why the number is or is not moving. Without this a stale reading is
    // unexplained, which is the failure this whole feature is arranged against
    // — the pill can say a number is old, but only the beacon knows why.
    if (!bc) return out;

    // The button was pressed and could not even start. Above the rest, because
    // it is about the thing the user just did.
    if (quota.refreshError) line('refresh', `Refresh: ${quota.refreshError}`, 'warn');

    if (!bc.dir) {
        // The setup, the trust prompt and the rest are in docs/manual.md; this is
        // the line that says there is a setting at all.
        out.push(html`<div key="bc" title="Set quota.beacon and quota.beaconDir in ~/.tgxcode/settings.json. Open Claude Code in that directory once first: the beacon cannot answer the trust prompt."
            >Auto-refresh is off: set <code>quota.beaconDir</code> in settings.json.</div>`);
        return out;
    }

    // A directory is set but the timer is off. Refresh still works — it is the
    // timer that flag governs — so say that rather than repeating the setup
    // instructions at somebody who has already followed them.
    if (!bc.enabled) {
        line('bc', 'Auto-refresh is off (quota.beacon). Refresh runs it once.');
        return out;
    }

    // On, but not on this bridge. Worth saying rather than showing a last-run
    // age that will never move: on a dev window the beacon is the everyday
    // instance's job, and the reading here is whatever that one last harvested.
    if (bc.suppressed === 'dev-bridge') {
        line('bc', 'Auto-refresh runs on the everyday instance.');
        return out;
    }

    const every = bc.everyMinutes ? `every ${bc.everyMinutes}m` : '';
    if (bc.running) {
        line('bc', `Beacon running now in ${bc.dir}.`);
    } else if (bc.ok === false) {
        // The interesting case: it is on, and not working. Say which directory
        // and what went wrong, because the usual cause is a dialog waiting in a
        // TUI nobody can see.
        line('bc', `Beacon failing — ${bc.reason}`, 'warn');
        // `probed` splits the two failures that used to look identical, and the
        // user's next move is different for each: a run that never rendered is
        // sitting behind a dialog they have to go and answer, while one that
        // rendered and got no percentage is the CLI's own quota probe not
        // firing, which no amount of clicking here will fix.
        line('bc-why', bc.probed
            ? 'It started fine — the CLI just never produced a percentage. '
                + 'Nothing to answer; the reading below stands until it does.'
            : 'It never got as far as drawing a status line. Open Claude Code '
                + `in ${bc.dir} yourself and clear whatever is waiting.`);
        if (bc.screen) out.push(html`<code key="bc-screen">${bc.screen}</code>`);
    } else if (bc.ok) {
        out.push(html`<div key="bc" title=${`In ${bc.dir}, last run ${fmtAge(quotaAge(bc.at))}`
            + `${typeof bc.ms === 'number' ? ` (${(bc.ms / 1000).toFixed(1)}s)` : ''}`}
            >${`Auto-refresh ${every || 'on'}`}</div>`);
    } else {
        out.push(html`<div key="bc" title=${`In ${bc.dir}`}>${`Auto-refresh ${every || 'on'}, not run yet`}</div>`);
    }
    return out;
}

/**
 * The Refresh button's label and whether it can be pressed.
 *
 * Enabled on `beacon.dir` alone, not on `beacon.enabled` — that flag is the
 * *automatic* twenty-minute clock, and a machine with a trusted directory and
 * the timer switched off is exactly the one where pressing this is the point.
 */
function renderQuotaRefresh() {
    const btn = dom.quotaRefresh;
    const bc = (quota.snap && quota.snap.beacon) || null;
    const dir = bc && bc.dir;
    // `running` from the server covers a run the *timer* started, which this
    // window did not press and must still not double.
    const busy = quota.refreshing || !!(bc && bc.running);

    btn.textContent = busy ? 'Refreshing…' : 'Refresh';
    btn.classList.toggle('busy', busy);
    btn.disabled = busy || !dir;
    btn.title = !dir
        ? 'Needs a directory to run in — see below'
        : busy
            ? 'Reading the current percentage'
            : `Start a few-second Claude session in ${dir} just to read the percentage`;
}

/**
 * The restart row's label, and whether it can be pressed.
 *
 * `busy` comes off the class rather than a flag of its own so that
 * pullAndRestart's existing classList calls stay the single record of a restart
 * in progress — there is exactly one place that knows, and this reads it.
 */
export function renderQuotaRestart() {
    const btn = dom.quotaRestart;
    btn.hidden = state.remote;
    const busy = btn.classList.contains('busy');

    dom.quotaRestartLabel.textContent = busy ? 'Restarting…' : 'Restart bridge';
    dom.quotaRestartSub.textContent = busy
        ? 'Waiting for the replacement to answer'
        // The checkout is in the tooltip: a path wrapped over three lines of a
        // 306px popover, and it is the same path every time.
        : !state.bundled ? 'Pull and restart'
        : state.bundleNext ? `${state.bundleNext} is waiting. Now on ${state.bundleVersion || 'an unknown version'}`
        : `Version ${state.bundleVersion || 'unknown'}`;
    btn.title = busy
        ? 'Waiting for a bridge with a different pid to answer'
        : state.bundled && state.bundleNext ? `Restart onto ${state.bundleNext}, which came with the last update. `
            + 'The app does this by itself once no running turn would be ended by it'
        : state.bundled ? 'Restart the bridge that came with this app'
        : `Fast-forward ${state.root ? shortPath(state.root) : 'the checkout this bridge is serving'}, then restart it`;
}

export function renderQuota() {
    renderQuotaPill();
    renderQuotaRefresh();
    renderQuotaRestart();
    if (!dom.quotaMenu.hidden) renderQuotaPanel();
    syncQuotaClock();
}

/** Seconds left on a reset, on the server's clock corrected for drift. */
function quotaLeft(resetsAt) {
    return resetsAt - (quota.snap.now + quotaDrift());
}

/**
 * Every countdown currently on screen, pill and panel alike. Read off the
 * rendered DOM — reading Preact's nodes is fine; it is writing them that is not.
 *
 * The panel only counts while it is open. Closing it hides #quota-menu without
 * emptying it, so its rows are still in the document — ticking them would keep
 * the interval alive over text nobody can see, and worse, would keep it alive
 * after the pill's own countdown had run out. Reopening redraws the rows, so
 * nothing stale is ever shown.
 */
function quotaClockNodes() {
    const nodes = [...dom.quotaPillBody.querySelectorAll('[data-resets-at]')];
    if (!dom.quotaMenu.hidden) {
        nodes.push(...dom.quotaAccounts.querySelectorAll('[data-resets-at]'),
            ...dom.quotaWindows.querySelectorAll('[data-resets-at]'),
            ...dom.quotaCodex.querySelectorAll('[data-resets-at]'));
    }
    return nodes;
}

/**
 * Move every countdown on the pill and in the panel.
 *
 * **Not renderQuota on a one-second interval.** That would redraw the events and
 * the note, rewrite the Refresh and Restart buttons, and change the pill's
 * accessible name every second. This draws only the two places a countdown
 * lives — the pill body, and the panel's windows while the panel is open — and
 * because they are Preact renders now, the diff moves the countdown's text node
 * and leaves every other node, hover and focus where it was. It used to write
 * `textContent` into the marked nodes directly; those are Preact's now, and a
 * hand edit there would be undone, or worse, not, by the next render.
 *
 * `title` and `aria-label` are deliberately left to the thirty-second repaint.
 * They are the pill's accessible name, and a name that changes every second is
 * announced as a name that changes every second.
 */
function tickQuotaClocks() {
    if (!quota.snap) return stopQuotaClock();

    drawQuotaPill();
    if (!dom.quotaMenu.hidden) { drawQuotaWindows(); drawQuotaCodex(); }

    let counting = false;
    let last = 0;
    for (const n of quotaClockNodes()) {
        const at = Number(n.dataset.resetsAt);
        if (quotaLeft(at) > 0) counting = true;
        last = at;
    }
    if (counting || !last) return;

    // Everything on screen has run out. Stop, and ask once for a snapshot that
    // knows what comes next: the bridge drops a window whose reset has passed
    // (bridge/usage.js), so without this the pill sits on "due now" until some
    // unrelated turn happens to push one. Guarded by the timestamp rather than
    // by a bare flag, so a fetch that changes nothing cannot become a poll.
    stopQuotaClock();
    if (quota.awaitedReset !== last) {
        quota.awaitedReset = last;
        loadQuota();
    }
}

function stopQuotaClock() {
    clearInterval(quota.tick);
    quota.tick = null;
}

/**
 * Run the tick only while a reset is actually approaching.
 *
 * Called from renderQuota, which covers every way the marked nodes can change:
 * a snapshot arriving, the panel opening, and the thirty-second repaint. So the
 * interval is never left running over a pill with no countdown in it, and it
 * starts the moment the first reset time is picked up.
 */
function syncQuotaClock() {
    const live = !!quota.snap
        && quotaClockNodes().some(n => quotaLeft(Number(n.dataset.resetsAt)) > 0);
    if (live) {
        if (!quota.tick) quota.tick = setInterval(tickQuotaClocks, 1000);
    } else if (quota.tick) {
        stopQuotaClock();
    }
}

/**
 * How bad a window's status is, as a number worth comparing.
 *
 * A missing status is 0 rather than "unknown": a window nobody has reported on
 * is not a complaint, and renderQuotaPill already draws it without a colour. An
 * unrecognised string sorts as a warning rather than as fine — a status this app
 * has never heard of is not something to stay quiet about, and the CLI has added
 * to this vocabulary before.
 */
const QUOTA_RANK = { allowed: 0, allowed_warning: 1, rejected: 2 };
function quotaRank(status) {
    if (!status) return 0;
    const r = QUOTA_RANK[status];
    return r === undefined ? 1 : r;
}

/**
 * One quota snapshot, applied. The only place `quota.snap` should ever be set.
 *
 * Funnelled because there are three sources — the SSE push, the reconnect reload
 * and the Refresh button — and a flash that fires from one of them and not the
 * others is a notification whose presence depends on how the snapshot happened
 * to arrive.
 *
 * **The render has to come before the flash, not after.** `.quota-wrap[hidden]`
 * sets `display: none`, and a CSS animation added to a `display: none` subtree
 * never runs at all. renderQuota() is what takes the wrap out of hidden when the
 * first reading for a window lands — which is exactly the case a rate limit
 * arrives in.
 */
export function applyQuotaSnapshot(next) {
    const before = quota.snap;
    quota.snap = next;
    quota.at = Date.now();
    state.accountUsage = next.accounts || [];
    renderQuota();
    quotaFlash(before, next);
    for (const fn of quotaListeners) {
        try { fn(); } catch (err) { console.error(err); }
    }
}

// Whoever else draws from the same reading — the orchestrator page's meters —
// told when it moves, so nothing outside this file polls for usage.
const quotaListeners = new Set();

/** The usage windows from the latest reading, or none before the first. */
export const quotaWindows = () => (quota.snap && quota.snap.windows) || [];
/** Codex's windows from the same snapshot (`runtimes.codex.windows`), or none. */
export const codexQuotaWindows = () => { const c = codexMeter(); return (c && c.windows) || []; };

/** Be called whenever a new reading lands. */
export function onQuotaChange(fn) { quotaListeners.add(fn); }

/**
 * A window's status got worse — say so on the pill.
 *
 * This replaced a toast. `bridge/runner.js` emits a `notice` for a rate limit on
 * every turn for as long as the limit holds, so the toast was the same sentence
 * three times an hour, over the composer, about something already drawn in
 * colour in the header. What the pill was missing was not information; it was
 * something that moves when the state gets worse.
 *
 * Shaped after claudeFlash(): a before/after diff that points at the thing that
 * moved, rather than a second idea about what "this just changed" looks like.
 *
 * **Per window, not worst-overall.** With the 5-hour window already `rejected`
 * and the weekly one going `allowed` -> `rejected`, the worst status is
 * `rejected` on both sides — a worst-only compare says nothing about a second
 * window falling over, which is the moment somebody most needs telling.
 *
 * **A null `before` never flashes.** A cold start with a limit already in force
 * renders a red pill and stays quiet: nothing just happened, and a page load is
 * not news. It does mean a reconnect flashes for anything that worsened while
 * the stream was down, which is the point — loadQuota() runs on `open` for
 * exactly that catch-up.
 *
 * There is no repeat suppression here and none is needed. bridge/server.js only
 * broadcasts `quota` when usage.noteRateLimitEvent says a reading moved, and a
 * reading that moved without a status change raises no rank. Two gates, neither
 * of which is a timer somebody has to tune.
 */
/** What can flash: Claude's windows, or with more accounts every one's, by name. */
const flashWindows = (snap) => (quotaAccounts()
    ? (snap.accounts || []).flatMap(a => a.windows.map(w => ({ key: `${a.id}:${w.type}`, status: w.status, label: `${a.label} ${w.label}` })))
    : (snap.windows || []).map(w => ({ key: w.type, status: w.status, label: w.label })));

function quotaFlash(before, after) {
    if (!before || !after) return;

    const was = new Map(flashWindows(before).map(w => [w.key, quotaRank(w.status)]));
    let worst = 0;
    let which = null;
    for (const w of flashWindows(after)) {
        const now = quotaRank(w.status);
        // A type never seen before, arriving already bad, counts as a rise from
        // fine — which is why the fallback is 0 rather than `now`.
        if (now <= (was.has(w.key) ? was.get(w.key) : 0)) continue;
        if (now > worst) { worst = now; which = w; }
    }
    if (!worst) return;

    const said = `${which.label} quota ${worst >= 2 ? 'limit reached' : 'nearly spent'}.`;

    // No window data means no pill on screen, and a flash nobody can see is not
    // a notification. This is the one case that still earns the toast the rest
    // of this replaced. It should be unreachable — a rate_limit_event always
    // carries a status, and renderQuotaPill shows the wrap for a status alone —
    // but the failure mode without it is silence, which is the thing this
    // feature exists to avoid.
    if (dom.quotaWrap.hidden) { toast(said, 'warn', 7000); return; }

    // #toasts was the aria-live region and is no longer in this path, so the
    // flash would otherwise announce nothing at all.
    dom.quotaLive.textContent = said;

    const pill = dom.quotaPill;
    pill.dataset.flash = worst >= 2 ? 'bad' : 'warn';
    pill.classList.remove('q-flash');
    void pill.offsetWidth;      // restart it when a second window goes moments later
    pill.classList.add('q-flash');
    clearTimeout(quota.flashTimer);
    // Three 0.7s pulses. Removing the class is also what ends the reduced-motion
    // treatment, which holds the tint rather than animating it.
    quota.flashTimer = setTimeout(() => {
        pill.classList.remove('q-flash');
        delete pill.dataset.flash;
    }, 2100);
}

/**
 * Refresh the percentage now.
 *
 * The bridge answers with the whole quota payload rather than an
 * acknowledgement, so one round trip both runs the beacon and returns what it
 * produced — including the reason when a run was blocked by a dialog, which is
 * the case worth seeing.
 */
async function refreshQuotaNow() {
    if (quota.refreshing) return;
    quota.refreshing = true;
    quota.refreshError = null;
    renderQuota();
    try {
        const out = await post('/api/quota/refresh');
        // The beacon only ever moves `usedPercent` and the harvest stamp —
        // `status` is stream-only (bridge/usage.js) — so pressing Refresh cannot
        // flash the pill. It goes through the funnel anyway rather than relying
        // on that staying true.
        if (out && out.quota) applyQuotaSnapshot(out.quota);
    } catch (err) {
        // A 409: not set up, or a run already going. Both are worth a line in
        // the panel and neither is worth a toast — the user is looking straight
        // at the thing they just pressed.
        quota.refreshError = err.message;
    } finally {
        quota.refreshing = false;
        renderQuota();
    }
}

export function showQuota(on) {
    present(dom.quotaMenu, on, { as: 'menu' });
    dom.quotaPill.setAttribute('aria-expanded', String(on));
    // The two popovers must not sit open together, and each one's outside-click
    // listener is stopped by the other's trigger. There were three of these
    // until the bell's went into the settings page.
    // syncQuotaClock as well as the render: the panel can hold a countdown the
    // pill does not draw — the pill only clocks a window that has a percentage
    // or a status — so opening it is one of the ways a first reset time reaches
    // the screen, and closing it is one of the ways the last one leaves.
    if (on) { noticeNewBundle(); renderQuotaPanel(); showNewMenu(false); showBarMore(false); showCv(false); showPhoneInstalls(false); }
    syncQuotaClock();
}

export async function loadQuota() {
    try {
        applyQuotaSnapshot(await get('/api/quota'));
    } catch {
        // A bridge without the route, or one that is down. The pill simply does
        // not appear; there is nothing here worth a toast.
    }
}

dom.quotaRefresh.addEventListener('click', (e) => {
    // The pill's own handler toggles the popover, and this button lives inside
    // it — without this the popover would shut on the click that asked for a
    // reading, hiding the result.
    e.stopPropagation();
    refreshQuotaNow();
});

dom.quotaRestart.addEventListener('click', (e) => {
    // Same reason as Refresh above: this button is inside the popover, and
    // without this the pill's toggle and the document listener would shut it on
    // the click that asked for a restart — taking the busy label with it.
    e.stopPropagation();
    pullAndRestart();
});

dom.quotaPill.addEventListener('click', (e) => {
    e.stopPropagation();
    showQuota(!isUp(dom.quotaMenu));
});

document.addEventListener('click', (e) => {
    if (!dom.quotaMenu.hidden && !e.target.closest('#quota-wrap')) showQuota(false);
    if (!dom.cvMenu.hidden && !e.target.closest('#cv-wrap')) showCv(false);
    if (!dom.cxvMenu.hidden && !e.target.closest('#cxv-wrap')) showCodexVersion(false);
});

// ---------------------------------------------------------------------------
// Claude Code version
// ---------------------------------------------------------------------------
//
// The summary is the bridge's (bridge/claude-version.js): installed, newest on
// the configured channel, and which live sessions are on an older binary than
// the one installed. Three surfaces draw it — the bar badge, the Update channel
// row in settings, and the conversation header of a session that is itself on
// an old binary — and all three read `state.cv` and nothing else.

state.cv = null;
state.cvBusy = false;

const cvStale = () => (state.cv && state.cv.staleSessions) || [];

export function applyCv(summary) {
    if (!summary || typeof summary !== 'object') return;
    state.cv = summary;
    renderCv();
}

export async function loadCv({ fresh = false } = {}) {
    try {
        applyCv(await get(`/api/claude-version${fresh ? '?refresh=1' : ''}`));
    } catch {
        // A bridge without the route. Nothing appears, which is the right answer.
    }
}

function renderCv() {
    const cv = state.cv;
    const stale = cvStale();
    const show = !!cv && !state.remote && (cv.behind || stale.length > 0 || cv.updating || state.cvBusy);
    dom.cvWrap.hidden = !show;
    if (!show) showCv(false);
    if (cv) {
        // "Claude" is a span of its own so a compact bar can drop it and keep
        // the arrow and the version, which are the news.
        if (cv.behind) {
            dom.cvPill.replaceChildren(el('span', { class: 'cv-name' }, 'Claude '), `↑ ${cv.latest}`);
        } else {
            dom.cvPill.textContent = `${stale.length} on old Claude`;
        }
        dom.cvPill.dataset.kind = cv.behind ? 'behind' : 'stale';
        dom.cvPill.title = cv.behind
            ? `Claude Code ${cv.installed} is installed; ${cv.latest} is the newest on ${cv.channel}`
            : `${stale.length} running ${stale.length === 1 ? 'session is' : 'sessions are'} `
                + `on an older binary than the installed ${cv.installed}`;
    }
    if (!dom.cvMenu.hidden) renderCvPanel();
    // The Update channel row's note — see cvSettingsNoteV(). A no-op while
    // Settings is shut.
    renderSettings();
    if (state.current) renderHeader();
}

function renderCvPanel() {
    const cv = state.cv;
    if (!cv) return;
    const stale = cvStale();
    const byId = new Map(state.sessions.map(s => [s.sessionId, s]));
    // Keyed by what each row is, so the stale list can come and go without the
    // two version rows above it being rebuilt, and a session's button keeps its
    // node — and the pointer on it — across the `claude-version` push that
    // arrives while you are reaching for it.
    render([
        html`<div key="installed" class="q-row cv-row"><span>Installed</span><b>${cv.installed || 'unknown'}</b></div>`,
        html`<div key="newest" class="q-row cv-row"><span>${`Newest on ${cv.channel}`}</span><b>${cv.latest || '—'}</b></div>`,
        cv.error && html`<div key="error" class="quota-note">
            <div class="warn">${`Could not ask the registry: ${cv.error}`}</div>
        </div>`,
        stale.length > 0 && html`<div key="stale" class="q-row">
            <div class="cv-stale-head">${`Running an older binary (${stale.length})`}</div>
            ${stale.map((x) => {
                const s = byId.get(x.id);
                return html`<button key=${x.id} class="cv-stale" type="button" title="Open this session"
                        onClick=${(e) => { e.stopPropagation(); showCv(false); openSession(x.id); }}>
                    <span class="cv-stale-title">${s ? s.title : x.id.slice(0, 8)}</span>
                    <span class="cv-stale-ver">${x.version}</span>
                </button>`;
            })}
            <div class="quota-note">Each keeps the binary it started on until its process ends. Stop one and send it a message to move it to the installed version.</div>
        </div>`,
        cv.lastUpdate && !cv.lastUpdate.ok && html`<div key="failed" class="quota-note">
            <div class="warn">The last update failed:</div>
            <code>${cv.lastUpdate.output || 'no output'}</code>
        </div>`,
    ], dom.cvBody);

    const busy = state.cvBusy || cv.updating;
    dom.cvUpdate.hidden = !cv.behind && !busy;
    dom.cvUpdate.disabled = busy;
    dom.cvUpdate.classList.toggle('busy', busy);
    dom.cvUpdateLabel.textContent = busy ? 'Updating…'
        : cv.latest ? `Update to ${cv.latest}` : 'Update now';

    const ver = cvChangelogVersion();
    dom.cvChangelog.hidden = !ver;
    dom.cvChangelog.title = ver ? `What changed in Claude Code ${ver}` : '';
}

export function showCv(on) {
    // Whoever closes the version panel closes both of them.
    if (!on) showCodexVersion(false);
    if (on === isUp(dom.cvMenu)) return;
    present(dom.cvMenu, on, { as: 'menu' });
    dom.cvPill.setAttribute('aria-expanded', String(on));
    if (on) { renderCvPanel(); showCodexVersion(false); showQuota(false); showNewMenu(false); showBarMore(false); showPhoneInstalls(false); }
}

async function updateClaudeNow() {
    if (state.cvBusy) return;
    state.cvBusy = true;
    renderCv();
    try {
        const out = await post('/api/claude-version/update');
        applyCv(out.summary);
        if (out.ok) {
            const cv = out.summary || {};
            toast(cv.behind ? 'claude update ran, but the installed version did not move'
                : `Claude Code ${cv.installed} is installed`, cv.behind ? 'warn' : 'info');
        } else {
            toast('Claude Code could not be updated — see the version panel', 'warn');
        }
    } catch (err) {
        if (err.data && err.data.summary) applyCv(err.data.summary);
        toast(err.message || 'Claude Code could not be updated', 'warn');
    } finally {
        state.cvBusy = false;
        renderCv();
    }
}

/**
 * The Update channel row in Claude settings, which is where somebody looking for
 * "what version am I on" goes. A vnode that reads `state` and nothing else, so
 * it can sit in any tree; renderCv() redraws Settings when `state.cv` moves,
 * which is a diff now rather than a rebuild, so nothing being typed there is
 * lost. Returns null when there is nothing to say.
 */
export function cvSettingsNoteV() {
    const cv = state.cv;
    if (!cv || !cv.installed) return null;
    const busy = state.cvBusy || cv.updating;
    return html`<div key="cv-note" class="settings-row-note cv-note">
        ${`Installed ${cv.installed}`}${cv.latest ? ` · newest on this channel ${cv.latest}` : ''}${
            cv.behind && !state.remote
                ? html`<button class="linkish" type="button" disabled=${busy} onClick=${updateClaudeNow}>${busy ? ' Updating…' : ' Update now'}</button>`
                : null}
    </div>`;
}

dom.cvPill.addEventListener('click', (e) => {
    e.stopPropagation();
    showCv(!isUp(dom.cvMenu));
});
/**
 * The release notes for a version. GitHub anchors each CHANGELOG.md heading by
 * its text with the dots dropped, so 2.1.281 is #21281.
 */
const cvChangelogUrl = (v) =>
    `https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#${String(v).replace(/\./g, '')}`;

/**
 * Which version's notes to open: the one on offer when there is one, and the
 * installed one when the pill is only up for sessions on an older binary.
 */
function cvChangelogVersion() {
    const cv = state.cv || {};
    return (cv.behind ? cv.latest : cv.installed) || null;
}

// Electron's window-open handler hands this to the default browser.
const openCvChangelog = (v) => window.open(cvChangelogUrl(v), '_blank', 'noreferrer');

// The two things the pill is for, without opening the panel first.
dom.cvPill.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showCv(false);
    const cv = state.cv || {};
    const busy = state.cvBusy || cv.updating;
    const ver = cvChangelogVersion();
    openContextMenu(e, [
        {
            label: busy ? 'Updating…' : cv.latest ? `Update to ${cv.latest}` : 'Update now',
            onClick: updateClaudeNow,
            disabled: busy ? 'An update is already running'
                : !cv.behind && 'Already on the newest version',
        },
        {
            label: ver ? `Open changelog (${ver})` : 'Open changelog',
            onClick: () => openCvChangelog(ver),
            disabled: !ver && 'No version known yet',
        },
    ]);
});
dom.cvChangelog.addEventListener('click', (e) => {
    e.stopPropagation();
    const ver = cvChangelogVersion();
    if (ver) openCvChangelog(ver);
});
dom.cvCheck.addEventListener('click', async (e) => {
    e.stopPropagation();
    dom.cvCheck.disabled = true;
    try { await loadCv({ fresh: true }); } finally { dom.cvCheck.disabled = false; }
});
dom.cvUpdate.addEventListener('click', (e) => {
    e.stopPropagation();
    updateClaudeNow();
});

// ---------------------------------------------------------------------------
// Codex version
// ---------------------------------------------------------------------------
//
// The same badge for Codex (bridge/codex/version.js), with two differences: it
// also says when the installed one is outside the range this bridge was tested
// with, and it has no update button — it says how.

state.codexVersion = null;

/**
 * The stale-process entry for this session from either version check, with the
 * installed version it is behind: `{id, version, installed}`, or null. A caller
 * asks by id and never has to know which CLI the session runs on.
 */
export function staleFor(id) {
    for (const summary of [state.cv, state.codexVersion]) {
        const hit = summary && (summary.staleSessions || []).find(x => x.id === id);
        if (hit) return { ...hit, installed: summary.installed };
    }
    return null;
}

export function applyCodexVersion(summary) {
    if (!summary || typeof summary !== 'object') return;
    state.codexVersion = summary;
    renderCodexVersion();
}

export async function loadCodexVersion({ fresh = false } = {}) {
    try {
        applyCodexVersion(await get(`/api/codex-version${fresh ? '?refresh=1' : ''}`));
    } catch {
        // A bridge without the route. Nothing appears, which is the right answer.
    }
}

/** "0.172.0 up to (not including) 0.175.0". */
const testedRange = (t) => (t ? `${t.min} up to, not including, ${t.below}` : '—');

function renderCodexVersion() {
    const v = state.codexVersion;
    const stale = (v && v.staleSessions) || [];
    const show = !!v && !!v.installed && (v.behind || !!v.outsideTested || stale.length > 0);
    dom.cxvWrap.hidden = !show;
    if (!show) showCodexVersion(false);
    if (v) {
        dom.cxvPill.textContent = v.outsideTested ? `Codex ${v.installed} untested`
            : v.behind ? `Codex ↑ ${v.latest}`
            : `${stale.length} on old Codex`;
        dom.cxvPill.title = v.outsideTested
            ? `Codex ${v.installed} is ${v.outsideTested} than this bridge was tested with (${testedRange(v.tested)})`
            : v.behind ? `Codex ${v.installed} is installed; ${v.latest} is the newest`
            : `${stale.length} running ${stale.length === 1 ? 'session is' : 'sessions are'} `
                + `on an older Codex than the installed ${v.installed}`;
    }
    if (!dom.cxvMenu.hidden) renderCodexVersionPanel();
    if (state.current) renderHeader();
}

function renderCodexVersionPanel() {
    const v = state.codexVersion;
    if (!v) return;
    const stale = v.staleSessions || [];
    const byId = new Map(state.sessions.map(s => [s.sessionId, s]));
    render([
        html`<div key="installed" class="q-row cv-row"><span>Installed</span><b>${v.installed || 'unknown'}</b></div>`,
        html`<div key="newest" class="q-row cv-row"><span>Newest</span><b>${v.latest || '—'}</b></div>`,
        html`<div key="tested" class="q-row cv-row"><span>Tested</span><b>${v.tested ? `${v.tested.min} – <${v.tested.below}` : '—'}</b></div>`,
        v.outsideTested && html`<div key="outside" class="quota-note">
            <div class="warn">${`This Codex is ${v.outsideTested} than the versions this bridge was tested with. `
                + 'It may work; it has not been looked at.'}</div>
        </div>`,
        v.error && html`<div key="error" class="quota-note">
            <div class="warn">${`Could not ask the registry: ${v.error}`}</div>
        </div>`,
        v.behind && html`<div key="how" class="quota-note">${v.howToUpdate}</div>`,
        stale.length > 0 && html`<div key="stale" class="q-row">
            <div class="cv-stale-head">${`Running an older Codex (${stale.length})`}</div>
            ${stale.map((x) => {
                const s = byId.get(x.id);
                return html`<button key=${x.id} class="cv-stale" type="button" title="Open this session"
                        onClick=${(e) => { e.stopPropagation(); showCodexVersion(false); openSession(x.id); }}>
                    <span class="cv-stale-title">${s ? s.title : x.id.slice(0, 8)}</span>
                    <span class="cv-stale-ver">${x.version}</span>
                </button>`;
            })}
            <div class="quota-note">Each keeps the Codex it started on until its process ends.</div>
        </div>`,
    ], dom.cxvBody);
}

export function showCodexVersion(on) {
    if (on === isUp(dom.cxvMenu)) return;
    // The others first: showCv(false) closes this panel too, so it goes before.
    if (on) { showCv(false); showQuota(false); showNewMenu(false); showBarMore(false); showPhoneInstalls(false); }
    present(dom.cxvMenu, on, { as: 'menu' });
    dom.cxvPill.setAttribute('aria-expanded', String(on));
    if (on) renderCodexVersionPanel();
}

dom.cxvPill.addEventListener('click', (e) => {
    e.stopPropagation();
    showCodexVersion(!isUp(dom.cxvMenu));
});
dom.cxvCheck.addEventListener('click', async (e) => {
    e.stopPropagation();
    dom.cxvCheck.disabled = true;
    try { await loadCodexVersion({ fresh: true }); } finally { dom.cxvCheck.disabled = false; }
});

// Ages move on their own, so the pill is repainted on a clock rather than only
// when a snapshot arrives. Half a minute is enough for "12m ago" and for the
// crossing into stale, and cheap enough to leave running.
//
// The countdown does not wait for this — tickQuotaClocks runs it at 1 Hz. What
// this interval still owns for the countdown is its syncQuotaClock, the safety
// net that starts the tick if a reset time ever arrives by a path that forgets
// to render.
quota.timer = setInterval(renderQuota, 30000);
