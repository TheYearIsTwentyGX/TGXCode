'use strict';

// Which permission mode a handoff leaves its recipient in — bridge/handoff-mode.js.
//
// The whole matrix, because the interesting failures are combinations: an
// override that should have won and did not, a cap that a policy quietly
// loosened, an orchestrator read as merely active. Every default × every
// override × every recipient type × every request × every sender mode, with and
// without a turn in flight, and for both runtimes — checked against an oracle
// written out longhand below rather than against the module's own helpers, plus
// the invariants no combination may break.
//
// The recipient's runtime is a dimension although the decision never reads it:
// the mode names are the app's, mapped onto Codex per turn (bridge/runtimes/
// codex/process.js MODES), so a Codex recipient must get exactly the answer a
// Claude one does. test/handoff-mode-pool.test.js checks the mode then reaches
// each runtime's process.

const assert = require('assert');

const hm = require('../bridge/handoff-mode.js');
const { DEFAULTS, SHAPE, USER_ONLY } = require('../bridge/prefs.js');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

// Written out, not imported: the oracle must not share a bug with the module.
const ORDER = ['plan', 'manual', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'];
const R = (m) => ORDER.indexOf(m);

function oracle({ dflt, override, recipient, current, requested, senderMode, busy }) {
    const policy = override === 'default' ? dflt : override;
    const ceiling = senderMode === null ? 'plan' : senderMode;
    let after;
    let reason;
    if (policy === 'never') { after = current; reason = 'policy-never'; }
    else if (policy === 'plan') { after = 'plan'; reason = 'policy-plan'; }
    else if (requested === 'inherit') { after = current; reason = 'inherit'; }
    else if (requested === 'bypassPermissions') { after = current; reason = 'cap-bypass'; }
    else if (R(requested) > R(ceiling)) { after = current; reason = 'cap-sender'; }
    else { after = requested; reason = 'sender'; }
    if (busy && after !== current) { after = current; reason = 'busy'; }
    return { policy, after, reason, recipient };
}

// --- the shapes the setting may take ---------------------------------------
{
    assert.deepStrictEqual(hm.MODES, ORDER, 'the ranking is the documented one');
    assert.deepStrictEqual(hm.REQUESTS, ['inherit', ...ORDER]);
    assert.deepStrictEqual(DEFAULTS.handoff,
        { default: 'sender', orchestrator: 'never', active: 'sender', inactive: 'plan' },
        'shipped as the user asked: sender chooses; orchestrators never; active, sender; inactive, plan');
    assert.ok(USER_ONLY.has('handoff'), 'a repository may not loosen it');
    for (const p of hm.POLICIES) assert.ok(SHAPE.handoff.default(p));
    assert.ok(!SHAPE.handoff.default('default'), 'the default cannot defer to itself');
    for (const k of ['orchestrator', 'active', 'inactive']) {
        for (const p of hm.OVERRIDES) assert.ok(SHAPE.handoff[k](p), `${k}: ${p}`);
        for (const bad of ['', 'bypass', 'Plan', null, 1, true]) assert.ok(!SHAPE.handoff[k](bad), `${k} refuses ${bad}`);
    }
    ok('the setting ships with the requested defaults, is user-only, and refuses what it does not name');
}

// --- who the recipient is ---------------------------------------------------
{
    const orch = { orchestrator: { id: 'x' } };
    assert.strictEqual(hm.recipientKind(orch, null), 'orchestrator');
    assert.strictEqual(hm.recipientKind(orch, { state: 'busy' }), 'orchestrator', 'orchestrator beats active');
    assert.strictEqual(hm.recipientKind(orch, { state: 'stopped' }), 'orchestrator', 'and inactive');
    for (const state of ['idle', 'starting', 'busy']) {
        assert.strictEqual(hm.recipientKind({ orchestrator: null }, { state }), 'active', state);
    }
    assert.strictEqual(hm.recipientKind({}, null), 'inactive', 'no runner');
    assert.strictEqual(hm.recipientKind({}, { state: 'stopped' }), 'inactive', 'a stopped runner');
    assert.strictEqual(hm.recipientKind({}, { state: 'error' }), 'inactive', 'a failed one');
    ok('orchestrator wins; active is a live process of ours; inactive is one the handoff has to resume');
}

// --- the matrix -------------------------------------------------------------
{
    const DEFAULT_POLICIES = hm.POLICIES;               // 3
    const OVERRIDES = hm.OVERRIDES;                     // 4
    const RECIPIENTS = hm.RECIPIENTS;                   // 3
    const REQUESTS = ['inherit', ...ORDER];             // 7
    const SENDERS = [...ORDER, null];                   // 6 + unknown
    const CURRENT = ORDER;                              // 6
    let n = 0;
    for (const runtime of ['claude', 'codex']) {
        for (const dflt of DEFAULT_POLICIES) {
            for (const override of OVERRIDES) {
                for (const recipient of RECIPIENTS) {
                    // The other two recipient types get something else, so a
                    // decision that read the wrong key would show.
                    const setting = { default: dflt, orchestrator: 'never', active: 'never', inactive: 'never' };
                    for (const k of RECIPIENTS) if (k !== recipient) setting[k] = override === 'plan' ? 'sender' : 'plan';
                    setting[recipient] = override;
                    for (const requested of REQUESTS) {
                        for (const senderMode of SENDERS) {
                            for (const current of CURRENT) {
                                for (const busy of [false, true]) {
                                    const d = hm.resolve({ setting, recipient, current, requested, senderMode, busy, runtime });
                                    const want = oracle({ dflt, override, recipient, current, requested, senderMode, busy });
                                    const tag = `${runtime} ${dflt}/${override} ${recipient} cur=${current} `
                                        + `req=${requested} sender=${senderMode} busy=${busy}`;
                                    assert.strictEqual(d.policy, want.policy, `${tag}: policy`);
                                    assert.strictEqual(d.after, want.after, `${tag}: after`);
                                    assert.strictEqual(d.reason, want.reason, `${tag}: reason`);
                                    assert.strictEqual(d.before, current, tag);
                                    assert.strictEqual(d.changed, d.after !== current, tag);
                                    assert.strictEqual(d.recipient, recipient, tag);
                                    assert.strictEqual(d.requested, requested, tag);

                                    // The invariants, independent of the oracle.
                                    if (d.after === 'bypassPermissions') {
                                        assert.strictEqual(current, 'bypassPermissions', `${tag}: bypass is never set`);
                                    }
                                    const ceiling = senderMode === null ? 'plan' : senderMode;
                                    assert.ok(R(d.after) <= Math.max(R(current), R(ceiling)),
                                        `${tag}: never above both the recipient's own mode and the sender's`);
                                    if (d.changed) assert.ok(!busy, `${tag}: a turn in flight is not switched`);
                                    if (want.policy === 'never') assert.ok(!d.changed, `${tag}: never means never`);
                                    if (want.policy === 'plan' && !busy) assert.strictEqual(d.after, 'plan', tag);
                                    const note = hm.noteFor(d);
                                    assert.ok(note && !/["<>]/.test(note), `${tag}: a note fit for an attribute`);
                                    n++;
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    assert.strictEqual(n, 2 * 3 * 4 * 3 * 7 * 7 * 6 * 2);
    ok(`every default × override × recipient × request × sender × current mode × busy, both runtimes (${n} cases)`);
}

// --- the shipped defaults, case by case -------------------------------------
{
    const S = DEFAULTS.handoff;
    const r = (o) => hm.resolve({ setting: S, ...o });

    // An old-style call with no permissionMode: inactive wakes in plan, as before.
    let d = r({ recipient: 'inactive', current: 'acceptEdits', senderMode: 'auto' });
    assert.deepStrictEqual([d.after, d.reason, d.requested], ['plan', 'policy-plan', 'inherit']);
    assert.match(hm.noteFor(d), /Put in plan mode by the Inactive setting/);

    // …an active one keeps its mode…
    d = r({ recipient: 'active', current: 'acceptEdits', senderMode: 'auto' });
    assert.deepStrictEqual([d.after, d.reason], ['acceptEdits', 'inherit']);
    assert.match(hm.noteFor(d), /left as acceptEdits, as the sender asked/);

    // …and an orchestrator is never touched, whatever is asked.
    d = r({ recipient: 'orchestrator', current: 'auto', requested: 'plan', senderMode: 'auto' });
    assert.deepStrictEqual([d.after, d.reason], ['auto', 'policy-never']);
    assert.match(hm.noteFor(d), /Orchestrator setting never changes it \(the sender asked for plan\)/);

    // An active one may be lowered by the sender, or raised as far as the sender's own mode.
    d = r({ recipient: 'active', current: 'auto', requested: 'plan', senderMode: 'manual' });
    assert.deepStrictEqual([d.after, d.reason], ['plan', 'sender']);
    d = r({ recipient: 'active', current: 'plan', requested: 'auto', senderMode: 'auto' });
    assert.deepStrictEqual([d.after, d.reason], ['auto', 'sender']);
    ok('the shipped defaults: inactive → plan, active → as the sender says, orchestrator → untouched');
}

// --- the cap ----------------------------------------------------------------
{
    const S = { default: 'sender', orchestrator: 'sender', active: 'sender', inactive: 'sender' };
    const r = (o) => hm.resolve({ setting: S, recipient: 'active', ...o });

    let d = r({ current: 'acceptEdits', requested: 'bypassPermissions', senderMode: 'bypassPermissions' });
    assert.deepStrictEqual([d.after, d.reason, d.changed], ['acceptEdits', 'cap-bypass', false],
        'bypass is refused even to a sender in bypass');
    assert.strictEqual(hm.noteFor(d), 'Permission mode left as acceptEdits (the sender asked for '
        + 'bypassPermissions, which a message may not set).');

    d = r({ current: 'plan', requested: 'dontAsk', senderMode: 'acceptEdits' });
    assert.deepStrictEqual([d.after, d.reason], ['plan', 'cap-sender'],
        'not clamped down to acceptEdits: left alone');
    assert.strictEqual(hm.noteFor(d), 'Permission mode left as plan (the sender asked for dontAsk, which is '
        + 'more permissive than its own acceptEdits mode).');

    d = r({ current: 'manual', requested: 'acceptEdits', senderMode: 'acceptEdits' });
    assert.deepStrictEqual([d.after, d.reason], ['acceptEdits', 'sender'], 'up to its own mode is fine');

    d = r({ current: 'manual', requested: 'acceptEdits', senderMode: null });
    assert.deepStrictEqual([d.after, d.reason], ['manual', 'cap-sender'], 'an unknown sender may only ask for plan');
    d = r({ current: 'manual', requested: 'plan', senderMode: null });
    assert.deepStrictEqual([d.after, d.reason], ['plan', 'sender'], '…which it may');
    d = r({ current: 'manual', requested: 'acceptEdits', senderMode: 'nonsense' });
    assert.strictEqual(d.reason, 'cap-sender', 'and a sender mode we do not know is no mode');

    // The setting cannot loosen it: there is no policy that lets a sender past.
    for (const dflt of hm.POLICIES) {
        d = hm.resolve({ setting: { ...S, default: dflt, active: 'default' }, recipient: 'active',
            current: 'manual', requested: 'bypassPermissions', senderMode: 'bypassPermissions' });
        assert.notStrictEqual(d.after, 'bypassPermissions', dflt);
    }
    ok('bypass is never set; a sender cannot set above its own mode; capped requests are left, not clamped');
}

// --- a turn in flight -------------------------------------------------------
{
    const d = hm.resolve({ setting: { default: 'plan', active: 'default' }, recipient: 'active',
        current: 'acceptEdits', busy: true });
    assert.deepStrictEqual([d.after, d.reason, d.wanted], ['acceptEdits', 'busy', 'plan']);
    const note = hm.noteFor(d);
    assert.match(note, /left as acceptEdits: a turn was running/);
    assert.match(note, /The plan mode was not applied/);
    assert.match(note, /this message and the ones after it run in acceptEdits until someone changes it/,
        'says plainly what the next message runs in');
    const same = hm.resolve({ setting: { default: 'plan', active: 'default' }, recipient: 'active',
        current: 'plan', busy: true });
    assert.strictEqual(same.reason, 'policy-plan', 'busy only matters when the mode would have changed');
    ok('a busy recipient keeps its mode, and the note says what later messages run in');
}

// --- a partial or broken setting falls back per key -------------------------
{
    assert.strictEqual(hm.policyFor(null, 'inactive'), 'plan');
    assert.strictEqual(hm.policyFor({}, 'orchestrator'), 'never');
    assert.strictEqual(hm.policyFor({ active: 'default', default: 'plan' }, 'active'), 'plan');
    assert.strictEqual(hm.policyFor({ active: 'default', default: 'nonsense' }, 'active'), 'sender');
    assert.strictEqual(hm.policyFor({ inactive: 'bogus' }, 'inactive'), 'plan');
    ok('a missing or unknown value falls back to the shipped one for that key');
}

console.log(`handoff-mode: ${pass} passed`);
