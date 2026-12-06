# Orchestrators and workers

For work bigger than one conversation, one session can run others. An **orchestrator**
breaks a goal into tasks, starts **worker** sessions for them, reads what they report, and
comes to you only for decisions. Ordinary sessions can hand each other work too, without an
orchestrator.

## Sessions that talk to each other

Sessions that TGXCode starts get a few tools of their own:

- **`suggest_session`** files a follow-up. When an agent notices something outside its brief,
  it writes the prompt for the session that would fix it. The prompt appears in the
  **Suggested** panel beside the conversation, and on the board. **Start** runs it,
  **Edit first** opens it in the Start dialog, and **Dismiss** puts it away. A started
  suggestion runs in plan mode, because no human has read its prompt as an instruction yet.
- **`list_sessions` and `message_session`** hand work to another session, even one that
  isn't running. TGXCode wakes it with the message. The woken session resumes in **plan
  mode**, so it comes back to you with a plan instead of quietly editing a checkout. Handoffs
  are rate-limited, so two agents can't keep waking each other.
- **`create_project`** makes a new project when you ask for one: *"start a workspace for
  photosynthesis using the teach skill in `~/Projects/Teach/photosynthesis`"*. A card
  shows the folder, git, any GitHub repository (private unless you said public; a public
  one is red and can only be approved at your desk), the seed files and the session it
  will start with its first message, such as `/teach photosynthesis`. Nothing is made
  until you approve it. The new session's first row says which session created it.
  Settings › New projects can skip the card for plain projects under folders you list.
- **`@` in the composer** inserts a running session's name, which an agent can then message
  directly.

**Gotcha:** only sessions TGXCode started have these tools. A session started in a terminal
doesn't.

## Tasks that wait on each other

A suggested task can say what it waits on (`blockedBy`) and what "done" means
(`acceptance`):

- **The ready queue** is the open tasks whose blockers are all *completed*.
- **A waiting task is greyed out** with what it waits on, and its button becomes
  *Start anyway*.
- **The started session gets the acceptance criteria** as a checklist under its prompt, with
  each blocker's note above them. The note is usually the blocker's pull request.
- **A dismissed or missing blocker still blocks.** "Ready" promises the work underneath
  exists.

Agents can work the queue themselves, with `find_tasks`, `start_task` and `set_task_status`.

## Orchestrators

![An orchestrator's page: the goal, decisions waiting, the task queue, the workers and a merge order](https://raw.githubusercontent.com/TheYearIsTwentyGX/TGXCode/main/docs/screenshots/orchestrator.png)

Tick **Start as an orchestrator** in *Start a session*. Its page shows:
- the goal;
- **decisions** waiting on you;
- the **task queue**, with what each task waits on;
- its **workers**, each with state, model and pull request;
- the order their pull requests should merge in.

Workers report to the orchestrator's **inbox** instead of piling into its conversation.

Settings, from the gear on its page:
- **How many workers run at once**, and whether each gets its own worktree. They do by
  default.
- **Which models.** The orchestrator can pick a model per worker, cheaper for small jobs and
  stronger for tricky ones, or you can pin one.
- **A usage cutoff.** It pauses everything at a percentage of your usage window, and can
  carry on by itself when the window resets.
- **A budget per worker.** See [Usage, quota and budgets](Usage-Quota-and-Budgets).

Gotchas:
- **One level only.** A worker can't be an orchestrator.
- **A worker's asks still reach you**, but its finished turns can go to the orchestrator's
  inbox only, so you aren't notified twice.
- **An orchestrator that ended up inside a worker's worktree** can be moved back with
  **Move to main checkout** in its settings.

## Go deeper

- [Orchestration and tasks](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/README.md#orchestration-and-tasks) in the README: the overview.
- [Suggested follow-ups](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#suggested-follow-ups)
- [Sessions can talk to each other](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#sessions-can-talk-to-each-other)
- [And they can hand each other work](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#and-they-can-hand-each-other-work),
  including task dependencies
- [Which models an orchestrator and its workers run on](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#which-models-an-orchestrator-and-its-workers-run-on)
- [Moving an orchestrator to another directory](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#moving-an-orchestrator-to-another-directory)
- [Orchestrators](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#orchestrators) in the API
