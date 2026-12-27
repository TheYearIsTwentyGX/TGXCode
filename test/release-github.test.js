'use strict';

// scripts/release-github.js: the refusals that stand in for an approval in GitHub,
// the asset names the app's feed asks for, and the order of publishing. git and
// gh are stubs throughout. A real `gh` here would be signed in as the user, so
// the module itself must never spawn one, and the first test checks that.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const rg = require('../scripts/release-github');
const feed = require('../app/update-feed');

let pass = 0;
const ok = (name) => { pass++; console.log(`  ok  ${name}`); };

const PKG = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const SHA = 'a'.repeat(40);
const PREV = 'b'.repeat(40);
const INFO = { version: '1.0.950', shellHash: 'c'.repeat(64), commit: SHA.slice(0, 7), branch: 'main', dirty: false };
const TARGET = rg.githubTarget(PKG);
const BUNDLE = { version: '1.0.950', node: 'v26.15.1', nodeSha256: 'f'.repeat(64), nodeSignedBy: '890C08DB8579162FEE0DF9DB8BEAB4DFCF555EF4' };

/**
 * A stub for `sh`: answers by the longest matching command prefix, records every
 * call, and fails any call it was not told about, so an unexpected command shows.
 */
function stub(overrides = {}) {
    const answers = {
        'git status --porcelain': { code: 0, stdout: '' },
        'git rev-parse HEAD': { code: 0, stdout: `${SHA}\n` },
        'git ls-remote origin refs/heads/main': { code: 0, stdout: `${SHA}\trefs/heads/main\n` },
        'git ls-remote --tags origin': { code: 0, stdout: `${PREV}\trefs/tags/v1.0.940\n` },
        'git merge-base --is-ancestor': { code: 1 },
        'git log': { code: 0, stdout: 'Let the cards be resized\nStop the top bar clipping its popovers\n' },
        'gh release view v1.0.950 --repo TheYearIsTwentyGX/TGXCode --json tagName': { code: 1, stderr: 'release not found\n' },
        'gh release create': { code: 0 },
        'gh release upload': { code: 0 },
        'gh release view v1.0.950 --repo TheYearIsTwentyGX/TGXCode --json assets,isDraft': {
            code: 0, stdout: JSON.stringify({ isDraft: true, assets: [
                { name: 'TGXCode-Setup-1.0.950.exe' }, { name: 'TGXCode-Setup-1.0.950.exe.blockmap' }, { name: 'latest.yml' }] }),
        },
        'gh release edit': { code: 0 },
        'gh release delete': { code: 0 },
        ...overrides,
    };
    const calls = [];
    const sh = (cmd, argv) => {
        const line = [cmd, ...argv].join(' ');
        calls.push(line);
        const key = Object.keys(answers).filter(k => line === k || line.startsWith(`${k} `)).sort((a, b) => b.length - a.length)[0];
        if (!key) return { code: 99, stdout: '', stderr: `unexpected command in test: ${line}` };
        return { stdout: '', stderr: '', ...answers[key] };
    };
    return { sh, calls };
}

function runWith({ info = INFO, args = [], isTTY = false, answer = null, overrides, buildResult } = {}) {
    const { sh, calls } = stub(overrides);
    const out = [];
    const errs = [];
    let built = 0;
    let asked = 0;
    const p = rg.run({
        info, pkg: PKG, args, sh, isTTY,
        ask: async () => { asked++; return answer; },
        build: async () => { built++; return { dist: '/stage/dist', pick: { file: `TGXCode-Setup-${info.version}.exe`, version: info.version },
            bundle: { ...BUNDLE, version: info.version }, ...buildResult }; },
        writeNotes: () => '/tmp/notes.md',
        exists: () => true,
        hash: () => 'd'.repeat(64),
        log: (s = '') => out.push(s),
        err: (s = '') => errs.push(s),
    });
    return p.then(code => ({ code, calls, out: out.join('\n'), errs: errs.join('\n'), built: () => built, asked: () => asked }));
}

const published = (calls) => calls.some(c => /^gh release (create|upload|edit|delete)/.test(c));

(async () => {
    // ── the module never spawns anything itself ──
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'release-github.js'), 'utf8');
    assert.ok(!/require\(['"]child_process['"]\)/.test(src), 'release-github.js must take sh, not spawn');
    ok('release-github.js spawns nothing; every git and gh call goes through sh');

    // ── asset names ──
    const names = rg.assetNames(PKG, '1.0.950');
    assert.deepStrictEqual(names, {
        installer: 'TGXCode-Setup-1.0.950.exe',
        blockmap: 'TGXCode-Setup-1.0.950.exe.blockmap',
        manifest: 'latest.yml',
    });
    assert.deepStrictEqual(rg.assetProblems(names), []);
    ok('assets are named from build.nsis.artifactName, plus .blockmap and latest.yml');

    // What the app will fetch from a release with those names.
    const urls = rg.feedUrls(TARGET, names);
    assert.strictEqual(urls.manifest, 'https://github.com/TheYearIsTwentyGX/TGXCode/releases/latest/download/latest.yml');
    assert.strictEqual(urls.installer, 'https://github.com/TheYearIsTwentyGX/TGXCode/releases/latest/download/TGXCode-Setup-1.0.950.exe');
    const loc = feed.feedLocation({ source: 'github' }, { platform: 'win32' });
    assert.strictEqual(loc.manifest, urls.manifest, 'the app\'s default GitHub feed is the repository this publishes to');
    // latest.yml as electron-builder writes it names the installer by the same
    // name, and that is what pickInstaller hands to fileUrl.
    const sha512 = require('crypto').createHash('sha512').update('x').digest('base64');
    const pick = feed.pickInstaller(feed.parseLatestYml(`version: 1.0.950\nfiles:\n  - url: ${names.installer}\n    sha512: ${sha512}\n`));
    assert.strictEqual(pick.file, names.installer);
    assert.strictEqual(loc.fileUrl(pick.file), urls.installer);
    ok('the names match what app/update-feed.js asks GitHub for');

    assert.ok(rg.assetProblems({ installer: 'TGXCode Setup 1.0.950.exe', blockmap: 'x.blockmap', manifest: 'latest.yml' }).length,
        'a space would be rewritten by GitHub');
    assert.ok(rg.assetProblems({ ...names, manifest: 'latest-win.yml' }).length);
    ok('a name GitHub would rewrite, or a manifest not called latest.yml, is refused');

    assert.ok(rg.githubTarget({ build: { publish: { provider: 'github', owner: 'someone', repo: 'else' } } }).error);
    assert.ok(rg.githubTarget({ build: {} }).error);
    assert.strictEqual(TARGET.slug, `${feed.DEFAULT_GITHUB.owner}/${feed.DEFAULT_GITHUB.repo}`);
    ok('build.publish must name the repository the app reads by default');

    // ── the confirmation gate ──
    assert.ok(rg.confirmGate({ dryRun: false, isTTY: false, yes: false }).error);
    assert.strictEqual(rg.confirmGate({ dryRun: false, isTTY: false, yes: true }).mode, 'yes');
    assert.strictEqual(rg.confirmGate({ dryRun: false, isTTY: true, yes: false }).mode, 'prompt');
    assert.strictEqual(rg.confirmGate({ dryRun: false, isTTY: true, yes: true }).mode, 'prompt', 'a terminal always asks');
    assert.strictEqual(rg.confirmGate({ dryRun: true, isTTY: false, yes: false }).mode, 'dry');
    ok('no TTY refuses without --yes; a terminal always asks; a dry run needs neither');

    // ── refusals, each on its own, and nothing published or built ──
    async function refuses(label, opts, pattern) {
        const r = await runWith(opts);
        assert.strictEqual(r.code, 3, `${label}: exit ${r.code}\n${r.errs}`);
        assert.match(r.errs, pattern, label);
        assert.strictEqual(r.built(), 0, `${label}: built`);
        assert.ok(!published(r.calls), `${label}: published`);
    }
    await refuses('branch', { info: { ...INFO, branch: 'worktree-x' }, args: ['--yes'] }, /on branch worktree-x, not main/);
    await refuses('dev version', { info: { ...INFO, version: '1.0.951-dev.202612271200' }, args: ['--yes'] }, /dev build/);
    await refuses('dirty', { args: ['--yes'], overrides: { 'git status --porcelain': { code: 0, stdout: ' M bridge/server.js\n?? notes.txt\n' } } },
        /uncommitted or untracked files \(bridge\/server\.js, notes\.txt\)/);
    await refuses('unpushed', { args: ['--yes'], overrides: { 'git ls-remote origin refs/heads/main': { code: 0, stdout: `${PREV}\trefs/heads/main\n` } } },
        /is not on origin\/main/);
    await refuses('release exists', { args: ['--yes'], overrides: {
        'gh release view v1.0.950 --repo TheYearIsTwentyGX/TGXCode --json tagName': { code: 0, stdout: '{"tagName":"v1.0.950"}' } } },
    /a release v1\.0\.950 already exists/);
    await refuses('tag exists', { args: ['--yes'], overrides: {
        'git ls-remote --tags origin': { code: 0, stdout: `${SHA}\trefs/tags/v1.0.950\n` } } }, /tag v1\.0\.950 already exists/);
    await refuses('gh unreachable', { args: ['--yes'], overrides: {
        'gh release view v1.0.950 --repo TheYearIsTwentyGX/TGXCode --json tagName': { code: 4, stderr: 'gh auth login required' } } },
    /could not ask GitHub about v1\.0\.950: gh auth login required/);
    await refuses('no tty', {}, /no terminal to confirm in/);
    await refuses('--allow-dev', { args: ['--yes', '--allow-dev'] }, /--allow-dev is for release:local only/);
    await refuses('--no-bundle', { args: ['--yes', '--no-bundle'] }, /it carries its bridge/);
    await refuses('--feed', { args: ['--yes', '--feed', '/x'] }, /--feed is for release:local/);
    ok('refuses off main, a dev version, a dirty tree, an unpushed HEAD, an existing release or tag, no TTY without --yes');

    // HEAD behind origin's main is still on it.
    {
        const r = await runWith({ args: ['--dry-run'], overrides: {
            'git ls-remote origin refs/heads/main': { code: 0, stdout: `${PREV}\trefs/heads/main\n` },
            'git merge-base --is-ancestor': { code: 0 } } });
        assert.strictEqual(r.code, 0, r.errs);
    }
    ok('a HEAD that origin/main has moved past is pushed, and allowed');

    // All refusals are reported together, not one per run.
    {
        const r = await runWith({ info: { ...INFO, branch: 'x', dirty: true }, overrides: { 'git status --porcelain': { code: 0, stdout: ' M app/main.js\n' } } });
        assert.strictEqual(r.code, 3);
        for (const p of [/on branch x/, /dev build/, /uncommitted/, /no terminal/]) assert.match(r.errs, p);
    }
    ok('every refusal is listed at once');

    // ── dry run: says what it would do, builds and publishes nothing ──
    {
        const r = await runWith({ args: ['--dry-run'] });
        assert.strictEqual(r.code, 0, r.errs);
        assert.strictEqual(r.built(), 0);
        assert.strictEqual(r.asked(), 0);
        assert.ok(!published(r.calls), r.calls.join('\n'));
        assert.match(r.out, /gh release create v1\.0\.950 --repo TheYearIsTwentyGX\/TGXCode --target a{40} /);
        assert.match(r.out, /--draft TGXCode-Setup-1\.0\.950\.exe TGXCode-Setup-1\.0\.950\.exe\.blockmap/);
        assert.match(r.out, /gh release upload v1\.0\.950 .* latest\.yml/);
        assert.match(r.out, /gh release edit v1\.0\.950 .* --draft=false --latest/);
        assert.match(r.out, /Changes since v1\.0\.940:\n- Let the cards be resized/);
        assert.match(r.out, /releases\/latest\/download\/latest\.yml/);
        assert.match(r.out, /nothing built, nothing published/);
        assert.ok(r.calls.includes(`git log --no-merges --format=%s ${PREV}..${SHA}`), 'notes are the commits since the previous release');
    }
    ok('--dry-run prints the commit, the assets, the gh calls and the notes, and builds and publishes nothing');

    {
        const r = await runWith({ args: ['--dry-run', '--build'] });
        assert.strictEqual(r.code, 0, r.errs);
        assert.strictEqual(r.built(), 1);
        assert.ok(!published(r.calls));
        assert.match(r.out, /sha256 d{64} {2}TGXCode-Setup-1\.0\.950\.exe/);
    }
    ok('--dry-run --build builds and hashes, and still publishes nothing');

    // ── confirmation ──
    {
        const r = await runWith({ isTTY: true, answer: '1.0.949' });
        assert.strictEqual(r.code, 1);
        assert.strictEqual(r.asked(), 1);
        assert.ok(!published(r.calls));
    }
    ok('in a terminal, anything but the version typed back publishes nothing');

    // ── publishing: draft, latest.yml last, names checked, then made latest ──
    {
        const r = await runWith({ isTTY: true, answer: ' 1.0.950\n' });
        assert.strictEqual(r.code, 0, r.errs);
        const gh = r.calls.filter(c => /^gh release (create|upload|view v1\.0\.950 --repo \S+ --json assets|edit)/.test(c));
        assert.strictEqual(gh.length, 4, gh.join('\n'));
        assert.match(gh[0], /^gh release create v1\.0\.950 --repo TheYearIsTwentyGX\/TGXCode --target a{40} --title TGXCode 1\.0\.950 --notes-file \/tmp\/notes\.md --draft \/stage\/dist\/TGXCode-Setup-1\.0\.950\.exe \/stage\/dist\/TGXCode-Setup-1\.0\.950\.exe\.blockmap$/);
        assert.ok(!/latest\.yml/.test(gh[0]), 'latest.yml is not in the first upload');
        assert.strictEqual(gh[1], 'gh release upload v1.0.950 --repo TheYearIsTwentyGX/TGXCode /stage/dist/latest.yml');
        assert.match(gh[2], /--json assets,isDraft$/);
        assert.strictEqual(gh[3], 'gh release edit v1.0.950 --repo TheYearIsTwentyGX/TGXCode --draft=false --latest');
        assert.ok(!r.calls.some(c => /prerelease/.test(c)), 'never a prerelease');
        assert.ok(!r.calls.some(c => c.startsWith('gh release delete')));
    }
    ok('publishes as a draft, uploads latest.yml last, checks the names, then makes it a normal latest release');

    {
        const r = await runWith({ args: ['--yes'] });
        assert.strictEqual(r.code, 0, r.errs);
        assert.strictEqual(r.asked(), 0);
        assert.ok(r.calls.some(c => c.startsWith('gh release edit')));
    }
    ok('--yes with no terminal publishes without asking');

    // ── failures part way delete the draft ──
    {
        const r = await runWith({ args: ['--yes'], overrides: { 'gh release upload': { code: 1, stderr: 'HTTP 502' } } });
        assert.strictEqual(r.code, 1);
        assert.match(r.errs, /gh release upload failed: HTTP 502/);
        assert.ok(r.calls.includes('gh release delete v1.0.950 --repo TheYearIsTwentyGX/TGXCode --yes'), r.calls.join('\n'));
        assert.ok(!r.calls.some(c => c.startsWith('gh release edit')));
        assert.match(r.errs, /Nothing was left published/);
    }
    ok('a failed latest.yml upload deletes the draft and never publishes it');

    {
        const r = await runWith({ args: ['--yes'], overrides: {
            'gh release view v1.0.950 --repo TheYearIsTwentyGX/TGXCode --json assets,isDraft': { code: 0, stdout: '{"assets":[{"name":"TGXCode.Setup.1.0.950.exe"},{"name":"latest.yml"}]}' } } });
        assert.strictEqual(r.code, 1);
        assert.match(r.errs, /missing TGXCode-Setup-1\.0\.950\.exe/);
        assert.ok(r.calls.some(c => c.startsWith('gh release delete')));
        assert.ok(!r.calls.some(c => c.startsWith('gh release edit')));
    }
    ok('assets uploaded under other names are caught before publishing');

    {
        const r = await runWith({ args: ['--yes'], overrides: { 'gh release edit': { code: 1, stderr: 'boom' } } });
        assert.strictEqual(r.code, 1);
        assert.ok(r.calls.includes('gh release delete v1.0.950 --repo TheYearIsTwentyGX/TGXCode --yes --cleanup-tag'), r.calls.join('\n'));
    }
    ok('a failed publish deletes the release and the tag it may have made');

    {
        const r = await runWith({ args: ['--yes'], overrides: { 'gh release create': { code: 1, stderr: 'no' } } });
        assert.strictEqual(r.code, 1);
        assert.ok(!r.calls.some(c => c.startsWith('gh release delete')), 'nothing to delete when create failed');
    }
    ok('a failed create leaves nothing to clean up');

    {
        const r = await runWith({ args: ['--yes'], buildResult: { pick: { file: 'TGXCode-Setup-9.9.9.exe', version: '1.0.950' } } });
        assert.strictEqual(r.code, 1);
        assert.ok(!published(r.calls));
    }
    ok('an installer built under another name is not published');

    for (const bundle of [null, { ...BUNDLE, version: '1.0.949' }]) {
        const r = await runWith({ args: ['--yes'], buildResult: { bundle } });
        assert.strictEqual(r.code, 1);
        assert.match(r.errs, /carries (no bridge|bridge 1\.0\.949), expected 1\.0\.950/);
        assert.ok(!published(r.calls));
    }
    ok('nor one with no bridge in it, or another version’s');

    // ── notes ──
    {
        const { sh } = stub();
        const notes = rg.releaseNotes({ info: INFO, sha: SHA, installer: names.installer, sha256: 'e'.repeat(64), bundle: BUNDLE, previous: { tag: 'v1.0.940', sha: PREV }, sh });
        assert.match(notes, new RegExp(`built from ${SHA} on main`));
        assert.match(notes, /sha256 e{64} {2}TGXCode-Setup-1\.0\.950\.exe/);
        assert.match(notes, /More info → Run anyway/);
        assert.match(notes, /Node\.js v26\.15\.1 for Linux x64 \(sha256 f{64}, from a SHASUMS256\.txt signed by 890C08DB/);
    }
    {
        const many = Array.from({ length: 70 }, (_, i) => `Commit ${i}`).join('\n');
        const { sh, calls } = stub({ 'git log': { code: 0, stdout: many } });
        const notes = rg.releaseNotes({ info: INFO, sha: SHA, installer: names.installer, sha256: null, previous: null, sh });
        assert.match(notes, /first release on GitHub/);
        assert.match(notes, /…and 10 more/);
        assert.ok(calls.includes(`git log --no-merges --format=%s ${SHA}`));
    }
    ok('notes carry the commit, the sha256, the SmartScreen note and the commits since the last release');

    assert.deepStrictEqual(rg.parseRemoteTags(`${PREV}\trefs/tags/v1.0.9\n${'f'.repeat(40)}\trefs/tags/v1.0.10\n${SHA}\trefs/tags/v1.0.10^{}\n`),
        [{ tag: 'v1.0.9', sha: PREV }, { tag: 'v1.0.10', sha: SHA }]);
    assert.deepStrictEqual(rg.previousRelease(rg.parseRemoteTags(`${PREV}\trefs/tags/v1.0.9\n${SHA}\trefs/tags/v1.0.10\n${SHA}\trefs/tags/v2.0.0\n${SHA}\trefs/tags/vnext\n`), '1.0.950'),
        { tag: 'v1.0.10', sha: SHA });
    ok('the previous release is the highest version tag below this one, annotated tags peeled');

    console.log(`release-github: ${pass} passed`);
})().catch((err) => { console.error(err); process.exit(1); });
