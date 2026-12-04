#!/usr/bin/env bash
#
# Publish docs/wiki/ to the repository's GitHub wiki.
#
#   npm run wiki:publish                  check, mirror, show what changes, commit, push
#   npm run wiki:publish -- --dry-run     the same, but stop before committing
#   npm run wiki:publish -- --remote URL  publish somewhere else (a scratch bare repo)
#   npm run wiki:publish -- --allow-unmerged
#                                         publish from a commit that is not on origin/main
#
#   exit 0   published, nothing to publish, or a dry run that could have published
#   exit 1   refused or failed; the message says which and what to do
#
# The pages are written and reviewed here, in docs/wiki/, like everything else,
# and the wiki is a mirror of them. Edits made in GitHub's wiki editor are
# overwritten by the next publish. That is the point: one source, reviewed.
#
# What it will and will not touch. In the wiki it adds, changes and deletes
# top-level `*.md` pages only, so a page removed from docs/wiki/ is removed from
# the wiki, and anything else in the wiki (an image uploaded through the web
# editor) is left alone. It refuses to push if the staged change names any path
# that is not one of those pages.
#
# Why it refuses:
#   - The wiki does not exist yet. GitHub creates TGXCode.wiki.git only when the
#     first page is saved in the web UI, so there is nothing to clone or push to.
#   - docs/wiki/ has uncommitted changes. The commit message names the source
#     commit, and that has to be the text being published.
#   - The source commit is not on origin/main. The pages link to
#     `blob/main/…#anchor`, which only resolves once the text is on main.
#   - scripts/wiki-check.js finds a broken link or something private.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/docs/wiki"
REMOTE="https://github.com/TheYearIsTwentyGX/TGXCode.wiki.git"
WIKI_HOME="https://github.com/TheYearIsTwentyGX/TGXCode/wiki"
DRY=0
ALLOW_UNMERGED=0

while [ $# -gt 0 ]; do
    case "$1" in
        --dry-run) DRY=1 ;;
        --allow-unmerged) ALLOW_UNMERGED=1 ;;
        --remote) shift; REMOTE="${1:?--remote needs a URL}" ;;
        --remote=*) REMOTE="${1#--remote=}" ;;
        -h|--help) sed -n '2,32p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "publish-wiki: unknown option $1 (try --help)" >&2; exit 1 ;;
    esac
    shift
done

say()    { echo "publish-wiki: $*"; }
refuse() { echo "publish-wiki: $*" >&2; exit 1; }

[ -d "$SRC" ] || refuse "no $SRC to publish"
ls "$SRC"/*.md >/dev/null 2>&1 || refuse "no pages in docs/wiki/"

# 1. The pages are sound.
node "$ROOT/scripts/wiki-check.js" || refuse "fix what wiki-check reports, then rerun"

# 2. What is published is what is committed.
if [ -n "$(git -C "$ROOT" status --porcelain -- docs/wiki)" ]; then
    git -C "$ROOT" status --short -- docs/wiki >&2
    refuse "docs/wiki/ has uncommitted changes. Commit them first: the wiki commit names the source commit."
fi
SHA="$(git -C "$ROOT" rev-parse HEAD)"
SHORT="$(git -C "$ROOT" rev-parse --short HEAD)"
SUBJECT="$(git -C "$ROOT" log -1 --format=%s HEAD)"

# 3. And it is on main, so the blob/main links in it resolve.
if [ "$ALLOW_UNMERGED" -eq 0 ]; then
    git -C "$ROOT" fetch -q origin main 2>/dev/null || say "could not fetch origin/main; checking against the last one fetched"
    if ! git -C "$ROOT" merge-base --is-ancestor HEAD origin/main 2>/dev/null; then
        if [ "$DRY" -eq 1 ]; then
            say "note: $SHORT is not on origin/main yet, so a real publish would refuse. Land it first."
        else
            refuse "$SHORT is not on origin/main. Land it first, so the pages' blob/main links resolve, or pass --allow-unmerged."
        fi
    fi
fi

# 4. The wiki exists.
if ! LS_ERR="$(GIT_TERMINAL_PROMPT=0 git ls-remote "$REMOTE" 2>&1 >/dev/null)"; then
    if printf '%s' "$LS_ERR" | grep -qi 'not found\|does not exist\|could not read'; then
        refuse "the wiki repository does not exist yet.
  GitHub creates it when the first page is saved. Open $WIKI_HOME,
  press \"Create the first page\", save it with any text, then rerun this.
  (This script replaces that page with docs/wiki/Home.md.)"
    fi
    refuse "could not reach $REMOTE:
$LS_ERR"
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/tgxcode-wiki.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

GIT_TERMINAL_PROMPT=0 git clone -q "$REMOTE" "$WORK/wiki" || refuse "could not clone $REMOTE"
cd "$WORK/wiki"
BRANCH="$(git symbolic-ref --short HEAD 2>/dev/null || echo master)"

# 5. Mirror: top-level pages only.
find . -maxdepth 1 -type f -name '*.md' -delete
cp "$SRC"/*.md .
git add -A -- ':(glob)*.md'

if git diff --cached --quiet; then
    say "the wiki already matches docs/wiki/ at $SHORT; nothing to publish"
    exit 0
fi

# 6. Nothing but those pages, ever.
BAD="$(git diff --cached --name-only | grep -v '^[^/]*\.md$' || true)"
[ -z "$BAD" ] || refuse "the change touches paths that are not wiki pages, refusing:
$BAD"

say "changes to the wiki, from $SHORT ($SUBJECT):"
git diff --cached --name-status | while IFS=$'\t' read -r st path rest; do
    case "$st" in
        A) echo "  create  ${path%.md}" ;;
        M) echo "  change  ${path%.md}" ;;
        D) echo "  delete  ${path%.md}" ;;
        R*) echo "  rename  ${path%.md} -> ${rest%.md}" ;;
        *) echo "  $st  $path" ;;
    esac
done
git diff --cached --stat | tail -1

if [ "$DRY" -eq 1 ]; then
    say "dry run: nothing committed or pushed"
    exit 0
fi

# 7. Commit as whoever publishes, with a message that says where it came from.
NAME="$(git -C "$ROOT" config user.name || true)"
EMAIL="$(git -C "$ROOT" config user.email || true)"
IDENT=()
[ -n "$NAME" ] && IDENT+=(-c "user.name=$NAME")
[ -n "$EMAIL" ] && IDENT+=(-c "user.email=$EMAIL")
if [ -z "$NAME$EMAIL" ] && [ -z "${GIT_AUTHOR_NAME:-}" ]; then
    refuse "git has no user.name or user.email here. Set them, or GIT_AUTHOR_NAME/GIT_AUTHOR_EMAIL and the GIT_COMMITTER_ pair, and rerun."
fi

git "${IDENT[@]}" commit -q -F - <<EOF
Publish the wiki from TGXCode $SHORT

The pages are mirrored from docs/wiki/ in the main repository, at
$SHA:
"$SUBJECT"

Edit them there, in a pull request. An edit made here is replaced by the
next publish.
EOF

GIT_TERMINAL_PROMPT=0 git push -q origin "HEAD:$BRANCH" || refuse "the push failed; nothing was published"
if [ "$REMOTE" = "https://github.com/TheYearIsTwentyGX/TGXCode.wiki.git" ]; then
    say "published $SHORT to $WIKI_HOME"
else
    say "published $SHORT to $REMOTE"
fi
