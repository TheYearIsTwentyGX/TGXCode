'use strict';

// The preview's pages (web/preview-pages.js): what the address bar shows, what
// typing in it means, the list of pages, and which pages keep-alive must leave
// alone. Then the keep-alive itself, in a real PreviewPane (web/preview.js) over
// a stub DOM — the pin is only worth anything if the clock actually honours it,
// and a page dropped under an agent fails nowhere you are looking.

const assert = require('assert');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Enough of a page for web/preview.js to load and hold iframes in node.
function fakeNode(tag = 'div') {
    const classes = new Set();
    return {
        tag, hidden: false, disabled: false, title: '', textContent: '', value: '', src: '',
        style: {}, dataset: {}, removed: false,
        classList: {
            add: (c) => classes.add(c), remove: (c) => classes.delete(c),
            toggle: (c, on) => (on ?? !classes.has(c)) ? classes.add(c) : classes.delete(c),
            contains: (c) => classes.has(c),
        },
        setAttribute() {}, addEventListener() {}, append() {}, remove() { this.removed = true; },
        select() {}, blur() {}, focus() {},
    };
}
function installDom() {
    globalThis.window = {};
    // The bridge on 127.0.0.1, so the pane's own loopback name is localhost.
    globalThis.location = { hostname: '127.0.0.1' };
    globalThis.HTMLUnknownElement = class {};
    globalThis.document = { createElement: (t) => fakeNode(t), activeElement: null };
    globalThis.ResizeObserver = class { observe() {} };
}
function paneRoot() {
    const nodes = new Map();
    return {
        querySelector: (sel) => { if (!nodes.has(sel)) nodes.set(sel, fakeNode()); return nodes.get(sel); },
        querySelectorAll: () => [],
        addEventListener() {},
    };
}

(async () => {
    const {
        displayAddress, parseAddress, pinnedPage, pageRows, agentAway, embeddedSignInRefusal,
    } = await import('../web/preview-pages.js');
    const grants = require('../app/preview-grants');

    // ── Google refusing an embedded sign-in ──
    // One table for both copies: the page's, for its own navigations, and the
    // shell's, for pop-ups the page cannot see.
    const b64 = (s) => Buffer.from(s).toString('base64').replace(/=+$/, '');
    const refusals = {
        'https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Fx&flowName=GlifWebSignIn': true,
        'https://accounts.google.com/signin/rejected': true,
        'https://accounts.google.com/v3/signin/rejected/': true,
        // authError is a base64 protobuf: 0x0a, a length, then the reason.
        [`https://accounts.google.com/signin/oauth/error?authError=${b64('\n\x14disallowed_useragent\x12x')}&client_id=1`]: true,
        [`https://accounts.google.com/signin/oauth/error/v2?authError=${b64('\n\x14disallowed_useragent').replace(/\+/g, '-').replace(/\//g, '_')}`]: true,
        'https://accounts.google.com/signin/oauth/error?authError=disallowed_useragent': true,
        // Not refusals: the sign-in itself, another OAuth error, another host.
        'https://accounts.google.com/v3/signin/identifier?continue=x': false,
        'https://accounts.google.com/o/oauth2/v2/auth?client_id=1': false,
        [`https://accounts.google.com/signin/oauth/error?authError=${b64('\n\x0fredirect_uri_mismatch')}`]: false,
        'https://accounts.google.com/signin/oauth/error?authError=%%%': false,
        'https://accounts.google.com.evil.example/v3/signin/rejected': false,
        'https://evil.example/accounts.google.com/v3/signin/rejected': false,
        'https://evil.example/v3/signin/rejected': false,
        'http://accounts.google.com/v3/signin/rejected': false,
        'https://accounts.google.com/v3/signin/rejectedness': false,
        'not a url': false,
        '': false,
    };
    for (const [url, want] of Object.entries(refusals)) {
        assert.strictEqual(embeddedSignInRefusal(url), want, `page: ${url}`);
        assert.strictEqual(grants.embeddedSignInRefusal(url), want, `shell: ${url}`);
    }
    ok('Google\'s embedded-browser refusals are recognised by URL, the same by the page and the shell');

    // ── the address bar's rule ──
    const shows = {
        'https://pcpartpicker.com/': 'pcpartpicker.com',
        'https://pcpartpicker.com/list/?q=gpu#top': 'pcpartpicker.com/list/?q=gpu#top',
        'https://example.com:8443/a': 'example.com:8443/a',
        'http://example.com/': 'http://example.com',
        'http://example.com/a?b=1': 'http://example.com/a?b=1',
        'http://localhost:5173/': 'localhost:5173',
        'http://localhost:5173/admin?tab=2': 'localhost:5173/admin?tab=2',
        'http://127.0.0.1:3000/x': '127.0.0.1:3000/x',
        'http://[::1]:8080/': '[::1]:8080',
        'https://localhost:5173/': 'localhost:5173',
    };
    for (const [url, want] of Object.entries(shows)) assert.strictEqual(displayAddress(url), want, url);
    ok('https is left off, http is shown only off loopback, a bare / is dropped');
    assert.strictEqual(displayAddress('about:blank'), 'about:blank');
    assert.strictEqual(displayAddress('not a url'), 'not a url');
    ok('anything that is not http(s) is shown as it is');

    // ── what typing means ──
    const here = 'https://pcpartpicker.com/builds/1';
    const t = (text, cur = here) => parseAddress(text, cur, '127.0.0.1');
    assert.deepStrictEqual(t(':5173'), { url: 'http://127.0.0.1:5173/', port: 5173 });
    assert.deepStrictEqual(t('5173/admin?x=1'), { url: 'http://127.0.0.1:5173/admin?x=1', port: 5173 });
    assert.deepStrictEqual(t('localhost:3000/x'), { url: 'http://localhost:3000/x', port: 3000 });
    assert.strictEqual(t('99999'), null);
    ok('a port, typed bare or with a colon, is a local page on the pane\'s loopback name');
    assert.deepStrictEqual(t('example.com/docs'), { url: 'https://example.com/docs', port: null });
    assert.deepStrictEqual(t('http://example.com'), { url: 'http://example.com/', port: null });
    assert.deepStrictEqual(t('HTTPS://Example.com/A'), { url: 'https://example.com/A', port: null });
    ok('a site is https unless http is typed');
    assert.deepStrictEqual(t('/list?q=1'), { url: 'https://pcpartpicker.com/list?q=1', port: null });
    assert.deepStrictEqual(t('docs/v1.2'), { url: 'https://pcpartpicker.com/docs/v1.2', port: null });
    assert.deepStrictEqual(t('index.html', 'http://127.0.0.1:5173/a/b'), { url: 'http://127.0.0.1:5173/index.html', port: 5173 });
    assert.strictEqual(t('/list', null), null);
    ok('a path is on the page you are on, a file name included, and nothing without one');
    assert.strictEqual(t('javascript:alert(1)'), null);
    assert.strictEqual(t('file:///etc/passwd'), null);
    assert.strictEqual(t('hello world'), null);
    assert.strictEqual(t('   '), null);
    ok('other schemes, spaces and nothing are refused');

    // ── the list of pages ──
    const entries = [
        { key: 5173, port: 5173, url: 'http://127.0.0.1:5173/admin', title: 'vite', sessionId: 's1', wcId: 11 },
        { key: 'https://pcpartpicker.com', base: 'https://pcpartpicker.com', url: 'https://pcpartpicker.com/list',
            pageTitle: 'Part List', sessionId: 's2', wcId: 12 },
        { key: 'https://example.com', base: 'https://example.com', url: 'https://example.com/', wcId: null },
    ];
    const names = { s1: 'Fix the login', s2: 'Pick a GPU' };
    const agent = { connected: true, pages: [{ webContentsId: 12, url: 'https://pcpartpicker.com/list' }],
        asks: [{ origin: 'https://example.com' }] };
    const rows = pageRows(entries, { agent, activeKey: 5173, sessionName: (id) => names[id] || null });
    assert.deepStrictEqual(rows.map(r => r.kind), ['port', 'site', 'site']);
    assert.deepStrictEqual(rows.map(r => r.label), ['vite', 'Part List', 'example.com']);
    assert.deepStrictEqual(rows.map(r => r.address), ['127.0.0.1:5173/admin', 'pcpartpicker.com/list', 'example.com']);
    assert.deepStrictEqual(rows.map(r => r.session), ['Fix the login', 'Pick a GPU', null]);
    assert.deepStrictEqual(rows.map(r => r.agent), [false, true, false]);
    assert.deepStrictEqual(rows.map(r => r.asking), [false, false, true]);
    assert.deepStrictEqual(rows.map(r => r.active), [true, false, false]);
    ok('dev-server and site pages, in order, with title, address, opener, agent and ask');
    const off = pageRows(entries, { agent: { ...agent, connected: false } });
    assert.ok(off.every(r => !r.agent));
    ok('no agent marker once the agent has disconnected');

    const mine = agentAway(rows, { sessionId: 's2', onScreenKey: null });
    assert.deepStrictEqual(mine.map(r => r.key), ['https://pcpartpicker.com']);
    assert.deepStrictEqual(agentAway(rows, { sessionId: 's1', onScreenKey: null }), []);
    assert.deepStrictEqual(agentAway(rows, { sessionId: 's2', onScreenKey: 'https://pcpartpicker.com' }), []);
    const unowned = pageRows([{ ...entries[1], sessionId: null }], { agent });
    assert.strictEqual(agentAway(unowned, { sessionId: 's1' }).length, 1);
    ok('the agent chip: in the session that opened the page, or in every one when nobody did; never while it is on screen');

    // ── which pages keep-alive leaves alone ──
    assert.strictEqual(pinnedPage(entries[1], agent), true);
    assert.strictEqual(pinnedPage(entries[2], agent), true);
    assert.strictEqual(pinnedPage(entries[0], agent), false);
    assert.strictEqual(pinnedPage(entries[1], { ...agent, connected: false }), false);
    assert.strictEqual(pinnedPage(entries[1], null), false);
    assert.strictEqual(pinnedPage({ url: 'https://example.com/deep/page', wcId: null }, { connected: false, pages: [], asks: [{ origin: 'https://example.com' }] }), true);
    ok('pinned while an agent is attached, or while its site waits on an answer');

    // ── the keep-alive clock, in the pane ──
    installDom();
    const { PreviewPane } = await import('../web/preview.js');
    const toasts = [];
    const pane = new PreviewPane({
        root: paneRoot(),
        keepAliveMinutes: () => 0.03 / 60,   // 30ms
        toast: (text) => toasts.push(text),
        onHome() {},
    });
    // The tab strip is Preact's, and this fake DOM is too thin to draw into;
    // keep-alive is what is under test here, and the strip is checked in a browser.
    pane.paintPages = () => {};
    pane.setVisible(true);
    pane.open({ port: 5173, sessionId: 's1' });
    const site = pane.entries.get(5173);
    site.wcId = 21;
    pane.setAgentState({ connected: true, pages: [{ webContentsId: 21 }], asks: [] });
    pane.setVisible(false);
    assert.strictEqual(site.timer, null);
    assert.strictEqual(site.parked, true);
    await sleep(80);
    assert.ok(pane.entries.has(5173), 'a page an agent is on outlives its keep-alive');
    ok('a page an agent is connected to is not dropped when you leave it');

    pane.setAgentState({ connected: false, pages: [], asks: [] });
    assert.ok(site.timer, 'its clock starts again once the agent lets go');
    await sleep(80);
    assert.ok(!pane.entries.has(5173));
    ok('and is dropped on the normal clock once the agent disconnects');

    // An ask pending for a page's site pins it too — and an agent that arrives
    // while the clock is running stops it from dropping the page.
    pane.open({ port: 3000 });
    const local = pane.entries.get(3000);
    pane.setVisible(true);
    pane.setVisible(false);
    assert.ok(local.timer);
    pane.setAgentState({ connected: false, pages: [], asks: [{ origin: 'http://localhost:3000' }] });
    assert.strictEqual(local.timer, null);
    await sleep(80);
    assert.ok(pane.entries.has(3000));
    ok('a page whose site has a pending ask is kept, even with its clock already running');
    pane.setAgentState({ connected: false, pages: [], asks: [] });
    await sleep(80);
    assert.ok(!pane.entries.has(3000));
    ok('and released when the ask is answered');

    // The clock running out re-checks: an agent attached since the last state.
    pane.open({ port: 4000 });
    const late = pane.entries.get(4000);
    late.wcId = 40;
    pane.setVisible(true);
    pane.setVisible(false);
    pane.agent = { connected: true, pages: [{ webContentsId: 40 }], asks: [] };   // no setAgentState yet
    await sleep(80);
    assert.ok(pane.entries.has(4000));
    assert.strictEqual(late.parked, true);
    ok('a clock that runs out on a page an agent has since taken parks it instead');

    // Rows the pane hands the menu carry who opened each page.
    pane.open({ port: 4001, sessionId: 's9' });
    assert.strictEqual(pane.rows().find(r => r.key === 4001).sessionId, 's9');
    ok('the pane\'s own rows say which session opened a page');

    // ── the sign-in hint ──
    // A pop-up the shell closed names the guest that opened it; the hint shows
    // on that page, goes with Dismiss, and stays gone after Don't show again.
    pane.open({ port: 4100 });
    const signing = pane.entries.get(4100);
    signing.wcId = 41;
    assert.strictEqual(pane.el.hint.hidden, true);
    pane.signInRefused(99);
    assert.strictEqual(pane.el.hint.hidden, true);
    pane.signInRefused(41);
    assert.strictEqual(pane.el.hint.hidden, false);
    ok('a refused pop-up shows the hint on the page that opened it, and no other id does');
    pane.open({ port: 4101 });
    assert.strictEqual(pane.el.hint.hidden, true);
    pane.open({ port: 4100 });
    assert.strictEqual(pane.el.hint.hidden, false);
    ok('the hint belongs to its page: it hides on another and is back on returning');
    pane.el.hintClose.onclick();
    assert.strictEqual(pane.el.hint.hidden, true);
    assert.strictEqual(signing.signInHint, false);
    ok('Dismiss takes it down');
    const stored = new Map();
    globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, String(v)) };
    pane.signInRefused(41);
    assert.strictEqual(pane.el.hint.hidden, false);
    pane.el.hintNever.onclick();
    assert.strictEqual(pane.el.hint.hidden, true);
    pane.signInRefused(41);
    assert.strictEqual(pane.el.hint.hidden, true);
    ok('Don\'t show again keeps it down');
    delete globalThis.localStorage;

    // ── several pages on one site, in the desktop app ──
    // A second copy of the module, loaded as the desktop shell would have it: whether
    // there is a <webview> is settled when it loads.
    const allowed = [];
    globalThis.window = { claudeShell: { capturePreview() {}, allowPreviewOrigin: async (o) => { allowed.push(o); return { ok: true }; } } };
    const views = [];
    globalThis.document.createElement = (tag) => {
        const on = {};
        const v = Object.assign(fakeNode(tag), {
            addEventListener: (k, f) => { (on[k] = on[k] || []).push(f); },
            setAttribute: (k, val) => { v[k] = val; },
            loaded: [], loadURL: async (url) => { v.loaded.push(url); v.at = url; for (const f of on['did-navigate']) f({}); },
            getURL: () => v.at || v.src, getWebContentsId: () => 100 + views.indexOf(v),
            canGoBack: () => false, canGoForward: () => false,
            go: (url) => { v.at = url; for (const f of on['did-navigate']) f({}); },
        });
        if (tag === 'webview') { views.push(v); setTimeout(() => { for (const f of on['dom-ready'] || []) f({}); }, 5); }
        return v;
    };
    const store = new Map();
    globalThis.sessionStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
    const desktop = await import('../web/preview.js?desktop');
    views.length = 0;   // the one it made to see whether it could
    const make = () => {
        const p = new desktop.PreviewPane({ root: paneRoot(), keepAliveMinutes: () => 10, toast() {}, onHome() {},
            sessionName: (id) => (id === 's1' ? 'Applications' : null) });
        p.paintPages = () => {};
        return p;
    };
    const keys = (p) => [...p.entries.keys()];
    let d = make();
    d.setVisible(true);
    d.restore();
    const one = await d.openForAgent('https://jobs.test/apply/1', { sessionId: 's1' });
    assert.deepStrictEqual(one, { ok: true, url: 'https://jobs.test/apply/1' });
    await d.openForAgent('https://jobs.test/apply/2', { sessionId: 's1' });
    assert.deepStrictEqual(keys(d), ['https://jobs.test', 'https://jobs.test#2']);
    assert.deepStrictEqual(views.map(v => v.loaded), [[], []], 'the first page was not navigated');
    assert.deepStrictEqual(d.rows().map(r => [r.opened, r.session, r.active]), [[true, 'Applications', false], [true, 'Applications', true]]);
    ok('two addresses an agent opens on one site are two pages');

    views[0].go('https://jobs.test/apply/1/step-2');
    assert.deepStrictEqual(await d.openForAgent('https://jobs.test/apply/1'), { ok: true, url: 'https://jobs.test/apply/1/step-2' });
    assert.strictEqual(d.active.key, 'https://jobs.test');
    await d.openForAgent('https://jobs.test/apply/1/step-2');
    assert.deepStrictEqual([views.length, views[0].loaded.length], [2, 0]);
    ok('an address that is already open is shown as it is, even once the page has moved on');

    assert.ok(await d.openUrl('https://jobs.test/about'));
    assert.deepStrictEqual(keys(d).at(-1), 'https://jobs.test#3');
    await sleep(15);    // a page not there yet has its src changed instead
    assert.ok(await d.openUrl('https://jobs.test/contact'));
    assert.deepStrictEqual(views.map(v => v.loaded), [[], [], ['https://jobs.test/contact']], 'the user\'s own page is navigated, as ever');
    assert.strictEqual(d.entries.get('https://jobs.test#3').agent, false);
    ok('a link the user clicks leaves an agent\'s pages alone');

    await d.openForAgent('http://127.0.0.1:5173/a');
    await d.openForAgent('http://localhost:5173/a');
    assert.strictEqual(views.at(-1).loaded.length, 0);
    await d.openForAgent('http://localhost:5173/b');
    assert.deepStrictEqual(views.at(-1).loaded, ['http://localhost:5173/b']);
    assert.strictEqual(views.length, 4);
    ok('a local port keeps its one page');

    // The window reloads: a new pane, and the shell not asked again.
    views[1].go('https://elsewhere.test/x');
    d.show('https://jobs.test#2');
    const asks = allowed.length;
    const was = views.length;
    d = make();
    d.changed();
    assert.ok(JSON.parse(store.get('tgx.preview.pages')).length, 'nothing is written over before it has been read');
    d.restore();
    assert.deepStrictEqual(keys(d), ['https://jobs.test', 'https://jobs.test#2', 'https://jobs.test#3', 5173]);
    assert.deepStrictEqual(views.slice(was).map(v => v.src), ['https://jobs.test/apply/1/step-2',
        'https://jobs.test/apply/2', 'https://jobs.test/contact', 'http://localhost:5173/b'],
    'each where it was, but one that had left its site back on it');
    assert.strictEqual(allowed.length, asks, 'restoring grants nothing');
    assert.strictEqual(d.active.key, 'https://jobs.test#2');
    assert.ok([...d.entries.values()].every(e => e.timer), 'and all of them on the keep-alive clock');
    assert.strictEqual(d.entries.get('https://jobs.test').agent, true);
    ok('a reload of the window opens the pages again, and asks the shell for nothing');

    for (const bad of [null, '{', '{}', '[null,{"key":"x","base":"javascript:1"},{"key":1,"port":"1"}]']) {
        store.set('tgx.preview.pages', bad);
        const p = make();
        p.restore();
        assert.strictEqual(p.entries.size, 0, String(bad));
    }
    ok('saved pages that make no sense are left out');

    const many = make();
    many.restored = true;
    for (let i = 0; i < 12; i++) assert.ok((await many.openForAgent(`https://jobs.test/${i}`)).ok);
    const full = await many.openForAgent('https://jobs.test/12');
    assert.strictEqual(full.ok, false);
    assert.match(full.error, /12 pages open/);
    assert.ok((await many.openForAgent('https://jobs.test/3')).ok, 'one already open is still found');
    assert.ok(await many.openUrl('https://jobs.test/mine'), 'and the user is not held to it');
    ok('an agent may have twelve pages on sites');

    console.log(`\npreview-pages: ${pass} passed`);
    process.exit(0);    // the panes' ten-minute clocks are still going
})().catch((err) => { console.error(err); process.exit(1); });
