// The composers' formatting tools: the row of buttons behind **Aa**, the
// shortcuts, and Enter and Tab inside a list. What each one writes is
// composer/markup.js; this is the half that needs a browser.
//
// **Every command is one undo step.** Each goes in through insertAt() in
// mentions.js, which splices with `execCommand('insertText')`, so Ctrl+Z takes
// it back and the box's own `input` listeners — draft save, `/` and `@`
// completion, auto-grow, find-in-message — run as they would for typing.
//
// The keys are listened for on the textarea, not on the document. The popovers'
// capture-phase map (slash.js) therefore still gets Enter and Tab first while a
// menu has rows, and a chord pressed anywhere else — Ctrl+Shift+C in the
// terminal above all — is left alone.
//
// Imports siblings that import app.js; safe for the reason every composer module
// gives — nothing here reads an import while the module evaluates.

import { el } from '../dom.js';
import { icon } from '../icons.js';
import * as keys from '../keys.js';
import { revealCaret } from './caret.js';
import {
    LANGUAGES, TOOLS, TOOL_BY_ID, indentList, newline, setCodeLanguage,
} from './markup.js';
import { insertAt } from './mentions.js';

// Whether the row is showing, for both composers at once. A matter of this
// window's furniture rather than a setting, so it stays in localStorage.
const KEY = 'composerFormatBar';
const readOpen = () => { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } };

let open = readOpen();
const wired = [];

// What a button says. Letters where a letter is the convention, a glyph where it
// is a shape.
const FACE = {
    'format.bold': ['B'], 'format.italic': ['I'], 'format.strike': ['S'],
    'format.code': ['<>'], 'format.codeBlock': [null, 'fmtCodeBlock'],
    'format.link': [null, 'fmtLink'], 'format.bulletList': [null, 'fmtBullets'],
    'format.numberedList': [null, 'fmtNumbers'], 'format.taskList': [null, 'fmtTasks'],
    'format.quote': [null, 'fmtQuote'], 'format.heading': ['H'], 'format.table': [null, 'fmtTable'],
};

/** Make one edit from markup.js in `c`'s box. */
function perform(c, edit) {
    const box = c.input;
    if (edit.text !== undefined && (edit.text || edit.from < edit.to)) {
        insertAt(c, edit.from, edit.to, edit.text);
    } else {
        box.focus();
    }
    box.setSelectionRange(edit.selStart, edit.selEnd);
    revealCaret(box);
}

function run(c, fn) {
    const box = c.input;
    if (box.disabled || box.readOnly) return false;
    const edit = fn(box.value, box.selectionStart, box.selectionEnd);
    if (!edit) return false;
    perform(c, edit);
    return true;
}

function onKey(c, sends, e) {
    if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
    const command = keys.match(e);
    if (command) {
        const tool = TOOL_BY_ID.get(command);
        if (!tool) return;
        // Whether or not it had anything to do: Ctrl+E and Ctrl+Shift+C mean
        // something to a browser, and neither should happen from this box.
        e.preventDefault();
        e.stopPropagation();
        run(c, tool.run);
        return;
    }
    if (e.ctrlKey || e.metaKey) return;
    if (e.key === 'Enter') {
        // An Enter that sends is not ours to change.
        if (!sends(e) && run(c, newline)) e.preventDefault();
    } else if (e.key === 'Tab' && !e.altKey) {
        if (run(c, (v, s, t) => indentList(v, s, t, e.shiftKey ? -1 : 1))) e.preventDefault();
    }
}

function languagePicker(c) {
    const pick = el('select', { class: 'fmt-lang', 'aria-label': 'Code block language',
        title: 'Code block language — sets it on the block the caret is in, or starts one' },
    el('option', { value: '', hidden: true }, 'Lang'),
    el('option', { value: '-' }, 'No language'),
    ...LANGUAGES.map(l => el('option', { value: l }, l)));
    pick.addEventListener('change', () => {
        const lang = pick.value === '-' ? '' : pick.value;
        pick.value = '';
        run(c, (v, s, e) => setCodeLanguage(v, s, e, lang));
    });
    return pick;
}

function build(w) {
    const nodes = [];
    for (const tool of TOOLS) {
        if (!tool) { nodes.push(el('span', { class: 'fmt-sep', 'aria-hidden': 'true' })); continue; }
        const [text, glyph] = FACE[tool.id];
        const btn = el('button', {
            class: 'fmt-btn', type: 'button', 'data-format': tool.id, 'aria-label': tool.name,
            // The box keeps its focus and its selection, which is what the
            // button is about to act on.
            onmousedown: (e) => e.preventDefault(),
            onclick: () => run(w.c, tool.run),
        }, text || icon(glyph, 15));
        w.buttons.push([btn, tool]);
        nodes.push(btn);
        if (tool.id === 'format.codeBlock') nodes.push(languagePicker(w.c));
    }
    w.bar.replaceChildren(...nodes);
}

function paint() {
    for (const w of wired) {
        w.bar.hidden = !open;
        w.toggle.setAttribute('aria-pressed', String(open));
        w.toggle.title = open ? 'Hide formatting tools' : 'Formatting tools';
    }
}

/** The buttons' tooltips, which name whatever each command is bound to now. */
export function paintFormatHints() {
    for (const w of wired) {
        for (const [btn, tool] of w.buttons) btn.title = keys.hint(tool.name, tool.id);
    }
}

/**
 * Give composer `c` the tools.
 *
 * @param {object} parts
 * @param {HTMLElement} parts.bar the empty row the buttons are drawn into
 * @param {HTMLElement} parts.toggle the button that shows and hides it
 * @param {(e: KeyboardEvent) => boolean} parts.sends does this Enter send? Where
 *   it does, the list keys stay out of its way
 */
export function wireFormatting(c, { bar, toggle, sends }) {
    const w = { c, bar, toggle, buttons: [] };
    wired.push(w);
    build(w);
    toggle.addEventListener('mousedown', (e) => e.preventDefault());
    toggle.addEventListener('click', () => {
        open = !open;
        try { localStorage.setItem(KEY, open ? '1' : '0'); } catch { /* private mode */ }
        paint();
    });
    c.input.addEventListener('keydown', (e) => onKey(c, sends, e));
    paint();
    paintFormatHints();
}
