---
kind: as-built
title: Daemon Core — Wiring, DB, Migrations, Startup
status: active
topics: [runtime-control, observability]
domains: [engineering-advisor, operating-advisor]
applies-when: |
  Need to know how the daemon boots, how createDaemon wires the dependency
  graph, the SQLite schema/migration set, or the route-mount surface.
siblings: [coordination-primitive.md, agent-spec-and-startup.md, lifecycle-snapshot-restore.md]
prerequisite-reads: [../README.md]
last-verified-against-source: e3172a4d1bce3599dba6d0d054204818b94a617a
last-updated: 2026-12-24
---

# Daemon Core — Wiring, DB, Migrations, Startup

OpenRig is a local control plane for multi-agent coding topologies. The daemon
(`@openrig/daemon`) is the framework-free SQLite-backed core that the CLI
(`@openrig/cli`), the terminal UI (`@openrig/tui`), the web UI (`@openrig/ui`)
and the MCP server all sit on top of.

> Verified against source at main `e3172a4d1bce3599dba6d0d054204818b94a617a`. Each count below sits beside the
> command that produces it; run the command from the repository root to refresh
> it.

## 1. System overview

For what OpenRig is and how its packages fit together, read `ARCHITECTURE.md` at
the repository root. This module covers the daemon's own wiring.

### Source footprint at `e3172a4d1bce3599dba6d0d054204818b94a617a`

The footprint counts use non-test TypeScript files under each package's `src/`
(tests live in separate `packages/*/test/` directories):
`find <dir> -type f \( -name '*.ts' -o -name '*.tsx' \) ! -name '*.test.*' | wc -l`.

| Metric | Count | Directory or command |
|---|---|---|
| All packages | **1938** | `packages/*/src` |
| Daemon | **1282** (**794** under `domain/`, **66** under `adapters/`) | `packages/daemon/src`, `…/src/domain`, `…/src/adapters` |
| CLI | **253** | `packages/cli/src` |
| Web UI | **312** | `packages/ui/src` |
| TUI | **80** | `packages/tui/src` |
| Database migrations | **264** (`001_core_schema.ts` … `239_queue_item_close_evidence.ts`; some numbers unused, some shared by several files) | `git ls-files packages/daemon/src/db/migrations \| wc -l` |
| Files in `routes/` | **81**, of which **74** create a Hono router | `git ls-files packages/daemon/src/routes \| wc -l`; `git grep -l 'new Hono' -- packages/daemon/src/routes \| wc -l` |
| `app.route(...)` mounts in `server.ts` | **79** (78 in `createApp`, 1 in `createGuestActivityApp`) | `grep -c 'app.route(' packages/daemon/src/server.ts` |
| Top-level `rig` commands | **96** | `grep -c 'program.addCommand(' packages/cli/src/index.ts` |
| MCP tools | **44**, all named `rig_*` | `grep -c 'server.registerTool(' packages/cli/src/mcp-server.ts` |
| Runtime adapter classes | **7**: Claude Code, Codex, community harness, Oh My Pi TUI, Pi, Stub, Terminal | `git grep -l 'implements RuntimeAdapter' packages/daemon/src \| wc -l` |

`OmpRuntimeAdapter` (Oh My Pi) extends `PiRuntimeAdapter`, so the daemon wires
seven built-in runtime keys — `claude-code`, `codex`, `pi`, `omp`, `omp-tui`, `stub`, `terminal`
(`startup.ts:1755`–`1764`); `withCommunityHarnessResolver` supplies an adapter for each installed
community harness preset (`adapters/community-harness-runtime-adapter.ts:420`).

### The stack

```text
CLI (96 top-level commands) / TUI / web UI / MCP (44 tools)
      |
      v
Hono daemon routes (79 app.route() mounts + direct handlers for /healthz,
                    spec export, unknown /api paths and the static UI)
      |
      +-- rigspec routes (pod-aware and legacy spec formats)
      +-- env routes (status / logs / down)
      +-- transport routes (send / capture / broadcast)
      +-- transcript routes (tail / grep)
      +-- ask routes (context evidence)
      +-- chat routes (durable rig messaging + SSE)
      +-- spec review / spec library routes
      +-- whoami identity route
      +-- coordination routes (stream / queue / workflow / mission control)
      |
      v
Framework-free domain services (794 files under packages/daemon/src/domain)
      |
      +-- SQLite state (264 migrations)
      +-- tmux / cmux / resume adapters
      +-- runtime adapters (Claude Code / Codex / Pi / Oh My Pi / Oh My Pi TUI / Stub / Terminal / community harnesses)
      +-- rig environment services (compose adapter, service readiness, orchestrator)
      +-- transport / transcript / chat / ask layers
      +-- whoami identity service (including context usage)
```

The core product loop: `down (auto-snapshot) → up <rig-name> (auto-restore) →
handoff → inspect/attach → work → repeat`.

## 2. Database schema

The migrations live in `packages/daemon/src/db/migrations/` (264 files,
`001_core_schema.ts` … `239_queue_item_close_evidence.ts`; some numbers are unused and some are shared by several files).
`ALL_MIGRATIONS` (`packages/daemon/src/db/all-migrations.ts`) is every file there, found when the module loads, and `createDaemon`
applies them with `migrate(db, ALL_MIGRATIONS)` (`startup.ts:422`). `migrate.ts`
sorts them by name (`:58`) and records each applied name in `schema_migrations`
(`:38`).

### Core state tables

`rigs` (topology container, `001_core_schema.ts:7`), `nodes` (logical node
identity, `:17`) and `edges` (logical topology relationships, `:30`); then
`bindings` (physical tmux/cmux surface attachment) and `sessions` (live
execution state) in `002_bindings_sessions.ts`, `events` (append-only event log)
in `003_events.ts`, `snapshots` (serialized rig state) in `004_snapshots.ts`, and
`checkpoints` (per-node recovery state) in `005_checkpoints.ts`.

### Pod-aware schema

- `014_agentspec_reboot.ts` — the pod-aware schema; adds the `pods` and
  `continuity_state` tables and pod-aware columns on `nodes`, `sessions` and
  `checkpoints`.
- `015_startup_context.ts` — persisted startup replay context for restore.
- `016_chat_messages.ts` — durable rig-scoped chat (SQLite-backed; transcripts
  remain filesystem-backed, written by bounded periodic `capture-pane` snapshots;
  see `transport-and-transcripts.md`).
- `017_pod_namespace.ts` — first-class authored pod namespace for export/adoption.
- `018_context_usage.ts` — per-node context-usage snapshots.
- `019_external_cli_attachment.ts` — binding-row extension for external CLI attach.
- `020_rig_services.ts` — rig-scoped environment record for service-backed rigs.
- `021_seat_handover_observability.ts`, `022_node_codex_config_profile.ts`.

### Coordination, workflow, mission control and workspace migrations

- `023_stream_items.ts` … `027_outbox_entries.ts` — the coordination tables
  (stream, queue, queue transitions, inbox, outbox; detail in
  `coordination-primitive.md`).
- `028_project_classifications.ts`, `029_classifier_leases.ts`,
  `030_views_custom.ts` — classifier and view tables.
- `031_watchdog_jobs.ts`, `032_watchdog_history.ts` — watchdog tables.
- `033_workflow_specs.ts`, `034_workflow_instances.ts`,
  `035_workflow_step_trails.ts` — workflow runtime tables (detail in
  `workflow-runtime.md`). `036_watchdog_policy_enum_extension.ts` runs no DDL (its
  SQL is a no-op `SELECT 1 WHERE 0`); it documents an enum extension.
- `037_mission_control_actions.ts` — the mission control audit table
  (`037_mission_control_actions.ts:58`; detail in `mission-control.md`).
- `038_workspace_primitive.ts`, `039_queue_target_repo.ts` — the typed workspace
  primitive.
- `040_workflow_specs_diagnostic.ts` — `ALTER TABLE workflow_specs ADD COLUMN`
  for parser/validator diagnostics (no new table).

Migrations from `041` on continue in the same directory, up to `239`; list them with
`git ls-files packages/daemon/src/db/migrations`. `095_rig_non_interruptive.ts` adds
`rigs.non_interruptive` (0 or 1, default 0), the saved per-rig choice behind
`rig up --non-interruptive`; `096_rig_install_root.ts` adds `rigs.install_root`, the rig's
bundle materialization folder (`rig-repository.ts:446`). `097_thread_part_map.ts`
adds `thread_part_map`, which maps each message OpenRig posts into an ask's Slack thread to
that ask and its seat.

The package, bootstrap and discovery tables remain: `packages`
(`008_packages.ts`), `package_installs` and `install_journal`
(`009_install_journal.ts`), `bootstrap_runs`, `bootstrap_actions` and
`runtime_verifications` (`011_bootstrap.ts`), and `discovered_sessions`
(`012_discovery.ts`).

## 3. Route-mount surface

`createApp(deps)` (`packages/daemon/src/server.ts:576`) mounts **78**
`app.route()` route groups (`server.ts:958`–`1131`) plus direct handlers:
`GET /healthz` (`:869`), `POST /api/studio/extensions/:kind/:id/disable` (`:959`), the
`GET /api/operations/capabilities`, `/api/team-operations/capabilities` and
`/api/member-connection/capabilities` reads (`:977`–`981`), `GET /api/rigs/:rigId/spec` (`handleExportYaml`,
`:997`), `GET /api/rigs/:rigId/spec.json` (`handleExportJson`, `:998`), a JSON
`404 not_found` for any other `/api/*` path (`:1136`), and the static/deep-link
`app.get("*")` catch-all (`:1146`).

`server.ts` has 79 `app.route(` lines (one is `createGuestActivityApp`'s, `:572`); `packages/daemon/src/routes/`
has 81 files, 74 of which create a Hono router.

Mount families include the rig, session and spec routes plus the coordination
routes (`/api/stream` `server.ts:1057`, `/api/queue` `:1058`, `/api/workflow`
`:1065`, `missionControlRoutes(...)` `:1072`), `/api/seat` (`:1054`, the seat
lifecycle verbs such as handover, launch, continue, stop and the typing guard),
`/api/startup` (`:1010`), `/api/terminal` (`:1094`), `/api/telemetry` (`:1107`),
`/api/health-summary` (`:1114`), `/api/rigs/:rigId/env` (`:1127`) and
`/api/restore-check` (`:1128`). List every mount with
`grep -n 'app.route(' packages/daemon/src/server.ts`.

Before the routes, `createApp` installs middleware in this order: the request-phase
observer (`:654`), JSON body-parse error tracking, which turns a malformed body into
`400 invalid_json` (`:656`), dependency injection, route timing, slow-operation
recording, mutation tracing, the reverse-channel context (when a reverse hub exists), the browser
boundary on `/api/*` (`:852`, Host and Origin checks; see
`OPENRIG_ALLOWED_HOSTS` and `OPENRIG_ALLOWED_ORIGINS`), and host read-through (`:867`).

`createAppWithWebSocket(deps)` (`server.ts:1232`) sets `enableNodeWebSocket` and
calls `createApp`, which registers the terminal WebSocket (`registerTerminalWs`,
`server.ts:1023`) whether or not the web UI is enabled: `ui.enabled` controls only
the web UI's pages and assets. The terminal route keeps its bearer check
(`terminalAuthMiddleware`) behind the `/api` browser boundary.

## 4. Startup sequence (`createDaemon`)

`createDaemon(opts?)` is `packages/daemon/src/startup.ts:399` (async, returns
`DaemonResult`). It returns `{ app, db, deps, contextMonitor, eventLoopMonitor, injectWebSocket,
closeWebSocketConnections, closeTerminalSessions, wakeRecovery, walCheckpointer, providerCredentialNames }`
(`startup.ts:3797`). In source order, it:

1. Opens SQLite and applies all 264 migrations (`migrate(db, ALL_MIGRATIONS)`,
   `startup.ts:422`).
2. Constructs the coordination stores early: `StreamStore` (`:469`),
   `QueueRepository` (`:631`) and `OutboxHandler` (`:657`).
3. Constructs `TranscriptStore` (`:902`) and the rig environment services
   `ComposeServicesAdapter` and `ServiceOrchestrator` (`:1186`–`1187`).
4. Constructs `StartupOrchestrator` (`:1393`) and the runtime adapters:
   `ClaudeCodeAdapter` (`:1438`), `CodexRuntimeAdapter` (`:1440`),
   `PiRuntimeAdapter` (`:1459`), `OmpRuntimeAdapter` (`:1460`), `OmpTuiRuntimeAdapter` (`:1461`) and
   `StubRuntimeAdapter` (`:1473`); the terminal adapter is created inline in the
   runtime adapter maps (`:1663`, `:1762`).
5. Constructs `PodRigInstantiator` (`:1656`), `PodBundleSourceResolver` (`:1721`)
   and `BootstrapOrchestrator` (`:1723`).
6. Constructs `ContextUsageStore` (`:1869`), `ResumeMetadataRefresher`
   (`:1955`), `SpecReviewService` (`:1986`) and `WhoamiService` (`:1989`).
7. Builds `AppDeps` (`const deps: AppDeps`, `:2036`). `SessionTransport`
   (`:2141`), `ChatRepository` (`:2193`), `InboxHandler` (`:2205`), `AskService`
   (`:2252`) and `SpecLibraryService` (`:2292`) are constructed inside that
   object literal. `InboxHandler` receives the same queue repository instance
   (`queueRepoInstance`) that serves `/api/queue`, so absorbed inbox items and the
   queue route write to one store.
8. Assigns later fields onto `deps` (among them the terminal service, `:2783`), constructs
   `ContextMonitor` (`:3619`), then assigns more (among them the request-phase observer, `:3700`,
   and the gateway subsystem, `:3744`).
9. Calls `createAppWithWebSocket(deps)` (`startup.ts:3760`) to mount the full
   route tree.

Node inventory is a set of functions (`getNodeInventory` and friends in
`domain/node-inventory.ts`), imported where needed rather than constructed at
startup.

The daemon entrypoint `packages/daemon/src/index.ts:475` calls
`createDaemon({ dbPath, bearerToken, terminalBearerToken, … })`.

## 5. Test files

A static count of tracked test files at `e3172a4d1bce3599dba6d0d054204818b94a617a` (no pass counts are claimed
here; CI runs the suites in `.github/workflows/tests.yml`): daemon **2010**,
CLI **516**, web UI **211**, TUI **147**
(`git ls-files 'packages/<package>/**/*.test.ts' 'packages/<package>/**/*.test.tsx' | wc -l`).

## See also

- `ARCHITECTURE.md` (repository root) — what OpenRig is and where to add things.
- `coordination-primitive.md` — the stream/queue/inbox/outbox coordination layer.
- `agent-spec-and-startup.md` — spec parsing/resolution/startup contract.
- `lifecycle-snapshot-restore.md` — snapshot/restore/continuity.
- Source roots: `packages/daemon/src/{startup.ts,server.ts,index.ts}`,
  `packages/daemon/src/db/{all-migrations.ts,migrate.ts}`,
  `packages/daemon/src/db/migrations/`, `packages/cli/src/index.ts`.
