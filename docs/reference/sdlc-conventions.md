# SDLC conventions — the markdown control plane

> **Source of truth:** this repo document is the living SSOT for the SDLC
> conventions. Scaffold templates, the advisory scope audit and the
> `mission-slice-sop` skill all point HERE —
> they must not restate this document in full (restatement is how drift is born).

OpenRig is a software factory the human steers from a high altitude. The human
records intent; agents turn intent into a plan, the plan into a build, the
build into proof. The TUI projects authored work on disk and, where an owning
proof policy is selected, derives readiness from recorded judgments. These
authoring conventions are **advisory / fail-open for agents**: the audit
records and advises; the selected proof policy separately governs who may judge.


## HOW TO READ THIS DOCUMENT — two parts, and only one of them is the default

| | applies | contents |
|---|---|---|
| **PART A — THE SIMPLE SDLC** | **ALWAYS. This is the default.** | artifact conventions, proportionality, the advisory audit, the honesty rails |
| **PART B — THE RIGOROUS OVERLAY** | **ONLY when the human operator, or an orchestrator relaying that decision, ASSIGNS the heavy path to a NAMED piece of work** | the proof-contract format, the two locks, C1 proof drops, the locked role contracts |

**You may not select Part B for yourself.** If you believe something earns it, say so in ONE
sentence and continue on Part A until told otherwise. Part A corresponds to the `mission-slice-sop`
skill; Part B is defined below and applies only when assigned.


## THE COMPONENT MENU — this document is a menu, not a pipeline

The SDLC is assembled from **components chosen per mission**, not a single mandated flow.
This document describes the components and carries recommendations; a mission (or the team
running it) picks per phase. Multiple valid options can exist for the same phase — choosing
one does not deprecate the others. Nothing below deletes or overrides an existing component.

| phase | components available today |
|---|---|
| **PRODUCT / MISSION PREPARATION** | **The product-management pass** — the layer above planning, run by the advisor/PM seat before planners touch a mission. The build is a lossy compression pipeline (PM intent → planner spec → builder code); nothing leaks downward by proximity, so this pass grounds in the raw sources, synthesizes ONE scope of record, presents owner decisions decision-ready, mints slices at plan time, deposits the full design contract INLINE in each design-bearing spec (owner words verbatim, settled decisions, evidence, shape of done, anti-goals), routes the complete reading list and internet-research assignments from the spec itself, frames each slice's planning-dial rung with its reason, and rereads every spec as the narrow downstream reader. The measuring stick: SPEC.md alone, plus what it explicitly routes to, reproduces the intent in a reader with none of the author's context. Full reference: `product-management-pass.md`. |
| **PLAN** | **The planning dial** — planning rigor is a spectrum chosen per piece: P0 mini-requirements and pointers (simple, reversible work) · P1 an authored spec with a proof contract (the default) · P2 plus a research round before the spec freezes, run BEFORE build dispatch · P3 plus an adversarial pass by a non-author, judged against product goals, landing amendments with proof-contract teeth · P4 plus a blind from-scratch design diffed against priors before proceeding. Dial up by what the piece is, exactly as build care is priced below. Full reference: `planning-dial.md`. |
| **BUILD** | **Part A, the simple flow** (below — the default) · **product-journey components** — a mission-selectable menu for greenfield work, drift recovery, public journey probes, one evidence-gated look at the layer below, minimal repair, independent QA/review, integration, and installed smoke; compose only what the work needs in mission/slice YAML, never as a new mode or mandatory pipeline. Full reference: `product-journey-sdlc.md` · **the wave model** — slices build in parallel in disjoint file territories, an integrator merges serially, and independent review fires once per wave (two reviewers with different vantages, never the writers; fix rounds re-earn verdicts at one final revision; per-slice discipline stays failing-test-first and verify-by-effect). The wave IS the care dial: what shares a wave decides how much review each piece gets · **Part B, the rigorous overlay** (below — only when assigned). These combine: a wave can carry one Part-B piece. Full wave reference: `wave-sdlc.md`. |
| **DISPATCH DATA** | **The execution-data conventions** — three tiny data disciplines that make execution state derivable instead of hand-tabulated, consumed by `rig view show execution`. **EC-1, edges in frontmatter:** every open slice carries its build-order edges in `depends_on:` (an inline JSON array; an explicit `[]` is a statement, absence is INDETERMINATE), and the execution view's sequencing reads them as edges. Proof readiness and eligibility use only `slice.yaml`'s `execution.depends_on`; frontmatter-only edges stay advisory there (#1372). `rig scope slice create` keeps the two paths apart: `--depends-on` writes the advisory SPEC frontmatter list, and `--execution-depends-on` writes `slice.yaml` `execution.depends_on` (#3615). On an existing slice, `rig scope slice set <slice> --execution-depends-on <ids...>` replaces that list with the same sibling and self checks, and `--clear-execution-depends-on` removes it; the output says when proof readiness can't read the edges (a cycle or an unknown sibling). Proof readiness and the project lifecycle compiler both resolve an edge by a sibling's own identity first, else by the dot-ID one sibling declares in its `SPEC.md`; a dot-ID two slices declare resolves to nothing. Recorded edges never make a slice runnable; lifecycle eligibility also needs its execution contract. When `slice.yaml` carries `execution.depends_on`, that list takes precedence; soft/serialization edges are one machine-readable Territory line, exactly `SOFT-AFTER: [ids] — reason`. In `rig view show execution`, each `readiness.slices[]` entry says which applied in `dependsOnBasis`: `slice.yaml` (its list, `[]` included), `frontmatter-advisory` (an inline JSON array in the SPEC frontmatter only), `frontmatter-unparsed` (a frontmatter list in another form, not read as edges) or `not-recorded` (no order recorded: INDETERMINATE, not none). In all but `slice.yaml`, eligibility assumes no recorded edges. **EC-2, wave-as-data:** wave composition + review model live in `mission.yaml` `arrangement.waves` (`{id, slices, review_model?}`, or `{id, lanes: {<lane>: [...]}}`; a slice may also name its wave in `slice.yaml` `execution.wave`, which the view reads first). `rig scope mission set <mission> --wave <id> --slices <a,b>` sets a wave's slices (adding the wave when absent, keeping its other keys), `--lane <name>` sets one lane of a lane-shaped wave, and it never writes a `slices` list beside a wave's lanes. A wave is composition, not dispatch. `rig scope slice set <slice> --owner <component>=<member>@<rig>` sets a planned owner in `slice.yaml` `sdlc.components[]` (`--clear-owner <component>` removes one): planned metadata the view shows, not a queue assignment. Each setter edits only its field, keeps comments and other keys, writes nothing on a rerun, leaves a file it can't parse untouched, and prints what the view now reads. Only when the mission has no `mission.yaml`, or it is malformed, does the view fall back to the legacy form: the newest queue row tagged `format:wave-map-v1` and `mission:<mission>` whose body carries one fenced ```json block (`{format:"wave-map-v1", mission, waves:[{id, slices, serialized_order?, review_model?}]}`) — composition only, never status labels (status derives at read time); the planning dial recorded at lock surfaces as the frontmatter field `approved-spec-dial:` beside the approve stamp. **EC-3, dispatch names the worktree:** build batons carry the exact body line `worktree_path=<path>` from dispatch onward — it is Q1's join key; batons without it join by naming only and the view marks them `fragile_join`. **Lanes:** Q1 lists each in-progress row as a lane; a row parked on `external:<what>` also appears as a waiting lane, marked `waiting: {on}`. `external:` records an outside dependency (a review, a decision, a capacity limit, a lifecycle step); it does not mean an outside party owns all the work, or that the parked seat is the slice's builder. The views show it as a waiting row (the seat, the blocker, a link to the row), not as the slice's assignment. It yields to an in-progress lane on the same slice, and it is not counted in `lanes_live`, so `q1_lanes` can be longer than `lanes_live`. Rows parked on a qitem, a human seat, or a `fold:`/`auth:` gate are not lanes. Existing batons are never rewritten. |
| **RELEASE** | The release ceremony conventions (publication identity, honest release notes) and the CAPABILITY-DELTA LIFECYCLE LAW: each release's delta is authored at the fence and bound to the exact candidate, then reconciled to the published cut. Expiry requires both the canon header naming the absorbed delta and a distinct successor delta existing; a draft header alone is insufficient. Verify the actual boundary event and stop citing an expired delta. Full statement: `release-boundary.md` §6. |
| **BOUNDARY** | **The release boundary** — housekeeping run once per fence so the next release starts clean: seats reset or re-primed per their continuity needs, memory distilled (keep what changed a decision recently), every queue swept by destination and dispositioned, substrate torn down, boards frozen as records, a clean-box baseline captured. A checklist of judgment guides, not gates. Full reference: `release-boundary.md`. |

> Full reference documents for each component (graduated 2026-08-28): the
> product-management pass — `product-management-pass.md` · the
> planning dial — `planning-dial.md` · the product-journey component catalog —
> `product-journey-sdlc.md` · the wave model — `wave-sdlc.md` · the release
> boundary (including the capability-delta lifecycle law) — `release-boundary.md` ·
> the mission install — `mission-install.md`. The
> summaries above remain the one-glance description; this document remains the SSOT
> pointer for the whole menu.

Mission and slice YAML may select component IDs from
`product-journey-sdlc.md` and record explicit edges between them. That YAML is
an address map and execution dashboard prototype, not an enforcement engine.
If it is absent, Part A remains the complete default; agents do not invent a
composition merely to make one exist.

# PART A — THE SIMPLE SDLC (applies always)

## A1. The flow in one pass

```
intent (what is this for, what does done look like)
      → build it
      → test it with your own eyes
      → record honestly what you verified, and what you did NOT
      → hand off (rig queue handoff) or stop
```

Verify the whole outcome at completion, not through a review chain per increment.
For a tiny change the builder may hold this check. Independent QA/review runs only
when selected by the project/mission/slice composition or an explicit owner
assignment; for a wave, at its authored boundary. Available roles never add gates.
The authority lookup is `product-journey-sdlc.md#resolve-the-selected-path`.
Bring work with evidence that its promised user outcome actually works.

The builder carries the whole goal. Whoever assigns the work gives the builder
the goal, what good looks like and the context it needs, and the builder takes
it end to end. When QA is selected, its loop stays inside that same assignment:
QA finds a problem, fixes it or hands it back to the builder, and tests again,
until the work does what it should. A fix inside the loop is not a new approval
round; review, when selected, reads the result at the end of the loop. A5 gives
a starting point for sizing those checks to the work's risk.

For a release mission, `mission.yaml` also names the Git strategy before build
work starts: the branch/ref that is cumulative integration truth
(`arrangement.source.integration_ref`, the ref `rig view show execution` tests
a candidate's folding against; `main` when unset), its base, and when that
truth is reconciled to main. Continuous integration to main and a
release-line fold followed by one explicit merge are both valid; leaving the
choice implicit is not.

A candidate that merges by squash or rebase is never an ancestor of that ref, so
ancestry alone cannot read it as merged. A `merged:<pr-number>` tag on a queue row
bound to the slice (the `slice:` tag, like `candidate:`) is a recorded report of a
merge, not a verified one: `rig view show execution` shows it on the "merged" rung
(`folded`) as `merge_report` (`pr`, `row`, `recorded_at`, `linked`) and in the basis
text, and `recorded_at` is when the row recorded the merge, not when it happened.
A report never changes the merged answer by itself: without a candidate, with an
unresolvable candidate, with an unusable declared integration ref or with no
repository context, the answer, next-up and dependent slices stay as ancestry gives
them. A row that carries a `merged:` tag is a report, not a build, so it never picks
which commit counts as built: that stays the newest `candidate:<sha>` tag on a row
without a `merged:` tag. A report is `linked: true` when its own row's `candidate:<sha>`
resolves, through the repository context, to that built commit, and `linked: false`
otherwise (no candidate on the row, or a different commit). The answer changes only
for a linked report when ancestry answered false (not an ancestor): then the rung
reads merged and the basis says so. A linked report never turns an answer ancestry
could not give into merged. The report never changes which commit counts as built
or reviewed.

**The heavier flow — proof contracts, plan-lock, C1 drops, proof-lock — is PART B and is not in
force unless assigned.**

## A2. Slice artifact conventions (what the UI projects)

Each slice directory carries:

- **`SPEC.md`** — the one authored node file. Its frontmatter carries
  `intent:` and may carry `depends_on:` as a list of sibling work-node IDs;
  `depends_on` orders siblings and is never followed by the path-only context
  trace. The body opens with `## Intent`, then the three sections Studio's
  Work reads (the plan and proof shape, below):
  - **`## Intent`** — the recorded intent, verbatim. The UI projects this
    text as the INTENT section.
  - **`## Requirements`** — one bullet per promise, numbered and carrying its
    check: `- R1. <the promise>. Observable: <what someone could see or run>.`
    This is the human operator's first structured catchpoint; approval starts
    here, and each R pairs with its `## R<n>` section in PROOF.md.
  - **`## Out of scope`** — what the slice deliberately doesn't do.
  - **`## Plan basis`** — `- Record: <where the plan comes from>` and
    `- Applies to: <what of it this slice covers>`.
  - An older slice's `## Mini-requirements` (a numbered list) and
    `## Proof contract` (a checkbox list, B1) still read in the scope audit,
    `rig proof` and the review composer; new slices use the R list.
- **`PROGRESS.md`** — the slice's current delivery state and retained outcome
  log. Record material changes with links to proof; historical checkboxes are
  testimony, not current acceptance authority. For a selected proof policy,
  `rig proof show <mission>/slices/<slice>` derives current readiness from the proof contract
  and attributed judgments. In-process steps stay in the working agent's
  own todo tool.
- **`PROOF.md`** — the retained proof summary, explicitly paired to the
  `SPEC.md` proof contract.
- **`proof/`** — the proof-artifact directory. Curated canonical evidence
  lands here via `rig proof` with valid C1 headers (B3).

Legacy `README.md`, `IMPLEMENTATION-PRD.md`, and pre-convention trees remain
readable indefinitely. New scaffolds do not create or mirror them, and repair
is additive: it never deletes, renames, or rewrites legacy bytes.

A slice's frontmatter carries `stage:` (`wip`, `provisional`, `established`,
`canonical`, or the exits `superseded` and `retired`) and `verified:`
(`<date> against <source>`). Set them with `rig scope slice stage <slice> <stage>`
and `rig scope slice verified <slice> --against <source>`; no approval stamp
changes either. `rig scope` reads an `established` or `canonical` slice whose
`verified:` is missing, has no source, names a tool-scaffolded placeholder, or is
older than 90 days as `provisional`.

A slice's frontmatter may also carry `status:`. `GET /api/slices` reports the
bucket each word falls in as the slice's `status`, and its
`?filter=all|active|done|closed|blocked` filters on that bucket:

| `status:` word | Bucket |
| --- | --- |
| `active`, `in-flight`, `ratified` | `active` |
| `draft`, `draft-pending-orch-ratification`, `placeholder` | `draft` |
| `done`, `shipped`, `promoted`, `closed` | `done` |
| `closed-wontfix`, `closed-deferred`, `closed-superseded`, `closed-stale` | `closed` |
| `blocked`, `parked-with-evidence` | `blocked` |

Words are matched ignoring case. Any other word is matched by what it contains:
`done`, `ship` or `close` makes it `done`; `block` or `park`, `blocked`; `draft`
or `pending`, `draft`. A word that matches none of these counts as `active`, so a
slice marked `complete` counts as `active`, and so does one marked a bare `wontfix`,
`deferred`, `superseded` or `stale`: only the `closed-<reason>` words that
`rig scope slice close` writes read as `closed` (a slice moved to `closed/` with one
of them used to read `done`). A slice with no `status:` counts as
`draft`.

`rig view show execution` shows the slice's own `status:` word (from its
`SPEC.md`, or a legacy `README.md`) and that word's bucket beside each slice's
ladder as `recorded_status` (`word: null` when there's none). Like the scopes
views, it never reads `PROGRESS.md`; `GET /api/slices` lets a `status:` in
`PROGRESS.md` frontmatter override the node file's. It's the team's record, not
verified, so it never turns a rung true or makes a slice next-up.
The ladder's rungs read Part B records: plan lock, `candidate:<sha>` rows, review
artifacts and an EC-3 `worktree_path=` row. On this flow they read `INDETERMINATE`
(plan lock reads `false`), and `q4_records` says once for the mission that no
build is recorded. Built means a Git commit, so work that isn't a commit never
reads built.

When the owning scope selects `proofPolicy.judges`, use `rig proof judge` to
record an attributed accept, reject or withdraw decision on a contract item,
and `rig proof show` to read derived readiness up through slice, mission and
project. The nearest slice, mission or project policy selects authorized judges.
By default an item's latest judgment from any of them decides it; with
`proofPolicy.everyJudge: true`, every listed judge's own current accept is
required, and `rig proof show` lists each judge's own latest judgment either way.
`rig proof --help` describes setup, selectors and evidence requirements. In a
multi-project workspace catalog, name the project with `--project <id>` or a
`<id>:` scope prefix (`alpha:m0/slices/01-t001`); unqualified scopes use the
daemon's selected workspace. The prefix counts only when it names a catalogued
project and no scope exists at that literal path, so a mission folder with a
colon (`alpha:trial/slices/01-t001`) still resolves as written. The scopes views
read a catalog project's readiness against the same project root, so they agree
with `rig proof show`. A catalog-project read names the project
(`project: { id, root }`) and reports its source watcher as unavailable; a
judgment carries that root and is refused (409 `project_changed`) if the
catalog has since moved the project. A
correction preserves history and unrelated judgments without editing ancestor
status checklists. An artifact can identify non-code work without a fabricated
commit. Evidence capture (`proof add`), policy acceptance, higher outcome
judgment and publication are distinct. This optional component does not select
Part B or add a mandatory review gate.

For an artifact subject, `rig proof judge --subject artifact:artifacts/page.html`
captures a SHA-256 of that whole file under the selected project root. Absolute
paths inside that root also work. The receipt's optional `subjectHash` records
the project-relative file and digest; callers do not supply it. Every
new capture leaves an explicit or inherited subject pathname with a literal `..`
segment unhashed. Evidence keeps its normal relative-path resolution; a stored
subject ref inferred from evidence uses that evidence's canonical pathname.
When a correction supplies no subject and the preceding receipt has no subject
hash, it also records no hash; an explicit subject can establish a new baseline.
Every proof read recomputes `subjectCoverage` for the item's and each judge's latest
receipt: `covered`, `changed`, `missing`, `unknown` (unreadable or recorded for a different scope), or `not-recorded`
(no baseline, including older receipts and non-file subjects). A subject outside
the project is not read. Failure to hash a subject never prevents recording a
verdict. Coverage is advisory and preserves the original verdict and readiness
rules. Whole-file evidence and subject hashes use bounded chunks; addressed
Markdown evidence still binds only its selected section, while its subject hash
describes the whole file.
A receipt recorded for a different scope reports unknown for both item and judge
coverage before its subject is read, including when no hash was recorded. Same-scope
item or policy changes retain their existing file coverage.
The same whole-file coverage applies when that subject was inferred from a
section reference: edits elsewhere in the file keep the section's acceptance
but change coverage and its readiness revision. Without a recorded subject
hash on a same-scope receipt, the earlier readiness revision basis stays unchanged.

A workflow step can opt into this advisory read beside its acceptance fields:

```yaml
acceptance:
  candidate: page-v1
  verdicts: [CLEAR]
  evidence_ref: proof/review.md
  proof_subject:
    ref: ../artifacts/page.html
    scope: ../missions/release/slices/01-build
```

Both paths are relative to the file that authors the step: the standalone
workflow file, `project.yaml` for a project profile, `mission.yaml` for mission
steps (extend, override or legacy), or `slice.yaml` for slice execution steps.
Compilation resolves each step's paths at that boundary; inherited profile
steps retain their project base when a mission extends them.
All authored acceptance contracts share the required candidate, verdicts and
evidence_ref check. The same check validates `proof_subject` when declared.
Slice contracts without `proof_subject` keep extra keys allowed; standalone,
project-profile, mission workflow and opted-in slice contracts reject them.

The instance's `scope.stepSlices` selects the slice under its recorded mission
source first; `proof_subject.scope` is only a fallback for steps without that
binding, including ordinary workflows. The subject must resolve within that
slice's owning project. A non-slice directory, missing readable proof contract,
unresolved ref, missing scope binding, unreadable ledger or invalid slice read
reports `unknown`, never a positive result or an assertion that no judgments exist.
A bound member's real directory and `slice.yaml` must still match their recorded
paths; a missing or linked manifest, or a changed location, reports unknown even
when it remains within the mission.
A bound member whose parent is not `slices` can be read with judgments it already
holds, but `rig proof judge` cannot record a new one there (`slice_required`).

The existing workflow projection response and frontier inspection add
`proofSubject` only for an opted-in step. The read reuses that slice's readiness:
it shows the newest current item judgment naming the file, its original verdict,
item readiness and current file coverage separately. It does not use a superseded
item receipt or scan other slice ledgers. A readable file without a current
matching judgment is `not-recorded`; an older matching receipt without a hash
also reports `not-recorded`. A previously hashed file that is deleted reports
`missing`. Inspection and replay refresh the view without recording a decision.
This is the selected latest judgment's coverage, not an aggregate of all judges'
coverage when `everyJudge` is enabled.
Coverage never holds advancement or changes a verdict. Existing acceptance
candidate/verdict/evidence checks remain in force, and steps without the opt-in
keep their existing behavior. No maker exclusion or reviewer-independence rule
is enforced by this read.

A judgment binds the slice's path, the item's text and the policy. A policy edit
that keeps the judging actor listed and `everyJudge` unchanged, such as adding a
judge, leaves the judgment current; removing its actor or toggling `everyJudge`
does not. A judgment recorded by an earlier release doesn't carry the
`everyJudge` it was recorded under, so any policy edit still reopens it. Moving or
renaming a slice (`rig scope slice move`, default moving `rig scope slice close`,
or by hand) reopens its judged items:
`rig proof show` reports each as `unknown`, and each needs a new judgment on its
current revision. Opt-in `rig scope slice close <slice> --in-place --reason delivered`
(or `--in-place --reason <wontfix|deferred|superseded|stale>` for non-delivery
exits) updates status in place under `<mission>/slices/<slice>` (and writes the same
status to a `status:` that the slice indexer reads in `PROGRESS.md` frontmatter).
It then reads the status back the way the slice indexer does; if the indexer does
not read the new status (for example a duplicate, nested or commented `status:`
line), it restores the files it changed and refuses with one message naming the
file. If a restore itself fails, the message keeps the mismatch, lists every failed
restore, and says the slice's files and `mission.yaml` may be partly changed, so
inspect them before closing again. It does not move the folder, so recorded judgments stay applicable while the item
text, policy and cited evidence bytes are unchanged (judgments citing files
updated by closure, such as `SPEC.md`, reconciled `PROGRESS.md` or `mission.yaml`,
reopen to `unknown`), and parent mission status is never automatically marked
delivered. `rig scope slice close` and `rig scope audit` do not evaluate proof
readiness, so check `rig proof show` for current applicability.

The project readiness that `rig proof show --project` reports counts only
missions whose `mission.yaml` carries `metadata.status: active` or
`metadata.status: release-candidate`. `rig scope mission create` writes
`metadata.status: planned`, for ordinary and release missions alike, so creating
a mission does not change the project's readiness. A `planned` mission stays
outside the rollup, even after its slices are accepted, until someone changes
its status to `active` (or `release-candidate` for a release that is ready to
judge), with `rig scope mission set <mission> --status active`. Nothing changes
the status automatically. A mission can also carry `metadata.status: complete`,
which `rig scope mission set <mission> --status complete` and
`POST /api/missions/:missionId/complete` write; a `complete` mission is outside
the rollup too. A status is a label for planning and the rollup, not proof that
the work is done: readiness is judged separately. `--status` goes through the
daemon, so the slice list shows the new word at once; with no daemon answering
it's written directly, and a running daemon can show the earlier word for up to
a minute.
Missions created before this default carry no status and are not counted either;
add the line by hand to include them. It also writes `metadata.name`, the mission's folder name, which
the project lifecycle compiler requires; a mission created without it refuses to
compile with `lifecycle_field_missing` until you add that line.

The three sections project into the UI's one review structure: a vertical
stack of **INTENT → PLAN → DELIVERED**. A slice missing a section still
renders (a missing Intent or Delivered source shows a muted "—", missing
mini-requirements show "Not compliant · mini-requirements not authored";
nothing is invented) —
but it does not carry its weight in review.

### A2.1. Missions that break down another scope

A mission can link to the mission or slice whose work it breaks down. Use
`rig scope mission create <name> --parent <dot-id>` when creating it, or
`rig scope mission parent <mission> <dot-id>` to set the link later. Use
`rig scope mission parent <mission> --clear` to remove it. The target must
resolve uniquely within the project's missions root. Cycles and unresolved
ancestors are warnings and are reported by scope audit. A mission without an
authored ID can still have a parent; reverse views show its ID as unknown. When
creating a mission with a duplicate ID and a parent, the command warns with the
existing path because references to that ID are ambiguous.
The link is `metadata.parent` in `mission.yaml`, or `parent` in the node
frontmatter for a legacy mission without a manifest. It does not change
folder layout, slice membership, or the meaning of `depends-on`.

Mission and slice show surfaces expose the link in both directions; scope
audit reports dangling links and active children of completed slices. The
refocus trace follows the logical parent to show the outcome's intent.

## A3. Honesty rails (public surfaces + cited hashes)

### Public-repo surfaces read as product engineering

Commit messages, code comments, and markdown/docs are **public-repo surfaces**: they
ship to readers who have no access to — and no interest in — how the work was
governed internally. Two rules, **forward-only** (existing history is not rewritten
for these):

- **No verbatim internal quotes**, and especially not emotional or frustrated ones.
  Quote the *technical content* of a decision, never the person or the mood in which
  it was made.
- **No governance framing.** Write what the change does and why it is correct on its
  own terms — not who ruled it, who approved it, or which internal gate it passed.
  "The guard fires at lock because a placeholder would otherwise satisfy the join"
  is product engineering. "X ruled this at the Y gate" is internal governance leaking
  into a public artifact.

The test: a reader outside the project should be able to act on the text without
knowing any internal role, seat, or process name. This is the same principle applied
to attribution and tone rather than to vocabulary.
### A cited hash STATES WHAT IT COVERS

A hash offered as evidence is only checkable if the reader knows what bytes it
was taken over. **State the coverage with the hash**, in one of two forms:

- **whole-file** — and say so, including whether a **trailing newline** is
  inside the hashed bytes; or
- **file + an exact span definition** — the span is *part of the definition*,
  not a hint about where to look.

Two honest people can hash the same artifact and get different digests without
either being wrong (for example, one over the frontmatter block and one over
the whole file). Coverage is what makes a cited hash verifiable rather than
merely impressive.

**Use path + anchor as the authority and a whole-file hash only to date the
citation.** The address survives legitimate content changes; the digest does not.

## A4. When implementation finds the intent rested on something that does not exist

A slice's intent can only be honoured to the extent its assumptions hold. Sometimes implementation
discovers that a LOCKED intent depends on functionality that **is not there** — not a missing
detail, a missing capability.

**The honest response is to revise the ambition DOWN to what reality supports, and name the missing
functionality as its own work.** Mark the slice **PARTIAL**, and write one document that tells a
downstream reader the accurate story:

1. what the intent asked for (quote the locked text)
2. what actually shipped, and how it was verified BY EFFECT
3. **what did not ship and precisely why** — name each missing capability, at source, with the file
   and line that proves it is absent
4. what the delivery does NOT cover, stated plainly — a scenario or feature that overstates its
   coverage is worse than one that does not exist
5. **follow-on slices scoped from what you know NOW**, including which release you think they belong
   in — the agents holding the context at discovery time are the most knowledgeable readers that
   problem will ever have, and a downstream planner should not have to rediscover any of it

**What is NOT acceptable:** silently narrowing the claim; quietly expanding the slice to build the
missing capability; or declaring victory on a reduced surface while still using the original slice's
name. **Building the missing pieces inside the slice IS the scope creep.** Discovering them and
routing them is the slice working correctly — and a slice that reveals a real product gap has
produced something more valuable than the feature it set out to deliver.

Do not over-engineer this. The entire goal is an accurate story for whoever reads it next.

## A5. The elastic middle (proportionality — no minted ceremony)

The SDLC has exactly three fixed capture points: **intent** → a
**proportional structured requirement** → **proof**. Everything between is
elastic. For a small slice (a bug fix, a research note), the
mini-requirements may BE the whole specification — the convention sections must be
present so the slice projects, but their contents scale to the work. Gates
are losslessness checks on the decompression from intent to delivery, not
paperwork. Scaffolding emits the sections; it must never mint ceremony.

**Size the checks to the risk.** Risk is what a mistake would cost and how
hard it would be to undo. Whoever assigns the work, or chooses its checks, can
start here; it is a starting point, not a gate:

- **Low risk:** tests green, then merge.
- **Medium risk:** one review from someone outside the pod that built the work,
  plus a walk-through of the real user path on a test environment.
- **High risk:** review, plus QA on the exact commit being shipped.

Checks that a project, mission or slice has selected for itself still apply
(`product-journey-sdlc.md#resolve-the-selected-path`). This guide doesn't
change who may publish or what the work's owner decides, high risk doesn't
select Part B, and following it doesn't require running the task as a workflow.

## A6. The audit (advisory, fail-open — always)

`rig scope audit --mission <name>` (and the advisory `sdlc_convention_sections`
row in `rig workspace doctor`) checks these conventions: the section headings
present, the proof contract well-formed, `proof/` artifacts carrying valid C1
headers, UI slices referencing a mockup. Convention findings are low or info
severity, except an invalid C1 header on a `proof/` artifact, which is medium.
All of them **record and advise — they never block a write path and never
change the exit code**. (`rig scope audit` exits 1 only on high-severity
structural findings, such as a missing `PROGRESS.md` or id.) Unknown is
reported as unknown, not failure.

**Stuck work at a refocus.** When an orchestrator refocuses on a mission (after
compaction, say, or when the work crosses a major boundary), it reads what
already exists: that mission's `rig scope audit --mission <name>` results, and
the stuck-work tasks OpenRig has already raised about its work (the stuck-work
sweep's findings, and a workflow's `stuck_overdue` exceptions). For each item
that still matters, it acts once, on the route the work already has: it
resolves the item, or hands it to whoever should act. A sweep finding is a task
that points at the stuck work, not a second assignment of it: act on the stuck
work rather than opening another task for it.

## A7. Where the knowledge lives (the four pointers)

- **This document** — the SSOT.
- **Scaffold**: `rig scope slice create` emits `SPEC.md` + `slice.yaml` +
  `PROGRESS.md` + `PROOF.md` + `proof/` for every template kind (and registers
  the slice in `mission.yaml` when that manifest exists; legacy missions
  without one remain supported). The folder is `<NN>-<slug>`, NN being the
  mission's next slice number; a name given in that shape (`01-build-cli`) is
  read as number and slug, so the folder is never numbered twice, and an advisory
  says when the number it asked for wasn't the one assigned.
  `rig scope mission create` emits an
  intent-bearing `SPEC.md` + `mission.yaml` + `PROGRESS.md` + `NOTES.md` +
  `slices/` (plus `CAPABILITY-DELTA-v<version>.md` for a `release-X.Y.Z`
  mission). Core emits only this
  mode-neutral shape; mode plugins add richer material through the extension
  seam rather than teaching core a mode.
- **Skill**: `mission-slice-sop` teaches **Part A**, the light default. **Part B**
  is defined below and applies only when assigned — never self-selected.
- **Bootstrap**: the shipped `pm` rig culture points its seats at the skill
  and this document. The default `openrig-start.md` overlay carries one light
  pointer, under `## Continuing work`: record continuing work as a mission and
  slices with `rig scope`, follow the `mission-slice-sop` skill, and start with
  the light default of one mission and one slice. It carries nothing of the
  heavy flow: no plan-lock steps and no routing to other skills.

# PART B — THE RIGOROUS OVERLAY (assigned only)

> **ENTRY CONDITION:** everything below applies **only** when the human operator — or an orchestrator
> explicitly relaying that decision — has assigned the heavy path to a **named** piece of work.
> If you arrived here without an assignment, stop and use Part A.
>
> **Rails:** the locks are **two, and only two**. Nothing here authorizes a second gate round on
> the same work, a gate on documentation / comments / tests / fixtures, or asking a peer to gate
> what you can verify with your own eyes. **Cut rounds, never checks.** The tier is **re-chosen**
> when the surface changes.

## B0. The assigned flow in one pass

```
intent → mini-requirements + proof contract → (UI slices: mockups)
      → plan-lock (rig scope slice approve --scope spec)
      → build the LOCKED set
      → QA: mockup ↔ delivered VISUAL compare
      → proof drops (rig proof add <slice> …)
      → proof-lock (rig scope slice approve --scope delivery)
```

## B0. Requirements and PROOF.md (the shape Studio reads)

SPEC.md's `## Requirements` is the plan's list of promises; PROOF.md answers
each one under its own heading. Studio's Work counts "N of M proven" from
these. It doesn't count the older lists: an older numbered list shows as
written, under "Requirements aren't numbered yet".

```markdown
## Requirements

- R1. A new visitor can book a class. Observable: booking the 9:00 class shows it under My bookings.
- R2. A booking can be cancelled up to an hour before. Observable: cancelling frees the place for the next visitor.
```

```markdown
## R1
Verdict: Proven
Evidence:
- proof/booking-confirmed.png
How: A new visitor booked the 9:00 class and saw it under My bookings; checked on a phone-width window only.

## R2
Verdict: Changed
Change:
  kind: what
  was: A booking can be cancelled up to an hour before.
  to: A booking can be cancelled up to two hours before.
  why: The studio needs the time to offer the place.
  agreed: decision-20270115-1000-cancel-window
Now: Not yet
Evidence:
How: Not tested yet.

## Result

Visitors can book classes; cancelling is next.
```

- Headings are exactly `## R<n>`, nothing after the number. `Verdict:` is
  `Proven`, `Not yet`, `Changed` or `Dropped`.
- An R keeps its number when its wording changes: `Verdict: Changed` with a
  `Change:` block (`kind: what` needs `agreed:`; `kind: how`, an
  implementation choice, needs only `why:`) and `Now: Proven | Not yet`. The
  new wording goes into SPEC.md's R as well.
- A dropped R is `Verdict: Dropped` with a `Change:` block holding `why:` and
  `agreed:`; outside the block they aren't read, and Work shows the R as Not
  known.
- `Evidence:` lines are relative paths under `proof/`, URLs or work items.
  `rig proof add <slice> … --evidences R1` records an artifact against an R.
- A new slice's scaffold writes these sections with their guidance and an
  example R1 inside comments, which neither the audit nor Studio reads: Work
  shows a plan not yet written, with no sample words.

## B1. The older proof contract format

`## Proof contract` is a markdown checkbox list; each item is one promised
deliverable, written as an observable outcome:

```markdown
## Proof contract

- [ ] The consolidated `rig ps` default renders all rigs with a rollup footer — captured.
- [ ] UI: the slice review tab renders the three-section stack — screenshot vs the locked mockup.
```

- Each item is joined (by item text or 1-based index) to the proof artifacts
  that evidence it — that pairing is what the DELIVERED section renders, so
  the human never hunts through dozens of artifacts to find which one proves
  what.
- **UI deliverables carry a planned mockup** (`plannedRef`, written as an
  inline image on the checkbox line, e.g. `- [ ] … ![mockup](mockups/review.png)`): the planning
  agent produces the mockup and attaches it to the locked set. A UI slice
  with no mockup in its locked set is an incomplete plan. Non-UI slices
  (backend, skills, markdown) have no mockup and no `plannedRef` — that is
  not a gap and not a gate.
- A deliverable QA did not actually verify shows as `unverified`/`missing`
  in the UI — visible, never hard-blocking.

## B2. The two locks (shipped verb — not new machinery)

Two deliberate stamps, both written by the SAME shipped verb
(`rig scope slice approve`, one daemon-side write path: frontmatter stamp +
append-only audit row land together):

- **Plan-lock:** `rig scope slice approve <slice> --scope spec` — "the spec
  matches my intent; THIS artifact set is what gets built." Pins `SPEC.md`
  (and planned mockups, when present) out of everything else in the folder.
  `--locked-artifacts "SPEC.md,…"` names the set explicitly instead; a
  plan-lock on an unedited scaffold `SPEC.md` with nothing else to pin refuses.
- **Proof-lock:** `rig scope slice approve <slice> --scope delivery`
  (the default scope) — the terminal "this is done" sign-off. (It does not
  render the frozen export; the approve result reports `freezeFired: false`.)

Approval is freeze/sign-off — **never** proven-green. Proven-green requires a
recorded verdict (a C1 proof artifact, B3); presence of an approval stamp does
not assert the work was proven. `--on-behalf-of` records delegation honestly
(the actor stays the real invoking session). A second approve of the same
scope refuses; `--re-approve --reason "<why>"` supersedes the stamp and keeps
the prior one in the audit log.

## B3. Proof drops and the C1 header (closed sets)

Proof artifacts land in `proof/` via the shipped verb:

```bash
rig proof add <slice> \
  --artifact-type qa \
  --verdict PASS \
  --candidate-sha <the-proven-tip> \
  --money-evidence "one line of money evidence" \
  --file <artifact.md> \
  --evidences "1,3" \
  --media "walk.webm,panel.png" \
  --self-check "I looked at the captures; they show the claim"
```

The C1 header's five required fields: `slice`, `candidate_sha`,
`artifact_type`, `verdict`, `money_evidence`. Two **ratified closed sets**
(extending either is a convention change, not a local edit):

- `artifact_type`: `guard | qa | rev1-r1 | rev1-r2 | adjudication`
- `verdict`: `CLEAR | BLOCKING | CONCERNING | PASS | NOT-CLEAR`

`candidate_sha` is the join key: the proven candidate tip this artifact
judges. `--evidences` names which proof-contract deliverable(s) the drop
covers (item text or 1-based index) — that reference populates the
planned↔delivered pairing. `--self-check` is the agent's recorded assertion
that it LOOKED at the evidence. `--media` names the curated media files
(relative to the slice's `proof/` dir — co-located, never absolute) this
drop stands behind; the composer projects them into the DELIVERED items'
proof set. Validation happens at drop time; the audit
(A6) backstops artifacts that arrived by other paths. **Hand-placing files
in `proof/` without a drop is the anti-pattern**: media alone pairs with
nothing, so a deliverable with no covering proof artifact (one whose
`evidences` names it) shows as `missing` in the DELIVERED view, or as current
acceptance absent under a selected proof policy — always attach media via
`--media` on a drop.

## B4. Role contracts (what makes the structure self-enforcing)

- **Planning agent:** authors intent verbatim, the mini-requirements, and the
  `## Proof contract` (each UI deliverable with its mockup `plannedRef`);
  produces the mockups; locks the plan (`--scope spec`).
- **Build agent:** builds against the LOCKED set only; looks at the mockups,
  not just the spec text.
- **QA agent (owns the compare):** for each deliverable — load the locked
  `plannedRef`, produce the real artifact in a test/demo environment,
  **visually compare**, record the verdict + note via a proof drop, and
  **curate** the canonical proof set. On mismatch beyond minutiae: fix and
  have another agent review, or kick back with the reason — never escalate a
  raw mismatch to the human. A proof drop with no recorded comparison leaves
  the deliverable `unverified` — visibly.

**Curation rule:** the primary proof set is the curated canonical "this is
what it looks like now" evidence the agent stands behind — bounded, mapped
1:1 (or few:1) to deliverables. The fix-loop's full artifact history stays in
`proof/`, one drill-in down, NEVER in the primary view. The anti-pattern:
an append-only pile where the human can't tell final from superseded.

## Scratch-daemon hermeticity: the DB a scratch daemon opens is the one you named

A scratch daemon launch **strips the inherited environment's `OPENRIG_DB` and names an explicit
scratch DB path under the scratch `OPENRIG_HOME`** — both halves, every launch:

```bash
env -u OPENRIG_DB \
  OPENRIG_HOME="$SCRATCH_HOME" \
  OPENRIG_DB="$SCRATCH_HOME/openrig.sqlite" \
  node <daemon entry> …
```

An inherited fleet DB reaching a scratch daemon is a **harness defect regardless of outcome** —
the scratch context read or wrote state it never owned, and whether anything visibly broke is
luck, not hermeticity.

**The discriminator that keeps this rule honest:** an explicit `OPENRIG_DB` still WINS by design
(`daemon-db-path.ts`) — deliberate split-path configuration remains legitimate and
untouched. This rule governs **inheritance into scratch contexts**, where nobody
decided anything: strip what you did not choose, then choose.
