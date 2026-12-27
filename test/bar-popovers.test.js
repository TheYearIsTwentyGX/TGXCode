'use strict';

// The top bar must not clip. The Update, Usage, Phone installs and More ▾
// popovers are children of `.bar` that hang below its 50px, so any
// `overflow: hidden` (or `clip`, `auto`) on the bar cuts them off while their
// pills still say "open" — the card layout did exactly that and nothing failed.
//
// No bridge, no browser: a static read of web/css/. The cards rule lists `.bar`
// beside the panes that do clip, so this asserts the last rule that gives the
// bar an overflow gives it `visible`.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'web', 'css', 'cards.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '');

let last = null;
for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const bar = /(^|,)\s*&\s*>\s*(:is\([^)]*\.bar\b|\.bar\b)/.test(m[1]);
    const o = /(?:^|;)\s*overflow\s*:\s*([^;]+)/.exec(m[2]);
    if (bar && o) last = o[1].trim();
}

assert.strictEqual(last, 'visible', `cards.css leaves .bar at overflow: ${last}; its popovers would be clipped`);
console.log('ok bar-popovers');
