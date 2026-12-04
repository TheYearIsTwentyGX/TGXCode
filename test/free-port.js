'use strict';

// A port for a test, or a script, to start a bridge of its own on.
//
// `listen(0)` alone is not safe for that. The ephemeral window on the WSL machine
// this is developed on is 44620–48715, which includes 45888 and the development
// range: with the everyday bridge down, or a dev port momentarily free, the
// kernel can offer either, and a bridge started there is serving the user's port
// or sitting on another agent's. The guard in bridge/server.js only covers a
// worktree, and tests also run from the main checkout, so the picker refuses.
//
// Not in bridge/ports.js: test/run.js needs this to start the suite, and should
// not depend on the module the suite exercises. free-port.test.js holds the list
// here to that one's.

const net = require('net');

/** 45888 is the everyday bridge, 45899–45918 the development ones. */
const isReserved = (port) => port === 45888 || (port >= 45899 && port <= 45918);

/** Whatever the kernel offers, handed straight back. */
function kernelPort() {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.on('error', reject);
        s.listen(0, '127.0.0.1', () => {
            const { port } = s.address();
            s.close(() => resolve(port));
        });
    });
}

/**
 * A port nothing had a moment ago, and never a reserved one. `pick` stands in for
 * the kernel in the test of this.
 */
async function freePort({ pick = kernelPort, tries = 100 } = {}) {
    for (let i = 0; i < tries; i++) {
        const port = await pick();
        if (!isReserved(port)) return port;
    }
    throw new Error(`only reserved ports on offer after ${tries} tries`);
}

module.exports = { freePort, isReserved };
