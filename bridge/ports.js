'use strict';

// Finding a port nothing else wants, and holding it until the thing we started
// has actually taken it.
//
// Three tests, because on this machine one is not enough. Binding the port is
// the question actually being asked — can a child we are about to spawn bind
// this. But WSL runs with networkingMode=mirrored, so a server on the *Windows*
// side answers on 127.0.0.1 while holding no Linux socket at all; devservers.js
// already documents that asymmetry from the other direction. A bind test on its
// own would hand out a port that is visibly occupied from the browser, which is
// the most confusing possible failure. And a bind test plus a loopback probe
// still misses a listener bound to `::1` alone: measured here, bindable() on
// 0.0.0.0 succeeds and connecting to 127.0.0.1 fails, so the port reads as free
// while it is answering. The kernel's own listen table is what closes that, and
// it costs one `ss` sweep for a whole allocate() rather than one per port.
//
// The reservation is the second thing. (Asking whether a port is free takes an
// await, so a port is also marked as spoken for while it is being asked about:
// otherwise two calls made together both find it unreserved.) Seconds pass between the bind test closing
// its socket and the child calling bind() — bash reads ~/.bashrc, nvm resolves,
// npm starts — and two commands launched back to back would otherwise be handed
// the same port. A reservation covers that gap; observe() turns it into a hold
// with no expiry once the child is really listening, and release() frees it when
// the run ends.
//
// And the third — the reason this file grew — is that **free is not the same
// as unclaimed**. Ports were handed out first-fit from the bottom of the
// range, so every worktree of a project scanned from the same low port and
// whichever dev server restarted next took it. DevBrowser keys its tabs by port
// alone, so the name on the tab moved to a different worktree, and the run that
// moved orphaned the tab it used to own. Both halves of that were visible in
// titles.json: two ports carrying the same worktree's name, one of them dead.
// So allocate() takes `prefer` — ports this caller has a claim on, tried first,
// in order — and `avoid`, ports somebody else has a claim on, which are used
// only when the alternative is refusing to start. The claims themselves are not
// this file's business: runs.js knows about workspaces and tab titles, and
// passes down the conclusion.
//
// What *is* this file's business is remembering, because a claim has to survive
// the bridge that made it. remember()/rememberedPort() keep a key -> port map in
// STATE_DIR, deliberately in one file shared by the everyday instance and any
// development one: it is the only thing that stops two bridges homing onto the
// same port. It narrows that race rather than closing it — this only *binds*
// this process, and two bridges can still pick the same port in the same moment.
// The caller is expected to handle a fast non-zero exit by asking for another
// one; a lock file between processes is more machinery than a one-user machine
// earns.

const fs = require('fs');
const net = require('net');
const path = require('path');

const { PORT_DENYLIST, STATE_DIR } = require('./config');
const { isListening, heldPorts } = require('./devservers');
const { deleteBoth } = require('./legacy-env');

// Long enough for `bash -i` to read a slow .bashrc and for npm to get as far as
// binding, short enough that a run which died on the way up does not sit on a
// port for the rest of the day.
const RESERVE_MS = 90_000;

/** @type {Map<number, {owner: string, until: number}>} port -> who is holding it */
const reservations = new Map();

/** Ports some call in this process is asking "is it free?" about right now. */
const probing = new Set();

// ---------------------------------------------------------------------------
// Is it free?
// ---------------------------------------------------------------------------

/** Can a process bind this port right now? */
function bindable(port, host = '0.0.0.0') {
    return new Promise((resolve) => {
        const s = net.createServer();
        s.once('error', () => resolve(false));
        s.once('listening', () => s.close(() => resolve(true)));
        s.listen(port, host);
    });
}

/**
 * Is this port free for something we are about to start?
 *
 * Bind first and short-circuit on failure: a port already held by a Linux
 * process on the wildcard address is the common case and answers instantly,
 * where the connect probes would spend their whole timeout confirming it.
 *
 * `held` is one sweep of the kernel's listen table, from devservers.heldPorts().
 * allocate() takes it once and passes it to every check; a caller with no table
 * gets one of its own, which is correct but costs an `ss` per call.
 */
async function isFree(port, held = null) {
    if (!(await bindable(port))) return false;
    const table = held || await heldPorts();
    if (table.has(port)) return false;
    // Both families, because neither implies the other: mirrored networking
    // means a Windows-side server has no Linux socket to be in the table, and a
    // `::1` listener answers nothing on 127.0.0.1.
    const answering = await Promise.all([
        isListening(port, 200, '127.0.0.1'),
        isListening(port, 200, '::1'),
    ]);
    return !answering.some(Boolean);
}

function reservedNow(port, now) {
    const r = reservations.get(port);
    if (!r) return false;
    if (r.until && r.until <= now) { reservations.delete(port); return false; }
    return true;
}

/**
 * Run `decide` with `wanted` kept from every other allocation in this process.
 * False, without running it, if any of them is reserved or being asked about.
 *
 * The check and the mark happen with no await between them, which is the whole
 * point. `decide` has to record whatever it takes before it returns, so there is
 * no gap after the mark comes off either.
 */
async function holding(wanted, decide) {
    const now = Date.now();
    if (wanted.some(p => probing.has(p) || reservedNow(p, now))) return false;
    for (const p of wanted) probing.add(p);
    try {
        return await decide();
    } finally {
        for (const p of wanted) probing.delete(p);
    }
}

// ---------------------------------------------------------------------------
// Allocating
// ---------------------------------------------------------------------------

/**
 * The first port in `[lo, hi]` this caller can have, reserved for `owner`.
 *
 * `prefer` comes first, in the order given: a port this caller had last time is
 * worth more than the lowest free one, because a dev server that keeps its port
 * keeps its DevBrowser tab. Ports in `avoid` are somebody else's and are left
 * alone on the first pass through the range; the second pass takes one anyway,
 * because a claim on a port nothing is listening on should not stop a server
 * from starting. Neither list can override `skip` or the denylist.
 *
 * `skip` is for callers with a port they must never return whatever the socket
 * says — scripts/dev.js and the everyday instance's 45888.
 *
 * `probe` is `port -> Promise<boolean>`, "is it free", in place of isFree(). It
 * is for the tests of everything above, which would otherwise be asserting on
 * which ports this machine happens to have in use while they run.
 *
 * `denylist` defaults to the config one, which is the right answer for a dev
 * server: nothing declared in a project should come up on 3306 or on the port
 * this bridge is serving. A caller picking a port for something that is *not* a
 * project's dev server passes null — scripts/dev.js does, because the denylist
 * contains the bridge's own port and asking for that port explicitly is exactly
 * what `TGXCODE_PORT=45899 npm run dev` means.
 *
 * @returns {Promise<number|null>} null if the whole range is taken
 */
async function allocate(
    { lo, hi, skip = [], denylist = PORT_DENYLIST, prefer = [], avoid = null, probe = null },
    owner) {
    const forbidden = new Set(skip);
    const claimed = avoid instanceof Set ? avoid : new Set(avoid || []);
    // One sweep for the whole call. A port that comes up while we are scanning
    // is the reservation gap all over again, and nothing here can win that race
    // — the bind test is what catches it, and that is per-port.
    const held = probe ? null : await heldPorts();
    const free = probe || ((port) => isFree(port, held));

    const allowed = (port) => Number.isInteger(port) && port >= lo && port <= hi
        && !forbidden.has(port) && !(denylist && denylist.has(port));

    const take = (port) => holding([port], async () => {
        if (!(await free(port))) return false;
        reservations.set(port, { owner, until: Date.now() + RESERVE_MS });
        return true;
    });

    for (const port of prefer) {
        if (allowed(port) && await take(port)) return port;
    }
    // Leaving anybody else's alone on the first pass, then — having found
    // nothing — the whole range including theirs.
    for (const theirs of [false, true]) {
        for (let port = lo; port <= hi; port++) {
            if (!allowed(port)) continue;
            if (!theirs && claimed.has(port)) continue;
            if (await take(port)) return port;
        }
    }
    return null;
}

/**
 * The child is really listening now, so the reservation stops being a guess.
 *
 * Without this a long-lived dev server would come out of reservation after 90
 * seconds and the next allocate() would have to rediscover it by probing. It
 * would, but it would also race with a restart that has not rebound yet.
 */
function observe(port, owner) {
    const r = reservations.get(port);
    if (r && r.owner === owner) r.until = 0;
}

/** Give the port back. A reservation belonging to somebody else is left alone. */
function release(port, owner) {
    const r = reservations.get(port);
    if (r && r.owner === owner) reservations.delete(port);
}

/** What this bridge is currently holding — for /api/health and for debugging. */
function reserved() {
    const now = Date.now();
    return [...reservations.entries()]
        .filter(([port]) => reservedNow(port, now))
        .map(([port, r]) => ({ port, owner: r.owner, permanent: !r.until }));
}

// ---------------------------------------------------------------------------
// Remembering
// ---------------------------------------------------------------------------
// Which port a thing had last time, so it can have the same one again. Keys are
// the caller's to invent, with one convention: name the directory it is about —
// `dev:<path>`, `run:<path>:<command id>` — so a key belonging to a worktree
// that has since been deleted can be dropped rather than claiming a port for
// ever. Worktrees come and go here often enough that without that, a range of
// nineteen ports would be entirely claimed after nineteen of them.

const MEMORY_FILE = path.join(STATE_DIR, 'ports.json');
const MEMORY_VERSION = 1;

/** @type {Map<string, number>|null} loaded lazily — requiring this file must not touch state */
let memory = null;
/** Keys deleted here, so the merge below removes them rather than reading them back. */
const forgotten = new Set();
let saveTimer = null;

function readMemoryFile() {
    const out = new Map();
    let raw;
    try { raw = fs.readFileSync(MEMORY_FILE, 'utf8'); } catch { return out; }
    try {
        // Tolerate a BOM: this file is plain enough that somebody may edit it.
        const data = JSON.parse(raw.replace(/^﻿/, ''));
        if (data.version !== MEMORY_VERSION) return out;
        for (const [key, port] of Object.entries(data.ports || {})) {
            if (Number.isInteger(port) && port > 0 && port < 65536) out.set(key, port);
        }
    } catch (err) {
        console.error(`[tgxcode] ignoring unreadable ${MEMORY_FILE}: ${err.message}`);
    }
    return out;
}

/**
 * The directory a key is about, or null if it does not name one.
 *
 * Both callers put one in: `dev:<path>` for a bridge, `run:<path>:<command id>`
 * for a declared command. A path with a colon in it reads wrong here and its key
 * is dropped as stale, which costs one port hop and no correctness.
 */
function directoryOf(key) {
    const kind = key.indexOf(':');
    if (kind < 0) return null;
    const rest = key.slice(kind + 1);
    if (!rest.startsWith('/')) return null;
    const id = rest.lastIndexOf(':');
    return id < 0 ? rest : rest.slice(0, id);
}

/**
 * Forget keys naming a directory that is gone.
 *
 * Worktrees are made and deleted here constantly, and without this each dead one
 * goes on claiming its port for ever: a range of nineteen would be entirely
 * claimed after nineteen worktrees, at which point allocate() falls back to
 * handing out whatever is free and the stickiness has bought nothing.
 */
function prune(mem) {
    for (const key of [...mem.keys()]) {
        const dir = directoryOf(key);
        if (!dir || fs.existsSync(dir)) continue;
        mem.delete(key);
        forgotten.add(key);
    }
    if (forgotten.size) saveMemory();
}

function loadMemory() {
    if (!memory) {
        memory = readMemoryFile();
        prune(memory);
    }
    return memory;
}

/**
 * Debounced atomic write, merging over whatever is on disk.
 *
 * The merge is the point: this file is shared with the other bridge deliberately,
 * and a straight overwrite would drop its keys — leaving both instances free to
 * pick the same port again, which is the thing the memory exists to stop.
 */
function saveMemory() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
        saveTimer = null;
        writeMemory();
    }, 400);
    saveTimer.unref();
}

function writeMemory() {
    try {
        const merged = readMemoryFile();
        for (const [key, port] of loadMemory()) merged.set(key, port);
        for (const key of forgotten) merged.delete(key);
        forgotten.clear();
        fs.mkdirSync(STATE_DIR, { recursive: true });
        const tmp = MEMORY_FILE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify({
            version: MEMORY_VERSION,
            ports: Object.fromEntries(merged),
        }, null, 2));
        fs.renameSync(tmp, MEMORY_FILE);
    } catch (err) {
        console.error(`[tgxcode] could not save ports: ${err.message}`);
    }
}

/** The port this key had last time, or null. */
function rememberedPort(key) {
    const port = key ? loadMemory().get(key) : undefined;
    return port === undefined ? null : port;
}

/** This key has this port now. */
function remember(key, port) {
    if (!key || !Number.isInteger(port)) return;
    const mem = loadMemory();
    forgotten.delete(key);
    if (mem.get(key) === port) return;
    mem.set(key, port);
    saveMemory();
}

/** Forget a key — its command is gone, or its workspace is. */
function forgetKey(key) {
    if (!key || !loadMemory().delete(key)) return;
    forgotten.add(key);
    saveMemory();
}

/**
 * Every remembered key and its port, for a caller building an avoid set.
 *
 * Re-read from disk rather than served from memory alone: the other bridge
 * writes here too, and a claim it made a minute ago is exactly the one worth
 * respecting.
 */
function claims() {
    const disk = readMemoryFile();
    for (const [key, port] of loadMemory()) disk.set(key, port);
    for (const key of forgotten) disk.delete(key);
    return disk;
}

// ---------------------------------------------------------------------------
// A block of ports for a worktree
// ---------------------------------------------------------------------------
//
// A worktree made by this app gets ten consecutive ports of its own, handed to
// its setup command, its project commands, its terminals and its session as
// TGXCODE_WORKTREE_PORT (the first) and TGXCODE_WORKTREE_PORT_COUNT. Two
// worktrees of one project can then each run the dev server, a database and a
// test server without either finding the other's ports taken — the thing
// Conductor's CONDUCTOR_PORT block is for.
//
// What it decided:
//
//   * **21000–22999, ten at a time, aligned.** Below Linux's ephemeral range
//     (32768+), where an outgoing connection can take a port for a few seconds
//     and make a block look free when it is not, and well clear of the ports
//     dev servers default to. Aligned so a block reads as one number in a chip.
//   * **Never this app's own ports, whatever range is asked for.** 45888 is the
//     everyday bridge and 45899–45918 the development ones. RESERVED is checked
//     in allocateBlock() itself, not left to the default range, because the
//     lesson of TGXCODE_PORT is that "nobody would pass that" is how the user's
//     port got bound. The denylist (databases, the bridge's own port) too.
//   * **Remembered in ports.json as an ordinary key,** `wtblock:<path>` -> the
//     first port. The file is shared with the other bridge and an older one
//     keeps every key it does not understand, and directoryOf() already reads
//     the path out of it — so prune() releases a block whose worktree is gone,
//     in this bridge or an old one, without knowing what a block is.
//   * **Stable once given.** A block is not re-probed when it is looked up: the
//     worktree's own dev server is exactly what will be holding it.
//   * **Never TGXCODE_PORT.** That name is the bridge's own, and a child that
//     inherited it once bound the user's port. workTreeEnv() strips any
//     TGXCODE_WORKTREE_PORT a child would inherit from this process for the same
//     reason, and sets it only from the block of the child's own directory.

const BLOCK_KEY = 'wtblock:';
const BLOCK_SIZE = 10;
const BLOCK_RANGE = [21000, 22999];
/** This app's own ports. No block may contain one, whatever range is asked. */
const RESERVED = new Set([45888]);
for (let p = 45899; p <= 45918; p++) RESERVED.add(p);

const blockKeyOf = (dir) => `${BLOCK_KEY}${path.resolve(dir)}`;

/** Every block on record, from both bridges: `[{dir, base, count}]`. */
function blocks() {
    const out = [];
    for (const [key, base] of claims()) {
        if (!key.startsWith(BLOCK_KEY)) continue;
        out.push({ dir: key.slice(BLOCK_KEY.length), base, count: BLOCK_SIZE });
    }
    return out;
}

/** Every port inside a block, for a caller building an avoid set. */
function blockPorts() {
    const out = new Set();
    for (const b of blocks()) for (let i = 0; i < b.count; i++) out.add(b.base + i);
    return out;
}

/**
 * The block of the worktree `dir` is in, or null. Never allocates. Longest
 * match wins, so a worktree nested under the main checkout's directory is its
 * own and not the checkout's.
 */
function blockFor(dir) {
    if (!dir) return null;
    const want = path.resolve(String(dir));
    let best = null;
    for (const b of blocks()) {
        if (want !== b.dir && !want.startsWith(b.dir + path.sep)) continue;
        if (!best || b.dir.length > best.dir.length) best = b;
    }
    return best;
}

/** The last block allocation asked for, settled or not. See allocateBlock(). */
let blockQueue = Promise.resolve();

/**
 * Give the worktree at `dir` a block, or return the one it has.
 *
 * `lo`/`hi`/`size` are for tests, and so is `probe`, as in allocate(). A block is
 * taken only when every port in it is allowed, unclaimed — not in somebody's
 * remembered port, not in another block — and free by isFree() right now.
 *
 * One at a time within this process. What a block is checked against is the
 * memory, which is written only after the probing, so two worktrees prepared
 * together would both read it without the other's block in it; and two calls for
 * one directory would each give it a different one.
 *
 * @returns {Promise<{dir, base, count}|null>} null if the range is exhausted
 */
function allocateBlock(dir, opts) {
    const next = blockQueue.then(() => pickBlock(dir, opts));
    blockQueue = next.catch(() => {});
    return next;
}

async function pickBlock(dir, { lo = BLOCK_RANGE[0], hi = BLOCK_RANGE[1], size = BLOCK_SIZE,
    denylist = PORT_DENYLIST, probe = null } = {}) {
    const key = blockKeyOf(dir);
    const had = rememberedPort(key);
    if (had != null) return { dir: path.resolve(dir), base: had, count: BLOCK_SIZE };

    const held = probe ? null : await heldPorts();
    const free = probe || ((port) => isFree(port, held));
    const claimed = new Set(blockPorts());
    for (const [k, port] of claims()) if (!k.startsWith(BLOCK_KEY)) claimed.add(port);
    const start = Math.ceil(lo / size) * size;
    for (let base = start; base + size - 1 <= hi; base += size) {
        const wanted = Array.from({ length: size }, (_, i) => base + i);
        if (wanted.some(p => RESERVED.has(p) || (denylist && denylist.has(p)) || claimed.has(p))) {
            continue;
        }
        // Held as a whole, so an allocate() over an overlapping range cannot take
        // one of these while the others are still being asked about.
        const taken = await holding(wanted, async () => {
            for (const p of wanted) if (!(await free(p))) return false;
            remember(key, base);
            flushMemory();
            return true;
        });
        if (taken) return { dir: path.resolve(dir), base, count: size };
    }
    return null;
}

/** Give a worktree's block back — its worktree has been removed. */
function releaseBlock(dir) {
    if (!dir) return;
    forgetKey(blockKeyOf(dir));
    flushMemory();
}

/**
 * Put the worktree port variables on a child's environment, from the block of
 * the directory it runs in — and take away any it inherited from this process.
 * Called wherever TGXCODE_PORT is stripped, after that.
 */
function worktreeEnv(env, cwd = null) {
    deleteBoth(env, 'WORKTREE_PORT');
    deleteBoth(env, 'WORKTREE_PORT_COUNT');
    let b = null;
    try { b = cwd ? blockFor(cwd) : null; } catch { b = null; }
    if (b) {
        env.TGXCODE_WORKTREE_PORT = String(b.base);
        env.TGXCODE_WORKTREE_PORT_COUNT = String(b.count);
    }
    return env;
}

/**
 * Write the memory now rather than in 400 ms. A block is the one claim another
 * bridge must see at once: two worktrees made a second apart, one from each
 * instance, would otherwise be handed the same block.
 */
function flushMemory() {
    if (!saveTimer) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    writeMemory();
}

module.exports = {
    isFree, bindable, allocate, observe, release, reserved, RESERVE_MS,
    rememberedPort, remember, forgetKey, claims, MEMORY_FILE,
    allocateBlock, releaseBlock, blockFor, blocks, blockPorts, worktreeEnv,
    BLOCK_SIZE, BLOCK_RANGE, RESERVED,
};
