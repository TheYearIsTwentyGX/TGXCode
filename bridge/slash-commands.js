'use strict';

// What slash commands a directory can run, so the composer can offer them.
//
// Named for the slash and not just "commands" because bridge/commands.js is a
// different feature entirely — what a project declares in .tgxcode/ and draws as
// a row of buttons. The two arrived in the same week and collided on this
// filename and on /api/commands; this is the one that moved, because these
// really are slash commands and the other really is the project's commands.
//
// The list comes from the CLI itself. Every `claude` process opens its stream
// with a system/init message carrying `slash_commands` — built-ins, the user's
// ~/.claude/commands, the project's .claude/commands, plugins and skills, all
// already resolved and already filtered to the ones a user may invoke. It also
// carries `terminal_slash_commands`, whose own schema says: "Phone/remote UIs
// should hide these from command menus." That field is absent when empty, so a
// missing one means none, never unknown.
//
// **The CLI's list is the base, and disk corrects it.** The list is only as new as
// the last process started in that exact directory, so a skill installed since
// is missing from every directory's list until something runs there — and the
// palette and the composer's recognition of `/name` both read this. So `for()`
// also reads `<root>/skills/*/SKILL.md` and `<root>/commands/**/*.md` for the
// user's root and the project's, **adds** the ones the list lacks and **removes**
// the ones whose file has gone. It does not build the list from files: built-ins
// (most of the menu), bundled skills and plugin commands have no file we can
// see, and `terminal_slash_commands` is a property of a loaded command. So a
// name leaves only if init reported it *and* we saw a file behind it then
// (`disk`, recorded by `note()`); anything else is the CLI's word, kept.
//
// **Plugins are left alone.** Whether a plugin's skills apply depends on
// `enabledPlugins` across three settings scopes, and getting that wrong would
// offer commands that do not run. A plugin skill is `plugin:skill` in the list,
// and `reload-plugins` is how the CLI itself picks one up.
//
// **Hidden is not the same as model-only.** `user-invocable: false` keeps a
// skill or command out of the `/` menu (the model can still use it), and the
// CLI omits it from `slash_commands` — checked against a real init, not just
// the docs. `disable-model-invocation: true` is the opposite: only the user may
// invoke it, so it is in `slash_commands` and in the menu. Only the first hides.
//
// Disk is also read for *descriptions*: `init` gives names, and a name on its
// own is a poor menu row. See `docsFor` below, which is best-effort.
//
// **Keyed by cwd, not by session id.** Commands resolve from the working
// directory, so every session in a checkout has the same list and one session's
// init warms the menu for all of them — including sessions that have never run.
// init reports its own `cwd`, so nothing has to be inferred.
//
// **Rejected: probing on demand.** `claude --init-only` would fetch a list for a
// cold directory, but it runs the user's SessionStart hooks — this repo has them
// — and a keystroke in a text box must not fire a Setup hook. The cold case is
// handled by falling back to another directory's list instead, flagged inexact.
//
// This is a cache, not state: the next process start rebuilds it. So it lives
// under CACHE_DIR, on the line bridge/config.js draws — losing it costs a
// rescan, and loses no decision anyone made.

const fs = require('fs');
const path = require('path');

const { CACHE_DIR, CLAUDE_CONFIG_HOME } = require('./config');
const { isTempChatPath } = require('./temp-chats');

const SLASH_CACHE_FILE = path.join(CACHE_DIR, 'slash-commands.json');
const VERSION = 1;

// Enough for every directory anyone is realistically moving between, and small
// enough that the file stays a cache rather than a log of everywhere you have
// ever worked.
const MAX_ENTRIES = 50;

// A description scan is a handful of small directory reads, but it sits behind a
// keystroke, so it is memoised. Short enough that installing a plugin shows up
// without a restart; long enough that holding a key down does not walk the disk.
const DOC_TTL_MS = 30_000;

// A skill installed or removed shows in the palette within this long.
const DISK_TTL_MS = DOC_TTL_MS;

class SlashCommandCache {
    constructor() {
        /**
         * cwd -> { cwd, commands: string[], at, source: 'runner'|'cache',
         *          disk: string[] } — `disk` is the part of `commands` a file
         * under the user's or the project's `.claude` backed when it was taken.
         */
        this.entries = new Map();
        this._docs = new Map();     // cwd -> { at, map: Map<name, {description, argumentHint}> }
        this._local = new Map();    // cwd -> { at, map: Map<name, doc> } user + project files only
        this._saveTimer = null;
        this.load();
    }

    /**
     * Record what an init message said about a directory.
     *
     * Returns the entry when the list actually moved, and null when it did not —
     * the caller broadcasts on the former only. Without that, every process
     * start would push an identical list to every open window for nothing.
     */
    note(cwd, init) {
        if (!cwd || !init) return null;
        const all = Array.isArray(init.slash_commands) ? init.slash_commands : null;
        if (!all) return null;

        // Absent means none. The field is omitted when empty and on CLIs that
        // predate it, so treating a missing one as "unknown" would either hide
        // everything or hide nothing, and both are wrong.
        const terminal = new Set(
            Array.isArray(init.terminal_slash_commands) ? init.terminal_slash_commands : []);

        const commands = all.filter(n => typeof n === 'string' && !terminal.has(n));

        // Which of these a file backs *now*, so a later delete is known to be a
        // delete and not a built-in we never had a file for.
        const disk = this.backed(cwd, commands, true);

        const prev = this.entries.get(cwd);
        if (prev && sameList(prev.commands, commands)) {
            prev.source = 'runner';
            if (!sameList(prev.disk || [], disk)) { prev.disk = disk; this.save(); }
            return null;
        }

        // One entry between all temporary chats: each has a directory of its own,
        // never seen again, and they would push every real project out of the cap.
        if (isTempChatPath(cwd)) {
            for (const k of this.entries.keys()) if (isTempChatPath(k)) this.entries.delete(k);
        }
        const entry = { cwd, commands, at: Date.now(), source: 'runner', disk };
        this.entries.set(cwd, entry);
        this._evict();
        this.save();
        return entry;
    }

    /**
     * The list for a directory, with descriptions attached.
     *
     * A directory nobody has run in yet borrows the most recent list from
     * anywhere, flagged `exact: false`. Built-ins and user-level commands are the
     * same everywhere; only project commands and project-scoped plugins differ.
     * So a new project gets a mostly-right menu on the first keystroke instead of
     * an empty box, and the response says plainly that it is approximate.
     */
    for(cwd) {
        const exact = cwd ? this.entries.get(cwd) : null;
        const entry = exact || this._mostRecent();
        if (!entry) return { cwd, commands: [], at: 0, exact: false, source: 'none' };

        const docs = cwd ? this.docsFor(cwd) : new Map();
        return {
            cwd: entry.cwd,
            at: entry.at,
            exact: Boolean(exact),
            source: exact ? entry.source : 'fallback',
            commands: this.merged(entry, cwd).map((name) => {
                const d = docs.get(name);
                // Built-ins have no file and so no description. A row with just a
                // name is honest; an invented one is not.
                if (!d) return { name };
                const out = { name };
                if (d.description) out.description = d.description;
                if (d.argumentHint) out.argumentHint = d.argumentHint;
                return out;
            }),
        };
    }

    /**
     * The CLI's list for `entry`, corrected by what is on disk for `cwd`.
     *
     * Dropped: a name `entry.disk` says a file backed, which no visible file backs
     * now — deleted, renamed, or turned `user-invocable: false`. For a fallback
     * entry this is also what strips another project's own commands, because
     * `cwd` is not the directory the list came from.
     * Added: a visible file's name the list lacks, which is a skill installed
     * since a process last started where the list was taken.
     */
    merged(entry, cwd) {
        const local = this.localFor(cwd);
        const visible = (n) => { const d = local.get(n); return Boolean(d) && d.invocable; };
        const gone = new Set((entry.disk || []).filter(n => !visible(n)));
        const out = entry.commands.filter(n => !gone.has(n));
        const have = new Set(out);
        for (const n of [...local.keys()].sort()) if (visible(n) && !have.has(n)) out.push(n);
        return out;
    }

    /** The names in `commands` that a user- or project-level file backs. */
    backed(cwd, commands, fresh = false) {
        const local = this.localFor(cwd, fresh);
        return commands.filter(n => { const d = local.get(n); return d && d.invocable; });
    }

    _mostRecent() {
        let best = null;
        for (const e of this.entries.values()) if (!best || e.at > best.at) best = e;
        return best;
    }

    _evict() {
        if (this.entries.size <= MAX_ENTRIES) return;
        const byAge = [...this.entries.values()].sort((a, b) => a.at - b.at);
        for (const e of byAge.slice(0, this.entries.size - MAX_ENTRIES)) {
            this.entries.delete(e.cwd);
        }
    }

    // ── descriptions ─────────────────────────────────────────────────────

    /**
     * name -> {description, argumentHint} for every command backed by a file.
     *
     * Best-effort by design: a name with no file, an unreadable directory and a
     * malformed frontmatter block all produce the same thing, which is nothing,
     * and a command with nothing still appears in the menu under its own name.
     * Nothing here may throw — this sits behind a keystroke.
     */
    docsFor(cwd) {
        const hit = this._docs.get(cwd);
        if (hit && (Date.now() - hit.at) < DOC_TTL_MS) return hit.map;

        const map = new Map();
        // Lowest precedence first: a later write wins, so a project command
        // shadowing a plugin's shows the project's description, which is the one
        // the CLI will actually run.
        for (const [dir, prefix] of pluginRoots()) collectDir(map, dir, prefix);
        for (const [name, doc] of this.localFor(cwd)) map.set(name, doc);

        this._docs.set(cwd, { at: Date.now(), map });
        return map;
    }

    /**
     * name -> doc for the files of the user's `.claude` and the project's, which
     * is everything `merged` is willing to add or take away. `doc.invocable` is
     * false for `user-invocable: false`; those rows stay in the map so a name
     * that turned hidden can be told from one that never existed.
     */
    localFor(cwd, fresh = false) {
        const key = cwd || '';
        const hit = this._local.get(key);
        if (!fresh && hit && (Date.now() - hit.at) < DISK_TTL_MS) return hit.map;

        const map = new Map();
        collectHome(map);
        collectProject(map, cwd);

        this._local.set(key, { at: Date.now(), map });
        if (this._local.size > MAX_ENTRIES) this._local.delete(this._local.keys().next().value);
        return map;
    }

    // ── persistence ──────────────────────────────────────────────────────

    load() {
        let raw;
        try { raw = fs.readFileSync(SLASH_CACHE_FILE, 'utf8'); } catch { return; }
        try {
            const data = JSON.parse(raw.replace(/^﻿/, ''));
            if (data.version !== VERSION || !Array.isArray(data.entries)) return;
            for (const e of data.entries) {
                if (!e || typeof e.cwd !== 'string' || !Array.isArray(e.commands)) continue;
                this.entries.set(e.cwd, {
                    cwd: e.cwd,
                    commands: e.commands.filter(n => typeof n === 'string'),
                    at: Number(e.at) || 0,
                    // A file written before `disk` existed has none; what is on
                    // disk now is the best account of what backed it, and means a
                    // delete from here on is noticed.
                    disk: Array.isArray(e.disk) ? e.disk.filter(n => typeof n === 'string') : null,
                    // Not 'runner': no process has confirmed this list since the
                    // bridge started, and /api/slash-commands says so.
                    source: 'cache',
                });
            }
            for (const e of this.entries.values()) if (!e.disk) e.disk = this.backed(e.cwd, e.commands);
            this._evict();
        } catch (err) {
            console.error(`[tgxcode] ignoring unreadable ${SLASH_CACHE_FILE}: ${err.message}`);
        }
    }

    /** Debounced atomic write, as bridge/flags.js does. */
    save() {
        if (this._saveTimer) return;
        this._saveTimer = setTimeout(() => {
            this._saveTimer = null;
            try {
                fs.mkdirSync(CACHE_DIR, { recursive: true });
                const tmp = SLASH_CACHE_FILE + '.tmp';
                fs.writeFileSync(tmp, JSON.stringify({
                    version: VERSION,
                    entries: [...this.entries.values()].map(e => ({
                        cwd: e.cwd, commands: e.commands, at: e.at, disk: e.disk || [],
                    })),
                }, null, 2));
                fs.renameSync(tmp, SLASH_CACHE_FILE);
            } catch (err) {
                console.error(`[tgxcode] could not save commands: ${err.message}`);
            }
        }, 400);
        this._saveTimer.unref();
    }
}

function sameList(a, b) {
    return a.length === b.length && a.every((x, i) => x === b[i]);
}

// ── where descriptions come from ─────────────────────────────────────────

/**
 * Every installed plugin's directory, once each, with the namespace its commands
 * carry.
 *
 * The manifest lists an install record per scope, so the same `installPath`
 * appears many times over — eight or more for a plugin enabled in several
 * projects. The cache directory alongside it is worse: it holds a directory per
 * version (`unknown`, a sha, a semver) for the same plugin, so globbing it shows
 * every command two and three times. Reading installPath and de-duplicating is
 * what makes the list come out right.
 */
function pluginRoots() {
    const manifest = path.join(CLAUDE_CONFIG_HOME, 'plugins', 'installed_plugins.json');
    let data;
    try { data = JSON.parse(fs.readFileSync(manifest, 'utf8')); } catch { return []; }
    const plugins = data && data.plugins;
    if (!plugins || typeof plugins !== 'object') return [];

    const seen = new Set();
    const out = [];
    for (const [key, records] of Object.entries(plugins)) {
        if (!Array.isArray(records)) continue;
        const name = key.split('@')[0];
        for (const rec of records) {
            const dir = rec && rec.installPath;
            if (!dir || seen.has(dir)) continue;
            seen.add(dir);
            // The full `name@marketplace` key rides along third, for the
            // caller that has to check it against `enabledPlugins` —
            // bridge/hook-sources.js. The commands here only want the name.
            out.push([dir, name, key]);
        }
    }
    return out;
}

function collectHome(map) {
    collectDir(map, CLAUDE_CONFIG_HOME, '');
}

function collectProject(map, cwd) {
    if (!cwd) return;
    collectDir(map, path.join(cwd, '.claude'), '');
}

/**
 * Read `<root>/commands/**\/*.md` and `<root>/skills/*\/SKILL.md` into `map`.
 *
 * A nested command file is namespaced by its directories — `commands/a/b.md` is
 * `/a:b` — which is the same colon the plugin prefix uses, so both fall out of
 * one join. A skill is exactly one directory down — `skills/<name>/SKILL.md` —
 * and is named by its frontmatter `name` when it has one, as the CLI does; deeper
 * ones (`skills/synced/<bucket>/<name>`) are not skills of this root.
 *
 * Every file gets a row, described or not: `/name` runs a skill with no
 * frontmatter at all, and the map is also what says a name has a file behind it.
 */
function collectDir(map, root, prefix) {
    const ns = prefix ? `${prefix}:` : '';

    walk(path.join(root, 'commands'), 4, (file, rel) => {
        if (!file.endsWith('.md')) return;
        const parts = rel.slice(0, -3).split(path.sep);
        if (parts.some(p => p.startsWith('.'))) return;
        const doc = readDoc(file);
        if (doc) map.set(ns + parts.join(':'), doc);
    });

    walk(path.join(root, 'skills'), 1, (file, rel) => {
        const parts = rel.split(path.sep);
        if (parts.length !== 2 || parts[1] !== 'SKILL.md' || parts[0].startsWith('.')) return;
        const doc = readDoc(file);
        if (!doc) return;
        const name = ns + (doc.name || parts[0]);
        // A later root's file of this name that is hidden hides it; the CLI
        // lets the one it loads win and we cannot tell which that is, so
        // erring towards "not offered" is the safe side.
        map.set(name, doc);
    });
}

/**
 * Depth-limited directory walk that never throws. A symlink is followed, since
 * a skill directory linked in from another checkout is how people keep them;
 * depth bounds any loop.
 */
function walk(dir, depth, onFile, base = dir) {
    if (depth < 0) return;
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const item of items) {
        const full = path.join(dir, item.name);
        let isDir = item.isDirectory();
        let isFile = item.isFile();
        if (item.isSymbolicLink()) {
            try { const st = fs.statSync(full); isDir = st.isDirectory(); isFile = st.isFile(); } catch { continue; }
        }
        if (isDir) walk(full, depth - 1, onFile, base);
        else if (isFile) onFile(full, path.relative(base, full));
    }
}

// Frontmatter is a few string fields here, so it gets a few lines of parser
// rather than a YAML dependency. Anything it cannot read is simply a command
// without a description, which the menu already handles.
const FM_KEYS = { description: 'description', 'argument-hint': 'argumentHint', name: 'name' };
// A skill or command name is a slash word; anything else in `name:` is ignored
// and the directory's name stands.
const NAME_RE = /^[A-Za-z0-9][\w.:-]*$/;

/**
 * `{description?, argumentHint?, name?, invocable}` for one file, or null when it
 * cannot be read. `invocable` is false only for `user-invocable: false`, which
 * keeps a command out of the `/` menu; `disable-model-invocation` is the other
 * way round (the menu is the *only* way in) and changes nothing here.
 */
function readDoc(file) {
    let head;
    try {
        // Frontmatter is at the top; a command body can be long and none of it
        // is wanted.
        const fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(4096);
        const n = fs.readSync(fd, buf, 0, 4096, 0);
        fs.closeSync(fd);
        head = buf.slice(0, n).toString('utf8').replace(/^\uFEFF/, '');
    } catch { return null; }

    const out = { invocable: true };
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
    if (!m) return out;

    const lines = m[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(lines[i]);
        if (!kv) continue;
        let value = kv[2].trim();
        // `description: >` and `|`: the text is the indented lines under it.
        if (/^[>|][+-]?$/.test(value)) {
            const text = [];
            while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) text.push(lines[++i].trim());
            value = text.join(' ');
        }
        value = value.replace(/^["'](.*)["']$/, '$1');
        if (kv[1] === 'user-invocable') {
            if (/^false$/i.test(value)) out.invocable = false;
            continue;
        }
        const key = FM_KEYS[kv[1]];
        if (!key || !value) continue;
        if (key === 'name' && !NAME_RE.test(value)) continue;
        out[key] = value;
    }
    return out;
}

module.exports = { SlashCommandCache, SLASH_CACHE_FILE, pluginRoots };
