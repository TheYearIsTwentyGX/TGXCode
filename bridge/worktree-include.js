'use strict';

// Copying a project's gitignored local files into a worktree TGXCode has just
// made, as the repository's `.worktreeinclude` names them.
//
// A worktree is a fresh checkout, so it has everything git tracks and nothing
// else: no `.env`, no local config. Claude Code and the Claude desktop app copy
// what `.worktreeinclude` names into every worktree *they* create. This does the
// same for the ones the bridge makes (bridge/worktree.js), so a worktree started
// from here arrives the same as one an agent made, and one file serves both.
//
// The semantics are Claude Code's, from its worktree docs: the file sits at the
// repository root, it is `.gitignore` syntax, and **only a file that both matches
// a pattern and is gitignored is copied**, so a tracked file is never duplicated.
// What it decided beyond that:
//
//   * **git does the matching.** `ls-files --others --ignored --exclude-from`
//     lists untracked paths matching the include patterns, and `check-ignore`
//     keeps the ones the repository's own rules ignore. Negation, `**`,
//     directory patterns and "a file cannot be re-included under an excluded
//     directory" are then exactly gitignore's, because they are gitignore. A
//     second implementation of that syntax here would disagree with git
//     somewhere, and git is the one the person wrote the file against.
//   * **Never overwrites.** A destination that exists, as anything, is left
//     alone and reported as `exists`. The worktree was made a moment ago, so
//     the only way one exists is that the branch tracks it or something else
//     put it there, and either way it is not ours to replace.
//   * **Never follows a symlink out of the repository.** A symlink is copied as
//     a link, never followed, and only when its target resolves inside the
//     source checkout; anything else is `symlink-outside`. And the directory a
//     copy lands in must resolve inside the new worktree, so a tracked symlink
//     in the branch cannot aim a copy somewhere else (`dest-escapes`).
//   * **Bounded, and never half-copied.** Each entry is measured before
//     anything is copied, and one that would take the total past MAX_FILES or
//     MAX_BYTES is skipped whole as `too-large`. `node_modules` belongs in the
//     setup step (`npm ci`), not here, and the docs say so.
//   * **Async.** The bridge serves every window from one event loop.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');

const INCLUDE_FILE = '.worktreeinclude';
const MAX_FILES = 20_000;
const MAX_BYTES = 512 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;

const inside = (p, dir) => p === dir || p.startsWith(dir + path.sep);

/** Run git, resolving `{ok, stdout}`. `input` is written to its stdin. */
function git(cwd, args, input = null) {
    return new Promise((resolve) => {
        const child = execFile('git', ['-C', cwd, ...args],
            { timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
            (err, stdout) => {
                // check-ignore exits 1 when nothing matched, which is an answer.
                const ok = !err || (err.code === 1 && args[0] === 'check-ignore');
                resolve({ ok, stdout: stdout || '' });
            });
        if (input != null) { child.stdin.end(input); }
    });
}

const splitZ = (s) => String(s || '').split('\0').filter(Boolean);

/**
 * The repository-relative paths `.worktreeinclude` selects in `top`: matched and
 * gitignored, untracked by definition. A directory is listed once, with its
 * trailing `/`, when the whole of it is selected.
 *
 * @returns {Promise<{declared: boolean, paths: string[]}>}
 */
async function selected(top) {
    const file = path.join(top, INCLUDE_FILE);
    let st;
    try { st = fs.lstatSync(file); } catch { return { declared: false, paths: [] }; }
    // A symlinked include file could name patterns from anywhere; the file is
    // the repository's own or it is nothing.
    if (!st.isFile()) return { declared: false, paths: [] };

    const exclude = `--exclude-from=${file}`;
    const listed = await git(top, ['ls-files', '-z', '--others', '--ignored', '--directory', exclude]);
    if (!listed.ok) return { declared: true, paths: [] };
    const candidates = [...new Set(splitZ(listed.stdout))];
    if (!candidates.length) return { declared: true, paths: [] };

    const ignored = new Set(splitZ((await git(top, ['check-ignore', '-z', '--stdin'],
        candidates.join('\0') + '\0')).stdout));

    const out = new Set();
    for (const c of candidates) {
        if (ignored.has(c)) { out.add(c); continue; }
        // A directory every path in which matches an include pattern, but which
        // is not itself ignored as a whole: some of its files may be. Asked
        // file by file.
        if (!c.endsWith('/')) continue;
        const inner = await git(top, ['ls-files', '-z', '--others', '--ignored', exclude, '--', c]);
        const files = splitZ(inner.stdout);
        if (!files.length) continue;
        const ig = splitZ((await git(top, ['check-ignore', '-z', '--stdin'], files.join('\0') + '\0')).stdout);
        for (const f of ig) out.add(f);
    }
    // Drop anything already covered by a selected directory: git lists both
    // `other/` and `other/u.txt` in some shapes, and copying the second after
    // the first would report it as `exists`.
    const dirs = [...out].filter(p => p.endsWith('/'));
    return {
        declared: true,
        paths: [...out].filter(p => !dirs.some(d => d !== p && p.startsWith(d))).sort(),
    };
}

/** Files and bytes under one entry, without following links. */
async function measure(abs) {
    let files = 0;
    let bytes = 0;
    const walk = async (p) => {
        const st = await fsp.lstat(p);
        if (st.isDirectory()) {
            for (const name of await fsp.readdir(p)) await walk(path.join(p, name));
        } else {
            files++;
            if (st.isFile()) bytes += st.size;
        }
    };
    await walk(abs);
    return { files, bytes };
}

/** Does this link, read where it sits, resolve inside `top`? Missing targets count as their path. */
function linkStaysInside(linkPath, top) {
    let target;
    try { target = fs.readlinkSync(linkPath); } catch { return false; }
    const resolved = path.resolve(path.dirname(linkPath), target);
    let real = resolved;
    try { real = fs.realpathSync(resolved); } catch { /* dangling: judge the path itself */ }
    return inside(real, top) && inside(resolved, top);
}

/** The nearest existing ancestor of `p`, resolved. */
function realAncestor(p) {
    let cur = p;
    for (;;) {
        try { return fs.realpathSync(cur); } catch { /* keep climbing */ }
        const up = path.dirname(cur);
        if (up === cur) return cur;
        cur = up;
    }
}

/**
 * Copy one entry, a file, link or directory, from `src` to `dst`. Links inside a
 * directory that point out of the source are skipped and reported; nothing is
 * overwritten. Returns how many files were written.
 */
async function copyEntry(src, dst, { srcTop, dstTop, rel, skipped }) {
    const st = await fsp.lstat(src);
    let exists = false;
    try { await fsp.lstat(dst); exists = true; } catch { /* the normal case */ }

    if (st.isDirectory()) {
        if (exists) {
            const dstSt = await fsp.lstat(dst);
            // Merging into a real directory the branch already has is fine, file
            // by file; one that is a link or a file is somebody else's.
            if (!dstSt.isDirectory()) { skipped.push({ path: rel, reason: 'exists' }); return 0; }
        } else {
            await fsp.mkdir(dst, { mode: st.mode & 0o777 });
        }
        if (!inside(fs.realpathSync(dst), dstTop)) {
            skipped.push({ path: rel, reason: 'dest-escapes' });
            return 0;
        }
        let n = 0;
        for (const name of await fsp.readdir(src)) {
            n += await copyEntry(path.join(src, name), path.join(dst, name),
                { srcTop, dstTop, rel: `${rel.replace(/\/$/, '')}/${name}`, skipped });
        }
        return n;
    }
    if (exists) { skipped.push({ path: rel, reason: 'exists' }); return 0; }
    if (st.isSymbolicLink()) {
        if (!linkStaysInside(src, srcTop)) { skipped.push({ path: rel, reason: 'symlink-outside' }); return 0; }
        await fsp.symlink(await fsp.readlink(src), dst);
        return 1;
    }
    if (!st.isFile()) { skipped.push({ path: rel, reason: 'not-a-file' }); return 0; }
    // COPYFILE_EXCL: the lstat above and this copy are two calls, and a file
    // appearing between them must still not be overwritten.
    await fsp.copyFile(src, dst, fs.constants.COPYFILE_EXCL);
    await fsp.chmod(dst, st.mode & 0o777).catch(() => {});
    return 1;
}

/**
 * Copy what `<srcTop>/.worktreeinclude` selects into the worktree at `dstTop`.
 *
 * @returns {Promise<{declared: boolean, copied: string[], skipped: {path, reason}[],
 *   files: number, bytes: number, ms: number}>}
 */
async function copyIncluded(srcTop, dstTop, { maxFiles = MAX_FILES, maxBytes = MAX_BYTES } = {}) {
    const began = Date.now();
    const result = { declared: false, copied: [], skipped: [], files: 0, bytes: 0, ms: 0 };
    let src;
    let dst;
    try {
        src = fs.realpathSync(srcTop);
        dst = fs.realpathSync(dstTop);
    } catch {
        return result;
    }
    if (src === dst) return result;
    const { declared, paths } = await selected(src);
    result.declared = declared;

    for (const rel of paths) {
        const clean = rel.replace(/\/$/, '');
        const from = path.join(src, clean);
        const to = path.join(dst, clean);
        try {
            const st = await fsp.lstat(from);
            // A selected path that is itself a link: copied as a link if it stays
            // inside, never followed.
            if (st.isSymbolicLink() && !linkStaysInside(from, src)) {
                result.skipped.push({ path: rel, reason: 'symlink-outside' });
                continue;
            }
            // Where it would land must be inside the new worktree, through
            // whatever the branch has made of the directories on the way.
            if (!inside(realAncestor(path.dirname(to)), dst)) {
                result.skipped.push({ path: rel, reason: 'dest-escapes' });
                continue;
            }
            const size = st.isDirectory() ? await measure(from) : { files: 1, bytes: st.isFile() ? st.size : 0 };
            if (result.files + size.files > maxFiles || result.bytes + size.bytes > maxBytes) {
                result.skipped.push({ path: rel, reason: 'too-large' });
                continue;
            }
            await fsp.mkdir(path.dirname(to), { recursive: true });
            if (!inside(fs.realpathSync(path.dirname(to)), dst)) {
                result.skipped.push({ path: rel, reason: 'dest-escapes' });
                continue;
            }
            const n = await copyEntry(from, to, { srcTop: src, dstTop: dst, rel, skipped: result.skipped });
            if (n > 0) {
                result.copied.push(rel);
                result.files += n;
                result.bytes += size.bytes;
            }
        } catch (err) {
            result.skipped.push({ path: rel, reason: 'error', error: err.message });
        }
    }
    result.ms = Date.now() - began;
    return result;
}

module.exports = { copyIncluded, selected, INCLUDE_FILE, MAX_FILES, MAX_BYTES };
