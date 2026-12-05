// The Markdown the composer's formatting tools write: wrapping and unwrapping a
// selection, links, code blocks, the line prefixes, and what Enter and Tab do
// inside a list.
//
// Pure, and nothing here imports, so test/composer-markup.test.js can pin it
// under node. composer/formatting.js is the half that needs a browser.
//
// **Only what both ends read.** Everything written here is something
// web/markdown.js draws in your own bubble and a model reads as formatting.
// Underline is not offered because Markdown has none.
//
// Every function takes the box's value and selection and answers with one edit,
// `{from, to, text, selStart, selEnd}` — replace [from, to) with `text`, then
// select [selStart, selEnd) — or null for "not mine", which leaves the key to
// the browser. One edit and never two, so each command is one Ctrl+Z.

const FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^`]*)$/;
const HR = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;

const lineStart = (v, at) => v.lastIndexOf('\n', at - 1) + 1;
const lineEnd = (v, at) => { const i = v.indexOf('\n', at); return i < 0 ? v.length : i; };
// lastIndexOf clamps a negative position to 0, which would find a newline that
// *is* the first character and put the line's start after the caret.
const startOf = (v, at) => (at <= 0 ? 0 : lineStart(v, at));

/** The value after `edit` — what the box holds once it is applied. */
export const applyEdit = (value, edit) => (edit.text === undefined
    ? value : value.slice(0, edit.from) + edit.text + value.slice(edit.to));

const caretOnly = (selStart, selEnd = selStart) => ({ selStart, selEnd });

/** The edit that turns `value` into `next`, trimmed to the part that differs. */
function diff(value, next, selStart, selEnd = selStart) {
    let a = 0;
    const max = Math.min(value.length, next.length);
    while (a < max && value[a] === next[a]) a++;
    let b = 0;
    while (b < max - a && value[value.length - 1 - b] === next[next.length - 1 - b]) b++;
    return { from: a, to: value.length - b, text: next.slice(a, next.length - b), selStart, selEnd };
}

// ── fenced code ──────────────────────────────────────────────────────────

/** Every fenced block, as the renderer sees them; an unclosed one runs to the end. */
export function fences(value) {
    const out = [];
    let open = null;
    let at = 0;
    for (const line of value.split('\n')) {
        const end = at + line.length;
        if (open) {
            const m = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
            if (m && m[1][0] === open.mark[0] && m[1].length >= open.mark.length) {
                out.push({ ...open, closeStart: at, closeEnd: end });
                open = null;
            }
        } else {
            const m = FENCE.exec(line);
            if (m) open = { openStart: at, openEnd: end, mark: m[1], info: m[2].trim() };
        }
        at = end + 1;
    }
    if (open) out.push({ ...open, closeStart: null, closeEnd: value.length });
    return out;
}

const fenceAt = (value, s, e = s) => fences(value).find(f => s >= f.openStart && e <= f.closeEnd) || null;

/** Is the line at `at` inside a fenced block's body, where Markdown is just text? */
function inCode(value, at) {
    const f = fenceAt(value, at);
    return Boolean(f && at > f.openEnd && (f.closeStart == null || at < f.closeStart));
}

function unfence(value, s, e, f) {
    const bodyStart = Math.min(f.openEnd + 1, f.closeEnd);
    const bodyEnd = f.closeStart == null ? f.closeEnd : Math.max(bodyStart, f.closeStart - 1);
    const body = value.slice(bodyStart, bodyEnd);
    const to = (p) => f.openStart + Math.max(0, Math.min(body.length, p - bodyStart));
    const next = value.slice(0, f.openStart) + body + value.slice(f.closeEnd);
    return s === e ? diff(value, next, to(s))
        : diff(value, next, f.openStart, f.openStart + body.length);
}

function wrapFence(value, s, e, lang) {
    let body = value.slice(s, e);
    if (body.endsWith('\n')) body = body.slice(0, -1);
    // A fence inside the selection would close ours early, so ours is longer.
    const runs = body.match(/^ {0,3}`{3,}/gm) || [];
    const mark = '`'.repeat(Math.max(3, ...runs.map(r => r.trim().length + 1)));
    const pre = s > 0 && value[s - 1] !== '\n' ? '\n' : '';
    const post = e < value.length && value[e] !== '\n' ? '\n' : '';
    const head = `${pre}${mark}${lang}\n`;
    const text = `${head}${body}\n${mark}${post}`;
    const start = s + head.length;
    return { from: s, to: e, text, selStart: start, selEnd: start + body.length };
}

/** A code block around the selection, or an empty one at the caret; off if in one. */
export function toggleCodeBlock(value, s, e) {
    const f = fenceAt(value, s, e);
    return f ? unfence(value, s, e, f) : wrapFence(value, s, e, '');
}

/** Give the block under the caret a language (`''` for none), making one if need be. */
export function setCodeLanguage(value, s, e, lang) {
    const f = fenceAt(value, s, e);
    if (!f) return wrapFence(value, s, e, lang);
    const line = value.slice(f.openStart, f.openEnd);
    const next = line.slice(0, line.indexOf(f.mark) + f.mark.length) + lang;
    const delta = next.length - line.length;
    const shift = (p) => (p > f.openEnd ? p + delta : Math.min(p, f.openStart + next.length));
    return { from: f.openStart, to: f.openEnd, text: next, selStart: shift(s), selEnd: shift(e) };
}

// ── inline marks ─────────────────────────────────────────────────────────

const MARK = { bold: '**', italic: '*', strike: '~~', code: '`' };

const blank = (str, from, to, fill) => str.slice(0, from) + fill.repeat(to - from) + str.slice(to);

/**
 * The runs of `kind` in one line, as `{s, e, open, close}`: the whole run
 * including its markers, and how long each marker is.
 */
function spans(line, kind) {
    const out = [];
    let text = line;
    const code = [...line.matchAll(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g)];
    if (kind === 'code') {
        return code.map(m => {
            // One space of padding each side is part of the fence, not the code.
            const pad = /^ .*[^ ].* $/.test(m[2]) ? 1 : 0;
            const n = m[1].length + pad;
            return { s: m.index, e: m.index + m[0].length, open: n, close: n };
        });
    }
    // A `**` inside a code span is two asterisks and nothing else.
    for (const m of code) text = blank(text, m.index, m.index + m[0].length, 'x');
    const take = (re, open, close = open) => {
        for (const m of text.matchAll(re)) {
            out.push({ s: m.index, e: m.index + m[0].length, open, close });
        }
    };
    if (kind === 'strike') {
        take(/~~(?=\S)[\s\S]*?\S~~/g, 2);
        return out;
    }
    // `***x***` is both at once: each kind takes its own share of the asterisks.
    const both = /(?<!\*)\*\*\*(?:[^\s*]|[^\s*][^*]*?[^\s*])\*\*\*(?!\*)/g;
    take(both, kind === 'bold' ? 2 : 1);
    for (const m of [...text.matchAll(both)]) text = blank(text, m.index, m.index + m[0].length, 'x');
    const bold = /\*\*(?=\S)[\s\S]*?\S\*\*/g;
    const under = /(?<![\w_])__(?=\S)[\s\S]*?\S__(?!\w)/g;
    if (kind === 'bold') {
        take(bold, 2);
        take(under, 2);
        return out;
    }
    for (const re of [bold, under]) {
        for (const m of [...text.matchAll(re)]) {
            const end = m.index + m[0].length;
            text = blank(blank(text, m.index, m.index + 2, '\u0001'), end - 2, end, '\u0001');
        }
    }
    take(/(?<![\w*])\*(?=[^\s*])(?:[^*\n]*?[^\s*])?\*(?![\w*])/g, 1);
    take(/(?<![\w_])_(?=[^\s_])(?:[^\n]*?[^\s_])?_(?!\w)/g, 1);
    return out;
}

/** Is the caret between an empty pair of `kind`'s markers, `**|**`? */
function emptyPair(line, at, kind) {
    const c = MARK[kind][0];
    let left = 0;
    while (line[at - left - 1] === c) left++;
    let right = 0;
    while (line[at + right] === c) right++;
    const n = Math.min(left, right);
    if (kind === 'italic') return n % 2 === 1 ? 1 : 0;
    const len = MARK[kind].length;
    return n >= len ? len : 0;
}

/** Cut the markers of `runs` out of `line`; `at()` carries a position across. */
function strip(line, runs) {
    const cuts = [];
    for (const r of runs) cuts.push([r.s, r.s + r.open], [r.e - r.close, r.e]);
    cuts.sort((a, b) => a[0] - b[0]);
    let out = '';
    let last = 0;
    for (const [a, b] of cuts) {
        if (a < last) continue;
        out += line.slice(last, a);
        last = b;
    }
    out += line.slice(last);
    const at = (p) => {
        let gone = 0;
        for (const [a, b] of cuts) if (p > a) gone += Math.min(p, b) - a;
        return p - gone;
    };
    return { line: out, at };
}

function unwrapRun(line, a, b, run) {
    const r = strip(line, [run]);
    return a === b ? { line: r.line, a: r.at(a), b: r.at(a) }
        : { line: r.line, a: r.at(Math.max(a, run.s + run.open)), b: r.at(Math.min(b, run.e - run.close)) };
}

/** Markers around [a, b) of one line, which has something in it. */
function wrapRun(line, a, b, kind) {
    while (a < b && /\s/.test(line[a])) a++;
    while (b > a && /\s/.test(line[b - 1])) b--;
    const runs = spans(line, kind);
    // A selection that cuts through a run takes the whole of it, and so does one
    // inside a code span, where a mark would only be two more characters of code.
    for (const r of kind === 'code' ? runs : [...spans(line, 'code'), ...runs]) {
        if (r.s < b && r.e > a) { a = Math.min(a, r.s); b = Math.max(b, r.e); }
    }
    // web/markdown.js draws no italic that starts or ends inside a word.
    if (kind === 'italic') {
        while (a > 0 && /\w/.test(line[a - 1]) && /\w/.test(line[a])) a--;
        while (b < line.length && /\w/.test(line[b]) && /\w/.test(line[b - 1])) b++;
    }
    const inside = runs.filter(r => r.s >= a && r.e <= b)
        .map(r => ({ ...r, s: r.s - a, e: r.e - a }));
    const inner = strip(line.slice(a, b), inside).line;
    let open = MARK[kind];
    let close = open;
    if (kind === 'italic' && inner.includes('*')) open = close = '_';
    if (kind === 'code') {
        const longest = Math.max(0, ...(inner.match(/`+/g) || []).map(r => r.length));
        const ticks = '`'.repeat(longest + 1);
        const pad = inner.startsWith('`') || inner.endsWith('`') ? ' ' : '';
        open = ticks + pad;
        close = pad + ticks;
    }
    return {
        line: line.slice(0, a) + open + inner + close + line.slice(b),
        a: a + open.length,
        b: a + open.length + inner.length,
    };
}

// The part of a line that is its structure rather than its words.
const PREFIX = /^(?: {0,3}(?:> ?)+)?(?: *(?:[-*+]|\d{1,9}[.)]) +(?:\[[ xX]\] +)?| {0,3}#{1,6} +)?/;

const enclosing = (line, a, b, kind) => spans(line, kind)
    .find(r => (a === b ? a > r.s && a < r.e : a >= r.s && b <= r.e));

/**
 * Bold, italic, strikethrough or inline code: wrap the selection, or take the
 * markers off if it already has them. With nothing selected, insert the pair with
 * the caret inside — or, at the end of a run, step out past its closing marker,
 * so Ctrl+B, type, Ctrl+B works the way it does everywhere.
 *
 * A selection over several lines is marked line by line, since a mark does not
 * carry across a list item; inline code over several lines is a code block.
 */
export function toggleInline(value, s, e, kind) {
    if (s !== e && !value.slice(s, e).trim()) e = s;
    const first = startOf(value, s);
    if (s !== e && value.slice(s, e).replace(/\n+$/, '').includes('\n')) {
        return kind === 'code' ? toggleCodeBlock(value, s, e) : toggleLines(value, s, e, kind);
    }
    // A selection that took the newline with it is still one line's worth.
    while (e > s && value[e - 1] === '\n') e--;
    const line = value.slice(first, lineEnd(value, first));
    const a = s - first;
    const b = e - first;
    const run = enclosing(line, a, b, kind);
    const done = (r) => diff(value, value.slice(0, first) + r.line + value.slice(first + line.length),
        first + r.a, first + r.b);

    if (a === b) {
        if (run) {
            if (a === run.e - run.close && run.e - run.s > run.open + run.close) {
                return caretOnly(first + run.e);
            }
            return done(unwrapRun(line, a, b, run));
        }
        const n = emptyPair(line, a, kind);
        if (n) return done({ line: line.slice(0, a - n) + line.slice(a + n), a: a - n, b: a - n });
        const m = MARK[kind];
        return { from: s, to: s, text: m + m, selStart: s + m.length, selEnd: s + m.length };
    }
    return done(run ? unwrapRun(line, a, b, run) : wrapRun(line, a, b, kind));
}

function toggleLines(value, s, e, kind) {
    const first = startOf(value, s);
    const last = lineEnd(value, value[e - 1] === '\n' ? e - 1 : e);
    const lines = value.slice(first, last).split('\n');
    let at = first;
    const segments = lines.map((line) => {
        const head = PREFIX.exec(line)[0].length;
        let a = Math.max(head, s - at);
        let b = Math.min(line.length, e - at);
        while (a < b && /\s/.test(line[a])) a++;
        while (b > a && /\s/.test(line[b - 1])) b--;
        const skip = a >= b || FENCE.test(line) || inCode(value, at);
        at += line.length + 1;
        return skip ? { line } : { line, a, b, run: enclosing(line, a, b, kind) };
    });
    const marked = segments.filter(x => x.a !== undefined);
    if (!marked.length) return null;
    const off = marked.every(x => x.run);
    let from = null;
    let to = 0;
    let offset = first;
    const out = segments.map((x) => {
        let r = x;
        if (x.a !== undefined && (off || !x.run)) {
            r = off ? unwrapRun(x.line, x.a, x.b, x.run) : wrapRun(x.line, x.a, x.b, kind);
        }
        if (r.a !== undefined) {
            if (from === null) from = offset + r.a;
            to = offset + r.b;
        }
        offset += r.line.length + 1;
        return r.line;
    });
    return diff(value, value.slice(0, first) + out.join('\n') + value.slice(last), from, to);
}

// ── links ────────────────────────────────────────────────────────────────

const URL_RE = /^(?:https?:\/\/|mailto:|www\.)\S+$/i;
const PLACEHOLDER = 'url';

// web/markdown.js ends a link's address at the first `)` or space.
const encodeUrl = (u) => (/^www\./i.test(u) ? `https://${u}` : u)
    .replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\s/g, '%20');

/**
 * Make the selection a link — as its text, or as its address if it is one — and
 * leave whatever is still missing selected. On a finished link, take it back to
 * its text; in the text of one still waiting for an address, go to the address.
 */
export function toggleLink(value, s, e) {
    const first = startOf(value, s);
    const line = value.slice(first, lineEnd(value, first));
    const a = s - first;
    const b = e - first;
    for (const m of line.matchAll(/(?<!!)\[([^\]]*)\]\(([^)\s]*)\)/g)) {
        const start = m.index;
        const end = start + m[0].length;
        if (!(a === b ? a > start && a < end : a >= start && b <= end)) continue;
        const [, text, url] = m;
        const urlAt = start + text.length + 3;
        const waiting = url === PLACEHOLDER;
        if (waiting && text && a === b && a <= start + text.length + 1) {
            return caretOnly(first + urlAt, first + urlAt + url.length);
        }
        const keep = text || (waiting ? '' : url);
        return { from: first + start, to: first + end, text: keep,
            selStart: first + start, selEnd: first + start + keep.length };
    }
    const picked = value.slice(s, e);
    const word = picked.trim();
    if (word.includes('\n')) return null;
    if (!word) {
        return { from: s, to: s, text: `[](${PLACEHOLDER})`, selStart: s + 1, selEnd: s + 1 };
    }
    const from = s + picked.indexOf(word);
    const to = from + word.length;
    if (URL_RE.test(word)) {
        return { from, to, text: `[](${encodeUrl(word)})`, selStart: from + 1, selEnd: from + 1 };
    }
    const urlAt = from + word.length + 3;
    return { from, to, text: `[${word}](${PLACEHOLDER})`,
        selStart: urlAt, selEnd: urlAt + PLACEHOLDER.length };
}

// ── line prefixes ────────────────────────────────────────────────────────

function parse(line) {
    const quote = /^(?: {0,3}(?:> ?)+)?/.exec(line)[0];
    const rest = line.slice(quote.length);
    const li = !HR.test(rest) && /^( *)([-*+]|(\d{1,9})([.)]))( +)(\[[ xX]\](?: +|$))?/.exec(rest);
    if (li) {
        return { quote, indent: li[1], marker: li[2], num: li[3] === undefined ? null : Number(li[3]),
            delim: li[4] || '', gap: li[5], task: li[6] || '', heading: '',
            content: rest.slice(li[0].length) };
    }
    const h = /^( {0,3})(#{1,6})(?: +|$)/.exec(rest);
    const indent = h ? h[1] : /^ */.exec(rest)[0];
    return { quote, indent, marker: '', num: null, delim: '', gap: '', task: '',
        heading: h ? h[2] : '', content: rest.slice(h ? h[0].length : indent.length) };
}

const prefixOf = (p) => p.quote + p.indent + (p.heading ? `${p.heading} ` : '')
    + (p.marker ? p.marker + p.gap + p.task : '');
const build = (p) => prefixOf(p) + p.content;

/** The same line as item number `n`. */
const numbered = (p, n) => ({ ...p, num: n, marker: `${n}${p.delim}` });

/**
 * Renumber the numbered siblings that follow line `i`, by `delta`, for as long as
 * they carry on from `expect`. A list numbered some other way — every item `1.` —
 * does not, and is left as written.
 */
function shiftNumbers(lines, i, quote, width, expect, delta) {
    for (; i < lines.length; i++) {
        const p = parse(lines[i]);
        if (p.quote !== quote || !lines[i].slice(quote.length).trim()) return;
        if (p.indent.length > width) continue;
        if (p.indent.length < width || p.num !== expect) return;
        lines[i] = build(numbered(p, p.num + delta));
        expect++;
    }
}

const BLOCK = {
    bullet: { has: p => /^[-*+]$/.test(p.marker) && !p.task,
        add: p => ({ ...p, marker: /^[-*+]$/.test(p.marker) ? p.marker : '-', num: null, gap: ' ', task: '', heading: '' }) },
    task: { has: p => Boolean(p.task),
        add: p => ({ ...p, marker: '-', num: null, gap: ' ', task: p.task || '[ ] ', heading: '' }) },
    numbered: { has: p => p.num !== null,
        add: (p, n) => ({ ...p, marker: `${n}.`, num: n, delim: '.', gap: ' ', task: '', heading: '' }) },
    heading: { has: p => Boolean(p.heading),
        add: p => ({ ...p, heading: '##', indent: '', marker: '', num: null, gap: '', task: '' }) },
};

/**
 * A list, quote or heading on every line the selection touches — or off, if every
 * one already has it. Lists swap for one another rather than stack.
 */
export function toggleBlock(value, s, e, kind) {
    const first = startOf(value, s);
    const last = lineEnd(value, e > s && value[e - 1] === '\n' ? e - 1 : e);
    const lines = value.slice(first, last).split('\n');
    const solo = lines.length === 1;
    let out;
    if (kind === 'quote') {
        const off = lines.every(l => /^ {0,3}>/.test(l));
        // Blank lines are quoted too, or the one quote would be two.
        out = lines.map(l => (off ? l.replace(/^ {0,3}> ?/, '') : l || solo ? `> ${l}` : '>'));
    } else {
        const rule = BLOCK[kind];
        const parsed = lines.map(parse);
        const counted = parsed.filter((p, i) => solo || lines[i].trim());
        if (!counted.length) return null;
        const off = counted.every(rule.has);
        // Numbering carries on from the item above, per level of indent.
        const next = new Map();
        if (kind === 'numbered' && first > 0) {
            const above = parse(value.slice(startOf(value, first - 1), first - 1));
            if (above.num !== null) next.set(above.indent.length, above.num + 1);
        }
        out = lines.map((l, i) => {
            if (!solo && !l.trim()) return l;
            const p = parsed[i];
            if (off) return build({ ...p, marker: '', num: null, gap: '', task: '', heading: '' });
            if (kind !== 'numbered') return build(rule.add(p));
            const width = p.indent.length;
            for (const k of [...next.keys()]) if (k > width) next.delete(k);
            const n = next.get(width) || 1;
            next.set(width, n + 1);
            return build(rule.add(p, n));
        });
    }
    const block = out.join('\n');
    const result = value.slice(0, first) + block + value.slice(last);
    if (s !== e) return diff(value, result, first, first + block.length);
    // A caret keeps its place in the words, and never lands inside the marker.
    const head = (l) => (kind === 'quote' ? /^(?: {0,3}(?:> ?)+)?/.exec(l)[0].length : prefixOf(parse(l)).length);
    const was = head(lines[0]);
    const now = head(out[0]);
    const col = s - first;
    const moved = kind === 'quote' ? col + (out[0].length - lines[0].length) : now + Math.max(0, col - was);
    return diff(value, result, first + Math.max(now, Math.min(out[0].length, moved)));
}

/** A two-column table on lines of its own, with the first heading selected. */
export function insertTable(value, s, e) {
    const at = lineEnd(value, e);
    const here = value.slice(startOf(value, at), at);
    const from = here.trim() ? at : startOf(value, at);
    const before = value.slice(0, from);
    const after = value.slice(at);
    // The renderer starts a table only after a blank line.
    const pre = !before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
    const post = !after || after.startsWith('\n\n') || after === '\n' ? '' : '\n';
    const table = '| Column | Column |\n| --- | --- |\n|  |  |';
    const start = from + pre.length + 2;
    return { from, to: at, text: pre + table + post, selStart: start, selEnd: start + 6 };
}

// ── Enter and Tab in a list ──────────────────────────────────────────────

/** The marker one level out from line `i`, or a bare bullet if there is none. */
function parentOf(lines, i, p) {
    for (let j = i - 1; j >= 0; j--) {
        const q = parse(lines[j]);
        if (q.quote !== p.quote || !lines[j].trim()) break;
        if (q.marker && q.indent.length < p.indent.length) return q;
    }
    return null;
}

function outdented(lines, i, p) {
    const up = parentOf(lines, i, p);
    if (!up) return { ...p, indent: '' };
    const moved = { ...p, indent: up.indent, marker: up.num === null ? up.marker : p.marker,
        num: null, delim: up.delim, gap: up.gap };
    return up.num === null ? moved : numbered(moved, up.num + 1);
}

/**
 * What a newline does at the caret: carry on the list or quote it is in, or —
 * on an empty item — end it. Null anywhere else, so the browser types the
 * newline as usual.
 */
export function newline(value, s, e) {
    if (s !== e) return null;
    const first = startOf(value, s);
    if (inCode(value, first)) return null;
    const end = lineEnd(value, first);
    const line = value.slice(first, end);
    const p = parse(line);
    if (!p.marker && !p.quote) return null;
    const head = prefixOf(p).length;
    if (s - first < head) return null;
    const lines = value.split('\n');
    const i = value.slice(0, first).split('\n').length - 1;

    if (!p.content.trim() && !p.heading) {
        if (p.marker && p.indent) {
            const next = build({ ...outdented(lines, i, p), content: '' });
            return { from: first, to: end, text: next, selStart: first + next.length, selEnd: first + next.length };
        }
        // Out of the list or the quote. A blank line goes with it where the line
        // above is still in one, or Markdown reads what you type next as more of it.
        const keep = p.marker ? p.quote : '';
        const above = i > 0 ? parse(lines[i - 1]) : null;
        const gap = !keep && above && (above.marker || above.quote) ? '\n' : '';
        const text = gap + keep;
        return { from: first, to: end, text, selStart: first + text.length, selEnd: first + text.length };
    }

    const item = { ...p, heading: '', task: p.task ? '[ ] ' : '', content: '' };
    const prefix = prefixOf(p.num === null ? item : numbered(item, p.num + 1));
    // Split in the middle, the second half does not keep the space it was cut at.
    const rest = value.slice(s, end).replace(/^[ \t]+/, '');
    const before = value.slice(first, s);
    lines.splice(i, 1, before, prefix + rest);
    if (p.num !== null) shiftNumbers(lines, i + 2, p.quote, p.indent.length, p.num + 1, 1);
    return diff(value, lines.join('\n'), s + 1 + prefix.length);
}

/**
 * Tab (`dir` 1) and Shift+Tab (-1) on list items, children and all. Null when
 * there is nothing to do — no list here, no item above to nest under, already at
 * the margin — which is what leaves Tab as the way out of the box.
 */
export function indentList(value, s, e, dir) {
    const first = startOf(value, s);
    const last = lineEnd(value, e > s && value[e - 1] === '\n' ? e - 1 : e);
    if (inCode(value, first)) return null;
    const lines = value.split('\n');
    const i = value.slice(0, first).split('\n').length - 1;
    const count = value.slice(first, last).split('\n').length;
    const p = parse(lines[i]);
    if (!p.marker) return null;
    const width = p.indent.length;
    // The selected lines, and anything nested under the last of them.
    let j = i + count;
    while (j < lines.length) {
        const q = parse(lines[j]);
        if (q.quote !== p.quote || !lines[j].slice(q.quote.length).trim() || q.indent.length <= width) break;
        j++;
    }
    let moved;
    let shift;
    if (dir > 0) {
        // The nearest item above at this level or further out.
        let sibling = null;
        for (let k = i - 1; k >= 0; k--) {
            const q = parse(lines[k]);
            if (q.quote !== p.quote || !lines[k].trim()) break;
            if (q.marker && q.indent.length <= width) { sibling = q.indent.length === width ? q : null; break; }
        }
        if (!sibling) return null;
        shift = sibling.marker.length + 1;
        moved = { ...p, indent: p.indent + ' '.repeat(shift) };
        if (p.num !== null) {
            // After the sibling's last child, if it has one at the new level.
            let n = 1;
            for (let k = i - 1; k >= 0; k--) {
                const q = parse(lines[k]);
                if (q.indent.length <= width) break;
                if (q.indent.length === width + shift && q.num !== null) { n = q.num + 1; break; }
            }
            moved = numbered(moved, n);
        }
    } else {
        if (!width) return null;
        moved = outdented(lines, i, p);
        shift = moved.indent.length - width;
    }
    const original = lines.slice(i, j);
    lines[i] = build(moved);
    for (let k = i + 1; k < j; k++) {
        const q = parse(lines[k]);
        const spaces = Math.max(0, q.indent.length + shift);
        lines[k] = build({ ...q, indent: ' '.repeat(spaces) });
    }
    if (p.num !== null && count === 1) {
        if (dir > 0) {
            shiftNumbers(lines, j, p.quote, width, p.num + 1, -1);
        } else {
            // What followed at the old level is now under the item that left.
            shiftNumbers(lines, j, p.quote, width, p.num + 1, -p.num);
            if (moved.num !== null) shiftNumbers(lines, j, p.quote, moved.indent.length, moved.num, 1);
        }
    }
    const result = lines.join('\n');
    if (s !== e) {
        const block = lines.slice(i, i + count).join('\n');
        return diff(value, result, first, first + block.length);
    }
    const delta = prefixOf(parse(lines[i])).length - prefixOf(parse(original[0])).length;
    return diff(value, result, first + Math.max(prefixOf(parse(lines[i])).length, s - first + delta));
}

// ── the commands ─────────────────────────────────────────────────────────

/**
 * The toolbar, left to right, `null` being a divider. Each `id` that has a
 * shortcut is a command of the same id in bridge/keymap.js.
 */
export const TOOLS = [
    { id: 'format.bold', name: 'Bold', run: (v, s, e) => toggleInline(v, s, e, 'bold') },
    { id: 'format.italic', name: 'Italic', run: (v, s, e) => toggleInline(v, s, e, 'italic') },
    { id: 'format.strike', name: 'Strikethrough', run: (v, s, e) => toggleInline(v, s, e, 'strike') },
    { id: 'format.code', name: 'Inline code', run: (v, s, e) => toggleInline(v, s, e, 'code') },
    { id: 'format.codeBlock', name: 'Code block', run: toggleCodeBlock },
    { id: 'format.link', name: 'Link', run: toggleLink },
    null,
    { id: 'format.bulletList', name: 'Bulleted list', run: (v, s, e) => toggleBlock(v, s, e, 'bullet') },
    { id: 'format.numberedList', name: 'Numbered list', run: (v, s, e) => toggleBlock(v, s, e, 'numbered') },
    { id: 'format.taskList', name: 'Task list', run: (v, s, e) => toggleBlock(v, s, e, 'task') },
    { id: 'format.quote', name: 'Quote', run: (v, s, e) => toggleBlock(v, s, e, 'quote') },
    { id: 'format.heading', name: 'Heading', run: (v, s, e) => toggleBlock(v, s, e, 'heading') },
    { id: 'format.table', name: 'Table', run: insertTable },
];

export const TOOL_BY_ID = new Map(TOOLS.filter(Boolean).map(t => [t.id, t]));

/** The languages the code block picker offers: ones web/highlight.js colours. */
export const LANGUAGES = ['js', 'ts', 'python', 'bash', 'json', 'html', 'css', 'sql', 'yaml',
    'diff', 'go', 'rust', 'csharp', 'text'];
