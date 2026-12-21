'use strict';

// Spend that outlives its transcript.
//
// Claude Code deletes transcripts older than `cleanupPeriodDays`, 30 by default,
// and bridge/spend-index.js reads everything out of them, so a 90-day range
// quietly lost its oldest two months. This is the one part of the spend figures
// that cannot be re-derived, so it is state rather than cache:
// STATE_DIR/spend-history.json.
//
// Decided:
//
// - **Closed days, per transcript file.** Each record is one file's `day|model`
//   buckets for days before today, with the session, project, runtime and test
//   flag it had. Totals per day, project, model and runtime are sums of these.
//   Freezing those sums directly was rejected: when only some of the files
//   behind a sum are gone it cannot say which part is missing, so it either
//   counts the survivors twice or drops the deleted ones.
//
// - **Read only for a file that is not there.** A live file always speaks for
//   itself. A rollout is keyed by its thread id, which survives Codex archiving
//   and compressing it. A Claude transcript is keyed by path, so one that moved
//   would be counted twice; a record is ignored when another file of the same
//   name, session and first line, live or frozen, has at least as many messages
//   in each of its buckets.
//
// - **Scoped to the transcript root it came from.** Every bridge shares
//   STATE_DIR, including a sandbox reading its own TGXCODE_PROJECTS_DIR, and its
//   records must not show up in anybody else's totals.
//
// - **Merge on write.** The file is re-read before writing and records are
//   unioned, keeping the larger count for each bucket, then written beside and
//   renamed. No lock: two bridges writing in the same instant can drop one's
//   additions, so each keeps everything it has merged and writes it again when
//   it finds the file without it. A file that does not parse is moved aside,
//   never written over, and one from a newer version is left alone.
//
// - **Numbers and paths only.** No titles and no text: what the transcript said
//   is gone with it, as its owner asked.
//
// Only server.js hands a SpendIndex one of these; a SpendIndex without one (every
// test of something else) writes nothing outside its cache.

const fs = require('fs');
const path = require('path');

const cfg = require('./config');
const { stampNow, writeAtomic } = require('./jsonfile');
const codex = require('./runtimes/codex/transcript');

const HISTORY_FILE = path.join(cfg.STATE_DIR, 'spend-history.json');
const VERSION = 1;
const FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'tokens', 'messages', 'costUsd', 'unpricedTokens'];
const META = ['root', 'sessionId', 'projectCwd', 'runtime', 'test', 'name', 'head', 'v'];

const configuredRoots = () => ({
    claude: cfg.PROJECTS_DIR,
    codex: cfg.CODEX_SESSIONS_DIR ? path.dirname(cfg.CODEX_SESSIONS_DIR) : null,
});

/** A transcript's key in the ledger. */
function keyOf(file) {
    const thread = codex.isRollout(file) ? codex.idFromName(file) : null;
    return thread ? `codex:${thread}` : file;
}

/** The buckets of days before `today` (YYYY-MM-DD), copied. */
function closedDays(buckets, today) {
    const out = {};
    for (const [key, b] of Object.entries(buckets || {})) {
        if (key.slice(0, 10) < today) out[key] = { ...b };
    }
    return out;
}

const more = (a, b) => (a.messages !== b.messages ? a.messages > b.messages : a.tokens > b.tokens);

/** Two accounts of one file. Neither argument is changed. */
function mergeRecord(a, b) {
    if (!a) return b;
    if (!b) return a;
    // A newer derivation of the buckets replaces an older one outright: union
    // would count a message under both keys if a model's name were read differently.
    if ((a.v || 0) !== (b.v || 0)) return (a.v || 0) > (b.v || 0) ? a : b;
    const newer = (b.seenAt || 0) >= (a.seenAt || 0) ? b : a;
    const days = { ...a.days };
    for (const [key, bucket] of Object.entries(b.days)) {
        if (!days[key] || more(bucket, days[key])) days[key] = bucket;
    }
    return { ...newer, days };
}

/** Equal in everything but when it was last seen. */
function sameRecord(a, b) {
    if (!a || !b) return a === b;
    if (META.some(k => a[k] !== b[k])) return false;
    const keys = Object.keys(a.days);
    return keys.length === Object.keys(b.days).length
        && keys.every(k => b.days[k] && FIELDS.every(f => a.days[k][f] === b.days[k][f]));
}

/** Does `buckets` hold at least every message `days` does, bucket for bucket? */
const covers = (buckets, days) => Object.entries(days)
    .every(([key, b]) => buckets[key] && buckets[key].messages >= b.messages);

const twinKey = (sessionId, name, head) => `${sessionId}\n${name}\n${head}`;

const usable = (r) => r && typeof r === 'object' && r.days && typeof r.days === 'object'
    && typeof r.sessionId === 'string' && typeof r.root === 'string';

class SpendHistory {
    constructor({ file = HISTORY_FILE, roots = configuredRoots() } = {}) {
        this.file = file;
        this.roots = roots;
        /** @type {Map<string, object>} everything seen on disk or frozen here */
        this._records = new Map();
        this._stamp = undefined;
        this._unsaved = false;
        this._readOnly = false;
    }

    /** Where a runtime's transcripts live, or null for one with no root here. */
    rootFor(runtime) {
        const name = runtime || 'claude';
        return Object.prototype.hasOwnProperty.call(this.roots, name) ? this.roots[name] : null;
    }

    /** What is on disk now, as a map; empty when there is nothing usable. */
    _readDisk() {
        let text;
        try { text = fs.readFileSync(this.file, 'utf8'); } catch (err) {
            // Unreadable is not absent: writing now would replace what is there.
            if (err.code !== 'ENOENT') this._readOnly = true;
            return new Map();
        }
        let data;
        try { data = JSON.parse(text); } catch { data = null; }
        if (!data || typeof data.files !== 'object' || !data.files) {
            const aside = `${this.file}.corrupt-${Date.now()}`;
            console.error(`[tgxcode] spend history does not parse; moved to ${aside}`);
            try { fs.renameSync(this.file, aside); } catch { this._readOnly = true; }
            return new Map();
        }
        if (data.version > VERSION) {
            this._readOnly = true;
            return new Map();
        }
        return new Map(Object.entries(data.files).filter(([, r]) => usable(r)));
    }

    _absorb(disk) {
        for (const [key, r] of disk) this._records.set(key, mergeRecord(this._records.get(key), r));
    }

    /** Take in the file if it changed since last looked. Returns what it held, or null. */
    _load() {
        const stamp = stampNow(this.file);
        if (stamp === this._stamp) return null;
        const disk = this._readDisk();
        this._absorb(disk);
        this._stamp = stampNow(this.file);
        return disk;
    }

    _save() {
        // Re-read just before writing, so what another bridge added is kept.
        this._absorb(this._readDisk());
        if (this._readOnly) return;
        try {
            writeAtomic(this.file, JSON.stringify({ version: VERSION, files: Object.fromEntries(this._records) }),
                { mode: 0o600 });
            this._stamp = stampNow(this.file);
            this._unsaved = false;
        } catch (err) {
            this._unsaved = true;
            console.error(`[tgxcode] could not save spend history: ${err.message}`);
        }
    }

    /** Merge `updates` (`[key, record]` pairs) in, and write if anything is new. */
    freeze(updates) {
        const disk = this._load();
        let dirty = this._unsaved;
        if (disk) {
            for (const [key, r] of this._records) {
                if (!sameRecord(disk.get(key), r)) dirty = true;
            }
        }
        for (const [key, r] of updates) {
            const before = this._records.get(key);
            const after = mergeRecord(before, r);
            if (!before || !sameRecord(before, after)) {
                this._records.set(key, after);
                dirty = true;
            }
        }
        if (dirty && this._records.size) this._save();
    }

    /**
     * The records to count: those of this bridge's roots whose transcript is not
     * among `live`, one for each file however often it moved.
     *
     * @param {Array<[string, object]>} live `[file, state]` for every transcript read
     * @returns {Array<[string, object]>} `[key, record]`
     */
    gone(live) {
        this._load();
        const present = new Set(live.map(([file]) => keyOf(file)));
        const twins = new Map();
        const add = (k, v) => (twins.get(k) || twins.set(k, []).get(k)).push(v);
        for (const [file, st] of live) {
            if (st.meta) add(twinKey(st.meta.sessionId, path.basename(file), st.head), { buckets: st.buckets });
        }
        const out = [];
        for (const [key, r] of this._records) {
            if (r.root !== this.rootFor(r.runtime) || present.has(key)) continue;
            out.push([key, r]);
            if (!key.startsWith('codex:')) add(twinKey(r.sessionId, r.name, r.head), { key, buckets: r.days });
        }
        return out.filter(([key, r]) => {
            if (key.startsWith('codex:')) return true;
            return !twins.get(twinKey(r.sessionId, r.name, r.head)).some(other => {
                if (other.key === key || !covers(other.buckets, r.days)) return false;
                // A live file always wins. Between two records that cover each
                // other, exactly one has to stay.
                return !other.key || !covers(r.days, other.buckets) || other.key < key;
            });
        });
    }
}

module.exports = { SpendHistory, HISTORY_FILE, keyOf, closedDays, mergeRecord, VERSION };
