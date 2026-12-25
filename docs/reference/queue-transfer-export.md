# Queue transfer export (proposed)

This is the source-side archive for [#3094](https://github.com/mvschwarz/openrig/issues/3094). It takes a point-in-time copy of selected queue work. It does not move that work: claims and dispatch continue as before, and reports recorded later do not appear in an earlier archive. Export neither reserves a destination nor requires transfer authorization.

## Select work on the source

The following command and flags are proposed. Run on the source host, with access to its local database. Name exactly one scope:

| Scope | Selects |
|---|---|
| `--whole-host` | The entire local queue and its erased ID and rig receipts, except known `staged-pull` markers that share an ID with a scrubbed row. Markers of unknown kind remain in the export. This flag takes no host argument. |
| `--rig <name...>` | Rows whose source or destination names one of these local rigs, including addresses qualified with the source's own host ID. Pass unqualified rig names. Named rig erasure receipts are included. |
| `--mission <id...>` | Rows with any exact `mission:<id>` tag. |
| `--slice <id...>` | Rows with any exact `slice:<id>` tag. |
| `--qitems <id...>` | Exactly these rows or their erased-ID receipts. If only some requested IDs match, the export refuses rather than returning a partial selection. |

Scopes include closed work. A scope that matches neither rows nor receipts warns on standard error and produces a valid empty archive. References to other work are left as written; they do not pull more rows into the selection. Mission and slice exports include erasure receipts for selected IDs and local rigs named by selected endpoints. A deleted ID with no remaining row has no tags to match: use `--qitems` to select it by ID or `--whole-host` to include its receipt.

```sh
rig queue export --rig workshop --preview
rig queue export --rig workshop --out workshop.queue.json
```

`--preview` prints the full unfrozen archive to standard output and reports `not_ready_for_activation` on standard error. `--out` writes a new private file without overwriting an existing one, then prints the selection and history counts on standard error. A later run reads a new snapshot. This is not the destination dry run, and it does not validate destination routes or conflicts.

The command opens the source database read-only. Set `OPENRIG_HOME` (and `OPENRIG_DB` if the daemon uses an override) to the same location the source uses. It refuses with `origin_identity_missing` when the store has no reconciled self-host identity. If the archive would exceed the limit (16 MiB by default, configurable with `--max-bytes <n>`), it refuses with `archive_too_large` and names the limit in bytes. Raising the limit can increase memory use. It never truncates a file to fit.

## What the archive contains

`openrig.queue-transfer/v2` holds the selected rows, including bodies, answers, lineage, return routes, claims and delivery facts. It includes both live and archived transition history, transition wake evidence and mission-control audit history, with source IDs, actors, provenance and notification facts. It preserves addresses verbatim. Wake and notification history is not an instruction to send anything. A scrubbed row keeps its scrub time. The erased content stays absent. Its transition notes are not exported, except two that a scrub on the source keeps, each as the scrub leaves it: a cross-host handoff's delivery record (see [queue erasure](queue-erasure.md)), and the daemon's note that a pulled reply was linked to its parent, which keeps only its fixed text (`reply linked to its parent`). The archive does not contain pending delivery intents, inbox entries, native sessions, transcripts, workspace files, evidence bytes, rig specs or fleet state.

The archive uses `openrig.queue-transfer/v3` when it carries both a queue row and an erasure marker with the same ID. Import keeps the records separate. The importer accepts v2 and v3. Older importers refuse v3 with `format_unsupported`; update the destination first. A known `staged-pull` marker that shares an ID with a scrubbed queue row stays on the staging host. The row travels with its scrub time. If a prior archive includes that marker, the source returns `archive_stale` when you ask for a new online receipt. Export again before requesting that receipt. A transfer with an existing receipt uses the archive that receipt names. An archive that carries no shared ID uses v2.

An older v3 archive can contain both a scrubbed row and its stage marker. The archive omits the marker kind. An existing receipt or offline attestation can activate that archive.

The destination refuses a create for the same ID when it finds a scrubbed row and a marker of unknown kind, unless it can verify a local retry or distinct work. A proven local retry can return the scrubbed row without a write. The same queue ID, source session and destination session must match. The destination must have a record that this host created the row locally. Evidence of delivery from another host, including a pull receipt for the row's local ID, prevents readback. The v3 archive carries neither queue row origin records nor pull receipts. When the destination lacks proof of local creation, the retry is refused with `qitem_erased`.

A sender can submit distinct work when the sender, the row's recorded sender and the marker's origin are all known, and the sender names a different host from each of the other two. The row's recorded sender and the marker's origin can name the same host. That work can get a new ID. A later retry of proven distinct work follows its receipt, as described below. A receipt alone does not prove that the work is distinct.

A relay whose earlier delivery of the ID was accepted here under another ID can retry it. The receipt for the relay and the ID points to that item, and the retry gets that item without a write, as on a destination with no scrubbed row. If the item's work was erased, the retry is refused with `qitem_erased`. If the item is no longer a row, or a pulled item has a different payload, the retry is refused with `pull_receipt_conflict`. A create that must keep its ID and a create from an unknown sender never follow a receipt, and are refused with `qitem_erased`. A create from a seat on this host gets its own scrubbed row when this host has a record that the seat created that row. A receipt under this host's ID that records which create made it is checked: a seat's create follows its own seat receipt with no advisory, and neither create follows the other's receipt, so the create is then judged as distinct work or refused, as described above. Otherwise, a receipt under this host's ID that records no kind could be a seat's or a relay's, and the create follows it as it would on a destination with no scrubbed row. A push receipt sends the create to that item, and the repository's ordinary retry rule answers it: matching endpoints return that item with its text unchanged (with `qitem_body_not_saved` when the body differs), and different endpoints return `qitem_id_reuse`. A pull receipt returns that item for the same payload and `pull_receipt_conflict` for another. When such a receipt decides the answer, whether it returns an item or refuses the create, the response carries the advisory `receipt_match_unchecked`: the match could not be checked. A refusal also says so in its message. Because a receipt with no kind could belong to a same-host relay, a seat's create can receive a relay's row. An identical payload under such a receipt is an ambiguous match, not proof that the item is the seat's own work.

On an older destination, a local create retry could save the supplied text as new work under a new ID. That text could include erased content. If the destination does not support this readback or you cannot verify that it applies, use the read-only `rig queue show <qitemId> --full --json` on the destination to check the exact scrubbed ID. If the row is present, do not retry the create. If the lookup is inconclusive, resolve the destination state before retrying. Keep the original archive and its digest with any existing receipt.

A fresh export avoids this case when the source still knows that the marker is `staged-pull`. Markers of unknown kind can still be exported with the row.

A transition can carry `writerRuntime`. OpenRig records it at the write when it can match the recorded writer's occupant generation to a managed launch or runtime switch. With no matching evidence, the field is absent. This includes writes relayed without origin runtime evidence and transitions written before this field existed. The runtime is a label, independent of authorization, model and review independence. It remains attached to the transition after the writer's seat changes runtime or retires. An older importer can read a valid v2 archive and drop this optional field because it inserts only the columns it knows.

The origin identity is `(hostId, mintedAt)`. There is no `origin.generation`: the numeric host counter shown in the v3 archive and receipt examples is not a source identity field. Activation ordering and the receipt format are described in [Queue transfer activation](queue-transfer-activation.md).

`origin.openrigVersion` is the version bundled with the exporting CLI; it can differ from the running daemon's version. `origin.schemaMigration` records the source database's schema migration.

The file uses compact UTF-8 JSON with keys in UTF-16 code-unit order. Rows are sorted by queue ID and transitions by timestamp then original transition ID. `digest.value` is lowercase SHA-256 hex over that canonical JSON with the top-level `digest` removed; `digest.coverage` names the format. Re-serializing the same archive reproduces its digest. A new export has a new ID and timestamp and need not have the same digest. The hash checks content; it is not authorization or a signature.

Treat the archive and preview output like the database: neither is encrypted, and a file can retain content scrubbed from the source later. Keep it only as long as needed, and use your own secure channel to move it. Staging, activation, fencing and reconciliation are not part of this command.
