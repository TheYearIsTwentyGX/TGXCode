'use strict';

// app/bridge-mode.js: which bridge the desktop app uses
// (docs/plans/28-all-in-one-installer.md, D1). The first half is the promise that
// matters most: an install from before there was a choice stays on its checkout.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const m = require('../app/bridge-mode');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-mode-'));
const at = (...p) => path.join(TMP, ...p);
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

(async () => {
    // ── what every install so far has, on a build that carries a bridge ──
    const hasBundle = true;
    const baked = { bridgeDir: '/home/u/Projects/TGXCode', distro: 'Ubuntu' };   // install.ps1's config.json
    assert.deepStrictEqual(m.resolveMode({ config: baked, hasBundle }),
        { mode: 'checkout', bridgeDir: '/home/u/Projects/TGXCode', why: 'bridgeDir' });
    assert.deepStrictEqual(m.resolveMode({ config: baked, hasBundle: false }), m.resolveMode({ config: baked, hasBundle }));
    ok('a config.json from before the mode is a checkout, whatever the build carries');

    assert.deepStrictEqual(m.resolveMode({ config: {}, hasBundle: false }),
        { mode: 'checkout', bridgeDir: '~/Other/claude-sessions', why: 'default' });
    ok('a build that carries no bridge still falls back to the directory it always did');

    assert.deepStrictEqual(m.resolveMode({ config: {}, hasBundle, legacyCheckout: true }),
        { mode: 'checkout', bridgeDir: '~/Other/claude-sessions', why: 'default' });
    ok('so does a Linux install that only ever relied on that directory');

    // ── the rest of the order ──
    const env = { TGXCODE_DIR: '/tmp/worktree' };
    assert.deepStrictEqual(m.resolveMode({ config: { mode: 'bundled' }, env, hasBundle }),
        { mode: 'checkout', bridgeDir: '/tmp/worktree', why: 'env' });
    ok('TGXCODE_DIR wins over everything');

    assert.deepStrictEqual(m.resolveMode({ config: { ...baked, mode: 'bundled' }, hasBundle }),
        { mode: 'bundled', bridgeDir: '/home/u/Projects/TGXCode', why: 'config' });
    assert.deepStrictEqual(m.resolveMode({ config: { mode: 'checkout' }, hasBundle }),
        { mode: 'checkout', bridgeDir: '~/Other/claude-sessions', why: 'config' });
    assert.strictEqual(m.resolveMode({ config: { mode: 'bundled' }, hasBundle: false }).mode, 'bundled');
    ok('then the mode in config.json, which keeps the checkout’s path to go back to');

    assert.strictEqual(m.resolveMode({ config: { ...baked, mode: 'Bundled ' }, hasBundle }).mode, 'checkout');
    assert.strictEqual(m.resolveMode({ config: { mode: 1, bridgeDir: '  ' }, hasBundle }).mode, 'bundled');
    ok('a mode that is not one of the two, or an empty path, counts as not said');

    assert.deepStrictEqual(m.resolveMode({ config: { distro: 'Debian', port: 45888 }, hasBundle }),
        { mode: 'bundled', bridgeDir: null, why: 'default' });
    ok('and with nothing said, a build that carries a bridge uses it');

    // ── config.json ──
    const file = at('profile', 'config.json');
    assert.strictEqual(m.readConfig(file), null);
    m.writeConfig(file, { mode: 'bundled' });
    assert.deepStrictEqual(read(file), { mode: 'bundled' });
    fs.writeFileSync(file, '\uFEFF' + JSON.stringify({ ...baked, port: 45888 }));
    assert.deepStrictEqual(m.readConfig(file), { ...baked, port: 45888 });
    m.writeConfig(file, { mode: 'bundled' });
    assert.deepStrictEqual(read(file), { ...baked, port: 45888, mode: 'bundled' });
    ok('writing the mode keeps every other key, and reads past a BOM');

    fs.writeFileSync(file, '{ "bridgeDir": "/x", }');
    const said = [];
    assert.strictEqual(m.readConfig(file, (l) => said.push(l)), null);
    assert.match(said[0], /^ignoring .*config\.json: /);
    assert.throws(() => m.writeConfig(file, { mode: 'bundled' }), /is not valid JSON, so it was left alone/);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '{ "bridgeDir": "/x", }');
    ok('a file that does not parse is ignored aloud, and never overwritten');

    // ── is the bridge on the port ours? ──
    const home = '/home/u';
    const checkout = { mode: 'checkout', bridgeDir: '~/Projects/TGXCode' };
    assert.ok(m.servesConfigured({ root: '/home/u/Projects/TGXCode/', home }, checkout));
    assert.ok(m.servesConfigured({ root: '/home/u/Projects/TGXCode', home, bundled: false }, checkout));
    assert.ok(!m.servesConfigured({ root: '/home/u/Projects/TGXCode/.claude/worktrees/x', home }, checkout));
    assert.ok(!m.servesConfigured({ home }, checkout));
    assert.ok(!m.servesConfigured(null, checkout));
    ok('a checkout is ours by its path, and one that does not say where it is is not');

    const bundled = { mode: 'bundled' };
    const from = (root, over = {}) => ({ root, home, bundled: true, bundleVersion: path.basename(root), ...over });
    const apps = '/home/u/.local/share/tgxcode/app';
    assert.ok(m.servesConfigured(from(`${apps}/1.0.512`), bundled));
    assert.ok(m.servesConfigured(from(`${apps}/1.0.519`), bundled), 'whichever version it is');
    assert.ok(!m.servesConfigured(from(`${apps}/1.0.512`, { bundled: false }), bundled));
    assert.ok(!m.servesConfigured(from('/home/u/Projects/TGXCode', { bundled: false }), bundled));
    assert.ok(!m.servesConfigured(from('/home/u/elsewhere/1.0.512'), bundled));
    assert.ok(m.servesConfigured(from('/data/tgxcode/app/1.0.512'), { ...bundled, appDir: '/data/tgxcode/app' }));
    assert.ok(!m.servesConfigured(from(`${apps}/1.0.512`), checkout), 'and a checkout window does not want one');
    ok('a bundled bridge is ours from any version folder, and only from ours');

    // ── when there is something to put in place ──
    const every = { everyday: true, carried: '1.0.519' };
    const need = (health, cfg = bundled, how = every) => m.needsDeploy(health, cfg, how);
    assert.strictEqual(need(null), true);
    assert.strictEqual(need(from(`${apps}/1.0.519`)), false);
    assert.strictEqual(need(from(`${apps}/1.0.512`)), true, 'an update came with a newer one');
    assert.strictEqual(need(from(`${apps}/1.0.512`), bundled, { everyday: true, carried: null }), false);
    assert.strictEqual(need(from('/home/u/Projects/TGXCode', { bundled: false })), true, 'the folder has to be known to tell');
    assert.strictEqual(need(from('/home/u/Projects/TGXCode', { bundled: false }), bundled, { ...every, everyday: false }), false);
    for (const h of [null, from(`${apps}/1.0.512`), from('/home/u/Projects/TGXCode', { bundled: false })]) {
        assert.strictEqual(need(h, checkout), false);
    }
    ok('a deploy is looked at only in bundled mode, and only when it could matter');

    // ── changing it ──
    const cfgFile = at('switch', 'config.json');
    const rig = (over = {}) => {
        const calls = [];
        fs.rmSync(cfgFile, { force: true });
        m.writeConfig(cfgFile, baked);
        const cfg = { ...m.resolveMode({ config: baked, hasBundle }), distro: 'Ubuntu', port: 45888 };
        const deployer = {
            deploy: async () => { calls.push('deploy'); return { appDir: apps, version: '1.0.519', changed: true }; },
            checkCheckout: async (d) => { calls.push(`check ${d}`); return { ok: true, dir: '/home/u/src' }; },
            restart: async (d, p) => { calls.push(`restart ${d} ${p} ${read(cfgFile).mode}`); return { ok: true }; },
            ...over,
        };
        const start = async (c) => { calls.push(`start ${m.startDir(c)}`); return { ok: true }; };
        return { calls, cfg, set: (want) => m.switchMode(want, { cfg, deployer, file: cfgFile, port: 45888, start }) };
    };
    let r = rig();
    let got = await r.set({ mode: 'bundled' });
    assert.deepStrictEqual(r.calls, ['deploy', `restart ${apps}/current 45888 bundled`]);
    assert.deepStrictEqual([got.ok, got.waiting, got.cfg.mode, got.cfg.appDir, got.cfg.distro], [true, false, 'bundled', apps, 'Ubuntu']);
    assert.deepStrictEqual(read(cfgFile), { ...baked, mode: 'bundled' });
    ok('to bundled: put it in place, write it down, hand it the port');

    r = rig();
    got = await r.set({ mode: 'checkout', bridgeDir: '~/src' });
    assert.deepStrictEqual(r.calls, ['check ~/src', 'restart /home/u/src 45888 checkout']);
    assert.deepStrictEqual(read(cfgFile), { ...baked, mode: 'checkout', bridgeDir: '/home/u/src' });
    assert.strictEqual(got.cfg.bridgeDir, '/home/u/src');
    ok('to a checkout: look at it first, and keep the path it really has');

    r = rig({ checkCheckout: async () => ({ ok: false, error: 'There is no such folder.' }) });
    got = await r.set({ mode: 'checkout', bridgeDir: '/nope' });
    assert.deepStrictEqual([got.ok, got.error, got.cfg], [false, 'There is no such folder.', r.cfg]);
    assert.deepStrictEqual(read(cfgFile), baked);
    assert.deepStrictEqual(r.calls, []);
    ok('one that cannot be used changes nothing');

    r = rig({ restart: async () => ({ ok: false, waiting: true, error: '1 turn(s) still running.' }) });
    got = await r.set({ mode: 'bundled' });
    assert.deepStrictEqual([got.ok, got.waiting, got.cfg.mode], [true, true, 'bundled']);
    assert.strictEqual(read(cfgFile).mode, 'bundled');
    assert.ok(!r.calls.some(c => c.startsWith('start')));
    ok('a turn the restart would end puts it off, and the choice is kept for the next start');

    for (const restart of [async () => ({ ok: false, waiting: false, error: 'it did not come back' }),
        async () => { throw new Error('WSL did not answer within 90 seconds'); }]) {
        r = rig({ restart });
        got = await r.set({ mode: 'bundled' });
        assert.strictEqual(got.ok, false);
        assert.match(got.error, /^(it did not come back|WSL did not answer).*\n\nThe bridge from before is still the one in use\.$/s);
        assert.strictEqual(got.cfg, r.cfg);
        assert.deepStrictEqual(read(cfgFile), baked);
        assert.deepStrictEqual(r.calls, ['deploy', 'start /home/u/Projects/TGXCode']);
    }
    ok('one that does not come up puts the file back and starts the old one');

    // ── main.js does not keep a second copy of any of this ──
    const main = fs.readFileSync(path.join(__dirname, '..', 'app', 'main.js'), 'utf8');
    assert.ok(!/function (servesConfigured|expandHome|resolveMode)\b/.test(main));
    assert.ok(!main.includes('Other/claude-sessions\','), 'the default directory is bridge-mode.js’s');
    ok('main.js uses these, and has none of its own');

    console.log(`\n${pass} groups passed`);
})().then(() => done(0), (err) => { console.error(err); done(1); });

function done(code) {
    fs.rmSync(TMP, { recursive: true, force: true });
    process.exit(code);
}
