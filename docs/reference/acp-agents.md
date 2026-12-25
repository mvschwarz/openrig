# Handing work to an ACP agent

`rig acp run` gives one queue row's task to an agent that speaks the
[Agent Client Protocol](https://agentclientprotocol.com) (ACP), such as OpenClaw's `openclaw acp`, and records what
happened on that same row. The seat that runs it is the row's custodian; the agent is recorded as the executor.

```sh
rig acp run <qitemId> --cwd <work folder> -- <the agent's ACP command> [args...]
```

The row's notes get, in order:
- **the binding:** the agent's name and version, the ACP protocol version, whether it can load sessions, and the session;
- **progress,** about once a minute (tool calls so far, output so far); the full transcript is in the run's log file, named on the row;
- **each permission request and its answer** (below);
- **the outcome:** `completed`, `stopped` (for example `max_tokens`), `cancelled`, `failed` or `unknown`, with the
  agent's output and the tokens and cost it reported, each labelled with where it came from (unknown when it reported
  none);
- **what happened to the agent's processes** after the run ended.

The outcome is the agent's report, not a judgment of the work. The row stays open and yours: read the result, then
close it or hand it on with your own resolution, as you would any other.

## When the agent asks permission

OpenRig holds no permission policy of its own. The agent's own settings decide what it asks, and an owner decides
the answer. Each request becomes a queue row to `--permissions-to` (this seat by default), listing the action, its
target, the options the agent offered and the run, session and request it belongs to. Answer on that row with the
option's id:

```sh
rig queue update <permission row> --state done --closure-reason no-follow-on --resolution allow-once
```

Answer on the permission row itself; don't hand it off, because the run waits on that row. The answer goes back to
that one request, once. The turn waits for it; there's no deadline. An answer that isn't one
of the offered options is noted and the question is asked again. If the turn is cancelled first, the permission row
is closed as stale and nothing is sent. Whoever answers can follow their own written policy; that choice is theirs.

## Cancel, detach and stop

These are different things, and the row keeps them apart:
- **Cancel** (Ctrl-C, or `rig acp cancel <runId>` from another terminal) asks the agent to stop its turn. The row
  records when it was requested and when the agent acknowledged it. Whether the model provider stopped work, and what
  it cost, stays **unknown** unless you check the provider's own usage.
- **Detach** (a second Ctrl-C, or the run ending normally) closes the agent's connection. That doesn't stop
  the agent's runtime.
- **Stop:** when the run ends, it reports whether any process carrying the run's environment marker remains:
  `settled` (none), `incomplete` (with their process ids) or `unknown` (the process table couldn't be read). Only
  processes that inherited the marker are seen, so one the agent started with a cleared environment, or through a
  service manager, isn't. It never touches a process it didn't launch. To stop what's left, use the runtime's
  own stop command, through `rig acp stop <runId> -- <that command>` so the result lands on the row.

A gateway the agent connects to but didn't start, such as OpenClaw's Gateway, isn't a process of the run. Leave a
shared one running; stop your own with its own command.

## Reading the outcome

- `completed`: the agent ended its turn with output.
- `unknown`: the turn ended, but nothing shows the work happened. That covers an `end_turn` with no output and no or
  zero usage (an agent can end a turn this way after its provider refused the request), an `end_turn` whose text
  reports an interruption (OpenClaw's `[OpenClaw interruption]`), and a connection that closed before the turn ended.
  Check the agent's own log before you treat it as done.
- `failed`: the agent returned an error. The row keeps its original code, message and data.
- `cancelled`, `stopped`: as above.

## Claude Code and Codex, through their ACP adapters

Both have maintained ACP adapters. What follows was checked on 2026-11-06 with OpenRig 0.7.8: one small file task per
case, with `claude-haiku-5-5` and with `gpt-6.1-sol` at low effort. Other models weren't checked.

Install the adapters once; running them through `npx` adds about 10 seconds a turn:

```sh
npm install --prefix <dir> @agentclientprotocol/claude-agent-acp@0.101.0 @agentclientprotocol/codex-acp@2.5.0
export PATH="<dir>/node_modules/.bin:$PATH"

rig acp run <row> --cwd <work folder> -- env CLAUDE_CODE_EXECUTABLE=<your claude> ANTHROPIC_MODEL=<model> claude-agent-acp
rig acp run <row> --cwd <work folder> -- codex-acp
```

**Which versions run.** The binding note on the row names the adapter and its version.
- `claude-agent-acp` 0.101.0 runs Claude Code through the Claude Agent SDK 0.3.318. With `CLAUDE_CODE_EXECUTABLE` set,
  it runs that `claude`, with that `claude`'s own login; the check ran Claude Code 2.1.310 this way. Without it, an npm
  install runs the Claude binary from the SDK's platform package (Claude Code 2.1.318, by the SDK's package metadata),
  which wasn't checked. Installing with `--omit=optional` leaves that binary out, and then, without
  `CLAUDE_CODE_EXECUTABLE`, the adapter refuses to start; it never falls back to a `claude` on PATH. The adapter also
  loads your Claude configuration, skills included.
- `codex-acp` 2.5.0 depends on `@openai/codex` `^0.165.0`, and 0.165.0 was the only release in that range when this
  was checked. A later install can resolve a newer 0.165 release; `npm ls @openai/codex` in `<dir>` shows yours. It uses
  the machine's existing Codex login.
- `@zed-industries/claude-code-acp` and `@zed-industries/codex-acp` are deprecated on npm in favour of these. The zed
  `codex-acp` 0.16.0's Codex was too old for the model in the check.

**Permissions.** Each agent keeps its own permission mode, and OpenRig adds no restriction. In the check, neither
asked anything for file writes or shell commands: Claude started in `auto` mode and Codex in `workspace-write`. To
have the agent ask, so that each request becomes a permission row:
- **Claude:** give it a dedicated `CLAUDE_CONFIG_DIR` whose settings set `permissions.defaultMode` to `"default"`.
- **Codex:** set `INITIAL_AGENT_MODE=read-only` in its environment. Approval and sandbox keys in `CODEX_CONFIG` didn't
  make it ask.

These are the settings the check used to make the agents ask. Whether to use them is the caller's choice; they're not a
recommended default. Send permission rows to a seat that can be woken: a row to a `terminal` seat sets off the stuck
sweep.

**Answers differ between the two.**
- **Claude** offers `allow-once`, `allow-with-updates` (allow always) and `reject`. `reject` refuses that one action,
  and the turn carries on.
- **Codex** offers `allow_once`, `accept_execpolicy_amendment` (allow always) and `cancel`. Its only refusal, `cancel`,
  ends the whole turn, and the outcome is `cancelled`.

**Continuing, and a session that doesn't exist.**
- **Continuing:** `--load-session` continued an earlier session on a second row with both adapters.
- **A made-up session id:** both refused it and started nothing, but they report it differently. Claude returns
  `-32002 Resource not found`, and Codex returns `-32603 Internal error` with "no rollout found" in its data. The row
  shows `failed` with the agent's own error. Neither code by itself means a missing session, so read the message.

**A completed turn isn't finished work.** In the check, Claude was asked to run a command and wait for it. It moved the
command into a background task, said it would report when it finished, and ended the turn `completed`. The task died
with the adapter, and its file never appeared. Check the work itself before you close the row. Beyond this one case,
long and background work weren't checked.

**Cancel.** `rig acp cancel` was acknowledged in 20-30 ms for both, sent while the agent waited on a permission
answer; a cancel mid-generation or mid-tool wasn't timed. Straight after, Claude's run reported `incomplete`
with one process still running, which was gone a few seconds later; Codex's reported `settled`. An acknowledgement
isn't a finished shutdown, and it says nothing about further spend.

**Usage and cost.** Claude's adapter reports token usage and a cost in USD; Codex's reports tokens only. Both are in
the run's log file, not on the row.

**Not checked:**
- long or multi-tool tasks, and background work;
- concurrent runs;
- `rig acp stop` with a real stop command;
- an adapter that crashes mid-turn;
- continuing after a daemon restart;
- MCP servers.

## Notes for specific agents

- **OpenClaw:** `openclaw acp` is a bridge to a running OpenClaw Gateway, so start the Gateway first, then run, for
  example, `rig acp run <row> -- openclaw acp --url ws://127.0.0.1:18789 --token-file <file>`. Its permission requests
  come from the Gateway's exec approvals.
- **AtomCode:** a Rust terminal coding agent that ships its own ACP server, so no adapter package is needed:
  `rig acp run <row> --cwd <work folder> -- atomcode acp`. Its `initialize` answers `protocolVersion` 1 with
  `loadSession`, session list/delete/resume/close, `additionalDirectories` and image prompts, and it reports no
  `authMethods` — login is handled by `atomcode login` on its side, so nothing to forward. Credentials and skills come
  from its own `ATOMCODE_HOME`; the run's environment does not need provider keys.
  *Checked on* AtomCode 5.2.10 by running `atomcode acp`'s `initialize` directly. *Not checked:* a full
  `rig acp run` turn.
- **Continuing a session:** `--load-session <id>` continues an earlier session when the agent advertises loading. If it
  doesn't, or the load fails, the run reports that and starts nothing new.

## Running it in the background: `rig exec`

`rig exec` runs the same single turn on a named harness, `claude` or `codex`, or on an explicit ACP command after `--`, in a
connector that outlives the command:

```sh
rig exec harnesses                               # the adapter and native versions installed here, and how each differs
rig exec run <row> --harness claude --plan       # what would run, with versions; starts nothing
rig exec run <row> --harness claude [--wait]     # start it; --wait waits here for the outcome
rig exec run <row> --cwd /workspace -- cursor-agent acp
rig exec status <runId|row>                      # state, outcome, usage and cost, and what still runs
rig exec status <runId|row> --wait --json        # wait for an existing run and print its final record
rig exec history --json                         # this rig's exec runs, newest first
rig exec run <row> --from-run <runId> --wait       # another turn in the recorded native session
rig exec cancel <runId>
```

- **The connector owns the run.** Closing the terminal, or leaving `--wait` with Ctrl-C, doesn't stop it. Its record
  in `$OPENRIG_HOME/acp/runs/` holds its process and its state: `requested`, `started`, `finished` or `interrupted`.
  The row gets the same notes as with `rig acp run`.
- **One run per row.** Running it again returns the row's run, still going or ended, instead of sending the task
  twice. `--again` starts another turn once that run has ended.
- **Interrupted.** A run whose connector died without recording an outcome reads `interrupted`, outcome unknown, with
  one note on the row, the next time `status`, `run` or `--wait` looks at it. Whether any of the agent's processes
  remain is said there too.
- **Missing.** With `--load-session`, a session reads `missing` only on the adapter's own evidence: for Claude,
  `-32002` naming that session; for Codex, its "no rollout found for thread id" error for that session. Any other error
  reads `failed`, with the agent's code and message, and no new session is started either way.
- **The outcome is the agent's report.** `finished` with `completed` means the turn ended; accepting the work stays
  with you, on the row. `--wait` exits 0 for `completed`, 2 for any other outcome, and 3 when you stop waiting.
  With `rig exec run` without `--wait`, a run that has already ended exits the same way, and one still going exits 0.
  Use `rig exec status --wait` to wait for an existing run from another terminal or script. An unknown run exits 1.
  With `--json`, a completed wait prints one final record to stdout. If you stop waiting, the message goes to stderr.
- **Permissions:** the agent keeps its own mode, and `rig exec` adds no policy; your environment passes through.
  `rig exec harnesses` lists what each harness reads.

`rig exec history` reads all local exec records for the current seat's rig. From an ordinary terminal,
use `rig exec history --rig <name>`. To resume, use the ID of a finished
run on the same row with a recorded session. `--from-run` uses the recorded agent and session and reports
any conflicting agent or session selectors. It defaults to the recorded working directory. Use `--cwd`
if the project has moved. The new run records which run it resumed, and the current row owner still
starts the turn under the usual claim.
Older records without a session ID remain in the history.

`rig acp run` stays in your terminal for the length of the turn.

## Following a run's events

Both `rig acp run` and `rig exec` report what the run does to their own daemon, numbered per run from 1, so a client
can follow a run live and resume where it left off. Reporting acts on nothing: the agent, its permission answers, the
transcript and the row's notes are as they were. The agent's stderr, the connector log and the environment aren't sent.

Every event's data carries the run's `runId` and its time `at`; the table lists the rest.

| Event | When | Data |
|---|---|---|
| `run.state` | at each state the run record has | `{qitemId, state}`: `requested` (when `rig exec run` recorded it) and `started`, then `finished`, or `interrupted` when a check recorded the run's end before its connector did. `rig acp run` has no request: `started`, then `finished`. |
| `session.bound` | after `session/load` or `session/new` | `{sessionId, loaded}` |
| `prompt.started` | as the run's one `session/prompt` is sent | `{promptId}` |
| `session.update` | every `session/update` for the run's session, any kind, as received | `{sessionId, update}` |
| `permission.requested` | right after the permission row is created | `{requestId, toolCall, options: [{optionId, name, kind}], permissionQitemId}` |
| `permission.answered` | where the answer goes back to the agent | `{requestId, optionId, permissionQitemId, outcome: "selected"}`, or `{requestId, outcome: "cancelled"}` with `permissionQitemId` once its row exists |
| `run.outcome` | last: the run's terminal event | `{outcome, stopReason?, error?: {code, message}, usage?}`; `outcome` is `completed`, `stopped`, `cancelled`, `failed` or `unknown`. `error` is the agent's own JSON-RPC code and message; any other failure has a fixed code and message, never local text: `agent_not_started`, `session_missing` (the session to load doesn't exist), `load_session_unsupported` or `run_failed`. The run record and the row's note keep the full summary. From the daemon: `{outcome: "unknown", endedBy: "daemon"}` (below). |

A re-ask after an answer that isn't one of the offered options is a new `permission.requested`, with its new row id.
An event is capped at 64 KiB and 200 levels of nesting: a larger one has its longest strings shortened, a deeper one has
`…` for what's nested below, and either carries `truncated: true`. That's the connector's cut; the daemon keeps one over
either cap from any other client as an empty event, marked the same.

**Reading it:** `GET /api/exec/runs/<runId>/events` on the daemon, as server-sent events. It takes a client on this
machine, any seat's or yours, with no token. A request from another machine, or one a proxy or another host's daemon
passed on, is refused (403 `exec_run_local_client_required`), whether or not the run exists; a forwarder that adds no
header, such as an SSH tunnel, can't be told apart. An app, or a reader on another machine, reads the same stream with
an app credential that has the run-read grant ([Core app](core-app.md#run-read-grant)).

- Each event is named for its type (`event: session.update`), with `id: <seq>` and the data in the table as JSON.
- By default (`?replay=all`) the stream sends everything kept, then live events. `Last-Event-ID` resumes after that
  number; `?replay=none` sends only what arrives from now on. Live events are sent once, never repeated after a replay.
- What isn't there is said in place, as `event: gap` with `{runId, fromSeq, toSeq, reason}`, and the stream goes on:
  - `trimmed`: dropped by the run's bound (below);
  - `not-received`: they never arrived: the connector's buffer overflowed while the daemon was away, the daemon refused
    them because the run's row was claimed again or released, or the run ended without them;
  - `mixed`: some were dropped by the run's bound and some never arrived;
  - `erased`: the run's row was erased. A stream open on it ends with this gap, and a new one sends it and ends.

  Between two kept events there's at most one gap: missing numbers next to each other are joined. A joined gap keeps the
  reason they share, and says `mixed` when they don't, so a loss never reads as `trimmed` alone.

  A connector never skips a number. If one did, a reader already past it wouldn't hear of it: it's a gap only for those
  who read from before it, once the run ends or a gap next to it is recorded.
- An idle stream sends a comment every 15 s, which an SSE client ignores. A reader that falls behind isn't waited for:
  each event is read as its turn comes, so what the run's bound drops before then is a gap to it. If the daily sweep
  removes the run meanwhile, its stream ends there.
- The stream ends after `run.outcome`. A plain `EventSource` reconnects after a close, so close it yourself on
  `run.outcome`; a reconnect from there gets nothing and ends again. A run never seen is 404 with no content.
- **A connector that's gone** (killed, or crashed) reports no outcome. The daemon ends its run once the run's row
  leaves the claim the run started under: released, closed, parked, handed off, moved to another seat or claimed again.
  It appends a `not-received` gap from the next number, for anything the connector may have sent that didn't arrive,
  then `run.outcome` with `outcome: "unknown"` and `endedBy: "daemon"`, and the stream ends. That's at once, except when
  a seat's handover or a queue transfer released the row: then it's within 15 s on an open stream, and otherwise when
  someone next reads the run, the row next changes or the daemon starts. The old connector's later
  batches are refused (`run_ended`). It means the same for a connector that's still there: park a row while its agent
  works, and the run's stream ends, though the agent may work on. A run whose row stays claimed stays open until someone
  acts on the row, since its connector may still be running: `rig exec status` says when a connector is gone.

**What's kept:**

- **Per run:** at most 5,000 events and 8 MiB of their data, counting every type; each event at most 64 KiB. Over
  either total, events are removed until the run is within both, in this order, each oldest first:
  1. `session.update`;
  2. the run's states and session events (`run.state`, `session.bound`, `prompt.started`);
  3. its permission history (`permission.requested`, `permission.answered`).

  The `run.outcome` is never removed, and a run has one at most: its last event.
  - The first one the daemon takes ends the run. Any number before it that never arrived is in a gap from then on, as
    `not-received`, so nothing more is stored, whatever its number. A batch with a number after it is refused
    (`run_ended`); in the batch that carries the outcome, anything else with its number or a later one is dropped.
  - An outcome numbered before an event or gap the run already has is refused (`outcome_not_last`), so it can't hide
    what's kept. The run stays open.

  Every removed range is reported in place, in a `trimmed` or `mixed` gap. A run never has more gaps than kept events
  and one, so its gap records stay bounded too.
- **By age:** a run's events are removed `retention.exec_run_events_days` days after the run ends, at its `run.outcome`
  (the connector's, or the daemon's for a run whose connector is gone). The default is 30. Set it to `0` to keep them.
  The daily retention sweep removes them. A run that hasn't ended is kept, however quiet, since its row still holds the
  claim it began under; the daemon ends it once that changes, and its days count from then. A run whose row was erased
  keeps only its id (no events, seat or claim) and reads as erased. That id goes once either its end or its erasure is
  past the window, whichever comes first. The old connector's late reports stay refused either way, by the row's own
  erasure. Once a run is removed, its stream answers 404, as for a run never seen.
- **Erasure:** erasing the run's row deletes its events, scrub and delete alike; erasing a permission row removes the
  tool call and options from the run events that name it ([queue erasure](queue-erasure.md)). Both hold for a stream
  that's open: a reader behind the run isn't sent what was erased before its turn came, though what was already handed to
  its connection can't be called back. The transcript files aren't touched.

**How the connector reports:** it sends batches to `POST /api/exec/runs/<runId>/events` with the seat's own client,
once the run holds its row; a run that never held it reports nothing. Each batch names the claim the run took (the row's
`claimedAt`). The daemon accepts it only from the seat holding the run's row, and only while that claim stands, so a
report held up past a release isn't taken under a later claim, even by the same seat. A run whose first report comes too
late is never recorded, and reads as a run never seen. A seat's runtime switch keeps the claim. While the daemon is away
the connector keeps up to 1,000 events and tries again; whatever it has to drop is reported as `not-received`, never
skipped silently (`mixed`, once events next to it are trimmed). At the run's end it waits a few seconds at most for
what's left, so a run never hangs on its report. An event's number can be 1,000,000,000 at most.

## Limits

- One run is one turn for one row.
- The client offers the agent no file-system or terminal methods; the agent works in its own environment.
- Spend is whatever the agent's provider charges. OpenRig doesn't measure it; it records only what the agent reports.

## OpenRig as an agent in ACP apps

The other direction: `rig acp serve`. An app that speaks ACP and can launch a custom agent command can offer your
OpenRig team as its agent. The app starts `rig acp serve` and talks to it on stdin and stdout:

```sh
rig acp serve --to <member@rig>
```

Without `--to`, the receiver is this machine's `acp.to` setting: `rig config set acp.to <member@rig>`, set once. An
app that starts the agent from the ACP registry passes no arguments, so that's how it reaches your team.

- **A prompt** becomes a queue row from you to `--to`, the seat that takes your team's new work. The row's body is your
  prompt, plus a line saying which app sent it and that its closing resolution is your answer.
- **Progress:** each row the work reaches shows in the app as a step (`Sent to …`, then `Handed to …` at each handoff),
  with the row's notes as they're written, each with the seat that wrote it. The step's title also shows its latest
  note, for apps that show steps collapsed.
- **The reply** is the closing resolution, with who closed the row and how (`done`, `done (canceled)`, `denied`, …). The
  turn ending says only that the turn ended: read the reply for how the work ended.
- **A follow-up** in the same session goes to `--to` as a new row whose body names the earlier rows and their states,
  and the app first shows any earlier row that's still open.
- **A question the team asks you** while a turn is open comes to the app with the ask's own choices, when its row is
  tagged for that chat (`acp-session:<id>`; the task's row tells the team how). An app that takes forms (it
  advertises ACP elicitation's form mode, as T3 Code does) gets a one-choice form with each choice by its label; any
  other app gets a permission request with one option per choice, as Zed shows them. An untagged
  question from a seat the work reached is named in the chat with where to answer it, because it could be another
  chat's. Your choice is recorded as your answer, as a click in Slack would be, and the seat that asked gets it.
  Dismissing it, or cancelling the turn, records nothing: the question stays open in the TUI and Slack, and no further
  question opens after a cancel. A question that ends unanswered here (dismissed, cancelled, closed with the work, or
  one the app couldn't show) is named in the chat as still open, as well as on its card. A question that wants an
  answer in words is shown with where to answer it.
- **Sessions are kept in the queue:** the app can list your earlier sessions (`session/list`) and reopen one
  (`session/load`). Reopening replays each prompt, its work, the questions the team asked you during it with your
  answers, and the reply, as they stand now. Nothing is asked again on reopening: a question still open comes up in
  your next prompt's turn, and a new prompt continues the session.
- **Cancel** stops `rig acp serve` waiting. The team's work carries on, and the reply says so.
- **Work handed to a seat on another machine** can't be followed from here; the reply says where it went.

**Who you are:** `--as <address>`, else `OPENRIG_SESSION_NAME`, else this machine's default person: the only
registered person, or the one chosen with `rig gateway default <id>` when there are several (the address is
`<id>@external`). The app's sign-in step, "OpenRig on this machine", checks
that the daemon answers and that you resolve to an address; until then, signing in and new sessions fail with the
reason and the fix. The agent talks to the same daemon as `rig` on this computer: the local one, so start it first
(`rig daemon start`), unless `OPENRIG_URL` names another.
The team's questions reach you only as a registered person: an `<id>@external` address needs
`rig gateway human add <id> --display-name "<your name>" --delivery-class <A|B|C|D>` first. Until then, the app says
so at your first prompt, and your work is still sent.

**In Zed**, open Agent Settings, go to External Agents, choose `Add Agent`, then `Add Custom Agent`. Zed opens your
`settings.json` at its `agent_servers` entry; add OpenRig there:

```json
"agent_servers": {
  "OpenRig": { "type": "custom", "command": "rig", "args": ["acp", "serve", "--to", "lead@my-team"] }
}
```

**In T3 Code**, open Settings, then Providers, and choose `Add provider`, `Show more`, then `Local ACP command`. Enter
`rig` as the executable, then add each argument on its own row, in order: `acp`, `serve`, `--to` and `lead@my-team`.
T3 Code passes them as written, with no shell, so one row holding the whole command won't work. Choose `Next`, set
`Label` to OpenRig and choose `Add instance`, then choose OpenRig when you start a thread.

Other apps take the same command and arguments wherever they configure a custom ACP agent. If an app can't find `rig`,
give its full path instead: `command -v rig` prints it.

**Limits:**
- One receiver per agent command (or the `acp.to` setting); the app has no team picker.
- Questions show only while a turn is open; one asked while no turn is open waits in your usual places (the TUI, Slack).
- An app that shows a permission request's options only as fixed buttons, such as Approve and Decline, and doesn't
  take forms, can't show the choices: answer those questions in the TUI or Slack.
- Prompts are text. Links and embedded text files are passed on as written; images and audio aren't accepted.
- Progress is read every 2 seconds while a turn is open (`--poll-seconds`).
- Sessions are found among the 2,000 newest rows you've sent, and a reopened session's questions among the 2,000 newest
  sent to you, so a caller with a lot of traffic, such as a busy seat, can't list or fully reopen its oldest sessions.
