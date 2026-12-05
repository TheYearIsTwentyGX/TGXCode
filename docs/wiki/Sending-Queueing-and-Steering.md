# Sending, queueing and steering

A turn can take minutes, and the next thing you want to say usually arrives long before it
ends. You don't have to wait.

## Writing while the agent works

Send while a turn is running and the message **waits in a queue** above the composer. The
next time the agent runs a tool, the waiting messages are **handed to the running turn**,
which reads them after that step. That's what a terminal does with a message typed mid-turn.
So "stop, wrong file" lands next to the tool result, before every wrong file has been edited.

While the agent is only writing text, nothing is handed over. Your message stays in the queue,
where you can still change it. If the turn ends first, the message starts the next turn.

## The send queue

Every waiting message is a chip, listed in send order. You can:
- **expand** a message to read it;
- **drag** it earlier or later;
- **pull it back** into the composer to reword it;
- **drop** it.

A chip marked **↳** has been handed to the running turn but not read yet. You can still pull
it back or drop it. That asks the agent to cancel it, and the chip only goes if the cancel
worked. You can't reorder it any more. Once the turn reads a message, it leaves the list,
because nothing can recall it.

From the keyboard, <kbd>Shift</kbd>+<kbd>Tab</kbd> out of the composer reaches the queue:
- <kbd>↑</kbd>/<kbd>↓</kbd> pick a message, and <kbd>Alt</kbd>+<kbd>↑</kbd>/<kbd>↓</kbd> move it;
- <kbd>Space</kbd> shows it in full;
- <kbd>Enter</kbd> takes it back to the composer;
- <kbd>Esc</kbd> drops it.

Gotchas:
- **Stop clears the queue**, and the messages come back to the composer, because they were
  never sent. Only the ones you typed: a message TGXCode wrote (an orchestrator's nudge, a
  handoff, a wake-up) is labelled on its chip, has no Edit, and is dropped with a note.
- **Changing the model, effort or mode** replaces the agent's process, and the queue moves
  across with it.
- A rail row with **+N queued** has messages waiting.

## Send later

The clock beside **Send** holds a message until a time you pick: *in 30 minutes*, *tonight at
02:00*, or an exact time. The message becomes a chip above the queue, and the rail row shows a
🕐. Use it for instructions that are only true later, such as "you may now change the test
data" at 2 AM.

**Each scheduled message carries its own permission mode**, printed on its chip. That matters
because nobody is watching at 2 AM: in a mode that asks, the ask is denied. Choose
`bypassPermissions` only when you mean it.

It won't:
- **deliver a message more than an hour late.** It's marked *missed* and you're told
  instead;
- **end a running turn to deliver one.** It waits for the turn to finish;
- **send one twice** after a crash.

## Wake-ups

An agent can set a timer to resume **its own** session later, with `wake_me_up`. For example:
"check CI in 45 minutes". The wake-up shows as a ⏰ chip, which you can cancel or fire now.
When a turn stops because you hit your usage limit, TGXCode sets one for itself, so the
session carries on after the window resets.

## Steer now

The queue reaches the turn at the next tool step. Sometimes that's too late: the agent is
in the middle of a ten-minute build, or it's writing and hasn't run a tool. **Steer now**
gets your message in front of it straight away.

While a turn is running, **Steer now** sits beside **Queue**. Press it, or
<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Enter</kbd> (you can rebind it under *Shortcuts*).
Every waiting chip has **Steer now** too, and the same key works on a focused chip.

It stops the turn the way **Stop** does: the running tool is cancelled, and the agent's
process keeps going. Then your message goes out as the very next turn. Unlike Stop, **the
queue stays where it is**. Everything else that was waiting follows your message, in order.
The turn you interrupted isn't sent again. Nothing is added to your text either, because the
agent already sees that it was interrupted.

The steering message is the chip at the top of the queue, marked **↯** with a purple line.
The line above the chips says what's happening: *Interrupting Claude to send this next…*

What else to expect:
- **The agent is waiting on you.** If an approval, plan or question card is open, your
  message *is* the answer. The card is turned down with your words, and Claude reads them
  straight away without stopping anything. On a plan, it's the same as **Revise**. With a
  file attached, or on Codex, the card is declined and the turn stopped instead.
- **Pressing it twice quickly** sends both messages together as one turn, in the order you
  typed them.
- **Held messages stay held.** A session whose budget is spent, a worktree still running its
  setup step, or a session that's about to move doesn't send anything, steering included.
  The line above the chips says which right away, so it never looks as if nothing happened.
- **An agent too busy to answer the stop** has its process restarted. Your message is the
  first thing the new one does, and the rest of the queue follows.
- **Codex** keeps a message it has already taken into the turn. A chip marked **↳** on a
  Codex session is already part of the running turn, so it stays in what the steered turn
  reads, but it doesn't get a turn of its own afterwards. Only chips that were still
  waiting follow your message.
- **When nothing is running**, Steer now is just **Send**.

## Go deeper

- [Steer now gets a message in front of the agent at once](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#steer-now-gets-a-message-in-front-of-the-agent-at-once)
- [The send queue holds messages back on purpose](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#the-send-queue-holds-messages-back-on-purpose)
- [And Send later holds one until an hour you choose](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#and-send-later-holds-one-until-an-hour-you-choose)
- [Wake-ups bring a session back by itself](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#wake-ups-bring-a-session-back-by-itself)
