#!/usr/bin/env node
'use strict';

// Checks the wiki pages in docs/wiki/ before they are published.
//
//   node scripts/wiki-check.js        print every problem, exit 1 if there are any
//
// The wiki is a guide that links into docs/manual.md, docs/api.md and
// docs/remote.md for depth, and those links are what rot: a heading in the
// manual is renamed, its anchor changes, and the wiki link lands on the top of
// a three-thousand-line file without a word. Nothing on GitHub reports that. So
// this resolves every link the way GitHub will, against this checkout, and
// test/wiki.test.js runs it with the rest of the suite, so a renamed heading
// fails `npm test` in the commit that renames it.
//
// What it checks:
//   - a link to another wiki page (`[text](Page-Name)`, `[[Page-Name]]`) names
//     a file in docs/wiki/, and its #anchor a heading on that page;
//   - a `blob/main/…` or `tree/main/…` link into this repository names a path
//     that exists, and its #anchor a heading in that file, slugged as GitHub
//     slugs them;
//   - a raw.githubusercontent.com image names a file that exists;
//   - no relative path into the repository (`../manual.md`), which works in
//     the repository's file view and breaks in the wiki;
//   - the shortcut table matches bridge/keymap.js (scripts/wiki-keys.js);
//   - nothing private: an email address, a home directory, a token, or the
//     name of whoever is running this (their login, and git's user.name and
//     user.email), since the wiki is public.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const WIKI = path.join(ROOT, 'docs', 'wiki');
const REPO = 'TheYearIsTwentyGX/TGXCode';
const BLOB = new RegExp(`^https://github\\.com/${REPO}/(blob|tree)/main/([^#?]*)(?:#(.*))?$`);
const RAW = new RegExp(`^https://raw\\.githubusercontent\\.com/${REPO}/main/([^#?]*)$`);
const WIKI_URL = new RegExp(`^https://github\\.com/${REPO}/wiki(?:/([^#?]*))?(?:#(.*))?$`);

/** Remove fenced code blocks, keeping line count, so line numbers stay true. */
function stripFences(text) {
    let fence = null;
    return text.split('\n').map(line => {
        const m = /^\s*(```+|~~~+)/.exec(line);
        if (fence) {
            if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
            return '';
        }
        if (m) { fence = m[1]; return ''; }
        return line;
    }).join('\n');
}

/** GitHub's anchor for a heading's text. */
function slug(text) {
    return text
        .replace(/`([^`]*)`/g, '$1')
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/<[^>]+>/g, '')
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
        .replace(/\s/g, '-');
}

const anchorCache = new Map();
/** Every anchor GitHub generates for a markdown file, duplicates suffixed. */
function anchors(file) {
    if (anchorCache.has(file)) return anchorCache.get(file);
    const seen = new Map();
    const out = new Set();
    for (const line of stripFences(fs.readFileSync(file, 'utf8')).split('\n')) {
        const m = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
        if (!m) continue;
        const base = slug(m[1]);
        const n = seen.get(base) || 0;
        seen.set(base, n + 1);
        out.add(n ? `${base}-${n}` : base);
    }
    // Explicit anchors: <a name="x"> and <a id="x">.
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/<a\s+(?:name|id)="([^"]+)"/g)) out.add(m[1]);
    anchorCache.set(file, out);
    return out;
}

/** Every link target on a page, with its line number. */
function links(text) {
    const out = [];
    stripFences(text).split('\n').forEach((raw, i) => {
        const line = raw.replace(/`[^`]*`/g, '');
        for (const m of line.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) out.push({ line: i + 1, target: m[1] });
        for (const m of line.matchAll(/\[\[([^\]]+)\]\]/g)) {
            const parts = m[1].split('|');
            out.push({ line: i + 1, target: parts[parts.length - 1].trim().replace(/ /g, '-'), wiki: true });
        }
        for (const m of line.matchAll(/<(?:a|img)\s[^>]*?(?:href|src)="([^"]+)"/g)) out.push({ line: i + 1, target: m[1] });
    });
    return out;
}

function wikiPages() {
    return fs.readdirSync(WIKI).filter(f => f.endsWith('.md')).sort();
}

function checkLinks(pages) {
    const problems = [];
    const pageNames = new Set(pages.map(p => p.slice(0, -3)));
    const checkAnchor = (file, anchor, where, label) => {
        if (!anchor) return;
        if (!file.endsWith('.md')) return;
        if (!anchors(file).has(decodeURIComponent(anchor).toLowerCase())) {
            problems.push(`${where}: no heading for #${anchor} in ${label}`);
        }
    };
    const checkWikiPage = (name, anchor, where) => {
        const page = name || 'Home';
        if (!pageNames.has(page)) { problems.push(`${where}: no wiki page ${page} (docs/wiki/${page}.md)`); return; }
        checkAnchor(path.join(WIKI, `${page}.md`), anchor, where, `${page}.md`);
    };
    for (const page of pages) {
        const text = fs.readFileSync(path.join(WIKI, page), 'utf8');
        for (const { line, target, wiki } of links(text)) {
            const where = `${page}:${line}`;
            let m;
            if (wiki) { checkWikiPage(target.split('#')[0], target.split('#')[1], where); continue; }
            if ((m = BLOB.exec(target))) {
                const rel = decodeURIComponent(m[2]).replace(/\/$/, '');
                const file = path.join(ROOT, rel);
                if (!fs.existsSync(file)) { problems.push(`${where}: ${rel} does not exist`); continue; }
                if (m[1] === 'blob' && fs.statSync(file).isDirectory()) problems.push(`${where}: ${rel} is a directory; use tree/main`);
                checkAnchor(file, m[3], where, rel);
                continue;
            }
            if ((m = RAW.exec(target))) {
                const rel = decodeURIComponent(m[1]);
                if (!fs.existsSync(path.join(ROOT, rel))) problems.push(`${where}: ${rel} does not exist`);
                continue;
            }
            if ((m = WIKI_URL.exec(target))) { checkWikiPage(m[1], m[2], where); continue; }
            if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;              // another site
            if (target.startsWith('#')) { checkAnchor(path.join(WIKI, page), target.slice(1), where, page); continue; }
            if (target.includes('/') || target.endsWith('.md')) {
                problems.push(`${where}: ${target} is a repository path; it breaks in the wiki. Link https://github.com/${REPO}/blob/main/… instead`);
                continue;
            }
            const [name, anchor] = target.split('#');
            checkWikiPage(name, anchor, where);
        }
    }
    return problems;
}

function gitConfig(key) {
    const r = spawnSync('git', ['config', '--get', key], { cwd: ROOT, encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : '';
}

/** Strings that must not appear in a public wiki. */
function privatePatterns() {
    const pats = [
        { what: 'an email address', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/ },
        { what: 'a home directory', re: /\/home\/[a-z_][\w.-]*|\/Users\/[A-Za-z][\w.-]*|[A-Za-z]:\\Users\\(?!<)[^\\\s]+/ },
        { what: 'a token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[abpr]-[A-Za-z0-9-]{10,})\b|\b[a-f0-9]{40,}\b/ },
    ];
    // Whoever runs this: their login, and git's identity. The repository
    // owner's name in a URL is the one identity the wiki is meant to carry, so
    // a match inside it is not counted.
    const ids = new Set();
    try { ids.add(os.userInfo().username); } catch { /* no passwd entry */ }
    ids.add(gitConfig('user.name'));
    ids.add(gitConfig('user.email'));
    for (const id of ids) {
        if (!id || id.length < 4) continue;
        const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        pats.push({ what: 'your own name or login', re: new RegExp(esc, 'i'), allowInOwner: true });
    }
    return pats;
}

function checkPrivate(pages) {
    const problems = [];
    const pats = privatePatterns();
    for (const page of pages) {
        fs.readFileSync(path.join(WIKI, page), 'utf8').split('\n').forEach((line, i) => {
            for (const p of pats) {
                const probe = p.allowInOwner ? line.replace(/TheYearIsTwentyGX/g, '') : line;
                if (p.re.test(probe)) problems.push(`${page}:${i + 1}: looks like ${p.what}`);
            }
        });
    }
    return problems;
}

function checkKeys() {
    const keys = require('./wiki-keys.js');
    const text = fs.readFileSync(keys.PAGE, 'utf8');
    const next = keys.splice(text, keys.render());
    if (next === null) return ['Keyboard-Shortcuts.md: the generated block markers are missing'];
    if (next !== text) return ['Keyboard-Shortcuts.md: the shortcut table is out of date; run `npm run wiki:keys`'];
    return [];
}

function check() {
    const pages = wikiPages();
    const problems = [];
    for (const required of ['Home.md', '_Sidebar.md', '_Footer.md']) {
        if (!pages.includes(required)) problems.push(`docs/wiki/${required} is missing`);
    }
    problems.push(...checkLinks(pages), ...checkPrivate(pages), ...checkKeys());
    return { pages, problems };
}

if (require.main === module) {
    const { pages, problems } = check();
    for (const p of problems) console.error(`  ✗ ${p}`);
    if (problems.length) {
        console.error(`wiki-check: ${problems.length} problem(s) in ${pages.length} pages`);
        process.exit(1);
    }
    console.log(`wiki-check: ${pages.length} pages, every link resolves, nothing private`);
}

module.exports = { check, slug, anchors, links, stripFences };
