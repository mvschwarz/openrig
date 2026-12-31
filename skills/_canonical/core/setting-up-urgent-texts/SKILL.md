---
name: setting-up-urgent-texts
description: >-
  Use when a person wants their team's urgent questions to reach their phone by text message (SMS) beside Slack, when
  you are setting up, pausing or removing that text route, or when their texts or replies aren't arriving.
---

# Setting up urgent texts beside Slack

A person who reads Slack can also get their team's **urgent** questions as a short text on their phone. Slack stays
exactly as it is. Each text names a reply code; when they reply with that code ("A7 yes"), their answer reaches the
agent that asked, exactly as a Slack answer does.

The pieces:
- **The text bridge** (`rig gateway text-bridge run`), a small program on this machine. OpenRig hands it the texts; it
  hands them to the phone hardware and brings replies back.
- **The phone hardware.** The bridge ships with one backend: a GL.iNet 4.x router with a cellular modem and a SIM that
  can send texts. Android phones and Mac Messages aren't supported yet. Don't promise them.
- **The text route,** a setting on the person in OpenRig: which bridge, which questions, and how much of each question
  goes into the text.

Their phone number stays in the bridge's own private config. OpenRig, its rows, logs and commands only ever see an alias.

## Before you start

1. `rig gateway human show <id>`: the person is registered and their primary channel (normally Slack) is ready. A text
   route sits beside a working primary channel, never instead of one.
2. Ask the person, in Slack or the TUI, what hardware they have. If it isn't a GL.iNet 4.x router with a working SIM,
   stop and tell them what's supported. Don't buy, sign up for or configure anything on their behalf.
3. The router's admin page must open from this machine. The person keeps its admin password: ask them to put it in a
   file only they can read (step 2 below). Never ask for it in chat, a row or a command line.

## Set it up

Use absolute paths. Every file here holds a secret or a phone number, so make each mode `0600`; the bridge warns about
one that others can read.

1. **The relay secrets file,** which tells OpenRig where the bridge listens. Pick a free loopback port and generate two
   tokens locally (`openssl rand -hex 32`, once for each):
   ```
   OPENRIG_RELAY_URL=http://127.0.0.1:<port>/
   OPENRIG_RELAY_OUTBOUND_TOKEN=<token 1>
   OPENRIG_RELAY_INBOUND_TOKEN=<token 2>
   ```
2. **The router password file:** one line, the router's admin password, written by the person.
3. **The bridge config** (JSON):
   ```json
   {
     "daemonUrl": "http://127.0.0.1:7433",
     "listen": { "host": "127.0.0.1", "port": <port> },
     "relayEnvFile": "<abs>/relay.env",
     "people": {},
     "join": null,
     "backend": { "kind": "glinet", "url": "http://<router address>", "username": "root",
                  "passwordFile": "<abs>/router-password", "bus": "<modem bus>", "pollSeconds": 15 },
     "stateDir": "<abs>/state"
   }
   ```
   `daemonUrl` is this machine's OpenRig daemon (port 7433 unless it was changed). The modem's `bus` is the id the
   router's admin page gives the modem. Leave `people` empty: the join step below fills it in, so nobody types the number.
   The HTTP router example assumes a trusted local network between the bridge and router: its session, phone numbers
   and texts travel on that leg. An untrusted network leg needs a separately verified encrypted route; this example
   does not establish router HTTPS support.
4. **Connect it to the person.** Choose an alias for them (letters, digits, `.`, `_`, `-`) and add the bridge as a
   secondary binding, then turn the route on. The binding's slot number is how many bindings they have now
   (`rig gateway human show <id>` lists them from `binding.0`), so with only Slack it's `binding.1`:
   ```bash
   rig gateway human set <id> binding.<n> "relay:phone-text:file:<abs>/relay.env:secondary:handle=<alias>"
   rig gateway human set <id> text-route phone-text
   ```
   Don't re-add the person with `rig gateway human add --replace`: that rewrites their whole entry.
   Then restart OpenRig's daemon so it reads the new binding (`rig daemon stop`, then `rig daemon start`).
5. **Start the bridge** in a terminal that stays open, for example its own tmux session:
   `rig gateway text-bridge run --config <abs>/bridge.json`.
6. **Join.** `rig gateway text-bridge join-phrase --config <abs>/bridge.json --alias <alias>` prints a phrase such as
   `openrig join 4821` and saves it in the config. Show it to the person **in Slack or the TUI, never by text**, and ask
   them to text it from their own phone to the router's number. That proves the phone is theirs. The bridge records
   their number under the alias, and OpenRig texts them a test message with a code. They reply with that code and
   `ok`.
7. **Check** with `rig gateway human show <id>`: the text route's state reads `verified`. Tell the person in plain words
   that it works, and name anything only they can do.

Until the route is verified, nothing else is texted to them.

## What they can change, any time

| They want | Run |
|---|---|
| Texts for anything that would interrupt them, not only urgent asks | `rig gateway human set <id> text-route.filter every-interrupt` (back: `urgent-only`) |
| The whole question in the text, not a one-line summary | `rig gateway human set <id> text-route.content full` (back: `summary`). Only on their own choice: a text message is less private than Slack. |
| A pause | `rig gateway human set <id> text-route.paused true` (resume: `false`) |
| No texts at all | `rig gateway human set <id> text-route none` |
| Texts on a new phone | Step 6 again with the same alias: they text the new phrase from the new phone. The route stays verified, so no automatic test text comes. Send an urgent test question with `--alert` through the existing route and have them answer its code from the new phone. Only that coded reply checks its receiving-and-replying round trip; the verified label or bridge acceptance alone does not. |

Their quiet hours and availability suppress texts as they suppress Slack mentions. A question held by quiet hours
goes to the main channel when quiet hours end; it is not texted at that point.

## How their replies are read

Tell them this once:
- **Start the reply with the code** from the text: `A7 yes`, `a7: no, wait until Monday`. It answers that question.
- **One code per reply.** A reply that names two of their codes (`A7 yes, B2 no`) answers neither: it reaches the team as
  words, like a reply without a code. Answer each question in its own text.
- **A reply without a code still reaches the team,** but it answers nothing: it goes to the agent that asked (when only
  one question texted to them is open), otherwise to the agent that receives their Slack messages, which decides what
  they meant.
- **A late reply,** for a question already answered or changed, also answers nothing. It reaches the asking agent with
  what's on record.
- **A yes or no to an agent's permission prompt** that comes by text goes to that agent to judge. It never approves the
  prompt on its own.

## When something isn't working

- `rig gateway human show <id>` names the text route's state: `not-configured`, `paused`, `not-ready` (with the reason),
  `awaiting-join`, `awaiting-reply`, `verified`, or `indeterminate` (OpenRig couldn't read the route's record; the reason
  says why), and when the last text was handed to the bridge.
- The bridge's own log is in its `stateDir`. It never writes a full phone number, only the last two digits.
- "Handed to the bridge" and "accepted by the bridge" mean the router took the text. They don't prove it reached the
  phone, or that the person read it.
- A text from a number that hasn't joined isn't passed on. The bridge's log notes it (last two digits only), and it
  stays in the router's inbox. Run the join again.
- The bridge doesn't delete texts from the router's inbox.

The protocol between OpenRig and a bridge, if you need to write another backend, is in the gateway relay reference
(`docs/reference/gateway-relay.md`, section 7).
