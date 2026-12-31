# Seat references during address changes

Seat addresses are reusable names. A node id identifies the seat that owns work. The identity part of an in-place
rename is in `packages/daemon/src/domain/seat-address-identity.ts`; lifecycle and connector effects compose with it.
This module does not start or stop a process and does not expose a command by itself.

New queue destinations and return routes, watchdog targets and outbox destinations record the local node when it can
be resolved. The additive ownership tables have no historical backfill: an old spelling alone cannot establish who
owned ambiguous legacy work. A preview inventories open work by those identities, or resolves unpinned references only
where the address has no competing historical owner. Closed queue rows and delivered/retired outbox entries stay out.

`SeatAddressIdentity.preview` reads only. Its digest covers the selected rows, claims, blockers, jobs and delivery
receipts. `carry` checks the complete inventory again in the transaction that changes the node's names. New work or
changed facts refuse the cutover. It keeps row ids, state, generation stamps, park metadata, watchdog schedules and
historical source/actor text. Pending and retained outbox messages keep their ids and guard identity; a sending,
failed or indeterminate delivery blocks the cutover until its existing receipt is settled. A stopped watchdog follows
because it can resume; a terminal watchdog remains historical.

The same transaction records the old spelling as released by that node, and records the carry's request digest.
Retrying its id returns without running the identity mutation again, even after another seat takes the spelling.
Reusing the id for another request refuses. An exception rolls back the entire database cutover. A release is never
an alias: live lookup, whoami, generation and resume-token mutation lookup must not route the freed name to its former
owner. Historical transcript lookup still uses saved names. A successor of a closed row inherits its pinned return
identity without editing the source row. For legacy closed work without a pin, a released return name is ambiguous:
the successor must name an explicit return instead of adopting that spelling's later holder. A row that reopens resolves
its pinned destination and return before creating a timer, claiming work or notifying an owner. New explicit unbound
references remain authored intent; unknown legacy references refuse with the existing create-and-close recovery.
Owed watchdog retries change destination and owner together, leaving in-flight or uncertain delivery untouched.

Local HTTP token grants can pin their explicit acting, further-acting and peer-seat references to node ids.
`previewGrantSeatIdentities` exposes names and identities plus a digest, never credentials or token hashes.
`pinGrantSeatIdentities` uses the existing token-file writer lock and can require that preview's digest. It changes no
token or scope. A reference already pinned to another node stays with that node when a later holder of the spelling
is renamed; unpinned grants for the later holder can be pinned independently. Pins can be written before the database cutover: if cutover fails, they still name the same seats.
The HTTP adapter resolves pins on each request, including calls in an initialized conversation. An unavailable acting
seat refuses the call; an unavailable peer is omitted with a server log note. A malformed `seatNodes` map refuses only
its grant and names it in the log; other malformed required grant fields still fail the file load. No pin falls back
to its old address. Roots, rigs, object permissions, person binding, owner/read-only flags and throttles stay as authored.

The lifecycle coordinator must still cover native continuity, filesystem storage, pre-cutover/in-flight requests and
connector publication before exposing a complete rename. The focused database and HTTP tests exercise this module's
contract; they do not prove a native harness restart or a running connector's cutover.
