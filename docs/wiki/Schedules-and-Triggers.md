# Schedules and triggers

Some work should start by itself: a nightly review of open pull requests, a catch-up on what
landed on `main` today, a job when a pull request is opened. A **schedule** is a session
prompt that the bridge starts for you, on a clock or on an event.

## Making one

Open **Schedules** (<kbd>Ctrl</kbd>+<kbd>7</kbd>) and create one. It takes everything *Start a
session* takes, such as the directory, prompt, agent, model, effort and permission mode, plus
**when it starts**:

- **On a schedule.** Daily, weekly, or any cron expression, in the bridge's local time zone.
  It can also run just once. **Run now** fires it straight away, as a test.
- **When a pull request changes.** Pick the events (opened, ready for review, labelled,
  review requested, merged) and narrow them by repository, author, branch, label or title.
  Each matching event starts its own run.
- **When called through the API.** `POST /api/schedules/<id>/fire`, with the bridge token.
  The dialog shows the `curl` line. `tgx fire <id>` does the same from a shell.

Scheduled sessions fold into a **Scheduled** section of their project in the rail, named
after the schedule and the day, so a fortnight of nightly runs doesn't bury your
conversations.

## Gates: only run when there's something to do

- **A branch gate** runs only when a ref, such as `origin/main`, has moved since the last run.
  Use `{{range}}` in the prompt for "the commits since last time".
- **The pull-request gate** runs **one session per open pull request** whose head commit
  changed since it was last reviewed. Starts are spread out, so a nightly sweep doesn't
  launch twenty agents at once.

## Deliveries

For an event schedule, **Deliveries** on its card lists what arrived and what happened.
Either it fired, with a link to the session, or it says why not: filtered out (and by which
filter), paused, found too late, or could not start.

## Gotchas

- **Event triggers are polled, not instant.** There's no webhook, so a pull request change
  is noticed 20 seconds to 20 minutes later. Pull requests that were already open when the
  trigger first looked don't fire.
- **Nobody answers questions at 2 AM.** A scheduled session is told it's running unattended.
  In a mode that asks for permission, asks are denied when nobody is watching. Pick the mode
  with that in mind.
- **Text from an event is quoted as data**, such as a pull request's description or the API
  call's text. A triggered run never comments on or labels a pull request itself.
- **Only the everyday bridge fires schedules.** A development bridge fires only test
  schedules, and only when asked to.
- **Put a ceiling on cost** with a budget per run ([Usage, quota and budgets](Usage-Quota-and-Budgets)).

## Related

- **Send later** holds one message to an existing session until a time
  ([Sending, queueing and steering](Sending-Queueing-and-Steering)).
- **Wake-ups** let an agent resume its own session later.
- **`schedule_session`** lets an agent create a schedule. It appears in the panel marked as
  made by that session.

## Go deeper

- [Schedules can start on an event](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#schedules-can-start-on-an-event)
- [`GET /api/schedules`](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#get-apischedules):
  every field, the placeholders and the gates.
- [The pull-request gate](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#the-pull-request-gate)
- [Event and API triggers](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#event-and-api-triggers)
