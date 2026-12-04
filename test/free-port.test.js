'use strict';

// The picker every test bridge gets its port from never offers one of this app's
// own. See test/free-port.js for why the kernel cannot be trusted with that.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-free-port-'));
process.env.XDG_DATA_HOME = home;
process.env.XDG_CACHE_HOME = home;

const { freePort, isReserved } = require('./free-port.js');
const { RESERVED } = require('../bridge/ports.js');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

/** A kernel that offers `ports` in turn. */
const offering = (...ports) => async () => ports.shift();

(async () => {
    for (let p = 1; p < 65536; p++) assert.strictEqual(isReserved(p), RESERVED.has(p), `port ${p}`);
    ok('it reserves the same ports as bridge/ports.js');

    assert.strictEqual(await freePort({ pick: offering(45888, 45899, 45918, 45919) }), 45919);
    assert.strictEqual(await freePort({ pick: offering(45888, 45898) }), 45898);
    ok('45888 and the development range are turned down and another asked for');

    await assert.rejects(freePort({ pick: async () => 45888, tries: 5 }), /only reserved ports/);
    ok('offered nothing else, it fails rather than hand one out');

    const real = await freePort();
    assert.ok(real > 0 && !isReserved(real));
    ok("and the kernel's own offer comes through");

    fs.rmSync(home, { recursive: true, force: true });
    console.log(`\n  ${pass} checks passed`);
})().catch((err) => {
    fs.rmSync(home, { recursive: true, force: true });
    console.error(err);
    process.exit(1);
});
