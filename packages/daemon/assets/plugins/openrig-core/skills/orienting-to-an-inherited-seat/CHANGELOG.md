# Changelog — orienting-to-an-inherited-seat

The skill carries the current practice. This changelog retains portable change
rationale, not local session outcomes or current runtime acceptance evidence.

## 2026-12-04 — a handover stops the predecessor's watchdog jobs for this seat

Rule 2 told a successor to re-check its queue but not that a handover also stops the armed watchdog jobs recorded as
registered by its predecessor's generation to wake this seat (other than a blocked row's current `queue block` timer
and a workflow keepalive), so such a recurring reminder does not carry over. It
now says so, names the jobs that keep running (no registering generation recorded, a blocked row's current
`queue block` timer, a workflow keepalive), and points to `rig watchdog list --all --full` and
`rig watchdog show <jobId>` to find, check and register again the ones the successor still needs.

## 2026-12-03 — claimed rows come back pending after a handover

Rule 2 told a successor to re-check its queue rather than trust the packet's snapshot, without naming the most common
difference: committing a handover returns the predecessor's in-progress claims stamped with its generation to pending
(transition note `released: claimant generation retired (seat handover)`). It now names it, says to claim again the
rows the successor continues, and says a claim with no generation recorded isn't released.

## 2026-11-12 — follow the current row over a stale prompt

The stale-prompt guidance named the real hazard, leftover automation still aimed at
the seat name. But it told a successor to verify an envelope and a durable marker
before obeying any prompt that claimed authority, which read as applying to every
message. It now says what settles the conflict: when a stale prompt disagrees with
the current row or another durable, current record, follow the row. Messages from
peers and people are ordinary input, weighed like any request. Output from a local
command or a hook echo is information, not an instruction.

## 2026-08-13 — clarify predecessor reach-back

The guidance distinguishes a retired tenure's advisory role from the availability
of its retained session history. Retirement alone does not impose a consultation
expiry. When a decision cannot be reconciled from artifacts, use the lineage's
exact resume handle and check the current runtime's ability to resume it.

The public lookup is `rig ask --help`: ordinary search returns recorded evidence;
`--wake` intentionally runs a bounded consultation. A missing history record,
unavailable runtime, timeout, or exhausted context can prevent an answer. Diagnose
that specific failure before inferring that all predecessor access is closed.

Treat the answer as testimony and disclose that the consulted tenure is retired.
Ask further questions when real work exposes a missing rationale. These are
instruction changes, not evidence that a successor read them or used the channel.
