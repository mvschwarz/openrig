---
kind: as-built
title: Mission Control — Queue Observability + Verb Contract
status: active
topics: [coordination, observability]
domains: [engineering-advisor, operating-advisor, orchestrator, human-operator]
applies-when: |
  Need to know how the daemon-backed Mission Control surface works — the
  seven views, the nine write verbs, the action audit table, the
  bearer-token middleware, or how queue observability maps to the
  coordination primitive's sources.
siblings: [coordination-primitive.md, workflow-runtime.md, ../ui/project-and-for-you.md]
prerequisite-reads: [../README.md, coordination-primitive.md]
last-verified-against-source: e8f0ab340db773392ec8be75b072d1c0f3068a50
last-updated: 2026-10-08
---

# Mission Control — Queue Observability + Verb Contract

Mission Control is the daemon's queue-observability and operator-action
surface, mounted at `/api/mission-control` over the coordination primitive's
`queue_items` and `stream_items` (see `coordination-primitive.md`). It has
seven views, nine verbs, a recent-ships cap of 10
(`mission-control-read-layer.ts:107`), and a daemon-backed action audit
table. In the web UI the old `/mission-control` page now redirects to
`/for-you`, and the For You feed carries the verb actions (§6).

> Verified against source at main `e8f0ab340db773392ec8be75b072d1c0f3068a50`. A bare file name such as
> `mission-control-read-layer.ts:31` is in
> `packages/daemon/src/domain/mission-control/`; `domain/…`, `routes/…`,
> `middleware/…`, `db/…`, `index.ts`, `server.ts` and `startup.ts` are under
> `packages/daemon/src/`. Each count sits beside the command that produces
> it; run the command from the repository root to refresh it.

## 1. The seven views

`MISSION_CONTROL_VIEWS` is the canonical view list
(`mission-control-read-layer.ts:31–39`): `my-queue`, `human-gate`, `fleet`,
`active-work`, `recent-ships`, `recently-active`, `recent-observations`.

Views: **7** — `sed -n '/^export const MISSION_CONTROL_VIEWS = \[/,/\] as const;/p' packages/daemon/src/domain/mission-control/mission-control-read-layer.ts | grep -c '^  "'`

All seven return rows in the 9-field phone-friendly content model,
`CompactStatusRow` (`mission-control-read-layer.ts:60`): rig/mission name,
current phase, active|idle|attention|blocked|degraded, next-action,
pending-human-decision, read-cost, last-update timestamp,
confidence/freshness, evidence link. The type's doc comment
(`mission-control-read-layer.ts:43–59`) makes the model non-negotiable across
all seven views: UI may render compact, JSON preserves all nine. Four further
optional fields carry the queue item's id and context.

Required row fields: **9** — `sed -n '/^export interface CompactStatusRow {/,/^}/p' packages/daemon/src/domain/mission-control/mission-control-read-layer.ts | grep -c -E '^  [a-zA-Z]+:'`

`MissionControlReadLayer.readView` (`mission-control-read-layer.ts:143`) maps
each view to its source:

- `my-queue` / `human-gate` / `active-work` / `recent-ships` query
  `queue_items` via `QueueRepository`. `my-queue` uses the `operatorSession`
  query parameter when given, else `workspace.operator_seat_name` (default
  empty), else the only registered human; when none is found, or more than
  one, it returns no rows and a `degradedFields` note rather than widening the
  view (`mission-control-read-layer.ts:137–141`, `:166–168`;
  `routes/mission-control.ts:521`).
- `fleet` calls `MissionControlFleetCliCapability.rollupFleet()`
  (`mission-control-read-layer.ts:197`;
  `mission-control-fleet-cli-capability.ts:109`), which walks the rig
  registry (`:110`), summarises each rig's `queue_items` (`:135`), and runs a
  per-rig CLI capability probe (`makeLocalCliCapabilityProbe`, `:77`, wired
  at `startup.ts:1597`).
- `recently-active` delegates to the view projector's built-in
  `ViewProjector.show("recently-active")` (`mission-control-read-layer.ts:246`).
- `recent-observations` reads the latest 50 `stream_items` via `StreamStore`
  with `direction: "latest"` (`mission-control-read-layer.ts:265–268`).

There is no filesystem fallback. When no `StreamStore` is wired,
`recent-observations` returns no rows with
`sourceFallback: "stream-store-not-wired"`
(`mission-control-read-layer.ts:258–262`), and `fleet` always reports
`sourceFallback: "daemon-internal-projection"`
(`mission-control-fleet-cli-capability.ts:156`).

> Scope note: this module describes the daemon's verb vocabulary. It does
> NOT enumerate which verbs the For You cards offer; that surface is
> described in `../ui/project-and-for-you.md`. The terminal UI opened by bare
> `rig` or `rig tui` is called the "mission-control TUI" in source
> (`packages/tui/README.md:1`), but it does not call these routes.

## 2. The nine verbs (the write contract)

`MISSION_CONTROL_VERBS` (`mission-control-action-log.ts:14–29`) is the verb
list. The verbs execute through `MissionControlWriteContract.act`
(`mission-control-write-contract.ts:131`); the closure mapping is
`verbToClosure` (`:509`).

Verbs: **9** — `sed -n '/^export const MISSION_CONTROL_VERBS = \[/,/\] as const;/p' packages/daemon/src/domain/mission-control/mission-control-action-log.ts | grep -c '^  "'`

| Verb | Effect |
|---|---|
| `approve` | `state="done"`, `closure_reason="no-follow-on"` |
| `deny` | `state="done"`, `closure_reason="denied"` |
| `route` | `state="handed-off"`, `closure_reason="handed_off_to"`, `closure_target`+`handed_off_to`=route target; creates a new queue item at the route target (1-hop) |
| `annotate` | no queue mutation; audit record only |
| `hold` | `state="blocked"`, `closure_reason="blocked_on"` |
| `drop` | `state="done"`, `closure_reason="canceled"` |
| `handoff` | same closure and new destination item as `route`; the 4-step shape (see below) |
| `resolve` | for a `blocked` item parked on a human seat or a well-formed typed gate (`external:`, `fold:`, `auth:`): moves it to `in-progress` with required decision/satisfaction evidence in the transition note; typed waits are recorded as blocker resolutions, not human decisions. Qitem dependencies, malformed gates and non-blocked items are refused; no closure and no new item (`:369`, `:386`, `:410–411`). After commit it sends a best-effort nudge with the decision text to the item's owner unless `notify: false` (`:450–467`); the CLI wrapper is `rig queue resolve <qitemId> --decision <text>` (`packages/cli/src/commands/queue.ts:828`) |
| `answer` | only for a `pending` ask addressed to the acting person: a choice (`questionId` + `optionId`) through `QueueRepository.recordHumanAnswer`, or their words (`decision`). On an ask with several questions, words answer one question: the one `questionId` names, or with none named the first unanswered one, recorded through `recordHumanAnswer` as a typed reply, so a partial set stays pending (#3556). Words no question can take (a `questionId` the ask doesn't have, none left unanswered, or different words for a question of a complete set whose return didn't finish) go back to the asker whole as an unplaced reply (`human-reply-unplaced` tag, `replyTo` the ask) that changes no answer; words with no question named on a complete set are the exception, and close it as a whole reply carrying every recorded answer. When the ask's source names a rig this daemon doesn't know, the unplaced words are kept on the ask instead, once, in a daemon history note (`human-reply-unplaced kept:`) that isn't an answer, and the receipt says `kept: true`. Either way, the receipt (`outcome: recorded`, `unplaced: true`) says they weren't placed, and the same words from the same person for the same question again send or keep nothing twice. `closeAsk: true` closes the whole ask with the words instead, through `resolveDirectHumanReply`, which places them under the first unanswered question (on an ask with a relayed answer, through `writeRelayedAnswer`, whose one return carries the words ahead of the relay history); so do words with no question named on a one-question ask (words naming its question are recorded as its answer, which completes the set), and words on a runner's permission request. Once answered, one reply row goes to the asking seat (`human-answer` tag, `replyTo` the ask, an id derived from the ask) and then the ask closes once with `human-decision-resolved`, the order Slack's answer continuation uses. With neither a choice nor words, a complete question set whose return didn't finish is sent again with exactly its recorded answers. A closed ask answers 409 `qitem_already_terminal` and records nothing; a refused answer is 400 `answer_not_recorded`; 409 `answer_not_closed` means the ask stayed open: its return failed, it changed before its close, or a retry came in other words than the reply already returned (that retry isn't sent). The TUI's Feed sends it |
| `retract` | takes back the answer an ask holds now, named by `answerId` (`QueueRepository.activeAnswer`: the reply row's id, or `answer:<ask>:<withdrawals>:<digest>` for an answer kept on the ask), in one transaction (`QueueRepository.withdrawHumanAnswer`). The ask reopens to `pending` (an open one stays open) with its `human_answers`, resolution, closure and handoff cleared; the rows that carried the answer (its reply, or a permission request's receiving-agent row) are tagged `answer-withdrawn` (closed `canceled` while open), and a daemon note on the ask names the answer, so readers skip it and the next answer row's id carries the withdrawal (`answerRoundKey`). The asker, a receiving agent and a conversation each get an `answer-withdrawn` row; each notice's receipt outcome is `wake_requested`, `not_woken`, `wake_not_retained` or `undelivered` (one that can't be recorded doesn't hold the withdrawal back); a wake refused at a seat's open prompt is retried when it clears (`retryPromptWakesOnClear`). A seat's own prompt answered in words retires its words row too, and the next words row's id carries the withdrawal (`nativeWordsRowId`). A retry naming the same answer is answered from its record (audit `operation` `retract:<answerId>`); one naming an answer the ask no longer holds is 409 `answer_superseded`. Relayed answers are refused |

`annotate` requires `annotation`, `hold` and `drop` require `reason`, `route`
and `handoff` require `destinationSession`, and `resolve` requires a non-empty
`decision`. A missing `annotation`, `destinationSession` or `decision` returns
400. A `drop` without `reason` passes the queue closure check and is refused by
the audit record instead; the wrapped `reason_required` error has no status
mapping, so it returns 500 (`mission-control-action-log.ts:128–133`,
`mission-control-write-contract.ts:245–248`). Items already `done` or
`handed-off` are refused with 409 `qitem_already_terminal`, except under
`resolve`, which answers 409 `qitem_not_leg1_parked` for any item that is not
blocked on a human seat or a well-formed typed gate (`external:`, `fold:`, `auth:`). An unknown item returns 404 `qitem_not_found`
(`routes/mission-control.ts:240–251`, `:330–341`).

Each verb except `answer` is one atomic daemon transaction (`answer`'s queue writes are the repository's own, in the order above, then its audit row and event): the queue mutation via
`QueueRepository.updateWithinTransaction()` (`domain/queue-repository.ts:2371`,
which keeps the hot-potato closure validation — see
`coordination-primitive.md` §3), an audit row in `mission_control_actions`
(`mission-control-write-contract.ts:207`), and a persisted
`mission_control.action_executed` event (`:225`), all in one
`db.transaction`. For every verb except `annotate`, that transaction is
opened by `EventBus.withNotifyEnvelope` (`:157`; `domain/event-bus.ts:112`,
`:126`); `annotate` opens `db.transaction` itself
(`mission-control-write-contract.ts:308`).

The 4-step `handoff` shape (source-update + destination-create + best-effort
notify + audit-record append) is shared by `route`. The destination item is
created in the same transaction (`createWithinTransaction`, `:173`), along
with the successor's wake intent (`stageWakeIntent`, `:195`, checked by
`assertTerminalClosureHasIntent`, `:242`). The wake itself runs after commit
(`deliverWakeForSuccessor`, `:264`). It is on unless the caller passes
`notify: false` (`domain/queue-repository.ts:1182`), and a notify failure
does NOT roll back durable mutations (`mission-control-write-contract.ts:272–275`).
A failed destination create rolls back the source closure, the audit row and
the new item together
(`packages/daemon/test/mission-control-write-contract.test.ts:220`).

## 3. The action audit table

`mission_control_actions` (`db/migrations/037_mission_control_actions.ts:58`
`CREATE TABLE IF NOT EXISTS mission_control_actions`) is append-only at the
API surface: `record()` is the only writer `MissionControlActionLog` exposes
(`mission-control-action-log.ts:113`). It records every operator action
through Mission Control with before/after queue item snapshots for forensic
reconstruction. Columns include `action_verb` (TEXT, app-layer enum
enforcement, `037_mission_control_actions.ts:60`) and `acted_at` (TEXT NOT
NULL ISO timestamp, `037_mission_control_actions.ts:63`);
indexes `(acted_at DESC, action_verb)`, `(qitem_id, acted_at DESC)`,
`(actor_session, acted_at DESC)` (`037_mission_control_actions.ts:72–77`).
One later migration adds a nullable `identity_provenance` column
(`db/migrations/065_identity_provenance.ts:18`). The acting session comes
from the `X-OpenRig-Session` header when present (the CLI sends it); a
headerless browser request falls back to the body `actorSession`. The row
records how the actor was established: `transport:v1`, `relay:v1` for a
forwarded request, `claimed:v1` for a headerless body actor, or
`origin-unknown:v1` (`routes/mission-control.ts:347–351`;
`routes/require-sender-identity.ts:120`).

Scope approvals (`POST /api/scope/approve`) also append `approve` rows through
the same `MissionControlActionLog`, with `qitem_id` null and the scope target
in `audit_notes_json` (`domain/scope/scope-approve.ts:292`). The audit browse
(§4) reads only this table.

## 4. Bearer middleware, notifications, audit browse

- **Bearer-token middleware** — `middleware/auth-bearer-token.ts`.
  Constant-time comparison via Node `crypto.timingSafeEqual`
  (`constantTimeEqual`, `:36`, `:50`). `authBearerTokenMiddleware` (`:93`)
  passes every request through when no token is configured (`:98`). The
  token comes from `OPENRIG_AUTH_BEARER_TOKEN` (`index.ts:288`). The daemon
  refuses to start when the bind host is set explicitly, is neither loopback
  nor Tailscale (a hostname is resolved first), and no bearer token is set
  (`assertBindAuthInvariant`, `auth-bearer-token.ts:240`, called at
  `index.ts:296`). Bearer enforced on the write routes:
  `app.post("/action", requireAuth)` (`routes/mission-control.ts:307`) and
  `app.post("/notifications/test", requireAuth)` (`:308`). Reads are not
  bearer-gated. It is one static token; no OAuth/SSO/per-user model
  (`auth-bearer-token.ts:11–14`). Every Mission Control request, read or
  write, first passes the daemon's `/api/*` browser boundary
  (`server.ts:647`; `middleware/browser-boundary.ts`): only known target host
  names, and, when an `Origin` header is present, only the daemon's own UI
  origin or an `OPENRIG_ALLOWED_ORIGINS` entry. A valid bearer token waives
  only the host-name check.
- **Notification dispatcher** — two adapters
  (`notification-adapter-ntfy.ts`, `notification-adapter-webhook.ts`) plus
  `notification-dispatcher.ts`. `OPENRIG_NOTIFICATIONS_MECHANISM` selects
  `ntfy`, `webhook` or `none`, and the default is `none`
  (`startup.ts:1642`). A dispatcher starts only when
  `OPENRIG_NOTIFICATIONS_TARGET` is also set (`:1643`, `:1650`) and the
  target URL passes validation (`:1661`); an unrecognized mechanism with a
  target set throws during daemon startup (`:1656–1659`). The ntfy adapter
  posts to a topic URL that the ntfy phone app subscribes to
  (`notification-adapter-ntfy.ts:1–6`). Notifications fire when a
  `human-gate` queue item is created, and also on each completed verb when
  `OPENRIG_NOTIFICATIONS_INCLUDE_VERB_COMPLETION=1` (`startup.ts:1648–1649`);
  each item, trigger and mechanism is sent at most once per daemon run
  (`notification-dispatcher.ts:119–134`, `:156–158`). `POST
  /notifications/test` returns 503 `notifications_unconfigured` when no
  dispatcher is running (`routes/mission-control.ts:481–492`).

  Adapters: **2** — `git grep -l 'implements NotificationAdapter' -- packages/daemon/src | wc -l`
- **Read-only audit-history browse** — `MissionControlAuditBrowse.query`
  (`audit-browse.ts:78`) over `mission_control_actions`, exposed at
  `GET /api/mission-control/audit` (`routes/mission-control.ts:441`) with
  filters (including `scope_tier`, `scope_id`, `scope_path` and
  `approval_scope` for scope-approval rows) and `(limit, before_id)`
  pagination cursored on `(acted_at, rowid)` (`audit-browse.ts:134`); the page size
  defaults to 50 and is capped at 200 (`audit-browse.ts:61–62`).

## 5. Mission Control events

The `RigEvent` union starts at `domain/types.ts:108`; its four
`mission_control.*` members are at `domain/types.ts:308–313`.

`RigEvent` members: **98** — `sed -n '/^export type RigEvent =/,/^export type PersistedEvent/p' packages/daemon/src/domain/types.ts | grep -c 'type: "'`

`mission_control.*` members: **4** — `sed -n '/^export type RigEvent =/,/^export type PersistedEvent/p' packages/daemon/src/domain/types.ts | grep -c 'type: "mission_control\.'`

- `mission_control.action_executed` — written by the write contract
  (`mission-control-write-contract.ts:225`).
- `mission_control.cli_drift_detected` — emitted by the fleet capability
  probe (`mission-control-fleet-cli-capability.ts:171`).
- `mission_control.notification_sent` / `mission_control.notification_failed`
  — emitted by the notification dispatcher (`notification-dispatcher.ts:174`,
  `:184`).
- *(retired)* `mission_control.view_refreshed` — retired per #490; views are
  read-on-demand queries without background refresh caching.

## 6. Route surface

`missionControlRoutes({ bearerToken })` is mounted at `/api/mission-control`
(`server.ts:790–793`). Routes (`routes/mission-control.ts`): `GET /views`
(`:259`), `GET /cli-capabilities` (`:264`), `GET /destinations` (`:276`),
`GET /sse` and its alias `GET /watch` (`:303–304`; they forward
`action_executed` and `cli_drift_detected` events,
`:289–291`), `POST /action` (`:314`, auth-gated), `GET /audit` (`:441`),
`POST /notifications/test` (`:481`, auth-gated), and `GET /views/:view-name`
(`:509`).

`POST /action` accepts an optional `hostId`: for a non-local host it forwards
the same verb to that host's daemon (http-transport host entries only; 10 s
timeout). The origin host writes the audit row and nothing is written
locally; a forwarding failure returns 502 `remote_action_failed` with a
`failureClass` (`routes/mission-control.ts:13`, `:352–414`).

In the web UI (`packages/ui/src/routes.tsx`), `/mission-control` is a
redirect to `/for-you` (`:495–500`). `/for-you` renders the For You `Feed`
(`:130–134`), whose cards call `POST /action` through `VerbActions`
(`packages/ui/src/components/for-you/FeedCard.tsx:13`), and `/search` renders
`AuditHistoryView` over `GET /audit` (`routes.tsx:304–308`).
`MissionControlSurface`
(`packages/ui/src/components/mission-control/MissionControlSurface.tsx:9`)
still exists and renders the same `Feed`, but nothing imports it. UI detail
lands in `../ui/project-and-for-you.md`.

## See also

- `coordination-primitive.md` — the `queue_items`/`stream_items` sources
  Mission Control reads, and the hot-potato closure contract verbs honor.
- `workflow-runtime.md` — the workflow transactional-scribe runtime.
- `../ui/project-and-for-you.md` — the For You feed that carries the verb
  actions in the web UI.
- Source roots: `packages/daemon/src/domain/mission-control/`,
  `packages/daemon/src/middleware/auth-bearer-token.ts`,
  `packages/daemon/src/routes/mission-control.ts`,
  `packages/daemon/src/db/migrations/037_mission_control_actions.ts`.
