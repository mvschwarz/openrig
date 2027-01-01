# Project Workspace Contract

OpenRig's Project TUI is a file-backed view over a workspace root. The folder
shape is intentionally simple so humans and agents can create or repair it
without daemon-internal knowledge.

This subtree is part of the wider [OpenRig Instance Layout](instance-layout.md).
The instance initializer delegates these exact workspace bytes to this owner.

To inspect or read an exact reconstruction under a selected work home, use
[`rig context reconstruction`](reconstructions.md). It shares catalog and work-home
resolution with `context work-install` and performs no installation or projection.

## Default Shape

`rig config init-workspace` creates the default workspace at
`~/.openrig/workspace` unless `--root` or `workspace.root` points elsewhere.

```text
workspace/
  SPEC.md
  project.yaml
  workspace.yaml
  .gitignore
  missions/
  exhaust/
```

The scaffold is additive: it creates missing canonical entries and never
overwrites existing files, including with the deprecated `--force` flag.
`exhaust/` and local `.openrig/` runtime projections are ignored; authored
project context and mission/slice files remain versionable. `workspace.yaml`
is the project-location catalog. The project manifest exposes empty
`install.context` and `install.skills` selectors for ordered Markdown
addresses and stable managed-catalog skill IDs, but neither skill source nor a
System World belongs in this tree.

Installing a bundle that carries a project (`rig bundle create --project-dir`)
copies the project folder to `<workspace.projects_root>/<id>/`, adds its catalog
entry, and lists the bundle's rig under that entry's `rigs` (see "Work-install
project selection"), before any seat launches. Every byte already in the
catalog stays: the entry is appended in the file's own indentation and line
endings, and a later rig joins it by a one-line edit of its `rigs: [...]`.
Reinstalling changes nothing. If the file's shape doesn't allow that (for
example a flow-style list), if the id is already taken by another root, if the
folder is registered under a different id, or if the rig is already listed
under another project, install writes nothing to the catalog and prints what to
change, and the folder isn't copied either. An existing folder at
`<workspace.projects_root>/<id>/` is never overwritten: if its files differ from
the bundle's, install keeps it and says so. Without a catalog, the one it writes
keeps an entry for the workspace root beside the bundle's, under the id from the
workspace's own `project.yaml` (`default` when it declares none); if that id is the
bundle's project id, install reports a conflict and writes no catalog.

## Registering an existing project

A project that didn't come from a bundle — a folder you already have, with its own
`project.yaml` — is registered in `workspace.yaml`'s catalog with:

```text
rig workspace register <dir> [--rig <name>] [--plan] [--json]
```

`<dir>` stays the project's root: nothing is copied, moved or installed. The command
edits only the configured catalog - nothing under `<dir>` is read or written beyond
`project.yaml` (for the id) and the catalog itself, when the catalog happens to sit
inside `<dir>`. The catalog entry
is added or edited with the same byte-preserving text edits bundle install uses — every
byte already in the file stays. Without `--rig`, no rig line is added at all (not an
empty `rigs: []`); adding or changing an existing rig association is always an explicit,
separate request. Running it again when the id, root and rig association already match
reports `already_registered` and changes nothing. `--plan` shows what would change and
writes nothing. The command exits 0 for `registered`/`associated`/`already_registered`,
non-zero for a conflict or refusal.

A result is a **conflict**, left for you to resolve by hand, when:

- the folder's root is already registered under a different id;
- the id is already registered under a different root;
- the rig you're associating is already listed under a different project (moving a rig
  between entries isn't something this command does; edit the file);
- the catalog has a shape the writer can't edit as text (for example a flow-style
  `projects: [...]` list) — the command's own output names the exact line to add by hand.

### Hand-editing the catalog directly

When the command's own conflict message isn't enough, or you'd rather edit
`workspace.yaml` yourself, an entry is:

```yaml
projects:
  - id: my-project        # from the project's own project.yaml
    root: ../my-project    # relative to workspace.yaml's own directory, or absolute
    rigs: [my-rig]          # optional; omit entirely for no rig association
```

`id` is whatever the project's `project.yaml` declares. `root` is resolved the same way
the catalog reader resolves every entry: relative to `workspace.yaml`'s own directory
(matching the examples above) or as an absolute path. `rigs` is optional — leave the key
out entirely rather than writing `rigs: []` when there's no rig to list yet.

`rig workspace doctor` doesn't check for this yet; a project folder missing from the catalog
isn't reported today. Neither `doctor` nor `rig scope mission create` registers anything on
its own.

## Project scope IDs

The optional `scope.idPrefix` in `project.yaml` sets this project's mission and slice ID prefix: two or three uppercase
letters, defaulting to `OPR`. For a project nested in another's workspace, choose a different prefix so its generated
IDs don't repeat the enclosing project's. The setting does not guarantee globally unique IDs.

## Project-world install

`project.yaml` may select project context and managed skills together:

```yaml
schema: openrig.project/v0alpha1
kind: project
install:
  intent: SPEC.md
  context:
    - conventions.md
  skills:
    - repository-maintenance
```

A project can also name world packs to read after the System World, in order:

```yaml
install:
  worlds:
    - ref: openrig-world
    - ref: project-world
      profiles: { claude: guided }
```

Each `install.worlds` entry has the same `{ ref, profiles }` shape as a System
World `context` entry. `work-install` lists them as `context world <ref>` lines
and `worlds` in `--json`; it never delivers their content, so read each with
`rig context get <ref>`. An invalid entry, or a ref the System World or an
earlier entry already lists, is ignored with a warning. Without the key, the
output is unchanged. The list holds pack names only, resolved from the local
library when read, so naming a world copies none of its content.

`install.context` contains project-relative Markdown addresses. `install.skills`
contains stable skill identities only. Skill source bytes live in the single
configured managed catalog (`skills.root`, default `$OPENRIG_HOME/skills`),
never under the project or workspace. `rig context work-install --runtime
<claude-code|codex>` resolves both parts; add `--apply-skills` to reconcile the
selected exact bytes into `.claude/skills/` or `.agents/skills/` under the
caller's current working directory. Use `--cwd` when the receiving agent works
somewhere else; the project-world metadata root is never assumed to be its code
working directory.

The generated harness directories and `.openrig/skill-loadouts/` ownership
receipts are projections, not source. Product repositories should ignore them.
Reconciliation removes a deselected entry only when its current bytes still
match OpenRig's last owned projection; unrelated and locally modified entries
are preserved or reported as conflicts.

Seats of the same runtime commonly share one working directory. Their topology
selectors are retained per canonical seat identity and projected as a union, so
starting one role cannot remove another role's skill. A changed projection is
visible only to a fresh harness process; reconciliation reports that boundary
instead of claiming a running seat hot-reloaded it.

An installed project selection is also retained in that working directory's
ownership receipt. A later seat start with no project-world input preserves it;
an explicit install whose `install.skills` is empty clears it. This keeps
"project not supplied" distinct from "project deliberately selects no skills."

Before refreshing a skill copy, don't take `rig skill audit` as the answer. The
audit reports declared provenance, date freshness (its `stale` is a verified date
past 90 days or one with no evidence source) and copy hashes. It doesn't say
whether a copy is safe to refresh, and two copies with different hashes aren't
evidence of a deliberate fork. For a managed copy in a working folder, the
read-only check is `rig skill loadout --runtime <claude-code|codex> --cwd
<target> --project-root <project> --json`, without `--apply`. It reports
`current`; `stale`, still OpenRig's last projection, so `--apply` can refresh it;
`conflicting`; `shadowed`; or `missing`. Read the detail of `conflicting` and
`shadowed`: `conflicting` can mean the bytes differ or that the target couldn't
be inspected, which leaves any difference unknown, and a confirmed difference
doesn't prove a deliberate local edit. A seat's own skills, kept outside the
project (0.7.1 and later), are listed with where they're stored by
`rig skill loadout --seat <session|self> --json`. That read also compares each
of them with what the seat's spec declares today, in four separate states:
declared, resolved to a source, projected into the seat's storage (OpenRig's
copy as it wrote it, behind its source, edited, or absent), and loaded, which
OpenRig can't read from a file and so reports as unknown while the seat runs.
Projected comes from OpenRig's records of writing each copy (`skill-loadout.json`
and `skill-projections.json` in the seat's storage): when `skill-projections.json`
is missing, or either record can't be read, a copy no readable record covers is
reported as projected unknown. The read compares the seat's stored selection too:
a skill it still selects that the spec no longer declares is named, with or
without a folder in the storage, and a stored selection that is missing or can't
be read is reported as such, never compared as if it were empty. A
skill declared but absent is named, and so is one no longer declared: `--apply`
removes OpenRig's unchanged copy of it and keeps a copy someone edited, naming
both. Only `--apply` removes a copy for that reason, and a fresh launch keeps it.
Two existing removals are unchanged: the seat's managed loadout removes OpenRig's
unchanged copy of a loadout skill that's no longer selected, at a launch as at
`--apply`, and a restore of a skill set to `on_restore: follow_source` removes
OpenRig's unchanged copy of one the profile no longer selects. `rig skill audit`
gives the same comparison for every seat, outside its findings. A global or untracked copy has no install
record, so its origin stays unknown: ask the skill's owner, and don't move global
skills into a project just to get one.

## Work-install project selection

`rig context work-install` picks one project from the catalog at
`workspace.catalog_path` (default `workspace.yaml`), in the order below. Without a
catalog, the workspace root itself is the project (`selectedBy: workspace`, or
`explicit` with a matching `--project`), and `--project` must match its
`project.yaml` id. Operating posture uses steps 3-5
the same way when a task names no project (see
[scoped operating posture](scoped-operating-posture.md)).

1. `--project <id>`;
2. the only declared project;
3. the project whose entry lists the calling seat's rig under `rigs`;
4. the deepest declared project root that contains the working directory
   (`--cwd`, else the current directory);
5. the only project whose entry lists no `rigs`, so a rig that isn't listed
   anywhere keeps its project after a claimed project is added beside it;
6. otherwise it stops with `project_required` and prints each candidate's exact
   command.

```yaml
schema: openrig.workspace/v0alpha1
projects:
  - id: default
    root: .
  - id: contributor
    root: projects/contributor
    rigs: [openrig-dev]
```

`rigs` is optional. A `rigs` value that isn't a list of rig names is ignored
with a warning; the entry can still be chosen by `--project`, as the only entry
or by working directory, but never counts as unclaimed in step 5. A rig listed under two projects, or two projects sharing the
deepest root, leave the choice to `--project`. Step 3 reads the seat's
`OPENRIG_SESSION_NAME`, so a plain shell skips it. `--json` reports the step
that chose the project as `position.selectedBy`.

`GET /api/scopes/projects` includes each catalog entry's declared `rigs`, including names of stopped or absent rigs. An entry with no `rigs` declaration has an empty array. A malformed declaration is returned as `rigs: null` with `rigsError`, so it cannot be mistaken for an empty declaration; other projects remain available. An uncatalogued workspace has an empty array.

With no explicit project, `rig scope`, `rig proof add` and daemon-backed
`rig proof show`/`judge` use the one project whose `workspace.yaml` entry lists
the caller's rig under `rigs`, and say which. `rig scope` and `rig proof add`
skip this for an explicit `--workspace`, `OPENRIG_WORK_ROOT` or absolute target
path, and `rig proof show`/`judge` for `--project` or a `<project>:` prefix;
those two refuse `--workspace` and use the daemon's own workspace. When no
project lists the rig, they use the configured default; when several do, or the
one that does can't be used, they warn and use the configured default.

## TUI project selection

Open **PROJECTS** (or enter `projects`) to choose an ID and root from the
configured workspace catalog. `project <id>` selects an exact catalog entry;
`mission <directory>` then opens that project's execution view. The historical
`scopes` machine section ID remains valid. Project selection and its canonical
root travel through mission, slice, source-file and Back navigation. Changing a
catalog root requires selecting it again. Missing or malformed sources remain
unavailable; another project's matching work ID is never a fallback.

`source` opens the current project, mission or slice's actual source through the
existing file-reader allowlist. Catalog membership does not grant file-read or
execution permission. These views only read; they do not select a lifecycle
operation or activate a mission. Execution and slice queue membership require
an exact `project:<id>` tag, for the project's id or a former id it declares
(see [Renaming a project](#renaming-a-project)); lifecycle instances use their
authored project identity, matched the same way. Unscoped historical tasks and
global review artifacts without project binding are excluded from
project-specific claims.

The read API adds `GET /api/scopes/projects` and optional `project` and
`projectRoot` parameters to scopes, execution and slice-detail reads. Slice
detail also requires the selected mission directory. Existing reads without a
project parameter keep their legacy contract.

`GET /api/scopes?counts=1` is the light list: each mission's slices with only
their `dirName`, `id`, `displayName`, `status`, `stage` and `locks` (and
`sourcePath` for a selected project), read from each slice's node file alone. It
leaves out readiness and proof pairing, which are most of the work and bytes of
the default list. `detail=1` takes precedence when both are given.

## Renaming a project

Queue tags are written when a row is created and never rewritten, so a project's
earlier rows keep the id they were tagged with. When you change a project's id
in `workspace.yaml` and `project.yaml`, list the former id in `project.yaml`:

```yaml
id: default
aliases: [oc-beacon]
```

Rows tagged `project:oc-beacon`, and workflow instances compiled under it, then
count as `default` in the execution view, slice detail and queue counts,
attention, operating posture and current-work roots. Nothing is rewritten. A
workspace with no `workspace.yaml` lists former ids in its own `project.yaml` the
same way.

A declared former id that is another catalogued project's current id stays that
project's, and one that two projects both declare belongs to neither. Either way
the declaration is ignored, not refused: the project read (`aliasWarnings` on
`GET /api/scopes/projects`) and the execution view (`alias_warnings`, shown in the
TUI's execution pane) name the ignored id and the project it conflicts with.

With a project selected, the execution view reports `uncatalogued_project_tags`
(`{ rows, ids }`): the mission's rows whose project tag no catalogued project
claims, by current or former id. Those rows aren't shown, and the TUI's
execution pane says how many and which tags. Declaring the former id under
`aliases:` brings them back.

## UI Mapping

- `workspace.root` maps to the Project workspace.
- `workspace.catalog_path` maps to the `workspace.yaml` project catalog.
- `workspace.projects_root` is the default home for catalogued project worlds.
- `workspace.root/missions/<mission-id>` maps to a Project mission.
- `workspace.root/missions/<mission-id>/slices/<slice-id>` maps to a Project slice.
- Mission `PROGRESS.md` frontmatter supplies the mission status badge when the
  file root is allowlisted.
- Mission and slice `SPEC.md` frontmatter supplies intent, advisory sibling
  build-order `depends_on`, lifecycle status, and queue linkage hints.
- Slice `PROGRESS.md` is the durable acceptance checklist; `PROOF.md` and
  `proof/` retain evidence paired to the SPEC proof contract.

Mission and slice ids should be stable kebab-case strings. Keep slice ids
unique inside the workspace so `/project/slice/<slice-id>` resolves without
ambiguity.

## Queue Mapping

A `slice:<id>` tag is the authoritative way to attach a queue item to a slice;
with a project selected, typed rows also need the `project:<id>` tag. The tag
value is either the slice's frontmatter `id` (a dot-ID such as `CUS.9775.1.1`)
or its directory name (`01-custody-funds`); both resolve to the same slice on
the Queue tab, the ownership lanes and the agents band. A row that carries both
forms counts once. As a
fallback, for slices with no typed rows, items attach when their body or tags
mention one of:

- the slice id;
- the mission id;
- the legacy `rail-item` value in slice frontmatter.

Once any slice in a mission has typed rows, the fallback stops matching on the
mission id (and on a `rail-item` defaulted from it) for that mission's other
slices too. For new work, tag rows with `slice:<id>` (and `project:<id>`), and
include the mission and slice ids in the body as well. Example:

```text
Mission: idea-ledger
Slice: capture-product-ideas
```

This makes Story, Queue, Tests, and Topology tabs line up with the filesystem
slice without adding a separate project database schema.

### Workflow packets

Packets that `rig workflow` projects carry the scope of their instance. Pass the
scope when the instance is created and every packet it creates (the entry, each
hand-off and gate, exception items, and resume packets) is tagged, so they show
on the slice's Queue tab:

```bash
rig workflow instantiate ./spec.workflow.md \
  --root-objective "Build the capture flow" --created-by orch@my-rig \
  --project my-project --mission idea-ledger --slice capture-product-ideas \
  --tags ticket-7
```

- `--project` should name a project in the workspace catalog. `--mission` and
  `--slice` take the same ids as the slice routes. `rig workflow run` takes the
  same flags. The CLI refuses what it can check itself (an id of the wrong shape,
  a reserved tag, a tag that contradicts a flag) as a usage error, before
  anything is sent. The daemon checks the project catalog. With an unkeyed
  start, an unknown `--project` creates an unscoped instance. Its packets carry
  no scope tags, and the CLI prints a warning on stderr (also with `--json`)
  that names the instance and says the scope was not applied. Another unkeyed
  start creates a separate instance. With a new `--operation-key`, the daemon
  rejects invalid scope or an unknown project before creating an instance. An
  exact replay of a committed request can still recover the original receipt
  after its project has been removed from the catalog.
- Packets carry `project:<id>`, `mission:<id>` and `slice:<id>` for the parts
  you set, then your `--tags`, after the tags the workflow system writes. Tags
  compose as in `rig queue create`: duplicates collapse, so `--slice S --tags
  slice:S` is one tag.
- `--tags` is refused locally when it carries what the workflow runtime reads
  back to route packets: `workflow`, `handoff`, `gate`, `entry`, `resume`,
  `re-route`, `workflow-exception`, and the `workflow:`, `instance:`, `step:`,
  `exception:`, `occurrence:` and `recovery-for:` prefixes, a `project:`,
  `mission:` or `slice:` tag that contradicts its flag, or a second value of
  the same key.
- `rig workflow instantiate-lifecycle` derives scope from the lifecycle identity
  it compiles. Pass the mission path and the required operation key, root
  objective and creator as shown below.

  ```bash
  rig workflow instantiate-lifecycle ./mission.yaml \
    --operation-key capture-lifecycle-1 \
    --root-objective "Build the capture flow" --created-by orch@my-rig
  ```

  A compiled step's packets
  carry the `slice:<directory>` of the slice that step was compiled from, even
  when another slice's directory has the same name as its `metadata.id`. A step
  an authored graph names carries `slice:<directory>` when it names an active
  slice: by its exact directory name, else by a `metadata.id` that exactly one
  active slice claims (an id two slices claim maps to nothing, with a compile
  advisory). A step that names no slice, such as an authored closing step,
  carries only `project:` and `mission:`, so it appears on no slice's Queue tab.
  A project id or mission name the compiler reads from the manifests that cannot
  be a tag (a space, a `:`, a leading `.`, `_` or `-`, or too long) is left off
  the packets with a compile advisory; the lifecycle still instantiates. Slice
  metadata the lifecycle does not run is read only leniently, for step names, and
  never fails compile or instantiate.
- Over HTTP, `POST /api/workflow/instantiate` reads the scope from a `scope`
  object (`{ project, mission, slice, tags }`). A scope that is valid and names
  a catalogued project is applied as above. A scope the route cannot apply (a
  project the catalog does not declare, a conflicting, reserved or malformed tag
  or id, or a `scope` that is not an object) is ignored: the route does what it
  did before the field existed and creates one unscoped instance, records
  nothing the scope named, and never lets a rejected tag reach a packet. The
  response `advisories` then carry a `Scope not applied (...)` note that names
  the instance (`scopeIgnored` repeats it); `rig workflow run` prints
  `advisories`. Bare `project`, `mission`, `slice` or `tags` fields in the body
  are ignored the same way, with a note. A failure unrelated to the scope still
  fails the request.
- A Projects view scoped to a project lists a slice's packets only when they
  carry `project:<id>` as well as `slice:<id>`, so pass `--project` with
  `--slice`.
- The scope is stored on the instance when it is created and does not change.
  Instances created without it behave as before.

## Compatibility

The default discovery root is `workspace.slices_root=<workspace.root>/missions`.
The slice indexer also supports legacy flat roots such as
`workspace.slices_root=<workspace.root>/slices`, where each direct child folder
is a slice. Flat roots remain readable, but the mission-aware shape is the
default setup contract.

## Repair Checklist

If Project shows a mission discovery warning:

1. Run `rig config get workspace.root --show-source`.
2. Run `rig config get workspace.catalog_path --show-source`.
3. Run `rig config get workspace.slices_root --show-source`.
4. Confirm `workspace.slices_root` points at a folder containing mission
   directories with `slices/` children.
5. Confirm `files.allowlist` includes `workspace:<workspace.root>` so the TUI
   can read mission `PROGRESS.md`.
6. If the workspace is missing, run `rig config init-workspace` after operator
   approval.

No daemon restart is required for most config reads. Restart when changing
startup-time roots such as `files.allowlist` or progress scan roots.

Setting or resetting `files.allowlist` or `progress.scan_roots` through the
daemon's settings API (`POST`/`DELETE /api/config/<key>`, as the web settings
page does) attempts to record a `settings.changed` event (the key, set or reset)
after the write; the write stands even if recording fails. `rig config set` and
direct edits write the config file and record no event.
