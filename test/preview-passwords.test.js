'use strict';

// Password fields in the preview: bridge/preview-passwords.js, through the real
// Connection of bridge/preview-secrets.js. What is worth pinning is what fails
// without a sound: a password an agent can read, a page's own script that stops
// getting the value, and a common word blanked out of everything.
//
// The page is a stub with just enough DOM to run the script the relay puts in
// Playwright's world, and two worlds over it: the page's, where a value is what it
// is, and Playwright's, where the script ran. The script was also run in Chromium
// under @playwright/mcp 0.0.88, by hand. The wiring in bridge/preview-mcp.js is
// covered in preview-secrets.test.js.

const assert = require('assert');
const vm = require('vm');

const { PageRedactor, Connection } = require('../bridge/preview-secrets');
const { Passwords, PasswordWatch, MASK, BINDING, findable } = require('../bridge/preview-passwords');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };
const later = (ms = 5) => new Promise(r => setTimeout(r, ms));

const WORLD = '__playwright_utility_world_page@1';
const S = 'session-1';

/** A document of inputs; `world()` is a fresh set of prototypes over it, as an isolated world is. */
function stubPage() {
    const nodes = [];
    const worlds = [];
    const page = {
        add(type, value = '', attrs = {}) { const n = { type, value, attrs }; nodes.push(n); return n; },
        setType(node, type) {
            const oldValue = node.type;
            node.type = type;
            for (const w of worlds) w.mutated(node, oldValue);
        },
        /** The user types `text` a character at a time, and leaves the field unless told not to. */
        type(node, text, leave = true) {
            for (const c of text) { node.value += c; for (const w of worlds) w.fire('input', node); }
            if (leave) for (const w of worlds) w.fire('change', node);
        },
        world() {
            const wrappers = new Map();
            const heard = [];
            let observe = null;
            class HTMLInputElement {
                constructor(n) { this.n = n; }
                get value() { return this.n.value; }
                set value(v) { this.n.value = v; }
                get type() { return this.n.type; }
                getAttribute(k) { return this.n.attrs[k] ?? null; }
            }
            const wrap = (n) => { if (!wrappers.has(n)) wrappers.set(n, new HTMLInputElement(n)); return wrappers.get(n); };
            const ctx = vm.createContext({
                HTMLInputElement,
                document: { querySelectorAll: () => nodes.map(wrap) },
                addEventListener: (type, f, capture) => { assert.strictEqual(capture, true); heard.push([type, f]); },
                MutationObserver: class { constructor(f) { observe = f; } observe() {} },
            });
            const w = {
                ctx,
                read: (n) => wrap(n).value,
                write: (n, v) => { wrap(n).value = v; },
                fire: (type, n) => heard.filter(h => h[0] === type).forEach(h => h[1]({ composedPath: () => [wrap(n)] })),
                mutated: (n, oldValue) => observe && observe([{ target: wrap(n), oldValue }]),
            };
            worlds.push(w);
            return w;
        },
    };
    return page;
}

/** Playwright, the relay and a page. `seen` is all that Playwright was sent. */
function setup({ passwords = new Passwords(), page = stubPage(), connect = true } = {}) {
    const s = { page, passwords, seen: [], bindings: [], redactor: new PageRedactor(), captures: [], fields: [], masked: [] };
    const events = [];
    const reply = (m, result) => queueMicrotask(() => s.emit({ id: m.id, sessionId: m.sessionId, result }));
    s.emit = (m) => s.conn.fromPage(Buffer.from(JSON.stringify({ sessionId: S, ...m })));
    s.conn = new Connection({
        redactor: s.redactor, passwords, Watch: PasswordWatch, pending: new Map(), resolve: async () => ({}),
        toClient: (m) => s.seen.push(Buffer.isBuffer(m) ? JSON.parse(m) : m),
        toPage: (raw) => {
            const m = Buffer.isBuffer(raw) ? JSON.parse(raw) : raw;
            events.push(m.method);
            const p = m.params || {};
            if (m.method === 'Runtime.addBinding') {
                assert.strictEqual(p.executionContextName, WORLD, 'in Playwright\'s world only');
                s.bindings.push(p.name);
            }
            if (m.method === 'Page.getFrameTree') return reply(m, { frameTree: { frame: { id: 'F', securityOrigin: 'https://a.test' } } });
            if (m.method === 'Page.createIsolatedWorld' && p.worldName !== WORLD) return reply(m, { executionContextId: 99 });
            if (m.method === 'Runtime.evaluate' && p.contextId === 99) {
                if (p.expression === '__tgx.scan()') return reply(m, { result: { value: { text: 'Password', fields: s.fields } } });
                if (p.expression.startsWith('__tgx.mask')) { s.masked.push(p.expression); return reply(m, { result: { value: true } }); }
                return reply(m, { result: {} });
            }
            if (m.method === 'Runtime.evaluate' && s.world) vm.runInContext(p.expression, s.world.ctx);
            if (m.method === 'Page.captureScreenshot') return reply(m, { data: 'x' });
            return reply(m, {});
        },
    });
    s.events = events;
    s.client = (method, params = {}) => s.conn.fromClient(Buffer.from(JSON.stringify({ id: 1, method, params, sessionId: S })));
    /** A new document: its Playwright world is announced, and the script runs there. */
    s.document = () => {
        s.world = page.world();
        const binding = s.bindings.at(-1);
        s.world.ctx[binding] = (payload) => s.emit({ method: 'Runtime.bindingCalled', params: { name: binding, payload } });
        s.emit({ method: 'Runtime.executionContextCreated', params: { context: { id: 5, name: WORLD } } });
    };
    /** What Playwright is told a script returned. */
    s.returns = (value) => { s.seen.length = 0; s.emit({ id: 9, result: { result: { value } } }); return s.seen[0].result.result.value; };
    s.console = (text) => s.emit({ method: 'Runtime.consoleAPICalled', params: { args: [{ type: 'string', value: text }] } });
    if (connect) {
        s.client('Page.addScriptToEvaluateOnNewDocument', { source: '', worldName: WORLD });
        s.client('Page.createIsolatedWorld', { frameId: 'F', worldName: WORLD });
        s.document();
    }
    return s;
}

(async () => {
    {
        const page = stubPage();
        const [pw, pin, empty, user, shown] = [page.add('password'), page.add('password', '1234'), page.add('password'),
            page.add('text'), page.add('text', 'Shown-pass-1', { autocomplete: 'section-a current-password' })];
        const s = setup({ page });
        assert.strictEqual(s.bindings.length, 1, 'one binding, however often the world is asked for');
        assert.ok(s.events.indexOf('Runtime.addBinding') < s.events.indexOf('Runtime.evaluate'));
        page.type(pw, 'Hunter2-hunter2');
        page.type(user, 'someone@a.test');
        const { read } = s.world;
        assert.deepStrictEqual([pw, pin, empty, user, shown].map(read), [MASK, MASK, '', 'someone@a.test', MASK]);
        assert.strictEqual(page.world().read(pw), 'Hunter2-hunter2', 'the page\'s own scripts have the value');
        s.world.write(pw, 'Set-by-script-1');
        assert.strictEqual(pw.value, 'Set-by-script-1', 'and a value can still be set');
        page.setType(pin, 'text');
        assert.strictEqual(read(pin), MASK, 'a field that was a password field stays one');
        const prefilled = page.add('password', 'sk-1');
        page.setType(prefilled, 'text');
        assert.strictEqual(read(prefilled), MASK, 'also when nothing was typed or read before it was shown');
        assert.ok(!s.seen.some(m => m.method === 'Runtime.bindingCalled'), 'and Playwright hears nothing of the binding');
        assert.ok(s.seen.some(m => m.method === 'Runtime.executionContextCreated'), 'but of its world it does');
        ok('a snapshot reads [password] for a filled password field, and the page is as it was');
    }

    {
        const page = stubPage();
        const pw = page.add('password');
        const s = setup({ page });
        const plain = { list: ['Hunter2-hunter2', 1] };
        assert.deepStrictEqual(s.returns(plain), plain, 'nothing is replaced before there is a password');
        page.type(pw, 'Hunter2-hunter2', false);
        assert.strictEqual(s.returns('Hunter2-hunter2'), MASK, 'what a script returns');
        assert.strictEqual(s.returns('<input value="Hunter2-hunter2">'), `<input value="${MASK}">`);
        assert.strictEqual(s.returns(15), 15);
        s.seen.length = 0;
        s.console('sending Hunter2-hunter2');
        const bytes = Buffer.from('{"pw":"Hunter2-hunter2"}').toString('base64');
        s.emit({ method: 'Network.requestWillBeSent', params: { request: { url: 'https://a.test/?p=Hunter2%2Dhunter2', postDataEntries: [{ bytes }] } } });
        assert.strictEqual(s.seen[0].params.args[0].value, `sending ${MASK}`);
        assert.strictEqual(s.seen[1].params.request.url, `https://a.test/?p=${MASK}`);
        assert.strictEqual(Buffer.from(s.seen[1].params.request.postDataEntries[0].bytes, 'base64').toString(), `{"pw":"${MASK}"}`);
        assert.strictEqual(s.returns('Hunter2-'), 'Hunter2-', 'what was half typed is not looked for');
        page.type(pw, '', true);
        pw.value = '';
        page.type(pw, 'Another-one-2');
        assert.strictEqual(s.returns('Hunter2-hunter2 Another-one-2'), `${MASK} ${MASK}`, 'an earlier password still is');
        s.document();
        assert.strictEqual(s.returns('Another-one-2'), MASK, 'and so after a navigation');
        s.redactor.add('SITE_PASSWORD', 'Another-one-2');
        assert.strictEqual(s.returns('Another-one-2'), '[secret:SITE_PASSWORD]', 'a stored secret keeps its name');
        ok('the console, the network and a script\'s answer have it replaced');
    }

    {
        for (const v of ['1234', 'admin', 'password', 'Password', 'contraseña', 'short-1']) assert.ok(!findable(v), v);
        for (const v of ['password1', 'correct horse', '12345678', 'Hunter2-hunter2']) assert.ok(findable(v), v);
        const page = stubPage();
        const pw = page.add('password');
        const s = setup({ page });
        page.type(pw, 'password');
        assert.strictEqual(s.returns('type=password'), 'type=password');
        assert.strictEqual(s.world.read(pw), MASK, 'though the field itself is masked all the same');
        const p = new Passwords();
        for (let i = 0; i < 500; i++) p.note(`f${i}`, `value-${i}-of-many`, true);
        assert.ok(p.values.size <= 64, 'a page cannot fill the memory');
        assert.strictEqual(p.deep('value-499-of-many'), MASK);
        ok('a short value or a plain word is masked in its field and left alone elsewhere');
    }

    {
        const s = setup({ connect: false, page: stubPage() });
        const pw = s.page.add('password', 'Typed-before-1');
        s.client('Runtime.enable');
        s.console('early Typed-before-1');
        assert.ok(!s.seen.some(m => m.method === 'Runtime.consoleAPICalled'), 'not passed on before the page was looked at');
        s.client('Page.createIsolatedWorld', { frameId: 'F', worldName: WORLD });
        s.document();
        assert.strictEqual(s.world.read(pw), MASK);
        const texts = () => s.seen.filter(m => m.method === 'Runtime.consoleAPICalled').map(m => m.params.args[0].value);
        assert.deepStrictEqual(texts(), [`early ${MASK}`]);
        s.console('and later');
        assert.deepStrictEqual(texts(), [`early ${MASK}`, 'and later'], 'in order, and at once from then on');
        // A page that cannot be looked at: a worker has no such world.
        const w = setup({ connect: false });
        w.client('Runtime.enable');
        w.console('from a worker');
        await later(1700);
        assert.ok(w.seen.some(m => m.method === 'Runtime.consoleAPICalled'), 'held for a moment only');
        const gone = setup({ connect: false });
        gone.client('Runtime.enable');
        gone.console('x');
        gone.conn.close();
        ok('what was typed and logged before the agent came is masked too');
    }

    {
        const page = stubPage();
        const pw = page.add('password');
        const s = setup({ page });
        s.client('Page.captureScreenshot');
        await later();
        assert.ok(!s.events.includes('Page.getFrameTree'), 'a picture is taken as ever until there is a password');
        page.type(pw, '1234');
        s.fields = ['someone', '1234', ''];
        s.seen.length = 0;
        s.client('Page.captureScreenshot');
        await later(20);
        assert.deepStrictEqual(s.masked, ['__tgx.mask([1])'], 'a shown password is covered, at any length');
        assert.deepStrictEqual(s.seen.at(-1).result, { data: 'x' });
        ok('a password shown by the page is covered for a picture, and the page\'s text does not stop one');
    }

    {
        const s = setup();
        const name = `${BINDING}anothers`;
        s.seen.length = 0;
        s.emit({ method: 'Runtime.bindingCalled', params: { name, payload: JSON.stringify(['f', 'From-elsewhere-1', true]) } });
        s.emit({ method: 'Runtime.bindingCalled', params: { name, payload: 'not json' } });
        s.emit({ method: 'Runtime.bindingCalled', params: { name: 'pages-own', payload: 'x' } });
        assert.deepStrictEqual(s.seen.map(m => m.params.name), ['pages-own']);
        assert.strictEqual(s.returns('From-elsewhere-1'), MASK);
        ok('a report for another session on the page is used and never passed on');
    }

    console.log(`\n${pass} preview-passwords checks passed`);
    process.exit(0);
})().catch((err) => { process.stderr.write(`${err.stack || err}\n`); process.exit(1); });
