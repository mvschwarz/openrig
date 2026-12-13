# Following the team's work to its result, and coming back later

SKILL.md step 3 has the short version.

<!-- Moved verbatim from SKILL.md (main 261ff94a, lines 599-637) when the skill was distilled into principles. "Step N" means SKILL.md's step N; "above" and "below" mean the same section as it stood there. -->

## 3. Follow the work to its result

Follow these steps by default. Only when the person declined the Codex offer above and explicitly chose the operator route does the operator own this follow-through.

- **Find the team's task:** if you gave the operator a task, start from it: when the operator hands it to the team's
  lead, `rig queue show <id> --json` lists the next item under `successors`. Otherwise, or if the operator started a
  new task for the lead (`dev-build@starter`, or `orch-lead` in `workshop` and `factory`; for starter and factory,
  `rig specs preview <name> --kind rig` says what each seat does; for a running team, `rig ps --nodes --rig <rig>`),
  find it with `rig queue list --destination <seat>@<rig> -a`.
- **Follow it to the result:** a task that changed hands isn't finished. `rig queue show <id> --full` names the seat it
  went to, and that seat's next task is the one whose `handedOffFrom` is that ID
  (`rig queue list --destination <seat>@<rig> -a -o json`). Follow each handoff until an agent reports the result,
  and report what the record says; `rig capture <seat>@<rig>` only shows what an agent is doing right now. Then read
  what it produced and tell the person what the team actually did (the branch, commit, review or PR text), not just
  that you sent it.
- **Read the latest review before you say it's done:** find the newest review of that work on the chain and tell the
  person its outcome. Work a review sent back with something to fix isn't done, even if a commit exists: say what
  the review asked for, and follow the work until a later review clears it or the person decides.
- **Finish delivery of a result addressed to you:** after reading the result and latest review and reporting them
  to the person, claim its result task if needed, then run
  `OPENRIG_SESSION_NAME=<address> rig queue update <result-id> --state done --closure-reason no-follow-on --resolution '<what you reported>'`.
  Through the MCP, use `rig_queue_update` with `state: "done"`, `closureReason: "no-follow-on"` and that resolution.
  A result needing no answer from the person still needs this close, or it looks like unfinished work and can cause
  a stuck-work reminder. Close only that delivery; keep any question awaiting their answer or team work needing a
  fix open, and route a follow-up if needed. A second wake for a result already closed needs no second update.
- **Give the team more work:** write the goal to a file: what to change, in which repository and branch, what done
  looks like, and that the result comes back to you (the branch or commit, the review, any PR text), ending with the
  reply paragraph above. Then
  `OPENRIG_SESSION_NAME=<address> rig queue create --destination <seat>@<rig> --return-route self --summary "<the goal in a sentence>" --body-file <file> --verify`.
  Each goal carries its own route: without `--return-route self`, its seats' prompts don't come to you, and the
  `returnRoute` the reply paragraph points the team to is empty.
  A message informs, and a queue task is the work someone owns. Read its wake outcome as above before you send
  anything else.
- **Then ask what's next.** If no team can take the work, fix that or ask the person. Don't quietly do it yourself.
- **Coming back later:** in a new session, use the same return address and the task IDs you gave the person. Read
  each with `rig queue show <id> --json` and follow its `successors` to the newest item, as above. A task handed to
  another host has no `successors` here: its `successorNote` names the successor as `<id>@<host>`, so read it there
  with `rig queue show <id> --host <host> --json`.
  `OPENRIG_SESSION_NAME=<address> rig queue list --mine -a` lists everything this address sent or owns, finished work
  included (without `-a` it shows only open items). It returns at most 100 rows unless you pass `--limit`, so on a busy
  address keep the task IDs you created, or raise `--limit`. Follow that work rather than creating it again.
  A new session doesn't carry this conversation over, and the openrig plugin's hooks don't wake it for an address an
  earlier session was issued: check that address each turn. In Claude Code the hooks follow the app's process, not the
  chat: after `/clear`, the new chat still gets the earlier one's tasks.
- **Other ways to work with the team:** `rig send <seat>@<rig> "..."` types into an agent's terminal,
  `rig capture <seat>@<rig>` reads its screen, and `rig ps --nodes --rig <rig>` shows who's on it.
