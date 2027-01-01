# AgentSpec Reference

Version: 1.0
Last validated against code: 2026-10-07, at the 0.6.6 cut `2620dea8` (whole document at `fcaf1f8e`; changes to its sources and the shipped agent specs since then checked)
Source of truth: `packages/daemon/src/domain/agent-manifest.ts`, `packages/daemon/src/domain/types.ts`, `packages/daemon/src/domain/agent-resolver.ts`, `packages/daemon/src/domain/profile-resolver.ts`, `packages/daemon/src/domain/skill-catalog.ts`

This is the canonical reference for the AgentSpec YAML format (`agent.yaml`). Every field, validation rule, and default documented here was traced from the actual parser and validator code.

---

## Minimal Valid Example

```yaml
name: my-agent
version: "1.0"

profiles:
  default:
    uses:
      skills: []
      guidance: []
      subagents: []
      plugins: []
      runtime_resources: []

resources: {}

startup:
  files: []
  actions: []
```

## Practical Example (implementer agent)

```yaml
name: implementer
version: "1.0"
description: Implementation agent — implements and verifies coherent changes

defaults:
  runtime: claude-code

imports:
  - ref: local:../../shared

profiles:
  default:
    uses:
      skills: [development-team, systematic-debugging, verification-before-completion]
      guidance: []
      subagents: []
      plugins: [shared:openrig-core]
      runtime_resources: [shared:claude-default-settings, shared:claude-default-mcp, shared:codex-default-config, shared:claude-activity-hooks]

resources:
  guidance:
    - id: role
      path: guidance/role.md

startup:
  files:
    - path: guidance/role.md
      delivery_hint: send_text
      required: true
  actions: []
```

## Complete Example (all features)

```yaml
name: vault-specialist
version: "1.0"
description: Vault specialist agent — manages HashiCorp Vault for this managed app

defaults:
  runtime: claude-code
  model: claude-opus-4-6
  effort: high
  lifecycle:
    execution_mode: interactive_resident
    compaction_strategy: default-compaction
    restore_policy: resume_if_possible

imports:
  - ref: local:../../shared
  - ref: local:../common-tools
    version: "2.0"

profiles:
  default:
    summary: Standard Vault operations profile
    preferences:
      runtime: claude-code
    uses:
      skills: [systematic-debugging, vault-user]
      guidance: []
      subagents: []
      plugins: [shared:openrig-core, vault-tools]
      runtime_resources: [claude-settings]
    startup:
      files:
        - path: guidance/profile-specific.md
          delivery_hint: send_text
      actions: []
    lifecycle:
      restore_policy: resume_if_possible

resources:
  skills:
    - id: vault-user
      path: skills/vault-user
  guidance:
    - id: role
      path: guidance/role.md
  plugins:
    - id: vault-tools
      source:
        kind: local
        path: plugins/vault-tools
  runtime_resources:
    - id: claude-settings
      path: runtime/claude-settings.fragment.json
      runtime: claude-code
      type: claude_settings_fragment

startup:
  files:
    - path: guidance/role.md
      delivery_hint: send_text
      required: true
    - path: startup/context.md
      delivery_hint: send_text
      required: true
    - path: guidance/optional-tips.md
      delivery_hint: guidance_merge
      required: false
      applies_on: [fresh_start]
  actions:
    - type: send_text
      value: "Load vault-user skill and verify Vault health."
      phase: after_ready
      idempotent: true
```

---

## Top-Level Fields

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `name` | string | yes | — | Agent name. Used in spec library identification and validation messages. |
| `version` | string | yes | — | Spec version. Quote it (`"1.0"`): an unquoted number fails as a non-string. An importing spec that pins `imports[].version` must match it exactly. |
| `description` | string | no | — | Human-readable description. Shown in spec library and review surfaces. |
| `summary` | string | no | — | A short sentence, for a person, saying what the agent is for. OpenRig trims it but keeps any line breaks inside it, so write it as one line. A seat made from this spec shows it as `agentSummary` on the node list and detail (`GET /api/rigs/<id>/nodes`), ahead of its profile's `summary`. `description` is never used for it. It's recorded each time OpenRig resolves the seat's spec to launch it, a runtime or account switch included, and cleared then if neither the spec nor the profile declares one. A seat that hasn't launched since OpenRig started recording it reads `null`. |
| `defaults` | Defaults | no | — | Default runtime, model, and lifecycle settings. Applied when not overridden by the rig spec or profile. |
| `imports` | Import[] | no | `[]` | Other AgentSpecs to import. Resources from imported specs become available for profile `uses` references. |
| `wraps` | Wraps | no | — | The one stock AgentSpec this spec extends: it keeps that spec whole and adds resources and profile selections. See "Wrapping a Stock Spec". |
| `profiles` | map<string, Profile> | no | `{}` | Named profiles. Each profile selects resources and can override startup/lifecycle. The rig spec member's `profile` field selects which profile to use. |
| `resources` | Resources | no | all empty | Declared resources (skills, guidance, subagents, plugins, runtime resources). These are the available pool that profiles select from via `uses`. |
| `startup` | StartupBlock | no | `{ files: [], actions: [] }` | Agent-level startup files and actions. Applied to all profiles via the startup layering model. |

---

## Defaults

```yaml
defaults:
  runtime: claude-code
  model: claude-opus-4-6
  effort: high
  lifecycle:
    execution_mode: interactive_resident
    compaction_strategy: default-compaction
    restore_policy: resume_if_possible
```

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `runtime` | string | no | — | Default runtime for this agent. Precedence: the rig spec member's `runtime`, then the profile's `preferences.runtime`, then this, then `claude-code`. |
| `model` | string | no | — | Default model, with the same precedence. |
| `effort` | string | no | — | Default reasoning effort, with the same precedence. Claude gets `--effort`, Codex `-c model_reasoning_effort=…`, Pi `--thinking <level>` (Pi's levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; passed as written). A blank or non-string value is ignored with an advisory. |
| `advisor` | string | no | — | Default Claude Advisor model, with the same precedence. Passed as the session-scoped `--advisor` flag, independently of the primary model; never written to shared Claude settings. Blank or non-string values are ignored with an advisory. Other runtimes ignore it. |
| `lifecycle` | Lifecycle | no | see below | Lifecycle behavior defaults. |

### Lifecycle Defaults

| Field | Type | Default | Allowed Values |
|-------|------|---------|----------------|
| `execution_mode` | string | `interactive_resident` | `interactive_resident` (only value in v1; `wake_on_demand` is explicitly rejected) |
| `compaction_strategy` | string | `default-compaction` | `default-compaction`, `managed-compaction`, `handover`, `apprentice-handover`; deprecated aliases accepted with a validation advisory: `harness_native` → `default-compaction`, `pod_continuity` → `handover` (`custom_prompt` is explicitly rejected in v1). `managed-compaction` and `apprentice-handover` create their jobs only for `claude-code` seats; see [Codex compaction and sizing](agent-startup-guide.md#codex-compaction-and-sizing) |
| `restore_policy` | string | `resume_if_possible` | `resume_if_possible`, `relaunch_fresh`, `checkpoint_only` |
| `mechanic` | string | — | A canonical `seat@rig` session address; needed by `apprentice-handover` |
| `keep_alive` | boolean | — (off) | `true` or `false`. When `true`, the daemon relaunches a seat using this agent if it falls while the daemon is running, including when its agent exits to the shell (`/exit` too), and leaves it down if it was stopped with `rig seat stop` or `rig down`. Absent means off. See [Keep a seat running](rig-spec.md#keep-a-seat-running-keep_alive). |

---

## Imports

```yaml
imports:
  - ref: local:../../shared
  - ref: local:../common-tools
    version: "2.0"
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `ref` | string | yes | Reference to another AgentSpec directory. Must start with `local:` (relative) or `path:` (absolute). The referenced directory must contain an `agent.yaml`. |
| `version` | string | no | Optional version constraint. Must be an exact version — no ranges (`~`, `^`, `>=`, etc.). When set, the imported spec's `version` must equal it, or resolution fails with `version_mismatch`. |

### Import Resolution

- `local:` paths resolve relative to the importing spec's directory
- `path:` paths are absolute filesystem paths
- Imported resources become available for `uses` references in profiles
- A qualified reference `namespace:id` (e.g., `shared:openrig-core`) names the imported spec by its `name` field
- An unqualified reference (just `id`) resolves against the spec's own resources first, then against the one import that
  declares it. If two imports declare it, the reference is ambiguous and fails: qualify it
- An imported spec may not have imports of its own, and its `name` may not contain `:`. Two imports that resolve to the
  same spec name are refused, and import cycles are detected

---

## Wrapping a Stock Spec

A spec that wants a stock agent as it is, plus a few skills or runtime resources of its own, can wrap it instead of
copying it. The stock spec keeps getting its updates.

```yaml
name: local-builder
version: "1.0"
wraps:
  ref: path:/path/to/specs/agents/development/implementer   # one stock spec; optional exact `version`
imports:
  - ref: local:../shared-tools                                # the wrapper's own imports, as for any spec
resources:
  skills:
    - { id: unslop, path: skills/unslop }
profiles:
  default:                                                    # must be a profile the stock spec has
    adds:
      uses:
        skills: [unslop, tdd]
        runtime_resources: [seat-hook]
```

- **The stock declaration stays whole.** Defaults, every profile with its own selections, preferences and startup,
  the spec's startup (role orientation included) and the stock spec's own imports are used exactly as the stock spec
  has them. The member's startup layering is unchanged. A wrapper has no `defaults` or `startup` of its own, and a
  profile it names can only carry `adds`; anything else is refused.
- **`adds.uses` only appends.** It takes the same lists as `uses`. A profile the wrapper does not name is the stock
  profile, untouched. A profile the stock spec does not have is refused at resolution, and so is one the stock spec
  later drops.
- **Every resource keeps its origin.** The stock spec's inherited selections resolve in the stock spec's own pool, with
  its own imports' namespaces and source folders, so adding a resource to the wrapper never changes what an inherited
  selection means. In `adds`, the wrapper's resources use their plain ids. The stock spec's resources can be named
  `<stock name>:<id>` (for example `implementer:debug`), and so can the stock spec's imports (`shared:review`). A plain id
  also reaches a stock or imported resource when no other resource has that id; use the qualified name when two do.
- **Same-id resources both stay.** When the profile selects a stock resource and the wrapper adds a different resource
  with the same id, both are kept: the wrapper's under the id its author wrote, the stock spec's under
  `<stock name>:<id>`, so a skill folder, a guidance block or a saved record for one never replaces the other. A
  wrapper resource with that id that the profile does not select changes nothing. Selecting the same resource again, by
  any name, adds nothing. A subagent is written as a file named after its source file; the stock subagents come first,
  then the wrapper's in the order it selects them, and a wrapper subagent whose file name an earlier one already holds is
  written as `<its id>.<extension>` instead, or `<wrapper name>-<id>.<extension>` when that name is held too. The file
  name gains the first unused numeric suffix (`-2`, `-3`, and so on) when both choices are occupied. The file
  name is saved with the seat's selection, so a restore writes the same files. Claude subagents with duplicate frontmatter
  `name` values also receive distinct projected names; unique authored names and source files stay unchanged.
  Two Claude settings fragments that declare one id are
  merged into one file, the later over the earlier, as for any two fragments. A skill found on disk rather than declared
  by the stock spec has no stock name to qualify it by, so a selected wrapper skill with the same name is named
  `<wrapper name>:<id>`. The same name is used when a stock resource's `<stock name>:<id>` is already taken, with the
  first unused numeric suffix if the wrapper-qualified name is occupied too. Existing stock destinations stay unchanged.
- **Other clashes are as for any spec.** An unqualified id that two sources declare is the usual "ambiguous" error naming
  both, and a name nothing declares is "not found"; qualify the first.
- **One level, one base.** The stock spec must not itself wrap, a wrapper must not share its stock spec's name, and a
  wrapper cannot be imported.
- **Identity.** A wrapper's recorded `resolvedSpecName` is its own name and its hash covers the wrapper and the stock
  spec together, so a change to either is a different identity. An ordinary spec's hash is unchanged. Restore replays
  saved projection selections, including wrapper additions, rather than picking up changed stock profiles. Resources
  with `on_restore: follow_source` use today's resolved selection. Skills follow the managed loadout's restore policy.
- **Packaging.** A bundle vendors the wrapper, the stock spec and each import, and rewrites the `wraps` ref and the
  stock spec's own import refs to the vendored folders.

### The Shared Import Pattern

Most built-in agents import the shared builtin spec:

```yaml
imports:
  - ref: local:../../shared
```

This gives access to the shared pool: skills such as `systematic-debugging`, `verification-before-completion`,
`development-team` and `test-driven-development`; the `openrig-core` plugin, which carries `openrig-user` and OpenRig's
other skills; and runtime resources such as `claude-default-settings`, `claude-default-mcp`, `codex-default-config` and
`claude-activity-hooks`. Agents select the ones they need via profile `uses`, for example
`plugins: [shared:openrig-core]`. For a Claude seat selecting the vendored `openrig-core`, the daemon loads the plugin
itself through `CLAUDE_CODE_PLUGIN_DIRS`, including its skills and hooks, without projecting a second copy of its skills
(see `refocus-channel.md`). Other selected plugin skills follow the projection rules below. A seat that didn't select
`openrig-core` does not get its hooks through this selection.

---

Run `rig agent validate /path/to/agent.yaml` to check a wrapper's reference chain with the same resolver used at launch. A missing reference, version mismatch, absent stock profile or cycle is reported as “not resolvable”, with the resolver's reason (exit 1). The check reads referenced files on the daemon's host, relative to the submitted spec's folder. The CLI sends that folder when it is using the recorded local daemon. This includes the loopback `OPENRIG_URL` used by managed seats when the probed port and health response's PID match the startup record. An unmatched URL or a discovered daemon without a local record leaves wrapper resolution unknown; structure is still checked. To check the references, run validation on the spec's host and unset `OPENRIG_URL` to use its recorded daemon, or point it at that daemon's loopback address. If the source location is unavailable or a referenced path cannot be read, it reports “resolution unknown” (`valid: null` in JSON, exit 0), rather than declaring the spec valid or invalid. Pasted YAML without a source path has that same limit; the MCP tool returns that unknown result and its reason without marking it as a tool error. This advisory command does not change launch behavior or check a particular rig member's runtime and resource selections.

## Profiles

```yaml
profiles:
  default:
    summary: Standard operations profile
    preferences:
      runtime: claude-code
      model: claude-opus-4-6
    uses:
      skills: [systematic-debugging, vault-user]
      guidance: [role]
      subagents: []
      plugins: [shared:openrig-core]
      runtime_resources: []
    startup:
      files: []
      actions: []
    lifecycle:
      restore_policy: resume_if_possible
```

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `summary` | string | no | — | Profile description. Spec review surfaces read a profile `description` instead. A seat shows it as `agentSummary` when the spec has no top-level `summary`. |
| `preferences` | object | no | — | Runtime/model/effort/Advisor preferences for this profile. |
| `preferences.runtime` | string | no | — | Preferred runtime. |
| `preferences.model` | string | no | — | Preferred model. |
| `preferences.effort` | string | no | — | Preferred reasoning effort. |
| `preferences.advisor` | string | no | — | Preferred Claude Advisor model; overrides `defaults.advisor` and can be overridden by the member. |
| `uses` | Uses | no | all empty | Selects which declared resources are active for this profile. |
| `startup` | StartupBlock | no | — | Profile-level startup files and actions. Merged with agent-level startup via layering. |
| `lifecycle` | Lifecycle | no | — | Profile-level lifecycle overrides. `restore_policy` can only narrow (`resume_if_possible` → `relaunch_fresh` → `checkpoint_only`); `compaction_strategy`, `mechanic` and `keep_alive` take the most specific value (defaults, then profile, then member); a profile or member can turn `keep_alive` off as well as on. |

### Uses

The `uses` block selects which resources from the `resources` pool (including imported resources) are active for this profile.

```yaml
uses:
  skills: [systematic-debugging, vault-user]
  guidance: [role]
  subagents: []
  plugins: [shared:openrig-core]
  runtime_resources: [claude-settings]
```

Each array contains resource IDs. These can be:
- **Unqualified** (`vault-user`) — resolves against the spec's own `resources` first, then imported specs
- **Qualified** (`shared:systematic-debugging`) — resolves against a specific imported spec's resources

The `uses` categories are: `skills`, `guidance`, `subagents`, `plugins`, `runtime_resources`. A `uses.hooks` key, even an
empty list, is refused: hooks ship inside plugins. Any other key selects nothing and gets a validation advisory, shown at
launch and by `rig agent validate`, so a typo such as `skils` doesn't go unnoticed. A single value written in place of a
category's list (`skills: vault-user`) is read as a one-item list, with an advisory suggesting list syntax, and resolves
exactly like that list: when the profile is selected, a resource that isn't available fails that member's resolution with
"not found in resource pool".

**Skills resolve more widely than other resources.** For Claude Code and Codex seats, a skill ID that no declared
resource provides is looked up at launch in the project's runtime skill folder in the seat's cwd (`<cwd>/.claude/skills` or
`<cwd>/.agents/skills`), then the `skills/` folder beside the RigSpec, then the home skill folder, then the managed
skills root. Pi and `omp-tui` look in the `skills/` folder beside the RigSpec. RPC OMP does no filesystem discovery, so its
`uses.skills` references need declared resources. A discovered skill's ID is its `SKILL.md` frontmatter `name`, and a declared resource wins over a discovered skill with the
same ID. When a profile selects a skill from inside the spec's own folder and the managed catalog holds a different
copy, the spec's copy is used and launch warns `skill_bundle_precedence`. Any other differing copy fails launch with
`skill_identity_conflict`.

---

## Resources

```yaml
resources:
  skills:
    - id: vault-user
      path: skills/vault-user
  guidance:
    - id: role
      path: guidance/role.md
  subagents:
    - id: helper
      path: subagents/helper
  plugins:
    - id: vault-tools
      source:
        kind: local
        path: plugins/vault-tools
      plugin_type: auto
  runtime_resources:
    - id: claude-settings
      path: runtime/claude-settings.fragment.json
      runtime: claude-code
      type: claude_settings_fragment
```

Resources are the available pool. They are NOT automatically delivered to agents — profiles select them via `uses`.
The only declared resources delivered are those that the active profile's `uses` block references. Two sources add
skills outside `uses`: the managed skill catalog's system selection and a project's `install.skills`.

`resources.hooks` is refused at validation: hooks now ship inside plugins, declared under `resources.plugins`.

### Plugin paths

A local plugin's `source.path` supports these forms:

| Form | Resolution |
|------|------------|
| `/absolute/plugin` | The exact absolute path. |
| `~/plugins/example` or `~` | The operating-system user home. |
| `openrig-home:plugins/openrig-core` | Relative to the daemon's configured OpenRig home, including a non-default `OPENRIG_HOME`. |
| `plugins/example` or `./plugins/example` | Relative to the agent spec directory. |

For a plugin seeded by OpenRig, use the home-relative form so the spec selects
that daemon's copy:

```yaml
resources:
  plugins:
    - id: openrig-core
      source:
        kind: local
        path: "openrig-home:plugins/openrig-core"
profiles:
  default:
    uses:
      plugins: [openrig-core]
```

`openrig-home:` is resolved by the daemon from its configured state root. It is
not shell interpolation and does not consult a seat's shell startup files. Its
suffix must be relative. Existing absolute, tilde and spec-relative paths keep
their meaning; `~user` is still a literal relative segment, not a user lookup.
This form needs OpenRig 0.6.5 or later; keep bundles using it pinned to such a
version.

### Resource Categories

| Category | Fields | Description |
|----------|--------|-------------|
| `skills` | `id`, `path`, `on_restore`* | Skill directories containing a SKILL.md (see "Skill Resources"). Projected by the runtime adapter. Claude and Codex seats get them in the seat's own storage, `<OpenRig home>/state/seats/<rig id>/<logical seat>/<runtime>/`, outside the project: Claude to `plugin/skills/<id>` in the seat's generated plugin, where they show as `openrig:<id>`, and Codex to `skills/<id>` beside the seat's skill catalog. A Claude or Codex seat without that storage gets `<cwd>/.claude/skills/<id>` or `<cwd>/.agents/skills/<id>`. Pi and OMP project to the seat's own agent directory under OpenRig's state. |
| `guidance` | `id`, `path`, `target`*, `merge`* | Guidance files, merged as a managed block (see "Guidance Resources"). |
| `subagents` | `id`, `path` | Subagent definitions. Claude copies them to `<cwd>/.claude/agents/`, Codex to `<cwd>/.agents/`; Pi and OMP don't project them. |
| `plugins` | `id`, `source`, `plugin_type`* | Local plugin directories; selected with `uses.plugins`. `source.kind` must be `local`. `plugin_type` is `claude`, `codex` or `auto` (default): Claude projects a plugin to `<cwd>/.claude/plugins/<id>` when it is `claude`, or `auto` with a `.claude-plugin/plugin.json`; Codex projects to `<cwd>/.codex/plugins/<id>` when it is `codex`, or `auto` with a `.codex-plugin/plugin.json`. Pi and OMP don't project plugins. Claude Code and Codex do not read skills from that projected plugin folder, so selected plugin skills are also projected into the seat's skill folder under their plain names: the seat's own storage (see `skills`), or `.claude/skills/<name>` or `.agents/skills/<name>` for a seat without it. The exception is the vendored `openrig-core` selected by a Claude seat: Claude loads that plugin directly, skills included, so its skills are not projected a second time. A folder already there with the same name, ignoring letter case, that OpenRig doesn't own is left alone; unless it already holds the same bytes, launch warns `plugin_skill_kept`. A skill the seat already selects by that name (from its profile, the System World or the project) keeps that source, an edited OpenRig-owned copy is kept with `plugin_skill_kept`, a retained plugin copy whose remembered source can no longer be projected is also kept with `plugin_skill_kept` (a seat selecting that plugin refreshes it at its next launch), and if the plugin skills can't be projected the seat launches without them and warns `plugin_skills_not_projected`. Hooks ship inside plugins. |
| `runtime_resources` | `id`, `path`, `runtime`, `type`, `on_restore`* | Runtime resources. `runtime` and `type` are required. An entry whose `runtime` isn't the seat's runtime is skipped, except portable `mcp_servers` with `runtime: "*"` (Claude and Codex). Pi and OMP project none. See "Following Claude fragments" for the optional refresh. |

*Fields marked with `*` are optional.

Recognized runtime resource types:
- `claude_settings_fragment` — merge a JSON object into `<cwd>/.claude/settings.local.json`.
- `claude_mcp_fragment` — merge a JSON object into `<cwd>/.mcp.json`.
- `claude_activity_hooks` — add OpenRig's activity hooks to each managed Claude launch's own settings, not `<cwd>/.claude/settings.local.json`.
- `codex_config_fragment` — upsert a TOML fragment into `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) inside an OpenRig-managed block.
- `mcp_servers` — select a portable MCP declaration for managed Claude or Codex launches, without writing it into shared project or account settings. Use `runtime: "*"` to select the same resource for either runtime.
- `codex_tool_hooks` — add the declared `PreToolUse` and `PostToolUse` hooks to `$CODEX_HOME/config.toml`. See "Codex tool hooks".

Unknown runtime resource types are still copied to the Claude or Codex runtime extension directory for agent-visible context.

The `omp-tui` adapter loads native OMP extensions and selected portable plugin skills. It writes managed guidance under the seat’s private agent directory.

#### One MCP declaration for a role

A role's servers are added to the ones the seat already loads from its own configuration, plugins and account
connectors ([App-facing connectors and the servers a seat loads](rig-spec.md#app-facing-connectors-and-the-servers-a-seat-loads)).

Select a portable JSON file through the role's existing resource/profile mechanism:

```yaml
resources:
  runtime_resources:
    - id: role-tools
      path: runtime/role-tools.json
      runtime: "*"
      type: mcp_servers
profiles:
  lead:
    uses:
      runtime_resources: [role-tools]
  builder:
    uses:
      runtime_resources: []
```

The JSON file uses an explicit transport and environment-variable **names**:

```json
{
  "mcpServers": {
    "docs": {
      "type": "stdio",
      "command": "docs-mcp",
      "args": ["--read-only"],
      "env_vars": ["DOCS_API_TOKEN"]
    },
    "logs": {
      "type": "http",
      "url": "https://logs.example.com/mcp",
      "bearer_token_env_var": "LOGS_API_TOKEN",
      "headers_env": { "X-Tenant": "LOGS_TENANT" }
    }
  }
}
```

`stdio` accepts `command`, optional `args`, and optional `env_vars`.
`http` accepts an HTTP(S) `url`, optional `bearer_token_env_var`, and optional
`headers_env` mapping header names to environment-variable names. Do not combine
a bearer reference with an Authorization header reference. Supply the variables
through the runtime's existing launch environment; keep credentials out of this
file, command arguments and URLs. OpenRig translates references, without reading
or copying their values or an account's authentication records.
Non-loopback `http://` servers with bearer or header references remain configured,
with a warning: those values travel unencrypted unless the network itself is
encrypted, such as a tailnet. Use `https://` otherwise. `localhost`, `127.0.0.1`
and `::1` need no such warning.

Claude receives native `--mcp-config` arguments; Codex receives native `-c`
overrides. Existing native settings remain loaded. A role declaration is never
merged into `.mcp.json` or an account's `config.toml`, so selecting it for one
seat does not install it for another seat sharing that directory or account.
Native server names use the reserved `openrig_<resource-id-hash>_<server>`
namespace; keep your own native server names outside that namespace.
Declaration server names accept letters, digits, underscores and hyphens.
Claude's selected role MCP arguments together must fit a conservative launch
budget: 64 KiB on POSIX, 8 KiB on Windows, measured as UTF-8 bytes including
shell quoting. Larger selections refuse launch or restart before dispatch or
stopping the working Claude; they are never truncated or silently omitted.
This is a role-delivery budget, not a guarantee that unrelated launch arguments
or an unusually large environment fit the host's process limits.

Fresh, fork, managed resume and legacy managed restore read the seat's saved
resource selection and the file's current bytes. Changing the file affects the
next managed launch; changing which resources a role selects requires an authored
fresh launch. A staged runtime switch uses its target resource selection before
cutover, while the predecessor's saved selection stays unchanged. Captured Claude
continuations refresh the reserved role maps and keep unrelated native MCP
arguments. Removing a selected declaration from that launch removes its launch
arguments. Unsupported runtimes report omitted role declarations in launch and
runtime-switch warnings. `claude_mcp: none` still suppresses all Claude MCP servers.
An in-place Claude restart also refreshes the selected role maps. Its preview
compares the effective MCP arguments and opt-out with the running launch, so an
MCP-only change can trigger a restart. Execution re-observes those choices and
rejects a stale preview before stopping Claude; the command uses the validated
arguments without reading the declaration again. OpenRig marks
its opt-out in the launched process so a later continuation or restart can remove
that suppression when the seat choice is cleared. Unmarked captured strict MCP
configuration is kept as native configuration: older launches carry no evidence
that distinguishes an OpenRig opt-out from a deliberately supplied native one.
When those unmarked arguments contain a strict empty map and the seat no longer
selects `claude_mcp: none`, continuation and restart warn that an older opt-out
may be keeping native MCP restricted. An in-place restart preserves them.
Stopping the seat with `rig seat stop`, then starting it through `rig launch`,
builds arguments from current settings; with resumable history it keeps the same
conversation. Confirm the intended history in the launch plan.
With nonempty MCP configuration, conversation identity currently requires exact
OS argument boundaries; flattened process text alone remains unproved.
Manually running a runtime, including a printed native recovery command, does
not apply this OpenRig resource selection; use the managed seat lifecycle to
retain it. Existing runtime-specific MCP fragments remain supported and are not
automatically migrated or cleaned up.

An unreadable or malformed declaration produces a launch warning. An unsupported
server field names the server and field and omits that whole server, rather than
silently dropping a restriction. Other valid servers still load. For native-only
features such as `headersHelper`, tool filters, SSE or OAuth options, keep using
the runtime's own configuration. Other runtimes warn that portable MCP delivery
is unsupported. A successful translation reports **connection and authentication
unverified**: it does not observe the running runtime's per-server health or
guarantee sign-in. Check the runtime's own MCP status. Shared native account or
project servers remain available; this resource selection is not an access-control
boundary.

#### Codex tool hooks

A `codex_tool_hooks` resource (`runtime: codex`) is a JSON file with the hooks a Codex seat wants on tool calls:

```yaml
resources:
  runtime_resources:
    - { id: guards, path: hooks/guards.json, runtime: codex, type: codex_tool_hooks }
profiles:
  default:
    uses:
      runtime_resources: [guards]
```

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "/opt/team/guard.sh", "timeout": 10, "onFailure": "block" }] }
    ],
    "PostToolUse": [
      { "hooks": [{ "type": "command", "command": "/opt/team/audit.sh" }] }
    ]
  }
}
```

- **Timing.** `PreToolUse` runs before the tool call and can stop it. `PostToolUse` runs after the call and can't prevent
  one that already happened. Codex doesn't run `PreToolUse` for every kind of tool call, so check the ones you rely on.
- **Failure.** Without `onFailure: "block"`, Codex continues the call when a `PreToolUse` hook crashes or times out.
- **Fields.** A group has `matcher` and `hooks` (each handler is written as its own group, since Codex trusts and turns off
  each one separately); a handler has `type: command`, `command`, `timeout` (seconds),
  `statusMessage` and `onFailure`. Any other field, event or a trust record is refused, since Codex ignores a field it
  doesn't know. A declaration that is refused, or can't be added without changing something else in `config.toml`, isn't
  written: the launch warns and continues.
- **Trust.** OpenRig never trusts a declared hook or turns one back on. Codex skips a new or edited hook until a person
  trusts it in Codex, and its startup review can hold an unattended launch until someone answers it.
- **Scope.** A seat's hooks go into its Codex home. Seats without their own `CODEX_HOME` share one, so every Codex session
  using that home, the person's included, reads them. Give the seat its own `CODEX_HOME` to keep them to it.
- **Changes.** A new launch adds new hooks after the existing ones, replaces an edited one where it is, and removes one no
  seat in that home declares any more. A person's "off" stays with a hook that keeps its command and matcher. When an "off"
  hook leaves, or changes either, the launch's other new hooks for that event start off too, since one of them may be it:
  turn on the ones you want in Codex. A resume or in-place restart leaves the hooks as they are. So does a launch that can't
  read a declaration, or whose removal would move the choices a `<profile>.config.toml` there keeps.
  Moving a seat to Codex stops at Codex's review until the new hook is trusted in that home; trust it, then move the seat again. A seat that is removed, or moves to another runtime
  or Codex home, leaves its hooks in the old home until you delete them. OpenRig records what it wrote in
  `.openrig-tool-hooks.json` beside `config.toml`; hooks you wrote yourself are never changed. The
  `runtime.codex.hooks_enabled` setting covers OpenRig's own activity hooks, not these.

`rig seat status <seat>` (and `--json`, as `codexToolHooks`) shows for each declared hook, asking Codex as it runs:

| Field | `yes` means | Otherwise |
|-------|-------------|-----------|
| `written` | the hook is in the seat home's `config.toml` as declared | `unknown` when the file can't be read |
| `trusted`, `enabled` | Codex itself (`hooks/list`, for a session started now) reports it trusted, and not turned off | `unknown` when Codex can't be asked or doesn't list it, and for a seat with a Codex config profile or a launch wrapper |
| `inEffect` | the above, and the seat's running Codex uses that home, with no option that changes its hooks, started after `config.toml` last changed, and has run one of OpenRig's own hooks since, so nothing else turned its hooks off | `no` when the same evidence shows it was skipped or the seat isn't running; else `unknown` |

`inEffect: yes` means the seat's Codex loaded the hook. It isn't proof that the hook has run, or that its command does what
you want. It stays `unknown` until the seat's first turn, and for a seat without OpenRig's activity hooks.

#### Following Claude fragments

Set `on_restore: follow_source` on a `claude_mcp_fragment` or `claude_settings_fragment`
with `runtime: claude-code`, and select it in the profile's `uses.runtime_resources`.
A native restore (including an existing rig started from a snapshot) applies the opted-in
fragments from today's agent spec before Claude resumes its conversation. An explicit fresh
launch of an existing seat reads today's selection of both fragment types, including fragments
with no restore opt-in. It applies the usual merge even when the user has changed the file,
and records each write. The saved launch recipe supplies the spec location and profile.
If the seat has no recipe, a fresh launch tries its saved fragments and warns about unreadable
sources. If the current selection can't be resolved, OpenRig warns and continues the launch.
A legacy seat without a recipe or relevant saved fragments starts without a fragment warning.

During the opt-in refresh before resume, OpenRig leaves a target with local JSON edits intact
and reports the skipped fragments.
For a file without a write record, the first refresh can add missing values and can keep
matching ones. If the refresh would replace an existing value, it leaves the file as it is.
An unreadable source or target, or a failed replacement, is reported and an otherwise-valid
resume continues. These files use the ordinary additive JSON merge. Deselecting a fragment
or removing keys from its source leaves previously merged values in the file.

#### Writing a `codex_config_fragment`

**Begin the fragment with a table header.** A fragment must be a valid TOML
document on its own, and every key it sets must sit under a table it declares.
A fragment that puts keys ahead of its first table header is refused at
projection time, and nothing is written.

The reason is TOML's grammar rather than a policy choice. The managed block is
appended to the end of the user's `config.toml`, and TOML has no syntax for
returning to document root once a table has been opened. So if the user's file
ends inside any table, an appended root-level key does not land at root — it
silently becomes a member of *their* table. Refusal is deterministic and never
inspects the user's file: a fragment author cannot see user state, and a rule
that passed or failed depending on it would be impossible to reproduce.

```toml
# refused — `model` would bind into whatever table the user's file ends inside
model = "gpt-5"

[mcp_servers.exa]
url = "https://mcp.exa.ai/mcp"
```

```toml
# accepted — every key sits under a table this fragment declares
[mcp_servers.exa]
url = "https://mcp.exa.ai/mcp"
```

Where a fragment's table is one the user already declares, the user's table
wins: the managed table is dropped, their values are never merged, rewritten or
overwritten, and the rest of the fragment still applies.

**A fragment can't install a named Codex profile.** Codex versions with named
profiles read each one from its own file, `<CODEX_HOME>/<name>.config.toml`,
with top-level keys, and won't load a profile while `config.toml` still holds a
legacy `[profiles.<name>]` table. A fragment only adds tables to `config.toml`,
so neither form works there. Create the profile file yourself and select it with
the member's `codex_config_profile`; see "Codex: select sandbox and approvals
together" in [getting-started.md](getting-started.md#codex-select-sandbox-and-approvals-together).
Before a launch or restore, OpenRig checks that a selected profile loads, and for
a legacy table it names the file to move the settings into.

### Resource Path Rules

- All resource paths must be safe relative paths (no `..` traversal, no absolute paths), except a plugin's
  `source.path`, which takes the forms under "Plugin paths"
- Paths resolve relative to the agent spec's directory
- Resource IDs must be unique within their category
- Resource IDs are the identifiers used in `uses` references

### Skill Resources

```yaml
skills:
  - id: house-style
    path: skills/house-style
    on_restore: follow_source   # optional — keep_saved by default
```

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `id` | string | yes | — | Resource identifier, used in `uses.skills`. |
| `path` | string | yes | — | Relative path to the skill's folder, which holds its `SKILL.md`. |
| `on_restore` | string | no | `keep_saved` | What a restore (`rig up <rig>`) does with a Claude or Codex seat's copy of this skill in the seat's own storage: `keep_saved` or `follow_source`. |

An unknown `on_restore` value produces an advisory and uses `keep_saved`; it does not invalidate the spec.

A restore keeps the skills a seat was launched with. With `keep_saved`, it puts back the saved copy and never takes
today's bytes from the source. With `follow_source`, before the seat's session starts, the restore reads the seat's agent
spec as it is now, using the saved launch recipe and rig folder, and:

- replaces the seat's copy with the source folder as it is now, and records it, so `rig down` removes it and the next
  restore puts it back as usual;
- copies in a `follow_source` skill the profile now selects that the seat didn't have;
- removes a skill that followed its source and that the profile no longer selects.

A copy edited in the seat (changed bytes or recorded file permissions, or an added file), or a folder with the same id that OpenRig didn't write, is kept as
it is and named in the restore's warnings. If the agent spec can't be read or resolved, the seat keeps its saved skills
and the restore says why; a source folder without a `SKILL.md` keeps that skill's saved copy. A skill changed to
`keep_saved` stops following at the next restore, and its copy stays. Older seat records without file permissions
retain their byte-only ownership checks until a new projection or refresh records permissions.

Source file symlinks are dereferenced, including links to files outside the skill folder, just as during Claude and
Codex launch projection. The seat receives an ordinary file containing the target's bytes. A broken link or a link to
a directory makes the source unreadable and keeps the saved copy; links in the seat's destination remain protected.

Only a restore does this; a running seat isn't changed, and neither is a Codex or Claude Code seat restarted in place
(`rig seat restart --keep-conversation`). After a restore, a Claude seat loads its seat plugin when its session starts,
so it sees the new copies. A Codex seat with following skills receives
its rebuilt catalog after its resumed session is ready. The catalog lists the skills actually present, replaces its
earlier OpenRig skill list, and asks it to read current skill files before using them. This includes newly selected
skills and the removal of the last following skill. An edited or linked catalog is kept and not sent, with a warning;
a delivery failure is reported instead of claiming a complete restore. Neither runtime erases skill instructions
already read into the retained conversation.

Following covers the whole selected skill folder, including scripts and references. It does not install external
tools, change MCP configuration, or update bundled plugins. The saved launch recipe supplies the rig directory,
member and profile; today's agent spec supplies the skill selection. Today's rig YAML and other agent settings are
not applied by this refresh.

### Guidance Resources

```yaml
guidance:
  - id: role
    path: guidance/role.md
    merge: managed_block   # optional — the only strategy applied
```

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `id` | string | yes | — | Resource identifier. A `rig-role` guidance resource is never merged; deliver a role with a `send_text` startup file. |
| `path` | string | yes | — | Relative path to the guidance file. |
| `target` | string | no | — | Parsed but not used: the runtime decides the file. Claude merges into the rig's `managed_blocks` file (`CLAUDE.md` by default, or `CLAUDE.local.md`); Codex, Pi and OMP merge into `<cwd>/AGENTS.md`, except that a fresh Pi seat normally uses its own agent folder's `AGENTS.md` and a fresh Codex 0.164.0+ seat normally gets launch developer instructions; the conditions are in [Codex guidance at launch](agent-startup-guide.md#codex-guidance-at-launch) and [Runtime Differences](agent-startup-guide.md#runtime-differences). |
| `merge` | string | no | `managed_block` | Only `managed_block` is applied. Any other value, such as `append`, merges nothing. |

---

## Startup Block

The startup block follows the same format as in the RigSpec (see `docs/reference/rig-spec.md` for full details on files and actions).

Agent-level startup is applied to all profiles. Profile-level startup is applied only when that profile is active. Both merge additively via the startup layering model.

An additional orientation challenge requires an explicit `startup_proof` action
with `value: authenticated` and `idempotent: true`. Omission adds no exercise;
a later applicable `value: none` overrides an earlier selection. See
[startup proof selection](rig-spec.md#startup-proof-selection) for precedence,
restore behavior, and the distinction between readiness and verified proof.

### Delivery Hint Quick Reference

| Hint | When Delivered | Mechanism |
|------|---------------|-----------|
| `auto` | Depends on the file | A seat's own role (a file marked `orientation: role`, or at a `guidance/role.md` path) is `send_text`, so pod-mates never overwrite each other's role in the shared file. A seat launched before this rule keeps the hint saved at its launch, which restore (`rig up <rig>`), `rig seat launch --fresh` and handover replay, until the rig is instantiated from its spec again: `rig down <rig>`, then `rig up <spec file>`, which starts a new generation with fresh conversations. Otherwise a path ending in `SKILL.md`, or content beginning with `# SKILL`, is `skill_install`; a `.md` file is `guidance_merge`; and any other file is `send_text` |
| `guidance_merge` | Before harness boot | Merged into CLAUDE.md/AGENTS.md as managed block |
| `skill_install` | Before harness boot | Installed to runtime skill directory |
| `send_text` | After harness is ready | Sent as text to agent terminal via tmux |

---

## Validation Rules Summary

1. `name` and `version` are required non-empty strings.
2. `imports` must be an array of objects with `ref` field.
3. Import `ref` must start with `local:` (relative) or `path:` (absolute).
4. Import `version` must be an exact version (no ranges).
5. `profiles` must be a map (object), not an array.
6. Profile `uses` references other than skills must resolve to declared resources (local or imported). Skill
   references are checked at launch, not at validation (see "Uses").
7. Unqualified `uses` references that don't resolve to local resources require imports to be present.
8. Qualified `uses` references must be in `namespace:id` format.
9. All resource paths must be safe relative paths (a plugin's `source.path` excepted).
10. Resource IDs must be unique within their category, and each `resources.<category>` must be an array.
11. `runtime_resources` entries require `runtime` and `type` fields.
11a. An unknown skill `on_restore` value produces an advisory naming the known values and falls back to `keep_saved`.
11b. `wraps` must be an object with a `ref` (`local:` or `path:`) and optionally an exact `version`; a wrapper may not set
   `defaults` or `startup`, and its profiles may only set `adds.uses`, which is checked and warned about like `uses`.
   A wrapper's own name may contain a colon, as an ordinary spec's may.
12a. `resources.hooks` and `profiles.<name>.uses.hooks` are refused: "removed in plugin-primitive (Phase 3a)". Declare
   a plugin instead.
12b. A plugin needs a unique non-empty `id`, a `source` object with `kind: local` and a non-empty `path`, and a
   `plugin_type` of `claude`, `codex` or `auto` when given.
12c. Lifecycle `mechanic` must be a canonical `seat@rig` session address.
12. Lifecycle `execution_mode` must be `interactive_resident`.
13. Lifecycle `compaction_strategy` must be one of `default-compaction`, `managed-compaction`, `handover`, `apprentice-handover` — or a deprecated alias (`harness_native`, `pod_continuity`), which validates with a deprecation advisory and normalizes to its canonical value (OPR.0.5.6.20).
14. Lifecycle `restore_policy` must be `resume_if_possible`, `relaunch_fresh`, or `checkpoint_only`.
14a. Lifecycle `keep_alive`, when present, must be `true` or `false`.
15. Startup files and actions follow the same validation rules as in RigSpec.

Unknown keys are ignored, not refused. `rig agent validate <path> [--json]` runs these syntax checks through the running
daemon; it doesn't resolve imports, find skills or check that files exist, so a missing skill shows up only at launch.

---

## File System Layout

An agent spec directory follows this conventional layout:

```
my-agent/
  agent.yaml              # required — the AgentSpec
  guidance/
    role.md               # role definition
  startup/
    context.md            # boot-time grounding
  skills/
    my-skill/
      SKILL.md            # skill content
  plugins/
    my-plugin/            # plugin (skills, hooks) with .claude-plugin/ and/or .codex-plugin/
  runtime/
    claude-settings.fragment.json  # runtime-specific resource
```

The only required file is `agent.yaml`. Everything else is referenced by paths in the spec and must exist at those relative paths.

---

## Shipped Examples

Every agent below except `shared` imports `shared` and selects `plugins: [shared:openrig-core]`, which carries
`openrig-user`. Paths are under `packages/daemon/specs/agents/`; the kernel's own agents are under
`packages/daemon/specs/rigs/launch/kernel/agents/`.

| Agent | Location | Default runtime | Profile skills | Purpose |
|-------|----------|-----------------|----------------|---------|
| `shared` | `shared/` | — | — (resource pool only) | Shared skills, the `openrig-core` plugin and runtime resources |
| `implementer` | `development/implementer/` | claude-code | development-team, systematic-debugging, verification-before-completion | Implementation agent |
| `qa` | `development/qa/` | codex | development-team, systematic-debugging, verification-before-completion, agent-browser, dogfood | Quality assurance agent |
| `orchestrator` | `orchestration/orchestrator/` | claude-code | orchestration-team, systematic-debugging, verification-before-completion | Rig orchestration lead |
| `independent-reviewer` | `review/independent-reviewer/` | claude-code | review-team, systematic-debugging, verification-before-completion | Independent code reviewer |
| `vault-specialist` | `apps/vault-specialist/` | claude-code | systematic-debugging, verification-before-completion, vault-user | Vault domain specialist |
| `product-designer` | `design/product-designer/` | claude-code | development-team, frontend-design, verification-before-completion | Product designer |
| `pm` | `product-management/pm/` | claude-code | office-hours, context-builder, requirements-writer, ui-mockup, plan-review, exec-summary, backlog-capture; `advisor` profile: orchestration-team | Product manager; its `advisor` profile is the factory's advisor |
| `analyst`, `synthesizer` | `research/analyst/`, `research/synthesizer/` | claude-code, codex | — | Research team |
| `conveyor-lead`, `-planner`, `-builder`, `-reviewer` | `conveyor/` | claude-code, codex, claude-code, codex | per role | Kept for the `factory-rsi` world bundle (its planner); no built-in team uses them |
| `factory-rsi-release-manager`, `factory-rsi-dogfood` | `factory-rsi/` | claude-code | per role | Used by the `factory-rsi` world bundle (not a built-in team) |
