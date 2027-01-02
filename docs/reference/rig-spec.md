# RigSpec Reference

Version: 0.2 (pod-aware)
Last validated against code: 2026-10-07, at the 0.6.6 cut `2620dea8` (whole document at `fcaf1f8e`; changes to its sources since then checked)
Source of truth: `packages/daemon/src/domain/rigspec-schema.ts`, `packages/daemon/src/domain/types.ts`, `packages/daemon/src/domain/launch-wrapper.ts`, `packages/daemon/src/domain/startup-validation.ts`, `packages/daemon/src/domain/permission-policy/policy-ref.ts`, `packages/daemon/src/domain/profile-resolver.ts`, `packages/daemon/src/domain/rigspec-preflight.ts`, `packages/daemon/src/adapters/kernel-authority.ts`, `packages/daemon/src/domain/native-permission-store.ts`, `packages/daemon/src/domain/codex-team-workspace.ts`

This is the canonical reference for the pod-aware RigSpec YAML format. Every field, validation rule, and default documented here was traced from the actual parser and validator code, not from prior documentation.

---

For choosing IDs, see [naming rigs, pods and seats](topology-naming.md). Keep the same
logical names in edges, startup instructions, workflow targets and runtime presets.

## Minimal Valid Example

```yaml
version: "0.2"
name: my-rig

pods:
  - id: dev
    label: Development
    members:
      - id: build
        agent_ref: "local:agents/impl"
        profile: default
        runtime: claude-code
        cwd: "."
    edges: []

edges: []
```

## Complete Example (all features)

```yaml
version: "0.2"
name: my-product-team
summary: A full product squad with orchestration, development, and review pods.

culture_file: culture/CULTURE.md

docs:
  - path: SETUP.md
  - path: README.md

startup:
  files:
    - path: guidance/team-norms.md
      delivery_hint: guidance_merge
      required: true
  actions: []

services:
  kind: compose
  compose_file: docker-compose.yaml
  project_name: my-product
  profiles: [core]
  down_policy: down
  wait_for:
    - url: http://127.0.0.1:5432/health
    - service: redis
      condition: healthy
  surfaces:
    urls:
      - name: App
        url: http://127.0.0.1:3000
    commands:
      - name: psql
        command: "psql postgresql://app:dev@127.0.0.1:5432/app"
  checkpoints:
    - id: postgres
      export: "docker compose exec -T postgres pg_dump -U app > {{artifacts_dir}}/postgres.sql"
      import: "cat {{artifacts_dir}}/postgres.sql | docker compose exec -T postgres psql -U app"

pods:
  - id: orch
    label: Orchestration
    members:
      - id: lead
        agent_ref: "local:agents/orchestrator"
        profile: default
        runtime: claude-code
        cwd: "."
      - id: peer
        agent_ref: "local:agents/orchestrator"
        profile: default
        runtime: codex
        cwd: "."
    edges: []

  - id: dev
    label: Development
    summary: Implementation and quality assurance pair.
    continuity_policy:
      enabled: true
      sync_triggers: [pre_compaction, pre_shutdown]
      artifacts:
        session_log: true
        restore_brief: true
      restore_protocol:
        peer_driven: true
        verify_via_quiz: false
    startup:
      files:
        - path: guidance/dev-sop.md
          delivery_hint: guidance_merge
          required: true
      actions: []
    members:
      - id: build
        agent_ref: "local:agents/impl"
        profile: default
        runtime: claude-code
        cwd: "."
        label: "Implementation Lead"
        model: claude-opus-4-6
        restore_policy: resume_if_possible
        startup:
          files:
            - path: guidance/impl-specific.md
              delivery_hint: send_text
              required: false
              applies_on: [fresh_start]
          actions:
            - type: send_text
              value: "Read your guidance and begin."
              phase: after_ready
              idempotent: true
      - id: qa
        agent_ref: "local:agents/qa"
        profile: default
        runtime: codex
        cwd: "."
    edges:
      - kind: delegates_to
        from: build
        to: qa

  - id: rev
    label: Review
    members:
      - id: r1
        agent_ref: "local:agents/reviewer"
        profile: default
        runtime: claude-code
        cwd: "."
      - id: r2
        agent_ref: "local:agents/reviewer"
        profile: default
        runtime: codex
        cwd: "."
    edges: []

edges:
  - kind: delegates_to
    from: orch.lead
    to: dev.build
  - kind: delegates_to
    from: orch.peer
    to: dev.qa
  - kind: can_observe
    from: rev.r1
    to: dev.build
  - kind: can_observe
    from: rev.r2
    to: dev.qa
```

---

## Top-Level Fields

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `version` | string | yes | — | Use `"0.2"`. Any non-empty string validates; a spec is treated as pod-aware because `pods` is an array. |
| `name` | string | yes | — | Rig name. Used in session naming (`{pod}-{member}@{name}`), snapshot identification, and spec library lookup. `rig up <spec> --name <rig>` launches the spec under another name instead (see below). |
| `summary` | string | no | — | Human-readable description. Shown in the spec library, review surfaces and `rig specs preview` (in `rig specs show` only with `--json`). |
| `culture_file` | string | no | — | Relative path to a rig-wide culture/constitution file. Must be a safe relative path (no `..`, no absolute). |
| `non_interruptive` | boolean | no | — | Pod-aware rig launch-warning default. With full-bypass Claude/Codex seats, true accepts or hides supported harness warnings using launch flags. Explicit CLI choices override this field; this field overrides the machine default. It does not grant permissions, change native settings files, or bypass login. |
| `seat_slice` | string | no | — | Linux/systemd hosts only, opt-in. `rig` starts every seat the rig launches, with or without `process_limits`, in a systemd user scope beneath the rig's own slice, `openrigseats-<rig>.slice` under `openrigseats.slice`, so a weight you set on that slice in your user manager covers the whole rig. `rig` is the only value; omit the key to keep today's launch paths. OpenRig sets no CPU weight. See "Seat grouping by rig" below. |
| `permission_policy` | string | no | — | Permission policy attached to the rig. Either a built-in (`builtin:locked`, `builtin:standard`, `builtin:open`, `builtin:yolo`, `builtin:auto`) or a safe relative path to a custom policy file (resolved from this spec's directory; no `..`, no absolute, no empty segments, each segment `[A-Za-z0-9][A-Za-z0-9._-]*`), or `none`, a recorded choice of the floor. Absent selects native Auto for newly created Claude teams without their own native rules; existing teams and other runtimes keep the defaults described below. A bare built-in name such as `yolo` is refused ("use 'builtin:yolo'"), and so is an explicit `null`. A custom file that is missing, unreadable or invalid isn't a validation error: it resolves to the floor, and preflight warns. A member may set its own `permission_policy` (not on a terminal member), which takes precedence over the rig-level one; there is no pod level. See "Attaching a permission policy" below. |
| `env` | map | no | — | Launch environment for every seat in the rig: `NAME: value` pairs. A member's own `env` overrides it name by name. Names match `^[A-Z_][A-Z0-9_]*$`, names starting `OPENRIG_` are reserved, and values must be non-empty strings (quote numbers and booleans). Values are not secret. See "Launch environment" below. |
| `managed_blocks` | map | no | `CLAUDE.md` | File that receives OpenRig's managed instruction blocks for Claude Code members. Only the `claude-code` key is accepted, with `CLAUDE.md` or `CLAUDE.local.md`. Codex, Pi and OMP members use `AGENTS.md`, except that a fresh Pi seat normally uses its own agent folder's `AGENTS.md` and a fresh Codex 0.164.0+ seat normally gets launch developer instructions; a link, a conflicting or unreadable Codex config layer, or a resume keeps the repository file. See [Codex guidance at launch](agent-startup-guide.md#codex-guidance-at-launch) and [Runtime Differences](agent-startup-guide.md#runtime-differences). See "Choosing the Claude instruction file" below. |
| `default_onboarding_pack` | boolean | no | Inherit `onboarding.default_pack.enabled` | `true` includes the two built-in onboarding pages for this rig and `false` omits them. The identity and context-entry guidance still applies. OpenRig records the choice with the rig, and restores keep the saved guidance selection. |
| `workspace` | object | no | — | The rig's workspace: `workspace_root` (required), `repos[]` of `{name, path, kind}` with `kind` one of `user`, `project`, `knowledge`, `lab` or `delivery` and unique names, an optional `default_repo` naming one of them, and an optional `knowledge_root`. Relative repo paths resolve against `workspace_root`. |
| `docs` | Doc[] | no | — | Documentation files that should travel with the rig. Included in rig bundles. Each entry has a `path` field (safe relative path). The engine does not consume these — they are for humans and agents setting up the environment before launch. |
| `startup` | StartupBlock | no | — | Rig-level startup files and actions. Applied to all members via the startup layering model. |
| `services` | ServicesBlock | no | — | Optional managed services (Docker Compose). When present, `rig up` boots them before any agent launches; `rig import` doesn't boot them. |
| `pods` | Pod[] | yes | — | At least one pod required. Each pod is a bounded context containing members and pod-local edges. |
| `edges` | CrossPodEdge[] | no | `[]` | Cross-pod edges connecting members in different pods. Must use fully-qualified `pod.member` IDs. |
| `watchdogs` | Watchdog[] | no | — | Recurring jobs the rig owns, each `{id, policy, target, interval_seconds, message}`. Only `policy: periodic-reminder` can be declared in this version. Each job is registered once its `pod.member` target has started. See "Recurring watchdog jobs" below. |

**Launching one spec under another name.** `rig up <spec> --name <rig>` creates the rig as `<rig>` instead of the spec's `name:`, so one spec can run as several rigs at once, for example `--name alpha` and `--name beta`, with seats `{pod}-{member}@alpha` and `{pod}-{member}@beta`. The spec file is not changed. The rig keeps the chosen name from then on: `rig ps`, `rig down alpha`, `rig up alpha --existing`, snapshots and restore all use it. The same checks as a launch without `--name` apply to the chosen name: a running rig of that name refuses the launch, and a stopped one is archived and replaced, as an explicit spec import does today. `--name` does not rename an existing rig, so the CLI refuses it with the name of an existing rig to restore, with a topology and with a GitHub bundle link. A library spec name works: `rig up starter --name beta` launches the library spec as `beta` even while a rig named `starter` exists. Over `--host`, pass the spec path or bundle file with `--name`. A spec that sets `services.project_name` refuses `--name`: every rig launched from it would share that Compose project, and `rig down` or a failed service boot of one would stop the others' services. Without `project_name`, each rig gets its own project. Two launches of the same spec started at the same moment can answer 409 (already in progress for this source) even under different names; start them one after the other.

### Starting one materialized seat

`rig import ./team.yaml --materialize-only` records the team without starting its harnesses.
For an automated preparation that may retry, save a UUID first and pass
`--operation-id <uuid> --json`; keep that same UUID, spec text, source root and other options on a retry.
Both receipts identify the original rig and nodes through `operation`; see
[HTTP operation correlation](operation-correlation.md#cli-no-launch-preparation) for capability checks and incomplete receipts.
For a seat that has never started, use its positional logical ID:

```bash
rig launch <rig-id> dev.lead --json
```

This starts only that seat, preserving the rig's node IDs and the other seats. The daemon retains
the materialized declaration and resolves its agent and startup files from the original source
root at launch time; keep those files available. Current saved model, effort and permission
choices take precedence over the retained declaration; launch reports the differences. A prior snapshot isn't required. Seats with
session history continue through restore. Explicit `--snapshot-id` and `--seats` use restore too.
`--plan` previews restore selection; it requires a snapshot and does not preflight this first start.
Rigs materialized by older daemons lack the retained declaration; this path doesn't retrofit them.

### Attaching a permission policy

Attach a policy to a rig with `permission_policy`, either at the rig level or on a member:

```yaml
# a built-in, by name:
permission_policy: builtin:standard

# or a custom policy file, by relative path (resolved from this spec's directory):
permission_policy: policies/my-cautious-dev.policy.md
```

Built-in policies (`locked` / `standard` / `open` / `yolo` / `auto`) are read-only and are
referenced as `builtin:<name>`. A custom policy lives in your own project and is
referenced by a safe relative path (no `..`, no absolute). A shipped example of the
custom shape is `packages/daemon/policies/examples/my-cautious-dev.policy.md` — copy it
into your project and edit it to taste.

This records a selection, not a live permission change. Flag-surface policies
select launch flags; config-surface policies still need native configuration
application and inspection. In particular, `builtin:yolo` selects Codex's
`danger-full-access` sandbox and `never` approval policy, and replaces
any `codex_config_profile` argument. See [practical permission choices](getting-started.md#opt-in-permissive-operation).

An explicit `rig seat set-permissions` choice overrides member/rig policy for
future managed launches of that stable seat; it does not rewrite this spec or
its inherited policy provenance. `inherit` removes that override. See
[per-seat permission mode](getting-started.md#per-seat-permission-mode).

### Per-member Claude tool rules

Claude members can record tool rules independently, even when they share a project folder:

```yaml
claude_permissions:
  allow: ["Bash(node lane-reader.mjs *)"]
  ask: ["Bash(git push *)"]
  deny: ["Read(./private/**)"]
```

This field accepts `allow`, `ask` and `deny` lists of native Claude rule strings. It is
also supported on legacy flat Claude nodes. `ask` goes into Claude's native `permissions.ask`:
Claude checks deny rules, then ask rules, then allow rules, so a matching ask rule prompts even
when an allow rule also matches. Which modes prompt for an ask rule, and which deny it, is
Claude's behaviour; OpenRig records and sends the rules and doesn't verify the effect. An empty
or absent `ask` is left out of the record, which keeps a seat without asks exactly as before.
Other runtimes, mode settings, arbitrary settings and parenthesized MCP rules are rejected. Shape
validation does not establish support by every Claude version.

An OpenRig that reads seat rules but lacks `ask` support (such as 0.7.24) refuses to launch, fork
or export a seat whose rules include `ask`, and refuses a spec that declares it, naming the key. An
OpenRig from before seat rules doesn't refuse: it leaves the recorded rules out of its launches
(see Downgrade below). Before downgrading, or before running
such a seat from an older daemon on another machine, record its rules without `ask`:
`rig seat set-permissions <seat> --rules <file without ask> --reason "<why>"`. The audit event
keeps the earlier rules, asks included, so they can be recorded again after an upgrade.

After composition, launches and resumes keep settings of at most 64 KiB inline, byte-identical.
Larger JSON values go through Claude's native `--settings` file form: a content-addressed 0600
file under OpenRig's seat-specific `state/claude-settings/` storage. OpenRig publishes the complete
file atomically and prunes older files only when their bytes still match their digest. It keeps
the current files and files named by captured live arguments. Continuations
can rewrite OpenRig's own unchanged files to apply the selected auto-mode block. For a seat with
recorded rules, cleared ones included, they also send its composed allow, ask and deny lists and the
team or kernel default's permission hook in place of the running ones, and keep the running
process's other permissions fields (such as `additionalDirectories`) and other hooks. Foreign files stay
opaque, and a continuation that can't apply the rules says so. A failed write falls back inline with a warning naming the size and failure, never a size
refusal. Rules are never truncated or dropped, and shared Claude settings are not changed.

The initial spec records the rules on the stable seat. For an existing seat, put the
complete replacement in a JSON file and use the existing audited permission command:

```sh
rig seat set-permissions dev-reader@team --rules member-rules.json --reason "Select the reader lane"
rig seat status dev-reader@team --json
```

Choose either `--rules` or `--mode`, never both. Empty allow, ask and deny lists clear the
seat's rules. Updating rules leaves the permission mode, running process and history
unchanged; they apply at the next separately authorized managed launch or resume.
Restore and same-seat handover read that same record, and so does a same-conversation
relaunch that keeps the running Claude's options, such as a provider switch: it sends the
recorded rules instead of the permissions the running process started with. A fork copies the source's
currently recorded rules independently, including retained-seat updates. Export
contains the current record. An invalid or unreadable record refuses that seat's
launch, fork or export with a repair message rather than silently omitting its denies.

OpenRig composes these rules into its one operational `--settings` value, preserving
team/kernel defaults, hooks and managed-compaction settings. It never writes them
into the shared project's Claude settings. Without the field or a recorded update,
launch arguments are unchanged. Status reports the next-launch plan and lists the
added rules; it does not verify native enforcement.

Rules add to inherited native permissions; an allow list cannot withdraw broader
user or project grants. In bypass mode, allows do not constrain access. Managed
policy and installed mods can change rule behavior; see [Claude's permission
precedence](https://code.claude.com/docs/en/permissions#precedence-among-rules-hooks-and-mods).
These are native tool rules, not OS-user or credential isolation. Native acceptance
and effects must be checked on the Claude version and configuration being used.

**Downgrade:** a file-backed SQLite and launch-composition check against the
pre-feature reader at `75c1f045` found that it can open the upgraded database but
omits the recorded rules from launch arguments. This pair is not
restriction-preserving. The stored bytes survive and the supporting reader recovers
them; a process already launched by older code is unchanged. Keep a copy of the
intended rules and establish equivalent native restrictions before using an older
managed-launch path. Other version pairs and native enforcement need their own checks.
The launch still uses inline JSON, subject to the operating system's argument-size
limits.

### Refuse unanswered Claude permission prompts

On [Claude Code 2.1.319+](https://code.claude.com/docs/en/settings-reference#permissions-denyinsteadofprompting), `rig seat set-permissions <seat> --deny-instead-of-prompting true|false|inherit --reason "<why>"` saves the choice for its next launch without restarting it: `true` refuses calls that would prompt, and `inherit` clears only this seat's choice.
`false` and `inherit` cannot cancel `true` in user, managed or authored `--settings`; the rig-file key is `claude_deny_instead_of_prompting`.
`rig seat status` shows saved versus last-passed values, not proof of native enforcement; unreadable launch settings stay unchanged with a warning, and OpenRig adds no hook or refusal journal.
An in-place restart plan shows this choice and includes it in its fingerprint, but does not compare the composed settings to decide a restart is needed. To apply it now while keeping the conversation, use `rig seat restart <seat> --keep-conversation --restart-anyway --reason "<why>"`; Claude's native true precedence still applies. A running Claude's `--bare` or `--safe-mode` is retained on restart: the saved choice is not passed and a warning explains why. An unobserved last-passed value is listed under unknown only when a true or false choice is saved, not for inherit or an unavailable saved value.

### Per-member Claude auto mode settings

A Claude member can carry its own [`autoMode` block](https://code.claude.com/docs/en/auto-mode-config),
which steers the auto mode classifier. Claude reads `autoMode` from user settings, managed
settings and `--settings`, but not from a project's `.claude/settings*.json`. OpenRig passes the
block in the seat's `--settings`, so it applies to this seat only:

```yaml
claude_auto_mode:
  environment:
    - "$defaults"
    - "Source control: github.com/acme; pushing issue branches and opening PRs is routine for this team"
  soft_deny: ["$defaults", "Never run database migrations outside the migrations CLI"]
  classifyAllShell: false   # optional
```

The field takes Claude's own keys: `environment`, `allow`, `soft_deny` and `hard_deny`, each a
list of prose entries, and `classifyAllShell` (true or false). It is also supported on legacy
flat Claude nodes. Other runtimes and other keys are refused. Entries are prose the classifier
reads, not tool patterns. Use `claude_permissions` for tool rules.

For an existing seat, put the complete replacement block in a JSON file:

```sh
rig seat set-permissions dev-build@team --auto-mode auto-mode.json --reason "Trust the team's GitHub org"
rig seat set-permissions dev-build@team --clear-auto-mode --reason "Back to user settings only"
```

Each change is audited. It applies at the next managed launch or resume, and it leaves the
permission mode, running process and history unchanged. Restore and same-seat handover read the
same record. A fork copies the source's current block. Export writes the current record for
Claude members only. On another runtime, the block stays dormant and applies again if the seat
switches back to Claude.

How Claude combines the block with your other settings:

- **Scopes add up.** Claude adds the seat's entries to the entries from your user and managed
  settings. The seat block can't remove those entries. It's additive, not a hard boundary, though:
  Claude treats `allow` entries as exceptions to `soft_deny` entries from any scope, so the seat's
  `allow` can override a user or managed `soft_deny`.
- **`$defaults` decides the built-in entries.** Claude puts its built-in entries for a section
  where any scope lists `"$defaults"`. A non-empty list without `"$defaults"` drops the built-in
  entries for that section, unless another scope keeps `"$defaults"` there. The built-in
  `soft_deny` entries include force-push protection.
- **An empty list adds no entries.** Claude's docs say a list without `"$defaults"` replaces the
  built-in entries, but Claude Code 2.1.322 kept them for an empty list, so OpenRig warns that it
  may replace them. `--clear-auto-mode` only stops OpenRig passing a block. Neither removes user or
  managed entries.

OpenRig warns when a list leaves out `"$defaults"`, or when an entry looks like a tool rule, in
`rig spec validate`, `rig up --plan`, the `set-permissions` output and `rig seat status`. It never
adds `"$defaults"` for you or refuses the block. `rig seat status` shows the saved block and the
block the current occupant's launch sent, and notes when the next launch isn't planned in auto
mode. To see the classifier's effective lists for a block, run the `claude --settings '…'
auto-mode config` command that status prints. It shows the lists as they would be where you
run it, so your user and managed settings are included.

If the saved block can't be read, the seat still launches, resumes, forks and exports without it.
The launch result, `rig seat status`, the fork result and the exported file say the block wasn't
sent or carried. Set it again with `--auto-mode`, or clear it with `--clear-auto-mode`.

### Per-member Claude denied MCP servers

A Claude member can name MCP servers. OpenRig passes these names to Claude Code as
`deniedMcpServers`, in the seat's `--settings`, so the list applies to this seat only. A server that
comes from a role is denied only under its full name, `openrig_<hash>_<server>`, which the launch
prints. The list stops no other server:

```yaml
claude_denied_mcp_servers: ["claude.ai Slack", "github"]
```

The list holds at least one server name. Empty names, leading or trailing whitespace, and C0 control
characters or DEL are refused. The list has no size limit. It is also supported on legacy flat
Claude nodes, and refused on other runtimes. A member with `claude_mcp: none` loads no MCP servers,
so a list there has nothing to deny and `rig spec validate` says so.

Claude Code doesn't start with settings over 2 MiB (2,097,152 bytes, measured on Claude Code 2.1.358),
so OpenRig checks the settings it is about to send, with everything else in them. When the list would take
them over that, the seat launches without it, and every other setting is sent as usual. A person's own
settings file that is too large once OpenRig's additions are in is sent as it is, without those
additions. A relaunch that reuses the running Claude's arguments keeps the list already in them: a
handwritten one always, and OpenRig's own when it fits. The launch warns, and `rig seat status` shows
what was sent and why the saved list wasn't applied. A shorter list, or clearing it, is the way out.

For an existing seat, give the complete replacement list, quoting a name that has spaces:

```sh
rig seat set-permissions dev-build@team --denied-mcp-servers "claude.ai Slack" github --reason "This seat needs neither"
rig seat set-permissions dev-build@team --clear-denied-mcp-servers --reason "Back to user settings only"
```

Each change is audited. It applies at the next managed launch or resume, and it leaves the
permission mode, running process and history unchanged. Restore and same-seat handover read the
same record. A fork copies the source's current list. Export writes the current record for Claude
members only. On another runtime, the list stays dormant and applies again if the seat switches
back to Claude.

- **Claude Code matches the names, not OpenRig.** Its documentation says a `serverName` entry
  [matches exactly](https://code.claude.com/docs/en/managed-mcp#how-servername-entries-match), and
  that a server denied in managed settings, user settings or `--settings`
  [is blocked](https://code.claude.com/docs/en/managed-mcp#how-a-server-is-evaluated). In our tests
  on Claude Code 2.1.354 and 2.1.357, matching was case-sensitive and an unknown name was ignored
  without an error, so check the spelling against the names Claude's `/mcp` shows.
- **Claude doesn't call it a security control.** Its documentation calls a `serverName` entry "not a
  security control".
- **A claude.ai connector is named by its display name,** which can change. Claude's documentation
  isn't consistent on whether a `--settings` entry blocks connectors. Denying one connector by name
  worked in our terminal checks on 2.1.331 and 2.1.357; other session types weren't checked.
- **Clearing only stops the list.** `--clear-denied-mcp-servers` only stops OpenRig passing a list.
- **The saved record decides.** A relaunch that keeps the conversation reuses the running Claude's
  arguments. OpenRig sets or removes `deniedMcpServers` in the last `--settings` value only, which is
  the only one Claude reads. A saved list replaces the whole key there, including entries added by
  hand with `serverUrl` or `serverCommand`. With no saved list, OpenRig removes only the list it sent
  itself: a `deniedMcpServers` written by hand is kept with a warning, so clearing a list that was
  never saved doesn't remove it. There is one exception. When that last `--settings` is a file that
  isn't OpenRig's own, or that changed since OpenRig wrote it, OpenRig can't replace or remove the
  file's `deniedMcpServers`. It warns, and `rig seat status` shows the sent list as unknown until the
  next ordinary launch.
- **A first-start retry keeps the saved list.** It launches with the seat's saved list, doesn't save
  the member's, and warns when the two differ.
- **`claude_mcp: none` leaves nothing to deny.** `rig spec validate` says so, and so does
  `rig seat set-permissions` when it saves a list on such a seat.
- **An in-place restart doesn't apply a new list.** `rig seat restart --keep-conversation` reuses
  the launch-time arguments. `rig seat status` shows the saved list and the list the current
  occupant's launch sent, so the two differ until the next managed launch or restore.

If the saved list can't be read, the seat still launches, resumes, forks and exports without it.
The launch result, `rig seat status`, the fork result and the export say the list wasn't sent or
carried. A YAML export says it in a comment at the top of the file. A JSON file has no comments and a
template drops them, so `rig spec show --json` and `--as-template` print it as a warning on stderr and
the file itself doesn't show it. Set the list again with `--denied-mcp-servers`, or clear it with
`--clear-denied-mcp-servers`.

### Per-member Codex permissions

Codex members can record their own sandbox and approval choice, even when they share a project folder:

```yaml
codex_permissions:
  sandbox: workspace-write        # workspace-write or read-only
  approval: never                 # never, on-request or untrusted (untrusted: Codex before 0.149.0)
  network_access: false           # workspace-write only
  writable_roots: ["/abs/lease"]  # workspace-write only; absolute paths
  exclude_tmpdir_env_var: false   # workspace-write only
  exclude_slash_tmp: false        # workspace-write only
```

OpenRig emits this envelope as explicit `-s`, `-a` and `sandbox_workspace_write.*` flags on
every managed launch and resume of the seat (fresh, both resume paths, restore and same-seat
handover), so a named `codex_config_profile` or a policy posture doesn't override those fields.
Omitted workspace-write fields are recorded as `false` or `[]` and emitted as such. Full access
is not an envelope: it stays the `full_bypass` mode. The envelope is the seat's explicit choice,
so team and kernel launch defaults don't apply to it, and status names the policy posture or
ambient `OPENRIG_YOLO` it replaces. With workspace-write, OpenRig still adds its queue-state root
and, on a fresh launch, git metadata folders; with read-only it adds no writable roots. It adds
no network setting of its own. Codex's implicit roots (the working directory and temporary
folders) still apply: this is a native sandbox and approval selection, not a complete
filesystem or credential-isolation guarantee. OpenRig's tests prove these launch flags, not
that Codex enforces them, so check the seat's actual behaviour before relying on a narrower
envelope. An OpenRig older than 0.7.3 doesn't read a recorded envelope, so after a downgrade
the seat launches without it. The field is also supported on legacy flat Codex nodes; other
runtimes reject it.

Codex 0.149.0 retired the `untrusted` approval: it refuses `-a untrusted` and the same choice in
its configuration. On those versions OpenRig doesn't start a seat whose approval is `untrusted`;
the launch says why and names `on-request` and `never` instead. With `on-request`, OpenRig also
names you as the seat's approvals reviewer, as on the plain floor (see the
[agent startup guide](agent-startup-guide.md)).

A seat in a narrower sandbox still has to run `rig` and reach the OpenRig daemon, which `rig`
talks to over 127.0.0.1: `rig up`, `rig up --plan`, a seat's first `rig launch` and
`rig seat set-permissions` warn, and carry on with the permissions as written, when a Codex
seat's permissions don't let it read the OpenRig home, the rig install or node, or leave
network off (read-only never has network). The node they check is the one the daemon runs on,
while `rig` in the seat runs on the first `node` on the seat's own PATH, so that part of the
warning is conditional: check with `rig whoami` inside the seat.

For an explicit filesystem policy, use `filesystem` **instead of** `sandbox` and its
workspace-write fields. This is the same per-seat selection and audited setter:

```yaml
cwd: /workspace/shared
env:
  CODEX_HOME: /accounts/codex       # existing account home; never copied
codex_permissions:
  approval: never
  filesystem:
    ":minimal": read
    ":workspace_roots": write
    "/workspace/shared/private": deny
  network_access: false
```

The mapping accepts native `read`, `write` and `deny` values at absolute paths,
`~/path`, or `:root`, `:minimal`, `:workspace_roots` (alias `:project_roots`),
`:tmpdir` and `:slash_tmp`.
It must be nonempty; nested subpath maps and arbitrary Codex settings are not part
of this option. Omitted network access becomes `false`. Include the read access
your tools and installed Codex executable need; this custom profile adds no
workspace, temporary, queue-state or seat-folder write grants of its own. When
it lets the seat write its working folder, OpenRig adds a write rule for the
seat's Git directories, the same ones a plain workspace-write seat gets through
`--add-dir`, because Codex keeps `.git` read-only inside a writable root unless
the profile names it. Naming a Git directory yourself, for example as `read`,
keeps your rule and Codex's protection. Native Codex decides whether the host can enforce the supplied rules.

On Linux with Codex 0.171.0, account for two native sandbox shapes:

- A single-file `write` grant fails because Codex tries to mount protected metadata
  below that file (for example, `README.md/.git`). Use a folder the person has
  agreed the seat may write, and put its outputs there; do not expand a file-only
  restriction without their choice.
- A `deny` on a missing `.git`, `.agents`, `.codex` or `.aws` directly inside
  a folder granted `write` conflicts with Codex's own missing-path mask. Create
  that directory before launch and keep the `deny` rule.

Filesystem approval accepts `never` or `on-request`; the retired `untrusted`
approval is rejected before the selection is saved.

OpenRig emits the policy as invocation-local `permissions.openrig-seat` and
`default_permissions` overrides, with the selected approval. It writes no policy
file, so two seats can share both `CODEX_HOME` and `cwd` without overwriting each
other. Clearing the selection changes only that seat's record. Existing
account-scoped `codex_config_fragment` resources and their root-key rejection
stay unchanged.

Before dispatch, OpenRig compares Codex's native configuration with the seat's
selection. Positive evidence of access widening, a conflicting profile or
approval choice, an excluding managed allowlist, or a missing/empty selected
profile refuses launch. Compatible managed defaults and allowlists, harmless
descriptions and provably narrower flat rules are accepted. Legacy sandbox
settings are inert under the invocation's explicit permission-profile selection.
Null fields are treated as absent, including unfamiliar optional fields.
Managed `defaultPermissions` is a fallback, not a forced selection; the
effective profile and managed allowlist determine whether the agent's choice holds.

A timeout, reader failure, unfamiliar representation or unsupported managed
requirement continues with the authored flags and reports `policy not verified:
<reason>` in the launch observation and status. The policy is never dropped or
swapped, and account/project settings are never edited to make the check pass.
Absent selection or approval fields, unfamiliar approval strings or profile formats,
and unclear overlap between native selectors and authored path rules are also unverified.
An authored selector that may cover an extra grant is considered before a literal
ancestor would reject that grant, except that an explicit non-root deny ancestor
always takes precedence over possible selector coverage. A full-root deny, written
as `/` or `:root`, is a default narrower grants may refine: possible authored
selector coverage stays unverified, while a proven outside grant still refuses.
Codex 0.167.2's `:minimal` adds system read defaults, not `/home` or `/Users`
user-data coverage; extra grants there under a root deny or with no root rule still refuse unless
another authored rule may cover them. Other minimal-path coverage stays unexpanded.
Duplicate aliases from a
lower layer leave their own coverage unverified; they do not hide a known widening
at another path.
Inconclusive coverage warnings name the extra rule and access. An excluding managed
allowlist is reported before an effective selection or approval mismatch.
Concrete refusals name the conflicting rule and offer a remedy; handover preserves
that remedy while leaving the predecessor running.
Without an explicit `CODEX_HOME`, OpenRig resolves the normal account home and
pins it for both the read and launch; an unresolvable home is reported as
unverified. A named `codex_config_profile` is retained but unverified because the
native reader cannot load that layer on this path. A `launch_wrapper` is also
retained and unverified: it may change the effective home/configuration, so a
read without that wrapper cannot certify the launch.

The filesystem selection replaces permission-mode and team/kernel defaults,
including ambient YOLO. Fresh launches, both resume paths and restore emit the
same selection. A rebuild uses the saved filesystem policy ahead of an observed
predecessor sandbox; clearing or replacing the policy after a snapshot takes
effect on restore. Status reports the plan and its limits, not observed native
enforcement. Handover checks the successor's filesystem selection before
signaling the predecessor; a concrete conflict leaves that predecessor running.
Configuration can change between the preflight and native startup;
the read and launch are not atomic. Codex's sandbox governs local command
execution, not every connector, account or external service.

For an existing seat, put the envelope in a JSON file, or change its profile, with the existing
audited permission command:

```sh
rig seat set-permissions dev-impl@team --codex-permissions envelope.json --reason "Narrow the implementer"
rig seat set-permissions dev-impl@team --codex-profile lease-impl --reason "Use the lease profile"
rig seat status dev-impl@team --json
```

Choose one of `--mode`, `--rules`, `--codex-permissions` or `--codex-profile` per call. A seat
keeps one explicit permission choice: setting an envelope replaces a recorded mode, and setting
a mode (including `inherit`) clears the envelope, in the same audited write that names both.
A runtime switch keeps the envelope while the seat runs Claude Code and applies it again when
`rig seat set-runtime` brings the seat back to Codex. A switch back to Codex with an explicit
`--permission-mode` replaces the envelope when the switch commits, and the switch's plan and
event name it. A switch that doesn't commit leaves it in place.
A profile name is separate from the envelope and from approval: a resumed conversation keeps
its saved approval unless an envelope sets one. `--codex-profile inherit` clears the profile.

The profile command checks the profile in the config home this seat's launches use: the seat's
own `CODEX_HOME` when its `env:` declares one, else the daemon's explicit `CODEX_HOME`. There it
reports an absent file (Codex loads it as an empty layer, so base config applies), records the
file's hash so a later check can report a change, and refuses a profile that fails to load,
keeping the previous one. When neither sets a `CODEX_HOME`, a seat's pane keeps its own, and the
command reports the profile as unverified rather than checking a different home. Every launch
still runs the native profile check.

Updates leave the running process and history unchanged; they apply at the next separately
authorized managed launch or resume. Restore reads the seat's current record, so an older
snapshot doesn't bring back a replaced profile. A fork copies the source's current profile and
envelope independently. Export contains the current record. A new generation from `rig up
<spec>` starts from the spec. An invalid or unreadable envelope refuses that seat's launch, fork
or export with a repair message rather than launching broader. Without the field or a recorded
update, launch arguments are unchanged.

**Downgrade:** an older OpenRig keeps the stored envelope but doesn't read it, so its launches
of the seat use the earlier posture decision, which can be broader. This is not
restriction-preserving. Keep a copy of the intended envelope and establish equivalent native
restrictions before using an older managed-launch path. Native enforcement must be checked on
the Codex version and configuration being used.

### Team launch defaults

Newly created Claude teams, including starter and factory, record native Auto
as their default and launch with `--permission-mode auto`. This applies when neither
the rig nor the member declares a permission policy, the member has no native
permission rules of its own, and the seat has no saved permission choice.
Auto lets Claude decide which actions can proceed; it is not bypass mode and
does not promise that no prompt will appear. User, project and managed settings
still apply. OpenRig records this choice on each Claude seat, so managed resumes
and restores keep it. If its capability or launch context cannot be read, or the installed
harness does not advertise Auto, OpenRig reports that Auto is unavailable and uses the prior launch defaults for that launch.
It does not replace an unreadable saved choice. Existing teams, added seats in an existing team, explicit
Manual/custom choices, the kernel and other runtimes are unchanged. `rig up <rig name>`
restores an existing team; re-importing a stopped team’s YAML creates a new team generation.
A policy or native rules you select later take precedence over OpenRig's automatic
Auto default. A mode you explicitly select with `set-permissions` still takes
precedence over a policy.

To choose Manual for a Claude seat's next managed launch, use
`rig seat set-permissions <seat> --mode manual --reason "Prefer Manual" --operator <your-name>`.
The `--operator` flag records who made the choice when you run it outside a managed seat.
This saves the choice without changing a running process. Before a new pod-aware
team's first launch, use `rig import <rig.yaml> --materialize-only` to create its
seats without starting them, select Manual for each Claude seat, then use
`rig launch <rig> <node>` for each seat after launch is authorized. Here `<node>`
is its logical ID, such as `dev.worker`. The operator can do this for you. Check `rig seat status <seat>`:
planned permissions are separate from the native mode actually observed.

The earlier allowance-based default still applies to existing non-kernel
Claude seats without an explicit choice, and to Codex seats without an authored
policy, native selection or named profile. A recorded `builtin:standard` or
`builtin:open` also keeps that default when no per-seat choice or native rules
replace it. The member's policy decides over the rig's. Other explicit policies,
including `none` and `builtin:locked`, keep their meaning. These allowances are
derived at launch rather than saved as a user selection.

Under that earlier default, Claude keeps `acceptEdits` and receives inline session settings allowing ordinary
`rig` commands, project reads and common project test commands (for example,
`npm test`, `pnpm test`, `pytest`, `go test` and `cargo test`). Lifecycle commands
such as `rig up`, `rig down`, `rig restore`, `rig bundle install` and seat stop or
handover ask through a session `PreToolUse` hook, and so do the commands that choose
or answer a permission (`rig seat set-permissions`, `rig seat decide-permission` and
`rig policy apply`). Their literal help forms, such
as `rig down --help`, `rig bundle install -h` and `rig help down`, run without
that lifecycle prompt. Native personal, project and managed deny/ask rules still
apply; OpenRig does not remove or override them.

For allowances, the hook recognizes literal command words (including quoted or absolute paths),
leading environment assignments that do not change executable lookup or startup,
and `env`, `command` and `exec` wrappers without options other than `--`.
Relative executable paths and assignments such as `PATH` or `NODE_OPTIONS` stay
with native checks. The same existing team allowances apply after spelling
normalization; project `node_modules/.bin/vitest` and `jest` paths match their
existing `npx` allowances. It does not automatically allow pipelines, command
substitutions, redirects, heredocs, shell functions or other unrecognized syntax.
Lifecycle prefixes are checked at every word position, including after wrappers,
control-flow words and CLI argument separators. A `--` separator before or after
the subcommand ends option parsing, so a later `--help` is an operand and still
asks. Ask detection also scans with comment text retained, so a `#` inside a
substitution does not hide a later lifecycle command. Unquoted prose or comments
containing a lifecycle command may also ask; ordinary trailing comments do not
change allowance matching. Quoted messages and quoted heredoc bodies remain data.
Arithmetic shifts are not treated as heredoc operators. These are command
allowances, not containment: a project's test command can execute code. The
hook and allowances are passed with `--settings` at launch, including resume
and fork; nothing is written to personal or project permission files.

If the helper asset is missing at launch, OpenRig falls back to the native lifecycle
ask rules; help can prompt in that fallback. A helper that disappears or times out
after launch cannot supply a decision, leaving Claude's remaining native rules
in effect. The hook is a convenience policy, not a containment boundary.

Claude sessions launched with a named `team` or `kernel` hook policy read the
installed built-in lists on each Bash hook call. Replacing those files at the
same path changes the hook's lists on its next call; native inline allowances
remain as launched. Sessions launched with an encoded policy keep their launch
lists. A session retaining a versioned runtime path continues to use the files
at that path, so installing another version elsewhere does not change its hook.
This does not reload all permission settings in a running session.

An in-place rollback to a hook from before named policies has a different effect:
that helper cannot read `team` or `kernel` and returns no hook decision. Lifecycle
asks can then disappear under the native `Bash(rig:*)` allowance. Relaunch affected
Claude sessions before relying on those asks after such a rollback. Native
personal, project and managed restrictions are not removed. This applies when
the rollback replaces the hook at the path a running named-policy session uses;
it does not describe every rollback or sessions using a retained versioned path.

Codex keeps `workspace-write` with its existing approval policy and receives the
configured OpenRig workspace root plus its pod's shared state directory as
additional writable directories. The team workspace preparer creates missing
directory ancestors and excludes the home directory and its ancestors from its
prepared scopes. Unavailable optional directories are warned about and omitted
from that list without blocking launch. When no prepared scopes remain, the
runtime adapter retains its existing pod-state `--add-dir` fallback, which this
step does not prepare. This does not modify Codex permission files or enable
non-interruptive mode.

**Codex lifecycle commands do not gain a new approval rule.** With Codex's
existing `on-request` policy, non-escalated sandboxed commands, including
`rig up` and `rig down`, can run without asking. This default addresses writable
workspace access; it does not promise a lifecycle confirmation prompt.

### Built-in permission policies

The five built-ins live in `packages/daemon/policies/builtin/`. Action names are the
policies' own semantic classes.

| Policy | Surface | Runs without asking | Asks a person | Denied |
|--------|---------|---------------------|---------------|--------|
| `builtin:locked` | config | `run_toolchain` (npm, node, tsc, tests, lint), `rig_up`, `rig_down` | nothing | everything else (`default_posture: deny`) |
| `builtin:standard` | config | everything not listed, including `push_to_remote` (`default_posture: allow`) | `create_pr`, `publish_package`, `merge_or_release`, `force_push`, and the destructive class | nothing |
| `builtin:open` | config | everything, including PRs, publishing, merges and force pushes (`default_posture: allow`) | the destructive class only | nothing |
| `builtin:yolo` | flag (`launch_posture: full_bypass`) | everything; the runtime's permission prompts are bypassed at launch | nothing | nothing |
| `builtin:auto` | flag (`launch_posture: auto`) | Claude runs with `--permission-mode auto`; Codex, Pi and OMP launch at the floor | Claude: decided by auto mode; others: as at the floor | Claude: decided by auto mode; others: as at the floor |

The destructive class is `delete_everything`, `drop_persistent_store` and
`reset_or_discard_vcs`; `builtin:locked`'s list also names `delete_files` and `force_push`.

**At launch.** `builtin:yolo` selects Claude `--dangerously-skip-permissions`, Codex
`-s danger-full-access -a never`, and Pi `--approve`. `builtin:auto` selects Claude
`--permission-mode auto`, while Codex and Pi do not have an auto mode and launch at the floor.
Every other seat launches at the floor (a non-kernel seat with no policy also gets the
[team launch default](#team-launch-defaults) above):
- Claude `--permission-mode acceptEdits`;
- Codex `-s workspace-write`, or `-p <profile>` when the member sets
  `codex_config_profile`, in which case the profile governs its own sandbox;
- Pi `--no-approve` by default.

Seats of the rig named `kernel` are the exception. With no member or rig policy, no
per-seat choice and (for Codex) no named profile, Claude launches in `acceptEdits` with a
per-launch `--settings` allow list for its file tools and operational commands, and Codex
launches with `-s danger-full-access -a never`, plus per-launch `-c` overrides that hide its
full-access and GPT-5.1 migration notices, whatever the rig's non-interruptive choice.

**Config-surface policies are recorded, not applied at launch.** The seat still starts at
the floor: with the [team launch default](#team-launch-defaults) for `standard` and `open`,
and without it for any other. The plan's line for that seat says which. The `allow`, `ask` and `deny` rules take effect once they are translated into the
runtime's native settings. The `applying-a-permission-policy` skill in `openrig-core` does
that translation, with per-runtime limits. For example, Claude's prefix rules can't
reliably tell `git push --force` from `git push`. An `ask` waits for a person, so it pauses
an autonomous seat. Standard suits interactive work, and the policy files point
autonomous teams to Open or YOLO.

**Pi has no permission policy.** `--approve` and `--no-approve` set Pi's resource trust. The
OMP variant maps that trust to its approval mode: `yolo` under `--approve`, otherwise
`always-ask`.

**A custom policy file** is Markdown with frontmatter: `policy_schema_version: 1`, `name`,
`source: custom`, `description`, and `surface`.
- `surface: flag` adds `launch_posture` (`floor`, `full_bypass` or `auto`).
- `surface: config` adds `default_posture` (`allow`, `ask` or `deny`) and the `allow`, `ask`,
  `deny` and `destructive_class` lists (`[]` for none).

**Claude Code's own checks.** The first time Claude Code starts an interactive session
with permissions bypassed, it shows a warning dialog asking you to accept responsibility;
declining exits. OpenRig reports such a seat as `attention_required` and holds its startup
context for `rig seat continue`; `rig up --non-interruptive` or `rig bundle install
--non-interruptive` accepts the warning with a launch flag instead (see
[non-interruptive mode](non-interruptive-mode.md)). That choice is saved on the rig, not in
`rig.yaml`. On Linux and macOS Claude Code refuses that mode when run as root or under `sudo`,
except inside a recognized sandbox. See Claude Code's
[Choose a permission mode](https://code.claude.com/docs/en/permission-modes#skip-all-checks-with-bypasspermissions-mode).

### Launch environment

`env:` sets environment variables for the seats of a rig, so a team can share a setting such as a feature flag, a region or a log level without every member hand-editing a shell profile. Declare it on the rig, on a member, or both:

```yaml
env:
  LOG_LEVEL: info
  REGION: eu
pods:
  - id: dev
    members:
      - id: impl
        runtime: claude-code
        env:
          LOG_LEVEL: debug   # overrides the rig's value for this seat only
```

- A seat gets the rig's `env` with its own `env` laid over it, name by name.
- The same environment is applied on first launch, on `rig up <rig-name>` restore, and to the successor of a seat handover.
- To change one existing seat's own `env` without a new launch, run `rig seat set-env <seat> KEY=VALUE --reason "<why>"`, or `--unset KEY` to remove the seat's declaration. The result shows the remaining launch setting, including any rig default or selected account home. It keeps the seat's other names, its peers and the rig's `env`. It records a `node.env_changed` event with the names it changed only when the seat's saved environment changes. The running process keeps the environment it started with. The next managed launch, restore or handover uses the saved values as launch settings, including when restoring from an older snapshot. A runtime can override individual values, such as OMP setting its own `HOME`. `rig export` carries the saved values. A rig made again from a spec file takes that spec's `env:`, so change the spec too to keep them there. For `CLAUDE_CONFIG_DIR` on Claude Code or `CODEX_HOME` on Codex, use `rig seat record-runtime-home` with a replacement absolute path. `rig seat set-env` cannot unset those matching homes. Pi's `PI_CODING_AGENT_DIR` can be set or unset here, with a selected account home still taking precedence.
- `rig up <spec> --env KEY=VALUE` (repeatable) adds or overrides a value for one launch, except `CLAUDE_CONFIG_DIR` and `CODEX_HOME`, which the CLI leaves out with a note (see "A seat's own account" below). A one-off value belongs to the terminal that launch creates: it stays in that terminal's environment for as long as the terminal lives, and OpenRig removes it from the tmux session's environment as soon as the terminal has started, so a terminal started later in that session does not get it. If OpenRig can't take it out, the seat keeps running and the launch warns, naming the variable and the tmux command to put it back or remove it. Until then, a terminal started later in that session would get it. A restore, a handover successor or any later launch starts from the saved `env:` alone, so the value is not saved and does not carry forward. To keep a value, put it in `env:`, or save it for one existing seat with `rig seat set-env`. One exception to "does not carry forward", for a managed Claude seat (see below): a one-off name that the seat's spec does not declare stays on the session's list of names, `OPENRIG_SEAT_ENV_KEYS` (names only, no values), because the first launch and an in-place restart of the same terminal read that list. So if a later pane in that session gets a value for that name from the tmux server's own environment, its managed Claude launch can forward that value, where a launch without `--env` would leave it out. The first launch's one-off value itself is not passed on to that pane. This comes from reading the code and has not been measured. `--env` does not apply to `rig up <rig-name>` (a restore) or to a topology (several rigs from their own specs); the CLI refuses both. For a topology, put `env:` in each rig's spec.
- **Daemon credentials in the launch environment.** The default scoped launch filters the daemon's own credentials from inherited values: OpenRig's activity-hook, operator bearer, terminal and relay tokens, the Slack connector's tokens, the notification target (`OPENRIG_NOTIFICATIONS_TARGET`), and the bearer variables named by a readable, parseable `hosts.yaml`. If the registry can't be read or parsed, its bearer variables aren't excluded by this filter. With `terminal.inherit_tmux_environment` on, OpenRig skips the scoped environment, so credential variables already in tmux's environment can reach a seat. Filtering the client environment when OpenRig starts a server does not remove values already held by an existing server or added later. If the scoped environment cannot be prepared, OpenRig warns that it is retaining the previous environment for that launch. For a seat that runs cross-host `rig` commands, point that host's entry at a `bearer_file` readable by the process sending the command. Don't put the token itself in the seat's `env:`: spec values travel with exports and bundles.
- **The runtime directory, on Linux.** When the daemon runs with an absolute `XDG_RUNTIME_DIR` (usually `/run/user/<uid>`), a seat gets the same `XDG_RUNTIME_DIR`, so a tool that keeps its socket there, such as an MCP server's daemon or `gpg-agent`, works inside the seat without per-tool setup. It comes with `DBUS_SESSION_BUS_ADDRESS=disabled:`, an address that D-Bus clients refuse. sd-bus, GDBus and libdbus look for your session bus at `$XDG_RUNTIME_DIR/bus`, or start one, only when that variable is unset, so a seat doesn't find your session bus (the keyring, notifications) on its own. A seat can still reach sockets in that directory, including the user service manager's own socket.
  - Some `systemctl --user` calls need a working session bus. On systemd 255 even `systemctl --user is-active default.target` can report `Failed to connect to bus` with `disabled:`. That leaves the unit's state unknown. To check the unit, run the query from your login shell. For a seat that needs the bus, set `DBUS_SESSION_BUS_ADDRESS` in its `env:` to your session's actual bus address.
  - A seat's own value wins. If you set `XDG_RUNTIME_DIR` in the seat's `env:`, OpenRig leaves both variables alone. D-Bus clients use the address you set in `DBUS_SESSION_BUS_ADDRESS`. With no address set, they can look for the bus in that directory. A name listed in tmux's `update-environment` counts as the seat's own too.
  - A shell startup file that runs in the seat's terminal can still change either name. One that sets only `XDG_RUNTIME_DIR` now leaves the seat with `disabled:`, where before its clients found your bus; set the bus address in `env:` or in that file to keep it.
  - With `terminal.inherit_tmux_environment` on, a seat gets tmux's environment as before, and OpenRig adds neither name. On macOS, and for a daemon started without `XDG_RUNTIME_DIR`, nothing changes.
  - Codex passes only a fixed list of variables to the MCP servers it starts, so a Codex seat's MCP server gets the runtime directory only when its entry in `config.toml` names it: `env_vars = ["XDG_RUNTIME_DIR"]`. Codex's hooks and shell commands get it without that, and so do Claude Code's MCP servers and hooks. Pi and OMP agent processes don't get it (see below).
  - It applies at a seat's next launch, restore or handover; a seat that is up keeps the environment it started with.
- Names starting `OPENRIG_` are reserved for OpenRig and refused. Empty values are refused, because the launch omits empty variables.
- **`OPENRIG_SEAT_LAUNCH_DIR`, the seat's launch folder.** Set on every Claude Code and Codex seat OpenRig launches, whether or not it selected a plugin.
  - **Value:** the absolute working directory that launch started the seat in, exactly as given: a `cwd:` resolved against the rig root, `rig up --cwd`, a restore's `--cwd`, or a git worktree's own folder. Never the Git root, a guessed project root or the daemon's directory. Symlinks in it aren't resolved (no realpath), so a tool that compares it with another path should resolve both.
  - **When it's set:** a fresh launch, a restore, a handover successor and a launch with a permission mode. Each launch sets it again, so a later launch in another folder carries the new one; a seat that is already running gets it at its next launch. The seat's tmux session keeps a copy of the latest launch's value (and of `OPENRIG_SEAT_PROJECT_DIR` and `OPENRIG_NODE`), so a new pane in that session or a Codex restart in place starts with the latest folder, not an earlier one.
  - **Who gets it:** the agent process itself, and so its hooks, shell commands and stdio MCP servers. A child that changes directory keeps it.
  - **What it means:** launch metadata for seat-scoped tools, such as an MCP server that keeps per-seat state. It is not permission to write in that folder, and it is not proof of the current directory. It is not an agent's identity either: several agents can share a launch folder, so key per-agent state on `OPENRIG_SESSION_NAME` and use this value only as the folder.
  - A Claude seat with a permission mode starts Claude in its saved folder, so its value is that folder; a restore's `--cwd` moves only its terminal.
  - Codex passes only a fixed list of variables to the MCP servers it starts, so a Codex seat's MCP server gets it only when its `config.toml` entry names it, as for any other variable: `env_vars = ["OPENRIG_SEAT_LAUNCH_DIR", "OPENRIG_SESSION_NAME"]`. Claude Code's MCP servers and Codex's hooks and shell commands get it without that.
  - A seat launched without an absolute working directory doesn't get it, because tmux then picks the folder. A handover or kept-pane launch without one also removes the copy from the seat's tmux session. With `terminal.inherit_tmux_environment` on, such a seat can still inherit a value from the tmux server's own environment, if the server was started with one. A folder removed from under a seat can likewise leave tmux in its fallback folder while the variable still names the folder the launch asked for.
  - `OPENRIG_SEAT_PROJECT_DIR` is different: it is set only for a seat that selected the openrig-core plugin, whose hooks check it before they run (see [the refocus channel](refocus-channel.md)).
- **Claude Code's session survey is off.** OpenRig starts Claude Code seats with `CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1`, which turns off Claude Code's optional "How is Claude doing this session?" rating prompt, so it doesn't wait in the terminal of a seat nobody is watching, where it could take input meant for the seat. To keep the survey for a rig or a seat, declare the name in `env:` with a value Claude Code doesn't read as on, such as `"0"`, or pass it with `rig up --env`; a value you name reaches Claude unchanged. To keep it for every seat, start OpenRig with `CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=0` in its environment: OpenRig gives that value to each Claude seat that doesn't name its own. It applies at a seat's next launch, restore or handover.
- `rig export` writes the rig and member `env:` back out.

**Where the declared names reach, by runtime.** Declared values are handed to the seat's terminal as tmux environment, so most seats take them as given:

- Plain Claude Code (no permission mode selected), Codex and terminal seats take a spec `HOME`, `PATH` or `CLAUDE_CONFIG_DIR` as given.
- The cleared environment (`env -i`) belongs only to a managed Claude launch, which is the one used when a permission mode is selected for the seat (for example `permission_policy: builtin:auto`). It forwards the declared names through the cleared environment, except `PATH`, `HOME` and `CLAUDE_CONFIG_DIR`, which OpenRig sets for that launch itself, and `CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN`, for which it sets its own renderer setting. A spec value for any of those four is not forwarded as such; an absolute `CLAUDE_CONFIG_DIR` becomes the config dir OpenRig sets (see "A seat's own account" below). A seat that selected the shipped `openrig-core` plugin also has `CLAUDE_CODE_PLUGIN_DIRS` (the vendored plugin, added after a list the seat declares itself) among its declared names, so it is forwarded like the others and the plugin's hooks load in a seat with a permission mode as in one without; a seat that didn't select the plugin has no such name added. Beyond the declared names, the launch also forwards, by name and only when the seat's terminal has them set, the terminal and locale variables (`TERM`, `COLORTERM`, `TERM_PROGRAM`, `TERM_PROGRAM_VERSION`, `LANG` and the `LC_*` names) and the person's editor and display session: `EDITOR`, `VISUAL`, `DISPLAY`, `XAUTHORITY` and `WAYLAND_DISPLAY`. They let Claude's external-editor action open the person's editor and let image paste reach the clipboard, without a value in a spec. `WAYLAND_DISPLAY` is passed as an absolute path: an absolute value is kept, and a relative one is joined to the terminal's `XDG_RUNTIME_DIR`; if the terminal has no `XDG_RUNTIME_DIR` for it, the name is left out. The runtime directory and its `disabled:` bus address (see "The runtime directory, on Linux" above) are forwarded together, and the runtime directory is also forwarded beside a declared `DBUS_SESSION_BUS_ADDRESS`. A terminal's own `XDG_RUNTIME_DIR` or `DBUS_SESSION_BUS_ADDRESS`, from a shell startup file or tmux's `update-environment`, is not, because D-Bus clients look for the session bus at `$XDG_RUNTIME_DIR/bus` when no address is set; declare it in `env:` to forward it. `XDG_SESSION_TYPE` and `XDG_CURRENT_DESKTOP` are not forwarded. The SSH agent socket (`SSH_AUTH_SOCK`) is forwarded when OpenRig itself was started with one, so git over SSH works in the seat; a socket only the seat's terminal has stays out. To check, run `ssh-add -l` inside the seat. If it can't reach an SSH agent, start the OpenRig daemon from a terminal where `ssh-add -l` works. On macOS and Linux, a seat on its default Claude login (no account home and no token of its own) also keeps a `CLAUDE_CODE_OAUTH_TOKEN` its terminal exports, for example one from `claude setup-token` in a shell startup file, as a seat without a permission mode does; a seat on an account home or its own token doesn't. On Windows, a managed launch without an account home can keep a terminal's `CLAUDE_CODE_OAUTH_TOKEN` through the rig or seat's `env:`, one-off names from `rig up --env`, or configured provider-auth forwarding. A usable token or API key selected for the seat takes precedence. A running seat picks the names up at its next managed Claude launch, not before: `rig seat launch <seat> --fresh --stop --reason "<why>"` for that seat alone (a new conversation), or a restore of the whole rig (`rig down <rig>`, then `rig up <rig> --existing`, which resumes each conversation but restarts every seat in the rig), or a handover. A seat that is up keeps the environment it started with.
- Codex seats run OpenRig's own Codex executable whatever a spec `PATH` says. Supported entry points on the daemon's launch `PATH` are a native binary, a direct interpreter shebang (e.g. `#!/bin/bash`), or `#!/usr/bin/env node` (whose Node interpreter is pinned to that same `PATH`). Other `/usr/bin/env` shebang forms, including `#!/usr/bin/env bash`, assignments and `env -S`, refuse an isolated launch with a reason and the supported forms; best-effort launches keep their previous command and log the reason. A first line too long to read in full is not refused on suspicion alone: when the part that can be read could still be `#!/usr/bin/env node`, the launch goes ahead as it would have before, and only a form positively identified as unsupported refuses. They use the seat's own `CODEX_HOME` when its `env:` declares an absolute one, else the daemon's when the daemon has one.
- On Pi and OMP seats the values reach the terminal. The agent process gets only what the runner passes on, so a spec or one-off value reaches it only for the names the runner always passes: `PATH`, `HOME`, `USER`, `LOGNAME`, `SSH_AUTH_SOCK`, `TERM`, `LANG`, `LC_ALL`, `SHELL` and `TMPDIR`. Pi's agent process receives the runner's `HOME`, so a spec or one-off `HOME` value that reaches the runner is passed to Pi; OMP's agent process gets its seat state directory (`$OPENRIG_HOME/state/omp/<seat>`, see Oh My Pi below) as `HOME`, so a `HOME` value does not reach it. The selected provider's variables are passed separately, as described under each runtime.

**A seat's own account.** Claude Code keeps its login in its config dir and Codex in its home, so a seat whose `env:`
declares an absolute `CLAUDE_CONFIG_DIR` (Claude Code) or `CODEX_HOME` (Codex) runs on whatever login that directory
holds. The member's value wins over the rig's. OpenRig follows it everywhere it launches or reads that runtime: the
launch, Claude's first-run trust settings, Codex's managed `config.toml`, hooks and plugin, conversation capture for
resume, context usage, `rig seat status` and `rig provider status`. A value that isn't an absolute path isn't used:
the seat resolves as if it declared none, and `rig seat status` shows the ignored value. Name the home in `env:`: a
one-off `rig up --env` value for either variable isn't applied, because a restore, a handover and `rig seat status` read
only the stored `env:`. Seats may share a home. Live usage refresh (`rig provider status --refresh`) still reads only the
daemon's own logins; reading each seat's home would need a native reader per home. OpenRig doesn't copy logins or conversation history between homes, so a conversation saved under a seat's earlier home
doesn't resume after the seat moves to another one. The `openrig-user` skill has the setup steps.

**A seat's own subscription token.** A Claude member can start on a prepared subscription token from its first launch,
with no conversation to switch first. Name the token file beside its config dir:

```yaml
- id: dev
  runtime: claude-code
  env:
    CLAUDE_CONFIG_DIR: /abs/claude-dev
  claude_token: { label: dev-sub, file: /abs/tokens/dev.token }
```

The label and the absolute path are stored on the seat when the rig is created, as `rig provider switch --seat <seat>
--to-account <label> --token-file <path>` stores them. Its launches run the same token step, which reads the file as
Claude starts; a launch path that can't run it (a pane shell other than a POSIX one, for example) starts without it and
warns. The file's contents never pass through OpenRig: validation doesn't read it, and they don't reach the spec, the
seat's record or the launch command. A missing, empty or unreadable file doesn't refuse the spec; the seat starts on
whatever credential it would otherwise receive (its config dir's stored login, a token the daemon gives every seat, or one
in the seat's `env:`) and says so. A resume reports what the token step did as Claude started, and says when it can't tell.
A launch also warns when a setting Claude
Code ranks above the token would be used instead: an `apiKeyHelper`, or an outranking `env` entry in the user, project
or local settings. Managed settings aren't inspected. `rig export` writes the seat's current reference, except for a seat
with an account home or an API-key selection (select those again after import), so a later switch shows there, and `rig provider switch --stored-login` removes it. Only
`claude-code` members and legacy flat nodes accept it, and there's no rig-level default.

**Switching to an isolated account home.** A running Codex, Claude Code or Pi seat can change its account home
while staying in its rig:

```sh
rig provider switch --seat dev-impl@my-rig --to-account api-account \
  --account-home /home/me/accounts/codex-api --model gpt-5.5 --reason "Use the API budget" --dry-run
rig seat set-runtime dev-impl@my-rig --runtime claude-code \
  --account-home /home/me/accounts/claude-api --model claude-sonnet-4-6 --reason "Codex limit"
```

The directory must already exist and contain the runtime's login or API settings. You choose the account and budget;
OpenRig does not choose or create credentials. `--account-home` sets `CODEX_HOME` for Codex or `CLAUDE_CONFIG_DIR` for
Claude Code before the successor starts. For Pi, the account directory must contain a readable `auth.json`; OpenRig links
that file into a separate managed successor directory. The existing Pi process keeps its credentials and runner state
until the successor confirms. Pi account changes keep the current model and effort unless explicitly overridden.

```sh
rig provider switch --seat pi-worker@my-rig --to-account work \
  --account-home /home/me/accounts/pi-work --reason "Use the work account" --dry-run
# Run again without --dry-run to stage the successor and request its confirmation.
rig provider switch --seat pi-worker@my-rig --clear-account-home --reason "Return to configured login"
```

When switching into Pi with `--clear-account-home`, OpenRig restores the seat's original Pi login only if no effective member or rig Pi account home is configured. A member's `PI_CODING_AGENT_DIR` shadows the rig's value; if the member value is relative, it is ignored and the rig home does not take effect.

Pi account changes work with or without `launch_wrapper`. The wrapper receives the successor's managed Pi directory;
it must preserve the selected credentials if you want OpenRig's account choice to apply.
Use `rig seat set-runtime <seat> --runtime <runtime> --reason "Change provider"` with `pi`, `codex`, `claude-code`, `omp` or `omp-tui` for cross-runtime switches.
Those resolve the target's settings afresh rather than keeping the source model or effort;
see [runtime switching](getting-started.md#move-a-seat-to-the-other-runtime).

This switch starts a fresh conversation with a handover, even when the runtime stays the same. The existing
subscription-login switch preserves the conversation. Once the successor confirms, OpenRig commits its home, runtime,
model, profile and permission selection together. The seat keeps its address, edges, queue rows and claims. If OpenRig
refuses the switch before cutover, the predecessor's configuration stays unchanged.

For a Claude plan authenticated with `setup-token`, supply the token file with the home:

```sh
rig provider switch --seat dev-impl@my-rig --to-account claude-plan \
  --account-home /home/me/accounts/claude-plan --token-file /home/me/credentials/claude-plan-token \
  --reason "The plan reset"
# Across runtimes, use set-runtime with --account-home, --token-file and --account-label.
```

To return to the seat's configured login:

```sh
rig provider switch --seat dev-impl@my-rig --clear-account-home --reason "The plan reset" --dry-run
rig provider switch --seat dev-impl@my-rig --clear-account-home --reason "The plan reset"
# Across runtimes: rig seat set-runtime dev-impl@my-rig --runtime claude-code --clear-account-home --reason "Return to configured login"
```

Clearing the selection also starts a successor with a fresh conversation and a handover. OpenRig removes the saved
account-home override and its token reference only after the successor confirms. The successor starts with the member's
or rig's configured home, falling back to the daemon's selection and then the native default, as an ordinary launch does.
If there was no account-home override, OpenRig preserves any unrelated legacy per-seat token. Clear uses the current
configuration; it does not remember a prior login or restore old credentials. Use clear on its own, without
`--to-account`, `--stored-login`, `--account-home` or a new token reference.

**Anthropic profile limitation.** An active or default profile in Anthropic's configuration directory can override a
stored Claude login. `CLAUDE_CONFIG_DIR` does not isolate that directory, and OpenRig does not change `ANTHROPIC_CONFIG_DIR`
or rewrite global profiles. Check or deselect the profile before using a stored-login account home, and verify the
running account privately.

An isolated Claude launch removes `ANTHROPIC_PROFILE`, `ANTHROPIC_FEDERATION_RULE_ID` and `ANTHROPIC_ORGANIZATION_ID`
from its inherited environment. It also refuses profile selectors in the selected home's or project's settings `env`
blocks. An explicit subscription token takes precedence over these selectors, including in the legacy
subscription-token switch.

OpenRig receives only the token's label and file path. The launch reads the token; if the required file is unusable, no agent
starts. Selecting an API home without `--token-file` clears an older seat token reference when the selection commits.
The home's API helper can stay in its user settings. For a selected plan token, OpenRig refuses a home whose API helper
or credential environment would take precedence over that token. Both modes refuse project credential overrides.
OpenRig leaves those settings unchanged.

The selected home persists across managed launches and restores. These launches exclude inherited Claude/OpenAI
credentials and routing variables so credentials from the daemon or shell cannot override the selected home. OpenRig
refuses to launch if it cannot read the saved selection or the shell cannot enforce isolation. Launches without a home
selection and existing subscription-login switches keep their behavior. A Claude seat using account-home mode must
use that mode for later account changes too.

User-managed provider settings can still affect authentication. After a real tool turn, check what the runtime used. For
a login stored in the seat's home (`/login`), the seat's own `/status` shows the account that login saved. For a token
login, Claude doesn't report which account the token belongs to (`claude auth status` says only that a token is set):
OpenRig shows your label for it and whether the token was applied, and the account behind it is unverified. Do not print
tokens or the process environment. The configured home alone cannot verify the running account.

Before downgrading to a version without account-home switching, stop the managed seats. Select their accounts using
that version's supported setup before resuming. Older versions ignore the saved selection and may launch with inherited
or default credentials. Rolling back the binary alone does not preserve the selected billing account.

OpenRig leaves the imported team file unchanged. Exporting and reimporting a team does not preserve account-home
isolation, so configure it explicitly for each new rig. If a switch is interrupted, inspect it with `rig seat status`
and follow the printed recovery command. Wait until the outcome is known before starting another switch.

**Do not put secrets in `env:` or `--env`.** The values are not secret, and nothing here encrypts or hides them (see #306):

- Spec values are stored in OpenRig's database and in rig snapshots, and `rig export` and bundles copy them, so a secret put there by mistake travels with the rig.
- While a seat launches, the values are passed to tmux as command arguments, so other users and processes on the same machine can see them for that time. They then sit in the seat's process environment. Only the managed Claude launch command is value-free: it forwards names, and the terminal supplies the values.
- A one-off `--env` value is not stored in the database or in snapshots, but it reaches tmux the same way, so it is visible in the same ways while that launch runs.

Use `env:` for settings only. Credentials belong in the provider's own login or a secret store the seat reads at run time.

### Switching credentials while keeping the conversation

`rig provider switch` resumes a running seat in its existing home and pane. A stopped Claude Code
seat isn't relaunched: the switch saves the new reference for its next launch, but only when the
launch it predicts resumes the seat's conversation. That prediction covers the snapshot that
launch would use, restore's automatic periodic carry, and a current conversation newer than that
snapshot, which a plain launch follows. It then prints the launch that resumes:
`rig launch <rig> <seat> --snapshot-id <id>` when it resumes that snapshot's own conversation, or a
plain `rig launch <rig> <seat>` when it resumes through the periodic carry or follows the current
conversation, because naming a snapshot turns both off. A seat that belongs to no pod is the exception: its plain launch
restores nothing, so only `--snapshot-id` resumes it, and that launch neither follows a newer conversation nor uses the
periodic carry. For such a seat the switch predicts what naming the selected snapshot resumes, and prints that
`--snapshot-id` launch. When only the periodic carry would have resumed it, the switch saves the reference for the seat's
next Claude start and says only that, with no launch. Otherwise it refuses and changes nothing. `rig provider precheck` gives the same answer.
After `/clear` in a Claude Code seat in a pod, if the seat stops before an automatic snapshot saves its new conversation, a
plain `rig launch <rig> <seat>` can resume the older conversation without warning. A newer manual snapshot made with
`rig snapshot` does not override an older automatic one on a plain launch: to use a manual snapshot that recorded the new
conversation, name it with `--snapshot-id <id>`.
A materialized Claude Code seat that has never launched has no conversation to resume: the switch
saves its reference for its first launch, in the same write that checks the seat still has no
session, records who asked (`node.claude_token_ref_changed`), and prints `rig launch <rig> <seat>`.
A first launch that started in the meantime is left as it is. A saved label or a readable file
isn't proof of the account: when the launch can't apply a token file, Claude starts on the login it
would use otherwise and the launch says so.
For Claude Code, select an API-key file, a subscription-token file, or the home's stored login:

```sh
rig provider precheck --seat dev-a@my-rig --to-account api-budget --api-key-file /secure/claude-api-key
rig provider switch --seat dev-a@my-rig --to-account api-budget --api-key-file /secure/claude-api-key
rig provider switch --seat dev-a@my-rig --to-account plan --token-file /secure/claude-plan-token
rig provider switch --seat dev-a@my-rig --stored-login
```

The API-key file must be private (0600 or 0400), nonempty, and at most 8192 bytes, containing
one key with optional surrounding whitespace. Only the reference is stored. The child reads the
key at launch; key bytes never enter command arguments, snapshots or switch reports. Classic
launches require a supported POSIX pane shell. Missing/invalid API-key files prevent launch.
Settings that could override the key cause a refusal; OpenRig does not edit those settings.
Native managed settings and a signed-in Claude gateway cannot be ruled out; Claude may require API-key approval before its
first turn. Check `/status` after a real tool turn to confirm the authentication method.

For Codex, a saved native API-key login is selected with the existing `--to-account <name>`
path, exactly like a saved subscription login. Prepare it using native `codex login --with-api-key`
with the key on stdin, then `rig auth save <name> --codex-home <home>` (with `--host <id>`, on that registered machine over its
SSH entry; the login stays there); never put a key in argv.
Use the seat's existing home. Preparing a login replaces that home's active credentials, so do it
before running seats there, or prepare/import a native auth profile separately. For a subscription login, `rig auth login <name> --codex-home <home>`
(with `--host <id>` on another registered machine) signs in in a fresh home of its own and saves only that login as the
named profile, leaving the home's active credentials and its running seats as they are; it activates nothing. Switches preserve
an outgoing credential copy and report peers sharing the home. A native keyring or administrator
policy can override `auth.json`; the report remains unverified until native account verification.

Select or clear an account home in a separate operation: `--api-key-file` cannot be combined with
`--account-home` or `--clear-account-home`. A credential switch inside an already selected home
keeps that home.

Both paths retain the conversation and launch settings, interrupt in-flight work, and report
uncertain restarts without retrying. They do not move account homes or start a fresh conversation.
The caller chooses subscription-first order and configures/enforces the API budget; this command
neither selects accounts automatically nor imposes a spending limit. Downgrade only after switching
API-key Claude seats back to subscription credentials: older OpenRig versions cannot read the new
credential kind correctly.

### Assigning an account to a whole rig

`rig provider switch` moves one seat. `rig provider assign` moves every seat of one provider in a rig to one
account, in two steps: a plan that changes nothing, then an apply of exactly that plan. Each seat moves through the
same switch, so it keeps its conversation the way `rig provider switch` would. The exception is `--account-home`,
where a fresh successor takes the seat with a handover.

**Accounts.** The daemon knows each account by your label and a reference on its own machine:

```sh
rig provider account add work --provider claude --token-file /home/me/keys/claude-work
rig provider account add budget --provider claude --api-key-file /home/me/keys/claude-api
rig provider account add team --provider codex --codex-home /home/me/.codex --login team
rig provider account list
rig provider account remove budget --provider claude
```

- A Claude reference is the absolute path of a file holding a subscription token or an API key. As with
  `rig provider switch`, an API-key file must be private (0600 or 0400); a subscription token file has no mode rule, and
  one that group or others can read is added with a warning.
  A Codex reference is a Codex home and the name of a login saved there (`rig auth list --codex-home <home>` lists
  them).
- Only the reference is stored, never a credential. Adding or checking a Claude reference looks at the file's
  permissions, not its contents, and copies nothing; the seat's own shell reads the file when Claude starts with it.
- Adding an account checks the reference first. If the check fails, nothing is stored and the refusal says why.
- Removing a label a rig is assigned to goes ahead with a warning naming those rigs. Their seats, the seats'
  credentials, and the recorded assignment and results stay as they were. Status shows the reference as missing, and
  planning or applying that label is refused until it's added again. Added again naming another reference, it's another
  account: seats an apply put on the earlier reference aren't on it, and the next apply moves them.
- A label is your name for a reference, not proof of the login a running seat uses.

**The plan.** `rig provider assign my-rig --provider claude --account work` prints one row per seat of that provider,
and changes nothing. Rows are in case-sensitive seat-address order, as are a shared Codex home's peers, with rig id
breaking ties. Codex homes use the same case-sensitive path order. The rig is named by its id, or by a name only one rig has: a name two rigs share is refused with
both ids (`rig_ambiguous`), and nothing is done. A switch or restart reaches a seat by its session name, so a seat
that name doesn't reach alone (another rig with the same name and member has it, or an archived one does) is refused
with `seat_name_shared`, and no restart command is printed for it. In this run, team-dev and team-qa are running on the default login, and team-review has its own
token file. The paths and the host id are shortened; a digest belongs to its own plan, so yours will differ:

```text
Plan a4814078dba8 on host-a: rig my-rig's claude seats to work (the token file /home/me/keys/claude-work).
team-dev@my-rig: from the login in /home/me/.claude; precheck safe; in place: the seat is relaunched in its own pane and keeps its conversation; activity idle
team-qa@my-rig: from the login in /home/me/.claude; precheck safe; in place: the seat is relaunched in its own pane and keeps its conversation; activity idle
team-review@my-rig: kept (seat override): its own token file /home/me/keys/claude-own ("own"); --include-overrides moves it too
A plan only: nothing was changed. Apply exactly this plan with: rig provider assign my-rig --provider claude --account work --apply --plan a4814078dba8
```

Applying it in the same run:

```text
Applied plan a4814078dba8 on host-a: rig my-rig's claude seats to work (the token file /home/me/keys/claude-work).
team-dev@my-rig: switched: Relaunched team-dev@my-rig in its own pane on its own token ("work"), resuming its conversation. Work in flight when it stopped didn't carry over.
team-qa@my-rig: switched: Relaunched team-qa@my-rig in its own pane on its own token ("work"), resuming its conversation. Work in flight when it stopped didn't carry over.
team-review@my-rig: unchanged: kept (seat override): its own token file /home/me/keys/claude-own ("own")
Each result is reported on its own: nothing was rolled back or retried.
```

The rows read like this:
- **A seat that would change** shows its configured account, the switch's precheck verdict, how it keeps its
  conversation, and what it's doing now, as `rig ps` reads it. A busy seat is noted, not refused: a switch interrupts
  work in flight, including background commands. A Claude seat that was already switched in place reads its activity
  as unknown until its next fresh launch: that relaunch keeps an earlier occupant generation, so its hooks aren't
  counted (#3677).
- **`unchanged`** means the seat is already on the account. One on a Codex home the plan switches restarts with it:
  the row says so, and shows what the seat is doing.
- **`kept (seat override)`** means the seat has its own choice of account: its own token or API-key file, its own home,
  or a saved login in the Codex seat registry. It's kept unless you add `--include-overrides`. A seat you bring in that
  way that's already on the account follows the assignment from then on.
- **Seats of the other runtime** are listed as not affected.

Codex seats have two extra cases:
- **In place, on Linux and macOS only.** A Codex seat switches in place by changing its Codex home's active login, so every seat
  on that home moves with it. The plan lists each home's seats: this rig's "would restart", and a seat in another rig
  shows the `rig seat restart` it would need, whatever its rig is named. Elsewhere the row reads "unsupported in place".
- **To a prepared home.** `--account-home <dir>` moves the seats that aren't on the account yet to that home instead,
  as fresh successors with a handover. A seat already on the account's own saved login stays where it is. Nothing falls back to this by itself. A successor uses the login active in that home, which isn't checked
  against the account: the plan, the result and status say so.

**Applying it.** `--apply --plan <digest>` computes the plan again, and refuses without changing anything unless it's
still the plan you reviewed. A seat's activity changing doesn't count as a change. Only one apply runs for a rig at a
time. Seats move one at a time, and each gets one result:

| Result | Meaning |
|---|---|
| `unchanged` | Already on the account, or kept as an override. |
| `switched` | Moved to the account. A running seat was relaunched or restarted on it. A stopped Claude seat has the reference saved for its next launch. A Codex seat's move is confirmed at its next tool turn. The detail says when a token hasn't taken effect yet. |
| `pending-successor` | Moved to the prepared home, where a fresh successor took the seat with a handover. |
| `unsupported` | Can't move in place here, for example a Codex seat that isn't on Linux or macOS. |
| `failed-before-effect` | Refused or failed before changing anything, including a seat whose precheck was unsafe (unless another seat then switched its Codex home: that's `unknown`, with its restart command). |
| `unknown` | Something may have changed. The result names the command that recovers or checks it. |

- **A failure doesn't stop the others.** Nothing is rolled back or retried.
- **After an unknown on a Codex home,** that home's remaining seats are skipped: when the switch of the home itself
  ends unknown, its login isn't known. A seat whose restart on a switched home doesn't confirm is unknown on its own,
  and the home's other seats still restart, because the home's login is known.
- **Seats in another rig** on a switched home are listed with their restart command, never restarted.
- **A home switched again while its seats restart** (by another rig's apply, or `rig provider switch`): a seat restarted
  after that switch, or during it, is `unknown` with its restart command, not `switched`. Only this daemon's switches
  are seen; a `rig auth switch` run by hand isn't.
- **Each result is stored as it lands,** with what the seat was doing when it was reached. Status `--json` shows it as
  `applied.activity`.
- **The rig's assignment** (label, reference, who asked, when) is stored with the first seat that's on the account or
  may be. An apply where every seat was refused leaves the rig's earlier assignment as it was.
- **The CLI waits about 120 seconds** for each seat that changes or restarts. If it times out, the apply may still be
  running: don't run it again, and read the plan to see each seat's result.
- **The exit code** is 1 when any seat's result is `failed-before-effect` or `unknown`. `unchanged` and `unsupported`
  results leave it at 0.

**Status.** `rig provider status` shows each Claude and Codex seat against its rig's assignment, beside its configured
account. In `--json` this is `assignment` on each `bindings` row, and on each `seatAccounts` row when usage windows are on. A seat's state is one of:
- **follows:** configured as the assigned account, or still as this assignment's apply left it. A Codex seat with no
  login of its own reads "still as the apply of `<label>` left its home". The login active in that home isn't read,
  so a later switch there isn't seen, whether by `rig auth switch`, `rig provider switch`, or another rig's apply on
  the same home. Status still reads follows, and applying the assignment again doesn't move the seat; the plan says
  so on its row. Move it with `rig provider switch --seat`.
- **override:** configured with its own choice of another account.
- **not applied:** the rig has an assignment, but the seat isn't on it yet. Its last result says why; a seat no apply
  has reached yet has none.
- **no assignment:** the rig has none for that provider.

When the assigned label has been removed, `referenceMissing` is set and status says the reference is missing. With no
reference to compare a seat's configuration with, a seat follows only when it's still as an apply of that label left it.

"Configured" and "applied" describe what the seat's next launch uses and what an apply reported. They aren't proof of
the login a running session uses.

**Other machines.**
- `--host <id>` runs `rig provider account`, `assign` or `status` on that registered machine over its SSH entry. The
  rig, the labels and the paths are that machine's.
- A lost connection during an add, a remove or an apply is reported as an unknown outcome, naming the read that checks
  it.
- `rig provider status --all-hosts` (or `--hosts`) shows each HTTP host's seats with their assignments. An SSH entry
  there points at `rig provider status --host <id>`.

**What it doesn't do.**
- It doesn't sign in, or create or copy credentials. Signing in on another machine is tracked in #3628.
- It doesn't assign Codex seats added to the rig later: run the assignment again. Since 0.7.31 a Claude seat added later
  with `rig add`, `rig expand` or `rig grow` starts on the rig's assigned Claude account (if that account hasn't been
  removed with `rig provider account remove`), unless the member names its own
  `claude_token` or an absolute `CLAUDE_CONFIG_DIR`.
- A Codex seat moves in place only on Linux and macOS.

### Restarting a Claude Code seat in place

`rig seat restart <seat> --keep-conversation` on a Claude Code seat stops Claude in the seat's own tmux pane and starts
it again on the same conversation. Run it to pick up a Claude update that has been installed since the seat started,
or to apply a changed hook bridge. The seat keeps its name, pane, queue rows and occupant; other
seats keep running. It works on Linux and macOS.

```sh
rig seat restart dev-a@my-rig --keep-conversation --plan
rig seat restart dev-a@my-rig --keep-conversation --reason "pick up Claude 2.1.301"
rig seat restart dev-a@my-rig --keep-conversation --verify
```

**The plan.** Every restart starts from a plan. `--plan` prints it and changes nothing. A run prints it too, then sends
its fingerprint. Under the seat's lifecycle lease the daemon reads the seat again and compares it with that plan. If
the process, pane, conversation, the launcher's target file (or an update to it), the auth reference, the permission
selection, OpenRig's settings or the kept launch choices differ, it answers `plan_changed` with the current plan and
stops nothing. Ordinary activity doesn't change the fingerprint. A plan reserves nothing. It shows:
- the pane, its shape (a shell running Claude, or Claude as the pane's own process) and the running process;
- the conversation to resume;
- the installation's launcher, the file it selects now and three versions (below);
- the launch choices it keeps: folder, `CLAUDE_CONFIG_DIR`, the seat's auth reference by name (never a credential),
  model, effort, permission mode, options and any launch wrapper;
- OpenRig's own setting it sets or clears (the hook bridge), and saved choices that differ but aren't applied here;
- activity, child processes, peers and anything it couldn't read.

**Nothing to change, or unknown.** The plan's `change` lists its `reasons` (two known, different versions; the hook bridge
to set or clear) and what is `unknown`.
- When both lists are empty, a run returns `nothing_to_change` and stops nothing. `--restart-anyway` restarts anyway.
- Unknown is never equality: a version that couldn't be established, or a launcher that couldn't be, makes the restart
  go ahead.

**The model.** The restart keeps the running launch's own `--model`, and a model saved since with `rig seat set-model`
is listed as not applied. A running launch with no `--model` gets the seat's saved model, so a shared default can't
pick another one; with no saved model either, it sends none and Claude's own resume choice applies. The plan's
`launch.modelSource` (`captured`, `saved` or `none`) and `launch.modelNote` say which. Carrying the saved model isn't a
reason to restart on its own.

**Applying a saved permission mode.** A Claude mode saved with `rig seat set-permissions <seat> --mode <mode>`
applies at the next managed launch, including a restore that resumes the conversation. An in-place restart uses the launch-time
arguments, even with `--restart-anyway`: permission flags apply again; with none, Claude’s own resume decides the mode. For a stopped seat, `rig launch <rig> <node> --plan` previews
restore selection without changes (requires a snapshot). Read its selected snapshot ID and effects on other seats,
then run `rig launch <rig> <node> --snapshot-id <id>` to use that snapshot. The explicit ID is required for a
non-pod seat: without it, `rig launch <rig> <node>` starts a new session. A running seat is left unchanged.
A fresh launch starts a new conversation; preview it without changes with `rig seat launch <seat> --fresh --plan`.
Choose fresh only when you want a new conversation; it does not continue the current one.

**Three versions, kept apart.**
- **Running before:** recorded when OpenRig launched this Claude process. It is never read from a file an update may
  have replaced since. A seat launched before this version of OpenRig, or by a handover or a pod-less restore, has no
  record, so this reads unknown and the restart goes ahead.
- **Target:** the version the seat's installation selects now, read from the file its launcher resolves to. "The
  installation's launcher" is the native installer's `~/.local/bin/claude`, the npm or Homebrew `bin/claude` link, or
  a custom wrapper: the one this Claude's launch recorded, else the seat's most recent recorded start path (a move's
  successor, or a launch OpenRig didn't record), else reconstructed from its command line and its own `PATH` (never the
  daemon's), and labelled as a reconstruction. A launch without a permission mode records the `claude` its pane's shell
  found, a wrapper or shim first on that shell's `PATH` included. When that was a shell alias or function, the restart
  can't run it: it relaunches the file the running Claude runs, and the plan lists that under `unknown`. With no record of its launch, `claude` is looked up on that
  `PATH` first: a classic launch typed it, and a managed launch looked it up on the `PATH` it gave Claude, so a managed
  seat running since before OpenRig recorded launches still finds its installation's launcher after an update; a kept
  pane's relaunch carries the same lookup forward. A record that names no launcher (a launch that ran a file it was
  given) stays unknown and isn't looked up. A wrapper's own choice of Claude is kept. When only the file Claude runs can be found (no
  launcher), the relaunch runs that same file, and the plan says an update can't be seen.
  A custom wrapper's `--version` answer is a prediction of the Claude it will select. It's asked in the seat's
  environment and folder (the running Claude's, as the OS reads them). When the environment can't be read, the
  wrapper's selection is unknown, so its answer can't make a restart `nothing_to_change`.
- **Observed after:** what the replacement's own launch recorded. The target's version is credited to it only when the
  target was unchanged between reading its version and the launch, and the OS names that file for the replacement.
  Behind a custom wrapper, it's the version of the file the OS names for the replacement, unchanged since it started;
  otherwise unknown, never the wrapper's prediction.

**What is kept.** The relaunch resumes the exact conversation ID, never `--continue`, a fork or a fresh start. Claude's
own rotation of the ID is accepted only when the replacement's own first hook recorded it. The running options are
kept in order, with the config directory, the folder Claude runs in and a launch wrapper. The hook bridge's hooks
are replaced with this daemon's, at each event a launch puts them (`SessionStart`, `Stop`, `StopFailure` and
`UserPromptSubmit`). OpenRig's status line and activity hooks go through the step every launch runs on its settings: an
earlier launch's collector (throttled or plain, from any install's path) is replaced with this install's, throttled as
the seat selects now, and a status line of the person's own is kept. A changed throttle alone isn't a reason to
restart; it applies at the seat's next launch, or with `--restart-anyway`. Unlike a fresh launch, the restart leaves the project's shared
`.claude/settings.local.json` alone, since the running Claude may still read it and the stop can still be refused. An option that can't be carried is named, never dropped silently. It doesn't choose an account,
model or permission mode: the relaunch uses the seat's current auth reference, shown in the plan by name, as any OpenRig
launch does. That may differ from the reference the running Claude started with, which isn't recorded. Native prompts
are left for the person.

**The stop and the hook fence.**
- Before stopping Claude, OpenRig clears the seat's hook-bridge arm and fences the seat's bridge and identity
  recorder.
- It stops only the verified Claude process and its chain (a launcher above it, a Claude a launcher started below it):
  TERM to Claude, then KILL to any process of the chain still running after a timeout. Each signal is checked when it
  is sent: the first only while the pane, its terminal (tmux session and server) and every process of the chain are
  the ones the plan read; each KILL only while its process is still that process (PID and start time). The result's
  `stop` says whether it was `graceful` or `forced` (KILL). Then it resumes the exact conversation ID once in the same
  pane (typed into the pane's shell, or by respawning a pane that ran Claude directly), and doesn't retry.
- Once the replacement's process (PID and start time) is recorded, only hooks from that process arm, poll, ack or
  record the session's identity. A hook from the old process, arriving late, is refused. Sends stay typed until the
  new process's waiter arms.
- A later launch through OpenRig, fresh or resume, moves the fence to that launch.

**Outcomes.** `restarted` and `nothing_to_change` exit 0. The others exit 1 and are never retried. Each gives a
recovery command where one applies:
- `not_started`: nothing was stopped and the original still runs, so there's no recovery command: running one beside it
  would put a second Claude on the conversation. A signal whose check held but whose command then failed may have reached
  Claude, so it isn't read as nothing stopped: Claude gets the same exit window as after a signal that went (a wait, never
  another signal), then the chain is read as after any stop that didn't complete, the pane stays held, and nothing more is
  sent or resumed. A chain still whole after that window is `not_started`.
- A stop that ended only part of the chain (a launcher gone, the Claude it started still running), or after which the
  chain still runs while the pane reads gone or can't be read, is `native_unknown`, with no recovery command:
  `remainingStep` names the processes still running, to stop before resuming.
- `incomplete`: it exited, but the resume wasn't proven; the pane may be held for recovery. The pane reads gone only when
  tmux positively reports its session absent; when tmux doesn't answer, the pane is unknown, stays held, and
  `remainingStep` says to check it before resuming. When the replacement may be
  running (it waits at a prompt, or is still starting), there's no recovery command: resolve what the pane shows first.
- `native_unknown`: what happened couldn't be observed. There's no recovery command when the resume started but the
  process in the pane couldn't be proven to be the replacement, or when the seat wasn't observed after an error or after
  the stop: look at the pane (`rig capture <seat>`) first.

After `incomplete`, or `native_unknown` before the replacement's process was recorded, the seat stays fenced until
OpenRig next launches Claude in it: sends are typed and its session identity isn't recorded. The result's
`remainingStep` says so. Meanwhile each hook-bridge waiter the seat starts asks to arm for at most two minutes, then
exits.

If the CLI's wait for the reply times out, it reports `restart_outcome_unknown` (exit 1) and never sends the restart
again. Run `--plan`: it refuses with `restart_in_progress` while the restart is still running, then shows its result
as `lastRestart`.

**Refusals, with nothing stopped.** A refusal exits 1, or 2 when tmux or the daemon fails (`tmux_probe_failed`,
`runtime_adapter_missing`).
- `plan_required`: a run without a plan's fingerprint (from the API; the CLI shows the plan and sends it).
- `plan_changed`: the seat changed since its plan was shown; the plan now comes with it.
- `launch_unreadable`: the running launch couldn't be read or mapped. It's never replaced with today's ordinary launch.
- `relaunch_unavailable`: the relaunch would start in another folder than the one Claude runs in, or the shell a
  launch wrapper's relaunch runs in can't be determined.
- `resume_binding_unverified`: no single Claude process in the pane can be tied to the stored conversation.
- `pane_unverified`, `pane_shape_unknown`: the pane can't be verified, or isn't one of the two shapes.
- `restart_in_progress`: another restart ran while this request waited, or one is still running in this daemon. A
  restart that started and never recorded a result, under an earlier daemon or this one, doesn't refuse when no
  restart of that seat is running in this daemon: the plan shows it as `staleRestart` and the restart goes ahead.
- `tmux_probe_failed`: tmux couldn't be asked about the pane, or its remain-on-exit setting couldn't be read.
- `permission_selection_refused`: the seat's saved permission selection can't be applied to the relaunch.
- `runtime_adapter_missing`: this daemon has no Claude runtime adapter that can restart in place.
- The same seat checks as a Codex seat's restart, such as `claimed_session` for a seat OpenRig didn't launch.

**`--verify`** re-reads the last restart's evidence; it restarts nothing and writes nothing. It shows:
- whether its replacement still runs in the pane (`unknown` when the process table or the pane's process can't be read);
- whether the conversation is the requested one or a proven rotation;
- whether the replacement's arguments carry each setting it composed;
- the replacement's recorded version.

It exits 0 only when the replacement still runs on a proven conversation. Process startup isn't proof that each
setting took effect.

**What it doesn't do.**
- It doesn't install an update, switch an installation or rewrite a custom launcher.
- It doesn't move an account: that's `rig provider switch`.
- Whether a Claude started by hand is adopted depends on how far the restart got. After a restart that recorded its
  replacement, a Claude later started by hand in the pane, once that replacement is gone, is adopted as the seat's
  launch. After `incomplete`, or `native_unknown` before the replacement was recorded, running the recovery command
  by hand doesn't lift the fence; relaunching the seat through OpenRig does.
- It restarts one seat. To restart a rig's Claude Code seats one after another, see the fleet form below.
- An npm install of Claude Code 2.1.100 or older runs as `node …/cli.js` and isn't recognised as Claude. Native npm
  installs (about 2.1.120 and later) are.
- A native install under `$XDG_DATA_HOME/claude/versions/` isn't recognised as Claude unless a managed launch pinned
  the file it runs. The restart refuses such a seat with `resume_binding_unverified` and stops nothing. A managed seat
  whose pinned file is there restarts, but its replacement's hooks aren't tied to it: sends stay typed and its session
  identity isn't recorded until the seat's next OpenRig launch.
- A seat with no launch record and no readable environment (no `PATH` to look `claude` up on) refuses with
  `launch_unreadable` once an update (brew, say) has removed the version it runs, until the seat's next OpenRig launch
  records its launcher.

### Restarting a rig's Claude Code seats in place

`rig seat restart --rig <rig> --keep-conversation` (repeat `--rig`, or `--all-rigs` for every rig on this machine's
daemon) plans every Claude Code seat in those rigs. Nothing is stopped. Each seat gets one row:

- **would restart**, with its reasons and versions, as its own `--plan` shows them;
- **nothing to change**;
- **not running**: no live session, or never launched. Its next launch uses the installed version;
- **refused**, with its single-seat refusal;
- **not included**: the seat running the command. The row gives that seat's own single-seat command.

Seats of other runtimes are counted and named as not supported, not checked. `--runtime claude-code` is optional:
Claude Code is the only runtime the fleet form supports.

The plan ends with a digest. Apply exactly that plan with it:

```sh
rig seat restart --rig my-rig --keep-conversation --wait-for-idle 1800
rig seat restart --rig my-rig --keep-conversation --wait-for-idle 1800 --apply <digest> --reason "pick up Claude 2.1.301"
rig seat restart --follow <handle>
rig seat restart --cancel <handle>
```

Following and cancelling restart nothing, so they don't take `--keep-conversation`; every other form does.

- **The run.** The daemon accepts the run at once and returns a handle. The command then follows the run, printing
  each seat's result as it lands. Ctrl-C ends the following, not the run; `--detach` returns the handle without
  following.
- **One seat at a time.** Each seat is restarted as `rig seat restart <seat> --keep-conversation` restarts it: pinned
  to its node, checked against its own plan's fingerprint under its lifecycle lease, and verified afterwards. Its
  restart events carry the run's handle and the reason, and the seat's plan shows the result as `lastRestart`, naming
  the run.
- **Changed plans and outcomes.** A plan that changed since it was shown restarts nothing and is shown again. An
  `incomplete` or `native_unknown` result is reported with its recovery, and the run carries on with the other seats.
  An error in one seat's restart is reported as that seat's `native_unknown`, with its own `--plan` to read before
  acting. Nothing is retried.
- **Passing refusals.** A seat refused for a passing reason (`restart_in_progress`, `tmux_probe_failed`) when planned
  or when applied changes the digest, so the run restarts nothing and shows the plan again. The run holds only the
  digest, not the fingerprint each seat was shown, so it never restarts a seat it can't match to the plan you saw.
- **A name that reaches another seat too** (`seat_name_shared`): the row says no single-seat command reaches that seat
  now, rather than printing one that would reach another.
- **Two runs.** A second run waits for the first. Applying the same digest again follows the run already accepted,
  while that run is waiting or running. Once it has ended, the same digest starts a new run, which plans again:
  - if the first run restarted any seat, that seat's plan has changed, so the digest no longer matches and nothing
    restarts;
  - if it restarted none (every seat still busy when an idle-only wait ended, say), the new run restarts seats as
    planned.

  So an apply is never a read-only check: to look at a run, use `--follow <handle>`.
- **A lost reply.** If the apply's answer is lost, the command asks the daemon once, read-only, for the runs it holds,
  and follows the one with this digest. It never applies again. With no such run, the run wasn't accepted or has
  already ended: the plan's `lastRestart` rows name the run that restarted each seat.
- **`--wait-for-idle <seconds>`** (give it to the plan and the apply alike; it is part of the digest) restarts only
  seats confirmed idle. It passes over busy seats and returns to them until one deadline for the whole run. Each
  seat's pane is read once more under its lease before anything stops, and its input box must read empty: a draft,
  or a box that can't be read, isn't idle (Claude's faint suggestion is an empty box). Text typed after that reading
  isn't seen.
  Seats never seen idle are reported as not restarted. So is an idle seat whose pane still shows the banner of a
  Claude Code version OpenRig hasn't recorded, since its input box can't be read; the result names that version.
  Check that seat for unsent text (`rig capture <seat>`), then restart it on its own: the single-seat restart doesn't
  look for any.
  Without `--wait-for-idle`, activity is shown, not refused, as for one seat.
- **`--cancel <handle>`** starts no further seat in that run. A restart already under way finishes.
- **`--plan`** may be given to the plan form. Beside `--apply` or `--cancel` it is refused, so a command that reads
  as a preview never acts.

The run lives in the daemon's memory, which keeps the last 20 ended runs. For a run it no longer holds (the daemon
restarted, or the run is older than those 20), `--follow <handle>` rebuilds what the seats' journals show: the seats
it restarted. The results of seats it didn't restart, and the live progress, aren't known then, and nothing resumes by
itself.

Exit codes:
- 0: every seat ended restarted, nothing to change, not running or not included;
- 1: otherwise;
- 2: the daemon or tmux failed;
- 130: Ctrl-C ended the following before the run ended, so its result isn't known yet.

### Choosing the Claude instruction file

OpenRig writes its instructions for Claude Code members into managed blocks in
the member's working directory. By default the file is `CLAUDE.md`. If your
repository tracks `CLAUDE.md`, write the blocks to `CLAUDE.local.md` instead:

```yaml
managed_blocks:
  claude-code: CLAUDE.local.md
```

Claude Code loads `CLAUDE.local.md` from the working directory as well. By
convention the file is kept out of git, for example with a `.gitignore` entry.

- Accepted values are `CLAUDE.md` and `CLAUDE.local.md`. Any other value or
  runtime key is rejected before a member launches.
- The setting applies to launch, restore, relaunch, handover, adding members,
  and export. `rig down` removes OpenRig's blocks from the selected file only.
- OpenRig never edits, moves or deletes blocks in the other file.

A fresh Claude Code launch in an existing rig (an added member,
`rig seat launch --fresh`, or a restore that starts a new conversation) reads
this setting again from the original rig spec if that file is still present.
Removing the setting returns fresh launches to `CLAUDE.md`. If the source file
moved or the rig came from a bundle, the daemon uses the last saved setting. If
the file can't be read or its `managed_blocks` is invalid, the seat starts with
the last saved setting and the launch reports a warning. A Claude seat launched
before the setting changed keeps its file when its conversation is continued or
resumed, including a restore from a snapshot taken after the change. A restore
from a snapshot taken before the change uses the rig's current file.

This setting decides only which file a fresh Claude Code launch writes OpenRig's
blocks to. What those blocks hold is decided apart, from their current sources:
wherever OpenRig writes its blocks, it refreshes the ones nobody edited and keeps
a block someone edited. A resume, a restore that keeps the conversation and a
managed compaction refresh the blocks in the file the seat already uses; only a
fresh launch picks the file again.

A rig that already wrote blocks into `CLAUDE.md` keeps them there after you
switch. Until you remove them, `CLAUDE.md` stays modified and Claude Code loads
both copies. Delete each `<!-- BEGIN OpenRig MANAGED BLOCK: … -->` …
`<!-- END OpenRig MANAGED BLOCK: … -->` section by hand and keep the rest of the
file. If `CLAUDE.md` has no other uncommitted edits you need to keep, you can
instead run `git restore CLAUDE.md`; that command discards every unstaged change
to the file, not only OpenRig's blocks. Running `rig down` on a rig that still uses
the default is not a substitute: it strips every OpenRig block from that
directory's `CLAUDE.md`, including blocks written by other rigs.

### Recurring watchdog jobs (`watchdogs`)

A rig can declare its own recurring wakes. The rig owns each job, so `rig up` on a fresh machine, `rig export` and
bundles all carry it:

```yaml
watchdogs:
  - id: rig-review
    policy: periodic-reminder
    target: ops.optimiser          # pod.member, like a cross-pod edge
    interval_seconds: 7200
    message: "Run the rig review."
```

- `id` is required and unique within the list. It may use letters, digits, `.`, `_` and `-`. The rig's name and the
  `id` identify the job: running `rig up` on the spec again, a daemon restart or a retry finds the same job, with its
  history and timing. Two rigs can use the same `id` without affecting each other.
- `policy` must be `periodic-reminder` in this version. `rig spec validate` reports any other policy, an unknown key,
  a target that isn't a member of the rig, an `interval_seconds` that isn't a positive integer and a missing `message`.
  For other policies, use `rig watchdog register`.
- The job is registered when its target starts: on the first start, a restore or a seat start. If the target fails to
  start, the launch warns `declared watchdog "<id>" not registered`, and the target's next start registers it.
  Validating, exporting or bundling a spec never starts a job.
- The daemon registers the job as `daemon@kernel`, so `rig watchdog update` refuses it. Edit the spec instead: a new
  `interval_seconds` or `message` updates the same job when its target next starts. A new `target` retires the old job
  and registers a replacement. If you stopped the old job by hand, the replacement is stopped too.
- `rig down` stops the rig's declared jobs, and `rig up` resumes them. A job you stopped with `rig watchdog stop` stays
  stopped through `rig down`, `rig up` and spec edits.
- Removing a declaration retires its job when the spec is next applied. Archiving or deleting the rig retires the rig's
  jobs too. Retired jobs keep their history in `rig watchdog list`. A rig of the same name, or the unarchived rig, puts
  an archived or deleted rig's job back when its target starts. `rig remove` of a member retires the jobs that target
  it, and the member's next start puts them back if you add it again.
- `rig export` writes the list as you declared it, without job ids, timestamps or history. A rig created from the
  exported spec gets its own job for its own member.
- Jobs registered with `rig watchdog register` are never changed by any of this, even for the same seat.

---

## Pod

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `id` | string | yes | — | Pod identifier. Must not contain dots or `@`. Must be unique within the rig. Used as the first segment of session names and logical IDs. |
| `label` | string | yes | — | Human-readable pod name. Shown in UI explorer, graph groupings, and detail surfaces. |
| `summary` | string | no | — | Pod description. |
| `continuity_policy` | ContinuityPolicy | no | — | Pod-level continuity/restore policy, validated and stored with the pod (see "Continuity Policy"). |
| `startup` | StartupBlock | no | — | Pod-level startup files and actions. Applied to all members in this pod via the startup layering model. |
| `cold_start` | boolean | no | `false` | Pod-level default for member `cold_start` (queue-driven cold start), also for a member added to the pod later (`rig add`, `rig grow`, `rig fork`), including the first member of a pod declared with no members. It is read from the seats' launch recipes, so a member added to a rig with no seats yet takes no pod default. A member's own value, including an explicit `false`, wins. A seat pool's agents never cold-start. See [Queue-driven cold start](#queue-driven-cold-start). |
| `on_demand` | boolean | no | `false` | Pod-level default for member `on_demand`: the pod's seats sleep once their work is done, and new work wakes them. A member's own value, including an explicit `false`, wins. Read from the seats' launch recipes. See [On-demand seats](#on-demand-seats). |
| `members` | Member[] | yes | — | The pod's members. It must be an array; validation doesn't refuse an empty one. |
| `edges` | PodLocalEdge[] | no | `[]` | Edges between members within this pod. Must use unqualified member IDs (not `pod.member`). |

### Pod ID Rules

- Must not contain dots (`.`)
- Must not contain `@`, which separates the pod/member portion from the rig name in session addresses
- Must be unique across all pods in the rig
- Becomes the first segment of the qualified logical ID: `{podId}.{memberId}`
- Becomes the first segment of the canonical session name: `{podId}-{memberId}@{rigName}`

---

## Member

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `id` | string | yes | — | Member identifier. Must not contain dots or `@`. Must be unique within the pod. |
| `agent_ref` | string | yes | — | Reference to an AgentSpec. Must start with `local:` (relative) or `path:` (absolute). Exception: `builtin:terminal` for infrastructure nodes. |
| `profile` | string | yes | — | Profile name from the referenced AgentSpec. Use `default` for the default profile. Exception: `none` for terminal nodes. |
| `codex_config_profile` | string | no | — | Codex-only native profile passed as `-p <name>`; letters, numbers, `_`, `.`, `-`. Separate from the AgentSpec `profile`. With the normal launch mode, this replaces OpenRig's explicit workspace-write sandbox flag. A full-bypass policy instead emits danger-full-access and omits this profile argument. To keep the profile, put full access in the profile itself, or record a workspace-write or read-only `codex_permissions` envelope, which keeps it. |
| `codex_permissions` | mapping | no | — | Codex-only sandbox and approval envelope, emitted as explicit flags on every managed launch and resume; see [per-member Codex permissions](#per-member-codex-permissions). |
| `claude_token` | mapping | no | — | Claude-only `{ label, file }`: the seat's own subscription token file, by absolute path, used from its first launch; see "A seat's own subscription token" under [launch environment](#launch-environment). |
| `runtime` | string | yes | — | Agent runtime. Current supported values: `claude-code`, `codex`, `pi`, `omp`, `omp-tui`, `terminal`, `stub`. `stub` is a deterministic test harness, not an agent: a Node runner in the seat's tmux pane goes through the normal launch, skill projection, startup-file and readiness path, follows `<cwd>/.openrig/stub/script.json` when present, and calls no model. See "What a stub can and cannot prove" in `docs/as-built/test-layers.md`. |
| `cwd` | string | yes | — | Working directory for the agent. `${project:<id>}/relative/path` (or `${project:<id>}` for its root) resolves against that named project in the workspace catalog, in any rig spec. A missing, ambiguous or malformed project reference reports a preflight error; register or correct the project, or supply `--cwd`. Bundles that carry the named project preview its destination and register it before launch ([member working directories in a carried project](rig-bundle.md#member-working-directories-in-a-carried-project)). A relative path resolves against the rig root (the directory containing the rig spec). If that path exists as written, it is used. Otherwise a leading `~` or `~/` expands to the home directory (`~user` does not) and `$VAR` / `${VAR}` expand from the daemon host's environment; a relative result still resolves against the rig root. A reference to an unset variable stays as written, so the cwd is that literal path and works only if it exists. Use `"."` for the rig root itself. Can be overridden at launch time with `rig up --cwd`. A cwd inside the OpenRig installation fails preflight unless `--cwd` is given. Editing this declaration does not update an existing seat; use [`rig seat set-cwd`](agent-startup-guide.md#change-an-existing-seats-working-directory) to save its future launch directory. |
| `label` | string | no | — | Human-readable member name. Shown in UI when present. It's stored on the seat's node when the node is created, and the node list and detail (`GET /api/rigs/<id>/nodes`) carry the stored name as `label`, null when there's none. A tmux attach with `rig attach --display-name` replaces the stored name with that display name. |
| `model` | string | no | — | Model override. Runtime-specific (e.g., `claude-opus-4-6` for Claude Code). |
| `effort` | string | no | — | Reasoning effort override, trimmed. Claude gets `--effort`, Codex `-c model_reasoning_effort=…`, Pi `--thinking` (see "Pi" below). A non-string value is ignored with an advisory. |
| `advisor` | string | no | — | Claude-only Advisor model for this seat. Overrides the AgentSpec profile/default; blank or non-string values are ignored with an advisory. |
| `claude_mcp` | `none` | no | normal loading | Claude members only. Disable MCP server loading for this agent on every launch and resume. Omit the field to keep Claude's normal configuration; see [Claude MCP loading](#claude-mcp-loading-runtime-claude-code). |
| `launch_wrapper` | string[] | no | — | Local `pi`, `omp-tui`, `codex`, `claude-code` and community-harness members; runner presets must declare wrapper support. Literal argument prefix applied to the native executable and its arguments on fresh launch, relaunch, rebuild, resume, fork, restore and handover; `[]` explicitly clears a stored wrapper when re-applying an authored spec, while omitting the key leaves an existing seat's stored choice unchanged. See [Launch wrapper](#launch-wrapper-runtime-pi-and-codex). |
| `process_limits` | map | no | — | Linux/systemd hosts only, opt-in for this seat, each key on its own. `{ tasks_max: N }` (an integer from 1 to 4194304) and `{ memory_max: <size> }` (an integer number of bytes, or `<n>K`, `M`, `G` or `T`, base 1024; a whole number of MiB up to 2^53 − 2^20 bytes) put the seat's own processes in a systemd user scope of their own with `TasksMax=N` and `MemoryMax=<bytes>`; both keys together share that one scope. The other seats, the daemon and the terminal server stay outside it. Applies to the seat's new launches; a fresh launch the host can't cap is not started, and a recovery goes ahead with a warning. Any other key (a CPU limit) is refused. `{}` clears the stored limits when re-applying an authored spec, a mapping replaces them whole, and omitting the key leaves them unchanged. Valid on terminal members too. See [Process limits](#process-limits-linuxsystemd). |
| `statusline_throttle` | integer | no | — | Claude members only, opt-in. Runs OpenRig's context collector from the status line at most once every N seconds (1 to 120); `0` clears a stored throttle when re-applying an authored spec, while omitting the key leaves it unchanged. Also settable with `rig seat set-statusline-throttle`. See [Status line throttle](#status-line-throttle-runtime-claude-code). |
| `claude_remote_control` | boolean | no | — | Claude members only. Starts Claude Code's Remote Control with this seat (`true`) or keeps it off (`false`), by sending `remoteControlAtStartup` in the seat's own launch settings. Omit it to leave Remote Control to your Claude settings. See [Remote Control per seat](#remote-control-per-seat-runtime-claude-code). |
| `pool` | map | no | — | Makes this member the model of a seat pool: `{ max: N, … }`. Stored, validated, and acted on by the member's `seat-pool` watchdog job ([Seat pools](seat-pools.md)). Anything wrong inside the block is an advisory and the block is not used; the spec stays valid. `{}` clears a stored block when re-applying an authored spec, while omitting the key leaves it unchanged. A daemon from 0.7.18 or earlier refuses a spec with this key. See [Seat pool](#seat-pool-pool). |
| `permission_policy` | string | no | — | Member-level permission policy; overrides the rig's. Not valid on terminal members. |
| `env` | map | no | — | Launch environment for this seat, laid over the rig's `env`. Same rules as the rig-level field. Valid on terminal members too. See "Launch environment" below. |
| `agent_file` | string | no | — | Claude members only. A Claude agent definition (a `.md` file with `name` in its frontmatter) for this seat. It's copied into the seat's own storage and launched as `--agent openrig:<name>`. A path beside the spec: no `..`, not absolute. |
| `append_system_prompt_file` | string | no | — | Claude members only. A prompt file appended to Claude's system prompt for this seat. It's copied into the seat's own storage and passed as `--append-system-prompt-file`. A path beside the spec. |
| `plugin_dirs` | list | no | — | Claude members only. Claude plugin folders for this seat, each copied into the seat's own storage and loaded through `CLAUDE_CODE_PLUGIN_DIRS`. Paths beside the spec. Each is copied under its folder name, so two folders with the same name are refused; an empty list is none. A missing file or folder fails that seat's launch by name. `rig bundle create` carries all three; `rig export` names a seat whose additions it doesn't carry. With `launch.claude_sideload` off, these folders and an `agent_file` aren't loaded, and each launch names them ([refocus-channel.md](refocus-channel.md)). |
| `plugin_channels` | list | no | — | Claude members only. Plugin channels this agent registers for, as `plugin:<name>@<marketplace>` entries, passed as one `--channels` on every launch; see [Claude plugin channels](#claude-plugin-channels-runtime-claude-code). |
| `role` | string | no | — | The seat's role, letters, digits, `_`, `.` and `-`. Not valid on terminal members. |
| `restore_policy` | string | no | the AgentSpec's | Restore behavior. One of: `resume_if_possible`, `relaunch_fresh`, `checkpoint_only`. The default comes from the AgentSpec's `defaults.lifecycle` (else `resume_if_possible`) as narrowed by its profile; a member value may only narrow it further, in that order. |
| `cold_start` | boolean | no | `false` | Opt in to queue-driven cold start for this seat: when queued work targets the seat, its rig is running, and the seat's runner is not live, the daemon launches just this seat through the existing single-seat launch path (resuming its conversation when a resume token exists). Never fires for a seat stopped intentionally (a human `rig seat stop`, `rig down`, a removal), a seat removed from the spec, or a rig with no other live seat. A resource-reclaiming daemon stop (the idle reaper's `daemon:seat-reaper`/`idle_reap`) is revivable. A member's explicit value wins over the pod's `cold_start`. See [Queue-driven cold start](#queue-driven-cold-start). |
| `on_demand` | boolean | no | `false` | The seat sleeps once its work is done and new work wakes it into the same conversation. A member's explicit value wins over the pod's `on_demand`. See [On-demand seats](#on-demand-seats). |
| `keep_alive` | boolean | no | the AgentSpec's, else `false` | When `true`, the daemon relaunches the seat if it falls while the daemon is running, including when its agent exits to the shell (`/exit` too), and leaves it down if it was stopped with `rig seat stop` or `rig down`. Overrides the AgentSpec's `lifecycle.keep_alive` in either direction. See [Keep a seat running](#keep-a-seat-running-keep_alive). |
| `compaction_strategy` | string | no | — | `default-compaction`, `managed-compaction`, `handover` or `apprentice-handover`; `harness_native` and `pod_continuity` are accepted as deprecated aliases, and `custom_prompt` is refused. `managed-compaction` and `apprentice-handover` create their jobs only for `claude-code` seats; see [Codex compaction and sizing](agent-startup-guide.md#codex-compaction-and-sizing). |
| `mechanic` | string | no | — | A canonical `seat@rig` session address, for `apprentice-handover`. |
| `session_source` | object | no | — | Start the seat from an existing session: `fork` with `native_id`, `rebuild` with `artifact_set`, or `agent_image` with `image_name`. A Claude Code `fork` needs Claude Code 2.0.73 or later. Not valid on terminal members. Rebuild `artifact_set` paths are read as given, relative to the daemon's working directory, so an absolute path is the reliable form. |
| `starter_ref` | object | no | — | `{ name }` of an agent starter (`^[a-zA-Z0-9][a-zA-Z0-9_-]*$`) whose files lead the seat's startup. Not valid on terminal members or with a fork. |
| `startup` | StartupBlock | no | — | Member-level startup files and actions. Applied only to this member. |


### Queue-driven cold start

A seat with `cold_start: true` (member, or pod-level default) is started when work
arrives and it isn't running: when queued work targets the seat and the queue cannot
deliver — the seat has no live runner — the daemon launches just that seat through
the existing single-seat launch path, resuming its saved conversation when a resume
token exists and never silently replacing a live conversation with a fresh one.

The opt-in comes from each seat's launch recipe, saved when the seat is created.
Editing `cold_start` in the rig spec later does not update existing seats, even if
`rig spec validate` passes. There is no supported command to change this setting
in place for an existing seat; seats created from the updated spec use its new value.

The daemon cold-starts a seat only when all of these hold:

- the seat opted in and is still in the rig's current spec (a removed seat never starts);
- the seat's rig is running — some other seat of the rig is live (a down rig keeps
  whole-rig restore as the operator's choice);
- the seat's latest stop was **not** an intentional stop. Eligibility is keyed on who
  stopped the seat, not merely that it is stopped:
  - a human `rig seat stop`, `rig down`, or a seat removal records a deliberate end
    state, and cold start never revives it;
  - the only revivable stops are the daemon's resource-reclaiming ones: the idle reaper (a
    separate feature) stops a seat as operator `daemon:seat-reaper` with reason
    `idle_reap`, and an `on_demand` seat sleeps after its work with reason `work_done`, precisely so new work can wake
    it again;
  - a seat that was never stopped intentionally (a crash, a lost session) is dormant;
  - a rolled-back launch (`superseded` row, a failed start) is refused like an intentional
    stop — a failed start is never auto-revived;
- the seat's tmux session is gone (a probe that throws is not evidence of absence — the
  seat is left alone, fail-closed).

Stop attribution is tied to the exact session id, not its reusable tmux name. An old
reaper stop cannot authorize reviving a later generation stopped by a person or `rig down`.
A rig whose **only seat is dormant never cold-starts**: the running-rig gate requires
a live peer. Start that seat explicitly with `rig launch`; this flag does not start down rigs.

The launch is the ordinary single-seat door (`rig launch`), so it takes the
delivery-guard lifecycle lease, rechecks stop intent, opt-in and seat identity under that
lease, and applies the normal restore decision: a
`resume_if_possible` seat with a usable token resumes its conversation, and a seat
whose conversation cannot be resumed parks as `awaiting-decision` with no session
started rather than being silently replaced by a fresh one.
A cold start also parks as `awaiting-decision` when the snapshot's occupant is no longer
the seat's current session: a stale snapshot never silently replaces a newer conversation.

Simultaneous arrivals are coalesced into one launch, attempts are at least a minute
apart, and a seat that fails to start three times in a row stops cold-starting
until liveness is observed or a launch succeeds — the cap never expires by time. Refusal
evaluations coalesce per seat within each queue drain pass, with a one-second TTL;
the next pass checks liveness again. Once the seat is running, the queue's existing
unroutable-wake retry delivers the waiting rows; no new scheduler is involved.
`cold_start` doesn't stop a seat, and it doesn't keep one down at `rig up`: a seat sleeps only when the
daemon stops it, either the idle reaper ([seat-scaling.md](seat-scaling.md)) or, for an `on_demand` seat, once its
work is done ([On-demand seats](#on-demand-seats)).

### On-demand seats

A seat with `on_demand: true` (member, or pod-level default) sleeps once its work is done, and new work wakes it into
the same conversation. It's put to sleep when all of these hold, for the quiet window
(`policies.seat_scale.on_demand_quiet_seconds`, default 120, 30–86400):

- no row addressed to it is pending or in progress. A row **blocked** on a dependency doesn't keep it awake: the
  answer, like any new work, wakes it;
- it's idle at its prompt, with nothing to answer and no background work;
- on Claude Code and Codex, its input box reads empty: a draft someone is writing, or a box that can't be read, keeps it
  awake. Other runtimes have no input-box condition yet;
- its activity hasn't moved during the window (a new turn starts the window again).

**It sleeps only where seat scaling is on.** On a default install nothing sleeps: `policies.seat_scale.enabled` is
`false` and `observe` is `true`. Set `enabled` to `true` and `observe` to `false` first. `rig seat status` says when an
on-demand seat doesn't sleep, and why.

It sleeps through the idle reaper's own checked stop: its conversation is captured first, and the stop is recorded as
operator `daemon:seat-reaper` with reason `work_done`, a standby stop like the reaper's `idle_reap`. So the same wakes
resume it: queued work (a queue row) and a watchdog reminder. A plain single-seat `rig send` also starts its wake; the
message is kept for delivery once the seat is awake, and the send answers that the seat is waking. If the wake can't
start, or this sleep's wake has already failed, the send says why. A wake that fails after the send has answered isn't
reported by that send: `rig ps --nodes --json --rig <rig>` shows `wakeState: "wake_failed"` with its `wakeReason`, and
the next send to that seat reports it. A wake the seat's typing guard holds (mode `hold`) isn't a failure and isn't
recorded: the send still answers that the seat is waking, `wakeState` stays empty, the seat stays asleep with the
message kept, and the next send or queue row asks for the wake again. `rig seat status <seat> --json` shows the guard
as `typingGuard`. The same `rig ps` command shows `onDemand: true`; in the plain `rig ps --nodes --rig <rig>`
table, a seat the daemon put to sleep reads `asleep`. Name the seat's own rig: without `--rig`, `--nodes` lists the
current session's rig, and outside a managed session it asks for one.

What still applies, as for idle reaping:
- `policies.seat_scale.enabled` and `observe`, as above (observe only records that it would sleep);
- `protected_rigs` (`coordination` is always protected);
- a person's stop stays a stop.

Sleeping after work doesn't count toward `max_reaps_per_24h`, idle reaping's daily breaker, so it can happen many
times a day.

Idle reaping's workspace check (uncommitted changes in the rig's repositories) doesn't apply. A sleep after work deletes
nothing, and the workspace survives it, so on-demand seats are never held awake by it or probed for it. If the seat
reaper has stopped for good (its recorded end, see [seat-scaling.md](seat-scaling.md)), nothing sleeps until that's
cleared, and `rig seat status` says so.

Its rig doesn't need to be in `opt_in_rigs`, which governs idle reaping only.
The flag comes from the seat's launch recipe, so set it before the seat is created, as with `cold_start`.

Idle stopping and reaping are a separate feature and not part of the `cold_start` opt-in.

### Claude MCP loading (`runtime: claude-code`)

Set `claude_mcp: none` on an individual member to launch it without MCP servers:

```yaml
members:
  - id: reviewer
    agent_ref: local:agents/reviewer
    profile: default
    runtime: claude-code
    cwd: .
    claude_mcp: none
```

OpenRig passes `--strict-mcp-config --mcp-config '{"mcpServers":{}}'` to
Claude for this seat. Strict mode selects only the supplied empty server set,
excluding servers from user, project, team and plugin configuration. It does
not disable plugin skills or change the seat's permission mode. The choice is
saved on the seat and carried through fresh starts, forks, resumes (including
saved startup context) and handover successors. Export and bundle round trips
preserve it. The same field is supported on legacy `nodes` declarations.

Other agents in the same directory keep their own choices; OpenRig does not
rewrite shared MCP configuration files. Omit the field for Claude's normal
loading. A later launch from an authored spec without the field clears the
seat's saved opt-out once the launch is accepted for startup; a rejected
launch leaves the choice unchanged. Restarting from saved context keeps it.
Only `none` is accepted, and the field is invalid on other runtimes. If the
seat switches to another runtime, the Claude choice stays dormant and applies
again if it switches back. A currently running Claude process is unaffected.
Export describes the current runtime and omits a dormant Claude choice. YAML
exports name each affected agent in a `# Not carried:` comment, which `rig export`
also prints after writing the file; JSON exports keep their existing shape. If
you rebuild from that export and switch back to Claude, restore `claude_mcp: none`
in the Claude declaration. Re-check this setting after downgrading
OpenRig too: older versions can ignore it.

Shutdown resume probes and the displayed native recovery commands (including
the conversation picker) also carry the saved MCP choice. If shutdown cannot
read that choice, it skips the probe and retains the token; shutdown proceeds.

This opt-out is incompatible with an active enterprise `managed-mcp.json`:
[Claude rejects strict overrides of that managed server set](https://code.claude.com/docs/en/managed-mcp#servers-passed-with---mcp-config-or---strict-mcp-config).
OpenRig keeps the requested opt-out flags, so startup and resume remain subject
to that native refusal; it does not fall back to loading servers. Use a host
without that managed configuration, or omit the opt-out to use the managed set.

#### App-facing connectors and the servers a seat loads

A Claude seat's MCP servers come from several places at once: Claude Code's own configuration, its plugins, the
claude.ai connectors of the account the seat signs in with, and any role MCP resources its profile selects
([One MCP declaration for a role](agent-spec.md#one-mcp-declaration-for-a-role)). OpenRig adds the role's servers at
launch and leaves the other sources as they are.

An app-facing connector is a different kind of server from one chosen for a seat. It's how a person's chat app reaches
OpenRig, and it's written for that app: its instructions can tell the client to send every turn to a set recipient.
When the account a team's seats sign in with has such a connector, each seat loads it too, with those instructions,
although a working seat routes its work through OpenRig.

Two things that look alike differ:

- **A permission deny** for a server's tools (`mcp__<server>` in `claude_permissions.deny`) stops the seat from calling
  them. The server can still connect, and its instructions can still reach the seat's prompt.
- **Leaving a server out** keeps the server and its instructions out of the session.

What you can do today:

- **To leave out every claude.ai connector for one member,** set `ENABLE_CLAUDEAI_MCP_SERVERS: "false"` in that member's
  `env` (Claude Code's "[Disable claude.ai connectors](https://code.claude.com/docs/en/mcp#disable-claude-ai-connectors)").
  It removes all of them, not a chosen few. The spec's `env` applies to seats made from the spec. A seat that already
  exists launches with its saved environment, not the edited file, so save the value on it first with
  `rig seat set-env <seat> ENABLE_CLAUDEAI_MCP_SERVERS=false --reason "<why>"` (see
  [Launch environment](#launch-environment)). Stop the seat and launch it again, as in the example below, then check
  which servers the seat loaded (`/mcp` in the seat) rather than assuming.
- **Leaving out one named server for one seat** isn't an OpenRig setting yet. It's proposed in
  [#5322](https://github.com/mvschwarz/openrig/pull/5322).

An example, reported on [#3928](https://github.com/mvschwarz/openrig/issues/3928#issuecomment-8276420891) by Kayhusk on
2027-01-01, with OpenRig 0.8.6 and Claude Code 2.1.358 (OpenRig's maintainers haven't reproduced it): three seats sharing
one account loaded nine claude.ai connectors. Six were the team's own voice connectors into OpenRig, whose instructions
told the client to submit every turn to the configured recipient. That instruction came from the team's voice front
end, not from OpenRig's MCP server, and no calls to those connectors were seen. With `ENABLE_CLAUDEAI_MCP_SERVERS:
"false"` in each member's `env`, stopping each seat and launching it with the same conversation removed all nine. Two
other servers stayed listed; they weren't called.

### Claude plugin channels (`runtime: claude-code`)

Set `plugin_channels` on a Claude member to register that agent for channel
notifications (messages a plugin's MCP server pushes into the session):

```yaml
members:
  - id: support
    agent_ref: local:agents/support
    profile: default
    runtime: claude-code
    cwd: .
    plugin_channels:
      - plugin:example-channel@example-marketplace
```

OpenRig passes `--channels plugin:example-channel@example-marketplace` to this
agent's Claude on every launch, resume, fork, restore and handover. Several
entries follow one `--channels`, space-separated, and OpenRig's own session
options come after them. Claude Code 2.1.316 hides `--channels` from
`claude --help`, so it isn't listed there. An agent without the field gets no
`--channels`, and nothing is added for other agents or other runtimes; there is
no rig-wide or environment default.

Each entry is `plugin:<name>@<marketplace>`, both names made of letters, digits,
`.`, `_` and `-`, starting with a letter or digit. `server:` entries and Claude's
`--dangerously-load-development-channels` aren't supported. Combining a non-empty
channel list with `claude_mcp: none` produces a validation warning: that setting
starts Claude without MCP servers (plugin servers included), so no channel could
register. OpenRig keeps both settings and launches the member normally. Remove
`claude_mcp: none` to use the channels, or remove `plugin_channels` to keep the MCP
opt-out. OpenRig doesn't install plugins or marketplaces, or change the settings
that admit a channel: whether each channel registers is Claude's decision (the plugin installed, and
admitted by your organisation's channel settings or Claude's approved list).

Selecting a channel for one agent doesn't isolate what the plugin shares with
other agents. A token or other credential the plugin keeps in its own
configuration is the same for every agent that loads that plugin.

The selection is saved with the seat's other launch additions when the seat
starts from the spec, and starting it from a spec without the field removes it.
`rig seat launch --plan` and `rig skill loadout --seat` list it, a fork keeps it,
and `rig bundle create` and `rig export` carry it in the member; a bundle's
before-install view names each channel as a need. A running Claude process is
unaffected.

### Claude Advisor (`runtime: claude-code`)

Set `advisor` independently of the primary `model`:

```yaml
members:
  - id: owner
    agent_ref: local:agents/implementer
    profile: default
    runtime: claude-code
    cwd: .
    model: claude-sonnet-5-5
    effort: medium
    advisor: opus
```

OpenRig passes `--model claude-sonnet-5-5 --effort medium --advisor opus` to this
Claude session. The primary model stays Sonnet. Advisor resolution uses the member's
`advisor`, then the profile's `preferences.advisor`, then the agent's `defaults.advisor`.
Blank candidates are skipped before applying this precedence. Materialization stores
the resolved value, so node/graph output, exported specs and snapshots include it even
before the first launch. Launching the original spec re-resolves its current preferences.
The selection is supplied again on resume, restore, fresh restart and handover. A fork
uses the resulting member's configuration and keeps its own conversation identity.

This requires a Claude Code version that supports `--advisor`. OpenRig never writes
`advisorModel` to user or project settings. Members sharing a checkout can therefore
choose different Advisors. When Advisor is unset, no flag is emitted and Claude's
own defaults/settings apply. Other runtimes ignore this field.

<a id="launch-wrapper-runtime-pi-and-codex"></a>

### Launch wrapper (`runtime: pi`, `codex` and `claude-code`)

Set `launch_wrapper` on a local `pi`, `codex`, `claude-code` or community-harness member to prefix its native executable and arguments with a literal argv vector:

```yaml
members:
  - id: impl
    agent_ref: local:agents/impl
    profile: default
    runtime: codex
    cwd: .
    launch_wrapper: ["launcher", "exec", "--profile", "seat-a", "--"]
```

- **Scope and literal argv:** Local `pi`, `omp-tui`, `codex`, `claude-code` and supported community-harness members support `launch_wrapper`; legacy flat nodes support it only on `pi`, `omp-tui`, `codex` and `claude-code`. Other runtimes, including the maintained `openshell-claude` environment path, reject it, including `[]`. Community preset capability and execution requirements are defined in the [runner contract](harness-runner-contract.md#2-declare-it-what-the-preset-says-fixed-at-launch). Each fork uses its target member's own selection. Arguments are literal strings without NUL, CR or LF; spaces, quotes, metacharacters and empty non-executable arguments are preserved.
- **Executable resolution:** `launch_wrapper[0]` must be an absolute path or bare command name. Preflight and launch resolve it using the daemon's launch `PATH` and working directory, before adding the seat's `rig` bin directory. Relative paths containing `/`, aliases and functions are unsupported for the wrapper itself.
- **Native child and `exec` contract:** The wrapper prefixes the resolved Codex entry, prefixes the resolved Pi child executable inside the host runner, or prefixes the real Claude executable and native arguments. Managed Claude applies it after rebuilding the environment; pinned continuations retain their executable. The wrapper must `exec` its child in place, preserving working directory, environment, signals, exit status and TTY stdio (Claude/Codex) or RPC pipes (Pi). Supervising wrappers are unsupported.
- **Classic Claude lookup:** Wrapped classic launch supports bash, zsh, sh and dash and requires `command -v claude` to resolve to an executable file. OpenRig doesn't look past an alias or function named `claude`, which may carry your settings: the pane prints `OpenRig: claude is a shell function here, and a launch_wrapper needs claude to be an executable file; no agent started.` (or `shell alias`), and the seat's ready check reports that reason with the remedy. Any other lookup failure prints `launch_wrapper unavailable; no agent started.` To keep custom flags or environment, put them in a `#!` script named `claude` on `PATH`; the wrapper runs that script ([#1477](https://github.com/mvschwarz/openrig/issues/1477)).
- **Fail-closed (never unwraps):** The selected wrapper applies across fresh launch, relaunch, rebuild, resume, fork, restore, handover and supported runtime switches. Invalid stored metadata, non-POSIX panes, unavailable wrapper support, missing session identity or an unusable wrapper refuses launch. Failures after dispatch remain visible in the pane or Pi runner's markers; OpenRig never runs unwrapped, including Pi's long-command (`launch_path_too_long`) host-runner retry.
- **Persistence and clear:** On new seats, absent or `launch_wrapper: []` stores no wrapper. Applying an authored spec to an existing seat retains the stored selection when absent, clears it with `launch_wrapper: []`, and replaces it with a non-empty array. Recreation/import uses the incoming spec; older snapshots preserve the current selection. First-start retry refuses wrapper changes. Runtime switches carry it to supported successors; validation occurs at execution. For an existing seat, `rig seat set-launch-wrapper <seat> --argv-file <json> --reason <text>` (or `--clear`) saves a wrapper for its next launch, resume, restore or runtime switch without changing the running process; otherwise change the spec and use the supported create/recreate/apply flow. Export and node inventory include the configured value.
- **Boundary:** An argv prefix is not proof of sandbox isolation, tooling availability, memory wiring or governance enforcement. Verify the wrapper and runtime independently.

### Process limits (Linux/systemd)

Set `process_limits` on a member to cap how many tasks (processes and threads) that seat's own processes may hold at
once, how much memory they may be charged, or both, so a seat that forks or allocates without end hits its own limit
instead of the host's:

```yaml
members:
  - id: impl
    agent_ref: local:agents/impl
    profile: default
    runtime: codex
    cwd: .
    process_limits:
      tasks_max: 512
      memory_max: 4G
```

- **Opt-in, per seat and per key, no default:** Only a member with `process_limits.tasks_max` or
  `process_limits.memory_max` gets a limit, and only the keys it sets. Without the map, a seat launches exactly as
  before. `tasks_max` and `memory_max` are the only supported keys; any other key, such as a CPU limit, is refused by
  name rather than accepted and ignored.
- **Host rules on tmux's own scopes:** from 0.7.22, on Linux, a tmux server OpenRig starts has no session bus, so tmux
  doesn't move its panes into `tmux-spawn-*.scope` units. A systemd drop-in or a monitoring rule that matches
  `tmux-spawn-*.scope` (a `MemoryMax=` or `CPUQuota=` there, say) therefore matches none of these seats. A seat that
  launches without `process_limits` or `seat_slice` stays with the terminal server (except a newly created built-in
  kernel's seats on Linux, which are grouped; see [Seat grouping by rig](#seat-grouping-by-rig-seat_slice-linuxsystemd)): in `openrig-tmux-<id>.scope` when
  the daemon runs as a systemd user service, and in the daemon's own cgroup otherwise. To cap a seat, use
  `process_limits` here; to share the machine between rigs, use `seat_slice: rig`. OpenRig offers no per-seat CPU limit.
- **The boundary:** The seat's pane command starts in a transient `systemd-run --user --scope` of its own, in
  `openrigseats.slice` (beneath its rig's slice there when the rig sets `seat_slice: rig`), with `TasksMax=N` and/or `MemoryMax=<bytes>` as its only limits (one scope for both). The
  seat's processes leave the terminal server's scope:
  a limit an operator put on that scope no longer covers this seat. The other seats, the daemon and the terminal server
  stay where they were, outside this seat's limit. Processes the seat itself starts through `systemd-run --user` land
  in units of their own and are not counted against it. The limit guards the host against a seat's runaway forks; it
  is not isolation. The seat's environment names the shared terminal server (`TMUX`), so a pane, window, popup or
  `run-shell` the seat asks that server for (a harness's teammate panes too) is forked by the server, outside this
  seat's scope and its limit. The limit is also cooperative: a process in the seat that reaches the user manager can
  raise its own scope's `TasksMax` with `systemctl --user set-property`. The short-lived terminal OpenRig opens to
  check that a Claude conversation can be resumed runs without the seat's identity, outside any seat scope.
- **What `memory_max` counts:** the memory charged to the seat's scope (`memory.max`): its processes' RAM and the page
  cache their file reads and writes bring in. Swap is not limited (no `MemorySwapMax=` is set): on a host with swap, a
  seat at its limit is reclaimed and may swap, which shows as a limit hit, not as an OOM kill. When reclaim can't keep
  it under the limit, the kernel's OOM killer kills a process in the seat's scope. With `OOMPolicy=continue` (systemd
  253 or later, set when the host takes it) the rest of the scope goes on; on an older systemd, that first OOM kill
  stops the seat's whole scope, so the whole seat ends. Pages a process was charged before it entered the scope stay
  charged where they were. The panes the terminal server forks (above) are outside this limit too.
- **A fresh launch that can't get the limit is not started:** A fresh launch (first launch by `rig up`, `rig seat launch
  --fresh`, and a relaunch without a snapshot; a first start through the restore path, such as a never-occupied seat's
  start or auto-rehydrate, is a recovery, below) says it couldn't apply the limit instead of starting the seat without
  it, with one of four codes:
  - `process_limits_unsupported` for a positive inability of the host: not Linux, `systemd-run` or `systemctl` not on
    the daemon's `PATH`, a systemd too old for seat scopes (it needs 236 or later), no user manager running for the
    user (no socket to reach it), or a throwaway scope with no cgroup v2 path, no `pids.max`, or a `pids.max` that is
    not the value (the pids controller is not delegated), no `memory.max`, or a `memory.max` that is not the value (the
    memory controller is not delegated), or a `MemoryMax=` systemd refused. The seat has one scope, so a host that
    supports only one of the requested keys refuses the whole seat; `processLimits.limit` (`tasks_max` or
    `memory_max`) names the one it can't give when it is known;
  - `process_limits_setup` when this setup can't use a scope, with the way out: no `XDG_RUNTIME_DIR` and no
    `/run/user/<uid>` (start the daemon with `XDG_RUNTIME_DIR` set, or as a systemd user service), coreutils' `timeout`
    not on the daemon's `PATH`, `terminal.inherit_tmux_environment` on (a seat with a limit needs the scoped launch
    environment: set it to false), a daemon that gives seats no launch environment, or a seat placed in an environment
    guest (its agent runs in the guest, and a scope on this host would hold only the local viewer);
  - `process_limits_unverified` (retryable, save where said below) when it isn't known either way: the user manager
    timed out or its socket refused the connection (starting or restarting), the probe read nothing (no `pids.max` or
    `memory.max` it asked for) or output it could not understand, the probe command ended with SIGKILL (the signal
    alone, with no exit code, or exit status 137; the reason says which) under the requested `MemoryMax=` (the process and the cause aren't confirmed: the OOM killer at that limit, the
    host's OOM killer, systemd-oomd or a manual kill look the same; a larger value may help; `processLimits.limit` is
    `memory_max`), an error not recognized, a launch setting that couldn't be read, a failed check from the last minute (reported with its age), or a scope start the launch
    didn't see in time (its new session is removed, by the identity tmux printed when it made it, and the seat is never
    started again without the limit; when it can't be removed, the refusal says the session may still be running and
    how to stop it, without a retry, and its `processLimits` carries `possiblyRunning: true` and `retryable` false). What
    was seen of the command is said apart from what became of its terminal: only a start that failed before the command
    (the pane died with its start marker still pending) reads "not started" and retryable. When the command started in
    the scope but its process wasn't seen there in time, when the time ran out with the pane still alive (its wrapper
    can still start the command after the last look), or when its pane or its start marker couldn't be read, the
    refusal says the command started (or may have), what became of its terminal, and suggests no retry:
    `processLimits.commandStarted` is `true` or `"unknown"`, and `retryable` is false. A capped launch whose `new-session`
    printed no pane and whose session can't be read back is refused the same possibly-running way (a session positively
    absent stays `session_not_created`). The first launch after that minute checks again, so a setup fixed meanwhile is
    seen;
  - `process_limits_invalid` when the seat's stored value can't be read: only this seat is affected, and the value is
    kept until a re-applied spec replaces or clears it.
  Over HTTP, `process_limits_unverified` answers 409 and the other three 422, with `retryable` and `processLimits` (the
  kind, the reason, the requested values and, when known, the `limit`). A daemon that is not itself a systemd user service is no reason: the probe
  decides. To launch an existing seat as before, re-apply its spec with `process_limits: {}`: with the key just
  removed, the stored limit stays (see "Persistence and clear").
- **A recovery goes ahead without it, and says so:** A handover, a runtime switch and a restart in place choose their
  path before anything is stopped. A restore and a resume (`rig up` from a snapshot, an auto-rehydrate, a resume of the
  seat's own conversation) are recoveries too, the fresh launch a restore falls back to for a seat with no saved startup
  context included: nothing of the seat runs then, and right after a reboot the user manager
  may not answer yet. Where the limit can't be applied, they go on without it and return a structured
  warning (`processLimits`: `state: "not_applied"`, the kind, the reason, whether a retry may help); the request stays
  stored, and the seat's status reads "requested, not applied" until a fresh launch applies it. A recovery never stops a
  seat and then fails for its limit. A scope failure late in the path (after the check) starts the seat again without
  the limit only when the seat's command is seen not to have started in the scope; when that can't be told (the start
  wasn't seen in time, or the command started in the scope and ended), nothing is run a second time, and the warning
  reads `state: "unknown"`, with `commandStarted` (`true` or `"unknown"`) as in the fresh refusal; its `retryable` only
  says the limit check may pass at the next fresh launch, since nothing is refused or run again. A restart in place
  keeps the process tree it has (and a limit already applied to it); when that process's limit can't be read back, its
  warning reads `unknown`. A bare agent pane's respawn carries no seat environment: it keeps the limit, in a new scope,
  only when the running process reads back as `applied` and a new scope can be made; otherwise it comes back without
  the limit, with the warning.
- **When it applies:** Each launch reads the stored value and starts the seat's new pane in a new scope. A seat that is
  already running is never moved or stopped: a changed value applies at that seat's next launch. A daemon restart
  relaunches nothing, so running seats keep the scope they started in.
- **Status:** `rig seat status <seat>` reads the limit back from the seat's running process, never from the spec
  alone. It reads the seat's own pane or, when no pane is recorded for the seat, its session's active pane, and says
  which (`readFrom`). The states: `applied` (its process is in a seat scope whose `pids.max` and `memory.max` are the
  values, each one requested), "requested, not applied" (known not under it: not running, launched before the key or by
  a recovery without it, another `pids.max` or `memory.max`, the reason naming which, or placed in an environment guest, whose pane holds only a local viewer, with the reason), `unsupported`
  (not under it, and the host positively can't make the scope), `unknown` (the readback failed), "stored value invalid"
  (the stored request can't be read; only this seat is affected, and the value is kept). A seat with no limit stored
  shows nothing and is not read at all, so a seat whose limit was cleared while it ran stays in its launch's scope,
  unreported, until its next fresh launch starts it without one. With `tasks_max`, it also shows `pids.current` and how many times a fork hit the limit (`pids.events` `max`). With `memory_max`, apart from those, it shows `memory.current`, how many times the seat's usage was about to go over the limit (`memory.events` `max`), and how many processes in its scope an OOM killer killed (`memory.events` `oom_kill`: any OOM killer, so a kill there is not proof that this limit ended the seat). Never
  stop a seat's scope by hand: that kills every process in it; use `rig seat stop`. By default a stop ends the session,
  leaving detached processes in its old scope, under its limit, until they exit. On Linux/systemd, `rig seat stop <seat>
  --reason <text> --stop-scopes` or `rig down <rig> --stop-scopes` also stops the exact scope observed from the process
  before shutdown. The unit must match this seat's launch name and contain neither the terminal server nor the daemon;
  an inner seat inheriting an outer seat's scope leaves that scope alone. Each scope and session outcome is reported separately. No scope, no running process, or an unsupported
  host is reported without a process-name search or fallback. An unloaded unit counts as stopped; repeating a stop with
  this flag succeeds when the session is already gone. Scope names are not saved with launches: after an earlier agent
  exit or failed scope cleanup, a later stop cannot rediscover the old unit. A failed captured-unit stop names that unit
  for manual cleanup. A scope stop waits up to two minutes; a timeout is unconfirmed and the unit may still be stopping.
  A final session-target refusal leaves the captured scope alone, even if an earlier check passed. Whole-rig cleanup
  starts independent scope stops together after the guarded session stops, so their wait windows do not add. Both
  local and remote CLI requests allow that scope window in addition to the existing teardown window.
  With this flag, failures after cleanup starts retain the exact scope report, including in JSON: a single-seat
  bookkeeping failure returns `stop_uncertain`, and whole-rig teardown collects started scope reports alongside later
  errors. An unconfirmed target is left alone. Without the flag, ordinary stop errors keep their existing behavior.
  A CLI talking to a daemon that does not report scope cleanup exits unsuccessfully, preserving its session result.
  Status reads only the running pane and does not show those old scopes.
- **Values:** `tasks_max` takes any count from 1 (systemd's own minimum) to 4194304 (the kernel's `PID_MAX_LIMIT`). No
  floor is imposed for every runtime: how many tasks a harness needs is the operator's choice, and a fork past the
  limit fails visibly as a limit hit. `memory_max` takes an integer number of bytes or a string `<n>K`, `<n>M`, `<n>G`
  or `<n>T` (base 1024, as systemd reads it; `512M` and `536870912` are the same value), and it must be a whole number
  of MiB: the kernel keeps `memory.max` in pages and reads back the page multiple below, so only a MiB multiple reads
  back exactly as asked on every page size. There is no floor in the spec: the throwaway `/bin/sh` that proves the
  limit inside a scope with it decides the low end. When the probe ends with SIGKILL at launch, the refusal is
  `process_limits_unverified` with `limit: memory_max`, saying what was seen and that a larger value may help
  (`process_limits_unverified`, above). Its top is 2^53 − 2^20 bytes (9007199253692416), the largest MiB multiple the daemon
  keeps exactly. As for `tasks_max`, no floor is imposed for every runtime, and the OOM kills show in the status. A
  percentage, `infinity`, 0, a negative or fractional value, a lowercase or unknown suffix, an empty string, a number
  of bytes written as a string, a value that isn't a whole number of MiB or one above that top is refused by name.
- **Persistence and clear:** On new seats, absent or `process_limits: {}` stores no limit. Applying an authored spec to
  an existing seat retains the stored limits when the key is absent, clears both with `process_limits: {}`, and
  replaces them whole otherwise (`{ tasks_max: 8 }` over a stored `{ tasks_max: 8, memory_max: 4G }` clears the memory
  limit); the new value is stored before that launch. First-start retry refuses a changed limit, and keeps a stored
  value it can't read as it is (that launch reports `process_limits_invalid`). Export includes the configured value,
  with `memory_max` in bytes. A
  seat whose stored value can't be read is exported without `process_limits`, and the rest of the rig exports as usual.
  The stored value stays as it is, and the export names the seat: a `# Not carried:` line at the top of the YAML (which
  `rig export` prints) with how to fix or clear it, and the `X-OpenRig-Export-Warnings` header on YAML and JSON (which
  `rig spec show --json` prints as a warning).

### Keep a seat running (`keep_alive`)

Set `keep_alive: true` on a member when that seat should come back by itself if it falls:

```yaml
members:
  - id: worker
    agent_ref: local:agents/worker
    profile: default
    runtime: claude-code
    cwd: .
    keep_alive: true
```

It's off by default. Without it, nothing relaunches a fallen seat, as before: you bring it back with `rig launch`,
`rig up --existing` or `rig start`.

- **Where it's declared:** on the member, or in an AgentSpec's `defaults.lifecycle.keep_alive` or a profile's
  `lifecycle.keep_alive` ([AgentSpec](agent-spec.md#lifecycle-defaults)). The most specific declaration wins: the
  member, then the profile, then the agent's defaults, and absent everywhere is off. A member can turn off what its
  agent turns on. It's a flat key on the member, beside `restore_policy`, not a `lifecycle` block. Terminal members can
  declare it too. The resolved value is stored with the seat when it's created and again when the spec launches it;
  `rig export` writes `keep_alive: true` for a seat that has it, `keep_alive: false` for a member that turned off what
  its agent turns on (in the spec last applied to the seat, a re-applied one included), and nothing for a seat that
  declares nothing. A first-start retry keeps the seat's stored value.
- **A fall versus a stop on purpose.** A fall is a seat whose session is gone without a stop request (its process
  exited, crashed or was killed from outside, or the host or the daemon went down unplanned), or a seat whose agent
  exited and left its pane at an empty shell, a deliberate `/exit` included. `rig seat stop` and
  `rig down` are stops on purpose and the seat stays down. Each records its stop request before the first step that
  stops anything (see [Checked seat stop](checked-seat-stop.md)), so a seat a `rig down` selected but hadn't reached
  yet, or a stop the daemon died in the middle of, also stays down. A keep_alive seat that has already fallen, or whose
  relaunch attempt failed, is covered too: `rig down` records the request on it, and `rig seat stop` records the stop
  instead of refusing a seat with nothing left to kill, and says the seat is now held down (unless an older session of
  the seat is still live, which it refuses as before, pointing at `rig seat clean`). An unplanned daemon or host loss never erases a stop
  recorded before it. A clean `rig daemon stop` isn't a stop of the seats: it changes no seat's desired state, leaves
  running sessions running and starts no recovery. To leave a keep_alive seat down, stop it with `rig seat stop` or
  `rig down`, not with a daemon stop or by exiting its agent.
- **How it comes back.** The daemon checks its keep_alive seats every 30 seconds while it runs. It first reconciles the
  seat against tmux and acts only when the session is proven gone (tmux reports it absent, or no tmux server is running):
  an unreachable socket or another unreadable probe, or a process still running, is not a fall, and a session that ended cleanly (`exited` without a stop request) is left as it is.
  It also acts when tmux still shows the session but the seat's agent has exited into its shell: once the pane is
  proven to hold an empty shell, the seat is relaunched in that same pane, which keeps its scrollback. The pane is
  checked again before the relaunch starts and once more just before it takes the pane, so a program someone started
  there in the meantime is left alone when one of those checks sees it. The last check runs inside each signal to the
  pane's shell, before HUP and again before KILL, and a program it finds holds that signal back. Reading the pane and
  sending the signal are still separate steps, so a program started in the small window between them may not be seen,
  and that signal can still reach the shell.
  Found at the first of those checks, the attempt isn't counted; found at the last one, it is.
  A retry of a failed relaunch needs the same proof, whatever status that launch left. Anything the check can't settle
  on any of the seat's sessions (a probe that proves nothing, a session tmux still shows, a recorded process still
  running, or one it can't check because the process table can't be read) leaves the seat as it is until a later check
  can. Only the sessions that decide the fall count: the seat's latest session, its other sessions under the same tmux
  name and the incident's own; a session you claimed and released is its owner's and never holds the seat back. A tmux
  socket removed by a reboot's `/tmp` cleanup is not left undecided when the process recorded for the seat's latest
  session, observed since that session began, is no longer running: as `rig down` does, the daemon starts an empty tmux
  server and probes again, so a seat that is really gone is proven gone. Without that proof (no such record, or one for
  another session) the seat waits. It relaunches through the
  same one-seat launch as `rig launch <rig> <seat>`, under the seat's `restore_policy`: it resumes the conversation when
  it can and never asks for a fresh start of its own (only a declared `restore_policy` starts one fresh), so a seat
  whose conversation can't be resumed waits for a person instead of silently starting blank. A live session that
  survived is never launched a second time. Right before it starts, under the seat's lifecycle lease, the launch checks
  again: a `rig seat stop` or `rig down` that got there first wins, and nothing is launched. A seat lost while the
  daemon was down is recovered on the daemon's first checks after it starts, once its startup reconcile has run; a rig
  being restored is left to its restore. Once a daemon shutdown begins, a relaunch still waiting for the seat's lease,
  or still preparing its launch, starts nothing, and its attempt isn't counted.
- **Codex startup timeouts.** A Codex launch can time out during account workspace routing and leave its tmux pane at a
  shell. Keep-alive can retire the session after it confirms the timeout came from this launch and the managed shell has
  no child processes. It does so only when that empty shell is the sole pane across all windows in the session, leaving
  other windows and their jobs alone. It checks again at the stop and then uses the same attempt budget and backoff. A running
  agent, another shell job, a login prompt, or an unreadable pane stays in place.
- **Not covered:** a seat attached from outside, joined as an external CLI or through a tmux session OpenRig claimed
  rather than started (`rig attach`), is its owner's, and the daemon never relaunches it. Seats of an archived rig
  aren't watched.
- **Attempts, durably counted.** Each fall opens an incident with 2 attempts, the first as soon as the fall is proven
  and the second at least 30 seconds after the first (each later wait would double). Each attempt is counted, with its
  `seat.keep_alive.attempted` event, before its launch starts, so a daemon restart in the middle of a launch still
  counts it; neither a daemon restart nor a launch that merely returned gives the attempts back. Any session a
  relaunch leaves behind belongs to its incident, whatever the launch's outcome; a session a launch created just
  before the daemon stopped, with its outcome not yet written, is taken as that launch's when the daemon is back. The
  incident ends, and the next fall starts a new one, when a check has seen the relaunched seat run for 10 minutes,
  when your stop of the seat is confirmed (a stop still pending keeps it, so a stop that turns out to have had no
  effect leaves the budget as it was), or when you start it yourself, at any point of the incident. Daemon start's
  automatic restore of a kernel isn't a start of yours: the session it brings back belongs to the incident, which goes
  on with the attempts it has left (or, exhausted, keeps waiting for you), and the 10 minutes count again from when a
  check sees that session running. An exhausted incident whose restored session a check has seen run for 10 minutes
  ends too, so the next fall is recovered again. Only what a check saw counts:
  a relaunched seat that falls while the daemon is down, before a check saw it run for 10 minutes, stays in its
  incident. The attempts, the wait and the 10 minutes are fixed in this version; there is no setting for them yet.
- **When the attempts run out,** or a launch ends in a way a retry can't change (`awaiting-decision`,
  `attention_required`, `left_attached`, a refusal such as a changed selection or no usable snapshot, a failed launch
  that left its new session running without the agent, or an older session of the seat still running behind the
  latest one that fell), the daemon stops trying. It emits `seat.keep_alive.exhausted` once, with the last status and error, and the seat reads
  `attention_required` in `rig ps --nodes` while it isn't running. Look at why with
  `rig ps --nodes --rig <rig> --json --full` (`keepAliveIncident`) and the seat's terminal, then start it yourself with
  `rig launch <rig> <seat>` (`--plan` first). A start you make opens a fresh budget for the next fall.
- **What you can see:** node inventory (`rig ps --nodes --json --full`) shows `keepAlive: true` on a seat that declares
  it and, while it has an incident and no stop request, `keepAliveIncident` with `attempts`, `exhausted`, `lastError`
  and `lastAttemptAt`. A stop, pending or confirmed, clears the incident's `attention_required` at once. A
  stop that was asked for and isn't confirmed yet shows `stopRequested: true`. Each field is absent where it doesn't
  apply, so a seat without keep_alive or a pending stop reads as before. The events are `seat.keep_alive.attempted`,
  `seat.keep_alive.recovered` (with the launch status) and `seat.keep_alive.exhausted` (with the last status and error);
  each carries the rig, the seat's node and logical id, the incident id and the attempts spent.

### Seat grouping by rig (`seat_slice`, Linux/systemd)

**Upgrade note for built-in kernels:** newly created kernels conditionally group seats in all three built-in variants:
`rig.yaml`, `rig-claude-only.yaml` and `rig-codex-only.yaml`. This covers all four members, including the human
terminal, without adding memory, swap or CPU limits. At each launch, grouping is tried only on Linux where the daemon
runs as a systemd user service or the user's linger setting is on. Otherwise, including macOS, Windows and hosts without
systemd, these seats launch ungrouped and silently. A failed grouping attempt also falls back silently. A person's explicit
`seat_slice: rig` keeps the behavior and warnings below. Existing kernels keep their stored setting, and running seats are
not moved; turning linger off affects future launches of a new built-in kernel. Grouped kernel seats leave the terminal
server's scope, so limits on that scope no longer cover them; apply desired resource policy to `openrigseats-kernel.slice`
or the individual seat scopes instead. Migrating an existing kernel is a separate step.

Turning linger off does not remove already grouped seats from the user manager. If that manager then stops at logout,
those seats stop with it; the conditional default governs each new launch, not a running seat's lifetime.

Set `seat_slice: rig` at the top of a rig spec to start every seat that rig launches in a scope beneath a slice of the
rig's own, so the systemd user manager can share the machine between rigs rather than between seats:

```yaml
version: "0.2"
name: alpha
seat_slice: rig
pods: [...]
```

- **The slice names:** a grouped seat's scope goes in `openrigseats-<rig>.slice`. A dash in a slice name is nesting to
  systemd, so that slice sits directly beneath `openrigseats.slice`, the slice the scopes of seats with
  `process_limits` already use. The rig's name is escaped as `systemd-escape` escapes a string (systemd.unit(5),
  "String escaping"): every byte other than an ASCII letter, digit, `:`, `_` or `.` becomes `\xNN`, and so does a
  leading `.`. Unlike `systemd-escape`, a `/` is escaped too (`\x2f`), so a rig name never adds a level. Rig `alpha`
  uses `openrigseats-alpha.slice`; rig `lab-b` uses `openrigseats-lab\x2db.slice` (`systemd-escape lab-b` prints the
  escaped part). Its cgroup is `<user manager>/openrigseats.slice/openrigseats-<escaped rig>.slice/`.
- **Every seat, with or without limits:** a seat with `process_limits` gets its scope, with the same limits, checked the
  same way, beneath the rig's slice instead of directly in `openrigseats.slice`. A seat without limits, which otherwise
  starts in the terminal server's process tree, gets a scope with no limit beneath the rig's slice. Fresh launches,
  restores, relaunches, respawns and a restart in place's respawn all start the seat there. A grouped seat without limits
  also leaves the terminal server's scope, so any limit on that scope no longer covers it.
- **Weights are yours:** OpenRig sets no CPU weight, quota or other property on any slice; it only names the slice
  when it starts a scope. Give the rigs their shares in your systemd user manager, at run time or in a drop-in, for
  example `systemctl --user set-property openrigseats-alpha.slice CPUWeight=200`, or
  `~/.config/systemd/user/openrigseats-alpha.slice.d/weight.conf` with `[Slice]` and `CPUWeight=200`. A weight takes
  effect only where the cpu controller is delegated to the user manager (see
  `cat /sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/cgroup.controllers`).
- **When it takes effect:** the rig stores the setting when it is created from its spec, as it does its other top-level
  keys, and each seat launch reads it. A seat starts beneath the rig's slice at its next launch. OpenRig never moves or
  restarts a running seat for it. A rig created from a spec without the key keeps its seats ungrouped; to group them,
  add the key and create the rig from the spec again (`rig up <spec>` replaces a stopped rig of that name with a new
  one).
- **Where grouping can't be applied:** the seat starts on today's path (the ungrouped scope in `openrigseats.slice` for a
  seat with `process_limits`, with every limit checked and applied as without grouping; the terminal server's process
  tree for a seat without), and the launch returns the warning `seat_slice requested, grouping not applied: <reason>`.
  Grouping never refuses a launch. That covers a host without systemd or cgroup v2, a user manager that won't start
  the scope (a masked slice, for example), a rig name whose slice name would exceed 255 characters, and a grouped scope
  that fails after its check passed. The seat starts again on the ungrouped path only when its command is confirmed not
  to have started; an unconfirmed start warns and stands, without another start. The next launch tries the rig's slice again.
- **Status:** `rig seat status` reports `process_limits` as before; the scope it names sits beneath the rig's slice when
  the seat is grouped. To see a seat's placement, read its pane process's cgroup (`cat /proc/<pid>/cgroup`) or
  `systemctl --user status openrigseats-<rig>.slice`.

### Status line throttle (`runtime: claude-code`)

Claude Code runs a seat's status line on each update of its conversation, and each run starts Node for OpenRig's
context collector. On a host with many seats, `statusline_throttle` lets a Claude member start the collector at most
once every N seconds:

```yaml
members:
  - id: impl
    agent_ref: local:agents/impl
    profile: default
    runtime: claude-code
    statusline_throttle: 30
```

- A short POSIX shell check reads the status line input before Node. It skips the collector, printing nothing (the
  collector prints nothing either), for an update that comes fewer than N seconds after the last collection, in the same
  conversation, with the context not below the last collected reading, and only when that collection wrote its reading
  for this conversation. A reading below the last collected one (a compaction) or a new conversation collects at once;
  so does an update whose session id or `context_window.used_percentage` the check can't read. The comparison is with
  the last collected reading, not the last one seen: after a skipped rise, a compaction that lands above the last
  collected reading waits for the interval, and until then the reading kept is the lower, earlier one. No throttle is
  the default, and an unthrottled seat launches exactly as before.
- The reading keeps its real sample time. Nothing rewrites it on a skipped run, so `rig ps`, the context watch and
  managed compaction see its true age, and the compaction request names the time of the sample it acted on.
- What it costs: while the seat works, the kept reading (and the provider rate limits recorded with it) can be up to N
  seconds behind the conversation, so managed compaction can see the seat cross its threshold that much later. A seat
  that goes idle right after a skipped update keeps the earlier reading until its next update, so a threshold crossed
  in that last moment is seen at its next turn. N is capped at 120 seconds, well inside the 10 minutes after which a
  reading counts as stale. The check finds the seat's reading by the seat's name; while Claude reports another
  session name, the check collects on every update.
- The throttled command goes only into the seat's own launch settings (its `--settings` value), never into the folder's
  `.claude/settings.local.json`, so seats sharing a folder can choose different intervals and `rig down` has nothing
  more to take back. A status line command of your own in that file wins: the launch then skips the throttle and says so.
- It takes effect at the seat's next launch, resume or restore. A relaunch that reuses the running process's own
  launch settings (a provider or account switch that keeps them) keeps its throttle as it was.
  `rig seat set-statusline-throttle <seat> --seconds N --reason <text>` (or `--clear --reason <text>`) changes it
  without editing the spec; `rig export` carries the stored value. A launch rebuilt from the spec (a persisted fresh
  launch, or the fresh branch of a restore) writes the spec's `statusline_throttle` again over a later
  `rig seat set-statusline-throttle`, as it does for `process_limits`; change the spec too to keep the new value
  there.

### Remote Control per seat (`runtime: claude-code`)

Claude Code's Remote Control lists a session on claude.ai and in the Claude app. If your user settings turn it on with
`remoteControlAtStartup: true`, every Claude seat in a rig starts with it. `claude_remote_control` sets it per seat:

```yaml
members:
  - id: lead
    agent_ref: local:agents/lead
    profile: default
    runtime: claude-code
    claude_remote_control: true
  - id: impl
    agent_ref: local:agents/impl
    profile: default
    runtime: claude-code
    claude_remote_control: false
```

- OpenRig puts `remoteControlAtStartup` into the seat's own `--settings` value, next to its other launch settings. It
  writes no settings file, and other seats and your own sessions in the same folder are unaffected.
- Leave the key out and OpenRig sends nothing, so Claude decides from your settings as it does today.
- Claude Code 2.1.334 takes the value from managed (policy) settings first, then `--settings`, then your user
  settings. A `false` in the project's `.claude/settings.json` or `.claude/settings.local.json` still turns Remote
  Control off, even for a seat set to `true`. A `true` in those files is ignored.
- A seat that logs in with a subscription token (`claude_token`) can't use Remote Control at all.
- It takes effect at the seat's next launch, resume or restore. A relaunch that reuses the running process's own launch
  settings keeps the value it started with. `rig export` and `rig fork` carry the stored value. Applying a spec that
  leaves the key out clears a stored value.

### Seat pool (`pool`)

A `pool` block on a member makes that member the model of a seat pool: extra agents cloned from it, added when its
work waits and drained when they sit idle.

```yaml
members:
  - id: impl
    agent_ref: local:agents/impl
    profile: default
    runtime: claude-code
    cwd: .
    pool:
      max: 3                        # required
      min: 0
      dispatch_after_s: 60
      idle_grace_s: 300
      cooldown_s: 60
      dispatch_tag: role:impl
      cwd_template: /work/{rig}/{slot}
      drain: false
      dispatch_guard: [/usr/local/bin/pool-guard, --strict]
```

Stored and validated on the model member's seat; the daemon keeps one `seat-pool` watchdog job for it, which moves the
model's waiting rows to free pool agents, adds agents and drains idle ones. See [Seat pools](seat-pools.md).

| Field | Type and bounds | Default | Meaning |
|-------|-----------------|---------|---------|
| `max` | whole number, 0 or more, at least `min` | required | The most pool agents. `0` is valid: no extra agents. |
| `min` | whole number, 0 or more | `0` | The fewest pool agents. |
| `dispatch_after_s` | whole number, 0 or more | `60` | How long a row must wait before it can be moved to a pool agent. |
| `idle_grace_s` | whole number, 0 or more | `300` | How long a pool agent must sit idle before it can be drained. |
| `cooldown_s` | whole number, 0 or more | `60` | The gap between two add or drain steps. |
| `dispatch_tag` | non-empty string | none: every row to the model | Move only the model's rows that carry this tag. |
| `cwd_template` | absolute path; only `{rig}` and `{slot}` | none: the model's folder | Each pool agent's working folder, with `{rig}` and `{slot}` filled in. `{slot}` is optional: without it the agents share one folder. |
| `drain` | `true` or `false` | `false` | Empties the pool: each agent is drained once it is free and has sat idle `idle_grace_s`. See [Seat pools](seat-pools.md). |
| `dispatch_guard` | non-empty list of non-empty strings; the first an absolute path | none: no guard | A command, with its own arguments, asked once per planned move; exit 75 vetoes that move. See [Seat pools: the dispatch guard](seat-pools.md#the-dispatch-guard). Never a shell string. |

- **Validation:** whatever is wrong inside the block is an advisory, never a spec error, reported as
  `<pod>.<member> pool.<field>: <reason>; pool not used`: a wrong type, a value out of bounds, `max` below `min`, a
  `cwd_template` that isn't absolute or uses another placeholder, or an unknown key. The whole block is then not used
  (a pool never runs on part of its settings), the spec stays `valid` and the rest of the rig loads.
- **Persistence and clear:** the block is stored on the model member's seat. Applying an authored spec to an existing
  seat replaces a stored block whole, clears it with `pool: {}` and leaves it unchanged when the key is absent. A block
  that can't be used is stored as written (as JSON: a number JSON can't hold, such as `.inf` or `.nan`, is stored as
  `null`, still unusable), with its error, rather than clearing the one before; it is not a removal.
  A `dispatch_guard` written as one string (`"/usr/local/bin/pool-guard --strict"`), an empty list, a list item that
  isn't non-empty text, or a command that isn't an absolute path is an advisory like the others.
  A fresh launch of the seat from its recorded launch keeps the stored block.
- **Export and bundles:** `rig spec export` leaves the pool's agents out and writes the model member with its block;
  an edge touching a pool agent is left out and named in a "Not carried" line. `rig bundle create` doesn't count pool
  agents as drift, so `--allow-drift` isn't needed for them.
- **Older daemons:** `pool` is a new member key. A daemon from 0.7.18 or earlier refuses a spec that has it, as it
  refuses any unknown member key.

### Pi (`runtime: pi`)

`runtime: pi` launches the Pi coding agent (`pi --mode rpc`) through OpenRig's RPC runner.

- **State:** Each seat uses `$OPENRIG_HOME/state/pi/<session>/agent` as its Pi agent directory, with `sessions/` beside it, instead of your default `~/.pi/agent`. The runner sets `PI_CODING_AGENT_DIR` to that directory. `<session>` is the seat's session name, unchanged; for a pod member it is `{podId}-{memberId}@{rigName}`. `$OPENRIG_HOME` defaults to `~/.openrig`. OpenRig creates these directories at launch and does not copy anything from `~/.pi/agent`. A confirmed account switch moves the seat into an isolated `state/pi/account-switches/<generation>/<session>/` directory; subsequent launches and resumes use that committed directory.
- **Thinking level:** A Pi seat's effort (the choice saved with `rig seat set-effort`, else the spec's `effort`) is sent to Pi as `--thinking <level>` on every managed launch and resume: fresh launch, successor and restore. Pi accepts `off`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max`; OpenRig passes the value as written and does not translate it, so Codex's `none` is not mapped to `off`. Only a value of the shape `set-effort` accepts (a letter, then up to 31 letters, digits, `-` or `_`) is sent; any other spec value, such as one with a space or one that starts with `--`, is left out, and `rig seat effort` says so. An unfamiliar level gets an advisory (a warning from `set-effort`), never a refusal, and Pi itself ignores an unknown level with a warning and keeps the level it would use without the flag: a model suffix, the resumed session's level, or its default. With no effort resolved, no flag is sent. The effort wins over a model suffix, and the model string is never changed. `rig seat effort` reports the level sent at launch and, on Pi 0.99.0 or later, the `thinkingLevel` Pi records on this launch's latest successful assistant turn (error and aborted turns are skipped); that is the session's level after Pi's own cap, not proof the provider applied it, and it is shown apart from the level sent when they differ. On older Pi it is NOT VERIFIED. Without an effort, you can still set the level as a model suffix, for example `model: openrouter/x-ai/grok-4:high`. Pi first looks for a model whose id is the whole pin, and uses it when there is one, suffix included. Only when there is none does Pi read the suffix as the level and record the model without it. Any other suffix, such as OpenRouter's `:free`, stays part of the model id. The model-divergence check reads the pin literally when the seat's `models.json` defines a model with that exact id; otherwise it accepts the model with or without the suffix. If the seat's `models.json` can't be read, a pin with a suffix stays unchecked, with the usual warning, when the recorded model matches the whole pin or the pin without its suffix. A record that matches neither is reported.
- **Custom models:** Pi reads `models.json` from its agent directory, so a seat reads `$OPENRIG_HOME/state/pi/<session>/agent/models.json`, not `~/.pi/agent/models.json`. Custom provider and model definitions for a seat go in that file (or the corresponding committed account-switch directory after a switch). A seat that uses only providers Pi already includes does not need one. OpenRig does not create or write `models.json`.
- **Credentials:** The Pi process receives only `PATH`, `HOME`, `USER`, `LOGNAME`, `SSH_AUTH_SOCK`, `TERM`, `LANG`, `LC_ALL`, `SHELL`, `TMPDIR`, a fixed set of OpenRig seat and instance variables, `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, `NODE_OPTIONS` for the selected-account Node preload, and at most one provider key. That key is `OPENROUTER_API_KEY`, `ZAI_API_KEY`, `KIMI_API_KEY` or `MINIMAX_API_KEY`, passed only when it is set in the seat's environment and the seat's `model` is written as `openrouter/<id>`, `zai/<id>`, `kimi-coding/<id>` or `minimax/<id>`. Naming that variable in `recovery.provider_auth_env_allowlist` (empty by default) makes the daemon add it, when set in the daemon's environment, to the seat's launch environment. No other variable reaches Pi, including other providers' keys and a custom provider's own key variable.

- **Account homes:** Select an account with `rig provider switch --account-home`, or declare an absolute `PI_CODING_AGENT_DIR` in the seat’s `env:` as its configured account home; the persisted selection takes precedence. `~` is not expanded. A relative value is ignored for managed account selection (and reported by status), leaving the managed seat login in use when no persisted account is selected. The chosen directory must already contain a readable `auth.json`; env-only credentials and wrappers that create credentials later are outside this prepared-account path. Launches with neither a persisted selection nor a declared absolute account home retain their existing credential behaviour. The runner links that file into its managed agent directory before starting Pi, including launches through `launch_wrapper`; settings, models, extensions and sessions remain seat-local. Selected accounts use a Node preload shim that redirects only their auth-lock filesystem operations to the chosen account’s `auth.json.lock` pathname, matching direct Pi use even when the source `auth.json` is a symlink. The preload removes its own `NODE_OPTIONS` entry before Pi starts tools, preserving other Node options; descendants and unrelated agent directories keep their normal filesystem behaviour. This requires a Node-hosted Pi executable and a wrapper that preserves `NODE_OPTIONS`; compiled executables and wrappers that discard the preload are not covered. Removing the selection removes only the managed auth link, not the source account file. A missing account file stops the launch. Direct launch refuses to replace an existing seat-local login or an unmanaged auth link; use a confirmed account switch to preserve that login. An ambient pane-shell `PI_CODING_AGENT_DIR` does not select an account; only the resolved seat configuration or persisted account selection does. Persisted account selections survive resume and cannot be bypassed by the long-command fallback; explicit selections clear inherited provider-key overrides. Use `rig provider switch --account-home` or `--clear-account-home` to change an existing Pi seat through a confirmed successor with a fresh conversation and handover. The account reference and committed state directory survive daemon restart and resume; unconfirmed successors leave the old account and state intact. Clearing returns to the configured home, or the original managed seat login if no home was configured. Status reports a configured account home when present; without one, its home is null because Pi uses the managed seat directory rather than the operator's default login.

**Upgrade note for prepared accounts:** An existing built-in Pi seat that declares an absolute `PI_CODING_AGENT_DIR` now selects that home on fresh launch, restart, resume and restore, even without a stored account override. Before upgrading, either prepare a readable `auth.json` there or remove that declaration to keep the managed seat login. Env-only accounts and wrappers that create the file after Pi starts are not supported by this path. Migration 151 preserves switch history; it does not create or copy credentials, or rewrite existing seat declarations. Relative values remain available to community harnesses and are not globally removed.

- **Extension dialogs:** The RPC runner shows extension `select`, `confirm`, `input` and `editor` requests in the pane and cancels them because the managed pane cannot answer them. The seat needs attention through the end of the turn, until a new agent run starts. Review the cancelled request and send an instruction the extension can complete without a dialog. Extension `notify` text is shown without raising attention or sending a response.

### Oh My Pi (`runtime: omp`)

`runtime: omp` launches Oh My Pi through OpenRig's RPC runner. It is separate from `runtime: pi`; OMP does not use Pi's `--name` or `--approve` flags.

- **State:** Each seat uses `$OPENRIG_HOME/state/omp/<seat>/agent` and `sessions/` instead of your default `~/.omp` profile, and runs with that seat directory as `HOME`. OpenRig does not copy OMP credentials. The runner finds the real `omp` binary before switching `HOME`, so a version-manager shim such as mise on the daemon's `PATH` still works.
- **Credentials:** Provision each seat separately, or put the provider's key variable in `recovery.provider_auth_env_allowlist` (for example `ANTHROPIC_API_KEY` or `MISTRAL_API_KEY`). The allowlist accepts the key variable of every provider in OpenRig's OMP provider map, from `anthropic` through `litellm`. A seat receives a key only when its `model` is written as `provider/id`, such as `anthropic/claude-sonnet-4-5`. Short names such as `opus` pass no key. A provider whose key is scoped to one endpoint also accepts that endpoint's variable: `anthropic`, `openai` and `litellm` each take their `<PROVIDER>_BASE_URL` — `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, `LITELLM_BASE_URL`. The allowlist admits each variable on its own, so an endpoint named without its key is admitted too, which suits a keyless local proxy. The launch gate admits these endpoint names for OMP seats; the match against the seat's declared `provider/id` happens at the OMP child, which forwards a matching endpoint already in the runner's environment just as it forwards a key. OMP also reads the launch directory's `.env`, so use a trusted working directory.
- **Approval posture:** The default floor is `--approval-mode always-ask`. Because the runner is headless, OMP approval requests are cancelled and the seat stays in needing-attention after the turn ends, until the next agent run starts. A `full_bypass` permission policy selects `--approval-mode yolo`. When the RPC runner receives no resolved launch posture, it honors the existing `OPENRIG_YOLO` setting.
- **Model errors:** Errors are printed in the pane. A completed assistant failure with a numeric `errorStatus` of 408, 429, 500, 502, 503, 504, or 529 returns to idle at terminal `agent_end`, allowing an ordinary retry. Until that terminal boundary it stays in needing-attention. Intermediate `agent_end(isTerminal:false)` events do not release attention. A statusless failed retry summary retains that classification only when its attempt matches an announced retry and its final error exactly matches the latest typed transient assistant failure in that attempt. New assistant/turn boundaries invalidate the previous failure; unmatched summaries remain runtime errors. Rejected prompts, auth/configuration failures, exhausted retries without a typed transient status, and untyped errors (including text such as `529 overloaded`) retain attention until the next agent run starts. The runner does not classify diagnostic text. A transient failure does not clear a denied approval or another unresolved runtime failure in the same turn.
- **Restore:** OMP creates its session file after the first persisted turn. A new seat with no persisted turn has no resume token, so a restore leaves it awaiting a decision. Start it fresh with `rig seat launch <seat> --fresh --reason "<why>"`, the command `rig start` and `rig up --existing` print for that seat. After that file exists, OpenRig restores that exact session file. After recovering a Pi or OMP seat whose full rig restore ended in `attention_required` or `failed`, run `rig seat clear-attention <seat>`. OpenRig records `operator_recovered` only when the pane owns the expected runner and its live RPC child, a fresh `get_state` response matches the stored session file, and the daemon confirms that identity. It sends no prompt. Missing or mismatched evidence keeps attention and names the failed check. Runners started before this recovery capability was installed need a managed relaunch before they can supply that proof. `rig seat launch --fresh` refuses a managed seat whose pane is still running unless you add `--stop`, which ends what is running there; add it only when you mean to replace that session. A pane that holds only a shell after a failed start (the harness never started, or returned to the shell, and the pane is an idle shell now) is replaced without `--stop`.

### Native Oh My Pi terminal UI (`runtime: omp-tui`)

Set a member’s `runtime` to `omp-tui` to launch the stock `omp` terminal UI. Keep
`runtime: omp` for the RPC runner, including its run-bound reporting and optional
input channel. Each choice has its own state directory and resume-token type.
`omp-tui` arrived in 0.7.28 and hasn't been tested with OMP itself yet, so try it
on a test rig first.

The TUI loads OpenRig’s seat extension to report readiness, activity, context usage
and the exact session file. It acknowledges a managed paste in its composer before
OpenRig sends Enter. If the editor expands tabs or converts line endings to LF,
the send or startup result reports the change. Approval dialogs appear in the pane. By default the native UI
uses `always-ask`, including on kernel seats. An explicit `full_bypass` policy selects
`yolo`. The native UI ignores the ambient `OPENRIG_YOLO` setting. The TUI loads selected native OMP extensions and portable skills at launch.
If OpenRig cannot read the saved native plugin selection, it keeps the file and
launches the seat with a warning. It omits those plugin roots for that launch.

Both OMP modes pass an explicit seat effort to the child as `--thinking` on
launch, runtime switch and resume. This previews a switch to RPC. Use
`--runtime omp-tui` to preview a switch to the native terminal.

```sh
rig seat set-runtime editor@team --runtime omp --model openrouter/z-ai/glm-5.3 --effort medium --reason "Review OMP settings" --dry-run
```

At a native OMP approval menu, this Bash or Zsh command sends one audited Down
key and leaves the menu open. It moves the highlight without pressing Enter.
The person at the pane can inspect the choice and decide whether to confirm.
Access to menu navigation gives a peer no authority to approve a request.

```sh
rig send editor@team $'\e[B' --dangerously-interact --reason "Inspect the next choice"
```

`rig ps` shows the model in the current RPC occupant's latest successful
assistant response, or the current native UI's selected model. A fresh UI can
report its selection before any provider has answered.
`rig seat history --rig <rig-id> --node-id <node-id>` also lists recorded OMP session identities
for inspection, including before a compatible snapshot exists. Recorded
identities describe the seat's registry entries. A captured resume choice is
listed separately and requires a compatible snapshot.

### Terminal Nodes

Terminal nodes are infrastructure processes (servers, log tails, build watchers) that are not agent runtimes. They require an exact triple:

```yaml
runtime: terminal
agent_ref: "builtin:terminal"
profile: none
```

All three must be present together. Any partial combination is a validation error.

A terminal seat no longer waits for a `--fresh` decision just because it has no resume token: on restore it relaunches fresh and re-runs its startup actions. The runtime, identity and replay prerequisites still apply. A runtime mismatch still waits for a decision, an ambiguous occupant still fails, and a missing required replay file still blocks.

`rig send` to a terminal node types the exact text, without the From/To envelope that agent seats get, because the shell would run the envelope lines. The sender's output says so.

### agent_ref Rules

- Must start with `local:` or `path:`
- `local:` paths are relative to the rig spec file's directory (the rig root)
- `path:` paths are absolute filesystem paths
- The referenced path must contain an `agent.yaml` file
- Exception: `builtin:terminal` for terminal nodes

### Session Naming

The canonical session name is derived from the pod ID, member ID, and rig name:

```
{podId}-{memberId}@{rigName}
```

Example: pod `dev`, member `build`, rig `my-team` → session `dev-build@my-team`

Pod and member IDs cannot contain `@` because the first `@` separates their portion
of the session address from the rig name. Rig names may still contain `@`.

This is human-authored (you choose the pod/member IDs) and system-validated (the system enforces the format).

---

## Edges

### Edge Kinds

| Kind | Meaning | Use When |
|------|---------|----------|
| `delegates_to` | Source delegates work to target. Constrains launch order. | Orchestrator → implementer, lead → worker |
| `spawned_by` | Source was spawned by target; the target launches first. Constrains launch order. | Child → parent in hierarchical topologies |
| `can_observe` | Source can observe target's output. Does NOT constrain launch order. | Reviewer → implementer, monitor → worker |
| `collaborates_with` | Peer collaboration relationship. Does NOT constrain launch order. | Co-equal peers working together |
| `escalates_to` | Fallback queue escalation for a seat without a single declared delegation parent (none, or several). Does NOT constrain launch order. | Local member, a same-daemon `pod-member@rig` address, or a `pod-member@rig@host` seat on another host |

A named `escalates_to` target may be in another rig on the same daemon, or a seat on another host (`pod-member@rig@host`),
and need not exist at import time. A seat on another host is used only by the idle lead notice; other escalations treat
it as unavailable.
See [fallback escalation across rigs](edge-types.md#fallback-escalation-across-rigs) for precedence, single-hop delivery,
cycle detection and visible fallback outcomes.

### Pod-Local Edges

Edges within a pod use **unqualified member IDs** (just the member `id`, not `pod.member`):

```yaml
pods:
  - id: dev
    members:
      - id: build
        # ...
      - id: qa
        # ...
    edges:
      - kind: delegates_to
        from: build     # NOT dev.build
        to: qa          # NOT dev.qa
```

Both `from` and `to` must reference members that exist in the same pod.

### Cross-Pod Edges

Edges between pods use **fully-qualified `pod.member` IDs**:

```yaml
edges:
  - kind: delegates_to
    from: orch.lead     # pod.member format
    to: dev.build       # pod.member format
```

Cross-pod edges must reference different pods. An edge where both `from` and `to` are in the same pod is a validation error — use pod-local edges instead.

### Changing edges on an existing rig

Use `rig edge add` to ensure relationships between seats that already exist. It
accepts a rig name or ID and **fully qualified logical IDs for both same-pod and
cross-pod edges**. This command only changes edges; it does not create pods,
restart sessions or change seat identity.

```sh
rig edge add my-rig orch.lead review.reviewer --kind delegates_to --plan --json
rig edge add my-rig orch.lead review.reviewer --kind delegates_to --json
```

Run it once per edge. It returns `added` with the new edge's ID, or `present` with
the existing edge's ID when that `{from, to, kind}` is already there, and then
writes nothing. Existing duplicate rows from other creation paths are retained;
this operation does not create more copies.

Unknown endpoints, an invalid kind or a launch-order cycle leave the graph
unchanged. Both endpoints must belong to the target rig. `--plan` performs the
same validation and returns `would_add` for a new edge without writing anything.

Each `added` receipt includes a rollback command,
`rig edge remove <rig-id> <edge-id>`, which removes exactly that edge in that rig.
Removal also supports `--plan` and `--json`. Removing an edge that is already gone changes nothing
and returns `edge_not_found` (HTTP 404, exit 1), so a repeated removal reports not found, not success.
Rig names resolve only among unarchived rigs, and an ambiguous name requires an
explicit ID. These commands target the local daemon, as `rig add` does.

Managed Claude compaction also uses the delegation topology for two diagnostic notices: repeated
automatic preparation attempts that end without `/compact` (three for one occupant, whether the
request was never delivered or was delivered and no complete restore map followed) and repeated
restore-delivery failures. The recipient order is: a delegating parent that can act; otherwise the
seat's `escalates_to` destination, when it has a running or idle recorded session and passes the
same checks as a parent (it is not the seat itself, a registered person, or a bound terminal seat;
its rig accepts the notice; and it is not recorded as unable to act); otherwise the configured registered human
operator, or the default registered person when no operator is set; and then the receiving agent
(`agents.operator_session`, else the kernel operator seat when this host has one), which is the
receiver fallback rather than the person's selection. If no registered person can be selected and no
receiving agent is available, OpenRig creates no notice rather than inventing a destination:
`rig compact <seat> --state` reports a restore-delivery notice failure, and for a preparation
notice its `preparationNotice` reads `not_addressed` with the reason; later polls try again. A
parent is the source of a `delegates_to` edge to the seat; declare one when an agent should receive
these notices. With multiple parents, the parent session with the latest creation time is selected.
On upgrade, a seat that already declares `escalates_to` and has no delegating parent that can act
sends these notices to that agent when it can take them, so the registered person no longer receives
the first notice. The restore-delivery notice to a person omits local paths and
points to `rig compact <seat> --state` on the host; the preparation notice includes its state-file
evidence reference and attempt details, the latest context sample, the seat's newest complete restore
map and the existing recovery choices (to a person, without local paths). Treat these notices and any
chat relay accordingly.

A recipient must be able to act. A parent, an `escalates_to` destination, or a receiving agent whose
own managed compaction OpenRig has recorded as failing (its own preparation notice's run: three
automatic attempts ended without `/compact` for its current occupant, its usage still above the
threshold) is passed over, with that named, for the next route. A notice already with an agent that becomes unable this way moves, as the
same row with its history, to the next capable recipient: a pending notice with a wake, a claimed one
without. Unknown or unread capacity is not inability. When no capable recipient resolves, the notice
stays with the first agent the route reached and says plainly that no capable recipient was
established. The notices an unable agent holds are re-checked on each of its polls, with or without
a fresh usage sample and also when nobody can receive its own notice, so a capable recipient chosen
later takes them at the next poll; once
the agent can act again, the ones it kept stop saying that no capable recipient was established.
Otherwise existing notices keep their destination when the topology changes.

A `delegates_to` edge also decides routing. With exactly one delegation parent, a seat's stuck-row
findings and recovery use that parent's recorded session, or retain the existing fallback if it has
none. Otherwise they use an eligible `escalates_to` destination or the existing fallback. A finding
about work the seat has claimed goes to the seat first, and on to that route when the seat can't act
on it or leaves the task unanswered for 30 minutes by default (see [Edge types: Queue
escalation](edge-types.md#queue-escalation)). A person's top-level Slack message in the rig's mapped
channel goes to the rig's representative, its one delegation root, unless that channel names an
`inbound` seat; with no single root it goes to Slack's inbound destination. When an added or removed
edge changes either, the receipt says what moved in `routing`: `orchestrator: {seat, from, to}` and
`representative: {from, to}`. For `orchestrator`, `null` means no recovery owner resolves at that
moment: the sole parent has no recorded session, or there is no single parent and no eligible
`escalates_to` destination resolves. The existing fallback is retained. For `representative`, `null`
means none. The plain output prints a `routing:` line for each. A change that moves nothing has no
`routing`, and `--plan` doesn't preview it.

Changes are persisted immediately and included in `rig export`. Existing snapshots
remain unchanged, and restore reads the **selected snapshot's edges**. To restore
the modified topology, run `rig snapshot <rig-id>` and use its returned ID with
`rig restore <snapshot-id> --rig <rig-id>`.

---

## Startup Block

Startup blocks can appear at three levels: rig, pod, and member. They are merged additively via the startup layering model (see [the layering model](agent-startup-guide.md#the-layering-model)). The rig's `culture_file` joins as a required file with the `auto` hint in the culture layer, on both fresh start and restore.

For member `startup:`, export uses that seat's retained launch recipe (or its pre-launch materialization) rather than guessing from projected files. If that source is unavailable or a member's files came from a different rig root, the YAML names the member's omitted startup; JSON export names omissions in the `X-OpenRig-Export-Warnings` response header. An older seat without a recipe may have had no member startup or an unretained one: inspect its source before re-importing. When member startup files are present in the export, `rig export` checks required paths against the output folder and warns for missing files. The export does not copy member startup files.

`rig export` includes the rig's saved culture file and startup block, and writes
saved pod startup files and actions under their pod. The file and action order,
delivery hints, required flags, orientation and `applies_on` selections are retained.
Pod actions are saved for export when a new rig is created; older rigs and pods
added from a separate expansion may not have those declarations recorded. Export
does not reconstruct them from a member's combined startup context; keep the source
spec when those declarations are needed. This does not change which startup actions
are inherited when a seat is added later.

File paths remain relative to the exported spec's folder. When exporting to a
different folder, supply the referenced startup files there or import with the
original `--rig-root`. The CLI warns once per missing required rig, pod or member
file; missing optional files do not trigger that warning.

### Files

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `path` | string | yes | — | Relative path to the file. Must be a safe relative path. |
| `orientation` | string | no | — | Set to `role` to identify a per-seat role file for `rig queue whoami --json` and refocus. Does not change delivery or replay startup. |
| `delivery_hint` | string | no | `auto` | How the file is delivered. One of: `auto`, `guidance_merge`, `skill_install`, `send_text`. |
| `required` | boolean | no | `true` | Whether startup fails if this file cannot be delivered. |
| `applies_on` | string[] | no | `[fresh_start, restore]` | When this file is delivered. Subset of: `fresh_start`, `restore`. An exact resume of the saved conversation delivers none, apart from putting back a missing managed guidance block. |

#### Delivery Hints

| Hint | Behavior |
|------|----------|
| `auto` | System chooses based on file type and context. |
| `guidance_merge` | Merged as a managed block into the runtime's guidance file: for Claude, the `managed_blocks` file (`CLAUDE.md` or `CLAUDE.local.md`); for Codex, Pi and OMP, `AGENTS.md`, except that a fresh Pi seat normally uses its own agent folder's and a fresh Codex 0.164.0+ seat normally gets launch developer instructions (the conditions are in [Codex guidance at launch](agent-startup-guide.md#codex-guidance-at-launch) and [Runtime Differences](agent-startup-guide.md#runtime-differences)). Delivered before harness boot. |
| `skill_install` | Installed as a skill in the runtime's skill directory. Delivered before harness boot. |
| `send_text` | Sent as text to the agent's terminal after the harness is ready. Requires the agent TUI to be active. |

### Actions

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `type` | string | yes | — | Action type. One of: `slash_command`, `send_text`, `startup_proof`. Note: `shell` is explicitly NOT supported in v1. |
| `value` | string | yes | — | Command/text to send, or `authenticated` / `none` for `startup_proof`. |
| `phase` | string | no | `after_files` | When to execute text/commands. One of: `after_files` (after startup files are delivered), `after_ready` (after harness readiness check passes). Proof selection is resolved before projection regardless of phase. |
| `idempotent` | boolean | yes | — | Whether this action is safe to run again on a restore without the earlier conversation or a retried start. **Required field.** Non-idempotent actions must NOT include `restore` in `applies_on`. |
| `applies_on` | string[] | no | `[fresh_start, restore]` | When this action runs. Subset of: `fresh_start`, `restore`. An exact resume of the saved conversation runs none (see the startup guide). |

### Startup proof selection

Startup adds no orientation exercise by default. To select the authenticated
startup challenge, declare an action in an agent, profile, rig, pod, member, or
operator startup block:

```yaml
startup:
  actions:
    - type: startup_proof
      value: authenticated
      idempotent: true
```

Use `value: none` in a later layer to select lean startup explicitly. The last
applicable declaration wins in agent → profile → rig → pod → member → operator
order. Culture contributes files, not a proof selection. With no applicable
declaration, the result is `none`; the number of startup files never selects
proof. Invalid values and non-idempotent proof declarations fail validation,
including declarations overridden later. These actions declare policy and are
never typed into a terminal.

An authenticated selection challenges only a fresh or fresh-fallback managed
agent launch. Resumed, forked, rebuilt, and adopted sessions receive no new
challenge; terminal nodes never receive one. `applies_on` follows the requested
startup context, so a fresh fallback during restore uses `restore` selections.
Keep the default `[fresh_start, restore]` to cover both fresh launch paths.

Identity delivery, projection, readiness, and ordinary startup actions still
run. `startup_status: ready` means startup completed, while `oriented: missing`
means a selected proof awaits authenticated submission. Omission/`none` yields
`oriented: n-a` on a new fresh launch and retires an older challenge without
deleting its audit history. Retirement follows successful harness launch,
before readiness checks, so attention, timeout, or a readiness exception cannot
retain the preceding proof. A replacement that fails to launch does not retire
the current proof; resume/adoption also preserves existing proof history.
The effective selection is recorded on `node.startup_pending`; actions are
persisted in startup context for restore and fresh relaunch.

The harness readiness window defaults to 30 seconds. On a loaded machine, set
`rig config set runtime.readiness_timeout_seconds 60` to give new seats and
handover successors longer to become interactive. The setting accepts 1–600
seconds, applies to the next launch without a daemon restart, and can also be
set with `OPENRIG_RUNTIME_READINESS_TIMEOUT_SECONDS`. It also bounds how long a
restore keeps watching a Claude seat whose resume is still starting, so raising
it for slow fresh launches lengthens that wait too. The wait is about the
setting in total per seat, counting the usual 3.2-second check: the adapter polls
for the rest of it (nominally: it counts polls, and each poll's tmux and process
reads add a little). A restore
starts seats one after another, so each seat that never starts Claude adds up to
about this much, minus the 3.2 seconds, to the restore; the time adds up seat by
seat, and a longer setting means a longer wait before a stuck seat is reported.
A seat that is still not interactive then ends `attention_required` with its
launch and resume token kept, and the later readiness wait is skipped for it.
That holds at every setting: at 1–3 seconds there are no extra polls, but an
unresolved boot is still kept rather than failed. A pane that shows a Codex or
another conversation's Claude is not waited for. `rig up` waits 120 seconds
for the daemon by default. Use `rig up --timeout <seconds>` to change that
wait. `rig launch` waits 120 seconds. A restore of several stuck
seats can exceed the client wait (in one measurement, about 31 seconds a seat at the
default, 95 for three). A client timeout and exit code 1 do not mean the
restore was rolled back or that it should be run again; check the real state
first with `rig ps`. Apart from this, the setting does not change the time
spent by the runtime adapter before readiness polling starts.

---

## Services Block

The services block is optional. When present, services boot before any agent node launches. If service health checks fail, agent launch is blocked.

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `kind` | string | yes | — | Service backend. Only `compose` is supported in v1. |
| `compose_file` | string | yes | — | Relative path to the Docker Compose file. Must be a safe relative path. Resolved relative to rig root. |
| `project_name` | string | no | stored predecessor project or unique rig-ID default | Docker Compose project name. Must match `[a-z0-9][a-z0-9_-]*`. An explicit value takes precedence. A new rig uses a stable, unique rig-ID-derived name. A same-name replacement inherits the stored project of the exact generations it replaces; conflicting predecessor projects require an explicit value. Existing stored names remain unchanged. |
| `profiles` | string[] | no | — | Compose profiles to activate. |
| `down_policy` | string | no | `down` | What happens on `rig down`. One of: `leave_running`, `down`, `down_and_volumes`. |
| `wait_for` | WaitTarget[] | no | — | Health targets that must pass before agent launch. |
| `surfaces` | Surfaces | no | — | Metadata about accessible URLs and commands. Not executed — informational only. |
| `checkpoints` | CheckpointHook[] | no | — | Shell commands for checkpoint export/import during snapshot/restore. |

### Wait Targets

Each target must define exactly one of `service`, `url`, or `tcp`:

```yaml
wait_for:
  # HTTP probe — any 2xx or 3xx response passes the HTTP wait target; redirects are not followed.
  # This proves the server answered, not application readiness.
  - url: http://127.0.0.1:8200/v1/sys/health

  # TCP probe — connects to host:port
  - tcp: "127.0.0.1:5432"

  # Compose health check — requires Docker health to report "healthy"
  - service: postgres
    condition: healthy
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `url` | string | one of three | HTTP URL to probe. |
| `tcp` | string | one of three | `host:port` for TCP probe. |
| `service` | string | one of three | Compose service name. Requires `condition: healthy`. |
| `condition` | string | only with `service` | Must be `healthy`. Only valid with `service` targets. |

### Surfaces

```yaml
surfaces:
  urls:
    - name: Vault UI
      url: http://127.0.0.1:8200/ui
  commands:
    - name: Vault status
      command: "vault status -address=http://127.0.0.1:8200"
```

Surfaces are metadata only. They are displayed in the UI and in `rig env status --json` output (the text output lists only services) but are NOT executed by OpenRig.

### Checkpoint Hooks

```yaml
checkpoints:
  - id: postgres
    export: "docker compose exec -T postgres pg_dump -U app > {{artifacts_dir}}/postgres.sql"
    import: "cat {{artifacts_dir}}/postgres.sql | docker compose exec -T postgres psql -U app"
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Unique identifier for this checkpoint. |
| `export` | string | yes | Shell command to export state. |
| `import` | string | no | Shell command to import state on restore. |

Checkpoint hooks are validated and stored with the spec. In this version the daemon doesn't run them during snapshot or restore, and doesn't substitute `{{artifacts_dir}}`.

---

## Continuity Policy

Optional pod-level configuration for compaction recovery behavior.

```yaml
continuity_policy:
  enabled: true
  sync_triggers: [pre_compaction, pre_shutdown, manual, milestone]
  artifacts:
    session_log: true
    restore_brief: true
    quiz: false
  restore_protocol:
    peer_driven: true
    verify_via_quiz: false
```

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `enabled` | boolean | yes | — | Whether continuity is active for this pod. |
| `sync_triggers` | string[] | no | — | When to sync. Values: `pre_compaction`, `pre_shutdown`, `manual`, `milestone`. |
| `artifacts.session_log` | boolean | no | — | Whether to maintain a session log. |
| `artifacts.restore_brief` | boolean | no | — | Whether to maintain a restore brief. |
| `artifacts.quiz` | boolean | no | — | Whether to use quiz-based verification. |
| `restore_protocol.peer_driven` | boolean | no | — | Whether peers drive the restore process. |
| `restore_protocol.verify_via_quiz` | boolean | no | — | Whether to verify restoration via quiz. |

These fields are validated, stored on the pod and written back on export. In this version nothing acts on
`sync_triggers`, `artifacts` or `restore_protocol`.

---

## Validation Rules Summary

Unknown keys at the rig, pod, member and edge levels are refused ("unknown key … refusing the spec because
normalization would otherwise discard it"). Keys inside `startup`, `services`, `continuity_policy` and `workspace` are
not checked this way. Some rules are enforced at preflight rather than validation: the runtime must be one of the
supported values, rig, pod and member names may use only letters, digits, `-`, `_`, `.` and `@` where allowed above,
each `agent_ref` must have an `agent.yaml`, Codex profiles must load, and a cwd may not be inside the OpenRig
installation.

Schema validation checks the structural rules below. Pod and member IDs containing
`@` are additionally rejected during preflight and member creation or launch; a
spec can pass `rig spec validate` and then fail at preflight or import. Run
`rig spec preflight` before creation or import.

1. `version` and `name` are required non-empty strings.
2. `pods` must be a non-empty array.
3. Pod IDs must not contain dots and must be unique.
4. Pod labels are required.
5. Member IDs must not contain dots and must be unique within their pod.
6. `agent_ref`, `profile`, `runtime`, and `cwd` are required for every member.
7. Terminal nodes require the exact triple: `runtime: terminal`, `agent_ref: builtin:terminal`, `profile: none`.
8. `agent_ref` must start with `local:` (relative) or `path:` (absolute), except `builtin:terminal`.
9. `local:` refs must be relative paths. `path:` refs must be absolute paths.
10. `restore_policy` must be one of: `resume_if_possible`, `relaunch_fresh`, `checkpoint_only`. `keep_alive`, when
    present, must be `true` or `false`.
11. Pod-local edges use unqualified member IDs. Cross-pod edges use `pod.member` format.
12. Cross-pod edges must reference different pods.
13. Edge kinds must be one of: `delegates_to`, `spawned_by`, `can_observe`, `collaborates_with`, `escalates_to`.
14. All file paths (`culture_file`, startup file paths, `compose_file`) must be safe relative paths.
15. `services.kind` must be `compose`.
16. `services.compose_file` is required when services is present.
17. `services.project_name` must match `[a-z0-9][a-z0-9_-]*`.
18. `services.down_policy` must be one of: `leave_running`, `down`, `down_and_volumes`.
19. Each wait target must define exactly one of: `service`, `url`, `tcp`.
20. `condition` is only valid on `service` targets and must be `healthy`.
21. Startup file `delivery_hint` must be one of: `auto`, `guidance_merge`, `skill_install`, `send_text`.
22. Startup action `type` must be one of: `slash_command`, `send_text`, `startup_proof`. (`shell` is explicitly rejected.) Proof selection requires `value: authenticated` or `none` and `idempotent: true`.
23. Startup action `phase` must be one of: `after_files`, `after_ready`.
24. Startup action `idempotent` is a required boolean.
25. Non-idempotent actions must not include `restore` in `applies_on`.
26. `applies_on` values must be from: `fresh_start`, `restore`.
27. `launch_wrapper` is valid on `pi`, `omp-tui`, `codex`, `claude-code` and supported community-harness members (`[]` included); see the [runner contract](harness-runner-contract.md#2-declare-it-what-the-preset-says-fixed-at-launch) for community capability requirements. It must be an array of strings without NUL/CR/LF, and `launch_wrapper[0]` (when non-empty) must be an absolute path or a bare command name on the daemon `PATH`.
28. What is inside a member's `pool` block is checked as advisories only, never as errors; see [Seat pool](#seat-pool-pool).
29. Each `watchdogs` entry needs a unique `id`, `policy: periodic-reminder`, a `target` that is a `pod.member` of the
    rig, a positive integer `interval_seconds` and a non-empty `message`, and no other keys.

---

## Shipped Examples

These are the built-in specs shipped with OpenRig. Read them as worked examples.

| Spec | Location | Pods | Members | Services |
|------|----------|------|---------|----------|
| `starter` | `packages/daemon/specs/rigs/launch/starter/rig.yaml` | dev | 2 (build, review) | no |
| `factory` | `packages/daemon/specs/rigs/launch/factory/rig.yaml` | orch, dev, review | 7 (lead, advisor, build, qa, design, r1, r2) | no |
| `code-review` | `packages/daemon/specs/rigs/focused/code-review/rig.yaml` | orch, review | 3 (lead, r1, r2) | no |
| `research` | `packages/daemon/specs/rigs/focused/research/rig.yaml` | orch, research | 3 (lead, analyst, synthesizer) | no |
| `pm` | `packages/daemon/specs/rigs/focused/pm/rig.yaml` | pm, dev | 3 (lead, researcher, build) | no |
| `secrets-manager` | `packages/daemon/specs/rigs/launch/secrets-manager/rig.yaml` | vault | 1 (specialist) | yes (Vault) |

Also shipped, in the same tree: `launch/kernel`, OpenRig's own team, which starts automatically. `first-project` is
starter's old name and still resolves to it. `workshop`, the four-agent middle team, is a rig bundle rather than a
built-in. List the built-ins with `rig specs ls --kind rig`.

To omit built-in rigs, agents and workflows from the shared spec inventory, run
`rig config set specs.builtins_visible false`. This changes the CLI, TUI and other
consumers of the library listing; user specs remain visible. Use
`rig specs ls --include-builtins` to list them deliberately, and set the value
back to `true` to restore the default. Explicit `show`, `preview`, and launch
lookups can still find hidden built-ins. When built-ins are hidden and a user
spec has the same name, the user spec wins the name lookup; use the built-in's
ID from `rig specs ls --include-builtins --json` to select it. With built-ins visible,
same-name matches remain ambiguous. This is an inventory preference, not an
access-control boundary; other endpoints and on-disk files can still expose the
built-ins.
