// Review comments on a diff, and the one message they become.
//
// The logic only: no DOM, no state, no imports, so test/diff-comments.test.js runs
// it in node. The dialog that collects comments is in web/transcript/changes.js.
//
// Three decisions live here:
//
// - **The diff is parsed here, not read back out of diff2html.** The dialog reads
//   only a row's line number and side from diff2html's DOM, and everything else —
//   which lines a range covers, what they said — comes from this model of the same
//   text. diff2html escapes, highlights and word-marks what it draws, so its text
//   is not the diff any more; the agent should be quoted the diff.
//
// - **A comment carries its quote, captured when it was written.** The file moves
//   on while you review it — the agent is often still working — and a comment
//   that re-read its lines at send time would cite whatever is there now. The
//   message quotes what you were looking at.
//
// - **A line is cited on the new side when it has one.** Context and added lines
//   are numbered in the file as it is now, which is the file the agent will open.
//   Only a range of nothing but removed lines is cited by its old numbers, and
//   says so.

/**
 * A unified diff as files of lines.
 *
 * One entry per file *block*, in order, which is also diff2html's order of
 * `.d2h-file-wrapper`s — the transcript's answer is one block per edit, all
 * naming the same file, so a block is found by its index and never by its name.
 * A block with no hunks (a binary, a mode change) is left out, because
 * `renderNothingWhenEmpty` leaves it out of the page too.
 *
 * Lines are flat across hunks; a hunk's own `@@` line is in the list as
 * `{type: 'hunk'}` so a range that spans two hunks still quotes the seam.
 *
 * @param {string} text
 * @returns {Array<{path: string, lines: Array<{type: 'add'|'del'|'ctx'|'hunk',
 *           old: number|null, new: number|null, text: string}>}>}
 */
export function parseUnified(text) {
    const files = [];
    let file = null;
    let oldN = 0;
    let newN = 0;
    let inHunk = false;
    let minus = null;

    const start = (path) => {
        file = { path: path || '', lines: [] };
        files.push(file);
        inHunk = false;
    };
    const strip = (p) => p.replace(/^[ab]\//, '');

    const rows = String(text || '').split('\n');
    // The newline that ends the last line is not the start of another.
    if (rows[rows.length - 1] === '') rows.pop();
    for (const raw of rows) {
        if (raw.startsWith('diff --git ')) {
            const m = /^diff --git a\/(.*) b\/(.*)$/.exec(raw);
            start(m ? m[2] : '');
            minus = null;
            continue;
        }
        const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
        if (hunk) {
            if (!file) start('');
            oldN = Number(hunk[1]);
            newN = Number(hunk[2]);
            inHunk = true;
            file.lines.push({ type: 'hunk', old: null, new: null, text: raw });
            continue;
        }
        if (!inHunk) {
            // Headers. `--- a/x` names the file a deletion leaves behind, and
            // `+++ b/x` the one everything else is about.
            if (raw.startsWith('--- ')) minus = raw.slice(4).trim();
            else if (raw.startsWith('+++ ')) {
                const plus = raw.slice(4).trim();
                const name = plus === '/dev/null' ? minus : plus;
                // A `---`/`+++` pair with no `diff --git` above it starts a block of its own.
                if (!file || file.lines.length) start('');
                if (name && name !== '/dev/null') file.path = strip(name);
            }
            continue;
        }
        const c = raw[0];
        if (c === '+') {
            file.lines.push({ type: 'add', old: null, new: newN++, text: raw.slice(1) });
        } else if (c === '-') {
            file.lines.push({ type: 'del', old: oldN++, new: null, text: raw.slice(1) });
        } else if (c === ' ' || raw === '') {
            // An empty line inside a hunk is a context line whose space was eaten.
            file.lines.push({ type: 'ctx', old: oldN++, new: newN++, text: raw.slice(1) });
        } else if (c === '\\') {
            // `\ No newline at end of file`: about the line before, not a line.
        } else {
            // Something that is not a hunk line ends the hunk — the next header.
            inHunk = false;
        }
    }
    return files.filter(f => f.lines.some(l => l.type !== 'hunk'));
}

/**
 * The index of a line in a file, by the number the page showed and its side.
 *
 * `side` is `old` for the left pane and the first gutter column, `new` for the
 * right pane and the second. A context line is on both.
 */
export function lineIndex(file, side, n) {
    if (!file || n == null || !Number.isFinite(n)) return -1;
    return file.lines.findIndex(l => (side === 'old'
        ? (l.type === 'del' || l.type === 'ctx') && l.old === n
        : (l.type === 'add' || l.type === 'ctx') && l.new === n));
}

const prefix = { add: '+', del: '-', ctx: ' ' };

/** A line as the diff wrote it. */
const asDiff = (l) => (l.type === 'hunk' ? l.text : `${prefix[l.type]}${l.text}`);

/**
 * A comment on lines `from`..`to` (indexes into `file.lines`, either order).
 *
 * @returns {{id: string, path: string, side: 'new'|'old', start: number,
 *            end: number, quote: string[], body: string, at: number}|null}
 *   null when the range holds no line that can be cited
 */
export function makeComment(file, from, to, body, { id = null, at = Date.now() } = {}) {
    if (!file) return null;
    const lo = Math.max(0, Math.min(from, to));
    const hi = Math.min(file.lines.length - 1, Math.max(from, to));
    const span = file.lines.slice(lo, hi + 1);
    // Trim a hunk header off either end: it is a seam, not something you meant.
    while (span.length && span[0].type === 'hunk') span.shift();
    while (span.length && span[span.length - 1].type === 'hunk') span.pop();
    if (!span.length) return null;

    const onNew = span.filter(l => l.new != null);
    const side = onNew.length ? 'new' : 'old';
    const nums = side === 'new' ? onNew.map(l => l.new) : span.map(l => l.old);
    return {
        id: id || `c${at.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        path: file.path,
        side,
        start: Math.min(...nums),
        end: Math.max(...nums),
        quote: span.map(asDiff),
        body: String(body || '').trim(),
        at,
    };
}

/**
 * Where a comment sits in a file as drawn now, or null if it no longer does.
 *
 * Found by its side and first number, and believed only if the line there still
 * says what the quote says — otherwise a comment on a line the agent has since
 * rewritten would be drawn against whatever moved into its place.
 */
export function commentRange(file, c) {
    if (!file || !c || file.path !== c.path || !c.quote.length) return null;
    let from = lineIndex(file, c.side, c.start);
    if (from < 0) return null;
    // A range cited by its new numbers can open on removed lines just above them.
    if (c.side === 'new') {
        const lead = c.quote.findIndex(q => q[0] !== '-');
        from -= lead < 0 ? 0 : lead;
    }
    if (from < 0) return null;
    const to = from + c.quote.length - 1;
    if (to >= file.lines.length) return null;
    for (let i = 0; i < c.quote.length; i++) {
        if (asDiff(file.lines[from + i]) !== c.quote[i]) return null;
    }
    return { from, to };
}

/** `web/app.js:120`, `web/app.js:120-124`, or `web/app.js:40 (old)`. */
export function citation(c) {
    const lines = c.start === c.end ? `${c.start}` : `${c.start}-${c.end}`;
    return `${c.path}:${lines}${c.side === 'old' ? ' (old)' : ''}`;
}

// Past this many lines a quote is cut. The agent can open the file; a message that
// is mostly one pasted hunk buries the comments it was sent for.
const QUOTE_MAX = 30;

/** A fence longer than any run of backticks in the text, so a quote cannot close it. */
function fence(lines) {
    const longest = Math.max(2, ...lines.map(l => Math.max(0, ...(l.match(/`+/g) || []).map(r => r.length))));
    return '`'.repeat(longest + 1);
}

/** Comments in reading order: by file, then by line. */
export function sortComments(comments) {
    return [...comments].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
        || a.start - b.start || a.at - b.at);
}

/**
 * The message the comments are sent as: one instruction line, then each comment
 * with its citation, the lines it was written against, and what you said.
 */
export function composeReview(comments) {
    const list = sortComments(comments || []);
    if (!list.length) return '';
    const parts = [list.length === 1
        ? 'Review comment on your changes. Please address it, then say what you changed.'
        : `Review comments on your changes (${list.length}). Please address each one, then say what you changed.`];
    list.forEach((c, i) => {
        const shown = c.quote.slice(0, QUOTE_MAX);
        if (c.quote.length > QUOTE_MAX) shown.push(`… ${c.quote.length - QUOTE_MAX} more lines`);
        const f = fence(shown);
        parts.push([
            `${i + 1}. \`${citation(c)}\``,
            `${f}diff`, ...shown, f,
            c.body || '(no comment — look at these lines)',
        ].join('\n'));
    });
    return parts.join('\n\n');
}

/**
 * The key a "viewed" mark is kept under: a session, a file, and that file's
 * change as the drawer counts it. Another edit moves `edits` and `lastTs`, so the
 * key changes and the mark falls away by itself — nothing has to clear it.
 */
export function viewKey(sessionId, row) {
    const s = [sessionId, row.path, row.edits, row.lastTs, row.added, row.deleted].join('\0');
    // FNV-1a: a short stable string, not a security property.
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return `${sessionId}:${h.toString(36)}`;
}
