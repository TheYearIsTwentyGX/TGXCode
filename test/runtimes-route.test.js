'use strict';

// GET /api/runtimes — every runtime a session here can be on, over HTTP.
//
//   node test/runtimes-route.test.js [port]
//
// Wants a live bridge (npm test starts one). What is pinned: the shape a client
// builds its Agent picker from (docs/api.md), that the rows agree with the
// registry rather than with a list of their own, and that a remote caller may
// read it, as it may read /api/claude-version.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const runtimes = require('../bridge/runtimes');

const PORT = Number(process.argv[2] || 45901);
const TOKEN = fs.readFileSync(path.join(os.homedir(), '.local/share/tgxcode/token'), 'utf8').trim();
const LOCAL = { authorization: `Bearer ${TOKEN}`, 'X-TGXCode-Client': '1' };
const PHONE = {
    ...LOCAL,
    'x-forwarded-for': '100.88.1.2',
    'x-forwarded-proto': 'https',
    'x-forwarded-host': 'tgdylanh.tail1234.ts.net',
};

function get(p, headers = LOCAL) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: PORT, path: p, headers }, (res) => {
            const c = [];
            res.on('data', (x) => c.push(x));
            res.on('end', () => {
                let body = null;
                try { body = JSON.parse(Buffer.concat(c).toString('utf8')); } catch { /* not json */ }
                resolve({ status: res.statusCode, body });
            });
        }).on('error', reject);
    });
}

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

(async () => {
    const r = await get('/api/runtimes');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.default, 'claude');
    assert.deepStrictEqual(r.body.runtimes.map(x => x.runtime), runtimes.names(), 'every runtime, in the registry\'s order');
    for (const row of r.body.runtimes) {
        assert.deepStrictEqual(Object.keys(row).sort(),
            ['agent', 'budgetUnit', 'capabilities', 'installed', 'readOnly', 'runtime'].concat(row.modes ? ['modes'] : []).sort());
        assert.deepStrictEqual(row.capabilities, runtimes.capabilitiesOf(row.runtime));
        assert.deepStrictEqual(row.agent, JSON.parse(JSON.stringify(runtimes.agentOf(row.runtime))));
        assert.strictEqual(row.budgetUnit, runtimes.budgetUnitOf(row.runtime));
        assert.ok(row.installed === null || typeof row.installed === 'string', 'a version, or null where it is not here');
        assert.strictEqual(typeof row.readOnly, 'boolean');
    }
    const claude = r.body.runtimes.find(x => x.runtime === 'claude');
    assert.strictEqual(claude.budgetUnit, 'usd');
    assert.ok(!('modes' in claude), 'all six modes: no list');
    assert.strictEqual(r.body.runtimes.find(x => x.runtime === 'codex').budgetUnit, 'tokens');
    ok('one row per runtime: agent, capabilities, budget unit, installed, read-only, as the registry says');

    const phone = await get('/api/runtimes', PHONE);
    assert.strictEqual(phone.status, 200, 'readable remotely');
    assert.deepStrictEqual(phone.body.runtimes.map(x => x.runtime), r.body.runtimes.map(x => x.runtime));
    ok('readable remotely, like the version routes');

    const unauth = await get('/api/runtimes', {});
    assert.strictEqual(unauth.status, 401, 'needs the token like any /api/ route');
    ok('needs the token');

    console.log(`\n${pass} passed`);
})().catch((err) => { console.error(err); process.exit(1); });
