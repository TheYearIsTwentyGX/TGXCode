// The Notifications group: the per-browser switches for web/notifications.js.
//
// A Preact component, drawn into the Settings body by renderSettings like the
// groups built from rows. It used to be markup in web/index.html with three
// listeners wired at load and a painter that wrote `checked` and `textContent`
// into it after every redraw; now the markup is here and what it shows is read
// off `notify` each time it draws.
//
// Imports nothing from app.js.

import { html, useState } from '../vendor/preact.js';
import { toast } from '../dom.js';
import { announce, announceRequested, chime, notify, notifyPermission, setRequestedMode, wakeAudio,
} from '../notifications.js';
import { settingDesc, settingTip } from './general.js';
import { saveSettings } from './index.js';
import { state } from '../state.js';

// ── notification settings ────────────────────────────────────────────────
//
// These were a popover under a bell in the bar. The bell is gone: it was two
// things at once — a switch and a status light — and the switch belongs with
// every other switch. What went with it is the at-a-glance reading of whether
// anything would fire at all, which is now only visible here; the note below
// still says what the rules are, and `Try it` still answers "did that work".
//
// Per-browser, and deliberately not moved into `~/.tgxcode/settings.json` with
// the rest of the settings page. Whether a notification *can* fire is something
// each browser decides — a permission granted in Chrome says nothing about the
// Electron shell — so a shared preference would show ticked on one surface and
// be silently overruled on another. The group says "this browser only" out loud
// rather than leaving that to be discovered.

const NOTE = {
    unsupported: 'This browser has no desktop notifications, so the sound is all '
        + 'there is here.',
    denied: 'The browser is blocking notifications for this page. Allow them in '
        + 'its site settings and this will come back.',
    rules: 'What speaks up is set under What notifies, below. By default a plan, a '
        + 'question or a permission always does — the turn is stopped until you '
        + 'answer — and a turn finishing only if it ran over 30 seconds. Never for '
        + 'the session already in front of you.',
};
const DESKTOP_NOTE = 'Turning this on asks the browser for permission.';
const SOUND_NOTE = 'A short chime.';
const WORKERS_NOTE = 'Sessions an orchestrator started stay quiet. Their notifications '
    + 'still show; only the chime is dropped.';
const REQUESTED_NOTE = 'When you ask an agent to tell you about something, it sends one of these. '
    + 'They ignore the two switches above and every category below: only this turns them off.';

/** The group, as a vnode for renderSettings. */
export function notifyCard() {
    return html`<${NotifyGroup} key="notify" />`;
}

/**
 * What it reads lives in `notify` and in the browser's permission, neither of
 * which is state anything redraws on, so the component redraws itself after
 * each change it makes. The rest of the time it is redrawn with the panel.
 */
function NotifyGroup() {
    const [, redraw] = useState(0);
    const again = () => redraw(n => n + 1);

    const perm = notifyPermission();
    // The checkbox shows what will actually happen, not what was asked for: a
    // ticked box that the browser is quietly overruling is worse than an
    // unticked one, and unticked is also what invites the click that asks.
    // Controlled, and Preact compares `checked` with the DOM, so a click the
    // browser then refused is put back by the redraw.
    const desktopOn = notify.desktop && perm === 'granted';
    const stuck = perm === 'denied' ? NOTE.denied : perm === 'unsupported' ? NOTE.unsupported : '';

    const onDesktop = async (e) => {
        notify.desktop = e.target.checked;
        localStorage.setItem('notifyDesktop', notify.desktop ? '1' : '0');
        // Asking here and nowhere else is deliberate: a permission prompt no
        // gesture invited is the one people press Block on, and some browsers
        // refuse to show it at all.
        if (notify.desktop && notifyPermission() === 'default') {
            try { await Notification.requestPermission(); } catch { /* renders as denied */ }
        }
        again();
    };
    const onSound = (e) => {
        notify.sound = e.target.checked;
        localStorage.setItem('notifySound', notify.sound ? '1' : '0');
        // This click is a gesture, which is what an AudioContext has been waiting
        // for if the page has not been touched yet.
        if (notify.sound) { wakeAudio(); chime('done'); }
        again();
    };
    const onMuteWorkers = (e) => {
        notify.muteWorkers = e.target.checked;
        localStorage.setItem('notifyMuteWorkers', notify.muteWorkers ? '1' : '0');
        again();
    };
    const onRequested = async (e) => {
        setRequestedMode(e.target.value);
        if (notify.requested !== 'off' && notifyPermission() === 'default') {
            try { await Notification.requestPermission(); } catch { /* renders as denied */ }
            // The answer changes what this window can show.
            setRequestedMode(notify.requested);
        }
        if (notify.requested === 'sound') wakeAudio();
        again();
    };
    const onTryRequested = () => {
        wakeAudio();
        announceRequested({ id: `try-${Date.now()}`, sessionId: null, title: 'Requested notification',
            summary: 'This is what one you asked an agent for will look like.' });
        if (notify.requested === 'off') toast('Requested notifications are off here.', 'warn');
        else if (notify.requested === 'toast' && notifyPermission() !== 'granted') {
            toast('The browser is not allowing notifications, so nothing would show.', 'warn');
        }
    };
    // Worth having: Focus Assist and Do Not Disturb drop notifications without a
    // word, so "did that work" is otherwise unanswerable until a turn ends.
    const onTry = () => {
        announce('TGXCode', 'This is what a finished turn will look like.', 'done', null);
        if (!notify.sound && (!notify.desktop || notifyPermission() !== 'granted')) {
            toast('Both switches are off, so nothing would fire.', 'warn');
        }
    };

    return html`<section id="set-g-notify" class="settings-group">
        <h2 class="settings-group-title">Notifications</h2>
        <p class="settings-group-note">What reaches you when this window is not
            in front. Saved in this browser only, not in the settings file.</p>

        <div class="settings-row">
            <div class="settings-row-text">
                <div class="settings-row-label">Show a desktop notification${settingTip(DESKTOP_NOTE)}</div>
                ${settingDesc(DESKTOP_NOTE)}
            </div>
            <div class="settings-row-ctl">
                <label class="settings-check">
                    <input id="opt-desktop" type="checkbox" checked=${desktopOn}
                        disabled=${perm === 'denied' || perm === 'unsupported'}
                        onChange=${onDesktop} />
                    <span class="settings-box"></span>
                </label>
            </div>
        </div>

        <div class="settings-row">
            <div class="settings-row-text">
                <div class="settings-row-label">Play a sound${settingTip(SOUND_NOTE)}</div>
                ${settingDesc(SOUND_NOTE)}
            </div>
            <div class="settings-row-ctl">
                <label class="settings-check">
                    <input id="opt-sound" type="checkbox" checked=${notify.sound}
                        onChange=${onSound} />
                    <span class="settings-box"></span>
                </label>
            </div>
        </div>

        <div class="settings-row">
            <div class="settings-row-text">
                <div class="settings-row-label">Mute sounds from orchestrator workers${settingTip(WORKERS_NOTE)}</div>
                ${settingDesc(WORKERS_NOTE)}
            </div>
            <div class="settings-row-ctl">
                <label class="settings-check">
                    <input id="opt-mute-workers" type="checkbox" checked=${notify.muteWorkers}
                        disabled=${!notify.sound} onChange=${onMuteWorkers} />
                    <span class="settings-box"></span>
                </label>
            </div>
        </div>

        <div class="settings-row">
            <div class="settings-row-text">
                <div class="settings-row-label">Notifications you asked an agent for${settingTip(REQUESTED_NOTE)}</div>
                ${settingDesc(REQUESTED_NOTE)}
            </div>
            <div class="settings-row-ctl">
                <select id="opt-requested" class="settings-select" aria-label="Notifications you asked an agent for"
                    value=${notify.requested} onChange=${onRequested}>
                    <option value="sound">Show, with the attention sound</option>
                    <option value="toast">Show, silently</option>
                    <option value="off">Off</option>
                </select>
                <button id="notify-try-requested" class="btn" type="button" onClick=${onTryRequested}>Try it</button>
            </div>
        </div>

        <div class="settings-row">
            <div class="settings-row-text">
                <div class="settings-row-label">When one fires</div>
                <div id="notify-note" class=${'settings-row-note' + (stuck ? ' is-warn' : '')}
                    >${stuck || NOTE.rules}</div>
            </div>
            <div class="settings-row-ctl">
                <button id="notify-try" class="btn" type="button" onClick=${onTry}>Try it</button>
            </div>
        </div>
    </section>`;
}

/**
 * The muted projects, under What notifies: each with an Unmute. Muting is done
 * from a project card's ⋮ menu, where the project is; this is where the list of
 * them is, which the rail cannot show.
 */
export function mutedProjectsList() {
    const s = state.settings;
    const data = (s.data && s.data.notifications) || {};
    const list = Array.isArray(data.mutedProjects) ? data.mutedProjects : [];
    const locked = s.scope !== 'user';
    return html`<div class="settings-row">
        <div class="settings-row-text">
            <div class="settings-row-label">Muted projects</div>
            <div class="settings-row-note">${list.length
                ? 'Nothing from these reaches you, asks included.'
                : 'None. Mute one from the ⋮ on its card in the rail.'}</div>
            ${list.length ? html`<ul class="muted-projects">${list.map(name => html`
                <li key=${name}><span>${name}</span>
                    <button class="linkish" type="button" disabled=${locked || s.saving}
                        onClick=${() => saveSettings('notifications',
                            { mutedProjects: list.filter(x => x !== name) })}>Unmute</button></li>`)}</ul>`
                : null}
        </div>
    </div>`;
}
