# Queue and transport write check (`queue.write_check`)

An operator can have the daemon run a program of their own before each covered queue or transport write takes effect.
The program gets the write as JSON on stdin and answers with its exit code: allow, refuse, or (when it can't answer)
fail open with a diagnostic the CLI prints. The setting is off by default. Unset, nothing here runs and every route
behaves exactly as before.

## The setting

```sh
rig config set queue.write_check '["/usr/local/bin/check-write", "--policy", "/etc/openrig/write-policy.json"]'
```

- The value is an argv written as a JSON array string: the executable by absolute path, then its own arguments. It is
  never a shell string and never runs through a shell. This is the same form as the seat pool's `dispatch_guard`.
- `""` (the default) is off. The env twin is `OPENRIG_QUEUE_WRITE_CHECK`.
- `rig config set` and `POST /api/config` refuse a value that isn't a non-empty array of non-empty strings with an
  absolute first item. A bad value from the environment or a hand-edited `config.json` is dropped with a warning on the
  daemon's stderr, and the check stays off: an invalid value never runs something else.
- The daemon reads the setting on every request, so a change applies to the next write without a restart.

## What is checked

The check runs before these writes take effect:

| op | route |
|---|---|
| `queue.create` | `POST /api/queue/create` (local, forwarded to another host, staged for a pull receiver, or sent as a network request) |
| `queue.update` | `POST /api/queue/:id/update`, including `rig queue block` and closes |
| `queue.claim` / `queue.unclaim` | `POST /api/queue/:id/claim`, `/unclaim` |
| `queue.handoff` / `queue.handoff_and_complete` | `POST /api/queue/:id/handoff`, `/handoff-and-complete` |
| `queue.pull_accept` | `POST /api/queue/pull/accept` (the receiver accepting a pulled item) |
| `transport.send` | `POST /api/transport/send`, `/send-expected` |
| `transport.broadcast` | `POST /api/transport/broadcast` |

Each route runs the check after it has resolved who is writing, custody and the values it will actually write, and before
any effect, forward or stage. After the check, the route's own state and custody rechecks run as before, immediately
before the write.

These are not checked: the person-answer routes (`/answer-conversations`, `/relayed-answer`, `/delegated-decision`,
`/fallback`, the core app's answers and gateway inbound), Mission Control's `/action` (not a person-answer route: its
route and handoff verbs create a successor row with a caller-chosen body, and that row is not checked), `/pull/staged/push` (the sender
handing its own already-checked staged rows to a receiver), and every writer inside the daemon that doesn't go through
these routes (sweeps, the watchdog, workflows, a refused send kept as a queue row). Identity rules are unchanged: an
unsigned send is still allowed where it was allowed, and the checker sees `signed: false`.

These other queue write routes are not checked either (the check covers only the routes in the table above):

- `POST /api/queue/inbox/drop`, `POST /api/queue/inbox/:id/absorb` (absorbing an inbox entry creates a queue row, and
  that row is not checked) and `POST /api/queue/inbox/:id/deny`;
- `POST /api/queue/:id/tags` (a filing correction);
- `POST /api/queue/:id/clear-timer` and `POST /api/queue/:id/wait-stopped`;
- `POST /api/queue/erase`;
- `POST /api/queue/outbox/record`;
- `POST /api/queue/pull/v2/ack`.

## The checker's contract

The checker is started with no shell, in its own process group, with stdin, stdout and stderr as pipes.

- **Exit 0** allows the write.
- **Exit 75** (`EX_TEMPFAIL`) refuses it. The first line of stdout is the reason. Nothing is written, and the answer is
  HTTP 409 `{"error": "write_check_refused", "message": "refused by the write check on <host>: <reason>", "reason",
  "refusedBy": "<host>", "op"}`. The CLI prints that line and exits non-zero.
- **Anything else** (another exit code, a signal, more than 2 seconds, a program that can't be started) fails open: the
  write goes ahead and its answer gains `advisories: [{"code": "write_check_failed_open", "host", "message": "write check
  failed open on <host>: exited 3: <first stderr line>"}]`. The CLI prints it as an advisory line.

At 2 seconds the whole process group is killed. At most 4 KB of stdout and of stderr are read. A reason or diagnostic is
cut to its first line, ANSI escapes and control characters are removed, and it is capped at 200 characters before it goes
into a refusal, an advisory or a log line. A checker that exits without reading stdin is still judged by its exit code.

The daemon logs one line per check with the route, op, verdict, exit code or signal and time. It never logs the input,
the message text or the run token.

### Environment

The checker does not get the daemon's environment. It gets only `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `TZ`,
`TMPDIR`, `OPENRIG_HOME`, `OPENRIG_URL`, `OPENRIG_PORT`, `OPENRIG_HOST` (whichever of these the daemon has) and
`OPENRIG_WRITE_CHECK_RUN` (below). No tmux credentials, no tokens and no seat identity variables are passed.

## Input (version 1)

```json
{
  "v": 1,
  "op": "queue.update",
  "host": "host-a",
  "route": "/api/queue/:qitemId/update",
  "actor": { "session": "alpha@example-rig", "signed": true, "provenance": "transport:v1" },
  "target": { "qitemId": "qitem-example-1", "state": "in-progress", "destinationSession": "alpha@example-rig" },
  "fields": { "path": "state", "state": "done", "closureReason": "no-follow-on", "resolution": "shipped", "blockedOn": null },
  "nested": null,
  "forwardedFrom": null,
  "truncation": null
}
```

`fields` holds the values the route will actually write:

- create: destination, summary, body, priority, tags, blocker, target host;
- update: `path` (`append` for a note or summary on the state-preserving path, `state` for a state write), state,
  expected state, reopen, closure reason and target, note (as the repository will write it), summary, evidence ref, the
  final blocker (`null` when the update leaves blocked, which is a clear), the final resolution (the outcome appended only
  when an open row closes; otherwise the row's own), and a park's `wakeWatchdogId` and `wakeAfterSeconds`;
- claim and unclaim: the row and the actor;
- handoff: destination, target host, the successor's body, summary, evidence ref, priority and tags, and for
  handoff-and-complete the closing resolution;
- pull accept: the receiver's own normalized values: the source session and return route as attributed to its registry
  entry, the lineage it resolved and its own tags. `forwardedFrom` is `{"entry": "<registry entry id>", "senderHostId":
  "<the sender's own claim>", "hostIdMatches": true|false}`; the entry is the trusted name, the sender's id is data;
- send: sender, target and the text this daemon will type (after the reply-line correction), and for an enveloped send
  `exactText`, the message alone inside that text; broadcast: the sender and target this route derived, and the text.

`forwardedFrom` is `null` for a write no daemon forwarded. On a write another daemon forwarded (a create or handoff
successor forwarded here, a send or broadcast with `host`) it is that daemon's host id, as it named itself on the request
(its relay header, or for a handoff successor the header naming the daemon that minted the successor's id). It is the
forwarder's own claim, given as data. A forwarded create whose caller had no sender identity carries neither header, so
its `forwardedFrom` is `null`. A pull accept has the object form above.

Any caller can set `x-openrig-relay` and `x-openrig-minted-by` on a request; the daemon doesn't verify them. So a
non-null `forwardedFrom` is an unverified advisory and never identity, authority or an audit record, and `null` proves
nothing: it doesn't show that the write came from no other daemon.

### Size

The whole serialized input is at most 262144 bytes of UTF-8 JSON. When it would be larger, the text fields are cut,
`body` first, then a send's `exactText` and `text`, then `transitionNote`, `summary` and `resolution`, each at a code-point
boundary, until the input fits. A send's `exactText` is cut before its `text` because the text already holds the message,
so the text the daemon will type is kept as long as it can be. A large send is checked on its cut input, never refused for
its size.
The input then says so: `"truncation": {"limitBytes": 262144, "fields": {"body": {"originalBytes": 900000, "keptBytes":
261000}}}`. The checker still runs and can refuse a truncated write; size never fails open. When the input can't fit even
with every such field cut to nothing, the write is refused before anything is written: HTTP 409
`write_check_input_too_large`.

The queue and transport routes set no request-body limit of their own (read from the source; not measured), so a write's
text can be larger than this input.

## Each daemon checks its own effect

- A direct `--host` call (`rig queue update --host`, `rig send --host`, ...) reaches the destination daemon, which checks
  it if it is configured. The local daemon isn't involved.
- A forwarded write (a create or handoff forwarded to another host, a send or broadcast with `host`) is checked by the
  forwarding daemon before it forwards or stages, and by the destination before its own effect, if each is configured.
  The forwarding daemon checks the write's values as it resolved them, before the forward adds its own parts. A
  destination's refusal comes back unchanged: HTTP 409 with `refusedBy` naming the destination. A destination's fail-open
  advisory is added next to the source's own.
- The two checks don't see identical bytes. For a send with `host` (this daemon forwarding a send to a seat on another
  machine), the forwarding daemon's checker judges the bare message text. The forward then wraps it in the pane envelope
  (a `From:` line naming the sender with this host, a `Sent:` timestamp and a reply line), and the destination's checker
  judges that wrapped text, with the bare message beside it as `exactText`. This is acceptable because the added bytes
  are written by the daemon, not by the caller, and say only what the checker already has: the sender (`actor`,
  `fields.sender`), the target and the time it was sent. For a forwarded create or handoff successor the forward likewise
  adds daemon-written parts (the successor's id, the sender named with this host, the cross-host tags), and the
  destination checks the create as it received it.
- **A destination refusal can't promise that nothing was forwarded or staged before it.** For a cross-host handoff the
  successor is created first, and a refused successor leaves the source open. A row staged for a pull receiver is checked
  again by the receiver when it accepts it; the sender's approval doesn't stand for the receiver's policy, and a refused
  accept leaves the item staged on the sender.

## Nested writes and the recursion marker

A checker may itself run `rig queue ...` or `rig send`. For each run the daemon mints a random token, valid only while the
checker runs (and for at most 2.1 seconds), and passes `OPENRIG_WRITE_CHECK_RUN=<hostId>:<token>:<depth>` to the checker.

- The CLI copies it into the `X-OpenRig-Write-Check-Run` header, only on the covered write routes above and never on a
  read or another route. To the daemon that issued it, it sends the whole marker. To any other daemon (a `--host` call) it
  sends `<hostId>:-:<depth>`: the token never leaves the daemon that issued it. A daemon forwarding the request carries the
  same stripped form.
- A nested write skips its check only when the marker names this daemon and a token in its live set: the outer write is
  already being judged. An unknown, expired or stripped token, another daemon's marker or a forged depth never skips: the
  daemon runs its own check, at depth + 1, and shows it to the checker as `"nested": {"by": "<host>", "depth": n}`.
- A marker that can't be parsed is ignored (the check runs at depth 0) and logged.
- Above depth 3 the daemon doesn't start the checker and refuses: HTTP 409 `write_check_recursion_limit` ("write check
  recursion limit (3) reached; nothing was written"). A forged depth can only cause this refusal, never a skip.

A nested write carries no seat identity, because the checker's environment has none. It is accepted only where its route
already takes an actor named in the request (for example `rig queue update <id> --note "..." --source checker@external`,
recorded as claimed), and refused `actor_required` otherwise, as any unattributed caller is. The marker never grants an
identity.

### The outer write after a nested write

After the checker answers, a checked update, claim, unclaim or handoff compares what it showed the checker with the row
as it is now, with nothing awaited before the write: custody, the write target, the row's state and holder, the values
checked, and the row's transitions. A transition recorded by anyone else meanwhile refuses the write with
`qitem_state_changed` ("changed while the write check ran; nothing was written"). The checker's own nested note on the
same row is allowed; any other nested change to that row (a state, blocker, summary or resolution) refuses the outer
write. One exception, by design: a park toward a blocker on another host keeps its existing guard, which refuses when
anything newer was recorded on the row, so even the checker's own note refuses that park.
