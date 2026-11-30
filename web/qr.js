// A string as a QR code: the module matrix, and an SVG of it.
//
// The encoder is web/vendor/qrcode.js — qrcode-generator 2.0.4 (MIT, Kazuhiko
// Arase), its dist/qrcode.mjs renamed and unmodified. It is ESM, so it is
// imported (docs/vendoring.md). Level M, and the smallest version that holds
// the text.
//
// The one caller is the pairing link (web/pairing-qr.js), which carries the
// bridge's token. test/qr.test.js decodes what this produces with a decoder of
// its own.

import qrcode from './vendor/qrcode.js';

/**
 * `text` as rows of booleans, true for a dark module. Without the quiet zone.
 * Encoded as UTF-8 bytes, which is what a scanner assumes of byte mode; the
 * library itself keeps only the low byte of each character.
 *
 * @param {string} text
 * @returns {boolean[][]}
 */
export function qrMatrix(text) {
    const code = qrcode(0, 'M');
    code.addData(String.fromCharCode(...new TextEncoder().encode(text)), 'Byte');
    code.make();
    const n = code.getModuleCount();
    return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (__, c) => code.isDark(r, c)));
}

/** The light border a scanner needs, in modules. The standard says four. */
const QUIET = 4;

/** One path for every dark module, a run of them along a row as one rectangle. */
export function qrPath(matrix) {
    let d = '';
    matrix.forEach((row, y) => {
        for (let x = 0; x < row.length; x++) {
            if (!row[x]) continue;
            let end = x;
            while (row[end + 1]) end++;
            d += `M${x + QUIET} ${y + QUIET}h${end - x + 1}v1h-${end - x + 1}z`;
            x = end;
        }
    });
    return d;
}

/**
 * An `<svg>` of the matrix, built node by node so the page's CSP has nothing to
 * object to. Always black on white, whatever the theme: not every scanner reads
 * an inverted code.
 */
export function qrSvg(matrix, label) {
    const NS = 'http://www.w3.org/2000/svg';
    const size = matrix.length + QUIET * 2;
    const make = (tag, attrs) => {
        const node = document.createElementNS(NS, tag);
        for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
        return node;
    };
    const svg = make('svg', {
        viewBox: `0 0 ${size} ${size}`, role: 'img', 'aria-label': label, 'shape-rendering': 'crispEdges',
    });
    svg.append(
        make('rect', { width: size, height: size, fill: '#fff' }),
        make('path', { d: qrPath(matrix), fill: '#000' }),
    );
    return svg;
}
