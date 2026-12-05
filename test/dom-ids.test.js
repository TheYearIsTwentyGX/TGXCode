'use strict';

// Every `dom.x` the page reads is one web/dom.js looked up, and every id it looks
// up is in web/index.html.
//
// No bridge, no browser: a static read of web/. `dom` is filled from one list of
// ids in web/dom.js, so an element added to index.html and used as `dom.newCode`
// without its id in that list is `undefined` at run time, and the first
// `dom.newCode.checked = …` throws — which took the whole Start a session dialog
// down after #302, everything after that line in openNew() skipped. Nothing else
// fails when that happens: the page loads, and only opening the dialog shows it.
//
// A name assigned somewhere (`dom.main = document.querySelector(…)`) counts as
// registered. `dom.js`, the module's own name in an import or a comment, is not
// a use.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const WEB = path.join(__dirname, '..', 'web');
const camel = (id) => id.replace(/-(\w)/g, (_, c) => c.toUpperCase());

const domSrc = fs.readFileSync(path.join(WEB, 'dom.js'), 'utf8');
const listed = [];
for (const m of domSrc.matchAll(/for \(const id of \[([\s\S]*?)\]\)/g)) {
    for (const q of m[1].matchAll(/'([^']+)'/g)) listed.push(q[1]);
}
assert.ok(listed.length > 100, `found the id list in web/dom.js (${listed.length} ids)`);

const files = [];
(function walk(dir) {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, f.name);
        if (f.isDirectory()) { if (f.name !== 'vendor') walk(p); } else if (p.endsWith('.js')) files.push(p);
    }
})(WEB);

const USE = /\bdom\.([A-Za-z_$][\w$]*)(?!['"\w$])/g;
const registered = new Set(listed.map(camel));
for (const f of files) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/\bdom\.([A-Za-z_$][\w$]*)\s*=(?!=)/g)) registered.add(m[1]);
}

const missing = [];
for (const f of files) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(USE)) {
        if (m[1] !== 'js' && !registered.has(m[1])) missing.push(`dom.${m[1]} in ${path.relative(WEB, f)}`);
    }
}
assert.deepStrictEqual([...new Set(missing)], [],
    'every dom.x used is looked up in web/dom.js (add its id to the list there)');
console.log('  ok  every dom.x the page uses is looked up in web/dom.js');

const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
const absent = listed.filter(id => !ids.has(id));
assert.deepStrictEqual(absent, [], 'every id web/dom.js looks up is in web/index.html');
console.log('  ok  every id web/dom.js looks up is in web/index.html');

console.log('\n2 dom-ids checks passed');
