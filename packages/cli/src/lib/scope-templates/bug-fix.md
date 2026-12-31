---
id: {{id}}
slice: {{slice_number}}-{{slug}}
mission: {{mission}}
status: placeholder
stage: wip
verified: {{created_date}} against scaffold (rig scope create)
created: {{created_date}}
intent: {{intent_yaml}}
depends_on: {{depends_on}}
---

# Slice {{slice_number}} — {{title}}

## Intent

{{intent}}

## Requirements

<!-- One bullet per promise, numbered R1, R2, …: `- R1. <the promise>. Observable: <the check>.` Keep an R's number when its
     wording changes (record the change in PROOF.md). Studio's Work reads this list: it counts each R against PROOF.md's `## R<n>`.
     Pair each R with its proof via `rig proof add … --evidences R1` (media attached with `--media`).
     For example: - R1. The fix, as what the person sees now. For a bug fix this may BE the whole plan. Observable: the repro no longer reproduces, or a test pins it. -->

## Out of scope

<!-- - What this slice deliberately doesn't do. -->

## Plan basis

<!-- - Record: where the plan comes from: the ask, a decision or a plan document, as a link, a file path or a work item
     - Applies to: what of it this slice covers -->

## Repro

[Steps to reproduce]

## Expected

[Expected behavior]

## Actual

[Actual behavior]

## Impact

[Who is affected; severity]

## Fix proposal

[Optional: thinking on the fix]

---

> **How you work this slice (SOP):** conventions SSOT: `docs/reference/sdlc-conventions.md` (installed: `$OPENRIG_HOME/reference/sdlc-conventions.md`) — read its COMPONENT MENU first: your mission chooses the build path (the simple default flow · the wave model · the assigned rigorous overlay) and the planning rigor (the P0–P4 dial); do not assume the heavy flow unless your mission or dispatch assigns it. Full flow for the default path: the `mission-slice-sop` skill. The floor on every path: track on PROGRESS.md; evidence lands via `rig proof add` (never hand-placed); a slice is **not done** until its promised outcomes have evidence; verify with `rig scope audit`.
