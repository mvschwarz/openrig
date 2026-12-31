# Queue erasure: closed-work retention and account deletion

A daemon that serves several accounts sometimes needs to remove queue content for good: closed work after its retention window, or everything that belongs to an account when the account is deleted. `rig queue erase` and three retention settings do that.

Erasure can't be undone. Run every scope as a dry run first, without `--apply`. The dry run prints exactly what `--apply` would erase and changes nothing.

## What is erased

A queue row is erased in one of two ways:

- **Scrub.** The row's content is removed, and the row itself stays, marked `contentErasedAt`. A retried create with the same id still finds the row, so it makes no new work. If anything writes to the row after its scrub (a note, a summary, a reopen and close), the next run erases that content too.
- **Delete.** The row and everything linked to it are removed. Only its id is kept, in an erased-id record with no endpoints and no content, together with its origin: the host id of the daemon that sent the row with that id (the daemon that relayed a push, this host for a create with an id from a proven local client, or this host for a staged [queue pull](queue-pull.md) item), or none when that isn't known (a row this daemon made through its own paths, a create from a caller on this machine whose sender isn't proven, a row from before senders were recorded, a push whose sender can't be identified, a row that arrived by queue transfer, or an id with no row behind it). When two origins meet under one id, the record keeps none. The record also says what was erased: a queue row (`queue-row`) or a staged queue pull item (`staged-pull`). It keeps none when both were erased under one id, when it was written before records said what they were, when it came with a queue transfer, or for a plain id with nothing behind it. A `queue-row` record doesn't hide a waiting staged item with the same id. A later create that reuses the id is refused with `qitem_erased` (409), so a retried or forwarded create can't bring the work back. A `staged-pull` marker leaves the usual create checks in place for a queue row that still exists under that id. When only the staged item's marker remains, use a new id for different work. A push from another known sender than the record's origin arrives under a new id here ([queue pull](queue-pull.md)). What the record blocks for a pull of that id from another host depends on its origin; [queue pull](queue-pull.md) says how.

| A scrub clears | A scrub keeps |
|---|---|
| body, summary, resolution, tags, blocker text, chain of record, evidence reference, human detail, questions and answers (including the relayed-answer journal), delegated decision, the input-box reading | id, source and destination, state, priority, tier, times, closure reason, handoff links |
| a closure's target when it's a reason or note, in the row, both transition tables and events. That's every target under a reason other than the two at right, and any target under those two that isn't a session address or a queue id | a closure's target that names a successor: under `handed_off_to` or `superseded`, shaped as a session address (`member@rig`, optionally `@host`) or a queue id (`qitem-…`) |
| transition notes and recorded principals, live and archived, except a cross-host handoff's delivery record: its note (the destination, the host, the successor id, whether it is late and the receiver's identity, written by the daemon's own actor with no caller identity) stays, in the live and archived tables and in a transfer export of the row, with the destination, the host or the successor id each replaced by a digest when it isn't in a form a scrub keeps as a closure target; a retry after a scrub needs them to tell what was already delivered | each transition's state, actor and time; of the daemon's note that a pulled reply was linked to its parent, only its fixed text (`reply linked to its parent`), without the ids |
| events' `summary`, `reason` and `error` (the event keeps its type and ids, marked `contentErased`) | |
| mission-control audit text and snapshots | |

**The row's own copies go with it:**
- its transitions;
- events whose payload names it;
- its mission-control audit rows;
- the events an exec run reported for it ([following a run's events](acp-agents.md#following-a-runs-events)), scrub and
  delete alike. For a permission row, the tool call and options are removed from the run events that name it.

**Copies held with someone else go only when they're the owner's.** These are outbox and inbox entries that point at the row or wake for it, and stream reader actions and dispositions that name it (including `duplicate_of`). For account deletion, the owner is the account: both of a copy's sessions must be members. Otherwise the owner is the row's own source and destination. OpenRig's own sessions (`daemon@kernel`, and any session starting `system:`), which send its wakes and notices, aren't counted when a copy has another session, so OpenRig's wake to the owner is the owner's. Any other copy is kept and listed under `keptCopies`:
- `mixed`: one of its sessions is the owner's;
- `foreign`: none of them are.

**A row a workflow still references is never erased.** That covers a step trail, a frontier binding, a failure record, or a live instance's frontier. It's reported under `gaps` with the code `workflow-reference`.

**Routine retention keeps a chain of handoffs whose work is still open.** A row that was handed on or replaced is kept while the row that took over its work, or any later one in that chain (up to 20 handoffs), is pending, in progress or blocked: that work's history is still read back through it. It's reported under `gaps` with the code `open-successor`, and erased by a later run once the work closes. An erase by id and an account deletion still erase it.

## Scopes

Name exactly one.

| Scope | Erases | Action |
|---|---|---|
| `--members <file>` | Account deletion. Every row whose source and destination are both in the file, or one in the file and the other OpenRig's own session, in any state, open work included. Add `--rig <id>` for the account rig's own records | delete |
| `--ids <file>` | Exactly the listed rows. A report's `qitems` entries, or a ledger's lines, keep each entry's own action and record: an entry with `"record": "queue-row"` touches only queue rows, and one with `"record": "staged-pull"` only [queue pull](queue-pull.md) items still waiting for their receiver. A ledger line or report entry from before records were written is a queue row. Only a plain id (a line with just the id, or an entry with no record, batch or state) reaches both a queue row and a waiting staged item with that id. A ledger's entries are replayed only for the batches that committed (below) | `--action delete` (default for plain ids) or `--action scrub` |
| `--routine` | Closed rows past this daemon's retention windows (below) | scrub, then delete |

A file is one entry per line (blank lines and `#` comments are skipped; a line starting with `{` is a JSON entry) or a JSON array.

**Account deletion is exact.**
- The members file is the account's recorded membership: the exact session names of its seats, including departed ones. List every address form the account used, such as a host-suffixed form. Names are compared as given, never by pattern, so a row addressed through an unlisted form is neither erased nor reported.
- **OpenRig's own sessions:** `daemon@kernel` and any `system:` session send OpenRig's own wakes and notices, such as the wake for a sweep finding, a wake escalation or a health finding. They belong to no account, so a row or entry between one of them and a member is the member's and is erased. One with no member endpoint, such as an OpenRig wake to another account's seat or an entry between two of OpenRig's own sessions, is never touched.
- **Mixed rows:** a row with one member endpoint and the other outside the account is reported under `mixed` (with which endpoint is the member) and left untouched. Deciding who owns it is a separate decision. A row rerouted out of the account while the run is under way (by a fallback, say) is kept too, and reported as `changed-during-run`.
- **After the rows:** account deletion also removes outbox and inbox entries that no row owns between two members, or between a member and OpenRig's own session, and the members' stream items. An entry with one member endpoint and the other outside the account, or a stream item something still references, is counted and left. It also removes [queue pull](queue-pull.md) items still waiting for their receiver that a member's seat here sent (the source as stored, or without this host's id); each is listed in `qitems` with the state `staged-pull`, and its id is kept as erased. An item only addressed to a member's name is another account's (its destination is a seat on the receiving host): it's left and listed under `mixed`.
- **Runs on earlier versions** kept OpenRig's wake for a row they erased (as a mixed copy, then a mixed entry) and reported OpenRig's rows to a member as mixed. Rerunning the same command removes them.

**The account's rig.** A rig's own records outlive the rig. Events are kept past rig and node deletion by design, and snapshots, node and seat records and watchdog jobs have no key that cascades. `--rig <id>`, given with `--members`, erases them:
- the rig's events, including those of its nodes;
- snapshots, operation correlations and bootstrap runs;
- seat identity verdicts, delivery-guard changes, environment bindings and usage records for its nodes and member sessions;
- watchdog jobs aimed at a member, with their history;
- stream subscriptions and thread maps of member sessions.

Records that name the account but also belong elsewhere are counted under `rig.left` and kept. These are a member's watchdog job aimed outside the account, a workflow instance or spec bound to the rig, classifier leases and custom views.
- **While the rig exists,** its sessions and the members must match both ways, or the run is refused (`erase_rig_mismatch`). Every member's session name must carry the rig's name (departed members included), and every current session of the rig must be a member, so the rig holds no one else's seat.
- **On that verified run,** the rig's id and name are recorded with a digest of the membership.
- **Once the rig is removed,** the same command, with the same membership, uses that record to erase what's left under the rig's id. This includes the events the removal wrote, and the record still lets it count records bound to the rig's name.
- **When nothing of the rig is left,** the record becomes a completion receipt: the rig's name is cleared, and its id, the membership digest and the time stay. An identical rerun, after a lost response say, still verifies and reports the same clean result, with `rig.completedAt`. The receipt is kept for good. It holds no content.
- **A removed rig's id that was never verified** with this membership erases nothing keyed by it. Those records are counted under `rig.left`, the name-bound tables are listed under `rig.unknown`, and the run isn't clean.

**An account rig that never had a member** (no assistant ever connected) has no members to name. Give an empty members file (or `[]`) with `--rig`. It's accepted only when this daemon can show the rig never had a session:
- no session on any of its nodes;
- no event of the rig, or of its nodes, that names a session;
- no node removed from it, since a node's sessions are deleted with it;
- no record under an address at the rig in queue rows and their transitions, inbox and outbox entries, stream items, inbox check-ins, stream reader actions and subscriptions, or chatroom posts. A grant-service caller or a hosted member works with no session row, and this is where it shows. Name those seats instead. These are the tables the check reads; it reads no others;
  - an address at the rig is `<name>@<rig>`, or `<name>@<rig>@<host>` where the host is this one. One whose host is shown to be another host names that host's rig, so it doesn't count and isn't erased. Shown means a registered entry whose host id is declared, or learned at its current URL, and differs from this daemon's own id. Anything else counts, including an entry known only by its name, or a daemon whose own id isn't known;
- no earlier erasure that recorded members for it.

Otherwise it's refused (`erase_rig_mismatch`, `erase_rig_had_sessions` or `erase_rig_history_unknown`), and nothing is erased. The run then erases the rig's records as a members run does and records the rig with no members. So once the rig is removed, the same command completes as above.
- **A removed rig is accepted with no members only on that record,** and only if nothing since shows a member came later. That means no node, seat or session event of the rig, no event naming a session, and no queue work at the rig's name. Otherwise it's refused with `erase_rig_had_sessions`.
- **The proof is checked again in each transaction that deletes or records.** If anything new for the rig appears while the run yields (an event of the rig or its nodes, a session, a record at its address, or an existing row moved to its address), the run stops with `error.stage` `rig`. It erases nothing more, writes no record, and can be rerun. The check in the transaction that writes the record reads every record at the rig's address, not only those added since the proof, because a table can give a new record a deleted record's position.
- **A grant-service connection that never listed its inbox or did any work** leaves nothing in this database: its presence is kept in the MCP server's own file. The check can't see it. One that listed its inbox left a check-in, which counts.

**Retention windows** (`rig config set …`, read at the daily sweep and at daemon start):

| Setting | Default | Effect |
|---|---|---|
| `retention.closed_content_days` | `0` (off) | Scrub closed rows this many days after they closed |
| `retention.closed_metadata_days` | `0` (off) | Delete closed rows, keeping only their ids, this many days after they closed |
| `retention.exec_run_events_days` | `30` | Remove an exec run (its record, events and gaps) this many days after the run ends, or after its row was erased if that's earlier, so an erased run that never ended goes too (`0` keeps them). Its stream then answers 404. Only the daily sweep and the daemon-start sweep run it, not `--routine` |
| `retention.erasure_ledger` | empty (none) | An absolute file path, on local disk, since each batch appends to it while it holds the daemon. Every applied erasure, by the sweep or the command, appends each row's id, action, record, erased-id origin (`originHostId`), erased-id record kind (`markerKind`) and batch id there, one JSON line each, before anything in its batch changes, then a commit line once the batch commits (an abort line if it rolls back). A path that can't be written stops the run before it changes anything |

- **Closed** means `done`, `canceled`, `denied` or `handed-off`. `failed` and open work are never touched by the windows.
- **Age:** a row's age counts from when it entered its final closed state. A note on a closed row doesn't restart it, and a row reopened and closed again counts from its latest close.
- **Running them now:** `rig queue erase --routine --apply` runs the closed-row windows immediately. It doesn't run `retention.exec_run_events_days`, which only the sweep runs. `retention.enabled false` turns off the whole sweep, these windows included.
- **When the sweep's erasure stops on an error,** that's logged, and the sweep's other passes still run.

## Account deletion, in order

1. Revoke the account's access.
2. Keep its exact membership list and rig id.
3. Run `rig queue erase --members <file> --rig <id>` as a dry run, then with `--apply`. Rerun until `complete` is true.
4. Remove the rig.
5. Rerun the same command with `--apply`, to erase the records the removal wrote.
6. The account is deleted only when the report's `clean` is true. Otherwise its `mixed`, `gaps`, `keptCopies`, `unlinked` and `rig.left` or `rig.unknown` entries need a decision. Rerunning won't resolve them.

## Output

The command prints one JSON report (`--json` makes it a single line):

| Field | Meaning |
|---|---|
| `applied` | `false` for a dry run |
| `complete` | the run finished. `false` when it stopped at its batch limit or on an error; rerun the same command to continue |
| `clean` | `complete`, and nothing was left: no `mixed` rows, mixed `keptCopies`, `gaps`, `unreadableEvents`, left-over entries, or rig records left or unknown. Only a clean report means the scope is fully erased. It's about this run's scope: a routine or members run's `clean` isn't affected by the ledger's other batches, and only a replay (`--ids` with a ledger) reports a batch it can't show committed, as the gap `ledger-unresolved` |
| `error` | why the run stopped (`stage` and `message`). Everything listed in `qitems` was committed before it; the command exits 2 |
| `qitems` | each row erased (or that would be), with its `action`, `state` and `record` (`queue-row`). A staged pull item still waiting for its receiver ([queue pull](queue-pull.md)) under a listed id is listed here with the state and record `staged-pull`: the item and its content are removed. A staged item has no content-free form, so with either action its id is kept as erased and isn't used again. Each ledger line carries the same record. Replaying a `staged-pull` entry touches only staged items, always keeps the id as erased, and never touches a queue row with that id, so a restored or transferred row that happens to share the id is left as it is. Replaying a `queue-row` entry touches only queue rows, so another account's waiting staged item with that id is left. A scrub by plain id that names both records keeps the scrubbed queue row and records a `staged-pull` marker for the removed stage. A transfer carries the scrubbed row and leaves its staged-pull marker on the staging host. If an older archive includes this marker and the source still identifies it as staged-pull, export again before requesting a new online relinquishment receipt. An item the receiver already accepted holds only ids, endpoints, digest and times; it stays, and its id is reported in `alreadyAbsent` |
| `mixed` | members scope: rows with one member endpoint and the other outside the account, left untouched |
| `keptCopies` | copies of erased rows held with someone else, kept: `table`, `id`, `qitemId`, `ownership` (`mixed` or `foreign`) |
| `gaps` | rows not erased and why: `workflow-reference`; `open-successor` (routine scope) for a row handed on or replaced whose work is still open further on; `not-found` for an id to scrub that doesn't exist; `changed-during-run` for a row that no longer qualified when its batch ran (reopened, rerouted out of the account, or written to so it left its window) or an absent id created since selection; `unreadable-event` for a row an unreadable event names; `ledger-unresolved` for a replayed entry whose batch can't be shown to have committed |
| `skipped` | ids scope, a ledger replay: entries whose batch rolled back, with the batch id; not replayed |
| `ledger` | an applied run with a ledger: batches whose missing commit line it wrote from the database's record (`reconciled`) |
| `alreadyAbsent` | ids to delete with no row; their erased-id record is written if it's missing (one already there keeps its origin), and they're listed once it's committed. They're rechecked as the record is written, so an id created during the run is reported as `changed-during-run` instead |
| `unreadableEvents` | events naming a selected row whose payload can't be read: `seq` and the row ids found in its text. They're kept, since what they hold can't be inspected, and so are the rows they name, so every rerun reports them again until the event is repaired or removed. The run isn't clean |
| `linked` | counts of the copies erased with the rows |
| `unlinked` | members scope: entries and stream items erased that no row owned, plus those left (`mixedEntries`, `referencedStreamItems`) |
| `rig` | members scope with `--rig`: `found`, `verified`, records erased per table (`erased`, counted as each chunk commits), records left (`left`), tables that can't be counted (`unknown`), and `completedAt` once the rig's erasure is complete |

**How a run works:**
- **Selection:** a run selects everything first and writes nothing.
- **Events:** it reads the events table once, in small windows, to find each row's events.
- **Batches:** each batch, of up to 100 rows, is one transaction. It rechecks its rows, writes their ledger lines, then changes their events, copies and rows.
  - **The recheck drops** a row that a workflow has taken up, or that an unreadable event names. For account deletion, it also drops a row that is no longer between two members. For a routine run, it drops one that was reopened or no longer falls in the same window.
  - **Each dropped row** is reported in `gaps`.
  - **The current endpoints** decide whose its copies are.
- **How long it holds the daemon:** the batch caps rows, not events or copies, so a row with many of either makes its batch longer. On a copy of a store with 2.4 million events, the longest single hold in a first routine run was about 0.25 s. With a ledger, a run doesn't read the ledger file: it reads the end of the file (one byte) and the database's record of batches still missing a commit line, so the ledger's size doesn't add to the hold.
- **Stopping:** a run that stops leaves whole batches done, events included. A rerun picks up the rest, and erasing a row a second time changes nothing.
- **Ledger lines and commits:** a batch's lines are written before its first change, so they can name rows that a rolled-back batch never erased. Each batch therefore also records its id in the database, in its own transaction, and appends a commit line (`{"batch": …, "committed": true}`) after it commits, or an abort line (`"committed": false`) when it rolls back.
  - **A missing commit line:** a run that can't write one stops once the committed batch is reported. The database's record notes when each batch's commit line was written. Each applied run with a ledger writes the commit line for any recorded batch still without one, from the record alone, without reading the ledger file. It lists those under `ledger.reconciled`.
  - **Neither line nor record:** a batch with neither, such as one whose transaction was cut off by a crash, is never decided from the database: on a restored database, a batch committed after the backup looks exactly like one that rolled back. A replay reports its entries as `ledger-unresolved` and doesn't apply them, until an operator resolves it by appending its commit or abort line once they know which.
  - **A line cut short:** a full disk, say, can cut a line short. Each run starts the ledger on a fresh line first, so the cut line can't fuse with the next one. A replay refuses the file until that line is deleted. That's safe: an entry line's batch rolled back when its write failed, and a commit line is written again from the record.

**Refusals**, with nothing erased:

| Code | Cause |
|---|---|
| `erase_scope_required` | no scope named |
| `erase_scope_conflict` | more than one scope |
| `erase_members_invalid` | an empty list without `--rig`, or names with surrounding spaces |
| `erase_rig_invalid` | a rig without `--members`, or an empty rig id |
| `erase_rig_mismatch` | the rig exists, and its sessions and the members don't match both ways |
| `erase_rig_had_sessions` | an empty members list, and the rig's events name a session, or an earlier erasure recorded members for it |
| `erase_rig_history_unknown` | an empty members list, and a node was removed from the rig, or the rig is removed and no earlier run recorded it with no members |
| `erase_ids_invalid` | an empty ids list, or ids with surrounding spaces |
| `erase_action_invalid` | an action other than `delete` or `scrub` |
| `erase_routine_off` | both windows are `0` |

The command records who ran it from `OPENRIG_SESSION_NAME`, or from `--actor <session>` when that isn't set.

## Sent-message text in the send log

The send log records each message a seat sends (`rig queue outbox-list`). `retention.send_log_text_days`, 90 by default, removes a completed message's text that many days after it was sent. Completed means delivered, failed or indeterminate. The record stays, with who sent it, to whom, when, its tags, its delivery outcome and its receipt. Its text reads empty, and `textScrubbedAt` says when the text was removed. A watchdog reminder's text can stay in its delivery receipt, which `rig queue outbox-list` doesn't show. `0` keeps every message's text. The sweep at daemon start and the daily sweep apply the setting. When text is removed, the daemon log says how many messages lost it.

**The first 14 days.** After you upgrade, nothing is removed for 14 days. In that time, save what you want, or keep all text with `rig config set retention.send_log_text_days 0`, using the new `rig`. The same 14 days apply to a new install, whatever the setting. The window starts when the daemon first starts with this version, and a restart doesn't move it. The daemon log gives its end date at each sweep. After the window, messages already past the setting's age lose their text at the next sweep. An explicit setting, such as `7`, also waits for the window. `0` keeps text throughout.

**What keeps its text:**
- held messages (`retained` or `retired`) and messages not yet completed (`pending` or `sending`). Records from before OpenRig tracked a delivery outcome stay `pending`, so they keep their text too;
- the queue's own notifications to a seat: a wake for a queue row, or a message whose audit pointer names a queue row that still exists. These follow the row's own retention, above;
- native-route requests, whose text also lives in their receipt.

**Saving messages first.** Copy the messages that matter into your seat's or project's own files. Each machine keeps its own send log, so save on each machine. For one seat's sent messages: `rig queue outbox-list <seat> --limit -1 --json > <seat>-messages.json`. For everything sent from or to a rig's seats on this machine, run this once for each rig: `rig queue outbox-list --rig <rig> --limit -1 --json > <rig>-messages.json`. `--rig` matches any address that ends in `@<rig>`, ignoring case, so it also takes in an address on a computer of that name. A message whose sender and recipient match no rig (a sender recorded as `unknown`, say) is saved only by its sender: `rig queue outbox-list unknown --limit -1 --json > unknown-messages.json`. A message sent to a seat on another computer is kept only in that computer's send log, with the sender written as `<seat>@<rig>@<computer>`, so save it there, with `--rig` and the receiving seat's rig. The saved JSON holds each message's addresses, text, tags, times and delivery outcome; it leaves out the delivery receipt. Before relying on the file, check its count, and check that the bodies aren't empty.

**Choosing before you upgrade, if you'd rather.** The 14 days above are enough for most installs. To decide before the upgraded daemon starts: an older `rig` doesn't know `retention.send_log_text_days` and refuses it, so use one of these:
- Install the new version. While the old daemon is still running, use the new `rig` to save messages (above) and to set `retention.send_log_text_days`. Then restart the daemon.
- Or, before upgrading, run `rig config set retention.enabled false` with the old `rig`. This pauses every retention pass, not just this one. After the upgrade, save and inspect what you want and set `retention.send_log_text_days`. Then run `rig config set retention.enabled true` and restart the daemon, which reads `retention.enabled` when it starts. Turning retention off doesn't move the 14 days: they count from the upgrade, not from turning retention back on. If it stays off past their end, the setting applies at the first sweep after it's turned back on.

**How the sweep reads.** Each step reads at most one batch (`retention.batch_size`) of completed messages, from two short ranges of an index in send order, so its work doesn't grow with the messages it always keeps or with how many share one send time. The sweep keeps its place between sweeps and across restarts; once it reaches the newest message it starts again from the oldest. A message that becomes completed behind its place is found on the next pass.

**Retrying under a delivery ID.** A send with an expected conversation (`expectedIdentity`) keeps a digest of its input in its receipt. If such a send failed, a retry under its delivery ID with the same text still goes through after the text was removed, and the record holds the text again. Different text under that ID is refused, as before, and an empty text is never typed. A retried message keeps its first send time, so its text goes again at the first sweep after it completes.

**Backups and rollback.** Backups and copies taken before a sweep still hold the text, until the deployment's own backup schedule expires them. Rolling back to an earlier version doesn't bring removed text back, and an earlier version can refuse a retry, under its delivery ID, of a failed send with an expected conversation whose text was removed. Send it again under a new ID.

## Restores and backups

A restored database can bring erased content back: rows, copies, rig records and the erased-id records themselves. It can even bring back a row that was still open when the backup was taken and was closed and erased later. Before a restored daemon serves anyone, replay what was erased after the backup was taken:

1. **Keep a ledger.** Set `retention.erasure_ledger` to a file outside the backed-up data. Every applied erasure appends its ids, actions and batch there before changing anything, and a commit line once the batch commits. That covers the daily windows, `--routine`, `--ids` and account deletion's rows.
2. **Replay the ledger:** `rig queue erase --ids <ledger> --apply`. It replays exactly the batches that committed, each line with its own action, so a scrub is replayed as a scrub, never promoted to a deletion. Each line is replayed as its record only (above): a queue row's as a queue row, a staged pull item's as a staged item, even on a backup taken before it was staged. Replay combines the recorded origins for each ID. A missing or conflicting origin gives an unknown origin.
   - **Marker kind:** Replay combines the kinds from committed lines that write a marker for the same ID. It keeps the kind when all of those lines have the same known kind. A missing, unrecognized, or conflicting kind gives an unknown kind. A queue-row scrub keeps the row live, so it contributes neither a marker kind nor a marker origin. A `queue-row` marker leaves a waiting staged item with the same ID visible. A marker with an unknown kind follows the origin rule and can hide the staged item when the marker has this host's origin or no origin.
   - **What's replayed:** a row that was open in the backup and erased later is erased by its id, and other open work isn't touched.
   - **What's skipped:** a batch with an abort line was never erased, and is listed under `skipped`.
   - **What's left:** a batch with neither line, which the restored database doesn't record either, is reported as `ledger-unresolved` and not replayed. The run isn't clean until an operator decides it.
3. **Replay account deletions:** rerun `rig queue erase --members <file> --rig <id> --apply` for each account deleted since the backup, from its membership list and rig id. Keep those outside the backed-up data until every backup taken before the deletion has expired. This also covers the copies and rig records the ledger doesn't list.
4. **Rerun the windows:** `rig queue erase --routine --apply`.
   - Exec run events past `retention.exec_run_events_days` aren't removed by this. The sweep at daemon start removes them, in the background, so a restored run's expired events can still be read until it reaches that pass.
   - The events of a run whose row was erased go with the row in the ledger replay (step 2).

Backup expiry is the deployment's own schedule. Content erased from the live database stays in backups until they expire.

## What this doesn't cover

These stores need their own handling where a deployment uses them:
- terminal transcripts;
- daemon and service logs;
- gateway and Slack stores and Slack's own copies;
- downloaded files and artifacts;
- chat messages (removed with their rig);
- events tied neither to a row nor to the account's rig.

The rig itself (its nodes, sessions and bindings) is removed by removing the rig, between the two runs above.
