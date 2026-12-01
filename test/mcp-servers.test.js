'use strict';

// The MCP servers both runtimes know about — bridge/mcp-servers.js.
//
// HOME, CLAUDE_CONFIG_DIR, CODEX_HOME and the XDG directories are redirected
// before anything is required: config.js resolves them at load, and this module
// writes to `.claude.json`. The assertions below re-check before any write.
//
// Claude's writes go through `claude mcp`, which here is a stub that keeps the
// same files the real CLI does and logs every call with its stdin — that log is
// how "the token went over stdin, not argv" is checked. When a real `claude` is
// on PATH, one more case runs it against the scratch files, so a CLI that moves
// where a scope lives fails here rather than in somebody's window.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

let realClaude = null;
try { realClaude = execFileSync('sh', ['-c', 'command -v claude'], { encoding: 'utf8' }).trim() || null; } catch { /* none */ }

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-servers-test-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.TGXCODE_ROOTS = home;
process.env.CLAUDE_CONFIG_DIR = path.join(home, 'claude-config');
process.env.CODEX_HOME = path.join(home, 'codex-home');
process.env.XDG_CACHE_HOME = path.join(home, 'cache');
process.env.XDG_DATA_HOME = path.join(home, 'data');
// What a bridge started from inside a Claude Code session inherits, and what
// makes a real `claude mcp add-json -` refuse stdin. The module must strip it.
process.env.CLAUDE_CODE_CHILD_SESSION = '1';

const cfg = require('../bridge/config.js');
const mcp = require('../bridge/mcp-servers.js');

assert.ok(cfg.CLAUDE_JSON.startsWith(home), `refusing to run: ${cfg.CLAUDE_JSON} is not inside ${home}`);
assert.ok(mcp.homes().claudeHome.startsWith(home), 'refusing to run: the Claude config dir is not inside the temp home');
assert.ok(mcp.homes().trash.startsWith(home), 'refusing to run: the trash is not inside the temp home');

const stub = path.join(home, 'fake-claude.js');
const callLog = path.join(home, 'calls.ndjson');
fs.mkdirSync(cfg.CLAUDE_CONFIG_HOME, { recursive: true });

// `claude mcp add-json -s <scope> <name> -`, `remove -s <scope> <name>` and
// `list`, on the same files the real CLI uses. Local scope keys on the cwd,
// which the test makes a git root so it matches localKey(). FAIL_ADD names a
// server whose add fails, for the rollback case.
fs.writeFileSync(stub, `#!${process.execPath}
'use strict';
const fs = require('fs');
const path = require('path');
const argv = process.argv.slice(2);
const file = path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json');
const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
const write = (d) => fs.writeFileSync(file, JSON.stringify(d, null, 2));
let stdin = '';
try { stdin = argv.includes('-') ? fs.readFileSync(0, 'utf8') : ''; } catch {}
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify({ argv, stdin, cwd: process.cwd(),
    child: process.env.CLAUDE_CODE_CHILD_SESSION || null }) + '\\n');
if (argv[0] !== 'mcp') process.exit(2);
const scope = argv[argv.indexOf('-s') + 1];
const mcpJson = path.join(process.cwd(), '.mcp.json');
const where = (d) => scope === 'user' ? (d.mcpServers = d.mcpServers || {})
    : ((d.projects = d.projects || {})[process.cwd()] = d.projects[process.cwd()] || {}, d.projects[process.cwd()].mcpServers = d.projects[process.cwd()].mcpServers || {});
if (argv[1] === 'add-json') {
    if (process.env.CLAUDE_CODE_CHILD_SESSION) { console.error('Reading the JSON from stdin is refused inside a Claude Code session'); process.exit(1); }
    const name = argv[4];
    if (process.env.FAIL_ADD && name === process.env.FAIL_ADD) { console.error('bad entry, token ' + JSON.stringify(stdin)); process.exit(1); }
    const entry = JSON.parse(stdin);
    if (scope === 'project') {
        let m = {}; try { m = JSON.parse(fs.readFileSync(mcpJson, 'utf8')); } catch {}
        m.mcpServers = m.mcpServers || {};
        if (m.mcpServers[name]) { console.error('exists'); process.exit(1); }
        m.mcpServers[name] = entry; fs.writeFileSync(mcpJson, JSON.stringify(m, null, 2)); process.exit(0);
    }
    const d = read(); const w = where(d);
    if (w[name]) { console.error('exists'); process.exit(1); }
    w[name] = entry; write(d); process.exit(0);
}
if (argv[1] === 'remove') {
    const name = argv[4];
    if (scope === 'project') {
        const m = JSON.parse(fs.readFileSync(mcpJson, 'utf8')); delete m.mcpServers[name];
        fs.writeFileSync(mcpJson, JSON.stringify(m, null, 2)); process.exit(0);
    }
    const d = read(); const w = where(d);
    if (!w[name]) { console.error('No MCP server named ' + name); process.exit(1); }
    delete w[name]; write(d); process.exit(0);
}
if (argv[1] === 'list') {
    console.log('Checking MCP server health…\\n');
    console.log('gh: npx gh-mcp  - ✔ Connected');
    console.log('plugin:tools:lint: node lint.js  - ✘ Failed to connect — timed out');
    console.log('claude.ai Gmail: https://g.test/mcp (HTTP) - ! Needs authentication');
    process.exit(0);
}
process.exit(2);
`, { mode: 0o755 });
mcp.setClaudeBin(stub);

const calls = () => (fs.existsSync(callLog) ? fs.readFileSync(callLog, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []);
const resetCalls = () => fs.rmSync(callLog, { force: true });

let passed = 0;
const ok = (name) => { passed += 1; console.log(`  ok  ${name}`); };
async function rejectsCode(p, code, name) {
    let err;
    try { await p; } catch (e) { err = e; }
    assert.ok(err, `${name}: expected a refusal`);
    assert.strictEqual(err.code, code, `${name}: ${err.message}`);
    return err;
}

// The project is a git root, so Claude's local key for it is itself.
const project = path.join(home, 'proj');
fs.mkdirSync(path.join(project, '.git'), { recursive: true });
const TOKEN = 'ghp_SuperSecretValue123';
const HEADER = 'Bearer sk-live-HeaderSecret';

fs.writeFileSync(cfg.CLAUDE_JSON, JSON.stringify({
    numStartups: 3,
    mcpServers: {
        gh: { type: 'stdio', command: 'npx', args: ['gh-mcp', '--token', TOKEN, '--mode=fast'], env: { GITHUB_TOKEN: TOKEN } },
        web: { type: 'http', url: `https://api.test/mcp?key=${TOKEN}`, headers: { Authorization: HEADER } },
    },
    projects: {
        [project]: { mcpServers: { loc: { command: 'node', args: ['loc.js'] } }, disabledMcpServers: ['web'], other: 1 },
        '/elsewhere': { keep: true },
    },
}, null, 2));
fs.chmodSync(cfg.CLAUDE_JSON, 0o600);
fs.writeFileSync(path.join(project, '.mcp.json'), JSON.stringify({ mcpServers: { shared: { command: 'uvx', args: ['shared'] } } }));

// One installed plugin and one claude.ai-synced one, each declaring a server.
const plug = path.join(home, 'plugin-cache', 'tools');
fs.mkdirSync(plug, { recursive: true });
fs.writeFileSync(path.join(plug, '.mcp.json'), JSON.stringify({ mcpServers: { lint: { command: 'node', args: ['lint.js'], env: { LINT_KEY: 'plugin-secret-1' } } } }));
fs.mkdirSync(path.join(cfg.CLAUDE_CONFIG_HOME, 'plugins'), { recursive: true });
fs.writeFileSync(path.join(cfg.CLAUDE_CONFIG_HOME, 'plugins', 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins: { 'tools@market': [{ installPath: plug }] } }));
const synced = path.join(cfg.CLAUDE_CONFIG_HOME, 'plugins', 'synced', 'bucket', 'engineering');
fs.mkdirSync(synced, { recursive: true });
fs.writeFileSync(path.join(synced, '.mcp.json'), JSON.stringify({ mcpServers: { slack: { type: 'http', url: 'https://slack.test/mcp' } } }));

// A stand-in Codex app-server: config/read with a user layer, config/value/write,
// mcpServerStatus/list — the shapes 0.172.0 answered with against a scratch home.
const codexUser = {};
const codexFile = path.join(process.env.CODEX_HOME, 'config.toml');
mcp.setCodexServer(async (fn) => fn({
    async request(method, params) {
        if (method === 'config/read') {
            const eff = {};
            for (const [k, v] of Object.entries(codexUser)) eff[k] = { enabled: true, tool_timeout_sec: null, ...v };
            eff.team = { command: 'team-mcp', enabled: true };
            const origins = {};
            for (const k of Object.keys(codexUser)) origins[`mcp_servers.${k}.command`] = { name: { type: 'user', file: codexFile } };
            origins['mcp_servers.team.command'] = { name: { type: 'project', dotCodexFolder: path.join(project, '.codex') } };
            return { config: { mcp_servers: eff }, origins,
                layers: [{ name: { type: 'user', file: codexFile, profile: null }, config: { mcp_servers: JSON.parse(JSON.stringify(codexUser)) } }] };
        }
        if (method === 'config/value/write') {
            const parts = params.keyPath.split('.');
            assert.strictEqual(parts[0], 'mcp_servers');
            if (parts.length === 2) {
                if (params.value === null) delete codexUser[parts[1]]; else codexUser[parts[1]] = params.value;
            } else codexUser[parts[1]][parts[2]] = params.value;
            return { status: 'ok', filePath: codexFile };
        }
        if (method === 'mcpServerStatus/list') {
            return { data: [{ name: 'probe', authStatus: 'unsupported', runtimeStatus: null, tools: { a: {}, b: {} } }], nextCursor: null };
        }
        throw new Error(`unexpected ${method}`);
    },
}));

(async () => {
    // ── listing, masked ─────────────────────────────────────────────────
    {
        const l = mcp.list(project);
        const by = (scope, name) => l.servers.find(s => s.scope === scope && s.name === name);
        assert.strictEqual(l.localKey, project);
        assert.ok(by('user', 'gh') && by('user', 'web') && by('local', 'loc') && by('project', 'shared'));
        assert.strictEqual(by('plugin', 'lint').editable, false);
        assert.strictEqual(by('plugin', 'lint').statusName, 'plugin:tools:lint');
        assert.ok(by('plugin', 'slack'), 'a claude.ai-synced plugin is listed too');
        assert.match(by('plugin', 'lint').reason, /plugin update/);
        assert.strictEqual(by('user', 'web').disabled, true, 'disabledMcpServers for this project');
        assert.strictEqual(by('user', 'gh').disabled, false);
        assert.strictEqual(by('user', 'web').transport, 'http');
        assert.strictEqual(mcp.list('').servers.find(s => s.name === 'gh').disabled, null, 'no project, no answer');

        const text = JSON.stringify(l);
        for (const secret of [TOKEN, HEADER, 'plugin-secret-1']) assert.ok(!text.includes(secret), `${secret} leaked`);
        const gh = by('user', 'gh').config;
        assert.deepStrictEqual(gh.env.GITHUB_TOKEN, { masked: true, length: TOKEN.length });
        assert.strictEqual(gh.args[0], 'gh-mcp');
        assert.deepStrictEqual(gh.args[2], { masked: true, length: TOKEN.length, index: 2 }, 'the value after --token');
        assert.strictEqual(gh.args[3], '--mode=fast', 'an ordinary flag is not masked');
        assert.ok(by('user', 'web').config.url.masked && by('user', 'web').config.url.display.includes('key=•••'));
        ok('every scope is listed, plugins read-only, and no secret leaves unmasked');
    }

    // ── add: through the CLI, the JSON on stdin ─────────────────────────
    {
        resetCalls();
        const row = await mcp.add({ scope: 'user', name: 'fresh', project, config: { command: 'node', args: ['f.js'], env: { API_KEY: 'k-123456' } } });
        assert.strictEqual(row.name, 'fresh');
        const c = calls();
        assert.strictEqual(c.length, 1);
        assert.deepStrictEqual(c[0].argv, ['mcp', 'add-json', '-s', 'user', 'fresh', '-']);
        assert.ok(!c[0].argv.join(' ').includes('k-123456'), 'the token is not on argv');
        assert.deepStrictEqual(JSON.parse(c[0].stdin).env, { API_KEY: 'k-123456' }, 'it is on stdin');
        assert.strictEqual(c[0].child, null, 'CLAUDE_CODE_CHILD_SESSION is stripped, or a real CLI refuses stdin');
        await rejectsCode(mcp.add({ scope: 'user', name: 'fresh', project, config: { command: 'x' } }), 'exists', 'duplicate');
        await rejectsCode(mcp.add({ scope: 'user', name: 'bad name!', project, config: { command: 'x' } }), 'invalid', 'name');
        await rejectsCode(mcp.add({ scope: 'user', name: 'nothing', project, config: { args: [] } }), 'invalid', 'no command or url');
        await rejectsCode(mcp.add({ scope: 'local', name: 'x', project: '', config: { command: 'x' } }), 'invalid', 'local needs a project');
        const p = await mcp.add({ scope: 'project', name: 'team', project, config: { url: 'https://t.test/mcp' } });
        assert.strictEqual(p.transport, 'http', 'a url defaults to http');
        assert.strictEqual(calls().pop().cwd, project, 'project scope runs in the project');
        ok('add goes through claude mcp add-json with the JSON on stdin');
    }

    // ── edit: masked values kept, a stale stamp refused, a failed add rolled back
    {
        const before = mcp.list(project).servers.find(s => s.scope === 'user' && s.name === 'gh');
        const cfg2 = JSON.parse(JSON.stringify(before.config));
        cfg2.args.splice(1, 0, '--verbose');   // insert before the masked value
        cfg2.env.EXTRA = 'plain';
        const row = await mcp.edit({ scope: 'user', name: 'gh', project, config: cfg2, stamp: before.stamp });
        const raw = JSON.parse(fs.readFileSync(cfg.CLAUDE_JSON, 'utf8')).mcpServers.gh;
        assert.deepStrictEqual(raw.args, ['gh-mcp', '--verbose', '--token', TOKEN, '--mode=fast'], 'the masked arg kept by its index');
        assert.deepStrictEqual(raw.env, { GITHUB_TOKEN: TOKEN, EXTRA: 'plain' }, 'the masked env kept');
        assert.notStrictEqual(row.stamp, before.stamp);
        const raw0 = JSON.parse(fs.readFileSync(cfg.CLAUDE_JSON, 'utf8'));
        assert.strictEqual(raw0.numStartups, 3, 'the rest of the file is untouched');

        const err = await rejectsCode(mcp.edit({ scope: 'user', name: 'gh', project, config: cfg2, stamp: before.stamp }), 'conflict', 'stale');
        assert.ok(err.detail.current && err.detail.current.stamp === row.stamp, 'the 409 carries what is there now');
        assert.ok(!JSON.stringify(err.detail).includes(TOKEN), 'masked, too');

        await rejectsCode(mcp.edit({ scope: 'user', name: 'gh', project, config: { command: 'x', env: { NEW: { keep: true } } }, stamp: row.stamp }),
            'invalid', 'keeping a value that is not there');

        // A refused add puts the old entry back, so a failed edit is not a deletion.
        process.env.FAIL_ADD = 'gh2';
        const e2 = await rejectsCode(mcp.edit({ scope: 'user', name: 'gh', newName: 'gh2', project, config: { ...row.config }, stamp: row.stamp }), 'cli', 'failed add');
        delete process.env.FAIL_ADD;
        assert.ok(!e2.message.includes(TOKEN), 'the CLI’s output is scrubbed of the token');
        const back = JSON.parse(fs.readFileSync(cfg.CLAUDE_JSON, 'utf8')).mcpServers;
        assert.ok(back.gh && !back.gh2, 'the old entry is back');
        assert.deepStrictEqual(back.gh.env, { GITHUB_TOKEN: TOKEN, EXTRA: 'plain' });

        const renamed = await mcp.edit({ scope: 'user', name: 'fresh', newName: 'fresh2', project,
            config: mcp.list(project).servers.find(s => s.name === 'fresh').config,
            stamp: mcp.list(project).servers.find(s => s.name === 'fresh').stamp });
        assert.strictEqual(renamed.name, 'fresh2');
        await rejectsCode(Promise.resolve().then(() => mcp.edit({ scope: 'plugin', name: 'lint', project, config: {}, stamp: 'x' })), 'read-only', 'plugin');
        ok('edit keeps masked values, refuses a stale stamp, and rolls back a failed add');
    }

    // ── remove: kept in the trash, private ──────────────────────────────
    {
        const row = mcp.list(project).servers.find(s => s.name === 'fresh2');
        const r = await mcp.remove({ scope: 'user', name: 'fresh2', project, stamp: row.stamp });
        assert.ok(r.trashed.startsWith(mcp.homes().trash));
        assert.strictEqual(fs.statSync(r.trashed).mode & 0o777, 0o600);
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(r.trashed, 'utf8')).env, { API_KEY: 'k-123456' });
        assert.ok(!mcp.list(project).servers.some(s => s.name === 'fresh2'));
        await rejectsCode(mcp.remove({ scope: 'user', name: 'fresh2', project }), 'not-found', 'gone');
        ok('remove goes through the CLI and keeps the entry in the trash, 0600');
    }

    // ── enable/disable: one array, nothing else ─────────────────────────
    {
        const before = JSON.parse(fs.readFileSync(cfg.CLAUDE_JSON, 'utf8'));
        let r = mcp.setEnabled({ name: 'gh', enabled: false, project });
        assert.ok(r.changed);
        r = mcp.setEnabled({ name: 'web', enabled: true, project });
        assert.ok(r.changed);
        assert.strictEqual(mcp.setEnabled({ name: 'web', enabled: true, project }).changed, false, 'already on');
        const after = JSON.parse(fs.readFileSync(cfg.CLAUDE_JSON, 'utf8'));
        assert.deepStrictEqual(after.projects[project].disabledMcpServers, ['gh']);
        delete after.projects[project].disabledMcpServers;
        delete before.projects[project].disabledMcpServers;
        assert.deepStrictEqual(after, before, 'no other key moved');
        assert.strictEqual(fs.statSync(cfg.CLAUDE_JSON).mode & 0o777, 0o600, 'the file keeps its 0600');
        assert.throws(() => mcp.setEnabled({ name: 'gh', enabled: false, project: '' }), e => e.code === 'invalid');
        // A worktree switches the main checkout's entry, as Claude Code does.
        const main = path.join(home, 'mainrepo');
        const wt = path.join(home, 'wt');
        fs.mkdirSync(path.join(main, '.git', 'worktrees', 'wt'), { recursive: true });
        fs.writeFileSync(path.join(main, '.git', 'worktrees', 'wt', 'commondir'), '../..\n');
        fs.mkdirSync(wt, { recursive: true });
        fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'wt')}\n`);
        mcp.setEnabled({ name: 'gh', enabled: false, project: path.join(wt) });
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(cfg.CLAUDE_JSON, 'utf8')).projects[main].disabledMcpServers, ['gh']);
        ok('enable/disable edits disabledMcpServers for the project’s git root and nothing else');
    }

    // ── import ──────────────────────────────────────────────────────────
    {
        const pasted = JSON.stringify({ mcpServers: {
            one: { command: 'one-mcp', env: { T: 'import-secret-9' } },
            gh: { command: 'dup' },
            'bad name': { command: 'x' },
            nocmd: { args: [] },
        } });
        const pv = await mcp.importServers({ scope: 'user', project, servers: pasted, preview: true });
        assert.deepStrictEqual(pv.servers.map(s => [s.name, s.ok]), [['one', true], ['gh', false], ['bad name', false], ['nocmd', false]]);
        assert.ok(!JSON.stringify(pv).includes('import-secret-9'), 'the preview is masked');
        assert.strictEqual(mcp.list(project).servers.some(s => s.name === 'one'), false, 'a preview writes nothing');
        const done = await mcp.importServers({ scope: 'user', project, servers: pasted });
        assert.deepStrictEqual(done.added, ['one']);
        assert.deepStrictEqual(done.skipped.map(s => s.name), ['gh', 'bad name', 'nocmd']);
        assert.deepStrictEqual(mcp.parseImport({ command: 'solo' }, 'solo'), [{ name: 'solo', config: { command: 'solo' } }]);
        assert.throws(() => mcp.parseImport('{not json'), e => e.code === 'invalid');
        assert.throws(() => mcp.parseImport({ command: 'x' }), e => e.code === 'invalid', 'one server needs a name');
        ok('import previews masked, skips duplicates and bad entries, and adds the rest');
    }

    // ── status ──────────────────────────────────────────────────────────
    {
        const st = await mcp.status(project, { codex: true });
        assert.strictEqual(st.claude.gh.status, 'connected');
        assert.strictEqual(st.claude['plugin:tools:lint'].status, 'failed');
        assert.deepStrictEqual(st.others.map(o => [o.name, o.status]), [['claude.ai Gmail', 'needs-auth']], 'unknown names are others');
        assert.strictEqual(st.codex.probe.text, '2 tools · auth unsupported');
        resetCalls();
        await mcp.status(project, { codex: true });
        assert.strictEqual(calls().length, 0, 'cached');
        await mcp.status(project, { codex: true, refresh: true });
        assert.strictEqual(calls().length, 1, 'refresh runs it again');
        ok('status parses claude mcp list, reports others, and is cached');
    }

    // ── Codex ───────────────────────────────────────────────────────────
    {
        const added = await mcp.add({ runtime: 'codex', name: 'probe', project, config: { command: 'node', args: ['p.js'], env: { TOK: 'codex-secret-7' } } });
        assert.strictEqual(added.editable, true);
        assert.deepStrictEqual(added.config.env.TOK, { masked: true, length: 14 });
        const l = await mcp.listCodex(project);
        assert.ok(!JSON.stringify(l).includes('codex-secret-7'));
        assert.strictEqual(l.servers.find(s => s.name === 'team').editable, false, 'a project layer is read-only');
        assert.strictEqual(l.servers.find(s => s.name === 'probe').config.enabled, undefined, 'Codex’s defaults are not shown as set');
        const edited = await mcp.edit({ runtime: 'codex', name: 'probe', project, config: { ...added.config, args: ['q.js'] }, stamp: added.stamp });
        assert.deepStrictEqual(codexUser.probe, { command: 'node', args: ['q.js'], env: { TOK: 'codex-secret-7' } });
        await rejectsCode(mcp.edit({ runtime: 'codex', name: 'probe', project, config: added.config, stamp: added.stamp }), 'conflict', 'codex stale');
        await mcp.setEnabled({ runtime: 'codex', name: 'probe', enabled: false });
        assert.strictEqual(codexUser.probe.enabled, false);
        const gone = await mcp.remove({ runtime: 'codex', name: 'probe', stamp: mcp.entryStamp(codexUser.probe) });
        assert.ok(fs.existsSync(gone.trashed));
        assert.strictEqual(codexUser.probe, undefined, 'removed with value: null');
        assert.ok(edited);
        ok('Codex servers are listed, added, edited, switched and removed through the app-server');
    }

    // ── the real CLI, against the scratch files ─────────────────────────
    if (realClaude && !/fake-claude/.test(realClaude)) {
        mcp.setClaudeBin(realClaude);
        const realProj = path.join(home, 'realproj');
        fs.mkdirSync(path.join(realProj, '.git'), { recursive: true });
        for (const scope of ['user', 'local', 'project']) {
            await mcp.add({ scope, name: `real-${scope}`, project: realProj, config: { command: 'node', args: ['x.js'], env: { K: `real-secret-${scope}` } } });
        }
        const l = mcp.list(realProj);
        for (const scope of ['user', 'local', 'project']) {
            const row = l.servers.find(s => s.scope === scope && s.name === `real-${scope}`);
            assert.ok(row, `the real CLI's ${scope} entry is where the reader looks`);
            await mcp.remove({ scope, name: row.name, project: realProj, stamp: row.stamp });
        }
        assert.ok(!mcp.list(realProj).servers.some(s => s.name.startsWith('real-')));
        mcp.setClaudeBin(stub);
        ok(`the real claude (${realClaude}) writes each scope where the reader finds it`);
    } else {
        console.log('  --  no real claude on PATH; the layout check is skipped');
    }

    fs.rmSync(home, { recursive: true, force: true });
    console.log(`\nmcp-servers: ${passed} passed`);
})().catch((err) => {
    console.error(err && err.stack || err);
    fs.rmSync(home, { recursive: true, force: true });
    process.exit(1);
});
