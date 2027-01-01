# Seat pools

A member with a `pool` block in its rig spec is the model of a seat pool: extra agents cloned from it, named
`<member>-s<n>`. The block itself is described in [Rig spec: Seat pool](rig-spec.md#seat-pool-pool). This page
describes the watchdog job that acts on it.

## Status: the job is armed

The daemon arms the `seat-pool` job when its pool executor has both the comeback and the compensating stop (the stop
of an attempt that settles running after `rig down`), as every daemon that ships this page has:

- launching a rig, re-applying a spec and starting the daemon ensure the job of each model member;
- the watchdog engine runs the policy, and a `seat-pool` job registered by hand (`rig watchdog register --policy
  seat-pool`) is evaluated by it and counts as the job of the model its spec names.

Without either of the two, no `seat-pool` job is registered: launch and re-apply return the warning
`<pod>.<member>: seat pool not armed: <comeback | compensating stop> missing`, and daemon start logs
`[seat-pool] seat pool not armed: … missing; no seat-pool job registered` when some member has a `pool` block.

## The job

The daemon keeps one `seat-pool` job for each model member with a usable `pool` block:

- **Target:** the model member's canonical session (`<pod>-<member>@<rig>`), with no generation, registered by
  `daemon@kernel`. The member's other canonical session names in the same rig count as the same target.
- **Spec:** the model's node id (`context.model_node_id`) and the pool block the job was last ensured with
  (`context.pool`). The job finds the pool's agents through the model node, not through a list of its own, so a
  replacement job finds the same agents.
- **Interval:** 60 seconds.

Each time the daemon ensures the job (on launch, on re-apply and at daemon start):

| The model's job | What happens |
| --- | --- |
| `active` | It gets the current block and keeps running. |
| `stopped` | It gets the current block and stays stopped. The daemon never restarts a job an operator stopped. |
| `terminal`, or none | One new job is registered. |
| More than one `active` or `stopped` | On launch and re-apply, nothing is registered or retired, and the launch warning names the job ids. At daemon start, one is kept (a `stopped` job wins and stays stopped; otherwise the newest `active` one) and the others are marked `terminal`, with a warning that names them all. |
| A row in an unknown state | Nothing is registered or retired, and the state is reported: on launch and re-apply in a launch warning, at daemon start as a warning that names the job ids. |

A job counts as the model's when its spec's `context.model_node_id` names the model node, under any target, which is
how the job itself finds its model; a job registered by hand under another of the member's canonical names is the same
model's job. A job whose model node is gone, is in an archived rig, or whose spec names none, is taken over through
the member's canonical names, so a model deleted and created again under the same name gets its job back, now acting on
the new node; so does a rig launched again from its spec after it stopped (`rig up <spec>` archives the stopped rig and
creates new nodes). A job of another model in a rig that is not archived is never taken over: when it holds the member's
own canonical session, or a name that also holds a job of this member, nothing is registered for the member, and the
launch warning (or, at daemon start, the log) names that job and its model. Daemon start ensures the jobs of models in
rigs that are not archived only.

A member with no `pool` block never gets a job. A stored block that can't be read leaves the job as it is. At daemon
start each model is ensured on its own, so one that fails is reported and the others still are. A launch whose ensure
fails still succeeds, with the failure as a launch warning; the next re-apply or daemon start ensures the job again.
`rig add`, `rig grow` or `rig expand` with a member that has a `pool` block doesn't ensure its job, and neither do
`rig import --materialize-only` nor the first start of a materialized member; the next re-apply or daemon start does.

Stopping a `seat-pool` job (`rig watchdog stop`) is allowed while the pool has agents. The agents stay as plain
members of the rig. A `rig watchdog register` of the same target doesn't replace a stopped `seat-pool` job: it adds a
second row, which the next launch or re-apply reports and daemon start retires, as the stopped job wins.

## What the job does each time it runs

Each evaluation of the job reads the pool afresh: the model's stored block, its slot rows, each pool
agent's latest session, its activity, its open rows and its held messages, and the rows waiting for the model.
It then moves waiting rows to free agents, and either adds agents or drains the free agents above what it wants (one
plan never asks for both; an earlier drain's unconfirmed stop can still be tried again alongside an add). Under
`drain: true`, nothing is moved or added.

- **Moving waiting rows.** A pending row addressed to the model (with `dispatch_tag`, only a row carrying the tag) that
  has waited `dispatch_after_s` is moved to a free pool agent: in phase `live`, its latest session running, idle at its
  prompt, with no open row and no held message. The check is repeated just before the move, under the model's custody
  lease, and the move only happens while the row is still pending and still addressed where it was read. A row
  claimed or rerouted in between is skipped and named in the job's notes; it is not a failure. The stored block is
  read again before each move: when a re-apply has changed it since the evaluation planned (any value, cleared or
  unreadable), that move and the rest are skipped with `pool_block_changed`, and the next evaluation plans against the
  block as it is then.
- **How long a row has waited.** A row waits from its creation, its latest reroute, or its latest return to pending
  when a handover (`rig handover`, `rig seat handover`) or a fresh launch (`rig seat launch --fresh`) releases the
  retiring occupant's claims, whichever is latest. A released row therefore waits `dispatch_after_s` again and goes
  behind rows that have waited longer; its creation time and history do not change.
- **Rows left with a drained agent.** A pending row addressed to a `drained` pool agent, under any of its names, is
  moved to a free pool agent the same way, whatever its tags.
- **Adding agents.** The job keeps the pool at a target: the larger of `min` and the demand, capped at `max` (0 under
  `drain`). The demand is the busy agents plus the rows that have waited `dispatch_after_s` and found no free agent,
  and it is never below the busy agents plus the agents still starting. Agents that run and agents still starting
  (phase `adding`) both count toward the target, so an add already reserved or issued is not repeated. The job adds
  the difference, limited to the room left under `max` (every slot except a `drained` one takes room), outside the
  `cooldown_s` after the latest drain. Each agent added first brings back the lowest-numbered eligible `drained` slot
  (see *Bringing a drained agent back*), and that counts as one add; only when no eligible slot is left is a new
  number taken. Each new agent is named `<member>-s<n>`, added the same way as `rig add`, and launched right away:
  - it takes the model member's launch settings as the rig export writes them, without `pool`, `id`, `label`, `cwd`,
    `session_source`, `compaction_strategy`, `mechanic` and `cold_start`, and its launch additions are copied from the
    model; it starts without the model's conversation. Its member `startup` files resolve from the model's launch
    root, also when the rig export leaves them out because that root is not the rig's stored root;
  - text the model replaced for itself alone in a shared rig, pod or source startup action (`rig seat set-startup-text`)
    is not carried, as in the rig export: the agent starts without it, and the add's notes say so (`add.notCarried`);
  - it is never kept alive, whatever the model or its agent spec says about `keep_alive`, and never cold-started,
    also in a pod with `cold_start: true`;
  - it works in the model's folder or, with `cwd_template`, in the template's folder with `{rig}` (the rig's name)
    and `{slot}` (the agent's member id, such as `impl-s1`) filled in; the daemon only creates that folder;
  - no agent is added, and the notes say why (`add refused: …`), while the model's stored `process_limits` or
    `claude_auto_mode` can't be read, or while the model has an `accountHome` or an `api-key` token reference, which
    a pool agent does not carry, or while the model's declared member `startup` can't be read or its files can't be
    resolved from its launch root;
  - `n` is one more than the highest slot number on record, skipping a logical id the rig already has. An add that
    ends with no node removes its slot row, which frees its number;
  - the add is reserved and issued under the model's custody lease, with an operation id, and runs after the lease is
    released. Just before the issue, under the same lease, the evaluation reads the job, the holds and the stored
    block again and plans again with the reservation counted: a lower `max`, `drain: true`, any other change to the
    block, a hold (such as a `rig.stopped` recorded since the plan) or surplus that reaches the reservation cancels
    it. A cancelled add has no operation row and is never called; its slot row goes, and the notes report it under
    `add.cancelled` as `cancelled: not issued`, with the cause in `code`;
  - the evaluation that issued the add reports `in flight (attempt <id>)`, and so does every later one while its call
    has not returned, without issuing it again. `max` dropping meanwhile does not cancel or drain an issued add: it
    settles first. A later evaluation reports how it settled, in `attempt.status` (never as a stop), from the node's
    latest session:

    | `attempt.status` | When | The slot |
    | --- | --- | --- |
    | `running` | The agent's latest session runs (or is idle) with its startup `ready`, and the add's call, if it returned, launched it. | `live`; from there it serves and drains like any other agent, and above `max` it receives no row. |
    | `no_node` | No node was created, with the add's code (for example `preflight_failed`). | Removed, which frees its number. |
    | `not_running` | The node exists but does not run: its latest session `exited`, or its executor is confirmed stopped (`probe_absent`), in `attempt.observed`; with the launch's error when the add's call returned. | `drained`, with a reuse hold (JSON `{ code, observed, error? }`: the launch's status or code, or `not_running` when the call never returned; what was observed; the launch's error, if any): never tried again, and it takes no room under `max`. Reported in `slots` every evaluation. |
    | `attention_required` or `left_attached` | Unless the agent's latest session `exited` or its executor is confirmed stopped (`not_running` above): the add's call returned `attention_required` or `left_attached` (whatever else the session reads, a session recorded or not), or returned anything else but a launch (a failure) while the agent's latest session runs (or is idle); or the call is not known (after a daemon restart) or returned a launch, and the agent's latest session runs with a startup that needs attention or failed. `left_attached` is reported as such; anything else as `attention_required`, with the launch's status or code in `code` when it is another one (for example `failed`). | `live` and held, with a reuse hold (JSON `{ code, error? }`): it takes room under `max`, but it is not free, receives no row and is never drained by the pool. Reported in `slots` every evaluation, until a later change on its node ends the hold (see *A held slot and a later change*). |
    | `unknown` | Anything else (startup not ready, or no session yet), with what was read. | Stays `adding` and issued, read again every evaluation until it settles; never issued again, never stopped, and no other free agent is drained because of it. |

  - after a daemon restart, an attempt that no process runs any more is settled by the next evaluation: a reservation
    that was never issued is cancelled (`cancelled: not issued`), and an issued add is read again by replaying its
    operation id with what it was issued on, which never runs the add again. With no node recorded, its slot row goes
    and it is reported `no_node`, `not launched (interrupted before create)`; with a node, it settles by the table
    above. What settles this way is reported with the evaluation's other settlements, and kept in the job's history;
    an add it settles `not_running` drains its slot (see the cooldown below);
  - a drain step newer than the plan's read, as an add that settles `not_running` here or while the moves await
    starts, or a compensating stop confirmed after `rig down` that makes its slot `drained` (see "An attempt that
    settles running after `rig down`" below), holds that evaluation inside the `cooldown_s` after it: its drains
    (read before the moves) and its add (read again right before it), comebacks included (`add.skipped: cooldown`),
    wait, except under `drain: true`; rows still move;
  - while an add that settled `not_running` keeps its slot `drained` with its reuse hold, no new number is taken: an
    evaluation whose add would take a new number (no eligible `drained` slot left to bring back) reports `add.held`
    (`held: failed add <id> (slot <n>) settled not_running (<observed>)`), and `add.failedAdd` names that attempt, its
    slot and its reuse hold, with no limit on how many; when no add runs (the pool is at its target or at `max`, or
    inside a cooldown), the hold shows only in that slot's `reuseHold` under `slots`. Rows still move, and the other
    eligible `drained` slots still come back, outside a cooldown. An ordinary `drained` slot, a comeback's reuse hold
    and an `unknown` add hold no new number.
- **Latency.** The job runs every 60 seconds, so a row that has waited `dispatch_after_s` is considered by the next
  evaluation, up to one more interval later, before it is moved and before an agent is added. That is not a dispatch
  deadline: a row moves only to an agent that is
  free when it is checked, so with more waiting rows than free agents, the rest stay pending for later evaluations.
- **Draining free agents.** When the pool holds more agents than it wants (above `min` and the work waiting, or every
  agent under `drain: true`), the extra free agents are drained, the newest first. An agent drains only once it has
  sat free and idle at its prompt for `idle_grace_s`, and outside the `cooldown_s` after the latest drain. Under
  `drain: true` the cooldown is skipped but the grace is not: each agent drains only after it has been free and idle
  for `idle_grace_s`. That is the behaviour at this stage. A drain:
  - decides under the model's custody lease, checking the agent again, and marks its slot `draining`;
  - then, under the agent's lifecycle lease, reads the agent again: a row or a held message that reached it, or a
    wake since the evaluation read it, sends the slot back to `live` and nothing is stopped; an agent relaunched since
    then is left alone;
  - refreshes the agent's resume metadata, as `rig down` does before its snapshot. The refresh is best-effort: one
    that fails still captures and stops;
  - captures an `auto-rehydrate` snapshot of the rig while the agent still runs, right before the stop. A capture that
    fails stops nothing: the slot stays `draining` for that evaluation and goes back to `live` in the next;
  - stops the agent with the checked seat stop (the seat stop given an expected node and session), which stops it
    only while its latest session is still the one the evaluation read. Right before each of its effects, after its
    liveness probe, the stop runs the drain's recheck, which reads again the job, the rig and model holds, the pool
    block, and the agent's rows, held messages and activity; stopping again after an earlier attempt also needs the
    pool to still have surplus. An agent whose recorded status is not running keeps nothing only when it is
    positively gone (its latest session exited, or confirmed stopped); an unknown or stale status keeps it, as do rows
    and held messages. What keeps the agent stops nothing. Refused before the detach, a fresh drain whose
    agent got work or woke goes back to `live`, and any other refusal leaves the slot `draining` for that evaluation
    and gives it back to `live` in the next; a retry refused this way leaves the slot `draining` with the earlier
    attempt on record, and the stop is tried again later. Refused between the detach and the kill, the agent is left
    detached and running, the stop is `unconfirmed`, and the slot stays `draining` with the attempt on record; a
    later evaluation stops that session once the agent is free and the pool still has surplus.

  What the stop returned goes in the notes as `stop.result`, never two at once:

  | `stop.result` | When | The slot |
  | --- | --- | --- |
  | `stopped` | The stop succeeded. | `drained` |
  | `absent` | The stop found the session absent in tmux (`session_not_live`, or a `keep_alive` seat already down): a confirmed absence, not a stop. | `drained` |
  | `changed_owner` | The seat or its latest session changed before anything was stopped (`selection_changed`). | `live` |
  | `unconfirmed` | Anything else, with the real code and message (for example `stop_uncertain`). | `draining`. When the stop attempted a kill, the next evaluation stops the same session again, with no new capture, once the agent is free and the pool still has surplus (an agent that still runs and got work or a wake is not stopped); a session relaunched since is `changed_owner`. When the stop had no effect, the next evaluation gives the slot back to `live`, and a later drain starts again with a new capture. |

  A drained agent keeps its node, its sessions and its history: nothing is removed. `rig up` leaves it stopped until
  the pool brings it back.

  Whole-rig restore previews (including `--fresh`) show these agents as `kept-down`, with the drained-slot reason.
  Human `rig up` and `rig restore status` name them; the JSON result keeps its existing `keptDown` entries.
  They are not unresolved starts, and keeping them down does not make the rest of the restore partial.
  A preview reads the current slot state: it does not freeze later pool changes or promise a future pool size.
  Explicit single-seat and subset launches keep their existing semantics. This is separate from `rig start --last`'s
  rig-level `keptDown`, which names rigs left down after a deliberate stop.
- **Bringing a drained agent back.** A `drained` slot is eligible while it has no reuse hold. The add brings the
  lowest-numbered eligible slot back on its own node, under its own name, with its own sessions and stored settings,
  in the folder recorded in the snapshot it comes back from:
  - the snapshot is the newest one, of any kind, that is restore-usable, holds the slot's node with its logical id in
    its intended topology, and recorded exactly one active occupant for that node (a running session; in an
    `auto-rehydrate` capture, the retained session that has not exited). The drain's own capture qualifies; a snapshot
    taken before the agent existed, or an `auto-periodic` one taken after it stopped, does not;
  - the comeback is reserved on the slot's own row and issued under the model's custody lease, and after the lease is
    released the agent is launched through `launchSingleNode` with that explicit `snapshotId`, never without one, so
    the automatic ranking (which prefers `auto-periodic` snapshots) never picks it. The agent's own restore setting
    decides whether its conversation resumes (`resume_if_possible` with a usable token) or it starts fresh
    (`relaunch_fresh`);
  - with no qualifying snapshot, nothing is launched and the slot stays `drained` with the reuse hold
    `no_qualifying_snapshot`, the node id, how many snapshots were read and the condition (1: restore-usable, 2: holds
    the node, 3: one active occupant) each one failed. The add then tries the next eligible slot, or a new number
    unless an add that settled `not_running` holds new numbers (see *Adding agents*). A drained slot whose node
    already runs a ready session, another than the one the pool's drain stopped, when its comeback finds no
    qualifying snapshot comes back `live` with no hold and no stop (`already_running`), and that counts as
    one add (see *Adding agents*);
  - a newer capture that passes conditions 1 and 2 and whose own occupant map recorded two or more live occupants for
    the node (candidates whose captured sessions were running) stops the search for that slot: no older snapshot is
    picked over it, nothing is launched, and the slot stays `drained` with the reuse hold `conflicting_occupants`,
    naming that snapshot and its candidate session ids, with the snapshots read before it. Only that slot is held: the
    add tries the next eligible slot, or a new number unless an add that settled `not_running` holds new numbers. A
    node recorded absent, and an occupancy the metadata can't tell (a legacy relation, or candidates that were not
    running at capture, as after a reboot), fail condition 3 and the
    search goes on; an unknown occupancy is named (`unknown` on its failed condition, and `unknownOccupants` on the
    comeback issued from an older snapshot) and skipped;
  - a launch refused before it starts (`snapshot_not_found`, `snapshot_wrong_rig`, `snapshot_unusable`,
    `no_matching_nodes` or `selection_changed`) is reported `refused` with its code, and the slot goes back to
    `drained` with that code and the snapshot as its reuse hold: the same snapshot is never sent again. A comeback that
    is held or refused keeps the drain's time, so it does not restart the `cooldown_s`;
  - just before its issue, under the same lease, the comeback is checked as an add is: the job, the holds and the stored
    block again, and a new plan with the reservation counted. A stopped job, a `rig.stopped`, a lower `max`, `drain:
    true`, any other change to the block, or surplus that reaches the reservation cancels it: nothing is launched, the
    slot is `drained` again with no reuse hold (so it stays eligible), and the notes report it under `add.cancelled` as
    `cancelled: not issued`, with the cause in `code`;
  - right before its launch, the comeback reads the job and the rig again: with the job stopped or the rig down, it is
    never launched, the slot is `drained` again with no reuse hold, and the comeback is reported `refused` with the
    code `held`;
  - a launch on the slot's node that does not run is never repeated. It is reported in `attempt.status`, never as a
    stop, and the slot keeps a reuse hold (JSON `{ code, snapshotId, error? }`, the code being the launch's status for
    the node), unless the node's latest session reads ready when the call returns (an agent someone recovered by hand
    meanwhile): then the slot is `live` with no hold, reported `running` with the code `later_session`:

    | Launch status for the node | `attempt.status` | The slot |
    | --- | --- | --- |
    | `awaiting-decision`, or `failed` with no session of the node running afterwards | `not_running`, with the status in `code` and the launch's error in `message` (for a pod-aware agent with no runtime adapter, the error names `rig seat launch <seat> --fresh`) | `drained` and held: it takes no room, and the other eligible slots or a new number go on within `max`. A rolled-back launch leaves the node's earlier session and binding as they were. |
    | `attention_required`, `left_attached`, or `failed` while a session of the node still runs | `attention_required` (with `failed` in `code` for a failure) or `left_attached` | `live` and held: it takes room, but it is not free, receives no row and is never drained by the pool. |

    The ready read covers every status in this table, the launch's own session included: a session that reads ready is
    the pool's test of a usable agent, as with `already_running` below, so a `left_attached` call or a `failed` launch
    whose own session reads ready also makes the slot `live` with no hold, reported `running` with `later_session`.

    A launch that finds a live session already on the node (one the pool did not start and that is not proven to be an
    agent: the node is in `alreadyRunning`, nothing was launched) is reported `already_running`, and the slot is `live`
    with no hold. It takes room like any agent and is free only once idle at its prompt. Neither a hold nor this records a
    new event per evaluation;
  - a comeback whose launch call returned something else (another refusal, or an error) stays `adding` and issued with
    what it returned, is reported `in flight` with that code, and `unknown` in every later evaluation; it is never
    launched again;
  - after a daemon restart, a comeback no process runs any more is read again from the `restore.subset_completed` that
    its launch records before it returns: the newest one after what it was issued on, for its snapshot, that names its
    node settles it by the table above (or `running`, while its session reads ready). The node's current state comes
    first: when its latest session reads ready (an agent someone recovered by hand before that read), the slot is `live`
    with no hold, whatever the event recorded; otherwise an `awaiting-decision` hold (its launch rolled back) is measured
    from the session the comeback was issued on, so a session someone started since is a later change. Without such an event
    (a launch that found the agent already running records none), a latest session that reads ready, the one it was
    issued on included, makes the slot `live` with no hold, and a session on the node newer than the one it was issued
    on settles it as a later change does (see *A held slot and a later change*). With neither, it stays `adding` and
    issued, reported `unknown`: it takes room and is never launched again;
  - a comeback that runs is reported `running`, with the `snapshotSelection` it was launched from (`mode:
    "explicit"`), and the slot is `live` again. It comes back with its own stored settings, never the model's: the
    model, effort, Codex profile and permission posture follow the slot's latest saved choices, as in any restore.
    Its folder is the one that snapshot recorded (the stored one only when it recorded none): a `rig seat set-cwd` on the slot after that capture does not reach the
    comeback; it is used only by the slot's next fresh launch (`rig seat launch --fresh --stop`, or `rig handover
    --source rebuild`; see [Change an existing seat's working
    directory](agent-startup-guide.md#change-an-existing-seats-working-directory));
  - when the slot's stored settings differ from the model's, the report of a comeback that runs carries a warning
    naming the fields that differ (`cwd` is compared only without `cwd_template`, when the slot took the model's
    folder). The warning compares the slot's stored settings: a `cwd` set after the capture is compared at its new
    value while the agent comes back in the captured folder;
  - every evaluation reports a slot's reuse hold with the slot;
  - a held `live` slot takes room under `max` like any agent: when held `live` agents take all the room under `max`,
    the pool adds nothing and moves no row until a later change on one of them ends its hold.
- **A `live` agent whose session ended outside the pool.**
  - *Measured in one case.* In a pool of one, with a scripted test agent (not a model) and no open work, the agent's
    tmux session was killed from outside, with no `rig` or pool command. Both times this was run, the pool gave its room
    back and sent the next new task to a replacement agent in about three minutes, inside a four-minute limit. Nothing
    wider is established: a real model agent, a pool larger than one, other ways a session ends (such as an agent
    exiting on its own), macOS, and a person using a pool themselves haven't been measured. What follows is how the
    pool is meant to get its room back from such an agent.
  - *What is drained.* In any pool, draining or not, a `live` agent with no reuse hold and no work (no open row, no held
    message) whose latest session ended without the pool stopping it (it `exited`, or someone killed it and its node's
    executor is confirmed stopped), not stopped on purpose unless the pool is draining (see below), and that no restore
    relaunched, gives its room back. Under the model's custody lease its slot goes to `draining`; then, under the
    agent's lifecycle lease, the checked stop for the session the evaluation read, with no capture, confirms it. The
    result is reported under `stop.result` as for a drain: `absent` when tmux confirms the session gone (a confirmed
    absence, not a stop; the pool does not say what ended it), or `stopped` when the stop succeeded. Either leaves the
    slot `drained` and eligible, with no hold: it no longer takes room under `max` (on a `max: 1` pool, the only room),
    the pool can bring it back or add another agent within `max`, and the change counts as a drain step for
    `cooldown_s`, so the pool's next comeback or new number waits for that cooldown (on main, with room left under
    `max`, the evaluation that found the agent gone already took a new number). That drain captures nothing, so when no
    snapshot qualifies for a comeback of the slot, and the agent wasn't relaunched since (its node's latest session is
    the one the drain stopped, or doesn't read ready), the slot is held `no_qualifying_snapshot`, and like any comeback
    hold it holds no new number. An agent that keeps exiting after a successful start can therefore keep creating nodes:
    `cooldown_s` paces that growth, but nothing bounds it over the pool's lifetime. With a qualifying snapshot, the same
    agent is brought back after each cooldown instead, with no new node. A later change on its node ends the hold (see
    *A held slot and a later change*); `rig up` keeps a drained pool agent down, so that change is someone relaunching
    the agent by hand or removing its node.
  - *What keeps its room.* The slot stays `live` and keeps its room under `max`, and nothing is stopped, when a row or a
    held message reaches the agent, when it is relaunched or its recorded status is back to running before the stop,
    when its status doesn't prove the session gone (for example `unknown`, or a session still starting; each evaluation
    reports such a slot and its session under `notConfirmedGone`), or, outside a drain (`drain: true` or `pool: {}`),
    when its latest session is marked stopped on purpose, as on main. `rig seat stop` and `rig down` mark it, and so do
    the pool's own stops, so a compensating stop that a daemon exit cut off before the pool recorded it, followed by a
    `rig up` that didn't relaunch the node, also leaves the slot `live`. The gone drain's own stop of an agent whose
    tmux session was still there, cut off the same way, also leaves it `live`. A pool stop that fails before any effect
    (nothing was detached or killed) puts its request back, even on a session that had already `exited`, so the next
    evaluation tries again. A held `live` slot is not read this way: only a later change on its node ends its hold (see
    *A held slot and a later change*).
  - *How to keep an agent down.* Stop it with `rig seat stop`: outside a drain its slot stays `live`, and the pool
    neither drains nor relaunches it (an agent relaunched by hand on a `drained` slot can still be brought back by that
    slot's comeback). An agent that exits on its own is drained and can be brought back or replaced; to keep the pool
    from doing so, stop the job or lower `max` so no room is left for it (a lower `min` keeps it down only while demand
    stays below it).
- **After `pool: {}`.** Clearing the block on re-apply leaves the job running: it drains the free agents with the
  block it was last ensured with (`context.pool`), leaves busy agents `live` until they are free, and ends
  (`terminal`) once every agent is `drained` and the block is still absent. A `live` agent whose session ended outside
  the pool is meant to be drained as in any pool, above (measured only in the one case described there); an unknown
  or stale status is not gone.
- **Holds.** The whole pool is held, and nothing is moved, drained, added or brought back, while:
  - the job is not `active` (stopped by an operator, or ended);
  - the stored block can't be read (the notes carry an advisory; nothing is removed);
  - the rig's latest `rig.stopped` has no `restore.completed` after it. Any later `restore.completed` ends the hold,
    whatever its result. A `rig up` refused before it starts (`not_attempted`), a restore that throws and
    `rig launch --seats` do not end it; the next `rig up` that completes does. After `rig launch --seats`, run
    `rig down`, then `rig up`.

  Each evaluation of an active job records the cause in the job's notes, for example `held: rig stopped (event 42)`,
  unless the watchdog engine defers it (`rig_delivery_drain`): that evaluation records nothing, even if rows have
  already moved. A stopped job records no note either: the scheduler evaluates only active jobs, and the watchdog
  engine returns `job_not_active`, with no history, when the job is no longer active before the policy runs or after
  it returns. So a job stopped during an evaluation records nothing; the executor's own check only stops the moves
  and adds left in that evaluation.

### A held slot and a later change

A reuse hold on a `drained` or a `live` slot is kept across evaluations, daemon restarts, and `rig down` then `rig up`
(a `drained` slot stays down there, as any drained pool agent; a held `live` slot is restored as any member). The pool
never launches that slot again. With the hold, the slot records what the hold is measured from: the node's latest session
then (its id, status and startup status; a session a launch rolled back, `superseded`, is never taken as the latest) and
the rig's latest event. Each evaluation reads every held slot again before it plans, under the model's custody lease, and
only a later change on the slot's node ends the hold. That read runs only while the job is active, the pool is not held
(`rig.stopped`), its block is readable and the custody lease is granted; otherwise the holds stay as they are, and a
recovered session ends its hold at the first evaluation that reads it. The evaluation reports what changed under `laterChanges` (the slot,
the session, how it read, and the slot's phase and hold after it):

- a restore since the hold that launched the node (a `rig up`, or `rig launch --seats`) and did not run gives the slot
  that outcome, as a comeback's launch would (`read: restore`), unless the node's latest session reads ready;
- otherwise a session newer than the recorded one (someone's `rig seat launch --fresh`, a `rig launch --snapshot-id`, a
  resume by hand) is a change, and so is, for a held `live` slot, a new status or startup status on the recorded session
  (as `rig seat continue` gives when it reruns startup) or its executor confirmed stopped. For a held `drained` slot,
  the recorded session counts only when it is resumed (it reads ready or needing attention); marked down or detached,
  it is no change. A `restore.outcome_reconciled` alone changes nothing.

The node's latest session then decides:

| The latest session | `read` | The slot |
| --- | --- | --- |
| Runs (or is idle) with startup `ready`, and its executor is not confirmed stopped | `ready` | `live`, with no hold: it serves, and drains, like any agent. If that leaves the pool above what it wants, surplus drains free agents, newest first. |
| Exited, or its executor is confirmed stopped (for a held `live` slot, also when the node has no session row) | `absent` | `drained` and eligible, with no hold; except a hold that awaits a decision (`awaiting-decision`) while no session since the recorded one reached `ready`: the slot stays held, now measured from that session. A held `live` slot that becomes `drained` this way, also after a later session put it back in `adding`, counts as a drain step from then for `cooldown_s`. |
| Runs (or is idle) with a startup that needs attention or failed | `attention` | `live` and held (`attention_required`, or `failed`): it takes room, is not free and receives no row. |
| Anything else (for example a startup still pending) | `unknown` | Back in `adding`, its last attempt issued again and reported `unknown`, with the hold it had: it counts as an unknown result (it takes room and no other free agent is drained because of it), nothing is launched, and every evaluation reads it again by the node's latest session (and by a restore since then), until it reads one of the rows above. |

The change writes no event, and nothing is stopped. After `pool: {}`, a held `live` slot keeps the job running until a
later change ends its hold: the pool never drains it.

### An attempt that settles running after `rig down`

An add, or a comeback whose launch had already started, can settle running after `rig down`: the down found no node to
stop yet, or it waited for the launch's lifecycle lease and stopped the session the launch had just started. When an
attempt settles running and the rig's latest `rig.stopped` is newer than what the attempt was issued on, with no
`restore.completed` after it, the pool stops that attempt's own session, and only it:

- the attempt's own session is the one its own launch registered, as the launch tells it (the add's member add, the
  comeback's `launchSingleNode`), never the node's latest session read after the launch: a session that replaced it in
  between is not the attempt's, and the stop's `expected` makes the checked stop refuse it;
- the slot is settled `live` with the attempt's own session as `attempt_result`, and held while the stop runs, with the
  stop on record first, so a daemon exit before its result leaves the slot held;
- the stop is the checked stop, `stopSeat({ seatRef, reason, expected: attempt_result })`. The pool never calls it
  without `expected`, and never stops a slot with no `attempt_result`: a comeback that found the agent already running
  (`already_running`) is not stopped. An attempt whose launch told no session of its own is not stopped either: it
  settles `live` with no `attempt_result`, and its attempt is reported `running` with `own_session_unknown`, after the
  settled report too and after a daemon restart;
- an add whose call launched it and whose own session is marked stopped on purpose (`intentionally_stopped`, which any
  checked stop sets, the down's included; the pool reads only the mark, not who set it) settles running with that
  session, so the stop confirms the absence;
- a `restore.completed` after that `rig.stopped`, read before the stop, again once the node's lifecycle lease is had
  or refused (a `rig up` that held it and relaunched the node changes the guard's target), and at the stop's final
  step, stops nothing: the hold goes, and the agent stays as any `live` one. A stop that finds the session absent
  returns before that final step, and its `absent` result stands even with a `restore.completed` recorded meanwhile:
  nothing of the attempt runs to stay, so the slot is `drained` as for any confirmed absence. An attempt whose result
  is unknown is not stopped; it is read again as any unknown attempt;
- an attempt no process runs any more (its call cut off by a daemon restart) is read again only while the pool is not
  held, so it is never stopped this way: while the down's hold stands it stays as it is, and once a `rig up` completes
  that `rig up` ends the reason to stop it.

A `rig up` run straight after `rig down` waits for the pool's attempts already in flight to settle, including their
compensating stops, before restore takes the lifecycle leases. It does not wait for later attempts or an empty pool.
The wait does not turn an uncertain stop into a confirmed absence: an `unconfirmed` stop, an attempt reported
`own_session_unknown`, an attempt whose result is unknown, or one no process runs any more after a daemon restart
can leave restore refused with `rig_not_stopped`.
Inspect the reported stop result; another `rig down` can stop a remaining session before `rig up`.

The slot reports the stop under `stop`, with `cause: rig_down` and the `seq` of that `rig.stopped`; the stop's result
is never an `attempt.status`. The attempt is reported `running`, as any attempt that ran (a comeback with the
`snapshotSelection` it was launched from), while the slot has no hold or the stop's own (`compensating_stop` or
`changed_owner`); a hold that a later change on the node or a restore set since is reported in the attempt, as for any
held `live` slot:

| `stop.result` | When | The slot |
| --- | --- | --- |
| `stopped` | The stop succeeded: the session is marked stopped on purpose. | `drained` and eligible, with no hold, as a drain's confirmed stop leaves it: it takes no room, so after `rig up` the pool gets back to its `min` (a comeback of this slot, or a new number), once the cooldown since the stop has passed. The stop and this record run under the node's lifecycle lease, which a `rig up` takes for every node of the rig (only the replaced ones when it replaces daemon start's restore) before it reads which pool agents are `drained`: a `rig up` issued once the stop returned waits for the lease, reads the slot `drained` and keeps the node down; one that read the node's target before a `stopped` result's kill cleared its binding is refused by the guard (`guard_target_changed`) before it restores anything and can be run again; any other (an `absent` result, or one that reaches the node after the kill) waits for the lease and reads the slot `drained`. |
| `absent` | The stop found the session absent in tmux (`session_not_live`, or a `keep_alive` seat already down, `already_down`): a confirmed absence, not a stop; the pool does not say what ended it. | As for `stopped`. |
| `changed_owner` | The node's latest session is no longer the attempt's (`selection_changed` with no partial effect): nothing is stopped, and the newer session keeps running. | `live` and held (`changed_owner`), measured from the attempt's own session, so the newer session is a later change, read as any held slot once the down's hold ends. |
| `unconfirmed` | Anything else, with the real code and message (for example `stop_uncertain`, `job_stopped` when the job is found not active before the stop's first effect, `selection_changed` while the attempt's session is still the node's latest, or the guard's code when it refuses the node's lifecycle lease with no `rig up` completed). | `live` and held (`compensating_stop`): it takes room, receives no row, and is kept across daemon restarts. A cycle of the active job makes these stops again, on the same session, only once it holds the model's custody lease and collects them there, while the rig's down holds the pool too, until the stop is confirmed (`stopped`) or tmux confirms the session absent (`absent`, never `stopped`). One that returns before it takes that lease (for example, a pool block unreadable when it starts, or a model node gone or with no canonical session), or whose custody lease is refused, stops nothing. The next cycle that collects them makes the stop, or only clears the hold if a `rig up` completed after the down meanwhile. |

### The dispatch guard

A `dispatch_guard` in the pool block is a check the operator runs before each move: for example, to keep a row whose
work another seat already took in another system from going to a free agent. It is opt-in: without it, nothing changes.
`dispatch_tag` stays the coarse alternative.

- **What runs.** The block's list, run as a command with its arguments, never through a shell, with
  `--qitem=<id> --from=<session> --to=<session>` added after them: the row, where it waits (as stored) and the agent it
  would go to, in the `=` form, so a value that starts with `-` can't read as one of the command's own options. It gets
  no stdin and the daemon's environment without the credential keys it keeps out of every agent's tmux server (the
  bearer, terminal, relay, hook and run grant tokens, the Slack connector's tokens, the notification target and the bearer
  variables named by a readable, parseable `hosts.yaml`). The pool block, the guard's list included, is in the job's
  record that `rig watchdog status <job>` shows: never put a secret in it. A list item with a NUL byte can't be
  started, so every move is a guard error.
- **When.** Once per planned move, under the model's custody lease, after the move's job and block checks (a block
  changed since the plan is never guarded with its old command) and before the re-checks that come just before the
  move. Those stay as they are, with the job and the block read again after the guard: while the guard runs, a row
  claimed or rerouted, or an agent no longer free, is skipped, and a block changed or a job stopped ends the
  evaluation's moves, as without a guard. The guards of one evaluation run one after the other, and the model's custody
  lease is held for up to the 2-second timeout on each guarded move.
- **Exit 0** lets the move go.
- **Exit 75** (`EX_TEMPFAIL`) vetoes it: that move alone is skipped, named in the notes' `skipped` with the code
  `guard_refused` and the first line of the guard's stdout as `message`, if any. The row stays pending where it was,
  with its history and its waiting time unchanged: nothing is written to it. The next evaluation plans it again, with no
  cooldown, requeue or priority change. The other moves of the evaluation go on. A vetoed row keeps its place, and
  with it the free agent it was planned to, so while the veto lasts, rows behind it can wait on that agent: close or
  claim a vetoed row promptly.
- **Anything else** is a guard error, and the move goes ahead: the command can't be started, it runs past its timeout
  (2 seconds, after which it is killed with its process group), it is killed by a signal, or it exits with another code.
  A broken guard never freezes a pool. The notes name each one in `guardErrors`, with the row, `from`, `to`, the code
  `guard_error` and what happened (for example `exited 1: <the first line of its stderr>` or `timed out after 2000 ms`).
  Those notes are in the job's recent history, `evaluationNotes` of `rig watchdog status <job> --json`: a mistyped
  guard path never vetoes, so look there for it.
  A dedicated veto code keeps an ordinary crash (exit 1, or a shell's `set -e`) from reading as a veto.

### When the model node is deleted

Deleting a model node removes its slot rows but leaves its agent nodes and sessions as ordinary members of the rig,
so their pool association and any phase or hold kept only on a slot go with it. Recreating a model with the same name
doesn't recover its former slot numbers, and the next add skips a logical id the rig still has. While the model node is
gone, its job moves, drains, adds and brings back nothing and reports `held: model node gone`.

## What the job does not do yet

An add whose node was created but has no session when the daemon restarts stays `unknown`: nothing launches it again,
and deleting that node removes its slot row, which frees its number. The pool does no live terminal probe of its own: a
session "present" is one whose executor is not confirmed stopped. An attempt that settles running when the down's
`rig.stopped` is not recorded yet (the down still stopping other seats) is not stopped by the pool; the down stops the
session it finds, and one started after it read the rig keeps running.
