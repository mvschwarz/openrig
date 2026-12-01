# When a step doesn't go as written

<!-- Moved verbatim from SKILL.md (main 261ff94a, lines 465-473, 483-491) when the skill was distilled into principles. "Step N" means SKILL.md's step N; "above" and "below" mean the same section as it stood there. -->

  - **Delivery isn't the task's state.** A task's state says where the work is: pending (created and readable, not
    yet claimed), claimed or in progress (an agent took it), handed off (follow the next item) or done (read its
    resolution). Whether its agent was woken is a separate fact, the wake outcome `--verify` reports: `verified` (it
    rendered in the seat's pane) or `claimed` (picked up); `delivered-ack-pending` (sent, render unconfirmed: not
    proof it was woken); `retained` (the seat's typing guard held the wake, the task is still there to read, and it
    isn't retried automatically: wake the task's destination once its input is free with
    `rig send <destination> "task <id> is yours"`); `failed` (the wake wasn't delivered, and the task still needs
    doing: wake it the same way); `indeterminate` or `still-pending` (unknown, neither failed nor delivered: check
    before you wake it again). A pending task with no wake isn't lost or done.

- **If the operator answers with a model error,** such as "… not supported when using Codex with a ChatGPT account", its
  Codex sign-in works but that account can't run the model. OpenRig put the operator on Codex because the sign-in
  passed. Tell the person which model failed. If Claude Code is signed in, offer to move the operator to it; on their
  yes, run
  `rig seat set-runtime <canonicalSessionName> --runtime claude-code --reason "<model> isn't available to this Codex account"`
  (`--dry-run` first). If it isn't, or you can't tell, say so and offer their choices: sign in to Claude Code, or give the
  seat a model their account can run with `rig seat set-model`, then start it again with
  `rig seat launch <seat> --fresh --stop --reason "…"` and check the model it reports. Either way the operator starts a
  new conversation without your handoff, so send it again: the goal, folder, branch, constraints and permission choices.
