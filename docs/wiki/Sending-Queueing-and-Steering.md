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
  never sent.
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

## Steer now *(new)*

**This hasn't reached `main` yet.** It's being built as a way to hand a waiting message to
the running turn straight away, instead of at the agent's next tool step. Until it lands,
steering works as described above: a queued message reaches the running turn at the next
tool step, and stays editable until then. This section will describe the button once it
ships.

## Go deeper

- [The send queue holds messages back on purpose](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#the-send-queue-holds-messages-back-on-purpose)
- [And Send later holds one until an hour you choose](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#and-send-later-holds-one-until-an-hour-you-choose)
- [Wake-ups bring a session back by itself](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#wake-ups-bring-a-session-back-by-itself)
