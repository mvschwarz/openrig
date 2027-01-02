# Managed seat scaling (idle-seat reaping)

The daemon can reclaim the memory of a seat that has been provably idle for hours.
Part 1 of [mvschwarz/openrig#2829](https://github.com/mvschwarz/openrig/issues/2829)
stops the runner while keeping its tmux pane and conversation. The seat is then on
standby, and any of these resumes that exact conversation in the same pane: new queued
work for it, a `rig send` to that one seat (the message is kept and typed once the seat
runs; a fan-out send, keys and a submit-only send keep their usual handling), a watchdog
reminder for it, or `rig launch` of that seat. A person's `rig seat stop` or `rig down`
keeps the seat off; queued work, a send or a reminder doesn't undo either command.
Reaping remains disabled by default. Part 2's idle-stop policy changes are not
shipped here; the eligibility and configuration below still apply.

The reaper is conservative by construction: it reaps only when every predicate
below holds continuously for the whole threshold, and any doubt (unknown
activity, a failed probe, an unlucky git read) resets the clock and defers.

## Eligibility

A seat is reap-eligible only when **all** of these hold on every tick for
`idle_threshold_minutes` (default 240, i.e. hours not minutes). A single break
resets that seat's idle clock.

| Guard | Source | Effect when it does not hold |
| --- | --- | --- |
| Proven idle at prompt | `SeatActivityService.getSeatStateBySession`; the honest values are `working`, `idle-at-prompt`, `unknown` | `working` resets the clock; **`unknown` also resets** — unknown is never treated as idle |
| No pending input | the same arbitrated state, `needsInput.count === 0` | reset |
| No background work | the same state, `backgroundWork` empty | reset |
| Empty inbox | no `queue_items` in `pending`, `blocked` or `in-progress` addressed to the seat | skip this seat, decision `pending-work` |
| Not a claimed session | the latest session's `origin` is `launched` | skip (adopted sessions are never stopped by the reaper) |
| Not restore-pending | `startup_status` is `ready`; `restoreOutcome` is not `awaiting-decision` | skip |
| Resumes its conversation | the seat's `restore_policy` (else its latest session's) is `resume_if_possible`, the default | skip (a `relaunch_fresh` or `checkpoint_only` seat is never stopped by the reaper) |
| Running agent seat | node kind `agent`, runtime not `terminal`, lifecycle state `running`, not a seat-pool agent | skip permanently |
| Rig opted in, not protected | `opt_in_rigs` includes the rig; `protected_rigs` does not; `coordination` is always protected | skip permanently |
| Clean workspace | for the rig's declared repositories or knowledge path and each seat's own working directory: `git status --porcelain` empty **and** no commits ahead of the upstream | a dirty or unreadable declared path defers the rig; a seat's own path defers that seat |

Two more checks run on each pass, not across the threshold:

- **Empty input box.** On a runtime whose input box OpenRig can read (Claude Code and Codex), the box must read
  positively empty before the resume capture, again just before the stop, and again before each stop effect. Text (a
  person's draft) or a box that can't be read keeps the seat up, whatever its typing protection, with decision
  `input-not-empty`; it's read again on the next pass. Other runtimes have no input-box check yet.
- **The seat's guard allows it.** Each pass runs under the seat's lifecycle lease. If the seat's typing protection or
  draft-aware lifecycle refuses it, or the guard's target changed or can't be read, the seat stays up with decision
  `guard-holds`, and its idle time starts over. That is a refusal, not a failed pass, so it never counts toward the
  breaker.

The rig's declared repositories and knowledge path are shared guards: one dirty
or unreadable declared path holds back every seat in that rig. A seat's own working directory
guards that seat alone. Untracked files count as dirty, and a seat whose
worktree holds uncommitted or unpushed work stays up.

The idle clock is durable but deliberately fragile across doubt: it is stored per
seat in the `seat_reap_state` table, and a daemon restart, a missed sampling
window, an activity-sequence change, or a failed probe for that seat clears it.
Clocks reset in the safe direction; they are never carried across a restart.

## Reap protocol

For each eligible seat, after the threshold elapses:

1. **Capture first.** The daemon re-derives the seat's resume token through the
   runner's existing `get_state` path and writes a `seat.reaped` event with
   `phase: "capture"` and the full eligibility snapshot. If capture cannot be
   persisted or does not produce a token that agrees with the recorded session
   pointer, nothing is stopped.
2. **Checked stop.** `stopPrecondition` is read and its `expected` tuple is
   carried unchanged into the checked stop with operator `daemon:seat-reaper` and
   reason `idle_reap`. Standby is recorded only after the selected runner is gone
   and the original pane is verified dead. On `stop_uncertain` the
   pass ends at once, the seat is marked `attention_required`, and the seat is
   never retried blind.
3. **Receipt.** A second `seat.reaped` event with `phase: "effect"` records the
   stop result, its `stopPhase`, and whether the reap consumed the breaker
   budget.

The session record, conversation, pane and scrollback, state directory and
workspace survive. `rig seat status` and `rig ps --nodes` distinguish standby from
an explicit stop. Standby does not degrade an otherwise running rig. A rig with
only standby seats reports zero running seats, but queued work, a send to the seat, a reminder or `rig launch` can
still resume one.

## Configuration

Keys live in the daemon user-settings store and in the CLI config store (both
lists carry the same seven keys):

| Key | Default | Meaning |
| --- | --- | --- |
| `policies.seat_scale.enabled` | `false` | Master kill switch. While it is `false`, no seat is examined and no clock is kept. |
| `policies.seat_scale.observe` | `true` | OBSERVE mode: log `decision: "would-reap-observe"` and stop nothing. |
| `policies.seat_scale.idle_threshold_minutes` | `240` | How long every predicate must hold before a reap (60–525600). |
| `policies.seat_scale.max_reaps_per_24h` | `12` | Rolling-24h cap on idle-reaping stops that consumed effect (complete or partial) (1–10000). An `on_demand` seat's sleep after its work doesn't count. |
| `policies.seat_scale.on_demand_quiet_seconds` | `120` | How long an `on_demand` seat waits, idle with no pending or in-progress work, before it sleeps (30–86400). It replaces the idle threshold for those seats only; see [rig-spec.md, On-demand seats](rig-spec.md#on-demand-seats). |
| `policies.seat_scale.protected_rigs` | `["coordination"]` | Rigs that are never reaped. `coordination` is always protected. |
| `policies.seat_scale.opt_in_rigs` | `[]` | Rigs whose idle seats the reaper may reap. Empty means no idle reaping; `on_demand` seats sleep after their work without it. |

A fresh install is unchanged: `enabled` is off, so the reaper performs no probe and
writes no state. A rig's idle seats are only reaped once it is named in `opt_in_rigs` **and**
`enabled` is on (an `on_demand` seat needs only `enabled`; see rig-spec.md, On-demand seats), and a seat is only stopped
once `observe` is off as well: with
`observe` on, the default, the reaper only logs `would-reap-observe`.

## Receipts

Every pass writes to the append-only `events` table as `seat.reaped`:

| `phase` | When | Notable fields |
| --- | --- | --- |
| `decision` | a seat was considered but not reaped, or observe mode would reap | `decision`, plus the idle/threshold minutes and the eligibility snapshot when eligible |
| `capture` | the resume snapshot was persisted, immediately before any stop | `sessionId`, `resumeToken`, `resumeType` |
| `effect` | a checked stop was attempted | `result`, `stopPhase`, `budgetConsumed`, `attentionRequired` |
| `terminal` | the reaper self-terminated | `decision`: `failed-passes` or `stop_uncertain`; older ledgers may also hold `reap-cap` |

Decision values are `would-reap-observe`, `pending-work`, `dirty-workspace`,
`defer-probe-failed`, `ineligible`, `post-compact-stage-owed`, `input-not-empty` (the input box has text or
couldn't be read), `guard-holds` (the seat's typing protection or guard refused the stop), `activity-moved` (the seat
started working again as the stop began, so it was refused before any signal), `pane-option-unrestored` (the stop was
refused before any signal, but the pane's `remain-on-exit` option couldn't be confirmed as put back), and `reap-cap`
when the rolling limit first pauses reaping. For an awake `on_demand` seat, `rig seat status` shows the latest of
these as "Not asleep now" in plain words. The same `events` ledger that records `session.stopped` carries
the receipts; no separate notification is sent per seat in this slice.

## Circuit breaker and escalation

- After `max_reaps_per_24h` stops that consumed effect in the rolling 24 hours,
  the reaper pauses further stops and records a `decision` receipt with `reap-cap`.
  A partial effect consumes budget, but ends the pass with `stop_uncertain`
  before any cap-pause receipt. Reaping resumes when earlier effects
  leave that window, if still enabled and not stopped for another reason. The
  idle clock starts fresh; time spent paused does not make a seat reapable.
- Three consecutive failed passes (such as a shared workspace probe or stop
  failure) self-disable with a `failed-passes` terminal receipt. A seat-only
  workspace probe failure defers that seat but does not count as a failed pass.
- A `stop_uncertain` result, a stop with a partial effect, or an error after the
  stop was tried ends the pass immediately with a `stop_uncertain` terminal
  receipt and marks that seat `attention_required`.

Self-termination for `failed-passes` or `stop_uncertain` is a safety stop, not a crash. To restore reaping after an
operator has investigated, clear the control row in the daemon database
**while the daemon is down**, then start the daemon again — the terminal
reason is read once per pass and latches an in-memory `ended` flag that the
daemon caches until restart:

```sql
UPDATE seat_reaper_control SET terminal_reason = NULL WHERE singleton = 1;
```

Clearing the row alone does not restore reaping: the running daemon keeps
its `ended` flag and ignores `start()` after self-termination. There is no
CLI verb for this in this slice; the breaker reset is a deliberate operator
action.

## Rollout and recovery

1. Turn the feature on for a small set of rigs with `observe` still on and confirm
   `would-reap-observe` receipts appear with the expected eligibility snapshots.
2. Turn `observe` off to enforce once those receipts match what you expect.

To disable immediately, run `rig config set policies.seat_scale.enabled false`; the next pass
resets every clock. Work remains queued if the automatic resume cannot bring the
seat back. Inspect the seat's status before choosing an explicit launch or restore.
