// The decisions behind the New folder row's "Set up git" box, kept out of the
// picker so they can be tested without a page. Imports nothing.
//
// Two routes can make the folder. POST /api/projects/new makes a project: it
// runs `git init` and refuses anywhere inside another repository. POST
// /api/fs/mkdir makes a plain folder, and is the only one that may be used
// inside a repository, so a subfolder of a project still works. The box picks
// between them, and its default is a question the bridge already answers for the
// Publish link: is the folder being browsed inside a repository?

/** Why the box is off and locked when it is. Shown as its tooltip. */
export const IN_REPO_TIP = 'inside a git repository already';

/**
 * Whether making a folder in the directory `/api/github/repo-state` described
 * would put it inside a repository: the directory is a repository root
 * (`isGit`) or is below one (`insideOther`). An answer we could not get is not
 * "inside" — the bridge refuses a nested project in a sentence of its own, which
 * is better than a box locked on a guess.
 */
export function insideRepo(state) {
    return !!(state && (state.isGit || state.insideOther));
}

/**
 * What the box shows. `inRepo` is `insideRepo()`'s answer, or null while it is
 * still out. `touched` is whether somebody has clicked it since the row opened,
 * and `ticked` what it then says; an untouched box takes the default.
 *
 * Inside a repository it is off and disabled whatever was clicked, because the
 * ticked route would be refused. Anywhere else it is on unless they turned it off.
 */
export function gitBox({ inRepo, touched = false, ticked = true }) {
    if (inRepo) return { checked: false, disabled: true, title: IN_REPO_TIP };
    return { checked: touched ? !!ticked : true, disabled: false, title: '' };
}

/**
 * The request that makes `name` in `parent`: `{url, body}`, or `{problem}` when
 * the name cannot be sent as it is. `git` is the box's effective value — ticked
 * and not disabled.
 *
 * `/api/projects/new` takes one path and would make every missing folder on
 * the way, so a name with a slash would quietly become two levels. `/api/fs/mkdir`
 * refuses that itself, and the project route is held to the same.
 */
export function mkdirRequest({ parent, name, git }) {
    if (!git) return { url: '/api/fs/mkdir', body: { parent, name } };
    if (/[\\/]/.test(name)) {
        return { problem: 'A folder name cannot contain a slash — make one level at a time.' };
    }
    const dir = String(parent || '').replace(/\/+$/, '');
    return { url: '/api/projects/new', body: { path: `${dir}/${name}`, git: true } };
}

/**
 * What to tell somebody after either route answered. `/api/fs/mkdir` says
 * `created`; `/api/projects/new` says `ok` and lists `steps`, and answers 200
 * with `ok: false` when the folder was made and `git init` then failed, so that
 * is a warning rather than an error.
 */
export function madeMessage(r, name) {
    if (r && Array.isArray(r.steps)) {
        const bad = r.steps.find(s => !s.ok);
        if (bad) return { text: `Created ${name}, but ${bad.step} failed: ${bad.detail || 'no detail'}`, kind: 'warn' };
        return { text: `Created ${name} with git.`, kind: 'ok' };
    }
    return r && r.created === false
        ? { text: `${name} was already there.`, kind: 'ok' }
        : { text: `Created ${name}.`, kind: 'ok' };
}
