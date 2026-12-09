// The Push group: where a phone is reached when something wants you, and what
// it is told. bridge/push.js has the design; this is its desk.
//
// Two halves. The endpoints, from `/api/push`: each with its health, a Test that
// sends one now and says what happened, and Remove; and a row to add an ntfy
// topic (or a UnifiedPush endpoint by hand — the Android app registers its own).
// Then the `push` section of the settings file, drawn with settingRow like any
// other group: how much a push says, which kinds are pushed, and how long an ask
// with nobody attached is held for one.
//
// From a phone the URLs are drawn masked and the settings locked, as the routes
// and `PUT /api/prefs` are; adding (https, public host only), testing and
// removing an endpoint stay open there, because the phone registers its own
// (docs/remote.md).
//
// Imports from app.js's world only through modules that do not read an app.js
// binding at load, for the reason web/settings/general.js gives.

import { html, useEffect, useState } from '../vendor/preact.js';
import { del, get, post } from '../api.js';
import { toast } from '../dom.js';
import { state } from '../state.js';
import { DeleteButton } from '../snippets/settings.js';
import { settingHeading, settingRow } from './general.js';
import { renderSettings } from './index.js';

// Rows of the settings file drawn inside this card. Mirrors USER_ONLY in
// bridge/prefs.js and SHAPE.push there.
const GROUP = { section: 'push', userOnly: true };
const ROWS = [
    { key: 'content', type: 'choice',
        label: 'What a push says',
        options: [['minimal', 'Minimal'], ['titles', 'With titles'], ['full', 'With a summary']],
        note: 'Minimal: what happened and which session, by id — "Approval waiting". With titles adds the '
            + 'session’s title and project. With a summary adds one line, such as the tool and the first '
            + 'line of its command. Transcript text is never sent. An ntfy topic can be read by anyone '
            + 'who knows its name.' },
    { type: 'heading', label: 'Push when' },
    { key: 'requested', type: 'bool', label: 'An agent sends a notification you asked for',
        note: 'Always loud, whatever the switches below say. The phone app’s encrypted endpoint gets its '
            + 'whole text; an ntfy topic gets it at the level above, so set With a summary to read it there.' },
    { key: 'asks', type: 'bool', label: 'Something is waiting for you',
        note: 'A permission, a plan or a question.' },
    { key: 'failed', type: 'bool', label: 'A turn fails or looks stuck' },
    { key: 'finished', type: 'bool', label: 'A turn finishes',
        note: 'Only one that ran for more than 30 seconds, the same rule as the desktop notification.' },
    { key: 'decisions', type: 'bool', label: 'An orchestrator puts a decision to you' },
    { key: 'other', type: 'bool', label: 'A pull request needs attention, and anything else',
        note: 'PR autopilot waking a session (checks failed, a review, a conflict) or giving up '
            + 'after its last attempt, and kinds other features add later.' },
    { type: 'heading', label: 'Asks with nobody watching',
        note: 'With no window open and no phone polling, an ask used to be denied at once. Held, it '
            + 'waits for a push to bring you, and is denied with the same message if nobody answers.' },
    { key: 'holdWhen', type: 'choice',
        label: 'Hold an ask',
        options: [['endpoint', 'While an endpoint is set'], ['always', 'Always'], ['never', 'Never']],
        note: 'Never denies it at once, as before push existed.' },
    { key: 'holdMinutes', type: 'int', min: 1, max: 120,
        label: 'Hold it for, in minutes',
        note: 'A window or a phone that connects meanwhile takes the deadline off: the card then waits '
            + 'as long as you do.' },
];

const when = (t) => (t ? new Date(t).toLocaleString() : '');

/** The group, for SETTINGS' `card`. */
export function pushCard() {
    return html`<${PushGroup} key="push" />`;
}

function PushGroup() {
    const [data, setData] = useState(null);
    const [error, setError] = useState(null);
    const [testing, setTesting] = useState(null);
    const desk = !state.remote;

    const load = () => get('/api/push')
        .then((d) => { setData(d); setError(null); })
        .catch((err) => setError(err.message));
    useEffect(() => { load(); }, []);

    const test = async (ep) => {
        setTesting(ep.id);
        try {
            const r = await post(`/api/push/endpoints/${encodeURIComponent(ep.id)}/test`, {});
            if (r.ok) toast(`Sent a test to ${ep.label || ep.type}.`);
            else toast(`The test did not get through: ${r.error || `HTTP ${r.status}`}`, 'error');
        } catch (err) { toast(`Could not send a test: ${err.message}`, 'error'); }
        setTesting(null);
        load();
    };
    const remove = async (ep) => {
        try { await del(`/api/push/endpoints/${encodeURIComponent(ep.id)}`); load(); }
        catch (err) { toast(`Could not remove it: ${err.message}`, 'error'); }
    };

    let body;
    if (error) body = html`<div class="settings-error">Could not read the push endpoints: ${error}</div>`;
    else if (!data) body = html`<div class="settings-empty">Reading…</div>`;
    else {
        body = [
            data.active ? null : html`<p key="inactive" class="settings-row-warn">This is a development bridge: it
                pushes nothing unless started with <code>TGXCODE_PUSH_ON_DEV=1</code>, and then only for test
                sessions. Test still sends.</p>`,
            data.endpoints.length ? null
                : html`<div key="none" class="settings-empty">No endpoints. Nothing is pushed, and an ask with
                    nobody watching is denied at once.</div>`,
            ...data.endpoints.map(ep => html`<div key=${ep.id} class="settings-row secret-row">
                <div class="settings-row-text">
                    <div class="settings-row-label">${ep.label || (ep.type === 'ntfy' ? 'ntfy' : 'UnifiedPush')}
                        ${' '}<span class="settings-row-from">${ep.type === 'ntfy' ? 'ntfy' : 'UnifiedPush'}${
                            ep.hasKeys ? ' · encrypted' : ''}${ep.hasToken ? ' · token' : ''}${
                            ep.addedBy === 'remote' ? ' · added from a phone' : ''}</span></div>
                    <div class="settings-row-note"><code>${ep.url}</code></div>
                    <div class="settings-row-note">${health(ep.health)}</div>
                </div>
                <div class="secret-actions">
                    <button class="btn small" type="button" disabled=${testing === ep.id}
                        onClick=${() => test(ep)}>${testing === ep.id ? 'Sending…' : 'Test'}</button>
                    <${DeleteButton} label=${`Remove ${ep.label || ep.type}`} go=${() => remove(ep)} />
                </div>
            </div>`),
            data.endpoints.length < 8 ? html`<${AddEndpoint} key="add" added=${load} />` : null,
        ];
    }

    return html`<section key="push" class="settings-group" id="set-g-push">
        <h2 class="settings-group-title">Push</h2>
        <p class="settings-group-note">${'Reach your phone when a session needs you, without keeping TGXCode open '
            + 'on it. Each event is one HTTP POST to an '}<a href="https://ntfy.sh" target="_blank"
            rel="noopener noreferrer">ntfy</a>${' topic (ntfy.sh or your own server; the ntfy app works on an '
            + 'iPhone too) or to the Android app’s UnifiedPush endpoint. No Firebase. There are no Allow or Deny '
            + 'buttons in a push: they would have to carry a credential through the push service.'}</p>
        ${body}
        ${pushSettings(desk)}
    </section>`;
}

function health(h) {
    if (!h) return '';
    if (h.gone) return 'Gone: the push service says this endpoint was unregistered. Nothing is sent to it.';
    if (h.lastError) {
        return `Failing since ${when(h.lastErrorAt)}: ${h.lastError}${
            h.retryAt ? `. Next try after ${new Date(h.retryAt).toLocaleTimeString()}.` : '.'}`;
    }
    return h.lastOkAt ? `Last delivered ${when(h.lastOkAt)}.` : 'Nothing sent yet.';
}

function pushSettings(desk) {
    const s = state.settings;
    if (!s || !s.data) return null;
    const scoped = s.scope !== 'user';
    const locked = scoped || !desk;
    return html`<div key="push-settings">
        ${ROWS.map(row => (row.type === 'heading' ? settingHeading(row) : settingRow(GROUP, row, locked)))}
        ${scoped ? html`<p class="settings-locked">${'Set for you alone, in '}<code>~/.tgxcode/settings.json</code>${
            ' — a checked-in file cannot change what leaves this machine. '}<button class="linkish" type="button"
            onClick=${() => { s.scope = 'user'; renderSettings(); }}>Switch to User</button></p>` : null}
    </div>`;
}

function AddEndpoint({ added }) {
    const [type, setType] = useState('ntfy');
    const [url, setUrl] = useState('');
    const [label, setLabel] = useState('');
    const [token, setToken] = useState('');
    const [busy, setBusy] = useState(false);
    const submit = async (e) => {
        e.preventDefault();
        if (!url.trim() || busy) return;
        setBusy(true);
        try {
            await post('/api/push/endpoints', { type, url: url.trim(), label: label.trim() || null,
                token: token || null });
            setUrl(''); setLabel(''); setToken('');
            added();
        } catch (err) { toast(`Could not add it: ${err.message}`, 'error'); }
        setBusy(false);
    };
    return html`<form class="settings-row secret-add" autocomplete="off" onSubmit=${submit}>
        <div class="settings-row-text">
            <div class="settings-row-label">Add an endpoint</div>
            <div class="secret-form">
                <select class="settings-text" aria-label="Kind" value=${type}
                    onChange=${(e) => setType(e.currentTarget.value)}>
                    <option value="ntfy">ntfy topic</option>
                    <option value="unifiedpush">UnifiedPush</option>
                </select>
                <input class="settings-text" type="url" spellcheck="false" autocomplete="off" aria-label="URL"
                    placeholder=${type === 'ntfy' ? 'https://ntfy.sh/a-long-unguessable-topic' : 'Endpoint URL'}
                    value=${url} onInput=${(e) => setUrl(e.currentTarget.value)} />
            </div>
            <div class="secret-form">
                <input class="settings-text" type="text" spellcheck="false" autocomplete="off" aria-label="Label"
                    placeholder="Label (optional)" value=${label} onInput=${(e) => setLabel(e.currentTarget.value)} />
                <input class="settings-text" type="password" autocomplete="off" spellcheck="false"
                    aria-label="Access token" placeholder="Access token (optional)" value=${token}
                    onInput=${(e) => setToken(e.currentTarget.value)} />
                <button class="btn small primary" type="submit" disabled=${!url.trim() || busy}>Add</button>
            </div>
            <div class="settings-row-note settings-desc">${'On ntfy.sh the topic name is the only password: '
                + 'pick a long random one. A self-hosted server with access control takes the token.'}</div>
        </div>
    </form>`;
}
