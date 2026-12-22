# When the person stays with you: your address, the wait, and their answers

SKILL.md step 2 has the handoff, its reply paragraph, the wait's command and how to record an answer. This file has the details of each.

<!-- Moved verbatim from SKILL.md (main 261ff94a, lines 362-378, 420-439, 440-461, 462-464, 474-482, 562-564) when the skill was distilled into principles. "Step N" means SKILL.md's step N; "above" and "below" mean the same section as it stood there. -->

- **If the person stays with you** (unless they declined the Codex offer below and explicitly chose the operator
  route), you're their front door to the team: you hand it the goal, bring its questions to them, its seats' permission
  prompts included, and bring back what it produced and what its latest review found, through the task queue rather
  than the operator's screen.
  - **Your return address:** if this session joined the team (above), it's the `OPENRIG_SESSION_NAME` that
    `rig attach` printed, and you hand over the goal with `--return-route self`. Otherwise OpenRig issues you one when
    you hand over the goal with `--return-route auto` (below): an address on the kernel's rig, such as
    `conversation-3f2a9c1b7e44@kernel`. It's an address the queue takes tasks for; nothing is launched for it and no
    file is written. If the person keeps more than one of these conversations, each hands over its own goal and gets its
    own address; one address shares its questions.
    To tell the team what it's for, the person can add it to a roster as a hosted member
    (`docs/reference/hosted-members.md` in the OpenRig package).
    Once you have it, put it in front of every other `rig queue` and `rig send` command:
    `OPENRIG_SESSION_NAME=<address> rig queue ...` or `OPENRIG_SESSION_NAME=<address> rig send ...` (add
    `OPENRIG_HOME=<home>` when OpenRig doesn't use the default home). Without it, a send reaches the seat from
    `<unknown sender>`. A `--source` name only labels the one task it's on: claiming and answering the team's questions
    need the address in `OPENRIG_SESSION_NAME`.

  - **Get woken when a task arrives at your address:** this is how you learn the team asked. Start it right after the
    handover, before you reply to the person, and keep it for as long as work you handed over is open, with the openrig
    plugin too. Its hooks check for new tasks only for two hours after each Claude Code turn, so a task that comes later
    waits for the person, and a setting can turn them off while the plugin's tools stay (`disableAllHooks`, or an
    organization's managed-hooks-only setting). When both bring a task, it can wake you twice: handle it once. Without
    the wait, the team's questions wait at your address until the person asks you. Use your shell tool's background
    option (in Claude Code versions that wake you when a background command ends). It's the wait your create's receipt
    printed, with your address in place of `<address>` and the ID of the task you handed over (the create printed it) in
    place of `<id>`:

        OPENRIG_SESSION_NAME='<address>' rig queue wait --claimed <id>

    It runs only `rig`, so it spends no model tokens while it waits, and it reads the same in bash, zsh and PowerShell
    (there, set `$env:OPENRIG_SESSION_NAME` for it as your route line shows). When it ends with new work, claim each
    pending task at once (claiming isn't answering: it stays open until the person answers), handle what's waiting
    (below), then start the next wait it printed, with the same `OPENRIG_SESSION_NAME` in front. The wait watches the
    tasks you took or sent: the ones it names with `--claimed` (the request you handed over among them), the ones in
    progress at your address, and any you claim while it runs (the hooks can bring one). So it ends on new work and
    also when someone else closes one of those tasks. The person can answer a question in Studio, which closes it
    there, and a seat answers a request by closing it: the wait then says which task and who closed it. Read that task
    (`rig queue show <id> --full`) and tell the person what was recorded there and by whom before you say anything else
    about it, and don't ask it again. A task you close yourself just drops off the list. When you start a wait, add
    `--claimed <id>` for any task you took or sent since the last wait printed its line. Without that line (after the
    conversation resumed, say), list your address's tasks
    (`OPENRIG_SESSION_NAME=<address> rig queue list --owned --state pending,in-progress`), read any you took or sent
    that's no longer listed, and name each one still open with `--claimed <id>` when you start the wait. A read that
    fails ends the wait with the error, never as a close: list the tasks and start it again. Run one at a time: if the
    one you started hasn't ended (you haven't been told it did), it's still waiting, and it watches a task you claim
    while it runs too, so don't start another. If you can't tell whether one is still running (after
    the conversation resumed in a new process, say), start one: a second wait costs one extra wake. Stop it only once the
    team has sent the result and nothing in the work is still open, following each handed-on item to its successor
    (`rig queue show <id> --full`): a handoff closes the item it came from while the work goes on. A harness with no
    background wake (Codex, for one) keeps the check whenever the person talks to you.

  - **When a question arrives at your address as a task,** list the pending work with
    `OPENRIG_SESSION_NAME=<address> rig queue list --owned --state pending,in-progress`. Read each in full
    (`rig queue show <id> --full`) and show the person the whole question in the team's words. Record only what they
    tell you, a condition included ("yes, but only on a branch"): claim it, then
    `OPENRIG_SESSION_NAME=<address> rig queue update <id> --state done --closure-reason no-follow-on --resolution '<their words>'`,
    keeping their words in single quotes and writing each `'` in them as `'\''`, so the shell runs and changes nothing in them.
    Add no label, quotation marks or notes of your own, and don't turn their words into a yes or a no: the agent that
    asked decides what they mean. Then, unless it's still running, start the next wait above before you end your turn:
    the team's next question comes as a new task, and nothing else tells you it arrived. Through the plugin's tools
    with no seat, close it the same way, with `rig_queue_claim`
    and then `rig_queue_update`: they act as the address OpenRig issued this conversation. Never answer a question
    task with `rig send` or `rig_send`: a message has no return address, so the work it starts loses your route, and its
    seats' prompts then reach no one. You speak as yourself, never as the person. If they aren't there to answer, leave
    it open and tell them it's waiting; never answer for them.
    If the person said no to the openrig plugin once, hasn't said "don't ask about the plugin", "don't ask again" or "ask once", and this is the team's first question you bring them (not a prompt
    from OpenRig itself or the operator), make the plugin's second offer once their answer is recorded, in one line of your
    next reply, so a "yes" can't answer both: the plugin would have brought this here by itself (in Claude Code, within
    two hours of a turn here; in an older Codex, such as 0.162.1, at their next message), and the choice is still
    theirs. Don't repeat it after that.
    A question can be a seat's permission prompt that the operator or a team seat sent you: show it with the seat,
    the exact action and the choices it offers, and record their words the same way. The agent that sent it passes
    their answer to the seat, so don't send that prompt's answer yourself as well. A task from OpenRig itself
    (`daemon@kernel`: "<seat> is stopped at a prompt in the work you handed over") is a prompt no agent is relaying:
    capture the seat to show it, record their words on that task, and send their choice yourself, as its text says.

  - **A question only on the operator's screen:** if the operator asks in its pane and nothing reached your address,
    read it with `rig capture <canonicalSessionName>`, show the person, and send their words as a new task to the
    operator that names your task's ID, not as keys typed into its pane.

  - **What wakes this chat:** in Claude Code and Codex, the openrig plugin's hooks (step 2), when a task reaches an
    address OpenRig issued it: the team's questions, and its result when the lead or operator sends it there as a task.
    The hooks don't wake you when the task you handed over closes with no result sent; the wait above names that task,
    so it does. Without the plugin, only that wait wakes you, where your app has one. While its work is open, start each of your turns by listing your
    address's tasks (above), before anything else, including when the person talks to you and when they come back, and
    read any task you took or sent that's no longer listed (`rig queue show <id> --full`): someone else may have closed
    it, as the person can answer a question in Studio. Tell them what was recorded there and by whom, and don't ask it
    again. A Claude Desktop scheduled task can pick the
    team's results up on a schedule, in a fresh session, not this chat. Offer it if they'd like that, and say what it
    needs: where Desktop asks before each OpenRig call, each run waits there and shows them only "Needs your input"
    until they approve it, or choose an approval that lasts across runs ("Always allow", or "Allow for all scheduled
    runs") for OpenRig's read tools, where the app offers one.

- **Replies:** in a plain shell, other agents can't type into this session. Their questions and work for you arrive
  at your return address ("If the person stays with you" above). `rig capture <seat>@<rig>` shows what an agent is
  doing; it isn't how answers reach you.
