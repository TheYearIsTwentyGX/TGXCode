'use strict';

// One prompt run several ways: the groups of sessions started together to be
// compared, and which of them was kept.
//
// `POST /api/sessions` with `attempts` starts two to four sessions on the same
// prompt, each on a runtime and model of its own and each in its own worktree,
// every worktree branched from the **same commit** (`base`, resolved once). This
// file remembers that they belong together. Nothing else does: a transcript has
// no idea it has siblings, and the worktree names only hint at it.
//
// **Its own file, not a flag.** flags.js is a set of booleans per id and a
// title, and a group is a row with an order, a shared base and a decision about
// its members. Spreading that across per-id flags would make "which attempts
// belong to this group" a scan of every flag, and the decision (`keptId`) would
// have nowhere to live.
//
// **Keeping one archives the others, through the ordinary archive.** The losers
// are archived with flags.set, exactly as the rail's Archive button does — so an
// attempt archived by hand, by Keep, or by anything else that archives (an
// auto-settle pass) is the same state, and restoring one from the Archived card
// works as it always did. This store records only the decision; it never hides
// or shows a session by itself.
//
// **For anything that archives idle sessions by itself:** an attempt whose group is
// undecided (`attempt.kept === null` on its summary) is waiting for somebody to
// compare it, and idleness is its normal state while they do. Leave it alone
// until a keep decides the group. After that a kept attempt is an ordinary
// session under the ordinary rules, and a loser is already archived. Keep
// un-archives the one it keeps, so a pass that got there first loses nothing.
//
// **The janitor's one exception lives here.** A losing attempt is never pushed
// and has no pull request, so the worktree janitor would refuse it for ever as
// `unpushed` and `pr-none`. `waivesJanitor` answers "is this worktree a
// not-kept attempt of a group somebody has decided": those two (and `pr-unknown`,
// `pr-closed`) are waived for it, and only for it, and its branch is never
// deleted, so every commit it made survives on that branch. Uncommitted work
// still blocks. See bridge/worktrees.js.
//
// **Merge-on-write**, drafts.js's bargain, because every bridge on the machine
// shares STATE_DIR: a write re-reads the file, lets the newer row win per id,
// and carries deletions out explicitly. A read stats the file at most once a
// second and reloads it when another bridge has written, flags.js's rule, so a
// group a dev bridge made is grouped in its own rail within a second.

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const { STATE_DIR } = require('./config');
const runtimes = require('./runtimes');

const STATE_FILE = path.join(STATE_DIR, 'attempts.json');
const VERSION = 1;

/** How many ways one prompt may be run. One is not a comparison. */
const MIN_ATTEMPTS = 2;
const MAX_ATTEMPTS = 4;
/** How often a read may stat the file for another bridge's write. */
const REFRESH_MS = 1000;
/** A group younger than this is never pruned: its sessions may not be on disk yet. */
const FRESH_MS = 5 * 60_000;
/** Longest name kept, flags.js's TITLE_MAX. */
const NAME_MAX = 200;


/** Title case for an alias: `opus` → `Opus`, `gpt-5-codex` → `Gpt-5-codex`. */
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * How an attempt is named in a row: the runtime and the model it was asked for.
 * `claude-opus-4-5-20251101` reads as `Opus 4.5`; an alias reads as itself; no
 * model is the runtime's `default`.
 */
function labelFor(runtime, model) {
    const name = runtime || runtimes.DEFAULT;
    const rt = runtimes.readable(name) ? runtimes.agentOf(name).name : cap(String(name));
    const m = typeof model === 'string' ? model.trim() : '';
    if (!m) return `${rt} · default`;
    const full = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/.exec(m);
    if (full) return `${rt} · ${cap(full[1])} ${full[2]}${full[3] ? `.${full[3]}` : ''}`;
    return `${rt} · ${/^[a-z]+$/.test(m) ? cap(m) : m}`;
}

/** A usable group name: the one given, else the prompt's first line. */
function nameFor(title, prompt) {
    const pick = (t) => (typeof t === 'string' ? t.replace(/\s+/g, ' ').trim() : '');
    const given = pick(title);
    if (given) return given.slice(0, NAME_MAX);
    const first = String(prompt || '').split('\n').map(s => s.trim()).find(Boolean) || '';
    const line = pick(first);
    if (!line) return 'Untitled attempts';
    return line.length > 60 ? `${line.slice(0, 57).trimEnd()}…` : line;
}

/** A stored attempt, whitelisted. */
function cleanAttempt(a, i) {
    const wt = a && a.worktree && typeof a.worktree === 'object' ? a.worktree : null;
    return {
        sessionId: String(a.sessionId),
        index: Number.isInteger(a.index) && a.index > 0 ? a.index : i + 1,
        runtime: typeof a.runtime === 'string' && a.runtime ? a.runtime : 'claude',
        model: typeof a.model === 'string' && a.model ? a.model : null,
        effort: typeof a.effort === 'string' && a.effort ? a.effort : null,
        label: typeof a.label === 'string' && a.label ? a.label : labelFor(a.runtime, a.model),
        worktree: wt && typeof wt.path === 'string' ? {
            path: wt.path,
            branch: typeof wt.branch === 'string' ? wt.branch : null,
            base: typeof wt.base === 'string' ? wt.base : null,
        } : null,
    };
}

/** A stored group, whitelisted: a row off the wire or off disk cannot smuggle a key in. */
function clean(g) {
    const attempts = Array.isArray(g.attempts)
        ? g.attempts.filter(a => a && typeof a.sessionId === 'string' && a.sessionId).map(cleanAttempt)
        : [];
    const ids = new Set(attempts.map(a => a.sessionId));
    return {
        id: String(g.id),
        name: typeof g.name === 'string' && g.name ? g.name.slice(0, NAME_MAX) : 'Untitled attempts',
        cwd: typeof g.cwd === 'string' ? g.cwd : '',
        prompt: typeof g.prompt === 'string' ? g.prompt : '',
        base: typeof g.base === 'string' ? g.base : null,
        test: !!g.test,
        createdAt: Number.isFinite(g.createdAt) ? g.createdAt : 0,
        updatedAt: Number.isFinite(g.updatedAt) ? g.updatedAt : 0,
        // Only ever one of its own attempts: a keep naming anything else is refused
        // on the way in, and a row edited by hand to say otherwise is undecided.
        keptId: typeof g.keptId === 'string' && ids.has(g.keptId) ? g.keptId : null,
        keptAt: Number.isFinite(g.keptAt) ? g.keptAt : null,
        attempts: attempts.sort((a, b) => a.index - b.index),
    };
}

/**
 * What a session's summary says about its group, or null.
 * `kept` is true for the one kept, false for the others once one is, and null
 * while the group is undecided.
 */
function attemptOf(groups, sessionId) {
    for (const g of groups) {
        const a = g.attempts.find(x => x.sessionId === sessionId);
        if (!a) continue;
        return {
            groupId: g.id,
            name: g.name,
            index: a.index,
            of: g.attempts.length,
            label: a.label,
            kept: g.keptId ? g.keptId === sessionId : null,
        };
    }
    return null;
}

/**
 * What keeping `keepId` does to the group's sessions: the one kept comes out of
 * the archive if it is in it, every other one goes in. Throws `not-in-group`
 * for an id that is not one of its attempts.
 */
function keepPlan(group, keepId) {
    if (!group || !group.attempts.some(a => a.sessionId === keepId)) {
        throw Object.assign(new Error('that session is not an attempt in this group'), { code: 'not-in-group' });
    }
    return {
        keep: keepId,
        archive: group.attempts.map(a => a.sessionId).filter(id => id !== keepId),
        unarchive: [keepId],
    };
}

const samePath = (a, b) => !!a && !!b && path.resolve(a) === path.resolve(b);

/**
 * Is the worktree at `wtPath` a losing attempt of a decided group? The janitor's
 * one exception; see the header and bridge/worktrees.js.
 */
function waivesJanitor(groups, wtPath) {
    for (const g of groups) {
        if (!g.keptId) continue;
        for (const a of g.attempts) {
            if (a.sessionId === g.keptId || !a.worktree) continue;
            if (samePath(a.worktree.path, wtPath)) return true;
        }
    }
    return false;
}

/** The file as groups, or none. */
function read() {
    let raw;
    try { raw = fs.readFileSync(STATE_FILE, 'utf8'); } catch { return []; }
    try {
        const data = JSON.parse(raw.replace(/^﻿/, ''));
        if (data.version !== VERSION) return [];
        return (Array.isArray(data.groups) ? data.groups : [])
            .filter(g => g && typeof g.id === 'string' && Array.isArray(g.attempts))
            .map(clean)
            .filter(g => g.attempts.length);
    } catch (err) {
        console.error(`[tgxcode] ignoring unreadable ${STATE_FILE}: ${err.message}`);
        return [];
    }
}

function stampOf(file) {
    try { const s = fs.statSync(file); return `${s.mtimeMs}:${s.size}`; } catch { return null; }
}

class Attempts {
    constructor() {
        this.groups = [];
        /** Ids deleted here, until the write that carries the deletion out. */
        this._removed = new Set();
        /** Ids changed here and not yet written, so a reload replays them. */
        this._dirty = new Set();
        this._saveTimer = null;
        this._seen = null;
        this._checkedAt = 0;
        this.load();
    }

    load() {
        const disk = read();
        this._seen = stampOf(STATE_FILE);
        // Our own unwritten changes survive a reload of somebody else's write.
        const mine = new Map(this.groups.filter(g => this._dirty.has(g.id)).map(g => [g.id, g]));
        const merged = new Map(disk.map(g => [g.id, g]));
        for (const [id, g] of mine) {
            const theirs = merged.get(id);
            if (!theirs || g.updatedAt >= theirs.updatedAt) merged.set(id, g);
        }
        for (const id of this._removed) merged.delete(id);
        this.groups = [...merged.values()];
    }

    /** Pick up another bridge's write, at most once a second. */
    refresh() {
        const now = Date.now();
        if (now - this._checkedAt < REFRESH_MS) return;
        this._checkedAt = now;
        const seen = stampOf(STATE_FILE);
        if (seen && seen !== this._seen) this.load();
    }

    save() {
        if (this._saveTimer) return;
        this._saveTimer = setTimeout(() => this.flush(), 400);
        this._saveTimer.unref();
    }

    /** Write now, merged over the file. Called on shutdown and by tests. */
    flush() {
        clearTimeout(this._saveTimer);
        this._saveTimer = null;
        try {
            this.load();
            fs.mkdirSync(STATE_DIR, { recursive: true });
            const tmp = `${STATE_FILE}.${process.pid}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify({ version: VERSION, groups: this.groups }, null, 2));
            fs.renameSync(tmp, STATE_FILE);
            this._removed.clear();
            this._dirty.clear();
            this._seen = stampOf(STATE_FILE);
        } catch (err) {
            console.error(`[tgxcode] could not save attempts: ${err.message}`);
        }
    }

    /** Strictly increasing, so the merge always has a newer row to prefer. drafts.js's _stamp. */
    _stamp() {
        const now = Date.now();
        let newest = 0;
        for (const g of this.groups) if (g.updatedAt > newest) newest = g.updatedAt;
        return now > newest ? now : newest + 1;
    }

    _touch(g) {
        g.updatedAt = this._stamp();
        this._dirty.add(g.id);
        this.save();
    }

    list() {
        this.refresh();
        return this.groups.map(clean);
    }

    get(id) {
        this.refresh();
        const g = this.groups.find(x => x.id === id);
        return g ? clean(g) : null;
    }

    /** The group `sessionId` is an attempt in, or null. */
    groupOf(sessionId) {
        this.refresh();
        const g = this.groups.find(x => x.attempts.some(a => a.sessionId === sessionId));
        return g ? clean(g) : null;
    }

    /** The summary's `attempt` field. */
    forSession(sessionId) {
        this.refresh();
        return attemptOf(this.groups, sessionId);
    }

    waives(wtPath) {
        this.refresh();
        return waivesJanitor(this.groups, wtPath);
    }

    /** Record a group as it is started. `attempts` carry the ids known so far. */
    create({ name, cwd, prompt, base, test, attempts }) {
        const now = this._stamp();
        const g = clean({
            id: randomUUID(), name, cwd, prompt, base, test,
            createdAt: now, updatedAt: now, keptId: null, keptAt: null,
            attempts: (attempts || []).map((a, i) => ({ ...a, index: a.index || i + 1 })),
        });
        this.groups.push(g);
        this._dirty.add(g.id);
        this.save();
        return clean(g);
    }

    /** Add an attempt that started after the group was recorded. */
    addAttempt(groupId, attempt) {
        const g = this.groups.find(x => x.id === groupId);
        if (!g) return null;
        g.attempts.push(cleanAttempt(attempt, g.attempts.length));
        g.attempts.sort((a, b) => a.index - b.index);
        this._touch(g);
        return clean(g);
    }

    /**
     * A runtime that names its own sessions (Codex) was started under a
     * placeholder. Follow it to the id it chose, so the row the rail draws is
     * grouped under the id the rail has.
     */
    setSessionId(from, to) {
        if (!from || !to || from === to) return false;
        for (const g of this.groups) {
            const a = g.attempts.find(x => x.sessionId === from);
            if (!a) continue;
            a.sessionId = to;
            if (g.keptId === from) g.keptId = to;
            this._touch(g);
            return true;
        }
        return false;
    }

    /** Drop one attempt that never started. A group left with none goes too. */
    dropAttempt(groupId, sessionId) {
        const g = this.groups.find(x => x.id === groupId);
        if (!g) return false;
        g.attempts = g.attempts.filter(a => a.sessionId !== sessionId);
        if (g.keptId === sessionId) { g.keptId = null; g.keptAt = null; }
        if (!g.attempts.length) return this.remove(groupId);
        // Numbered again, so "2 of 2" never reads "3 of 2". The worktree keeps
        // the name it was made with; the row shows that separately.
        g.attempts.forEach((a, i) => { a.index = i + 1; });
        this._touch(g);
        return true;
    }

    /**
     * Record the decision. Returns the plan (see keepPlan) and the group as it
     * now is; the route does the archiving. Keeping again changes the decision.
     */
    keep(groupId, keepId) {
        this.refresh();
        const g = this.groups.find(x => x.id === groupId);
        if (!g) throw Object.assign(new Error('no such attempt group'), { code: 'not-found' });
        const plan = keepPlan(g, keepId);
        g.keptId = keepId;
        g.keptAt = Date.now();
        this._touch(g);
        return { plan, group: clean(g) };
    }

    remove(groupId) {
        const at = this.groups.findIndex(x => x.id === groupId);
        if (at < 0) return false;
        this.groups.splice(at, 1);
        this._removed.add(groupId);
        this._dirty.delete(groupId);
        this.save();
        return true;
    }

    /** A session deleted on purpose leaves its group; an emptied group goes. */
    forget(sessionId) {
        const g = this.groups.find(x => x.attempts.some(a => a.sessionId === sessionId));
        return g ? this.dropAttempt(g.id, sessionId) : false;
    }

    /**
     * Drop groups none of whose sessions exist any more, sparing new ones,
     * which may belong to another bridge whose sessions have not been written.
     */
    prune(liveIds, freshMs = FRESH_MS) {
        this.refresh();
        const cutoff = Date.now() - freshMs;
        let changed = false;
        for (const g of [...this.groups]) {
            if (g.createdAt > cutoff) continue;
            if (g.attempts.some(a => liveIds.has(a.sessionId))) continue;
            this.remove(g.id);
            changed = true;
        }
        return changed;
    }
}

module.exports = {
    Attempts, STATE_FILE, MIN_ATTEMPTS, MAX_ATTEMPTS,
    labelFor, nameFor, attemptOf, keepPlan, waivesJanitor, clean,
};
