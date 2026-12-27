'use strict';

// `npm run release:github`: publish the Windows shell as a GitHub release, the
// feed the app reads when *Settings → Updates → Where to look* is GitHub releases.
// scripts/release.js runs this for `--github`, so the staging, the version and
// build-info.json are the ones `release:local` uses.
//
// **Agents run this only with the user's explicit approval** (CLAUDE.md). `gh` is
// signed in as the user in every session, and every installed copy fetches and
// runs what this publishes. The user decided on a local script over an Actions
// workflow (docs/plans/28-all-in-one-installer.md D7). With no GitHub
// environment to hold an approval, these refusals stand in for one:
//
// - clean `main`, HEAD on origin, a version with no `-dev`, and no `--allow-dev`;
// - no release or tag for that version yet;
// - a typed confirmation: in a terminal the user types the version. With no TTY
//   it refuses unless `--yes` is passed. `--yes` is for the user's own scripts,
//   and an agent must never add it.
//
// None of this stops someone who edits the script or calls `gh release` by hand.
// It guards against an agent's mistake, not a determined one.
//
// **The order of publishing.** The release is created as a draft with the
// installer and its blockmap, then latest.yml is uploaded last. The asset names
// are checked against what the app will ask for, and only then is the draft made
// a normal, latest release. A draft is invisible to `releases/latest`, so no app
// ever sees a release without latest.yml. GitHub creates the tag on publish, so
// a failure before that leaves no tag. If anything fails, the release is deleted
// (with its tag, if one was made). Nothing is left half published.
//
// Everything that touches git or gh goes through `sh`, so test/release-github.test.js
// drives every refusal with stubs and never spawns a real `gh`.

const fs = require('fs');
const crypto = require('crypto');
const { compareVersions, parseVersion, feedLocation, DEFAULT_GITHUB } = require('../app/update-feed');

const MAX_NOTE_COMMITS = 60;
// GitHub rewrites any other character in an asset name (a space becomes a dot),
// and the app asks for the name latest.yml gives, so a name outside this set
// would 404 for every installed copy.
const SAFE_ASSET = /^[A-Za-z0-9._-]+$/;

/** `owner/repo` from package.json's build.publish, or `{ error }`. */
function githubTarget(pkg) {
    const pub = pkg?.build?.publish;
    if (!pub || pub.provider !== 'github' || !pub.owner || !pub.repo) {
        return { error: 'package.json build.publish does not name a GitHub repository' };
    }
    if (pub.owner !== DEFAULT_GITHUB.owner || pub.repo !== DEFAULT_GITHUB.repo) {
        return { error: `package.json publishes to ${pub.owner}/${pub.repo}, but the app reads `
            + `${DEFAULT_GITHUB.owner}/${DEFAULT_GITHUB.repo} unless told otherwise (app/update-feed.js DEFAULT_GITHUB)` };
    }
    return { owner: pub.owner, repo: pub.repo, slug: `${pub.owner}/${pub.repo}` };
}

/**
 * The assets a release of `version` carries, named as electron-builder names them
 * (`build.nsis.artifactName`) and as the app's GitHub feed asks for them:
 * `releases/latest/download/latest.yml`, then the installer latest.yml names.
 */
function assetNames(pkg, version) {
    const template = pkg?.build?.nsis?.artifactName || '${productName}-Setup-${version}.${ext}';
    const installer = template
        .replace(/\$\{productName\}/g, pkg?.build?.productName || pkg?.productName || pkg?.name)
        .replace(/\$\{version\}/g, version)
        .replace(/\$\{ext\}/g, 'exe');
    return { installer, blockmap: `${installer}.blockmap`, manifest: 'latest.yml' };
}

/** Where an installed app will fetch each asset from, for the plan and the tests. */
function feedUrls(target, names) {
    const loc = feedLocation({ source: 'github', github: { owner: target.owner, repo: target.repo } }, { platform: 'win32' });
    return { manifest: loc.manifest, installer: loc.fileUrl(names.installer) };
}

/** Why each asset name would not reach the app, as sentences; empty when they all would. */
function assetProblems(names) {
    const out = [];
    for (const n of [names.installer, names.blockmap, names.manifest]) {
        if (!SAFE_ASSET.test(n)) out.push(`asset name ${JSON.stringify(n)} has characters GitHub would rewrite`);
    }
    if (names.manifest !== 'latest.yml') out.push('the manifest must be uploaded as latest.yml, the name the app asks for');
    return out;
}

/**
 * Whether this run may publish, before anything is built. `{ mode }` is `dry`,
 * `prompt` (a terminal: the user types the version) or `yes`; `{ error }` refuses.
 */
function confirmGate({ dryRun, isTTY, yes }) {
    if (dryRun) return { mode: 'dry' };
    if (isTTY) return { mode: 'prompt' };
    if (yes) return { mode: 'yes' };
    return { error: 'no terminal to confirm in, so nothing is published. Run it yourself in a terminal and type '
        + 'the version when asked. (--yes skips the question; it is for the user\'s own scripts, never for an agent.)' };
}

/**
 * Every reason not to publish `info` to `target`, checked through `sh` (git and gh,
 * read-only). Returns `{ problems, sha, remoteTags }`; publish only when
 * `problems` is empty.
 */
function preflight({ info, target, sh, args = [] }) {
    const problems = [];
    const tag = `v${info.version}`;

    if (args.includes('--allow-dev')) problems.push('--allow-dev is for release:local only; GitHub gets clean main or nothing');
    if (args.includes('--no-bundle')) problems.push('--no-bundle is for release:local only; a GitHub build runs with no checkout, so it carries its bridge');
    if (args.includes('--feed') || args.some(a => a.startsWith('--feed='))) problems.push('--feed is for release:local; release:github publishes to GitHub');
    if (info.branch !== 'main') problems.push(`on branch ${info.branch || '(none)'}, not main`);
    if (info.dirty || /-/.test(info.version) || !parseVersion(info.version)) {
        problems.push(`${info.version} is a dev build; only a clean main gets a release version`);
    }

    const status = sh('git', ['status', '--porcelain']);
    if (status.code !== 0) problems.push(`git status failed: ${firstLine(status.stderr)}`);
    else {
        const dirty = status.stdout.split('\n').filter(l => l.trim());
        if (dirty.length) {
            const files = dirty.slice(0, 5).map(l => l.slice(3)).join(', ');
            problems.push(`the tree has uncommitted or untracked files (${files}${dirty.length > 5 ? ', …' : ''})`);
        }
    }

    const head = sh('git', ['rev-parse', 'HEAD']);
    const sha = head.code === 0 ? head.stdout.trim() : null;
    if (!sha) problems.push(`git rev-parse HEAD failed: ${firstLine(head.stderr)}`);

    const remote = sh('git', ['ls-remote', 'origin', 'refs/heads/main']);
    const remoteMain = remote.code === 0 ? (remote.stdout.trim().split(/\s+/)[0] || null) : null;
    if (remote.code !== 0) problems.push(`could not read origin's main: ${firstLine(remote.stderr)}`);
    else if (!remoteMain) problems.push('origin has no main branch');
    else if (sha && remoteMain !== sha) {
        const anc = sh('git', ['merge-base', '--is-ancestor', sha, remoteMain]);
        if (anc.code !== 0) problems.push(`HEAD ${sha.slice(0, 12)} is not on origin/main; push it (or land it) first`);
    }

    const tags = sh('git', ['ls-remote', '--tags', 'origin', 'refs/tags/v*']);
    const remoteTags = tags.code === 0 ? parseRemoteTags(tags.stdout) : [];
    if (tags.code !== 0) problems.push(`could not list origin's tags: ${firstLine(tags.stderr)}`);
    else if (remoteTags.some(t => t.tag === tag)) problems.push(`tag ${tag} already exists on origin`);

    const view = sh('gh', ['release', 'view', tag, '--repo', target.slug, '--json', 'tagName']);
    if (view.code === 0) problems.push(`a release ${tag} already exists on ${target.slug}`);
    else if (!/not found/i.test(view.stderr || '')) problems.push(`could not ask GitHub about ${tag}: ${firstLine(view.stderr)}`);

    return { problems, sha, remoteTags };
}

function firstLine(s) {
    return String(s || '').trim().split('\n')[0] || 'no output';
}

/** `git ls-remote --tags` into `[{ tag, sha }]`, annotated tags peeled. */
function parseRemoteTags(text) {
    const byTag = new Map();
    for (const line of String(text || '').split('\n')) {
        const m = /^([0-9a-f]{7,64})\s+refs\/tags\/(.+?)(\^\{\})?$/.exec(line.trim());
        if (!m) continue;
        if (m[3] || !byTag.has(m[2])) byTag.set(m[2], m[1]);
    }
    return [...byTag].map(([tag, sha]) => ({ tag, sha }));
}

/** The highest `v<semver>` tag below `version`, or null. */
function previousRelease(remoteTags, version) {
    const usable = remoteTags.filter(t => /^v\d/.test(t.tag) && parseVersion(t.tag) && compareVersions(t.tag, version) < 0);
    usable.sort((a, b) => compareVersions(b.tag, a.tag));
    return usable[0] || null;
}

/**
 * The release notes: what was built, from which commit, its sha256, the Node inside it
 * and who signed that, and the commits since the last one. `bundle` is the manifest
 * scripts/bundle.js wrote.
 */
function releaseNotes({ info, sha, installer, sha256, bundle = null, previous, sh }) {
    const lines = [
        `TGXCode ${info.version}, the Windows shell, built from ${sha} on main.`,
        '',
        `sha256 ${sha256 || '(computed after the build)'}  ${installer}`,
        '',
        bundle ? `It carries the bridge, with Node.js ${bundle.node} for Linux x64 (sha256 ${bundle.nodeSha256}, from a SHASUMS256.txt signed by ${bundle.nodeSignedBy}).`
            : 'It carries the bridge, with Node.js for Linux x64 (version, sha256 and signer filled in after the build).',
        '',
        'Builds are unsigned: a browser download gets *Windows protected your PC*, and *More info → Run anyway* gets past it. '
            + 'Installed copies update themselves from this release without that prompt.',
        '',
    ];
    const range = previous ? `${previous.sha}..${sha}` : sha;
    const log = sh('git', ['log', '--no-merges', '--format=%s', range]);
    const subjects = log.code === 0 ? log.stdout.split('\n').map(s => s.trim()).filter(Boolean) : null;
    lines.push(previous ? `Changes since ${previous.tag}:` : 'Changes (first release on GitHub; most recent first):');
    if (!subjects) lines.push(`(could not list commits: ${firstLine(log.stderr)})`);
    else if (!subjects.length) lines.push('- No commits since the last release.');
    else {
        for (const s of subjects.slice(0, MAX_NOTE_COMMITS)) lines.push(`- ${s}`);
        if (subjects.length > MAX_NOTE_COMMITS) lines.push(`- …and ${subjects.length - MAX_NOTE_COMMITS} more`);
    }
    return lines.join('\n') + '\n';
}

/**
 * The gh calls that publish, in order. `files` are local paths whose basenames
 * are the asset names; `blockmap` may be null.
 */
function publishSteps({ tag, target, sha, version, notesFile, files }) {
    const repo = ['--repo', target.slug];
    const create = ['release', 'create', tag, ...repo, '--target', sha, '--title', `TGXCode ${version}`,
        '--notes-file', notesFile, '--draft', files.installer];
    if (files.blockmap) create.push(files.blockmap);
    return [
        { what: 'create the release as a draft, with the installer and blockmap', argv: create },
        { what: 'upload latest.yml last', argv: ['release', 'upload', tag, ...repo, files.manifest] },
        { what: 'check the uploaded names', argv: ['release', 'view', tag, ...repo, '--json', 'assets,isDraft'], verify: true },
        { what: 'publish: a normal release, marked latest', argv: ['release', 'edit', tag, ...repo, '--draft=false', '--latest'] },
    ];
}

const basename = (p) => String(p).split(/[\\/]/).pop();

/**
 * Run the steps. On any failure after the draft exists, delete it (and a tag, if
 * one was made) so nothing half-published is left. Returns `{ ok }` or `{ error, cleanedUp }`.
 */
function publish({ steps, tag, target, files, sh, log = () => {} }) {
    const expected = [files.installer, files.blockmap, files.manifest].filter(Boolean).map(basename);
    let created = false;
    let tagMayExist = false;
    for (const step of steps) {
        log(`  ${step.what}`);
        // Publishing a draft is what creates the tag, so from here a failure may leave one.
        if (step.argv[1] === 'edit') tagMayExist = true;
        const r = sh('gh', step.argv);
        if (r.code !== 0) return fail(`gh ${step.argv.slice(0, 2).join(' ')} failed: ${firstLine(r.stderr)}`);
        if (step.argv[1] === 'create') created = true;
        if (step.verify) {
            let names = [];
            try { names = (JSON.parse(r.stdout).assets || []).map(a => a.name); } catch { /* checked below */ }
            const missing = expected.filter(n => !names.includes(n));
            if (missing.length) return fail(`GitHub has the assets as ${names.join(', ') || 'nothing'}; missing ${missing.join(', ')}`);
        }
    }
    return { ok: true };

    function fail(error) {
        if (!created) return { error, cleanedUp: true };
        log(`  deleting the partial release ${tag}`);
        const del = sh('gh', ['release', 'delete', tag, '--repo', target.slug, '--yes', ...(tagMayExist ? ['--cleanup-tag'] : [])]);
        return { error, cleanedUp: del.code === 0 };
    }
}

/**
 * The whole of `release:github` after the WSL check, with everything outside
 * this file passed in: `sh(cmd, argv)` → `{ code, stdout, stderr }`, `build()` →
 * `{ dist, pick, bundle }` (scripts/release.js's Windows build), `ask(question)` → the
 * typed answer, `writeNotes(text)` → a file path. Returns the exit code.
 */
async function run({ info, pkg, args, sh, isTTY, ask, build, writeNotes, exists = fs.existsSync,
    hash = sha256File, log = console.log, err = console.error }) {
    const dryRun = args.includes('--dry-run');
    const target = githubTarget(pkg);
    if (target.error) { err(`release:github: ${target.error}.`); return 2; }

    const tag = `v${info.version}`;
    const names = assetNames(pkg, info.version);
    const gate = confirmGate({ dryRun, isTTY, yes: args.includes('--yes') });
    const pre = preflight({ info, target, sh, args });
    const problems = [...pre.problems, ...assetProblems(names), ...(gate.error ? [gate.error] : [])];
    if (problems.length) {
        err(`release:github refuses to publish ${info.version}:`);
        for (const p of problems) err(`  - ${p}`);
        return 3;
    }

    const previous = previousRelease(pre.remoteTags, info.version);
    const urls = feedUrls(target, names);
    log('');
    log(`  TGXCode ${info.version}  →  ${target.slug} release ${tag}`);
    log(`  commit    ${pre.sha} on main`);
    log(`  shell     ${info.shellHash.slice(0, 12)}`);
    log(`  since     ${previous ? `${previous.tag} (${previous.sha.slice(0, 12)})` : 'no earlier release'}`);
    log('  assets    ' + names.installer);
    log('            ' + names.blockmap + '  (if electron-builder wrote one)');
    log('            ' + names.manifest + '  (uploaded last)');
    log(`  the app reads ${urls.manifest}`);
    log(`        then ${urls.installer}`);
    log('');

    const placeholder = { installer: names.installer, blockmap: names.blockmap, manifest: names.manifest };
    if (dryRun && !args.includes('--build')) {
        log('Would build the installer as release:local does, after clearing its staging directory, then run:');
        for (const s of publishSteps({ tag, target, sha: pre.sha, version: info.version, notesFile: '<notes>', files: placeholder })) {
            log(`  gh ${s.argv.join(' ')}`);
        }
        log('and delete the release if any step fails. Release notes would read:');
        log('');
        log(releaseNotes({ info, sha: pre.sha, installer: names.installer, sha256: null, previous, sh }));
        log('Dry run: nothing built, nothing published. --dry-run --build builds and hashes too.');
        return 0;
    }

    const built = await build();
    if (built.pick.file !== names.installer) {
        err(`release:github: electron-builder named the installer ${built.pick.file}, expected ${names.installer}. Not published.`);
        return 1;
    }
    const join = (n) => `${built.dist}/${n}`;
    const files = {
        installer: join(names.installer),
        blockmap: exists(join(names.blockmap)) ? join(names.blockmap) : null,
        manifest: join(names.manifest),
    };
    const sha256 = hash(files.installer);
    if (!built.bundle || built.bundle.version !== info.version) {
        err(`release:github: the build carries ${built.bundle ? `bridge ${built.bundle.version}` : 'no bridge'}, expected ${info.version}. Not published.`);
        return 1;
    }
    const notes = releaseNotes({ info, sha: pre.sha, installer: names.installer, sha256, bundle: built.bundle, previous, sh });
    log('');
    log(`  sha256    ${sha256}  ${names.installer}`);
    log('');
    log(notes);

    const notesFile = writeNotes(notes);
    const steps = publishSteps({ tag, target, sha: pre.sha, version: info.version, notesFile, files });
    if (dryRun) {
        for (const s of steps) log(`  gh ${s.argv.join(' ')}`);
        log('Dry run: built and hashed, nothing published.');
        return 0;
    }

    if (gate.mode === 'prompt') {
        const answer = String(await ask(`Publish ${info.version} to ${target.slug} for every installed copy? Type the version to go ahead: `)).trim();
        if (answer !== info.version) { log('Not published.'); return 1; }
    }

    log('Publishing:');
    const result = publish({ steps, tag, target, files, sh, log });
    if (!result.ok) {
        err(`release:github failed: ${result.error}.`);
        err(result.cleanedUp ? 'Nothing was left published.' : `Deleting the partial release failed too: check https://github.com/${target.slug}/releases and delete ${tag} by hand.`);
        return 1;
    }
    log('');
    log(`Published ${tag}: https://github.com/${target.slug}/releases/tag/${tag}`);
    log('Apps set to GitHub releases pick it up on their next check.');
    return 0;
}

function sha256File(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

module.exports = {
    githubTarget, assetNames, feedUrls, assetProblems, confirmGate, preflight,
    parseRemoteTags, previousRelease, releaseNotes, publishSteps, publish, run, sha256File,
};
