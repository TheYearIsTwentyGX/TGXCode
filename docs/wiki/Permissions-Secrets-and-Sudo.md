# Permissions, secrets and sudo

An agent stops when it needs you. In a terminal that's a prompt you have to be sitting in
front of. Here it's a **card** at the foot of the conversation, and the same ask also shows
on the board, in a notification and on your phone.

## Permission cards

![A Bash permission card: Allow, Allow for the session, Deny](https://raw.githubusercontent.com/TheYearIsTwentyGX/TGXCode/main/docs/screenshots/approval.png)

When the agent wants to run something its mode doesn't already allow, it asks. You have
three answers:
- **Allow**, or the <kbd>Y</kbd> key;
- **Allow all session**, or <kbd>A</kbd>: allow that tool for the rest of this session only;
- **Deny**, or <kbd>N</kbd>.

For a permanent allowlist, use Claude Code's own settings (see
[Skills, MCP, subagents, hooks and memory](Skills-MCP-Subagents-Hooks-and-Memory)).

**A card waits as long as you do.** Nothing is answered for you because you took too long.
If no window or phone is connected at all, the ask is denied at once, because there's nobody
to ask. If push is set up, it's held for ten minutes while your phone is told (see
[The phone](The-Phone)).

## Permission modes

The mode under the composer decides how *often* you're asked:

| Mode | What it does |
|---|---|
| **auto** | The agent judges each call. This is the default. |
| **acceptEdits** | File edits go through. Most other tools ask. |
| **manual** | Asks about everything. |
| **plan** | Changes nothing. The turn ends with a plan to read. |
| **bypassPermissions** | Everything runs without asking. Pick it deliberately. |

A change takes effect on the next message.

## Plans and questions

![A plan waiting for approval](https://raw.githubusercontent.com/TheYearIsTwentyGX/TGXCode/main/docs/screenshots/plan.png)

A **plan** has four answers:
- **Approve** continues in *auto*.
- **Approve — auto-accept edits** continues in *acceptEdits*.
- **Approve with feedback** is "yes, and…". Your note becomes part of what was agreed.
- **Keep planning** sends your note back so the agent produces a different plan.

A **question** is the agent's multiple-choice ask. Pick an answer, or use **Other** to write
your own.

## Secrets

When an agent needs an API key, it shouldn't ask you to paste it into the chat. Instead it
asks for the secret **by name**, for example `STRIPE_TEST_KEY`, and a card lets you type the
value into a masked field. The agent then uses it as `$STRIPE_TEST_KEY` in commands and never
sees it. Anything those commands print shows `[secret:STRIPE_TEST_KEY]` in place of the
value. *Settings → Secrets*
lists what's stored per project.

## Sudo

An agent's commands have no terminal, so a plain `sudo` can't ask for a password. Turn on
**Settings → Sudo → Approve sudo commands from TGXCode** and an agent can run `sudo -A …`
instead. An orange card shows the exact command, and you approve it by typing your password,
or deny it.

**Save the password** (tick *Remember on this window*, or Settings → Sudo) and approving
becomes a one-second **Hold to approve**. The bridge keeps only ciphertext. The key that opens
it lives in that window's memory, or a linked phone's keystore, never on this machine's disk.
That matters because agents run as you and hold the bridge token: anything TGXCode could
decrypt on its own, they could too.

Gotchas:
- **It's off by default.** It changes what an agent can do on your machine, so you decide.
- **It only reaches sessions as they start.** Restart a running session to give it the
  helper.
- **One approval covers the rest of that one shell command.** That's why the card shows the
  whole command.
- **Reloading the window forgets its key.** The next sudo asks for the password once more.
- **A password sudo turns down is removed from every device**, and the card asks you to type
  it.
- **On the phone the card is read-only** unless you link the phone with a one-time code from
  Settings → Sudo and turn on *Let a linked phone approve*. The phone never sends a password.

## Go deeper

- [Permissions](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#permissions)
- [Plans and questions](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#plans-and-questions)
- [Secrets](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#secrets)
- [Approving sudo](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#approving-sudo), including its threat model
