'use strict';

// Spend that outlives its transcript. Claude Code deletes transcripts after
// `cleanupPeriodDays` (30 by default); the analytics board offers 90.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-spend-history-'));
process.on('exit', () => {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* going away anyway */ }
});
// Before the require: the paths are resolved at load.
process.env.XDG_DATA_HOME = path.join(TMP, 'data');
process.env.XDG_CACHE_HOME = path.join(TMP, 'cache');
process.env.TGXCODE_PROJECTS_DIR = path.join(TMP, 'projects');
process.env.CODEX_HOME = path.join(TMP, 'codex');

const { SpendIndex, rollup, dayOf } = require('../bridge/spend-index');
const { SpendHistory, keyOf, HISTORY_FILE } = require('../bridge/spend-history');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

const PROJECTS = process.env.TGXCODE_PROJECTS_DIR;
const NOW = new Date(2026, 10, 30, 15).getTime();
const at = (y, m, d) => new Date(y, m - 1, d, 12).toISOString();
const msg = (id, output, ts, model = 'claude-opus-5-5') => ({
    type: 'assistant', timestamp: ts,
    message: { id, model, role: 'assistant', usage: { input_tokens: 0, output_tokens: output }, content: [] },
});
const jsonl = (rows) => rows.map(r => JSON.stringify(r)).join('\n') + '\n';

/**
 * A world of transcripts: a stand-in for the session index over real files, and
 * spend indexes over it sharing one history file, as bridges do.
 */
function world(name) {
    const root = path.join(TMP, name);
    const historyFile = path.join(root, 'spend-history.json');
    const files = new Map();    // file -> sessionId
    const sessions = new Map();
    const tests = new Set();
    const index = {
        byFile: new Map(), sessions,
        flags: { isTest: (id) => tests.has(id) },
        summary: () => null,
    };
    let caches = 0;
    const w = {
        historyFile, index, tests,
        /** A session's transcript in one project directory. */
        write(id, rows, { dir = '-home-u-app', cwd = '/home/u/app', sub = null } = {}) {
            const file = sub
                ? path.join(PROJECTS, name, dir, id, 'subagents', `${sub}.jsonl`)
                : path.join(PROJECTS, name, dir, `${id}.jsonl`);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, jsonl(rows));
            if (!sub) {
                files.set(file, id);
                index.byFile.set(file, { file });
                sessions.set(id, { meta: { sessionId: id, projectCwd: cwd, cwd } });
            }
            return file;
        },
        /** What cleanup, or the trash button, leaves behind. */
        remove(file) {
            fs.rmSync(file);
            index.byFile.delete(file);
            const id = files.get(file);
            files.delete(file);
            if (id && ![...files.values()].includes(id)) sessions.delete(id);
        },
        bridge(cache = `cache-${++caches}`) {
            return new SpendIndex({
                cacheFile: path.join(root, `${cache}.json`),
                history: new SpendHistory({ file: historyFile }),
            });
        },
        stored: () => JSON.parse(fs.readFileSync(historyFile, 'utf8')).files,
    };
    return w;
}

const roll = (spend, index, opts = {}) =>
    rollup(spend.entries(index, opts), { days: 90, now: NOW });

async function survives() {
    const w = world('survives');
    const old = w.write('old', [msg('o1', 1000, at(2026, 10, 2))], { cwd: '/home/u/gone' });
    w.write('recent', [msg('r1', 500, at(2026, 11, 20))]);
    const spend = w.bridge();
    await spend.refresh(w.index);
    const before = roll(spend, w.index);
    assert.strictEqual(before.totals.output, 1500);
    assert.strictEqual(before.frozen, null, 'nothing is frozen while every file is there');

    w.remove(old);
    await spend.refresh(w.index);
    const after = roll(spend, w.index);
    assert.strictEqual(after.totals.output, 1500, 'the deleted transcript’s tokens are still counted');
    assert.strictEqual(after.totals.costUsd, before.totals.costUsd);
    assert.strictEqual(after.allTime.output, 1500);
    assert.deepStrictEqual(after.models, before.models);
    assert.deepStrictEqual(after.projects.map(p => [p.name, p.output, p.sessions]),
        before.projects.map(p => [p.name, p.output, p.sessions]));
    assert.deepStrictEqual(after.sessions.map(s => s.sessionId), ['recent'], 'nothing to open for the other');
    assert.deepStrictEqual([after.frozen.from, after.frozen.to, after.frozen.sessions, after.frozen.tokens],
        ['2026-10-02', '2026-10-02', 1, 1000]);
    assert.deepStrictEqual(after.daily.filter(d => d.frozen).map(d => d.date), ['2026-10-02']);
    ok('spend survives its transcript being deleted, and says which days are frozen');

    // A new bridge with no cache of its own reads the same history.
    const fresh = w.bridge();
    await fresh.refresh(w.index);
    assert.strictEqual(roll(fresh, w.index).totals.output, 1500);
    ok('a bridge that never saw the file counts it from the history');

    const stored = w.stored()[old];
    assert.deepStrictEqual(Object.keys(stored).sort(),
        ['days', 'head', 'name', 'projectCwd', 'root', 'runtime', 'seenAt', 'sessionId', 'test', 'v']);
    ok('a record holds counts and paths, and nothing that was said');
}

async function partial() {
    const w = world('partial');
    // A session split by a worktree, with a subagent: three files, one cell.
    const main = w.write('s1', [msg('a', 100, at(2026, 10, 5))]);
    w.write('s1', [msg('b', 10, at(2026, 10, 5))], { dir: '-home-u-app--wt' });
    const agent = w.write('s1', [msg('c', 1, at(2026, 10, 5))], { sub: 'agent-x' });
    const spend = w.bridge();
    await spend.refresh(w.index);
    assert.strictEqual(roll(spend, w.index).totals.output, 111);

    w.remove(main);
    await spend.refresh(w.index);
    const r = roll(spend, w.index);
    assert.strictEqual(r.totals.output, 111, 'neither lost nor counted twice');
    assert.strictEqual(r.projects[0].sessions, 1);
    assert.deepStrictEqual(r.sessions.map(s => [s.sessionId, s.output]), [['s1', 111]]);
    assert.strictEqual(spend.forSession(w.index, 's1').totals.output, 111, 'the header agrees');
    ok('deleting some of a session’s files leaves its total exact');

    fs.rmSync(agent);
    await spend.refresh(w.index);
    assert.strictEqual(roll(spend, w.index).totals.output, 111);
    ok('a deleted subagent transcript still counts');
}

async function moved() {
    const w = world('moved');
    const rows = [msg('a', 100, at(2026, 10, 5))];
    const from = w.write('s1', rows, { dir: '-home-u-app' });
    const spend = w.bridge();
    await spend.refresh(w.index);

    w.remove(from);
    const to = w.write('s1', [...rows, msg('b', 5, at(2026, 10, 6))], { dir: '-home-u-elsewhere' });
    await spend.refresh(w.index);
    assert.strictEqual(roll(spend, w.index).totals.output, 105);
    ok('a transcript that moved is counted once');

    w.remove(to);
    await spend.refresh(w.index);
    assert.strictEqual(Object.keys(w.stored()).length, 2);
    assert.strictEqual(roll(spend, w.index).totals.output, 105);
    ok('and still once when the moved copy is deleted too');

    // Two frozen records that cover each other: exactly one stays.
    const same = world('same');
    const a = same.write('s2', rows, { dir: '-a' });
    const one = same.bridge();
    await one.refresh(same.index);
    same.remove(a);
    const b = same.write('s2', rows, { dir: '-b' });
    await one.refresh(same.index);
    same.remove(b);
    await one.refresh(same.index);
    assert.strictEqual(roll(one, same.index).totals.output, 100);
    ok('two identical records of a move count as one');

    // Codex archives and compresses a rollout; the thread is the key.
    const id = '01234567-89ab-cdef-0123-456789abcdef';
    assert.strictEqual(keyOf(`/h/sessions/2026/11/01/rollout-2026-11-01T10-00-00-${id}.jsonl`),
        keyOf(`/h/archived_sessions/rollout-2026-11-01T10-00-00-${id}.jsonl.zst`));
    ok('a rollout keeps its key when Codex moves it');
}

async function whileDown() {
    const w = world('down');
    const old = w.write('old', [msg('o', 70, at(2026, 10, 2))]);
    w.write('keep', [msg('k', 1, at(2026, 11, 2))]);
    const first = w.bridge('shared-cache');
    await first.refresh(w.index);
    // Lose the history, keep the cache: only the cache still knows the file.
    await new Promise(r => setTimeout(r, 2200));
    fs.rmSync(w.historyFile);
    w.remove(old);
    const next = w.bridge('shared-cache');
    await next.refresh(w.index);
    assert.strictEqual(roll(next, w.index).totals.output, 71);
    ok('a file deleted while the bridge was down is frozen from its cache');
}

async function writers() {
    const w = world('writers');
    const a = w.write('a', [msg('a', 1, at(2026, 10, 2))]);
    const one = w.bridge();
    await one.refresh(w.index);
    w.remove(a);
    await one.refresh(w.index);
    const b = w.write('b', [msg('b', 20, at(2026, 10, 3))]);
    const two = w.bridge();
    await two.refresh(w.index);
    assert.deepStrictEqual(Object.keys(w.stored()).sort(), [a, b].sort());
    w.remove(b);
    await two.refresh(w.index);
    assert.strictEqual(roll(one, w.index).totals.output, 21, 'each sees what the other froze');
    assert.strictEqual(roll(two, w.index).totals.output, 21);
    ok('two bridges merge into one file');

    // One overwrites the file without the other's record; the other puts it back.
    const kept = w.stored();
    delete kept[a];
    fs.writeFileSync(w.historyFile, JSON.stringify({ version: 1, files: kept }));
    await one.refresh(w.index);
    assert.deepStrictEqual(Object.keys(w.stored()).sort(), [a, b].sort());
    ok('a record lost to a write race is written again');

    // A shorter reading of a file never shrinks what is held.
    const c = w.write('c', [msg('c1', 5, at(2026, 10, 4)), msg('c2', 5, at(2026, 10, 4))]);
    await one.refresh(w.index);
    fs.writeFileSync(c, jsonl([msg('c1', 5, at(2026, 10, 4))]));
    await one.refresh(w.index);
    assert.strictEqual(w.stored()[c].days['2026-10-04|claude-opus-5-5'].messages, 2);
    ok('merging keeps the larger count');
}

async function damaged() {
    const w = world('damaged');
    fs.mkdirSync(path.dirname(w.historyFile), { recursive: true });
    fs.writeFileSync(w.historyFile, '{"version":1,"files":{');
    w.write('s', [msg('s', 3, at(2026, 10, 2))]);
    const quiet = console.error;
    console.error = () => {};
    try { await w.bridge().refresh(w.index); } finally { console.error = quiet; }
    const aside = fs.readdirSync(path.dirname(w.historyFile)).filter(n => n.includes('.corrupt-'));
    assert.strictEqual(aside.length, 1);
    assert.strictEqual(Object.keys(w.stored()).length, 1);
    ok('a file that does not parse is moved aside, not written over');

    const newer = JSON.stringify({ version: 99, files: {} });
    fs.writeFileSync(w.historyFile, newer);
    await w.bridge().refresh(w.index);
    assert.strictEqual(fs.readFileSync(w.historyFile, 'utf8'), newer);
    ok('a file from a newer version is left alone');
}

async function leftOut() {
    const w = world('leftout');
    const t = w.write('probe', [msg('t', 9, at(2026, 10, 2))]);
    const tmp = w.write('scratch', [msg('s', 7, at(2026, 10, 2))], { cwd: '/tmp/probe' });
    const today = w.write('now', [msg('n', 4, new Date().toISOString()), msg('y', 2, at(2026, 10, 2))]);
    w.tests.add('probe');
    const spend = w.bridge();
    await spend.refresh(w.index);

    assert.ok(!(tmp in w.stored()), 'scratch space is never frozen');
    assert.deepStrictEqual(Object.keys(w.stored()[today].days), ['2026-10-02|claude-opus-5-5']);
    assert.ok(!Object.keys(w.stored()[today].days).some(k => k.startsWith(dayOf(Date.now()))));
    ok('only closed days are frozen, and nothing from /tmp');

    w.remove(t);
    w.tests.clear();    // flags are forgotten with the session
    await spend.refresh(w.index);
    // allTime, so that the answer does not depend on which day this runs.
    const total = (opts) => rollup(spend.entries(w.index, opts)).allTime.output;
    assert.strictEqual(total({}), 6, 'a deleted test session stays out');
    assert.strictEqual(total({ includeTest: true }), 15);
    ok('a test session stays a test session after it is gone');

    // Another bridge reading another transcript root sees none of this.
    const elsewhere = new SpendIndex({
        cacheFile: path.join(TMP, 'elsewhere.json'),
        history: new SpendHistory({ file: w.historyFile, roots: { claude: '/somewhere/else', codex: null } }),
    });
    const empty = { byFile: new Map(), sessions: new Map(), flags: null };
    await elsewhere.refresh(empty);
    assert.strictEqual(rollup(elsewhere.entries(empty, { includeTest: true }), { days: 90, now: NOW }).allTime.output, 0);
    ok('records stay with the transcript root they came from');

    // Without a history, as the other tests construct it, nothing is written.
    const bare = new SpendIndex({ cacheFile: path.join(TMP, 'bare.json') });
    await bare.refresh(w.index);
    assert.ok(!fs.existsSync(HISTORY_FILE));
    ok('an index with no history writes none');
}

(async () => {
    await survives();
    await partial();
    await moved();
    await whileDown();
    await writers();
    await damaged();
    await leftOut();
    console.log(`spend-history: ${pass} passed`);
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
