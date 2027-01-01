# Rename a stopped seat

`rig seat rename <seat> --to <pod.member>` changes one managed seat's name within its current rig on this daemon.
It keeps the node identity, open work, return routes, claim state, blockers, timers and conversation selection.
It leaves the seat stopped. The old name is free after the recorded moves finish, with no alias; a later seat
using that name does not acquire the renamed seat's work, grants or Slack conversations.
If its original pod now has no members, use `rig add <rig> <original-pod> <member-file>` to add a later holder to that
retained pod. `rig grow --new-pod` cannot recreate an already retained empty pod.

```sh
rig seat rename dev-maker@demo --to build.maker --dry-run --json
rig seat stop dev-maker@demo --reason 'new role name'
rig seat rename dev-maker@demo --to build.maker --dry-run --json
rig seat rename dev-maker@demo --to build.maker --reason 'new role name' --json
rig launch demo build.maker
```

After the rename, `rig launch <rig> <new pod.member>` resumes the saved conversation under the new name.
If the saved conversation cannot be resumed, launch reports the problem rather than silently starting a fresh one.

The preview is read-only and lists readiness, each affected work/return row, watchdog job, retained delivery,
binding, file pair and configuration reference (old and new), plus what stays unchanged. Apply takes a fresh preview under the native lifecycle lease;
the earlier dry run is advisory, not a reservation. Apply requires a reason and a managed sender, or `--operator`.
The target is a same-rig logical name, not a cross-rig address. The source may also be an exact durable node ID.

The CLI prints a rename ID before requesting apply. If the answer is lost, repeat exactly the same command with
`--rename-id <that-id>`. Retry uses the receipt's node, even if another seat now owns the old name. It finishes an
interrupted file or configuration move without moving new work or invalidating the later holder. An incomplete move also finishes
before that node's next native start; the old name cannot prime a seat folder while the move is unfinished.
Finish a pending move by explicitly starting that seat or retrying its rename. `rig up` leaves an intentionally stopped
seat stopped, and a daemon restart alone does not finish pending moves.
If the database rename committed but a move remains unfinished, HTTP returns `rename_committed_moves_pending`
with the exact retry command. This differs from `rename_refused_or_incomplete`, where no committed rename is identified.
An outside claim, self-attach, handover or runtime switch refuses with the same code until the moves finish.
If someone writes a recap under the new name before the files have moved, finishing the rename stops and names that folder. Move it aside and retry.

## What moves

The name, saved seat recipes and typed edges change together with identity-owned work in SQLite. Historical source,
actor and closed-row text stays historical. Slack conversation routing follows the original node, including cached
thread rebuilding and already-owed posts. Native local MCP grant seat references are pinned by the normal grant
writer before name release, without rotating a credential or changing capabilities. Its lock spans the database
cutover. Preview exposes grant names and seat references; credential bytes and credential checks are not returned.
If a later preflight fails, harmless identity pins can remain: they still name the same current seats.

Every saved session row using a released source address moves to the new name; other old spellings stay with the seat and are not freed.
An open unanswered question carries its lead when that lead was its destination. Other leads, answered or closed questions, and historical closing names stay as written, so existing answers remain readable.
Only a name the recorded node gave up in a rename follows that node. Other recorded names keep ordinary replacement behavior, including a renamed seat's current name after its node or rig is replaced.
Work inherited from a same-name predecessor also moves, unless that predecessor explicitly released that name.
Stream subscriptions (including exact self-ID filter tags) and unapplied stream dispositions follow the renamed seat; other topic tags stay unchanged. Unread items that matched before the rename remain readable once, in order; later items sent to the old name belong to its next holder.
The recorded stream position fixes exactly what was unread before each rename, even after a filter change; updated filters apply only to items after that position.
Creator notices use the item's minting generation when known; an unknown released creator uses existing recovery recipients.

Native host settings and Slack routes move through their existing writers. The same recorded list updates the running
gateway and Mission Control operator binding in place, without a connector or daemon restart. Built-in receiver defaults become explicit native settings.
Mission Control updates only for a recorded operator-setting move while its cached binding still names the old seat, using the setting's current value including environment overrides.
The six host settings are `agents.operator_session`, `agents.advisor_session`, `workspace.operator_seat_name`, `acp.to`,
`stream.intake` and `policies.idle_gate_qitem.opt_in_sessions`. Recovery replaces only references that still name the old
seat, preserving other edits, added list members and shifted Slack map entries. Preview and result retain the recorded list.
Resetting a renamed receiver to its default still follows that same seat, as does a running gateway that held its old name.
Only a rename first checks its Slack save in a private folder beside the real target, removing that folder after the check; a failed check leaves the real file untouched and the move pending for retry. If that folder cannot be created because of permissions or a read-only filesystem, the move saves directly. The final save uses the normal in-place writer, preserving the file's inode, access lists, ownership, permissions and links.
Preview checks the proposed saved and running Slack configuration with the writer's strict validation; an unsavable map or newer-version field blocks the rename before it commits.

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

An environment override naming the seat blocks apply. Preview names the launch variable and its replacement value:
OpenRig does not own that environment, so change the daemon's launch environment and preview again.
An existing stream subscription under the target name also blocks preview and apply; its read position is never overwritten.
Choose another name, or deliberately remove that reader's subscription with `rig stream unsubscribe <target-session>`
(for example, `rig stream unsubscribe build-maker@demo`), which drops its read position, then preview again.
Unfinished moves prevent deletion or removal. A plain stop of the rig remains available.

If the per-seat post-compaction instruction has a leading declaration naming the old seat, the preview asks you to
name the new seat there first. If you abandon the rename, put the old declaration back: the old seat ignores that
instruction meanwhile. Unlabelled instructions and a declaration already naming the target move unchanged.

## Known limits

Saved specs that name the old address as an escalation target are unchanged. A rig launched from one of those specs
escalates to whoever holds that address then; edit the spec to use the new name before launching it again.
Returns from another host addressed as `old@rig@thishost` can still land at the old name. Update those senders' return
routes through their owning host; local rename does not rewrite another host's configuration.

If an open notice about waiting work can no longer be read as a list and its recorded creator name was released,
the sweep rebuilds its list from pending unclaimed work at that destination. A mixed-creator list goes through
the existing recovery/operator route before the creator-only notice closes.

A node-aware MCP call carries its pinned caller node, including a chosen `as` seat. Local queue create and update
resolve its current name immediately before writing; an own-inbox wait follows that node through later reads, its
returned address and both start and final listening check-ins. Calls without a node and older daemons keep their earlier behavior;
a node disappearing after admission introduces no new refusal.

Other operations already in flight, including send, broadcast and cross-host forwarding, can still retain the earlier
caller name. Their transport, envelope and outbox work are outside this change. Re-run `rig_join` after a rename for
later requests, including for unchanged peers; previously issued handles are not remapped.

A restore that maps a saved seat onto a different node after a rename can use the saved seat's skill-storage identity.
Inspect the mapped seat's skill loadout before using it; rename does not reconcile that cross-node mapping.

A stream item written after a rename with an older timestamp can remain hidden from the renamed reader.

To return to the earlier name, stop the renamed seat and run a new preview and rename in the opposite direction.
The earlier name must be free. If another seat has taken it, choose another free name or resolve that seat through
its own lifecycle first. Do not edit node IDs, receipts, snapshots or native session files to undo a rename.
