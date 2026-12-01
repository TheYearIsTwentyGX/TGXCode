// The MCP page: every MCP server Claude Code and Codex load — listed, added,
// edited, switched off and on, imported from pasted JSON, and health-checked.
//
// A whole-screen panel like Skills (PANELS in app.js), opened from the More
// menu, the palette and `?view=mcp`. The bridge side is /api/mcp-servers
// (bridge/mcp-servers.js); docs/plans/25-mcp-and-subagents.md is the design note.
//
// - **Secrets never reach this page.** Env and header values, secret-looking
//   args and URL query values arrive as `{masked: true, …}`. The form shows them
//   as "set" with a Replace button, and sends the same object back untouched to
//   mean "keep it" — so saving a server never needs its token.
// - **Status is on request.** `claude mcp list` starts every stdio server to
//   ask it, so the page checks only when Check status is pressed.
// - **Read-only rows say why**: a plugin's server, a Codex project layer's, and
//   the ones only the status check knows (claude.ai connectors).
//
// State is `state.mcp`. Drawn with Preact the way web/rail.js settled.

import { html, render } from '../vendor/preact.js';
import { del, get, post, put } from '../api.js';
import { dom, toast } from '../dom.js';
import { shortPath } from '../format.js';
import { state } from '../state.js';
import { settingsProject } from '../settings/index.js';

const S = () => state.mcp;

const SCOPE_LABEL = {
    'claude:user': 'Claude Code · Yours',
    'claude:local': 'Claude Code · This project, only you',
    'claude:project': 'Claude Code · This project, shared (.mcp.json)',
    'claude:plugin': 'Claude Code · Plugins',
    'codex:user': 'Codex · Yours',
    'codex:project': 'Codex · A project layer',
};
const ORDER = Object.keys(SCOPE_LABEL);
const STATUS_WORD = {
    connected: 'connected', failed: 'failed', 'needs-auth': 'needs sign-in', pending: 'pending approval',
    disabled: 'off', rejected: 'rejected', 'not-configured': 'not configured', unknown: 'unknown',
};
const TARGETS = [
    ['claude', 'user', 'Claude Code — yours (~/.claude.json)'],
    ['claude', 'local', 'Claude Code — this project, only you'],
    ['claude', 'project', 'Claude Code — this project, shared (.mcp.json)'],
    ['codex', 'user', 'Codex — yours (config.toml)'],
];

function dir() {
    const s = S();
    if (s.dir === null) s.dir = settingsProject() || '';
    return s.dir;
}
const projQ = () => (dir() ? `project=${encodeURIComponent(dir())}` : '');

/** Read both lists. Codex's comes through its app-server, so it is read apart and may come later. */
export async function loadMcp() {
    const s = S();
    // A second ask while one is in flight — the project changed under it — is
    // run after it, not dropped, or the page shows the old project's list.
    if (s.loading) { s.again = true; return; }
    s.loading = true;
    s.again = false;
    s.error = null;
    renderMcp();
    const asked = dir();
    const codex = get(`/api/mcp-servers/codex?${projQ()}`)
        .then((c) => { if (dir() === asked) s.codex = c; }, (err) => { if (dir() === asked) s.codex = { error: err.message, servers: [] }; })
        .then(() => renderMcp());
    try {
        s.data = await get(`/api/mcp-servers?${projQ()}`);
    } catch (err) { s.error = err.message; }
    if (!state.settings.projects.length) {
        try { state.settings.projects = (await get('/api/projects')).projects || []; } catch { /* the picker shows the one dir */ }
    }
    s.loading = false;
    if (s.again) { loadMcp(); return; }
    if (s.sel && !rows().some(r => r.id === s.sel)) { s.sel = null; s.form = null; }
    renderMcp();
    await codex;
}

/** Anything typed here that leaving would lose. */
export function mcpMayLeave() {
    const s = S();
    if (s.form && s.form.dirty) {
        // eslint-disable-next-line no-alert
        if (!window.confirm('Discard the changes to this server?')) return false;
        s.form = null;
    }
    return true;
}

function rows() {
    const s = S();
    const claude = s.data ? s.data.servers : [];
    const codex = s.codex && s.codex.servers ? s.codex.servers.map(r => ({ ...r, scope: r.scope === 'user' ? 'user' : 'project' })) : [];
    const others = s.status ? s.status.others.map(o => ({
        id: `other:${o.name}`, runtime: 'claude', scope: 'elsewhere', name: o.name, statusName: o.name,
        editable: false, reason: 'Configured outside the files this page reads — a claude.ai connector or a managed setting. Only its status is shown.',
        transport: null, config: null, disabled: null,
    })) : [];
    return [...claude, ...codex, ...others];
}

const statusOf = (r) => {
    const st = S().status;
    if (!st) return null;
    return (r.runtime === 'codex' ? st.codex : st.claude)[r.statusName || r.name] || null;
};

export function renderMcp() {
    const s = S();
    if (!s.open) return;
    const n = rows().length;
    dom.mcpSub.textContent = s.data ? `${n} server${n === 1 ? '' : 's'}${dir() ? ` · ${shortPath(dir())}` : ''}` : '';
    render(html`<${McpPage} />`, dom.mcpBody);
}

function McpPage() {
    const s = S();
    if (!s.data) {
        return html`<div class="dash-note${s.error ? ' error' : ''}">${s.error ? `Could not read the MCP servers: ${s.error}` : 'Loading…'}</div>`;
    }
    const sel = s.sel ? rows().find(r => r.id === s.sel) : null;
    return html`
        ${bar()}
        ${s.data.problems && s.data.problems.length ? html`<div class="dash-note warn">${s.data.problems.map(p => html`<p key=${p.file}>${shortPath(p.file)}: ${p.message}</p>`)}</div>` : null}
        <div class="skp-split">
            ${rail()}
            <div class="skp-main">
                ${s.imp ? importView()
                    : s.form && s.form.mode === 'add' ? serverForm(s.form)
                        : sel ? detail(sel)
                            : html`<div class="dash-note">Pick a server, add one, or import some from JSON.</div>`}
            </div>
        </div>`;
}

function bar() {
    const s = S();
    const here = s.dir || '';
    const dirs = [...new Set([here, ...state.settings.projects.map(p => p.cwd)].filter(Boolean))];
    return html`<div class="skp-bar">
        <label class="settings-pick skp-project">
            <span>Project</span>
            <select class="settings-select" value=${here} onChange=${(e) => {
                if (e.target.value === s.dir) return;
                if (!mcpMayLeave()) { e.target.value = s.dir; return; }
                s.dir = e.target.value;
                s.sel = null; s.form = null; s.status = null; s.codex = null;
                loadMcp();
            }}>
                <option value="">No project</option>
                ${dirs.map(d => html`<option key=${d} value=${d}>${shortPath(d)}</option>`)}
            </select>
        </label>
        <label class="settings-pick skp-filter">
            <span>Filter</span>
            <input class="skp-input" type="search" value=${s.filter} placeholder="name or command"
                onInput=${(e) => { s.filter = e.target.value; renderMcp(); }} />
        </label>
        <div class="cmd-card-spacer"></div>
        <button class="btn small tonal" type="button" onClick=${() => {
            if (!mcpMayLeave()) return;
            s.imp = null; s.sel = null;
            s.form = blankForm();
            renderMcp();
        }}>Add server</button>
        <button class=${`btn small${s.imp ? ' primary' : ''}`} type="button" onClick=${() => {
            if (!mcpMayLeave()) return;
            s.form = null;
            s.imp = { text: '', runtime: 'claude', scope: 'user', overwrite: false, preview: null, busy: false };
            renderMcp();
        }}>Import JSON…</button>
        <button class="btn small" type="button" disabled=${s.checking} title="Runs claude mcp list, which starts every stdio server to ask it"
            onClick=${checkStatus}>${s.checking ? 'Checking…' : 'Check status'}</button>
        <button class="btn small quiet" type="button" onClick=${() => { if (mcpMayLeave()) { s.form = null; loadMcp(); } }} title="Read the files again">Refresh</button>
    </div>`;
}

async function checkStatus() {
    const s = S();
    s.checking = true;
    renderMcp();
    try {
        s.status = await get(`/api/mcp-servers/status?refresh=1&${projQ()}`);
        const errs = Object.values(s.status.errors || {});
        if (errs.length) toast(`Status: ${errs.join('; ')}`, 'error');
    } catch (err) { toast(`Could not check: ${err.message}`, 'error'); }
    s.checking = false;
    renderMcp();
}

function matches(r, f) {
    if (!f) return true;
    const c = r.config || {};
    return r.name.toLowerCase().includes(f) || String(typeof c.command === 'string' ? c.command : '').toLowerCase().includes(f)
        || String(typeof c.url === 'string' ? c.url : '').toLowerCase().includes(f) || (r.plugin || '').toLowerCase().includes(f);
}

function rail() {
    const s = S();
    const f = s.filter.trim().toLowerCase();
    const all = rows().filter(r => matches(r, f));
    const groups = [...ORDER, 'claude:elsewhere'].map(key => ({
        key, label: SCOPE_LABEL[key] || 'Elsewhere · status only',
        here: all.filter(r => `${r.runtime}:${r.scope}` === key).sort((a, b) => a.name.localeCompare(b.name)),
    })).filter(g => g.here.length);
    const codexNote = s.codex === null ? 'Reading Codex…' : s.codex && s.codex.error ? `Codex: ${s.codex.error}`
        : s.codex && s.codex.installed === false ? 'Codex is not installed.' : null;
    return html`<nav class="skp-rail" aria-label="MCP servers">
        ${groups.length ? null : html`<div class="skp-rail-empty">${f ? 'Nothing matches.' : 'No MCP servers yet.'}</div>`}
        ${groups.map(g => html`<div key=${g.key} class="skp-group">
            <div class="skp-rail-lede">${g.label}</div>
            ${g.here.map(r => {
                const st = statusOf(r);
                return html`<button key=${r.id} type="button"
                    class=${`skp-row${r.id === s.sel && !s.imp && !(s.form && s.form.mode === 'add') ? ' on' : ''}${r.editable ? '' : ' ro'}`}
                    title=${st ? `${r.name}: ${st.text}` : r.name}
                    onClick=${() => select(r)}>
                    ${st ? html`<span class=${`mcp-dot ${st.status}`} aria-label=${STATUS_WORD[st.status] || st.status}></span>` : null}
                    <span class="skp-row-name">${r.name}</span>
                    ${r.plugin ? html`<span class="skp-row-tag">${r.plugin}</span>` : null}
                    ${r.disabled ? html`<span class="skp-row-tag">off</span>` : null}
                </button>`;
            })}
        </div>`)}
        ${codexNote ? html`<div class="skp-rail-empty">${codexNote}</div>` : null}
    </nav>`;
}

function select(r) {
    const s = S();
    if (r.id === s.sel && !s.imp && !(s.form && s.form.mode === 'add')) return;
    if (!mcpMayLeave()) return;
    s.imp = null;
    s.sel = r.id;
    s.form = r.editable ? formFrom(r) : null;
    renderMcp();
}

// ── the form ────────────────────────────────────────────────────────────

const KNOWN = ['type', 'command', 'args', 'url', 'env', 'headers', 'http_headers'];

function blankForm() {
    return { mode: 'add', runtime: 'claude', scope: 'user', name: '', origName: null, transport: 'stdio',
        command: '', args: [], url: '', env: [], headers: [], extra: {}, stamp: null, dirty: false, saving: false };
}

function formFrom(r) {
    const c = r.config || {};
    const extra = {};
    for (const [k, v] of Object.entries(c)) if (!KNOWN.includes(k)) extra[k] = v;
    const hdr = r.runtime === 'codex' ? c.http_headers : c.headers;
    return {
        mode: 'edit', runtime: r.runtime, scope: r.scope, name: r.name, origName: r.name,
        transport: r.transport || (c.url ? 'http' : 'stdio'),
        command: typeof c.command === 'string' ? c.command : '',
        args: (Array.isArray(c.args) ? c.args : []).map(v => ({ v })),
        url: c.url || '',
        env: Object.entries(c.env || {}).map(([k, v]) => ({ k, v })),
        headers: Object.entries(hdr || {}).map(([k, v]) => ({ k, v })),
        extra, stamp: r.stamp, dirty: false, saving: false,
    };
}

const isMasked = (v) => v && typeof v === 'object' && v.masked === true;

/** The form as a server definition. Masked values go back as they came, which the bridge reads as "keep". */
function configOf(f) {
    const out = { ...f.extra };
    const pairs = (list) => Object.fromEntries(list.filter(p => p.k.trim()).map(p => [p.k.trim(), p.v]));
    if (f.transport === 'stdio') {
        out.command = f.command.trim();
        const args = f.args.map(a => a.v).filter(v => isMasked(v) || String(v).length);
        if (args.length) out.args = args;
        if (f.env.length) out.env = pairs(f.env);
        if (f.runtime === 'claude') out.type = 'stdio';
    } else {
        out.url = f.url;
        const h = pairs(f.headers);
        if (Object.keys(h).length) out[f.runtime === 'codex' ? 'http_headers' : 'headers'] = h;
        if (f.env.length && f.runtime === 'codex') out.env = pairs(f.env);
        if (f.runtime === 'claude') out.type = f.transport;
    }
    return out;
}

function touch(f) { f.dirty = true; renderMcp(); }

/** A value cell: a text input, or a masked value shown as set, with Replace. */
function valueCell(holder, key, f, placeholder) {
    const v = holder[key];
    if (isMasked(v)) {
        return html`<span class="mcp-masked" title="Kept as it is unless you replace it">
            <span class="skp-mono">${v.prefix || ''}${v.display || `•••• set (${v.length} characters)`}</span>
            <button class="btn tiny quiet" type="button" onClick=${() => { holder[key] = v.prefix || ''; touch(f); }}>Replace</button>
        </span>`;
    }
    return html`<input class="skp-input skp-mono" value=${v} placeholder=${placeholder} spellcheck="false"
        onInput=${(e) => { holder[key] = e.target.value; f.dirty = true; }} onChange=${() => renderMcp()} />`;
}

function pairRows(f, list, what) {
    return html`<div class="mcp-pairs">
        ${list.map((p, i) => html`<div key=${i} class="mcp-pair">
            <input class="skp-input skp-mono mcp-key" value=${p.k} placeholder="NAME" spellcheck="false"
                onInput=${(e) => { p.k = e.target.value; f.dirty = true; }} />
            ${valueCell(p, 'v', f, 'value')}
            <button class="btn tiny quiet" type="button" title="Remove" onClick=${() => { list.splice(i, 1); touch(f); }}>×</button>
        </div>`)}
        <button class="btn tiny quiet" type="button" onClick=${() => { list.push({ k: '', v: '' }); touch(f); }}>Add ${what}</button>
    </div>`;
}

function serverForm(f, row = null) {
    const s = S();
    const nameOk = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(f.name);
    const transports = f.runtime === 'codex' ? ['stdio', 'http'] : ['stdio', 'http', 'sse'];
    return html`<div class="skp-detail mcp-form">
        ${f.mode === 'add' ? html`<h2 class="skp-h">Add an MCP server</h2>` : null}
        <label class="cmd-field"><span class="cmd-field-label">Name</span>
            <input class="skp-input" value=${f.name} placeholder="github" spellcheck="false"
                onInput=${(e) => { f.name = e.target.value.trim(); f.dirty = true; }} onChange=${() => renderMcp()} />
            ${f.name && !nameOk ? html`<span class="cmd-field-note error">Letters, digits, hyphens and underscores.</span>` : null}
        </label>
        ${f.mode === 'add' ? html`<div class="cmd-field"><span class="cmd-field-label">Where</span>
            <div class="skp-targets" role="radiogroup">
                ${TARGETS.map(([runtime, scope, label]) => html`<label key=${`${runtime}:${scope}`} class="skp-target">
                    <input type="radio" name="mcp-target" checked=${f.runtime === runtime && f.scope === scope}
                        disabled=${scope !== 'user' && !dir()}
                        onChange=${() => { f.runtime = runtime; f.scope = scope; if (runtime === 'codex' && f.transport === 'sse') f.transport = 'http'; touch(f); }} />
                    <span>${label}</span>
                </label>`)}
            </div>
        </div>` : null}
        <div class="cmd-field"><span class="cmd-field-label">Transport</span>
            <div class="mcp-seg" role="radiogroup">
                ${transports.map(t => html`<label key=${t} class="skp-target">
                    <input type="radio" name="mcp-transport" checked=${f.transport === t}
                        onChange=${() => { f.transport = t; touch(f); }} /><span>${t}</span>
                </label>`)}
            </div>
        </div>
        ${f.transport === 'stdio' ? html`
            <label class="cmd-field"><span class="cmd-field-label">Command</span>
                <input class="skp-input skp-mono" value=${f.command} placeholder="npx" spellcheck="false"
                    onInput=${(e) => { f.command = e.target.value; f.dirty = true; }} onChange=${() => renderMcp()} />
            </label>
            <div class="cmd-field"><span class="cmd-field-label">Arguments</span>
                <div class="mcp-pairs">
                    ${f.args.map((a, i) => html`<div key=${i} class="mcp-pair">
                        ${valueCell(a, 'v', f, 'argument')}
                        <button class="btn tiny quiet" type="button" title="Remove" onClick=${() => { f.args.splice(i, 1); touch(f); }}>×</button>
                    </div>`)}
                    <button class="btn tiny quiet" type="button" onClick=${() => { f.args.push({ v: '' }); touch(f); }}>Add argument</button>
                </div>
            </div>
            <div class="cmd-field"><span class="cmd-field-label">Environment</span>${pairRows(f, f.env, 'variable')}</div>`
        : html`
            <div class="cmd-field"><span class="cmd-field-label">URL</span>
                ${isMasked(f.url) ? valueCell(f, 'url', f, 'https://')
                    : html`<input class="skp-input skp-mono" value=${f.url} placeholder="https://example.com/mcp" spellcheck="false"
                        onInput=${(e) => { f.url = e.target.value; f.dirty = true; }} onChange=${() => renderMcp()} />`}
            </div>
            <div class="cmd-field"><span class="cmd-field-label">Headers</span>${pairRows(f, f.headers, 'header')}</div>`}
        ${Object.keys(f.extra).length ? html`<div class="cmd-field"><span class="cmd-field-label">Other settings, kept as they are</span>
            <pre class="skp-pre">${JSON.stringify(f.extra, (k, v) => (isMasked(v) ? '••••' : v), 2)}</pre></div>` : null}
        <div class="skp-save">
            <span class="cmd-field-note">${f.mode === 'add' && f.runtime === 'claude' ? 'Written by claude mcp add-json.' : f.runtime === 'codex' ? 'Written to config.toml through Codex.' : 'Saved with claude mcp: removed, then added back changed.'}</span>
            <div class="cmd-card-spacer"></div>
            ${f.mode === 'add'
                ? html`<button class="btn small quiet" type="button" onClick=${() => { s.form = null; renderMcp(); }}>Cancel</button>`
                : html`<button class="btn small quiet" type="button" disabled=${!f.dirty || f.saving}
                    onClick=${() => { s.form = formFrom(row); renderMcp(); }}>Revert</button>`}
            <button class="btn small primary" type="button" disabled=${!nameOk || f.saving || (f.mode === 'edit' && !f.dirty)}
                onClick=${() => save(f)}>${f.saving ? 'Saving…' : f.mode === 'add' ? 'Add' : 'Save'}</button>
        </div>
        ${f.conflict ? html`<div class="dash-note warn skp-conflict"><p>${f.conflict} Revert to see what is there now.</p></div>` : null}
    </div>`;
}

async function save(f) {
    const s = S();
    f.saving = true;
    f.conflict = null;
    renderMcp();
    const config = configOf(f);
    try {
        let got;
        if (f.mode === 'add') {
            got = await post('/api/mcp-servers', { runtime: f.runtime, scope: f.scope, name: f.name, config, project: dir() });
            toast(`Added ${f.name}.`, 'ok');
        } else {
            got = await put('/api/mcp-servers', { runtime: f.runtime, scope: f.scope, name: f.origName,
                newName: f.name !== f.origName ? f.name : undefined, config, stamp: f.stamp, project: dir() });
            toast(`Saved ${f.name}.`, 'ok');
        }
        s.form = null;
        s.sel = got.server ? got.server.id : null;
        s.status = null;
        await loadMcp();
        const r = rows().find(x => x.id === s.sel);
        if (r && r.editable) { s.form = formFrom(r); renderMcp(); }
    } catch (err) {
        f.saving = false;
        if (err.status === 409 && err.data && err.data.code === 'conflict') f.conflict = err.message;
        else toast(`Could not save: ${err.message}`, 'error');
        renderMcp();
    }
}

// ── the detail ──────────────────────────────────────────────────────────

function detail(r) {
    const s = S();
    const st = statusOf(r);
    const canToggle = r.disabled !== null && r.disabled !== undefined && (r.runtime === 'codex' ? r.editable : true);
    return html`<div class="skp-detail">
        <div class="skp-head">
            <h2 class="skp-h">${r.name}</h2>
            <span class="skp-chip">${r.runtime === 'codex' ? 'Codex' : 'Claude Code'} · ${r.scope}</span>
            ${r.transport ? html`<span class="skp-chip">${r.transport}</span>` : null}
            ${st ? html`<span class=${`skp-chip mcp-st ${st.status}`} title=${st.text}>${STATUS_WORD[st.status] || st.status}</span>` : null}
            <div class="cmd-card-spacer"></div>
            ${r.scope === 'elsewhere' ? null : html`<label class="mcp-toggle" title=${r.runtime === 'claude' && !dir() ? 'Claude Code turns servers off per project: pick a project first' : ''}>
                <input type="checkbox" checked=${r.disabled === false || (r.disabled === null && r.runtime === 'claude')}
                    disabled=${!canToggle || s.busy} onChange=${(e) => setEnabled(r, e.target.checked)} />
                <span>${r.runtime === 'claude' ? 'On in this project' : 'Enabled'}</span>
            </label>`}
        </div>
        ${st && st.text ? html`<p class="skp-desc">${st.text}</p>` : null}
        ${r.file ? html`<button class="skp-path" type="button" title="Show in the file manager"
            onClick=${() => post('/api/fs/open', { path: r.file, reveal: true }).catch(err => toast(err.message, 'error'))}>${shortPath(r.file)}</button>` : null}
        ${r.editable ? null : html`<div class="dash-note warn skp-ro"><p>${r.reason || 'Read-only.'}</p></div>`}
        ${r.editable && s.form ? serverForm(s.form, r) : r.config ? html`<pre class="skp-pre">${JSON.stringify(r.config, (k, v) => (isMasked(v) ? (v.display || '••••') : v), 2)}</pre>` : null}
        ${r.editable ? html`<div class="skp-danger">
            <div class="cmd-card-spacer"></div>
            <button class="btn small destructive" type="button" disabled=${s.busy} onClick=${() => removeServer(r)}>Remove server</button>
        </div>` : null}
    </div>`;
}

async function setEnabled(r, on) {
    const s = S();
    s.busy = true;
    renderMcp();
    try {
        await post('/api/mcp-servers/enabled', { runtime: r.runtime, name: r.statusName || r.name, enabled: on, project: dir() });
        toast(`${r.name} is ${on ? 'on' : 'off'}${r.runtime === 'claude' ? ' in this project' : ''}. Sessions started from now on pick that up.`, 'ok');
        s.status = null;
        s.busy = false;
        await loadMcp();
    } catch (err) {
        s.busy = false;
        toast(`Could not switch it: ${err.message}`, 'error');
        renderMcp();
    }
}

async function removeServer(r) {
    // eslint-disable-next-line no-alert
    if (!window.confirm(`Remove ${r.name}? A copy is kept in the MCP trash.`)) return;
    const s = S();
    s.busy = true;
    renderMcp();
    try {
        const got = await del(`/api/mcp-servers?runtime=${r.runtime}&scope=${encodeURIComponent(r.scope)}&name=${encodeURIComponent(r.name)}&stamp=${encodeURIComponent(r.stamp || '')}&${projQ()}`);
        s.sel = null; s.form = null;
        toast(`Removed ${r.name}. A copy is in ${shortPath(got.trashed)}.`, 'ok');
    } catch (err) { toast(`Could not remove it: ${err.message}`, 'error'); }
    s.busy = false;
    loadMcp();
}

// ── import ──────────────────────────────────────────────────────────────

function importView() {
    const s = S();
    const m = s.imp;
    const send = async (preview) => {
        m.busy = true;
        renderMcp();
        try {
            const got = await post('/api/mcp-servers/import', { runtime: m.runtime, scope: m.scope, project: dir(),
                servers: m.text, overwrite: m.overwrite, preview });
            if (preview) m.preview = got.servers;
            else {
                toast(`Imported ${got.added.length}${got.skipped.length ? `, skipped ${got.skipped.length}` : ''}.`, got.skipped.length ? 'info' : 'ok');
                m.preview = null;
                m.done = got;
                s.status = null;
                await loadMcp();
            }
        } catch (err) { toast(err.message, 'error'); }
        m.busy = false;
        renderMcp();
    };
    return html`<div class="skp-detail mcp-import">
        <h2 class="skp-h">Import from JSON</h2>
        <p class="skp-desc">Paste an <code>mcpServers</code> object — from a README, Claude Desktop’s config or another machine’s <code>.mcp.json</code>. Each server is checked before anything is written.</p>
        <textarea class="cmd-area skp-text mcp-paste" spellcheck="false" placeholder=${'{\n  "mcpServers": {\n    "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"] }\n  }\n}'}
            value=${m.text} onInput=${(e) => {
                const had = Boolean(m.text.trim()) && !m.preview;
                m.text = e.target.value;
                const was = m.preview;
                m.preview = null;
                // Only when it changes what the buttons can do: a redraw per key
                // would be wasted on a textarea this size.
                if (was || had !== Boolean(m.text.trim())) renderMcp();
            }}></textarea>
        <div class="cmd-field"><span class="cmd-field-label">Into</span>
            <div class="skp-targets" role="radiogroup">
                ${TARGETS.map(([runtime, scope, label]) => html`<label key=${`${runtime}:${scope}`} class="skp-target">
                    <input type="radio" name="mcp-imp-target" checked=${m.runtime === runtime && m.scope === scope}
                        disabled=${scope !== 'user' && !dir()}
                        onChange=${() => { m.runtime = runtime; m.scope = scope; m.preview = null; renderMcp(); }} />
                    <span>${label}</span>
                </label>`)}
            </div>
        </div>
        <label class="skp-target"><input type="checkbox" checked=${m.overwrite}
            onChange=${(e) => { m.overwrite = e.target.checked; m.preview = null; renderMcp(); }} /><span>Replace servers that already exist</span></label>
        ${m.preview ? html`<table class="mcp-preview">
            <thead><tr><th>Server</th><th>Runs</th><th>Result</th></tr></thead>
            <tbody>${m.preview.map(p => html`<tr key=${p.name} class=${p.ok ? '' : 'skip'}>
                <td class="skp-mono">${p.name}</td>
                <td class="skp-mono">${p.config && (typeof p.config.command === 'string' ? `${p.config.command} ${(p.config.args || []).map(a => (isMasked(a) ? '••••' : a)).join(' ')}` : isMasked(p.config.url) ? p.config.url.display : p.config.url) || ''}</td>
                <td>${p.ok ? (p.exists ? 'replaces the existing one' : 'will be added') : p.reason}</td>
            </tr>`)}</tbody>
        </table>` : null}
        <div class="skp-save">
            <div class="cmd-card-spacer"></div>
            <button class="btn small quiet" type="button" onClick=${() => { s.imp = null; renderMcp(); }}>Close</button>
            <button class="btn small" type="button" disabled=${!m.text.trim() || m.busy} onClick=${() => send(true)}>Check</button>
            <button class="btn small primary" type="button" disabled=${!m.preview || !m.preview.some(p => p.ok) || m.busy} onClick=${() => send(false)}>
                Import ${m.preview ? m.preview.filter(p => p.ok).length : ''}</button>
        </div>
    </div>`;
}
