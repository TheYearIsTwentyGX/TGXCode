'use strict';

// The QR code Settings › Connect a phone draws (web/qr.js over the vendored
// web/vendor/qrcode.js).
//
// A pinned picture alone would only say the encoder has not changed, and a QR
// code that no phone can read looks exactly like one that can. So the decoder
// below is written from ISO/IEC 18004 rather than from the encoder: it reads the
// format bits, lifts the mask, walks the zigzag, de-interleaves the blocks,
// checks every block's Reed-Solomon syndromes are zero (which is what a scanner
// relies on) and reads the bytes back. Level M, versions 1–10, byte mode — what
// a pairing link needs.

const assert = require('assert');
const crypto = require('crypto');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

// -- a decoder ----------------------------------------------------------------

/** Level M: [EC codewords per block, [[blocks, data codewords each], ...]]. */
const BLOCKS_M = [null,
    [10, [[1, 16]]], [16, [[1, 28]]], [26, [[1, 44]]], [18, [[2, 32]]], [24, [[2, 43]]],
    [16, [[4, 27]]], [18, [[4, 31]]], [22, [[2, 38], [2, 39]]], [22, [[3, 36], [2, 37]]],
    [26, [[4, 43], [1, 44]]]];
const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
    [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
const MASKS = [
    (r, c) => (r + c) % 2 === 0, (r) => r % 2 === 0, (r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0, (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

/** The 32 valid format words: 5 data bits, BCH(15,5), masked with 0x5412. */
const FORMATS = Array.from({ length: 32 }, (_, data) => {
    let rem = data << 10;
    for (let bit = 14; bit >= 10; bit--) if (rem & (1 << bit)) rem ^= 0x537 << (bit - 10);
    return ((data << 10) | rem) ^ 0x5412;
});

function readFormat(m) {
    const n = m.length;
    const copy = (cells) => cells.reduce((word, [r, c], i) => word | ((m[r][c] ? 1 : 0) << i), 0);
    const first = copy([[0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8], [8, 7],
        [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0]]);
    const second = copy([...Array.from({ length: 8 }, (_, i) => [8, n - 1 - i]),
        ...Array.from({ length: 7 }, (_, i) => [n - 7 + i, 8])]);
    assert.strictEqual(first, second, 'the two copies of the format bits agree');
    const data = FORMATS.indexOf(first);
    assert.ok(data >= 0, 'a valid format word');
    return { level: data >> 3, mask: data & 7 };
}

/** Which modules are patterns rather than data. */
function reserved(n, version) {
    const out = Array.from({ length: n }, () => new Array(n).fill(false));
    const box = (r0, c0, h, w) => {
        for (let r = r0; r < r0 + h; r++) for (let c = c0; c < c0 + w; c++) out[r][c] = true;
    };
    box(0, 0, 9, 9);
    box(0, n - 8, 9, 8);
    box(n - 8, 0, 8, 9);
    box(6, 0, 1, n);
    box(0, 6, n, 1);
    const at = ALIGN[version];
    for (const r of at) {
        for (const c of at) {
            const onFinder = (r === 6 && c === 6) || (r === 6 && c === at[at.length - 1])
                || (c === 6 && r === at[at.length - 1]);
            if (!onFinder) box(r - 2, c - 2, 5, 5);
        }
    }
    if (version >= 7) {
        box(0, n - 11, 6, 3);
        box(n - 11, 0, 3, 6);
    }
    return out;
}

const EXP = new Array(512);
const LOG = new Array(256);
for (let i = 0, x = 1; i < 255; i++) {
    EXP[i] = EXP[i + 255] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
}
const times = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function assertCodeword(block, ec) {
    for (let i = 0; i < ec; i++) {
        const syndrome = block.reduce((acc, byte) => times(acc, EXP[i]) ^ byte, 0);
        assert.strictEqual(syndrome, 0, `Reed-Solomon syndrome ${i}`);
    }
}

function decode(m) {
    const n = m.length;
    const version = (n - 17) / 4;
    assert.ok(Number.isInteger(version) && version >= 1 && version <= 10, `version from size ${n}`);
    // The finders: dark ring, light ring, dark 3×3.
    for (const [r0, c0] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
        for (let r = 0; r < 7; r++) {
            for (let c = 0; c < 7; c++) {
                const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3));
                assert.strictEqual(m[r0 + r][c0 + c], ring !== 2, `finder at ${r0},${c0}`);
            }
        }
    }
    for (let i = 8; i < n - 8; i++) {
        assert.strictEqual(m[6][i], i % 2 === 0, 'timing row');
        assert.strictEqual(m[i][6], i % 2 === 0, 'timing column');
    }
    assert.strictEqual(m[n - 8][8], true, 'the dark module');

    const { level, mask } = readFormat(m);
    assert.strictEqual(level, 0, 'error correction level M');

    const taken = reserved(n, version);
    const bits = [];
    let upward = true;
    for (let right = n - 1; right > 0; right -= 2) {
        if (right === 6) right--;
        for (let i = 0; i < n; i++) {
            const r = upward ? n - 1 - i : i;
            for (const c of [right, right - 1]) {
                if (!taken[r][c]) bits.push((m[r][c] !== MASKS[mask](r, c)) ? 1 : 0);
            }
        }
        upward = !upward;
    }

    const [ec, groups] = BLOCKS_M[version];
    const sizes = groups.flatMap(([count, size]) => new Array(count).fill(size));
    const total = sizes.reduce((a, s) => a + s + ec, 0);
    assert.ok(bits.length >= total * 8 && bits.length < total * 8 + 8, 'the data area holds exactly these codewords');
    const words = Array.from({ length: total }, (_, i) => bits.slice(i * 8, i * 8 + 8).reduce((a, b) => (a << 1) | b, 0));

    const blocks = sizes.map(() => []);
    let at = 0;
    for (let i = 0; i < Math.max(...sizes); i++) {
        sizes.forEach((size, b) => { if (i < size) blocks[b].push(words[at++]); });
    }
    for (let i = 0; i < ec; i++) blocks.forEach(block => block.push(words[at++]));
    blocks.forEach(block => assertCodeword(block, ec));

    const data = blocks.flatMap((block, b) => block.slice(0, sizes[b]));
    const stream = data.map(w => w.toString(2).padStart(8, '0')).join('');
    assert.strictEqual(stream.slice(0, 4), '0100', 'byte mode');
    const countBits = version < 10 ? 8 : 16;
    const length = parseInt(stream.slice(4, 4 + countBits), 2);
    const bytes = Array.from({ length }, (_, i) =>
        parseInt(stream.slice(4 + countBits + i * 8, 12 + countBits + i * 8), 2));
    return { version, mask, text: Buffer.from(bytes).toString('utf8') };
}

// -- the tests ----------------------------------------------------------------

const rows = (matrix) => matrix.map(row => row.map(d => (d ? '#' : '.')).join(''));

(async () => {
    const { qrMatrix, qrPath } = await import('../web/qr.js');

    // A pinned symbol, whole. Version 1, and readable by eye as one.
    const golden = qrMatrix('TGXCode');
    assert.deepStrictEqual(decode(golden), { version: 1, mask: decode(golden).mask, text: 'TGXCode' });
    assert.strictEqual(rows(golden).join('\n'), GOLDEN.join('\n'));
    ok('a known payload gives the known symbol, and it decodes');

    const token = 'Qk3v-9sLm2_aZ7xWc0RdT4yHbN6pJ1fGuE8iOqA5rXw';
    const urls = [
        `https://lighthouse.example.ts.net/pair?token=${token}`,
        `http://192.168.1.20:45888/pair?token=${token}`,
        `http://[fd7a:115c:a1e0::1]:45888/pair?token=${token}`,
        `https://a-rather-long-machine-name.a-longer-tailnet-name.ts.net:8443/pair?token=${token}`,
    ];
    for (const url of urls) assert.strictEqual(decode(qrMatrix(url)).text, url);
    ok('pairing links decode back, byte for byte');

    // So that "it decodes" means something: one wrong data module is caught.
    const bent = qrMatrix(urls[0]).map(row => row.slice());
    bent[bent.length - 1][bent.length - 1] = !bent[bent.length - 1][bent.length - 1];
    assert.throws(() => decode(bent), /syndrome/);
    ok('the decoder rejects a symbol with a module flipped');

    // Every version from 1 to 10, which takes in both block layouts and the
    // version-information areas.
    const seen = new Set();
    for (let length = 1; length <= 213; length += 3) {
        const text = Array.from({ length }, (_, i) => token[(i * 7 + length) % token.length]).join('');
        const got = decode(qrMatrix(text));
        assert.strictEqual(got.text, text, `length ${length}`);
        seen.add(got.version);
    }
    assert.deepStrictEqual([...seen].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    ok('every length decodes, versions 1 to 10');

    const odd = 'https://münchen.example/pair?token=é';
    assert.strictEqual(decode(qrMatrix(odd)).text, odd, 'UTF-8, not the low byte of each character');
    ok('a non-ASCII host survives');

    const pinned = crypto.createHash('sha256').update(rows(qrMatrix(urls[0])).join('\n')).digest('hex');
    assert.strictEqual(pinned, GOLDEN_URL_SHA256);
    ok('the pairing link’s symbol is the pinned one');

    // The drawn path covers exactly the dark modules, inside a quiet zone of four.
    const m = qrMatrix(urls[1]);
    const drawn = m.map(row => row.map(() => false));
    for (const [, x, y, w] of qrPath(m).matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
        for (let i = 0; i < Number(w); i++) drawn[Number(y) - 4][Number(x) - 4 + i] = true;
    }
    assert.deepStrictEqual(drawn, m);
    ok('the SVG path is the matrix, four modules in');

    console.log(`qr: ${pass} passed`);
})().catch((err) => { console.error(err); process.exit(1); });

const GOLDEN = [
    '#######..##.#.#######',
    '#.....#....#..#.....#',
    '#.###.#....#..#.###.#',
    '#.###.#..#..#.#.###.#',
    '#.###.#..##.#.#.###.#',
    '#.....#.##.##.#.....#',
    '#######.#.#.#.#######',
    '..........###........',
    '#..#.##.###..#.#.....',
    '####.#.##.#...##...#.',
    '##....#####.##...#..#',
    '.##..#.....#.....#.##',
    '#.##.#####..#.#######',
    '........##.#...#.###.',
    '#######......#.#####.',
    '#.....#.##.###.#....#',
    '#.###.#..#.#..##..#.#',
    '#.###.#.#.##...##..##',
    '#.###.#..##.#..###..#',
    '#.....#..##..##......',
    '#######.#.###..#.#.#.',
];
const GOLDEN_URL_SHA256 = '87b51b11c8dd06ce516eb61f46accb2d6efed8056a064ac0ef91700e7d6a8874';
