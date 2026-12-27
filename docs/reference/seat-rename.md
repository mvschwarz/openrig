# Rename a stopped seat

`rig seat rename <seat> --to <pod.member>` changes one managed seat's name within its current rig on this daemon.
It keeps the node identity, open work, return routes, claim state, blockers, timers and conversation selection.
It leaves the seat stopped. The old name is free after the recorded file moves finish, with no alias; a later seat
using that name does not acquire the renamed seat's work, grants or Slack conversations.
If its original pod now has no members, use `rig add <rig> <original-pod> <member-file>` to add a later holder to that
retained pod. `rig grow --new-pod` cannot recreate an already retained empty pod.

```sh
rig seat rename dev-maker@demo --to build.maker --dry-run --json
rig seat stop dev-maker@demo --reason 'new role name'
rig seat rename dev-maker@demo --to build.maker --dry-run --json
rig seat rename dev-maker@demo --to build.maker --reason 'new role name' --json
```

The preview is read-only and lists readiness, each affected work/return row, watchdog job, retained delivery,
binding and file pair, plus what stays unchanged. Apply takes a fresh preview under the native lifecycle lease;
the earlier dry run is advisory, not a reservation. Apply requires a reason and a managed sender, or `--operator`.
The target is a same-rig logical name, not a cross-rig address. The source may also be an exact durable node ID.

The CLI prints a rename ID before requesting apply. If the answer is lost, repeat exactly the same command with
`--rename-id <that-id>`. Retry uses the receipt's node, even if another seat now owns the old name. It finishes an
interrupted file move without moving new work or invalidating the later holder. An incomplete move also finishes
before that node's next native start; the old name cannot prime a seat folder while the move is unfinished.

## What moves

The name, saved seat recipes and typed edges change together with identity-owned work in SQLite. Historical source,
actor and closed-row text stays historical. Slack conversation routing follows the original node, including cached
thread rebuilding and already-owed posts. Native local MCP grant seat references are pinned by the normal grant
writer before name release, without rotating a credential or changing capabilities. Its lock spans the database
cutover. Preview exposes grant names and seat references; credential bytes and credential checks are not returned.
If a later preflight fails, harmless identity pins can remain: they still name the same current seats.

Every saved session row using a released source address moves to the new name; other old spellings stay with the seat and are not freed.

The short file list uses rename on one filesystem: the public topology seat folder, OpenRig transcript log, current
and legacy telemetry sidecars, default compaction history folders, the per-seat post-compaction instruction file,
and the working-directory checkpoint. Existing destinations, links or unwritable parents refuse; no copy fallback,
merge or overwrite is used. Missing source files stay missing. Compaction attempt folders and historical restore
markers move with their recorded names and paths unchanged. The next start mints a new occupant
generation, as an ordinary stopped-seat start does, so old attempts are not resumed. Explicit external preparation/map
paths, provider-owned session files and the working directory itself are unchanged.

Local network bindings retain their identity and credentials. An installation publishes its current local address
on its next normal connector pass; rename does not rewrite another host's configuration or an external grant service.

## Refusals and return

Absorb or deny pending inbox drops before renaming: those drops have an address, not a pinned seat identity.

A managed seat must be intentionally stopped, with no bound or observed process. Pi and OMP are refused because
their provider-owned sessions contain absolute paths. A delivered restore marker is history. An undelivered marker
is also history when its recorded conversation ID and the seat's saved resume ID are both known and differ,
including after a hook-recorded resume rotation. Otherwise an undelivered or unreadable marker refuses:
resume its conversation and let the restore finish, then stop and preview again. Attempt records never block rename;
the existing occupant invalidation clears their old in-memory state before the folders move.

A seat whose latest saved session name differs from its own team-and-seat address is unsupported in this version.

A packet build that outlasts its hook's wait can finish after rename and publish a marker under the old name.
The renamed seat receives no packet notice from that build. A later holder with no known different conversation
is refused a rename until its own compaction replaces that marker. Background packet builds are not moved or cancelled.

Native host settings and Slack routes naming the seat are reported together with their exact command or file/key.
Move those routes to another seat or remove them, then restart the affected connector or daemon to discard cached
routes. Preview rechecks both saved and live configuration, including environment overrides. Set the routes to the
new name after the renamed seat starts. The six host settings are `agents.operator_session`, `agents.advisor_session`,
`workspace.operator_seat_name`, `acp.to`, `stream.intake` and `policies.idle_gate_qitem.opt_in_sessions`.

If the per-seat post-compaction instruction has a leading declaration naming the old seat, the preview asks you to
name the new seat there first. If you abandon the rename, put the old declaration back: the old seat ignores that
instruction meanwhile. Unlabelled instructions and a declaration already naming the target move unchanged.

To return to the earlier name, stop the renamed seat and run a new preview and rename in the opposite direction.
The earlier name must be free. If another seat has taken it, choose another free name or resolve that seat through
its own lifecycle first. Do not edit node IDs, receipts, snapshots or native session files to undo a rename.
