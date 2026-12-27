'use strict';

// Running an npm package with `npx`, for the two features that do: the preview browser
// (Playwright MCP, bridge/preview-mcp.js) and skill search (bridge/skill-import.js).
//
// From a checkout this is whatever each of them always ran: an npx found beside the
// node running us or on PATH, in our own environment.
//
// From a bundle it is the npm that ships with it (scripts/bundle.js), because a machine
// the installer set up may have no Node of its own, or one too old. `bin/npx` cannot be
// started as it is: it is `#!/usr/bin/env node`, and so is the package it goes on to
// run. So npx-cli.js is handed to the shipped node directly, with that node first on
// *these children's* PATH. It is deliberately not on the bridge's own PATH: sessions
// inherit that, and an agent would then build the user's project with our private
// Node, and `npm i -g` into a version folder that the next update throws away.

const fs = require('fs');
const path = require('path');
const cfg = require('./config');

/** The bundle's own node and npx, or null: a checkout, or a bundle built without Node. */
function shippedNpx(root = cfg.ROOT, bundled = cfg.BUNDLED) {
    if (!bundled) return null;
    const node = path.join(root, 'node', 'bin', 'node');
    const cli = path.join(root, 'node', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js');
    return fs.existsSync(node) && fs.existsSync(cli) ? { node, cli } : null;
}

/**
 * How to run `npx <args>`: { cmd, args, env }. `fallback` is the command used when there
 * is no shipped one.
 */
function npxCommand(args, { env = process.env, fallback = 'npx', shipped = shippedNpx() } = {}) {
    if (!shipped) return { cmd: fallback, args, env };
    const bin = path.dirname(shipped.node);
    return { cmd: shipped.node, args: [shipped.cli, ...args], env: { ...env, PATH: env.PATH ? `${bin}:${env.PATH}` : bin } };
}

module.exports = { npxCommand, shippedNpx };
