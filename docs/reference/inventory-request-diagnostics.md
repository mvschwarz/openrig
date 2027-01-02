# Inventory request diagnostics

The private slow-operation log can correlate explicitly marked inventory reads.
This diagnoses future observations; it does not repair a timeout or establish the
cause of an earlier uncorrelated request.

Send exactly one `X-OpenRig-Diagnostic-Attempt` header containing a fresh lowercase
UUIDv4 on a `GET /api/rigs`, `GET /api/rigs/nodes`, or `GET /api/rigs/:id/nodes` request. The token is only a
correlation hint. It grants no authority, triggers no retry, and changes neither
the response nor its timeout. Invalid or duplicate tokens are ignored by the
observer. Do not copy the token to incidental identity or health checks.

Records use `schema: openrig.request-phase/v1` in the existing
`logs/slow-operations.jsonl`. Each process has an observation `epoch` and sequence
`seq`. An activation record carries the installed build stamp (`semver`,
`commit`, `dirty`, `builtAt`; each is null in an unstamped development build).
Each admitted request gets a distinct
`serverRequestId`, even if a caller reuses an `attemptId`. Routes are recorded as
`rigs_list`, `rigs_nodes`, or `rig_nodes`, never a rig name or full URL.

The phases are:

- `node_arrival`: the existing Node HTTP request listener ran. This is after HTTP
  parsing and JavaScript scheduling, not a socket-arrival timestamp.
- `hono_enter` / `hono_exit`: application middleware started/finished.
- `handler_enter` / `handler_exit`: the actual inventory handler started/finished.
  Gate rejection or read-through may have no local handler entry.
- `sql_begin` / `sql_end`: the root list's SQLite prepare/read, excluding row mapping.
  Other node-inventory queries are not individually traced.
- `response_finish`: Node completed its server-side response writes; this does not
  prove that the client consumed the body.
- `response_close`: records `headersSent`, `writableFinished` and status. A normal
  close after finish is not failure. A premature close does not identify its cause.
- `request_aborted`: only when Node emits that incoming-request event. A GET client
  timeout often appears as response close instead. Handler work can finish later.
- `trace_expired`: diagnostic state expired; the request was not canceled.

`elapsedMs` is process-local monotonic time since observation activation;
`requestElapsedMs` is since the request event. `utc` is a dated anchor. Never
subtract monotonic times across processes. A client's useful counterparts are its
logical start, actual fetch invocation, headers received, body completion, signal
abort and final outcome. Fetch invocation does not prove a socket write.

The existing 250 ms event-loop tick provides bounded recent timing context and
`event_loop_gap` records for tick intervals of at least 500 ms. The gap is reported
when the loop resumes. An indefinite stall or killed process cannot report its
end. This does not change the existing lifetime histogram or health verdict.

Diagnostic limits: 128 admitted requests per monotonic minute, 128 active traces,
16 distinct phases per trace, 60-second observation lifetime, 40 recent ticks,
1 KiB per record and 1024 outstanding diagnostic writes. Overflow drops diagnostic
observations, never requests. The existing 1 MiB log plus three rotated files and
0600 file modes apply. The worker writes asynchronously; HTTP observation never
waits for fsync.

Records carry cumulative `rejected` (admission refused), `expired` and
`observerErrors` counters and writer
`coverage` counters (`offered`, `enqueued`, `dropped`, `acknowledged`, `failed`,
`pending`, `recorderHealthy`). Writer counters describe the state sampled for that
record, not an acknowledgment of that record itself. Retained epoch/sequence
ranges can be read from the current and rotated logs; the log is not an archive.
A missing activation/tail, sequence loss, recorder failure, overflow, expiry or
rotated-away interval makes the corresponding coverage incomplete. Source tests
without the Node raw-request binding cannot establish Node arrival.

Missing arrival is unknown by default. Even a complete covered interval only
establishes that no matching JavaScript request event was observed there; it does
not distinguish a client that never sent from network, parser or event-loop delay.
HTTP status at handler exit is a prepared response, and status at finish/close is
server-side state. Neither replaces the client's header/body receipt.

The new format contains no payloads, auth or raw identity headers, URL parameters,
SQL text, bind values, native identifiers or raw exception messages. Legacy
slow-operation records keep their existing format: their `outcome: ok` indicates
completion of the observed operation and is not an HTTP-success assertion.

## Trace of state-changing requests (opt-in)

Start the daemon with `OPENRIG_MUTATION_TRACE=1` in its environment to record a line
for `POST`, `PUT`, `PATCH` and `DELETE` requests on its main port. The line is offered
once the request's handling has finished and its response is prepared: a request still
being handled has no line yet, and a daemon stopped before then writes none. The
variable is read once at startup; any other value, or none, leaves the trace off. There
is no `rig config` key for it. The optional guest activity port isn't traced.

Records use `schema: openrig.mutation-trace/v1` in the same `logs/slow-operations.jsonl`
under the OpenRig home. Each carries `at`, `method`, `path` (without the query string),
the response `status`, `sender` and the writer `coverage` counters described above.
Unlike the request-phase format, `sender` records a header value: the
`X-OpenRig-Session` the caller sent, or null.

`status` is the status the daemon prepared for the response, not proof the client
received it. A record is a request and that status, not a committed change, and
`sender` is what the request carried, not a verified identity. The trace uses the same writer and
limits as the diagnostics above: nothing is written on the request path, a record that
doesn't fit is dropped and counted while the request goes on, and a failure to record
never changes the response.

## How much the log keeps

`logs/slow-operations.jsonl` rotates when the next record would take it past its size: the live
file becomes `.1`, `.1` becomes `.2`, and so on, and the oldest kept file is replaced. Two settings
choose how much is kept:

| Setting | Default | Meaning |
| --- | --- | --- |
| `daemon.slow_operations_max_bytes` (`OPENRIG_SLOW_OPERATIONS_MAX_BYTES`) | `1048576` (1 MiB) | The size a file rotates past, in bytes. |
| `daemon.slow_operations_backups` (`OPENRIG_SLOW_OPERATIONS_BACKUPS`) | `3` | How many rotated files are kept beside the live one, from 1 to 1000. |

`max_bytes` is a whole number from 1 to 9007199254740991 and `backups` one from 1 to 1000.
`rig config set` refuses anything else and says what to write. Both are read once when the daemon starts, so a saved change applies at the next
daemon restart, and `rig config set` says so when a daemon is running. `rig config get` shows the
saved value and its source, and `/healthz` `slowOperations.maxBytes` and `.backups` show what the
running daemon uses. If a value in `config.json` or the environment isn't valid when the daemon
starts, such as a backup count over 1000, that value falls back to its default with a notice on
the daemon's stderr (it isn't clamped to the nearest allowed value), and the other value is still
applied. The daemon still starts, and the log stays bounded.

Disk use is about `(backups + 1) x max_bytes`. For example, 8 MiB with 6 backups is about 56 MiB,
not 48, because the live file counts too. A file passes `max_bytes` only when one record is larger
than `max_bytes`: a record is never split, so it is written whole in a file of its own. How much time the log
covers depends on how much the daemon records, so no size promises a period such as 24 hours.

Lowering `backups` doesn't delete anything: files numbered above the new count stay on disk and
are no longer rotated. Removing them is up to you.
