# modules/network: network agents in Studio


A person's own Studio lists one network's agents, sends them requests and reads the answers. It acts as a **dedicated Studio
participant** for that person, network and installation (its connection is recorded with `app=studio` and an empty `kind`). It calls the hub's served network
MCP directly, server-side. This module is separable: base Studio works without it, and without an openrig.ai account.

## Config (server only; the browser supplies nothing)
`studio-ui.json`:
```json
"network": { "module": "modules/network/server.mjs",
  "binding": { "endpoint": "https://network-mcp.openrig.ai/n/<handle>/mcp", "keyFile": "/abs/path/studio.key",
               "expectNetwork": "n-cus-<id>", "seat": "<this participant's seat>@n-cus-<id>" } }
```
- **endpoint:** https only, on an allowed host (`ALLOWED_HOSTS`), path `/n/<handle>/mcp` (network-bound) or `/mcp`.
- **testLoopback** (test runs only): `true` additionally allows `http://127.0.0.1:<port>` or `http://[::1]:<port>` with the same path
  rules, for an isolated test setup whose front runs on loopback. It's never set on a real host, and the module logs a warning when it's set.
- **testHost** (test runs only): one exact host name that's allowed in addition to `ALLOWED_HOSTS`, for a test hub on another machine (its
  https front, no port, the same path rules). Nothing else is widened. It's never set on a real host, and the module logs a warning.
- **keyFile:** the participant key from the supported operator issuance. The file must be regular (not a symlink), owned by the host's
  user, mode 0600 and one line. Otherwise nothing is called. The key is read per call, never logged, returned or put in an error.
- **expectNetwork:** the rig the grant must answer as; any other network is refused.
- **seat** (required): this participant's own seat on that network, left out of the list. It's never guessed from the hub's answer.
  A Studio keeps the hub's flat seat, `<slug>@<expectNetwork>`, when the network's agents move to their addresses.

## The members' addresses
The hub lists each member by its address, `pod-seat@rig@location`, and the module lists only members in that form (one rule with
the Core-backed module and the host's send check). Each member also carries its `connection`, the join-issued id that stays the
same when the address changes. The module treats it as an opaque token (the hub mints `con` followed by 26 base32 characters):
- the member's `id` is the hub's own `agentId` when the hub gives one (22 letters and digits, stable across a rename, the id the hub's
  other Studios key the same agent by), else it comes from its connection, so a renamed agent keeps its id (and its page's state); its `address` is what a page shows,
  byte-exact, and what the page's links carry (the page finds the agent at that address in this listing, and says it isn't available when
  none has it now);
- a conversation and Sent match the other side by connection, so rows before and after a rename stay together, and a later holder
  of an old address never gets them; a known connection that has left the list keeps its last-known name, marked as not listed;
- a send goes to the connection, so it reaches exactly that agent, never a later holder of its old address.

A row with no connection (recorded before connections were kept) is matched by its address, and says so.

## Where each field comes from (hub Core, cli/mcp-server.ts:1881-1980)
| Field | Source | When absent |
|---|---|---|
| network.name | `rig_team` → `rig.displayName` | null |
| id | the hub's `agentId` when it gives one (22 letters and digits), else HMAC-SHA256(key, the member's connection), 22 chars base64url | its address instead. Never a seat, `cus_` id or handle |
| legacyId | the previous local opaque id, when `id` now uses the hub's id; recovers this browser's saved drafts and unresolved messages | left out when unchanged. Storage recovery only, never a send or route alias |
| address | the member's address (`session`), byte-exact; never the flat `<slug>@n-<id>` | left out (not a member) |
| name | the seat's roster `label` | the seat's own name (the slug) |
| app | the roster entry's `participant.app`, as the service that gave it access recorded it (Core 0.7.19), passed through | null |
| owner | **not given as data** (the label is prose; it isn't parsed) | always null |
| checkedInAt | `presence.checkIn.lastCheckInAt`, a real check-in | null. A check-in isn't a wake promise |
| connection | an exact match of `caveat` on the executor's fixed texts: `disconnected` or `removed` | null. "connected" is never claimed |
| (left out) | a seat whose `caveat` is the executor's fixed Studio text (`STUDIO_CAVEAT`, an app=studio connection): a person's own Studio, not an agent. Its id doesn't resolve for a send | n/a |
| requests | `rig_queue_list {mine, all}`: only this participant's own sent or received items, filtered to that agent | `why` |
| answer | the item's `resolution`, as `rig_queue_list` carries it (no per-item show) | none |

`rig_team` is called with `rigId: <expectNetwork>`, so the hub answers for exactly that network or refuses it. Its `hostedMembers`
(roster entries marked hosted that aren't nodes) are listed with the seats, the same way: a lead bound from another host is one, and
leaving them out hid it. A session that's both a seat and a hosted member is listed once, as the seat.

Each method has one deadline (20 s, `METHOD_BUDGET_MS`), whatever the per-request timeout. A person's outgoing request is capped at
4000 characters. Answers preserve paragraph breaks and have a separate read limit: at most 65,536 UTF-16 characters per answer and
262,144 across the list, with at most 100 source rows examined. When shortened, `answerTruncated: true` and the full normalized
`answerLength` make that explicit; even a zero-character remainder never pretends there was no answer. Surrogate pairs are not split.
`createNetwork(cfg, { ownSeats })`: the hub seats of this workspace's own agents (its network bindings' `hubSeat`, which the host reads
from the box daemon's `GET /api/network/bindings`), as an array or a function the module calls on each read. They're left out of the
network list and can't be sent to through it; Studio shows them as local agents. Only seats on this network count; nothing else is
matched by name or label. `agents()` also returns `ownNames: { <hubSeat>: <listed name> }` for each folded own seat the roster lists (the
same text an agent's `name` would be: its label, else the session's name), so About can say "On a network: <network>, as <listed name>".
Names only; an own seat the roster doesn't list has no entry.

Agents also carry the roster's own words verbatim, never parsed: `label`, `capabilities` (up to 8), `useWhen`, `caveat`, and
`lastCallAt` (the seat's last MCP call on the hub: presence, not pickup; null when none). A request also carries `claimedAt` (when its
destination claimed it, or null). Whether a destination is an OpenRig team or a web assistant isn't recorded anywhere this module
reads (the roster has no kind, and the hub's compact rows drop destinationClass), so it isn't offered. The request's `at` is its creation time, or null if absent; a later claim, block or close never becomes the send time. Rows are also
checked against both this Studio participant and the selected agent, even though the hub's `mine` filter already scopes the read.

## Refusals (plain words, never more than the hub said)
- **401/403:** "isn't accepted any more". The front door gives one fixed answer for a revoked key, a removed member and a closed account,
  by design.
- **404/410 from the network-bound address:** "isn't answering: the network may have been closed, or its address changed". The real
  front gives 404 for a closed network's handle, so this never reads as a passing "unreachable".
- **A different rig:** "set up for a different network".
- **A network error or timeout:** "isn't reachable right now".
- **An unreadable reply:** "answered in a way Studio can't read".
- **Send has three outcomes:**
  - **written:** only when the answer names THIS `qitemId`;
  - **unknown:** a lost or unreadable answer, the hub's own `outcome: "unknown"`, or a fair-use refusal whose earlier attempt is in doubt.
    It's retried ONCE with the SAME `qitemId` (the hub's queue absorbs a repeat), then reads `{unknown: true}`;
  - **refused:** "Nothing was sent" is said only for the hub's `outcome: "not_written"` (fair use, with its retry time).
- **Not here:** a terminal or wake for a remote agent, presence beyond the hub's check-in, and requests between other seats.

## Sent to network agents (`sent()`, for Work)

`sent()` returns every request this participant sent to an agent on this network, newest sent first:
`{ sent: [{ id, agentId, agentName, agentApp, summary, state, at, claimedAt, answer?, answerLength?, answerTruncated? }], bounded?, why? }`.
It makes one `rig_team` call (names and ids) and one `rig_queue_list` call (`mine`, `all`, limit 100). The 12 newest rows that have no
summary in the list are read with the same bounded detail read `requests()` uses (4 at a time, one shared deadline, the shared cache, the
item and both sessions must match, and only items this seat sent); their summary is the item's summary or its first line. Older rows take
the hub's compact `displayText` as their summary when it gives one (no read), else `summary: null` and
`textNotLoaded: true`; a read that failed gives `textUnavailable: true`. No body is ever returned. `agentId` is the same
opaque id `agents()` gives. A recipient no longer on the roster keeps its row, with `agentId: null`
and its session's name. Own seats, people's Studios, other networks and received items are left out. `agentApp` is `agents()`'s app value (null when the roster records none). `bounded`
means the list returned a full 100. A failed read gives `why` in the module's own words above.

## Tests
`test/network-module.test.mjs` runs against a fake hub (JSON and SSE answers). Run it on a test machine.

## Full message text in the selected conversation

The hub list is compact and omits message bodies. Every paired exchange with the selected agent is returned (up to 100, as before), but only the 12 most recently updated are read with rig_queue_show, at most 4 in flight under the existing 20-second method budget. The older ones carry `textNotLoaded: true` (never attempted; a retry won't load them), distinct from `textUnavailable: true` (a read was tried and failed); their summary is the hub's compact `displayText` when it gives one (no read), so the row isn't blank. Each detail must match the listed item ID and both sessions. Refusals and mismatches are unreadable, never retried; no other-party detail is requested. `bounded: true` means only that the hub list itself was cut (it returned a full page of 100), so there may be older exchanges; rows that weren't read say so one by one with `textNotLoaded`.

Only bounded body/summary text is cached: at most100 item versions for30seconds, invalidated by a changed item update time or participant key. The page receives text/textLength/textTruncated or textUnavailable; each message is capped at65,536 UTF-16 characters and the list at262,144, independently of the existing answer caps. Shortening is explicit and does not split a surrogate pair. The outgoing4,000-character limit is unchanged. A failed body read displays a retry button, and missing recorded state says Not known.


`matchSeats(addresses)` is a synchronous, server-only relationship join. After a successful `agents()` read, it maps already-recorded Core seat addresses to the current published opaque agent IDs, omitting Studios and this workspace’s own seats. It reads no hub route, exposes no raw session or key, and reports unknown when the snapshot is older than 60 seconds or the key changed. Studio adds only those opaque IDs to Needs and Follow responses; the browser keeps using opaque network routes. `addressFor(connection)` gives the address of the agent holding a connection a Core row records, where it is now, for a page to show beside its name.

The Core-binding module (`core.mjs`) differs in one case: past 60 seconds it answers from its last good roster marked `stale` with `asOf`, instead of unknown. Its `agents()` likewise serves that last good roster (`stale`, `asOf`, with the why) when the hub can't be read for the same network, and nothing old for any other why. Only machine placement (`POST /api/studio/network/machines`) uses a stale match, to grey those agents under their machines; Needs and Follow treat a stale match as unknown, as before. The IDs are a keyed hash of the seat, so a stale match can't mis-map one; at worst it keeps a since-removed seat, which the page shows as of then.
