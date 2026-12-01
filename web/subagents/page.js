// The Subagents page: Claude Code's `.claude/agents/*.md` — yours, this
// project's, and the plugins' (read-only, with a copy offered instead) — listed,
// created, edited and thrown away.
//
// A whole-screen panel like Skills (PANELS in app.js), opened from the More
// menu, the palette and `?view=subagents`. The bridge side is /api/subagents
// (bridge/subagents.js).
//
// - **A form, with the source one click away.** Name, description, tools and
//   model are fields; the body is the system prompt. A save sends only the
//   fields, and the bridge rewrites only the keys that changed, so `color`,
//   `hooks` and comments survive an edit made here. Source shows the whole file.
// - **The editor writes with the stamp it read**; a 409 keeps your text and
//   shows what is on disk, the Skills rule.
//
// State is `state.subagents`. Drawn with Preact the way web/rail.js settled.

import { html, render } from '../vendor/preact.js';
import { del, get, post, put } from '../api.js';
import { dom, toast } from '../dom.js';
import { shortPath } from '../format.js';
import { state } from '../state.js';
import { settingsProject } from '../settings/index.js';

const S = () => state.subagents;
const SCOPE_LABEL = { user: 'Yours', project: 'This project', plugin: 'Plugins' };
const BUILTIN_TOOLS = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', 'WebFetch', 'WebSearch', 'NotebookEdit', 'TodoWrite', 'Task'];
const MODELS = [['', 'Default'], ['inherit', 'Same as the session'], ['sonnet', 'Sonnet'], ['opus', 'Opus'], ['haiku', 'Haiku']];
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function dir() {
    const s = S();
    if (s.dir === null) s.dir = settingsProject() || '';
    return s.dir;
}
const projQ = () => (dir() ? `project=${encodeURIComponent(dir())}` : '');

export async function loadSubagents() {
    const s = S();
    // Run again after the one in flight rather than dropping it: see web/mcp/page.js.
    if (s.loading) { s.again = true; return; }
    s.loading = true;
    s.again = false;
    s.error = null;
    renderSubagents();
    try {
        s.data = await get(`/api/subagents?${projQ()}`);
        if (s.sel && !s.data.agents.some(a => a.file === s.sel)) { s.sel = null; s.file = null; }
    } catch (err) { s.error = err.message; }
    if (!state.settings.projects.length) {
        try { state.settings.projects = (await get('/api/projects')).projects || []; } catch { /* the picker shows the one dir */ }
    }
    s.loading = false;
    if (s.again) { loadSubagents(); return; }
    renderSubagents();
}

export function subagentsMayLeave() {
    const s = S();
    if (s.file && s.file.dirty) {
        // eslint-disable-next-line no-alert
        if (!window.confirm('Discard the changes to this subagent?')) return false;
        s.file = null;
    }
    return true;
}

export function renderSubagents() {
    const s = S();
    if (!s.open) return;
    const n = s.data ? s.data.agents.length : 0;
    dom.sapSub.textContent = s.data ? `${n} subagent${n === 1 ? '' : 's'}${dir() ? ` · ${shortPath(dir())}` : ''}` : '';
    render(html`<${Page} />`, dom.sapBody);
}

const selected = () => {
    const s = S();
    return s.data && s.sel ? s.data.agents.find(a => a.file === s.sel) : null;
};

function Page() {
    const s = S();
    if (!s.data) {
        return html`<div class="dash-note${s.error ? ' error' : ''}">${s.error ? `Could not read the subagents: ${s.error}` : 'Loading…'}</div>`;
    }
    return html`
        ${bar()}
        <div class="skp-split">
            ${rail()}
            <div class="skp-main">
                ${s.creating ? createForm() : selected() ? detail(selected())
                    : html`<div class="dash-note">Pick a subagent or make a new one. Claude Code hands work to one when a task matches its description.</div>`}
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
                if (!subagentsMayLeave()) { e.target.value = s.dir; return; }
                s.dir = e.target.value;
                s.sel = null; s.file = null;
                loadSubagents();
            }}>
                <option value="">No project</option>
                ${dirs.map(d => html`<option key=${d} value=${d}>${shortPath(d)}</option>`)}
            </select>
        </label>
        <label class="settings-pick skp-filter">
            <span>Filter</span>
            <input class="skp-input" type="search" value=${s.filter} placeholder="name or description"
                onInput=${(e) => { s.filter = e.target.value; renderSubagents(); }} />
        </label>
        <div class="cmd-card-spacer"></div>
        <button class="btn small tonal" type="button" onClick=${() => {
            if (!subagentsMayLeave()) return;
            s.creating = { scope: 'user', name: '', description: '', tools: null, model: '' };
            renderSubagents();
        }}>New subagent</button>
        <button class="btn small quiet" type="button" onClick=${() => { if (subagentsMayLeave()) loadSubagents(); }} title="Read the directories again">Refresh</button>
    </div>`;
}

function rail() {
    const s = S();
    const f = s.filter.trim().toLowerCase();
    const list = s.data.agents.filter(a => !f || a.name.toLowerCase().includes(f) || (a.description || '').toLowerCase().includes(f));
    const groups = ['user', 'project', 'plugin'].map(scope => ({
        scope, here: list.filter(a => a.scope === scope).sort((a, b) => a.name.localeCompare(b.name)),
    })).filter(g => g.here.length);
    return html`<nav class="skp-rail" aria-label="Subagents">
        ${groups.length ? null : html`<div class="skp-rail-empty">${f ? 'Nothing matches.' : 'No subagents yet.'}</div>`}
        ${groups.map(g => html`<div key=${g.scope} class="skp-group">
            <div class="skp-rail-lede">${SCOPE_LABEL[g.scope]}</div>
            ${g.here.map(a => html`<button key=${a.file} type="button"
                class=${`skp-row${a.file === s.sel && !s.creating ? ' on' : ''}${a.editable ? '' : ' ro'}`}
                title=${a.problem || a.description || a.name} onClick=${() => open(a.file)}>
                <span class="skp-row-name">${a.name}</span>
                ${a.plugin ? html`<span class="skp-row-tag">${a.plugin}</span>` : null}
                ${a.problem ? html`<span class="skp-row-tag warn">!</span>` : null}
            </button>`)}
        </div>`)}
    </nav>`;
}

async function open(file) {
    const s = S();
    if (file === s.sel && !s.creating) return;
    if (!subagentsMayLeave()) return;
    s.creating = null;
    s.sel = file;
    s.file = { file, loading: true };
    renderSubagents();
    try {
        const got = await get(`/api/subagents/file?file=${encodeURIComponent(file)}&${projQ()}`);
        if (!s.file || s.file.file !== file) return;
        s.file = draftOf(got);
    } catch (err) { s.file = { file, error: err.message }; }
    renderSubagents();
}

function draftOf(got) {
    return { ...got, draft: { ...(got.fields || {}), tools: got.fields ? got.fields.tools : null }, body: got.body, source: got.text, dirty: false };
}

// ── the editor ──────────────────────────────────────────────────────────

function toolsPicker(d, onChange) {
    const tools = d.tools || [];
    const others = tools.filter(t => !BUILTIN_TOOLS.includes(t));
    const set = (list) => { d.tools = list.length ? list : null; onChange(); };
    return html`<div class="sap-tools">
        <label class="skp-target"><input type="checkbox" checked=${!d.tools}
            onChange=${(e) => set(e.target.checked ? [] : ['Read', 'Grep', 'Glob'])} />
            <span>Every tool the session has (no <code>tools</code> line)</span></label>
        ${d.tools ? html`<div class="sap-tool-grid">
            ${BUILTIN_TOOLS.map(t => html`<label key=${t} class="skp-target">
                <input type="checkbox" checked=${tools.includes(t)}
                    onChange=${(e) => set(e.target.checked ? [...tools, t] : tools.filter(x => x !== t))} />
                <span class="skp-mono">${t}</span>
            </label>`)}
        </div>
        <input class="skp-input skp-mono" value=${others.join(', ')} placeholder="Other tools, comma-separated — mcp__github__search_issues, Bash(git:*)"
            spellcheck="false" onChange=${(e) => set([...tools.filter(t => BUILTIN_TOOLS.includes(t)),
                ...e.target.value.split(',').map(x => x.trim()).filter(Boolean)])} />` : null}
    </div>`;
}

function modelPicker(d, onChange) {
    const known = MODELS.some(([v]) => v === (d.model || ''));
    return html`<div class="sap-model">
        <select class="settings-select" value=${known ? (d.model || '') : '__custom'}
            onChange=${(e) => { d.model = e.target.value === '__custom' ? (d.model || 'claude-') : e.target.value; onChange(); }}>
            ${MODELS.map(([v, label]) => html`<option key=${v} value=${v}>${label}</option>`)}
            <option value="__custom">A model id…</option>
        </select>
        ${known ? null : html`<input class="skp-input skp-mono" value=${d.model || ''} spellcheck="false"
            onInput=${(e) => { d.model = e.target.value.trim(); }} onChange=${onChange} />`}
    </div>`;
}

function detail(a) {
    const s = S();
    const f = s.file;
    return html`<div class="skp-detail">
        <div class="skp-head">
            <h2 class="skp-h">${a.name}</h2>
            <span class="skp-chip">${SCOPE_LABEL[a.scope]}</span>
            ${a.plugin ? html`<span class="skp-chip">${a.plugin}</span>` : null}
            ${a.problem ? html`<span class="skp-chip warn">${a.problem}</span>` : null}
            <div class="cmd-card-spacer"></div>
            ${f && f.text != null ? html`<label class="mcp-toggle"><input type="checkbox" checked=${s.source}
                onChange=${(e) => {
                    if (f.dirty) { toast('Save or revert first, then switch views.', 'info'); e.target.checked = s.source; return; }
                    s.source = e.target.checked; renderSubagents();
                }} /><span>Source</span></label>` : null}
        </div>
        <button class="skp-path" type="button" title="Show in the file manager"
            onClick=${() => post('/api/fs/open', { path: a.file, reveal: true }).catch(err => toast(err.message, 'error'))}>${shortPath(a.file)}</button>
        ${a.editable ? null : html`<div class="dash-note warn skp-ro">
            <p>${a.reason || 'Read-only.'} Copy it into your own subagents to change it.</p>
            <div class="skp-ro-acts"><button class="btn small" type="button" onClick=${() => copyAgent(a)}>Copy to my subagents</button></div>
        </div>`}
        ${editor(a, f)}
        ${a.editable ? html`<div class="skp-danger">
            <div class="cmd-card-spacer"></div>
            <button class="btn small destructive" type="button" onClick=${() => removeAgent(a)}>Delete subagent</button>
        </div>` : null}
    </div>`;
}

function editor(a, f) {
    const s = S();
    if (!f || f.loading) return html`<div class="dash-note">Reading…</div>`;
    if (f.error) return html`<div class="dash-note error">${f.error}</div>`;
    if (f.truncated) return html`<div class="dash-note">This file is larger than the editor opens.</div>`;
    const editable = a.editable && f.editable;
    const changed = () => { f.dirty = true; renderSubagents(); };
    const conflict = f.conflict ? html`<div class="dash-note warn skp-conflict">
        <p>${f.conflict.message} Your text is still here; saving again replaces what is on disk.</p>
        ${f.conflict.current && f.conflict.current.text != null ? html`<details><summary>What is on disk now</summary>
            <pre class="skp-pre">${f.conflict.current.text}</pre></details>` : null}
    </div>` : null;
    const saveRow = editable ? html`<div class="skp-save">
        <span class="cmd-field-note">${s.source ? 'The whole file, written as it is.' : 'Only the fields you change are rewritten; everything else in the file is kept.'}</span>
        <div class="cmd-card-spacer"></div>
        <button class="btn small quiet" type="button" disabled=${!f.dirty || f.saving}
            onClick=${() => { s.file = draftOf(f); renderSubagents(); }}>Revert</button>
        <button class="btn small primary" type="button" disabled=${!f.dirty || f.saving || (!s.source && f.draft.name && !NAME_RE.test(f.draft.name))}
            onClick=${saveAgent}>${f.saving ? 'Saving…' : 'Save'}</button>
    </div>` : null;
    if (s.source) {
        return html`${conflict}
            <textarea class="cmd-area skp-text" spellcheck="false" readonly=${!editable} value=${f.source}
                onInput=${(e) => { const was = f.dirty; f.source = e.target.value; f.dirty = f.source !== f.text; if (was !== f.dirty) renderSubagents(); }}
                onKeyDown=${(e) => { if ((e.ctrlKey || e.metaKey) && e.key === 's' && editable) { e.preventDefault(); saveAgent(); } }}></textarea>
            ${saveRow}`;
    }
    const d = f.draft;
    return html`${conflict}
        <fieldset class="sap-form" disabled=${!editable}>
            <label class="cmd-field"><span class="cmd-field-label">Name</span>
                <input class="skp-input skp-mono" value=${d.name || ''} spellcheck="false"
                    onInput=${(e) => { d.name = e.target.value.trim(); f.dirty = true; }} onChange=${changed} />
                ${d.name && !NAME_RE.test(d.name) ? html`<span class="cmd-field-note error">Lower-case letters, digits and hyphens.</span>` : null}
            </label>
            <label class="cmd-field"><span class="cmd-field-label">Description — when Claude should hand work to it</span>
                <textarea class="cmd-area sap-desc" spellcheck="true" value=${d.description || ''}
                    onInput=${(e) => { d.description = e.target.value; f.dirty = true; }} onChange=${changed}></textarea>
            </label>
            <div class="cmd-field"><span class="cmd-field-label">Tools</span>${toolsPicker(d, changed)}</div>
            <div class="cmd-field"><span class="cmd-field-label">Model</span>${modelPicker(d, changed)}</div>
            ${f.extraKeys && f.extraKeys.length ? html`<p class="cmd-field-note">Also in the file, and kept: ${f.extraKeys.join(', ')}.</p>` : null}
            <label class="cmd-field"><span class="cmd-field-label">System prompt</span>
                <textarea class="cmd-area skp-text" spellcheck="false" value=${f.body}
                    onInput=${(e) => { const was = f.dirty; f.body = e.target.value; f.dirty = true; if (!was) renderSubagents(); }}
                    onKeyDown=${(e) => { if ((e.ctrlKey || e.metaKey) && e.key === 's' && editable) { e.preventDefault(); saveAgent(); } }}></textarea>
            </label>
        </fieldset>
        ${saveRow}`;
}

async function saveAgent() {
    const s = S();
    const f = s.file;
    if (!f || !f.dirty || f.saving) return;
    f.saving = true;
    renderSubagents();
    const stamp = f.conflict ? (f.conflict.current ? f.conflict.current.stamp : null) : f.stamp;
    const body = s.source ? { text: f.source }
        : { fields: { name: f.draft.name || null, description: f.draft.description || null, tools: f.draft.tools, model: f.draft.model || null }, body: f.body };
    try {
        const got = await put('/api/subagents/file', { file: f.file, project: dir(), stamp, ...body });
        s.file = draftOf(got);
        toast('Saved.', 'ok');
        loadSubagents();
    } catch (err) {
        f.saving = false;
        if (err.status === 409) f.conflict = { message: err.message, current: (err.data && err.data.current) || null };
        else toast(`Could not save: ${err.message}`, 'error');
    }
    renderSubagents();
}

function createForm() {
    const s = S();
    const c = s.creating;
    const valid = NAME_RE.test(c.name) && String(c.description || '').trim();
    const re = () => renderSubagents();
    return html`<div class="skp-detail skp-create">
        <h2 class="skp-h">New subagent</h2>
        <label class="cmd-field"><span class="cmd-field-label">Name</span>
            <input class="skp-input skp-mono" value=${c.name} placeholder="code-reviewer" autofocus spellcheck="false"
                onInput=${(e) => { c.name = e.target.value.trim(); re(); }} />
            <span class="cmd-field-note">Lower-case letters, digits and hyphens. It is the file name too.</span>
        </label>
        <label class="cmd-field"><span class="cmd-field-label">Description</span>
            <textarea class="cmd-area sap-desc" value=${c.description} placeholder="Reviews a diff for bugs. Use after any change to …"
                onInput=${(e) => { c.description = e.target.value; re(); }}></textarea>
        </label>
        <div class="cmd-field"><span class="cmd-field-label">Tools</span>${toolsPicker(c, re)}</div>
        <div class="cmd-field"><span class="cmd-field-label">Model</span>${modelPicker(c, re)}</div>
        <div class="cmd-field"><span class="cmd-field-label">Where</span>
            <div class="skp-targets" role="radiogroup">
                <label class="skp-target"><input type="radio" name="sap-target" checked=${c.scope === 'user'}
                    onChange=${() => { c.scope = 'user'; re(); }} /><span>Yours — ~/.claude/agents</span></label>
                <label class="skp-target"><input type="radio" name="sap-target" checked=${c.scope === 'project'} disabled=${!dir()}
                    onChange=${() => { c.scope = 'project'; re(); }} /><span>This project — .claude/agents</span></label>
            </div>
        </div>
        <div class="skp-save">
            <div class="cmd-card-spacer"></div>
            <button class="btn small quiet" type="button" onClick=${() => { s.creating = null; re(); }}>Cancel</button>
            <button class="btn small primary" type="button" disabled=${!valid} onClick=${async () => {
                try {
                    const got = await post('/api/subagents', { ...c, model: c.model || null, project: dir() });
                    s.creating = null;
                    await loadSubagents();
                    open(got.agent.file);
                } catch (err) { toast(`Could not create it: ${err.message}`, 'error'); }
            }}>Create</button>
        </div>
    </div>`;
}

async function removeAgent(a) {
    // eslint-disable-next-line no-alert
    if (!window.confirm(`Delete ${a.name}? It goes to the subagents trash.`)) return;
    const s = S();
    try {
        const got = await del(`/api/subagents?file=${encodeURIComponent(a.file)}&${projQ()}`);
        s.sel = null; s.file = null;
        toast(`Deleted ${a.name}. It is in ${shortPath(got.trashed)}.`, 'ok');
        loadSubagents();
    } catch (err) { toast(`Could not delete it: ${err.message}`, 'error'); }
}

async function copyAgent(a) {
    const s = S();
    try {
        const got = await post('/api/subagents/copy', { file: a.file, project: dir(), target: { scope: 'user' } });
        toast(`Copied to ${shortPath(got.agent.file)}.`, 'ok');
        s.sel = null; s.file = null;
        await loadSubagents();
        open(got.agent.file);
    } catch (err) { toast(`Could not copy it: ${err.message}`, 'error'); }
}
