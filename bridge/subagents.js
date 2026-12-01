'use strict';

// Claude Code's subagents, as files: `.claude/agents/<name>.md`, a frontmatter
// block (`name`, `description`, `tools`, `model`, and whatever else) and a body
// that is the agent's system prompt. Listed, read, created, edited and thrown
// away. What the Subagents page is built from; the Skills page's pattern
// (bridge/skills.js) pointed at files instead of directories.
//
//     user     $CLAUDE_CONFIG_DIR/agents or ~/.claude/agents     editable
//     project  <project>/.claude/agents                          editable
//     plugin   <plugin>/agents (installed and claude.ai-synced)  read-only
//
// Decided here:
//
// - **Addressed by file, checked against the roots every time.** A client names
//   an agent by the absolute path the list gave it; the bridge accepts it only
//   when its parent *is* one of the roots and it is a plain `.md` file, not a
//   symlink.
//
// - **Frontmatter is scanned, not parsed** — no dependencies, the trade
//   skills.js and hook-sources.js made. A form save rewrites **only the keys
//   whose value changed**, each in place (or appended when it was absent), and
//   leaves every other line alone: `color`, `hooks`, `permissionMode`, comments,
//   the body's bytes. A key set to nothing is removed — for `tools` that means
//   "inherits every tool", which is what Claude Code does without it. The raw
//   text can also be written whole, for the Source view.
//
// - **Every write carries a stamp** (jsonfile.stampOf): `null` means create and
//   refuse if it is there, absent is a refusal, and a mismatch is a 409 with
//   what is on disk now — the Skills rule.
//
// - **Delete is a move to the trash**, `CACHE_DIR/agents-trash` (bridge/trash.js).

const fs = require('fs');
const path = require('path');

const cfg = require('./config');
const { writeAtomic, refuse, stampOf } = require('./jsonfile');
const trash = require('./trash');
const { pluginDirs } = require('./mcp-servers');

const MAX_FILE_BYTES = 256 * 1024;
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FIELDS = ['name', 'description', 'tools', 'model'];
const NUL = String.fromCharCode(0);

function homes() {
    return {
        claude: cfg.CLAUDE_CONFIG_HOME,
        trash: path.join(cfg.CACHE_DIR, 'agents-trash'),
    };
}

let pluginSource = pluginDirs;
/** For tests: replace the plugin reader (`() => [[dir, name], …]`). */
function setPluginSource(fn) { pluginSource = fn || pluginDirs; }

function projectDir(project) {
    if (!project || !cfg.withinRoots(project)) return null;
    return path.resolve(cfg.expandHome(project));
}

/** Every agents root for this project, whether or not it exists. */
function roots(project) {
    const proj = projectDir(project);
    const out = [{ scope: 'user', dir: path.join(homes().claude, 'agents'), editable: true, label: '~/.claude/agents' }];
    if (proj) out.push({ scope: 'project', dir: path.join(proj, '.claude', 'agents'), editable: true, label: '.claude/agents' });
    for (const [dir, name] of pluginSource()) {
        out.push({ scope: 'plugin', dir: path.join(dir, 'agents'), editable: false, plugin: name, label: name,
            reason: `Part of the ${name} plugin — the next plugin update replaces it.` });
    }
    return out;
}

function dirents(dir) {
    try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

// ── frontmatter ─────────────────────────────────────────────────────────

function unquote(v) {
    const s = v.trim();
    if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
        try { return JSON.parse(s); } catch { return s.slice(1, -1); }
    }
    if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1).replace(/''/g, "'");
    return s;
}

/**
 * Split a file into its frontmatter blocks and body.
 * @returns {{has: boolean, eol: string, blocks: {key: string|null, lines: string[]}[], body: string}}
 *   `blocks` are the lines between the fences, grouped by top-level key, with
 *   any line before the first key (a comment) in a `key: null` block.
 */
function split(text) {
    const src = String(text || '').replace(/^﻿/, '');
    const eol = src.includes('\r\n') ? '\r\n' : '\n';
    const lines = src.split(/\r?\n/);
    if (lines[0].trim() !== '---') return { has: false, eol, blocks: [], body: src };
    const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
    if (end < 0) return { has: false, eol, blocks: [], body: src };
    const blocks = [];
    for (let i = 1; i < end; i++) {
        const m = /^([A-Za-z_][\w-]*):(\s|$)/.exec(lines[i]);
        if (m) blocks.push({ key: m[1], lines: [lines[i]] });
        // A comment at the left margin is its own block, so replacing the key
        // above it does not take the comment with it.
        else if (/^#/.test(lines[i])) blocks.push({ key: null, lines: [lines[i]] });
        else if (blocks.length) blocks[blocks.length - 1].lines.push(lines[i]);
        else blocks.push({ key: null, lines: [lines[i]] });
    }
    return { has: true, eol, blocks, body: lines.slice(end + 1).join(eol) };
}

/** The value of one key's block: a scalar, a block scalar, a list or a flow list. */
function blockValue(block) {
    const first = block.lines[0].slice(block.lines[0].indexOf(':') + 1).trim();
    const rest = block.lines.slice(1).filter(l => l.trim() && !/^\s*#/.test(l));
    if (/^[>|][+-]?$/.test(first)) {
        const parts = rest.map(l => l.trim());
        return first.startsWith('|') ? parts.join('\n') : parts.join(' ');
    }
    if (first === '' && rest.length && rest.every(l => /^\s*-\s/.test(l))) {
        return rest.map(l => unquote(l.replace(/^\s*-\s*/, '')));
    }
    if (first === '' && rest.length) return rest.map(l => l.trim()).join(' ');
    if (first.startsWith('[') && first.endsWith(']')) {
        return first.slice(1, -1).split(',').map(x => unquote(x)).filter(Boolean);
    }
    return unquote(first.replace(/\s+#.*$/, ''));
}

/** `tools` as a list, whichever way it was written. */
function toolList(v) {
    if (v === null || v === undefined || v === '') return null;
    if (Array.isArray(v)) return v.map(String).map(s => s.trim()).filter(Boolean);
    return String(v).split(',').map(s => s.trim()).filter(Boolean);
}

/** What the form shows: the four fields, the other keys' names, and the body. */
function parse(text) {
    const s = split(text);
    const fields = { name: null, description: null, tools: null, model: null };
    const extraKeys = [];
    for (const b of s.blocks) {
        if (!b.key) continue;
        if (FIELDS.includes(b.key)) {
            const v = blockValue(b);
            fields[b.key] = b.key === 'tools' ? toolList(v) : (Array.isArray(v) ? v.join(', ') : (v || null));
        } else extraKeys.push(b.key);
    }
    return { frontmatter: s.has, fields, extraKeys, body: s.body };
}

const PLAIN_OK = /^[^\s:#\[\]{}&*!|>'"%@`,-][^:#]*$/;

function yamlScalar(v) {
    const s = String(v);
    if (PLAIN_OK.test(s) && !/\s$/.test(s) && !/: | #/.test(s) && !/^(true|false|null|yes|no|~)$/i.test(s)) return s;
    return JSON.stringify(s);
}

function fieldLine(key, value) {
    if (key === 'tools') {
        const list = toolList(value);
        if (!list || !list.length) return null;
        const joined = list.join(', ');
        return `tools: ${/: | #|^[\[\]{}&*!|>'"%@`-]/.test(joined) ? JSON.stringify(joined) : joined}`;
    }
    if (value === null || value === undefined || String(value).trim() === '') return null;
    if (key === 'description') return `description: ${JSON.stringify(String(value))}`;
    return `${key}: ${yamlScalar(String(value).trim())}`;
}

const same = (key, a, b) => (key === 'tools'
    ? JSON.stringify(toolList(a) || []) === JSON.stringify(toolList(b) || [])
    : String(a ?? '').trim() === String(b ?? '').trim());

/**
 * `text` with the given fields and body changed, and nothing else. Pure.
 * @param {string} text the file as it is
 * @param {{name?, description?, tools?, model?}} fields only the keys present are considered
 * @param {string} [body] the new body, or undefined to keep it
 */
function compose(text, fields = {}, body) {
    const s = split(text);
    const now = parse(text).fields;
    const blocks = s.blocks.map(b => ({ ...b }));
    for (const key of FIELDS) {
        if (!Object.prototype.hasOwnProperty.call(fields, key)) continue;
        if (s.has && same(key, fields[key], now[key])) continue;
        const line = fieldLine(key, fields[key]);
        const at = blocks.findIndex(b => b.key === key);
        if (at >= 0) {
            if (line === null) blocks.splice(at, 1);
            else blocks[at] = { key, lines: [line] };
        } else if (line !== null) {
            // Keep the conventional order when appending.
            const after = FIELDS.slice(0, FIELDS.indexOf(key)).map(k => blocks.findIndex(b => b.key === k)).filter(i => i >= 0);
            const pos = after.length ? Math.max(...after) + 1 : (blocks[0] && blocks[0].key === null ? 1 : 0);
            blocks.splice(pos, 0, { key, lines: [line] });
        }
    }
    const fm = blocks.flatMap(b => b.lines);
    const bodyText = body === undefined ? s.body : String(body);
    if (!fm.length && !s.has) return bodyText;
    const lead = bodyText.startsWith(s.eol) || bodyText === '' ? '' : s.eol;
    return ['---', ...fm, '---'].join(s.eol) + s.eol + lead + bodyText;
}

// ── files ───────────────────────────────────────────────────────────────

function head(file) {
    try {
        const st = fs.statSync(file);
        if (st.size > MAX_FILE_BYTES) return null;
        return fs.readFileSync(file, 'utf8');
    } catch { return null; }
}

function agentRow(root, file) {
    const text = head(file);
    const p = text === null ? null : parse(text);
    return {
        id: file, file, scope: root.scope, root: root.dir, rootLabel: root.label,
        name: (p && p.fields.name) || path.basename(file, '.md'),
        fileName: path.basename(file),
        description: p ? p.fields.description : null,
        tools: p ? p.fields.tools : null,
        model: p ? p.fields.model : null,
        editable: root.editable,
        ...(root.reason ? { reason: root.reason } : {}),
        ...(root.plugin ? { plugin: root.plugin } : {}),
        ...(text === null ? { problem: 'too large to read' }
            : !p.frontmatter ? { problem: 'no frontmatter — Claude Code does not load it' }
                : !p.fields.name || !p.fields.description ? { problem: 'needs a name and a description to load' } : {}),
    };
}

function list(project) {
    const rs = roots(project);
    const agents = [];
    for (const root of rs) {
        for (const d of dirents(root.dir)) {
            if (!d.isFile() || !d.name.endsWith('.md')) continue;
            agents.push(agentRow(root, path.join(root.dir, d.name)));
        }
    }
    return {
        project: projectDir(project),
        roots: rs.map(r => ({ ...r, exists: fs.existsSync(r.dir) })),
        agents,
        maxBytes: MAX_FILE_BYTES,
    };
}

/** The root an agent file belongs to, or a refusal. */
function locate(file, project, { mustExist = true } = {}) {
    if (typeof file !== 'string' || !file || file.includes(NUL) || !path.isAbsolute(file)) {
        throw refuse('invalid', 'name an agent by the file the list gave');
    }
    const abs = path.resolve(file);
    const base = path.basename(abs);
    if (!base.endsWith('.md') || base.startsWith('.')) throw refuse('invalid', 'an agent is a .md file');
    const root = roots(project).find(r => r.dir === path.dirname(abs));
    if (!root) throw refuse('not-found', 'that is not an agent file this bridge manages');
    let st;
    try { st = fs.lstatSync(abs); } catch {
        if (mustExist) throw refuse('not-found', 'that agent is not there any more');
        return { root, file: abs };
    }
    if (st.isSymbolicLink()) throw refuse('symlink', 'that agent is a symlink, and is not followed');
    if (!st.isFile()) throw refuse('not-found', 'that agent is not a file');
    try {
        if (fs.lstatSync(root.dir).isSymbolicLink()) throw refuse('symlink', `${root.label} is a symlink, and is not written through`);
    } catch (err) { if (err.code === 'symlink') throw err; }
    return { root, file: abs };
}

function readFile({ file, project }) {
    const { root, file: abs } = locate(file, project);
    const st = fs.statSync(abs);
    const base = { file: abs, scope: root.scope, editable: root.editable, stamp: stampOf(st), size: st.size,
        maxBytes: MAX_FILE_BYTES, ...(root.reason ? { reason: root.reason } : {}) };
    if (st.size > MAX_FILE_BYTES) return { ...base, text: null, truncated: true };
    const text = fs.readFileSync(abs, 'utf8');
    return { ...base, text, truncated: false, ...parse(text) };
}

function checkText(text) {
    if (typeof text !== 'string') throw refuse('invalid', '`text` must be a string');
    if (text.includes(NUL)) throw refuse('invalid', 'an agent file is text');
    if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw refuse('too-large', `larger than ${MAX_FILE_BYTES / 1024}KB`);
}

function checkFields(fields) {
    if (fields === undefined) return;
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw refuse('invalid', '`fields` is an object');
    for (const [k, v] of Object.entries(fields)) {
        if (!FIELDS.includes(k)) throw refuse('invalid', `"${k}" is not a field this editor writes; use the Source view`);
        if (v === null) continue;
        if (k === 'tools' ? !(typeof v === 'string' || (Array.isArray(v) && v.every(x => typeof x === 'string'))) : typeof v !== 'string') {
            throw refuse('invalid', `\`${k}\` is ${k === 'tools' ? 'a list of tool names' : 'a string'}`);
        }
        if (k === 'name' && v && !NAME_RE.test(v.trim())) throw refuse('invalid', 'a subagent name is lower-case letters, digits and hyphens');
        if (k !== 'description' && /[\r\n]/.test(Array.isArray(v) ? v.join('') : v)) throw refuse('invalid', `\`${k}\` is one line`);
    }
}

function currentStamp(abs) {
    try {
        const st = fs.statSync(abs);
        return st.isFile() ? stampOf(st) : null;
    } catch { return null; }
}

/** Replace an editable agent: raw `text`, or `fields` and/or `body` applied to what is on disk. */
function writeFile({ file, project, stamp, text, fields, body }) {
    const { root, file: abs } = locate(file, project, { mustExist: false });
    if (!root.editable) throw refuse('read-only', root.reason || 'that agent is read-only');
    if (stamp === undefined) throw refuse('invalid', 'a write needs the `stamp` it was read at (null for a new file)');
    const now = currentStamp(abs);
    if (now !== stamp) {
        const err = refuse('conflict', now === null ? 'that agent was deleted since it was read' : 'that agent changed on disk since it was read');
        err.detail = { current: now === null ? null : readFile({ file: abs, project }) };
        throw err;
    }
    let out;
    if (text !== undefined) {
        out = text;
    } else {
        checkFields(fields);
        if (body !== undefined && typeof body !== 'string') throw refuse('invalid', '`body` is a string');
        out = compose(now === null ? '' : fs.readFileSync(abs, 'utf8'), fields || {}, body);
    }
    checkText(out);
    let mode;
    try { mode = fs.statSync(abs).mode & 0o777; } catch { /* new */ }
    writeAtomic(abs, out, mode === undefined ? {} : { mode });
    return readFile({ file: abs, project });
}

function targetRoot(scope, project) {
    if (scope !== 'user' && scope !== 'project') throw refuse('invalid', 'a subagent is written to user or project scope');
    const r = roots(project).find(x => x.scope === scope && x.editable);
    if (!r) throw refuse('invalid', 'project scope needs a project this bridge can read');
    return r;
}

function template({ name, description, tools, model, body }) {
    return compose('', {
        name, description: description || `What ${name} does, and when Claude should hand work to it.`,
        tools: tools || null, model: model || null,
    }, body === undefined || body === null || body === ''
        ? `\nYou are ${name}. Describe how this agent works: what it looks at, what it returns.\n` : body);
}

/** A new agent file. */
function create({ scope, project, name, description, tools, model, body }) {
    if (typeof name !== 'string' || !NAME_RE.test(name)) throw refuse('invalid', 'a subagent name is lower-case letters, digits and hyphens');
    checkFields({ description: description || null, tools: tools || null, model: model || null });
    const root = targetRoot(scope, project);
    const abs = path.join(root.dir, `${name}.md`);
    if (fs.existsSync(abs)) throw refuse('exists', `${name} already exists in ${root.label}`);
    const text = template({ name, description, tools, model, body });
    checkText(text);
    fs.mkdirSync(root.dir, { recursive: true });
    locate(abs, project, { mustExist: false });
    writeAtomic(abs, text);
    return agentRow(root, abs);
}

function remove({ file, project }) {
    const { root, file: abs } = locate(file, project);
    if (!root.editable) throw refuse('read-only', root.reason || 'that agent is read-only');
    return { file: abs, trashed: trash.toTrash(abs, homes().trash) };
}

/** Copy any agent (typically a plugin's) into an editable root. */
function copy({ file, project, target = {} }) {
    const { file: abs } = locate(file, project);
    const root = targetRoot(target.scope || 'user', project);
    const name = target.name || path.basename(abs, '.md');
    if (!NAME_RE.test(name)) throw refuse('invalid', 'a subagent name is lower-case letters, digits and hyphens');
    const dest = path.join(root.dir, `${name}.md`);
    if (fs.existsSync(dest)) throw refuse('exists', `${name} already exists in ${root.label}`);
    const text = fs.readFileSync(abs, 'utf8');
    checkText(text);
    fs.mkdirSync(root.dir, { recursive: true });
    writeAtomic(dest, target.name ? compose(text, { name }) : text);
    return agentRow(root, dest);
}

module.exports = {
    MAX_FILE_BYTES, NAME_RE, FIELDS,
    homes, setPluginSource, roots, list, locate, readFile, writeFile, create, remove, copy,
    parse, compose, split,
};
