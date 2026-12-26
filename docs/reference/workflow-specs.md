# Workflow specs

Last validated against code: 2026-12-24, at main `0dbd71f3`.
Source of truth, mainly: `packages/daemon/src/domain/workflow-spec-cache.ts` and `workflow-types.ts` (the format),
`spec-library-workflow-scanner.ts` (the workflows folder), `workflow-validator.ts`, `workflow-projector.ts` and
`workflow-runtime.ts`, and `packages/cli/src/commands/workflow.ts`.

A workflow spec is a YAML file that writes down a plan for work with more than one step: the steps, who owns
each one, what has to finish before what, and where a person signs off. You start a run from it with
`rig workflow instantiate` (the CLI calls a run an *instance*). As a run reaches each step, the daemon creates a
queue row for that step's owner (this page calls that row a *packet*) and keeps the run's record. The agents do
the work and decide how each step ends.

Think of the spec as the plan an orchestrator would otherwise keep in its head, written down so it survives
compaction and handover. Write it at the moment you make the plan: which way of working fits, which steps depend
on which, where review happens, who owns what, what can usefully run at once, and in what order things merge.
A two-step spec is fine. More seats or more stages are not the goal.

## When to write one

Use a plain queue handoff (`rig queue handoff`) when one piece of work goes to one seat, or when you don't know
the next step yet. Write a spec when:

- the same shape of work repeats, and you want to start it by name;
- several owners take turns, and the order matters;
- some steps can run at the same time, and a later step needs all of them;
- there's a review or sign-off point you want recorded and visible;
- the plan has to outlive the seat that made it.

## What the daemon does, and what it leaves to you

| The daemon | The step owner (you) |
|---|---|
| Checks the spec when you validate it or start a run. | Writes the spec and fixes what validation names. |
| Creates one packet for the first step. | Picks up the packet and does the work. |
| On `rig workflow project`, closes your packet and creates the next packets in the same transaction. | Chooses how the step ends: `handoff`, `waiting`, `done` or `failed`. |
| Refuses an exit the step doesn't allow, fails a move past `max_hops`, and checks that acceptance fields match. | Judges whether the work is good. The daemon never reads your evidence. |
| Parks a packet gated on a person, and raises an urgent row when a step fails with nowhere to go. | Answers gates, and resumes or re-routes failed work. |
| Records every closed step in the run's trail. | Reads the trail and the packet before choosing an exit. |

Nothing advances on its own: a step moves on only when someone runs `rig workflow project` on its packet,
normally the packet's owner. `rig workflow revise --apply` can also start steps that an adopted revision makes
ready.

Gates are soft. A gate on a person parks the packet on them; a gate on a role sends the packet to that role's
owner as an ordinary packet. Neither checks the evidence. An owner can still close a packet that is parked on an
unanswered human gate. The result then carries a notice that this doesn't record the person's consent.

## Where a spec lives

A spec is one YAML file with everything under a top-level `workflow:` key. Nothing else may sit at the root.
Name it `.yaml` or `.yml`: the workflows folder reads only those names.

The daemon finds a spec in three ways:

1. **By path.** `rig workflow validate ./release.yaml` and `rig workflow instantiate ./release.yaml` read the file
   you name, as YAML whatever it's called. Starting a run registers the spec, even when validation then refuses
   the start. Validating doesn't: it checks the file in memory and registers nothing, so a spec you have only
   validated isn't found by its name.
2. **The workflows folder.** YAML files directly in `<workspace.specs_root>/workflows/` (not in subfolders) are
   registered when the spec library is listed (`rig specs ls --kind workflow`, or the Library view). By default
   that folder is `specs/workflows/` under your workspace root; `rig config get workspace.specs_root` shows
   yours. A file the parser refuses (bad YAML, an unknown key, a field of the wrong type) appears in the library
   as an error row; the Library view and
   `rig specs ls --kind workflow --json` (`errorMessage`) say why. A file that parses but fails validation is
   still registered, so run `rig workflow validate` on it.
3. **Built-in starters.** Six specs ship with the daemon: `linear-build`, `gated-release`, `branched-remediation`,
   `basic-loop`, `conveyor` and `factory-rsi`. They are worth reading as examples.

`rig workflow specs` lists the registered specs and marks the built-ins `(built-in)`. It doesn't scan the
workflows folder, so after adding a file there, list the library first. A registered spec starts by its `id`:
`rig workflow instantiate release --root-objective ...`. If several versions of one `id` are registered, the bare
name takes the version that sorts last as text, so `9` is chosen over `10`. To start a particular version, start
it by path.

`id` and `version` together identify a spec. A run keeps reading the registered copy for its `id` and `version`
while that copy still comes from the same file, so editing the file without changing `version` reaches runs that
are already in flight the next time the daemon reads the file: the next library listing for a file in the
workflows folder, or the next start from that file. That read only checks that the file parses. Give a different
plan a new `version`.

## Top-level fields

`id`, `version`, `roles` and `steps` are required. The parser refuses a key it doesn't know, at every level, with
the list of allowed keys (`spec_unknown_key`; an unknown key under `next_hop.on` is `spec_branch_key_invalid`).

| Field | Type | What it does |
|---|---|---|
| `id` | non-empty string, **required** | The spec's name. |
| `version` | scalar, **required** | Stored as text. `1` and `"1"` are the same. Unquoted `1.0` and `1.10` are read as numbers (`1` and `1.1`), so quote dotted versions. |
| `roles` | mapping, **required** | Role name to role. See [Roles](#roles). |
| `steps` | list, at least one, **required** | The steps. The first one is where every run starts. |
| `objective` | string | What the workflow is for. Shown in listings. |
| `context_refs` | list of non-empty strings | Copied into every packet as `Context reference:` lines. The first ref ending in `/mission.yaml` also adds that mission's plan notes (waves, review, merge rule) to each packet; the daemon reads that path as written, so give it in full. |
| `target.rig` | string | The rig a run binds to by default. `--rig` overrides it. If the rig isn't registered, the run starts unbound and says so. Write `target` as a mapping; a plain value there is ignored. |
| `entry.role` | string | Optional cross-check. It must name the first step's `actor_role`, or validation fails. |
| `loop_guards.max_hops` | integer, 1 or more | Required when the steps can loop. See [Loops](#loops-and-max_hops). |
| `loop_guards.spawn_budget` | integer, 0 or more | Accepted but not enforced; validation warns. See [Current limits](#current-limits). |
| `next_owner` | `same_as_previous` | Default for every step that doesn't set its own. See [Steps](#steps). |
| `invariants.allowed_exits` | list of exits | Validation refuses a step whose `allowed_exits` lists an exit outside it (`step_exit_not_allowed`). A step that leaves `allowed_exits` out isn't held to the invariant; it allows all four. |
| `exception_routing` | mapping | Where the urgent row for a failed or stuck step goes: `default` (`orchestrator` or `human_only`), `orchestrator_role` (a declared role; an undeclared one isn't refused: on a run bound to a rig the row goes to a seat there with that role, and otherwise to a registered person) and per-class `classes` (`unmapped_failed`, `stuck_overdue`). |
| `coordination_terminal_turn_rule` | string | Recorded and shown in the Library view and `--json` listings. Nothing acts on it. Defaults to `hot_potato`. |

`invariants.continuation_required`, `invariants.preserve_lineage`, `invariants.closure_required` and
`closure.success` / `.degraded` / `.failed` are accepted, but nothing acts on them yet. Validation warns
`declared_not_enforced_v1` for each invariant flag you use, and once for a `closure` block.

## Roles

A role names a kind of owner. Each step points at one role.

| Field | Type | What it does |
|---|---|---|
| `preferred_targets` | list of sessions | Who owns the role's steps. The first entry gets the work, whether or not it is running; for a step with a `harness` pin, the first entry running that harness does. |
| `skill_refs` | list | Documentation only. Validation warns that it isn't enforced. |

Write each target as the seat's session name, `pod-member@rig` (for example `dev-builder@my-rig`), or as
`pod-member@{rig}` to mean "that seat on whichever rig the run is bound to". With `{rig}`, start the run with
`--rig <name>` (or set `target.rig`); without a bound rig the target stays literal and the step that selects it
is refused. Quote entries that contain braces: `["builder@{rig}"]`.

A role can leave out `preferred_targets`. On a run bound to a rig, the daemon then picks a running seat on that
rig whose role matches; if no seat on the rig has the role, the run refuses to start (`bound_rig_role_uncovered`).
On an unbound run, you pass the owner yourself: `--entry-owner` for the first step, `--next-owner` on
`rig workflow project` for later ones. A step with a `gate` takes its owner from the gate, not from either option,
so on an unbound run give the role that owns a gated step `preferred_targets`: the step's `actor_role` for a
gate on a person, the gate's role for a gate on a role.

## Steps

`id` and `actor_role` are required.

| Field | Type | What it does |
|---|---|---|
| `id` | string, **required**, unique | The step's identity, used by `depends_on`, `next_hop.on` and the trail. |
| `actor_role` | string, **required** | A role declared in `roles`. Its owner gets the step's packet, unless the step's `gate` names a role. |
| `label` | non-empty string | A short name a person sees instead of `id`. Display only. |
| `objective` | string | The instruction, copied into the packet. |
| `allowed_exits` | list of `handoff`, `waiting`, `done`, `failed` | The exits the owner may choose. Leave it out, or leave it empty, to allow all four. Without `invariants.allowed_exits` the values aren't checked, so a misspelled exit is accepted and can never be chosen. When you set it, the step needs a way to finish: `done`, an exit mapped in `next_hop.on`, or a `handoff` with somewhere to go. |
| `depends_on` | list of step ids, no duplicates | Steps that must complete first. Any step with this field turns the spec into a dependency graph. |
| `next_hop.on` | mapping of exit to step id | Sends that exit to that step, for example `{failed: fix}`. Keys are only the four exits. |
| `next_hop.suggested_roles` | list of roles | Serial specs only: on `handoff`, tries each role in list order and goes to the first step, in file order, with that role. |
| `next_hop.mode` | `require` or `forbid` | Serial specs only: `require` routes only through `suggested_roles`; `forbid` means no next step. A `next_hop.on` mapping still routes under either mode. `prefer` is refused; any other value is ignored, so check the spelling. |
| `gate` | mapping | `target` (a person's seat or a declared role), `summary`, `evidence_ref`. See below. |
| `next_owner` | `same_as_previous` | Serial specs only: on a `handoff` into this step from a step with the same role, the packet stays with the seat that closed the last one, if that seat owned it. Not for a gated step, or when `--next-owner` is given. |
| `harness` | `claude-code` or `codex` | The owner must run this harness. Checked when the run starts and each time an owner is picked; `validate` only warns that it didn't check. |
| `host` | `local` or a registered host id | Only `local` (or leaving it out) runs today. A registered host id passes `validate`, but the run refuses to start. |
| `re_present_after_seconds` | positive integer | After a `waiting` exit, show the packet to its owner again after this delay. The step must allow `waiting` and must not map it. |
| `re_present_max_seconds` | integer, at least the delay above; needs `re_present_after_seconds` | Repeat that reminder with a doubling gap, up to this delay. |
| `acceptance` | mapping | `candidate`, `verdicts` (a non-empty list) and `evidence_ref`. Closing the step (any exit but `waiting`) must supply the same candidate, one of the verdicts and the same evidence reference. |

**Gates.** A gate's `target` is either a person's seat or a role from `roles`. Write a person's seat as
`human@kernel`, as the built-in specs do, or `human-<name>@kernel`. For a person, `summary` and `evidence_ref` are
required. The packet goes to the step's own owner and is parked on the person until they answer it with
`rig queue resolve`; while nothing else is live, the run shows `waiting`. For a role, the packet goes unparked to that role's owner, who
closes it like any packet; in a serial spec the run still shows `waiting` while it is live.

## The four exits

| Exit | What it means | What the daemon does |
|---|---|---|
| `handoff` | The step is finished; go on. | Creates the next packet or packets (in a graph, for the steps now ready, or only the `next_hop.on.handoff` target when one is mapped). |
| `waiting` | Not finished; I still own it. | Keeps the packet live and parks it (on `--blocked-on`, or `external-gate`), unless `next_hop.on.waiting` names a step. |
| `done` | The step is finished. | Serial: ends the run, even from a middle step, unless `next_hop.on.done` names a step. Graph: completes the step, like `handoff`. |
| `failed` | It didn't work. | If `next_hop.on.failed` names a step, goes there. If not, records a failure and raises one urgent row. |

## Serial specs

A spec with no `depends_on` anywhere is serial: one packet is live at a time. On `handoff`, the next step is:

1. the step that `next_hop.on.handoff` names, if any; otherwise
2. for each role in `next_hop.suggested_roles`, in list order, the first step in file order with that role (this
   can be an earlier step); otherwise
3. nothing, if `next_hop.mode` is `require`; otherwise
4. the next step in file order.

`next_hop.mode: forbid` means no next step other than a `next_hop.on` mapping. A `handoff` with no next step is
refused (`no_next_step`); end the last step with `done`. `done` ends the run from any step unless
`next_hop.on.done` names one, and an unmapped `failed` fails it.

This spec fixes a bug, has it reviewed, and holds the merge for a person. A failed review goes back to `fix`:

```yaml
workflow:
  id: fix-and-review
  version: 1
  objective: Fix one reported bug, review the fix, and hold the merge for a person.
  roles:
    builder:
      preferred_targets: ["dev-builder@{rig}"]
    reviewer:
      preferred_targets: ["dev-reviewer@{rig}"]
  loop_guards:
    max_hops: 6
  steps:
    - id: fix
      label: Fix the bug
      actor_role: builder
      objective: Reproduce the bug, fix it, and name the test that proves the fix.
      allowed_exits: [handoff, waiting, failed]
    - id: review
      actor_role: reviewer
      objective: Review the diff and the test. Exit failed to send it back to fix.
      allowed_exits: [handoff, failed]
      next_hop:
        on: { failed: fix }
    - id: merge
      actor_role: builder
      objective: Merge once the person has signed off.
      allowed_exits: [done, waiting]
      gate:
        target: human@kernel
        summary: Fix reviewed; sign off to merge
        evidence_ref: proof/fix-review.md
```

```sh
rig workflow validate ./fix-and-review.yaml
rig workflow instantiate ./fix-and-review.yaml --rig my-rig \
  --root-objective "Fix issue 412: export drops the last row" --created-by dev-lead@my-rig
```

What you see: `dev-builder@my-rig` gets a packet for `fix`. Near the end of its body, a `Continuation:` line gives
the exact command to close it,
`rig workflow project --instance <id> --current-packet <packet> --exit <handoff|waiting|done|failed>`. A
`handoff` gives `review` to `dev-reviewer@my-rig`. A `failed` review creates a new `fix` packet. A `handoff`
from review creates the `merge` packet for the builder, parked on `human@kernel`, and the run shows `waiting`.
After the person resolves it, the builder reads the recorded decision, because resolving records who answered, not
approval. It merges only if the person approved, then closes with `--exit done`; the run is `completed`.

## Dependency graphs: fan-out and join

Give any step a `depends_on` list and the whole spec runs as a dependency graph. Then:

- **One start.** Every run starts with one packet, for the first step (`depends_on: []` on it is conventional,
  not required). Every other step must be reachable from the first by following `depends_on` links and
  `next_hop.on` targets; otherwise validation fails with `step_unreachable`.
- **Fan-out.** When a step completes (`handoff` or `done`) and that exit isn't mapped in `next_hop.on`, every
  step that lists it in `depends_on`, and whose other prerequisites have all completed, gets its own packet. They
  are all created in the same transaction, each for its own owner, so the owners can work at the same time. When
  the exit is mapped, only its target starts.
- **Join.** A step that depends on several steps gets its packet when the last of them completes. It gets
  exactly one: a step that is already live, already completed, or has an unresolved failure isn't started
  again by a completion. A `next_hop.on` target is started even if it is already live; see
  [Current limits](#current-limits).
- **Routing.** Only `depends_on` and `next_hop.on` move work. File order, `suggested_roles`, `mode` and
  `next_owner` don't.
- **Owners.** Each new packet goes to its step's owner. `--next-owner` picks the owner only when exactly one
  step without a gate is being started; with more, the close is refused (`next_owner_ambiguous`) and nothing is
  written. A gated step keeps its gate's owner.
- **Going back.** When `next_hop.on` sends work back to an earlier step and that step completes again, the steps
  that depend on it run again, except any still live. A completion counts only if it is newer, in the trail,
  than the latest completion of each of its prerequisites.
- **Failure on one branch.** An unmapped `failed` records a failure for that packet and raises one urgent row.
  The other branches keep going.
- **Run status.** `active` while some live packet isn't parked; `waiting` when every live packet is parked;
  `completed` when nothing is live and no failure is unresolved; `failed` when nothing is live and a failure is
  unresolved; `aborted` after `rig workflow abort`. A run whose first step is gated starts `waiting`. After that
  the status is updated when a step closes, on `resume` and `abort`, and when `revise --apply` starts steps, so
  answering a gate doesn't change it.

This spec builds a change, runs code review and QA at the same time, and starts the merge only when both have
passed:

```yaml
workflow:
  id: build-two-reviews
  version: 1
  objective: Build one change, review it two ways at once, then hold the merge for a person.
  roles:
    builder:
      preferred_targets: ["dev-builder@{rig}"]
    code-reviewer:
      preferred_targets: ["dev-reviewer@{rig}"]
    qa:
      preferred_targets: ["qa-tester@{rig}"]
  loop_guards:
    max_hops: 8
  steps:
    - id: build
      actor_role: builder
      objective: Build the change and name the commit to review.
      depends_on: []
      allowed_exits: [handoff, waiting, failed]
    - id: code-review
      actor_role: code-reviewer
      objective: Review the diff at the named commit. Exit failed to send it back.
      depends_on: [build]
      allowed_exits: [handoff, failed]
      next_hop:
        on: { failed: build }
    - id: qa
      actor_role: qa
      objective: Walk the user path on the named commit. Exit failed to send it back.
      depends_on: [build]
      allowed_exits: [handoff, failed]
      next_hop:
        on: { failed: build }
    - id: merge
      actor_role: builder
      objective: Merge once the person has signed off.
      depends_on: [code-review, qa]
      allowed_exits: [done, waiting]
      gate:
        target: human@kernel
        summary: Code review and QA passed; sign off to merge
        evidence_ref: proof/review-summary.md
```

What you see when everything passes:

| Owner closes | The daemon creates | Live after |
|---|---|---|
| `build` with `handoff` | `code-review` and `qa` | `code-review`, `qa` |
| `code-review` with `handoff` | nothing yet: `merge` also needs `qa` | `qa` |
| `qa` with `handoff` | `merge`, parked on `human@kernel` | `merge` (run `waiting`) |
| `merge` with `done`, after sign-off | nothing | none (run `completed`) |

If `code-review` fails while `qa` is still running, the daemon creates a new `build` packet. When that build
hands off, only `code-review` starts again, because `qa` is still live; if `qa` had already finished, it starts
again too. When `qa` and the new `code-review` have both handed off, `merge` starts. A `qa` pass that was still
running counts here although it tested the earlier build; see [Current limits](#current-limits).

In a graph, `rig workflow project` returns `nextQitemIds` and `nextStepIds` with every packet a close created (a
serial close returns `nextQitemId`). The summary lines at the end name only the first, so read those fields, or
run `rig workflow show`, after a fan-out.

## Loops and max_hops

A `next_hop.on` that points back to an earlier step makes a loop, and so, in a serial spec, does a
`next_hop.suggested_roles` match on an earlier step. Validation refuses a spec whose steps can loop
unless `loop_guards.max_hops` is set (`cycle_without_max_hops`). A loop of prerequisites (`depends_on` going in a
circle) is refused whatever `max_hops` says (`dependency_cycle`).

`max_hops` counts moves that create a next packet: a `handoff` to a next step, an exit `next_hop.on` sends
somewhere, or (in a graph) a completion that starts dependents. In a serial spec it counts every move in the
run. In the first example, `max_hops: 6` allows two send-backs before merge. In a dependency graph it counts
along each branch: each new packet carries the count of the packet that started it, plus one. A move that would
go past the limit is turned into `failed`, with the note `max_hops_exceeded`, and creates no next packet. Like any
unmapped `failed`, it raises the urgent row; in a serial spec the run fails, in a graph only that branch.
`rig workflow resume` starts a fresh count.

## Start a run

```sh
rig workflow validate ./build-two-reviews.yaml
rig workflow instantiate ./build-two-reviews.yaml --rig my-rig \
  --root-objective "Add CSV export to the reports page" --created-by dev-lead@my-rig \
  --title "CSV export"
```

`validate` reports errors (which block a run) and warnings (which don't), such as a role none of whose
`pod-member@rig` targets is running. It skips `{rig}` targets; once a run binds a rig, `instantiate` warns if
such a seat doesn't exist there, but doesn't check that it's running. Errors and warnings in the report both exit
`0`, so read `ok` in its output; a file the parser refuses is a refused request instead, and exits non-zero.
`instantiate` runs the same validation and refuses a spec with any error.

`instantiate` needs `--root-objective` and `--created-by`. Other options: `--rig` and `--pod` bind the run,
`--entry-owner` overrides the first step's owner, `--title` labels the run's ordinary packets
`<title> — <step label>` (gate packets keep their gate summary), and `--operation-key <key>` makes a retry after
a lost response return the same run (look it up later with `rig workflow operation <key>`).
`rig workflow run` takes the same options except `--operation-key`, starts the run and follows it until it ends;
it exits `0` when the run completes and `3` when it fails or is aborted.

## Advance a step

Each packet's body names the run, the step, the objective, the previous step's note, any context references,
and the exact command that closes it. The owner closes it with `rig workflow project`:

```sh
rig workflow project --instance <run-id> --current-packet <packet-id> --exit handoff \
  --result-note "Built at 3f2a9c1; tests green"
```

| Option | Use |
|---|---|
| `--exit` | `handoff`, `waiting`, `done` or `failed`. Required. |
| `--result-note` | Carried into the next packet as `Prior step note`. |
| `--blocked-on <ref>` | With `waiting`: what you wait on. |
| `--evidence-ref <ref>` | Records progress evidence; a changed reference resets a waiting reminder. |
| `--next-owner <session>` | Overrides the next owner (see the graph rules above). |
| `--acceptance-candidate`, `--acceptance-verdict`, `--acceptance-evidence-ref` | For a step with `acceptance`. |

Close workflow packets this way. Closing one through the queue doesn't advance the run: `rig queue update` to a
closed state is refused (`workflow_frontier_packet`) with the workflow commands named, and a packet closed some
other way, such as `rig queue handoff`, stays on the run until its owner runs `rig workflow project`.

## Watch a run

| Command | What you see |
|---|---|
| `rig workflow show <run>` | Status, objective, bound rig, each live packet with its step, owner and state and the command that closes it, and any unresolved failure with the command that resumes it. |
| `rig workflow trace <run>` | The run's step trail: who closed each step, with which exit. The 50 most recent by default; `--full` for all. |
| `rig workflow watch <run>` | Follows the run live until it ends. Exits `0` completed, `3` failed or aborted. |
| `rig workflow status` | Every run that needs attention (failed, stuck or waiting), with the next action. |
| `rig workflow continue <run>` | A read-only look at the live packets and the trail. It doesn't advance anything. |
| `rig workflow list` | Runs, filtered by `--status`, `--name`, `--rig`, `--project`, `--mission`, `--slice` or `--tag`. |

When something goes wrong: `rig workflow route <run> --to <session>` closes a live packet and gives its step to
another owner in a new packet, without advancing the run (`--packet` when several are live).
`rig workflow resume <run>` restarts failed work from the failed step (`--occurrence <packet>` when several
failures are unresolved, `--decision <text>` to leave the owner an instruction). `rig workflow abort <run>
--reason <text>` cancels every live packet and stops the run.

## Tie a run to a slice

Pass the slice's identity when you start the run:

```sh
rig workflow instantiate ./build-two-reviews.yaml --rig my-rig \
  --root-objective "Add CSV export" --created-by dev-lead@my-rig \
  --project reports --mission q1-exports --slice 03-csv-export --tags ticket-412
```

Every packet the run creates carries the tags `project:reports`, `mission:q1-exports`, `slice:03-csv-export` and
`ticket-412`, including the urgent row for a failed step. A slice's Queue tab lists packets tagged with its
`slice:`; when the view has a project selected, as the TUI's Projects view does, a packet also needs that
project's `project:` tag, so pass `--project` with `--slice`. `rig workflow list` filters by `--project`,
`--mission`, `--slice` and `--tag` (one tag per option; repeat it for several).

The project must be one your workspace catalog declares; with no catalog file, the workspace itself is the only
project. If it isn't, the run still starts, without any of the scope, and the output says so; with
`--operation-key`, the start is refused instead. Tags the workflow writes for itself (such as `workflow`, `gate`,
`instance:...`, `step:...`) are refused, as are tags with spaces. `--tags` splits on commas.

## Current limits

- **No cap on parallel branches.** A fan-out starts every ready step at once, however many there are.
  `loop_guards.spawn_budget` is accepted but not enforced, and validation warns that it isn't. If you need fewer
  branches at a time, write fewer branches.
- **One start.** A run always begins with the first step. There's no way to start two independent steps at
  once; make them both depend on a first step.
- **The daemon orders completions; it doesn't know what a branch looked at.** A branch that was still running
  when its prerequisite ran again isn't restarted, and its later completion counts toward the join. Name the
  exact input (a commit, a file) in the objective or the note, and have the next owner check it.
- **A step can get two live packets.** A `next_hop.on` target starts even when it is already live: in the graph
  example, if both reviews fail, two `build` packets are live at once.
- **Branches only on the exit.** `next_hop.on` keys are the four exits. You can't branch on the content of a note
  or evidence.
- **Harness and host pins are narrow.** `harness` accepts only `claude-code` and `codex`, and validate doesn't
  check pins against seats. A `host` other than `local` refuses to start.
- **Editing a spec in place.** Changing a registered file without changing `version` changes runs already in
  flight, once the daemon reads the file again.
- **Fields recorded but not acted on:** `spawn_budget`, `skill_refs`, `closure`, `coordination_terminal_turn_rule`,
  and the `invariants` flags `continuation_required`, `preserve_lineage` and `closure_required`.
- **No built-in graph.** None of the six built-in specs uses `depends_on`. The graph example on this page is the
  worked example of fan-out and join. [`project-release-profile.yaml`](project-release-profile.yaml) uses
  `depends_on` for a straight release chain in a project lifecycle, run with `rig workflow compile` and
  `rig workflow instantiate-lifecycle` rather than `instantiate`.

## See also

- [Workflow runtime](../as-built/architecture/workflow-runtime.md): how the daemon stores runs, projects steps,
  routes exceptions and revises lifecycle graphs.
- [CLI reference: workflow](../as-built/cli-reference.md#workflow): every `rig workflow` command and option.
- [SDLC conventions](sdlc-conventions.md) and [product-journey SDLC](product-journey-sdlc.md): choosing how to
  work before you write the plan down.
- [`project-release-profile.yaml`](project-release-profile.yaml): a release lifecycle written as a `depends_on`
  chain, and [release boundaries](release-boundary.md): the housekeeping at a release fence.
- [Getting started: the scope and workflow bridge](getting-started.md#the-scope---workflow-bridge): how a run
  relates to missions and slices.
