# Queue transfer activation (proposed)

A [staged queue import](queue-transfer-staging.md) can be made runnable on a destination once the source has given the work up. This is the active transfer in [#3094](https://github.com/mvschwarz/openrig/issues/3094): contract §2.1 steps 5-9. A staged archive alone changes nothing at the destination and restricts nothing at the source: `relinquish` restricts the source and `activate` makes the work runnable.

## Sequence

Outside a managed seat, supply `--actor <name>` to each write command in this sequence, including `activate` and `reconcile`; it does not carry over from earlier commands.

```sh
# destination
rig queue import workshop.queue.json
rig queue transfer authorize <importId> --map <from>=<to> --intervention-kind online-handshake --actor <name> --intervention <text> --out authorization.json
# source (add --host <registered host> to reach a remote source)
rig queue transfer relinquish --archive workshop.queue.json --authorization authorization.json --intervention <text> --actor <name> --out receipt.json
# destination
rig queue transfer activate <importId> --authorization authorization.json --receipt receipt.json --out activation.json
# source
rig queue transfer reconcile --archive workshop.queue.json --receipt activation.json --out reconciliation.json
# either host
rig queue transfer status --archive workshop.queue.json
```

The order matters. An authorization binds the digest of the staged archive to one destination host. The source issues a receipt only for an authorization that names its own identity, its own current copy of the archive and another host as the destination. Activation requires both records. The source is therefore restricted before the destination becomes runnable, whichever host's operator runs first.

| Command | Runs against | Writes |
|---|---|---|
| `authorize <importId>` | destination daemon (reads the staging manifest) | a file only |
| `relinquish` | source daemon | ledger, fence, a receipt file |
| `attest` | no daemon | a receipt file |
| `activate <importId>` | destination daemon | live queue rows, a result file |
| `reconcile` | source daemon | ledger, superseded source rows, a report file |
| `replay <file>` | either daemon | ledger and fence rows on the origin; nothing on the destination |
| `status` | either daemon | nothing |

`authorize`, `attest` and `activate` take no `--host`: `authorize` and `activate` run against the destination's daemon, and `attest` against none. `relinquish`, `reconcile`, `replay` and `status` accept `--host <registered host>`, which calls that host's daemon directly with its registered bearer, as the other queue verbs do. No verb chooses a host on its own.

An unreachable source replaces `relinquish` with `attest`, and `--intervention-kind operator-attestation` on `authorize`. The attestation says the source was isolated by the operator; its receipt reports the source's workflow state as unknown, because nothing could read it. Such a transfer cannot be reconciled afterwards: `reconcile` accepts only the result of an online handshake.

## Records

Each record is canonical JSON in a new file with mode `0600`. An existing path is never replaced.

| Record | Kind | Carries |
|---|---|---|
| authorization | `openrig.queue-transfer.authorization/v1` | archive digest, origin, destination host, seat mapping, the planned intervention, optional per-item dispositions |
| receipt | `openrig.queue-transfer.receipt/v1` | transfer id, archive and authorization digests, origin, destination, source state and method, the rows digest |
| activation result | `openrig.queue-transfer.activation/v1` | operation id, import id, what was created, projected, left blocked or remapped, imported history counts, warnings |
| reconciliation | `openrig.queue-transfer.reconciliation/v1` | one outcome per archived item and the evacuation flag |

The database holds the receipt, activation result and reconciliation JSON in a transfer ledger (the authorization only by its digest), so a repeated call returns the recorded result with `replayed: true` instead of repeating the write. The files are what survives a restore: no daemon looks for them at startup, and after a restore the operator runs `replay` with the file.

## The source fence

`relinquish` compares the selected rows and their history with the archive. This release narrows the contract's refresh-at-relinquishment step: `archive_stale` names the changed or missing items and directs you to re-export on the source, stage on the destination, and authorize the new digest. The failed attempt changes no ownership and preserves the old archive and records as evidence. An authorized digest is never silently refreshed.

On success each archived item is fenced with one transition. A fenced item cannot be claimed, unclaimed, handed off or reopened; the daemon answers `409 qitem_fenced`. Late terminal reports, ordinary notes and relayed answers stay recordable. A late answer on a fenced relay does not complete the old ask, create a reply item or notify the source. Wake delivery leaves a fenced item alone; the stuck sweep does not read the fence.

The fence restricts daemon dispatch only. Work already running at the source has to be stopped by the operator, which is what `--intervention` records.

## Activation

`activate` checks the staged digest, the authorization, the receipt and the destination's readiness before writing anything. `--dry-run` runs every check and reports `ready_for_activation`. If an item's destination does not resolve locally after `--map`, activation retains the chosen address and reports `unresolved_rig` or `unresolved_seat` without staging a wake for that item or choosing a fallback.

| Source state | Destination state |
|---|---|
| `pending` | `pending`, with a wake intent if the destination resolves |
| `in-progress` | `pending`, unclaimed, the body prefixed with an instruction to reconcile partial work at the origin |
| `blocked` | `blocked`; its source continuation is restored when a disposition names it or it waits on a local item or seat, otherwise it is reported as `transferred_blocked` with `wait_without_continuation` |
| terminal | the same state |

Source transitions and mission-control actions are imported as history, not destination activity. Wake evidence stays attached to the imported transitions; active wake readers ignore it and no timer is scheduled from it. Each item gets the tag `transferred:<operationId>`, except a row whose content was erased.

Activation is two commits. A crash between them leaves an `activating` ledger row and the staged manifest; the same call again resumes it. A crash after both is an exact retry.

An older v3 archive can contain both a scrubbed row and its stage marker. The archive omits the marker kind. An existing receipt or offline attestation can activate that archive.

The destination refuses a create for the same ID when it finds a scrubbed row and a marker of unknown kind, unless it can verify a local retry or distinct work. A proven local retry can return the scrubbed row without a write. The same queue ID, source session and destination session must match. The destination must have a record that this host created the row locally. Evidence of delivery from another host, including a pull receipt for the row's local ID, prevents readback. The v3 archive carries neither queue row origin records nor pull receipts. When the destination lacks proof of local creation, the retry is refused with `qitem_erased`.

A sender can submit distinct work when the sender, the row's recorded sender and the marker's origin are all known, and the sender names a different host from each of the other two. The row's recorded sender and the marker's origin can name the same host. That work can get a new ID. A later retry of proven distinct work follows its receipt, as described below. A receipt alone does not prove that the work is distinct.

A relay whose earlier delivery of the ID was accepted here under another ID can retry it. The receipt for the relay and the ID points to that item, and the retry gets that item without a write, as on a destination with no scrubbed row. If the item's work was erased, the retry is refused with `qitem_erased`. If the item is no longer a row, or a pulled item has a different payload, the retry is refused with `pull_receipt_conflict`. A create that must keep its ID and a create from an unknown sender never follow a receipt, and are refused with `qitem_erased`. A create from a seat on this host gets its own scrubbed row when this host has a record that the seat created that row. A receipt under this host's ID that records which create made it is checked: a seat's create follows its own seat receipt with no advisory, and neither create follows the other's receipt, so the create is then judged as distinct work or refused, as described above. Otherwise, a receipt under this host's ID that records no kind could be a seat's or a relay's, and the create follows it as it would on a destination with no scrubbed row. A push receipt sends the create to that item, and the repository's ordinary retry rule answers it: matching endpoints return that item with its text unchanged (with `qitem_body_not_saved` when the body differs), and different endpoints return `qitem_id_reuse`. A pull receipt returns that item for the same payload and `pull_receipt_conflict` for another. When such a receipt decides a seat's create, whether it returns an item or refuses the create, the response carries the advisory `receipt_match_unchecked`: the match could not be checked. A refusal also says so in its message. Because a receipt with no kind could belong to a same-host relay, a seat's create can receive a relay's row. An identical payload under such a receipt is an ambiguous match, not proof that the item is the seat's own work.

On an older destination, a local create retry could save the supplied text as new work under a new ID. That text could include erased content. If the destination does not support this readback or you cannot verify that it applies, use the read-only `rig queue show <qitemId> --full --json` on the destination to check the exact scrubbed ID. If the row is present, do not retry the create. If the lookup is inconclusive, resolve the destination state before retrying. Keep the original archive and its digest with any existing receipt.

A fresh export avoids this case when the source still knows that the marker is `staged-pull`. Markers of unknown kind can still be exported with the row.

## Reconciliation

`reconcile` takes the activation result, not the receipt, as `--receipt`, and accepts only the result of an online handshake. A confirmed item with no late changes closes as `superseded` with a cross-host successor. Changed items and notes or answers added after the fence are reported as `late_report` and left alone. The report includes the late transitions and, for confirmed transfers, the destination item in `ownerItem`: share the report with the current owner there, or append it as a history note to that item. Reconciliation does not automatically send work or notifications to either host.

`status` reports retained restrictions in `fenced` and lists the items still awaiting reconciliation separately in `reconciliationOwed`. A reconciled item remains fenced and cannot be reopened at the source. An empty ledger reports `recordsUnavailable`; it does not say no transfer happened. Destination `replay` checks restored items, erasure markers and imported history and reports what is missing without reconstructing or rerunning work.

Run `status` on the source to see `postReconciliationLateReports`: history added on retained fences after the first reconciliation, with an `ownerItem` where the destination item is confirmed. The supplement follows the status read like the rest of queue history, with or without an operator bearer, so a reader is never left unable to tell that late history exists (the same history is served by `GET /api/queue/:qitemId/transitions`); the read-only supplement does not modify the stored reconciliation or its exact retry.

## Limits

- No failover, heartbeat detection, replication or automatic routing between hosts.
- Receipts are not signed. A file can be edited; the digests tie records to each other, not to an identity.
- Workspace and transcript contents are not transferred.
- `rig queue import` stays stage-only. Discard a stage before activation with `rig queue staging discard`.
- The staged envelope stays in the destination database after activation, so the database remains sensitive for as long as it is kept.
