---
kind: as-built
title: Architecture Invariants, Event System, Compatibility Notes
status: active
topics: [runtime-control, observability, doctrine]
domains: [engineering-advisor, operating-advisor, review]
applies-when: |
  Need the cross-cutting architecture invariants the codebase enforces (the
  25 architecture rules + startup/import constraints), the shape of the
  RigEvent union and its SSE delivery surfaces, or the intentional
  compatibility limits that still describe the shipped system.
siblings: [daemon-core.md, coordination-primitive.md]
prerequisite-reads: [../README.md, daemon-core.md]
last-verified-against-source: e8f0ab340db773392ec8be75b072d1c0f3068a50
last-updated: 2026-10-08
---

# Architecture Invariants, Event System, Compatibility Notes

This module collects the cross-cutting invariants that do not belong to any
single subsystem: the architecture rules the codebase holds itself to, the
event-system shape, and the intentional compatibility limits.

> Verified against source at main `e8f0ab340db773392ec8be75b072d1c0f3068a50`. Each count below sits beside the
> command that produces it; run the command from the repository root to refresh
> it.

## 1. Architecture rules

These are the invariants the codebase is built to preserve. Rule 6 (startup
layering) and rule 7 (restore-policy narrowing) are the spec/startup contract —
see `agent-spec-and-startup.md` for their flow detail; they are restated here as
system-level invariants.

1. No runtime Hono in `domain/` and `adapters/`. `adapters/` has none; `domain/`
   has type-only Hono imports (`import type`) in **7** files
   (`git grep -l 'from "hono' -- packages/daemon/src/domain packages/daemon/src/adapters | wc -l`).
2. Routes depend on the domain; the domain is meant not to depend on routes at
   runtime, but **3** files import from `routes/require-sender-identity.js`:
   `domain/project-classifier.ts:1` (type-only, `IdentityProvenance`), and at
   runtime `domain/gateway/human-registry.ts:25` (`canonicalSenderSession`) and
   `domain/hosts/read-through.ts:33` (`BY_HEADER`, `resolveActorWithDeferral`,
   `transportSenderSession`)
   (`git grep -lE 'from "(\.\./)+routes/' -- packages/daemon/src/domain packages/daemon/src/adapters | wc -l`).
3. Shared DB-handle invariants are enforced at construction time.
4. The reboot is engine-first: domain services land before public-surface
   rewiring.
5. Runtime is member-authoritative in the pod-aware model.
6. Startup layering is additive and ordered: agent base → profile → rig
   culture file → rig startup → pod startup → member startup → operator debug
   append.
7. Restore-policy narrowing is one-way only: `resume_if_possible` →
   `relaunch_fresh` → `checkpoint_only`.
8. Base/import collisions warn; ambiguous import/import unqualified refs fail
   loudly.
9. Bundle assembly and startup-file resolution use containment checks rooted
   in the owning artifact.
10. Restore replay uses classification-free projection intent, not stale
    startup-time `no_op` / conflict classifications.
11. Startup status is explicit session state: `pending`, `ready`,
    `attention_required`, `failed` (`types.ts:135`).
12. Session recency depends on monotonic ULIDs: `session-registry.ts` uses
    `monotonicFactory()`. Restore does not pick the newest session by max
    ULID; it resolves the active occupant recorded in the snapshot
    (`resolveActiveSnapshotSession`, `active-occupant.ts:74`, called at
    `restore-orchestrator.ts:1755` and `:2726`, among other sites).
13. Readiness checking is a retry loop with exponential backoff and
    configurable timeout, using adapter-specific probes (Claude TUI
    indicator, Codex ready message, terminal immediate).
14. Restore outcome states are a fixed set (`RestoreNodeResult.status`,
    `types.ts:725`): `resumed`, `rebuilt`, `fresh-primed`,
    `awaiting-decision`, `attention_required`, `failed`, plus
    `operator_recovered` (set only by later reconciliation), `fresh`
    (retained only for the legacy continuity-restoring skip path) and
    `left_attached` (a seat joined with `rig attach` as an external CLI, which
    restore leaves as it is). `rebuilt` = new process assembled from artifacts.
15. Restore honesty: a failed resume stops loudly as `awaiting-decision`, with
    the blank session rolled back and no session running
    (`restore-orchestrator.ts:3016`); if that blank session can't be confirmed
    stopped, the seat reports `attention_required` with its session record left
    in place (`:2718`). No automatic fresh fallback. Fresh launch
    is explicit follow-up only (`rig up --fresh <seats...>`,
    `packages/cli/src/commands/up.ts:162`).
16. Post-command handoff required on `up`, `down`, `restore`,
    `snapshot create`: what happened + current state + next action.
17. Session naming: `{pod}-{member}@{rig}` — human-authored,
    system-validated. No generation, no slugification.
18. Communication: tmux is transport, not truth. `send/capture/broadcast`
    wrap tmux reliably with honest errors.
19. Transcripts: bounded capture — a periodic `tmux capture-pane` snapshot of
    the trailing lines (default 1000, every 2 s for an active seat) replaces
    the transcript file, replacing pipe-pane (`transcript-rotation.ts:3`,
    `:28`–`29`; started at `node-launcher.ts:364`). An idle seat is captured
    less often, within the 10-second freshness window (`:30`–`34`,
    `:276`–`277`), and the file is rewritten only when the captured bytes
    change (`:415`–`421`). `readTail` and `grep` strip ANSI; `readFull` returns the
    content unfiltered. `rig ask` transcript search: `rg`
    preferred, `grep -E` fallback.
20. Config precedence: CLI flag > env var > config file
    (`~/.openrig/config.json`, or `$OPENRIG_HOME/config.json` when
    `OPENRIG_HOME` is set; `packages/cli/src/openrig-compat.ts:47`–`50`) > default.
21. Semi-deterministic calibration: build what agents use constantly. Agent
    handles edge cases from error messages.
22. `rig ask` is context engineering: gathers evidence, does NOT call an
    external LLM. The agent IS the LLM. The exception is the explicit `--wake`
    flag (`packages/cli/src/commands/ask.ts:153`): an explicitly native seat named
    without a generation is asked through its live run channel (`ask.ts:26`, `:231`);
    a seat named with a generation (`member@rig@2`, `ask.ts:110`–`117`), typed seats
    and runtime IDs get one headless question against an existing agent session
    (`codex exec resume` or `claude -p --resume`, `packages/cli/src/ask-wake.ts:58`–`60`).
23. Spec library truth is YAML on disk; daemon owns the structured
    review/index/cache layer.
24. Adopted-session parity is tmux-metadata parity, not fake env-var parity.
25. Human-readable IDs are UI-only presentation helpers. CLI/API/MCP/backend
    keep full canonical ids.

### Startup action constraints

- No shell startup actions.
- Action types are `slash_command`, `send_text` and `startup_proof` only
  (`startup-validation.ts:7`).
- Non-idempotent actions must not apply on restore.
- Retrying failed startup is handled as restore.

### Remote import constraints

The reboot supports `local:...` and `path:/abs/...` agent refs. Remote
`agent_ref` sources remain unsupported and fail in preflight (schema
validation, `rigspec-schema.ts:736`; restated in compat note 1).

### Startup, delivery and launch invariants

These hold across the startup, transport and adapter code and are stated in its
comments:

- **`ready` is not "submitted" and not "oriented".** A seat can reach
  `startupStatus: ready` while its startup text is unverified or still staged;
  `node.startup_ready` carries a `submission` block saying which
  (`types.ts:385`). Orientation is a separate, challenge-verified proof:
  `ready` never means oriented (`types.ts:391`–`396`). See
  `agent-spec-and-startup.md`.
- **Default sends never block on busy or unknown.** `--wait-for-idle` is the
  caller's opt-in to wait, and a failed wait returns without sending. Otherwise
  only positive evidence of an open
  picker or approval prompt refuses a send; a busy or unknown seat gets the
  message with an advisory warning (`session-transport.ts:4526`–`4536`). The
  audited `--dangerously-interact` override is the only way past an open prompt.
- **Non-interruptive mode is per-launch flags only.** It never changes
  permissions or native settings files, applies only to full-bypass Claude Code
  and Codex seats, and is saved per rig, off by default
  (`adapters/non-interruptive.ts:9`–`26`; `rigs.non_interruptive`, migration
  `095`). A rig spec can author it as `non_interruptive` (`rigspec-schema.ts:204`).
- **Inside a notify envelope, events are delivered from the log.** Within
  `withNotifyEnvelope` (`event-bus.ts:162`–`171`), every event persisted through
  the event bus must be registered before the callback returns; after commit
  the bus delivers the committed rows from the log, and an unreadable row
  emits `event.delivery_poisoned`. Legacy callers outside an envelope persist
  inside their own transaction and notify subscribers explicitly after commit
  (`persistWithinTransaction`, `:103`; for example `node-launcher.ts:409`).

## 2. Event system

The daemon's event surface is the single `RigEvent` discriminated union.

`RigEvent` is declared at `packages/daemon/src/domain/types.ts:172`
(`export type RigEvent =`) and runs through `types.ts:504`. It has **151 union
members** declaring **150** distinct `type` literals: one member (`types.ts:174`) carries
both `proof.judged` and `proof.sources_changed`; `seat.restart_in_place_started` (`:235`, `:238`) and
`seat.restart_in_place_finished` (`:236`, `:239`) are each declared by two members; and one member (`:224`)
imports `SeatReapedEvent` (`seat.reaped`) from `domain/seat-reaper-events.ts:5`.

- Members:
  `sed -n '/^export type RigEvent =/,/^export type PersistedEvent/p' packages/daemon/src/domain/types.ts | grep -c '^  |'`
- Type literals:
  `{ sed -n '/^export type RigEvent =/,/^export type PersistedEvent/p' packages/daemon/src/domain/types.ts; cat packages/daemon/src/domain/seat-reaper-events.ts; } | grep -oE '"[a-z_]+(\.[a-z_]+)+"' | sort -u | wc -l`

**145** of the 150 literals appear as a `type: "<x>"` literal somewhere in
`packages/daemon/src` outside `types.ts` (mostly in `domain/` and `routes/`;
`seat.model_divergence` is built in `startup.ts`), and `seat.restart_in_place_started` is built through the
`RESTART_STARTED` constant (`seat-restart-in-place.ts:218`), so the command below prints it too. **4** are
declared but never constructed: `session.status_changed`, `continuity.sync`, `continuity.degraded` and
`queue.answer_conversation_stopped`
(per #490, `qitem.closure_overdue` is produced by `QueueRepository.recordClosureOverdue`
when swept by `queue-stuck-sweep`, and `mission_control.view_refreshed` was retired).
List them with:

`for t in $({ sed -n '/^export type RigEvent =/,/^export type PersistedEvent/p' packages/daemon/src/domain/types.ts; cat packages/daemon/src/domain/seat-reaper-events.ts; } | grep -oE '"[a-z_]+(\.[a-z_]+)+"' | tr -d '"' | sort -u); do git grep -q -F "type: \"$t\"" -- packages/daemon/src ':!packages/daemon/src/domain/types.ts' || echo "$t"; done`

### Per-prefix event families

Each count below is the number of distinct `type` literals per prefix in the union body
(`types.ts:172`–`504`, plus `seat.reaped` from `seat-reaper-events.ts`):
`{ sed -n '/^export type RigEvent =/,/^export type PersistedEvent/p' packages/daemon/src/domain/types.ts; cat packages/daemon/src/domain/seat-reaper-events.ts; } | grep -oE '"[a-z_]+(\.[a-z_]+)+"' | sort -u | tr -d '"' | cut -d. -f1 | sort | uniq -c | sort -rn`.

| Prefix | Types | Sample / role |
|---|---|---|
| `node.*` | 31 | `node.input_route_changed` (`types.ts:193`) … `node.startup_proof_rejected` (`:400`) — lifecycle/startup and per-node setting changes |
| `seat.*` | 16 | `seat.model_divergence` (`:180`) … `seat.handover_completed` (`:357`) — model divergence, runtime home, reap (`seat.reaped`, `:224`), keep-alive, restart in place, fresh launch, token, attention clear, runtime change, handover |
| `transport.*` | 9 | delivery evidence, hook bridge, prompt observation/override, send refusal (`:261`–`:294`, `:426`) |
| `workflow.*` | 8 | workflow runtime (detail in `workflow-runtime.md`) |
| `session.*` | 8 | session discovery / status / detach / vanish / stop / clean / resume-token audit |
| `queue.*` | 10 | queue lifecycle and answer conversations (`:420`, `:424`–`:425`, `:427`–`:429`, `:439`, `:443`, `:445`, `:447`; detail in `coordination-primitive.md`) |
| `rig.*` | 7 | `rig.created` / `rig.deleted` / `rig.imported` / `rig.stopped` / `rig.archived` / `rig.unarchived` / `rig.expanded` (`:412`) |
| `watchdog.*` | 6 | `watchdog.evaluation_fired` (`:468`) … `watchdog.job_updated` (`:475`) |
| `restore.*` | 6 | restore start/complete/subset-complete/reconcile and kernel-seat cleared/compensated (`:243`–`:247`, `:253`; detail in `lifecycle-snapshot-restore.md`) |
| `agent.*` | 6 | `agent.runner_observation` (`:254`), `agent.activity` (`:255`), `agent.runner_turn` (`:297`), `agent.runner_turn_fenced` (`:299`), `agent.runner_map_lost` (`:300`), `agent.session_identity` (`:301`) |
| `package.*` | 5 | legacy package/install engine events |
| `bootstrap.*` | 5 | legacy bootstrap-run events |
| `mission_control.*` | 4 | audit/notification (`:499`–`:504`; detail in `mission-control.md`) |
| `classifier.*` | 4 | classifier-lease lifecycle |
| `tmux.*` | 2 | `tmux.server_gone` (`:201`), `tmux.server_back` (`:202`) |
| `qitem.*` | 2 | `qitem.fallback_routed` (`:430`), `qitem.closure_overdue` (`:431`) |
| `proof.*` | 2 | `proof.judged`, `proof.sources_changed` — one union member (`:174`) |
| `pod.*` | 2 | `pod.created` (`:380`), `pod.deleted` (`:381`) |
| `inbox.*` | 2 | `inbox.absorbed` (`:432`), `inbox.denied` (`:433`) |
| `continuity.*` | 2 | `continuity.sync` (`:401`), `continuity.degraded` (`:402`) |
| singletons | 13 | one type each: `workflow_spec.*`, `view.*`, `topology.*` (`:232`), `stream.*` (`:416`), `snapshot.*`, `settings.*` (`:462`), `scope.*` (`:173`), `project.*`, `kernel.*` (`:408`), `event.*` (`:175`), `chat.*` (`:410`), `bundle.*`, `binding.*` |

Family counts sum to 150 type literals (20 multi-type families totalling 137 +
13 singletons).

### Emission and delivery

Events are emitted via `eventBus.emit({ type: ... })` (`event-bus.ts:84`) or,
inside a caller-managed transaction, `eventBus.persistWithinTransaction(...)`
(`event-bus.ts:103`) with subscribers notified after commit — across domain
services (`stream-store.ts`, `workflow-runtime.ts`, `restore-orchestrator.ts`,
`node-launcher.ts`, etc.) and route handlers. The event log is SQLite-backed, and it holds stored events only.
The bus only appends; the opt-in events retention (`retention.events_days`, `queue-retention.ts:624`) deletes
old rows of its prunable types, and queue erasure rewrites or deletes events naming an erased row
(`queue-erasure.ts:1146`–`1147`). `view.changed`, which the view
event bridge (`view-event-bridge.ts`) produces for each queue, inbox, proof or project-classification change,
is transient: `eventBus.publishTransient(...)` delivers it to the live
subscribers without a row, without a `seq` of its own and without moving the
notify watermark. It carries `transient: true` and, as its `seq`, the `seq` of
the stored event that caused it.

Upgrade note: `view.changed` rows stored by older versions stay in the log, so
`/api/events` replays and the telemetry export still return them until the opt-in events retention
(`retention.events_days`, 0 by default, which keeps every event) removes them; `view.changed` is one of its
prunable types (`queue-retention.ts:116`).

SSE delivery surfaces include the following. The daemon has **13**
`streamSSE(` call sites across **11** files in `packages/daemon/src/routes/`
(`git grep -o 'streamSSE(' -- packages/daemon/src/routes | wc -l`;
`git grep -l 'streamSSE(' -- packages/daemon/src/routes | wc -l`).

- `GET /api/events` — global stream of the stored events (`server.ts:992`
  `app.route("/api/events", eventsRoute)`), except `transport.delivery_evidence`,
  `transport.prompt_observation` and `queue.answer_conversation_stopped`, which it never carries (`routes/events.ts:13`); `?rigId=` keeps one rig's,
  and `?types=` keeps listed types or `prefix.` families.
  Transient events (`view.changed`, `queue.answer_conversation_changed`) are not stored, so they appear here
  neither live nor in a replay. Each event's SSE `id` is its `seq`. Before going live, a connection replays
  stored events, read and written 500 at a time (`routes/events.ts`):
  - with a `Last-Event-ID` header (an `EventSource` sends it when it
    reconnects), every event after that `seq`, whatever `replay` says, unless that `seq` is past the newest
    stored event (an older database after a restore): then it is treated as a fresh connection;
  - otherwise `?replay=<n>`: the newest `n` events (of the rig, with
    `rigId`); `replay=0` starts from now; `replay=all`, no `replay`, a
    count past the log's size, or any other value, replays the whole log.

  Either way the replay ends at the newest event stored as the connection
  subscribes; the events stored meanwhile were buffered and follow it, each
  once and in order, before the stream goes live.
- `GET /api/views/sse` (alias `/api/views/watch`) and
  `GET /api/views/:viewName/sse` — `view.changed`, live only (`routes/views.ts`).
  An event's `id` there is the `seq` of the stored event that caused it, so it
  repeats across the views one change touches; it is not a replay cursor.
- `GET /api/stream/watch` — new stream items (`routes/stream.ts:231`).
- `GET /api/queue/watch` — queue/inbox coordination events
  (`routes/queue.ts:3628`, with a `/sse` alias at `:3629`).
- The chat SSE stream `GET /api/rigs/:rigId/chat/watch` delivers
  `chat.message` for one rig (`routes/chat.ts:91`, mounted at `server.ts:1056`;
  rig-scoped; see compat note 6).
- The other SSE routes are activity events, the apps events stream (`GET /api/apps/v1/events`,
  `routes/core-app.ts:67`) and the watch or `sse` routes for
  mission control, projects, views, watchdog and workflow; list them with
  `git grep -n 'streamSSE(' -- packages/daemon/src/routes`.

### Telemetry read surface

`/api/telemetry` (`server.ts:1107`; `routes/telemetry.ts`) is a read-only,
paged view over the event log and queue history, built by
`readTelemetryPage()` in `packages/daemon/src/domain/finite-telemetry.ts`. It
serves three streams: `GET /api/telemetry/v1/events`, `/v1/queue-transitions`
(active and archived transitions) and `/v1/nodes/:nodeId/tenures` (a node's
occupant tenures). Each page is one read with no writes or subscription,
bounded at 128 rows and 128 KiB (`TELEMETRY_LIMITS`), and resumed with a
cursor. Rows carry metadata only, never event payloads, notes or bodies, and
the response names gaps in the history it could not vouch for (for example a
daemon restart boundary or rows before the retained floor) instead of
presenting a partial history as complete. The page records the source host and
the daemon's boot epoch. Bad input returns `400 telemetry_invalid_request`; a
failed read returns `503 telemetry_read_unavailable`. The same route also
serves the usage series behind `rig usage` (`/usage/series`, `/usage/top`, `/usage/cost`).
`rig telemetry events|transitions|tenures`
(`packages/cli/src/commands/telemetry.ts`) prints one bounded page.

## 3. Remaining compatibility notes

Intentional limits that still describe the shipped system:

1. Remote `agent_ref` imports remain unsupported (see §1 remote import
   constraints).
2. Startup actions remain intentionally constrained (`slash_command`,
   `send_text`, `startup_proof`).
3. Legacy compatibility seams still ship for pre-reboot data and v1
   artifacts.
4. `rig ask` gathers context only — does not call an external LLM — unless
   `--wake` is passed (rule 22).
5. `rig ask` transcript search prefers `rg`, falls back to `grep -E`
   (`history-query.ts:256`, `:271`); quality/perf varies by backend.
6. Chat is rig-scoped only — no cross-rig channels or DMs.
7. `--verify` on `rig send` reports what the pane shows, not agent
   acknowledgement. By default it compares the message (whole for a
   header-carrying send, the first 40 characters for a raw one) in captures
   before and after the send, leaving out the current input box; with
   `transport.verify_input_box` on, Claude Code and Codex sends are verified
   only for a seat proven idle before the paste and on input-box evidence; a
   busy or unknown seat reads unconfirmed (`transport-and-transcripts.md` §3
   step 5).
   When it cannot confirm, it reports `rendered-unconfirmed`, not a failure.
8. Terminal node readiness is shell-ready only — no service health probes.
9. Managed-app service surfaces are descriptive only — OpenRig does not
   auto-inject service URLs/tokens into agent prompts beyond authored
   startup/context files.
10. Specialist delegation is conventional, not automatic — addressed by
    session name or normal communication surfaces.

## 4. Cross-references

Under the modular as-built, this module owns the invariants and event shape;
`../codemap.md` is the navigation index for file-by-file structure.

## See also

- `daemon-core.md` — wiring, DB, migrations, startup.
- `coordination-primitive.md` — queue/stream/inbox/outbox events.
- `workflow-runtime.md` — `workflow.*` events.
- `mission-control.md` — `mission_control.*` events.
- Source roots: `packages/daemon/src/domain/types.ts` (RigEvent union),
  `packages/daemon/src/domain/event-bus.ts` (emit/persist),
  `packages/daemon/src/routes/{stream,queue}.ts` (SSE watch),
  `packages/daemon/src/server.ts` (`/api/events`).
