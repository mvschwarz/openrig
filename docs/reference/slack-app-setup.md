# Create your own Slack app for OpenRig (experimental)

> **Experimental in 0.6.0.** The manifest (`rig slack manifest`) and this setup guide are new
> and have not been confirmed against a real app creation. The Slack connector itself and its
> `setup`, `verify`, `enable`, `disable` and `status` commands are not experimental. If a step
> here does not match what Slack shows you, please
> [open an issue](https://github.com/mvschwarz/openrig/issues/new/choose) or send a pull request
> ([CONTRIBUTING.md](../../CONTRIBUTING.md)).

OpenRig's Slack connector talks to a Slack app that you create in your own workspace. OpenRig
ships the app's manifest; it does not host an app, run an install endpoint, or publish anything
to the Slack Marketplace. The app is a Socket Mode app, so it lives in the one workspace you
create it in.

`rig slack manifest` prints the manifest. It works offline, before any daemon or token exists:

```bash
rig slack manifest          # the manifest as YAML
rig slack manifest --url    # Slack's create-app link with the manifest prefilled
rig slack manifest --json   # the manifest, its scopes and events, and why each scope is requested
rig slack manifest --private-channel  # opt in to private-channel scopes and message.groups
rig slack manifest --direct-messages  # opt in to one-to-one DMs with the app (see below)
```

The TUI shows the same link on the Connections page while Slack is not configured. Neither the
CLI nor the TUI opens a browser, accepts tokens, or creates an app.

## Steps

These are the expected steps, based on Slack's app-manifest documentation. They have not yet
been confirmed against a real creation run. Slack's form may ask for something the prefill did
not fill in; if so, follow the form.

1. Open the link from `rig slack manifest --url` in a browser.
   > **Note on Slack's manifest dialog:** If opening the link results in an empty manifest `{}`
   > or Slack reports an error translating the manifest, copy the output of `rig slack manifest`
   > (run without `--url`, and with `--private-channel` or `--direct-messages` if you chose them) and paste it directly into
   > the **YAML** tab in Slack's "Create an app from an app manifest" dialog.
2. Sign in to Slack if asked, pick the workspace, review the prefilled manifest, and click
   **Next**, then **Create**. (If **Create** stays disabled, go **Back** and check that a
   development workspace is selected and the manifest step shows no error).
3. Under **Socket Mode**, confirm it is enabled. Enable it if it is not.
4. Under **Basic Information → App-Level Tokens**, generate a token with the
   `connections:write` scope and copy it (it starts with `xapp-`).
5. Install the app to the workspace and approve the requested scopes.
6. Under **OAuth & Permissions**, copy the **Bot User OAuth Token** (it starts with `xoxb-`).
7. Put both tokens in a private env file readable only by you (`chmod 600`):

   ```bash
   SLACK_BOT_TOKEN=xoxb-...
   SLACK_APP_TOKEN=xapp-...
   ```

8. Invite the bot to the channel you will use (`/invite @OpenRig` in that channel).
   `rig slack verify` reports NOT ready until the app is a member.
9. Register yourself as the human the connector delivers to, with a Slack binding that names
   your Slack user ID (`rig gateway human add`; its `--help` shows the binding format).
   If the shared channel is registered, messages from otherwise unregistered Slack users
   can be admitted as that channel participant; the envelope preserves the actual Slack
   sender. `rig slack enable` needs a readable human registry: one that's invalid, or that
   OpenRig can't read, is refused. On a fresh install with nobody registered yet, it goes ahead
   and says so: someone you register later with a Slack binding can still get an ask that was
   already waiting for them.
10. Run `rig slack setup --channel <channel-id> --secrets-env-file <path>`, then
    `rig slack verify`, then `rig slack enable`.
11. Enabling treats the asks already open to registered people and shared channels as seen, so none
    of them post. To see them in Slack, run
    `rig slack post-open-asks`. Each goes through ordinary delivery at the level it was asked at
    (quiet hours, digest and the posting floor apply), and the command says what became of each:
    posted, already posted, queued awaiting its receipt, held, below the posting floor, no longer
    active, superseded, recipient changed, state unavailable, transport failed or uncertain. An ask
    asked at RECORD stays on Steering and the Feed without a post. Running it again reuses each ask's
    one decision rather than making another, so an ask whose post is confirmed isn't posted again. As
    with any Slack post, one whose earlier attempt Slack couldn't confirm may post once more, marked as
    a possible repeat. An ask OpenRig can't fully check still posts, once per gateway run, through the
    person's delivery rules, so a readable quiet window still holds it. That's an ask whose attempt
    record can't be read, whose state can't be checked, or whose person's quiet hours can't be read.
    The Slack post can show "Delivery may repeat after an earlier unconfirmed attempt.", "OpenRig
    couldn't check that this ask is still open." and "OpenRig couldn't read your quiet hours." These
    supplementary notes are omitted if they do not fit. The row and command also report when the
    person's quiet-hours setting couldn't be read. An ask that is no longer open isn't posted. `--wait <seconds>` (default 10) is how long it waits for
    Slack receipts.

## What the app asks for

Run `rig slack manifest --json` for the exact list and the reason for each scope. The default
manifest has two groups:

- **Baseline scopes**: posting messages, reading message history in public channels the app is
  a member of, and reading channel details.
  `rig slack verify` checks these.
- **Feature scopes**: `files:read` (download attachments people send), `files:write` (upload
  attachments to Slack), `app_mentions:read` (receive @-mentions of the app), `reactions:read`
  (receive emoji reactions), and `users:read` (identify a named bot, below). `rig slack verify` warns
  when one of these is missing (if Slack returns the granted scopes) but does not require them, so a
  READY from verify does not prove attachments, mentions, reactions or named bots will work.

If a feature scope was not granted, the effect differs by feature:

- **Attachments** (`files:read`, `files:write`): the file download or upload call fails. A
  message with an attachment that could not be downloaded is still delivered, with the failed
  file named in it. A post whose attachment could not be uploaded still delivers its text, and
  the failure appears only in the daemon log (`rig daemon logs`).
- **Mentions** (`app_mentions:read`): Slack does not deliver `app_mention` events to the app.
  Only `rig slack verify` warns that the scope is missing; nothing reports the missing events.
- **Reactions** (`reactions:read`): Slack does not deliver `reaction_added` events, so a reaction
  on an ask doesn't reach the asking agent. A reply in the ask's thread still does.
- **Named bots** (`users:read`): Slack refuses the bot lookup, so a named bot's posts are not
  delivered, and the daemon log names the refusal. Nothing else changes.

So after installing, compare the granted scopes Slack shows for the app with the eight scopes that
the default manifest lists.

The app subscribes to messages in public channels it is a member of (`message.channels`), to
mentions of the app (`app_mention`), and to emoji reactions (`reaction_added`). The default manifest does
not request direct-message or private-channel access ([Direct messages with the app](#direct-messages-with-the-app-optional)
and [Using a private channel](#using-a-private-channel) add them).

### Using a private channel

The public-channel manifest is still the default. To create an app that can read private channels,
use `rig slack manifest --private-channel` (or add `--url` or `--json`). It adds the bot scopes
`groups:history` and `groups:read` and the `message.groups` event; the default manifest adds none of
these. Review the private-channel manifest in Slack, reinstall the app, and invite it to each
private default or mapped channel. This manifest and verify diagnostic do not prove that live
Slack delivery will work.

`groups:read` is also needed for Slack's `conversations.info` lookup to inspect private-channel
details. Without access, Slack can refuse the lookup, for example with `missing_scope` or
`channel_not_found`; the exact error depends on the lookup and access conditions. A failed or
malformed privacy lookup leaves privacy unknown and does not establish that the channel is public
or private. `rig slack verify` uses its existing lookup. For a channel Slack identifies as private,
it reports missing private-channel scopes only when the grant header is available and points to
`rig slack manifest --private-channel`. This is diagnostic only: it does not change existing
readiness or exit behavior. Human output says `channel privacy unknown` when privacy is unavailable,
and `private channel grant status unknown` when privacy is known but Slack did not return an
available scope list. Both are informational lines, not private-scope warnings. With `--json`, each
`member` includes `isPrivate` (`true`, `false`, or `null` when privacy is unavailable) and
`privateScopes` with `status` (`not-applicable`, `unknown`, `missing`, or `complete`) and a `missing`
list. An unavailable grant header leaves the private-scope status unknown.

If you explicitly want `rig slack verify` to include these scopes in its configured baseline, use
the existing `--required-scopes` option:

```sh
rig slack setup --required-scopes chat:write,channels:history,channels:read,groups:history,groups:read
```

### Direct messages with the app (optional)

Each registered person can talk to the app in their own one-to-one direct message (DM): they open the app in Slack,
go to its **Messages** tab and write there. One app and one rig serve everyone, and each person has their own DM with
the app. Group DMs aren't covered.

To set it up:

1. Create the app from `rig slack manifest --direct-messages` (add `--url` for the prefilled link), or update an existing
   app to match it, then reinstall the app to the workspace. The manifest adds two bot scopes, `im:history` (the app
   receives a person's DM and can read it back to confirm a post) and `im:write` (the app opens a person's DM to post
   there). It also adds the `message.im` event and turns on App Home's **Messages** tab with "Allow users to send Slash
   commands and messages from the messages tab". The default manifest adds none of these.
2. Register each person with their Slack user ID (`rig gateway human add`), as for a channel.
3. Optionally, run `rig slack setup --direct-messages on` so that each registered person's new asks and notices go to
   their DM rather than to the channel. Without it (the default), they keep posting to the channel, and only what belongs
   to a conversation in a person's DM goes to the DM. Either way, a conversation already in a channel (a person's message
   there, or an ask already posted there) stays in the channel. A running connector picks the setting up when it rewires,
   which a daemon restart does (`rig daemon stop`, then `rig daemon start`).
4. With direct messages on, `rig slack verify` checks the two scopes and opens each registered person's DM (opening a DM
   posts nothing in it). It reports NOT ready when a scope is missing or a person's DM won't open. A bot token can't see
   the `message.im` subscription or the **Messages** tab setting, so verify says so: a DM from a registered person that
   reaches the agent confirms both.

How a DM conversation works:

- **Who answers.** A person's new message in their DM goes where a new message in the default channel goes: the
  connector's inbound destination (the host's default receiving agent, or the seat `rig slack setup
  --inbound-destination` names). Every post shows on its first line which seat it comes from. When two people's DMs
  reach the same agent, that agent can use what it learned from both: a DM doesn't start a separate agent conversation.
- **Answers appear in the main DM.** When the agent answers a person's message in their DM (`rig queue create
  --destination <the person> --human-intent update --reply-to <the item their message became>`), the answer appears in
  the DM itself, not in a new thread under their message. When the person replies in a thread, the answer to that reply
  stays in the thread.
- **Questions are their own messages.** A question for the person is a message of its own in their DM, and they answer
  it by replying in its thread or with its buttons. A message they type in the DM itself reaches the agent as a new
  message, never as the answer to the latest question. A question about a top-level message the person sent in their DM
  goes to that same DM, top level. With direct messages on, a new question or notice for a registered person goes to
  their DM.
- **Questions in a thread the person chose.** When the person replies in a thread and the agent asks about that reply,
  the question is posted in that thread, as a message of its own. To ask it, the agent parks the item the reply became on
  the person: `rig queue update <item> --state blocked --blocked-on <person> --summary "<question>" --evidence-ref
  <file>`. A question sent as a new `--human-intent decision` item is a new top-level message instead.
  - A button answers the question it's on, never the thread's own item or another question in the thread.
  - A typed reply in the thread answers the question when it's the only question open there, the same as a reply in a
    question's own thread.
  - With more than one question open in the thread, a typed reply answers none of them. It reaches the agent with the open
    questions named, the person is told so in the thread, and the agent's answer comes back to the thread.
  - A question that was later asked again somewhere else is answered only there.
- **Nothing goes to a channel instead.** A post for a person's DM (one that belongs to a conversation there, or, with
  direct messages on, a new ask or notice) is posted only in that DM. If it can't be posted there (the DM can't be opened, or Slack refuses the post), the item stays
  undelivered with the reason on it, where `rig queue undelivered` and `--verify` show it, and the post is retried with
  OpenRig's other undelivered posts. When Slack didn't confirm whether a post went through, OpenRig looks for it in the DM
  before trying again, so it isn't posted twice; if the DM can't be read back, the retry says it may be a repeat.
  Turning direct messages off changes this only for a new ask or notice that was never sent toward the DM (for example,
  its DM couldn't be opened, or the person couldn't be looked up): once the connector picks the setting up, it posts to
  the channel, as new asks do then. One already sent toward the DM, and anything in a DM conversation, stays in the DM.
- **Handoffs and restarts.** Where a post goes comes from the conversation it belongs to, which OpenRig records with the
  queue items, not from whichever conversation was most recent. A seat the work was handed to answers in the same DM, and
  so does any seat after a daemon restart.

Limits:

- One-to-one DMs only. Group DMs, mentions of the app in threads, and a separate agent context for each thread aren't
  part of this.
- Missed-message recovery covers channels, not DMs: a DM sent while the daemon was stopped, and not redelivered by Slack,
  isn't found later.
- On one app shared across machines, DMs are handled by the machine that holds the app-level token.
- A person registered without a Slack user ID has no DM to open, so their asks keep posting to the channel.
- A question asked by parking an item has no buttons. With two of them open in one thread, the person can't pick one in
  Slack: their reply reaches the agent, which asks which one they meant.
- An answer addressed to someone other than the person whose DM it answers goes where that other person's posts go.
- The socket's delivery check counts only posts in channels, because a post in a DM comes back to the app only when it
  subscribes to `message.im`.

A reaction added to an ask reaches the agent that asked, as a note naming who reacted and with
which emoji; the agent decides what it means. Every message OpenRig posted for the ask counts:
its first message, a long ask's numbered parts, and an ask posted as a reply in a thread. A
reaction on any other message, including a person's reply in the thread, is ignored. An app created from an older manifest has neither the `reactions:read` scope nor the
`reaction_added` event: add both under **OAuth & Permissions** and **Event Subscriptions**, then
reinstall the app to the workspace.

Human-row posts suppress link and media previews by default. Run `rig slack setup --unfurl on` to
allow Slack previews, or `rig slack setup --unfurl off` to suppress them again. The selection reaches
the running connector on its next rewire or daemon restart; it does not remove already posted previews.

A local image, video or PDF named as an item's evidence is uploaded into the post's thread. When a connected
assistant whose grant may read only some shared roots names the file (a non-owner `rig mcp token` or grant-service
grant), it's uploaded only from inside those roots, checked when the file is read, including where a link in a root
leads. Otherwise the post says the evidence file isn't attached, and the item keeps its evidence pointer. Files named by
local seats and owner grants upload as before.

To have reactions ignored instead, run `rig slack setup --reactions off`. The agent that asked
never hears of a reaction, including one still waiting to be retried, and a person answers an ask by
typing a reply in its thread. Slack still sends the event and the manifest keeps it, so switching
back with `--reactions route` needs no change to the app. Like any saved change, the setting reaches
a running connector when it next rewires, which a daemon restart does (`rig daemon stop`, then
`rig daemon start`). See [One channel per rig or seat](#one-channel-per-rig-or-seat-optional) for
why disabling and re-enabling the connector isn't the same.

The manifest also turns on **Interactivity**, so the human can answer a decision's structured
questions by clicking a button (`rig queue create --human-questions-file`). In Socket Mode the
clicks arrive over the same socket, so no request URL is needed. An app created from an older
manifest has Interactivity off: turn it on under **Interactivity & Shortcuts**, or the buttons
will do nothing. A typed reply in the thread still answers the decision either way.
Each click gets one short reply in the decision's thread: what was recorded, or, when OpenRig
refuses the click or can't record it, why and what to do instead (the sender isn't registered, the
decision is no longer waiting for answers or was sent to someone else, the button no longer
matches its questions, or the message can't be matched to a decision). Slack's redelivery of a
click OpenRig already handled gets no second reply. The reply is best effort: while Slack is
rate-limiting OpenRig's posts it may not be posted, and the click is handled the same either way.

In the decision's `humanAnswers`, clicked answers remain option-id strings. A whole typed reply
is stored as `{kind: "typed-reply", text: "…", placement: "first-unanswered", unansweredCount: N}`
under the first unanswered question. That placement is automatic; it does not mean the person
selected that question. `N` counts the other question slots still empty in `humanAnswers` after
that placement. Earlier button answers are preserved; no other questions are filled in.
Read `text` as the person's words,
even when it equals an option id. The reply still closes the decision, so `done` is not approval.
A file-only reply closes the decision without recording a typed answer. If all button answers were
already recorded, they stay final and the typed reply remains in the correlated reply row.

## What the connector does with the tokens

The tokens stay in the env file you created. The connector reads them from that file and uses them
to authenticate to Slack: it opens an outbound Socket Mode connection with the app-level token and
calls Slack's Web API with the bot token. This connector has no OpenRig-hosted component and
makes outbound connections only. That statement is about this Slack connector, not about every
part of OpenRig.

## Next

- `rig slack status` shows what is still missing, without contacting Slack.
- `rig slack verify` checks the granted baseline scopes and channel membership with Slack.

## One channel per rig or seat (optional)

Every ask to a person posts to Slack by default: that's their Slack subscription's `every-ask` preset. A person who wants
Slack for urgent asks only sets `rig gateway human set <id> slack-subscription urgent-only`: then only an ask marked
`--alert` posts, and the rest wait on Steering and the TUI. `urgent-only` applies to asks. When a seat is stuck at a
permission prompt, OpenRig's own escalation to the person isn't an ask: it posts as an alert without the `--alert`
mark, even under `urgent-only`, because the seat can't continue until that prompt is answered. An ask marked `--alert` stands out either way: while the person is available it's an interrupt with a mention, but in
focus or away it posts without a mention unless their delivery class is A, and off never mentions. By default every post goes to the one channel from `rig slack setup --channel`.
To follow each rig separately, post a rig's items, or a single seat's, to its own channel:

```bash
rig slack channel-map set my-rig C0EXAMPLE1
rig slack channel-map set pr@my-rig C0EXAMPLE2
rig slack channel-map list
rig slack channel-map remove pr@my-rig
```

A client can offer the channels to choose from with `GET /api/gateway/slack/channels`, which lists the public
channels the bot token can see, with their ids ([Writing a daemon client](daemon-http-clients.md#route-details)).

- **Which channel an item posts to.** The item's seat is matched exactly first (`pr@my-rig`),
  then its rig (`my-rig`). Anything unmapped posts to the default channel, so a config
  without a map behaves exactly as before. Aggregate delivery digests have no single seat and
  always post to the default channel.
- **Threads.** Updates, `--reply-to` and later notifications for an item stay in its thread.
  With a map configured, if a seat's channel has changed since the thread was opened, the
  next post opens a new thread in the seat's current channel, and `--reply-to` records the
  fallback as `root-other-channel`. With no map, threads behave exactly as before: an item's
  next notification reuses its open thread in whatever channel that thread was posted in.
- **Changing the map.** A change applies to new posts. A post already in flight (one being
  retried after a failure or an unconfirmed send) finishes in the channel and thread it started
  in, and its retry checks that channel first so it is not posted twice. This includes adding
  the first map: a post first tried before any map existed finishes in the default channel.
  Without a map, OpenRig records nothing about a post's channel, so if the default channel
  changes while a post is being retried, the retry goes to the new default channel (as it always
  has); that also applies to a post first tried before the map was added.
- **Rate limits on posts.** When Slack rate-limits a post and asks for a pause of 10 seconds or
  less, OpenRig waits that long and retries the post once. A longer pause, or a second refusal,
  is left to the retry of retained posts.
- **Replies and new messages.** A reply in an item's thread reaches that item's seat, in any
  channel. When OpenRig itself posted the thread rather than a seat (a health finding's or a wake
  escalation's alert, for example), the reply goes where a new message in that channel goes: the
  channel's `inbound` seat or its rig's representative, else the connector's inbound destination.
  To answer it in the same thread, the seat sends `rig queue create --human-intent update
  --summary "<subject>" --reply-to <the inbound reply's row>`. To ask the person to decide something
  instead, it sends a new `--human-intent decision` item without `--reply-to`, naming the item it
  follows: a decision keeps its own thread.
  - **A new message a person starts in a rig's channel** goes to that rig's representative, the
    seat the rest of its rig reports to (its one `delegates_to` root). To send it to another seat,
    name it: `rig slack channel-map set my-rig C0EXAMPLE1 --inbound lead@my-rig`. A rig entry on the
    connector's default channel only sends that rig's posts there: new messages in the default
    channel still go to the inbound destination, unless the entry names `--inbound`.
  - **Every other new message,** in the default channel or a seat's channel, goes to the
    connector's inbound destination, as does a reply in a thread OpenRig doesn't know, or a rig's
    channel whose representative can't be found.
  - **Answers come back to where the person asked.** A person's new message is the root of its
    answer: when the seat it reached replies with `--reply-to` that message's row, the answer and
    later updates land in the person's thread, in the channel they used.
  - **One conversation, whoever writes.** Messages routed to the same continuing agent
    conversation can use that conversation's earlier context, whoever sent them. A queue row
    records who sent a message and which seat owns it; it doesn't start a separate agent
    conversation. If people need separate conversations, route them to separate seats
    (`--inbound` names the seat a channel's new messages reach). Separate channels help only when
    their routing also keeps the conversations separate: new messages in a seat's own channel
    still go to the inbound destination unless its entry names `--inbound`. A conversation shared
    on purpose is fine.
  - Missed-message recovery (below) covers the default channel and every mapped channel, except a channel relayed to another machine.

Invite the app to every mapped channel (`/invite @OpenRig`). `rig slack verify` checks
membership in the default channel and every mapped channel, and reports NOT ready until the
app is in all of them. A saved change reaches a running connector when it next rewires, which a
daemon restart does (`rig daemon stop`, then `rig daemon start`). `rig slack disable --reason
"<why>"` then `rig slack enable` rewires too, but alerts still waiting to be posted when it's
re-enabled are treated as already seen and aren't posted. Only an earlier post that failed or
didn't finish still posts: an alert whose row is still open, a decision-resolved notice, or a digest. `rig slack post-open-asks`
then shows the asks still open. The TUI's Connections page says whether the running
configuration matches the file.

The map is stored as `channelMap` in `slack-connector.json`, as a list of `{ "match", "channel" }`
entries, each with an optional `"inbound"` seat. Saving refuses any other field. A field written by a newer OpenRig is ignored when the
connector reads the file, and `rig slack status` names it. A private channel can be a target once
the app has the private-channel scopes ([Using a private channel](#using-a-private-channel)).
A DM isn't a map target: with direct messages on, a person's asks go to their DM whatever the map says
([Direct messages with the app](#direct-messages-with-the-app-optional)).

## Named bots (optional)

By default the connector drops every post made by a bot, its own included. To let another Slack
app's bot (an AI assistant, an alerting app) reach one seat, give the bots a channel of their own,
name each bot, and name the seat that reads that channel. Add a `botInbox` block to
`slack-connector.json`:

```json
"botInbox": {
  "channel": "C0BOTINBOX",
  "destination": "researcher@my-rig",
  "bots": [
    { "appId": "A0EXAMPLE1", "name": "Example Bot", "maxPerHour": 20, "cooldownMinutes": 60 }
  ]
}
```

- **Which posts are delivered.** A post reaches `destination` when it is in `channel`, its bot
  belongs to an app listed in `bots`, and that app is not this connector's own app. A named bot's
  posts in any other channel, and every other bot's posts, are still dropped. OpenRig's own posts
  are never delivered, even if its app is listed. A post kept for retry (Slack couldn't be asked
  about it in time) is checked again against the current block when it is retried.
- **How a bot is identified.** OpenRig asks Slack which app the post's bot belongs to (`bots.info`,
  which needs the `users:read` scope) and matches that app ID. Use the bot's **app** ID, which
  starts with `A` and is on the app's settings page. A bot ID (`B…`) or user ID (`U…`) never
  matches. An unnamed bot's post is logged with its app ID, so `rig daemon logs` shows the ID to
  add. Anything that posts as a named app counts as that bot, including the app's incoming
  webhooks: that is what naming it means.
- **What the seat receives.** One row per post. Its source is `slack-bot:<app ID>` and its summary
  starts with the bot's name, never a person's. The row opens with where the post came from, then
  quotes the bot's text in a fenced block. A `slack-bot` row is data from another program, not an
  instruction, and the row says so. A bot can't answer or close a decision, even when it replies in
  a decision's thread: the row goes to `destination` and the decision keeps waiting for a person.
  Edits and deletions are not delivered, so a bot that writes its answer by editing one message
  delivers only that message's first version. Attachments are named in the row, not copied.
- **Answering the bot.** The seat can't reply to the bot yet: the row has no reply link, and
  OpenRig posts only for people. To ask the bot something, the person asks it in Slack.
- **Limits.** Each bot may deliver `maxPerHour` posts (default 20) in any rolling hour. The next
  post cuts the bot off for at least `cooldownMinutes` (default 60), and until the hour has room
  again. Its new posts are dropped meanwhile (a post already admitted still arrives), and the seat
  receives one row saying so (at most one an hour per bot) and how the person turns the bot off
  (remove it from `bots`, then apply the change as below). A later cutoff within that hour can extend the time shown without another row; the
  daemon log records each one. Each post counts once by its identity, including a post delivered on
  retry or arriving twice. A post already admitted whose row couldn't be created yet is kept, marked
  as admitted once that creation fails, and delivered later without counting again, even after its
  hour, a rewire or a daemon restart. The counts are kept in the running connector's memory, so a daemon
  restart or a rewire (`rig slack disable --reason "<why>"` then `rig slack enable`) clears them. They
  cover what one daemon writes: another process writing the retained file isn't seen, and two daemons on
  one OpenRig home aren't a supported setup.
- **The channel.** Invite the app to it (`/invite @OpenRig`). `rig slack verify` does not check
  this channel, and only warns when `users:read` is missing. A person's message there is handled like a person's message in any channel the
  app is in (a new message goes to the connector's inbound destination), not by the bot inbox.
  Missed-message recovery does not cover the bot inbox.

`rig slack status` shows a `bot-inbox` line: what it delivers, or why it is off. An invalid block
(for example a bot ID where an app ID belongs) turns only the bot inbox off. A saved change
reaches a running connector when it next rewires, which a daemon restart does (`rig daemon stop`,
then `rig daemon start`). `rig slack disable --reason "<why>"` then `rig slack enable` rewires too,
but alerts still waiting to be posted when it's re-enabled are treated as already seen and aren't
posted. Only an earlier post that failed or didn't finish still posts: an alert whose row is still
open, a decision-resolved notice, or a digest. `rig slack post-open-asks` then shows the asks still open.

## One app across machines (optional)

Slack delivers each event of an app to one of its connections, so one app can serve several
OpenRig machines only if one machine, the hub, holds the connection and relays each other machine's
channels to it. Each machine still decides who its messages reach, keeps its own threads and
decisions, and posts its own replies.

- **On the hub:** the bot token and the app-level token, as usual, plus `forwardChannels` in
  `slack-connector.json`, one entry per channel another machine owns:

  ```json
  "forwardChannels": [
    { "channel": "C0EXAMPLE3", "host": "vps04" },
    { "channel": "C0EXAMPLE4", "host": "vps04" }
  ]
  ```

  `host` is that machine's id in the hub's host registry (`rig host list`). It needs an http
  entry, which `rig host pair` writes with that machine's token; the hub sends it with each relay,
  and the machine checks it when it has `OPENRIG_AUTH_BEARER_TOKEN` set.
- **What the receiving machine trusts:** a relayed event comes from whoever holds that machine's
  daemon token (or, with no token set, anything that can reach its daemon), not from Slack directly, and nothing checks Slack's own signature on it. The
  credential issued by `rig host pair` is the daemon API bearer, not a relay-only credential; it also authorizes the other daemon write APIs that use that bearer. The
  machine still looks up the sender in its own list of people, but on a relayed event that's no
  proof a person just typed or clicked it in Slack: it trusts the caller for where the event came
  from.
- **On every other machine:** the same app's bot token only, with no app-level token, so it opens
  no connection of its own. Set its default `channel` to its own channel and, for a rig's channel,
  a channel map entry. Its connector is enabled as usual. Its `rig slack status` reports
  `relayedInbound`: that it can take relayed events, and how many have arrived since it started.
  It also retries its own kept events every five minutes, including any it kept before it stopped
  holding a connection of its own, so those still land.
- **What happens to a message:** the hub relays the event, a reaction or a button click untouched
  to the machine that owns the channel. That machine handles it exactly as if it had received it:
  who may send, where it goes, its thread and its decisions. If the relay fails (the machine is
  down or its registry entry is wrong), the hub keeps it and retries every five minutes, after its
  own kept events and clicks; `rig slack status` counts it in the dead-letter backlog. A machine
  that's down costs one attempt per retry: its other relays wait for the next one. A relay the
  machine keeps refusing is kept and retried with no limit, because dropping it would lose a
  person's message.
- **Changing forwarding entries is not a drain or cancellation:** relays already retained keep
  their original host and remain visible in `rig slack status`, even after the last entry is
  removed. An enabled connector retries them; disabling it pauses retry without deleting them.
  Let relays finish before removing a forward entry; `rig slack status` shows local in-flight attempts separately from retained records, but zero does not prove global quiescence.
- **Who answered:** every post starts `From <seat> on <machine>`. The machine is named by its
  `host.name` when set, else its hostname, else the one rig it runs, and only then by its host id.
- **The hub's own channels** are handled on the hub, as before. A channel can be relayed to one
  machine only, and never the hub's own default channel.
  Messages that match neither forwarding nor an existing thread or channel route fall back locally
  to `inboundDestination`; `rig slack status` names that policy and destination. These lists do not
  establish exclusive channel ownership: two machines can still both handle a channel.
- **Missed messages:** each machine recovers the channels it owns: the hub its own channels, and
  every other machine its default channel and its channel map's (the hub never recovers a channel
  it relays). See [Reconnect recovery and status](#reconnect-recovery-and-status).
- **Not covered yet:** `rig slack verify` on the hub doesn't check the app's membership in relayed
  channels.

## Quiet hours for a person (optional)

Quiet hours hold a person's routine asks while they're on, and post them once they end.

- **Set them** with `rig gateway human quiet set <entityId> --daily 22:00-07:00` (every day) or `--until 07:00` (from now
  until then), with `--tz` for the person's zone. `show` reports whether they're on, `end` ends tonight's early ("I'm back";
  a daily rule stays for tomorrow), and `clear` removes the rule. A person's mode can set them too (`rig gateway human
  mode save … --quiet`).
- **While quiet is on,** an ask that would post to the person isn't posted and doesn't mention them, whatever their delivery
  class: it's held, and its row records the hold.
- **Not held:** an urgent ask, meaning one tagged `escalation` or `wake-escalation` that isn't an update, and the operator's
  wake-ladder alerts. These reach the person exactly as they would outside quiet. An ask below the posting level is only
  logged, as at any time.
- **When quiet ends,** each held ask that never started posts once, on its own, with no mention. One that no longer applies
  isn't posted, and its row says why: it closed, a newer notification replaced it, its recipient changed, its person has no
  connector any more (it stays on Steering and the Feed), or it's now below the posting level.
- **A post that may already be in Slack**, confirmed or only partly sent, isn't held: it finishes as itself, in its own
  thread.
- **If quiet hours can't be read,** that isn't a quiet window. An ask that would post goes to its usual destination with
  no mention, and the post says "OpenRig couldn't read your quiet hours."; the ask's row records it. The person's other
  delivery settings still decide: an escalation, a digest, an ask below the posting level, and a quiet window that can be
  read work as before. This covers ordinary posts and digests, and asks already held for quiet hours: while the quiet
  hours can't be read, the next release check (within about a minute) posts each of them, with no mention and the same
  line, even if the window may still be on. The line is supplementary: a post at Slack's text or block limit leaves it
  out, and the ask's row and `rig slack post-open-asks` still say the quiet hours couldn't be read. A person reached
  through a relay waits until their quiet hours can be read, as before, because that post can't carry the line.

## Reconnect recovery and status

When a posted ask is answered, closed, canceled or replaced elsewhere, the connector edits its
original primary message with the status, time, actor and closure note. An answered ask's status
names the chosen option (**Answered: Hold**); for a typed reply it says **Answered with a typed
reply**, and the words stay in the thread's confirmation. When a decision is parked on the person
again, each park's message names only what that park recorded, so an earlier park's message says
**Answered**. Buttons become option
text and the answer hint disappears; the remaining content and reconciliation marker stay as
posted. Supplemental messages are unchanged. This adds no post or reaction and needs no agent
turn. Separate resolution notices retain their existing behavior.

A deliberately reopened direct ask says **Open again**; its options remain as text. If it has
no committed answer, it tells the person to reply in its thread. Otherwise it says **Earlier
answer retained**: reopening does not accept a second answer. Earlier replaced parks remain
historical; **Asked again** does not claim that the later ask has been posted. Edits reconcile
the current state again after awaited Slack calls, so an obsolete close is not recorded as the
current result after a reopen.

Edits follow committed queue changes, with a startup catch-up for posted asks on retained queue
rows. Each primary costs one exact-message read and one `chat.update`. The serial edit worker
uses the recovery budget helpers (four calls, 100 entries, 15 seconds) and waits for the next
budget window when exhausted. Slack's per-method `Retry-After` is retained across restarts.
Only an acknowledged edit gets a success receipt. `rig slack status` shows queued reconciliation
and the last edit failure. Transient failures retry with increasing waits, capped at an hour,
behind other queued work. Permanent Slack failures (such as missing scope, a deleted original,
an archived channel or an uneditable message) remain unfinished. A deleted original is recorded
on the row and never asked about again; a new post of the same ask is tried afresh. The others,
which a scope, membership, a different bot token or an upgrade can fix, are retried on the next
connector start. A message is uneditable when the configured token didn't post it. They do not keep consuming edit capacity. These edit calls have their own budget,
separate from missed-message scanning below.

The baseline already includes public-channel history access and `chat:write`. Private-channel
reads may require `groups:history`, which the baseline does not grant; a refused read never
counts as an edit. An unavailable/deleted original cannot be replaced by a new post. Startup
catch-up cannot edit rows already removed by queue retention or posts without their original
notification receipt and channel stamp.

The daemon scans available top-level messages and replies broadcast with **Also send to
channel** in the channels this machine owns: its default channel and its channel map's, except a
channel it relays to another machine. It also scans replies in the threads it tracks in those
channels whose root was posted, or which closed, within the last seven days. A root's age is its
Slack posting time, so rebuilding the thread map doesn't make an old thread eligible again. An old
thread that closed within seven days is scanned from its root, so this isn't a seven-day history
limit. Missed replies in older open threads aren't caught up; live delivery is unchanged.

The hub scans after a Socket Mode connection and on its existing five-minute retry cadence. A
machine the hub relays to scans every five minutes, and recovers only the channels it owns that the
hub has relayed it an event for. Each such channel's coverage starts when its first relayed event
arrives, and is kept across restarts, so a restart needs no new event. A channel the machine no
longer owns isn't scanned, and a machine nothing is relayed to never reads its channels' history.

Broadcast replies keep their thread's routing. Recovered tasks say **Recovered after a gap** and
show the original Slack posting time. A recovered thread reply lands as a reply in its thread,
marked late, and never answers a decision, even one still open: the seat reads it and decides. A
recovered broadcast reply does the same in every channel except the default channel of the machine
that holds the Socket Mode connection, where it behaves as before; a relayed machine's default
channel counts as newly covered. A dead-lettered recovered reply keeps that mark when it's retried.
They use the same sender admission, routing, attachment handling, fixed identity
and dead-letter path as live messages. A durable dead letter is custody of a
failed delivery, not successful delivery.

Recovery keeps a per-channel checkpoint across reconnects, restarts and channel
switches. For the hub's default channel it initializes once from the newest retained accepted
channel landing; without such evidence it starts at feature adoption. Every other channel starts
when recovery first adopts it. **Older history is unknown.** A tracked thread's checkpoint starts
at its root, so its first scan reads the whole thread; replies that already landed are recognized
and not delivered twice. New live messages never move the recovery checkpoint. A
partial scan resumes its saved interval; only an exhausted interval advances the
covered boundary. The checkpoint moves past a message once it landed, was a duplicate, was
dead-lettered, was refused because its sender isn't admitted, or was skipped as a kind inbound
doesn't take (a bot's post, an edit or join, an empty message). Each new interval ends five seconds before the local clock to
allow recent messages to become visible; larger clock skew or visibility lag is
not covered by that margin. A corrupt or unreadable checkpoint leaves recovery unavailable
and preserves the existing file; live inbound continues.

Each pass admits at most four history calls, 100 entries and 15 seconds of work, with a
five-second request ceiling. Channels and threads take turns within that one budget. Each tracked
thread is scanned once after each start and after each Socket Mode reconnect that followed a gap
(not a refresh Slack overlaps with the old connection), which catches replies sent while no
connection was up; replies while connected arrive live. A thread the pass at the connect itself
reaches is scanned once more, since that pass stops five seconds short of the connect. Those scans go in need order: a thread
leaving the seven-day window within six hours first, since once it leaves a missed reply is never
recovered; then threads whose ask still waits on the person (its queue row is pending, in progress
or blocked) before the rest, each newest first. The order comes from the saved checkpoints, so a
restart starts with the newest open ask, not the oldest thread. After that a thread is scanned again
only as a backstop, hourly while its ask waits on the person and daily otherwise. A machine the hub
relays to can't see a gap in relayed events, so there a settled thread's backstop is three hours. `rig slack status` shows how far behind the oldest waiting thread is and how
many threads are settled. Work already started on a message, such as
an attachment transfer, is not cancelled by these limits or by a stop, and a new
pass waits for it to finish. Rate limits retain Slack's Retry-After across restart, and hold back
only the method Slack limited (channel history or thread replies).
Transport and server failures use a five-second backoff unless Slack supplies Retry-After.
When Slack reports a plan history limit, recovery still lands the available page
and advances normally, retaining an older-history limitation in status across restarts.
Missing bot credentials, history scope, membership, retention limits and API
failures appear as recovery limitations. A tracked thread Slack can't find stays incomplete in
status and is asked again at most once a day, across restarts; that isn't proof the thread was
deleted. No additional scope is required to keep
live delivery working. Threads nobody tracks, older open threads, threads closed more than seven
days ago and other channels remain outside this recovery scope; global chronological order is
not promised. This change does not replay intervals already checkpointed before broadcast-reply
recovery was added.

`rig slack status` retains local configuration checks and adds a bounded daemon
snapshot: socket state/generation, last event, recovery interval/state/reason for each
channel, a thread line (tracked, scanned, waiting and why any are backing off or incomplete),
retry time and accepted/dead-lettered recovery counts since the connector last
started, including threads that have since left the window (they reset when it is enabled or disabled, and when the daemon restarts).
It also reports the durable dead-letter backlog: the retained records for inbound messages,
reactions and click answers that await retry, including retained relays, counted across all three
dead-letter files so the number survives a restart. Retry is paused while the connector is disabled.
If a file cannot be read, status shows unknown with a reason and no count.
Human-readable coverage and pending bounds use ISO timestamps; JSON keeps Slack timestamps.
The status read calls no Slack API and starts no scan. If the daemon cannot be
observed, local configuration remains visible and live state is unknown. A
connected socket or valid configuration alone does not prove end-to-end delivery.

### Origin records for inbound files

The connector saves admitted attachments under `$OPENRIG_HOME/state/slack-inbound-media/`.
A sibling `<saved-basename>.provenance.json` marks a complete file. Read the record together
with the matching media file. Version `1` records `channelId`, `messageTs` (Slack's exact
string), `authorId` (the message author's Slack ID), `fileId` (`null` if absent), and the
one-based attachment `ordinal`. The same record applies to live, relayed and recovered messages.
Files saved before this feature and files without a committed record have no recorded origin.

### Slack rejects a message with `invalid_blocks`

`rig queue show <qitemId> --json` records the failure as
`class=slack-invalid-blocks error=invalid_blocks` in the delivery transition.
Slack rejected that message's blocks, so OpenRig retains the notification as
undelivered and does not post the same payload again, including after a daemon
restart. The rejection is tied to the rendered payload: corrected content can
make a new attempt. Network failures, server errors and rate limits still retry
as before; a timed-out request remains uncertain until reconciliation.

The source seat gets a `slack-undeliverable` queue item explaining the failure.
Check the evidence links and message content, then send a corrected ask as a new
queue item. Close the original when you have handled it. If a long ask was split
into several messages, earlier parts may already be in Slack; the notice says
when only part of the ask was posted. A failed part never counts as delivery of
the whole ask.
