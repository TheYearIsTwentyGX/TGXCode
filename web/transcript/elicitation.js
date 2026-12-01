// The elicitation card: an MCP server asking you, mid-call, for a few values
// (`mode: "form"`) or to visit a page (`mode: "url"`). Drawn in the ask dock
// above the composer, where a question goes, by web/transcript/approvals.js.
//
// The ask's `input` is bridge/elicitation.js's: the server's message and a flat
// list of fields. Everything in it came from an MCP server, so it is drawn as
// text — Preact escapes every string here, and nothing is rendered as markdown
// or HTML. A URL is shown, with its host, and opened only when Open is pressed:
// never on arrival.
//
// Three answers, as MCP has them:
//   Submit   accept, with the values — checked again by the bridge, which
//            answers 400 and leaves the card up if one is wrong
//   Decline  the person said no
//   Cancel   put away without choosing; the server may ask again

import { html, useState } from '../vendor/preact.js';

function initial(fields) {
    const out = {};
    for (const f of fields) {
        if (f.type === 'boolean') out[f.name] = f.default === true;
        else if (f.type === 'multi') out[f.name] = Array.isArray(f.default) ? f.default.slice() : [];
        else out[f.name] = f.default !== undefined && f.default !== null ? String(f.default) : '';
    }
    return out;
}

/** The values as the server's types, leaving out what was not filled in. */
function contentOf(fields, vals) {
    const out = {};
    for (const f of fields) {
        const v = vals[f.name];
        if (f.type === 'boolean') { out[f.name] = !!v; continue; }
        if (f.type === 'multi') { if (v.length || f.required) out[f.name] = v; continue; }
        if (v === '' || v === undefined) continue;
        out[f.name] = f.type === 'number' || f.type === 'integer' ? Number(v) : v;
    }
    return out;
}

function missing(fields, vals) {
    return fields.filter(f => f.required && f.type !== 'boolean'
        && (f.type === 'multi' ? !vals[f.name].length : vals[f.name] === ''))
        .map(f => f.title || f.name);
}

const INPUT_TYPE = { email: 'email', uri: 'url', date: 'date', 'date-time': 'datetime-local' };

function control(f, vals, set, pending) {
    const id = `elic-${f.name}`;
    const v = vals[f.name];
    if (f.type === 'boolean') {
        return html`<label class="perm-opt elic-check" for=${id}>
            <input type="checkbox" id=${id} checked=${v} disabled=${pending} onChange=${(e) => set(f.name, e.currentTarget.checked)} />
            <span class="perm-opt-body"><span class="perm-opt-label">${f.title || f.name}</span>
            ${f.description ? html`<span class="perm-opt-desc">${f.description}</span>` : null}</span>
        </label>`;
    }
    const head = html`<span class="elic-label">${f.title || f.name}${f.required ? html`<span class="elic-req" aria-label="required"> *</span>` : null}</span>
        ${f.description ? html`<span class="perm-opt-desc">${f.description}</span>` : null}`;
    if (f.type === 'enum') {
        if (f.options.length <= 5) {
            return html`<div class="elic-field" role="radiogroup" aria-label=${f.title || f.name}>${head}
                ${f.options.map((o, i) => html`<label key=${o.value} class="perm-opt" for=${`${id}-${i}`}>
                    <input type="radio" name=${id} id=${`${id}-${i}`} checked=${v === o.value} disabled=${pending}
                        onChange=${() => set(f.name, o.value)} />
                    <span class="perm-opt-body"><span class="perm-opt-label">${o.label}</span></span>
                </label>`)}
            </div>`;
        }
        return html`<label class="elic-field" for=${id}>${head}
            <select id=${id} class="settings-select" value=${v} disabled=${pending} onChange=${(e) => set(f.name, e.currentTarget.value)}>
                <option value="">Choose…</option>
                ${f.options.map(o => html`<option key=${o.value} value=${o.value}>${o.label}</option>`)}
            </select>
        </label>`;
    }
    if (f.type === 'multi') {
        return html`<div class="elic-field" role="group" aria-label=${f.title || f.name}>${head}
            ${f.options.map((o, i) => html`<label key=${o.value} class="perm-opt" for=${`${id}-${i}`}>
                <input type="checkbox" id=${`${id}-${i}`} checked=${v.includes(o.value)} disabled=${pending}
                    onChange=${(e) => set(f.name, e.currentTarget.checked ? [...v, o.value] : v.filter(x => x !== o.value))} />
                <span class="perm-opt-body"><span class="perm-opt-label">${o.label}</span></span>
            </label>`)}
        </div>`;
    }
    const numeric = f.type === 'number' || f.type === 'integer';
    return html`<label class="elic-field" for=${id}>${head}
        <input id=${id} class="perm-other elic-input" autocomplete="off" spellcheck="false" disabled=${pending}
            type=${numeric ? 'number' : (INPUT_TYPE[f.format] || 'text')}
            step=${f.type === 'integer' ? '1' : numeric ? 'any' : undefined}
            min=${f.min} max=${f.max} minlength=${f.minLength} maxlength=${f.maxLength}
            value=${v} onInput=${(e) => set(f.name, e.currentTarget.value)} />
    </label>`;
}

/**
 * @param {{ask: object, pending: boolean, answer: (payload: object) => void}} props
 *   `answer` is approvals.js's answerAsk, passed in rather than imported so this
 *   module needs nothing from the one that draws it.
 */
export function ElicitationDock({ ask, pending, answer }) {
    const input = ask.input || {};
    const fields = input.fields || [];
    const [vals, setVals] = useState(() => initial(fields));
    const [tried, setTried] = useState(false);
    const set = (name, value) => setVals(x => ({ ...x, [name]: value }));
    const gaps = missing(fields, vals);

    const submit = () => {
        if (input.mode === 'url') return answer({ decision: 'allow' });
        setTried(true);
        if (gaps.length) return null;
        return answer({ decision: 'allow', content: contentOf(fields, vals) });
    };
    const onKeyDown = (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && e.target.tagName === 'INPUT' && !pending) {
            e.preventDefault();
            submit();
        }
    };

    const who = input.displayName || input.server;
    return html`<div class="ask-dock-inner elic" onKeyDown=${onKeyDown}>
        <div class="ask-dock-head">
            <span class="perm-tool">MCP · ${who}</span>
            <span class="perm-title">${input.mode === 'url' ? 'asks you to open a page' : 'asks for input'}</span>
            <span class="spacer"></span>
        </div>
        <div class="ask-dock-body">
            ${input.title ? html`<div class="elic-title">${input.title}</div>` : null}
            ${input.message ? html`<p class="elic-message">${input.message}</p>` : null}
            ${ask.description ? html`<p class="perm-opt-desc">${ask.description}</p>` : null}
            ${input.mode === 'url' ? html`<div class="elic-url">
                <span class="perm-q-chip">${input.host}</span>
                <code class="elic-url-text">${input.url}</code>
                <button class="perm-btn" type="button" disabled=${pending}
                    title="Opens in your browser. Only open a page you expected this server to send you to."
                    onClick=${() => window.open(input.url, '_blank', 'noopener,noreferrer')}>Open</button>
            </div>` : html`<div class="elic-fields">${fields.map(f => html`<div key=${f.name}>${control(f, vals, set, pending)}</div>`)}</div>`}
        </div>
        <div class="perm-btns">
            <button class="perm-btn allow" type="button" disabled=${pending} onClick=${submit}>
                ${input.mode === 'url' ? 'Done' : 'Submit '}${input.mode === 'url' ? null : html`<kbd>⏎</kbd>`}</button>
            <button class="perm-btn deny" type="button" disabled=${pending} title="Tell the server no"
                onClick=${() => answer({ decision: 'deny' })}>Decline</button>
            <button class="perm-btn" type="button" disabled=${pending} title="Put it away without answering; the server may ask again"
                onClick=${() => answer({ decision: 'deny', action: 'cancel' })}>Cancel</button>
            <span class="ask-remain">${tried && gaps.length ? `Still needed: ${gaps.join(', ')}` : ''}</span>
        </div>
    </div>`;
}
