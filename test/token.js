'use strict';

// The token of the bridge a LIVE test is pointed at: `$XDG_DATA_HOME/tgxcode/token`,
// where that bridge keeps it, which is ~/.local/share only when nobody said otherwise.
// `npm test -- --bundle` (test/run.js) runs its bridge on a data directory of its own.
// Not bridge/config.js's TOKEN_FILE: loading that moves the pre-rename directories.

const fs = require('fs');
const os = require('os');
const path = require('path');

const FILE = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'tgxcode', 'token');

module.exports = { FILE, readToken: () => fs.readFileSync(FILE, 'utf8').trim() };
