---
kind: as-built
title: Content Layer — Plugins, Agent Images, Context Packs, Compaction Policy
status: active
topics: [extension-and-user-workspace, continuity, skill-management]
domains: [engineering-advisor, operating-advisor]
applies-when: |
  Locate plugin discovery and vendoring, context-pack addressing/composition,
  agent-image capture/fork/protection, or Claude guided-compaction behavior.
siblings: [packaging-bootstrap-bundles.md, agent-spec-and-startup.md]
prerequisite-reads: [../README.md, agent-spec-and-startup.md]
last-verified-against-source: e8f0ab340db773392ec8be75b072d1c0f3068a50
last-updated: 2026-11-12
---

# Content libraries and compaction

This module describes source at main commit
`e8f0ab340db773392ec8be75b072d1c0f3068a50`. Source paths below are repository-relative.
Context packs, plugins and agent images have filesystem-backed content and daemon-side
discovery. Their consumers can read database identity, mutate files, deliver messages or
launch sessions; the whole layer is not a read-only catalog.

## Context packs

`packages/daemon/src/domain/context-packs/context-pack-library-service.ts` implements
`ContextPackLibraryService`. A pack contains `manifest.yaml` and declared members.
Its path-like ref is the lookup identity, independently of the manifest name/version;
the entry ID is `context-pack:<ref>`.

### Discovery and mutation

Startup in `packages/daemon/src/startup.ts` configures the shipped context-pack root (when
it exists), the resolved `context.root` and its `system` root, followed by the
workspace-local `.openrig/context-packs` root. The workspace root is registered even before
it exists, so a folder created later is found by the next sync; it is left out only when it
is the same path as one of the other two. The library scans recursively, stops descending
when it finds a pack manifest, skips `.tmp-add-*` staging folders, and does not follow
directory symlinks.

The first configured root to encounter a physical pack owns that directory. For distinct
physical packs with the same ref, the later root wins. This distinction prevents overlapping
roots from giving the same physical pack a second address. Scan replaces the in-memory ref
index and reports malformed packs instead of indexing them.

`composeFromFiles()` creates a durable pack after validating its ref, destination and
sources. `removeByRef()` removes the selected pack directory and rescans, but refuses
shipped builtin packs. Library mutation and lookup share ref validation.

`packages/daemon/src/domain/context-packs/manifest-parser.ts` parses manifests.
Its supported file suffixes include Markdown/YAML/text and `.sh`, `.ts`, `.mjs`, `.cjs`,
`.py` helper assets. Those assets are served as text; pack assembly does not execute them.
The parser also validates atom metadata and named profiles.

### Assembly, addresses and profiles

These are separate projections:

| Operation | Source and behavior |
|---|---|
| Framed pack preview | `packages/daemon/src/domain/context-packs/bundle-assembler.ts`, `assembleBundle()`: pack/file headers, file metadata, token estimates and `missingFiles`. Missing members are reported and skipped; a failed read of a present member raises an error. |
| Plain file composition | The same file's `assemblePlainFiles()`: present files in declared order, separated by two newlines, without framing or trimming their bytes. |
| Addressed read | `packages/daemon/src/routes/context-packs.ts`, `/library/resolve-address`: longest matching pack-ref prefix, a declared file, then optional H2/H3 heading selection through `packages/daemon/src/domain/markdown-address.ts`. |
| Situation profile | `packages/daemon/src/domain/context-packs/profile-composer.ts`, `composeProfile()`: select atoms, close dependencies, order and resolve each piece. |
| Named profile | The same file's `composeNamedProfile()`: declared phases select atoms or supplied work/seat context, preserving phase IDs in the result. |

Situation composition selects fresh atoms for `fresh`, fresh plus handover atoms for
`handover`, and post-compaction plus handover atoms for `post-compaction`. Runtime
selection preserves each built-in or registered community harness's own name (`claude-code` uses the `claude`
manifest key), with `any` atoms applicable to all.
The request checks the daemon's existing community preset registration; unknown runtimes fail without a Claude
fallback. Manifest validation checks name syntax independently of host registration. Required atoms join
the selection; missing dependencies or runtime-incompatible dependencies fail composition.
The output is ordered by atom order, then ID. Profile-only atoms are excluded from ordinary
situation selection, but the dependency closure doesn't check that flag, so one can still join
as a dependency of a selected atom. Post-compaction composition skips an absent
`seat:RECAP.md` and reports it as skipped instead of failing.

The profile route resolves configured tree sources through
`packages/daemon/src/domain/context-packs/profile-source-resolver.ts`.
Seat context requires explicit rig and seat selectors. Mission/slice selectors and named
profile context requirements are validated before reading those trees. The default
project/mission/slice walk is bounded to the conventional single-project workspace layout
and fresh situation; it is not an arbitrary project-catalog resolver.

Each resolved piece names its address/source and reports estimated tokens. A token budget
reports overage and drop candidates without silently truncating the profile. Atom
`regions` are metadata; the profile endpoint has no region-subset selector.

### HTTP and CLI boundaries

`packages/daemon/src/server.ts` mounts `contextPacksRoutes()` at
`/api/context-packs`. Its library handlers cover list, sync, compose, read/delete by ref,
preview, pieces, addressed reads and profile composition.

`packages/cli/src/commands/context.ts` implements `rig context`, including `list`, `show`,
`preview`, `get`, `profile`, `compose`, `add`, `rm` and `sync`, plus `work-install`, `trace`,
`source inspect|update` and `recap-write`. The library read/compose routes do not themselves
send a pack to a running seat. Several verbs write: `add` installs into `context.root` (from
a folder, a URL, or Git with `--git`), `source update` fetches and merges a Git-installed pack
and resyncs, `work-install --apply-skills` reconciles skill projections, and `recap-write`
writes a seat recap. Inspect the selected CLI verb before treating a context command as
read-only. `rig context work-install` resolves a project position and its declared context
without the daemon; [workspace-primitive.md](workspace-primitive.md) covers project
resolution.

On a profile read, the route adds each piece's `sha256` and provenance, with a warning when a
piece's bytes come from outside the granted folder. Rig and seat selectors grant the seat's
folder as a source root and supply a default `seat:LEARNED.md` atom to named profiles whose
phases request seat context. An ordinary situation profile includes that file only when the
pack authors a seat atom; the selectors alone don't add it.

### System World, seat recaps and skill loadouts

`packages/daemon/src/domain/system-world.ts` reads the System World manifest (schema
`openrig.system-world/v0alpha1`): an id, a version, the context packs every seat starts from,
and system skills. The `context.system_world` setting selects the default manifest at
`system/system-world.yaml` under `context.root`, disables it, or names another manifest file.
The default (`openrig-default`) names the `onboarding-width` and `world-public` packs and no
skills; it is seeded when missing.

`rig context recap-write --rig <rig> --seat <seat> --file <file>` writes the seat's
`RECAP.md` through `packages/daemon/src/domain/context-packs/seat-recap-store.ts`. The previous
recap is kept byte-for-byte under `recap-superseded/`. A recap that isn't addressable Markdown
is refused; the other content checks are advisory.

`packages/daemon/src/domain/skill-catalog.ts` resolves a seat's skill loadout from the
catalog at `skills.root` (`catalog.yaml`, schema `openrig.skill-catalog/v1`) and the system,
topology and project selections. For a working directory it projects skills into
`<cwd>/.claude/skills` or `<cwd>/.agents/skills` and tracks what it owns in
`<cwd>/.openrig/skill-loadouts/<runtime>.json`. For a Claude or Codex team seat it takes a
`location` instead: the seat's own storage outside the project, with its `skill-loadout.json`
there, and for Claude the `openrig:<id>` names its generated plugin gives. Each projection
reports `current`, `missing`, `shadowed`, `stale` or `conflicting`.
`rig skill loadout --runtime <runtime>` inspects the composed projection for a working
directory, `rig skill loadout --seat <session|self>` does the same for one seat's own skills,
and both reconcile only with `--apply`; `rig skill audit` is a separate
read-only provenance and freshness audit. Launch applies the selected loadout per seat.

For a Claude Code or Codex seat, the profile resolver also adds each selected plugin's skills to
that loadout (`packages/daemon/src/domain/profile-resolver.ts:309–330`, with
`resolvePluginSkills()` at `skill-catalog.ts:460`). Neither runtime reads skills from the plugin
folder projected into the working directory. The skills are projected under their plain names,
and a skill the profile already selects keeps its source. A kept plugin copy (an edited or
user-owned one, or OpenRig's own copy whose plugin source changed or moved after the loadout
was resolved, `skill-catalog.ts:1060–1068`) gives a `plugin_skill_kept` warning, and an unreadable one gives
`plugin_skill_skipped`. If plugin skills can't be projected at all, the seat starts without them
and gets a `plugin_skills_not_projected` warning (`rigspec-instantiator.ts:2045`).

## Agent images and forks

`packages/daemon/src/domain/agent-images/agent-image-library-service.ts` implements
`AgentImageLibraryService`. Startup registers the OpenRig `agent-images` root and,
when present, the workspace-local `.openrig/agent-images` root. Entries are keyed by
`agent-image:<name>:<version>`, with later discovery roots replacing identical IDs.
Content is a manifest plus optional files; `stats.json` holds usage data and `.pinned`
marks protection from ordinary deletion/pruning.

Capture and consumption depend on live identity as well as library files:

- `packages/daemon/src/domain/agent-images/resume-token-discovery.ts`:
  `discoverResumeToken()` reads session/node/binding state. It supports Claude Code and
  Codex. Claude prefers matching context-usage identity; Codex prefers the persisted resume
  token, then an external-CLI binding. Absent native identity remains absent.
- `packages/daemon/src/domain/agent-images/snapshot-capturer.ts`:
  `SnapshotCapturer.capture()` refuses unsupported or missing native identity, writes
  an image manifest/files and rescans. It records the source working directory when known.
- `packages/daemon/src/routes/agent-images.ts`:
  `POST /fork` composes native identity discovery with an add-member operation. The
  default path makes no image. The keep-image path captures and pins one before launch,
  and reports that retained image even if launch fails.

Library/snapshot responses redact `sourceResumeToken`; the fork composer builds its
native-ID session source inside the daemon rather than returning that field to the caller.
This describes these response projections, not secrecy of every field in an image manifest.

`recordConsumption()` accepts a separate fork-count flag: consumption intent can update
last-use time without incrementing successful forks. Inspect the instantiation caller as
well as library statistics when assessing whether a launch succeeded.

`packages/daemon/src/domain/agent-images/evidence-guard.ts` implements
`evaluateProtection()`: pins, parsed spec references and descendants of protected images
contribute protection reasons. The route applies the guard to deletion/pruning unless
`force` is explicit. Prune defaults to dry-run. Its protection view depends on the supplied
spec roots; it is not an inventory of every reference anywhere on the host.

The guard keys its result by image name, not version: every version of one name gets the
status computed for the last-listed version, carrying that version's image ID. The delete
route looks up by image ID, so on delete only that last-listed version of a name is matched,
and its other versions are deleted without `force` even when pinned. `rig agent-image prune`
sends a dry run unless `--force` is given without `--dry-run`, and `--force` also overrides
the guard, so a guarded real prune is reachable only through the HTTP route.

The routes mount at `/api/agent-images` and expose list/sync, snapshot/fork,
entry/preview, pin/unpin, delete and prune.
`packages/cli/src/commands/agent-image.ts` owns the image library commands. The top-level
`rig fork` verb (`packages/cli/src/commands/fork.ts`) drives `POST /fork`; `--keep-image`
also captures a pinned image. Forking a Claude Code seat needs Claude Code 2.0.73 or later,
because the fork is launched with its own `--session-id`.

## Plugins

### Discovery and inspection

`packages/daemon/src/domain/plugin-discovery-service.ts` discovers plugins from:

| Source kind | Directory shape |
|---|---|
| `vendored` | OpenRig plugins root, one plugin directory per entry. |
| `claude-cache` | Claude cache, grouped by marketplace/plugin/version. |
| `codex-cache` | Codex cache, grouped by marketplace/plugin/version. |
| `rig-cwd` | `.claude/plugins` and `.codex/plugins` beneath supplied working-directory roots. |

Detection uses the Claude/Codex plugin manifests. `listPlugins()` returns runtime/source
metadata; `getPlugin()` adds manifests, skills, hooks and MCP detail.
`findUsedBy()` scans agent YAML in configured spec-library roots for plugin declarations
and profile references. These references describe authored specs, not proof of a running
harness loading a plugin.

The service constructor is not read-only: it retires obsolete refocus hook registrations
from the older bundled plugin and rejects duplicate vendored hook registrations across
providers. Cached plugin versions are excluded from that duplicate-provider check. Startup
constructs the service while building the daemon's dependencies and doesn't catch that
rejection, so a duplicate vendored hook stops daemon creation.

Vendoring at daemon start (`ensureVendored` in `plugin-vendor-service.ts`) seeds a bundled
plugin that isn't installed, and refreshes an installed one only when the bundled manifest
version is strictly newer, backing up what it replaces. At an equal version it leaves the
installed content unchanged, though it may reconcile file modes on byte-identical files; a newer
installed version is left as it is. That describes this start-time path only, not every way a
plugin can be installed or updated, and daemon start vendors only `openrig-core`
(`ensureLatest("openrig-core")` in `startup.ts`). `openrig-core` keeps its own `0.1.x` line, so a
change to its packaged files needs a greater version for an installed copy to refresh. The
`openrig` plugin ships inside the CLI, and an app installs it from the package; its four manifests
carry the CLI's release version, set in release preparation, while development source keeps them
at `0.1.0`. `npm run pack:release` refuses a missing `openrig`
manifest, or one that doesn't carry the CLI's version, in source or in the assembled CLI. It also
refuses a baseline (`scripts/fixtures/packaged-plugins-last-release.json`) whose release isn't
earlier than the CLI's, or that has no archive hash or plugins, and changed plugin bytes without a
greater version than that release's. Those baseline checks read the file's own fields: they don't
prove the baseline is the published, latest or complete release archive, so a successful pack
prints the baseline it used, to confirm against the registry. Refresh the baseline from the
published archive with the snapshot, validate and replace steps at the end of
[`scripts/check-packaged-plugin-versions.mjs`](../../../scripts/check-packaged-plugin-versions.mjs);
`--snapshot` on its own only prints the JSON.

`packages/daemon/src/routes/plugins.ts` exposes GET-only inspection at `/api/plugins`:
list, detail, used-by and file list/read. The file routes use the discovered plugin root as
their path allowlist. `?cwd=` supplies rig-cwd discovery roots.
At this pin, the route's source filter accepts vendored, Claude-cache and Codex-cache only;
`source=rig-cwd` is not applied as a filter, even though the service supports that kind.

### Vendoring and projection

`packages/daemon/src/domain/plugin-vendor-service.ts` owns `PluginVendorService`.
`ensureVendored()` seeds absent plugins or advances an older numeric manifest version.
Equal/newer installed versions preserve installed bytes; equal versions can reconcile file
modes on byte-identical files. Missing target version authority is preserved rather than
overwritten; invalid or conflicting manifest versions are errors. Advancing a version writes
changed files but never deletes files the new version dropped.

`ensureSkillGlobally()` projects a named plugin skill using a vendor-version marker.
An existing unversioned global skill remains externally owned. Startup wires this service
and its filesystem implementation; inspect that wiring when changing projection roots. At
startup only `openrig-core` is vendored, and its `openrig-skills` and `refocusing` skills are
projected globally into `~/.claude/skills` and `~/.agents/skills`
(`packages/daemon/src/startup.ts:877–886`). The packaged `rigs` skill
(`packages/daemon/assets/skills/rigs`) is not a plugin skill: `ensureSkillDirGlobally()`
projects it into the same roots under the daemon version, so each upgrade refreshes it
(`startup.ts:891–899`). A failed global projection is logged and does not stop startup.

Startup calls `ensureVendored()` for `openrig-core`; plugin setup makes no network request.
(An earlier `ensureLatest()`/`attemptAutoFetch()` pair also awaited a release-asset request,
logged its status and installed nothing from it; it was removed.)

`packages/cli/src/commands/plugin.ts` implements `rig plugin
list|show|used-by|validate`. Discovery, vendoring and a runtime's projected plugin tree
are distinct steps; see [agent-spec-and-startup.md](agent-spec-and-startup.md) for launch.

## Claude guided compaction

`packages/daemon/src/domain/claude-compaction-enforcer.ts` implements
`ClaudeCompactionEnforcer`. Startup shares one instance between `ContextMonitor`
and the manual-compaction route consumers.
`packages/daemon/src/domain/user-settings/settings-store.ts` resolves the
`policies.claude_compaction.*` settings; automatic compaction defaults to disabled.

`maybeAutoCompact()` applies the delivery guard when one exists and the runtime is Claude
Code. Its implementation requires Claude Code, observed usage and a valid integer threshold
(default 80). Above-threshold automatic work additionally checks enablement, the
post-restore cooldown (10 minutes), the deduplication window (60 seconds) and the
already-triggered latch; an active manual attempt also blocks it.
After an attempt whose restore finished with usage still at or above the threshold, that
latch clears itself once usage in the same conversation grows past the first reading taken
after the restore by a quarter of the remaining context (2 to 10 points); the other gates
still apply. `rig compact <session> --state` shows the latch and the usage that clears it.

While the policy is enabled with a valid threshold (`managedCompactionActive` in
`packages/daemon/src/adapters/kernel-authority.ts`, using the enforcer's exported `isValidThresholdPercent`),
`operationalLaunchArgs` merges `idleCompaction: false` into the Claude launch's one `--settings` value, adding one
when there is none. Fresh launch, fork, resume (`claude-code-adapter.ts`) and restore (`claude-resume.ts`) all build
their Claude arguments there. The policy is read at each launch; a running session keeps the settings it was launched
with. Claude Code before 2.1.290 ignores the key, Claude's managed settings take precedence over `--settings`, and
`autoCompactEnabled` is not set.

`/compact` is held behind a preparation attempt:

1. The first above-threshold tick starts an attempt with its own ID, the seat's occupant
   generation, a restore-map path and a completion marker, then sends only the prep prompt.
   An unknown occupant generation stops the attempt at once.
2. The agent writes `RESTORE-MAP.md.tmp` with its file-edit tool, completion marker last.
   Later ticks return `preparation_pending` until that exact map is complete. The map path is under the seat's working directory
   (`.openrig/compaction/preparation/<session>/<attempt>/`, with a `.gitignore` of `*`) when
   that is writable, otherwise under `compaction/preparation/` in the OpenRig home. An explicit
   `policies.claude_compaction.preparation_root` instead places maps at `<root>/<session>/<attempt>/`
   for both manual and automatic attempts; failure to prepare that root stops the attempt without fallback.
3. The daemon atomically renames the completed temp file to `RESTORE-MAP.md` in its existing
   final send checks, after rechecking the attempt and occupant. An already-complete final map
   remains compatible. Only then is `/compact` sent, with the final map path appended to the
   compact instruction. Publication failure cannot authorize `/compact`.
4. The continuation then runs below the threshold: turn boundary, restore prompt, then a
   read-depth audit prompt (each item marked `FULL`, `PARTIAL` or `NOT_READ`), one stage per
   poll tick. A seat refreshes its usage sample only when it takes a turn, so when the sample is
   stale, unknown or has no percentage and a stage is pending, the monitor drains that stage
   without one (`context-monitor.ts:175`, `claude-compaction-enforcer.ts:436`). Only a fresh,
   known sample can start a compaction. The sample-less drain reads readiness from the pane alone
   and counts a timer-less live status row, such as `✻ Compacting conversation…`, as work
   (`session-transport.ts:153-161`); a recent hook showing work or a waiting person still
   refuses. It records no width receipt, because the only figure would be the pre-compact one.

An automatic attempt has a 25-minute ceiling that starts once the prep is delivered. A stale
occupant generation, the policy becoming disabled, or the deadline passing stops it. A prep
that clearly wasn't sent is retried at most three times; an uncertain prep or `/compact` is
never replayed.

The operational restore-pending marker stays at `compaction/restore-pending/<session>.json`
in the OpenRig home. For Claude seats with a registered launch project, the restore request
names immutable reading copies of that marker and the selected extra instructions inside
the project's ignored `.openrig/compaction/` area. A per-seat
`compaction/post-compact-extra/<session>.md` is preferred over the global extra file, and an
extra file that declares a different seat is refused before copying. The marker's packet
path and its hold/release identity stay unchanged, including older pending packets.
For private transcript/instruction contents, possible size and Docker/sync/archive exclusions,
see [private Claude compaction files](../../reference/agent-startup-guide.md#private-claude-compaction-files).
Configured relative extra paths resolve against the launch project before the seat check,
reading copy and exact-file read grant are selected.
Unchanged marker/extra snapshots are named by their content and reused on restore-request
retries. A changed source gets a new immutable snapshot; an existing file is reused only
when its complete contents match. Two seats keep their own filename prefixes.

New packets default to `.openrig/compaction/packets/` in the launch project. `--out` and the seat's
own `OPENRIG_COMPACTION_OUT_ROOT` select a final root, without mirroring conversation text into
the project. A daemon root is passed separately in `OPENRIG_COMPACTION_PACKET_ROOT` and used
after the seat's value, except when it equals the home default: that value is ignored as a
legacy default even if explicitly configured in the daemon. Packet claims, release and opt-in limits follow each job's recorded
output directory, so they cover project-local packets too. Full shortened Claude restore
and refocus hook text is also saved in `.openrig/compaction/`, with an exclusive filename
and owner-only mode. Codex's saved hook text is unchanged.

The launch project may have a symlinked spelling, but `.openrig`, `compaction` and the
selected `packets` component must be ordinary directories at their canonical project-local
paths. All existing components are checked before creating missing ones; a linked storage
component uses home fallback. A nonempty ignore file must be an ordinary two-byte `*\n`
file and is never replaced. New ignore files are written completely before linking into
place; an empty ordinary file in owned storage can be repaired after an older failed write.
Filesystems without hard links retain exclusive creation, with cleanup on a failed write.
Packet read-block warnings compare physical paths on both sides.

When creating or writing project storage fails, the existing home fallback for complete
hook text remains. When a local marker/extra copy cannot be saved, the request names its
original source rather than dropping that reading instruction. Both fallbacks warn that
Claude's read policy may block the outside path. A failed read or save is a named gap; the remaining
restore instructions and bounded hook text are still delivered. This does not detect or
change Claude's working-directory read block or widen its working directories. Other external reading
sources, explicit packet roots and older packets can still be blocked.
The packet writer's shared project helper travels inside the skill folder, so a copied
skill still chooses local storage. A script copied alone retains explicit output roots
and home fallback without requiring the surrounding plugin.

Two seats sharing a launch project can read that project's restore material: filenames
separate deliveries but are not an isolation boundary. Project owners clean up reading
copies and saved long hook text, as they do restore maps; there is no automatic expiry.
Packet retention only removes tracked packet folders, never these delivery snapshots.

`rig compact <session>` (`packages/cli/src/commands/compact.ts`) runs the same sequence
manually through `/api/compaction/trigger`, `cancel` and `state`, which use the terminal
bearer-token middleware; it passes every request through when no token is configured.
`--skip-map` skips the map requirement once, `--cancel` ends the preparation, and `--state`
shows the attempt, its expected map and its deadline. Ordinary approval prompts during preparation can be answered within that same deadline; OpenRig waits without answering them. A manual attempt has 180 seconds for
preparation and the idle wait.

The below-threshold continuation checks policy enablement too, except for an explicitly
operator-initiated manual sequence. A known occupant-generation mismatch invalidates the
queued stages; an unknown generation does not prove a match. Failed or retained sends
do not advance the stage. The manual trigger shares this continuation while having its
own initiation checks.

Stage, deduplication, cooldown and preparation-attempt maps are in memory; the restore maps
are files. Startup supplies live generation
resolution and a post-restore callback that records a managed-width receipt, so the wider
operation also has persistent effects. Do not infer durable lifecycle completion from
a library read or one successfully queued message.

## Pi native compaction

`rig compact <pi-seat>` asks for Pi's native `compact` RPC; it does not run
Claude's preparation, restore or audit lifecycle. This section was checked against
omo 5.1.48 (engine senpi 2026.10.25-2), the Pi fork used for the live probe. It
does not claim general Pi support: the `unsupported` detection below matches that
fork's error text. The other sections retain their earlier verification
boundaries. OMP is excluded even though it shares runner code, and
`rig compact-plan` remains Claude-only.

### Trigger through the guarded send path

[`PiCompactionService`](../../../packages/daemon/src/domain/pi-compaction-service.ts)
is wired beside the Claude enforcer in
[`startup.ts`](../../../packages/daemon/src/startup.ts), with
`PiRuntimeAdapter.readRunnerSidecar()` as its reader and the session transport's
ordinary `send()` as its writer. [`compaction.ts`](../../../packages/daemon/src/routes/compaction.ts)
dispatches `/api/compaction/trigger` and `/api/compaction/state` by runtime.

1. The service mints one attempt id and sends the reserved
   `/openrig-compact <attempt-id>` input with `openrigNotice`. It uses no raw tmux
   call and no separate state probe. The guarded send path supplies what the
   removed handshake covered: a typing-guard hold, an interactive prompt, the bound
   occupant/pane, and a person's draft where the seat's draft protection reads the
   Pi editor. Otherwise the control can join a draft, as any message to a Pi agent
   can, and that attempt reads uncertain. Those are the same refusals every other
   send to the seat gets.
2. The selected node, session and pane are re-checked by the delivery guard at the
   actual text write and at Enter. The service binds the runner's `launchId`
   before the send and checks it at those same two moments, through the send's
   `beforeWrite` callback, so a request cannot reach a replacement occupant or a
   rebound runner.
3. The caller's actor reaches the same terminal-policy check the Claude path uses
   (`claude-compaction-enforcer.ts`). `TerminalPolicyStore.check(nodeId,
   "compaction", actor)` is consulted before any input; self, peer and
   unattributed handling are unchanged, so a denied peer is refused with
   `terminal_policy_refused`. This is the existing rule applied to Pi.
4. The trigger returns `submitted_unconfirmed` when the guarded send delivered
   text and Enter, and `uncertain` when input may have been written but the result
   is unconfirmed. Only a proven pre-input refusal (the transport's own reasons,
   an already-running compaction, unsupported, or the policy) is "not started".
   The send passes the transport's bounded idle wait: a working agent is waited
   for, an over-budget wait returns the transport's own not-idle reason, and an
   unknown reading still sends. No probe and no new refusal code are added.
   A request is recorded before its send is awaited, so two overlapping triggers
   share one send. A runner-confirmed compact RPC awaiting Pi's answer, or a run
   that started and has no end, holds a later request. A draft-only or otherwise
   unconfirmed attempt reads `uncertain` without a lasting `already_in_progress` refusal.

### The requested run, scoped to its launch

[`RunnerCore`](../../../packages/daemon/src/adapters/pi-runner.ts) turns the exact
reserved input into the native `compact` RPC, naming the attempt in the RPC id.
It stamps that attempt id onto the sidecar `compaction` record at
`compaction_start`; an automatic run (threshold/overflow) never takes it.

- `compaction_start` writes the runner's `compaction` record and emits
  `active/compaction`. `compaction_end` writes its terminal record and attempts
  `Stop/compaction` unless pending attention suppresses that advisory post.
- The service reads the sidecar, not the activity, for status. The requested
  attempt reports `completed`, `failed`, `aborted` or `unsupported` only from a
  record whose attempt id matches. The runner keeps the last attempt-stamped
  record in `requestedCompaction`, beside `compaction`: a later automatic run
  replaces `compaction` without erasing a requested completion. A record from an
  earlier request is never this request's answer; the automatic run is shown
  separately as `automatic`.
- A request that may have been submitted with no result, and a start with no end,
  both report `uncertain` (`submitted_no_result` and `started_no_end`), including
  in the CLI, never "was not started". The service saves one current request,
  scoped to the agent and runner launch, before guarded input can be submitted.
  A daemon restart therefore reads the newest request as `uncertain` even if its
  text joined a draft or was written without Enter. The runner separately records
  `pendingCompaction.attemptId` while its compact RPC awaits Pi's answer.
  Runner restart drops the launch-scoped record and pending id.
- The runner re-arms idle heartbeats at `compaction_end` even when the terminal
  post is lost or attention suppresses it. Activity is advisory; completion is
  durable in the sidecar.

An older Pi build that rejects native `compact` records an explicit unsupported
error; subsequent triggers refuse rather than retrying as text. The first trigger
can have returned submission success before that RPC error arrives. `--skip-map`
is accepted but ignored for Pi; `--cancel` rejects Pi with `runtime_filter` and
supplies no native abort path.

`pi-compaction-seam.test.ts` drives the real RunnerCore input/RPC handling, atomic sidecar output, service and activity store with synthetic Pi events. Its cases cover
optional request identity, delayed or lost terminal activity, ordered beats,
durable completion scoped by attempt id, a requested completion kept beside a
later automatic run, and idle re-arming. This is an executable producer/consumer
proof using the real runner and sidecar, not a live Pi process or tmux test.

## Related maps

- [packaging-bootstrap-bundles.md](packaging-bootstrap-bundles.md): bundle export and
  routing into content libraries.
- [agent-spec-and-startup.md](agent-spec-and-startup.md): context/resource projection
  and image consumption during launch.
- [lifecycle-snapshot-restore.md](lifecycle-snapshot-restore.md): broader continuity flows.
