'use strict';

// MCP elicitation: an MCP server asking the person, mid-call, to fill in a
// small form (`mode: "form"`) or to visit a URL (`mode: "url"`). Pure: both
// runtimes' adapters turn their request into the one ask shape here, and the
// runner checks an answer against it before anything goes back on the wire.
//
// Before this module, both runtimes' elicitations were answered without anybody
// seeing them: Claude Code sends `control_request {subtype: "elicitation"}` and
// the bridge's error reply became `{action: "cancel"}`; Codex sends
// `mcpServer/elicitation/request` and got `-32601`. Now they are an ask of
// `kind: "elicitation"`, drawn as a card (web/transcript/elicitation.js) and
// answered through POST /api/sessions/:id/permission.
//
// Decided here:
//
// - **The schema is flattened to fields** — what MCP allows in a form is one
//   level of primitives: strings (with `format`, lengths), numbers and
//   integers (with bounds), booleans, single-select enums (plain, titled with
//   `oneOf: [{const, title}]`, or legacy `enumNames`) and multi-select arrays of
//   those. Anything else makes the whole request `unsupported`, and the runner
//   declines it with a notice rather than drawing half a form.
// - **Everything the server sent is untrusted text.** Titles and descriptions
//   are capped here and drawn as text by the card; a URL is shown, never
//   opened, until the person presses Open.
// - **An answer is checked here, not trusted from the card.** Types, required,
//   enum membership and bounds; keys the schema does not name are dropped. A bad
//   answer is a 400 and the card stays up.

const MAX_MESSAGE = 4000;
const MAX_LABEL = 200;
const MAX_TEXT = 1000;
const MAX_FIELDS = 50;
const MAX_STRING = 10_000;

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : null);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** `[{value, label}]` out of the enum forms MCP allows, or null. */
function options(spec) {
    if (Array.isArray(spec.oneOf) || Array.isArray(spec.anyOf)) {
        const list = spec.oneOf || spec.anyOf;
        if (!list.every(o => isObj(o) && typeof o.const === 'string')) return null;
        return list.map(o => ({ value: o.const, label: str(o.title, MAX_LABEL) || o.const }));
    }
    if (Array.isArray(spec.enum)) {
        if (!spec.enum.every(v => typeof v === 'string')) return null;
        const names = Array.isArray(spec.enumNames) ? spec.enumNames : [];
        return spec.enum.map((v, i) => ({ value: v, label: str(names[i], MAX_LABEL) || v }));
    }
    return null;
}

/** One property as a field, or null when it is not something a form can hold. */
function field(name, spec, required) {
    if (!isObj(spec)) return null;
    const base = {
        name, required,
        title: str(spec.title, MAX_LABEL),
        description: str(spec.description, MAX_TEXT),
    };
    if (spec.type === 'array') {
        const items = isObj(spec.items) ? options(spec.items) : null;
        if (!items) return null;
        const def = Array.isArray(spec.default) ? spec.default.filter(v => typeof v === 'string') : undefined;
        return { ...base, type: 'multi', options: items,
            ...(def ? { default: def } : {}),
            ...(num(spec.minItems) !== null ? { min: spec.minItems } : {}),
            ...(num(spec.maxItems) !== null ? { max: spec.maxItems } : {}) };
    }
    const opts = (spec.type === 'string' || spec.type === undefined) ? options(spec) : null;
    if (opts) {
        return { ...base, type: 'enum', options: opts,
            ...(typeof spec.default === 'string' ? { default: spec.default } : {}) };
    }
    if (spec.type === 'string') {
        return { ...base, type: 'string',
            ...(typeof spec.default === 'string' ? { default: spec.default.slice(0, MAX_STRING) } : {}),
            ...(['email', 'uri', 'date', 'date-time'].includes(spec.format) ? { format: spec.format } : {}),
            ...(num(spec.minLength) !== null ? { minLength: spec.minLength } : {}),
            ...(num(spec.maxLength) !== null ? { maxLength: spec.maxLength } : {}) };
    }
    if (spec.type === 'number' || spec.type === 'integer') {
        return { ...base, type: spec.type,
            ...(num(spec.default) !== null ? { default: spec.default } : {}),
            ...(num(spec.minimum) !== null ? { min: spec.minimum } : {}),
            ...(num(spec.maximum) !== null ? { max: spec.maximum } : {}) };
    }
    if (spec.type === 'boolean') {
        return { ...base, type: 'boolean', ...(typeof spec.default === 'boolean' ? { default: spec.default } : {}) };
    }
    return null;
}

/**
 * The ask's `input`, out of either runtime's request.
 *
 * @param {object} r
 * @param {string} r.server        the MCP server's name
 * @param {string} r.message
 * @param {string} [r.mode]        form | url | (Codex) openai/form, openaiForm, openai/userVerification
 * @param {string} [r.url]
 * @param {string} [r.elicitationId]
 * @param {object} [r.schema]      requestedSchema
 * @param {string[]} [r.order]     property order, when the transport lost it (Claude's property_order)
 * @param {string} [r.title]
 * @param {string} [r.displayName]
 * @returns {object} `input`; `unsupported` is set, with why, when it cannot be drawn
 */
function normalize(r) {
    const server = str(r.server, MAX_LABEL) || 'An MCP server';
    const out = {
        server,
        displayName: str(r.displayName, MAX_LABEL) || null,
        title: str(r.title, MAX_LABEL) || null,
        message: str(r.message, MAX_MESSAGE) || '',
        mode: 'form',
    };
    const mode = r.mode || 'form';
    if (mode === 'url') {
        let url = null;
        try { url = typeof r.url === 'string' ? new URL(r.url) : null; } catch { /* below */ }
        if (!url || !['https:', 'http:'].includes(url.protocol)) {
            return { ...out, mode: 'url', url: null, unsupported: 'the server asked you to open a link that is not http(s)' };
        }
        return { ...out, mode: 'url', url: url.toString(), host: url.host,
            ...(r.elicitationId ? { elicitationId: String(r.elicitationId).slice(0, 200) } : {}) };
    }
    if (!['form', 'openai/form', 'openaiForm'].includes(mode)) {
        return { ...out, fields: [], unsupported: `this server asked for a kind of input TGXCode cannot show (${String(mode).slice(0, 60)})` };
    }
    const schema = isObj(r.schema) ? r.schema : { type: 'object', properties: {} };
    const props = isObj(schema.properties) ? schema.properties : {};
    const required = new Set(Array.isArray(schema.required) ? schema.required.filter(k => typeof k === 'string') : []);
    const keys = Object.keys(props);
    const order = Array.isArray(r.order) ? r.order.filter(k => keys.includes(k)) : [];
    const names = [...order, ...keys.filter(k => !order.includes(k))];
    if (names.length > MAX_FIELDS) return { ...out, fields: [], unsupported: `the form has ${names.length} fields` };
    const fields = [];
    for (const name of names) {
        const f = field(name.slice(0, MAX_LABEL), props[name], required.has(name));
        if (!f) return { ...out, fields: [], unsupported: `the field "${name.slice(0, 60)}" is not one a form can hold` };
        fields.push(f);
    }
    return { ...out, fields };
}

const FORMATS = {
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    uri: /^[a-z][a-z0-9+.-]*:\S+$/i,
    date: /^\d{4}-\d{2}-\d{2}$/,
    'date-time': /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/,
};

/**
 * Check an answer against the ask's fields.
 * @returns {{ok: true, content: object}|{ok: false, error: string}}
 */
function validate(input, content) {
    if (input.mode === 'url') return { ok: true, content: undefined };
    if (!isObj(content)) return { ok: false, error: '`content` is an object of field values' };
    const out = {};
    for (const f of input.fields || []) {
        const label = f.title || f.name;
        let v = content[f.name];
        const empty = v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length && f.type !== 'multi');
        if (empty) {
            if (f.required) return { ok: false, error: `${label} is required` };
            continue;
        }
        switch (f.type) {
            case 'string':
                if (typeof v !== 'string') return { ok: false, error: `${label} is text` };
                if (v.length > MAX_STRING) return { ok: false, error: `${label} is too long` };
                if (f.minLength !== undefined && v.length < f.minLength) return { ok: false, error: `${label} needs at least ${f.minLength} characters` };
                if (f.maxLength !== undefined && v.length > f.maxLength) return { ok: false, error: `${label} takes at most ${f.maxLength} characters` };
                if (f.format && !FORMATS[f.format].test(v)) return { ok: false, error: `${label} is not a valid ${f.format}` };
                break;
            case 'number': case 'integer':
                if (typeof v === 'string' && v.trim() !== '') v = Number(v);
                if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, error: `${label} is a number` };
                if (f.type === 'integer' && !Number.isInteger(v)) return { ok: false, error: `${label} is a whole number` };
                if (f.min !== undefined && v < f.min) return { ok: false, error: `${label} is at least ${f.min}` };
                if (f.max !== undefined && v > f.max) return { ok: false, error: `${label} is at most ${f.max}` };
                break;
            case 'boolean':
                if (typeof v !== 'boolean') return { ok: false, error: `${label} is yes or no` };
                break;
            case 'enum':
                if (!f.options.some(o => o.value === v)) return { ok: false, error: `${label} is not one of its choices` };
                break;
            case 'multi': {
                if (!Array.isArray(v) || !v.every(x => f.options.some(o => o.value === x))) {
                    return { ok: false, error: `${label} is a selection of its choices` };
                }
                v = [...new Set(v)];
                if (f.min !== undefined && v.length < f.min) return { ok: false, error: `${label} needs at least ${f.min} chosen` };
                if (f.max !== undefined && v.length > f.max) return { ok: false, error: `${label} takes at most ${f.max} chosen` };
                if (f.required && !v.length) return { ok: false, error: `${label} is required` };
                break;
            }
            default:
                return { ok: false, error: `${label} cannot be answered` };
        }
        out[f.name] = v;
    }
    return { ok: true, content: out };
}

/** The label the ask carries: who is asking. */
function displayName(input) {
    return `${input.displayName || input.server}: ${input.mode === 'url' ? 'open a link' : 'input requested'}`;
}

/** The action an answer is on the wire. `allow` is accept; a person's deny is decline; anything the bridge does by itself is cancel. */
function actionOf({ behavior, elicitation }) {
    if (elicitation && ['accept', 'decline', 'cancel'].includes(elicitation.action)) return elicitation.action;
    return behavior === 'allow' ? 'accept' : 'cancel';
}

module.exports = { normalize, validate, displayName, actionOf, MAX_FIELDS };
