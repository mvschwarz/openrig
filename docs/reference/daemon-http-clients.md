# Writing a daemon client

What a program that talks to the OpenRig daemon over HTTP needs and can't read from `rig --help`: how to find the
daemon, its health route, which bearer token each route family checks, the event streams, and some route
details. It describes the daemon as it is. It adds no promise beyond what each section says, and route shapes not
listed here can change.

## Finding the daemon

`rig status --json` is the discovery surface. Its `daemon` object gives `state` and `reachable`, and `pid` and
`port` when they are known: a stopped daemon's response has no `port`, and a running daemon found through
`OPENRIG_URL` has no `pid`. `reachable` is `true` when the daemon answered its health probe, `false` when it is
positively down, and `null` when that isn't confirmed (see `rig status` in
[the command reference](../as-built/cli-reference.md#status)). It reads the recorded state and probes; it never
starts a daemon. A supervisor that keeps the daemon running reads it as described in
[Run the daemon under a supervisor](getting-started.md#run-the-daemon-under-a-supervisor).

The CLI itself finds the daemon in these orders:

- **Data commands** (everything that sends a request): `OPENRIG_URL` (or the legacy `RIGGED_URL`); else
  `$OPENRIG_HOME/daemon.json` when it holds a valid `pid` and `port`; else the config keys `daemon.host` and
  `daemon.port` (environment `OPENRIG_HOST` and `OPENRIG_PORT`), which default to `127.0.0.1:7433`.
- **Status** (`rig status`, `rig daemon status`): `OPENRIG_URL` (or `RIGGED_URL`) first, probed directly; else
  the state file below. If no state is read, probe the configured `daemon.host` and `daemon.port` instead (defaulting
  to `127.0.0.1:7433`).
- **Start and stop** (`rig daemon start`, `stop`): the state file, `$OPENRIG_HOME/daemon.json`, then the legacy
  `~/.rigged/daemon.json`.

`daemon.json` holds `pid`, `port`, `host`, `db` and `startedAt`. `rig daemon start` writes a new daemon's record
only after its health check passes, so while a start is pending, the file holds no record of the new daemon: it
may be missing, or hold an earlier daemon's stale record. It is the CLI's own state file, not a published
contract: prefer `rig status --json`.

## `GET /healthz`

The liveness and identity read. It always returns `status: "ok"` and `pid`. Every other field is present only
in the case named:

| Field | When it is present |
| --- | --- |
| `euid` | On platforms with effective user ids. A self-report for the CLI's owner check, not authentication. |
| `databaseWarnings` | When the daemon opened its database with warnings. |
| `semver`, `commit`, `dirty`, `builtAt` | On a stamped (released) build; a development run has none. |
| `selfHostId`, `selfHostIdSource` | After the boot reconcile has set this host's id. |
| `eventLoop` | When the event-loop monitor runs: `lagMeanMs`, `lagP99Ms`, `utilization` (0 to 1), `lastTickAgeMs`, `healthy` and `recent`. `lagMeanMs`, `lagP99Ms` (event-loop delay, in ms) and `utilization` accumulate over the monitor's run, from when the daemon started it; `recent` is the last few minutes (below). `utilization` is event-loop utilization, the share of time the loop was busy, not CPU use. If the monitor is stopped and started again, the utilization baseline resets at the start but the delay histogram isn't reset. `lastTickAgeMs` is the time since the monitor's last tick (it ticks every 250 ms) at the moment of the read, so it grows while the loop is blocked. `healthy` means `lagMeanMs` is under 250 and `lastTickAgeMs` is under 1,000; it doesn't read `recent`. So `healthy` combines the delay average over the monitor's run with the age of its latest tick, and doesn't summarize the recent window. A completed stall can coexist with `healthy: true`, while a high average can keep it `false` after ticks resume. To see recent completed gaps, read `recent.maxGapMs`, with `observedMs` and `warmingUp` for how much of the window was seen. `recent` describes the last 600 seconds from the monitor's own 250 ms ticks, and reading it resets nothing and doesn't change what another poller sees. `windowMs` is 600000; `ageMs` is how long the monitor has run, up to `windowMs`; `warmingUp` is `true` until it has run that long; `observedMs` is how much of the window was seen, from the tick intervals that lie wholly inside it, so it is below `windowMs` after a start or restart. `maxGapMs` is the longest finished interval between ticks that ended inside the window, at its full length (it can exceed `windowMs`), and `recent.utilization` is the busy share over the observed part. Both are `null`, not 0, when there is nothing to report. A block that hasn't ended yet is in neither (`lastTickAgeMs` shows it); it becomes a gap when the loop ticks again. While the loop is blocked `/healthz` can't answer, so `recent` helps only the next poll that gets through. |
| `routeTimings` | With `eventLoop`, for the routes the recorder names only: `GET /api/ps`, `GET /api/rigs`, `GET /api/rigs/summary`, `GET /api/rigs/:id/graph` and `GET /api/rigs/:id/nodes`. For each, `lastMs` is the duration of the last observed request, and `maxMs` and `count` accumulate since the daemon started. A route with no request yet has no entry. |
| `slowOperations` | When the slow-operation recorder runs. |
| `bind` | The bind plan: `mode` (`explicit` or `default`), `hosts` (the addresses bound), `tailscaleDetected`, and `ignoredRoutingHost` when a routing value was ignored. |
| `listeners` | The daemon's HTTP sockets as bound, each with `address` and `port`. The guest activity listener isn't included. |
| `stuckSweep`, `wakeLadder` | The heartbeats of the stuck sweep and the wake ladder, when they run. In `stuckSweep`, `findingsRouted` counts the findings created since the daemon started (an open finding a later pass finds again is not counted again), `findingsOpen` is how many finding rows were still open after the last pass, and `lastOutcome` is `findings` when the last pass created, found again or closed one, with no failed create, no finding left without a route and no task left for a later pass (otherwise it's `failed` or `partial`, as below). A complete pass with none of those actions is `clean`. Since 0.7.31 a pass with no failed create is `partial` when it left findings without a route (`findingsUndelivered`) or left tasks for later passes under `queue.stuck_sweep_max_rows_per_pass` (default 200; 0 means no cap), and `candidatesDeferred` counts the tasks left for later passes. The cap bounds the tasks a pass routes findings for: the pass still reads every task and records the overdue ones, except a task whose seat's delivery is held by an active [delivery drain](#per-rig-delivery-drain), which it skips. |
| `terminals` | Whether the daemon reaches its tmux server, from what it last observed (healthz doesn't call tmux). `state` is `ok`, `degraded` (a server doesn't answer) or `unknown` (none observed yet, or a server's last reading couldn't be made); each entry of `servers` has `socket`, `state` (`reachable`, `unreachable`, or `unknown` when the return probe couldn't be read: not held, with the loss it was watching in `lastLoss`), `since` (when that state began), `lastCheckedAt`, `transitions`, and in `cause` the tmux diagnostic while unreachable or why the reading is unknown. `status` stays `"ok"`: the daemon is up even when its terminals can't be reached. |
| `studio` | While the web UI is on and the daemon manages Studio. `state` is `starting`, `ready`, `failed` or `stopping`. A ready Studio has `url`, the address a person opens, `upstream` (the running Studio page's own local address), `mode` (always `local`), `apps.version` and `served` (`origins` and `publicOrigins`). A failed one has `reason`, and `command` when there's a command to run. `notice` and `serveConfig` appear when Core has one. [Local Studio](studio-local-install.md#finding-the-address-for-another-computer) describes the address fields. |
| `backgroundWork` | Running seats with a positively observed missing pane or session. Each entry has `nodeId`, `rigId`, `sessionName`, `state: "unknown"`, `reason`, `observedAt`, and `processes`: previously sampled descendants still matching their process identity, with PID, start time and executable name only. Arguments and paths are omitted. The list is not exhaustive: sampling gaps, unavailable process information, unobserved descendants, restarts and reparenting can leave it empty even when work remains. No process is stopped. `backgroundWorkUnavailable: true` means the diagnostic itself could not be read. |

## Rig summary, node inventory and node detail

Three reads give a program outside OpenRig its rigs and their seats: `GET /api/rigs/summary`, `GET
/api/rigs/<rigId>/nodes` and `GET /api/rigs/<rigId>/nodes/<logicalId>`. They are operational projections, not a
versioned contract: they carry no `schemaVersion`, and a release can add fields and values (see
[Telemetry](telemetry.md) for the versioned reads). The fields this section describes are the ones a reader can rely
on to mean what it says here; the answers carry many more, which are diagnostics and can change without notice.
Ignore fields you don't know, and read a value you don't know as unknown. The
[browser access boundary](browser-access.md) applies to all three.

### `GET /api/rigs/summary`

An array with one entry per rig, oldest rig first, computed from the database on each request (no cache). Archived
rigs are left out; `?includeArchived=true` adds them and `?archived=only` returns only them.

| Field | Meaning |
| --- | --- |
| `id`, `name` | The rig's id (use it in the node routes) and its name. |
| `nodeCount` | How many seats the rig has. |
| `lifecycleState` | `running`, `degraded`, `recoverable`, `stopped` or `attention_required`, folded from the seats' `lifecycleState` (below). Seats that are intentionally stopped or on standby aren't counted, and neither is a seat held before its first launch with no assigned work and nothing needing attention, so a rig whose every seat was stopped on purpose reads `stopped`, not `degraded`. A seat attached from an outside program counts as running. |
| `restoreLifecycleState` | The same fold over every seat, intentional stops included: what a restore would have to bring back. |
| `hasLiveAgents` | `true` when an agent seat's `sessionStatus` is `running` or `idle`; `false` when every agent seat's is `null`, `stopped` or `exited` (or the rig has none); `null` otherwise (a `detached` or `attached` seat, say). |
| `archivedAt` | When the rig was archived, else `null`. |
| `latestSnapshotAt`, `latestSnapshotId` | The newest snapshot, `null` when there is none. |
| `hasServices` | Whether the rig declares services. |

### `GET /api/rigs/<rigId>/nodes`

An array with one entry per seat, or 404 with `error` when no rig has that id. It is built on each request from the
daemon's records and from observations the daemon already holds; by default no seat's pane is captured for it.
`?full=true` also captures the pane of a seat that has no other activity reading, `?refresh=true` first re-samples
context usage (and implies `full`; it answers 502 `context_refresh_failed` when that fails), and `?model=false` skips
the model observation. `GET /api/rigs/nodes` returns the same entries for several rigs (below).

Identity: `nodeId` (stable across handovers), `rigId`, `rigName`, `logicalId` (the seat's address in the rig),
`podId`, `canonicalSessionName` (`null` before the seat has a session), `runtime` (`null` for a seat with none) and
`nodeKind` (`agent` or `infrastructure`). `hostSelfId` is this host's id, `null` until the daemon's boot reconcile
has set it.

Whether the seat runs, and whether that was meant:

- **`sessionStatus`**: the current session's recorded status (`running`, `detached`, `exited`, `superseded`, and
  others), `null` when the seat has no session. A running session confirmed missing reads `detached`, and one whose
  pane exited reads `exited`. A seat attached from an outside program (`rig attach`) reads `attached`; OpenRig can't
  see that seat's process.
- **`lifecycleState`**: `running`, `detached`, `recoverable`, `attention_required`, or `unknown` for a seat attached
  from an outside program, whose liveness OpenRig can't see (its `externalAttachment.liveness` is `unknown`).
  [Agent state taxonomy](agent-state-taxonomy.md) describes these values.
- **`intentionallyStopped`**: `true` when the seat was stopped on purpose and the stop is confirmed (its session has
  ended and it has no binding), or when a stop was recorded before the seat's first start (`stoppedBeforeFirstStart`
  then says when and why). A seat that is down and not intentionally stopped reads `false`. While a requested stop
  isn't confirmed yet, `stopRequested: true` is present instead; a seat stopped to standby has `standbyStopped: true`
  instead of `stopRequested` (its `intentionallyStopped` can still read `false`). `stopRequested` and `standbyStopped`
  are omitted when they don't apply.
- **`startupStatus`**: `pending`, `ready`, `attention_required`, `failed`, or `null`. **`startupCompletedAt`** is
  when the current session's startup completed, `null` until it has. **`sessionStartedAt`** is when the current
  session began, `null` without one. **`latestError`** is the message of the seat's newest recorded startup failure,
  `null` when the recorded startup status is `ready` or none is recorded; it can come from an earlier session than
  `sessionStartedAt`'s.

What the seat is doing:

- **`agentActivity`**: `state` (`running`, `needs_input`, `idle` or `unknown`), `reason`, `evidenceSource`,
  `sampledAt`, `evidence`, and on some readings `eventAt`, `stale` and `fallback`. Its freshness is below.
- **`activityState`**: the arbitrated state from [Agent state taxonomy](agent-state-taxonomy.md) (`activity`,
  `display`, `needsInput` and the rest); `null` when the daemon has no state for the seat or its session is confirmed
  gone, and omitted when the seat has no session name or the daemon doesn't compute it.
- **`needsAttention`** (`true` or `false`) is the daemon's attention predicate, the one the rig's attention count
  uses. **`arbitratedNeedsInput`** is `true` when input is observed to be needed, `false` when observed not to be,
  and `null` when there is no authoritative answer; never read `null` as `false`.
- **`lastActivityAt`**: when the seat's tmux pane last produced output, as tmux reported it at the daemon's last
  poll. `null` when there is no observation (never polled, or not in tmux) or its session is confirmed gone; omitted
  when the seat has no session name (and none is confirmed gone) or the daemon doesn't observe terminal activity.
  Output is bytes on the pane, not proof the agent is working. **`terminalActive`** is that poll's verdict (`true`,
  `false` or `null`), `false` with no poll when the session is confirmed gone, and omitted as `lastActivityAt` is. It
  is computed at poll time and is not re-aged: if the daemon's tmux reads start failing, the last `true` can stay.
  Read `lastActivityAt` against your own clock instead.
- **`hasAssignedWork`**, **`assignedWorkCount`**, `pendingWorkCount`, `inProgressWorkCount`, `blockedWorkCount`: the
  queue items addressed to the seat that are pending, in progress or blocked. They come from the queue only and say
  nothing about whether the seat is working.

### Freshness, and reading `agentActivity`

`agentActivity` is the best reading the daemon has when it answers, and it says when it can't tell. `sampledAt` is
the time the reading applies to, which depends on where it came from:

| `evidenceSource` | Reading | `sampledAt` |
| --- | --- | --- |
| `runtime_hook` | The agent's own newest hook. It counts for 5 minutes after the hook's `eventAt`; older, it reads `state: "unknown"`, `reason: "stale_runtime_hook"`, `stale: true`. A hook from another occupant of the seat, or one whose occupant can't be established, reads `unknown` with `stale: true` and a `generation_…` reason. | The time of the request. The hook's own time is `eventAt`. |
| `pane_heuristic` | The daemon's latest classification of the pane's text, used only while the daemon checked it less than 5 seconds ago. | When the pane was captured. |
| `terminal_activity` | `running`, `reason: "window_activity_motion"`: the pane produced output within the seat's silence window, measured against the request's clock. It lifts an `idle` or `unknown` reading, never a `needs_input` one; silence never makes a seat idle. `evidence` is the raw output time. | The daemon's last poll of the pane. |
| `session_registry` | `state: "unknown"`, `reason: "no_runtime_hook"`, `fallback: true`: no other reading exists (on the default path, without `?full=true`). | The time of the request. |
| `tmux_session`, `pane_process` | `state: "unknown"` with `reason` `session_missing`, `session_missing_tmux_unavailable` or `pane_exited`: the session or pane is confirmed gone. When the daemon couldn't reach tmux on its last check, an `idle` reading reads `unknown`, `reason: "tmux_unavailable"`. | When the absence, or tmux's unavailability, was observed. |

A pane capture (`?full=true`, and the detail route) can give other readings with its own `evidenceSource`.
`sampledAt` is not when the agent last did something: for a hook reading it is the request time even when the hook
is minutes old. To age a hook reading use `eventAt`; to age terminal output use `lastActivityAt`.

An unavailable or stale reading isn't idle, stopped or working:

- `state: "unknown"`, `stale: true`, a missing `agentActivity`, and a `null` `activityState`, `terminalActive`,
  `lastActivityAt` or `arbitratedNeedsInput` each mean the daemon doesn't know. Show them as unknown.
- `idle` and `running` hold only for the reading's own time. A reader that keeps a reading must age it itself.
- Whether a seat is stopped, and whether on purpose, is `sessionStatus`, `lifecycleState` and `intentionallyStopped`,
  never `agentActivity`. A seat just stopped can keep its last hook's `idle` or `running` for up to 5 minutes, until
  the hook ages out or the daemon confirms its session gone; after that its activity reads `unknown`.

### `GET /api/rigs/<rigId>/nodes/<logicalId>`

One seat, by its `logicalId`; 404 with `error` when the rig or the seat isn't found. It has the fields above, with
these differences:

- Its `agentActivity` captures the pane of a seat with no hook reading, as `?full=true` does, and doesn't use the
  daemon's cached pane classification.
- It has no `activityState`, `assignedWorkCount`, `inProgressWorkCount`, `blockedWorkCount`, `modelObservation`,
  `turnResults` or `remoteControl`. `hasAssignedWork` and `pendingWorkCount` are present.
- It adds seat details the list leaves out, such as `binding`, `startupFiles`, `recentEvents`, `peers`, `edges` and,
  for a seat with a session, `currentQitems` (up to three items in progress). These are diagnostics, as above.
- `latestHookActivity` is present when the runtime hook store is available and the seat has a canonical session. The
  field keeps the accepted event sequence and occupant provenance independently of the pane and motion projection in
  `agentActivity`. A missing hook reads `null`. It is aged as `agentActivity`'s hook readings are, so check `stale`
  and `eventAt` before use.

## Bulk rig nodes

`GET /api/rigs/nodes` returns `{ rigs: Record<string, NodeInventoryEntry[]> }`, projecting the same per-rig payload as `GET /api/rigs/<rigId>/nodes` for each selected rig. It accepts `?full=true`, `?refresh=true`, `?model=false`, `?includeArchived=true`, and `?ids=...`:

- Omitted `ids` or empty/whitespace-only `ids` (`?ids=`): selects all non-archived rigs (or includes archived rigs when `?includeArchived=true`).
- Non-empty `ids` (`?ids=a,b`): splits on `,`, trims each token, drops empty tokens, and deduplicates preserving first-seen order. `?ids=,` has no non-empty tokens and selects no rigs (`{ rigs: {} }`).
- Unknown rig IDs in `ids` are omitted from `rigs`; existing rigs with no nodes are included with `[]`; explicit `ids` can select archived rigs even without `?includeArchived=true`.

## Bearer tokens

`OPENRIG_AUTH_BEARER_TOKEN` is not a global authentication layer. Only routes that explicitly apply a bearer
check require that check's configured token. Other routes can have their own requirements, including the
[Browser access](browser-access.md) boundary and Core app credentials; absence from the list below does not
mean a route has no checks.

The daemon reads these two bearer-token settings from its environment at start:

- **`OPENRIG_AUTH_BEARER_TOKEN`** checks Mission Control's write routes (`POST /api/mission-control/action` and
  `/notifications/test`), the `/api/hosts` writes (`add`, `update`, `remove`, `pair`, `pair-decision`) and `GET /api/hosts/pair/<pairId>`, the `/api/rig-mode`
  binding writes, every `POST /api/queue-transfer` route, the `/api/network` writes (`POST /bindings`,
  `POST /installations`, `POST /installations/<id>/unenroll`, `PATCH /bindings/<id>` and `POST /bindings/<id>/credential`,
  `/disconnect` and `/requests`;
  `GET /bindings` checks no bearer token), `POST /api/apps/v1/credentials` and `DELETE /api/apps/v1/credentials/<id>`, and
  `POST /api/gateway/slack/forwarded`, a shared Slack app's relay. The other `/api/apps/v1` routes take a Core app
  credential instead; see [Core app](core-app.md). `rig host pair` hands this token to the paired machine, so a daemon
  that will be paired with needs it set (see `rig host pair` in [the command reference](../as-built/cli-reference.md)).
- **`OPENRIG_TERMINAL_BEARER_TOKEN`** checks every `/api/transport`, `/api/compaction` and `/api/startup` route, `POST
  /api/terminal/follow`, `/viewer/ensure`, `/open-all` and `/close-all`, and every `GET /api/terminal/<name>` route, the terminal websocket
  included. It also checks these seat routes:
  - `GET /api/rigs/<rigId>/nodes/<logicalId>/preview` and `POST /api/rigs/<rigId>/nodes/<logicalId>/open-cmux`;
  - under `/api/sessions/<session>`: `GET /preview`, `/generation-record`, `/generation-record-expected` and `/generation-record-session`, and `POST
    /reconcile`, `/repair-missing-pane`, `/clear-attention`, `/resume-token` and `/unclaim`.

  When the daemon is bound to an explicit address (`rig daemon start --host`) that isn't loopback or a tailnet
  address, and this token isn't set, these routes check `OPENRIG_AUTH_BEARER_TOKEN` instead.

Whatever starts the daemon gives it these settings: a supervisor's unit, or the shell that runs `rig daemon start`
(or `rig up`, `rig start` or `rig context` when one of them starts the daemon). A daemon started another way than
before can have different checks. `rig daemon start` and `rig daemon status` say what the running daemon's checks
had when it started, and so does `daemon.bearerChecks` in `rig status --json`, never a token:

- `operator` is `configured`, `empty` or `absent`. `empty` means `OPENRIG_AUTH_BEARER_TOKEN` is set to an empty or
  blank value: the check still runs, so a request with no bearer gets 401;
- `terminal` is `configured`, `operator` (it checks the operator token, as above) or `absent`;
- either is `unknown` when no `daemon.json` record of them is confirmed for that daemon: one an earlier version
  wrote, one whose PID `/healthz` doesn't name, a `/healthz` that didn't answer, or a daemon reached through
  `OPENRIG_URL`.

`/healthz` and `/api/views` check neither token, so a request to them that succeeds says nothing about these checks.

By default, the daemon binds to loopback and the tailnet address when Tailscale is active. An operator-selected
bind (`rig daemon start --host`, the file's `daemon.host` setting or `OPENRIG_BIND_HOST`) can expose it on
other networks. Startup requires a non-empty operator bearer token for an explicit bind outside loopback and
tailnet (including hostnames that resolve outside them). Satisfying that startup check does not add bearer checks to other routes.

**Keep the daemon off the internet.** Anyone who can reach a listener can use every route that checks neither token,
such as `/api/queue`, `/api/files` and `/api/config`. Keep the default binds, and use Tailscale ACLs to decide which
machines reach the tailnet address. When the daemon listens on a public address, or on `0.0.0.0` or `::` on a machine
with a public interface address, `rig doctor` (check `daemon_exposure`), `rig daemon status` and the daemon's log at
startup say so and name the address. The log does the same for the guest activity listener when
`OPENRIG_GUEST_ACTIVITY_HOST` widens it, because `/healthz` doesn't report that listener. To fix it, run
`rig config reset daemon.host` (or `rig config set daemon.host 127.0.0.1` for this machine only), unset
`OPENRIG_BIND_HOST` (or `OPENRIG_GUEST_ACTIVITY_HOST`) where the daemon starts, then restart the daemon. These checks
read address ranges only. Firewalls, NAT and port forwards aren't visible to them, and a tunnel or reverse proxy
(cloudflared, Tailscale Serve or Funnel, `ssh -R`) delivers outside traffic from loopback, so a clean result doesn't
show that the internet can't reach the daemon.

The `/api/transcripts` routes (`GET /api/transcripts/<session>/tail`, `/grep` and `/full`) do not check either
of these bearer tokens. On the default binds (loopback, and the tailnet address when Tailscale is active),
a client that can reach the daemon can read them. The [Browser access](browser-access.md) boundary still applies.

Pairing-request routes `POST /api/hosts/pair-request`, `GET /api/hosts/pair-requests` and
`GET /api/hosts/pair-request/<pairId>` do not check the operator bearer. They are open by design: a requester
does not yet have the paired machine's token. They remain subject to their pairing workflow and the
[Browser access](browser-access.md) boundary.

When one of the two bearer checks has no configured token, that check passes the request through. Other
route-specific requirements still apply. Send a token as `Authorization: Bearer <token>`; the
`GET /api/terminal/<name>` routes, the websocket included, also take `?token=<token>`. The CLI sends the terminal token from `OPENRIG_TERMINAL_BEARER_TOKEN`,
or else from the file `$OPENRIG_HOME/terminal-token`, which the person writes; the daemon doesn't create it. `rig host
approve|deny`, the TUI's answers to asks and the MCP tool `rig_question_answer` (on the answer's writes only) send
`OPENRIG_AUTH_BEARER_TOKEN` from their environment (`rig host` also takes `--bearer`), and otherwise the terminal token;
refused for want of it, `rig host` and the TUI say what to set.

A configured bearer check rejects a wrong or missing token with HTTP 401. The shared bearer middleware returns
`{ "error": "unauthorized", "message", "what_failed", "why_it_matters", "what_to_do" }`; the seat routes above
use this shared body. The Core app API also has its own credential errors; see [Core app](core-app.md).
`/api/startup` replaces an authentication failure with `{ "ok": false, "code": "terminal_auth_unavailable",
"freshAllowed": false, "message" }`.
The `GET /api/terminal/<name>` routes, the websocket included, answer `{ "error": "unauthorized", "hint" }`. A valid configured bearer token in the Authorization header can pass the browser boundary's target-name check
for a well-formed but unaccepted Host. It cannot pass a malformed Host or a refused Origin; see
[Browser access](browser-access.md).

The terminal WebSocket API is available even when `ui.enabled` is false. That setting controls Studio and
the older web UI's pages and assets, so a separate UI or client can use terminals while those remain off. The existing
terminal bearer and [Browser access](browser-access.md) rules still apply.

## Bearer tokens for another machine

A host entry in `hosts.yaml` records where the token for THAT machine comes from, never the token itself. Whichever process sends the request reads the pointer: the daemon reads it for its own requests to another machine, and a `rig` command that reaches another host reads it from the shell it runs in (`resolveRemoteBearer` in `packages/cli/src/host-registry.ts`). For an `http` entry the two pointer fields are optional and mutually exclusive:

- **`bearer_env`** names an environment variable the sending process reads, so `bearer_env: HUB_SECRET` sends the value of `$HUB_SECRET`;
- **`bearer_file`** names a file the sending process reads, so `bearer_file: /home/me/.openrig/secrets/host-hub.token` sends that file's trimmed contents.

With neither field the entry is anonymous: no `Authorization` header is sent, which is what a daemon with no bearer configured needs. `rig host pair` fills in the second form with the token the other machine handed over, at `$OPENRIG_HOME/secrets/host-<id>.token`.

A pointer's name or location does not say whose credential it is. The person running the daemon chooses where that token lives, and it may sit outside `$OPENRIG_HOME`, behind a link, or in a variable with any name. The field to read is the entry's `url`: the pointer should hold the token of the daemon listening there.

The value behind the pointer is sent as `Authorization: Bearer <token>` on every cross-host read and write, so a pointer and a `url` belong together. Never put a token value in `hosts.yaml`. The registry holds pointers, and a value there would put the secret in plain text in a file the rig reads and may copy.

### Extra request headers for one machine

When a machine's daemon sits behind something that needs its own headers, such as an access gateway's service token, an `http` entry can name **`headers_file`**. Set it with `rig host add --headers-file <path>` or `rig host edit <id> --headers-file <path>`; an empty string clears it.
- **The file:** one `Name: value` header per line, with blank lines skipped. It can't set `Authorization`, `Host`, `Content-Type`, `Content-Length` or OpenRig's own `X-OpenRig-*` headers, since the request sets those itself.
- **Reading:** the sending process reads it for each request, as it reads `bearer_file`. A file that's missing, empty or malformed stops the request before anything is sent, and the error names the file and line, never a value.
- **Where the headers go:** to that entry's `url` only, on registered-host HTTP requests: the daemon's reads, writes and forwards, its terminal relay and the socket's handshake, and the CLI's `--host` commands. Pairing from a pasted URL (`rig host pair <url>`) does not read a registered host's headers file.
- **Redirects:** with these headers, a redirect isn't followed, because fetch would carry them to the new address. A JSON request reports `redirected (HTTP <n>); not followed`, and a raw read passes the redirect response through as the machine sent it.
- **Permissions:** keep the file `0600`. `rig host doctor <id>` warns when other users can read it; nothing refuses it.

## Conditional terminal input

`POST /api/transport/send-expected` accepts `session`, `text`, `expectedIdentity`, optional `expectedActivity`,
and optional `deliverNowOrNotAtAll` (boolean, default false).
An older daemon can accept this endpoint while ignoring `deliverNowOrNotAtAll`. A client requiring now-or-not-at-all
delivery must establish support for the option before sending, for example from a known build containing it.
If support is unknown or absent, the client must report that limitation and not send the input.
With `deliverNowOrNotAtAll: true`, a new admission that would have to wait returns HTTP 409 with `ok: false`, `sent: false`
and a reason identifying the hold, draft, busy input lease, idle wait or pending native input. For that new admission,
no message or expected-identity constraint is kept for later delivery, and no input is issued.
Reusing an existing native request ID returns its existing receipt before this new-admission refusal, unless the ID
has a stored activity condition: that reuse returns `delivery_already_attempted` before receipt lookup, even when
the retry omits the condition. Neither result withdraws or cancels the original input still pending for the runner.
Immediate delivery keeps the ordinary input checks. If input may already have started before a later check refuses it,
the response instead reports `inputPhase: "attempted"` or `"written"`; it does not claim cancellation and never retries that input.
Omitting the option or setting it to false preserves ordinary retention behavior. An ordinary activity-bound send whose load-buffer fails is recorded as `failed` (retryable) rather than `indeterminate`, because no input was issued.

Use the event's `seq` and `activity.generation` from the daemon's event stream as `expectedActivity.eventSeq` and
`expectedActivity.occupantGeneration`. The node detail exposes the latest stored hook's identity as
`agentActivity.eventSeq` when it can read that hook.

The daemon checks the accepted activity at the last tmux checks before the paste and Enter. A known newer event
returns HTTP 409 with `reason: "expected_activity_superseded"`. `inputPhase: "not_reached"` means nothing was
pasted. `inputPhase: "written"` means the paste went in and the daemon withheld Enter. If the paste's outcome
is unknown, `inputPhase: "attempted"` records that uncertainty. Inspect the composer before acting in either
case where the paste may be present. Activity-bound sends do not automatically paste again or press Enter again.

A matched condition appears as `activityCondition: "matched"`. If the event is missing, too old, unreadable,
or ambiguous, the ordinary conversation, occupant and input checks still apply. The result then includes
`activityCondition: "unchecked"` and a warning. The native input channel cannot perform this tmux timing check
and reports it as unchecked. A confirmed event for a former occupant fails the existing identity check. Omitting
`expectedActivity` keeps the ordinary conditional send. An activity-bound delivery ID retains its condition even
if a later request leaves it out. A held activity-bound send stays available for explicit inspection, and an ID
that may already have written input cannot start a second attempt.

The check covers activity the daemon accepted by that point. A hook can still arrive after the final check.
See the [Claude server error recovery recipe](claude-stopfailure-recovery/README.md) for an opt-in client.

## Event streams

All of them are server-sent events (`text/event-stream`):

- **`GET /api/events`**: the daemon's event log, stored events only. `?rigId=` limits it to one rig. Each event
  carries `id: <seq>`. `view.changed` is not stored, so it does not appear here, live or replayed; `view.changed`
  rows stored by older versions still replay until an events retention (a separate change) removes them.
  Without `Last-Event-ID`, `?replay=<n>` first sends the newest `n` stored events (`0`: none, live events only);
  `?replay=all`, no `replay`, or any other value sends the whole log first. A `Last-Event-ID` header (what
  `EventSource` sends when it reconnects) sends the events after that id instead, whatever `replay` says.
  Live events that arrive during the replay follow it, without duplicates.
  When a person clicks an answer on an ask with questions (in Steering, the Feed, Slack or an MCP client), or answers
  one of its questions in their own words through the Mission Control answer action, the stream
  carries `queue.answer_recorded`: `{ qitemId, actorSession, questionId, answered, questions, complete, summary }`.
  `complete: false` means the set is still partial: the ask stays open, and its answers haven't gone back yet. The
  event carries ids and counts, not the choice; read the ask for its `humanAnswers`. A click that changes nothing (the
  same option again) has no event, and neither does a typed reply that closes the whole ask (a Slack thread reply,
  `closeAsk`, or words with no question named on a one-question ask), which settles it through its own `queue.updated`. The event is recorded after the answer: if it can't be recorded, the answer still stands, so a
  client that re-reads the ask after a gap still sees it.
  A queue create the daemon refuses leaves `queue.create_refused`: `{ sourceSession, destinationSession, reason, status,
  hostId }`, where `reason` is the response's own error code or text. A send to a destination that doesn't resolve, when
  nothing is kept in the sender's outbox, leaves `transport.send_refused`: `{ senderSession, session, reason, status }`.
  A forwarded create whose result is unknown (it timed out, so the remote may still commit it) leaves
  `queue.create_remote_unknown`: `{ qitemId, sourceSession, destinationSession, hostId, failureClass }`; reconcile by
  `qitemId` before retrying. A send kept as a failed message in the sender's outbox is none of these: read it with
  `GET /api/queue/outbox/list`. The events carry no message body and are never written for an accepted request; the
  refused command's own response is unchanged. Read the reason and the parties from this stream or the `GET /api/events`
  replay; `rig telemetry events` shows event metadata only, with no payload and no filter by type.
- **`GET /api/activity/events`**: live only, no replay or ids. Each message is named after its event type:
  `seat.activity_changed`, `seat.rung_health`, `proof.judged` or `proof.sources_changed`. It tells a view to read
  again; it carries no derived state.
- **`GET /api/views/sse`** (alias `/api/views/watch`) and **`GET /api/views/<viewName>/sse`**: `view.changed`, live
  only. Its `id:` is the `seq` of the stored event that caused it, so it can repeat across views and is not a replay
  cursor.
- **`GET /api/queue/sse`** (alias `/api/queue/watch`): live only, with `id: <seq>`, for `queue.created`,
  `queue.handed_off`, `queue.claimed`, `queue.unclaimed`, `qitem.fallback_routed`, `qitem.closure_overdue`,
  `inbox.absorbed` and `inbox.denied`.

## Queue transition notes for a commit

`GET /api/queue/commit-transitions` takes `rig`, `targetRepo`, an exact queue `tag`, and a full lowercase Git
`commit` hash. The optional `limit` is 1–10000 and defaults to 100. The response echoes this scope and limit
alongside `matches` and `truncated`. A reader making a decision from the result must require `truncated: false`.
That flag means the query returned every match in this local snapshot for the stated scope. Review evidence
outside that scope can still exist.

Add `host=<id>` to select a registered paired host through the daemon’s read-through. The paired host applies the same
scope and returns its own snapshot and truncation flag.

The read uses one local database snapshot and includes closed rows and archived transitions. Both row participants
must belong to the named rig. Both `member@rig` and `member@rig@host` use the segment after the first
`@` as the rig, regardless of host. A transition match contains the row ID and participants, the transition ID,
note, actor, provenance and `identityPrincipal` (the recorded JSON string, or null). Possible mentions by the row's
destination seat with recorded `transport:v1` or `principal:v1` provenance can match. Other provenance is excluded
from transition matching. The principal is preserved from both live and archived history; consumers must validate
its source and grant against their own reviewer policy before counting an MCP verdict.
Imported transitions carry `importedFrom` with the original `hostId`, `mintedAt` and `transitionId`,
alongside the recorded actor and provenance. The consumer still interprets the note and decides whether it grants anything.
`namesCommit` records whether the request, summary or resolution literally mentions the commit. A row that
only names the commit has null transition fields. The test for a mention is applied before the result limit.

## Recorded lineage for a queue row

`GET /api/queue/<qitemId>/lineage` uses the same read authority as the ordinary queue-row read. It needs no app request and makes no changes. It returns `rootId`, `nodes`, `edges`, `scope: "this-daemon"`, `status` (`available`, `partial` or `unknown`), `partial`, `partialReasons`, `unresolved`, and `limits`.

Edges keep `reply-to`, `handed-off-from` and `blocked-on` distinct. Each edge runs from the referenced row to the row that records the relationship; `sourceQitemId` names that recording row. No relationship is inferred from a shared sender or a timestamp. The read follows recorded ancestors and descendants through the same graph traversal used by app request results, bounded to 100 nodes, 100 related edges per row and 20 handoff hops. Edges can name rows outside the returned node set when a limit or an unavailable row prevents traversal.

A cycle, limit, missing or erased row, or a handed-to address without a recorded successor makes the result partial and names the reason. Unresolved references retain their recorded values; this route does not fetch another host. `available` means only that the bounded local traversal found no such gap, never that all hosts were searched. A missing or erased root returns 404 with `status: "unknown"` and no row content.

A node's terminal state is `completion.status: "closed-as-recorded"`; other nodes say `open`. The graph's overall `completion.status` is always `unknown`: a closed record does not establish that the person's goal succeeded.

## Read many stream items' reader actions

A reader action is an agent's recorded response to a stream item: it acted on it as work, declined it, or marked
it as a duplicate. `GET /api/stream/actions/list` pages these records without a request per item. Each `items`
entry has `actionId`, `streamItemId`, `readerSession`, `action` (`act`, `decline`, `duplicate`), `workQitemId`,
`duplicateOf`, `reason` and `actedAt`. Repeated historical acts remain separate records. The existing
`GET /api/stream/:id/actions` returns one item's records.

- `mode=history` (default) reads all matching retained actions. `mode=current` reads the newest **actionId** per
  item and reader, selected across the whole history before kind, time and page filters. A later decline cannot
  cause an older act to reappear just because `action=act` was requested.
- Repeat `streamItemId` to select particular items. `hintTag` and `sourceSession` filter item metadata;
  `readerSession` filters the action's actor. `action` selects one of the three kinds. `since` and `until` are
  inclusive **action-time** bounds, valid ISO timestamps with at most millisecond precision, normalized to UTC.
- `limit` defaults to 200 and is clamped to 1–500 after the usual integer query parsing. Results sort by
  ascending `actionId`, a unique tie-breaker even when action timestamps are equal. Follow `nextAfterActionId`
  as `afterActionId`, keeping the other filters/mode unchanged, until `hasMore` is false. A page is not a total count.
- Archived items' actions are included. `missingStreamItemIds` lists explicitly requested IDs absent from the
  item table; a present item with no matching actions is different from a missing item. Actions can still be
  returned after someone removes their item row. Those actions cannot match a tag or source filter because the
  item's metadata is gone. `historyScope: "retained"` means the result includes only action records this daemon
  still stores; it cannot recover deleted records.

Tag matching examines stored JSON values. Items have a source-session index, but filtering or sorting the joined
action records can still examine more records than a page returns. In current mode, finding each reader's latest
action can also read more history than the page contains.

Paging has no gaps or repeats on stable data. It is not a snapshot: new action IDs ahead of the cursor can appear
on later pages, IDs inserted behind it are not revisited, and concurrent corrections can change which records
are current. A client needing one consistent current view should restart/reconcile by newest actionId. The old
per-item read, writes and host access behavior are unchanged; this adds no remote forwarding.
## Attention from one host

`GET /api/queue/attention-aggregate` returns `{ items, hosts }` for local attention plus enabled Feed
subscriptions. Add `?host=local` to read only local attention without a registry lookup, or
`?host=<registered-id>` to read only that registered host, even when it is not a Feed subscription.
Registry IDs resolve before declared `hostId` values. A remote target uses the existing HTTP transport
and configured daemon bearer credentials (or the existing tokenless behavior).

Target selection happens before remote reads. An unknown target returns no items and one `unreachable`
host status with an explanatory error; it never falls back to the aggregate. Other outcomes remain
`ok`, `auth-failed` and `unsupported-transport`. A remote HTTP read retains its 5,000 ms request-and-body
deadline after credential resolution; selecting a silent host can still take that long. An `ok` status
is not a completeness guarantee: remote list pagination metadata is not propagated, and a successful
non-array response produces an empty list. No person or view filter is applied by this endpoint.

## People, asks and updates without Slack

`GET /api/gateway/participants` returns the same JSON projection as `rig gateway participants --json`:
`{ ok, participants, default, organizations, groups, warnings, participantFile }`. Pick a person by `kind: "person"`
and use their `id` for a Feed `view`, or their `address` for the queue's `destinationSession`. The effective
`default` is `{ id, source }`, or `{ id: null, reason }`; it does not establish who is using the client.
Participant records omit connector credential pointers. Check `warnings` and `participantFile.error` for a partial
registry read; an unreadable human registry returns HTTP 503. See [Gateway participants](gateway-participants.md).

| Read | Meaning |
| --- | --- |
| `GET /api/queue/list?destinationSession=<address>&state=pending,in-progress,blocked&limit=100` | Open rows for exactly that address. `humanIntent: "update"` identifies an FYI; other values are asks. Each row has `qitemId`, `state`, `summary` and `body`. |
| `GET /api/queue/open-human-updates?view=<person-id>&limit=20` | Open human FYIs, even when no Slack delivery receipt exists. Returns `{ items, limit, truncated, perspective? }`. |
| `GET /api/queue/<qitemId>` and `/<qitemId>/transitions` | The current row and its history, including closed state and recorded outcome. Closing or acknowledging a row is different from delivering it. |
| `GET /api/queue/human-updates?view=<person-id>&limit=20` | Existing delivered-update history: explicit FYIs with a recorded Slack posting receipt, including closed rows. Items add `deliveredAt` and `deliveryReceipt`. It is not the open-update inbox. |

Both update lists accept integer `limit` values from 1 to 100 (default 20); invalid values return HTTP 400.
Open FYIs are ordered by priority, then newest first. `view=all` (also the default) shows all perspectives;
`view=default` selects the effective default person, or all when no default is available. A named view that cannot
resolve a person has `perspective.basis: "unknown"` and no items when a registry is available. With no registered
people there is no perspective filter: inspect `perspective` rather than assuming the requested view was applied.

For open FYIs on one selected machine, add `host=<registered-id>` to
`GET /api/queue/open-human-updates`. The home daemon resolves that target before reading and forwards `view` and
`limit` using the target's configured bearer, or no bearer for a tokenless entry. It does not forward the app's
incoming credential. An unknown or unavailable target returns a structured read failure, never a complete empty
list or an all-host fallback. The request and response body share the existing five-second read deadline.

Keep the selected request host as the origin key alongside the returned envelope; do not infer it from a queue
item id. Successful JSON is the origin's envelope verbatim and does not add a host stamp. The target resolves its
own `view`: an unknown named person gives an unknown perspective and no items when people are registered, while
an absent or unavailable people registry can return unfiltered items without `perspective`. Do not label that
unfiltered result as a confirmed personal view. This read leaves action-required attention, delivered-update
history and notification behavior unchanged.
A person's view also includes instance or unassigned items when that person is the default. These are views on a
trusted daemon, not per-person authentication or access control; existing daemon and browser access rules still apply.

Always display `truncated: true` as incomplete, even if fewer than `limit` items arrive. A person-view scan examines
at most 1,001 open updates (101 for delivered history) before filtering; older matching items may be outside that
window. These endpoints have no pagination cursor. Reading an open update never posts it to Slack, acknowledges it,
or manufactures a delivery receipt.

For example, this Node client takes a daemon URL, a registered person id and a rig name. It uses no Slack API and
makes only reads; use the daemon discovery and access rules above. In an ES module, `process.argv.slice(1)` is the
argument list for `node --input-type=module -e '<code>' <url> <person-id> <rig>`:

```js
// client-people-example
const [base, personId, rig] = process.argv.slice(1);
async function get(path) {
  const response = await fetch(new URL(path, base));
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
}
const registry = await get("/api/gateway/participants");
const person = registry.participants.find(p => p.kind === "person" && p.id === personId);
if (!person) throw new Error("Choose a registered person id");
const rows = await get(`/api/queue/list?destinationSession=${encodeURIComponent(person.address)}&state=pending,in-progress,blocked&limit=100`);
const updates = await get(`/api/queue/open-human-updates?view=${encodeURIComponent(person.id)}&limit=20`);
const receipts = await get(`/api/queue/human-updates?view=${encodeURIComponent(person.id)}&limit=20`);
const rigHistory = await get(`/api/queue/list?rig=${encodeURIComponent(rig)}&limit=100`);
const messages = await get(`/api/queue/outbox/list?rig=${encodeURIComponent(rig)}&limit=100`);
console.log(JSON.stringify({ participants: registry.participants, default: registry.default,
  warnings: registry.warnings, participantFile: registry.participantFile,
  asks: rows.filter(row => row.humanIntent !== "update"), updates, receipts, rigHistory, messages }, null, 2));
```

The queue and outbox lists are bounded snapshots, not subscriptions. A queue list cut at its `limit` says so in its
`X-OpenRig-Truncated: 1` response header; read it again with a larger `limit`.
An outbox entry's `deliveryState` reports the send attempt; only `delivered` confirms delivery. A queue transition,
an open FYI, or a closed ask is not that receipt. The rig-wide reads and their limits are described below; the existing
`outbox/list?senderSession=<session>` read remains available.

### What needs a person, and how their answers link back (`team-operations.v1`)

`GET /api/team-operations/capabilities` says which team-operations jobs this daemon supports, separately from its
build:

```json
{ "contract": "team-operations.v1",
  "capabilities": { "needs-me.read": "supported", "needs-me.answer": "not-supported", "needs-me.follow": "not-supported" },
  "build": { "semver": "…", "commit": "…" } }
```

A capability reads `supported`, `not-supported` or `unknown`, and a missing key means `unknown`. A daemon without the
route (HTTP 404) predates the contract: keep reading what it already returns. In a source run, `build` is
`{ semver: null, commit: null }`.

With `needs-me.read` supported:

- **What needs the person:** `GET /api/attention?view=<person-id>` (the same read as the Feed). Each queue item adds
  `revision` and `about`. `revision` is the request's opaque decision revision: the same value as that row's
  `decisionRevision`, and what an answer can name as `expectedRevision` so it applies only to the version the person
  read. `about` lists the requests it concerns by id: a row parked on the person is itself the request, and an ask is
  about the open rows blocked on it (the newest 100, with `aboutTruncated: true` when there are more). An empty `about`
  isn't proof that it's about nothing: a request that names it only in its text isn't counted.
- **Only the asks, for a badge you poll:** add `kind=action`
  (`GET /api/attention?view=<person-id>&kind=action`). It reads only the queue's asks and parks, the items with
  `kind: "action"`, and gives exactly the ones the full read gives for that view, with the same `revision` and `about`.
  It skips the updates, proof judgments, mission outcomes and health the full read also builds, and `sources` says so
  with a `kind` entry marked `partial`. `kind=update` reads the rest. A `view` naming no registered person returns its
  `perspective` with no items, without reading anything else.
- **A snapshot watermark:** the response's `watermark` is the newest event `seq` read before the snapshot. Follow
  `GET /api/events` from it with `Last-Event-ID: <watermark>`: every event after the snapshot is replayed, some possibly
  already reflected in it. A click that records or changes an answer emits `queue.answer_recorded` even while the set
  is partial. An identical repeated choice, or a later click after a pending ask's answer set is complete, records
  nothing new and emits none. Events are best effort; re-read the snapshot or row after a stream gap.
- **The answers returned to a request:** `GET /api/queue/<qitemId>` adds `answers`, oldest first, each
  `{ qitemId, by, at, text, episode, recordedIdentity }`. They are found by the answer row's link to the request, not
  by its text, so don't parse the `In reply to:` line in an answer's body. `text` is the person's answer without that
  footer. `episode` names the park an answer belongs to, or is null. `recordedIdentity` is the identity provenance
  recorded when the answer row was created. An answer row's own read has `replyTo`, the request it answers. A partial
  set of choices stays on the request's `humanAnswers` until the whole set is returned. A runner's permission request
  or a host pairing request that no receiving agent owns is answered in place, with no answer row. A pairing request a
  receiving agent owns gets the person's answer back as an ordinary reply to that agent, which then decides. `answersFrom: "this-daemon"` says where they were
  read: an answer another host holds isn't among them, so an empty list isn't proof that nobody answered.

### A companion app that shows a person what needs them and answers as them

An app for the person a team asks questions, such as a phone app for reviewing and steering, can be built on the
existing [Core app job](core-app.md). In that page's words, `/api/apps/v1` is "an instance-local, versioned facade for one
job: see a structured human question, answer as a registered person, recover that submission, and follow its actual
recorded answer and linked work". The steps below add no route and no promise; each inherits that page's rules and limits.

1. **Reach the daemon.** Find it as in [Finding the daemon](#finding-the-daemon). A browser app also needs its exact
   origin in `OPENRIG_ALLOWED_ORIGINS` in the daemon's environment, then a daemon restart. "A bearer token does not
   override this" ([Browser access](browser-access.md)). An app that reaches the daemon by a name it doesn't recognise,
   such as a custom DNS name or a proxy's domain, also needs that name in `OPENRIG_ALLOWED_HOSTS`; the machine's own
   name, its IP addresses and its Tailscale name are recognised already.
2. **Get the app its own credential.** The owner issues it for the registered people the app answers as:
   `POST /api/apps/v1/credentials` with `{"appId", "actors": ["<person>@external"], "job": "human-answer",
   "attribution": "app-attributed"}`, through the same owner gate as `/api/mission-control/action`. With no owner
   bearer configured, that gate admits any request the daemon accepts, so on a tailnet bind any peer that passes
   Host/Origin can issue one ([Access and identity](core-app.md#access-and-identity)). Store the one-time
   `orapp_…` token as [Access and identity](core-app.md#access-and-identity) says. The credential "is not human login":
   Core's claim is "person attributed by authenticated app X, never independent human authentication", and any
   credential can read any person's questions and their linked results. Every read and write names one of the
   credential's own actors (`?actor=`, or `actor` in an answer), and another returns 403: that says who's acting, not
   what's visible.
3. **Check support, then read what needs the person.** Every app call sends `Authorization: Bearer orapp_…`.
   `GET /api/apps/v1/capabilities` returns `contract: openrig.core-app` and `version: 1`. An older daemon may return an
   ordinary 404, which means the job is unavailable. `GET /api/apps/v1/needs-me?actor=<person>` lists the current
   structured asks in that person's Feed perspective, and `&view=all` adds everyone else's, which a colleague may answer
   as themselves. `GET /api/apps/v1/requests/<requestId>?actor=<person>` gives one
   in full: its body, the actual question and option ids, the answers so far, the opaque `decisionRevision` and the
   episode. Show the options as they are: an ask with no structured questions has `answer: null` and an
   `unsupportedReason`, and no questions are inferred from its text.
4. **Submit the person's exact answer.** Save a random answer id and the exact payload first, then
   `POST /api/apps/v1/answers/<answerId>` with `job`, `actor`, `requestId`, `questionId`, `episodeKey`,
   `expectedRevision` and an `answer` of `{"kind": "option", "optionId"}` or `{"kind": "typed-reply", "text"}`
   ([Discover, read and answer](core-app.md#discover-read-and-answer)). It goes "through the existing Mission Control
   answer owner".
   - **What the receipt says happened:** `outcome: recorded` is a partial answer: a choice or typed text recorded on a request that stays open. `outcome: answered` means the existing
     answer owner accepted the whole answer. Read the receipt's `submission.replyQitemId` first, then its optional
     `message`:
     - **`replyQitemId` names a row, with no `message`:** the answer was returned to the asking agent as that new row,
       which wakes it the way any new row does (a hosted member with no wake trigger reads it only when it next checks
       its queue).
     - **`replyQitemId` names a row, and `message` says "Already answered":** that row is the original return, and no
       new reply was sent.
     - **`replyQitemId` is null:** a runner's permission request, answered in place. Its `message` says whether the
       answer went to the receiving agent, or is kept on the request, which is still waiting because no agent could read
       it or the handoff couldn't complete. Show the kept one to the person: their answer is saved, and no agent has it
       yet. A request the answer closed, with no receiving agent here, has no `message`.

     Either way, `answered` "never proves a native effect".
   - **Retries:** after an uncertain response, retry the same id and payload. Each 503 in
     [the 503 table](core-app.md#discover-read-and-answer) says what's known about persistence, and
     `app_job_unavailable` with no `submission` says nothing about an earlier attempt.
5. **Follow it to its actual result.** `GET /api/apps/v1/requests/<requestId>/result?actor=<person>` reads the actual
   return, permission and linked-work facts, separately from the receipt
   (`GET /api/apps/v1/answers/<answerId>?actor=<person>`, the receipt's `links.self`).
   `GET /api/apps/v1/events` carries only invalidations; reread on each one, and follow
   [Refresh and interruption recovery](core-app.md#refresh-and-interruption-recovery) for polling and after a gap.
   - "Never invent a revision or infer completion from an absent card."
   - "A queue closure is that record's closure, never a claim of mission or product success."
   - It's instance-local: another host's asks and answers aren't in it.

**Read only, without an app credential:** `GET /api/attention?view=<person-id>&kind=action`
([above](#what-needs-a-person-and-how-their-answers-link-back-team-operationsv1)) shows that person's asks with `revision`
and `about`. It's a view, not proof of who's using the client, and it doesn't answer: `needs-me.answer` reads
`not-supported` in `GET /api/team-operations/capabilities`.

### What a connection supports, and what happened to a delivery (`member-connection.v1`)

`GET /api/member-connection/capabilities` lists each delivery route this daemon declares, with what it supports in four
groups: `observe` (`dialog`, `turnStart`), `control` (`submit`), `nativeIdentity` (`sessionId`, `resume`) and
`continuity` (`managedCompaction`, `restorePacketConfirmation`, `fork`). The routes are `typed` (OpenRig types into the
member's terminal; capabilities by runtime, with `*` for any other), `codex-queue` (Codex's own queue command), a hosted
member's `hosted-trigger`, and a person's `gateway`. A route with `armed: false` is declared but not used: nothing is
delivered on it until a setting arms it.

Each capability reads `supported`, `not-supported`, `unavailable` (the route has it, but this member can't use it now,
such as a seat with no session recorded as current), `not-applicable` (it means nothing on this route) or `unknown`. A
missing key means `unknown`. None of them means idle or success, and a declaration isn't readiness: whether a seat has a
current session comes from what OpenRig has recorded, not from looking at its pane or process. A daemon without the route (HTTP 404) predates the contract: treat
every capability as unknown and keep using what works today.

`?session=<address>` adds `member`: `{ member, route, runtime, capabilities, reason? }` for the member that address
names: a person the human registry resolves (or the terminal person's own `human@host`), a hosted member, or a seat. An
address shaped like a person's, such as `<id>@external`, is a person only when the registry resolves it. A person is
resolved first, so when the registry can't be read, any address it could resolve to a person (`<id>@external`, or any
`member@rig`, since a person's id can be spelled that way) comes back unknown, even if a seat or hosted member has that name. That
answer, and an address none of them has, comes back with `route: null`, every capability `unknown`, and the reason.

Each typed send also records what happened to it, in the daemon's `transport.delivery_evidence` event, as
`outcome: { fact, reporter, route }`. `fact` is `accepted` (typed and submitted, with `renderVerified: true` when
the screen showed it), `held`, `not-delivered`, `failed-effect-unknown` or `unknown`. A prompt answer typed without Enter on a send that
succeeded is `unknown`: whether the prompt took it isn't known; if the send failed after typing, it's
`failed-effect-unknown`. `reporter` says who established it.
None of them means the member read the work: picking it up is a claim on the row.

What reads these declarations:
- **A handover's packet.** Only a runtime declared with `continuity.restorePacketConfirmation` has its input box read
  until the restore or priming packet leaves it. On any other runtime the handover's result carries
  `restorePacket: { status: "accepted", reason }`: typed and submitted, not seen consumed. `sideEffects.startupContextDelivered`
  stays `true` there for existing readers and means the same thing, accepted; read `restorePacket` for what was seen.
- **A send's dialog check.** After a fresh hook, the dialog and picker checks run before typing only on a runtime
  declared with `observe.dialog`. The other screen checks before a send don't read the declaration.
- **A watchdog's history.** When a send returns, the watchdog's history records its `deliveryFact` and, when the screen
  showed it, `deliveryRenderVerified: true`. Exceptions and receipt reconciliation may have no fact; absence of a fact
  or render flag establishes no positive delivery or verification claim. These are outcome words, not a capability
  gate: the reminder's status, receipts and retries don't change with them.

## Display a compact queue row

`displayText` is a derived one-line label for a queue row; use it as the row's one-line label.
It does not replace the authored summary or full body, or say the body is short or empty.
It appears on compact reads only; the body field stays absent, while `displayText` may show its first useful line.

`GET /api/queue/list?compact=1` and compact overdue/undelivered reads supply it.
`rig queue list` carries it in its JSON output; MCP `rig_queue_list` carries it in its rows.
The stored `summary` (including null), `fieldsElided` and full reads keep their shapes.
Full reads do not add `displayText`. MCP retains one JSON text part and its
`structuredContent` page metadata (`items`, `limit`, `truncated`).

The exact rule lives in `packages/daemon/src/domain/queue-display.ts`:

1. Inspect at most 1,024 UTF-16 code units per candidate, dropping a trailing unmatched high
   surrogate. Split on CRLF, CR, LF, U+2028 or U+2029. On each line, collapse whitespace runs
   to a space, drop remaining C0 controls and DEL, then trim.
2. Prefer the authored summary's first nonempty line. Otherwise consider the body prefix:
   drop leading whitespace and `#`, `>`, `*`, `+`, `-` Markdown markers, and choose the first
   line containing a Unicode letter or number. SQL transfers at most the first 4,096 bytes of
   the stored body; byte slicing preserves embedded NULs for the display helper to remove.
3. Keep at most 160 UTF-16 units. If longer, take the first 159, drop a trailing unmatched
   high surrogate, and append `…`. If neither prefix supplies a line, apply the summary-line
   rule to the qitem id, then fall back to `Queue item`. An unhelpful prefix does not mean
   the whole body is empty; later text is unknown, and full reads keep the original content.

The same `queueLabelLine` body rule labels held and pending work in refocus, with its own
240-unit limit. Refocus preserves an explicitly authored summary whole, as before.
These bounds cover text transferred into JavaScript and display processing, not SQLite disk
reads: `substr` may still read the stored body. A short label is not a speedup claim.
Detail reads remain separate; clients need not fetch every body just to label compact rows.

## Route details

- **Early Claude compaction acknowledgement:** Send `{"session":"<session>","earlyAck":true}` to
  `POST /api/compaction/trigger` to receive HTTP 202 with
  `{"ok":true,"session":"<session>","stage":"preparing","attemptId":"<id>"}` once the daemon admits
  your attempt. The receipt confirms admission to preparation only. Use the returned session in
  `GET /api/compaction/state?session=<session>` and match `preparation.attemptId` to follow that attempt
  and see whether `/compact` was submitted. If the attempt ends with no confirmed compaction (no report from the
  seat and no compaction boundary in its transcript), `preparation` no longer holds it: the same ID is in
  `unconfirmedCompaction.attemptId`, with `reason` `no_compact_boundary`, so match the ID there too. A concurrent request refused as `409 already_in_progress`
  receives no attempt ID. If the 202 response is lost, the request may still be running. Inspect state
  and the seat before taking further action. Do not retry automatically or assume a new ID in seat state
  belongs to the lost request. Omitting `earlyAck` or sending `false` uses the blocking response.
  Pi's trigger returns HTTP 422 for `earlyAck:true`.
- **Every seat's name in one read:** `GET /api/ps?seats=true` adds `seats`, the rig's seat session names, to each
  entry of the usual `/api/ps` body, from the same read. Use it instead of reading each rig's nodes when only the
  names are needed. The default body has no `seats`, and neither does a daemon from before this option.
- **A seat's earlier conversations:** since 0.7.31, `GET /api/rigs/<rigId>/nodes/<logicalId>/native-sessions` lists the
  seat's native sessions newest first: how each began, every start into it, what was seen of a recap, when it ended and
  whether its record can still be read. It's paged (`limit`, then pass `nextCursor` back as `cursor`) and carries no
  native ids or tokens. `GET /api/sessions/<session>/generation-record-session?nodeId=<node>&session=<entry id>` returns one
  earlier session's record identity and size, under the terminal bearer token. Add `&sinceBytes=<n>` (`0` from the
  start) for up to 8 MiB of its bytes from that offset; while the answer says `truncated`, ask again 8 MiB further on.
  Each page is decoded on its own, so a character split by a page boundary reads as a replacement character.
- **A bounded page of a record:** add `&untilBytes=<m>` beside `sinceBytes` on `generation-record`,
  `generation-record-expected` or `generation-record-session` to read only the bytes from `sinceBytes` up to (not
  including) `untilBytes`, or to the record's end if it's shorter, still at most 8 MiB. Use it to read one page back
  from a known offset without carrying the rest of the record. The answer then has `untilBytes`: the offset just past
  the bytes served, so `truncated: true` means the 8 MiB cap stopped short of your bound and the next page starts there.
  An `untilBytes` that isn't a whole number greater than `sinceBytes`, or comes without `sinceBytes`, returns 400
  `invalid_until_bytes`. A daemon from before this option ignores the parameter and answers to the end of the record,
  without `untilBytes`, so check for the field instead of probing the version.
- **Leaving bulky lines out of a record read:** add `&omit=<type>[,<type>...]` beside `sinceBytes` (up to 8 types,
  each a record line's top-level `type`, such as `file-history-snapshot` or `attachment` in a Claude Code record) to have
  each whole line of those types served as one short marker line:
  `{"type":"openrig.omitted","omittedType":"<type>","bytes":<n>}`, where `<n>` is the left-out line's length in bytes
  without its newline, which is kept. Count a marker line as `<n>` bytes (or pad it back to `<n>`) and every record
  offset stays exact. The window, the 8 MiB cap and `untilBytes` still count record bytes; only what crosses the wire
  shrinks. The first segment of a read that starts mid-record and a last line with no newline yet are served as they are.
  The answer then has `omit`, the types left out. A malformed value, or one without `sinceBytes`, returns 400
  `invalid_omit`. A daemon from before this option ignores the parameter and serves every line, without `omit`.
- **Finding a literal in a record:** add `&find=<text>` beside `sinceBytes` (and optionally `untilBytes`) on the same three
  routes to scan the record's raw bytes from its end (or `untilBytes`) back toward `sinceBytes` for lines holding the literal,
  ASCII letters matched either case, newest first. Each scan is bounded: at most 60 lines, about 2 s, and 4 MiB of lines in one
  answer. The answer echoes `find` (so a caller can tell a daemon that scans from one that served a suffix) and carries `hits`,
  `scannedFrom` and `done`, plus `scannedAt`, the time of the line where the scan stopped, when one is dated. Each hit is
  `{ offset, bytes, line }`; a line longer than 256 KiB comes back as `{ offset, bytes, head, long: true }`, with its first
  4 KiB. While `done` is false, ask again with `untilBytes=<scannedFrom>` to scan on. `find` must be 1-256 characters with no
  line break, needs `sinceBytes`, and can't be combined with `omit` (400 `invalid_find`). At most two scans run at once; a
  third that finds no slot within about 10 s returns 503 `find_busy`. A daemon from before this option ignores `find` and
  serves bytes instead, without echoing it.
- **A seat's new work:** since 0.7.31, `GET /api/queue/wait?seat=<session>&since=<cursor>&waitSeconds=<0-50>` returns
  the seat's new pending work without claiming it, as `rig queue wait` does. A `waitSeconds` that isn't a whole number from 0 to 50
  returns `invalid_wait_seconds`, and a `since` that isn't empty or a whole number returns `invalid_since` (an empty one counts as none).
- **Several seats' items, before the limit:** `party=<seat>` (repeatable) on `GET /api/queue/list` keeps only the
  items one of those seats sent or is sent, each by its current addresses, and applies with the other filters before
  `limit`, so other seats' items never fill the page. `seat=<seat>` (repeatable) on `GET /api/attention` does the same
  for the queue's asks and parks: only the asks one of those seats sent, and the rows one of them holds parked on a
  person, before its 1,000-row bound. A network member's MCP connection reads its room this way.
- **A rig's queue history:** `GET /api/queue/list?rig=<rig>&updatedSince=<ISO time>&sort=updated` returns the
  rig's queue items (any whose source or destination seat is in the rig) updated at or after that time: open items
  (`pending`, `in-progress`, `blocked`) first, then the rest by latest update. `limit` defaults to 100 and has no
  upper cap. The list is cut after `limit` rows in that order. The body stays a bare array; the response headers
  carry `X-OpenRig-Limit` (the limit applied) and `X-OpenRig-Truncated`, `1` when more rows matched than were
  returned and `0` when they all fit, so a full page that holds every match isn't mistaken for a cut one. When it
  says `1`, raise `limit` to read them all. A negative `limit` doesn't bound the read, and the response has neither
  header. With `attention=1`, when the read reaches its limit but the attention check leaves `limit` rows or fewer,
  the response has neither header either; read again with a larger `limit` to know. `rig queue list` prints a line on
  stderr when the page was cut, and the `rig_queue_list` MCP tool adds `limit` and `truncated` beside `items`. Both
  rely on these headers: from an older daemon that doesn't send them, or when `X-OpenRig-Truncated` isn't an
  explicit `0` or `1`, the CLI prints no line and the MCP result has no `limit` or `truncated`. Each item's own
  history is
  `GET /api/queue/<qitemId>/transitions`. This read scans the queue table, so read it occasionally rather than
  polling it. For live changes, treat `GET /api/queue/sse` events as hints to read
  `queue/list?rig=` again. Not every event names both seats (`queue.claimed` and `queue.unclaimed` carry only the
  destination), and not every state change is on that stream, so the events alone don't track a rig's items.
- **A rig's messages:** `GET /api/queue/outbox/list?rig=<rig>` returns the messages sent from or to the rig's
  seats, newest first; `?senderSession=<session>` still returns one sender's. One of the two is required; with
  both, `senderSession` is used and `rig` is ignored. `limit` defaults to 100. No event is sent when a message is delivered, so read this list to see delivery
  states.
- **`GET /api/queue/recent-transitions`** returns at most 1,000 rows. A positive `limit` above 1,000 is capped at 1,000;
  a missing, zero, negative or unparseable `limit` defaults to 20.
- **A watchdog job's quiet count:** `GET /api/watchdog/<jobId>/status` (what `rig watchdog status` prints) returns
  `quiet` beside `job` and `recentHistory`: `{ since, total, byReason, lastReason }`. It counts the quiet decisions
  the engine made for that job: a policy's skip whose reason is in the engine's quiet set (a policy's own `not_due`
  included) and the active-wake throttle's `active_wake_not_due`. It doesn't count scheduler ticks, loud skips,
  delivered work, or the other evaluations that end without a history row (a job no longer active, a rig delivery
  drain, a wake-accounting retry, a reminder held for its pass). It is kept in memory: `since` is when the daemon
  started, and a restart counts again from zero. A job with no quiet decision yet reads `total: 0` and
  `lastReason: null`. Two reads give a rate of quiet decisions; that rate alone doesn't show the scheduler's cadence
  or health, and the loud outcomes stay in `recentHistory`.
- **Watchdog jobs:** `GET /api/watchdog/list` with no query returns every job as an array, stopped and terminal
  history included, so on a long-lived daemon it grows with every job ever registered. To read only what you need, add
  any of `state` (`active`, `stopped` or `terminal`; repeat it or separate several with commas), `target` (a session)
  and `limit` (1 to 1,000). The answer is then one page, `{ jobs, nextAfter }`, in registration order (then job id),
  chosen by the database rather than filtered after reading every job. `nextAfter` is a job id: pass it as `after` for
  the next page. It is `null` when the page completes the selection, so a short page with a `null` `nextAfter` is the
  whole answer. Without `limit`, the page holds every match, and an empty `state` (such as `state=`) filters no state.
  An unknown state returns 400 `state_invalid` and a bad `limit` 400 `limit_invalid`, each with the reason in
  `message`, and an `after` that names no job returns 404 `job_not_found`. `rig watchdog list` asks for active jobs this
  way, and `--state` and `--target` pass through.
- **Pausing a watchdog job:** `POST /api/watchdog/:job_id/pause` takes `{ until?, timezone?, forSeconds?, reason? }`:
  `until` is an ISO time with an offset, or `HH:MM` resolved in `timezone` (default UTC); `forSeconds` is a duration from
  now; give at most one, and none pauses with no end. Any other key, or a non-empty body that isn't valid JSON, is 400 `field_unknown` (an empty body is `{}`), a bad time 400
  `until_invalid`, a past one 400 `until_passed`; a stopped or terminal job is 409 `job_stopped` / `job_terminal`. The
  job stays `active` with `pausedAt`, `pausedUntil` and `pauseReason` set, and the answer is `{ job, alreadyPaused,
  pausedUntil, nextDueAt, role, effect }`. `POST /api/watchdog/:job_id/resume` (body `{}`) answers `{ job, resumed, nextDueAt,
  dueNow, effect }`; the schedule restarts from the resume, so the job next fires one interval later and the runs it
  missed are not replayed, except that a wake already marked on it wakes its owner once at the next pass. `POST /api/watchdog/pause` and `/resume` take `{ rig }` or `{ session }` (exactly one, else
  400 `selector_invalid`) instead of a job id: pause answers `{ selector, matched, pausedUntil, paused, skipped }`
  (each skipped job names why it was left running), resume answers `{ selector, matched, resumed, stillPaused }` (paused jobs the selector wouldn't have paused, left paused). A paused job's
  `GET /api/watchdog/:job_id/status` carries `pause`. `watchdog.job_paused` and `watchdog.job_resumed` (`trigger`
  `operator` or `until`) arrive on `/api/watchdog/sse`. A per-rig delivery drain differs: it holds every job for the
  rig and they fire when it ends, while a pause skips the missed runs.
- **`POST /api/transport/send`** takes `urgent: true`, the same as `rig send --urgent`. The daemon records who
  marked it from the sender identity, not from the body.
- **A seat on another registered machine:** `POST /api/transport/send` and `POST /api/transport/capture` take
  `host`, an http-registered host id from `hosts.yaml`. The daemon makes the same call `rig send --host` and
  `rig capture --host` make, to that machine's own route, which decides delivery as it does for its own seats.
  - **The send** is wrapped with the sender's origin (`member@rig@<this machine>`, from the sender identity, never the
    body).
  - **The answer** carries `host`, `session`, `stamp`, `sentLine` (the message's `Sent:` line, for finding it in the
    seat's transcript) and `outcome`:
    - the remote's own result under `remote` (`delivered`, or its outcome such as `retained`);
    - `unconfirmed` (202): no answer after the request may have arrived. It may have been delivered, so read the seat
      before sending again;
    - `unavailable` (the machine wasn't reached), `auth-failed`, or `refused` (the machine's own error).
  - **Refused before any connection:** an unknown host (404) or an ssh-registered one (409), and on a send to another
    machine `submitOnly` and `expectedActivity` (400).
  - **A checked send** (`expectedIdentity`, with a `deliveryId`) goes to that machine's `/api/transport/send-expected`,
    which checks the conversation and gives the id one effect as it does for its own seats. A machine without that route
    answers 404, nothing is sent, and the outcome is `unsupported`. `identityContract`, `checkedIdentity` and `outboxIds`
    come back at the top level. A refused repeat (`refused`, with that machine's `reason` under `remote`) carries
    `guidance`; its `sent:false` and `inputPhase` describe this request, not the earlier send under the id, so branch on
    `reason` and never make a fresh id from them. A `deliveryId` without `expectedIdentity` is forwarded but not claimed.
  - **The seat's reply:** read `GET /api/transcripts/<session>/tail?host=<id>`, which the read-through passes to that
    machine.
  - Without `host`, or with one naming this machine, both routes work as before.
  - **Its terminal:** the terminal websocket takes `?host=<id>` too (`/api/terminal/<session>?host=<id>`) for a machine
    registered over http. This daemon presents its registry credential for that machine; the client never connects to
    the machine or sees the credential. `GET /api/hosts` says for each machine whether a client should offer its
    terminals from here (`terminal`): it's false only when that machine refused the credential or this daemon's entry or
    credential for it can't be used. `terminalReason` says why whenever the check couldn't confirm an open, so it can
    appear beside `true` when the machine didn't answer in time, since an open still tries. A refused open closes with
    its reason: `4404` unknown host, `4409`
    registered over ssh only, `4400` an unusable registry entry, `4401` no usable credential here, `4403` the machine
    refused the credential, `4503` no usable answer (a retry may help). `rig terminal` and the TUI don't open these.
  - **A reply line it can't route:** a message from another machine ends with a reply command written there. When
    this machine's registry has no route for it, only that line becomes `↩ No reply route from this machine yet: …`,
    naming the `rig host add` and `rig host doctor` setup that adds one; the message is delivered as before. It reads
    configuration only, not whether the other machine is up.
- **`POST /api/scope/approve`** is what `rig scope slice approve` and `rig scope mission approve` call. The body
  takes `scopeTier` (`slice` or `mission`), `scopePath`, and optionally `approvalScope` (`spec` or `delivery`, the
  default), `missionsRoot`, `onBehalfOf`, `reApprove`, `reason` and `lockedArtifacts`. The approver is the
  request's sender identity (`actorSession` in the body is recorded beside it, and a different value is
  superseded). Success is 201 with `scopeTier`, `scopeId`, `scopePath`, `approvalScope`, `approvedBy`,
  `approvedAt`, `onBehalfOf`, `actionId`, `freezeFired` and `reApproved`. Refusals include 400 for an invalid
  `scopeTier`, `scopePath` or `approvalScope`, or a missing actor (`actor_required`); 503 `action_log_unavailable`;
  and, from the approval itself, 404 `scope_not_found`, 409 `already_approved` or `nothing_to_reapprove`, 503
  `workspace_not_configured`, 500 `audit_write_failed`, and 400 for its other refusals. An unexpected error is 500
  `internal`.
- **`POST /api/proof/judge`** is what `rig proof judge` calls. The body takes `scope`, `item`, `verdict`
  (`accept`, `reject` or `withdraw`), `reason`, `expectedRevision` and `expectedPrevious` (a judgment id or
  `null`), and optionally `evidence`, `expectedEvidence`, `subject`, `operationId`, `replace`, `project` and
  `projectRoot`. The judge is the request's sender identity. The response is `judgment`, the slice's `readiness`,
  `replayed` and `notification`: 201 for a new judgment, 200 when an `operationId` replays an earlier one.
  Artifact judgments may include a writer-captured `subjectHash: { ref, sha256 }`.
  Readiness items and their per-judge views include advisory `subjectCoverage`;
  see [proof subject coverage](sdlc-conventions.md) for its states and file boundary.
- **`POST /api/workflow/instantiate`** requires `specPath`, `rootObjective` and `createdBySession`, and takes
  `entryOwnerSession`, `targetRig` and `scope` (see [Project workspace](project-workspace.md) for `scope`).
  Success is 201 with `instance`, `spec`, `entryQitemId` and `entryOwnerSession`, any `advisories`, and
  `scopeIgnored` when a scope wasn't applied. The instance keeps `rootObjective`, which every instance read returns
  (`/api/workflow/list`, `/api/workflow/<id>` and its `trace`). An instance started before it was kept reads `null`.
- **A workflow step's label.** A spec step can carry an optional `label`, a short name for a person ("QA pass"). `GET /api/workflow/<id>` returns it in `startedSpec.spec.steps[].label`, the spec the run started with. Match it by step id: the instance's `currentStepId`, each `frontierPackets[].stepId`, or a trace entry's `stepId`. A step without a label, or a step the started spec doesn't list (the run's file was edited or its graph revised since it started), shows its `id`. A label is display only: the step's `objective` stays its instruction. A daemon from before labels refuses a labelled spec with `spec_unknown_key`.
- **`GET /api/workflow/list`** accepts exact `project`, `mission`, `slice`, `rig` (the bound rig), and `name` (the workflow name) filters, repeatable `tag` filters on the instance's free-form scope tags, and `limit` from 1 to 10,000. Filters combine with AND and apply before the limit; results keep their existing oldest-first order. Instances without the requested scope or binding do not match. Without these filters, existing list behavior is unchanged. `finished=counts` returns `{ counts, instances }` instead of an array: `counts` has `total` and one number per status for every match, and `instances` leaves out completed and aborted ones, which the daemon then doesn't inspect. It combines with the filters, and `limit` bounds only `instances`. A daemon from before it ignores the parameter and returns the array.
- **`GET /api/provider/usage`** returns `{ hostUsage }`, this host's usage rows (`host: "local"`, a `provider`
  and a `state`). A Claude row's `windows` are the seats' status-line readings, one entry per reading, each with
  its `window`, `usedPercent`, `resetsAt`, `asOf` and `seatSession`. A Codex row has `windows: []`. Treating the
  readings as one account rests on the deployment assumption the row's `provenance` names (one account per
  host), not on a measured identity. Only current readings decide a Claude row's `state`: a percentage from 0 to
  100, a reset that hasn't passed, and not yet past the reading's own freshness limit (15 minutes after `asOf` when it has none).
  Two exceptions: an old 100% whose reset is still ahead keeps the row `limited`, unless a current reading of the
  same `window` exists, and so does fresh limit evidence from the provider (a seat's usage-limit failure). A `limited`
  Claude row has `resetsAt` only when the reset of every window that is, or may be, at its limit is known. Current
  readings whose reset times disagree are reported as `anomalies`, and the row's `state` can then be
  `explicit_unknown`. A current 100% whose reset time can't be read still makes the row `limited`, with no `resetsAt`.
  When no reading can decide, fresh limit evidence from the provider keeps the row `limited`; without it, the row is
  `explicit_unknown`. The row is also `explicit_unknown`, never `ok`, when one of its windows has no usable reading and
  nothing else makes it `nearing` or `limited`. `unknownReason` says why; it starts with `stale_reading:` for an old
  reading or a passed reset, and with `unreadable_reading:` for a value that can't be read, which it names. Readings
  that don't decide stay in `windows`. The row says nothing about paid credits. Show the row's `state`, `anomalies` and
  each reading's seat and `asOf` as reported, rather than merging readings that happen to match.
- **Slack channels and people:** `GET /api/gateway/slack/channels` and `GET /api/gateway/slack/users` each return
  one page from Slack, read with the daemon's configured bot token, which never leaves the daemon. Channels are
  public and unarchived, as `{ id, name, isMember }`; people are `{ id, name, realName, displayName, isBot,
  deleted }`, with no email. Pass `cursor` (the previous page's `nextCursor`, `null` on the last page) and
  `limit` (default 100, at most 200). Inbound delivery needn't be enabled. Failures: 503 `slack_not_configured`
  when no bot token resolves, which is different from an empty list; 403 `slack_missing_scope` with the scope
  Slack names in `needed` (an older app may lack `users:read`); 429 `slack_rate_limited` with Slack's
  `Retry-After`; otherwise 502. Each request is a live Slack call, so page through a list when someone opens a
  chooser rather than polling it. Private channels and direct messages aren't listed.
- **Slices are found by folder name alone.** `GET /api/slices/:name`, `/:name/doc/*`, `/:name/proof-asset/*` and
  `GET /api/review/slice/:name` take only the name; the detail route reads `?mission` only together with
  `?project`. When two missions have a slice folder of the same name, the daemon keeps the first one it finds:
  that one is listed and served, and the other doesn't appear in `GET /api/slices` at all. Keep slice names unique
  across missions, as [Project workspace](project-workspace.md) says.
- **Queue state counts on `GET /api/slices`:** every list row has `queueCounts`, a current, uncapped count by
  `pending`, `in-progress`, `done`, `blocked`, `failed`, `denied`, `canceled` and `handed-off`; it is `null` when
  the row's project/mission scope cannot be resolved, catalog/candidate-root discovery is incomplete, the queue
  table or its `tags` column cannot be read, or the count read itself fails part-way (any partial count is
  discarded and the slice rows still return). This is
  separate from the existing `qitemCount` display membership field. Counts match exact typed `project:`,
  `mission:` and `slice:` tags in one shared queue scan. A `project:` tag naming a former id a project declares
  under `aliases:` counts as that project ([Project workspace](project-workspace.md#renaming-a-project)).
  Physical candidates include configured indexer roots and every catalog project's missions root. A row may omit
  `project:` or `mission:` only when its remaining tags identify exactly one physical slice with a resolved project
  and mission. Ambiguous matches count nowhere,
  even if first-wins discovery or a list filter leaves only one row visible; an explicit mismatched project or
  mission never counts. Several `slice:` or `mission:` tags on one row count only when they all name the same
  physical slice or mission (a slice's folder name and its frontmatter `id:`, say); a row that names two distinct
  slices, missions or projects counts nowhere, while `qitemCount` can include it under several tagged slices,
  subject to the existing project filter and the newest 500 rows per slice. Counts are recomputed on every list
  request. `?refresh=1|true` invalidates the separate listing cache, not a stored queue-count snapshot. This
  resolution does not change the returned slice list or filters.
- **Queue-derived state on `GET /api/slices`:** every list row also has `derivedState`, read from the same
  `queueCounts` with no further query, beside the authored `status`, which it never changes. It is `blocked`
  when any matched item is blocked, otherwise `in-progress`, otherwise `pending`. It is `idle` when matched
  items exist and none is open (`done`, `failed`, `denied`, `canceled` and `handed-off` are not open), and
  `none` when no item matched. `idle` does not mean nobody is working on the slice. It is `unknown`, never
  `idle` or `none`, when `queueCounts` is `null` because the counts could not be read. `?derived=blocked|in-progress|pending|idle|none|unknown`
  keeps only rows in that state, case-insensitively and after the `filter` status filter, so
  `?filter=active&derived=blocked` narrows the authored active slices to the blocked ones. An unknown value
  answers 400 `derived_invalid` when the indexer is ready. If no root is ready, the route returns 503
  `slices_root_not_configured` first. Every row's `slicePath` is absolute. The daemon keeps each configured root
  spelling and captures its physical target once with `fs.realpathSync.native` for each list request. It makes a
  relative spelling absolute and applies `path.resolve` to roots without `..`; a symlink alias in such a root keeps
  its alias spelling as `slicePath` metadata. For a root containing `..`, the filesystem follows a symlink before
  applying `..` (for example, `link/../missions` names `missions` beside the link target), and the resolved physical
  path is also its identity. If that capture fails, the daemon keeps the absolute configured spelling as metadata
  and treats the root as missing or unreadable without walking or re-resolving it in that request. Within that
  request, the daemon reads the slice list, candidate walks, queue counts, configured-root project ownership, and
  slice and project readiness through each configured root's captured physical target rather than re-traversing a
  symlink alias; this pins the configured root target for the request, not a filesystem snapshot of mutations inside
  that target or of separate catalog roots. Duplicate roots are removed after this normalization. Known missing configured or catalog project roots are excluded;
  unreadable roots and other catalog project errors make queue counts unknown.
  If the primary root's capture fails while another configured root is ready, the list request still returns 200 with the slices read from the other ready roots and `primaryRootReadiness: { state: "unknown" }` without re-reading the primary root through its configured spelling; when the primary root's capture succeeds, `primaryRootReadiness` is omitted (and a later failure reading project readiness from that captured primary root still returns 500).
  `rig scope slice ls --with-queue` and `--derived <state>` read this list once and
  join by physical slice path, only when it can confirm the daemon is this home's own (its `/healthz` instance id
  matches this home's); a daemon it cannot confirm gives `unknown` for every slice, because the same absolute
  path can name different workspaces. It rejects the whole list if any row's path is empty or not absolute,
  because it would resolve against the CLI's working directory. Each reason for `unknown` has its own warning:
  an unreachable daemon or one it cannot confirm, a malformed list (discarded whole), a row without
  `derivedState` (an older daemon), a `derivedState` value the CLI does not know (a newer daemon), a row the
  daemon itself reports as `unknown` (its counts could not be read), a path whose physical identity cannot be
  established, and a local slice absent from the list. If a root alias is retargeted between daemon counting and
  CLI response path resolution, one slice's state can show on another slice. The per-slice warnings count only
  the slices of the listing the command shows (after `--mission` and `--state`,
  before `--derived`), so another mission's slices never add a warning.
- **A terminal viewer's pane size:** add `?geometry=1` to the terminal websocket (`GET /api/terminal/<name>`) to
  learn the pane's columns and rows, so a browser terminal wraps lines where the agent's pane does. The size arrives
  as a binary frame holding UTF-8 JSON, `{"type":"geometry","cols":<n>,"rows":<n>}`: once when the viewer joins,
  before any output, and again whenever the pane's size changes (checked about every two seconds). Terminal output
  is always a text frame, so set `binaryType = "arraybuffer"` and read only binary frames as size frames. xterm.js's
  `AttachAddon` writes every frame to the terminal, binary ones included, so a viewer using it should leave
  `?geometry=1` off or read the socket's messages itself. With `terminal.fixed_geometry` on, the frame reports the
  pinned 90 by 27, or the window's own size when OpenRig didn't pin it: someone fixed its size by hand, or its sizing
  couldn't be read. When the size can't be read, no frame is sent
  and the socket stays open. The viewer is told the size and never sets it: the socket still has no resize message.
  Without the flag, the socket's frames are unchanged.


## Resume one banked original conversation

The opt-in original-only operation reuses `startup-history.v1`. It targets one exact rig and node,
with a retained snapshot and captured history. Platform boot enrollment remains an operator step.
These routes use the existing terminal bearer token.

1. Read `GET /api/startup/<rigId>/nodes/<nodeId>/original?snapshotId=<id>&historySessionId=<id>`.
   The preview uses that explicitly retained usable snapshot, even when a newer snapshot exists.
   It returns `revision`, the selected history and current model, effort, cwd and permission.
   `settingsSource.accountHome` describes the seat's current effective home configuration;
   `settingsSource.runtimeHome.uses` describes the home bound to this reviewed attempt, which can differ.
   Neither home selection proves an authenticated account; `accountHome.authentication` remains
   `"unconfirmed"`. A `daemon_environment` home is the daemon fallback, not a seat setting;
   `native_default` means the runtime default.

   When the snapshot saved more than one possible conversation for the seat (a capture after a reboot, when
   none was running), name one of them. `historySessionId` must be one of the candidates it saved for this seat,
   the same session-row IDs a launch plan lists for it; any other row answers `history_not_candidate`, naming the
   candidates. Nothing else picks one: the history list, its validation and the ordinary review still answer
   `source_unavailable`. The ID is OpenRig's saved session row, not the native conversation ID.

   The preview also returns `savedSettings`: for `model`, `effort`, `cwd` and `codexProfile`, the value the
   snapshot saved for the seat (`saved`), the value this resume passes (`applied`) and whether they match (`matches`), with
   `allMatch`. It compares OpenRig's saved records (`basis: "snapshot_seat_record"`), not what the original
   process ran. For `model`, `effort` and `codexProfile`, `null` passes none, so the runtime's default applies.
   The applied `cwd` is never `null`. A seat with no cwd resumes in `"."`, the daemon's own working directory, which the
   seat's terminal starts in, and the resume passes `"."` to the runtime. `cwd.saved` stays the saved record, `null`
   when the snapshot saved none. `cwd.matches` treats an absent cwd as `"."` and otherwise compares the recorded folder
   strings, so a seat with no cwd saved and none now matches, and a different saved folder cleared since doesn't.
   `settingsSource.cwd` names the seat's own cwd, `null` when it has none. The runtime home stays under `settingsSource`.

   Add `keepModel=<model>` to launch a model for this attempt only, such as the one the original process ran. The
   preview then reports `settingsSource.model` as `{ "value": <model>, "source": "kept_for_this_launch",
   "insteadOf": <seat's model> }`, and its `revision` covers it.
2. POST to the same `/original` path, without query fields, with `action: "resume"`, `snapshotId`,
   `historySessionId`, that `revision`, an `operationId` UUID, and `expectedOriginal` containing the banked
   `nodeId`, `sessionName`, `runtime` (`claude-code` or `codex`) and `nativeId`.
   Keep native conversation IDs in the private bank and request body. They are not returned in diagnostics.
   Send the same `keepModel` the preview had. A revision reviewed without it doesn't stand for a request with it,
   or the other way round. The result reports `keptModel: { model, insteadOf }`; the seat's saved model doesn't change.

It resumes only while the seat's recorded session still names the banked conversation. A `/clear`, `/resume`
or new conversation in that seat normally records a different one, and so does a changed resume type or
restore policy. After that, the preview answers `selection_changed` with "This seat's record changed since it
was saved", naming `rig snapshot <rig>` to save the current conversation, and a resume request returns a
partial `selection_changed` result. The preview compares the seat's current conversation, not only the saved
history row: a current session that names another conversation, or a present agent (behind a prompt or not)
whose proved native identity is another one, also answers `selection_changed`. Otherwise it answers as before
and adds `currentConversation`: `{ "state": "same", "basis": "record" | "running_agent" }`, or, when the
current conversation can't be established, `{ "state": "unknown", "reason": … }`, with `identityEvidence` for a
present agent. An unknown one is reported, not refused, and its diagnostics carry no native IDs. A changed runtime is refused earlier: the preview answers
`source_unavailable`, also naming `rig snapshot <rig>`, and a resume request returns a partial
`original_changed` result.

The operation keeps the current model (or the reviewed `keepModel`, for this attempt only), cwd, effort and
permission choices. The reviewed
`settingsSource.runtimeHome.uses` plan can first apply the selected original's recorded home as a new
revision before launch, rather than using the current home reported by `settingsSource.accountHome`.
Its original-only native effect uses the retained history and existing selected-history ownership checks.
A positively established matching original already running returns `code: "already_running_original"`
and `nativeEffect: false`. A retry of the same operation (same `operationId` and input) gets just that. Any other
request also gets `review`: `"current"` when it matches the current review, `"changed"` with a `message` when it doesn't,
or `"unknown"` with a `message` when it can't be checked because the seat's record, such as its permission choice,
can't be read.
A confirmed resume returns `code: "resumed"`, with `sourceSessionId`, `resultSessionId` and `operationId`.

An unavailable source, changed selection, different occupant, restoring-only result or unconfirmed native
identity returns a partial result. Existing occupants stay in place. This selected operation never substitutes
a fresh conversation. Its current-original check needs the existing qualified occupant, pane and native-record
evidence; a stored resume token by itself is insufficient. A legacy named history that cannot establish the
banked native identity remains partial. For Codex, the PID/start-time log and transcript are resolved in the
current selected runtime home used for launch. With no explicit home, the existing default-home and PID-bound
process-HOME reader supplies the home; the transcript lookup uses that same positively resolved home. Another
home's copy of the same thread UUID is not selected. These checks also serve conditional sends and record reads.
If a recorded explicit home changes before its running process is relaunched, its record may be unavailable;
the check does not borrow another home's copy or change the running process's account.

Retain the operation ID after a timeout. Repeating that same request first reconciles current native identity;
it reports a matching running original or `operation_unconfirmed`, and never dispatches that operation again.
If an earlier attempt with that review wrote the selected original's recorded home to the seat, and that write is still
the seat's latest home record, `operation_unconfirmed` names it in `runtimeHome.written` (`home`, `revision`) with
`notPutBack: "outcome_unknown"`. If the seat's home record can't be read, `runtimeHome.written` is `"unknown"`.
The correlation survives daemon restart. An operation ID reused with different input returns
`operation_conflict`. Inspect the recorded operation and seat before selecting any new attempt.
A request that gets as far as reserving its operation ID keeps that ID, even if a later check refuses it. Different
input under a reserved ID returns `operation_conflict`. Repeating the same input never starts a second launch: it may
repeat the earlier selection or identity refusal, find the original already running, or return `operation_unconfirmed`.
Inspect the operation and the seat before choosing a new attempt with a new UUID.

A source-level fixture pass establishes the tested ownership, selection and reporting paths. Actual native
conversation usefulness and authenticated-account continuity need a qualified runtime observation.

## Per-rig delivery drain

A maintenance owner can hold automatic queue wakes, watchdog delivery and stuck-sweep findings directed to one rig:

- `GET /api/rigs/:rigId/delivery-drain` reads its current control and retained-notice counts.
- `POST /api/rigs/:rigId/delivery-drain` begins a window, or renews the same window's review deadline:

  ```json
  {"drainId":"maintenance-window-1","owner":"maintainer@example","reviewAt":"2026-12-01T12:30:00Z"}
  ```

- `POST /api/rigs/:rigId/delivery-drain/end` with `{"drainId":"maintenance-window-1"}` explicitly ends that window.

Status includes the owner, start, review deadline and drain ID, `retainedWorkCount`, and `nativeStartsDeferred: false`.
The retained count is pending queue-wake intents plus due watchdog jobs, excluding maintenance review jobs; it is a count of notifications, not unique tasks. Work keeps its existing queue/outbox/job identities. Other destination rigs continue normally; a row's source rig and a watchdog's registering rig are provenance, not drain admission criteria.

A deadline prompts the recorded owner through the existing watchdog; it never ends a drain automatically. Review checks and repeat prompts have a five-minute minimum interval, including a past or near deadline. Its review job remains usable even if its owner's rig also has a delivery drain. Repeating BEGIN with the same ID and settings keeps the same window and job; renewal preserves the start. An active window is returned as status if a different ID is requested. A completed window's ID never starts it again.

END changes only the named current window and schedules one existing recovery pass for its pending queue notices. Repeating END does not schedule another pass. A delayed END for an earlier window cannot end a later one. `releaseScheduled` reports scheduling, not successful delivery: notices still use current queue state, recipient checks and normal receipts. The END pass adds no retry of failed, uncertain, in-flight, delivered or manually retained input. Completed work reconciles normally; existing failed or uncertain outcomes keep their ordinary recovery and visibility.

This is delivery-only maintenance. Direct sends, control/END requests and ordinary reads stay usable. Automatic native starts are **not deferred**, and input already in flight can finish. Coordinate native or daemon lifecycle work separately; this control does not promise all-activity quiet or graceful stop.

The automatic wake ladder also waits before attempt budgets, rung markers and escalation for work whose destination rig is drained, including a held escalation target. It resumes at the retained rung after END. Legacy workflow packets without outbox intents remain owed: their existing keepalive resumes after END, and the sweep reports them if they stay unclaimed. END's scoped recovery pass covers pending intents. Diagnosis re-presentations wait before spending their presentation receipt. An explicit resolve notification remains an explicit action and can pass through the delivery hold.

All watchdog evaluation for the held rig waits, including the context-usage watchdog's managed-compaction action. This does not add a native-start hold. If a drain admission read fails, automatic delivery proceeds and reports the uncertainty. Control/status failures remain errors, and failed BEGIN/END writes never report success.


## Read a seat's recorded knowledge

`GET /api/context-packs/seat-knowledge?rig=<rig-name>&seat=<seat-name>` reads the fixed
`LEARNED.md` and `RECAP.md` files for that seat without requiring a context-pack library.
It uses the same configured topology root and per-file legacy fallback as `rig context trace`.
The response includes `rig`, `seat`, `topologyRoot` and `files` in that order of filenames.

Each file carries its canonical `path`, `source` (`topology.root`, `legacy` or `absent`),
`resolvedPath`, verbatim `content` and `extent`. A present file has `extent: "whole-file"`,
including an empty string for an empty file. An absent file has `extent: "absent"`, null
content and null resolved path. Legacy reads retain the trace's named migration advisory.
Only the seat level is read; ancestor knowledge is not included. A read failure returns
HTTP 503 rather than claiming absence. A missing/invalid rig or seat path segment returns 400.

This read does not prove that a seat is active, summarize or excerpt its notes, enumerate
other files, or write a recap. Existing daemon read-access conventions apply.


## Read what a seat was told, and check it

`GET /api/context/seat?seat=<session-name>` (or `?seat=<logical-id>&rig=<rig>`) returns the context a seat received, in
the order it meets it; `GET /api/rigs/:rigId/nodes/:logicalId/context` is the same read by node. `rig context seat` prints it.
Each piece has an `order`, a `channel` (`guidance`: files its runtime loads before the first turn; `skills`; `resources`;
`first-input`: the generated identity block and startup text typed in; `pulled`: commands it is told to run for more
context), a `kind`, a `title`, its `source` (`layer`, `path`, and `describe` in plain words), the file and lines it sits in,
its `text` (bounded), `bytes`, `sha256` and `notes`. The seat's own guidance file is split into OpenRig's managed blocks,
each named by the startup file it was written from, and the text written around them. The read is built from the seat's
launch record and the files on disk now; a launch-record file that isn't in the guidance file now says so in `notes`. Each block
carries its standing (`block`) as a start decides it from OpenRig's write records: OpenRig's own text is refreshed from its source
(a source that changed since the launch says so in `notes`), and a block a person edited since OpenRig wrote it is kept, so the
seat reads that text. A seat with no launch record shows only what is on disk.

For a Claude Code seat, the files the runtime loads by itself follow its documented order (code.claude.com/docs/en/memory):
this machine's managed `CLAUDE.md`, the user's `~/.claude/CLAUDE.md` and their `~/.claude/rules` files, then from the highest folder
down (never the filesystem root) each folder's `CLAUDE.md`, `.claude/CLAUDE.md` and `CLAUDE.local.md`; after the seat's own file come
its folder's `.claude/CLAUDE.md`, `.claude/rules` files and `CLAUDE.local.md`. A rule with a `paths` field loads only when the agent
touches a matching file, so it isn't listed; a rule is shown without its frontmatter, as Claude Code loads it, and a linked rule
outside the seat's folder is noted as waiting for the one-time approval of external imports. Each `@path` a file imports is read right after it, up to four hops, as a piece of
its own; one that isn't there is noted on the importing piece (`imports`, `found: false`), and the check reports it. For a Codex
seat, the user's `~/.codex/AGENTS.md` and each folder's `AGENTS.md` above the seat's. Codex 0.164 and later may get OpenRig's
blocks with the launch (its developer instructions) rather than in `AGENTS.md`, and no launch record says which; when its `AGENTS.md`
holds no blocks, they are shown from their sources and the check reports nothing missing.

`POST /api/context/check` with `{"rig": "<rig id or name>"}` checks every seat of a rig, or `{"seat": "<session name>"}` one
seat; `rig context check` prints it and exits 1 when it finds a gap. A finding is a `gap` or a `note` (a path from another
machine's layout, worth a look but not broken here). It checks paths in the text (not in code fences, and not paths the text
says to create), `rig context get|profile <ref>` refs against the context library as `rig context get` resolves them, skill
names the text tells the seat to use, and routing evals: a seat's `ROUTING.yaml` in its topology folder lists sample tasks
and the skill each should reach (`tasks: [{task, expect}]`); a case is a gap when the seat doesn't have the skill or the skill has
no description, and a note when another skill's description only carries the task's words better (a word count, not the model). A
managed block a start rewrites is checked as its source has it, since that is what the next start writes; a block a start keeps is
checked as it stands. A `rig context profile <ref>` also needs the pack to declare atoms.

Where exactly one answer is right, a finding carries a `repair`: one line of one file, at the text's source (the seat's own
guidance text outside OpenRig's blocks or in a block a person edited, or a block's startup file), never a file built into OpenRig, and never a `CLAUDE.md` or
`AGENTS.md` more than this agent reads (the user's own, or one in a folder above the seat's): those findings say what to decide. The daemon keeps each
repair under `$OPENRIG_HOME/state/context-repairs/<id>.json`; the id stays the same for the same change.
`GET /api/context/repairs/:id` reads one. `POST /api/context/repairs/:id/apply` (`rig context repair apply <id>`) applies it; the
record names who asked (`by`: the seat in `X-OpenRig-Session`, which a seat's `rig` sends, or none from a person's own terminal).
The header is how OpenRig names a caller, not authentication, so nothing is refused for it. Apply refuses a file outside the seat's
context sources, a link, a line inside a block a start rewrites, or a file that
changed since the check read it (HTTP 409 with `changed`), writes the line, and checks the seat again (`gone`). `takesEffect`
(and `effectAt`, `next-start` or `rig-up`, on the repair) says when the change reaches the agent: a block's source when a launch or restore (`rig up --existing`) rewrites the block, not an in-place restart; its own guidance file for
certain at its next start, though its running session may be shown the change sooner. `POST /api/context/repairs/:id/undo`
(`rig context repair undo <id>`) puts an applied repair's line back, under the same rules (recording who asked, the same files), and
checks again (`back`: the gap is found again). It finds the line where the repair wrote it, or, if other edits moved it, as the
only line with that text; otherwise it refuses with HTTP 409 `line_moved` and names the line to put back by hand.

To put a repair in front of a person, `POST /api/context/repairs/:id/propose` with `{ "person": "<their id>" }` files a Needs you
decision for them: the diff in its body, the file it changes as its evidence, and Accept and Not now as its options; a `context-repair:<id>` tag. A seat that sends it is the asker, and the answer wakes it; otherwise OpenRig asks. While
a repair's card is open, proposing it again returns that card. `rig context check --propose <person>` and
`rig context repair propose <id> --to <person>` use it. When the person's answer is Accept, from any surface, the daemon applies
the repair under the same checks, records it on the repair (`applied`: when, the queue's attribution of the answer, and
whether the gap is gone) and notes the outcome on the row while it is live. Not now changes nothing.
