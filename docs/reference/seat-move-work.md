# Moving a seat's open work to another seat

`rig seat move-work <source> --to <destination>` moves a seat's open queue rows to a differently named seat on the same
daemon. The destination can be in another rig. The source keeps running and keeps its address: later messages to it
still reach it. To put a new agent in the same seat, use `rig seat handover` instead. When both names resolve to the
same seat, the command reports that there is nothing to move and changes nothing.

Each side's queue addresses must be that seat's own, as the session registry decides when a seat registers: its
session name, and its `<pod>-<member>@<rig>` address. When the registry would give one of them to another seat (a
running seat that holds it, or a seat that saved it as a session name before, also in an archived rig generation),
the move is refused with `seat_address_conflict` and nothing moves. A stopped or archived earlier generation of the
same seat doesn't count, and a running seat keeps its address against a seat that hasn't started. A seat that runs
under another session name (an adopted one) also gives up rows addressed to its `<pod>-<member>@<rig>` address, and
as a destination it takes the moved rows and any re-armed timer under that address.

## What moves

The source's open obligations move: pending, in-progress and blocked rows addressed to it. Rows it sent elsewhere and
closed rows stay. Active, operator-managed `periodic-reminder`, `artifact-pool-ready` and `edge-artifact-required`
watchdog jobs whose recipient follows the source can move with them (see "Watchdog jobs"). Four kinds of open row are
left out and listed: a row fenced by a queue transfer, OpenRig's roster-ready notice, an unheld wake escalation about
the seat's own prompt, and a row at any of the source's addresses (its derived address or a physical name it runs
under) that an archived seat, or an earlier seat that ran, also derives, unless the row's claim identifies the selected
source seat. The last is checked again when each row is written, so a retry never takes one either.

Each row moves through the same writer as `rig queue fallback`. It keeps its id, state, claim, blocker, continuation and
history, and the move is one added transition (`fallback-routed: <source> → <destination> (move <id>: <reason>)`). Past
transitions keep their actors.

- **Pending:** the destination gets the row's wake.
- **In progress:** the claim and its time stay, so the row isn't made claimable and nothing that is running stops. The
  claim keeps its stamp, the generation of the agent that claimed it. When the agent with that generation retires, the
  row is released to pending at the seat that has it now, as any claim of a retiring agent is; another agent's
  retirement doesn't release it. A runtime switch of the source moves only the claims still addressed to the source to
  its new agent. The move's reason says the work may already be running or partly done in the source, and how to check.
  The row gets no wake of its own (see "Telling the destination").
- **Blocked:** the blocker and continuation stay. The row's wake:
  - a blocker wake and a repeating wait follow the row; a repeating wait keeps running after the source's agent retires;
  - a one-shot `--wake-after` timer that is still owed is set again for the destination, with the same deadline. An
    earlier send of it that was proved unsent is retired in the same commit, so it can't also reach the source. The
    new timer's spec is the old one with only its target changed, its reminder, tags and comments as written; a field
    that read the old target through a YAML alias keeps the value it read. If the watchdog wouldn't read the
    destination as the target, or would read anything else differently, the move skips the row with the reason. The
    dry run checks this for another seat, and the apply checks it again for the destination, so an apply can still
    skip a row the dry run planned to move;
  - a one-shot timer already delivered stays used;
  - a one-shot timer whose send is still under way, of unknown outcome, or failed at a queue-only seat makes the
    move skip the row until the watchdog settles it;
  - a one-shot timer another blocked row also waits on keeps its retry for that row, and the moved row's wake is set
    again for the destination. If the timer carried the moved row's default reminder, its top-level message now names
    the rows it still wakes, and the rest of its spec stays as written; a reminder's own text stays as written;
  - a one-shot timer that fired but was held back is still owed, so the row is skipped until that delivery is
    delivered or released;
  - a live attached watchdog job follows the row only when it is eligible and every live row attached to that job moves
    in this attempt. Otherwise the job stays and the row is skipped with a reason and a way forward; the move does not
    replace a recurring or conditional job with a one-shot timer. When the attached job will never wake the row again
    and its wake is no longer live, the row moves with its blocker and continuation and no wake. The job stays as it is,
    without being restarted, detached or re-armed, also when a re-park without a wake request still points at the stopped
    job. A job that only looks stopped does not free the row: one `rig down` stopped resumes at the next `rig up`, and
    one retired because its rig was archived or deleted, or its member removed, is revived on a later start, so its row
    is skipped and stays where that wake will reach it. A job that can't be found reads as unknown and also keeps the
    row. An active recurring job keeps its attachments after an occurrence fires, even when that wake reads non-live.

## Watchdog jobs

An active, operator-managed `periodic-reminder`, `artifact-pool-ready` or `edge-artifact-required` job whose recipient
is the source moves with the work: the move gives it the destination as its recipient and changes nothing else in its
spec. Only the recipient's name changes in the stored YAML, and every other byte stays as written. When that name is
not a plain or quoted value of its own (a YAML alias, a block scalar, or no name yet), or another field reads it
through an alias, the spec is edited as a YAML document instead: a field that read the old value gets a copy of it,
and comments, values, scalar styles and key order stay, but line breaks and indentation can change. (A spec that uses
a YAML alias as a key, or whose target contains itself, is written again from its values, which stay the same.) It
keeps its id, schedule, history and last evaluation and fire times, and the move's result reports where its last
occurrence went. A job attached to a moved row moves with it when the job can move and every live row attached to it
moves in the same attempt.

Other jobs stay where they are, each listed in the plan with why: one that is stopped or terminal, watches the seat,
computes its recipient, is daemon- or rig-managed or external, or is queue-controlled (a park timer or a repeating wait,
which follow their rows as described above); one shared with a live row outside the move; and one whose recipient or
stored target is an address an archived or earlier seat also derives, since a job has no claim to show it is this seat's.
A row whose attached watchdog job is still active is skipped when the job stays; detach it, or move all of the job's live
rows together. When the job will never wake the row again and its wake is no longer live, the row moves with no wake and
the job stays; a stopped job stays stopped, listed with `job is stopped`. A job stopped by `rig down`, or retired with
its rig or member, comes back on a later start, so its row is skipped too, listed with why it will resume or revive.

Before each send, a job that can move reads its current recipient again, so a reminder due after the move goes to the
destination, once, at its usual time. The job keeps its schedule, so the destination gets no burst of missed ticks.
Input already typed into the source stays the source's and isn't sent again. A reminder whose recipient changes before
any input ends that attempt with nothing written, and the next pass sends it to the destination. Queue waits keep their
live-row-owner rule, and other policies keep their computed target. An artifact-policy send intent without a result is
treated as uncertain and never replayed.

## Telling the destination

The move's answer lists every row with its state and every watchdog job with its outcome, and lists the moved
in-progress rows on their own, with the commands to check each one. When the move carries in-progress rows, it also
makes one ordinary pending queue row for the destination, from OpenRig, in the same commit as the move. It lists those
rows with the same commands, and the destination gets the wake any new pending row gets. The moved rows stay claimed
and keep running. A retry of the move with its move id reports the row it recorded and makes no other, also when that
row was closed, moved on or erased. The destination can also find the rows itself:
`rig queue list --destination <session> --state in-progress` lists them,
where `<session>` is the destination session the move reports (`destination.session` with `--json`), not the seat
reference given to `--to`, and `rig queue transitions --full -- <qitem-id>` shows the move and its reason. A scrub
can clear that reason, and an erase removes it with the row.

## Preview, plan and retry

- `--dry-run` reads only. It lists each row with its state and planned action (a move with its wake action, or a skip
  with why), each watchdog job with its planned retarget or skip (with why), and each row it leaves out, with why.
  `--dry-run --json` also gives each row's claim, blocker and wake, and each job's target, recipient, spec hash and live
  attached rows. It reserves nothing.
- `--plan <file>` takes a dry run's JSON output (`--dry-run --json`) and moves only those rows and jobs. A row that
  changed since the preview (its state, claim, blocker or wake) is skipped and reported, and so is a job the plan moves
  whose target, spec, attached rows or eligibility changed, or that is no longer a candidate. A job the plan keeps stays
  where it is, and is reported only if it would now move. A row or job added since isn't moved, and is listed. A plan
  from a preview with no job list lists each job as not in the plan. With `--strict`, any change reported here, and any
  row or job not in the plan, moves nothing.
- An apply prints its move id before it sends. The daemon first records the request and the rows and jobs it accepted,
  then moves them in one transaction, so a failure while moving leaves nothing moved. If the answer is lost, run the
  same command with `--move-id <id>`. It reports the rows and jobs already moved as they were, and never moves a row or
  job that arrived later. It checks each accepted row and job not yet moved again: one that changed since is skipped
  and reported, and with `--strict` any change refuses the batch and moves nothing. After a strict refusal, review a
  new preview and apply it with a new move id. The same move id with a different request is refused.
- Once every accepted row and job has its result, a retry with the move id reads the recorded result by the seats the
  move recorded, also when a seat's name no longer resolves (its rig was archived or removed, or the name now matches
  more than one seat), if the retry names that seat as the move did. A name that now resolves to another seat is
  refused. While a row or job is unfinished, both seats must resolve. This needs a move recorded with both seats' views
  and the names it was asked with; a move recorded by an earlier draft of this command didn't save them, and its retry
  still needs both seats to resolve.

Each row's and job's result is moved or skipped, with the reason. A plan is bound to both seats: a plan made for other
seats is refused. Each plan row and job must have every field a dry run gives, of its type. Each row and job in a dry
run's JSON also carries a check, a digest of the facts the move reads. On a first apply, a plan row or job whose facts
no longer give its check (edited, missing a field, or not from a dry run) is refused with the whole plan before
anything is recorded; a retry with the move id only compares its plan with the one the move recorded. The check finds a
mistake in a plan; it isn't a signature. The move's records keep each row's id and facts, each job's id, policy,
target, spec digest and attached row ids, and only digests of a row's blocker, of the move's reason and of the plan, so
erasing a row leaves no copy of its content in a record written in this format. A move recorded by an earlier public
draft of this command can keep annotations its plan or member list carried, and they can remain after queue erasure:
the upgrade removes only that move's reason. A retry of such a move still compares and reads it. A move accepted
before jobs could move has no jobs: its retry with the plan it was accepted with is the same request.

A pending row's wake, and the wake of the row that lists the moved in-progress rows, are staged in the same commit as
the move and delivered after it. If the daemon stops between the two, the next start tries again a wake the move saved
for later delivery. Trying isn't delivering: a wake the destination's typing guard holds stays held, and a retry that
finds no receiver can stay unconfirmed. When a wake can't be saved, the two wakes end differently:

- A moved pending row's wake: when the destination's held-message quota is full, the row still moves and has no
  saved wake, and the move's result reports that row's wake as not retained; check the row at the destination. Any
  other error while saving it rolls the whole move back: no row moves, and a retry with the same move id tries again.
- The wake of the row that lists the moved in-progress rows: when it can't be saved, for any reason, the move still
  commits, that row stays at the destination without a wake, and its last wake result says why; check the destination.

A wake that wasn't saved isn't restored at the next start.
