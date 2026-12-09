# Notifications, unread and snooze

With a dozen agents running, the risk is hearing about everything, and then switching it all
off and missing the one that mattered. TGXCode only speaks up when something is likely to need
you.

## What notifies, by default

- **Something waiting on you always does:** a permission, a plan, a question, a sudo
  password or a secret. The turn is stopped until you answer.
- **A turn finishing is rationed.** It notifies only if the turn **failed**, or ran for **over
  30 seconds**, and never for the session already open in a focused window.

A permission or plan notification has **Allow** and **Deny** buttons, so you can answer
without switching windows. The three sounds mean three things:
- two notes rising: a turn finished;
- one low note: a turn failed;
- a knock: something is waiting on you.

## Notifications you asked for

Tell an agent "let me know when the training run finishes" and it sends a **requested
notification**. These are loud: a toast that stays up, an attention chime (three rising
notes, twice), and the phone's highest priority. They ignore the categories, muted projects
and worker routing, because you asked for this one.

- **Their own switch:** *Settings → Notifications → Notifications you asked an agent for*
  (with sound, silently, or off), separate from the desktop and sound switches. So you can
  turn desktop notifications off and still get the ones you asked for.
- **On the phone**, *Settings → Push → An agent sends a notification you asked for*. The
  Android app gets the full text. An ntfy topic gets it only at *With a summary*.
- **An agent can't spam you.** Repeats are refused, and there are at most three per session
  in ten minutes.
- **"When this turn ends"** works across a bridge restart, and fires even if the turn fails.

**Settings → Notifications** turns desktop notifications and the chime on or off for this
browser. **Settings → What notifies** changes the rules: every turn, never, or per category.
You can also mute a whole project from its ⋮ in the rail.

## Unread, and Next needing you

A turn that finished since you last looked puts a **dot** on its rail row. Opening the
conversation clears it, and **Mark unread** puts it back. Your other windows and the phone see
the same dots.

<kbd>Alt</kbd>+<kbd>N</kbd> (**Next needing you**) jumps to the session that has waited
longest: one with an ask first, then an unread one. Press it again for the next.

## While you were away

Come back after twenty minutes or more and a card in the corner sums up what happened:
- sessions **waiting on you**;
- turns that failed or finished;
- pull requests opened or merged;
- schedules that ran;
- follow-ups filed.

## Snooze

The clock button on a rail row puts a session aside until a time, such as an hour, tomorrow
at 9:00 or Monday at 9:00. It moves to a *Snoozed* card at the foot of the rail. **A snooze
never hides something waiting on you.** An approval, a question, a plan, an error or a new
message brings it straight back.

## Settling (auto-archive)

When **every pull request a session raised has merged or closed**, the session **settles**: the
everyday bridge archives it within half a minute and adds a *Settled* row saying which pull
request did it. Turn this off in *Settings → Tidying up*.

Gotchas:
- **A settled session comes back by itself** when it gets a new message. One you archived
  yourself doesn't.
- **Never settled:** pinned sessions, orchestrators, test sessions, attempts still being
  compared, and anything running or waiting on you. The snooze menu has **Never
  auto-settle**.
- **Turning it on doesn't archive your backlog.** It only counts pull requests that land
  afterwards.
- **Archiving never deletes.** Only the trash icon does, and it asks first.

## Gotchas

- **The page is what listens.** With the window closed, nothing chimes, so use
  [push to your phone](The-Phone) for that.
- **Your desktop's do-not-disturb mode** drops notifications silently. **Try it** in Settings
  tells that apart from the app being wrong.
- **On Wayland** the window may not come forward when you click a notification. That's the
  compositor's decision.

## Go deeper

- [Notifications](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#notifications)
- [While you were away](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#while-you-were-away)
- [Finished sessions settle, and any session can be snoozed](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#finished-sessions-settle-and-any-session-can-be-snoozed)
- [Unread turns](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#unread-turns) and
  [Settling and snoozing](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#settling-and-snoozing) in the API
