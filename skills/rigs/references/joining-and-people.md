# Joining this session, and who answers OpenRig's questions

<!-- Moved verbatim from SKILL.md (main 261ff94a, lines 281-311, 312-330) when the skill was distilled into principles. "Step N" means SKILL.md's step N; "above" and "below" mean the same section as it stood there. -->

- **Offer to join this session before the first send:** if this session hasn't already joined, recommend joining
  OpenRig in a plain shell so the operator sees a named teammate instead of "unknown sender". Inside tmux, offer
  joining as optional, with the effects below. Ask the person yes or no after this short explanation:
  - This adds me as a named member of the team, with my name on messages.
  - While the team works, I bring each seat's permission prompt to you here as a question and send your answer, so
    you don't need to open the seats' terminals. Joining puts my name on those answers.
  - In a plain shell, joining writes no files in your project or personal settings.
  - Inside tmux, my sender and reply address is `<member>@<rig>`, even when your tmux session is named `0`;
    `rig attach --self` returns it and `rig whoami` confirms it; `--display-name` does not change it.
  - Inside tmux, other agents can type into this window, and stopping the team (`rig down`) also closes this tmux
    session (both from source, not hand-tested). Transcript recording and, for Claude Code, writing the status line in
    `.claude/settings.local.json` were hand-tested on 0.6.11; since 0.7.28 the collector script it runs stays in
    OpenRig's own folder, not the project (from source). Updating an existing `.claude/settings.local.json`, keeping
    its custom status line, is from source.
  - In a plain shell, other agents reply through the task queue because they can't type into this window, and
    stopping the team leaves this session running.

  Attach only on their yes; if they decline, continue the operator handoff. For this first contact, use the kernel's
  rig ID (the `rigId` of the `kernel` row in `rig ps --json`) and its `operator` pod:
  `rig attach --self --rig <rigId> --pod operator --member person-agent --runtime <claude-code|codex|omp> --print-env`.
  `--node <logicalId>` binds to an existing seat instead. Attach once, and keep the two variables it prints,
  `OPENRIG_NODE_ID` and `OPENRIG_SESSION_NAME`: `--print-env` prints only these identity values, never a credential. If it fails, don't retry with other names: continue unjoined, and
  hand over the goal with `--return-route auto` ("If the person stays with you" in SKILL.md), so the team's questions still
  come back here. Each command may run in a fresh shell, so put them in front of every later `rig` command. Check with
  `rig whoami --json`, and use it or `rig seat status` later for identity and state, not `rig attach --json`: that
  output can carry the shell's `OPENRIG_ACTIVITY_*` values, which are credentials, so don't run it here.
  If they decline, a message that must still say who it's from can go as a queue item with a declared source,
  `rig queue create --source <their id>@external --destination <seat> --summary "<one line>" --body-file <file>`: the
  seat sees that name, recorded as declared, and can reply to them if they're registered (`rig gateway human list`).
  A declared name is a claim, not a seat's own identity: for a team that acts only on seat identity, the attached
  shell above is the route. For work whose questions and result must come back to this session, use a return
  address ("If the person stays with you" in SKILL.md), not a declared name.

- **Who answers OpenRig's questions:** read `rig gateway participants` (its `default:` line) before the handoff.
  - A default person is there: say requests and asks that name nobody go to them (a pairing request or an ask can
    name someone else), and don't offer again.
  - Several people with no default: ask which should get requests nobody is named for (`rig gateway default <id>`),
    or leave it. Never pick one yourself.
  - Nobody is registered: offer it in a sentence or two. Registering records them as the person for questions no agent
    is bringing them, such as a team seat's permission prompt or another machine asking to pair. Without a connector
    such as Slack, those reach them only in the TUI's Feed and Steering, so say so if they won't have the TUI open. If
    they stay with you, you bring them the team's questions and its result here either way ("If the person stays with
    you" in SKILL.md). Ask the name to use (their login name is only a suggestion). On yes, run
    `rig gateway human add <id> --display-name "<name>" --delivery-class B --default`: they're reached in the TUI's Feed
    and Steering, and Slack can be added later. On no or not now, register nothing and say that questions no agent
    brings them, such as pairing, can't reach them until someone is registered, with that command for later.
  - Never pass `--default` over an existing default, or `--replace`, unless they ask. Their own words decide: a
    different name, Slack now, or not now.
  - An agent reads their answers: the kernel operator, or the agent chosen in `agents.operator_session`. If the kernel
    isn't running here and no agent is chosen, offer to choose the team's lead (`rig config set agents.operator_session
    <seat>@<rig>`), on their yes only.
  - A machine they'll pair with needs its own person: registering here doesn't give that machine one.
