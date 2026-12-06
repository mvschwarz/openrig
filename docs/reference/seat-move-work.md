# Moving a seat's open work to another seat

`rig seat move-work <source> --to <destination>` moves a seat's open queue rows to a differently named seat on the same
daemon. The destination can be in another rig. The source keeps running and keeps its address: later messages to it
still reach it. To put a new agent in the same seat, use `rig seat handover` instead. When both names resolve to the
same seat, the command reports that there is nothing to move and changes nothing.

## What moves

The source's open obligations move: pending, in-progress and blocked rows addressed to it. Rows it sent elsewhere and
closed rows stay. Three kinds of open row are left out and listed: a row fenced by a queue transfer, OpenRig's
roster-ready notice, and an unheld wake escalation about the seat's own prompt.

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
    earlier send of it that was proved unsent is retired in the same commit, so it can't also reach the source;
  - a one-shot timer already delivered stays used;
  - a one-shot timer whose send is still under way, of unknown outcome, or failed at a queue-only seat makes the
    move skip the row until the watchdog settles it;
  - a one-shot timer another blocked row also waits on keeps its retry for that row, and the moved row's wake is set
    again for the destination;
  - a one-shot timer that fired but was held back is still owed, so the row is skipped until that delivery is
    delivered or released;
  - a row whose wake is an attached watchdog job (`--wake-watchdog`) is skipped. Moving watchdog jobs comes later.

## Telling the destination

The move's answer lists every row with its state, and lists the moved in-progress rows on their own, with the commands
to check each one. When the move carries in-progress rows, it also makes one ordinary pending queue row for the
destination, from OpenRig, in the same commit as the move. It lists those rows with the same commands, and the
destination gets the wake any new pending row gets. The moved rows stay claimed and keep running. A retry of the move
with its move id reports the row it recorded and makes no other, also when that row was closed, moved on or erased. The
destination can also find the rows itself: `rig queue list --destination <destination> --state in-progress` lists them,
and `rig queue transitions --full -- <qitem-id>` shows the move and its reason. A scrub can clear that reason, and an
erase removes it with the row.

## Preview, plan and retry

- `--dry-run` reads only. It lists each row with its state and planned action (a move with its wake action, or a skip
  with why), and each row it leaves out, with why. `--dry-run --json` also gives each row's claim, blocker and wake. It
  reserves nothing.
- `--plan <file>` takes a dry run's JSON output (`--dry-run --json`) and moves only those rows. A row that changed since
  the preview (its state, claim, blocker or wake) is skipped and reported. A row added since isn't moved, and is listed.
  With `--strict`, any change moves nothing.
- An apply prints its move id before it sends. The daemon first records the request and the rows it accepted, then
  moves them, so a failure while moving leaves nothing moved. If the answer is lost, run the same
  command with `--move-id <id>`: it finishes those rows, reports the ones already moved as they were, and never moves a
  row that arrived later. The same move id with a different request is refused.

Each row's result is moved or skipped, with the reason. A plan is bound to
both seats: a plan made for other seats is refused. The move's records keep each row's id and facts, and only a digest of
its blocker, so erasing a row leaves no copy of its content there.

Limits in this version: watchdog jobs don't move. A pending row's wake, and the wake of the row that lists the moved
in-progress rows, are staged in the same commit as the move and delivered after it; if the daemon stops between the
two, the next start's wake recovery delivers it.
