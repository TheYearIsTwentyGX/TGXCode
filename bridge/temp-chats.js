'use strict';

// Temporary chats: a question asked without giving it a workspace, in a
// conversation that deletes itself.
//
// A chat runs in an empty directory of its own, `STATE_DIR/temp-chats/<id>/`, and
// is an ordinary session in every other way. What makes it temporary is the
// record beside that directory, `<id>.json`, and this module acting on it.
//
// **One file per chat, not a section of flags.json.** Every bridge shares that
// file, and one running older code rewrites it without the keys it does not
// know — which here would quietly make a temporary chat permanent.
//
// **When one goes.** `expiry: 'leave'` is deleted once no client follows it.
// `expiry: 'timer'` is deleted `minutes` after its clock: `reply` counts from the
// end of the last turn whoever is looking, `away` from the later of that and the
// last time a client had it open, and does not run while one has. See expiresAt.
// The clock is here and not in the page, so a closed window changes nothing.
//
// **Leaving is an absence that lasts.** A page switching conversations, or
// re-reading the one it is on, drops the follow for a moment; Ctrl+R and a
// network blip drop the whole connection. GRACE_MS says how long each is given.
// After a bridge starts, a chat nobody has come back to is kept for BOOT_GRACE_MS,
// so that the windows it lost can.
//
// **A running turn.** A timer never fires during one, nor while an ask, a queued
// message or background work is outstanding. Leaving is different: it is the
// instruction to delete, so the turn is stopped, its process waited for, and
// only then is anything unlinked. A process somebody else holds (a terminal) is
// not ours to stop, so neither rule touches the chat until it lets go.
//
// **What may be deleted.** Only a session with a record here *and* a transcript
// filed under the directory Claude derives from that chat's own path (`owns`).
// Paths are rebuilt from the id, which must be a UUID, and checked to be direct
// children of TEMP_CHATS_DIR or PROJECTS_DIR just before each removal.
//
// **Deleting is finished later.** `deleting` is written before the first unlink
// and the record outlives the files by SETTLE_MS, hiding the session meanwhile,
// so that a crash halfway is resumed and a transcript an exiting `claude` writes
// back is removed again.
//
// **Which bridge.** The one on the port that started it. The everyday bridge also
// takes a chat whose owner has not acted ORPHAN_MS past its deadline; a dev
// bridge never touches another bridge's.

const fs = require('fs');
const path = require('path');

const cfg = require('./config');

const MIN_MINUTES = 1;
const MAX_MINUTES = 7 * 24 * 60;
const EXPIRIES = ['leave', 'timer'];
const CLOCKS = ['reply', 'away'];

const GRACE_MS = { switch: 3_000, drop: 30_000 };
const BOOT_GRACE_MS = 60_000;
/** A chat no client has opened yet. */
const UNOPENED_MS = 120_000;
/** How long a poll that says it is a viewer counts as having the chat open. */
const POLL_MS = 30_000;
const ORPHAN_MS = 60 * 60_000;
/** How long a deleted chat's record is kept, watching for its files coming back. */
const SETTLE_MS = 60_000;
/** How often `lastSeenAt` is written while a chat is open, for a bridge that is killed. */
const SEEN_MS = 60_000;
const EXIT_WAIT_MS = 4_000;

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const validMinutes = (v) => Number.isInteger(v) && v >= MIN_MINUTES && v <= MAX_MINUTES;

/**
 * What a start asked for, over the defaults in Settings.
 *
 * @returns {{expiry, minutes, clock}|string} or a sentence saying what is wrong
 */
function resolveOptions(asked, defaults) {
    if (!asked || typeof asked !== 'object' || Array.isArray(asked)) {
        return 'temp must be an object {expiry?, minutes?, clock?}';
    }
    const out = {
        expiry: asked.expiry ?? defaults.expiry,
        minutes: asked.minutes ?? defaults.minutes,
        clock: asked.clock ?? defaults.clock,
    };
    if (!EXPIRIES.includes(out.expiry)) return "temp.expiry must be 'leave' or 'timer'";
    if (!validMinutes(out.minutes)) return `temp.minutes must be a whole number from ${MIN_MINUTES} to ${MAX_MINUTES}`;
    if (!CLOCKS.includes(out.clock)) return "temp.clock must be 'reply' or 'away'";
    return out;
}

/** When a timer runs out, or null while it is not running. */
function expiresAt(rec, { present, working }) {
    if (rec.expiry !== 'timer' || working) return null;
    if (rec.clock === 'reply') return rec.lastReplyAt + rec.minutes * 60_000;
    return present ? null : Math.max(rec.lastSeenAt, rec.lastReplyAt) + rec.minutes * 60_000;
}

/** A record as read off disk, or null when it is not one. */
function cleanRecord(v, id) {
    if (!v || typeof v !== 'object' || v.id !== id || !ID_RE.test(id)) return null;
    if (!EXPIRIES.includes(v.expiry) || !CLOCKS.includes(v.clock) || !validMinutes(v.minutes)) return null;
    for (const k of ['port', 'createdAt', 'lastSeenAt', 'lastReplyAt']) if (!Number.isFinite(v[k])) return null;
    return v;
}

/** Is `p` strictly inside the directory temporary chats live in? */
function isTempChatPath(p) {
    return !!p && path.resolve(p).startsWith(cfg.TEMP_CHATS_DIR + path.sep);
}

/** The name Claude Code files a directory's transcripts under. */
const slugOf = (dir) => dir.replace(/[^a-zA-Z0-9]/g, '-');

/** Remove `name` from `root`, only if that is a direct child. */
function removeChild(root, name) {
    const target = path.resolve(root, name);
    if (path.dirname(target) !== path.resolve(root)) return false;
    fs.rmSync(target, { recursive: true, force: true });
    return true;
}

class TempChats {
    /**
     * @param {object} deps
     * @param {(id: string) => boolean} deps.isFollowed a client has it open
     * @param {(id: string) => boolean} deps.isWorking a turn, an ask, a queue or background work
     * @param {(id: string) => boolean} deps.isElsewhere a process this bridge does not hold
     * @param {(id: string) => object|null} deps.runnerOf its runner, whose `proc` is waited on
     * @param {(id: string) => number} deps.lastActivity its transcript's last entry, epoch ms, or 0
     * @param {(id: string) => string[]} deps.transcripts the files the index has for it
     * @param {(id: string, reason: string|null) => Promise<object|null>} deps.deleteSession
     * @param {() => void} deps.changed something a list shows has moved
     */
    constructor(deps, { now = Date.now, port = cfg.PORT, everyday = !cfg.IS_DEV } = {}) {
        Object.assign(this, deps);
        this.now = now;
        this.port = port;
        this.everyday = everyday;
        this.bootedAt = now();
        /** @type {Map<string, object>} id → record */
        this.records = new Map();
        /** id → {present, working, graceUntil, heldUntil, pollUntil, savedSeenAt, busy} */
        this.live = new Map();
        this._dirStamp = null;
        this._checkedAt = 0;
        this.refresh(true);
    }

    // -- the records --------------------------------------------------------

    /** Pick up records other bridges wrote. One stat a second at most. */
    refresh(force = false) {
        const now = this.now();
        if (!force && now - this._checkedAt < 1000) return;
        this._checkedAt = now;
        let stamp = null;
        try { stamp = fs.statSync(cfg.TEMP_CHATS_DIR).mtimeMs; } catch { /* none yet */ }
        if (stamp === this._dirStamp) return;
        this._dirStamp = stamp;
        let names = [];
        try { names = fs.readdirSync(cfg.TEMP_CHATS_DIR); } catch { /* none yet */ }
        const seen = new Set();
        for (const name of names) {
            if (!name.endsWith('.json')) continue;
            const id = name.slice(0, -'.json'.length);
            let rec = null;
            try { rec = cleanRecord(JSON.parse(fs.readFileSync(this._file(id), 'utf8')), id); } catch { /* not one */ }
            if (!rec) continue;
            seen.add(id);
            // Ours are newer in memory than on disk.
            const mine = this.records.get(id);
            if (!mine || mine.port !== this.port) this.records.set(id, rec);
        }
        for (const id of this.records.keys()) {
            if (!seen.has(id)) { this.records.delete(id); this.live.delete(id); }
        }
    }

    _file(id) { return path.join(cfg.TEMP_CHATS_DIR, `${id}.json`); }

    _save(rec) {
        const file = this._file(rec.id);
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(rec));
        fs.renameSync(tmp, file);
    }

    _live(id) {
        let l = this.live.get(id);
        if (!l) {
            l = { present: false, working: false, pollUntil: 0, savedSeenAt: 0, busy: false,
                graceUntil: 0, heldUntil: this.bootedAt + BOOT_GRACE_MS };
            this.live.set(id, l);
        }
        return l;
    }

    /** Make the chat's directory and its record. Returns the directory. */
    create(id, options, { test = false } = {}) {
        if (!ID_RE.test(id)) throw new Error('a temporary chat needs a session id');
        const dir = path.join(cfg.TEMP_CHATS_DIR, id);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const now = this.now();
        const rec = { id, port: this.port, test: !!test, ...options,
            createdAt: now, lastSeenAt: now, lastReplyAt: now };
        this._save(rec);
        this.records.set(id, rec);
        Object.assign(this._live(id), { graceUntil: now + UNOPENED_MS, heldUntil: 0 });
        return dir;
    }

    /** A start that failed: nothing was said, so nothing is kept. */
    abandon(id) {
        if (!this.records.has(id)) return;
        this._removeFiles(id);
        this._forget(id);
    }

    has(id) { this.refresh(); return this.records.has(id); }

    /** Being deleted, or deleted and not yet forgotten: in no list, and takes no message. */
    isDeleting(id) {
        this.refresh();
        const rec = this.records.get(id);
        return !!rec && !!rec.deleting;
    }

    /** `{expiry, minutes, clock, expiresAt}` for a session's summary, or null. */
    forSummary(id) {
        this.refresh();
        const rec = this.records.get(id);
        if (!rec) return null;
        return { expiry: rec.expiry, minutes: rec.minutes, clock: rec.clock, expiresAt: this._deadline(rec) };
    }

    _present(id) {
        const l = this._live(id);
        return this.isFollowed(id) || l.pollUntil > this.now();
    }

    _deadline(rec) {
        return expiresAt(rec, { present: this._present(rec.id), working: this.isWorking(rec.id) });
    }

    // -- presence -----------------------------------------------------------

    /**
     * Who is following what has changed. `how` is `'switch'` for a client that
     * said so and `'drop'` for a connection that went, which is given longer.
     */
    presence(how) {
        let moved = false;
        for (const rec of this.records.values()) if (this._notePresence(rec, how)) moved = true;
        if (moved) this.changed();
    }

    _notePresence(rec, how) {
        const l = this._live(rec.id);
        const now = this.now();
        const present = this._present(rec.id);
        if (present === l.present) return false;
        l.present = present;
        if (rec.port !== this.port) return true;
        rec.lastSeenAt = now;
        // Somebody has come back to it since this bridge started, so a leaving
        // from here on is a real one.
        l.heldUntil = 0;
        if (!present) l.graceUntil = now + (GRACE_MS[how] || 0);
        this._trySave(rec);
        return true;
    }

    /** A polling client read this chat. */
    polled(id) {
        const rec = this.records.get(id);
        if (!rec) return;
        this._live(id).pollUntil = this.now() + POLL_MS;
        if (this._notePresence(rec, 'switch')) this.changed();
    }

    /** A turn ended. */
    replied(id) {
        const rec = this.records.get(id);
        if (!rec || rec.port !== this.port) return;
        rec.lastReplyAt = this.now();
        this._trySave(rec);
    }

    _trySave(rec) {
        if (rec.port !== this.port) return;
        try { this._save(rec); this._live(rec.id).savedSeenAt = this.now(); } catch (err) {
            console.error(`[tgxcode] could not save a temporary chat: ${err.message}`);
        }
    }

    // -- the clock ----------------------------------------------------------

    /** Delete what is due. Once a second; costs nothing with no chats. */
    async tick() {
        this.refresh();
        const now = this.now();
        let moved = false;
        for (const rec of [...this.records.values()]) {
            const l = this._live(rec.id);
            if (l.busy) continue;
            if (rec.deleting) {
                if (this._mine(rec, rec.deletedAt || now)) await this._finish(rec);
                continue;
            }
            // A poll's lease running out is the only leaving nobody tells us about.
            if (this._notePresence(rec, 'poll')) moved = true;
            const working = this.isWorking(rec.id);
            if (working !== l.working) {
                l.working = working;
                moved = true;
                if (!working) this.replied(rec.id);
            }
            if (l.present && rec.port === this.port && now - l.savedSeenAt >= SEEN_MS) {
                rec.lastSeenAt = now;
                this._trySave(rec);
            }
            // A turn that ended while no bridge was watching.
            if (!l.caughtUp && !working) {
                l.caughtUp = true;
                const at = this.lastActivity(rec.id);
                if (at > rec.lastReplyAt && at <= now) { rec.lastReplyAt = at; this._trySave(rec); }
            }
            const due = this._dueAt(rec, l, working);
            if (due === null || now < due || !this._mine(rec, due)) continue;
            await this.remove(rec.id, rec.expiry === 'leave' ? 'left' : 'expired');
        }
        if (moved) this.changed();
    }

    /** When this chat is to be deleted, or null while it is not. */
    _dueAt(rec, l, working) {
        if (this.isElsewhere(rec.id)) return null;
        const at = rec.expiry === 'leave' ? (l.present ? null : l.graceUntil)
            : expiresAt(rec, { present: l.present, working });
        return at === null ? null : Math.max(at, l.heldUntil);
    }

    _mine(rec, due) {
        if (rec.port === this.port) return true;
        // Another bridge's turn shows as a process elsewhere, which _dueAt refused.
        return this.everyday && this.now() >= due + ORPHAN_MS;
    }

    // -- deleting -----------------------------------------------------------

    /**
     * Is this session's transcript the one this chat's directory produced?
     *
     * The record alone is not enough to delete on: it is a file anybody could
     * have copied or misnamed. A session with no transcript yet passes, having
     * nothing to lose. One that wandered into another directory still has its
     * first file here, which is why any one of its files is enough.
     */
    owns(id) {
        const files = this.transcripts(id);
        if (!files.length) return true;
        const homes = this._projectDirs(id);
        return files.some(f => homes.includes(path.dirname(path.resolve(f))));
    }

    /** Where Claude Code files this chat, by both spellings of its path. */
    _projectDirs(id) {
        let real = cfg.TEMP_CHATS_DIR;
        try { real = fs.realpathSync(real); } catch { /* not made yet */ }
        return [...new Set([cfg.TEMP_CHATS_DIR, real])]
            .map(root => path.join(path.resolve(cfg.PROJECTS_DIR), slugOf(path.join(root, id))));
    }

    /**
     * Delete a chat: stop its process, wait for it, then its transcript and its
     * directories. `reason` is `'left'`, `'expired'`, or null for a person's Delete.
     *
     * @returns {Promise<object|null>} what deleteSession returned
     */
    async remove(id, reason = null) {
        const rec = this.records.get(id);
        if (!rec || !ID_RE.test(id)) return null;
        const l = this._live(id);
        if (l.busy) return null;
        if (!this.owns(id)) {
            console.error(`[tgxcode] not deleting ${id}: its transcript is not a temporary chat's`);
            try { removeChild(cfg.TEMP_CHATS_DIR, `${id}.json`); } catch { /* still refused next time */ }
            this._forget(id);
            return null;
        }
        l.busy = true;
        try {
            rec.deleting = reason || 'deleted';
            rec.deletedAt = this.now();
            this._save(rec);
            const runner = this.runnerOf(id);
            const out = await this.deleteSession(id, reason, async () => {
                // The process is only signalled by then. Unlinking before it has
                // gone lets it write the transcript back.
                const end = Date.now() + EXIT_WAIT_MS;
                while (runner && runner.proc && Date.now() < end) await new Promise(r => setTimeout(r, 50));
            });
            this._removeFiles(id);
            return out;
        } catch (err) {
            console.error(`[tgxcode] could not delete temporary chat ${id}: ${err.message}`);
            return null;
        } finally {
            l.busy = false;
        }
    }

    /** A later pass over a deleted chat: again if it came back, forgotten if it stayed away. */
    async _finish(rec) {
        const now = this.now();
        const l = this._live(rec.id);
        if (now - (l.finishedAt || 0) < 5_000) return;
        l.finishedAt = now;
        if (this.transcripts(rec.id).length || this.runnerOf(rec.id)) {
            await this.remove(rec.id, rec.deleting === 'deleted' ? null : rec.deleting);
            return;
        }
        this._removeFiles(rec.id);
        if (now - (rec.deletedAt || 0) < SETTLE_MS) return;
        try { removeChild(cfg.TEMP_CHATS_DIR, `${rec.id}.json`); } catch { return; }
        this._forget(rec.id);
    }

    /** The chat's own directory, and the one Claude Code kept for it. */
    _removeFiles(id) {
        if (!ID_RE.test(id)) return;
        for (const dir of this._projectDirs(id)) {
            try { removeChild(cfg.PROJECTS_DIR, path.basename(dir)); } catch (err) {
                console.error(`[tgxcode] temporary chat ${id}: ${err.message}`);
            }
        }
        try { removeChild(cfg.TEMP_CHATS_DIR, id); } catch (err) {
            console.error(`[tgxcode] temporary chat ${id}: ${err.message}`);
        }
        const rec = this.records.get(id);
        if (rec && !rec.deleting) {
            try { removeChild(cfg.TEMP_CHATS_DIR, `${id}.json`); } catch { /* read again next start */ }
        }
    }

    _forget(id) {
        this.records.delete(id);
        this.live.delete(id);
    }
}

module.exports = {
    TempChats, resolveOptions, expiresAt, isTempChatPath, slugOf, validMinutes,
    EXPIRIES, CLOCKS, MIN_MINUTES, MAX_MINUTES,
    GRACE_MS, BOOT_GRACE_MS, UNOPENED_MS, POLL_MS, ORPHAN_MS, SETTLE_MS,
};
