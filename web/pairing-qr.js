// "Show QR" in Settings › Connect a phone: the pairing link as a QR code, drawn
// only when asked for and taken down again.
//
// The link carries the bridge's token, and a QR code is that token in a form a
// camera across the room can read. So: nothing is drawn until the button is
// pressed; it goes after a minute, on Hide, as soon as the link changes, and as
// soon as it is no longer on screen. It is offered on the same terms as the link
// itself — only a page that was handed the token, which a remote one never is —
// and not at all to a window the bridge calls remote.

import { dom, toast } from './dom.js';
import { pairToken } from './boot.js';
import { state } from './state.js';
import { qrMatrix, qrSvg } from './qr.js';

const SHOWN_MS = 60_000;
const TICK_MS = 500;

let drawn = null;       // the link on screen, or null
let until = 0;
let timer = null;

export function hidePairingQr() {
    clearInterval(timer);
    timer = null;
    drawn = null;
    dom.pairQr.hidden = true;
    dom.pairQrCode.replaceChildren();
    dom.pairQrNote.textContent = '';
    dom.pairQrBtn.textContent = 'Show QR';
    dom.pairQrBtn.setAttribute('aria-expanded', 'false');
}

/** Called whenever the link is rewritten. */
export function syncPairingQr() {
    const url = dom.pairUrl.value;
    dom.pairQrBtn.hidden = !url || !pairToken() || state.remote;
    if (drawn !== null && (drawn !== url || dom.pairQrBtn.hidden)) hidePairingQr();
}

function tick() {
    // No client rects: Settings was closed, or another part of it chosen.
    if (Date.now() >= until || !dom.pairQr.getClientRects().length) { hidePairingQr(); return; }
    dom.pairQrNote.textContent = 'Scan with the phone’s camera. Anyone who scans it can use your '
        + `sessions. Hides in ${Math.ceil((until - Date.now()) / 1000)} s.`;
}

function show() {
    const url = dom.pairUrl.value;
    if (!url || !pairToken() || state.remote) return;
    let svg;
    try {
        svg = qrSvg(qrMatrix(url), 'The pairing link as a QR code');
    } catch {
        toast('That address is too long for a QR code — copy the link instead.', 'warn');
        return;
    }
    dom.pairQrCode.replaceChildren(svg);
    dom.pairQr.hidden = false;
    dom.pairQrBtn.textContent = 'Hide QR';
    dom.pairQrBtn.setAttribute('aria-expanded', 'true');
    drawn = url;
    until = Date.now() + SHOWN_MS;
    clearInterval(timer);
    timer = setInterval(tick, TICK_MS);
    tick();
    dom.pairQr.scrollIntoView({ block: 'nearest' });
}

export function wirePairingQr() {
    dom.pairQrBtn.addEventListener('click', () => (drawn === null ? show() : hidePairingQr()));
}
