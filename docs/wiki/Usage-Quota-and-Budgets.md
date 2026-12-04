# Usage, quota and budgets

Three questions, three answers:
- *What did that cost?* **Analytics.**
- *Can I start another one?* **The quota pill.**
- *What stops a 2 AM job from running all night?* **A budget.**

## Analytics

**Analytics** (<kbd>Ctrl</kbd>+<kbd>9</kbd>) shows tokens and cost by day, project, model and
session, for every session on the machine, including ones run in a terminal.

**Every dollar figure is API-equivalent**: the same tokens at Anthropic's API list prices.
On a subscription nobody charges you that. It's a measure of size, not a bill, and the app
says so.

**Gotcha:** Claude Code deletes transcripts after 30 days by default. TGXCode keeps their
daily totals, so a 90-day range still has its first two months, and it marks which days come
from those totals.

## The quota pill

The header shows your Claude subscription's **five-hour** and **weekly** windows. The pill
turns yellow near a limit and red at one, with a countdown to the reset. When a window gets
worse, it flashes instead of showing a toast for every turn.

Its popover also holds:
- **the Codex meter**, if Codex is installed, showing whatever windows your Codex plan has;
- **Restart bridge**, the quickest way to pick up new code (see [Installing](Installing)).

**After the usage limit, sessions carry on by themselves.** A turn stopped by the limit gets a
wake-up for a minute after the window resets. Turn it off in *Settings → Quota*.

For a terminal, `node scripts/install-quota-statusline.js` puts the same reading in Claude
Code's status line.

## Budgets

Give unattended work a ceiling, and the bridge stops it once the budget is spent:

- **A schedule:** *Stop a run once it has spent*. Each run gets the cap.
- **An orchestrator's workers:** set in its settings. The orchestrator can give one worker a
  lower cap, never a higher one.
- **Any session:** click **budget…** beside the cost in the conversation header. Leave it
  empty to clear it. A new budget counts only what's spent from then on.

The unit depends on the agent:
- **Claude** budgets are in **API-equivalent dollars**. On a subscription that's an estimate,
  not what you pay.
- **Codex** budgets are in **tokens**, because Codex isn't priced here.

When a budget is spent:
1. the turn is stopped, as **Stop** would stop it, and anything queued goes back to the
   composer;
2. you get a notification, on the phone too if push is on;
3. anything sent to the session afterwards waits until you raise or clear the budget.

Gotchas:
- **It can overshoot a little.** Spend is checked at the end of each turn, and about every
  30 seconds during one.
- **A budget can't be a percentage of your window.** The windows are shared by every session
  and by claude.ai, so one session's share can't be measured. For "stop everything at 90% of
  my window", use an orchestrator's usage cutoff.

## Go deeper

- [Budgets for unattended work](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#budgets-for-unattended-work)
- [`GET /api/quota`](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#get-apiquota)
  and [`GET /api/analytics`](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#get-apianalyticsdaysn)
- [Budgets](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#budgets) in the API
- [Notes and limits](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#notes-and-limits):
  how `claude -p` usage is billed
