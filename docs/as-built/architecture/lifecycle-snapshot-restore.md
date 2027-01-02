---
kind: as-built
title: Lifecycle — Snapshot, Restore, Continuity
status: active
topics: [continuity, runtime-control]
domains: [engineering-advisor, operating-advisor]
applies-when: |
  Need to know how OpenRig captures a snapshot, restores a rig (resume vs
  rebuild vs fresh-primed vs stop-and-ask), enforces restore honesty, consults
  live continuity state, or how the daemon-side restore-check readiness probe
  and the CLI restore-packet command work.
siblings: [daemon-core.md, agent-spec-and-startup.md, transport-and-transcripts.md]
prerequisite-reads: [../README.md, agent-spec-and-startup.md]
last-verified-against-source: e8f0ab340db773392ec8be75b072d1c0f3068a50
last-updated: 2026-10-08
---

# Lifecycle — Snapshot, Restore, Continuity

The durable-state half of the core product loop:
`down (auto-snapshot) → up <rig-name> (auto-restore) → handoff`. Snapshot
captures serialized rig state; restore replays it honestly (no silent
fresh-fallback); restore-check is a separate read-only readiness probe.

> Verified against source at main `e8f0ab340db773392ec8be75b072d1c0f3068a50`. Each count below sits beside the
> command that produces it; run the command from the repository root to refresh
> it.

## 1. Snapshot / restore / continuity types

All in `packages/daemon/src/domain/types.ts`. The spec/projection types live in
`agent-spec-and-startup.md`; the snapshot/restore types live here.

- **NodeRestoreOutcome** (`types.ts:500`) — the per-node restore outcome
  projected into `rig ps`. **9** values
  (`grep '^export type NodeRestoreOutcome' packages/daemon/src/domain/types.ts | grep -o '"[^"]*"' | wc -l`):
  `resumed`, `rebuilt`, `fresh`, `fresh-primed`, `awaiting-decision`,
  `failed`, `attention_required`, `operator_recovered`, `n-a`. The restore
  result itself, `RestoreNodeResult.status` (`types.ts:475`), has the same
  values without `n-a`, plus `left_attached`: **9**
  (`grep -E '^  status: "resumed"' packages/daemon/src/domain/types.ts | grep -o '"[^"]*"' | wc -l`).
  `left_attached` isn't a `NodeRestoreOutcome`; the inventory projects it as `n-a`.
  Where `restore-orchestrator.ts` sets each one:
  - `resumed` — `baseStatus = "resumed"` after a legacy resume (`:1030`); the
    status is returned only by `finishJoinedResume` (defined `:1320`, called
    `:1244` and `:1311`, returning `resumed` at `:1380`) after it has rebound
    and verified the pane; otherwise that becomes `attention_required`
    (`:1352`, `:1376`).
  - `rebuilt` — a checkpoint file was written (`:1090`).
  - `fresh-primed` — the default for a deliberate non-resume launch
    (`:987`).
  - `fresh` — only the skip path for a pod node whose live continuity state
    is already `restoring` (`:785`).
  - `awaiting-decision` — the seat could not resume and nothing is running:
    before launch (`:820`), or after launch once the blank session is rolled
    back (`:1026`, `:1048`, `:1061`, `:1077`, `:1236`).
  - `attention_required` — a live session waiting on a runtime prompt
    (`:1039`, `:1262`) or a harness that never started (`:1125`).
  - `failed` — occupant ambiguity (`:772`, `:969`), launch failure (`:911`),
    a checkpoint that cannot be delivered (`:1086`, `:1092`), a missing
    required startup file (`:1161`), or a startup error (`:1271`, `:1282`,
    `:1292`, `:1300`).
  - `operator_recovered` — only from later reconciliation,
    `reconcileNodeRuntimeTruth` (`:1590`, event at `:1727`).
  - `left_attached` — a seat joined with `rig attach` as an external CLI,
    returned first in `restoreNodeWithCompensation`: nothing is launched and
    its binding and claim stay as they were. It doesn't count against the
    rollup, and its forecast in `restore-plan-preview.ts` is `leave-attached`.
- **RestoreRigResult** (`types.ts:444`) — the rig-level rollup, **4** values
  (`grep '^export type RestoreRigResult' packages/daemon/src/domain/types.ts | grep -o '"[^"]*"' | wc -l`):
  `fully_restored`, `partially_restored`, `failed`, `not_attempted`.
  `rollupRestoreRigResult` (`restore-orchestrator.ts:81`) produces only the
  first three; `not_attempted` is set when pre-restore validation fails
  (`:281`).
- **SnapshotData** (`types.ts:351`) — the serialized snapshot payload. It has
  **8** optional fields, kept optional so older snapshots still load
  (`sed -n '/^export interface SnapshotData/,/^}/p' packages/daemon/src/domain/types.ts | grep -c '?:'`):
  `activeSessionIdByNode?`, `activeOccupantsByNode?`, `periodicResumeSourcesByNode?`,
  `topologyRoster?`, `pods?`, `continuityStates?`, `nodeStartupContext?`, `envReceipt?`.
  Periodic snapshots retain a down agent's whole authoritative resume-source
  session in `periodicResumeSourcesByNode`, without marking it running. A named
  single-agent launch using automatic periodic selection can resume that exact
  carried source; an explicit snapshot or whole-rig restore still asks about an
  absent agent with resumable history. Tokenless and non-resume-policy agents
  keep their existing fresh path. Only the node's newest session with a token
  and `resume_if_possible` policy is carried; a current fresh-successor relation
  must agree. Named launch rechecks the live newest session, resume policy and
  fresh-successor relation under its lifecycle lease, before changing any seat
  state; a source retired after capture stops and asks without launching.
  Idle-shell carry advice uses automatic selection again, not an
  explicit snapshot that disables carry. The selected source is shared by preflight and post-launch
  restore; explicit reviewed-history selection keeps its existing checks.
  Ranking, periodic cadence and `--fresh` are unchanged. Retention is best-effort
  if the earlier-source lookup fails: capture still records current crash
  insurance and logs that the resume sources were unavailable.
- **NodeStartupSnapshot** (`types.ts:344`) — persisted restore replay input:
  classification-free projection entries, resolved startup files, startup
  actions, runtime.
- **PersistedProjectionEntry** (`types.ts:332`) — the classification-free
  restore replay seam: persists only entry identity + source metadata, NOT
  stale `classification`, `conflicts`, or `noOps` (Architecture Rule 10).
  Restore rebuilds each entry as `safe_projection` with empty `conflicts` and
  `noOps` (`restore-orchestrator.ts:1177`, `:1182`, `:1183`).

## 2. Snapshot, restore, continuity domain services

All under `packages/daemon/src/domain/`:

- `checkpoint-store.ts` — checkpoint persistence with pod/continuity context.
- `snapshot-capture.ts` — captures pods, continuity state, startup replay
  context, the latest env receipt, the active-occupant maps and the intended
  topology roster. `captureSnapshot` (`:60`) derives the occupant maps
  (`:73–79`), resolves the roster (`:81–90`), then reads `pods` (`:96`),
  `continuity_state` (`:100`) and `node_startup_context` (`:106`) rows per rig
  and the env receipt (`:116–123`).
- `snapshot-repository.ts` — snapshot CRUD and restore-source selection:
  `findLatestRestoreUsable` (`:72`) and `selectRestoreUsable` (`:94`), which
  accept only snapshots that pass `isRestoreUsableSnapshotData` (`:250`).
- `restore-orchestrator.ts` — resume, checkpoint delivery, startup replay,
  live continuity consultation, topology ordering (`computeRestorePlan`,
  `:676`, ordering only `delegates_to` and `spawned_by` edges, `:71`, among
  the roster's intended nodes, `:677`), and service boot gating before agent
  restore (`serviceOrchestrator.boot`, `:331`).
- `restore-preconditions.ts` — `validatePreRestore` (`:7`), the one
  pre-restore validation shared by restore and restore-check (§3, §5.1).
- `restore-topology.ts` — `resolveSnapshotRestoreTopology` (`:12`), which
  splits a snapshot's nodes into intended and excluded (§3).
- `restore-attempt-receipt.ts` — `deriveRestoreAttemptReceipt` (`:42`), the
  read-only per-attempt receipt (§4).
- `rehydrate-eligibility.ts` — `snapshotMatchesCurrentOccupants` (`:20`) and
  `assessCurrentStateRehydrateEligibility` (`:69`), shared by `routes/up.ts`
  and `routes/restore-check.ts`.
- `active-occupant.ts` — the shared rule for which snapshot session row is a
  node's occupant (`resolveActiveSnapshotSession`, `:73`).

## 3. Restore flow and restore honesty

Restore behavior, each point checked in `restore-orchestrator.ts`:

- Selects the snapshot with `selectRestoreUsable` even when a snapshot id is
  given (`:251–252`), so wrong-rig and unusable snapshots are refused before
  any mutation. The selection (`RestoreSnapshotSelection`, `types.ts:396`)
  records whether it was explicit or automatic, why, and any newer usable
  alternative; it is carried on the result and on `restore.started`.
- Restores only the nodes the snapshot's topology roster intends
  (`SnapshotData.topologyRoster`, `types.ts:370`). The roster comes from the
  latest `topology.roster_recorded` event (`snapshot-capture.ts:171`), from
  `rig snapshot <rigId> --intended-seats` (`packages/cli/src/commands/snapshot.ts:20`),
  or, for older snapshots, all current nodes. `resolveSnapshotRestoreTopology`
  (`restore-topology.ts:12`) reports every other node as excluded with reason
  `historical_not_in_intended_roster` (`:27`); the result carries
  `intendedRoster` and `excludedNodes` (`types.ts:440–441`).
- Resolves each node's occupant from the snapshot's recorded active-occupant
  maps, not by picking the newest session row
  (`resolveActiveSnapshotSession`, `active-occupant.ts:74`, called at
  `restore-orchestrator.ts:774` and `:971`). An ambiguous occupant fails the
  node loudly (`activeOccupantAmbiguityError`, `active-occupant.ts:97`).
- Consults live `continuity_state`; preserves state when a node is already
  `restoring` (`:777–791` — `SELECT status FROM continuity_state …` at
  `:780`; if `status === "restoring"` the node is skipped with a warning and
  reported as `fresh`, `:783–785`; `degraded` only adds a warning).
- Reuses the seat's durably bound tmux session name when the prior binding
  has a usable one: a canonical or legacy name, or any other name that tmux
  creates and finds as given and OpenRig's address readers read back
  unchanged, such as an adopted seat's own session name
  (`boundSessionNameProblem`, `session-name.ts`). Otherwise it launches the
  derived name and says so before the launch, old name to planned name, with
  the reason. A missing binding after the latest session's recorded
  intentional exit is quiet; unclean/legacy missing bindings and incomplete
  binding rows still warn.
- Replays restore-safe startup using persisted startup context;
  prefilters missing optional artifacts into warnings; **hard-fails a node if
  a required startup file is missing** (`:1161` — status `"failed"`, error
  "Missing required startup files: …"). Before any mutation,
  `validatePreRestore` (`restore-preconditions.ts:7`, called from
  `RestoreOrchestrator.restore`) finds a node that will consume replay and is
  missing a required startup file (`required_startup_file_missing`, or
  `startup_owner_root_missing`). Restore holds only that node: it is not
  launched and is reported `failed` ("Not launched: …" with the blocker's
  message and remediation), and the rest of the rig restores. When every node
  the restore would launch is held, or for any other blocker, the whole restore
  stops before any mutation (outcome `pre_restore_validation_failed`). Its other
  blockers are `invalid_snapshot_data` (`restore-preconditions.ts:27`),
  `invalid_topology_roster` (`:78`), `checkpoint_missing_node_cwd` (`:91`),
  `service_rig_root_missing` (`:187`) and `service_compose_file_missing`
  (`:197`). The `/api/up` route returns
  that outcome as HTTP 409 with `status: "not_attempted"`
  (`routes/up.ts:162`). A node that resumes its exact native session replays
  no startup files, actions, guidance or skills (`replayContained`,
  `restore-orchestrator.ts:1114`); its saved Claude activity-hook selection
  is reapplied before native resume. A skipped hook reapply adds a warning
  without changing the restore outcome.
- Writes a **transcript boundary marker before re-launch**
  (`writeBoundaryMarker`, `:900`, called before `launchNode` at `:911`) when
  the transcript store is enabled.
- Never restores over a live session. A whole-rig restore leaves a seat whose
  session tmux confirms live as it is: not launched, detached or stopped, and
  named in the result's `leftInPlace` with a warning, outside `nodes` and the
  rig result. The rest of the rig restores. Such a seat gets only a custody
  lease, so a draft-aware or paused live seat doesn't refuse the restore. A
  seat whose tmux probe fails goes through the ordinary restore with a
  `liveness_probe_unknown` warning naming its result, as a subset launch does
  (`classifyRunningSessions`). An explicit replacement of startup's exact
  occupants still refuses any other live or unknown session (`rig_not_stopped`).
- Checks that the harness actually resumed. The resume adapters judge the
  pane with `assessNativeResumeProbe` (`domain/native-resume-probe.ts:84`). A
  pod-aware resume counts as resumed only when startup reports `resumed`
  continuity or the launched session row carries the snapshot's resume type
  and token (`launchedSessionMatchesSnapshotResume`,
  `restore-orchestrator.ts:1390`); a reported `fresh` continuity without that
  proof rolls back to `awaiting-decision` (`:1228–1245`).
- Saves a `rig up --non-interruptive` or `--no-non-interruptive` choice on
  the rig only after the live-session check and pre-restore validation pass
  (`:301`); see [adapters-and-runtimes.md](adapters-and-runtimes.md) for the
  launch flags.

`launchNodeSubset` (`:392`) and `launchSingleNode` restore chosen seats rather
than the whole rig; unlike a full restore, a failed tmux probe there proceeds
with a `liveness_probe_unknown` warning (`:517`).

**Restore-honesty rules** (texts in `architecture-rules-and-event-system.md`;
cited here by number with the code that carries them):

- Rule 7 — `RESTORE_POLICY_LEVEL`
  (`packages/daemon/src/domain/profile-resolver.ts:106`) orders the three
  policies, and `resolveRestorePolicy` (`profile-resolver.ts:589`) rejects a
  profile or member value that broadens it.
- Rule 14 — the outcome set is `RestoreNodeResult.status` (`types.ts:475`,
  §1); `rebuilt` is set only when a checkpoint is written
  (`restore-orchestrator.ts:1097`).
- Rule 15 — in `restore-orchestrator.ts`, a `resume_if_possible` seat with a
  session but no token stops as `awaiting-decision` before launch unless
  `--fresh` names it (`:812–831`); a failed resume kills the blank session
  (`rollbackToZeroSession`, `:940`) and returns `awaiting-decision`
  (`:1055`); pod-aware resume passes
  `allowFreshFallback: !(isPodAware && resumeRequested)` (`:1224`). Fresh
  launch is explicit: `rig up --existing <rig> --fresh <seats...>`
  (`packages/cli/src/commands/up.ts:99`). On a terminal, `rig up` asks
  yes or no for each `awaiting-decision` seat and re-posts with the accepted
  seats as fresh (`up.ts:589`).
- Rule 16 — `rig down` prints the snapshot id and a restore command
  (`packages/cli/src/commands/down.ts:293–303`); `rig up` on an existing rig
  prints per-node statuses and the attach command
  (`packages/cli/src/commands/up.ts:554–587`).

(The full rule list lives in `architecture-rules-and-event-system.md`.)

## 4. Auto-snapshot and existing-rig power-on

- `rig down <rig>` (name or id, `packages/cli/src/commands/down.ts:144`)
  first prints the rig's recorded agent sessions and their activity, best
  effort and only without `--json` (`showAgentsBeforeDown`, `down.ts:28`), then
  auto-captures an `auto-pre-down` snapshot before teardown when the rig has
  live sessions (`packages/daemon/src/domain/rig-teardown.ts:117`, capture
  at `:128`, after refreshing resume metadata at `:119`; an already-stopped
  rig returns at `:93–115` without one).
- Before it closes the terminals, `rig down` lets each Claude Code or Codex
  seat's agent exit through its own shutdown (#3901,
  `RigTeardownOrchestrator.exitSeatRuntimes`, `domain/runtime-exit.ts`):
  Claude Code gets TERM itself, not its pane's shell; Codex gets `/exit`
  typed into its input box only while that box is empty with no prompt open,
  and TERM otherwise. All seats go at once. Each waits up to 3 s for the
  agent's exit, then sends KILL and waits up to 3 s again; the reads and
  writes between take time of their own. Only sessions the stop below would
  end are touched (`downDisposition`, shared with the kill loop), with the
  stop's own proof: the pane's session id and tmux server (pid and start
  time) read together, the seat's marker read by that id, and each signal and
  typed input held to that session and server. The exit is read from the process table, never
  from the pane. Closing the terminals still stops everything afterwards.
  `--force` skips the step. The result's `runtimeExits` says, per seat, what
  the step saw, with a sentence: `graceful` (its own shutdown, or no agent
  left), `forced` (seen to end on a signal it doesn't handle, or on KILL) or
  `unverified` (its end wasn't seen). Whether a terminal closed is the stop's
  own result (`sessionsKilled`, `errors`).
- `rig up <rig-name>`: a source with no `/` and no
  `.yaml`/`.yml`/`.rigbundle`/`.rigtopology` extension is a rig name
  (`packages/daemon/src/domain/up-command-router.ts:49–50`). Unless
  `--existing` is given, the CLI checks the spec library first
  (`packages/cli/src/commands/up.ts:433–470`): a library name launches that
  spec fresh, and names any archived rig of that name with the way to bring
  it back instead (`up.ts:459–465`); a name that matches both an active rig
  and a library spec is refused as ambiguous (`up.ts:448`). When
  `first-project` resolves to the built-in `starter` spec, these checks also
  apply to `starter` (`up.ts:444`). The daemon gives MCP `rig_up` and other
  HTTP callers the same library answer
  (`packages/daemon/src/routes/up.ts:252–264`). Any other name restores the
  rig of that name: the daemon prefers an active one
  (`routes/up.ts:288`), refuses several as `ambiguous_name` (`:295`), and
  unarchives a sole archived one as it restores it, saying so in the answer
  (`:300–317`). It restores from
  `selectRestoreUsable` (`routes/up.ts:106`), which prefers the newest
  snapshot of an automatic kind (`auto-pre-down`, `auto-periodic`,
  `runtime-switch`, `fresh-launch` or `handover`), even when a manual one is
  newer, then the newest other usable one (`snapshot-repository.ts:116-141`).
  A manual `rig snapshot` therefore doesn't override an older automatic one;
  `rig launch <rig> <seat> --snapshot-id <id>` names it.
- `rig up <rig-name> --plan` is a read-only restore preview that never
  captures a snapshot (`routes/up.ts:127`).
- For a tokenless Pi seat with no written session file, the preview and
  restore-check add the seat's conversation record to their text
  (`domain/pi-conversation-record.ts`). It reads `unused` only when the final
  record was written by the runner of the launch the sidecar names, for the
  node's current occupant and this session row, with no session file in the
  seat's sessions folder, no stored token, no open account switch and that
  runner gone. Anything it can't confirm reads `unknown`. Restore itself does
  not ask: such a seat stops as before. One known limit: a runner started by
  hand, whose every sidecar write fails, leaves the earlier launch's record in
  place.
- If no usable snapshot exists, or the chosen one names an older occupant
  (`snapshotMatchesCurrentOccupants`, `routes/up.ts:110`), `rig up` captures
  an `auto-rehydrate` snapshot of current DB state when that state is
  eligible (`routes/up.ts:137–146`). Otherwise it errors with code
  `no_snapshot` and guidance ("… current DB state is insufficient for
  rehydrate. Bring each seat back with: rig launch <rig> <seat> …", worded by
  `restoreRefusalNext` in `domain/existing-rig-restore.ts`; with no usable
  snapshot it first says rig launch needs one too, `rig snapshot <rig>`).
  Eligibility (`assessCurrentStateRehydrateEligibility`) is the one rule for
  both fallbacks, `chooseRestoreSnapshot` (`rig up --existing`, daemon start)
  and `POST /api/rigs/:id/up` (`rig start`), and restore-check reports it. A
  seat with neither startup context nor a resume token blocks, unless its
  current occupant resolves unambiguously, as the auto-rehydrate capture
  resolves it, under `resume_if_possible`, and another seat is eligible. That
  seat is listed in `awaitingDecision`: the capture keeps its row and null
  token, and restore stops it as `awaiting-decision` before any launch while
  the other seats resume from their own rows. Its result carries
  `noStartupContext` and names no fresh launch, which would refuse without
  startup context; the CLI doesn't offer one either. It names
  `rig seat set-resume-token` only when that command records on this seat's
  session: its lookup (`findResumeContextByName`, the newest row under the
  name) returns the occupant's row, and the runtime has a token type
  (`resumeTypeForRuntime`). Otherwise it names manual recovery alone. An
  eligible agent seat whose current occupant has no token stops the same way,
  so it is listed too, and `noSeatStarts` marks a rig where every seat would
  wait.
- Post-command handoff: `down` output includes the snapshot ID and
  `To restore: rig up <name>` (or `rig restore <snapshotId> --rig <rigId>`
  when the name is not unique); `up` output includes node statuses and an
  `Attach:` command (anchors under Rule 16 above).
- `rig restore status <attemptId> --rig <rigId>`
  (`packages/cli/src/commands/restore.ts:120`) reads
  `GET /api/rigs/:rigId/restore/status/:attemptId`
  (`packages/daemon/src/routes/snapshots.ts:76`). `deriveRestoreAttemptReceipt`
  (`restore-attempt-receipt.ts:42`) folds that attempt's events into a
  per-node view without writing anything.

### Single-seat recovery and handover

- **`rig seat continue <seat>`** — when a fresh launch stops at a native
  prompt before its startup context is delivered, the startup orchestrator
  fails it as `attention_required` and adds "run: rig seat continue
  <session>" (`startup-orchestrator.ts:822`). The command
  (`packages/cli/src/commands/seat.ts:816`) calls
  `POST /api/seat/continue/:seatRef` (`routes/seat.ts:367`), which runs
  `continueStartup` (`seat-lifecycle-service.ts:723`): it re-checks the
  binding, pane and runtime, then delivers the pending context to the same
  conversation without relaunching. In a restore, a pod-aware seat in this
  state reports `attention_required` (`restore-orchestrator.ts:1265`). See
  [agent-spec-and-startup.md](agent-spec-and-startup.md) for the startup side.
- **Per-seat startup decision** — `POST /api/startup/:rigId/:logicalId`
  (`routes/startup.ts:142`) takes `resume`, `start`, `fresh` or `continue`
  for one seat. `resume` captures an eligibility-checked `auto-rehydrate`
  snapshot when none exists and goes through `launchSingleNode`.
- **Seat handover** — `rig seat handover <seat> --source
  fresh|rebuild|fork:<seat>|discovered:<id> --reason <reason> [--dry-run]`
  (the reason is required, dry run included; without it the command exits 2
  before contacting the daemon)
  (`packages/cli/src/commands/seat.ts:364`) calls
  `POST /api/seat/handover/:seatRef` (`routes/seat.ts:94`), which runs
  `SeatHandoverService.handover` (`seat-handover-service.ts:266`).
  `SuccessorSessionLauncher` (`successor-session-launcher.ts:92`) respawns
  the same pane in place, so the session name stays the same. Before the
  respawn, the departing occupant exits through its own shutdown where it has
  one (#3901: `terminatePaneInPlace` in `pane-cutover.ts`, then
  `runtime-exit.ts`, the same exit `rig down` uses; also a kept-pane relaunch
  and a runtime switch's retirement), read from the process table. Only then
  is the pane's shell ended (HUP, then KILL), since the respawn needs a dead
  pane. Another runtime, an agent that can't be identified, or an exit that
  couldn't be checked (an unreadable process table or terminal, KILL withheld
  because its check didn't hold) keeps the pane-level TERM then KILL, reported
  forced;
  the handover fails (`retiree_not_terminated`) only for an agent seen running
  after its KILL, or when the pane's own end can't be established (its dead
  state unreadable). The pane's terminal (session id and tmux server) is read
  as the pane is resolved, and the destructive effects (the agent's signals,
  typed input and the pane-level retirement signals) are held to it, though
  setting remain-on-exit and the later respawn aren't: a pane seen in another session or on another
  server is left alone (`guard_target_changed`). A later terminal read that
  comes back unreadable isn't that: the agent's own signals and typed input
  go only on a read that matches, and the pane-level signals go on with their
  own checks (the delivery guard, the pane's pid). `sideEffects.departingProcess`
  and `departingProcessDetail` say how the occupant ended. The fresh
  source delivers a daemon-built restore packet (`buildRestorePacket`,
  `seat-handover-service.ts:1151`), which is separate from the CLI
  `rig restore-packet` below. The rebuild source primes from the seat's
  durable chain (`buildRebuildPrimingChain`, `rebuild-priming-chain.ts:22`).
- **Seat handover recovery** (#2985, #2861) — a handover that fails after
  the in-place respawn with its Claude successor launched records the attempt
  in `seat_handover_attempts` (migration 167; `seat-handover-attempts.ts`):
  the generation it reserved, the pane, the session id it generated for
  the launch and its frozen executable (a `#!` script or not, #2341).
  `rig seat handover <seat> --recover --reason <reason>` calls
  `POST /api/seat/handover/:seatRef/recover`, which runs
  `SeatHandoverService.recover`: under the seat's lifecycle lease it checks
  the attempt still replaces the current occupant, proves the session's only
  pane holds exactly one foreground Claude naming that session id (two
  samples, unchanged PID, with the launch's executable as readiness has it),
  takes the conversation that process holds now from Claude's
  `sessions/<pid>.json` (`readClaudePidSessionId`, as the resume refresher
  does; a `/clear` rotates it, and the conversation title is not compared)
  as the seat's resume target. Recovery also reads the fork parent's process
  file, checking that its pane belongs to the parent session before and after
  the read. This applies even when the conversation is the
  retiring occupant's or a fork parent's (`recoveredConversation`: the result
  says so, and a fork on its parent's conversation reports `forkId: "none"`,
  not a distinct fork; the token is written to the successor's session row only,
  so the parent's binding and process are untouched), then commits through the same `commit()` with
  the reserved generation (rolled back if it doesn't register). A classic
  launch (one not in a native Claude permission mode: the `floor` and
  `full_bypass` postures included) records no executable, so a Claude a `#!`
  wrapper starts without exec is proven only when it is itself one the proof
  recognizes (`claude`, the native installer's version, Nix); as `node cli.js`
  or a renamed binary it is not, and when the foreground runs the launch's
  conversation with no such Claude (nor a native one whose executable path
  this sample could not read), the refusal says `--recover` can't prove it
  (to run it again only once the pane shows a waiting wrapper has started
  Claude), but only when a second sample,
  `UNPROVABLE_CONFIRM_MS` (3 s) later, finds the same foreground: a `#!`
  wrapper in its start window has not yet exec'd or started its Claude.
  The result and
  `seat.handover_completed` carry `recoveredFrom`. Codes: 404
  `no_handover_to_recover`, 409 `handover_attempt_superseded` and
  `successor_identity_unproven`, 501 `recover_runtime_unsupported`.

### Pruning manual snapshots

Automatic retention never deletes a snapshot of kind `manual`. `rig snapshot prune <rig> --keep <n>`
(`POST /api/rigs/:rigId/snapshots/prune`) deletes one rig's older ones on request; the rig can be
active, or already removed (then by its id).

- `<rig>` is looked up as `rig snapshot list` does it (`snapshotRigIds`), for the preview and for `--apply`: an exact
  id, also a removed rig's with kept snapshots, comes before a name. It stops, with nothing deleted, when the
  snapshots under that id can't be read or when several rigs, archived ones included, have the name.
- Without `--apply` it shows what it would delete and keep, and changes nothing. With `--apply` it works that out
  again and deletes in the same write transaction. It takes no snapshot ids and doesn't use an earlier preview.
- `--keep` is a target, not a cap. Besides the newest N it keeps, with the reason in the result:
  `newest_restore_usable` (the newest that can be restored, when none of the newest N can), `seat_comeback` (a seat
  would come back from it, or a running pool attempt names it) and `restore_attempt` (the rig's newest
  `restore.started` names it, whether or not that restore has finished: a later request for daemon start's restore
  gets its outcome only while that snapshot can be read).
- If any of that can't be read, it deletes nothing and answers 409 `snapshot_dependencies_unreadable`. Any other failure
  answers 500 `snapshot_prune_failed`, also with nothing deleted.
- A restore chooses its snapshot shortly before it records `restore.started`. An older snapshot chosen by id can be
  pruned in that moment; the restore then runs from what it already read, or reports `snapshot_not_found`.
- The daemon reads each snapshot it would delete, so a prune of thousands keeps it busy meanwhile. The space is
  reused inside the database; the file doesn't shrink by itself.

The calculation is `retentionSplit` in `packages/daemon/src/domain/snapshot-repository.ts`, which the retention of
event snapshots uses too.

## 5. Daemon-side restore-check and CLI restore-packet

### 5.1 `rig restore-check` — readiness probe

`GET /api/restore-check?rig=<name>&noQueue=true&noHooks=true&compact=1&ready=1`
(`routes/restore-check.ts:220–221`). The route calls
`createRestoreCheckService` (`:151`), which assembles a framework-free
`RestoreCheckDeps` (`:155–216`) over existing daemon projections —
`listRigs` from `rigRepo` (`:175–178`), `getNodeInventory` (joining
`node_id` by `logical_id`, `:26–31`, `:179–185`), `getStartupContext` (reads
`node_startup_context`, parses `projection_entries_json` /
`resolved_files_json` / `startup_actions_json`, `:49–143`), `hasSnapshot`
/ `getLatestSnapshot` from `snapshotRepo` (`:189–195`), `getRestoreInputs`
(`:196–207`), `probeQueueStore` (`:158–170`), `getClaudeActivityHookEvents`
(`:171–174`), and `probeDaemonHealth` (self-evident: "We're inside the
daemon — if this route is responding, daemon is healthy", `:208–211`). It
then runs `service.check(...)` (`:231–232`).

`RestoreCheckService.check()` (`restore-check-service.ts:259`) layers:

1. **Host checks** — `checkDaemonReachable` (probe-throw → `verdict:
   unknown`, NOT `not_restorable`, `:270–280`), `checkStateDirWritable`
   (`:282`, impl `:498`), `checkHostInfraDeclaration` (`:283`, impl `:515`).
2. **Rig enumeration** — `listRigs()` throw → `buildUnknown` (`:286–295`);
   `--rig` filter; unknown rig → red `rig.<name>.exists` (`:297–305`).
3. **Per-rig checks** — `checkSnapshot` (`:311`, impl `:784`),
   `checkSpecPresent` (`:316`, impl `:1161`), and
   `rig.<name>.restore-preconditions` (`checkRestorePreconditions`, `:338`,
   impl `:422`). The last runs the same `validatePreRestore` that restore
   runs (`:446`) on the inputs from `getRestoreInputs`: red on a blocker,
   yellow on a warning, green otherwise. Without a usable snapshot it is
   yellow when current-state rehydrate is eligible and red when it isn't;
   when the inputs can't be read it is yellow and the rig's rollup becomes
   `unknown` (see Verdict). The rig-status route sets
   `recoveryOnly` (`routes/rigs.ts:272`), which skips this check when every
   seat is ready (`restore-check-service.ts:337`).
4. **Per-seat checks** — `checkSeatReadiness` (`:346`), `checkStartupContext`
   (`:360`, impl `:886`; `unknownChecks` → `buildUnknown`, `:361–366`),
   `checkTranscript` (`:382`), `checkResumePath` (`:386`), and unless opted
   out: the daemon SQLite `queue_items` availability probe `checkQueueStore`
   (`:390–394`, gated by `--no-queue`; impl `:1007`) and `checkHooks`
   (`:395–399`, gated by `--no-hooks`; impl `:1030`). Queue continuity is
   represented by the shared daemon store; an empty queue is valid
   (`routes/restore-check.ts:160–163`). Claude hook readiness follows the
   persisted `claude_activity_hooks` runtime-resource selection
   (`restore-check-service.ts:1053–1060`) and the adapter's projection: the
   hook settings in the seat CWD and the activity relay under the OpenRig
   home's `state/claude-activity-hooks/` (`restore-check-service.ts:1071–1072`). A seat
   that deliberately omits that resource is not applicable. In compact mode
   without `ready=1`, a seat whose readiness check is green gets only the
   startup-context check (`restore-check-service.ts:358`, `:368–380`); that
   check still counts toward the verdict.
5. **Verdict** — `buildResult` (`:1205`) aggregates: any red →
   `not_restorable`; else any rig rollup with status `unknown` → `unknown`
   (`:1223–1224`); else any yellow → `restorable_with_caveats`; else
   `restorable` (`:1220–1229`). A rig rollup is `unknown` when its restore
   inputs could not be read (`:1549–1551`). A probe that can't be inspected
   at all also gives `unknown` (`buildUnknown`, `:1238`). Plus a
   `RecoveryPlan` (`buildRecovery`, `:1342`) and a `RepairStep[]` packet
   (`buildRepairPacket`, `:1581`; `null` when fully restorable, `:1582`).

The result shape is `RestoreCheckResult` (`restore-check-service.ts:148–160`):
`verdict`, `readiness`, `continuity`, `rigs[]`, `hostInfra`, `recovery`,
`counts {red,yellow,green}`, `classCounts`, `checks[]`, `repairPacket`. With
`compact=1` the route returns a reduced body (`routes/restore-check.ts:234–261`).

**Honest-error design:** a daemon-probe *exception* produces
`verdict: unknown` (uninspectable state), distinct from a daemon
definitely-down state which is `red` / `not_restorable`
(`restore-check-service.ts:270–280`, `checkDaemonReachable` `:476–496`). The
route's catch-all returns the same `unknown`-shaped body with HTTP 500 + a
`probe.error` red check (`routes/restore-check.ts:264–312`).
`CheckEntry.remediationSafe` defaults to `false` (conservative —
unclassified remediations are NOT auto-execution-safe,
`restore-check-service.ts:23–28`, applied at `:1596`).

CLI surface (`../cli-reference.md` `### restore-check`; options in
`packages/cli/src/commands/restore-check.ts:222–227`):
`rig restore-check [--rig <name>] [--full] [--ready] [--no-queue] [--no-hooks] [--json]`.
Output is compact unless `--full` (`:313`). Exit codes: `0` restorable (or
with caveats), `1` not restorable (red), `2` unknown / probe error
(`:214–217`). When the daemon is down, the CLI builds a local
`not_restorable` result and exits 1 (`:269`).

### 5.2 `rig restore-packet` — cross-runtime restore packet

CLI-side, no restore-packet daemon route. `commands/restore-packet.ts`
(**541** lines, `wc -l < packages/cli/src/commands/restore-packet.ts`)
implements **3** subcommands
(`grep -c 'cmd.command(' packages/cli/src/commands/restore-packet.ts`;
`../cli-reference.md` `### restore-packet`): `write [options]` (`:218`;
generate a packet directory from a source session or JSONL file, with
`omitted-records` accounting; `--source-session` reads the transcript from the
daemon's `/api/transcripts/<session>/full`, `:156`), `read <packet-dir> [--json]`
(`:373`; render contents; non-mutating), `validate <packet-dir> [--json]`
(`:452`; validate against the v0 schema; non-mutating). Packet shape is the
cross-runtime v0 standard — Claude Code and Codex transcripts both supported
via runtime parsers + redaction (`packages/cli/src/restore-packet/`).

### Shared history inspection

For an OMP seat, the list also returns `recordedHistories` when the seat
registry holds a well-formed RPC or native OMP session-file token. Each entry
contains the OpenRig session ID and resume type. This inspection works before a
compatible snapshot exists and keeps native paths private. Only entries in
`histories` supply snapshot references for validation.

`GET /api/startup/:rigId/nodes/:nodeId/history` lists captured histories for one durable node in the current, policy-ranked restore snapshot. `POST` to the same path plus `/validate` with exactly `{ "snapshotId": "…", "historySessionId": "…" }` rechecks one listed choice. Both routes use startup's terminal bearer authentication. The CLI exposes the same server decisions with `rig seat history --rig <rig-id> --node-id <node-id> --json`; pass both `--snapshot-id` and `--history-session-id` to validate. These calls perform no snapshot capture, token refresh, launch, or database write.

The list includes captured Claude and Codex rows that the current restore policy and native resume adapter can structurally attempt. Codex requires an explicit `codex_id` and token; implicit `codex_last` cannot name a particular history. Claude accepts `claude_id` and `claude_name` with tokens. The server checks exact rig and node membership, the snapshot's intended roster and runtime, and the node's current occupant compatibility. A change to a sibling node does not retarget or invalidate this node's list. A changed or pruned snapshot, removed history row, same-name replacement node, ambiguous current occupant, or incompatible source is refused; validation never substitutes another history.

`tokenState` (`present`, `stale`, or `unverified` for listed rows) describes the saved verification record and its age. Eligibility means a future launch may **attempt** native resume. A stored row can share a native token with another row, and neither listing nor validation proves that a native conversation still exists.

### Selected history startup

`GET /api/startup/:rigId/nodes/:nodeId?snapshotId=<listed-id>&historySessionId=<listed-id>` returns a read-only review for one listed choice: the selected row's forecast, current terminal observation, consumed launch setting sources (including a member permission envelope or Claude rules), and an opaque revision. The permission view uses restore's pure policy resolution: a readable custom policy's current launch posture can supersede its persisted cache, and a changed resolved decision requires re-review. It refuses a captured row whose native type/token, provenance, restore policy, or harness no longer agrees with the live registry row. The response contains no native token. `POST /api/startup/:rigId/nodes/:nodeId` accepts exactly `{ "action": "resume", "snapshotId": "…", "historySessionId": "…", "revision": "…" }`. Both routes require startup's terminal bearer token. The selected route accepts no fresh, continue, arbitrary token, or alternate target. Review does not capture a snapshot or prepare a provider. `rig seat history` also uses a strictly read-only daemon status check, so inspection does not remove stale daemon state.

Apply revalidates the same current compatible source, durable node and saved launch settings after prerequisite and presence checks. The existing narrow restore engine carries that exact historical row through legacy and pod-aware native resume, with a second identity check at native dispatch after preparation. Before the new registry row is committed, selected startup also checks that no other attachment or running occupant claimed the node during terminal creation or pane observation; a collision leaves that claimant intact and reports the terminal outcome for inspection. An occupied or uncertain terminal blocks the attempt. No alternate history or fresh conversation is selected. The response projects exact typed references and outcome fields; only diagnostic text is redacted, so even a short native name cannot corrupt an ID. It names the selected source row and the newly registered result row when one exists; only the engine's joined native continuity proof produces success. If a change occurs after shell creation, the result reports a partial or uncertain attempt for inspection. The existing engine handles native prerequisites, compensation and proof. This surface adds no separate per-agent prelaunch probe; native checks remain at execution. Physical tmux cleanup still addresses sessions by name, so it cannot prove ownership against an external same-name replacement outside the selected registry guard.

## See also

- `agent-spec-and-startup.md` — StartupOrchestrator persists the replay
  context that restore consumes.
- `daemon-core.md` — `/api/restore-check` is one of the **69** route mounts
  in `server.ts` (`grep -c 'app.route(' packages/daemon/src/server.ts`),
  mounted at `server.ts:836`.
- `transport-and-transcripts.md` — transcript boundary markers written on
  restore.
- Source roots: `packages/daemon/src/domain/{restore-orchestrator,
  restore-preconditions,restore-topology,restore-attempt-receipt,
  rehydrate-eligibility,snapshot-capture,snapshot-repository,checkpoint-store,
  active-occupant,restore-check-service}.ts`,
  `packages/daemon/src/routes/{restore-check,up,snapshots}.ts`,
  `packages/cli/src/commands/{restore-packet,restore-check,restore}.ts`.
