# Queue delivery pulled over SSH

A host that no other daemon can reach, such as a laptop, can still receive queue rows from team daemons it reaches over SSH. The team daemon keeps each row for that host staged; the laptop collects them with `rig queue pull`. The laptop opens every connection, and a team daemon never needs a route to it.

Ordinary `--host` writes to an `http` entry still push, as before. This is opt-in on both sides.

## Set it up

On each team daemon (the sender), name the laptop as a host that receives by pull. It needs no address:

```sh
rig host add --id laptop --queue-delivery pull
```

An existing `ssh` or `http` entry for the laptop can take `queue_delivery: pull` instead (`rig host edit laptop --queue-delivery pull`). Its address stays for the other verbs; queue creates for it are staged instead of pushed. Only `rig queue create` is staged. A handoff to a pull-delivered host is refused before anything is written, never pushed to its address. Verbs that name an existing row with `--host` (`show`, `update`, `claim`, `block`) still use the entry's address, as before. In `hosts.yaml`:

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

1. It runs `rig queue staged --for <name> --json` on the sender over that entry's SSH access, one page of up to 200 rows at a time, in the order they were staged. The next page starts after the last row listed, so rows this host keeps refusing never hide newer ones within a pull (up to 50 pages; a larger backlog continues on the next pull from the start).
2. It accepts each listed item on the laptop daemon: the ordinary queue create, with the same validation and the same new-item notification, plus a receipt keyed by (entry, remote item id), in one transaction.
3. It acknowledges each page's accepted items back to the same entry (`rig queue staged-ack`). The sender clears only items it staged for that receiver, with the digest it listed.

Before it lists anything, `rig queue pull` checks that the daemon it accepts into is this home's own daemon. If it isn't (another instance, or a forwarded port), it stops before any SSH call.

An acknowledgement means the item was accepted on the laptop, not that anyone claimed, ran or finished it.

## What happens when something goes wrong

| Case | Result |
|---|---|
| A sender is unreachable, its daemon is down, or its command times out | That entry is reported (`unreachable` or `failed`); the others are pulled as usual. Nothing on that sender is cleared. |
| A sender's OpenRig predates staging | Reported as `unsupported`; the others go on. Nothing there is cleared. |
| The acknowledgement is lost after the rows were accepted | Reported. The next pull lists the items again, finds their receipts, creates no second row and no second notification, and acknowledges again. |
| Two senders use the same remote item id | Both arrive as separate rows: the retry identity includes the entry. |
| An entry switches between push and pull while a create is retried with the same id | One row. On the sender, an id that is already staged answers with its stage, whatever the entry's mode is now, and is never also pushed. On the laptop, a pulled id that this entry's sender pushed earlier gets the receipt, and no second row is made. That match needs the `hostId` declared on the laptop's entry (the sender's own report is never enough), the same full source and the same destination, and no other entry's receipt on that row; a different body is a conflict. A row with that id that can't be tied to the entry this way is a conflict too: the item stays staged, and the pull reports it. A push (late, or retried) of an id this host already accepted by pull is refused before anything is written (`pull_receipt_conflict`). |
| An id that queue erasure deleted here is pulled again | A conflict: erased work isn't created again by either transport. It stays staged on the sender, and the pull reports it. |
| Two opted-in entries reach the same sender account (a LAN and a VPN target, say) | Each entry pulls the same items as its own rows, as retry identity is per entry. The pull report shows a configuration finding on both: keep `queue_pull` on one. |
| The sender account's `rig` reaches a daemon that isn't that account's own (OPENRIG_URL, another instance) | `rig queue staged` and `staged-ack` refuse (`pull_sender_not_local`) before any request; the pull reports that entry as failed. |
| An item can't be accepted (validation, an unknown destination, a field of the wrong type) | It isn't acknowledged and stays staged on the sender; the pull reports why. The sender's notice can't tell this from a pull that hasn't run: the reason is only in the pull report. |
| The same entry lists an item already accepted with a different payload | Reported as a conflict, not acknowledged, and the accepted row is left as it is. |

`rig queue pull` exits 1 when any entry or item needs attention.

## The received row

- It gets its own local id. Its destination is the seat as sent.
- Its source, and its return route when one was carried, name the laptop's registry entry instead of the sender's own host id (`lead@team-a@team-a`), so the row is attributed to the entry it was pulled from.
- Tags: `pulled-from:<entry>`, `pull-remote-id:<sender's id>`, `pull-sender-host:<sender's self-reported host id>`. These tags (and the stuck sweep's own) are written only by this host: the same tags in the sender's list are dropped.
- A `replyTo` names the sender's own id. It's kept as the local row this entry's receipts map it to; an id that maps to nothing is dropped and named in the tag `pull-reply-to-unresolved:<id>`, so it's never read as an unrelated local row with the same id. A `chainOfRecord` maps the same way; an id that maps to nothing is kept as `pulled:<entry>:<id>`.
- An `evidenceRef` is kept as the sender wrote it, with an empty root grant: it's the sender's path, so nothing on this host attaches a local file for it.
- A carried return route that isn't a queue address is dropped, and the row says the route wasn't carried.
- If the entry declares a `hostId` and the sender reports a different one, the row is still delivered, with the tag `pull-sender-mismatch`, and the pull report shows a configuration finding.
- The sender's actor is recorded as relayed (`relay:v1`) when the sender verified it, as for a pushed create.

## On the sender

A staged row isn't a queue row, so the stuck sweep never reports it as undelivered or unroutable. When rows for one receiver from one seat wait past the unclaimed age (`queue.stuck_sweep_unclaimed_age_minutes`, 60 by default), the sweep sends that seat one notice and keeps it open, without a new one on each pass. The notice says the sender can't tell a pull that hasn't run from one that refuses the rows, and points at the receiver's pull report. It closes when the rows are accepted. If the registry stops naming the receiver as pull-delivered, the seat gets a separate notice: nothing will collect those rows.

The listing, acknowledgement and accept routes (`/api/queue/pull/staged`, `/pull/ack`, `/pull/accept`) answer only a client on the same machine (the `rig` CLI, run there or over SSH). Staging goes through the ordinary `POST /api/queue/create` and its usual sender checks.

The trust boundary is the sender account, as for `rig send --host`: anyone who can run `rig` as that account can list any receiver's staged rows, with their content, and acknowledge them. If several hosts pull from one team account, they can read and clear each other's rows; give each its own account where that matters.

Once a row is acknowledged, the sender keeps only its ids, endpoints, digest and times; the body, details and tags are dropped. A row that is still staged keeps its content until it's accepted. There is no command yet to withdraw it.

## Not in this increment

Changing or withdrawing an item after it has been staged, sending results back to the team, and a periodic pull.
