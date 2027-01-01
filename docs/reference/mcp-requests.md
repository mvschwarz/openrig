# Requests through OpenRig's MCP tools

An assistant connected to an OpenRig daemon through its MCP tools (`rig mcp serve`) sends work to a team's seats and answers
what's addressed to it with the queue tools. This page says how to keep one request as one item, how to follow it, and what
the errors mean.

## What your connection can do

The tools your connection offers, and what they return, are the authority. A listed tool isn't access by itself: the
connection's grant decides which rigs, seats and items it reaches. `out_of_scope` ("… is outside what this connection may
reach") means the grant doesn't allow it: say so, and don't look for another way.

## Choosing who to send to

- **List the team** with `rig_team` and send to an address exactly as it's listed.
- **If more than one could be the one your person means,** ask which, using the names the list shows. Don't pick from your
  own history or memory.
- **`takesRequests: false`** means its owner says it takes no requests. A request sent there is still written, and the
  answer carries `requestsAdvisory`. Tell your person, and send it to someone else if they want.
- **Judge a member by what the list records** (its label, `participant.app` and `participant.kind`), never by a product
  name. What the list doesn't record is unknown.

## Request IDs: one request, one id

`rig_queue_create` accepts an id you choose (`qitemId`). Choose it before you send, and keep it.

- **A new id for every new request,** unique to it: for example `qitem-` and random letters. Never reuse an earlier
  request's id, even for the same recipient.
- **The same id for a retry of the same request.** If a create's outcome is uncertain (a timeout, or an error after
  sending), read that id with `rig_queue_show` first. Create again only if it doesn't exist, and only with that same id: a
  new id would send the request twice. If your connection doesn't offer `rig_queue_show`, retry with the same id and the
  same arguments: a create that already landed is answered from the stored item.
- **If a create's answer carries `createWarning` with `qitem_body_not_saved`,** that id already belonged to an earlier
  request to the same recipient, with a different body. Your new request wasn't sent: the earlier item came back
  unchanged. Read it first: if it's your own earlier attempt at this request, it's already sent, so follow it. Choose a
  new id only for a different request.
- **If a create fails with `qitem_id_reuse`** ("… is already taken"), the id belongs to another item. Choose a new id and
  send it again. When its message says this id was already sent from here another way (through the network, to a host
  that answered with its item, or staged for one), it's this same request: read it where the message says, and use a new
  id only for a different request.
- **If a create's answer carries a `possible_duplicate` advisory,** it names work this may duplicate: an item already
  there under its id, or an earlier push of this id to a host, whose outcome isn't known. Whether this request was sent
  is its `state` and message. Tell your person, and don't send it again under a new id.

## Following a request

- **Start with `rig_queue_show`** on the id you kept. Acceptance isn't completion: a request can be accepted and still
  waiting.
- **If it names a successor** your connection can read, follow that item. A successor that names a `host` is on that
  host: pass it to `rig_queue_show`, as you do for a request you created on another host. If the successor or the answer
  is outside what your connection reaches, say so: a handoff isn't an answer.
- **Say how the recipient picks requests up** when the team list says (when its person asks it, or on its check-in
  schedule). When the list doesn't say, it's unknown: don't promise a time.

## Waiting for answers in one conversation

An authenticated local HTTP connection with a seat can group new questions using
`rig_queue_create` with `answerConversation: { id: "call-unique-id", position: 0 }`.
Append the next question at position 1, then 2, and so on. Each still has its own
`qitemId`; retry with the same question id, conversation id and position. A retry
neither duplicates the question nor moves it. Membership is stored with the question;
the next append position survives retention deleting some or all earlier members.
The same conversation name under a different principal or seat names a separate set.

Call `rig_queue_show` with `conversationId` instead of `qitemId`, and optionally a
positive `waitSeconds`. It returns the next unconfirmed answer in question order as
soon as that answer is ready. A does not wait for B; an early B remains behind A.
Another concurrent HTTP create can append a question while the wait is open.
`rig_queue_wait` is still the seat's work inbox, not this answer stream.

An `outcome: "answer"` includes the queue `item` and a stable `answerId`. Deduplicate
by that id before presenting it. On the next call, pass the ids the client confirms
it received/presented in `confirmedAnswerIds`. Until confirmed, retrying returns the
same answer unless the question is reopened and answered again: that correction has
a new id. For a late-answer opted-in question, the answer contains only words supplied
by the selected lead's verified close; a close without new words stays `attention`.
Earlier fallback or other-actor outcomes do not become the lead's answer.
While the question's metadata is retained, any previously offered id
remains confirmable, including on final stop;
confirming it advances that question. Read the question directly to inspect a later
correction after confirmation. Reading alone does not consume an answer.

`waiting`, `attention`, `empty`, `timeout`, `interrupted` and `stopped` are not answers. A final
non-answer (including erased answer content) returns an `attentionId`. Explicitly
acknowledge it with `confirmedAttentionIds` to advance to B. This does not acknowledge
an answer or follow a successor; a handed-off item can be followed separately with
`qitemId` within the connection's permissions. A blocked question has no acknowledgeable
id because it may still be answered. Reopening invalidates an unconfirmed final
non-answer's token; an already accepted acknowledgement remains idempotent.

At an orderly call end, use `conversationId`, `stop: true`, and any final
`confirmedAnswerIds` and `confirmedAttentionIds`. A positive wait that times out,
cancellation, disconnect, or rejection after a wait ceiling is lowered also stops
that conversation permanently. `attention` and `empty` do not stop it;
`waitSeconds: 0` reads immediately and is not a timeout.
Graceful daemon shutdown returns `interrupted` when a positive wait has no answer
yet. It does not stop the conversation or arm recovery; retry the same id after
the daemon returns. An available answer still takes precedence over interruption.
Every unconfirmed question opted into `lateAnswer: true` is then
armed through the existing native late-answer path, including an already answered
B waiting behind A. A create arriving after the stop is armed too. Late answers
require the grant's registered person and an explicit local lead destination.
Questions without that opt-in remain readable but have no promised follow-up.
Each read accepts its answer and attention confirmations together. Explicit stop
accepts its final confirmations and records recovery in one transaction: a refused
or failed stop leaves those confirmations unapplied. Do not re-send confirmations
already accepted by an earlier read after their question metadata has been erased.
Committed receipts wake overlapping conversation reads. Receipt and stop wakeups
are internal transient notifications, excluded from the global event feed and replay.
Automatic timeout/disconnect recovery can stop without stale receipts; durable
confirmations still decide which retained questions need follow-up.

A returned `followUps` array names each eligible question and whether its stop was
`recorded` or `unconfirmed`. If retention erased a question's earlier follow-up,
the stop preserves that erasure and reports that member as `unconfirmed`, while
committing recovery for the other members. Unrelated database failures still fail
the whole stop. A failed stop request reports `followUp: "unconfirmed"`;
do not rely on those follow-ups. Disconnect failures are also logged by the HTTP
adapter because it can no longer return a response. `recorded` means native recovery
intent is saved, not that the person has received an update. Confirmation lost before
it is recorded can cause an answer to be presented again through recovery.
A stopped conversation stays stopped; use a new id for the next call. The question
records and confirmations survive a daemon restart. Whether a particular voice app
can issue a concurrent create while its tool call is open needs qualification in
that app; HTTP server support alone does not establish that.

## Answering what's addressed to you

Items addressed to your seat are yours; `rig_queue_list` with `owned` set lists them. For each, claim it
(`rig_queue_claim`), do it, then close it done with closure reason `no-follow-on` and the answer in `resolution`
(`rig_queue_update`). The sender reads that answer on the same item, so give one answer per request, on that request.
Since 0.7.31, while your conversation is running, `rig_queue_wait` waits for new items addressed to your seat and returns
them without claiming them; call it again with the cursor it returns. It can't wake a conversation that isn't running,
so a check-in or wake set up for your seat still matters: look at your items again when one comes, and whenever your
person asks. On a connection whose credential names several seats, call `rig_join` for your seat's handle and pass it
as `as` on every call. Handles don't expire and work in any chat with the same configuration, so conversations that
must stay apart need separate grants. After a grant is narrowed to one seat, a conversation still passing an old
handle acts as that seat without saying so.

To park a row you own while waiting on something outside OpenRig, use `rig_queue_update` with `state: "blocked"` and
an explicit `blockedOn` such as `external:release-notes`. Use a non-empty gate name without an address. For work held on
another queue item, use its id if the connection can read it. The park result reports `state: "blocked"` and whether
this update recorded a timer (`parkTimerRecorded`). An attached app checks its items again through the queue tools.

## If something seems wrong

| What you see | What it means | Next |
|---|---|---|
| `destination_not_found` ("No seat here is named …") or `destination_ambiguous` | the address isn't exactly one seat the list shows | use an address exactly as listed, or ask your person which |
| `out_of_scope` | your connection's grant doesn't reach it | say so |
| `createWarning`: `qitem_body_not_saved` | the id was an earlier request's; nothing new was sent | read the returned item; follow it if it's the same request, and use a new id only for a different request |
| `qitem_id_reuse` | the id is taken by another item, or this request was already sent from here another way (the message says where) | choose a new id and send again; if it was already sent, read it where the message says instead |
| `possible_duplicate` in a create's `advisories` | it names work this may duplicate; whether this request was sent is its `state` and message | tell your person; don't send it again under a new id |
| `fair_use_retry_later` | a limit on new work held this create back, and this call wrote nothing | retry after `retryAfterSeconds` with the same id; work you already have continues. With `earlierAttempt: "unknown"`, an earlier try with this id may have landed: `rig_queue_show` it first |
| a timeout, or an error after sending | the create's outcome is unknown | `rig_queue_show` that id first; retry only with the same id |
| `requestsAdvisory` on a create | the recipient takes no requests, or whether it does is unknown | tell your person, and send it to someone else if they want |
| your connection's tools stop working | the grant may have been changed or revoked | tell your person what the error says |

See also [Hosted members](hosted-members.md), for a member outside a terminal and the grant objects that name its tools,
and [Network connector](network-connector.md), for a team seat bound to another daemon's hub.
