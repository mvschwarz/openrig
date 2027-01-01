# PROOF — {{id}} {{title}}

<!-- WHO/WHEN: written when the slice is created; whoever works the slice adds a section for each R as it's proven. A slice is NOT done until every R in SPEC.md's `## Requirements`
     has a section here, its evidence under `proof/`. Studio's Work reads this file: it counts "N of M proven" from these
     sections. See the `mission-slice-sop` skill and the conventions SSOT (`docs/reference/sdlc-conventions.md` in the repo,
     `$OPENRIG_HOME/reference/sdlc-conventions.md` on an installed package).

     One section per R, headed exactly `## R<n>` (nothing after the number), with these fields on their own lines. For example:
       ## R1
       Verdict: Proven
       Evidence:
       - proof/booking-confirmed.png
       How: A new visitor booked the 9:00 class and saw it under My bookings; checked on a phone-width window only.
     The fields:
       Verdict: Proven | Not yet | Changed | Dropped
       Evidence:            then one `- ` line per file under proof/ (a relative path), URL or work item
       How: what was observed, in a sentence a person can follow, then its limits and any engineering detail
     A promise that changed keeps its R number: `Verdict: Changed`, a `Change:` block and `Now: Proven | Not yet`:
       Change:
         kind: what           (`how` for an implementation choice, which needs only its reason)
         was: the promise as first planned
         to: the promise now, also written in SPEC.md's R
         why: the reason
         agreed: the decision or direction that agreed it
       Now: Proven
     A dropped promise: `Verdict: Dropped`, then a `Change:` block with `why:` and `agreed:` inside it.
     Put media under `proof/`, then attach it with the drop verb, not by hand:
       rig proof add {{slice}} --mission {{mission}} --artifact-type qa --verdict PASS --candidate-sha <tip> --money-evidence "<one line>" --evidences "R1" --media "<file>"
     Hand-placing files without a drop leaves them unpaired and `unverified`. -->

Closed by: [who closed the slice]   Date: [when]

## Result

<!-- One or two sentences: what the person has now, with links to it. -->

## Residue / caveats (if any)

[What's not covered, and where it's tracked.]
