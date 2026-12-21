'use strict';

// The runtime seam widened to any number of runtimes (docs/plans/27-gemini.md, D1
// and G2a).
//
// No bridge needed. Before this, about forty places outside bridge/runtimes/
// decided by `runtime === 'codex'` or by a file's name, so a third runtime fell
// through each of them to whichever side the `else` picked: its files parsed as
// Claude's, its budget in dollars, its MCP servers written into Claude's config.
// What is pinned here is the rule that replaced them, with a made-up runtime
// registered beside the real two: **a runtime that leaves a field out gets "not
// offered", never the Claude or the Codex answer.** And that the registry says,
// for Claude and Codex, what the branches it replaced said.
//
// HOME and the state directories are temporary, set before the first require,
// as in test/codex-config.test.js: nothing here may touch the user's files.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tgx-runtime-seam-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.CODEX_HOME = path.join(home, '.codex');
process.env.TGXCODE_ROOTS = home;
process.env.XDG_DATA_HOME = path.join(home, 'data');
process.env.XDG_CACHE_HOME = path.join(home, 'cache');

const cfg = require('../bridge/config');
assert.ok(cfg.CODEX_HOME.startsWith(home), `refusing to run: CODEX_HOME resolved to ${cfg.CODEX_HOME}`);

const runtimes = require('../bridge/runtimes');
const { readerFor } = require('../bridge/transcript');
const budget = require('../bridge/budget');
const { rollup } = require('../bridge/spend-index');
const { TurnIndex } = require('../bridge/turn-index');
const skills = require('../bridge/skills');
const mcpServers = require('../bridge/mcp-servers');
const { lastAssistantText } = require('../bridge/pr-reviews');
const orchestration = require('../bridge/orchestration');

let pass = 0;
const ok = (what) => { pass++; console.log(`  ok  ${what}`); };

const ROLLOUT = '/x/rollout-2026-01-01T00-00-00-0199a213-81c0-7800-8aa1-bbab2a035a53.jsonl';

// --- what the registry says for the two real runtimes ---------------------------------------------
{
    assert.deepStrictEqual(runtimes.names(), ['claude', 'codex'], 'run ones first, the default first of all');
    assert.strictEqual(runtimes.budgetUnitOf('claude'), 'usd');
    assert.strictEqual(runtimes.budgetUnitOf(undefined), 'usd', 'no runtime is the default');
    assert.strictEqual(runtimes.budgetUnitOf('codex'), 'tokens');
    assert.strictEqual(runtimes.budgetUnitOf('nope'), null, 'an unknown runtime takes no budget');
    assert.strictEqual(runtimes.modesOf('claude'), null, 'all six modes: no list');
    assert.strictEqual(runtimes.modesOf('codex'), null);
    assert.strictEqual(runtimes.runtimeOfFile(ROLLOUT), 'codex');
    assert.strictEqual(runtimes.runtimeOfFile('/x/0199a213-81c0-7800-8aa1-bbab2a035a53.jsonl'), 'claude');
    assert.strictEqual(readerFor(runtimes.runtimeOfFile(ROLLOUT)), require('../bridge/runtimes/codex/transcript'));

    const s = runtimes.summaryOf('codex');
    assert.deepStrictEqual(Object.keys(s).sort(), ['agent', 'budgetUnit', 'capabilities', 'readOnly', 'runtime']);
    assert.strictEqual(s.readOnly, false);
    assert.strictEqual(s.capabilities, runtimes.capabilitiesOf('codex'));

    assert.strictEqual(runtimes.orList([]), '');
    assert.strictEqual(runtimes.orList(['claude']), 'claude');
    assert.strictEqual(runtimes.orList(['claude', 'codex']), 'claude or codex');
    assert.strictEqual(runtimes.orList(['a', 'b', 'c']), 'a, b or c');
    ok('budget unit, modes, file owner and summary for Claude and Codex, as the branches said');
}

// --- the same answers the replaced branches gave ----------------------------------------------------
{
    assert.deepStrictEqual(budget.limitFor({ usd: 2, tokens: 9 }, 'claude'), { usd: 2 });
    assert.deepStrictEqual(budget.limitFor({ usd: 2, tokens: 9 }, 'codex'), { tokens: 9 });
    assert.strictEqual(budget.fitsRuntime({ tokens: 9 }, 'claude'),
        'a Claude budget is in API-equivalent dollars: give budget.usd');
    assert.strictEqual(budget.fitsRuntime({ usd: 2 }, 'codex'), 'a Codex budget is in tokens: give budget.tokens');

    const brief = orchestration.modelBrief(null, 'codex').join('\n');
    assert.match(brief, /spawn_worker takes runtime: "claude" \(Claude Code\) or "codex" \(Codex\)\. Left out/);
    assert.match(brief, /a worker runs on\n {2}Codex, as you do/);
    assert.match(orchestration.modelBrief(null).join('\n'), /a worker runs on\n {2}Claude Code, as you do/);

    assert.strictEqual(lastAssistantText(Buffer.from(JSON.stringify({ type: 'assistant',
        message: { content: [{ type: 'text', text: 'VERDICT: ok' }] } }) + '\n')), 'VERDICT: ok');
    ok('budgets, the orchestrator brief and review text read the same for the two runtimes');
}

// --- a third runtime that says nothing gets nothing ---------------------------------------------------
{
    const reader = { parseLines: () => ({ entries: [], consumed: 0 }) };
    runtimes.RUNTIMES.third = {
        name: 'third',
        capabilities: runtimes.CLAUDE_CAPABILITIES,
        modes: ['manual', 'plan'],
        ownsFile: (file) => String(file).endsWith('.third'),
        tools: { asks: {}, edits: new Set(), alwaysAllow: new Set(), describe: () => null },
        adapter: {},
        reader,
    };
    try {
        const file = path.join(home, 'session.third');
        fs.writeFileSync(file, '{"type":"assistant","message":{"content":[{"type":"text","text":"not Claude"}]}}\n');

        assert.deepStrictEqual(runtimes.names(), ['claude', 'codex', 'third']);
        assert.strictEqual(runtimes.runtimeOfFile(file), 'third', 'its own files are its own');
        assert.strictEqual(runtimes.runtimeOfFile(ROLLOUT), 'codex', 'and nobody else\'s');
        assert.strictEqual(readerFor('third'), reader);
        assert.deepStrictEqual(runtimes.modesOf('third'), ['manual', 'plan']);
        const s = runtimes.summaryOf('third');
        assert.deepStrictEqual(s.modes, ['manual', 'plan']);
        assert.strictEqual(s.budgetUnit, null);
        assert.strictEqual(s.agent.name, 'third', 'called by its own name when it gives none');
        ok('a runtime registers its files, its reader and its modes, and the registry hands them back');

        assert.strictEqual(budget.limitFor({ usd: 2, tokens: 9 }, 'third'), null);
        assert.strictEqual(budget.fitsRuntime({ usd: 2, tokens: 9 }, 'third'), 'a third session takes no budget');
        ok('no budgetUnit: no budget, rather than Claude\'s dollars');

        const bucket = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 500, messages: 1,
            costUsd: 0, unpricedTokens: 500 };
        const day = new Date().toISOString().slice(0, 10);
        const r = rollup([{ sessionId: 't', projectCwd: home, projectName: 'p', runtime: 'third',
            buckets: { [`${day}|m`]: bucket } }], { days: 7 });
        assert.strictEqual(r.allTime.tokens, 0, 'not in the priced figures, which are Claude\'s');
        assert.strictEqual(r.codex, null, 'nor in Codex\'s');
        assert.strictEqual(r.third.allTime.tokens, 500, 'but in a rollup of its own, under its name');
        ok('spend: a rollup of its own, never inside Claude\'s or Codex\'s');

        assert.strictEqual(new TurnIndex().update('t', file, { runtime: 'third' }), null);
        ok('turns: no index yet, rather than Claude\'s parse of its file');

        assert.strictEqual(lastAssistantText(fs.readFileSync(file), file), '');
        ok('a PR review: read by its own runtime, and nothing when it has no reader');

        assert.throws(() => skills.targetRoot('third', 'user'), (e) => e.code === 'invalid' && /third/.test(e.message));
        assert.ok(!skills.roots(home).some(r => r.runtime === 'third'), 'no roots listed for it either');
        ok('skills: refused by name, with no roots listed');

        for (const verb of ['add', 'edit', 'remove', 'setEnabled']) {
            assert.throws(() => mcpServers[verb]({ runtime: 'third', scope: 'user', name: 'x', enabled: true,
                config: { command: 'x' } }), (e) => e.code === 'invalid' && /unknown runtime "third"/.test(e.message),
            `${verb} is refused`);
        }
        assert.ok(!fs.existsSync(path.join(home, '.claude.json')), 'and nothing was written into Claude\'s config');
        ok('MCP servers: every verb refused by name, and Claude\'s config untouched');
    } finally {
        delete runtimes.RUNTIMES.third;
    }
}

console.log(`\n${pass} passed`);
