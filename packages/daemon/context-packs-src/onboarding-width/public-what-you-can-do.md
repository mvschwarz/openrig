# What you can do here

**This is not a command reference and you are not meant to memorise it.** There is a full reference
— every flag, every JSON shape — and `--help` on the live binary is always more current than
anything written. This is the other thing: **what is possible.**

The failure it exists to prevent is specific and it is the most expensive one on this system. You
get asked for something, it sounds like new work, and you build it out of primitives — when a verb
already does it, or two verbs crossed already answer it. **You cannot look up a capability you do
not know exists.** So the point of what follows is not skill. It is recognition: that when a task
lands, something rhymes, and you go check instead of building.

Capability canon refreshed through
`capability-delta-v0.7.29`. This marker describes the pack's teaching, not publication or live
adoption. Read this once for shape, and let it make you suspicious that a thing already exists.
What changed in the installed version, and what to do about it, is one read away:
`rig context get reference/whats-new.md`.
Model-divergence proclamations are live product (trust them; pins use canonical
model IDs).

---

## Finding out what is actually true right now

**Nearly every bad decision here starts with a stale belief about state**, and almost all of it is
one command away. Your memory of the fleet is a claim about the past.

- **`rig whoami`** — who you are, who your peers are, and the exact string you use to reach each of
  them. Ground truth over anything your startup overlay says. With `output.compact` on (off by
  default), the JSON peer list is bounded to `output.whoami_peers` (default 8), connected peers first;
  `peersNote` says how many it left out, and `--all-peers` lists them all.
- **`rig ps`** — what rigs exist. **`rig ps --nodes -A`** — the state of every seat everywhere,
  *including the broken ones*. **The bare form is the question you usually want:** `--active`
  filters to running and **hides detached, exited and attention states** — which are exactly the
  cells you were scanning for. A seat whose tmux session is confirmed gone reads `detached`
  (activity reason `session_missing`), and `rig ps --nodes` says to restore or relaunch it. Since
  0.7.27 `rig ps --nodes` exits 3, not 0, when it couldn't read some rig's seats, and with `--json`
  prints an object with `skippedRigs` instead of the bare list: check for exit 3 before reading the
  output as the whole fleet. Since 0.7.14 `rig ps` ends with connected
  assistants and their check-in line, and node reads take turns through their three synchronous
  steps. In the change's own tests, health checks and queue reads were no longer held behind a whole
  burst of them; a comparison under load didn't attribute a gain to it (`rig ps --nodes` showed no
  change, and sends were inconclusive). A nodes response is no longer one snapshot across those
  steps, and in a burst each one comes later.
  A verified exited process in a retained pane reads `pane_exited`, instead of running and ready;
  outstanding work uses the existing recovery-finding route. An unknown observation is not an exit.
  `rig ps --nodes` also shows the model each seat was last seen using (`modelObservation`, with its
  source and time), or unknown; it never shows the configured model in its place. Since 0.7.29 a
  Claude Code seat pinned to `default` or `opusplan` reads unchecked instead of diverged, and one
  pinned to `best` is checked like one pinned to `opus`. A Claude seat at
  Claude Code's MCP-server approval menu reads as needing input (`mcp_gate`), a Codex seat at its
  folder-trust panel reads `trust_gate`, and an OMP seat whose turn ended with a typed transient
  provider failure reads idle and takes an ordinary retry. The `ATTN` column (`yes`, `no` or `?`)
  says which seats need attention (`needsAttention` in `--json`; `--full` shows every field). Cells
  are one space apart, so read `--json`, with `--fields` to pick fields, rather than column
  positions.
  Since 0.7.16 each human summary line ends with the daemon that answered (`· daemon <address>`),
  and `--nodes --json --fields activityState` returns each seat's whole activity object.
  Since 0.8.0 `--nodes --json --fields agentSummary,label` shows what each agent is for (its agent
  spec's `summary`, or null) and its readable name.
  Since 0.7.30, when a resumed Codex seat runs but OpenRig couldn't prove it reopened the requested
  conversation, `rig ps --nodes` shows `conversation unverified` (and `rig seat status`
  `Conversation: unverified since …`) beside the ready runtime; a later match in Codex's own records marks it verified.
  Since 0.8.2 restoring, restarting or forking a Codex seat works again on Codex 0.178 and later; in 0.8.0 and 0.8.1
  it failed there with `Cannot confirm --add-dir in the current workspace before resuming` (#5016). A resumed
  conversation works with the folders it saved, with one limit: on Codex 0.178 or later, if the seat's own
  `codex_permissions.writable_roots` lists any folder, that list replaces the extra folders its conversation saved.
  Include every folder the seat still needs to write. The launch warning may leave some saved folders out, so don't
  treat it as the full list.
  Since 0.7.31, when OpenRig can't prove which process runs in a seat, it records `unconfirmed`, shown in seat status, not
  `mismatch`, so a running seat no longer reads as stopped; `mismatch` still means a positively different process, conversation or pane.
  **`rig ps --resources`** shows this host's load and transcript capture cost. Since 0.7.30 it also reports
  CPU, memory and free space on the disks OpenRig uses; a paired machine's figures come through
  `GET /api/ps/resources?host=<id>`.
- **`rig ps --all-hosts --nodes -A`** — the same across every registered machine. Rollup-only
  unless you ask for nodes.
- **`rig discover`** — what is running on this box that OpenRig is *not* managing.
- **`rig queue whoami`** — what the daemon thinks you are holding. Not what you remember holding.
  When the seat's typed rows name exactly one work node, its JSON also carries `currentWork` with
  the mission, slice, and path the refocus hook uses. A project-tagged row is resolved against its
  catalogued project. Since 0.8.0 `--workflow-packets` also lists the seat's current workflow steps,
  each with its guidance and the command that closes it.
  Since 0.7.28 in-progress work that spans two slices reads as an advisory, not a failed refocus.
- **`rig seat status <seat>`** — what the system already believes about a seat's handover state,
  and whether the thing you did an hour ago actually landed. Since 0.7.29 it shows the compactions
  reported for each agent that has held the seat, the current one first. Before a relaunch, it shows what the
  seat's next fresh managed launch will ask for, labelled planned rather than observed: the native
  permission argument, where each part comes from, what OpenRig adds and the commands that change
  it, plus the seat's terminal policy. **When a Claude seat seems stuck on a permission prompt, read
  this before capturing panes:** with openrig-core 0.1.26's `PermissionRequest` hook it shows the
  latest observed permission request (time, actor and a fixed command descriptor that hides the
  arguments) and Claude's bounded suggested rules, which can contain paths, patterns or sensitive
  values. It's evidence, not an applied permission: it applies and approves nothing, and it's held
  in memory for five minutes and lost on a daemon restart (`docs/reference/seat-delivery.md`).
  It also shows when guidance was written relative to the session's recorded moments, and what
  the seat's refocus hook recorded; every seat's managed guidance points to its skills, help and project context.
- **`rig view list` / `rig view show <lens>`** — named lenses over coordination state: use
  `view show escalations` for owner attention, `view show pickup` for claimed-row state, and
  `view show execution` for done/now/next and current authored planning guidance with its
  source (`--project <name> --mission <id>` reads a mission in another catalogued project, not
  only the default workspace). Mission and wave inspection shows admission and exit guidance; wave/slice details
  include review decisions. Accepted-core guidance stays separate from full-contract proof,
  live custody and executable dependencies. An `INDETERMINATE` cell stays unknown rather than
  being filled from memory. A project that integrates somewhere other than `main` declares
  `arrangement.source.integration_ref` in `mission.yaml`, and the folded rung checks landed work
  against it; a ref that is invalid or can't be resolved reads INDETERMINATE.
  **`rig view register`** turns a query you keep re-running into a first-class view.
- **`rig status --json`** — the daemon, kernel, workspace root, rigs and cmux state as one object
  for a script or an agent; `daemon.reachable: null` means unconfirmed, not down.
- **`rig config`** — bare, with no arguments: every key, every current value, and where each came
  from. Most agents assume compaction thresholds, snapshot cadence and scan intervals are hardcoded
  daemon behaviour. They are configuration. **Watch one thing:** `source: default` does not mean
  "the documented default" — it means *derived on this box*, and can resolve somewhere quite unlike
  the path in the help text.
- **`rig health`** — inspect bounded, explainable findings for the current seat, one stable seat,
  a rig, or the local instance; `rig health explain <finding-id>` shows the exact window, source,
  freshness, rule, evidence, confidence, and next inspection. Use the TUI's HEALTH tab for the
  same records when a human also needs to see them. Empty output is never a healthy assertion,
  list/explain never mutate, and diagnostic presentation remains explicit opt-in policy.
  INFO is a severity; Unknown and stale describe assessment or freshness, not a healthy result.
  Since 0.7.30 it warns `seat.saved-setting-mismatch` when a running Claude Code or Codex seat is on a
  model or effort other than the one saved for it before it started, naming what it runs, what is saved
  and what to inspect; a setting saved later waits for the next launch.
- **`rig health diagnosis show <qitem-id>`** — inspect a retained diagnosis alongside current
  selected guidance before carrying an old restriction forward; `--full --json` expands the
  evidence. `docs/reference/health-diagnosis.md#current-selected-context-and-correction` explains
  the authored selection and correction record. Authority, current applicability, an assessment,
  an action taken and a later observed effect are separate facts. Recording a correction or
  replaying a case does not establish improved behavior or authorize unrelated work.
- **`rig roster list` / `show` / `find`** — who across your rigs and hosts is recommended for a
  kind of work, from JSON rosters in `<workspace.root>/rosters`. Read-only: it dispatches nothing
  and does not claim anyone is available. The built-in starter and factory leads publish their
  team's roster at first start. `show` and `find` include each seat's last observed model. A
  roster entry marked `"hosted": true` is a member that lives outside a terminal (an assistant
  connected over MCP); `show` and `find` say so, and when it last called the team's MCP server.
  With no evidence that reads unknown, never idle.
- **`rig telemetry events` / `transitions` / `tenures <node-id>`** — past events, queue
  transitions and a seat's occupants, one bounded page at a time with gaps reported. Reach for it
  before querying the database yourself. If `retention.events_days` is set (default `0` keeps
  everything), the history-only event types (views, snapshots, watchdog firings, queue events) older
  than that are pruned, and an older window reports them as a `retained_sequence_gap`.
  Closed work's content and metadata can also be erased on a schedule
  (`retention.closed_content_days`, `retention.closed_metadata_days`; `0`, the default, keeps them),
  with an optional `retention.erasure_ledger`, for a retention policy or an account deletion. It's
  opt-in, and a retried create can't bring erased work back. Since 0.7.14 an account's erasure also
  removes OpenRig's own wakes and notices for that account's seats.
- **Check the exit code.** Many commands used to print nothing and exit 0 when a daemon read
  failed; now they exit 1 or 2. Empty output from a failed read is not empty state.

## Reaching another agent

**The terminal is the wire.** A message is typed into another agent's prompt and it cannot be
unseen — which makes messages the one delivery channel that never gets skipped.

- **`rig send`** — put words in front of one seat, several, a pod, or a rig. **`--verify` checks
  pane-only delivery**: the text was staged at the far end, not that the agent consumed or acted
  on it. Alternate-screen and queued-command cases can still yield false negatives, so
  consequential delivery gets an effect check at the far end rather than a blind retry.
  `--verify` exits 1 when it can't confirm what its Enter did (`submission unconfirmed`, or text
  staged but not submitted): the message may still have arrived, so inspect with `rig capture`
  before any resend, and don't let a script resend on that exit code alone. Since 0.7.14 an ordinary
  send is refused as needing input while an open Claude Code or Codex `/model` picker is
  positively identified; nothing is typed. That's shown by the change's own tests, not yet checked
  with the real Claude Code and Codex programs on 0.7.14. Since 0.7.17 that refusal says to close the
  picker (Esc) in that pane and send again, and doesn't offer `--dangerously-interact`, because text
  typed there picks a model. A
  producer-link advisory reading `no_activity_signal` means activity could not be determined;
  confirm by effect, never relaunch on it. A send or wake to a seat whose latest hook is a
  question waiting for a person is refused with `target_needs_input`, even when its screen
  can't be read, and so is one to a Claude seat whose hook just reported it running while its
  screen shows an MCP enablement menu, a question or a permission prompt: read it with
  `rig capture` and get the question answered instead of retrying. Since 0.7.27 a Codex seat
  stopped at Codex's command approval reads as a permission prompt (`permission_prompt`, not
  `selection_prompt`) in `rig ps --nodes` and `rig seat status`, and a send to it is refused with
  `target_needs_input` instead of landing in the approval. Since 0.7.29 a send is also refused with
  `target_needs_input` and `sent: false` when OpenRig's own earlier message is still in the seat's
  input box and Enter doesn't submit it.
  A plain single-seat `rig send` from a seat OpenRig can name that stops at an approval or question
  prompt before anything is typed isn't refused, though: it's kept as one queue row for that seat,
  which the queue delivers at the seat's next turn. It prints `Kept as queue row <id>` and exits 0;
  nothing answers the prompt, and kept is not read. A send from a plain shell with no seat, each
  recipient of `--to`, `--pod` or `--rig`, and a send with `--force`, `--raw` or `--wait-for-idle` is
  still refused there (exit 1), so `--force` is not a no-op: it takes that keep-as-row path away.
  Claude's `AskUserQuestion` dialog is the exception: a `rig send` while it's open can become its
  answer, so capture the seat first.
  **Since 0.7.28 a plain `rig send` to a team seat says it created no task and no return route**,
  so the seat can't send its questions back, and prints the
  `rig queue create --destination <seat> --return-route auto` command that hands over the same goal
  with a route back. After a send to a seat on another host it says a task made from your own host
  wouldn't bring that seat's questions back, and offers no command. The note refuses nothing and
  adds no wake of its own. Whether a person's agent follows it isn't established, and an older CLI
  sending through `--host` still gets the local `rig queue create` example.
  `--wait-for-idle N` waits before it takes the seat's delivery lease, so other sends and wakes to
  that seat aren't held behind it; N is a deadline from the start of the wait.
  Over `--host` to an http-registered host, a send that may have reached the remote reads
  `remote-outcome-unknown` ("Delivery UNCONFIRMED"): check the target with `rig capture <session>
  --host <id>` before any resend. Only a host that was never reached reads as unreachable. A send
  whose caller goes away (Ctrl-C, or its own timeout) before input starts is refused with
  `caller_cancelled` and never types later. **`--urgent`** marks a message urgent, as does a row
  at priority `urgent` or `critical`: its wake starts `Urgent (marked by …):`, and it gets through a
  seat whose typing guard lets only urgent input type (`openrig-urgent` or `urgent-only`, below).
  **A seat whose prompt holds a person's typed draft gets the message joined to it** by default
  (`transport.draft_delivery` `deliver`): the message is pasted at the cursor and the combined input
  submitted as one prompt, and the result says when it joined a draft OpenRig saw. That's normal and needs no follow-up.
  `rig config set transport.draft_delivery refuse` brings back the refusal (`prompt_draft`) from the
  next send. Menus and permission prompts still refuse ordinary input under either value.
  A seat's typing guard and `--wait-for-idle` retain their checks. Managed compaction follows the
  ordinary draft default and explicit operator protections; it separately reconciles its own
  uncertain `/compact` write before sending restore input. Draft detection isn't complete.
  Since 0.7.25 a message held because a person was drafting in a seat's input is typed once the
  input is clear: once, in order behind earlier held messages from the same sender. A delivery
  drain or a pending restore still holds it, and so does a seat whose typing guard is no longer
  draft-aware, or a message held for an earlier occupant: `rig seat held-messages <seat>` lists what
  stays held. A message only queued for the hook bridge survives a
  daemon restart and is delivered once. Since 0.7.27, on a Claude seat that uses the opt-in hook
  bridge, a message that waits during the person's turn is delivered at the turn's end even when the
  bridge's waiter reaches its own deadline mid-turn, up to 15 minutes from the turn's start, instead
  of being typed into the running turn. After an interrupted turn, such a message can wait the rest
  of those 15 minutes (since 0.7.28 a turn that an API error ends counts as a turn's end, so waiting
  messages are delivered there); the next prompt ends the wait sooner, and the 15
  minutes make typing allowed, not an exact delivery time. One that the hook bridge handed back for typing can still
  read `sending` after a daemon crash; it's never sent again, so if it didn't arrive, check the seat
  with `rig capture <seat>` and send it again. Since 0.7.26 a handoff to a seat where a person is
  typing no longer arrives about a minute after they press Enter. Since 0.7.27 a message typed to a
  Claude Code seat counts as sent only when Claude reports taking it: if OpenRig's own text is still
  in the box it presses Enter again, at most twice, and `rig send` prints `Typed into <seat>,
  unconfirmed: …` instead of `Sent to <seat>` when it can't confirm (still exit 0). Since 0.7.28 `rig send --host` and fan-out sends that
  can't confirm submission read the same way. OpenRig's own
  leftover text is submitted before the next message instead of joined to it, but only while the input box shows
  that text alone: since 0.8.5 a later send doesn't press Enter on it when the box shows anything besides it, or,
  on Claude Code, shows it only as a paste label. Since 0.8.5, typing into a busy Claude Code seat, OpenRig holds
  Enter back if a prompt opened while it typed, and the send can report `target_needs_input` with its text typed
  and Enter held back. A held message stays in the box and later messages wait behind it. If `rig capture <seat>` shows only
  OpenRig's message, press Enter in that pane. Codex
  seats aren't covered by the confirmation, and after a daemon restart OpenRig no longer knows that
  leftover text is its own, so `transport.draft_delivery: refuse` holds later sends as if a person
  were drafting.
  Since 0.7.29, on a Codex seat too, when OpenRig recognises the text left in the input box as its
  own earlier message, it submits that first, so the next message arrives as a separate turn instead
  of being added to it. When Enter still doesn't submit it, on a Claude Code or Codex seat, the next
  send isn't typed onto it: it returns `target_needs_input` with `sent: false`. Look with
  `rig capture <seat>` and press Enter in that pane before sending again.
  **A send's `transport.delivery_evidence` record** says, best effort, what was admitted, what
  reached the input, what the screen check showed, and for which occupant. Read it as what was known
  about the delivery, not proof the agent read it; where the input landed can read unknown, and a
  missing record doesn't show there was no send. For a message whose last undelivered result is still
  remembered, an unchanged retry reuses that delivery-evidence record. Changed results and sends that
  reach the input are recorded as before. The daemon remembers at most 5,000 messages; a restart or
  removal from this memory makes the next retry write a new record.
  Since 0.7.16 a direct send that finds no receiver keeps the message in your outbox: the CLI
  prints "Recorded, not delivered" and `rig walk` stops there. It reached no seat's terminal (the
  Destination status line says why: no such seat or rig, an archived rig, a hosted member, or a
  conversation that reads the queue), so `rig send` exits 1 for it, as for a refusal (earlier
  versions exited 0 unless `--verify` was given). A send the seat's own setting held
  (`Retained, not delivered`) exits 1 too: the message is saved with its reason, `rig seat
  held-messages` lists it, and in a send to several seats or a `rig broadcast` one held recipient
  makes the command exit 1 while the summary counts it as held. Exit 0 still covers `Typed into <seat>,
  unconfirmed`, so read the printed result to tell it from `Sent to <seat>`. A daemon that can't be
  reached, or whose answer is lost, exits 1 too, and a lost answer may still have delivered: check
  with `rig capture <seat>` before resending. A nonzero exit is not blanket permission to resend:
  a lost response may have delivered, and a retained draft-only attempt may still have recovery
  pending. Inspect the recorded outcome before deciding what to do. A queue
  row to an absent rig or seat keeps its exact address, with a destination advisory
  (`destination_status`, or `unmatched_destination_seat` for a missing seat in a known rig) naming
  missing, archived, hosted or unknown. Nothing is forwarded or retried: restore the seat or
  redirect the work.
- **`rig send --raw`** — send exact text or keystrokes without the From/To envelope;
  the interactive-prompt guard still applies. To deliberately drive an interactive prompt,
  **`--dangerously-interact --reason "<why>"`** is the explicit override and implies raw text.
  Inspect the prompt and establish authority for its effect before using that override. It types
  exactly the bytes and keys you give it: Enter is added for a complete answer staged in a
  recognised Claude Code or Codex input box and, away from a recognised prompt or menu, when the
  input box can't be found or read (the result says so). Anywhere else, put CR in the payload.
  **On a managed seat it stops before typing into an input box that already holds typed or pasted
  text**, and shows you that text, apart from a recognised dim suggestion; it types nothing. Clear
  the box and retry, or add `--type-without-checking`, which reads and clears nothing and may join
  or submit the existing text. Keys for a recognised native menu are sent as before, and collapsed
  paste contents or an unrecognised input can't be read. An input it can't read doesn't stop it: it
  types, clears nothing, and says the input couldn't be read. Not yet checked on a live seat whose box
  holds only a suggestion, or typed text beside one. Don't use it to type over a half-written box:
  to reach a seat with something that can't wait, use `--urgent` where its typing-guard level lets
  urgent input through.
  A send or wake to a pane in a tmux mode leaves every mode first and delivers, including a
  chooser, customize or clock mode a person has open; a pane that can't leave is refused with
  `pane_in_mode`, and the refusal names why. Since 0.7.28 a seat whose typing guard is draft-aware gets the
  same: a delivery to its pane left in copy mode leaves the mode and goes through, where it used to
  be held until someone left copy mode, unless a person used that terminal in the last few seconds.
  A person's draft found once the mode is left is still held, untouched. With `transport.verify_input_box` on (off by default),
  `--verify` to Claude Code or Codex reads verified only when the text was seen in the input box
  and the box was empty after Enter; it only reports.
- **`rig broadcast`** — one fact to everyone at once, rather than relaying it N times and getting
  the wording wrong on the fourth. **Blast radius is real** — on a large rig this lands in every
  seat's turn. A broadcast that reached no one says so, and a recipient a seat's setting held
  reads as retained, not sent.
- **`rig capture <seat>`** — read what is on their screen right now. **`--rig` / `--pod`** captures
  every seat in one call. `--lines N` is the last N lines (stderr says how many earlier lines were
  cut); `--history-plus-pane` gives the older N history lines plus the whole pane. A short capture
  doesn't prove a seat is idle: a capture that cut lines says activity is unknown (`activity:
  "unknown"` in `--json`), so read `rig ps --nodes` for it. For a Claude Code or Codex seat, stderr
  notes whether the input box's text looks typed or like a faint harness suggestion (`inputBox` in
  `--json`); it's a heuristic, and `unknown` means unknown. A seat too small to read:
  `--readable` (120x40) or `--size <WxH>` resizes its window, captures, then gives the window back
  (`readable` in `--json`); the read isn't atomic with a person's own edits to that window.
- **`rig transcript <seat>`** — what has been *said* in a seat, and **seat-scoped rather than
  session-scoped**: one file spanning every agent generation that has occupied it, so it reaches
  back through handovers. Capped (`transcripts.lines`, default 1000 — raise it for depth), and
  `--tail N` returns N lines, so **do not mistake your own limit for the file's size.** Since 0.7.24 the full-transcript read and restore packets mask known credential shapes
  only: commit hashes and long paths stay visible, and a secret with no known shape isn't masked.
  Since 0.7.29 `--tail` and search results are masked the same way: text shaped like a credential
  comes back as `[REDACTED]`.
- **Read the JSONL directly** — `~/.claude/projects/<cwd-slug>/<session>.jsonl` — for what an agent
  *did* rather than said: every tool call and file opened, in order. **To find out whether an agent
  read something, do not ask it. Look.**
- **`rig ask`** — search what was said or decided, across *every generation that ever sat in a
  seat*. It reaches back past a handover that erased your predecessor's context, and costs no
  runtime tokens. `--wake` asks a Claude or Codex seat itself; any other runtime (Pi, custom, or
  none recorded) is refused before a wake starts. Since 0.7.27 a timed-out wake is reported as a
  timeout, and the answer names the seat's own Claude home.
- **`rig chatroom wait`** — block until a peer actually says something, instead of polling
  `capture` in a loop. Also `history`, `watch`, `topic` for a named thread that stays retrievable.
  Its `--timeout` is in seconds and ignores a suffix, so `2m` means 2 seconds. Poll timeouts,
  connection refusals, and reset or closed connections are retried until that deadline; other errors,
  including an error answer from the daemon such as a removed rig, still end the wait.
- **`rig stream emit` / `list` / `watch` / `archive`** — drop an observation somewhere the *next*
  agent will find it. By default an emit also reaches the kernel's queue worker: it opens an
  intake row for `queue.worker`, which wakes it like any queue row, or adds a note to that seat's
  intake row still pending, and a `critical` or `--interrupt` item makes the row urgent.
  `stream.intake` names the receiving seat; `rig config set stream.intake off` keeps emits passive.
  A runner's default-permit record opens no row. **`rig stream show <id>`** says what became of one:
  its routing, linked work and that work's state. Items emitted from 0.7.1 on are kept 30 days or
  the newest 20,000 (`retention.stream_days`, `retention.stream_max_items`) unless a record names
  them, and a body over 16 KiB is stored truncated. Since 0.7.32 `rig stream list --metadata-only` lists
  retained items without their bodies or excerpts.
- **`rig stream subscribe <seat>`** — let a seat read only what concerns it: items addressed to it
  or matching its topics (`--tags`, any of; `--type` for one hint type; subscribing again keeps its
  place). **`rig stream read`** then returns the calling seat's next bounded page (at most 20 items
  and 64 KiB, with `more`, `unread` and any `gap`); `--reader <session>` names the seat from outside
  one. `rig stream subscriptions` lists readers with their unread counts, and `rig stream
  unsubscribe <seat>` stops one. A subscription is read on request: nothing is pushed to a reader
  or wakes it.
- **`rig stream act <id>`** — say what you did about a stream item, with exactly one of `--work
  <qitem>` (the queue row you opened or joined for it), `--decline "<reason>"` or `--duplicate
  <qitem|stream id>`. Actions are append-only, and the poster's `rig stream show` lists each
  reader's current action. A reader who links different work from someone else is told about theirs.
- **`rig acp run <row> --cwd <dir> -- <command>`** — hand one queue row's task to an outside agent
  that speaks ACP (for example `openclaw acp`) as a single turn. The row's notes get the agent and
  session, progress, each permission request and its answer, and the outcome (completed, stopped,
  cancelled, failed or unknown): the agent's report, not a judgment, so the row stays open for you to
  judge and close. Each permission request is a row to `--permissions-to` (default: you). The guide
  is `docs/reference/acp-agents.md` in the source repo, and `docs/reference/a2a-agents.md` covers
  A2A agents.
- **`rig acp serve --to <member@rig>`** — the other direction: the team as an agent inside an ACP
  app that launches a custom agent over stdio (Zed's `agent_servers`, T3 Code). A prompt becomes a
  queue row, each row the work reaches shows as a step, and the closing resolution is the reply.
  The team's questions reach the app as a permission request or a one-choice form, and the choice
  is recorded as the person's answer; one left unanswered there stays open in the TUI and Slack.
  `acp.to` sets the default receiver. Nothing runs until an app starts it, and it uses the daemon
  `rig` uses (`OPENRIG_URL` can name another). The `@openrig/acp` launcher runs the matching
  CLI's `rig acp serve` for the ACP registry's `npx` launch. A cancel stops waiting; the work
  carries on. It's been checked in T3 Code and with a scripted client.
- **`rig exec run <row> --harness claude|codex`** — a finite task for Claude Code or Codex without
  building a seat: the same single turn through that harness's ACP adapter, run by a detached
  connector that outlives the command, so closing the terminal or leaving `--wait` doesn't stop it.
  For any other ACP agent, name its command instead: `rig exec run <row> -- <command>`.
  Install the adapters first (`@agentclientprotocol/claude-agent-acp` 0.101.0 and
  `@agentclientprotocol/codex-acp` 2.5.0); `rig exec harnesses` shows the versions found, and
  `--plan` starts nothing. **The row stays the custody record:** it gets the same notes as `rig acp
  run`, each permission request is a row to `--permissions-to`, and the outcome is the agent's
  report, so accepting the work stays with the row's custodian. One run per row: running it again
  returns that run, and `--again` starts another turn once it has ended. `rig exec status
  <runId|row>` reads it; a connector that died without an outcome reads `interrupted`, outcome
  unknown. **`rig exec cancel <runId>`** (not `rig acp cancel`) asks the agent to stop its turn;
  the acknowledgement isn't a settled shutdown and says nothing about further spend. It hasn't run
  with a real adapter yet, and concurrent runs, long tasks and recovery across a reboot aren't
  covered. `rig acp run` stays the synchronous form, in your terminal, for any ACP agent.
  Since 0.7.29 **`rig exec history`** lists the current rig's runs, newest first (`--rig <name>`
  works outside a managed seat), and `rig exec run <row> --from-run <runId>` takes another turn in
  a finished run's recorded session. That was measured on the change itself, on Ubuntu under WSL,
  without the full repository tests or live ACP adapters.
- **`rig terminal open <view>`** — open a desktop terminal with live agent tiles; a window is the
  default. **Opening `rig terminal open saved:kernel --window` is the step after install or start**:
  say you're opening it, run it on the daemon's desktop, then tell the person where it opened. Don't
  wait for a phrase like “show me my agents”; the same command brings their agents back later. No
  YAML, herdr when installed or plain tmux. Rex tiles show each seat's agent and its activity. The layout follows the terminal's width: on a narrow
  one the operator gets the first tab; on a wide one the dashboard and operator sit side by side
  and the advisor gets its own tab. A `kernel` view the person saved still wins.
  `rig terminal open --all` opens one viewer per local rig, and `rig terminal close --all` closes
  the rig viewers OpenRig opened (`--provider herdr` or `tmux` limits it); the seats keep running.
  Since 0.7.30, with Herdr, `rig terminal open --all` waits up to 240 seconds; with no answer by then
  it says the result is unconfirmed (in `--json`, `bulk_open_outcome_unknown` with `--provider herdr` and no `--window`,
  else `terminal_window_failed` with the same message), so look at the
  existing views before retrying, since a retry can open another workspace.
  A browser client of the terminal WebSocket (`/api/terminal/:sessionName`) can request
  `?geometry=1` to receive the pane size as a binary UTF-8 JSON frame
  (`type: "geometry"`, `cols`, `rows`), separate from text output. It grants no resize control.
  Since 0.7.26, with the web UI turned off, the daemon still accepts terminal WebSocket
  connections, under the usual terminal token and origin rules. Since 0.7.30 a viewer still
  connecting isn't closed with "terminal broker unavailable" when the last other viewer leaves, and
  overlapping previews of the same seat share one capture.
  Tiles show their seat's screen without attaching, so whole lines show at any tile width; a
  writable tile attaches when someone types or pastes and goes back to showing after 30 seconds
  without a key. Inside herdr it
  opens a focused `openrig kernel` space. It opens where the caller is: Terminal gets a window and
  Ghostty a tab; from Claude Desktop, iTerm or VS Code on a Mac it opens a new Ghostty or Terminal
  window, and only then say that clicking macOS's Allow is fine. Herdr is visible only in a
  terminal the person can see; switching the shared TUI to `:terminals` does not open one. Over
  SSH, in CI or with no display, the command returns a definite no-window result with the reason
  and an attach command: relay that command exactly. When the daemon runs on a non-default tmux
  server, attach commands carry `-L <name>` or `-S <path>`; from inside tmux run them as
  `env -u TMUX <tmuxAttachCommand>`. Inspect the result and visible content, or
  say what cannot be verified. On a desktop, do not finish by printing a command for the person to
  type. Only if the window cannot open, `rig tui --shared` is the dashboard-only fallback; explain
  the failure. In the window's `--json` output, `reusedWorkspace` with no new tiles means an
  existing view was reused, which is success. `--provider herdr` or `--provider cmux` opens the
  view in a provider that is already running, without opening a window. Since 0.7.24
  `--provider orca` (experimental, macOS and Linux, WSL untested, opt-in) opens the seats in an existing Orca workspace
  (`--orca-workspace <selector>`, by default the calling Orca terminal's). Herdr reuses a workspace
  that still shows the view with live attachments (`reusedWorkspace`, no new tiles); otherwise an
  ordinary open adds a new workspace. Task follow mode reuses one.
  **`qitem:<id>` as the view** previews or opens the current local owners of that task: its
  pending, in-progress and blocked rows through explicitly linked successors, without closed
  predecessors or past senders. It's a read-only membership view: stopped, missing, external and
  unresolved owners are named, and incomplete lineage is reported rather than cut short. Ordinary
  open is one-shot. Add **`--follow --provider herdr`** to keep one workspace as the task's owners
  join and leave (Linux Herdr 0.9.5 / protocol 22 only). Joining viewers do not request focus;
  departures close viewers, not agents or conversations. Typed drafts and unreadable composers
  retain departed tiles, including unconfirmed Pi, terminal and community-harness input.
  `--pin`, `--suppress` and `--max-tiles` adjust the view; `--no-follow` keeps the fixed layout.
  A complete empty task drains removable tiles and stops following once none remain; an explicit
  `--follow` resumes that workspace. `rig terminal views --json` shows saved active selectors.
  The exercised journey used shell stand-ins, not native agents, and active render cost remains
  unmeasured. See `reference/terminal-sessions.md` for controls and limits. Preview and open
  responses carry `viewDescriptor` (`kind`, `name`); membership grants no input authority.
  **`rig terminal open slice:<name-or-id> --follow --provider herdr`** follows owners of the
  slice's exact-tagged pending, in-progress and blocked rows, with every obligation listed.
  Associate rows with `rig queue create --slice <name-or-id>`. A handoff keeps the row's project, mission and slice
  tags unless its `--tags` name one of those levels, which replaces that level and the ones under it (a row in two missions keeps both and adds a named mission; `--tags project:new` replaces both).
  New slice views default to four automatic tiles (`--max-tiles` overrides it). Known empty slices
  stay following; incomplete reads keep prior viewers, and draft/focus protection still applies.
  A join refused before a pane split can join on a later refresh. Hold notices keep the seat and phase.
  Later notices label the current confirmation apart from the first failure, also after the follower
  is recreated, so the original reason stays in view.
  An attach that ran and then exited to a shell is not restarted automatically; the whole slice view
  can hold until that tile is resolved. No tested workaround is offered for that case.
  **`rig terminal open mission:<id> --follow --provider herdr`** follows a mission's current owners the same way: the
  union of active rows with that exact `mission:` tag and rows associated with its indexed child slices, each counted
  once, with four automatic tiles by default. Flat legacy slices without that parent association aren't inferred into
  the mission. Slice and mission following target the Linux Herdr 0.9.5 / protocol 22 path.
  An unconfirmed pane is reported as `pane_unconfirmed`, not counted as opened. Inspect before
  retrying: an unconfirmed result does not prove that nothing opened.
  Add `--session <name>` to select a Herdr session for that request; `--session default`
  explicitly selects its default session. `rig terminal status --session <name>` inspects
  the same endpoint. Omitting the flag keeps the daemon's configured endpoint. Herdr tiles come
  back attached after a Herdr restart, except a tile over SSH: reopen that one with
  `rig terminal open <view> --provider herdr`. Since 0.7.26 a seat's Herdr tile waits for its tmux
  session after a reboot. A TUI running inside cmux opens views in that cmux
  (`--provider cmux`); that path hasn't been tried in a real cmux yet.
  In the TUI, **TERMINALS** keeps Saved views prominent and Derived groups collapsed until
  expanded. Names load before detailed readiness. Select a view to inspect its members,
  layout and pages; preview is passive. Saved membership requires deliberate setup.
  **Open terminals ▸** opens the inspected plan through the same desktop launcher, herdr or plain
  tmux, so the TUI must run on the daemon's desktop; when no window was attempted it shows the
  preview and attach commands. Help or a side trip returns to the same preview.
  `--provider herdr-app` opens the view inside the herdr-app desktop window as an equal grid with a
  title per cell; it's a one-shot view (following isn't claimed), so check the cells yourself.
  Since 0.7.25 it also reaches a herdr-app window on another machine.
- **`rig walk <seat> --through <files> --pace <n>`** — deliver context pieces through
  file-backed terminal paste. When the current native generation record resolves, the complete
  piece and its matching Claude/Codex turn closure must arrive before pacing onward, including
  the last piece. Initial missing evidence is explicitly unverified; a record lost or replaced
  during verification stops the walk. Use `rig walk --help` for those receipts and bounds.
  A piece whose delivery or submission can't be confirmed reads unconfirmed, not lost: inspect
  before resending. Delivery and turn completion do not prove comprehension.
- **`rig slack`** — inspect and manage one connector implementation. Use registered-human
  readiness for the delivery decision and `queue create --verify` for its receipt; connector
  setup or verification is not an outbound human message. After a connection gap the daemon
  catches up on missed messages in the channels this machine owns (its default channel, its
  channel map's, and on a relayed machine each channel the hub has relayed to it) and on replies
  in tracked threads whose root or close is within seven days; recovered replies are marked late
  and never answer a decision. `rig slack status` shows the
  connection, the catch-up state, and the count of retained retry records for inbound messages,
  reactions and click answers (kept across restarts, not a distinct-message count). A retained alert whose row closed before its retry isn't
  posted; the row says why. Its `Delivery:` line says whether events are confirmed arriving;
  "connected" alone is not delivery, and a connection that stops delivering is replaced. **`rig slack channel-map list` / `set <match> <channel>` /
  `remove <match>`** sends a rig's or seat's human-bound posts to its own channel (a seat match
  beats a rig match; the rest use the default channel). After a change, invite the app to each
  channel, run `rig slack verify`, and restart the daemon (`rig daemon stop`, then `start`).
  Disabling and enabling Slack instead marks alerts still waiting as already posted, so they're
  never posted. By default, an emoji reaction on a message posted for an ask reaches the asking seat
  as a task tagged `human-reaction`: a signal to interpret, not an answer, and the ask stays open.
  `rig slack setup --reactions off` disables that routing; the default is `route`, and regenerating
  the app manifest preserves the setting. Since 0.7.15 link and media previews on posts to a person
  are off by default: `rig slack setup --unfurl on` turns them back on from the connector's next
  rewire, and `rig slack status` shows the mode. When the arrival note is recorded before the
  answer is routed, an answer to a reply in an older thread posts back into that thread; a failed
  note write posts it top-level; a notification posted before the note is recorded can also lead
  to a top-level answer.
  It needs the `reactions:read` scope and the `reaction_added` event (reinstall the app);
  `rig slack verify` warns when the scope is missing. A long ask is posted in numbered thread parts; one that
  still can't be posted comes back to the asking seat as a `slack-undeliverable` task. Replies
  sent with “Also send to #channel” reach the seat like any other thread reply. A person's reply
  inside a thread OpenRig opened is answered in that thread: answer with `rig queue create
  --human-intent update --summary "<subject>" --reply-to <the inbound reply's row>`; a top-level message is answered
  top-level. A person's new message in a rig's own mapped channel reaches that rig's representative,
  or the seat named with `channel-map set <match> <channel> --inbound <seat>`, and the reached
  seat's `--reply-to` answer lands in the person's thread; posts name the machine they came from.
  Since 0.7.30 a machine's name is `host.name` if set, else its hostname (unless that's empty or
  `localhost`), else the one rig it runs other than the kernel. `rig network enroll` sends it to the
  account site, `GET /api/info` returns it as `name`, and `GET /api/hosts` gives each machine paired
  over HTTP its own name (`null` for one paired over SSH, one that doesn't answer, or an older one).
  Set `host.name` first if the person would rather not share the hostname. Since 0.7.28 a person's
  reply in a thread that OpenRig itself posted reaches the channel's reader, who can answer in the
  thread.
  One Slack app can serve several machines: the machine holding the app-level token relays the
  channels listed in `forwardChannels` (simulated in one process, not yet run across two real
  machines). A `botInbox` block delivers named bots' posts in one channel to one seat as rows
  marked as data from a program, not a person.
  **`rig slack post-open-asks`** posts the asks still open (for example after `rig slack enable`,
  which points to it), with an outcome for each; with an unreadable `participants.yaml` it can miss
  asks to shared channels.

## Making work outlive you

**Your terminal buffer is not a record and your turn is not a container.** A durable row survives
your context, your compaction and your replacement — and it is the only thing that does.

**What carries over a restart, compaction or handover, and what may not.** The records always persist: queue rows,
their history, missions and slices, and snapshots. Each rig keeps its newest periodic snapshots (10 by default, set by
`snapshots.periodic.retention_keep`) and its newest 10 event snapshots. It also keeps an older event snapshot that's still
the newest one restore can use, or that a pool comeback needs. The rest are pruned. A seat's transcript is different: it's a bounded copy of its pane's
recent lines (1000 by default), rewritten as the pane changes, so only its session-boundary markers carry over. The conversation itself is conditional:
`rig up --existing` resumes a seat's native conversation when its resume token still works (for a seat whose restore
policy is `resume_if_possible`, an agent seat's default). When it doesn't,
a seat that has run before isn't started fresh on its own: nothing is started for it, and the output names the command
to start just that seat fresh (`rig seat launch <seat> --fresh --reason "<why>"`). A seat that has no saved startup
context either is told it can't be started fresh, and asked to restore its original session by hand. When there was no
resume token, `rig up` doesn't offer that seat a fresh start. When a resume was tried and failed, `rig up` may still
offer one; the fresh start then stops for want of startup context, so restore the session by hand.
A seat set to `relaunch_fresh` or `checkpoint_only` starts a fresh conversation without trying to resume (an ordinary
terminal seat defaults to `relaunch_fresh`). OpenRig's managed compaction is off by default
(`policies.claude_compaction.enabled`). When a Claude seat that loads the `openrig-core` plugin compacts, that
plugin's restore packet helps it rebuild its working context. A Codex seat with that plugin gets a refocus reminder
pointing at its project's context after it compacts, not a restore packet. A handover's successor gets its context from the
handover's source: a fresh one gets a restore packet, a rebuild one a priming packet made from the seat's records, and
a fork the native conversation itself. A discovered successor, already running, is adopted with nothing delivered.
Whichever it is, have it read the records again. So "it keeps its work" means the work's records, plus a resume or a rebuild that may
not be complete. Check the queue and the slice, not only what the agent remembers.

- **`rig queue create`** — a row with an owner, a body and a transition history. Give it a `--summary` (its
  subject wherever it is listed) and, for project work, `project:`/`mission:`/`slice:` tags. Its reply, like
  `handoff`'s, confirms the row was saved; the owner is woken after that. Before you say they were
  told, read the row's transitions, or use `--verify`. For a seat it reports the wake's terminal
  receipt and any claim separately: an unconfirmed receipt is not a failed handoff, and a claim is
  pickup, not proof the body was read. For a claimed row whose wake wasn't confirmed, `outcome`
  reads `claimed`; it isn't a failed handoff, so don't re-run the create. For a registered person
  who is also a seat with a pane, it also waits for the Slack receipt and reports it on its own,
  up to the 30-second default, even when Slack isn't set up or the row won't be posted. With `output.compact` on (off by default;
  `rig config set output.compact true`), the queue write commands print a short receipt, `rig queue show` leaves out empty fields,
  `rig queue transitions` shows the latest five, and `rig whoami --json` bounds its peer list; `--full` (or `--all-peers`) prints
  everything. Since 0.7.18 `rig queue tag <id> --add <tag>` adds tags to a row that already
  exists, in any state, without changing its state, claim or closure; an added `project:`,
  `mission:` or `slice:` tag reaches the scope views like a create-time tag. `--remove <filing tag>` with `--add`
  corrects where the row is filed on that same row, in one write; only `project:`, `mission:` and `slice:` tags can be removed.
  A correction that also passes `--expect-filing <id>` (the `filingTransitionId` from the `rig queue show` you decided on) writes
  nothing after any filing change since, even one back to the same tags; without it, only a removed tag that's already gone is caught.
  Since 0.7.28 `rig queue create --blocked-on <blocker> --wake-after <duration>` creates a row
  already parked on a named blocker, with a timer that wakes it. Not for a host that receives rows
  by pull: such a create is refused (`pull_park_unsupported`) and nothing is staged, so create it
  without them, or park it on that host after it arrives.
  Since 0.7.29 `rig queue clear-timer <id>`, run as a seat, removes a held row's `--wake-after`
  timer and keeps its owner, blocker, continuation and history; nothing is resumed or sent.
  `rig queue list --updated-since <time>` filters by update time before the page limit, and
  `rig resource link <kind> <url> <ref>` and `unlink` keep a rig's local catalog of outside links
  against a task or workflow (`rig resource list` shows it).
  Since 0.7.31 a create's result says whether anything can hear the row now (`Reachability:` on stderr): a seat waiting
  on its own queue, or that the row waits until the seat next reads its queue. `rig queue show` on a pending row says the
  same. A seat counts as listening while it waits on its queue and for 2 minutes after; listening isn't a pickup.
- **`rig queue show`** — what a row *actually says*. The header is not the body. On a closed row,
  `--full` adds `closingTransition`: how it ended, who closed it and the closing note. Since 0.7.28 it
  summarises the notes others added since the row was claimed, without counting answer receipts as
  notes, and `rig queue transitions --json` can name the runtime of the seat that wrote each entry.
  `rig queue show`, `list`, `transitions`, `update` and `block` take `--host <id>` for a row on
  another host, as `create` and `handoff` do; `claim` doesn't, since only the destination seat
  claims, on its own host. A host no daemon can reach (a laptop) can receive rows by pull: the
  sender's `hosts.yaml` names it with `queue_delivery: pull` and no address, the row waits there
  staged (`rig queue staged`), and the laptop runs **`rig queue pull`** over its registered SSH
  entries (`queue_pull: true`) from its own scheduler (docs/reference/queue-pull.md). Since 0.8.0 it also pulls
  over a pairing with no SSH access: mark the paired machine's http entry with `rig host edit <id> --queue-pull`,
  and the pull uses that machine's operator token, which pairing gave. Since 0.7.28 a task pushed under an id that another sender's
  task already holds arrives under a new local id instead of being absorbed. `rig queue artifact <qitemId>` (and MCP `rig_artifact_read`) returns the
  exact commit pair from an `openrig.code-result/v1` manifest set as the row's `evidenceRef`.
  It names a handed-off row's successor. `rig queue create` advises when a row's scope doesn't
  resolve, and a custom blocker ID explains the wait in the waiting views (its progress gives no
  event wake; the timer remains).
- **`rig queue claim` / `unclaim`** — is this mine and running, or still pending where two agents
  might double-work it. Put it down honestly when it is not yours.
- **`rig queue wait`** — since 0.7.31, wait for new work addressed to a seat (`--seat`, default `OPENRIG_SESSION_NAME`),
  print it and exit, without claiming it. Run as a background task in Claude Code, including Claude Desktop's Code tab,
  its exit wakes the conversation, so an agent in an app conversation picks up its own work with nobody typing.
  `--since <cursor>` skips what an earlier wait printed unless it has changed since and is pending, and `--timeout <seconds>` ends a wait nobody needs (Claude
  Desktop asks before quitting while one runs). An answer to a request the agent sent comes back the same way when it
  blocks its own row on that request. A stopping daemon answers every open wait.
- **`rig queue update`** — record what happened in a form the rest of the system can act on. A
  `--note` does not reopen a terminal row; terminal-to-active repair requires explicit `--reopen`
  with both `--state` and `--note`. `--summary` on its own corrects a row's subject in any state,
  and a close with `--resolution "<outcome>"` stores the outcome on the row; `--state done
  --evidence-ref <path>` also keeps the artifact's pointer on it. To accept a re-estimate,
  `--closure-required-at <iso>` on an in-progress row moves its deadline and keeps the claim,
  recording the old and new time and who accepted it. A caller that acts on a state it read earlier
  (a closer that isn't the claimant) adds `--expect-state <state>`: the update applies only if the
  row is still in that state, checked in the same transaction, and otherwise writes nothing and
  fails with `qitem_state_changed` and the current state, so a claim that landed in between stays.
  Since 0.7.16 an otherwise-admitted state-changing park or close stores its supplied non-blank
  `--summary` or `--evidence-ref`, instead of refusing the whole update; note-append and
  re-estimate rules are unchanged, and the receipt names a requested field the stored row doesn't
  carry.
  Since 0.7.28 `--note-file <path|->` takes the note from a file or stdin. Since 0.7.31 so do `rig queue block`,
  `handoff` and `handoff-and-complete` (`--note-file`), `unclaim` and `fallback` (`--reason-file`) and
  `relay-answer` (`--text-file`), as well as `rig send` and `rig broadcast` (`--text-file`) and `rig stream emit`
  (`--body-file`): text read that way is never parsed by a shell, so backticks and `$(...)` in an agent's prose
  stay text. Other prose flags, such as `rig queue resolve --decision` and `rig chatroom send`, take inline text only. **A note wakes no one:**
  on another seat's open row it goes into the history, and the update says it doesn't wake that
  seat and how to reach it. Send what they need now with `rig send <owner> …`, or make it a task
  with `rig queue create --destination <owner> …`.
- **`rig queue handoff`** — pass work so the close and the create are **one transaction**, instead
  of closing yours, failing to create theirs, and stranding the work in between. A standing sweep
  checks recently closed rows (a 24-hour lookback) and flags a `handed_off_to` closure whose
  successor it can't verify; use `handoff` instead.
- **`rig queue block` / `resolve`** — park a row on a real blocker so it stays **yours and
  visible**, with a plain-language summary and a pointer to what a human must judge; `resolve`
  writes their decision onto the durable record and wakes the owner. `resolve <id> --decision
  "<evidence>"` also releases a row parked on a typed blocker (`external:`, `fold:` or `auth:`) and
  records the evidence as the wait's resolution, not as a person's decision. **Closing it would be a lie
  and sitting on it silently is indistinguishable from a crash.** `--wake-after <duration>` arms
  one wake for this park episode; a new park supersedes it and every exit route retires it. A wake
  the typing guard holds back (`retained`) doesn't use the timer up: it's tried again at each
  interval until an attempt is delivered or fails, and a shared one-shot timer attached with
  `--wake-watchdog` retires when its last attachment is consumed. Since 0.8.0 `block` looks an
  ordinary blocker up by its full id: it refuses a closed item or a `qitem-` id that doesn't exist, and warns
  when another id names no local item that would resume the task. Typed gates and people aren't checked.
- **`rig queue relay-answer <qitemId> --attributed-to <person> --channel <where> --text "<their
  words>"`** — a person answered you somewhere else, but the question is another agent's ask
  addressed to that person: pass their exact words back to it. An ordinary question addressed to your
  own address (a conversation's return route, say) isn't relayed: record their answer by closing it with
  `OPENRIG_SESSION_NAME=<your address> rig queue update <qitemId> --state done --closure-reason no-follow-on
  --resolution '<their words>'`. A seat's permission ask there is decided with `rig seat decide-permission` instead.
  Since 0.7.27, when a person answers one of the team's questions in their own conversation, the seat
  that asked gets the answer: its work parked on that question is released, and otherwise the answer
  and the person's exact words come back to it as a new task, so it can carry on. Permission and
  pairing prompts work as before. Since 0.7.30 a relayed answer to a pairing request that a host's
  receiving agent owns decides nothing by itself: the request stays pending, the person's words reach
  that agent, and its `rig host approve` or `rig host deny` is the one decision.
  A relay is always shown as relayed, never as the person's own answer or as your decision. A structured ask needs `--question-id`, plus `--option-id` when they chose an
  option; add `--answered-at` only when you know it. A fully answered ask closes and returns to the
  agent that asked, and unanswered parts stay open. A later direct answer from the person corrects
  an identifiable question; an unplaceable reply is forwarded without changing an answer.
  Since 0.7.28, on a set of several questions, the words a person types answer one question: the
  one they pick, or else the first unanswered one, and the set closes when every question has an
  answer. Words that can't be placed under a question go back to the asker. A queue answer command
  run without a seat tells a person how to answer as themselves.
- **`rig queue overdue`** — what was claimed and never closed in time. **Defaults to the current
  rig**; ask for more if you mean more.
- **`rig queue undelivered`** — pending create-path nudge failures only. For gateway or human
  delivery, the row's transitions are the receipt ledger; `undelivered` does not answer whether a
  person received the escalation. **`overdue` and `undelivered` are the two halves of "is anything
  silently stuck", and a rig can be clean on one and rotten on the other.**
  Since 0.7.31 the stuck-work sweep routes findings for at most 200 tasks a pass, oldest first
  (`queue.stuck_sweep_max_rows_per_pass`; 0 means no cap), and reaches the rest in later passes, which
  take the tasks left over before any others. The pass still reads every task and records the overdue ones; `/healthz`
  reports a pass that left tasks over as `partial`.
- **Stall findings go to the work's owner first** (since 0.7.27). A stall finding on claimed work
  goes to its owner; if the owner doesn't answer within 30 minutes (or twice
  `queue.wake_retry_interval_seconds`, when that's longer), it moves once to the owner's
  orchestrator. A note, park, handoff or close on the task answers it. Working activity holds
  claimed work off "stalled" for at most four hours, where before it had no limit, and a seat that
  keeps reading its own queue isn't raised as stalled while it does, when OpenRig can't see its
  activity. Work sent to a seat stopped on purpose says it waits in that seat's queue (its delivery
  record starts `awaiting-pickup:`, not `unroutable:`), and recovery keeps the reason the seat was
  stopped. Since 0.7.28 a claimed task stays working while its owner prepares for managed
  compaction, up to the existing 20-minute limit, and a reminder or backlog notice no longer goes to
  a seat that runs as a plain terminal and can't act on it. If your hosts will run a mix of 0.7.27
  and 0.7.28, upgrade the host the others report to (the hub) first. Settlement across mixed
  versions isn't established in either direction: in earlier testing, an older hub with a newer
  member raised extra false stall findings for healthy work, and work completed at the member could
  still appear in progress at the hub.
- **A seat stopped at a permission prompt is waiting on the person, not stalled** (since 0.8.0). Its
  alert is titled "Waiting on the person: …"; while the prompt is open, the sweep files no stall for
  its claimed work, and time it spent at a prompt the person answered doesn't count toward a stall. A
  Claude Code permission dialog reads as a permission prompt, not a plain choice. A finding for a seat
  signed out of its provider goes to its orchestrator, else the receiving agent or operator, since the seat
  can't act on it, and its parked-work reminder waits for sign-in. Since 0.7.32 each Pi or OMP
  turn-failure episode becomes a "Turn failure at <seat>" task, with a wake, for the seat's escalation
  owner (with none, nothing is sent), and with nobody registered as a person, work left for a gone
  seat sends its sender the usual stuck-work notice.
- **`queue.wake_human_rung`** — when a seat can't be woken, the last escalation step posts to a
  person: the default person (`rig gateway default <id>`), or the only one registered. With several
  registered and no default it reads `undeliverable:no-default-person` and posts to nobody.
  `rig config set queue.wake_human_rung explicit-only` (default `always`) keeps that post
  for rows addressed to a person (an `@external` address or a registered human); the rest stop at
  `rig view show escalations`. A seat stuck at a prompt only a person can clear still reaches one,
  and an unreadable human registry keeps every row eligible for that last step; it does not
  establish that a channel can deliver. A seat held at a choice prompt that no hook
  announces (a usage-limit dialog, say) escalates once the refusal has held for one retry interval
  (`queue.wake_retry_interval_seconds`, 300 seconds by default). Choice-prompt alerts follow this
  setting and reach a person one at a time per machine; later ones wait as rows while the first
  seat stays blocked. Escalations aren't posted while the person's channel can't take them. They stay visible
  as rows with a reason and are tried again later. The configured escalation route still runs first.
  An older, unaccepted alert addressed to a person is kept on the same row and rerouted locally;
  a delivery already accepted by the gateway keeps its existing route. Findings about an undelivered
  wake-escalation notice stay visible without creating another wake escalation. Scheduling notices
  are sent by OpenRig; their member rows keep their original senders and obligations.
- **`rig queue inbox-drop` / `inbox-pending` / `inbox-absorb` / `inbox-deny`** — put something in
  front of a seat that it can *refuse*. Mail, not assignment.
- **`rig queue outbox-record` / `outbox-list`** — what you dispatched, in a record that survives
  your context. Stale requests you forgot are invisible to you and expensive to everyone else.
  A receipt reads `indeterminate`, not delivered or failed, when the text may have reached the
  seat: an unconfirmed send, or a write attempted before an error. Inspect before resending.
  A completed message (delivered, failed or indeterminate) keeps its text for 90 days by default
  (`retention.send_log_text_days`; `0` keeps it). Nothing is removed in the first 14 days after an
  install gets this setting, and the daemon log gives that date. After that the record stays, with who
  sent it, to whom, when and the outcome, and its text reads empty with `textScrubbedAt` set. To keep
  messages that matter, copy them into your seat's or project's own files before then, on each
  machine (each keeps its own send log; a message sent to another machine is in that machine's):
  `rig queue outbox-list <seat> --limit -1 --json > <seat>-messages.json`, or, once for each rig,
  `rig queue outbox-list --rig <rig> --limit -1 --json > <rig>-messages.json` for everything sent
  from or to its seats. Check the file's count, and that the bodies aren't empty. These keep their
  text: held, pending and in-flight messages (including old records from before OpenRig tracked an
  outcome, which stay pending), the queue's own notifications, and native-route requests. Upgrade steps and limits: `docs/reference/queue-erasure.md`.
- **`rig queue fallback`** — reroute a row whose destination cannot receive it, without losing it
  or rewriting its history.

## Arranging to be woken

**You cannot wake yourself.** When your turn ends you stop, and nothing you can schedule from
inside will start you again. Everything here is an arrangement made *in advance* by the version of
you that is still running.

- **`rig watchdog register`** — arm a wake for a condition that will become true after you are
  asleep, compacted or finished. For a context wall, use the exact
  `--policy context-usage-threshold` rather than a hand-rolled transcript timer. A scheduled
  reminder arrives as the authored message under an explicit scheduler identity, not as YAML
  syntax or anonymous agent input. The context watch takes `--threshold-tokens` or
  `--threshold-percent` (of the seat's context window), measured from the seat's own usage sample.
  A percent threshold doesn't fire for a Pi seat; use a token threshold there. Since 0.7.30, on
  Claude Code 2.1.336 and later, a percent threshold here and the `contextUsage.percent` filter
  (`rig ps --filter`) measure the model's full window, so when Claude's auto-compact window is
  smaller they read lower and fire later than in 0.7.29: re-check a percent threshold set earlier.
  There, `rig health`'s context-pressure finding may not reach 95% before Claude compacts on its own.
  Two more units read what the daemon observed of the watched seat's compactions, not a sample:
  `--threshold-compactions N` (its current occupant's own compactions since its launch) and
  `--threshold-floor-tokens N` (the first context reading after its latest own compaction, in absolute
  tokens; may include restore work). Neither exists unless you register it; each acts once per
  occupant, banked once its notice is delivered (a failed or held notice is tried again each scan): it sends the notice
  and, if the spec declares a `continuity_action`, runs that first. It arms again for the next
  occupant after a handover. The count is a lower bound (a report the daemon can't attribute to the seat is
  left out and named in the notice, with the event it read up to), and a runtime that doesn't report
  compactions (Codex) is unknown, never 0, and never fires. Register it from the owner's or orchestrator's
  seat: a watch the watched seat registered for itself ends at that seat's handover.
  A seat adopted or attached without a recorded OpenRig launch (never launched or handed over by OpenRig) has no launch to count
  from: the watch tells it so once per occupant and does not act (an OpenRig launch followed by an adoption counts from that launch).
  A watch registered after N is already reached fires on its first scan, registering again makes a new watch
  with no memory of the old one's notice, and `rig watchdog update` changes a watch's message and interval, not its unit or its spec.
- **`rig watchdog update <jobId>`** (`--interval-seconds`, `--message`, `--spec`) — retune a live
  job in place. It keeps the job id, so a queue row's attachment still holds; don't stop and
  re-register a job to change it. A stopped or finished job is refused, not restarted. Since 0.7.25
  the parked-owner check reminds the same owner at most once an hour by default; its job's
  `owner_min_interval_s` context sets the interval. Since 0.8.0 those reminders close by themselves
  once every task they name has ended.
- **`rig watchdog pause <jobId>` / `resume`** (`--until <when>`, or `--rig` / `--session` for every plain
  reminder that wakes those seats) — park a job without losing it; on resume it next fires one interval
  later and missed runs aren't replayed, except that a wake already marked on it wakes its owner once at the next
  pass. `--rig` doesn't match a recipient on another host (`member@rig@host`); use `--session` or the id.
- **`rig watchdog list` / `show` / `status` / `stop`** — did it fire, is it still live, did someone
  stop it (`stop` is permanent; `pause` is not). `list` defaults to active, compact, and 100; `--all --full` is the complete history.
  **Quiet skips are not recorded**, so a healthy idle job and a job that never ran look identical
  in `status` — INDETERMINATE is the honest read until `show` says otherwise. Since 0.7.27 a job
  OpenRig can't use is logged once, with its repair, not on every pass. Since 0.7.32 a token or
  percent context watch shows `bindingState: null`, because it never binds a transcript; only a byte
  watch shows `pending-binding`, then `bound`. A null there doesn't mean the watch is unarmed.
- **A recurring wake the rig itself needs belongs in its spec**, not in a role file that tells a
  seat to register its own: a rig-level `watchdogs:` list (`id`, `policy: periodic-reminder`,
  `target: pod.member`, `interval_seconds`, `message`) is registered when its target starts, kept
  as one job per rig and `id` across re-applies and restarts, stopped by `rig down`, resumed by
  `rig up`, and written back by `rig export` and bundles. Edit it in the spec: `rig watchdog
  update` refuses it, and a job you stopped by hand stays stopped. See the RigSpec reference.
- **An alarm whose message has gone stale is worse than no alarm.** When the thread it refers to
  closes, kill it or rewrite it — a successor inheriting an escalation order with no thread
  attached is worse off than one with nothing.

## Running a pipeline without relaying every step

**A workflow remembers the plan and routes the next action; agents judge the outcome.** Its
conditions, packets and waits carry decisions across returns. Inspect and revise the selected
graph when reality changes, preserving completed work and current ownership. Repeated manual
relay is a reason to inspect the available routing, not to surrender judgment to a fixed pipeline.

- **`rig workflow specs`** — what can be started here, and which are shipped versus authored by
  this rig.
- **`rig workflow validate`** — will this spec instantiate at all, before a run finds out for you. A
  step with no allowed exit that can finish it or route onward is reported as `step_cannot_finish`.
  An allowed mapped exit is valid; in a dependency graph, `handoff` can finish a sink without a next
  step. Since 0.7.14 each step with a `harness:` pin gets a `harness_pin_unchecked` warning:
  validation doesn't check pins against seats.
- **`rig workflow compile <mission>`** / **`instantiate-lifecycle`** — derive one executable graph
  from `project.yaml` → `mission.yaml` → `slice.yaml`, inspect it without writing, then start an
  eligible graph with an opaque replay key. Typed acceptance candidate, verdict, and evidence
  travel through `workflow project`; workflow completion alone is never release acceptance.
  A project-owned release profile carries required obligations across missions; explicit
  extensions/overrides preserve them. Reach for `docs/reference/project-release-profile.yaml`
  when release graphs keep being copied or losing stages. The release ceremony and post-release
  boundary remain distinct; no successor is required to finish. Agents judge the evidence.
- **`rig workflow instantiate`** — start a multi-step, multi-seat run as one governed instance with
  an entry packet that lands on a real owner. Since 0.7.24 `--operation-key <key>` records what the
  start created, so a retry recovers it instead of starting twice, and `rig workflow operation <key>`
  reads it back. `--project`, `--mission`, `--slice` and `--tags`
  (also on `run`) stamp every packet so the work shows on the slice's Queue tab; an unknown project
  creates the instance unscoped with a warning. A `preferred_targets` entry written `member@{rig}`
  addresses whichever rig the instance is bound to with `--rig`, and `--pod <name>` (also on `run`)
  fills `{pod}` in preferred targets and resolves a role with no preferred target to a seat in that
  pod of the rig (literal targets and explicit owners still win). `--title <text>` gives the run a
  short title, which its ordinary packets show in their summaries beside each step's label or id.
- **A step's `label`** — a short name a person sees in place of the step's id; display only.
  **`next_owner: same_as_previous`** (on a step or the whole spec; off by default) keeps a
  `handoff` into an ungated next step of the same role with the seat closing its own packet,
  instead of resolving the role again. Without it, resolution is unchanged. When that role has
  `preferred_targets`, a same-role handoff that would move the seat closing its own packet to
  another seat advises passing `--next-owner`. Since 0.7.27 `rig workflow project --next-owner` is
  honoured for steps that depend on others; where the step being closed has more than one successor
  without a gate, it fails with `next_owner_ambiguous` instead of ignoring the flag: exit 1 (HTTP 400) since 0.7.28,
  exit 2 in 0.7.27.
- **`rig workflow status`** — which instances need attention, with reason and next action.
  Inspect the exact exception occurrence and packet: resolved overdue work is reconciled without
  closing an overdue sibling. Registered-human fallback reports missing or ambiguous selection
  instead of inventing a recipient. Follow the state/error and `workflow show`/`trace` before retrying.
- **Exception ownership before failure:** `workflow compile` and `workflow validate`
  expose `exceptionReadiness`; `workflow show` renders it alongside existing exception
  obligations and their queue/evidence pointers. Defining an ordinary role does not select
  an exception owner. Follow `selection.source` to the owning `exception_routing.orchestrator_role`
  field; project profiles own it unless the mission explicitly overrides the graph.
  Selection, registered identity, genuine capability no-match, intended registered-human
  fallback, ambiguous human selection and unavailable reads remain distinct. An advisory
  before failure is not a requirement to keep every future role/model live. A failed read
  cannot establish no-match or silently route to a human. If human selection is needed,
  inspect `rig gateway human list --json`; when several people are registered, choose a default
  with `rig gateway default <id>`, or name one in `workspace.operator_seat_name`, which is read first.
- **`rig workflow show` / `trace`** — what this instance is, and every step, actor and exit that
  got it here. `trace --full` returns the whole trail, and `show`, `trace` and `status` print the run's
  `objective:`. **`rig workflow unregister <name>[@<version>]`** (or `--prune-missing`) removes
  registered versions; a running instance keeps the spec it started with.
- **`rig workflow revise <instance>`** — compare the bound graph with current authored
  inputs before changing a progressed run. Ordinary show and TUI inspection distinguish
  source-only edits (such as a catalog address) from executable changes. Preview names
  changed steps, incompatibilities and an exact apply command. Supported revisions preserve
  completed/live steps, receipts, required obligations and child custody. An obsolete
  dependency can be removed from unstarted work: the preview names each removed edge, each
  loosened required order and each step it makes ready, and applying projects each ready step
  once. A changed completed/live contract needs explicit reconsideration:
  restore it and revise unstarted successors. Revision does not guess a migration or replay
  accepted consequences. Exception-routing corrections can be adopted for future occurrences;
  existing exception obligations retain custody. Editing source alone does not change the
  running owner. Inspect `workflow show` after adoption and inspect each admitted queue row's
  evidence. Authoritative workflow recovery/completion clears obsolete overdue occurrences;
  an unresolved sibling stays visible. Closing a queue row alone is not semantic acceptance.
- **`rig workflow operation <key>`** — recover the committed creation/revision effect after
  a timeout or disconnected response, even if authored files have since changed. Retain the
  operation key and repeat only the identical decision. The original receipt and current
  instance are distinct; a terminal packet is not acceptance.
  Project profiles and mission extension/override define outer steps; bound slice manifests
  are not automatically nested execution. Waves are agent planning groups. The current
  plan's admission, review and integration guidance returns in lifecycle packets and their
  continuation, alongside the small revision move. Scope creation/move maintains manifest
  membership; `--depends-on` is advisory build order, while `execution.depends_on` defines
  executable prerequisites (`rig scope slice create --execution-depends-on <dot-id>` writes it).
  Since 0.7.25 `rig scope slice set` (`--owner`, `--execution-depends-on`, and their `--clear-…`
  forms) and `rig scope mission set` (`--wave <id> --slices <ids>`, or `--status <word>`) write the
  fields the execution view reads into an existing slice or mission.
- **`rig workflow continue`** — where you are in a run you have been handed. **It is read-only. It
  does not continue anything**, despite the name — `project` is the advance verb.
- **`rig workflow route`** — the owner of the current step is gone; move *that step* to a live seat
  without pretending it completed.
  Since 0.7.16, when a queue handoff closed the frontier packet, route to the same target adopts
  the queue's single handoff successor and writes nothing to the queue, and `rig workflow project`
  records the agent's exit on the closed packet without changing its queue history. In 0.7.16 a
  write-free replay needed the original `--packet`; since 0.7.17 a repeated route without it
  selects the successor it adopted and writes nothing. A canceled packet isn't treated as terminal.
- **`rig workflow resume`** — after correcting a failure, redrive its step while retaining
  completed work. A dependency branch can fail while siblings remain live. Use
  `--occurrence <failed-qitem-id>` to select that failure (required when several are
  unresolved); its obsolete exception obligation closes in the redrive transaction,
  while unresolved siblings stay visible. An identical occurrence/decision retry returns
  the existing redrive without duplicating work. `--owner <session>` sends the redrive to that seat
  instead of re-resolving the step's owner from its role.
- **A refused change to a running workflow tells someone** (since 0.8.0). When `rig workflow abort`,
  `route`, `project`, `resume` or `revise` is refused on a running workflow, OpenRig can send one urgent
  task to the seat that gets the workflow's failed steps, with why it was refused, the workflow's
  current state and a next step that state supports. If the workflow already has an open failed-step
  notice, that notice is reused instead, without the refusal's details, and no second one is sent.
  The same refusal of the same operation against the same committed state (status and version)
  reuses its notice; after the workflow's state changes, it can send a new one. When no owner can be
  resolved or the notice can't be written, nothing is sent. The command prints which of these
  happened (created, reused, owner unresolved or not recorded), so read that result rather than
  assume someone was told. A refusal that only asks you to correct your own request notifies no one.
- **`rig workflow run` / `watch` / `list`** — run to completion with an exit code you can act on,
  watch it happen, or see what exists. Since 0.7.16 `list` filters by mission, project, rig,
  workflow, slice or tag.

## Bringing things into and out of existence

**For a first useful repository change**, tell the kernel operator your goal. After install the
operator greets the person, asks the goal once and recommends one of three teams: `starter` (a
Claude Code builder and a Codex reviewer), `workshop` (a rig bundle: a lead, a builder, QA and a
reviewer) or `factory` (seven agents). It fits the team to the providers on the machine, launches
on a yes and hands the goal to the team's lead, which makes one light mission and slice for
continuing work. While explaining the choices it shows each team's graph in the shared TUI. After
a launch it gives each seat's attach command, names the dashboard as the overview and the lead as
the place to talk, and asks whether the person can see the team. **If you are the agent installing
OpenRig for someone**, show them the one-command install's `--dry-run` preview first
(`docs/reference/getting-started.md` has both forms) and run it on their yes. Then open the OpenRig
view as the handoff (`rig terminal open` above), keep the kernel running and pass the person's goal
and folder to the operator; don't build their project yourself. `rig setup` prints that handoff
even after an incomplete or dry-run result. The `rigs` skill takes an agent outside OpenRig from
install to a team doing the work. The daemon installs it for the person's own agent
(`~/.claude/skills/rigs` and `~/.agents/skills/rigs`) and refreshes it on every upgrade; a copy
added with skills.sh is left alone and never refreshed. Since 0.7.16 the skill tells the agent to
bring these prompts (a seat's permission, trust or hook-review prompt) to the person as questions
by default, and to send the key the current screen shows for their choice. Since 0.7.24 a team
Claude Code seat's own permission prompt has its own question instead (below): answer that, and
keep keys for prompts without one, such as choice menus or a Codex seat's. It tells the agent to
decide a kind of prompt only under the person's explicit instruction, and never to record its own
decision as the person's. When 0.7.16 was tested, in one Claude setup an agent still recorded
approvals it made itself as "Person approved", so those entries alone don't establish the person's
approval. Its setup path teaches an installing assistant the person stays with to keep its own
return address for the team's questions. In 0.7.16, OpenRig's own question about a
seat's prompt doesn't reach a person who isn't registered; it waits with the kernel operator, and
registering wasn't tested as a fix for this. Since 0.7.17, when the person stays in their own
conversation, the installer is instructed to hand their goal over as a task from that conversation's
address, and the kernel operator to bring a seat's prompt there as a task, with its choices verbatim,
to relay only the person's recorded words, and to offer a pane only as their choice. Nothing wakes
that conversation, so a question waits until the person returns; a prompt that changes between its
capture and the key can take the key. In 0.7.17's first trial, with Claude Code and a simulated
person, a reviewer's permission question never reached the person, the person's agent twice offered a
bare terminal attachment as a way to answer a seat's prompt, and the work didn't reach a reviewed
commit; this guidance doesn't reliably complete that journey, and a second trial wasn't run.
Since 0.7.18, `rig queue create --return-route auto` hands the goal over and gives the person's
conversation an address (`--return-route self` for a session that joined the team, or another
conversation's address). Every handoff carries the route, and when routed work is held at a seat's
prompt or waits on it, a prompt that isn't a choice dialog is sent to the route as a task. Choice
prompts, a prompt already with the gateway, and a route that can't be used (another host's, two that
disagree, or a relay that couldn't be made) keep their existing path. It arrives on the
conversation's next turn: nothing wakes an idle conversation, arrival isn't guaranteed, and a prompt
can still change between its capture and the key. In two measured Claude first-user runs the return
route was NOT MET: one agent set no route, and the other set it and finished reviewed, committed work
but read the prompt relays only after the prompts had been answered and approved later prompts beyond
the person's one-time consent. Neither run met all first-user criteria. Without `--return-route`
nothing changes. The skill also follows a task handed on to another
host with `rig queue show <id> --host <host>`.
**Since 0.7.24 the person's conversation is woken, with the `openrig` plugin installed in their own
Claude Code or Codex** (not a seat). Work handed over with its own return address
(`rig queue create --return-route auto`, or `returnRoute` on the MCP server's `rig_queue_create`)
brings the team's questions, seat prompts and results back to that conversation by themselves,
each once and with its sender. Claude Code is woken when a turn ends: the plugin's hooks keep
checking for about two hours after each turn, keyed to that `claude` process, so `/clear` keeps
its tasks and a `claude --resume` in a new process doesn't. Codex gets a message queued for its
thread once the person trusts the plugin's hooks. **In Codex, hand work over with
`rig queue create --return-route auto` in the shell:** the MCP server's `returnRoute` doesn't reach
Codex yet. VS Code, Cursor and Copilot CLI run no hooks, so "nothing wakes" above still holds
there. Since 0.7.25 Claude Code's waiter and the plugin's MCP server find `rig` on a login shell's
PATH, and the notice when `rig` isn't found says how to put its folder on PATH in the login profile:
once it's there, results return to a Claude Code conversation using the plugin by themselves. So
when such a conversation never hears its team, check that `rig`'s folder is on the login profile's
PATH before concluding OpenRig can't reach it. A Codex conversation gets its wakes, and keeps
getting them after a large backlog and over a long session. The notes' limits: a return route
doesn't guarantee a question's arrival, and delivery into a Codex conversation needs OpenRig's
plugin hooks loaded and trusted in that conversation. If something doesn't arrive, list the tasks
at the conversation's address. The stuck-work sweep doesn't report the conversation's address as
undelivered. A team seat may say work it
sent wasn't delivered when the plugin already brought it, and can send its final result to the
operator instead of the conversation.
**Since 0.7.26 the `rigs` skill walks a first user's journey in order.** Its one background wait
keeps running beside the plugin's hooks; after the person says yes, their Claude Code installs the
plugin itself, and a Codex conversation is given `codex resume <id>` to trust its hooks. The team's
lead hands work over as tasks, the operator asks through the conversation's own route, and the
team's guidance has a new task carry its own route instead of picking up another task's. Work sent
to a conversation's own address reads as `conversation`, waiting for the conversation to read it,
not "No live seat by this name". When a desktop app's conversation never hears its team, run
`rig doctor` before fixing PATH by hand: it gives the exact line for the shell profile (below).
**Since 0.7.29 the `rigs` skill's instructions offer the openrig plugin at one point, as its own
question:** once the person's answers to the operator's first questions have been passed on, in a
message with no other choice in it; after a yes, the agent ends each message with the install
command until the command's result shows or the person says not now. In Claude Code 2.1.275 or later
that's one `/plugin install openrig --marketplace <folder>` command the person types in the
conversation, with the folder taken from the `rig` they use. The same instructions tell the agent to
promise automatic replies only when the app's wait or the plugin can actually bring them, and setup
and the skill name each change OpenRig makes to Codex's shared config before Codex seats first
start. That's guidance, not a reliable offer: in 0.7.29's tests a Claude agent offered the plugin in
three of five conversations, never at that point, and a Codex agent in none of three, each run once.
Setup can still skip the offer or leave the plugin inactive; the `openrig` plugin entry below has the
limits.
**Since 0.7.27 more of the team's work keeps the person's route.** A task a seat creates without
naming a route takes the route of the work it has in progress, when that's one route, so that part's
permission prompts and result come back to the conversation; a seat's own address is never
inherited, and when a seat names itself as the route while holding the conversation's work,
`rig queue create` says so in a note. A seat that handed its routed work on in the last 60 minutes
sends its prompts to that work's route, and recovery work the stuck-work sweep files keeps the
stalled work's route. A Codex seat stopped at Codex's command approval reads as a permission prompt,
and when its work came from the conversation each new approval reaches it as its own task, though of
several that Codex queues from one parallel step, only the first does. A prompt answered in the seat's
own terminal while OpenRig is still recording it, or whose record's response
was lost, is withdrawn from the conversation by the openrig-core plugin instead of left there. A
permission ask that reaches the conversation guides the person's agent to decide an action that an
instruction they already gave clearly covers, recording their earlier words and telling them
afterwards, and to read "stop asking" for what they mean: decide routine work under their words,
offer `rig seat set-permissions` for the seat's later launches, or pause the work. When the person
answers one of the team's questions there, the seat that asked gets the answer (`rig queue
relay-answer` above). A message from a conversation's OpenRig address ends with a reply line a seat
can use, `rig queue create --destination <address> … --verify`, instead of a `rig send` that can't
reach a conversation, and a reply hint to a person also says how to ask them to decide. Since 0.7.30,
when a message from another machine ends with a reply command this machine has no route for (a
one-way pairing), only that line is replaced, with `↩ No reply route from this machine yet: …`
and the `rig host add` and `rig host doctor` setup that adds the route; the message is delivered
as before. It reads this machine's host configuration only, not whether the other machine is up,
and leaves a reply line worded by another OpenRig version as it is. Work for a
conversation that named itself as its route reads as waiting for that conversation
(`awaiting-pickup:`), not as a broken address, and the stuck-work sweep waits for the conversation's
own read instead of filing recovery work. The `rigs` skill is shorter and starts from its principles;
an agent that just added it is told to read the file (Claude Code doesn't list a skills folder made
after the session started), and `rig setup` ends with a reminder for the installing agent.
Some questions and results still fail to arrive. Delivery to the person's own conversation, a
team's questions included, still isn't guaranteed: a team seat can still send its result to another
seat instead of the conversation. A seat's permission prompt reaches no one when its work has no
route back to the person: for example, a task a seat creates while it has work in progress for two
conversations, or a prompt more than 60 minutes after the seat handed its work on. A task whose route
a seat set to its own address sends its prompts to that seat, not to the person. In 0.7.28's tests, when a
team's lead passed work to its seats with a plain `rig send`, their permission prompts reached
OpenRig's operator agent instead of the person's conversation. In the person's own
Codex conversation, the openrig plugin's hooks must be loaded and trusted. If something seems late,
list the tasks at the conversation's address and check the team's progress. Don't send the person to
`tmux attach` a seat as the way to answer its questions: the journey brings most of them to their own
conversation. A prompt that reached no one, or a Codex seat waiting at approvals (below), is still
answered in that seat's terminal.

`starter` and `factory` are built in: preview the team, inspect `rig up <team> --cwd . --plan`,
and follow `docs/reference/getting-started.md`. `first-project` is starter's old name and still
works. **`workshop` is not built in**, so `rig up workshop` does not resolve. Install it from its
pinned openrig-world link, `rig up https://github.com/mvschwarz/openrig-world/tree/<commit>/rigs/workshop
--target ~/rigs/workshop`, taking the commit from
`https://raw.githubusercontent.com/mvschwarz/openrig-registry/main/registry/workshop.yaml`; fetch it
fresh, since a web tool's cached copy can be older. The built-in shelf also holds `code-review`,
`research`, `pm`, `secrets-manager` and `kernel`. Older names are gone: `adversarial-review`,
`research-team` and `pm-team` became `code-review`, `research` and `pm` with no alias, and
`first-project-claude`, `first-project-mixed`, `conveyor`, `demo`, `implementation-pair` and
`product-team` were removed. When authoring a new team, read
`docs/reference/topology-naming.md`: name the rig for its purpose, pods for domains,
and members for their roles. Verify prerequisites (Node 22 or 24) and actual runtime readiness
before work. The starter's Codex model `gpt-6-astra` needs a Codex newer than 0.145; when a Codex
seat reports that, the operator offers to update Codex and restart that seat. Existing Herdr/cmux
terminals can present the managed team through `rig terminal open`.

**Need a small team now, without authoring YAML?** Start with `rig create`, then use `rig grow`
(including `--new-pod`) while it runs. A working topology can become a reusable spec later; you do
not have to tear one down to change it, and you rarely have to start from nothing.

- **`rig up <source>`** — make a whole rig exist and run: from a spec you wrote, a shipped starter
  by name, a bundle someone handed you, a GitHub folder link (pinned to one commit), or a stopped
  rig. `rig up` with a pod-aware spec on a stopped team's name replaces that team (the earlier one
  is archived), so check `rig ps --nodes` first. A rig name containing a dot is refused before
  launch, because tmux would rename its sessions. Launch-created `AGENTS.md` or `CLAUDE` files now show in `git status`.
  A fresh Pi seat normally keeps OpenRig's guidance in its own agent folder, and a fresh Codex
  0.164.0+ seat normally gets it as launch developer instructions, so neither adds it to the
  repository's `AGENTS.md`. The repository file is still used when the Pi folder or its `AGENTS.md`
  is a link, when a Codex config layer sets `developer_instructions` or can't be read, for a Codex
  fork or handover successor, a Codex resume in a rig without pods, or an older or unknown Codex
  version. An eligible Codex resume (a rig with pods, Codex 0.164.0 or later, no configured
  guidance, readable configuration) sends the missing blocks it can read with the resume instead;
  a block whose source is gone or can't be read is reported missing, and the seat-skills line,
  after the person's yes, still goes to `AGENTS.md` (`docs/reference/agent-startup-guide.md` has
  the rule). At
  launch, a block a person edited is kept and named (`guidance_block_edited`), not replaced.
  Since 0.7.30 the OpenRig Start block in each seat's `CLAUDE.md` or `AGENTS.md` is rewritten to a
  shorter 12-line version the next time OpenRig writes that seat's startup files, unless it keeps the
  existing block (one a person edited, say), which the launch then names in its warnings.
  `rig up <rig> --existing` puts back the OpenRig guidance blocks `rig down` removed before a
  resumed seat starts, except on that eligible Codex resume, where those readable blocks go with the resume. A seat still missing one makes the rig `partially_restored` (its node lists
  `guidanceGaps`) and `rig up` exits 1. A seat that wasn't running at the snapshot, but whose
  earlier session left a resume token, stops at `awaiting-decision` instead of starting fresh, in
  `rig up --existing` and in `rig launch` (exit 1); the message names the command that starts it
  fresh on purpose. In a pod-aware rig, a seat is rolled back as unresumable only when its runtime
  reports the conversation missing. An ordinary terminal seat relaunches fresh on restore and
  re-runs its startup actions; a seat whose current runtime differs from its snapshot's is stopped
  before launch; and a Claude seat slow to draw its screen ends `attention_required` with its pane
  kept, not failed. An `env:` block on the rig or a member in `rig.yaml` reaches every seat and
  carries into restores and handovers, and `rig up <spec> --env KEY=VALUE` adds one for a single
  launch; the values aren't secret (they're stored and exported). **New seats don't inherit the
  tmux server's global environment** (`terminal.inherit_tmux_environment`, default false), so a
  value set with `tmux set-environment -g` no longer reaches them. A new seat starts from the
  daemon's values for the names in tmux's `update-environment`, a fixed set (`LANG`, `LC_*`, `TZ`,
  `TMPDIR`, `XDG_*`, `CLAUDE_CONFIG_DIR`), the launch environment (`PATH`, `HOME`, `USER`,
  `CODEX_HOME`, `OPENRIG_*` and the allowlisted provider auth variables) and its own `env`. Put an
  account or key in the seat's `env` or `rig up --env`, or set the key to true. Running seats are
  untouched, and `rig setup` warns when it sees a custom tmux configuration. Since 0.7.26 this
  default scoped launch no longer passes a seat the daemon's Slack tokens or its notification
  target, or the host bearer variables named by a readable, parseable `hosts.yaml`. Opting into
  `terminal.inherit_tmux_environment` skips that scoped environment, so credential variables already
  held by tmux can still reach a seat. If a seat runs cross-host `rig` commands on a bearer variable
  it got from the daemon, point that host's `hosts.yaml` entry at a `bearer_file` the process sending
  the command can read, before upgrading. Don't put the token itself in the seat's `env:`: spec
  values travel with exports and bundles.
  On Homebrew, since 0.7.30, the commands OpenRig writes for seats and hooks (in Claude Code settings
  and the activity endpoint file) name Node by its `opt` link (`<prefix>/opt/<formula>/bin/node`)
  when that link points at the same Node, so they keep working after Node is upgraded; seats already
  running keep their old commands until they're launched again.
  `rig config set terminal.tmux_server isolated` (default `inherit`) keeps managed seats on their own tmux server,
  out of the person's `tmux ls`; it's read at daemon start, and `rig terminal attach '<session>'` reaches a seat. It
  selects only the tmux server: home, credentials, filesystem and network stay shared.
  **`rig up <spec> --name <rig>`** runs one spec as another rig under that name; the rig keeps the
  name for `--existing`, snapshots and restore, and the spec file isn't changed. Since 0.7.26 a
  member's `cwd` in a rig spec or bundle can name a registered project
  (`cwd: "${project:demo}/services/api"`).
- **`launch_wrapper`** on a local Claude Code, Pi or Codex member is an argv prefix whose launcher
  prepares the environment and execs the agent; a wrapped seat never starts unwrapped. It hasn't
  run with zsh or with a real installed Claude. Since 0.7.29 `rig seat set-launch-wrapper <seat>
  --argv-file <path> --reason <text>` sets an existing seat's wrapper for its next launch without
  editing the spec (`--clear` removes it; the file is a JSON array of argument strings). It hasn't
  been run with a real wrapper at launch, so try it on a test seat first.
- **A person can work with the team from their own Claude Code or Codex** through the `openrig`
  plugin, shipped beside openrig-core (its README in the installed package has the install
  steps): hand it work, follow it, answer the team's questions in their own words, and read the
  result. VS Code, Copilot CLI and Cursor load it with no seat: give the app its own
  `rig mcp serve --front-door` server with `OPENRIG_SESSION_NAME` set and turn the plugin's off.
  A skill-only edition for Claude's plugin directory, in `plugins/claude-directory/`, follows
  handed-on work and keeps its reply route. The plugin needs Claude Code 2.1.119 or later: on
  earlier versions, with its OpenRig seat setting blank, the agent has no OpenRig tools. Since
  0.7.16 OpenRig's MCP instructions tell the assistant to list the team and ask which assistant a
  person means when more than one could be. Copilot CLI installs the plugin from the repository's main branch.
  Since 0.7.25 a conversation whose MCP entry names no seat answers its team's questions as the
  address its own request was issued, so answer such a question in that conversation, not as
  yourself; one whose entry names a seat still hears its own questions. A chat app on
  `rig mcp serve --front-door` checks the team every turn and says what a scheduled check needs;
  there's still no push wake for plain chat. Since 0.7.27 the front door's instructions fit in the
  4,096 characters Claude Code shows a model, with the check for waiting items first, and before a
  person agrees to a Claude Desktop scheduled check their agent mentions that Desktop turns on phone
  notifications for scheduled tasks by default. In Claude Desktop's plain chat, the agent may still
  not mention a team question that's waiting: in one 0.7.26 test a question pending for about five
  minutes went unmentioned in the reply to the person's next, unrelated message, though OpenRig's MCP
  server tells the agent to list its open items at the start of every turn. Whether Desktop's chat
  passes those instructions to the model isn't known yet, so there, ask the agent to list its open
  tasks. Since 0.7.27, in Claude Code, the openrig plugin reads Claude Desktop's MCP settings once, on
  a chat's first prompt; when Desktop also runs an OpenRig server, it tells the agent that the team's
  questions about work handed over through that server don't come back into the chat by themselves,
  and that work handed over with the plugin's own tools does bring them back. In the person's own
  Codex conversation, the plugin's chat wake recovers after a Codex server restart on the person's
  next message, with no sign of recovery on screen before it; its helpers can briefly overlap, so a
  task can rarely be submitted twice, and helpers left from 0.7.26 can overlap with new ones through
  the upgrade. Setup may skip the optional chat-plugin offer, or leave the plugin installed but
  inactive in the person's conversation: if it isn't active, the agent needs to check for the team's
  replies itself. In a Codex conversation 0.7.28's setup didn't make the offer in testing, and
  without an active plugin the team's questions reach the person only while their agent is working
  on a turn: nothing wakes the conversation between turns, so a later question waits for the
  person's next message. Since 0.7.28 the daemon records its own `rig` as `rigCommand` in
  `activity-endpoint.json` at every start and the plugin tries it last, so an app started outside a
  terminal, such as Claude Desktop's Code tab, can find an OpenRig that's on no PATH. The app and
  the daemon need the same `OPENRIG_HOME`, and the daemon must have started since the upgrade. If
  the plugin still says it found no `rig`, check those two, then find the OpenRig already installed (for
  example, `command -v rig` in a terminal where `rig` works; `npm prefix -g` can name a different
  install), then set `OPENRIG_RIG_BIN` to that file's full path in the environment the app starts
  with (for Claude Code, the `env` block in `~/.claude/settings.json`). Don't install another copy
  because the app can't find it: the plugin's `npm install -g` notice is for a machine without
  OpenRig. In Claude Desktop's Code tab, the plugin's MCP connection can stay unavailable after the
  app restarts or a new session opens; check that the plugin's tools are available before expecting
  tasks and replies to come in.
- **A Claude member can bring its own setup** in the rig spec: `agent_file`,
  `append_system_prompt_file`, `plugin_dirs` and `advisor` (an Advisor model). They're copied into
  that seat's own storage, never the project, so one seat in a shared repository can have its own
  persona, prompt or plugins. A bundle's before-install view lists them. `plugin_channels`
  (`plugin:<name>@<marketplace>` entries) registers that seat alone for those plugins' channel
  notifications, through Claude's `--channels`. `claude_mcp: none` on a Claude member starts it with no MCP
  servers, plugin servers included, on fresh, resume and fork launches.
  `claude_remote_control: true|false` turns Claude Code's Remote Control on or off for that seat
  alone, through its launch settings; left out, your Claude settings decide.
- **A new Claude member can name a prepared subscription token** with
  `claude_token: {label: name, file: /abs/token}` beside its `env.CLAUDE_CONFIG_DIR`; the seat stores
  the file reference and reads it at launch. A missing/unreadable token gives the existing fallback
  notice, and the seat starts on its stored login or a token the daemon gives every seat. That token
  reads as token auth in `/status` too, so the notice, not `/status`, says whether the file applied.
  Claude doesn't report which account a token belongs to, so the label is yours.
- **`rig community-harness list`**: list installed community-harness presets and declared limits
  (not tested by OpenRig). A preset can declare how its app reports the conversation each launch
  made (`launch_result`), reopens one on resume (`resume`) or lets OpenRig name it
  (`names_conversation`); without those it stays launch-only. A conversation
  that's gone reads `missing`, never quietly replaced. A preset's `first_input: true` hands the
  harness its first startup text through a private file named by `OPENRIG_FIRST_INPUT`; since 0.7.27
  that first input carries every startup text file, up to 100 KiB counted in UTF-8 bytes with
  OpenRig's own identity text included, and a file that would pass that, and every file after it,
  is left out whole with a warning, even the first. Examples for
  Cursor, Hermes and OpenClaw are in `docs/reference/community-harness-examples/`; OpenClaw's local
  and Gateway-client examples each resume a named conversation. A preset can declare `runner: true`
  (with `launch_result: true`) so activity follows its runner reports, recorded per launch. A runner seat's
  permission requests reach a person: the default person, or one chosen with `rig seat set-permissions-to <seat>
  --to <person> --reason "…"` (`--clear` returns to the default; `--deny` opts the seat in to refusal). When no one
  can be asked, the request is permitted with the agent's own allow option, and a person's no is never a grant.
  Each permit OpenRig decides by default is recorded once, as a stream item from the seat that wakes no one:
  `rig stream list --tag runner-permission-permit`. A person's reply in other words chooses nothing; the read
  result carries it whole as `said`, for the runner to pass to the agent as an ordinary prompt, never as the answer.
  The installed package's `daemon/docs/reference/community-harness-examples/dsh/` is an example runner, and
  `node "$(npm root -g)/@openrig/cli/daemon/docs/reference/runner-conformance/check-runner.mjs" --runner '<command with {agent}>' --name <harness>` checks a
  runner with no daemon, model, credentials or network.
  Since 0.7.25 a preset can declare its own `activity_hooks`, so its hooks decide its activity and
  attention; a fresh handover to a `first_input` preset passes its restore packet as the first input
  (not yet run with Hermes itself, and a very large packet isn't measured, so check the successor's
  pane); Hermes takes its first startup turn through a query file; and a community seat's fresh
  launch finds its harness past a newer session that lost it. A community seat whose agent exited to
  its shell refuses a send. Once its startup is over and OpenRig's identity check has seen the shell, `rig ps --nodes`
  and `rig seat status` say `agent not verified` (a community seat never reads `exited`: that proof is for the built-in
  runtimes). While the check can't yet prove the runner gone, its lifecycle still reads `run`; once it proves the runner's
  bare shell, it reads `attention_required`. `rig capture` shows the pane.
  `passes_model: true` sends the declared model as `OPENRIG_MODEL`; it does not establish the
  effective model. Cursor and Hermes examples leave model passing off pending native qualification.
  `docs/reference/community-harness-presets.md` is the contract: what a community harness gets from
  OpenRig and what it doesn't (no turn-cancel verb; permission requests reach OpenRig only from a runner preset), how to write
  one, and how promotion is judged. Whether processes a harness starts outside its pane survive
  isn't exercised. An OpenClaw seat whose last local turn was refused reads as needing attention
  (`OPENCLAW_TURN_NOT_RECOVERED`): OpenRig doesn't recover that turn, and a send submits a new one,
  so capture the pane first; for an unattended seat use the Gateway preset, within what it declares.
  A Hermes gateway runs per Hermes home, so one per seat with the example launcher; its preset
  doesn't declare `resume`.
  A harness can declare `protocol: pi-rpc`, a preset can carry a launch wrapper, and a seat can
  switch between Pi and another runtime.
  Since 0.7.28 a RigSpec member can set `runtime: omp-tui` for an Oh My Pi seat you watch and steer
  in OMP's own screen. It's new and hasn't been tested with OMP itself, so try it on a test rig
  first. `rig seat status` for an existing `runtime: omp` seat shows OMP's own approval modes
  (`always-ask`, `yolo`) instead of `floor`, `full_bypass` or `acceptEdits`, with what the seat may
  do unchanged, and a spec `effort` reaches OMP as `--thinking` at that level, which 0.7.27 didn't
  send. Pi, OMP and Pi-protocol seats run the runtime the daemon checked.
- **`rig down`** — stop a rig's seats and take it out of the running set. It ends the agents'
  sessions and any work in progress; don't run it on a live team unless the person asked. Since
  0.7.24 it lets each agent exit through its own shutdown first, so its SessionEnd hooks run, and
  names each agent stopped without its own shutdown or whose exit wasn't confirmed; `rig down --force` closes the terminals at
  once and skips that, so don't use it as the normal fast stop. In
  human mode it first prints one line with each agent's last known activity, or “unknown”: a
  best-effort snapshot, not a record of what was interrupted. With `--host`, a remote teardown
  that reports errors exits 2. For a community harness seat it prints `Pane stopped: <seat>`
  (`paneOnly` in `--json`): the harness's own processes may keep running after its pane. Once no
  live seat uses a working folder, it takes back what OpenRig added there: its guidance blocks, and
  a Claude folder's status line, activity hooks and context collector. It keeps and lists an
  edited skills-line block, edited team skill files, and settings or a collector that don't match
  what OpenRig wrote or that another seat shares by a link. Any other guidance block someone
  edited is kept and listed too.
  Since 0.7.28 managed Claude launches put OpenRig's activity hooks and context collection in each
  launch's own settings, not the project's `.claude/settings.local.json`, and a later launch removes
  the entries earlier launches wrote there once no running session may still read that file. The
  context collector moves from `<project>/.openrig/context-collector.cjs` to OpenRig's own state
  folder: update a status-line wrapper of your own that calls the old path.
  Since 0.7.30 a managed Claude launch that keeps your own configured status line, and so doesn't
  add the context collector, says so in its warnings and points to the wrapper in
  `docs/reference/claude-status-line.md` for a status line that doesn't already collect OpenRig's
  samples.
  Since 0.7.31 Claude Code context samples are filed under the seat's name. After an upgrade the daemon
  refreshes the collector a seat's status line runs the first time it checks that seat's context; the
  seat's old file then stops updating, and `rig ps --nodes` reads the new one once the status line runs.
  **Since 0.7.12 it stops only a tmux session that carries the seat's own `OPENRIG_NODE_ID`**, on the
  server and session it read. A seat whose session OpenRig didn't start (adopted, bound, reconciled, or
  joined with `rig attach --self` inside tmux) is released as `rig unclaim` does, whatever marker it carries: its session
  keeps running as its owner's, and `rig down` names it (`Released, not stopped`; `released` in `--json`).
  A seat joined as an external CLI (outside tmux) keeps its claim on `rig down`.
  A later `rig down` or `rig down --delete` leaves that seat's guidance and Claude settings alone until tmux
  shows its session is gone. Any other unmarked, mismarked or replaced terminal is left running, and
  `rig down` exits 2 naming it and the manual way to stop it; if one is yours, look at it and stop it
  yourself, then run `rig down` again.
  To pause a rig's automatic delivery for maintenance without stopping anything, since 0.7.17
  `POST /api/rigs/<rigId>/delivery-drain` holds its queue wakes, watchdog delivery and stuck-sweep
  findings until an explicit END (`/delivery-drain/end`); direct sends and native starts aren't held
  (`docs/reference/daemon-http-clients.md`).
- **`rig launch <rig> [seat]`** — one seat is down; start just that one, without disturbing the
  rest. It takes the rig's name or ID; a name shared by more than one active rig stops and lists their IDs. Add `--plan` to preview it first, locally or with `--host`; a plan is never sent to a
  daemon older than 0.5.9, which would ignore it and launch. A seat whose agent exited to a shell in
  its kept pane reads `attention_required` (exit 1), not already running: resume it, or
  `rig seat launch <session> --fresh --stop`. Since 0.7.16 a launch isn't refused because another
  seat in the rig is paused or being typed in, and it takes a seat's session name, including an
  adopted seat's raw tmux name; ambiguous names aren't launched, and the other unambiguous
  selections are handled normally. Since 0.7.25 a Codex seat stopped at Codex's "Hooks need review"
  menu reads as needing input in `rig ps`, `rig seat status` and activity, and its alert gives the
  command to attach to its terminal: attach and decide it, since nothing is approved for you. A
  resumed Claude seat waiting for sign-in reads as needing sign-in, not as a failed resume, and a
  failed Claude resume suggests updating Claude Code before a fresh start. Since 0.7.29 a launch
  whose typed launch command the pane's shell never ran says so, quotes the pane's last lines and
  names `rig capture <session>`.
  **Since 0.7.30 a relaunch follows the seat's current conversation.** A fresh launch
  (`rig seat launch --fresh`) and a handover each take a restore snapshot, so a seat stopped and
  launched again before the next periodic snapshot comes back in its latest conversation, not the one
  it replaced (on Codex, even when that snapshot was taken before Codex reported the new
  conversation's id). And for a seat in a pod, `rig launch <rig> <seat>` without `--snapshot-id` resumes the seat's
  current conversation even when the snapshot it uses names an older one: its result names the one
  it followed (`followedCurrentSession`, beside `sourceSessionId` and `resultSessionId`) and warns
  that "the selected snapshot predates this seat's current conversation". When the current
  conversation's id isn't recorded, the launch stops for a decision (`awaiting-decision`) instead of
  resuming the older one; a seat that never had a conversation starts as before. `--plan` doesn't
  name the conversation and `rig ps` can forecast a different one, so read the launch's result and
  warning afterwards. A seat with no pod (a flat node) is different: its plain launch doesn't go through restore, so it
  selects no snapshot, follows no conversation and returns no `followedCurrentSession`; `--snapshot-id` is what restores
  it. The exception for a whole-rig restore or `--snapshot-id` is under `rig restore` below.
  One case isn't followed: after `/clear` in a Claude Code seat in a pod, if the seat stops before an automatic
  snapshot saves its new conversation, `rig launch <rig> <seat>` can resume the older conversation without warning.
  A newer manual `rig snapshot` doesn't override an older automatic one on a plain launch: name a manual snapshot that
  recorded the new conversation with `--snapshot-id <id>`. `rig down` attempts an automatic snapshot before stopping
  the rig, but still stops it if the snapshot fails.
  Since 0.8.0 `rig launch <rig> <seat> --snapshot-id <id> --keep-model <model>` brings one seat back on the model its
  original process ran, for that launch only; its saved model is unchanged. Since 0.7.32 a seat stopped before it ever
  started, whose runtime finds no conversation to resume, starts fresh with its saved startup context and says so.
  Without saved startup context, or with its required startup files missing, it isn't started fresh: the
  missing conversation stays that restore's failure, and the restore says why. A forked conversation that
  a restore can't reopen fails that restore instead of quietly starting fresh.
- **`keep_alive: true`** (rig spec member, or an AgentSpec's `lifecycle.keep_alive`; off by default)
  — the daemon relaunches that seat through the same one-seat launch when it falls while the daemon
  runs, and leaves it down after `rig seat stop` or `rig down`, which record the stop before stopping
  anything. A daemon stop changes no seat's desired state. Since 0.7.29 a seat stopped before its
  first start stays down too: restore, `rig up`, `rig start` and `keep_alive` leave it down until
  `rig launch <rig> <seat>`, and `rig seat stop` on a never-started seat records the stop instead of
  returning `no_session`. Since 0.7.32 an agent that exits to its shell, including after `/exit`,
  counts as a fall and is relaunched: stop such a seat with `rig seat stop`. Each fall gets 2 attempts, counted durably;
  when they run out the seat reads `attention_required` (`keepAliveIncident` in
  `rig ps --nodes --json --full`) until you start it with `rig launch`. Not for seats attached from
  outside (`docs/reference/rig-spec.md`, "Keep a seat running").
- **`cold_start: true`** (rig spec member, or a pod default that a member's own value overrides; off
  by default) — queued work for that seat, while it has no live runner, launches just that seat
  through the same one-seat launch, resuming its conversation when a resume token exists. It acts
  only in a running rig, where another seat is live, and never revives a deliberate stop
  (`rig seat stop`, `rig down`, a removal), a failed start or a seat no longer in the spec
  (`docs/reference/rig-spec.md`, "Queue-driven cold start").
- **`pool:` on a member** (runs since 0.7.27; `docs/reference/seat-pools.md`) — the pool moves
  waiting work to free pool agents, adds agents named `<member>-s<n>` and stops idle ones, as its
  block says, once a minute. **A `pool` block that did nothing before starts at the first 0.7.27
  daemon start**, so it can move work or add agents before anyone stops it; rigs without one don't
  change. To keep a pool off, stop its job: `rig watchdog list` shows each `seat-pool` job, and
  `rig watchdog stop <job-id>` stops it. A stopped job stays stopped across launches, re-applies and
  daemon starts, and can't be turned back on from the CLI. A pool agent still starting when you ran
  `rig down` is stopped once it's up, `rig up` waits for the pool's calls still in flight after a
  `rig down`, and a `rig up --existing` of the rig the daemon starts by itself joins the start-up
  restore that kept a drained pool agent down. Limits: after an uncertain stop `rig up` can be refused
  with `rig_not_stopped`: run `rig down`, then `rig up` again.
  A pool is meant to get its room back when a live agent's session ends outside the pool (it exited,
  or someone killed it). That has been measured in one case: in a pool of one, with a scripted test
  agent and no open work, its session killed from outside, the room came back and a replacement took
  the next task within four minutes. A real model agent, larger pools and other ways a session ends
  haven't been measured. `cooldown_s` paces an agent that keeps exiting after a successful start, but
  nothing limits how many agents the pool creates for it over time. Since 0.7.29, after a restore, a
  pool agent the pool drained is shown as kept down, with its reason, by restore's check, preview and
  status, by `rig start`'s summary and in the TUI's rig and host views. That was checked on one test
  team for each case, including a rig whose pool agents were all drained; the TUI's local-host table
  and the web view's restore button haven't been checked. `rig ps --nodes` lists them, though not as
  drained.
- **Idle stop** (since 0.7.25; daemon settings, off by default) — `policies.seat_scale.enabled`,
  with the rigs listed in `policies.seat_scale.opt_in_rigs`, lets the daemon stop a provably idle
  seat to free its memory. `policies.seat_scale.observe` is on by default: until it's turned off, an
  opted-in rig only logs `would-reap-observe` and stops nothing. Since 0.7.26 an open "Team seats
  and edges recorded" notice no longer holds a seat's idle timer.
- **`rig seat launch <seat> --fresh --reason <why>`** — deliberately create a blank occupant for
  exactly one existing seat. It uses no resume, fork, rebuild, snapshot, or restore packet;
  siblings and durable work stay put, and unmanaged ambiguity refuses. With `--stop`, a seat with a
  still-live older session is refused before anything is stopped; `--plan` previews it. A pane
  left holding only a shell after a failed start is replaced without `--stop`. Since 0.7.31 `--recap` types a short
  recap of the seat's earlier session (its last few exchanges, read from its record) as the new session's last startup
  input; it stays a fresh session. `--plan` says whether a recap is available, and the result's `recap` says what was
  seen of the send (`consumed`, `accepted`, `unconfirmed` or `none`), never that the agent read it. A resume that falls
  back to a fresh start sends one the same way. `GET /api/rigs/<rigId>/nodes/<logicalId>/native-sessions` lists the
  seat's earlier conversations, newest first, and how each began and ended.
- **A new seat's first startup message is OpenRig's identity context, not a task.** A seat with
  nothing else to start with (no role file, no restore, no obligations) is asked to run
  `rig whoami --json`, reply with its identity and readiness, and wait for an assignment.
  Repository history and tool descriptions aren't assignments. Since 0.7.24, when OpenRig records a
  new team's seats and edges, each agent that started gets one notice to run `rig whoami` again. It
  says it's information, with nothing to claim, write or follow up: don't take it as work. The
  stuck-work sweep doesn't chase it, and refocus sets it aside. Since 0.7.25 it waits in the
  agent's queue without waking it or reaching its terminal, and `rig ps`, the seat pool and the
  parked-owner check don't count it as work; after an upgrade from 0.7.24 a seat may get it once
  more. Since 0.7.26 a new Claude Code seat that runs Claude's activity hooks counts its startup
  prompt as sent only when Claude reports taking it; otherwise it presses Enter again only while the
  exact prompt is still staged, or says the submission is unverified. A new Claude Code seat without
  those hooks can occasionally show ready before its startup prompt is submitted: if work doesn't
  start, open the seat's terminal and submit the staged prompt.
- **`rig seat restart <seat> --keep-conversation --reason <why>`** — restart one Codex seat, or since
  0.7.29 one Claude Code seat (see the Claude Code paragraph below), in its own pane on the same
  conversation. A Codex seat starts again on whatever account its Codex home now holds; it doesn't
  switch accounts itself. For a Codex seat it refuses with nothing stopped unless the seat is one
  OpenRig launched, in a single pane, with a conversation it can prove and unchanged running
  settings. `--plan` runs every check and stops nothing; `--verify --expect-account
  <account>` reports `moved` only when a tool turn has completed in the same conversation since
  the restart and Codex's status names that account. Since 0.7.32, `--rig <rig>` (repeatable) or
  `--all-rigs` with `--keep-conversation` plans an in-place restart of every Claude Code seat, and
  `--apply <digest> --reason <text>` runs exactly that plan, one seat at a time.
  An adopted seat (one OpenRig didn't launch) refuses with `claimed_session`. "A conversation it
  can prove" means the stored conversation matches the one the running Codex's command line names
  (or, when it names none, the only one Codex has logged since it started); OpenRig can't tell
  which conversation Codex is on now. If the conversation was changed inside the running Codex,
  the restart may refuse or resume the earlier one, so look at the pane (`rig capture <seat>`) first.
  Since 0.7.15, when it refuses a recoverable seat whose tmux session is gone (`session_not_live`),
  it names the way back: `rig launch '<rig>' '<node>'` (add `--plan` to preview). Since 0.7.25 it
  no longer refuses because OpenRig's own guidance changed; the restarted seat then runs without
  OpenRig's startup guidance, and the plan says so.
  On a Claude Code seat, the same command picks up the Claude version the seat's installation
  selects now (after Claude updated itself, say), on the same conversation in the same pane. Every
  run shows its plan first. The plan keeps three versions apart: the running one (recorded at this
  Claude's launch, else unknown), the target, and, after the run, the one the replacement's launch
  recorded. With nothing to change it stops nothing (`--restart-anyway` overrides that). An
  unknown version restarts. It keeps the running options, config directory, folder and a custom
  wrapper's choice of Claude, and doesn't install updates. It doesn't choose an account: the relaunch
  uses the seat's current auth reference, which the plan names. `--verify` re-reads
  the replacement and its conversation. See "Restarting a Claude Code seat in place" in the RigSpec
  reference. With `--rig <rig>` (or `--all-rigs`) and no seat, it plans a rig's Claude Code seats
  together. Applying the plan's digest restarts them one at a time, idle ones only with
  `--wait-for-idle`. The plan leaves out the seat running the command, so applying it doesn't
  restart that seat; restart it on its own with
  `rig seat restart <seat> --keep-conversation --reason <text>`. See
  "Restarting a rig's Claude Code seats in place".
  Since 0.7.32 a restart that started but recorded no result doesn't block the next one by itself;
  it's reported as `staleRestart`. `restart_in_progress` still refuses while a restart of that seat runs in
  this daemon, or when another restart ran while this request waited, even one that has finished: read
  `lastRestart` in the `--plan` result before deciding to restart again.
- **`rig add`** / **`rig expand`** — graft one more member, or a whole new pod, onto a rig that is
  already running. `rig add`, `rig grow` and `rig remove` take the rig's name or ID; a name two active rigs share is refused
  with `rig_ambiguous` and the candidates. `rig grow --new-pod` and `rig expand` are one ingress; choose by input shape.
  Since 0.7.31 a Claude seat added to a rig with an assigned Claude account starts on that account (if it
  hasn't been removed with `rig provider account remove`), unless the member names its own `claude_token` or an absolute `CLAUDE_CONFIG_DIR` (see `rig provider assign`).
- **`rig edge add <rig> <from> <to> --kind <kind>`** / **`rig edge remove <rig> <edge-id>`** —
  change one edge on a running rig, such as a replaced seat's, instead of taking the rig down.
  `--plan` shows the change without writing, and a `delegates_to` change says when it moves who
  work routes to.
- **A rig's name works wherever these verbs name a rig.** `archive`, `unarchive`, `release`, `shrink`,
  `expand`, `snapshot` (and `snapshot list`), `export`, `restore --rig` and `restore status --rig`
  take its name, as `launch`, `add`, `grow` and `remove` do, and so do the MCP tools `rig_down`,
  `rig_snapshot_create`, `rig_snapshot_list`, `rig_restore`, `rig_rig_nodes`, `rig_add` and
  `rig_bind`. A name two rigs share returns `rig_ambiguous` with the candidates. Don't look the id
  up first. `rig seat history --rig` is different: it takes the rig's id.
- **`rig remove`** / **`rig shrink`** — take a seat, or an entire pod, out of a running topology.
  If it holds active work, pass `--fallback <live-seat>` to reroute before mutation; without a
  valid fallback the command refuses rather than strand the rows.
- **`rig fork`** — take an existing shape and make a variant of it, rather than authoring a new one
  from nothing. Cheaper than it sounds, and the usual right answer when you want *almost* this.
  Since 0.7.27 a fork carries the source seat's effort, advisor, launch wrapper, process limits and
  environment, and for Claude its MCP and status-line settings. It refuses, exiting 1, when it can't
  read the source seat's own launch settings, and names a process limit it couldn't carry.
- **`rig archive` / `unarchive`** — get a finished rig out of your default view without losing
  anything about it.
- **`rig attach`** — you are an agent or shell running *outside* any rig: put **yourself** under
  management, so you have an identity, an address and routing.
- **`rig discover` → `rig bind`** — something live that OpenRig found but does not manage; wire it
  to a node. **`rig adopt`** does the whole thing at once: create the structure and bind the
  running sessions into it. Since 0.7.16 an attached or adopted Claude seat can capture its current
  conversation's resume token from process metadata when it has no seat-named status-line file;
  restore still relaunches an adopted seat under a derived session name.
- **`rig reconcile-session`** — you resumed a seat by hand and the daemon still shows it down; make
  the system see the live process **without launching anything**. A running seat that refuses every
  send because its tmux pane was never recorded (one launched by an older OpenRig) takes
  `rig reconcile-session <seat> --repair-missing-pane --no-launch`: it fills only the missing pane,
  keeps the session and resume token, and never adopts. Plain reconcile adopts: a new session row
  (any running row for the seat is superseded); it re-captures the resume token if it can, and
  conversation continuity stays unverified. Both refuse while typing protection is on.
- **`rig unclaim` / `rig release`** — stop managing one adopted session, or all of them,
  **without killing the process or the agent inside it**. Handing something back to its human is a
  first-class move, not an abandonment. `rig down` releases an adopted session the same way and never
  ends it; to stop one, end its process and its tmux session yourself (closing only the viewing window
  detaches it). Since 0.7.13 a fresh
  `rig launch` after `rig unclaim` ended the server's last session reopens the server (a released
  session that's still running blocks it, as before).

> **Two words that mean different things at different altitudes.** `unclaim` and `release` each
> exist both here — *stop managing a live session* — and in the queue — *put a work row back down*.
> Same verb, very different blast radius. Check which altitude you are at before running either.

## When something is broken

**Being able to recover is a capability, not a contingency**, and most of this surface exists
because someone lost work once.

When your user says OpenRig isn't working, start with **`rig context get help`**: the one help guide for the installed
version, from checking the environment to a useful report to the OpenRig team.

- **`rig seat history --rig <id> --node-id <id>`** — which recorded Claude or Codex conversations this exact node
  could resume, read-only (`--json`; check one reference with `--snapshot-id` and `--history-session-id` together).
  The IDs are `rigId` in `rig ps --nodes --json` and `identity.nodeId` in `rig whoami --session <seat> --json`.
  A client can then ask the daemon's startup review for that node to resume
  the history the person reviewed; it rechecks the choice and refuses rather than substitute another
  conversation or start fresh.
- **`rig start`** — the box rebooted and everything is gone: bring the whole topology back in one
  move, rather than hand-restoring rig by rig. Selected-rig recovery now demands positive runtime
  evidence and refuses stale identity by name rather than substituting an occupant. Since 0.7.24 a
  seat with neither saved startup context nor a resume token waits for a decision
  (`awaitingDecision`) while the rest of its rig resumes, instead of the whole rig being left out. `--last`
  leaves down a rig you stopped on purpose (`rig down` or `rig seat stop`) and prints how to bring
  it back (`rig start --rigs <rig>`, or `rig up '<name>' --existing`). It also names each rig it
  leaves out because the daemon has nothing to restore it from, with the daemon's reason (`leftOut`
  in `--json`: `rigId`, `rigName`, `code`, `message`, `blockers`, and `neverLaunched` when none of
  its seats has ever run). Left-out rigs don't change the exit code, so read them before saying
  nothing was left behind. `--concurrency <n>` keeps up to n restore requests outstanding (default
  1), and `--fresh <logical-id>@<rig>` starts the named seats with a fresh conversation instead of
  resuming them. For one rig, `rig up <rig> --existing --timeout <seconds>` sets how long the CLI
  waits for the whole restore (default 120); a timeout doesn't cancel it, so check `rig ps` first.
- **`rig daemon start` / `stop` / `status` / `logs`** — startup reserves the local instance and
  verifies its own child on required listeners. Inspect a retained reservation before retrying.
  Stop distinguishes process/listener exit from a clean asynchronous drain: inspect the matching
  `daemon-shutdown.json` and log when completion is incomplete or unverified. No target is a
  distinct no-op, and a timeout never proves down. Use command help for exact limits and recovery.
  Since 0.7.30 a stop with a terminal view open closes those views normally and finishes its cleanup
  instead of running out of time. A stop whose terminal cleanup fails reports `failed`, not a clean
  stop: later steps still run, but no clean mark is written, so the release notes' upgrade commands
  stop before the backup.
  Since 0.7.29 the daemon's own entry point answers `--help` and `--version` without starting, and
  warns about other arguments, and the daemon no longer requests a plugin download when it starts;
  local plugin copies and skill installs are unchanged.
  Since 0.7.24, with the daemon stopped, twenty more commands given `--json` print a JSON error on
  stdout instead of plain text on stderr, and still exit 1. Staged launch files, Claude's restore
  packets and the CLI's compile cache live under `$OPENRIG_HOME/run`, not the system temp folder;
  old packets aren't swept. Since 0.7.26 a `--json` command whose request to the daemon fails prints
  one coded error, `{"ok":false,"error":{…}}`, that says which failure it was. When the daemon is
  already known to be stopped, `rig ps --json` prints that error on stdout, where it printed nothing;
  most other commands print the reason on stderr and exit 1. Since 0.7.30 the attached `-ojson` (as
  in `rig queue list -ojson`) reports errors as JSON, as `-o json` does.
  Since 0.7.26, if `rig daemon start` ran out of its readiness wait while the daemon was still
  starting, the next `rig daemon start` finishes that start instead of refusing. `rig crash-cart`
  keeps a live or uncertain start reading unverified, and `rig daemon status` agrees with it after a
  start a reboot interrupted. Since 0.7.27 a daemon that systemd or launchd runs directly, rather
  than through `rig daemon start`, records itself, so `rig daemon stop`, `rig status` and
  `rig crash-cart` see it, and on a held port it exits 69 before opening its database;
  `docs/reference/getting-started.md` gives a sample unit and agent. Stop and start such a daemon
  through its manager, so a `Restart=always` or `KeepAlive` setting doesn't start the old daemon again
  (the release notes' "Before you upgrade" gives the steps). The unit and a `rig daemon start` beside
  it still can't share the port: run one or the other. Under launchd, a start that exits 69 on a held
  port is tried again after the job's throttle interval. `rig daemon start` and `rig daemon status`
  say which bearer checks the running daemon started with, and `rig status`, `rig daemon start` and
  `rig terminal` say to read a waiting seat with `rig capture` and, when its ask is in your queue,
  answer it with `rig seat decide-permission`.
  Since 0.7.30 `rig daemon status` also shows the addresses the daemon listens on, warns when a listener
  is on a public address (or on `0.0.0.0` or `::` on a machine with a public address) and gives the fix,
  and warns when a listener outside loopback and the tailnet has no operator or terminal bearer check.
  Its `Version:` line says which OpenRig the running daemon is, beside the installed one (`rig --version`); when
  the daemon is older it says how to finish the upgrade, and a daemon that reports no version reads unknown.
  `rig status --json` carries both as `version`.
  Since 0.7.15 start gives the child it started a 180-second readiness budget, with a progress
  line about every 20 s: let it finish rather than starting again. Synchronous work can run past
  the budget, and it isn't a cure for a slow start. `rig config set daemon.start_readiness_wait_seconds <seconds>`
  (whole seconds, or `OPENRIG_DAEMON_START_READINESS_WAIT_SECONDS`) sets that budget for later starts.
  When the daemon stalls, read `$OPENRIG_HOME/logs/slow-operations.jsonl` before guessing: it names
  slow synchronous steps by site, since 0.7.15 including three queue sites and three selected steps
  of an ordinary nodes read (`nodes.inventory.build`, `nodes.inventory.activity_sync`,
  `nodes.inventory.terminal_work`). These nodes records are written after a slow call completes; a
  missing record doesn't rule out unfinished work or work outside those steps.
  The log rotates past 1 MiB and keeps 3 rotated files by default; to keep more history, set
  `rig config set daemon.slow_operations_max_bytes <bytes>` and `rig config set daemon.slow_operations_backups <1-1000>`
  and restart the daemon. Disk use is about (backups + 1) x max_bytes, and how long that covers depends on traffic.
  Starting the daemon with `OPENRIG_MUTATION_TRACE=1` in its environment (off by default; no
  `rig config` key) also records state-changing requests to its main port there: the method,
  path, the status it prepared and the session header the caller sent, not proof anything changed.
  A daemon that can't bind its port writes one line,
  `OPENRIG_LISTEN_FAILED <errno> <host:port> <guidance>`, and exits 69 without recording a stop:
  find what holds the port before starting again, or use `rig daemon start --port <free-port>`.
  On Linux, when the daemon runs as a systemd user service, the seats' tmux server starts in its
  own user scope, so stopping or restarting the daemon's unit keeps the seats; otherwise it starts
  as before, with one log line giving the reason.
  Startup brings back a kernel that this start found down (what a reboot leaves). A kernel that
  was already down before this start stays down: `rig start` and `rig daemon start
  --wait-for-kernel` say so, and `rig up kernel --existing` brings it back.
  `/healthz` reports the daemon's effective UID as `euid`, beside `pid`. Since 0.7.30 it also lists
  `listeners`, and `eventLoop.recent` covers the last ten minutes of the event loop, so a stall that
  has already ended still shows: how much of the window was observed, the longest finished gap
  (`maxGapMs`) and utilization, where `null` means not measured, never zero. `rig daemon status` and
  `rig status` don't show it, so read `/healthz` itself. `/healthz`, `/api/info`, `/api/ps/resources`
  and `GET /api/hosts` answer without a bearer token, as the daemon's other read routes do, and on a
  daemon with no terminal bearer configured (the loopback default) any program that can reach it can
  open terminals on the machines it's paired with over HTTP, using the credential it holds for them:
  keep the daemon on loopback or a private network. Running several OpenRig
  homes on one machine on purpose: `rig config set daemon.db_conflict stop` refuses a start whose
  database another live daemon already holds (the default, `warn`, only warns), and
  `rig daemon start --allow-db-conflict` allows one deliberate start. A start still in progress reads
  `Daemon starting: launch reserved by pid N since T; not listening yet` in `rig daemon status`, not stopped.
  A start reservation left from an earlier boot, or one whose recorded launcher and child are both
  gone in the same pid namespace, is archived by the next start. One that `rig daemon stop` retained
  after a shutdown it couldn't verify stays until someone inspects the shutdown receipt and daemon.log
  and archives it, as the stop and start errors say; otherwise don't clear it by hand.
- **`rig config set daemon.seat_poll_interval_ms <1000-2000>`** slows how often the daemon reads each seat's
  activity (default 1000), trading activity freshness for daemon CPU on a large fleet. The running daemon applies a
  saved change within about a second, and `rig ps --resources` shows the cadence in use. Near 2000, a slow tmux read
  can let a working Codex seat briefly read idle.
- **`rig config set daemon.identity_poll_interval_ms <5000-30000>`** slows the seat identity sweep (default 5000),
  which checks that each seat's pane still runs its agent. The running daemon applies a saved change within about a
  second. A longer interval can delay noticing a stopped seat or a changed pane process, updating its identity verdict and
  revoking its activity grants, and a seat `rig up` just launched answers expected-identity sends with
  `expected_identity_unavailable` until a sweep verifies it. The value caps the cadence of sweep attempts (the first
  scheduled one comes one interval after daemon start), not how stale a verdict can get: a sweep still reading skips
  the ticks that come due, and a change seen after a sweep began waits for a later one, so verification or revocation
  can take longer than one interval.
- **A busy daemon isn't a down one.** The CLI refuses only when the daemon is confirmed down
  (stopped, stale, a refused probe), its probe is blocked, or it's a sibling home; a busy daemon
  gets the real request. A write that then times out says its outcome is **unknown**: check its
  effect before any retry, and don't restart the daemon because it didn't answer. `rig up` and
  `rig start` no longer start a second daemon over a busy one. Since 0.7.26 native runners' receipt
  reads use an index, so the daemon keeps answering other requests while runners read them; a large
  backlog of receipts for running runners can still hold it for several seconds when it first
  arrives. The watchdog and parked-owner passes, and the reads of many Codex homes, let other requests
  run in between; queue reads that need only a row's existence or state skip the waiting work, and
  the stuck-work sweep loads the people registry once per pass. `rig queue list` and
  `rig queue show` are faster again: most of 0.7.25's slowdown is gone, though some reads are still
  slightly slower than on 0.7.24. Since 0.7.27 `rig ps` looks up each seat's address once per read,
  and each lookup is cheaper; the start-up and daily retention sweep archives in short steps, so the
  daemon answers other requests while it runs; a queue event refreshes only the waits blocked on its
  own task; runners redial the daemon with a growing, randomised delay, and the daemon sends a
  keepalive on their idle streams (a runner of your own should skip the `: keepalive` comment lines,
  as the runner contract says); and the context collector leaves an identical copy of its script
  alone instead of rewriting it on every check. So when someone asks whether 0.7.26 or 0.7.27 fixes
  a slow daemon, say what changed, not that every stall is gone. Since 0.7.29 those archive steps are
  paced, so a daemon draining a large backlog answers quick reads sooner, and draining takes longer:
  a large backlog can continue on later daily sweeps. The change's own comparison, on a daemon
  started over a large test history while archiving ran, measured median health checks falling from
  about 35 ms to about 8 ms and `rig ps` from about 155 ms to about 95 ms, with no clear gain under a
  tight CPU limit. That measured the change, not this release's build, and it isn't a cure for every
  stall.
  **Since 0.7.28 the CLI retries by itself:** a request that can't have reached the daemon, such as
  a connection refused while it restarts, and a read whose network route to the daemon was
  unreachable (`EHOSTUNREACH`, `ENETUNREACH`). It makes up to 6 attempts including the first, each
  after a random wait between zero and a limit that starts at 1 second and doubles up to 30 seconds,
  always inside the call's own time limit, and stops when that runs out. A write that may have
  reached the daemon isn't sent again, so a timed-out write is still yours to check before you
  resend it, and a command that finds no daemon when it starts still says the daemon isn't running.
  Don't wrap `rig` reads in an immediate retry of your own during a restart.
  `rig config set transport.retry_enabled false` (or `OPENRIG_TRANSPORT_RETRY_ENABLED=false`) turns
  it off, and `transport.retry_base_ms`, `retry_cap_ms` and `retry_attempts` set the rest. The CLI
  also reads its config file on every daemon request now: a file that isn't valid JSON fails every
  command that calls the daemon, even while it runs
  (`Config file at <path> is malformed. Fix the JSON or reset with: rig config reset`), and so does
  the removed `context.packsRoot` in the file (CLI key `context.packs_root`) or
  `OPENRIG_CONTEXT_PACKS_ROOT` in the environment. Fix the JSON, or run `rig config reset`, which
  deletes the file so its settings return to their defaults. Rename `context.packsRoot` to
  `context.root` by editing the file, since `rig config set` reads the file first and refuses, and
  rename the variable to `OPENRIG_CONTEXT_ROOT`: `rig config reset` doesn't unset an environment
  variable. Regular database checkpoints run on a worker thread; the main thread still checkpoints
  when the write-ahead log reaches its size cap or the worker is unavailable, and a daemon whose disk
  another process saturates can still pause, since each write still waits on the disk. Every SQLite
  call of 250 ms or more is recorded in the slow-operations log by its kind of call, without SQL text
  or values. Several background checks read less, and `rig send`, `rig queue list` and
  `rig queue show` load less at start. Asked whether 0.7.28 fixes a slow daemon, say what changed,
  not that it's faster.
- **`rig doctor`** — is the *installation* wired up correctly, or are you chasing a bug that is
  really a broken install. It checks Claude and Codex installs, and a login or configured provider
  credential, the way setup does. Since 0.7.27 it checks only the runtimes chosen with
  `rig setup --providers`; with no choice recorded it skips a runtime that isn't installed when the
  other one is, so it can exit 0 on a machine with one runtime, and a version check that fails for
  another reason says `version check failed`. On Windows it still reads a runtime that isn't installed
  as a failed version check unless the recorded choice leaves that runtime out: record it with
  `rig setup --providers`. A pass is not "ready": local credential availability is not proof that a provider accepts
  the credential or that an agent can work. `rig setup` and `rig doctor` also check that tmux
  can capture a pane, on a throwaway server (`tmux_capture`); no tmux version is refused. When the
  configured port's daemon belongs to another OS user (by `/healthz`'s `euid`), doctor warns and names the fix:
  `rig config set daemon.port <free-port>`, then `rig daemon start`. Nothing is stopped or refused.
  Since 0.7.26 it checks whether `rig` can be found the way apps started outside a terminal find it
  (a desktop app, for one) and gives the exact line to add to the shell profile; `rig setup` lists
  that warning at its end. Run it before hand-fixing a desktop app's PATH.
  Since 0.7.30 its `daemon_exposure` check warns when the daemon listens on a public address, says what
  the bearer token doesn't cover, and names the fix (`rig config reset daemon.host` and unset
  `OPENRIG_BIND_HOST` where the daemon starts, then restart: either one left set keeps the public bind).
  **`rig preflight`** asks whether this machine can run OpenRig at all.
- **Bare `rig`** — the same TUI for first setup, daemon-down startup and ordinary work.
  After a successful daemon read it opens the ordinary work views, even when no rig is running;
  press **S** for Startup. Slow or unverified detection does not mean stopped.
  A late observation never takes navigation away after you have chosen another route.
  **?** Help, **w** Skip and **L** Local reading remain usable during slow probes or loading,
  and when the daemon is down or unverified. Local reading shows selected disk intent with
  provenance and read errors; it does not substitute for live queue, execution or topology data.
  A registered remote host stays in the topology tree on every tab, and drilling in lists its rigs
  over HTTP; an SSH host stays listed, but its rigs can't be read there. Since 0.7.17, with
  `rig config set ui.topology_remote_seats true` (off by default), a remote rig's TABLE tab reads its
  seats, read-only.
  These reading controls do not start a daemon or resume seats; skipping an already accepted
  operation does not cancel it.
  In startup, Enter starts only the selected daemon; then choose rigs and individual seats,
  with kernel recommended first. Previously occupied seats default to their authoritative conversation.
  Missing history, ambiguous identity and unavailable authentication have distinct explanations;
  a fresh conversation requires a separate named confirmation. Declining launches nothing.
  **o** opens the existing native terminal here to handle its prompts; detach to return.
  If a fresh start paused before context delivery, **c** finishes that same occupant’s context.
  **r** refreshes actual state and **d** expands diagnostics. **S** returns to startup from work.
  Ordinary views keep the navigator usable through page/rig changes and slow or failed reads.
  Topology offers rig selection first, then loads that rig before unrelated fleet details.
  While a new page loads, useful prior content can remain under its original scope label with
  no action targets. First visits retain navigation and local loading/error feedback.
  During refresh or failure, previously loaded content in the same scope stays useful, with its last
  successful read time and Retry. A failed Feed source retains its contribution while healthy
  sources update; confirmed denial, empty results or removals clear affected content. Late responses cannot
  replace another page or project's data, and surviving selection and scroll stay in place.
- **`rig crash-cart`** — the read-only daemon verdict and saved-state discovery used by that UI.
  An unavailable runtime, unauthorized endpoint or unreadable state is not an empty instance.
- **`rig snapshot`** — take a restore point **before** the risky thing. A plain launch or `rig up` ranks the
  newest automatic snapshot above it even when yours is newer, so restore from it by naming it
  (`rig launch <rig> <seat> --snapshot-id <id>`). `snapshot list` shows what
  you actually have and how old the newest is; `--intended-seats` records the topology roster the
  later restore must judge rather than treating every historical node as current.
- **`rig restore`** — put a rig back to a snapshot. **`rig restore-check` first**: what would
  actually come back, and for everything that would not, which check fails and what the fix is.
  Use `rig launch ... --snapshot-id <id>` when selection must be exact, and `rig restore status
  <attempt> --rig <rig>` for the derived intended-set receipt after an asynchronous restore.
  restore-check's per-seat `seat.<s>.queue-file` check is now `seat.<s>.queue-store`.
  Since 0.7.15, for an eligible seat in a rig with pods that it starts in its own pane, restore
  tries the saved conversation when the seat has a resume token but no saved startup context, and
  records the `startup_context` gap; a successful resume reads `partially_restored`, and a missing
  conversation or failed start keeps its own status. restore-check reads that seat yellow. Both warn when a snapshot's named Codex profile was cleared
  from the current seat. On 0.7.16 a rig could still read `fully_restored` past a seat restore didn't start
  or one left attached; since 0.7.17 such a rig reads `partially_restored` and restore names the
  skipped seat, though restore-check's recovery plan still counts seats restore leaves alone. In
  0.7.17 a seat left as a bare shell still counted as running in `rig ps`; since 0.7.18 it doesn't,
  and a seat with a delegation parent or escalation destination gets that owner one queue item per
  restore, listing its shells, each cause and the next step (others stay in the result's `unrouted`
  list). Since
  0.7.18 `rig up --existing --cwd` honors `--cwd`, each restored seat's checkpoint is its own file
  (`.rigged-checkpoint-<session>-<digest>.md`; the seat isn't told where it is, and a written file
  isn't proof it was read), and restore and restore-check name agents that share a recorded
  conversation, leaving the choice to you. Since 0.7.17 one banked original
  conversation can be resumed through the daemon's opt-in `/api/startup/<rigId>/nodes/<nodeId>/original`
  route; a result it can't prove stays partial, and it never substitutes a fresh conversation
  (`docs/reference/daemon-http-clients.md`). Since 0.7.29 restore starts a detached
  community-harness seat with its saved harness, and a launch with no runtime adapter rolls back
  instead of leaving a bare shell. Since 0.7.30, if a fresh launch or handover couldn't take its
  snapshot (its result says so), then until the next snapshot a whole-rig restore or a launch with
  `--snapshot-id` can still resume the conversation it replaced; `rig launch <rig> <seat>` follows the
  current one (above). Snapshots taken at an event are kept by kind, as periodic ones are: since
  0.7.32 fresh-launch, handover and runtime- or provider-switch snapshots, and since 0.8.0 the ones
  taken at startup or a first start and the undo point each restore takes first. Each kind keeps the
  newest 10 per rig, plus the newest one a restore can use, and older ones are removed at that rig's
  next capture of the kind, so an older snapshot you mean to restore from can age out.
- **`rig restore-packet write` / `read` / `validate`** — a seat is about to die or must move
  runtimes; capture what it knows into a portable artifact instead of losing it with the process.
  Since 0.8.0 `write` refuses an unknown `--target-runtime` (exit 2) before it reads the transcript;
  it takes `claude-code` (the default) or `codex`.
- **Upgrading is agent-led** — load the shipped `openrig-upgrade` skill for the bounded inspect,
  backup, plugin-refresh, and 0.5.9 instance-migration helpers. The migration is an
  Agent-Operated Workflow: inspect, take one bounded reversible action, verify its effect, and
  continue from the receipt. There is no `rig upgrade` verb, and `rig down` is not part of a
  continuity-preserving upgrade. After an upgrade, `rig context get reference/whats-new.md` says
  what behaves differently for an agent; the skill's last step reads it and tells the person.
  Startup keeps a copy of every OpenRig plugin or skill file it replaces: before the refresh writes
  the new copies, it saves each replaced file under `$OPENRIG_HOME/backups/managed-refresh/` and
  logs `preserved previous contents of <file> at <copy> before managed refresh`, whether or not you
  edited it (about 22 copies on the first start after a stock upgrade, so a copy doesn't mean
  anything was changed). An edit you made isn't lost: reapply it from the copy.
- **A seat's `compaction_strategy` is declared, not improvised at the wall.** Pair a threshold-
  managed seat with the `context-usage-threshold` watchdog above so continuity is arranged while
  the seat can still act.
- **`rig handover <seat>`** — replace the **occupant** of a seat while the seat, its name, its
  edges and its inbound work stay exactly where they are. **`rig seat handover` uses the same
  effectful handover path.** Both forms perform the operation by default; pass `--dry-run`
  to plan without changing the seat. Check the selected source and continuity evidence first. A
  seat can be handed over again into its own pane, so a seat left half-handed-over recovers by
  running the handover again. Since 0.7.24 the retiring agent exits through its own shutdown, so its
  SessionEnd hooks run. A handover whose successor was launched but not ready says it may be
  running: look at the pane before retrying. A handover cleans up the retiring occupant's own claims
  and jobs. A Claude seat started through a `#!` wrapper that runs Claude without
  `exec`, or through the installer's `~/.local/bin/claude` symlink, rebuilds with `--source
  rebuild`; a failed rebuild leaves the resume target on the earlier conversation, so rebuild again
  rather than relaunching it fresh. Since 0.7.16, when a Claude seat's handover failed but its
  successor is running, `rig seat handover <seat> --recover --reason "<why>"` adopts it instead of
  leaving the seat with its retiring occupant: it proves the successor from the failed attempt's
  record and records the conversation it holds now (or, with a warning, the one its launch named).
  Recovery from a real failed handover wasn't checked when 0.7.16 was tested. Since 0.7.18 it
  accepts a successor that is the only pane of its session's current window, as the launch does.
  Since 0.7.28 a Claude fork handover reports complete only once Claude shows its prompt, and fails,
  keeping the earlier binding, when the source conversation is missing, where it reported success.
  An in-place handover removes environment keys you removed from the seat, names the new occupant in
  the seat's tmux session, and keeps its warnings when it fails after the respawn, and a rebuilt
  seat's briefing labels a restore packet that's older than its recap. A seat declared
  `restore_policy: relaunch_fresh` stays fresh. An in-place Codex restart relaunches as the seat's
  current occupant and keeps Codex's working directory, and stops before signalling anything when
  Codex's relative `-C` folder can't be resolved.
- **`rig seat clear-attention` / `set-resume-token`** — clear a stale attention flag, or repair a
  lost resume handle so restore works next time.
- **`rig seat continue <seat>`** — a launch stopped on Claude's bypass-permissions consent dialog.
  After the person accepts it in the pane, this delivers the pending startup text into the same
  conversation without relaunching; `rig up` and `rig bundle install` name it when startup pauses.
  Since 0.7.16 the `rigs` skill tells a person's agent to run the `rig seat continue <seat>` that
  `rig ps --nodes` shows once the person has answered a prompt the seat stopped at while starting.
  It also delivers a Codex fork's pending startup context once, after the forked conversation's
  ID is verified.
  Managed Codex launches turn off Codex's startup update check, so no update notice stops them;
  updating Codex is the operator's job.
  Managed Codex seats run tool commands in a non-login shell, so plain `rig` works however OpenRig
  was installed (with a Codex that supports `allow_login_shell`); setup that lives only in login or
  rc files, and shell functions and aliases, may be missing there. `rig config set
  launch.codex_login_shell true` defers to Codex's own setting at each seat's next launch.
- **`rig seat set-model` / `stop` / `clean`** — persist the model for later managed resumes, stop
  exactly one live seat (ending its session and any work in progress), or clear a dead seat's
  stale binding. A stop is recorded, so the rig doesn't read `degraded` for that seat, and a rig
  whose seats were all stopped this way reads `stopped`. When the topology is right and only
  the occupant is wrong, use these seat lifecycle verbs or `rig handover`, not a rig down/up cycle.
  Effective-model detection follows the identity-verified current occupant, not a retained
  predecessor; a `<synthetic>` transcript record is skipped, so a PENDING model check is not a
  divergence.
- **`rig seat set-cwd <seat> --cwd <absolute-path> --reason <text>`** — save an existing seat's
  launch directory, audited, for its next fresh launch or rebuild handover. Its node, address, queue
  and history stay intact. Optional `--expected-node-id <id>` and `--expected-cwd <absolute-path>`
  refuse with `cwd_baseline_changed` before creating the folder or saving anything if the seat was
  recreated or moved since inspection (an older daemon ignores them). It creates the folder (on the daemon's host) and writes nothing else there: launch writes the
  startup files, as today. Its preflight policy refuses, naming the paths, when the new directory
  holds an edited, unrecorded-and-different or doubly sourced copy that launch would place. The
  running process keeps its directory: adopt the new one with `rig seat launch <seat> --fresh
  --stop --reason <text>` or a rebuild handover, promptly (background work, such as a Claude seat's
  managed compaction, can use the saved directory before then; that's guidance, not a guard), and
  before any `rig down`/`rig up` or fork handover. In-place Codex restart isn't adoption. `rig seat status` shows the
  saved `launch_cwd`. Old-directory files are left. Since 0.7.26 a Pi seat moved this way resumes
  the same conversation in its new folder.
  Since 0.7.28 every launched Claude Code and Codex seat gets `OPENRIG_SEAT_LAUNCH_DIR`, the folder
  that launch used. Since 0.7.29 the seat's tmux session keeps its latest launch's
  `OPENRIG_SEAT_LAUNCH_DIR`, `OPENRIG_SEAT_PROJECT_DIR` and `OPENRIG_NODE`, so new panes stop
  inheriting an earlier launch's folder.
- **`rig seat set-startup-text <seat>`** (since 0.7.26) — show, preview and change one seat's saved
  startup text without relaunching it.
- **`rig seat set-env <seat> KEY=VALUE --reason <text>`** (since 0.8.0; `--unset <name>` removes one)
  — save one seat's own launch environment, audited, for its next launch, restore or handover; the
  running process keeps what it started with, and nothing restarts. The values sit on the seat's
  launch command line, where local processes can read them, so never save a secret this way.
- **`rig seat set-runtime <seat> --runtime <runtime> --reason <text>`** — move a live seat to
  another runtime (`codex`, `claude-code`, `pi`, or since 0.7.24 an installed community harness from
  `rig community-harness list`, and back), successor first. A community harness's conversation is
  recorded so a later resume can reopen it, and the seat's handover keeps its harness. `--dry-run` shows the target's settings, what is cleared
  and the costs. Since 0.7.30, moving to Claude Code with a permission mode, `--dry-run` also checks
  that the installed Claude Code offers that mode (it runs `claude --help`) and names a blocker when
  it doesn't or can't verify it; the real switch checks again before it launches. Whether it reads
  every shipped Claude Code's help correctly isn't established. The successor
  starts beside the current occupant, reads a handover (the seat's
  recap, its open rows, the predecessor's screen) and confirms with `--confirm <switch-id> --note
  <text>`; only then does the seat move, keeping its address, edges, rows and claims. Without a
  confirmation within `--confirm-timeout` (180 seconds by default) nothing changes, and `--recover`
  finishes an interrupted switch. It starts a new conversation and isn't written back to the team
  file. A message sent during a switch is held and must be sent again, and Claude launch additions
  such as an agent file aren't applied to the switched seat. It was tested with stubs, not real
  accounts, before 0.7.2. Since 0.7.16, after a host reboot or tmux server restart, a switch still
  before commit settles as `abandoned` at daemon start or on `--recover` once its deadline has
  passed, its staging session is gone and no observed pane shows the successor; sends then go
  through again. Since 0.8.0, when a Claude Code successor (including one an account move starts) stops at a
  permission prompt that OpenRig records as a native permission question with a readable answer-by time
  that hasn't passed, the question goes where the seat's own prompts go, and the
  switch waits for the answer until an hour after it started; `set-runtime` returns at once and says
  where the question went, and the seat's messages and queue wakes are held meanwhile. Without such a
  recorded question, a prompt on the successor's screen doesn't extend anything: the switch keeps its
  normal confirmation window (180 seconds by default). A Codex successor's prompts aren't carried yet. An account move within one runtime keeps the seat's model
  and effort.
- **`rig seat runtime-home <seat>`** / **`rig seat record-runtime-home <seat> --home <abs>
  --expect-occupant <gen> --expect-original <id> --expect-revision <n> --reason <text>`** (since
  0.7.16) — see which runtime home (Claude Code's config directory or a Codex home) the seat's next
  launch uses, and record the one its existing conversation lives under, with no successor,
  relaunch or manual database edit. Recording sets the home used by the seat's next launch; a later
  explicit home change is retained, and restoring a selected conversation shows and applies the
  home selected for that original. A stale expectation returns
  `runtime_home_conflict` and applies nothing. The result says whether the home and the original
  conversation are found there, and reports the running process as unverified.
- **Per-seat choices since 0.7.18, all opt-in:** `rig seat set-input-route <seat> --route native
  --reason <text>` gives a seat with a capable live runner native input instead of terminal typing
  (typed stays the default; a native seat's work isn't cancelled when a permission is withdrawn).
  To cancel one turn a seat's runner is running,
  `rig seat cancel <seat> --run-id <id> --native-turn-id <id> --request-id <id>` (the first two
  from `rig seat status`) withdraws its pending permissions and cancels that turn. It returns a
  named outcome (an acknowledgement isn't proof the turn ended), and repeating the same
  `--request-id` reads the saved result.
  On Linux/systemd hosts, `process_limits: { tasks_max: N }` on a member requests a cap on the tasks
  its own processes may hold, and `{ memory_max: <size> }` (bytes, or a number with `K`, `M`, `G` or
  `T`) a cap on their memory (`docs/reference/rig-spec.md`): a fresh start whose limit isn't seen to
  take effect is refused, a recovery that can't apply it may try without the limit (with a warning),
  and an uncertain start is reported and not retried. An export names a stored limit it can't read.
- **`rig seat set-permissions <seat> --mode <mode> --reason <text>`** — select one seat's native
  permission mode for its future managed launches; it relaunches nothing, and `inherit` clears the
  selection. `rig seat status` reports the selection, but a status read does not prove the
  running process enforces it. `--rules <file>` (JSON allow and deny lists) instead gives one Claude
  seat its own tool rules, audited, from its next managed launch or resume, even in a shared folder;
  `claude_permissions: { allow: [...], deny: [...] }` on the member declares them. They're native tool
  rules, not OS isolation, an allow list doesn't withdraw broader inherited grants, and member denies
  aren't claimed to hold in bypass mode. Since 0.7.26 a Claude seat's rules can include `ask` beside
  `allow` and `deny`, kept on every kind of launch; a relaunch that keeps the conversation sends the
  seat's recorded rules, and a rule you cleared stays cleared. An older OpenRig refuses to launch a
  seat whose rules include `ask`, so record that seat's rules without `ask` before downgrading.
  `--auto-mode <file>` (JSON `autoMode` block: `environment`,
  `allow`, `soft_deny`, `hard_deny`, `classifyAllShell`) gives one Claude seat its own auto mode classifier
  settings, added to user and managed settings; `--clear-auto-mode` clears it, and `claude_auto_mode` on
  the member declares it. Without `"$defaults"`, a list may replace Claude's built-in entries for that
  section, unless another scope (user or managed settings) keeps `"$defaults"` there; OpenRig warns
  but doesn't add it, and `claude auto-mode config` shows the effective lists. `--denied-mcp-servers <names...>` lists MCP
  server names for one Claude seat, such as `"claude.ai Slack"`, and OpenRig passes these names to
  Claude Code as `deniedMcpServers`; `--clear-denied-mcp-servers` clears the list, and
  `claude_denied_mcp_servers` on the member declares it. `--codex-permissions <file>` gives one Codex seat its own
  sandbox and approval settings (`sandbox`, `approval`, and for `workspace-write` also
  `network_access`, `writable_roots`, `exclude_tmpdir_env_var` and `exclude_slash_tmp`), passed as
  flags on every managed launch, resume, restore and handover; `codex_permissions` on the member
  declares them, and `--codex-profile <name|inherit>` sets an existing seat's Codex profile. One
  choice per seat replaces the other. That Codex enforces them wasn't proven natively, and an older
  OpenRig keeps them unread. Since 0.7.16 `codex_permissions` also has an opt-in filesystem form
  (native read, write and deny rules for that seat's own invocation), carried through managed launch,
  resume, restore and rebuild: a concrete conflict in the seat's effective Codex configuration stops
  the launch and names a remedy, an unreadable one reports "policy not verified", and the resume
  command `rig ps` shows carries its flags. When 0.7.16 was tested, enforcement wasn't checked with a
  real Codex seat, and neither were a manual resume with that command nor two seats keeping their
  policies apart. A client can save a seat's permissions, policy, model or effort against
  the node id it showed; if that node is gone, a same-named replacement isn't chosen
  (`docs/reference/seat-node-targeting.md`).
- **`rig seat set-effort <seat> --effort <level> --reason <text>`** (or `--clear`) — save one seat's
  reasoning effort for its next launch, restore, handover or in-place Codex restart without
  touching its spec or its peers; nothing restarts. **`rig seat effort <seat>`** reports what was
  requested, what's saved, what the running process was launched with and what the session
  recorded (NOT VERIFIED until the seat takes a turn). It works for Pi seats too, sent as `--thinking`.
- **`rig seat set-typing-guard <seat> --mode <mode> --reason <text>`** — choose how much automatic
  input reaches a seat, for example while a person works in its terminal: `off` (ordinary
  delivery), `draft-aware` (retained at once when the input box is busy or unreadable),
  `sends-only` (deliberate sends from people and agents type; OpenRig's own notices are held),
  `openrig-urgent` (OpenRig's own messages and anything marked urgent type), `urgent-only` (only
  urgent messages type), `queue-only` (for a seat a person types in: deliberate sends type, never
  over a draft; OpenRig's notices never type, and a watchdog reminder arrives as a cold queue row or
  a note on the parked row it's about) or `hold` (no automatic input; one held notice per wake
  instead of re-nudges). `--enabled true|false` remains compatible: true selects hold, false selects off.
  Known limit: in `draft-aware`, a multi-line message to a Claude seat can stay unsubmitted when the
  paste changes Claude's footer hint, and later sends wait behind it; check the seat's composer.
  Since 0.7.15 `draft-aware` re-checks right before an automatic paste and holds after recent
  client activity or when tmux can't be read; typing after that last check still isn't seen. On 0.7.16,
  with Claude Code's full-width auto-update-failure footer on screen, an empty `draft-aware` seat
  could hold an ordinary send; since 0.7.17 an empty box under Claude Code 2.1.322 or 2.1.323's wide
  paste hint and auto-update failure reads as empty and the send goes once (checked with Claude
  Code 2.1.322 and 2.1.323 in a test run), while another wording still holds
  (`rig seat held-messages` shows it). On OpenRig 0.7.15, with Codex 0.167.1
  and 0.167.2, a send to a busy `draft-aware` seat could be pasted without Enter, neither delivered
  nor held, with its text left in the input. Since OpenRig 0.7.16, OpenRig reads Codex's "tab to
  queue" hint row, so a send to a busy Codex seat with an empty input
  is delivered once, and a person's draft under that hint is still held. That's shown by the
  change's own tests; it wasn't checked with the real programs when 0.7.16 was tested. A draft typed while a
  conditional Enter's own checks wait makes the guard refuse with `draft_input_changed`; text typed
  after its input read can still be submitted with OpenRig's text. Since 0.7.26 a draft-aware Claude
  seat submits managed compaction requests instead of leaving them pasted.
  `rig seat status` shows the requested/effective mode; wait for pending activation to finish.
  **`rig seat held-messages`** lists what was retained and **`rig seat retire-held-message`**
  retires one; changing mode does not replay old held messages. A seat that starts, or a successor
  that takes it over, with held messages is told how many and how to read them; nothing is replayed. Draft-aware returns the exact
  refusal and original ID immediately; callers decide further action, with no daemon retry timer.
- **`rig seat set-terminal-policy <seat> --preset no-peer-interventions|help-within-instructions|full-control
  --reason <text>`** — choose how far OpenRig and peers may act on a seat: `--helper <addresses…>`
  names helpers covered by the instruction, `--rig-default` sets the rig's choice for seats added
  later, and exceptions take `allow` or `deny` (`--peer-compaction`, `--self-model`,
  `--openrig-model` and the like; model covers effort too). So a seat can keep its saved model while
  still allowing managed compaction. Managed compaction and saved model or effort changes are
  checked, and a denial reads `terminal_policy_refused`; other interventions are guidance only. It
  changes no native permissions or typing-guard level. `rig seat status` shows it.
- **`rig seat move-work <source> --to <destination>`** (since 0.7.32) — move a seat's open queue items
  to another seat on the same daemon, another rig included, instead of handing each one off. Since
  0.8.0 the source seat's eligible watchdog jobs move with them (seat-pool jobs stay).
- **`rig seat set-wake-window <seat> --seconds <1-20>`** (since 0.7.32) — routine rows sent to an idle
  seat within that window share one wake; urgent rows don't wait. Off by default.
- **`rig compaction-packets preview --limit <n>`** (since 0.7.32) — count, per session, the older
  automatic Claude restore packets a per-session limit would remove (`--json` lists them).
  `apply --limit <n>` works the selection out again from the packets there at that moment and checks
  each one again before removing it, so it can differ from an earlier preview. Nothing is removed
  unless you run `apply`.
- **`rig compact-plan`** → **`rig compact`** — who is near the context wall, then act on it.
  **Ordering matters: running `compact` without the plan is guessing which seat needed it.**
  Since 0.7.30 the plan shows how much room the automatic compaction threshold leaves before Claude
  compacts on its own (`thresholdRoom` in `--json`) and names seats where it may be too small. On Claude
  Code 2.1.336 and later the threshold is a percent of Claude's auto-compact window; on a 200K window the
  default 80% leaves about 7,000 tokens. On those versions the context figure is a share of the full
  window, with Claude's own compaction figure beside it, which managed compaction uses.
  `docs/reference/claude-status-line.md` ("Where to set the managed compaction threshold") says
  what to set: about 60 or lower on a 200K window (an inferred figure), or raise Claude's
  `autoCompactWindow` to compact later.
  Since 0.7.18 `rig compact <pi-seat>` requests Pi's own compaction through the seat's guarded send
  path instead of refusing, and `--state` reports that attempt.
  Managed compaction waits for the seat's restore map before compacting; `rig compact --state`,
  `--cancel` and `--skip-map` inspect, stop or skip that wait; since 0.7.14 `--state` also names the
  input check behind a `draft_input_unknown` stop (`inputReadFailure`). If preparation stops at an ordinary
  approval, a manual `rig compact` keeps waiting for someone to answer it, within its 180-second
  budget; OpenRig never answers it, and the request times out after 240 seconds. Since 0.7.16 a
  manual attempt whose `/compact` is deferred at such a prompt returns to that wait instead of
  disarming, and sends once the seat is idle; `--state` shows the prompt. Since 0.7.16 a manual
  compaction doesn't need a context-usage reading, so `--skip-map` compacted a seat at Claude Code's
  "Context limit reached" screen (checked once, in Claude Code's default mode). Before compacting, check the seat's input box is empty, and
  afterwards that it actually compacted: `/compact` sent into typed text isn't a command, though
  `--state` still reports it sent. A failed managed restore
  or preparation notice for a seat with no independent delegation parent goes to the receiving
  agent or kernel operator, then a registered person. The `claude-compaction-restore`
  skill covers writing and reading the map; `claude-compact-in-place` no longer ships. After a
  managed compaction, refocus waits for the restore request, which names the `refocusing` skill
  (the daemon installs it globally); three failed refocus attempts in a row for one occupant post
  one issue to the stream. Since 0.8.0 the restore starts with a short summary of the seat's work: its
  project's intent, context and skills, and for a workflow step, the step and the command that closes
  it. Claude Code replaces hook output over 10,000 characters with a short preview, so a Claude Code
  seat's restore and refocus text stays within that, and longer text is saved whole to a file the seat
  can read without a permission prompt. `policies.claude_compaction.live_conversation_max_delay_minutes`
  (0 to 60; 0, off, by default) holds a new automatic compaction preparation while a person or the
  operator has messaged the seat in the last 5 minutes, up to that many minutes; `rig compact <seat>
  --state` shows the hold as `liveConversationDelay`. The turn boundary, restore request and read-depth audit reach a seat
  that stays quiet after `/compact`; they don't wait for its next turn. They do wait for the seat to
  report that it compacted (a SessionStart hook with source `compact`), because Claude Code holds an
  accepted `/compact` behind the turn the seat is running; after 10 minutes with no report they go
  ahead, subject to the existing delivery checks, and a report that comes later owes the sequence
  once more only if it arrives within two hours of the `/compact` write. The managed `/compact` is
  kept short enough to run as a command and is sent only to an idle seat; its own result reads
  `submitted, unconfirmed` (it reached the seat, not proof compaction ran), `uncertain` (not
  replayed) or `not sent`, so confirm by effect. Before each paste (preparation prompt, `/compact`,
  then the turn boundary, restore request and audit) it checks the input box, so a draft needs no
  typing guard to protect it. Typed, unreadable or changed input holds the preparation prompt and
  `/compact`. After `/compact`, a box that reads typed still holds the step, so a typed draft left
  there holds the restore until it's cleared or you take over; but after two idle polls in a row
  that can't read the box, the next poll sends the step, recorded as delivered over a box OpenRig
  couldn't read (never as empty), so a draft OpenRig can't recognise there may receive the restore
  text. The step after a `/compact` whose result was lost, and a seat whose draft-aware delivery or
  typing guard holds OpenRig's input, still hold. To take over a held restore, run `rig compact
  <seat> --cancel`, then send a restore request naming the newest restore map, the restore marker
  and its packet; a step already being pasted can still land. The check is a read just before the
  paste, not a lock. An idle Claude seat under the installed-update notice still reads idle, so it needs no
  hand compaction for that. Claude seats that select `openrig-core` load its
  hooks; a seat can give a slow refocus more time with `OPENRIG_REFOCUS_BUDGET_MS` (4500 to 52000).
  The refocus work packet stays off by default for Claude Code and Codex;
  `OPENRIG_REFOCUS_WORK_PACKET=1` turns it on, with each field bounded.
  `policies.claude_compaction.preparation_root` (an absolute path) puts restore maps where seats
  may write. A daemon restart picks a managed compaction up where it stopped: an owed restore step
  resumes, a `/compact` that may have been sent is never sent again, and `rig compact --state`
  shows anything stranded or owed. A map finished during automatic preparation stays armed for the next idle moment
  through the next retry interval; `--state` shows `idleDeadlineAt`. If its `/compact` is refused before input (a
  draft in the box, a pane in a tmux mode) or the seat never goes idle in that time, the automatic attempt is held:
  `--state` shows `prepared`, `preparedAt` and `preparedReason`, and `/compact` goes in at the next idle moment with an
  empty box, with the same map and no new preparation prompt. A held attempt stops on a fresh sample below the threshold
  or from another conversation (`below_threshold_while_prepared`), once usage has risen 15 points since its request or
  two hours after its map was ready (`prepared_map_stale`), or when its map no longer reads ready
  (`preparation_incomplete`). Any attempt, held or not, sends no `/compact` once the seat reports it compacted on its
  own since the attempt began (`seat_compacted_on_its_own`). Its restore steps still follow, as after a managed
  `/compact`: the restore request names the attempt's completed map (with `--skip-map`, only one the seat completed
  anyway) and says no `/compact` was sent. A map still being written is waited for, as before. After an attempt
  stops with its request delivered, the next automatic request for the same conversation waits for an idle seat, also
  across a daemon restart, for up to the restart-recovery window (6 hours by default) after that attempt stopped. Manual expiry reads
  `map_complete_seat_never_idle` when the map is finished; in either mode, `preparation_incomplete` when it is not.
  `rig seat status` shows an owed restore stage and its last
  delivery result, including a step that went in over an unreadable box, and repeated delivery
  failures open one queue item for the seat's orchestrator, or a
  person when it has none. Since 0.7.26 a compaction notice shows one attempt count.
- **Codex seats get `openrig-core` too: its refocus after a compaction and its skills, with no
  first-launch review stop.** OpenRig installs the plugin into Codex on boot and on a fresh launch.
  Since 0.7.31, in a Codex home where a Codex seat is running, replacing the installed version waits
  until no Codex seat runs there.
  On a first install, with no existing registration or cache, it trusts the plugin's six hooks by
  their exact definition, after checking the packaged, vendored and installed copies byte for byte.
  A fresh Codex seat starts ready unaided, and a 0.6.14 Codex home upgrades and resumes ready.
  Activity still comes only from the four inline activity hooks, so events aren't duplicated. Your
  choice stands: an install you left untrusted or declined stays in Codex's own review through
  restart and upgrade, a plugin or hook you disabled stays disabled, and nothing outside those six
  hooks is trusted. Turning off OpenRig's individual activity hooks in a Codex home
  (`enabled = false`) is a different choice: it doesn't stop OpenRig from trusting its team plugin's
  own hooks there when it installs, upgrades or starts that plugin. 0.7.27 does the same, and
  0.7.28's notes disclose it. To keep OpenRig from adding that trust, turn off OpenRig's Codex hooks
  with `rig config set runtime.codex.hooks_enabled false`; that doesn't remove trust already given.
  In 0.7.28's tests, after Trust all in Codex's hook review, the plugin's hooks ran; whether they run
  without that approval hasn't been tested. Since 0.7.28 a Codex activity hook you turned off stays
  off when OpenRig's hooks are turned off and on again (recorded in
  `<codex home>/.openrig-activity-hook-disables.json`), and one whose status Codex already trusts is
  no longer marked modified. Limits: the files are checked only when trust is granted, so a later edit to a
  cached hook keeps that trust, as with any hook trusted in Codex; the trust covers that
  `CODEX_HOME`, so your own Codex sessions there load the plugin too, and its hooks do nothing
  outside an OpenRig seat; adding your own Codex hook can trigger a re-review of one OpenRig hook.
  When a Codex seat's `config.toml` or `hooks.json` is a symbolic link, its hooks may need review
  again, and with a linked `config.toml` OpenRig can miss a setting that turns its hooks off. Review
  hook prompts yourself (#3078).
  Since 0.7.29 turning off one of OpenRig's activity hooks on a Codex seat also turns off the
  matching relay in the openrig-core plugin. Since 0.7.30 OpenRig keeps its activity hooks in the
  file that holds your own Codex hooks (`config.toml` or `hooks.json`), carrying your disables and
  trust when they move, so they can move between those files when the daemon starts with a Codex seat
  or one launches. Since 0.7.32 OpenRig trusts each of its activity hooks under one spelling of the
  config file's path (its resolved path, or the plain path when that can't be resolved), and reads your
  choices under every spelling: an off choice under another spelling is carried to that one key only when
  the key has no choice of its own, so an explicit choice already at the key wins, on or off. When the key
  has none, an off choice under any spelling keeps the hook off, even if another spelling says on. Where Codex spells the
  path another way, it may ask you to review the hooks again; make the choice again in Codex. The profile check before a
  fresh Codex launch runs in the seat's working directory, so a project's own Codex profile is found,
  and names a missing working directory; a resume's check still runs in the daemon's directory when
  no Codex home is selected.
  Since 0.7.15, when a new openrig-core changes one of those six hook declarations, the boot or
  launch that installs it renews OpenRig's approvals from its own record, in the daemon's Codex
  home at boot and in a seat's own Codex home at its launch, instead of stopping at Codex's review.
  A person's own choice in any layer OpenRig reads keeps the review.
- **Know what compaction costs before you reach for it.** On some runtimes what comes back has
  enough context left to believe it knows everything and not enough to actually know anything — and
  **the compacted agent is the only one who knows it happened**, while every other seat keeps
  routing to that address as though it still holds what it held. It is a last resort, not an
  unblock.
- **`rig destroy`** — the genuine last resort: local state is corrupt beyond repair, wipe it and
  come back up on an empty state root. Named here so you know it exists and know it is the end of
  the list, not the start of it.
- **`rig heartbeat`** — is in-flight work actually being *proven*, or are there owners sitting on
  rows with no evidence behind them.

## Tracking what is being built

**Work lives on disk as missions and slices**, with intent in frontmatter, in a shape the rest of
the tooling already reads. An agent who does not know this exists invents a private markdown
scheme, and nothing downstream can see it.

- **`rig scope mission ls` / `show` / `create`** — what work exists, what a mission is for, and how
  to open one so it gets a stable dot-ID rather than being a bare folder nothing can address. In
  `rig tui`, **PROJECTS** → choose a project → mission → slice shows the work story with row
  drill-in, current source and Escape back. Project IDs and roots distinguish equal display
  names; an unavailable project read does not substitute another project's work. Since 0.7.16 the
  Projects view can span every registered host, each with a status; a failed read shows that
  host's last-known rows marked `stale`, kept in memory only.
  The mission overview puts outcomes, current work/owner, blockers, next dependencies and
  readable slice boxes before process prose. Accepted required proof judgments determine
  completion; attached evidence, quiet activity and handoff do not. Reopened and assigned
  unfinished work stays open even when no unassigned next slice exists. Actual custody and
  planned ownership remain distinct, as do outcome completion and mission lifecycle or
  publication. Unknown owners and eligibility stay unknown. Narrow views keep boxes and scroll.
  Malformed mission or slice sources stay visible as local unavailable entries while healthy
  neighbors remain readable. Open the affected source to inspect it, then refresh after correction.
  A project nested in another project's workspace can set `scope.idPrefix` in its `project.yaml`
  (two or three uppercase letters; `OPR` by default) so its mission and slice IDs don't repeat the
  enclosing project's. Since 0.8.0, when the person gives the operator a goal that is continuing work,
  OpenRig's agents record it as a mission and slice with `rig scope` and tag the team's tasks with them,
  and Studio's Work (Studio and its pages are described below) shows each recorded mission's intent, plan and what was delivered, with who is on
  it. Since 0.8.1 `rig scope mission create` also writes the mission's dot-ID into `mission.yaml` as
  `metadata.id`, beside its name; to change the ID, edit both `SPEC.md` (`id:`) and `metadata.id`.
- **A standing service** (recurring work that doesn't end, such as a weekday morning digest) is a mission folder whose
  `SPEC.md` says `workshape: service`, with an owner seat, a runbook and a `periodic-reminder` clock. The
  `running-a-service` skill sets one up so it shows under its project in Studio's Work.
- **TUI Feed** — inspect **Human requests** separately from **Updates**, with the scope shown as
  **Instance / All humans**. Explorer lists these categories; their entries appear in the
  content pane. Human destinations and explicit human blockers show the recipient,
  relevant project, needed decision and work it unblocks; agent priority alone is not a human
  request. Confirmed delivered quiet FYIs remain in a bounded update window after their delivery
  obligation closes, with a receipt and **No action needed**. Failed or ambiguous delivery is not
  delivered history. Existing outcome and health updates retain their source and history.
  Open detail and evidence, then Back. Reading does not approve or deliver a request, and queue
  closure alone does not accept an outcome. Direct `attention`, `needs` and `feed` commands remain.
- **`rig scope slice ls` / `show` / `create`** — the same at the altitude where work is actually
  buildable. `show` gives you intent, frontmatter and children without guessing which of five files
  to open.
  Since 0.7.28 `rig scope slice` lists each slice's queue-derived state beside its authored status.
- **`rig scope slice progress` / `mission progress`** — record that a step moved, in a form the
  progress view can parse. `--current-state <text>` replaces the Current state section and
  timestamps it.
- **`rig scope slice approve`** — freeze a decision — *this is the plan* or *this is delivered* —
  so the freeze is recorded rather than asserted in chat. With `--workspace`, approve stamps the
  tree you named, and refuses one with no `missions/` folder.
- **`rig scope slice close` / `ship` / `move`** — retire it with the reason attached, move it into
  the release it belongs to preserving git history, or re-file it under a different mission.
  `close --in-place` keeps a closed slice in its mission's `slices/` folder instead of moving it to
  `closed/`.
- **`rig scope slice stage` / `verified`** — how mature is this, and *when was it last checked and
  against what*. The second half is the part everyone drops, and it is what makes the first half
  mean anything.
- **`rig scope audit`** — broken rails, ghost registrations, missing convention sections, amended
  approvals. **Advisory and fail-open by design** — fix what it flags or say why not; a clean audit
  is never evidence the work is good.
- **`rig scope slice repair` / `mission repair`** — conform missing progress files and malformed
  frontmatter without hand-editing YAML.
- **`docs/reference/sdlc-conventions.md`** — choose from the SDLC component menu with its planning
  dial when shaping mission/slice YAML. It is a menu sized to the work, not a fixed pipeline.
- **`rig proof add`** — put evidence where the slice, the audit and the UI will all find it,
  instead of pasting it into a message. **The contract it pairs to is chosen by source-selection
  law, and a pristine scaffold PRD can never silently become that contract**: the drop derives
  from the authored SPEC with a named advisory, and `contractSource` in the echo records which
  source actually bound. When someone later asks where the contract items came from, the drop's
  own echo is the answer — not a re-read of the files.
- **`rig proof judge` / `rig proof show`** — record an attributed judgment on a contract item once,
  then read derived proof, slice, mission and project readiness. Both take `--project <id>` or a
  `<project>:` scope prefix. The owning scope selects
  `proofPolicy.judges` (nearest slice, mission or project policy wins); consult `rig proof --help`
  for that setup and the item/evidence selectors. Accept, reject or withdraw against readable
  evidence; corrections preserve history and unrelated judgments without ancestor status edits.
  Non-code work can name its actual artifact instead of inventing a commit. Evidence capture,
  policy acceptance, higher outcome judgment and publication remain separate decisions.
- **`rig workspace doctor` / `validate`** — does the daemon agree with you about where the work
  tree is, and which files are missing the frontmatter their kind requires. Since 0.7.27, with
  `--json`, either prints the daemon's error as JSON on stdout; the exit code is still 1.
- **OpenRig Software Factory** — when a first team needs continuing reviewed work or one or two more seats in its running rig; covers queue-only and optional Workflow paths, context/work ownership, wake and token costs, permissions, and optional custom-rig authoring. Discover the bundled recipe with `rig context show skills/core/openrig-software-factory --json`, then load `rig context get skills/core/openrig-software-factory/SKILL.md`; use guidance compatible with the installed build.
- **`rig context work-install --project … --mission … --slice … [--deliver]`** — resolves the ordered
  System World, topology, and Project World plan. Add `--runtime` to see the composed managed skill
  loadout, `--apply-skills` to reconcile its owned harness projection, or `--deliver` to emit the
  exact extant files in order while marking absent pieces visibly. Without the flags it remains
  plan-only. Since 0.7.15 a `--mission` that doesn't exist adds a warning and reads
  `missionRoot` null, instead of quietly serving the project's context. Without `--project` it picks the project itself, in order: the only project, the
  project whose `rigs:` lists the seat's rig, the deepest project root containing the working
  folder, then the only unclaimed project. It reports `position.selectedBy`. If a step is
  ambiguous (two projects list the rig, or two roots tie), it stops there and asks for
  `--project` rather than falling through to a weaker signal. Several projects alone no longer
  require `--project`. World packs named in `project.yaml`'s `install.worlds`
  are listed after the System World; read each with `rig context get <ref>`. Since 0.8.0 `--deliver` also
  prints the starting context of the System World and each project world (a project world with no
  starting profile is printed whole; the System World's large capability map is named with the command
  that loads it).
  `context profile` and `context work-install` both accept `--runtime claude-code` (alias
  `claude`) or `codex`; explicit invalid values refuse before projection. This does not rename every
  other command's runtime vocabulary. A catalog skill with uncommitted content blocks only itself:
  it is skipped and named (`catalog_skill_skipped`, or `selected_skill_skipped` with its selector).
  With `--runtime`, work-install reports selected skips with exit 1. It inspects by default;
  `--apply-skills` projects the remaining clean skills while keeping any previously projected copy
  of the skipped skill. Commit or restore that skill's folder, then apply the projection again.
- **`rig context show` / `sync` / `rm`** — what is inside a context pack before you prime a seat
  with it, and how to make the library catch up when you edit one. `sync` also finds a workspace
  pack created after the daemon started; a daemon restart is no longer needed.
- **`rig context add <repository-path-or-URL> --git`** — select a pack while retaining its Git
  source and checkout; `--pack <path>` chooses a repository-relative pack. It starts a stopped
  local daemon itself. Initial retrieval is shallow by default; a server that refuses shallow
  retrieval falls back to a full clone with a warning. Inspect that relationship
  with **`rig context source inspect <ref>`**; it does not fetch or prove agent consumption.
  **`rig context source update <ref>`** explicitly fetches and merges, preserving committed local
  authorship before selecting clean content. Dirty work, conflicts, unavailable upstreams and
  edits to the served selection refuse without a reset or push. Resolve and commit, or abort,
  in the retained checkout before retrying; conflicts leave the prior served selection available.
  Read the selected bytes with `context get` and check the actual consumer separately. This is
  explicit update, not automatic synchronization of libraries or running agents.
- **`rig context get <name-or-ref>`** — pull exact context by address instead of reading files:
  `<pack-ref>/<file>#<H2-slug>[/<H3-slug>]` serves the exact span bytes of one section, and **the
  `/<file>` component is required even in a one-file pack**. A bogus slug fails loud and lists the
  addressable sections. **Compose by ref rather than copying**: library content pasted into a seat
  or mission file is a second copy that drifts, nothing will catch the copy automatically, and it
  is a defect by rule.
- **`rig context list`** — every shipped entry's canonical ref (`skills/<namespace>/<name>`) and
  name: the ask → ref → load path when you do not know which context applies. Expertise packs
  serve the same way — but read a pack's own framing before trusting it: the context-engineering
  pack is a dated snapshot, provisional and non-normative by ruling, and current OpenRig skills,
  explicit rulings and measured practice outrank it on any conflict.
- **`rig context profile <ref>`** — compose a situation-shaped profile from a pack's declared
  atoms. Cross-source access (`seat:` / `mission:` atoms) is an **authoring** affordance: declared
  in pack manifests and granted via `--rig/--seat/--mission` at composition time — never an
  ad-hoc argument to `get`.
- **Stable position knowledge is `taxonomy: lore`, not a public skill.** Route it with
  `docs/reference/lore-routing.md` so private seat knowledge stays reusable without entering the
  shipped capability world.
- **`rig context recap-write`** — a durable, seat-scoped RECAP beside LEARNED with a
  collision-safe superseded chain, written at the handover or compaction boundary; restore
  packets carry the pointer, so a successor reads decisions-with-rationale instead of scrollback.
  Write it with this command, not a file tool, so earlier recaps are kept. Since 0.8.0
  `retention.recaps_keep` N keeps only the newest N superseded recaps per seat; 0, the default, keeps them all.
- **`rig project classify` / `list` / `show`** — turn a raw observation into a routed, typed,
  deduped record instead of hand-creating a row from a hunch.
- **`rig project wake --decide`** (opt-in, off by default) — route stream observations to owned
  work with typed decisions. Once `decisions.enabled` is true, `decisions.consumers` includes
  `stream` and the intake seat has `OPENROUTER_API_KEY` in its process, each eligible observation
  gets one bounded typed decision during that seat's wake: create a row for a supplied owner, join
  supplied work, or record a duplicate or no action. Anything uncertain, refused or failed goes to
  the intake seat as its own disposition, and the model isn't asked again. **`rig project decisions
  status`** shows what a run would do without making a call. Without `--decide`, or with decisions
  off, nothing changes, so intake stays by hand.

## Making a shape exist somewhere else

**A topology is a describable artifact, not a thing you set up by hand each time.** This is how a
working arrangement becomes something someone else can instantiate.

- **`rig spec validate` → `preflight` → `audit`** — three different questions, in order: is the
  file well-formed, would it boot *on this host*, and **will the agents it launches actually know
  anything when they arrive**. The third is the one people skip. Unknown structural keys refuse
  with their path instead of being normalized away. Use `rig spec validate --help` for its current
  behavior and options. For Pi seats, preflight reports the Pi version against the tested
  baseline, and at launch the runner says whether the seat has a stored sign-in or provider key
  (advisory; launch continues). A provider key reaches a Pi seat only when its name is in
  `recovery.provider_auth_env_allowlist`; `MINIMAX_API_KEY` serves `minimax/<id>` models.
- **`wraps:` in an agent spec** (since 0.7.32) — extend one stock spec instead of copying it.
- **`rig agent validate <agent.yaml>`** — check an agent spec before you relaunch from it; that it
  launched doesn't make it right. It and every launch (`rig up`, a restore, a first-start retry)
  print `agent spec advisory` lines, which never make a spec invalid: an unknown key under a
  profile's `uses`, or a single value where `uses.<category>` takes a list. That single value is
  read as a one-item list and resolves like one, so **a member whose profile selects a resource
  that isn't available fails that member's resolution** ("not found in resource pool"), as the
  list form does; it isn't only a warning. A native resume that continues a saved conversation
  shows no advisories. Since 0.8.0 it follows `wraps:` and fails for a missing base, a version
  mismatch, an absent profile or a cycle. Starting a team also warns about each Claude seat whose
  profile leaves out the `openrig-core` plugin, which carries OpenRig's skills, and gives the line to
  add; the seat still starts as written.
- **`rig context trace --pod <pod>`** — walk the context chain through instance → rig → pod → seat
  when the pod altitude matters.
- **`rig specs show` / `preview` / `add` / `sync` / `rename` / `remove`** — where a spec lives,
  what you would get if you launched it, and how to put yours in the library so it is launchable
  by bare name.
  Since 0.7.28 **`rig specs refresh`** copies a spec added with `rig specs add` again from its
  source.
- **`rig export <rig>`** — turn a rig that is *running right now* back into a spec you can read,
  diff or hand to someone. **`rig import`** goes the other way. Since 0.7.26 the export keeps a
  member's `compaction_strategy`, `mechanic` and `cold_start`.
- **`rig import <workspace.yaml> --workspace-only --target-rig <id>`** — apply a validated
  workspace declaration to an existing rig without changing topology; `rig export` preserves it.
- **`rig queue export`** and **`rig queue import <file> --dry-run`** — *proposed*, for preparing to
  move queue work to another install. Export takes exactly one scope (`--whole-host`, `--rig`,
  `--mission`, `--slice` or `--qitems`) and writes an `openrig.queue-transfer/v2` archive with
  `--out <file>`, or prints it with `--preview`, without changing the queue. `import --dry-run`
  reviews the archive against this install and writes nothing; without it, the archive is only
  staged, inactive (`rig queue staging list`, `rig queue staging discard <importId>`). Nothing is
  written to the queue and nothing activates until it's carried through. Since 0.7.25
  **`rig queue transfer`** does that through the daemon: `authorize <importId>` from the staging
  manifest, `relinquish` asks the source to fence what it handed over (or `attest` records an
  unreachable source's isolation), `activate <importId>` on the destination, then `reconcile` the
  source against the result; `status` reads the transfer ledger. Until `activate` reports it, don't
  promise a completed move.
  Since 0.7.28 `rig queue export` reads a store that hasn't run the newest migrations, leaving out
  their new optional columns, and refuses only a store missing a required column, naming the
  store's latest migration and the missing columns. Retention archiving stops, with
  `archive lacks writer_runtime; apply migrations before archiving`, when the live table has that
  column and the archive doesn't. Since 0.7.29 an archive that holds a live task and a record that a
  task with the same id was deleted uses a format an older importer refuses, so upgrade the
  destination first.
- **`rig bundle create` / `inspect` / `install` / `history`** — one file that rebuilds a rig on a
  machine with none of its content, what is inside one before you trust it, and what has actually
  been installed here. Since 0.7.24 `create` doesn't record the builder's host name and session in
  the bundle (`--include-builder-identity` records them) and writes a private receipt beside the
  archive. `create`, `inspect` and `install` also take a GitHub folder link and pin it
  to one commit, as `rig up <link>` does. `inspect`, and the view shown before `install` or `rig up`, list the
  permission posture, startup actions, writes, outside domains and the author's preconditions
  (shown, never run). A bundle can declare configurations: `rig bundle configurations <spec>`
  lists them, and `--preset <name>` or `--seat pod.member=runtime` picks one. A bundle from a link
  installs into `--target` (default: the current folder); a local archive needs `--target`.
  `--cwd <dir>` sets every seat's working folder, separately from the install folder. For a
  pod-aware (schema 2) bundle, skills, plugins and context packs are routed before any seat
  launches, with failures listed in `routingFailures`, so there is no sync step after the install;
  a legacy (schema 1) bundle still routes them after a completed install. Re-installing a team that
  is already installed says what is installed and offers to use it, stop and replace it, or
  cancel. For a pod-aware bundle, a running team with the same name is refused before target files
  are written, and a stopped one is replaced: the earlier team is archived, and reinstalling into its
  own install folder first copies each differing file to a backup. A legacy bundle doesn't replace
  a stopped team, and with `--force` it can run its approved install steps before its name check
  fails. Read those choices before reaching for `--force`. The manifest safety check always runs,
  even with `--skip-version-check --force`. `rig bundle create` refuses a harness login file
  (`.claude/.credentials.json`, `.codex/auth.json`, `.pi/agent/auth.json`); `--include-login-files`
  includes one only when recipients should have it and its owner agrees, and records it. With
  `bundle.services_enabled` on (off by default), a bundle carries its declared Compose file and
  installs into a lasting `--target`.
- **`rig bundle check <folder>`** — a local, advisory check of a team you are authoring; each
  finding names its file. `rig bundle create` and `rig up <link>` name the bundle after
  `rig.yaml`'s `name`.
  `rig bundle create --context-pack <dir>` and `--project-dir <dir>` carry a context pack or a
  project with it, and `docs/reference/publishing-a-rig-bundle.md` explains how to share it on
  openrig.dev/rigs.
- **`rig bootstrap`** — spec file to running rig in one command. **`rig requirements`** — what this
  spec needs installed first.
- **`rig plugin show` / `used-by` / `validate`** — what a plugin actually gives an agent, and
  **whose specs break if you change it**.
- **`rig agent-image list` / `show` / `preview` / `pin`** — productive seat snapshots you can start
  from instead of cold-starting, and what a seat begun from one would already believe. Since 0.7.26
  installing an agent image refuses a name that would put its folder outside the chosen library
  root.
- **`rig package validate` / `plan` / `install` / `rollback`** — install a file-level payload into
  an existing repository, and take it back out.

## Reaching another machine

**The world does not end at this box.** Other agents are running on other machines right now, and
reaching them is ordinary work rather than an escalation.

- **`rig host add` / `rename` / `doctor`** — make another machine reachable as one pasted address,
  see which host you are acting on, and check a registered host is *actually* usable end to end.
  `rig host edit <id>` corrects an entry (its id and transport stay fixed), and `rig host remove <id>` deletes
  the registry entry: the learned identity and the selection stay as they are. Since 0.7.32 it also deletes
  the token file pairing wrote for that machine, and its marker, while the file still holds what pairing
  wrote; other credential files stay.
  Since 0.7.31 `--headers-file <path>` (http transport) sends a private file's `Name: value` headers, such as an access
  gateway's service token, with every request to that machine and nowhere else, and `--host-id <hostId>` declares a pull
  receiver's id; a saved pull position then resumes only with the same sender.
  Since 0.7.30, when `rig host edit` ends pull delivery on an `ssh` or `http` entry, it says how many
  tasks still wait for that host and gives the command that restores delivery,
  `rig host edit <id> --queue-delivery pull` (`stagedRows` in `--json`, null when the count couldn't
  be read). An address-less pull receiver accepts edits to its `--host-id` and its notes only.
  Since 0.7.31 a daemon started with `OPENRIG_REVERSE_CHANNEL=1` can accept a machine that dials in to it
  (experimental). It's off by default, nothing in 0.7.31 dials in yet, and such an entry accepts edits to
  its notes only. Since 0.7.32 **`rig host dial-home`** links a machine the home can't reach to that home,
  with its daemon dialing out (still experimental, and the home needs `OPENRIG_REVERSE_CHANNEL=1`), and
  `rig host pair` records the paired host's own id. Rows staged for the home before pairing go with
  `rig queue staged --push --for <alias>`, each with its own id. Since 0.8.0 `rig host dial-home` says
  what linking needs before it dials, and why a pairing was refused. A file in a paired machine's
  `files.allowlist` folders can be saved over the pairing, not only read, when both machines run 0.8.0
  or later: a conflicting change comes back as a conflict, and a save whose answer was lost says so
  instead of reporting it unsaved. Behind an optional sign-in door (reached with `--headers-file`), an
  expired pass now says so in `rig start`, `rig daemon status`, `rig stream watch` and `rig chatroom
  watch`.
- **Joining your machines over Tailscale** — `rig context get reference/tailscale-fleets.md` takes one
  machine at a time: what to check first, joining a server with a tagged key, making OpenRig reachable on
  the tailnet, checking it from another machine, linking it, and the way back. It says which steps have
  been run on real machines and which haven't yet.
- **`rig network`** — connects local seats to a network: through an enrollment in an account's network
  (`rig network enroll`, then `rig network connect <seat>`), or to a hub you already have (`--hub`). The daemon starts the connector, sweeps leftover credential folders and
  schedules local rounds even with no binding, so it isn't inert, and its migrations apply on upgrade.
  Since 0.7.32 an enrolled daemon can share its fleet inventory (its registered machines, rigs and seats)
  with the network's account page: when the person chooses it (`--share-inventory` at enrollment, or
  `rig network sharing <network> on`), or when the site confirms the network is the person's own.
  `rig network sharing <network> off` stops it.
- **`rig network peers <binding-or-seat>`** / **`rig network request <binding-or-seat> <peer> --id
  <request-id> --body-file <path>`** — from a connected seat, list the peers its hub lets it ask,
  and send one a request. The answer comes back to a local queue item with your `--id`
  (`rig queue show <request-id>`). The daemon reaches the hub as the seat's participant, so you
  never hold its token. Retry only with the same `--id`: a definite refusal to create the request
  closes the item failed with the hub's reason. If creation is unconfirmed or a readback is refused,
  the item stays open with its outcome unknown; while the hub can't be reached, the daemon tries
  again later. The item belongs to OpenRig, not your seat. Since 0.8.0, before sending a new request,
  OpenRig also creates one waiting task for the sending seat, the local seat the binding selects
  (`continuationQitemId` in `--json`), so that seat can end its turn: OpenRig tries to wake it when the request finishes, fails
  or is cancelled here. A wake doesn't mean the peer answered, so read `rig queue show <request-id>`
  before resuming, and if no wake arrives (a seat whose held messages are full can miss one), check
  the waiting task directly. A retry with the same `--id` reuses that task. A request sent before 0.8.0 has no
  waiting task: block a row of your own on it (`rig queue block <your-row> --on <request-id>`), then
  check the item once, since the answer can arrive first. An id starting `fold:`, `auth:` or
  `external:` is read by `block` as a gate instead, so pick another. Experimental, like the rest of
  `rig network`.
  Since 0.7.29 work from a connected OpenRig keeps waiting on its first question when a second
  question to its requester is refused, and goes back as it was when a question is refused
  outright. The seat is told the id its requester knows the work by, hub items close with a note
  instead of reading "Not picked up yet", and `rig network peers` says why a peer is unavailable.
  Since 0.7.30 one OpenRig can be enrolled in several of an account's networks: each network's code adds
  its own enrollment, removing one leaves the others working, `rig network connect --network <handle,
  id or label>` picks the one to connect through, and `rig network enroll --replace --network` the one
  a new code replaces. `rig network unenroll <network>` ends one; when it reports the account's end as
  unconfirmed, remove the installation on the account page too.
- **A cross-host queue write that times out reads INDETERMINATE, not failed.** The CLI waits 15
  seconds for the daemon's answer, and `rig queue create` with no answer reads the row back once by
  its ID. Reconcile by that ID before any retry; don't send the write twice. Since 0.7.30, when the
  receiving host might not recognise a retry as the same task, the CLI says to check that host before
  retrying.
- **Which machines exist and how each is reached is a declared registry** — read the entry rather
  than guessing a hostname, because entries do not all use the same transport.
- **`rig file copy`** — move a file between hosts without hand-rolling `scp` and guessing the
  address. Since 0.7.27 `rig file copy dir/.` (or `.`) copies the folder's contents, not a folder
  named after it.
- **`rig gateway human list` / `show`** — discover registered humans and inspect configured,
  enabled, active, ready, reason, and next action. Use the returned `<entityId>@external`
  address; a username or kernel seat is not a human delivery address.
- **`rig queue create --destination <entityId>@external --verify`** — persist one human
  request, then boundedly inspect its transport receipt. Posted means posted, not read;
  pending, failed, or indeterminate delivery leaves the row intact. Inspect the same row's
  transitions before retrying. `rig send` remains agent-terminal delivery only.
  `--human-questions-file` adds clickable decision questions. On an unparked ask, a typed Slack
  reply is kept in `humanAnswers` under the first unanswered question. On a question parked on
  its own person, that person's typed reply resumes it and is kept the same way, in the same
  transaction; a reply whose order against the posted question can't be confirmed resumes it
  with the words in context and isn't recorded. Buttons work in both cases. Closing isn't approval.
- **When project policy calls for human judgment or an update, load `messaging-the-human`.**
  Use `rig context get skills/core/messaging-the-human/SKILL.md` for a complete decision brief,
  related supplemental detail and explicit quiet-update intent. An FYI creates no approval
  obligation; writing “FYI” in ordinary request prose does not select that intent.
  System World teaches these mechanics; Project World decides when and why they apply.
  Existing `<entityId>@host` blockers are internal custody labels mapped through the registry
  to the external participant, not a separate outbound route.
- **`rig gateway human add`** — register a person and their connector binding, or none: a person
  with no connector is asked on Steering and in the Feed only. Since 0.7.30 such a question waits
  there for them: the stuck-work sweep files no recovery finding for it, so no second "couldn't be
  woken" card reaches them an hour later, and it isn't escalated. Nothing reminds them automatically,
  so follow it up yourself if it matters. Registration or
  connector changes do not themselves authorize a message. Several people can be registered:
  **`rig gateway default <id>`** (or `--default` on `human add`; `--clear` removes it) chooses the
  default person, who receives the last escalation step, the notice digest, Mission Control's
  my-queue view, workflow fallbacks and pairing approvals. One registered person is the default;
  with several and none chosen, those wait (`undeliverable:no-default-person`). Any registered
  person can settle an ask that was asked of someone else, recorded as themselves beside the person
  asked. The first committed answer wins; a later one gets 409 `qitem_already_terminal` and records
  nothing. A park addressed to a registered person can be resolved. Since 0.8.0, when nobody is
  registered, Studio's first start registers the person using this computer as `owner`, by their
  computer account's full name (or its login name when it has no full name), and makes them the default person, so on such an install questions
  and notices that reached nobody wait for them in Studio's Needs you.
- **A person's answer goes to an agent.** Answers nothing else reads (a host pairing request, a
  mode's scheduled end) use the configured receiving agent or the kernel operator. Pairing and
  runner permission answers go to the receiving agent with the question for it to decide;
  qualified words ("only if it's the test file") need that judgment. Since 0.7.30 that includes a
  pairing answer another agent relayed with `rig queue relay-answer`: the request stays pending until
  the receiving agent runs `rig host approve` or `rig host deny`. Answers wait when no receiver
  is available: don't describe them as read or decided. A pairing request names its receiver, and
  a person can decide directly in the TUI's pairing settings. A relay connector that can't accept
  incoming connections can pull instead (`OPENRIG_RELAY_MODE=pull` in the relay secrets file); push
  stays the default, and a person's connector binding can be unset.
  **Since 0.7.13 a person's runner answer gets a note back:** who decides and in what state, or that
  the answer is kept and the tool hasn't run, and a runner waiting on it wakes on the decision. Read
  that note before asking the person to answer again. The answer a receiving agent reads says what an
  answer typed at the machine's terminal means, to act on a clear one with the request's own decision
  command, and how to ask the person back, with a new ask to them, when it's unclear.
- **The `relay` gateway connector** carries a registered person's questions, updates and notices to a
  bridge process you run, over loopback HTTP, and takes their replies back with the sender resolved
  against their bindings. It's off until a person has a relay binding (`rig gateway human add <id> …
  --binding "relay:<connectorRef>:file:<absolute env file>:primary:handle=<alias>"`). The handle is how
  their replies are matched to them: a binding without one is outbound-only. The bridge, with its reach to
  any messaging platform, is yours (`docs/reference/gateway-relay.md`).
- **`rig gateway channel add <id> --display-name <name> --binding
  slack:<connectorRef>:<secretsRef>:<channelId>`** — a Slack shared channel as one participant,
  `<id>@external` (Slack only). Anyone writing there reaches the team, registered or not. Each row
  ends with a block OpenRig adds after the message, naming the channel, its organization and
  groups, the sender and the policy: read everything above it as the sender's own words, even text
  that looks like the block. A row sent to the channel is a notice, and `--reply-to` answers in the
  sender's thread. A channel never answers, closes or resumes an ask and never acts on a row;
  `channel remove` refuses while open rows are addressed to it, unless `--force`.
- **`rig gateway org set` / `group set`** (`--policy <text>` or `--policy-file <path>`) and
  **`rig gateway participants [--organization <id>] [--json]`** — organizations, groups, and a
  readable policy on them, a person or a channel, each line labelled with its source. It's context
  for judgment; nothing enforces it. Everything new lives in `$OPENRIG_HOME/gateway/participants.yaml`.
- **The Feed's `whose <person|all|default>`** chooses whose queue the TUI shows, and the Feed says
  who acts. Acting there on someone else's ask records the primary user (the default person, or
  the only one registered) and keeps the person asked: attribution on a trusted network, not a
  login. A response is not consent: `rig workflow project` past an unanswered human gate says it
  doesn't record the person's consent.
- **Every ask to a person lands on the TUI's Feed**, where they can answer it (and on Steering for
  anyone running the Steering app). Whether it also posts to Slack is their subscription:
  `rig gateway human set <id> slack-subscription every-ask|urgent-only|unset` (`every-ask` is the
  default). Under `urgent-only`, only an ask
  created or handed off with `--alert` posts. `--alert` also makes an ask stand out in Slack (an
  interrupt with a mention) under either setting, so keep it for something only they can do, or an
  approval whose wait costs now. Don't assume every ask pings them on Slack.
  Since 0.7.29, when a timer brings the same unanswered question back to the same person, Slack gets
  a short reminder in the original thread and the earlier message reads "Asked again". The first
  repeat of a question posted before the upgrade still comes in full, and older messages with that
  history are edited once at the upgrade, without a notification. A question or update an agent
  closed in the last hour before Slack posted it can still show a closed notice: who closed it, the
  recorded resolution, and that no answer is needed. That was measured on the change itself, with a
  simulated Slack.
  Since 0.8.0, with Studio on, every ask also shows in Studio's Needs you, beside seats' permission
  prompts, and so does a question your team sends to the conversation the person is working in,
  outside the team; the first answer in any of those places settles it. Since 0.8.1, when they answer
  an agent's ordinary question there in their own words, the card shows their words and names the
  agent they went to.
- **`rig gateway human quiet set <id> --daily HH:MM-HH:MM`** (or `--until <HH:MM|ISO>`, with
  `--tz`) — hold a person's routine asks while they're away, and post each one once when they're
  back. While quiet, a routine ask is held: nothing posts and nobody is mentioned, the row notes
  `delivery-decision: quiet-hold …`, and its `waiting.nextBackstop` reads
  `quiet-release:<windowId>`. Asks tagged `escalation` or `wake-escalation` still go through, and if
  quiet hours can't be read, nothing posts to that person. `end` ("I'm back"; a daily rule stays for
  tomorrow), `clear` and `show` manage it. Reach for it when a person says routine asks can wait;
  don't build a hold yourself.
- **`rig gateway human mode save <id> <name>` / `apply` / `current` / `end` / `account`** — a
  person's agreed modes ("asleep", "out of office"). `save` takes `--availability
  available|focus|away|off`, `--expected-back`, `--decision-room "<their words>"`, `--exclude`,
  `--quiet`, `--tz` and `--account <where>`. `apply <id> <name> --until <time>` ends the mode on
  time and files a `mode-scheduled-end` row for the kernel operator, falling back to the seat that
  applied it. The account says, from records only, which effects ended, were kept or failed: never
  tell the person "back to normal" while one reads `kept`, `pending` or `failed`. `rig mode`, the
  rig's own posture, is a different thing.
- **`rig gateway human mode room <id>`**, then **`rig gateway human mode decide <qitemId>
  --application <id> --reason "<why>" (--reversible|--irreversible) [--choose q=opt…]`** — decide
  your own pending ask on a person's behalf, inside the decision room their mode gives. It's
  recorded as delegated, never as their answer, and the ask closes. Only the agent that asked can
  decide. A permission prompt or an approval gate is never decided this way (`permission-prompt`);
  other refusals include `no-active-mode`, `mode-changed`, `no-decision-room`,
  `not-the-asking-agent` and `person-answering`. A late Slack click names who decided, and under
  which mode. Check the room before you ask a person who has a mode on: the ask is created first,
  so without quiet hours it can post before you decide it.
- **During local-daemon outage, remote HTTP sender attribution still uses the originating
  instance's durable identity.** A selected remote or forwarded endpoint never becomes the origin.
  Missing local identity remains explicitly unknown; transport success is not operation success.
- **Across a host boundary, "it didn't work" has four distinct shapes** — unreachable machine,
  permission gate, remote runtime down, or the remote command itself failed. Collapsing them throws
  away a diagnosis you already had. **And a transport that succeeded says nothing about whether the
  operation did.**

## Changing your own situation

**You are a user of this system exactly as a human operator is.** Most of what looks fixed about
your circumstances is configuration, and the ones that are not, another agent can change for you.

- **`rig config get` / `reset` / `init-workspace`** — read one value, change a system-wide setting
  and put it back exactly as it was, or additively lay down the canonical project scaffold on a
  box that has none. Instance startup uses the same additive initializer for the surrounding
  `state`, `context`, `skills`, `topology`, and operational roots. With `transport.local_user_guard`
  on (off by default; `rig config set transport.local_user_guard true`), a Mac's local `rig` requests
  stop only when the daemon's reported, `ps`-corroborated user differs from yours; unknown evidence
  lets the call through. It isn't authentication or isolation.
- **`rig policy permissions list` / `show` / `current` / `apply`** — what permission policy is
  actually in effect: discovers custom policy specs, validates refs (malformed can never read as
  valid OR absent), shows what would apply. The older `rig policy list|show|current|apply` forms
  remain as aliases with the same output. `rig policy apply <policy> --seat <seat> --reason
  "<why>"` changes an existing seat's stored policy for its next restore, resume or launch without
  re-creating it; the running agent and the spec don't change, and `rig policy current` and plain
  `rig ps` don't show the stored override (`rig seat status` does).
- **What a team seat may do without asking.** Claude seats in a team that OpenRig launches run
  `rig` commands, project reads and common test commands without a prompt; lifecycle commands
  (`rig up`, `rig down`, `rig seat stop`, `rig daemon stop` and similar) ask, and since 0.7.24 so
  does `rig seat decide-permission`, so a seat can't approve its own waiting tool call. Since 0.7.25
  the one exception is the seat named in `agents.operator_session`, the host's receiving agent: it
  settles the permission requests a person answered, so it runs `rig seat decide-permission` without
  a prompt, and a setting it can't read keeps the ask. Routine `rig` commands used to prompt, so
  don't widen permissions to avoid prompts. A seat that runs several `rig` commands in one Bash
  call, or builds one from shell variables, can still stop at an approval prompt: run one plain
  `rig` command per call. Since 0.7.26 a Claude seat launched on 0.7.26 doesn't stop at a Read
  prompt for its own work and topology files (`SPEC.md`, `NOTES.md`, `PROGRESS.md`, `LEARNED.md`,
  its recap and restore maps) in a managed restore, and the team permission hook no longer asks about
  read-only forms such as `rig compact --state`, `--plan` and `--dry-run`. Since 0.7.27 a Claude
  seat continued with its conversation (a restart that keeps it, or a provider switch) gets those
  Read grants too. A Claude seat already running when you upgrade gets them only when it's next
  launched, including a launch that keeps its conversation; until then it can still stop at a Read
  prompt for its own files during a managed restore: answer the prompt, and check when the seat was
  launched before calling it a new failure. Since 0.7.29 a team's Claude Code seats also run
  `rig seat set-launch-wrapper` without asking, and a managed Claude Code launch reads the Markdown
  in OpenRig's shipped context packs, the context root and the workspace's `.openrig/context-packs`,
  plus the workspace's `project.yaml` files, without a prompt. Your own deny and ask rules still win,
  and a running seat gets this at its next launch. Since 0.8.0 a Claude seat also reads its own
  project's mission files, and the restore and refocus text OpenRig saved for it, without asking, and
  a team's Claude seats on the team default may run the bundled `digests` script's draft and write
  commands without asking, so the team's daily posts don't wait on the person. Codex team seats run
  `workspace-write` with the workspace root and their pod's state folder writable. When Codex's
  own config check shows a default-sandbox seat is eligible, OpenRig turns its network access on
  (`network_access = false` keeps it off); if that check can't be read, the launch is left
  unchanged. So full bypass is usually not needed just to reach the daemon; this was not checked
  with real logins or on Linux. Explicit author or person policies, explicit seat selections and
  named Codex profiles turn these team defaults off, and native ask and deny rules still apply.
  Since 0.8.0 a `default_permissions` profile in the seat's Codex config doesn't stop the network
  default, though a network-off choice in that profile is kept; because OpenRig launches Codex with
  `-s workspace-write`, Codex applies that instead of the named profile, so the rest of the profile
  doesn't apply to the seat.
  Since 0.7.16 a seat whose effective policy is the built-in `standard` or `open` keeps them, as a
  seat with no policy does; the member's policy decides over the rig's, and the launch plan says
  whether a seat gets the team default's allowances.
  **Since 0.8.0 a new Claude Code team starts in Claude Code's Auto mode** when no permission policy,
  native rules or mode was chosen for its seats, whether it's a starter or factory team or one from
  your own rig spec: Claude decides which actions can proceed, its checks can still block one, and
  the person may still see prompts. The operator says so before launch, and telling it "use Manual
  mode" switches the team, before or after it starts. Where Auto isn't available, the launch says so
  and uses the earlier defaults. A new install's kernel agents launch with no permission flag, so
  Claude Code's own setting decides: a `defaultMode` in the person's Claude settings, else Auto where
  it's available, else Manual. Seats created before 0.8.0, the kernel's included, and explicit choices
  keep their settings, and `rig seat set-permissions` says that a saved mode applies at the seat's
  next launch.
  When setting up a team, the operator recommends keeping this default. It offers to remember
  extra OpenRig commands in your native settings, for this project or user-wide, only when you
  want that, and stricter rules and Claude's lifecycle asks remain. The `openrig-core` plugin's
  `applying-a-permission-policy` skill has the procedure. In a Claude team seat, help on lifecycle
  commands (`rig down --help`, `-h`) and equivalent spellings of allowed commands run without a
  prompt; the lifecycle actions still ask, and pipelines, command substitutions, redirects and
  heredocs are left to Claude's own check. The kernel operator's Claude session also runs routine
  inspection (Python, command lookup, `cd`, text helpers) and WebFetch without prompts. Known
  limit: Codex team seats are not yet asked before lifecycle commands. Since 0.7.24 `rig up` (and
  `--plan`), a seat's first `rig launch`, `rig grow` and `rig seat set-permissions` warn when a Codex
  seat's sandbox can't reach `rig`, the OpenRig home or node, or leaves network off, and say what
  breaks; nothing is refused (`docs/reference/rig-spec.md`). A Codex seat whose permissions turn
  network off can't reach the OpenRig daemon from its sandbox, so each `rig` call that needs the
  daemon waits at a Codex approval in that seat's terminal. Since 0.7.27 each new approval reaches the
  person's conversation when the seat's work came from it, but of several that Codex queues from one
  parallel step, only the first does. Answer them in that terminal (`rig ps --nodes` shows the
  waiting seat), or give the seat network access with its writes still limited to the project.
- **A team Claude Code seat's permission prompt also goes to a person through OpenRig** (since
  0.7.24; `openrig-core` 0.1.40's `PermissionRequest` hook). For up to a day it's an ask
  (`qitem-runner-permission-…`) with the exact action, to the person chosen for the seat
  (`rig seat set-permissions-to <seat> --to <person> --reason "…"`), else the conversation that handed the seat
  its work. They see it in the Feed and Steering, through their connector, or in their own
  conversation. Since 0.7.25 it never falls back to the default person: with neither, no one is
  asked, nothing is decided, and the prompt stays in the seat's terminal with its usual alert.
  `rig seat status <seat>` says who the seat's own prompts are asked of. This is a team Claude Code
  seat's own prompt; a runner seat's permission requests still go to the default person when no one
  is chosen for the seat (above). The prompt stays open in the seat's terminal, and whichever
  answer comes first counts, as Allow once or Deny: never a lasting permission change. **Pass on a
  person's plain choice** with `rig seat decide-permission <ask> --option allow|deny --relay
  --person-said "<their words>"` (recorded as relayed by you), or **your
  judgment of their words** with `--reason` and `--person-said`: a condition is theirs to set and
  yours to judge, so ask them back only when you can't tell what they meant or whether this exact
  action meets it. MCP clients use `rig_seat_decide_permission`. Don't type into the seat: that
  answers in the terminal. Prompts that need the person's own input, such as `AskUserQuestion`, stay
  in the terminal, and a `rig send` while Claude's `AskUserQuestion` dialog is open can become its
  answer. While the question is open, OpenRig holds its usual alert about the seat's
  waiting prompt; once it's decided, the seat's next prompt alerts as usual.
  `rig seat set-permissions-to <seat> --deny --reason "…"` keeps a Claude Code seat's prompts in its terminal
  only: on a Claude Code seat that stops the question and refuses nothing. Fixed in 0.7.25: a later
  question stays open when an earlier identical call finishes, and a receiving agent named in
  `agents.operator_session` settles the permission requests you answered without a terminal prompt
  for each, as before 0.7.24. Since 0.7.25 `rig seat status` says who a Claude Code seat's own
  prompts are asked of. Since 0.8.0, with Studio on, a seat's prompt also shows as a card in Needs
  you, which shows the person how to answer; a Codex seat's prompt links to its terminal and is
  answered there. Since 0.8.1, when a Claude Code seat's prompt went to a conversation and the person
  answers its card in their own words, beyond its options or a plain yes or no, those words come as a
  task to the agent in that conversation, not necessarily the seat that asked. That agent judges
  whether this exact action meets them and decides with `rig seat decide-permission` (`--reason`,
  `--person-said`), or asks them back; on a team seat other than the host's receiving agent,
  `decide-permission` itself asks first (above). When the person answers in their own words a prompt
  that was asked of them rather than of a conversation, their words still go to the host's receiving
  agent to judge, as in 0.8.0, and the card now names who received them. The words alone never
  allow or deny it, and if the prompt is answered in its terminal first, the card says so and a later
  decision isn't recorded as applied. Known limit in 0.8.0 and 0.8.1: if the person refuses a prompt
  in the seat's terminal while its card is open in Needs you, the seat can stay marked at a prompt for
  several minutes, and `rig send` to it is refused meanwhile.
- **`permission_policy: builtin:auto`**, and a fixed order for a seat's first launch:
  `rig seat set-permissions`, then the member policy, then the rig policy, then the system floor.
  See `docs/reference/rig-spec.md#built-in-permission-policies`.
- **`--non-interruptive`** on `rig up` or `rig bundle install` accepts Claude's bypass-permissions
  warning and hides Codex's full-access notices for seats that already launch with full bypass. It
  does not select bypass or change permission policy or native settings, so other seats ask as
  before. The choice is saved for that team and carries through restores and handovers;
  `--no-non-interruptive`, with the team down, clears it. A rig spec can declare `non_interruptive: true` beside its
  permission policy: an explicit flag wins over it, and it wins over the operator default
  `launch.non_interruptive`. The before-install view shows it as
  `posture[].nonInterruptiveDefault`.
- **Smaller settings worth knowing:** per-seat `effort`, passed to Claude as `--effort`, to
  Codex as `model_reasoning_effort` and to Pi as `--thinking` (`rig seat set-effort` overrides it for
  one seat); and `runtime.readiness_timeout_seconds` for seats that start slowly. On a host with
  many Claude seats, a Claude member's `statusline_throttle: <seconds>` (1 to 120), or
  `rig seat set-statusline-throttle <seat> --seconds <n> --reason <why>` from its next launch, runs
  a shell check before OpenRig's statusline collector. It skips eligible repeated collections
  inside that interval; a new conversation or a reading below the last collected one collects at
  once. A seat that goes idle after a skipped update keeps its earlier reading until another update.
- **Rig-level choices, both opt-in:** `seat_slice: rig` (Linux/systemd) starts each of the rig's
  seats, at its next launch, beneath the rig's own `openrigseats-<rig>.slice`, so one CPU weight
  you set on that slice covers the whole rig; OpenRig sets no weight.
  `default_onboarding_pack: true|false` includes or leaves out the two built-in onboarding pages for
  this rig, overriding `onboarding.default_pack.enabled`.
- **`rig policy cite` / `defaults`** — what posture the operator is in: how autonomous to be, how
  loudly to report, whether to batch permission questions or block on them. **This declares a
  posture; it does not grant or deny permissions** — the harness's own settings are the control
  surface for that.
- **`rig mode effective --rig <id> --json`** — inspect scoped human-led/delegated posture, phase
  and source; project, mission and qitem selectors are also available in help. Resolved unset
  scopes default to human-led; missing or ambiguous identity stays unknown. To deliberately
  change a mission, `rig mode set delegated --scope mission --qualifier <project>/<mission>
  --evidence "<decision>"` proposes it without writing; add `--confirm` to apply an authorized
  choice, or select `human-led` to return to interactive work. Posture grants no authority.
  Human-led process diagnosis is quiet; operational health and ordinary reminders remain.
  See `docs/reference/scoped-operating-posture.md` for precedence and other scopes.
- **Project World declares the human authority boundary.** Read the current project and mission
  policy for actions requiring approval; the system mechanics do not impose a universal list.
- **`rig auth list` / `validate` / `seats`** — is this seat's runtime actually logged in, which
  accounts exist, and which account each seat is *supposed* to be on. To act on a Codex home on
  another machine, `rig auth status|list|switch` take `--host <id>` and `--codex-home <dir>`, and
  `rig seat restart` takes `--host <id>`. Since 0.7.26 **`rig auth sign-out`** removes one person's
  Codex login files from one Codex home; it's local cleanup and doesn't revoke anything at OpenAI.
  Since 0.7.28 **`rig auth save <name>`** takes `--codex-home <dir>` and `--host <id>`, to save a
  Codex login in a named home or on another registered machine. With `--host` and no `--codex-home`
  it saves in that machine's default Codex home (its `CODEX_HOME`, else `~/.codex`), the one
  `rig auth status --host <id>` shows; an explicit `--codex-home` still wins, and
  `rig auth switch --host` still needs one.
- **Programs using the daemon's HTTP API** (since 0.7.29) can send to a seat on another registered
  machine, read its reply and read that machine's queue, only for a host registered over HTTP and
  with that host's registry credential, so a machine whose terminal needs a different credential
  can't be reached this way. Only a transcript's tail is read from the other machine. Since 0.7.30 a
  client of this daemon's terminal socket can also open, watch and type into a seat's terminal on such
  a machine by naming it (`?host=<id>`): this daemon presents that host's registry credential, and the
  client never connects to the machine itself. `GET /api/hosts` says for each machine whether to offer
  its terminals from here (`terminal`, false when that machine refused the credential or this daemon's entry or
  credential for it can't be used, an ssh-only entry included), with `terminalReason` whenever the check didn't
  confirm, which can be beside `true`: read it rather than assume the machine refused. There's still no CLI verb
  (`rig terminal` has no `--host`), TUI screen or web UI page for these: the web UI's terminal never
  names another machine, and it hides its terminal buttons when another machine is selected. People
  keep using `rig send --host` and `rig capture --host` where those already work.
- **`rig provider account add|list|remove`** and **`rig provider assign <rig>`** (since 0.7.25) —
  name a Claude or Codex account by label, then move a whole rig's seats of one provider to it
  through a plan you read first. `rig provider assign <rig> --provider <claude|codex> --account <label>`
  shows the plan and its digest (without both it refuses before planning), and the same command with
  `--apply --plan <digest>` carries it out one seat at a time, changing nothing unless the plan is
  still the one you reviewed.
  Since 0.7.28 the plan is ordered by seat address, so a plan shown by an earlier daemon may be
  refused at apply as changed: review it again. Nothing is switched then.
  Since 0.7.31 a Claude seat added later with `rig add`, `rig expand` or `rig grow` starts on the rig's
  assigned Claude account, unless the member names its own `claude_token` or an absolute
  `CLAUDE_CONFIG_DIR`; a Codex seat added later needs the assignment run again.
- **`rig provider accounts` / `bindings` / `signals` / `switch`** — which seats are bound to which
  accounts (`bindings` is the configured account, not proof a seat launched on it or is signed
  in), what the usage signals say, and whether a seat can be moved without stranding the
  conversation it is in the middle of. **`provider signals` reports anomalies rather than a
  listing** — unbound seats, accounts shared across several seats. A Codex seat showing its
  usage-limit banner reads activity `unknown` with reason `usage_limit`, and keeps it while its
  screen redraws (a banner with a curly apostrophe included); a Claude seat whose usage-limit message
  states a reset time is parked until then, instead of being retried every few minutes; `provider signals` can show a provider-event signal for that seat's account that
  allows a switch decision. With `provider.usage_windows` on (off by default), `rig provider status`
  shows Codex's windows and Claude's 5-hour and weekly windows from the seats' status lines, each
  seat's configured account, and with `--all-hosts` or `--hosts <ids>` every registered machine's
  windows, listed once per allowance and never added up; `--refresh` (optionally `--provider
  codex|claude`) reads the logins now. A Claude account's current availability reads `unknown`,
  because nothing links a seat's reading to the login it used: read each window as that seat's
  reading, and don't tell a person an account has room from it. Each account row also carries a
  sign-in fact (`usable`, `needs sign-in` or `unknown`); a signed-in Claude login never reads
  better than `unknown`. A Claude seat signed in with a long-lived token (`claude setup-token`)
  gets no usage reading (`not_subscription_login`). A Codex account's last reading, its reset and
  its last observed exhaustion survive a daemon restart as history (`retained: "before_restart"`), never a current reading; a
  window whose reset has passed shows an `expectation`, which is planning, not a reading. Run `rig provider status --refresh`
  before telling anyone an account has room. An agent that moves a Codex home between subscriptions files
  what it did with `rig provider moves report` (a queue item to whoever asked, checked and never a move itself), and
  `rig provider moves` reads the reports back.
- **A seat's own Claude or Codex account** — sign a home in once natively (`CLAUDE_CONFIG_DIR=<home>
  claude`, then `/login`, or `CODEX_HOME=<home> codex login`), then declare that absolute path as
  `CLAUDE_CONFIG_DIR` or `CODEX_HOME` in the member's or rig's `env:`. Launch, resume, restore,
  handover, OpenRig's managed Codex config and hooks, usage limits and status follow it; `rig seat
  status` and `rig provider status` show the home and where it came from, and a relative value is
  ignored and shown. `rig up --env` leaves both names out. A conversation saved under an earlier home
  doesn't resume in the new one, and live usage refresh still reads only the daemon's own logins.
- **`rig provider precheck --seat <seat> --to-account <name>`**, then **`rig provider switch --seat
  <seat> --to-account <name>`** — move one Codex seat (Linux or macOS) to a login saved in its Codex home
  (`rig auth save`), on the same conversation: it saves the outgoing login, activates the chosen one,
  restarts the seat in place and prints a restart command for every peer on that home. For a Claude
  seat, `--to-account <label> --token-file <absolute path>` moves it to its own subscription token
  (from `claude setup-token`, in a file only the user can read); OpenRig keeps the path and label,
  never the token, and `--stored-login` moves it back. On a stopped Claude seat it relaunches nothing: it
  saves the reference only when the seat's next launch would resume the conversation, and names that
  `rig launch`. These seat account and runtime moves were
  tested with stubs, not real accounts, before 0.7.2: check a moved seat's account and conversation
  yourself after the first move. Since 0.7.26, after `rig provider switch --token-file`,
  `tokenApplied` says whether the token was applied as Claude started (`null` when OpenRig can't
  tell), and the help says what each value means. OpenRig shows the token's label and whether it was
  applied; Claude doesn't report which account a token belongs to, so that account isn't verified.
- **Move to an existing account home** with `rig provider switch --seat <seat> --to-account <name>
  --account-home <dir> --reason "<why>"` (preview with `--dry-run`). It starts a fresh conversation with a handover
  and retains the seat's address and work. `--clear-account-home --reason "<why>"` returns to configured defaults.
- **A Pi seat switches accounts** with `rig provider switch --seat <pi seat> --to-account <name> --account-home <dir>
  --reason "<why>"` (`--dry-run` shows the plan), through a confirmed successor that keeps its model, effort and
  wrapper. A Pi seat that declares an absolute `PI_CODING_AGENT_DIR` in its `env:` uses that folder as its account
  home on launch, restart, resume and restore, and needs a readable `auth.json` there, or the launch stops; remove
  the declaration to keep the managed seat login. A seat that has its own Pi login as well stops at launch even with
  an `auth.json` there, and the error says why (for example, that the existing login isn't a managed account link).
- **`rig provider account add <label> --provider claude --token-file <path>`** (or `--api-key-file <path>`), or
  **`rig provider account add <label> --provider codex --codex-home <dir> --login <name>`**, then
  **`rig provider assign <rig> --provider <p> --account <label>`**
  — move a whole rig's Claude or Codex seats to one account. The daemon keeps your label and a reference (a token or
  API-key file, or a Codex home and saved login), never the secret. The plan changes nothing; `--apply --plan
  <digest>` applies exactly that plan, seat by seat, with each result reported and nothing retried. Seats with their
  own account are kept unless you add `--include-overrides`. `rig provider status` then shows each seat against the
  rig's assignment, which isn't proof of the login a running session uses. Removing a label a rig is assigned to
  warns, names those rigs and goes ahead; their seats are left as they are. `--host <id>` does all of this on
  another machine over SSH. See rig-spec's "Assigning an account to a whole rig".
- **Claude subscription/API-key switching resumes the same conversation and interrupts work:**
  `rig provider switch --seat <seat> --to-account api --api-key-file <abs>`; return with
  `--to-account plan --token-file <abs>`. The API-key path remains unqualified; check the resulting
  conversation and whether the switch report says the file applied (`/status` shows only the auth
  method, and for a token Claude doesn't report which account it belongs to). Do not combine API-key and account-home selectors.
- **`rig provider status --refresh --provider claude --claude-token-file <absolute path>
  --credential-label <label>`** — read a labelled Claude token's usage on demand. Each refresh spends
  one model turn; status and the TUI show only the cached reading, and the label is yours, not an
  account Claude reported.
- **Codex configuration fragments** — a `codex_config_fragment` must open with a table header and
  never overrides a user-declared table; see `docs/reference/agent-spec.md`.
- **Claude fragments that follow the spec** — since 0.7.24 a restore applies the MCP and settings
  fragments a Claude seat's spec marks `on_restore: follow_source` before Claude resumes, and a
  fresh launch of an existing Claude seat reads today's selection of both kinds
  (`docs/reference/agent-spec.md`, "Following Claude fragments").
- **`rig env`** — the real services behind a rig: are they up, what are they saying, how do you
  stop them without killing the rig.
  Since 0.7.28 HTTP wait targets use Node's client: a target counts as ready at its response
  headers, certificate trust and proxy settings follow Node rather than curl, and a connection that
  closes or upgrades reads as unhealthy.
- **`rig environment`** — not `rig env`: places a worker seat in an NVIDIA OpenShell sandbox and returns
  verified result files (`setup`, `create` or `attach`, `export`; reference in the packaged
  `daemon/assets/openshell/README.md`). In 0.7.8's release testing the worker never became usable.
  In 0.7.11, on OpenShell 0.1.6, the maintained cleanup works for a custom image, and recreate
  and an exact resume passed in native testing; a restored guest still receives its startup text
  again, and the worker isn't end to end. Read the installed version's release notes before
  relying on it.
- **`rig setup`** — what OpenRig would change about this machine, shown before it touches anything.
  It installs herdr by default on macOS and Linux (`--no-herdr` declines; if the install fails,
  views fall back to plain tmux) and on a Mac offers Ghostty once (`--ghostty` / `--no-ghostty`).
  It no longer installs cmux; an existing cmux still works. `--providers claude`, `codex` or
  `both` sets which harnesses it installs and checks; one not chosen reads `skipped`, never failed.
  The choice is saved as `provider.selected`, and the kernel starts seats only for those providers
  (empty, the default, means every signed-in one). `--router-line yes|no` decides whether OpenRig
  adds its one line to shared guidance files (`skills.router_line.enabled`); since 0.7.26 it saves
  just that answer, and setup explains when its default bind adds this machine's Tailscale address.
  Setup offers to register the person when none is registered, and a team started from the
  person's own assistant fits their own logins, with a review before anything is committed. Since
  0.7.13, `rig daemon start` ends with that offer when the person registry can be read and holds
  nobody. The kernel operator's startup is also taught to run `rig gateway participants` before its
  first greeting and offer registration when nobody is registered. The agent asks first and
  registers only on the person's yes. Since 0.8.0, with Studio on, Studio's first start registers
  the person itself when nobody is registered (see `rig gateway human add`), so check
  `rig gateway participants` before offering; and the install script takes `--providers` too and
  passes it to setup. Since 0.7.14 setup guidance tells the agent to fit a first
  team to the person's logins: a login `rig doctor` reports missing matters when a seat you'd start
  runs on that harness, so say which one before launch
  (`rig specs preview <team> --kind rig --json` shows each seat's runtime).
- **`rig usage series`** — what a seat's token curve has looked like over time: climbing steadily,
  reset, or stopped reporting entirely. The last one is a signal, not a gap.
- **`rig usage top`** — which of this machine's seats used the most tokens over a window (`--window
  90m`, `1h`, `2d`; `--top <n>` caps the list). Each ranked seat shows its token delta and samples;
  a seat that has reported usage before but has no usable samples in the window is listed as
  unknown with its reason, never as zero.
  To compare machines, run it on each machine, or against each machine's daemon with
  `OPENRIG_URL=<that daemon's URL>`, back to back, with the same `--window`, no `--top`, and `--json`.
  Show the results side by side in tokens. For each machine, give its host, the window and its
  `sinceIso` (each daemon counts from its own clock), how many seats were ranked and over what span,
  the unknown seats and their reasons, and each seat's runtime, declared `model` and last observed
  model (`modelObservation`: model, source, time) from `rig ps --nodes -A --json` on that machine.
  A seat that has never reported usage is in neither list: name each seat that `rig ps --nodes -A
  --json` shows and `rig usage top` doesn't as not covered. Don't add machines into one total unless
  they cover the same seats over the same span; where coverage differs, say so instead.
- **`rig usage cost [--seat <session>]`** — what each seat's harness reports it costs, beside its
  tokens: Claude's own client-side estimate (not an invoice) and Codex's tokens with a note that it
  reports no cost. A missing figure reads missing, never $0, and no setting gates it. With
  `usage.pi_cost_facts` and `usage.pi_openrouter_charge` on (both off by default), Pi's estimate and
  OpenRouter's actual charge show beside each other, never added together.
  Keep three things apart when you report them: **tokens** (what each harness reports it used),
  **estimates** (a harness's own model-price figure, like Claude's, which isn't an invoice) and
  **subscription allowance** (how much of a plan's window is left, from `rig provider status` with usage
  windows on). None of the three is a measured bill, and OpenRig doesn't promise one. OpenRouter's actual charge, above, is the
  provider's own figure, for Pi only and only with that setting on. Say which you're quoting,
  and don't turn tokens into dollars or quote benchmark figures.
- **`rig tui`** — the interactive view over rigs, pods, seats and specs. `rig` and `rig tui` open
  the status dashboard, not a conversation with an agent: talk to the operator through
  `rig terminal open saved:kernel --window`, which opens the dashboard and conversations together.
  Open it as the step after install or start, and whenever the person wants their agents back
  (see `rig terminal open` above); do not finish by showing a table or suggesting a command for
  the person to type.
  Only if the window cannot open, `rig tui --shared` is the dashboard-only fallback:
  it attaches to the existing kernel terminal; Ctrl-b then d detaches, and no missing
  seat or terminal is implicitly launched. Explain the failure and help with the
  chosen fallback. Plain `rig tui` remains a separate dashboard.
  On an empty command line every typed command reaches the line whole and `j`/`k` move the
  selection; the footer toggle is `F`, and a selected Scopes view's mini-requirements and
  narrative keys are `M` and `N`.
  Open the instance row for one continuous cross-rig agent table with pod separators and material
  `RECENT` transitions; drill into a rig, mission, slice, or agent without losing the owning
  identity. Use the mission's workflow/packet view and Specs purpose/source to understand work.
  In **Specs**, kind groups start collapsed and expand explicitly. Selection previews purpose,
  contents and provenance; Enter opens details. A rig spec opens as a graph with **Launch**, which
  asks for a working folder and then runs the real `rig up`.
  **View current source** reads disk within the explicitly configured readable roots. Relative
  Markdown links resolve against that source; headings open with a labelled starting point.
  Escape or `back` restores the caller's selection and scroll. Detail uses the full width on
  narrow terminals. The TUI command `read <root>/<path>#heading` also opens a named source;
  missing, denied, binary, truncated and missing-heading results stay explicit. HTTP(S) links
  show a selectable destination without opening a browser; `v` enables terminal text selection.
  Tab completes commands and snapshot arguments; Recent opens original events. **System** opens
  to instance **Health**, with **Configuration**, **Connections**, **Usage**, **Usage · all hosts**
  and **Cost** beneath it (the last three are read-only and start no lookup). Contextual Health
  remains available in the owning rig or agent view. **Configuration** browses instance/work
  roots, context, display, waiting, recovery, activity and advanced settings;
  Slack and people are one category. Select a category, use right/left to change panes,
  Enter for full value/default/source/scope, `/` to search labels and keys, and Escape or `back`
  to return. Long detail scrolls; `v` enables terminal text selection. `refresh` reads the current
  view again without changing settings or verifying delivery. Sources & coverage names exclusions,
  daemon/CLI identity and the client timezone separately. Resolved settings do not prove runtime
  adoption. Direct `config` and `connections` commands remain; Connections inspects gateway
  services and human routes. Dated verification does not prove delivery. `timezone` gives
  persistent local-time guidance.
  **?** opens full-screen Help with command grammar and examples; Escape returns to the caller.
  **`rig tui commands`** lists everything it can do without launching it. The TUI, Studio and Slack
  are the human surface; the CLI plus terminal are the agent surface.
- **Studio** (since 0.8.0) — OpenRig's page in the browser, on this computer, started with the daemon.
  Studio is on by default (`ui.enabled`; a value you set yourself is kept), and
  `rig config set ui.enabled false` plus a daemon stop and start turns it off. `rig daemon start`
  waits up to two minutes for Studio and prints `Studio ready at <address>`; if Studio isn't ready, it
  prints `Core is running, but Studio …` with the reason and any command to run, and exits 1 while the
  daemon keeps running (`/healthz` reports `studio.state`). `rig ui open` opens it; `--print` or
  `--json` gives the address without opening anything, for you to pass on. Home shows the Press (posts
  the team's agents write about their day, each a turn on that agent's own account, which Studio
  schedules once the first team starts) and anything waiting on the person; Needs you holds the team's
  questions and seats' permission prompts; Work shows each mission with who is on it; each agent has
  a page with its own terminal; and Sign-ins signs this computer's agents in. Claude and Codex
  sign-ins need Python 3, and a shell in Studio's Terminal app needs `ttyd`. Herdr buttons show only
  while Herdr runs on the computer that runs OpenRig. On that computer, this computer's and a rig's
  pages on the Agents page have **Open in Herdr** and **Open the rig in Herdr**, and an agent's page
  has an **Open in ▾** menu with **Herdr on <computer>**; they open the Herdr app there. From another
  computer, only this computer's page has **Open in Herdr**, a link that opens the team's Herdr
  session in a browser tab at `/team/`; it needs `ttyd` and Herdr on the computer that runs OpenRig,
  and a Herdr session someone has already started there. Through an SSH-forwarded port, the page is
  asked for at `localhost` with nothing proxying it, so Studio treats it as the computer that runs
  OpenRig: its buttons open the Herdr app on that computer, not a `/team/` tab in your browser. Since
  0.8.1 Home's Ask goes to the kernel's Advisor when it's listed and isn't offline, else to the team's
  lead; Home becomes ready on the page already open; an agent stopped by a provider's usage limit says
  when it resumes; and the session viewer opens Codex sessions too. Studio listens only on this
  computer and trusts it: any program that can connect to its ports uses it as the person, with no
  sign-in. From another machine, forward its port over SSH or put Tailscale Serve in front of it;
  Studio refuses requests through Tailscale Funnel but doesn't detect other tunnels
  (`docs/reference/studio-local-install.md`). The older web UI is now the classic UI, at `/classic/`
  on the daemon's port, served only to a browser on this computer (`rig ui open --classic`). It's
  unmaintained and best-effort, so never diagnose product behaviour from it.
- **`rig mcp serve`** — how an agent that speaks MCP rather than shell drives OpenRig, and which
  operations are exposed that way. Relevant the moment a tool you are integrating cannot run a
  shell command. Its queue tools (`rig_queue_create`, `rig_queue_show`, `rig_queue_list`,
  `rig_queue_claim`, `rig_queue_update`, `rig_queue_handoff`, `rig_queue_unclaim`) act as the seat
  named by `OPENRIG_SESSION_NAME`, so an agent with no shell can hand work to the team, read the
  closing note as its answer, and pass on or put back work it holds. Since 0.7.30 `rig_queue_claim`
  is titled "Claim a request" and `rig_queue_update` "Mark a request done", and text that said a
  request was "handed on" now says "handed off"; names and behaviour are unchanged, but agents pick
  tools partly by title, so their choices can differ. Since 0.7.30
  `docs/reference/mcp-requests.md` is one short reference for requests through these tools: choosing a
  recipient, one id per request reused on a retry with a readback, what the create warnings mean,
  following a request and its successors, answering items addressed to you, and the errors the tools
  return. Since 0.7.31 `rig_queue_wait` waits for new work addressed to the seat, 45 seconds a call by default
  (`rig mcp serve --wait-ceiling <seconds>` raises the longest one call may ask for), and a connection whose credential names further seats
  (`OPENRIG_SEATS` beside `OPENRIG_SESSION_NAME`, or `rig mcp token add --seats`) lets each conversation choose its
  seat with `rig_join` and pass the handle as `as`; a call without `as` acts as the connection's own seat.
  A wait can't wake a conversation that isn't running. Handles don't expire and work in any chat with the
  same configuration, so conversations that must stay apart need separate grants, and after a grant is
  narrowed to one seat a conversation still passing an old handle acts as that seat without saying so. Since 0.7.28 a question to a
  selected lead can opt in (`lateAnswer: true`) to have the lead's recorded answer sent to the
  connection's person if the wait ends first. Since 0.7.17, for an external
  connection, `rig_queue_show` labels who acted apart from the reader (`viewer`, `item.createdBy`,
  actor labels, with `you` true only for this connection). `rig_queue_show` takes `waitSeconds`
  (0 to 50) to wait while an item is pending or in progress; at the bound it reports a timeout, not
  completion. Every server also offers its coordination guidance for the caller as the resource
  `openrig://reference/coordination`. An embedding uses the supported ESM entry
  `@openrig/cli/mcp.js`, which exports `startMcpHttpServer`; importing it starts nothing, and the
  embedding owns start and close. Its `instructions` option adds an endpoint introduction and
  static resources (`uri`, `name`, `mimeType`, `text`) alongside Core's caller-scoped guidance.
  Its per-request `resolver` can resolve opaque credentials through the embedding's authority
  instead of a grant service or token file. Core checks the resolved seat against the daemon;
  a resolver failure does not fall back to another authority. Unless it declares a webhook
  trigger (below), nothing wakes such an agent; it sees new work when it checks (since 0.7.24 the
  `openrig` plugin's hooks wake Claude Code, and Codex for shell handovers, as described above).
  Since 0.7.24 a stdio `rig mcp serve` keeps serving when the app starts before the daemon, and its
  calls fail until the daemon answers (with `--http`, or with `OPENRIG_URL` set, it still stops). Its tools cover
  the whole delegation loop:
  find its seat, team and lead (`rig_whoami`, `rig_team`), hand work on and follow the handoff's
  successor, find finished work and read its artifact, decide inside a person's decision room,
  follow a restore it started (`rig_restore_status`) and read the event log
  (`rig_telemetry_events`). **`rig mcp serve --http`** serves the same tools to a client on another
  host; `rig mcp token add <name> --seat <session>` gives each caller its own grant, acting as that
  seat, and since 0.7.24 `--allow <object>:<actions>` (repeatable, for example `queue:list,show`)
  offers only those tools. Since 0.7.16 `rig mcp token rotate <name>` gives a file-backed grant a fresh token in place
  (clients must switch; there's no grace window), and on an owner connection the tools whose CLI
  verb takes `--host` accept a `host` for a registered http host. `--grant-service <url>` checks each request's key with an external grant service instead
  of the token file (`--grant-service-header-file` adds one header to each lookup), and
  `--oauth-resource` with `--oauth-issuer` lets an OAuth client discover how to authenticate and
  get a standard challenge; the key and its grant still decide what a caller may do. The rows a
  granted caller's actions write record whose grant acted: attribution, not authentication.
  Clients on MCP protocol revision 2026-07-28 and on the 2025 revisions share the same endpoint.
  With a grant service (experimental and off by default; you serve it to the internet behind
  your own tunnel), `--task-destination <member@rig>` names where a caller's `rig_queue_create`
  goes when it gives no destination, and a seat's name alone resolves within the grant's team. Since
  0.7.14 a plain name finds the seat's actual session (its own name, then its pod-member form, then
  that name's slug, among seats the grant can address): an ambiguous name returns
  `destination_ambiguous` with the candidates, an unknown one `destination_not_found`, and an
  unreadable team `destination_unchecked`. Its person sees each tool's plain title, and under a
  grant service's fair-use limit only new work is held back. A
  grant that names a person (`rig mcp token add <name> --seat <seat> --person <entity_id>`) adds
  `rig_question_list` and `rig_question_answer`, so that person
  answers the team's questions from their assistant, recorded as their answer through that
  connection.
  **An assistant connected this way can be a hosted member of a rig:** mark its roster entry
  `"hosted": true` and `rig_team` lists it with its declared capabilities and caveat, activity
  `unknown`. The server's instructions teach it the loop: its inbox, claiming, closing or handing
  on, and asking a person while keeping the item (it blocks the item on that person, and the
  answer returns it in progress). A roster entry can declare a webhook trigger (`wake.webhook`,
  with secret names, never values): OpenRig then POSTs a pointer to the row when work lands, and a
  2xx records only that the ring was accepted, not that anything woke. When work waits for a
  member nothing can wake, or a rung member doesn't claim it in time, its person is told. Since
  0.7.17, work for a member with no wake trigger has a delivery record reading `awaiting-pickup:` (it
  waits in its queue until the member reads it), not `unroutable:`.
  A hosted member's roster entry shows whether it's checking in: its expected cadence and its last
  check-in, read as checking in, overdue, not yet checked in or checking in on request, and unknown
  when that can't be read. It's a status, never a gate on delivery. Since 0.7.14 `rig ps`,
  `rig_team` and the TUI's tables list connected assistants with that check-in line; since 0.7.15
  the TUI keeps it when a rig's inventory can't be read. An assistant that passes its team's
  display name as `rig_team`'s `rigId` is told to leave `rigId` out to see its own team. Since
  0.7.16, for a caller on an external grant, `rig_team` names the team the way the person knows it
  (from the rig's network roster, or the roster that declares the rig) and each member by its
  roster `label`; a label that breaks the rules is set aside with `label_problem`.
  `rig_team` shows a network participant's seat as `remote`, with activity unknown, and when no
  single lead is named but exactly one roster entry declares `lead_of`, it shows that entry as the
  team's entry point for new work, not a manager of others' work.
  **Internet-facing hosted members are experimental, unsupported, off by default and at your
  own risk.** Local assistants can connect locally. Internet access needs your own TLS tunnel or
  proxy and a narrowly scoped, revocable token; see `reference/hosted-members.md`. Task terminal
  following does not require internet exposure.
- **`reference/daemon-http-clients.md`** — for a program that calls the daemon's HTTP API instead of
  the CLI. It covers the registered people, a person's open updates, a rig's outbox (every seat's
  messages, newest first) in one request, Slack channels and people without holding the bot token, and opt-in decision revisions,
  where a stale `expectedRevision` gets 409 and writes nothing.
- **`rig skill loadout --runtime <claude-code|codex>`** — inspect the exact catalog revision,
  selectors, target, and current/missing/shadowed/conflicting state for one working directory.
  `--apply` writes only the managed ownership set, is idempotent, and refuses local edits or
  unowned collisions. `--seat <session|self>` does the same for one seat's own skills, which a
  Claude or Codex team seat keeps in its own storage outside the project. Launch delivers a
  selected plugin's skills there (into `.claude/skills/` or `.agents/skills/` only for a seat
  without that storage), so don't copy them by hand; read the `plugin_skill_*` warnings if one
  is missing. TDD is no longer a default skill.
- **`on_restore: follow_source`** on a spec's `resources.skills[]` entry refreshes that skill from its source when
  a Claude or Codex seat is restored, keeping its conversation, while the seat's copy is still what OpenRig wrote: an
  edited, unrecorded or linked copy is kept and named, and a source that can't be read leaves the saved copy.
  `keep_saved`, the default, keeps the saved copy, but a missing file comes back only from a source that still has the
  bytes OpenRig wrote: a file whose source changed after `rig down` stays missing, named in the restore's warnings,
  even when the rest of the skill (its `SKILL.md`, say) is unchanged. Since 0.7.16 OpenRig's own packaged skills
  (the vendored openrig-core plugin's, in a seat's loadout) follow the current packaged source on restore by default,
  under the same rule: an edited, unrecorded or linked copy, or one recorded from another source, is kept and named.
  A skill the seat's profile selects itself keeps its own restore policy.
- **`rig startup-proof submit`** — answer an explicitly selected authenticated startup challenge.
  Startup adds no proof exercise by default. Declare `startup_proof` with `authenticated` or
  `none` in the applicable startup layers; see `docs/reference/rig-spec.md#startup-block/startup-proof-selection`.
  Terminal nodes never challenge, and resume/adoption does not create a new challenge.

---

## Crossing them — where the leverage actually is

**Everything above is a single verb answering a single question. Almost every question you
actually have is a JOIN**, and no surface here holds one. This is the part that separates knowing
the list from being able to use it.

**And the joins that matter most cross OUT of `rig`** — into your shell, your subagents, the
database. It is one more set of primitives on a machine full of them.

- **"Who should be working and isn't?"** — `rig ps --nodes` knows who is alive; the queue knows who
  owes. **Neither knows the interesting cell.** Cross them and *alive, holding work, and not
  moving* falls out — which is the actual question behind every "is the rig stuck."
- **"Is that seat stuck or thinking?"** — the row face answers this now (S04 pickup receipts):
  every list/show projection carries a derived `pickup` state — `working`, `needs-input` (claimed,
  and its owner is waiting on input, with the reason: check that before waking it),
  `stalled-after-claim` (with its evidence named: time since meaningful queue change and current
  activity confidence), `parked`, or `unclaimed` — and `rig view show pickup` lists every claimed
  row with it. The old by-hand join
  (capture + `claimedAt` arithmetic + `queue transitions`) is RETIRED as a first move; `rig
  capture` remains the second question (is the pane alive), never the state derivation.
- **"Is this a park or a strand?"** — the row face answers the pickup half: `parked` means the row is blocked,
  whether or not it has a wake; a strand reads `stalled-after-claim` with named evidence. Wake
  health and fired-but-unconsumed diagnosis come from `rig parked`, not the pickup projection.
  `queue transitions` remains the audit trail for WHAT happened, not the tool for deriving pickup.
- **"Did that actually land?"** — `rig queue show <qitemId>` gives a bounded preview,
  original byte size and the exact expansion command. Read the complete original record with
  `rig queue show <qitemId> --full --json`; a preview or a compact list is not the whole body.
  Compact `rig queue list` rows carry `summary`; the fields they leave out are absent, not empty,
  and `fieldsElided` names them. Since 0.7.14 `--tag` (repeatable; every tag must match),
  `--mission` and `--slice` filter exactly, and bounded listings over retained history use indexes.
  A page that stopped at its limit while more rows match says so: `rig queue list` on stderr, and
  MCP `rig_queue_list` only in `structuredContent` (`limit`, `truncated`), not in the text a
  text-only client reads. A page with no such marker (an older daemon sends none) says nothing
  either way, so don't read it as complete.
  Delivery status is separate from content: inspect its receipt before claiming it was consumed.
- **"What am I waiting on?"** — the queue row's `waiting` view derives its owner, exact blocker
  and blocker owner, last meaningful change, activity confidence and next backstop from live
  domain facts. A failed handoff names the delivery ladder before the later unclaimed safety
  net; its due time is earliest eligibility, with suspension or current recovery disposition
  shown explicitly. The executing scheduler still checks live state at that time. A working activity observation is not proof of task progress; unknown stays
  unknown. A repeating wait sends one compact notice per blocker transition, with the existing
  stuck sweep owning a failed or unconsumed notice after the pickup grace. Real changes use the
  event path; scheduler reconciliation repairs missed events. A returned result and its dependent
  resumes share one delivery while retaining their separate rows and receipts.
  For a workflow waiting on a slice outcome, add `--wait-for-proof <slice-scope>` to
  `rig workflow project --exit waiting`: it binds the current proof `attention` revision.
  Proof events invalidate that observation; the authored wait timer repairs a missed event
  by reading the same current proof source. Inspect `rig workflow project --help` for the
  required instance, packet and actor arguments; this opt-in does not accept a slice.
- **"What does this whole corpus say about X?"** — bigger than your window, so do not read it.
  **Fan out**: one region per subagent, N in parallel, each returning a structured report, and you
  read reports rather than sources. **This is the move that beats your own context limit** — it
  changes what is answerable, not just how fast.
- **"Is what I folded actually running?"** — `git` says what is in the tree; `curl -s
  localhost:7433/healthz` says what the daemon is executing. **Folded is not running**, and only
  the cross tells you which you have.

**The pattern, and it generalises well past this list: when a question feels unanswerable, it is
usually one join away.** A second source rarely adds — it multiplies, because it can disambiguate
things the first source cannot express at all.

**Composing is free while you are looking** — searching, counting, tracing, reading. Chain as
aggressively as you like. It earns its danger only when you **mutate**. Be fearless reading and
deliberate writing.

---

## The one to remember when nothing here matches

**`rig --help`**, then `rig <verb> --help`.

This page named most of OpenRig's verbs once. **You will not remember which — you
are meant to remember only that the list is long enough to be worth reading before you build
anything.** The question is never *how do I write this*; it is **does this already exist**.
