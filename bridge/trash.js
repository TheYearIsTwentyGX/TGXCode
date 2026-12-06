'use strict';

// Moving something somebody wrote out of the way instead of deleting it.
//
// The Skills page started this (`CACHE_DIR/skills-trash`): a skill, a subagent
// or an MCP server entry is somebody's writing, and the button that throws it
// away sits one misclick from the one that saves it. So every delete on those
// pages is a move into a trash directory under the cache, named for when it
// happened, and nothing here ever removes anything from the trash.

const fs = require('fs');
const path = require('path');

/** `<trashDir>/<ISO time, filename-safe>-<name>`, or `…-<n>-<name>` if that is taken. */
function trashPath(trashDir, name) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    // Two things of the same name trashed in the same millisecond (one import
    // replacing a skill in several places) must not land on each other.
    let dest = path.join(trashDir, `${stamp}-${name}`);
    for (let n = 2; fs.existsSync(dest); n++) dest = path.join(trashDir, `${stamp}-${n}-${name}`);
    return dest;
}

/**
 * Move a file or directory into `trashDir`. Rename when it can, copy-then-remove
 * across devices. Returns where it went.
 */
function toTrash(target, trashDir) {
    const dest = trashPath(trashDir, path.basename(target));
    fs.mkdirSync(trashDir, { recursive: true });
    try { fs.renameSync(target, dest); } catch (err) {
        if (err.code !== 'EXDEV') throw err;
        fs.cpSync(target, dest, { recursive: true, verbatimSymlinks: true });
        fs.rmSync(target, { recursive: true, force: true });
    }
    return dest;
}

/** Keep a copy of some text in the trash, private to the user (0600). */
function keepText(trashDir, name, text) {
    const dest = trashPath(trashDir, name);
    fs.mkdirSync(trashDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(dest, text, { mode: 0o600 });
    return dest;
}

module.exports = { trashPath, toTrash, keepText };
