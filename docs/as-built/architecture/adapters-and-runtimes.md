---
kind: as-built
title: Adapters and Runtimes — Claude/Codex/Pi/Stub/Terminal, tmux/cmux, Resume Honesty
status: active
topics: [agent-runtime, runtime-control]
domains: [engineering-advisor, operating-advisor]
applies-when: |
  Need the runtime-adapter contract — how OpenRig launches and resumes a
  Claude Code, Codex, Pi, Oh My Pi, stub or terminal harness inside tmux, what
  the five required adapter methods do, or how the daemon honestly assesses
  whether a harness actually resumed vs fresh-launched (the resume-honesty
  layer).
siblings: [daemon-core.md, agent-spec-and-startup.md, lifecycle-snapshot-restore.md]
prerequisite-reads: [../README.md, daemon-core.md]
last-verified-against-source: e8f0ab340db773392ec8be75b072d1c0f3068a50
last-updated: 2026-10-08
---

# Adapters and Runtimes

How OpenRig drives the agent harnesses. Pod-aware launches go through a
`RuntimeAdapter`: seven adapter classes implement one contract of five required
methods. Legacy (non-pod-aware) restore resumes through separate resume
adapters (`ClaudeResumeAdapter`, `CodexResumeAdapter`, `PiResumeAdapter`,
`OmpResumeAdapter` and `OmpTuiResumeAdapter` in `packages/daemon/src/adapters/*-resume.ts`), which are not
`RuntimeAdapter`s. A separate resume-honesty layer answers the question "did
this harness *actually* resume, or did it silently fresh-launch?" truthfully
rather than optimistically.

> Verified against source at main `e8f0ab340db773392ec8be75b072d1c0f3068a50`. Each count below sits beside the
> command that produces it; run the command from the repository root to refresh
> it.

## 1. The five-method RuntimeAdapter contract

`RuntimeAdapter` is `packages/daemon/src/domain/runtime-adapter.ts:301`
(`interface RuntimeAdapter`). Every adapter declares a `readonly runtime`
string (`runtime-adapter.ts:308`) and implements five required methods
(`runtime-adapter.ts:335–381`; **5** =
`sed -n '/^export interface RuntimeAdapter/,/^}/p' packages/daemon/src/domain/runtime-adapter.ts | grep -c -E '^  [a-zA-Z]+\('`):

| Method | Signature (`runtime-adapter.ts`) | Responsibility |
|---|---|---|
| `listInstalled` | `(binding)` `:335` | List currently installed/projected resources for a node. |
| `project` | `(plan, binding)` `:338` | Project resources from a `ProjectionPlan` to the runtime's target locations. |
| `deliverStartup` | `(files, binding, sendInteractiveText?)` `:345` | Deliver resolved startup files to the runtime. The startup orchestrator passes the optional third argument for Claude Code and OMP TUI (`omp-tui`), so their `send_text` files go through the checked send described in `agent-spec-and-startup.md`. |
| `launchHarness` | `(binding, opts)` `:355` | Launch the harness inside the bound tmux session; return a resume token. |
| `checkReady` | `(binding)` `:381` | Probe whether the harness is responsive and ready. |

The interface also has 13 optional members, among them `claudeManagedLaunch` (`:307`)
and `skillTargetPath?()` (`:317`), implemented by `PiRuntimeAdapter`
(`pi-runtime-adapter.ts:214`), overridden by `OmpRuntimeAdapter`
(`omp-runtime-adapter.ts:12`), and implemented by `OmpTuiRuntimeAdapter` (`omp-tui-runtime-adapter.ts:195`).

Startup *action* execution (`slash_command` / `send_text`) is explicitly **not**
part of this contract — the contract docstring (`runtime-adapter.ts:287–292`)
states actions belong to the `StartupOrchestrator` *after* `checkReady()`. The
orchestrator delivery split is in `agent-spec-and-startup.md`.

### `launchHarness` opts and the fork seam

`launchHarness` opts is `{ name: string; resumeToken?: string; forkSource?:
ForkSource }` plus optional `firstInputText`, `resumeType`, `observeClaudeReopen`, `beforeNativeDispatch` and
`inPlace` (`runtime-adapter.ts:357–367`).

Per the contract docstring (`runtime-adapter.ts:347–354`) `resumeToken` and
`forkSource` are mutually exclusive — if both are provided the adapter **must
refuse** with a clear error, not guess; `forkSource` triggers a fork and the
captured token is the NEW post-fork token, never the parent. `ForkSource` is
`runtime-adapter.ts:278` (`kind: "native_id" | "artifact_path" | "name" |
"last"`, `:279`; v1 MVP accepts `native_id` only — other shapes rejected at
schema validation, docstring `:268–277`, and by the Claude, Codex, Pi and OMP TUI
adapters themselves).

### `HarnessLaunchResult` is a discriminated union with an honest failure arm

`HarnessLaunchResult` is a **discriminated union** (`runtime-adapter.ts:172–245`), shown here by its core fields:
`| { ok: true; resumeToken?; resumeType?; appliedLaunch? }`
`| { ok: false; error: string; recovery?: HarnessLaunchRecovery; evidence? }`.
The failure arm carries a typed `recovery` hint
(`HarnessLaunchRecovery = "retry_fresh" | "attention_required"`, `:168`) and
optional `evidence` (last-N pane lines, flowed through to
`RestoreNodeResult.attentionEvidence` for `attention_required` outcomes,
`:204–206`). This is the honest-failure shape, not a smoothed optional `error`.

Readiness has its own attention codes (`ATTENTION_REQUIRED_READINESS_CODES` in `runtime-adapter.ts`):
`trust_gate`, `hook_trust_gate`, `update_gate`, `login_required`, `mcp_gate`,
`bypass_consent_gate`, `claude_resume_selection_prompt`, `claude_gated_grants_gate`,
`codex_auth_refusal` and `codex_client_incompatible`.
When `checkReady` reports one, the readiness wait returns at once and startup
ends `attention_required`.

### Evidence for a failed Claude resume

Previously, a failed Claude launch recorded its error without the probe code or
the captured input's identity, and a refused strict full-restore attention clear
had no corresponding refusal event. Probe-backed Claude launch failures now
carry an optional `probe` in `HarnessLaunchResult` and `node.startup_failed`.
Strict full-restore refusals emit `seat.attention_clear_refused`; a
`pane_not_usable` refusal includes that probe and the restore attempt ID.
A missing strict reconciler emits `strict_reconciler_unavailable` without
inventing an attempt ID or probe evidence, and still refuses the clear.

`native-resume-probe-evidence.ts` records the status, code, a closed-set login
refusal and row kind when matched, and the exact capture's line count, byte
count and SHA-256. Its new fields contain no captured pane text or free-form
probe detail. Existing attention evidence and recovery decisions keep their
previous behavior. MCP approval detection still takes precedence over the
login-refusal check.

Pane dimensions are optional, observed after the capture. Their read has a
250 ms deadline so a hung pane listing cannot indefinitely delay the failure
result or its event. On timeout, error, ambiguous pane identity or invalid
dimensions, the unavailable dimensions are `null`; late results are ignored.
The deadline bounds this diagnostic wait, not the underlying tmux command.

`native-resume-probe-evidence.test.ts` covers unavailable and late geometry;
`startup-orchestrator.test.ts` and `restore-orchestrator.test.ts` exercise the
real adapter/orchestrator and SQLite event paths with available, failing and
never-settling geometry reads. `seat-attention-reconciler.test.ts` checks that
a missing strict reconciler records its refusal without changing restore
history or sending input. These use synthetic terminal captures, not a
live Claude session. The stub scenario runtime cannot draw Claude's native
login-refusal UI, and its scenario runner does not bind the restore action.

## 2. The runtime adapters

**7** classes implement `RuntimeAdapter`
(`git grep -l 'implements RuntimeAdapter' packages/daemon/src | wc -l`):
`ClaudeCodeAdapter`, `CodexRuntimeAdapter`, `CommunityHarnessRuntimeAdapter`, `PiRuntimeAdapter`,
`OmpTuiRuntimeAdapter`, `StubRuntimeAdapter` and `TerminalAdapter`. All live under
`packages/daemon/src/adapters/` (Architecture Rule 1: **0** files there import
Hono, `git grep -l 'from "hono' -- packages/daemon/src/adapters | wc -l`).
`OmpRuntimeAdapter` (Oh My Pi) extends `PiRuntimeAdapter`, so the daemon wires
**7** runtime keys — `claude-code`, `codex`, `pi`, `omp`, `omp-tui`, `stub`, `terminal`
(`startup.ts:1755–1764`, and the same keys at `:1663`;
`sed -n '/withCommunityHarnessResolver({/,/^  }, /p' packages/daemon/src/startup.ts | grep -c -E '^    "[a-z-]+": '`).

### Launch posture

A seat's launch posture is `floor`, `auto` or `full_bypass`. It comes from the
member's or rig's `permission_policy`: `builtinLaunchPosture()`
(`packages/daemon/src/domain/permission-policy/policy-ref.ts:165`) maps
`builtin:yolo` to `full_bypass`, `builtin:auto` to `auto`, and every other
built-in (`locked`, `standard`, `open`) to `floor`.
`resolvePermissionPolicyAttachment()` (`:172`) resolves the attachment, and
`rigspec-instantiator.ts` binds the result: the member attachment
(`resolveMemberPolicyAttachment`, `:2911`), then the persisted node or rig
attachment (`:2918–2919`), then the floor, set on the binding as `launchPosture`
(`:3191`). `NativePermissionStore.apply()`
(`native-permission-store.ts:467`) then overlays a seat's explicit
`rig seat set-permissions` choice, or the kernel operational or team default
described below. `bundle-behaviour.ts` is the read-only
preview of the same mapping for an unopened bundle (see
`packaging-bootstrap-bundles.md`).

`packages/daemon/src/adapters/yolo-mode.ts` turns the posture into flags:

- **Claude Code** (`claudePostureFlag`, `:41`): an explicit `permissionMode` becomes
  `--permission-mode <mode>` (`:49`); `auto` becomes
  `--permission-mode auto` (`:52`); `full_bypass` becomes
  `--dangerously-skip-permissions` (`:54`); otherwise the floor is
  `--permission-mode acceptEdits`, or no flag for a seat on Claude's own mode (`claudeNativeDefault`, `:55`). For a seat with no resolved
  posture, the instance-wide YOLO setting `OPENRIG_YOLO=1` (or `true`, `:27–28`; off by
  default) selects the bypass; a resolved posture always wins (`:26`).
- **Codex** (`codexPostureArg`, `:79`): `full_bypass` becomes
  `-s danger-full-access -a never` (`:84`); for a seat with no resolved
  posture, `OPENRIG_YOLO=1` becomes `-s danger-full-access`; otherwise the
  seat's `-p <profile>` or `-s workspace-write`. Codex with `auto` gets the
  same: its selected profile, or the `-s workspace-write` floor without one.

**Non-interruptive mode** (`nonInterruptiveArgs()` in
`packages/daemon/src/adapters/non-interruptive.ts:12`) adds per-launch
arguments only for a `full_bypass` seat whose rig has it on
(`rigs.non_interruptive`): Claude Code gets
`--settings '{"skipDangerousModePermissionPrompt":true}'` (unless an explicit
non-bypass `permissionMode` is set), and Codex gets
`-c notice.hide_full_access_warning=true -c notice.hide_gpt5_1_migration_prompt=true`.
It never changes permissions or native settings files. `rig up
--non-interruptive` and `--no-non-interruptive` save the choice; otherwise the
rig spec's `non_interruptive`, then the setting `launch.non_interruptive`,
supplies the default (`packages/daemon/src/domain/bootstrap-orchestrator.ts:883`).

**Kernel operational default.** `NativePermissionStore.launchOverride()`
(`native-permission-store.ts:209`) gives a Claude Code or Codex seat in the
persisted rig named `kernel` operational launch arguments when the seat has no
explicit permission choice, its member and rig declare no permission policy,
and (for Codex) it has no `-p` profile (`launchDefault`, `:201`; `resolveLaunchDefaultFromMetadata`, `:79–94`). Fresh start,
continue, restore and handover all take this decision per launch.
`operationalLaunchArgs()` (`packages/daemon/src/adapters/kernel-authority.ts:115`)
then replaces the non-interruptive arguments for that seat:

- Claude Code keeps the floor, `--permission-mode acceptEdits` (no flag for a seat on Claude's own mode), and gets
  `--settings` whose `permissions.allow` is `KERNEL_CLAUDE_ALLOW`
  (`packages/daemon/assets/claude-permission-policies.cjs:5`): `Skill`, `Read`, `Edit`, `Write`, `Glob`, `Grep`, `WebFetch`, `Bash(<command>:*)`
  for 39 operational commands (`rig`, `tmux`, `node`, `npm`, `git`, `ssh`, `python3` and
  others), `Bash(command -v:*)` (`:12`), two read-only provider login checks (`Bash(claude auth status:*)`,
  `Bash(codex login status:*)`, `:14`), and `Read(~/**)` (`:15`), plus the `PreToolUse`
  hook described under the team default. It is not
  the bypass flag, and the user's own ask and deny rules still apply.
- Codex gets the `full_bypass` posture, `-s danger-full-access -a never`, plus
  `-c check_for_update_on_startup=false` and the two notice flags above.

It writes no settings file. If the rig lookup fails, the seat keeps its floor.
`rig seat status` reports the source as "kernel operational default"
(`kernel_default`, `native-permission-store.ts:408`).

**Team default.** Under the same conditions, or when the declared policy is `builtin:standard` or `builtin:open` and the
seat has no native rules of its own, a Claude Code or Codex seat in any
other rig gets `teamPermissionDefault` instead (`native-permission-store.ts:75–93`,
`:151`), on the same launch paths. A Claude Code seat at the floor with no native
permission mode keeps `--permission-mode acceptEdits` (no flag on Claude's own mode) and gets
`--settings` (`kernel-authority.ts:199–203`), whose allow list is `teamClaudeAllow()` (`:94`, `TEAM_CLAUDE_ALLOW` plus the Press digests operations when vendored):
`TEAM_CLAUDE_ALLOW` (`claude-permission-policies.cjs:28`) is `Skill`, `Read(./**)`, `Glob`, `Grep`,
`Bash(rig:*)`, eight read-only shell commands and 19 test-runner commands, and
`TEAM_CLAUDE_ASK` (`:35`) asks before 30 `rig` commands: the 23 that start, stop or
remove teams or agents (such as `up`, `down`, `seat stop`, `seat restart` and `bundle install`),
and seven kept for a person: `import` (its `--instantiate` mode launches nodes), `seat
set-permissions`, `seat decide-permission` (it answers a seat's permission prompt, its own included)
and `policy apply` under both spellings (an explicit permission choice),
`setup` (kept for its `--policy` path, which records one; a prefix rule can't tell that path
from ordinary setup, so ordinary setup prompts too), and `compact` (it replaces a peer's
working context). Other `rig` commands fall under the `Bash(rig:*)` allowance. One seat skips
the `seat decide-permission` ask (`RECEIVING_AGENT_NO_ASK`): the host's receiving agent, `agents.operator_session`,
which settles the permission requests a person answered. When a command names `decide-permission`, the hook reads
that setting through the seat's own `rig` and compares it with `OPENRIG_SESSION_NAME`; a setting it can't read keeps
the ask. The list was
42 before: 15 commands were removed and 2 added (`seat restart` and `policy permissions
apply`), 13 fewer prompts; `seat decide-permission` was added later. The settings carry the allow list and a
`PreToolUse` Bash hook, `packages/daemon/assets/claude-team-permissions.cjs`, that applies
both lists (`kernel-authority.ts:99–112`): it asks before a lifecycle command unless the
command only asks for `--help` or `-h` or uses its read-only form (`LIFECYCLE_READ_FLAGS`), allows a simple literal command that matches an
allow rule, and otherwise leaves the decision to Claude (`claude-team-permissions.cjs:256`,
`:262`). Without the hook file, the settings carry both lists as plain `allow` and `ask`
rules (`kernel-authority.ts:106`). A Codex seat launching at
`-s workspace-write` gets `--add-dir` for the workspace root (`workspace.root`)
and its pod's state directory, each created first and skipped with a warning if
it is the home directory or an ancestor of it
(`packages/daemon/src/domain/codex-team-workspace.ts:50`), on fresh, fork and
resume launches (`codex-runtime-adapter.ts:2264`, `codex-resume.ts:219`) when
Codex is older than `0.178.0` (or its version is unknown, in which case resume
and fork emit a warning naming the unknown version when `--add-dir` is kept).
Codex `>= 0.178.0` restores each conversation's saved workspace folders on resume
and refuses `--add-dir` on both `resume` and `fork`, so there resume and fork
leave it out and fresh launches keep it. The version is read from the seat's own
launch binary, `launch_wrapper`, `PATH`, `CODEX_HOME` and working directory
(`packages/daemon/src/domain/codex-version.ts`); a prerelease is judged by
major.minor (a 0.178.0 prerelease only from 0.178.0-alpha.7) and named in the launch's warnings.
On `>= 0.178.0` resume, a `workspace-write` envelope with no writable roots of
its own (stored `[]` or left out) leaves `sandbox_workspace_write.writable_roots`
out so the saved folders come back, and a nonempty list is kept (it replaces
them). The printed recovery command takes the form of the Codex version the
seat's last managed launch recorded with its launch facts, and repeats the plain
floor's recorded network choice; a fact that wasn't recorded is named in its
recovery notes instead of guessed (`native-resume-probe.ts`
`codexResumeDisplayNotes`). OpenRig reads what Codex
will restore as Codex does (`packages/daemon/src/domain/codex-thread-roots.ts`:
the conversation's newest own `thread_settings_applied` record, else its
first-line `session_meta`, with the saved working folder re-pointed at `-C`) and
warns about each expected folder that won't come back, the working folder
included when a saved list leaves it out, and about resume
permission arguments that replace a different saved selection. Flags are never
removed to match it.
On `>= 0.178.0` fork, which also refuses `sandbox_workspace_write` overrides
(unless read-only), the launch leaves out the plain floor's network-on override
and an envelope's `sandbox_workspace_write` fields and warns with what the fork
gets from Codex's own configuration instead; a fork's only workspace folder is
its working folder. A Codex profile that Codex won't fork with is refused before
launch in Codex's words; nothing else is refused for being unverifiable.

### ClaudeCodeAdapter (`claude-code-adapter.ts:164`)

- `readonly runtime = "claude-code"` (`:165`).
- **Projects** to `.claude/` targets: guidance managed blocks →
  `<cwd>/CLAUDE.md` by default (`:1537–1538`, `:435–436`; default at
  `domain/managed-blocks.ts:17`, and the rig may select `CLAUDE.local.md`
  instead with `managed_blocks: { claude-code: <file> }`,
  `managed-blocks.ts:15`); `skill_install` and skill resources → the seat's
  skill root, `binding.seatSkillsRoot`, which is the `skills/` folder of the
  seat's generated plugin in its own storage
  (`domain/startup-orchestrator.ts:589–591`), or
  `<cwd>/.claude/skills/<name>/` for a seat without one (`:444`,
  `:1657`); subagents → `.claude/agents`, plugins →
  `.claude/plugins/<id>` (only plugins that apply to Claude), runtime
  resources → `.claude/extensions/<id>` (`:1659–1661`); settings fragments
  merged into `.claude/settings.local.json` and MCP fragments into
  `<cwd>/.mcp.json` (`claudeFragmentTarget`, `:2073–2074`).
- **Launches**: fresh = `claude <posture> --session-id <generatedId> --name
  <name>` (`:755`); resume = `claude <posture> --resume <token> --name <name>`
  (`:754`); fork = `claude <posture> --resume <parentId> --fork-session
  --session-id <generatedId> --name <seat>`, which needs Claude Code 2.0.73 or
  later. `<posture>` is the flag above plus any non-interruptive,
  kernel operational or team default argument. Each command may carry a `CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1`
  env prefix (`yolo-mode.ts:118–121`; on by default, off with
  `OPENRIG_CLAUDE_DISABLE_ALTERNATE_SCREEN=0`), a `--model <model>` argument
  (`:672`) and `--effort <effort>` (`:674`). A fresh launch and a fork both
  return the generated `--session-id` as their `claude_id` token, so a forked
  seat's process names its own conversation and strict proof can verify it.
  Neither reads Claude's session files back.
- **Managed launch.** When the binding selects a native permission mode, the
  command comes from `ClaudeManagedLaunch.prepare()`
  (`domain/claude-managed-launch.ts:452`), which resolves `claude` on the
  managed `PATH`, validates the mode against `claude --help` (5-second limit),
  and on POSIX launches through `/usr/bin/env` with every other variable unset
  (`:594–605`), keeping only the seat's environment (`PATH`, `HOME`, an
  optional `CLAUDE_CONFIG_DIR`, the OpenRig seat identity and forwarded keys)
  and the pane's terminal, session and proxy/CA variables.
- **Managed bootstrap.** Before delivery the adapter marks the seat's working
  directory as trusted and onboarding as completed in Claude's state file,
  writing only when a flag is missing (`provisionManagedBootstrap`, `:1758`).
  It writes no permission settings. The Codex adapter also trusts the
  workspace, but not only when a flag is missing: every Codex
  `deliverStartup` with a working directory (`codex-runtime-adapter.ts:1522`,
  through `ensureManagedBootstrap`, `:2616`) rewrites `config.toml` with
  `trust_level = "trusted"` under `[projects."<path>"]` for the workspace
  path and its real path (`provisionWorkspaceTrust`, `:2999`). An existing
  `trust_level` there is replaced (`upsertCodexProjectTrust`, `:3465`); a
  project the file already defines another way (an inline table or dotted
  keys) is left as it is.
- **Readiness** (`checkReady`, `:932`): verifies tmux session alive (`:937`),
  captures the pane command and 40 pane lines, and assesses them with
  `assessNativeResumeProbe` (§3) through `assessManagedProbe` (called `:952`,
  defined `:1097`); ready only when probe `status === "resumed"`. The
  resume-launch verification loop `verifyResumeLaunch` (`:1236`) polls a
  **16-attempt** quick window (`:1243`), extended to the readiness timeout
  while a boot is still in progress (`:1382`), failing loudly with `recovery:
  "retry_fresh"` on `no_conversation_found` (`:1277–1286`) and with `recovery:
  "attention_required"` plus pane evidence on an `attention_required` probe
  (`:1302–1310`) — the adapter never relaunches on its own.
- **In-place handover readiness.** `assessInPlaceProbe` (`:1052`) qualifies an
  otherwise ready history probe only for the matching in-place launch (fresh or fork), binding and
  launch generation. The current pane must show a prompt, and `assessManagedProbe`
  must confirm the new launch's exact session token in the same foreground process
  across two observations, with the pane and launch still current. It reuses the
  existing managed identity proof, including its process fingerprint. A process
  label alone, old scrollback, an unavailable screen, an unreadable process list
  or an unidentified Claude process cannot admit the handover. Those cases stay
  `awaiting_runtime`; a positive identity conflict and visible approval or login
  gates keep their specific results. The handover waits within its existing
  readiness budget before sending the context packet.

  The in-place path requires the last `❯` prompt to sit inside Claude's complete
  input frame: its top rule directly above the prompt and a bottom rule below.
  A shell's echoed launch command cannot borrow an earlier header or input
  frame, even when the matching Claude process is already running. A header
  and prompt alone, or a partially drawn frame, remain pending. This may delay
  readiness until the full frame is visible; other launch paths keep their
  existing screen predicates.

  Previously, unavailable observations and ambiguous headerless prompts could
  retain the old ready result. `claude-fresh-in-place-scope.test.ts` now checks
  missing observations, unknown or changing process identity, retained UI above
  direct and script launch commands, partial frames, recovery and normal prompt
  controls. `claude-handover-readiness.test.ts` exercises the real handover
  service with migrated SQLite, modeled pane/process observations and one synthetic
  clock. Readiness and the later packet-submission receipt remain separate checks;
  these tests do not run a live Claude account.

### CodexRuntimeAdapter (`codex-runtime-adapter.ts:260`)

- `readonly runtime = "codex"` (`:261`).
- **Projects** to `.agents/` targets: `guidance_merge` → `<cwd>/AGENTS.md`,
  or into the launch's developer instructions when the launch chose them
  (`placeGuidance`, `:2801`; called `:2632`, `:1539`); `skill_install` and
  skill resources → the seat's skill root, `binding.seatSkillsRoot`, which is
  the `skills/` folder beside the seat's catalog in its own storage
  (`domain/startup-orchestrator.ts:599–600`), or
  `<cwd>/.agents/skills/<name>/` for a seat without one (`:1544`,
  `:2758`); plugins go to `.codex/plugins/<id>` (`:2761`).
- **Launches/resumes**: fresh = `codex[ --no-daemon]<posture>[<network>] -C
  <cwd> …` (`:1773`), then capture a fresh thread id (`:1800`); resume is built
  by `buildCodexResumeCore` (`:2286`) as `codex<daemon><posture> resume
  <token>[ <queueStateDirArg>] -C <cwd> …` (`native-resume-probe.ts:426`); fork =
  `codex<daemon><posture> fork<queueStateDirArg> <parentId> -C <cwd> …` (`:1721`). `--no-daemon`
  (`:2099`) comes first, and only when `codex --help` lists it
  (`domain/codex-daemon-support.ts`; an unreadable answer refuses the launch).
  `-m <model>` (`:1944`) and `-c 'model_reasoning_effort="<effort>"'`
  (`:1946`) are added when selected. With a thread id it returns `{ ok: true,
  resumeToken: threadId, resumeType: "codex_id" }` (`:1763`, `:1796`, `:1806`); a
  fresh launch whose thread id is not captured returns `{ ok: true }` with its
  applied launch but no token (`:1809`). Every Codex launch, fresh, fork or resume,
  also carries `-c check_for_update_on_startup=false`, so a managed seat leaves Codex
  upgrades to the operator (`kernel-authority.ts:119`, added to the posture at
  `codex-runtime-adapter.ts:1997`). When a config file Codex loads for the seat (the system's, its home's, the
  selected profile's, a project's or the managed one) names the person's conversation plugin, the posture also carries
  `-c plugins.openrig@openrig-app.enabled=false` (`conversationPluginOff`; restore's resume
  reaches it through `CodexResumeOptions.conversationPluginOff`), so the seat neither loads it
  nor stops at its hook review. Which files it reads (`visibleConfigLayers`) and what it reports
  (`codexConversationPluginPlan`: an unread file, a managed config that outranks the flag, an
  unknown or older Codex) travel in the launch's, restart's and restore's warnings.
- **Network default.** On the plain `-s workspace-write` floor,
  `domain/codex-network-default.ts` asks a one-shot `codex app-server` for the
  effective configuration; when it allows it, the launch adds
  `-c sandbox_workspace_write.network_access=true` (`:24`). Otherwise it adds
  nothing.
- Refuses `resumeToken` + `forkSource` together with a clear error
  (`:1668–1669`) — honors the mutual-exclusivity contract.

### TerminalAdapter (`terminal-adapter.ts:19`)

- `readonly runtime = "terminal"` (`:20`).
- **All operations are no-ops** — "the shell is immediately interactive"
  (`terminal-adapter.ts:15`): no-op `project`/`deliverStartup`, a
  `launchHarness` (`:34`) that returns `{ ok: true }`, and a `checkReady` that
  returns ready unconditionally (`:47–48`). Used for infrastructure nodes. A
  terminal node cannot fork: `launchHarness` refuses a `forkSource` with a
  clear error (`:38–43`), as the runtime-adapter docstring requires of
  adapters without fork (`runtime-adapter.ts:273–276`).

### Pi, Oh My Pi and stub adapters

- `PiRuntimeAdapter` (`pi-runtime-adapter.ts:89`), `runtime` `"pi"` (`:90`).
- `OmpRuntimeAdapter` (`omp-runtime-adapter.ts:7`) extends it with
  `runtime = "omp"` (`:8`).
- `OmpTuiRuntimeAdapter` (`omp-tui-runtime-adapter.ts`) launches the stock OMP terminal UI for members declaring `runtime: omp-tui`.
- `StubRuntimeAdapter` (`stub-runtime-adapter.ts:73`), `runtime` defaulting to
  `"stub"` (`:87`).

Pi and stub launch an OpenRig runner inside the seat's tmux pane (header
comments `pi-runtime-adapter.ts:5–14`, `stub-runtime-adapter.ts:1–14`). Pi
and Oh My Pi support fork and report `pi_session_file` or `omp_session_file`
resume tokens; the stub refuses fork and reports `stub_session`.

`createDaemon` constructs the adapters (`startup.ts:1438`, `:1440`, `:1459`,
`:1460`, `:1461`, `:1473`) and creates the terminal adapter inline in the runtime adapter
maps (`startup.ts:1663`, `:1762`); see `daemon-core.md` §4 "Startup sequence".

### Terminal providers

Opening a seat in a terminal app goes through `TerminalProvider`s under
`packages/daemon/src/domain/terminal/`, served by `/api/terminal`:
`HerdrAdapter` (`herdr-adapter.ts:464`), the default
(`terminal-service.ts:84`), and `CmuxProviderAdapter`
(`cmux-provider-adapter.ts:52`), which is best effort and refuses with
`cmux_unavailable` when cmux is not connected. A request that names no
provider takes the first of Herdr, then cmux, that is available and alive,
and stays on Herdr when neither is (`providerNameFor`,
`terminal-service.ts:506`); a named provider is used as named, and a request that names
a session stays on Herdr without probing. These place existing tmux
sessions in views; they do not launch harnesses.

`RexAdapter` (`rex-adapter.ts`) reuses a Rex session that still shows the view (when
asked with `reuseLive`, as the CLI does), or else opens it as a new Rex session through
the `rex` CLI (`rex --autostart=false api call <method> -`, `rex-transport.ts`):
it creates an empty session (`session.create`), adds one window per grid page
(`session.new_window`), and checks the tiles once after a short wait. It is used only when named;
the CLI and TUI name it when they run inside Rex (`openRexView`,
`packages/cli/src/terminal-window-rex.ts`), and an omitted provider never picks
it. It refuses with `rex_unavailable` when the Rex server does not answer.
Discovery (`server.version` and `server.status`) has a 1 s budget, and
`status()` and `liveness()` share one probe. A request whose reply is lost (a
timeout, a killed client, an unreadable reply) is `unknown`, not failed: the
adapter never closes a session on it and reports `rex_outcome_unknown`.
After the check, the local seats whose tiles opened go to `RexAgentStatusRelay`
(`rex-agent-status.ts`), which writes an OSC 7501 report to the tty of each tmux
client attached to the seat whose `client_termtype` (its XTVERSION reply) names
Rex. Later activity changes (the same hook-or-pane resolution that recovers
prompt wakes in `startup.ts`) are written to each Rex client that doesn't already
have that report; an unknown activity is written as `state=clear`. Every report,
a clear included, carries `id=openrig`, so it replaces and clears only OpenRig's
own record and leaves the agent's own report (the record without an id) and its
other records alone. A client the
relay has no record for (after a daemon restart, or one that moved from another
seat) gets the current report too, a clear included. After a partial write, the
next write to that terminal starts with ST to close the unfinished OSC. The relay
records what each client last took, and a sweep every 5 s lists a shown seat's
clients again, so a new client or a failed write is caught up without another
activity change. A seat found without a Rex client is looked at again when a Rex
view opens it or after five minutes; a failed `list-clients` leaves it as it was.
Herdr and Rex build their layout trees from one grid helper
(`buildTileGrid`, `tile-layout.ts`).

`HerdrAppProvider` (`herdr-app-provider.ts`) opens a view in a herdr-app
window (one provider per app home, cached in `startup.ts`). In the daemon it is
used only when named (`resolveHerdrAppProvider` in `terminal-service.ts`). Its
transport (`herdr-app-transport.ts`) sends one JSON line per
connection to `<app home>/herdr-app.sock` and reads the window's own "did not
answer" as `unknown`. A view is a child of OpenRig's stack in a derived
`layouts/rig.json` (`deriveRigLayout`, `herdr-app-layout.ts`), written
atomically, with viewers started by `hc run --bg --no-parent` and journalled
first (`herdr-app-state.ts`). Removal rewrites the file before a viewer ends,
and ends it only after the `rig-strip` mod's acknowledgement
(`<app home>/openrig/ack.json`) shows a layout without it. An `hc events`
watcher (`startup.ts`) turns a viewer that ended elsewhere into an ended cell.
Its four mods ship in `packages/daemon/assets/herdr-app/mods/` and are
installed by `herdr-app-install.ts`.

### Tmux server selection

Before reconciliation, `startup.ts` calls `selectTmuxServer` in
`domain/tmux-server-selection.ts`. `terminal.tmux_server` defaults to `inherit`;
`isolated` selects a socket derived from the canonical OpenRig home. Unset, a new home
whose first kernel boot finds another home's seats on the server it would inherit
isolates itself and keeps that server (see `docs/reference/tmux-servers.md`). The effective
choice is persisted in `tmux-server.json`. A registered live seat, or an
uninspectable old server, defers a requested change until a later restart. An
inherited start whose launching environment names a different server (a restart inside
another home's tmux session, or a plain-shell restart of a daemon first started inside
tmux) is deferred the same way, but only while this home's
seats are listed on the old server, and its record stays unpinned. Startup gives the
selection's note, and the startup reconcile's unseen seats and other homes'
namesakes (`startupServerMismatchNote`), to the kernel status `rig status` prints;
transcript capture isn't reattached to those namesakes.
The persisted `pinned` flag and active marker make isolation and migration records
mandatory, while ordinary inherited records remain advisory. Returning to inheritance
commits an unpinned record before clearing the marker, so offline cleanup cannot reuse
a stale inherited socket or keep enforcing a completed isolation choice.

`TmuxAdapter` receives the selection's `executionArgs` for both shell and argv
transports, including its direct probe/cleanup calls. They are empty for ordinary
`inherit` mode, preserving tmux's environment-based selection; `serverArgs` still
names the server for attachments. The opt-in control client uses the same execution
arguments for its connection, probes and fallback commands. The same startup choice feeds node
inventory, `TerminalService.status()` and previews, composed panes, shared TUI attachment and
CLI viewer management. Inherited SSH panes retain the remote-tmux replacement
wrapper and plain recovery command without requiring remote OpenRig. Isolated
SSH panes resolve the remote instance through its own `rig terminal attach`.
For isolation, self-attachment checks the caller's socket before binding;
offline destruction reads the persisted socket before removing state.

See [tmux server selection](../../reference/tmux-servers.md) for configuration
loading, first-upgrade migration, discovery scope and platform behavior.

## 3. Resume honesty

The daemon does not assume a harness resumed just because the launch command
ran. Three domain files (`packages/daemon/src/domain/`) carry the resume
assessment:

### `native-resume-probe.ts`

`assessNativeResumeProbe(input)` (`native-resume-probe.ts:474`) reads pane
command + pane content and returns one of four honest statuses
(`NativeResumeProbeStatus`, `:19`):

- `resumed` — runtime-specific indicators confirm a resumed session.
- `failed` — terminal failure (e.g. Claude printed "No conversation found" →
  code `no_conversation_found`, `:489–495`).
- `inconclusive` — we don't know yet (e.g. Claude trust gate, code
  `trust_gate`, `:521–527`).
- `attention_required` — alive and recoverable but **needs operator action**
  (e.g. Claude resume-selection prompt, code `claude_resume_selection_prompt`,
  `:496–502`). This is the proxy for "an operator must choose the
  conversation"; it is *distinct* from `inconclusive` and `failed` (comment
  `:16–18`).

Other codes include `bypass_consent_gate`, `claude_gated_grants_gate` (the
"gated grants" trust check, which is never auto-driven), `mcp_gate`, `login_required` and
`returned_to_shell` for Claude, and `codex_client_incompatible`,
`no_saved_session`, `codex_auth_refusal` and `model_selection_gate` for Codex;
an unknown runtime gets `unsupported_runtime`. For Claude, `assessManagedProbe`
(`adapters/claude-code-adapter.ts:1097`) upgrades an auto-mode or composer-only screen to
`resumed` only after a stable native process match on a single pane (a committed fork may
have several), or, with no launch record, after `proveWithoutLaunch`.

`buildNativeResumeCommand` (`:364`, via `buildNativeResumeDisplay`, `:333`) builds the
resume command per runtime: claude → `claude <posture> --resume <token> [--name <name>]`
plus any saved MCP arguments (`:349`); codex → `buildCodexResumeDisplay` (`:150`) over
`buildCodexResumeCore` (`:393`), i.e. `codex<posture> resume <token>` (`:426`); other
runtimes → `null` (`:361`).

At the adapter level (Architecture Rule 15, §4), the adapter's
`verifyResumeLaunch` returns `ok:false` with a `retry_fresh` recovery hint and
never relaunches itself. Acting on that hint is the caller's choice:
`StartupOrchestrator` retries once fresh on `retry_fresh` unless the caller
passes `allowFreshFallback: false` (`startup-orchestrator.ts:1045–1056`), and the
restore orchestrator passes `false` when a pod-aware node requested resume
(`restore-orchestrator.ts:3365`). Under `false`, only the runtime's own "no such
conversation" report starts fresh, and only when the caller passes
`freshOnMissingConversation` (`startup-orchestrator.ts:1030–1044`), which restore does
for a seat that never started (`restore-orchestrator.ts:1267`).

### `resume-metadata-refresher.ts`

`ResumeMetadataRefresher` (`resume-metadata-refresher.ts:73`) records which
sessions can be resumed, without overwriting a token it can't re-derive
exactly. `refresh(sessions, opts?)` (`:153`) works in two modes; in both, a Codex
session without a token gets its thread id captured (`:200–205`):

- **At shutdown** (default): for a Claude session it first reads Claude's live
  per-process session file; a matching id is stamped resumable and a different one
  replaces the token (`:210–218`). Only when that read gives nothing and a token is
  present does it run the probe (`:275–279`, `defaultProbeClaudeResume` `:409`) — a
  real launch of the resume command in a throwaway probe tmux session
  (`rigged-refresh-<name>-<ts>`, `:423`), returning
  `"resumable" | "not_resumable" | "inconclusive"`. The probe result is recorded
  without clearing the token.
- **`fillNullOnly`** (`:156`): a missing Claude token is filled from the
  status-line sidecar (or, when there is no sidecar, the per-process session file),
  and a present Claude or Codex token is re-stamped resumable only when it matches
  what the runtime reports. No probe runs.

### `codex-thread-id.ts`

Codex thread-id extraction (`codex-thread-id.ts`). Reads the Codex thread id
from the Codex *logs* SQLite databases in the Codex home (the caller's `codexHome`,
such as a seat's own `CODEX_HOME`, else `<home>/.codex`, `:580`):
`readCodexThreadIdFromCandidateHomes(...)` (`:89`) and `CodexThreadIdResolver` (`:118`)
→ `readCodexThreadIdFromLogs(...)` (`:466`) →
`resolveCodexDbPaths(homeDir, kind)` (`:578`), which globs
`logs_<N>.sqlite` (`:585`) and falls back to `logs_1.sqlite` (`:599`). The logged
thread ids are then checked against the `threads` table in `state_<N>.sqlite`
(falling back to `state_5.sqlite`, `:599`; query `:534`); an id is
returned only when exactly one CLI conversation matches (`:543`). Uses
`better-sqlite3` (`:6`). The resolver reads the default home first and only then
resolves the home dir by the harness PID (`defaultResolveHomeDirByPid`, `:33`).

## 4. Relevant Architecture Rules

The rule texts live in `architecture-rules-and-event-system.md` §1; this
section cites them by number with the adapter-level evidence checked for this
module.

- **Rule 1** — §2: **0** files in `adapters/` import Hono.
- **Rule 5** — restore picks a node's adapter by that node's own runtime: the
  saved startup context's runtime, else the node's (`restore-orchestrator.ts:3060`),
  used to choose the replay adapter (`:3233`).
- **Rule 13** — the readiness loop is `StartupOrchestrator.waitForReady`
  (`startup-orchestrator.ts:1515`; 1 s doubling to a 16 s cap), which calls each
  adapter's `checkReady` (§2). The timeout comes from the
  `runtime.readiness_timeout_seconds` setting (default 30, range 1–600,
  `domain/readiness-timeout.ts:3`).
- **Rule 14** — the probe's `attention_required` (§3) reaches the restore
  result through `HarnessLaunchResult.recovery` and `evidence` (§1), which
  become `RestoreNodeResult.status` (`types.ts:677`, `:721`) and
  `attentionEvidence` (`types.ts:724`). A startup's `continuityOutcome` is a
  separate field that also allows `forked` and `rebuilt` (`startup-orchestrator.ts:322`).
- **Rule 15** — adapters return `ok:false` and never relaunch (§2, §3);
  restore passes `allowFreshFallback: false` for pod-aware resume
  (`restore-orchestrator.ts:3365`), and a resume that concludes fresh, or whose runtime
  reports no such conversation, rolls back to zero sessions as `awaiting-decision`
  (`restore-orchestrator.ts:3406–3424`, `:3455–3480`); other failures stay `failed`.

## See also

- `daemon-core.md` — where `createDaemon` constructs the runtime adapters.
- `agent-spec-and-startup.md` — the `StartupOrchestrator` that calls these
  adapters and owns startup-action execution after `checkReady()`.
- `lifecycle-snapshot-restore.md` — how persisted resume tokens flow into
  snapshot/restore (resume vs rebuild vs fresh).
- `architecture-rules-and-event-system.md` — the full architecture rule list.
- Source roots: `packages/daemon/src/domain/runtime-adapter.ts`,
  `packages/daemon/src/adapters/{claude-code-adapter,codex-runtime-adapter,pi-runtime-adapter,omp-runtime-adapter,stub-runtime-adapter,terminal-adapter,yolo-mode,non-interruptive,kernel-authority}.ts`,
  `packages/daemon/src/domain/{native-resume-probe,resume-metadata-refresher,codex-thread-id,claude-managed-launch,codex-network-default,native-permission-store}.ts`,
  `packages/daemon/src/domain/permission-policy/policy-ref.ts`.
