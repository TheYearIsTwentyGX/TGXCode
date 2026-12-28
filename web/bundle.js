// What the page says differently when the bridge came with the desktop app instead of
// running from a git checkout (`bundled` in /api/health, kept in `state` by app.js's
// markInstance). The gates themselves are the bridge's: docs/plans/28-all-in-one-installer.md, D6.

import { state } from './state.js';
import { shortPath } from './format.js';

/**
 * Keep what /api/health says about the bridge's version. True when it is another version than
 * this page came from: `web/` is part of a bundle, so the page is the old one's until it is
 * loaded again.
 */
export function noteBundle(h) {
    const before = state.bundled ? state.bundleVersion : '';
    state.bundled = h.bundled === true;
    state.bundleVersion = h.bundleVersion || '';
    state.bundleNext = h.bundleNext || '';
    state.root = h.root || state.root;
    return state.bundled && before !== '' && state.bundleVersion !== before;
}

/**
 * The command that runs one of the repository's `scripts/`, as a person would type it.
 *
 * From a checkout it is `node scripts/<name>`, typed in the checkout. A bundle has no
 * directory anyone is standing in, and its machine may have no `node`, so there it is
 * the shipped node by its full path, through the `current` link, which outlives an
 * update where the version folder does not.
 */
export function repoScript(name) {
    if (!state.bundled) return `node scripts/${name}`;
    const at = (p) => {
        const full = `${state.stableRoot}/${p}`;
        // A leading ~ is only expanded outside quotes, so a path that needs them is
        // written out in full.
        return /[^\w@%+=:,./-]/.test(full) ? `'${full.replace(/'/g, "'\\''")}'` : shortPath(full);
    };
    return `${at('node/bin/node')} ${at(`scripts/${name}`)}`;
}
