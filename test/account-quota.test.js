'use strict';

// Each account's own quota: bridge/account-quota.js, the part of bridge/usage.js that
// keeps an answer, and where scripts/quota-statusline.py files a terminal's reading.
//
// What it is for: one account's number must never be shown as another's, and an answer
// in a shape nobody has seen must become "no reading" and not a wrong one.
//
// **Every shared path before the first require**, as in test/accounts.test.js.

const assert = require('assert');
const { spawnSync } = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-acct-quota-')));
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* gone */ } });
const CLAUDE = path.join(TMP, 'claude-home');
Object.assign(process.env, {
    XDG_DATA_HOME: path.join(TMP, 'data'), XDG_CACHE_HOME: path.join(TMP, 'cache'), TGXCODE_PREFS_DIR: path.join(TMP, 'prefs'),
    CLAUDE_CONFIG_DIR: CLAUDE, CODEX_HOME: path.join(TMP, 'codex-home'), TGXCODE_NO_HOST: '1',
    TGXCODE_PROJECTS_DIR: path.join(CLAUDE, 'projects'), TGXCODE_REGISTRY_DIR: path.join(CLAUDE, 'sessions'),
    TGXCODE_TASKS_DIR: path.join(CLAUDE, 'tasks'),
});

const cfg = require('../bridge/config');
const homes = require('../bridge/account-homes');
const { Accounts, STATE_FILE: LIST } = require('../bridge/accounts');
const { AccountQuotas, windowsFrom, DIR } = require('../bridge/account-quota');
const { CodexQuota } = require('../bridge/codex/quota');
const { Usage, STATE_FILE, STATUSLINE_FILE } = require('../bridge/usage');

for (const p of [LIST, DIR, STATE_FILE, STATUSLINE_FILE, homes.ROOT, cfg.CLAUDE_CONFIG_HOME, cfg.CODEX_HOME]) {
    assert.ok(p.startsWith(TMP), `refusing to run: ${p} is outside the throwaway ${TMP}`);
}
fs.mkdirSync(CLAUDE, { recursive: true });

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const secs = () => Math.floor(Date.now() / 1000);
const iso = (s) => new Date(s * 1000).toISOString();
const SOON = secs() + 3600;
const pct = (q, id, type = 'five_hour') => { const w = q.windowsOf(id).find(x => x.type === type); return w ? w.usedPercent : null; };
const turn = (utilization) => ({ status: 'allowed_warning', rateLimitType: 'five_hour', resetsAt: SOON, utilization });

/** A beacon that runs nothing, and says what it was run with. */
class FakeBeacon extends EventEmitter {
    constructor(out) { super(); this.out = out; this.ran = []; this.busy = false; }
    async run(dir, env) { this.ran.push({ dir, env }); return this.out; }
    shutdown() {}
}

(async () => {
    const answer = { rate_limits_available: true, subscription_type: 'max', rate_limits: {
        five_hour: { utilization: 42, utilization_precise: 41.6, resets_at: iso(SOON) },
        seven_day: { utilization: 0, resets_at: null }, seven_day_opus: null,
        model_scoped: [{ display_name: 'Fable', utilization: 9, resets_at: null }] } };
    assert.deepStrictEqual(windowsFrom(answer), { five_hour: { usedPercent: 42, resetsAt: SOON }, seven_day: { usedPercent: 0, resetsAt: null } });
    for (const bad of [null, {}, { rate_limits: null }, { rate_limits: [] }, { rate_limits: 'soon' },
        { rate_limits: { five_hour: 42 } }, { rate_limits: { five_hour: { utilization: '42' } } },
        { rate_limits: { five_hour: { utilization: 420 } } }, { rate_limits: { five_hour: { used: 42 } } }]) {
        assert.strictEqual(windowsFrom(bad), null, JSON.stringify(bad));
    }
    assert.strictEqual(windowsFrom({ rate_limits: { five_hour: { utilization: 5, resets_at: 'whenever' } } }).five_hour.resetsAt, null);
    ok('an answer is read by the fields it is known by, and anything else is no reading');

    const accounts = new Accounts();
    const work = accounts.add({ runtime: 'claude', label: 'Work', identity: { email: 'who@example.com', org: null, plan: 'team' } });
    const home = accounts.add({ runtime: 'claude', label: 'Home' });
    const other = accounts.add({ runtime: 'codex', label: 'Other' });
    const usage = new Usage();
    const codexQuota = new CodexQuota({ installed: async () => true, ask: async () => ({ account: null, limits: null }) });
    let prefs = {};
    let says = async () => answer;
    const asked = [];
    let clock = Date.now();
    const make = (beacon = new FakeBeacon({ ok: false, reason: 'a dialog' })) => new AccountQuotas({ accounts, usage, codexQuota,
        quotaPrefs: () => prefs, codexInstalled: async () => true, beacon, now: () => clock,
        ask: (a) => { asked.push(a.id); return says(a); } });
    let q = make();

    assert.strictEqual(q.noteRateLimit('claude', turn(0.9)), true);
    assert.strictEqual(q.noteRateLimit(work.id, turn(0.3)), true);
    assert.strictEqual(q.noteRateLimit(work.id, turn(0.3)), false, 'the same again is not news');
    assert.deepStrictEqual([pct(q, 'claude'), pct(q, work.id), pct(q, home.id)], [90, 30, null]);
    assert.strictEqual(usage.snapshot().windows[0].usedPercent, 90, 'the built-in one is the meter it always was');
    assert.strictEqual(q.noteRateLimit('gone11112222', turn(0.7)), false, 'an account that is not there is nobody\'s');
    assert.strictEqual(q.noteRateLimit(other.id, turn(0.7)), false, 'nor is a Codex account Claude\'s');
    assert.deepStrictEqual([pct(q, 'claude'), pct(q, work.id)], [90, 30]);
    q.noteLimits(other.id, { limitId: 'codex', primary: { usedPercent: 55, windowDurationMins: 300, resetsAt: SOON } });
    assert.deepStrictEqual([pct(q, other.id, 'primary'), pct(q, 'codex', 'primary')], [55, null]);
    ok('a reading is filed under the account it came from, and dropped when that is gone');

    assert.strictEqual(await q.refresh(work.id), true);
    assert.deepStrictEqual([pct(q, work.id, 'seven_day'), pct(q, home.id)], [0, null]);
    assert.strictEqual(q.windowsOf(work.id).find(w => w.type === 'seven_day').usedPercentSource, 'asked');
    says = async () => ({ rate_limits: { five_hour: { utilization: 100, resets_at: iso(SOON) } } });
    await q.refresh(home.id);
    assert.deepStrictEqual(q.windowsOf(home.id).map(w => [w.type, w.usedPercent, w.status]), [['five_hour', 100, 'rejected']]);
    ok('an account that is asked has its answer, and all of it used is a limit reached');

    const rows = q.list({ claude: usage.snapshot().windows });
    assert.deepStrictEqual(rows.map(r => [r.id, r.builtin, r.windows.length]),
        [['claude', true, 1], [work.id, false, 2], [home.id, false, 1], ['codex', true, 0], [other.id, false, 1]]);
    assert.ok(!JSON.stringify(rows).includes('who@'), 'without whose they are');
    assert.strictEqual(rows[1].plan, 'team');
    ok('the list has every account once, with its own windows and no email');

    // What a later bridge starts with. The write is a second behind.
    for (const e of q.added.values()) if (e.meter instanceof Usage) e.meter._writeNow();
    usage._writeNow();
    const again = new AccountQuotas({ accounts, usage: new Usage(), codexQuota, quotaPrefs: () => ({}), codexInstalled: async () => true });
    assert.deepStrictEqual([pct(again, 'claude'), pct(again, home.id), pct(again, work.id, 'seven_day')], [90, 100, 0]);
    const stored = fs.readFileSync(path.join(DIR, `${home.id}.json`), 'utf8');
    assert.ok(!/who@|token/i.test(stored));
    const late = new Usage({ stateFile: path.join(DIR, 'x.json'), statuslineFile: path.join(DIR, 'y.json') });
    late.asked = { at: secs() - 9000, windows: { five_hour: { usedPercent: 80, resetsAt: secs() - 1 } } };
    assert.deepStrictEqual(late.snapshot().windows, [], 'an answer about a window that has reset says nothing');
    ok('readings outlive a restart, each in its own file, until their window resets');

    // --- the terminal's status line ----------------------------------------------------------------
    const line = (dir, used) => {
        const env = { ...process.env };
        delete env.CLAUDE_CONFIG_DIR;
        if (dir) env.CLAUDE_CONFIG_DIR = dir;
        const r = spawnSync('python3', [path.join(__dirname, '..', 'scripts', 'quota-statusline.py')], { env, encoding: 'utf8',
            input: JSON.stringify({ session_id: `s${used}`, cost: { total_api_duration_ms: 0, total_duration_ms: 0 },
                rate_limits: { five_hour: { used_percentage: used, resets_at: SOON }, seven_day: { used_percentage: used, resets_at: SOON } } }) });
        assert.match(r.stdout, new RegExp(`5h:${used}%`), r.stderr);
    };
    const file = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')).windows.seven_day.used_percentage; } catch { return null; } };
    const { home: workDir } = homes.ensure(work);
    // The answer above was a moment ago; the terminal is to be the later of the two.
    const kept = path.join(DIR, `${work.id}.json`);
    const older = JSON.parse(fs.readFileSync(kept, 'utf8'));
    older.asked.at -= 60;
    fs.writeFileSync(kept, JSON.stringify(older));
    line(null, 11);
    line(workDir, 22);
    line(`${workDir}/`, 23);
    line(path.join(TMP, 'claude-home'), 12);
    const workFile = path.join(DIR, `${work.id}-statusline.json`);
    assert.deepStrictEqual([file(STATUSLINE_FILE), file(workFile)], [12, 23]);
    assert.deepStrictEqual(fs.readdirSync(DIR).filter(f => f.includes('statusline')), [`${work.id}-statusline.json`]);
    q = make();
    assert.deepStrictEqual([pct(q, work.id, 'seven_day'), usage.snapshot().windows.find(w => w.type === 'seven_day').usedPercent], [23, 12]);
    ok('a terminal on an added account files its reading there, and any other where it always did');

    // --- when nobody asked -------------------------------------------------------------------------
    asked.length = 0;
    q = make();
    clock = Date.now();
    await q.tick();
    assert.deepStrictEqual(asked, [], 'both have a reading from a moment ago');
    clock += 11 * 60_000;
    accounts.update(home.id, { signedIn: false });
    await q.tick();
    await q.tick();
    assert.deepStrictEqual(asked, [work.id], 'the old one, once, and not the one that is signed out');

    says = async () => { throw new Error('no such request'); };
    const beacon = new FakeBeacon({ ok: false, reason: 'a dialog' });
    q = make(beacon);
    clock += 11 * 60_000;
    await q.tick();
    assert.deepStrictEqual(beacon.ran, [], 'the beacon is the user\'s to turn on');
    assert.match(q.list().find(a => a.id === work.id).error, /no such request/);
    prefs = { beacon: true, beaconDir: '/trusted', beaconEveryMinutes: 20 };
    clock += 11 * 60_000;
    await q.tick();
    assert.deepStrictEqual(beacon.ran.map(b => [b.dir, b.env.CLAUDE_CONFIG_DIR]), [['/trusted', workDir]]);
    clock += 60 * 60_000;
    await q.tick();
    assert.strictEqual(beacon.ran.length, 1, 'once it has failed it waits for somebody');
    beacon.out = { ok: true };
    assert.strictEqual(await q.refresh(work.id), true);
    assert.strictEqual(beacon.ran.length, 2);
    assert.strictEqual(q.list().find(a => a.id === work.id).error, null);
    ok('only an old reading is asked for again, and the beacon is the second choice and can give up');

    accounts.remove(work.id);
    q.forget(work.id);
    assert.deepStrictEqual(fs.readdirSync(DIR).filter(f => f.startsWith(work.id)), []);
    assert.ok(!q.list().some(a => a.id === work.id));
    assert.deepStrictEqual(q.windowsOf(work.id), []);
    ok('an account that is removed takes its readings with it');

    console.log(`\n${pass} passed`);
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
