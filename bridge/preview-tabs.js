'use strict';

// Several preview pages for one agent: what bridge/preview-mcp.js has to know about
// them beyond what Playwright says.
//
// Playwright lists and selects the preview's pages by itself. What it gets wrong comes
// from its taking the browser for its own, when the pages are the user's:
//
//  - **With no page, it opens one.** Every page tool starts by making sure there is a
//    tab, `browser_tabs list` included, and the shell refuses (`Target.createTarget`,
//    app/preview-cdp.js): a page opens only through the approval in open_in_preview. The
//    refusal stands, and the agent is told there is no page rather than shown a protocol
//    error. The same happens for a moment after a page opens, before Playwright has
//    attached to it, and then the call is sent again.
//  - **It does not say a page has gone.** A window that reloads takes every page with it,
//    and anything typed there. Playwright's next list is just shorter, or fails. So the
//    pages are followed on their way past, and the agent is told what closed.
//  - **It waits for ever for a page it asked to close.** The refusal is swallowed, and it
//    goes on waiting for the page to go. So that call never reaches it.
//
// What is here is the bookkeeping and the words; the calls are in preview-mcp.js.

const URL_MAX = 300;
const LOST_MAX = 10;

const NO_PAGES = 'No pages are open in the preview. Open one with open_in_preview.';
const NOT_READY = 'A page is open in the preview but did not answer yet. Try again in a moment.';
const NO_CLOSE = 'Not closed: pages in the preview belong to the user, who closes them with the × on the tab. '
    + 'Leave it open, and say so if you are done with it.';
const NEW_NEEDS_URL = 'Pass the url to open. A page opens in the user\'s preview, which asks them first for a site they have not allowed.';
const NO_ISOLATED = 'isolatedContext is not available: every page in the preview shares the user\'s own cookies. Leave it out.';
const TABS_DESCRIPTION = 'List or select a page in the user\'s preview, or open one. "new" needs a url and works as '
    + 'open_in_preview does: the user is asked first about a site they have not allowed. "close" is not available: the '
    + 'pages are the user\'s. Selecting a page does not change which one the user is looking at.';

/** Whether a tool's result is Playwright failing to open a page of its own. */
function refusedNewPage(result) {
    return Boolean(result && result.isError
        && (result.content || []).some(c => /Protocol error \(Target\.createTarget\): TGXCode:/.test(c.text || '')));
}

/** The tabs in what browser_tabs answered: [{index, url}]. */
function parseTabs(result) {
    const text = ((result && result.content) || []).map(c => c.text || '').join('\n');
    const tabs = new Map();
    for (const m of text.matchAll(/^- (\d+): (?:\(current\) )?\[.*\]\((.*)\)$/gm)) {
        if (!tabs.has(m[1])) tabs.set(m[1], { index: Number(m[1]), url: m[2] });
    }
    return [...tabs.values()];
}

/**
 * The preview's pages as they pass the relay. It outlives a connection: Playwright drops
 * one and makes another, and a page that is still there afterwards has not closed.
 */
class PageLog {
    constructor() {
        this.pages = new Map();     // targetId -> {url, sessionId}
        this.lost = [];
        this.refusals = 0;          // how many times Playwright was refused a page of its own
        this.attaching = null;      // the id of this connection's Target.setAutoAttach
    }

    /** A new connection: which pages are still there is not known until it has attached. */
    connected() {
        this.attaching = null;
        for (const p of this.pages.values()) p.sessionId = null;
    }

    /** A message from Playwright, as bytes. */
    fromClient(raw) {
        if (!raw.includes('"Target.createTarget"') && !raw.includes('"Target.setAutoAttach"')) return;
        const m = parse(raw);
        if (!m || m.sessionId) return;
        if (m.method === 'Target.createTarget') this.refusals++;
        if (m.method === 'Target.setAutoAttach' && m.params && m.params.autoAttach) this.attaching = m.id;
    }

    /** A message from the shell, as bytes. */
    fromPage(raw) {
        if (this.attaching !== null && raw.includes(`"id":${this.attaching}`)) {
            const m = parse(raw);
            if (m && m.id === this.attaching && !m.sessionId) {
                // The shell announces every page it has before it answers this.
                this.attaching = null;
                for (const [id, p] of this.pages) if (!p.sessionId) this._close(id);
                return;
            }
        }
        if (!/"method":"(Target\.(at|de)tached|Page\.(frameNavigated|navigatedWithinDocument)")/.test(raw.toString('latin1', 0, 4096))) return;
        const m = parse(raw);
        const p = (m && m.params) || {};
        if (m.method === 'Target.attachedToTarget' && !m.sessionId && p.targetInfo) {
            this.pages.set(p.targetInfo.targetId, { url: p.targetInfo.url || '', sessionId: p.sessionId });
        } else if (m.method === 'Target.detachedFromTarget' && !m.sessionId) {
            for (const [id, page] of this.pages) if (page.sessionId === p.sessionId) this._close(id);
        } else if (m.sessionId) {
            const page = [...this.pages.entries()].find(([, x]) => x.sessionId === m.sessionId);
            if (!page) return;
            if (m.method === 'Page.frameNavigated' && p.frame && !p.frame.parentId) page[1].url = p.frame.url || '';
            else if (m.method === 'Page.navigatedWithinDocument' && p.frameId === page[0]) page[1].url = p.url || '';
        }
    }

    _close(targetId) {
        const { url } = this.pages.get(targetId);
        this.pages.delete(targetId);
        if (!url || url === 'about:blank') return;
        this.lost.push(url);
        if (this.lost.length > LOST_MAX) this.lost.shift();
    }

    /** What closed since this was last asked, as a sentence for the agent, or null. */
    takeLost() {
        if (!this.lost.length) return null;
        const urls = this.lost.splice(0).map(u => (u.length > URL_MAX ? `${u.slice(0, URL_MAX)}…` : u));
        return `Closed in the preview since your last call:\n${urls.map(u => `- ${u}`).join('\n')}\n`
            + 'Anything typed there is lost. One that is listed again was opened afresh, so check it before going on.';
    }
}

function parse(raw) {
    try { return JSON.parse(raw.toString('utf8')); } catch { return null; }
}

module.exports = {
    PageLog, refusedNewPage, parseTabs,
    NO_PAGES, NOT_READY, NO_CLOSE, NEW_NEEDS_URL, NO_ISOLATED, TABS_DESCRIPTION,
};
