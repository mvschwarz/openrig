# Queue delivery pulled over SSH

A host that no other daemon can reach, such as a laptop, can still receive queue rows from team daemons it reaches over SSH. The team daemon keeps each row for that host staged; the laptop collects them with `rig queue pull`. The laptop opens every connection, and a team daemon never needs a route to it.

Ordinary `--host` writes to an `http` entry still push, as before. This is opt-in on both sides.

## Set it up

On each team daemon (the sender), name the laptop as a host that receives by pull. It needs no address:

```sh
rig host add --id laptop --queue-delivery pull
```

An existing `ssh` or `http` entry for the laptop can take `queue_delivery: pull` instead (`rig host edit laptop --queue-delivery pull`). Its address stays for the other verbs; queue creates for it are staged instead of pushed. Only `rig queue create` is staged. A handoff to a pull-delivered host is refused before anything is written, never pushed to its address. Verbs that name an existing row with `--host` (`show`, `update`, `block`) still use the entry's address, as before. `rig queue claim` has no `--host`: the destination claims on the host that holds the row. In `hosts.yaml`:

```yaml
hosts:
  - id: laptop
    queue_delivery: pull
```

On the laptop, opt in the SSH entry of each team account it should pull from. The entry is the same one `rig send --host` and `rig ps --host` already use, with the same account and access; nothing new is configured on the team side.

```sh
rig host edit team-a --queue-pull --queue-pull-as laptop
```

`queue_pull_as` is the name the sender's registry gives the laptop. Without it, the laptop sends its own host id, which then has to match that entry's `id` or `hostId` on the sender.

## Send

A team seat sends as it would to any other host:

```sh
rig queue create --destination advisor-lead@home@laptop --body "..."
```

The answer is `202` with `staged: true` and `state: awaiting-pull`, and the CLI says the row is not delivered yet. The row lives in the sender's staging table, not in its queue. `rig queue staged` lists what is waiting on the sender (`--for <host>`, `--state awaiting-pull|accepted|all`).

## Pull

On the laptop:

```sh
rig queue pull            # every ssh entry with queue_pull: true
rig queue pull --host team-a --json
```

There's no periodic pull yet. Run `rig queue pull` from your own scheduler (cron, launchd, a systemd timer), at whatever interval suits you. It replaces polling an outbox folder by hand; it doesn't replace the scheduler.

For each opted-in entry, at the same time as the others:

1. It runs `rig queue staged --for <name> --json` on the sender over that entry's SSH access, one page of up to 200 rows at a time, in the order they were staged. The next page starts after the last row listed, so rows this host keeps refusing never hide newer ones. One pull takes at most 50 pages from an entry. When it stops there, it saves where it stopped (per entry and receiver name, in `queue-pull-cursors.json` in this home), and the next pull starts at that point. A pull that reaches the end of the listing clears it, so the next one starts from the first page and retries what was refused. If the sender no longer knows the saved point (it was reset, say), the pull lists from the first page and says so. Two pulls run at the same time in one home can overwrite each other's saved point, so the next pull may start from an earlier page. If the file can't be read, the pull starts from the first page. If it can't be written, the next pull may start from an earlier page. Either way the pull goes on and says so.
2. It accepts each listed item on the laptop daemon: the ordinary queue create, with the same validation and the same new-item notification, plus a receipt keyed by (entry, remote item id), in one transaction.
3. It acknowledges each page's accepted items back to the same entry (`rig queue staged-ack`). The sender clears only items it staged for that receiver, with the digest it listed.

Before it lists anything, `rig queue pull` checks that the daemon it accepts into is this home's own daemon. If it isn't (another instance, or a forwarded port), it stops before any SSH call.

An acknowledgement means the item was accepted on the laptop, not that anyone claimed, ran or finished it.

## What happens when something goes wrong

| Case | Result |
|---|---|
| A sender is unreachable, its daemon is down, or its command times out | That entry is reported (`unreachable` or `failed`); the others are pulled as usual. A failure before any acknowledgement clears nothing on that sender. Items accepted here stay accepted. When the failure comes later in the same pull (the listing of a later page, or an acknowledgement that times out), the earlier acknowledgements stand, and a timed-out acknowledgement may still have cleared its items on the sender: the pull reports its outcome as unknown, and the items as accepted but not acknowledged. A command that doesn't end is stopped at its time limit, even if a helper keeps the connection open. Either way, a later pull that lists those items again finds their receipts and creates no second row. |
| A later page of one pull comes from a sender that reports another host id than the first page did (the target now reaches another machine) | That page is refused whole: nothing on it is accepted or acknowledged. The entry is reported as failed, and the next pull starts at that page. |
| A sender's OpenRig predates staging | Reported as `unsupported`; the others go on. Nothing there is cleared. |
| The acknowledgement is lost after the rows were accepted | Reported. If the sender didn't commit it, the next pull lists the items again, finds their receipts, creates no second row and no second notification, and acknowledges again. If the sender committed it before the reply was lost, those items are already cleared there and aren't listed again. |
| Two senders use the same remote item id | Both arrive as separate rows: the retry identity includes the entry. |
| An entry switches between push and pull while a create is retried with the same id | On the sender, an id that is already staged answers with its stage, whatever the entry's mode is now, and is never also pushed. On the laptop, an item that arrives once by push and again by pull is never matched as one item: it ends as a conflict. The pull reports it, the item stays staged on the sender, and no second row is made; the report says the row is already here. The reason is that the laptop keeps no record of which daemon sent a push, so it can't prove the two are one item, and a guess could acknowledge one sender's work against another's row. A record of the sending daemon would let a later change match them. The rule behind it: when it isn't proven where an item came from, the answer is a conflict, never a new row or a match. A row with that id is unrelated work, and the pulled item gets its own row, only when that is proven: a different member or rig than the pulled source (and not from the host this pull came from), or two different host ids. Anything else is a conflict, including a local create here with the same member and rig: its row records the same identity as another host's direct create, so it can't be told apart. The host a pull came from is the id its sender reported; the entry's declared `hostId` never stands in for it. A receipt answers for a later listing only when its sender reported the same id then; after the entry points at another host, or when either side reported no id, the same remote id is a conflict, and a `replyTo` isn't mapped through it. A push of an id this host already accepted by pull from the same origin is refused before anything is written (`pull_receipt_conflict`). The push's origin is the daemon that relayed it, with the host its source names; each receipt keeps the id its sender reported at delivery. A push whose origin isn't proven (a relayed source that names no host, a remote push with no relay header, a forwarded create that reaches this host over loopback, a create marked origin-unknown, or a bare claim) is refused if any entry pulled that id, and so is any push after a receipt whose sender reported no id. |
| The same id is used by unrelated work: a push from another host, or a local `rig queue create --id` | A push from another host keeps its own row in either order, and so does a local create made after the pull (it names its seat in the sender header). A local create made before the pull, with the same member and rig, is a conflict for the pulled item, as above. A pulled row always gets its own local id. |
| A pulled item was accepted here and later erased | Its receipt stays, so if it's listed again it's acknowledged as already accepted, and no row is made again. |
| An id that queue erasure deleted here, from a push or a local create, is pulled | A conflict: erased work isn't created again by either transport. The erasure marker keeps only the id, not where the row came from, so this applies to every entry. The item stays staged on the sender, and the pull reports it. |
| Two opted-in entries reach the same sender account (a LAN and a VPN target, say) | Each entry pulls the same items as its own rows, as retry identity is per entry. The pull report shows a configuration finding on both: keep `queue_pull` on one. |
| The sender account's `rig` reaches a daemon that isn't that account's own (OPENRIG_URL, another instance) | `rig queue staged` and `staged-ack` refuse (`pull_sender_not_local`) before any request; the pull reports that entry as failed. |
| A create to a pull receiver asks for a park (`--blocked-on`, `--wake-after`) | Refused on the sender (`pull_park_unsupported`) before anything is staged: pull doesn't carry a park yet. Create it without one, or park it on the receiving host once it has arrived. |
| An item can't be accepted (validation, an unknown destination, a field of the wrong type) | It isn't acknowledged and stays staged on the sender; the pull reports why. The sender's notice can't tell this from a pull that hasn't run: the reason is only in the pull report. |
| The same entry lists an item already accepted with a different payload | Reported as a conflict, not acknowledged, and the accepted row is left as it is. |

`rig queue pull` exits 1 when any entry or item needs attention.

## The received row

- It gets its own local id. Its destination is the seat as sent.
- Its source, and its return route when one was carried, name the laptop's registry entry instead of the sender's own host id (`lead@team-a@team-a`), so the row is attributed to the entry it was pulled from. A bare source (a sender that couldn't qualify the name) is kept as sent, as a push keeps it; the `pulled-from:` tag still names the entry.
- Tags: `pulled-from:<entry>`, `pull-remote-id:<sender's id>`, `pull-sender-host:<sender's self-reported host id>`. These tags (and the stuck sweep's own) are written only by this host: the same tags in the sender's list are dropped.
- A `replyTo` names the sender's own id. It's kept as the local row this entry's receipts map it to; an id that maps to nothing is dropped and named in the tag `pull-reply-to-unresolved:<id>`, so it's never read as an unrelated local row with the same id. A `chainOfRecord` maps the same way; an id that maps to nothing is kept as `pulled:<entry>:<id>`.
- An `evidenceRef` is kept as the sender wrote it, with an empty root grant: it's the sender's path, so nothing on this host attaches a local file for it.
- A carried return route that isn't a queue address is dropped, and the row says the route wasn't carried.
- If the entry declares a `hostId` and the sender reports a different one, the row is still delivered, with the tag `pull-sender-mismatch`, and the pull report shows a configuration finding.
- The sender's actor is recorded as relayed (`relay:v1`) when the sender verified it, as for a pushed create.

## On the sender

A staged row isn't a queue row, so the stuck sweep never reports it as undelivered or unroutable. When rows for one receiver from one seat wait past the unclaimed age (`queue.stuck_sweep_unclaimed_age_minutes`, 60 by default), the sweep sends that seat one notice and keeps it open, without a new one on each pass. The notice says the sender can't tell a pull that hasn't run from one that refuses the rows, and points at the receiver's pull report. It closes when the rows are accepted. If the registry stops naming the receiver as pull-delivered, the seat gets a separate notice: nothing will collect those rows. When the receiver is named again, that notice closes and the waiting notice comes back for the same rows. A notice the sweep closed itself never holds rows back; one a person closed comes back only for rows staged after it closed.

The listing, acknowledgement and accept routes (`/api/queue/pull/staged`, `/pull/ack`, `/pull/accept`) answer only a client on the same machine (the `rig` CLI, run there or over SSH). Staging goes through the ordinary `POST /api/queue/create` and its usual sender checks. The pull checks use the same boundary for a create: a client on this machine that names its seat in the sender header is taken as a local create, so a tunnel that delivers another host's create to this machine's loopback without OpenRig's relay headers or the cross-host tag is taken as local too, and isn't checked against pulled ids.

The trust boundary is the sender account, as for `rig send --host`: anyone who can run `rig` as that account can list any receiver's staged rows, with their content, and acknowledge them. If several hosts pull from one team account, they can read and clear each other's rows; give each its own account where that matters.

Once a row is acknowledged, the sender keeps only its ids, endpoints, digest and times; the body, details and tags are dropped. A row that is still staged keeps its content until it's accepted or erased: queue erasure of its id (`rig queue erase --ids`), or account deletion of the seat that sent it (`--members`), removes it, and its id isn't staged again. A receiver that listed it before the erasure holds its own copy; the sender then refuses that copy's acknowledgement. An id is either a queue row or a staged row on one host, never both. There is no other command yet to withdraw it.

## Not in this increment

Changing or withdrawing an item after it has been staged, sending results back to the team, and a periodic pull.
