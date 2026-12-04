# Pull requests

TGXCode follows the pull requests your sessions raise, so you don't have to keep a browser
tab open on each one. It needs `gh`, installed and logged in.

## Status, where you look

Every pull request a session raised sits on the line under its title. Each has a glyph and a
colour:
- draft or open;
- approved or changes requested;
- checks running or failing;
- conflicting;
- merged or closed.

Hover for the details. Merged and closed ones stay, dimmed, as the session's history.

![Uncommitted work and open pull requests by project](https://raw.githubusercontent.com/TheYearIsTwentyGX/TGXCode/main/docs/screenshots/dashboard.png)

The **Dashboard** (<kbd>Ctrl</kbd>+<kbd>4</kbd>) lists every open pull request per project,
next to uncommitted work, each linked to the sessions behind it.

**Gotcha:** status is refreshed in the background, not when you look. A repository you're
actively working in updates within a minute. One nobody has touched in a while can be up to
twenty minutes behind.

## Auto-fix (PR autopilot)

Turn on **Auto-fix** for a pull request and the session that raised it is woken when:
- **checks fail** (once every check has finished);
- **a review or comment arrives**;
- **the branch conflicts** with its base.

The wake message says what happened and includes the failing log or the review text. Anything
from GitHub is quoted as data, not instructions, so a comment can't take over the agent.

Gotchas:
- **It's off by default**, per pull request.
- **It tries at most three times**, then stops and tells you loudly.
- **It stops when the pull request is merged or closed**, or when its session is deleted.
- **Only the session that raised the pull request is woken**, and only on this machine.

## Merge when ready

**Merge when ready** sits beside Auto-fix. It turns on GitHub's own auto-merge for the pull
request, so GitHub merges it once the required checks and reviews pass, or straight away if
there are none. It uses the repository's default merge method.

Pair the two to leave a pull request alone until it either lands or needs you.

Gotchas:
- **The repository must allow auto-merge.** If it doesn't, GitHub refuses and the app shows
  you why.
- **It writes to GitHub as you**, so it can't be pressed from the phone.

## The pull-request gate

A schedule can **review every open pull request**, one session per pull request, whenever its
head commit changes. Comment-only activity doesn't trigger a new review. The reviews are
spread out over time, so a nightly sweep doesn't start twenty agents at once. See
[Schedules and triggers](Schedules-and-Triggers).

## Starting from an issue

*Start a session* lists the project's open GitHub issues. Picking one:
- writes the first message;
- names a worktree;
- asks for `Closes #N` on the pull request.

The issue's text goes in as quoted data, not instructions.

## Settling

When every pull request a session raised has merged or closed, the session **settles**: it's
archived, with a note saying why. See
[Notifications, unread and snooze](Notifications-Unread-and-Snooze).

## Go deeper

- [Automation](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/README.md#automation) in the README: PR autopilot and the rest, in brief.
- [PR autopilot](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#pr-autopilot):
  exactly what wakes a session and what the message holds.
- [The pull-request gate](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#the-pull-request-gate)
- [What the dashboard counts](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#what-the-dashboard-counts)
- [Issues](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#issues) in the API
