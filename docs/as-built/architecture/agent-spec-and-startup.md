---
kind: as-built
title: Agent/Rig Spec, Resolution, Startup, Identity
status: active
topics: [specification-and-bundles, agent-runtime]
domains: [engineering-advisor, operating-advisor]
applies-when: |
  Need to know the canonical AgentSpec/RigSpec/pod-aware reboot types, how
  profile resolution and additive startup layering work, the StartupOrchestrator
  pre-launch-vs-interactive delivery split, or how whoami/materialize/bind/adopt
  resolve and preserve identity.
siblings: [daemon-core.md, adapters-and-runtimes.md, lifecycle-snapshot-restore.md, packaging-bootstrap-bundles.md]
prerequisite-reads: [../README.md, daemon-core.md]
last-verified-against-source: e8f0ab340db773392ec8be75b072d1c0f3068a50
last-updated: 2026-10-08
---

# Agent/Rig Spec, Resolution, Startup, Identity

How the daemon turns authored YAML specs into a resolved, projected, launched,
and identity-addressable topology. The spec-and-startup contract: parse →
resolve → project → deliver pre-launch files → persist replay context → launch
→ wait → deliver post-launch files.

> Verified against source at main `e8f0ab340db773392ec8be75b072d1c0f3068a50`. `domain/…` and `routes/…` paths
> are under `packages/daemon/src/`; a bare file name such as
> `rigspec-schema.ts:119` is in `packages/daemon/src/domain/`. Each count sits
> beside the command that produces it; run the command from the repository
> root to refresh it.

## 1. Canonical spec and topology types

- **AgentSpec** (`types.ts:1410`) — parsed from `agent.yaml`
  (`agent-resolver.ts:176`). Owns imports, defaults, startup, resources,
  profiles, and an optional `wraps` (a wrapper spec). Canonical parse/normalize/validate is `domain/agent-manifest.ts`.
- **RigSpec** (`types.ts:1700`) — canonical pod-aware rig topology. Uses
  `version: "0.2"` and `pods[]`; owns cross-pod `edges[]`, rig-level startup
  overlays, and `cultureFile`, plus the optional `summary`, `permissionPolicy`,
  `nonInterruptive`, `managedBlocks`, `docs`, `services`, `workspace`, `env`,
  `defaultOnboardingPack`, `seatSlice` and `watchdogs` fields.
  An authored `non_interruptive` must be a boolean (`rigspec-schema.ts:204`) and
  sets the rig's saved non-interruptive choice at instantiation unless an
  explicit launch option is given (`rigspec-instantiator.ts:1743`).

  `version` is the spec-schema version, not the package version. It is not a
  code constant: `RigSpecSchema.validate` requires only a non-empty string
  (`rigspec-schema.ts:144`) and `RigSpecSchema.normalize` carries the authored
  value through (`rigspec-schema.ts:298`). `"0.2"` is the canonical authored
  value, and the pod-aware exporter writes it (`rigspec-exporter.ts:519`).

- **RigServicesSpec** (`types.ts:1779`) — optional `services` block on a
  pod-aware RigSpec. Shipped kind is Compose-backed env management
  (`kind: "compose"`) with `composeFile`, `projectName?`, `profiles?`,
  `downPolicy?`, `waitFor?`, `surfaces?`, `checkpoints?`.
- **RigSpecPod** (`types.ts:1651`) — pod-local bounded context with
  `members[]`, pod-local `edges[]`, pod startup, optional continuity policy.
- **RigSpecPodMember** (`types.ts:1559`) — member-level runtime/startup
  surface: `agentRef`, `profile`, `runtime`, `model?`, `effort?`, `cwd`, `restorePolicy?`,
  member startup overlays (`startup?`), plus `label?`, `codexConfigProfile?`,
  `role?`, `permissionPolicy?`, `compactionStrategy?`, `mechanic?`,
  `sessionSource?` and `starterRef?`.
- **Pod** (`types.ts:12`) — persisted DB entity for a pod.
- **ContinuityState** (`types.ts:22`) — persisted live continuity row keyed by
  `podId + nodeId` (`PRIMARY KEY (pod_id, node_id)`,
  `packages/daemon/src/db/migrations/014_agentspec_reboot.ts:24`).

## 2. Execution and projection types

The member's optional `claude_mcp: none` is normalized as `claudeMcp` and
persisted independently in `nodes.claude_mcp` (migration 142). The
expansion HTTP route preserves both `claude_mcp` and `claudeMcp`, including
invalid values for the canonical validator to reject. An authored relaunch
updates the seat choice after launch eligibility and startup-source resolution;
an already-bound seat or a failed tmux launch keeps its prior value. Export
describes the current runtime; a dormant choice on another runtime is omitted
and must be restored in the Claude declaration when rebuilding from that export.
The YAML export route names those agents in the existing `# Not carried:` report;
the JSON export is unchanged. `rigspec-routes.test.ts` covers both pod-aware and
legacy exports, omission controls and successful JSON export.

The shared `StartupOrchestrator` reads the current seat record, so both an authored start
and saved-context restore pass the choice to Claude. Legacy resume and handover
successors read it separately; a runtime-switch successor reads it only when
the target is Claude. `claude-mcp.ts` builds the strict empty-server arguments
for the adapters, shutdown resume probes and displayed recovery commands,
including the conversation picker. Shutdown skips a probe with an unreadable
saved choice and keeps the resume token without adding a shutdown refusal.
The native lineage selectors recognize these exact
arguments without treating JSON contents as session options. Invalid stored
values refuse launch. With no choice, the adapters add no MCP arguments.

`claude-mcp-lifecycle.test.ts` exercises real schema/storage, export, snapshot
and restore with simulated tmux/provider processes. `claude-mcp-launch.test.ts`
executes managed and unmanaged shell commands against a private argv-printing
fake, including fresh/resume/fork and legacy resume. These tests verify command
plumbing and identity handling; they do not claim live provider enforcement.

Restore/snapshot types are detailed in `lifecycle-snapshot-restore.md`; the
spec/projection types live here.

- **ResolvedNodeConfig** (`profile-resolver.ts:46`) — output of profile
  resolution. Carries effective runtime/model/effort/cwd, narrowed restore policy,
  selected resources, layered startup block, resolved spec identity, and the
  resolved compaction strategy, continuity mechanic, lifecycle, activity and
  skill loadout.
- **ProjectionPlan** (`projection-planner.ts:57`) — runtime projection plan for
  a node: runtime, cwd, projection entries, startup block, diagnostics,
  conflict/no-op classifications.
- **RuntimeAdapter** (`runtime-adapter.ts:301`) — the five-method contract
  (adapter detail in `adapters-and-runtimes.md`): `listInstalled(binding)`
  (`runtime-adapter.ts:335`), `project(plan, binding)` (`:338`),
  `deliverStartup(files, binding, sendInteractiveText?)` (`:345`),
  `launchHarness(binding, opts)` (`:355`), `checkReady(binding, options?)` (`:381`).
  The interface also declares optional properties (`environment`,
  `claudeManagedLaunch` `:307`, `runtime`) and 11 optional methods, among them
  `skillTargetPath?` (`:317`), `preflightLaunch?`, `guidanceFileFor?`,
  `refreshRuntimeFragments?` and `verifyRecovery?`. Required methods:
  **5**
  (`sed -n '/^export interface RuntimeAdapter /,/^}/p' packages/daemon/src/domain/runtime-adapter.ts | grep -c -E '^  [a-zA-Z]+\('`).
- **HarnessLaunchResult** (`runtime-adapter.ts:172`) — returned by
  `launchHarness`: either `{ ok: true, resumeToken?, resumeType?,
  appliedLaunch? }` or `{ ok: false, error, recovery?, evidence? }`, where
  `recovery` is `"retry_fresh"` or `"attention_required"` (`:168`).
- **StartupOrchestrator** (`startup-orchestrator.ts:378`) — drives the full
  startup sequence (§4 below).

## 3. Parsing, validation, resolution pipeline

All of the files below are under `packages/daemon/src/domain/`, and none of
them imports Hono: **0**
(`git grep -l '"hono' -- packages/daemon/src/domain/{agent-manifest,rigspec-schema,rigspec-codec,startup-validation,path-safety,spec-validation-service,spec-review-service,agent-resolver,agent-preflight,profile-resolver,startup-resolver,projection-planner}.ts | wc -l`).

**Parse / validate:**

- `agent-manifest.ts` — canonical AgentSpec parse/normalize/validate.
- `rigspec-schema.ts` — dual-format RigSpec validation.
- `rigspec-codec.ts` — dual-format YAML codec.
- `startup-validation.ts` — shared startup-block validation.
- `path-safety.ts` — shared relative-path safety checks.
- `spec-validation-service.ts` — pure raw-YAML validation helpers.
- `spec-review-service.ts` — daemon-owned structured review model for
  RigSpec/AgentSpec YAML, incl. topology preview, provenance state, managed-app
  services metadata (`waitFor`, `surfaces`, `composePreview`).

**Resolve:**

- `agent-resolver.ts` — resolves `agent_ref`, imports, collision metadata.
- `agent-preflight.ts` — single-agent resolution/preflight.
- `profile-resolver.ts` — applies defaults, profile uses, resource selection,
  startup layering, restore-policy narrowing.
- `startup-resolver.ts` — additive startup layering.
- `projection-planner.ts` — runtime resource projection planning.

### Profile resolution during launch

Preflight already resolves profiles in `profile-resolution-worker.ts`. Previously,
the pod-aware apply path, materialized-member launch and first-start retry called
the synchronous resolver again on the daemon's request thread. A fallback skill
scan or managed-catalog inspection could therefore delay every other request even
after preflight had finished ([#1653](https://github.com/mvschwarz/openrig/issues/1653)).
Those three launch paths now await the same resolver in a worker before projecting
resources or starting the member. Configuration precedence and launch order still
come from the existing resolver and instantiator.

An apply operation reuses one lazy worker across its members and terminates it on
success or failure. Unlike preflight, launch supplies no `scanScope`: each member
reads current files, including changes made by an earlier member's startup.
Standalone member launches and first-start retries use a short-lived worker for
their resolution. This adds worker startup and context-copy costs; it does not
reuse the preflight result or cache configuration between requests. The helper's
existing synchronous fallback for a deleted process working directory remains.

Worker errors become configuration-failure results. Apply can then follow the
existing all-members-failed cleanup, including service rollback and restoration
of replaced generations. Materialized launches report a failed member, and
first-start retries refuse before writing retained state.

`profile-resolution-worker.test.ts` holds a real fallback scan open with a FIFO,
requires an HTTP health response while that FIFO is still blocked, then checks
that the selected skill reaches projection. It covers all three launch paths and
a skill edit between members. These fixtures use SQLite and the real instantiator
with a simulated runtime; they do not establish native provider behavior or
responsiveness during other synchronous parts of startup.

## 4. Startup orchestration (the spec-startup contract)

`StartupOrchestrator.startNode` (`startup-orchestrator.ts:513`, a thin wrapper
over `startNodeWithWarnings`, `:524`) drives, in source order: apply the seat's
permission selection and the rig's non-interruptive setting to the binding
(`NativePermissionStore.apply`, `:555`; `:576`) → mark pending (`:639`) and
select the startup proof (`:643`) → project resources (`:715`) → deliver
pre-launch files (`:770`) → persist startup context (`:845`) → launch harness,
recording any resume token (`:933`, `:1002`) → wait for ready (`:1147`) → deliver
the session identity prompt and interactive files (`:1250`, `:1302`) → execute
`after_files` then the remaining `after_ready` actions (`:1327`, `:1334`; see
the resume preload below) → check readiness
again and, for a Claude resume, that the launched session agrees with the
requested token (`:1361`–`1405`) → mark ready (`:1471`). The class doc comment
(`startup-orchestrator.ts:358`–`377`) lists ten steps; the code persists the
startup context before the harness launch.

**Pre-launch vs interactive delivery split** — the load-bearing seam:

- Pre-launch (filesystem, before harness boot): `guidance_merge`,
  `skill_install` (`startup-orchestrator.ts:364` — "Deliver pre-launch files
  (guidance_merge, skill_install → filesystem)"; delivered at `:770`). Any
  file that is not `send_text` is delivered here.
- Post-launch (TUI, after harness is ready): `send_text`
  (`startup-orchestrator.ts:368`; held for post-launch and delivered after
  readiness at `:1302`). Rebuild artifacts are put in front of these files.
- **Fresh launch:** the builtin `session_identity` action
  (`rigspec-instantiator.ts:3782`) is sent as one turn with the `send_text` files
  folded behind it in declared order: the first always, later ones while the input
  stays under 48 KiB (`TYPED_FIRST_INPUT_FOLD_BUDGET_BYTES`,
  `startup-orchestrator.ts:71`). A file that doesn't fit, and every file after it, is
  typed afterwards (`deliverInitialSessionPrompt`, `startup-orchestrator.ts:1781`).
- **Resume, fork or rebuild:** applicable `after_ready` `send_text` actions are
  sent ahead of the first `send_text` file as one turn.

The orchestrator persists replay context for future restores (consumed by
`lifecycle-snapshot-restore.md`): the projection entries, resolved startup
files, startup actions and runtime go to `node_startup_context`
(`startup-orchestrator.ts:845`), and a resume token returned by the launch is
written to the session row (`updateResumeToken`, `:1002`).

**Checked startup text (Claude Code).** Interactive text for a Claude seat goes
through `sendInteractiveText` (`:1991`): paste, wait 200 ms, press Enter, wait
200 ms, then read 200 lines of the pane. `inspectStartupStagedText`
(`startup-submission-evidence.ts:130`) classifies the composer as clear, staged
or unverified. While the composer shows Claude's own collapsed-paste label for
this text (`startupOwnCollapsedPaste`, `:152`), `settleOwnStartupPaste`
(`startup-submission-evidence.ts:210`) looks again, up to 25 times
(`STARTUP_SUBMIT_SETTLE_LOOKS`, `:173`) 200 ms apart, without pressing anything.
Text still staged gets up to two guarded Enter-only retries
(`STARTUP_SUBMIT_RETRIES`, `startup-submission-evidence.ts:176`;
`startup-orchestrator.ts:2164–2194`), and then a "press Enter in that pane" warning
(`:2196`). An
unverified or staged result is a warning, never a startup failure, and is
reported in a `submission` block on `node.startup_ready` and on the result.

**Startup proof.** A seat can be `ready` without being oriented.
`resolveStartupProof` (`startup-resolver.ts:81`) selects the last applicable
authored `startup_proof` action; the default is none. For a fresh launch on a
non-terminal runtime in `authenticated` mode, the orchestrator issues a
challenge after readiness (`issueStartupChallenge`, `startup-proof.ts:91`),
recorded as `node.startup_challenged` with a hash of the resolved startup files.
The expected answer is derived from the challenge and that hash
(`computeExpectedAnswer`, `:53`) and is never stored. The challenge text is
appended to the identity prompt, or sent on its own when there is no identity
action (`startup-orchestrator.ts:1318–1321`). On Claude, a short proof instruction
line (`STARTUP_PROOF_INSTRUCTION_LINE`, `startup-proof.ts:63`) is sent only
after the startup prompt was confirmed submitted (`sendProofInstruction`,
`startup-orchestrator.ts:1853`). The seat answers with
`rig startup-proof submit --challenge-id … --answer …`
(`packages/cli/src/commands/startup-proof.ts:115`), which posts to the activity
hook route (`routes/activity.ts:954`); `verifyStartupProof`
(`startup-proof.ts:134`) records `node.startup_proof_verified` or
`node.startup_proof_rejected`. Orientation status is derived from those events
(`startup-proof.ts:278`), never from `startup_status`. Other fresh launches (no
proof selected, or a terminal runtime) record `node.startup_proof_skipped`
(`startup-orchestrator.ts:1124`); resume, fork and rebuild keep the existing proof
history.

**Pending startup context and `rig seat continue`.** When a fresh launch stops at
a native prompt before its context is delivered, `fail()` (`:1545`) marks the
failure `freshContextPending` and adds "run: rig seat continue <session>". A
Codex fork whose own id isn't verified at launch, or whose readiness times out,
ends `attention_required` with `forkContextPending` (its parent token) instead:
the role waits, and nothing is saved for an unverified child.
`canContinueStartup` (`:1497`, using `readPendingStartupContext`, `:97`) allows
continuation only while that failure is the occupant's latest startup event.
`continueStartup` (`seat-lifecycle-service.ts:1831`) re-checks the binding,
pane and runtime, then runs startup again on the same conversation without
relaunching the harness. A fork continuation first re-verifies the child with
`captureForkIdentity` (`codex-runtime-adapter.ts:2534`; `startup-orchestrator.ts:1191`)
and needs the exact pending event it started from; a fresh continuation keeps
the plain "still pending" check. It is reached by `rig seat continue`,
`POST /api/seat/continue/:seatRef` and the per-seat startup route's `continue`
action (`routes/startup.ts:753`).

**Startup layering is additive and ordered** (`resolveStartup`,
`startup-resolver.ts:15`–`22`): (1) agent base, (2) profile, (3) rig culture
file, (4) rig startup, (5) pod startup, (6) member startup, (7) operator debug
append. Files and actions are concatenated in that order with no
deduplication (`startup-resolver.ts:24`). This is the spec-startup contract's
invariant; the cross-cutting architecture rules are collected in
`architecture-rules-and-event-system.md`.

The launch path takes only the actions from `resolveStartup`. It builds the
startup *file* chain itself (`buildResolvedStartupFiles`,
`rigspec-instantiator.ts:3638`), in this order: agent base, profile, the shipped
`CULTURE-default.md` floor (`:378`), the rig `culture_file`, rig, pod, member,
the shipped `openrig-start.md` (`:3688`), `openrig-context-entry.md` (`:3700`)
for every seat, and, for fresh launches when enabled,
the onboarding files (`:3708`). Managed-block guidance is deduplicated, and a
`starter_ref` layer is put in front when a member names one (`:3275`).

**Startup action constraints** (`startup-validation.ts`): startup entries must
be files (`:32`); no shell startup actions (`:68`); action types are
`slash_command`, `send_text` and `startup_proof` (`:7`), and a `startup_proof`
action must be idempotent with a value of `authenticated` or `none` (`:76–81`);
non-idempotent actions must not apply on restore (`:103`). Retrying a failed
startup is handled as a restore, which is why the orchestrator skips
non-idempotent actions on restore (`startup-orchestrator.ts:1670`,
"retry-as-restore safety"). The exception is
`PodRigInstantiator.retryFirstStart` (`rigspec-instantiator.ts:1477`), which
re-runs a first start that failed at projection, before any harness launch.

**Remote import constraints**: `agent_ref` and AgentSpec imports accept
`local:<relative path>` and `path:<absolute path>` only
(`rigspec-schema.ts:64`, `agent-manifest.ts:41`); a terminal member uses the
`builtin:terminal` sentinel (`rigspec-schema.ts:694`). Remote `agent_ref`
sources remain unsupported: RigSpec validation rejects them
(`rigspec-schema.ts:736`), `rigPreflight` runs that validation
(`rigspec-preflight.ts:340`), and the resolver refuses a remote import again
(`agent-resolver.ts:228`).

## 5. Instantiation, preflight, export

- `runtime-adapter.ts` — adapter contract + bridge types.
- `rigspec-preflight.ts` — dual-stack legacy preflight (`RigSpecPreflight`,
  `rigspec-preflight.ts:38`) plus rebooted `rigPreflight(...)` (`:331`).
- `rigspec-instantiator.ts` — dual-stack `RigInstantiator`
  (`rigspec-instantiator.ts:48`) plus `PodRigInstantiator` (`:546`).
- `rigspec-exporter.ts` — dual-format live rig export to YAML/JSON.
- `pod-repository.ts` — pod CRUD plus live continuity-state CRUD.

`routes/rigspec.ts` is the dual-format seam; a parsed spec with a `pods` array
takes the pod-aware path (`routes/rigspec.ts:136`): validate
(pod-aware → `RigSpecSchema.validate`; legacy → `LegacyRigSpecSchema.validate`),
preflight (`rigPreflight({ rigSpecYaml, rigRoot, … })` vs
`RigSpecPreflight.check(spec)`), import
(`podInstantiator.instantiate(yaml, rigRoot, …)` vs
`RigInstantiator.instantiate(spec)`), export (pod-aware exports canonical
`version: "0.2"` RigSpec; legacy exports flat-node `schemaVersion: 1`,
`rigspec-exporter.ts:308`).

The import validation route delegates to `validateRigSpecImport`
(`routes/rigspec.ts:286–294`, `spec-validation-service.ts:10–22`). The same
helper powers local `rig spec validate` without contacting the daemon
(`packages/cli/src/commands/rig.ts:232–235`); it selects the pod-aware or legacy
validator and distinguishes YAML parse failures from validator exceptions.

## 6. Identity: whoami, materialize, bind, adopt

**Whoami resolution** — the daemon owns the truth surface through
`/api/whoami` (`routes/whoami.ts`); tmux metadata is an adopted-session
anchor, not sovereign truth. `whoami-service.ts:12` declares
`resolvedBy: "node_id" | "session_name"`. The route requires `nodeId` or
`sessionName` (`routes/whoami.ts:19`–`23`). The CLI resolves identity
(`packages/cli/src/commands/whoami.ts:212`–`218`) in this order: explicit
`--node-id` → explicit `--session` → env vars (`OPENRIG_NODE_ID` /
`OPENRIG_SESSION_NAME`, or the legacy `RIGGED_NODE_ID` /
`RIGGED_SESSION_NAME`, `whoami.ts:228–229`) → tmux metadata → raw tmux
session-name fallback.

- Managed sessions prefer projected `OPENRIG_NODE_ID` /
  `OPENRIG_SESSION_NAME`, set when the tmux session is created
  (`node-launcher.ts:268`–`269`).
- Adopted sessions use tmux-owned metadata written at bind time.

  The tmux metadata keys use the `@rigged_` prefix:
  `ClaimService.setRiggedMetadata` writes `@rigged_node_id` /
  `@rigged_session_name` / `@rigged_rig_id` / `@rigged_rig_name` /
  `@rigged_logical_id` (`claim-service.ts:229`–`233`), called from `bind`,
  `reconcileSession` and `createAndBindToPod`;
  `RigLifecycleService.unclaimSession` clears the same five keys
  (`rig-lifecycle-service.ts:266`–`270`); and `rig whoami` reads
  `@rigged_node_id` and `@rigged_session_name`
  (`packages/cli/src/commands/whoami.ts:243`, `:249`). MCP tool names use a
  different prefix, `rig_*` (`packages/cli/src/mcp-server.ts`).

**Materialize / bind / adopt**: `POST /api/rigs/import/materialize`
(`routes/rigspec.ts:240`) creates a pod-aware topology without launching
sessions and refuses a legacy spec (`routes/rigspec.ts:256`);
`POST /api/discovery/:id/bind` (`routes/discovery.ts:77`) attaches a
discovered live session to an existing logical node (`logicalId`), or creates
a member in a pod (`podNamespace` + `memberName`) and binds it;
`POST /api/discovery/:id/adopt` (`routes/discovery.ts:140`) is the composite
route (bind to existing node, or create a new member in a target pod and bind
immediately). On the CLI, `rig bind` calls the bind route
(`packages/cli/src/commands/bind.ts:56`), and `rig adopt` materializes the
topology and then calls the bind route for each session
(`packages/cli/src/commands/adopt.ts:163`, `:212`). Authored pod namespace is
preserved through adoption so logical ids stay `${podNamespace}.${memberName}`
(`claim-service.ts:827`). Adopted-session parity is tmux-metadata parity, not
fake env-var parity.

## 7. Specialist rosters

A roster is an authored list of recommended specialist seats, kept outside the
specs. `rig roster list`, `show <id>` and `find <query>`
(`packages/cli/src/commands/roster.ts`) read version-1 roster JSON files from
`<workspace.root>/rosters/` (or `--folder`); they are read-only and need no
daemon route. Each roster names a purpose and a curator, and each member names
a seat, host, capabilities, engagement, `use_when` and `why`. `show` and
`find` add current observations of each member by matching host and seat
against `rig ps --nodes`, read from the configured daemon and again across
registered hosts, and report a gap rather than guessing when no node matches. A roster is a
recommendation, not an assignment or an authority. It is unrelated to the
topology roster a snapshot records (see `lifecycle-snapshot-restore.md`).

## See also

- `daemon-core.md` — createDaemon wiring; the migration/route surface.
- `adapters-and-runtimes.md` — the five-method RuntimeAdapter contract detail.
- `lifecycle-snapshot-restore.md` — snapshot/restore consumes persisted replay
  context.
- `architecture-rules-and-event-system.md` — the cross-cutting architecture
  rules.
- Source roots: `packages/daemon/src/domain/{agent-manifest,rigspec-schema,
  profile-resolver,startup-orchestrator,whoami-service,claim-service}.ts`,
  `packages/daemon/src/routes/{rigspec,whoami}.ts`.
