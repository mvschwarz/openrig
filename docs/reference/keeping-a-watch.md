# Keeping a Watch for a Person

**How an operator turns "remind me in 20 minutes" or "tell me when X happens, check every hour" into a watch it
keeps, using today's queue commands.** The person speaks in sentences. They never see YAML, a job ID or a policy name
unless they ask.

> **Status (0.7.0).** The kernel operator's role guidance points here: when a person asks it to watch something or
> remind them, it reads this page (installed at `$OPENRIG_HOME/reference/keeping-a-watch.md`) first. The earlier
> procedure for create, set aside, fire, re-arm, list, change, stop, restart and handover was exercised with the CLI
> on an isolated private daemon. The blocked-create command added below has CLI request and daemon route tests, but no
> test runs this page's command from the CLI to a daemon. A native run with a real operator, install and channel has
> **not** been run yet.
> The usage warning's command and field names are checked against the served command on a test fixture; it hasn't
> been run as a watch.

## The shape

A watch is a **queue task the operator owns**, set aside with a **one-shot timer**:

1. The person asks. The operator creates one task for itself and sets it aside with `--wake-after`.
2. The timer fires once and wakes the operator. The operator reads the task and checks the condition.
3. Then it tells the person, re-arms the timer, or both. **A timer fires once: a watch that isn't re-armed goes
   quiet.**

OpenRig keeps the record and the timer. The operator does the judgment: what to check, and whether it's worth telling
the person.

## Before you set one: can you reach the person?

Run `rig gateway human list --json`. A watch tells the person through the registered human channel (Slack today,
also shown in the TUI Feed), at `<entityId>@external`. **A terminal is never a person's address.** If no human is
registered, say so now, before setting anything up: a watch that can't reach them is a watch they'll never hear from.

## Setting a watch

**1. Write the task body for a successor.** You may be restarted, compacted or replaced before the watch ends. A new
operator must be able to act from the task alone. Put these in the body:

```markdown
Person's words: "Tell me when the release PR merges; check every hour."
Check: `gh pr view <n> --json state` — met when state is MERGED.
Interval: 1h.
Tell them: <entityId>@external (human channel), once, when met.
Stop: after telling them once, or when they say stop.
Unknown: not said yet.
```

**2. Create it for yourself, already blocked on the condition and timer.** The `watch` tag lets you list it later.
`<your session>` is your session name from `rig whoami --json`:

```bash
rig queue create --destination <your session> --tags watch \
  --summary "Watch: tell <person> when the release PR merges (hourly)" --body-file <file> \
  --blocked-on external:<what you check> --wake-after 1h --full --json
```

`--blocked-on` uses the same blocker meaning as `queue block` and `queue update`. Here,
`external:<what>` names the outside thing you are waiting on. The timer first fires after the interval, not now.

An older daemon may save this row as pending, where the owner or scheduler can start work early. The create request suppresses the direct nudge, but it cannot prevent later pickup. A current daemon that forwards the create to an older one adds a warning. An older daemon you reach directly may send none.

In the full create response, look for a `blocked` row with an explicit `"parkWarning": null` and no warning that the supplied body was not saved. A missing `parkWarning` in the full response leaves the park unconfirmed. Compact output omits that null field. Look for `park: confirmed` in compact text or for `wake.detail` saying the returned row confirms the blocked state in compact JSON.

**3. Check the saved row before you promise the schedule.** Run `rig queue show <task> --full --json`. Confirm that the row is `blocked` and its `blockedOn` value matches the condition. The `waiting.nextBackstop` field reports a backstop. A matching `watchdog:` interval alone does not prove that this request's one-shot timer is live. Require confirmation from the create response and a successful read of the saved row before promising the schedule. Do not create the watch again.

**4. Say back what you set, in one or two plain lines:** what you'll check, how often, how they'll be told, and when
it stops. For example: "I'll check the release PR every hour and message you here once it merges. Then I'll stop."

A plain reminder ("remind me in 20 minutes to look at the release notes") is the same with no condition. Set it aside
with `--wake-after 20m`, and when it fires, tell them and close it.

## Every time the timer fires: read the record first

When the timer's message arrives, **run `rig queue show <task> --full --json` before doing anything.** A message already
on its way can still arrive after the watch was stopped or changed. If the task is no longer set aside (done, canceled, or replaced),
do nothing.

Otherwise, check the condition, then do exactly one of these:

| What you found | Do |
|---|---|
| **Met, and the watch was "once"** | Tell the person (below), then close: `rig queue update <task> --state done --closure-reason no-follow-on --note "<what you saw>"` |
| **Met, and it's "every time"** | Tell the person, then re-arm |
| **Not met** | Re-arm. Say nothing to the person: never send "nothing yet" |
| **Can't tell** (no fresh reading) | The first time, tell them once that you can't tell, and why. Record that in a note (`Unknown: said <time>`), then re-arm. **Never say "all fine" for an unknown.** Stay quiet on later unknowns until the reading returns or changes |

**Re-arm** by setting it aside again with a fresh timer:

```bash
rig queue block <task> --on external:<what> --wake-after 1h --note "checked <time>: not met"
```

A new set-aside replaces the old one and retires any earlier timer, so a task never carries two live timers.

When `rig queue block` gets both, it records the continuation first and the note after a blank line.
A wake's preview of the continuation shows both, so keep the note short.

Each check costs one of your turns on the person's subscription. **Use the longest interval that serves the ask.**

## Telling the person

```bash
rig queue create --destination <entityId>@external --human-intent update \
  --summary "<subject>" --body-file <brief> --evidence-ref <watch task id> --verify --json
```

- Always pass `--evidence-ref`; the watch task's ID is a durable pointer the person can open.
- Later messages about the same watch can thread with `--reply-to <earlier message's id>`.
- **`posted` means the connector posted it, not that they read it.** Don't say they saw it.
- **If delivery fails or is indeterminate,** inspect that task before anything else. Never resend blindly.

## If the timer cannot reach its recipient

A `periodic-reminder` occurrence that definitely fails before input remains owed. The watchdog
retries through its existing loop, using `queue.wake_retry_interval_seconds` and
`queue.wake_retry_cap` (by default, three retries five minutes apart). A failed attempt does not
advance the reminder to its next regular cycle. A confirmed send advances the normal interval;
recovery does not replay every elapsed cycle.

`rig watchdog show <jobId> --json` includes the failed attempt, its retained outbox IDs, retry
time and next action. If input may have reached the recipient, that occurrence ends unconfirmed
and is not automatically sent again. Inspect the recipient and exact outbox record before any
manual replay. A recurring reminder keeps its next normal cycle under a new occurrence identity. A confirmed receipt survives a daemon restart, so
finishing its accounting does not type the same occurrence twice.

Exhausted retries end only the failed occurrence, with its cause and next action; a recurring
reminder keeps its next normal cycle, and a permanent transport failure leaves it a terminal job:
correct the destination and register a replacement reminder. A one-shot park timer (`--wake-after`)
has no later cycle, so neither the retry limit nor a permanent transport failure ends it while its
task is still set aside: each failure before input is recorded on the parked row while the timer
stays armed, and it retries until it's delivered or the park ends. If input may have reached the
seat, it records the unconfirmed wake on the parked row and ends. Deliberately held
input keeps its existing retained-message custody. Condition watches and parked-owner policy
behavior are unchanged. This does not replay failed occurrences recorded by older versions.

If the duty an occurrence asked for was done another way (the reminder couldn't reach its seat and another agent
covered it), record that instead of letting it retry:

```bash
rig watchdog fulfill <jobId> --occurrence <occurrenceId> \
  --evidence "report written at /path/to/report.md" --reason "the seat was unreachable; its lead covered it"
```

`rig watchdog status <jobId>` shows the recent occurrences and their ids. That occurrence's retries stop and it is
counted once; the job keeps its owner, target, interval and next due time, and a stopped or paused job stays so. It
records the work as done, never as a delivered reminder: the occurrence's earlier tries keep their own results. Only a
`periodic-reminder` job's occurrence can be recorded this way.

## "What are you watching for me?"

List **every active state**, not just set-aside ones. A watch being checked can be in progress, and a new one can be
pending:

```bash
rig queue list --owned --state pending,in-progress,blocked --full --limit 200 -o json
```

Then keep the tasks tagged `watch`. Two rules:

- **Check that the number of tasks returned is below the limit.** The limit applies before you filter by tag. If you got
  exactly the limit, raise it and list again. **Never report "no watch" from a page that was cut off.**
- **Use `--full`.** Compact output leaves out the body and the waiting view.

For each watch, say what it checks, how often, how they'll be told, and the next check. The next check is
`waiting.nextBackstop.dueAt` when `waiting.nextBackstop.mechanism` starts with `watchdog:`. If a set-aside watch shows
no timed backstop instead, its timer has fired and wasn't re-armed. Check it now and re-arm it.

Answer from the records, so a second reader would give the same list.

## Changing or stopping a watch

| The person says | Do |
|---|---|
| **"Check every 2 hours instead"** | Re-arm with the new interval and a note saying what changed: `rig queue block <task> --on external:<what> --wake-after 2h --note "<person's words>"` |
| **"Keep waiting, but stop the timer"** (wait on the event alone) | `rig queue clear-timer <task>`. The task stays set aside on `external:<what>` with its body and history, nothing is resumed, and only that task's own timer is cleared. Nothing wakes it on a timer after that, so check it yourself when the event comes |
| **"Watch Y instead"** (what's checked changes) | A task's body can't be edited. Create the new watch, then retire the old one: `rig queue update <old> --state canceled --closure-reason superseded --closure-target <new> --note "<person's words>"` |
| **"Stop watching that"** | `rig queue update <task> --state canceled --note "<person's words>"`. Leaving the set-aside state retires its timer. A plain cancel takes no other closure fields |

Tell the person in one line what changed. After a stop, take no further action for that watch.

## Across a restart or handover

A set-aside watch's current timer is **kept** when the operator is restarted or replaced, and it fires at whoever is
the operator next. That's why the body must stand alone.

**One gap:** a timer fires once. If the operator is replaced **after a fire and before the re-arm**, the successor
inherits a set-aside watch with no live timer. OpenRig's idle-owner check may remind the new operator once, but only
under some conditions, with no delay guarantee. So:

- **Re-arm promptly** after every fire.
- **After a restart or handover, list your watches** (above) and re-arm any that show no timed backstop.
- **Handing a watch to another session** (`rig queue handoff <task> --to <session>`) closes the old task and retires its
  timer (unless another task shares that timer through `--wake-watchdog`; a watch set up as above never does). The new
  task arrives pending, with its body and `watch` tag but no timer: the new owner sets it aside again with a fresh
  timer using the **Re-arm** command (`rig queue block <task> --on external:<what> --wake-after <interval>`).

**Registered watchdog jobs.** A seat handover also stops the armed watchdog jobs that the retiring occupant registered
to wake its own seat, so a stale reminder doesn't fire into the successor's context. The occupant that registered a
job is the generation OpenRig recorded for its `--registered-by` session at registration (`registeredByGeneration` in
`rig watchdog show`). What a handover does to each kind of job:

| Job | At a handover |
|---|---|
| Armed job the retiring occupant registered that wakes this seat, such as a `periodic-reminder`, other than the two kinds kept below | **Stopped.** Its `terminalReason` reads `registering generation retired (seat handover)` |
| Job the retiring occupant registered to wake another seat | Kept |
| Job another session registered to wake this seat | Kept |
| A blocked task's current `queue block` timer | Kept, as above |
| A `workflow-keepalive` job | Kept |
| A job with no registering generation recorded, even if it names a `registeredBySession` | Kept |

If OpenRig doesn't know the retiring occupant's generation, it stops nothing. A fresh replacement of a seat and a
runtime switch run the same cleanup, so a stopped job's `terminalReason` also reads `(seat handover)` after
`rig seat launch --fresh` or a runtime switch, though no handover ran.

A stopped job stays stopped, so the successor registers again the wakes it still needs:

- **Check the active jobs first:** `rig watchdog list --full` shows the active jobs. A wake that is still active needs
  no new job, and a second one would fire twice.
- **List the stopped jobs:** `rig watchdog list --all --full`. This is the whole history: every job stopped by this
  handover and by every earlier one, with the same `terminalReason` and no stop time. Without `--full`, the list
  returns at most 100 records by default, actionable jobs first, so a stopped job can be left out. To see only the
  jobs that wake your own seat, add `--target <your session>` (with `--state stopped` for only the stopped ones); the
  daemon then sends just those jobs.
- **Decide which of them you still need.** No field says which handover stopped a job. OpenRig doesn't show a successor
  its predecessor's generation, and `registeredAt` is when the job was registered, not when it stopped: if your
  predecessor registered nothing, the newest stopped job is from an older tenure. Jobs that share a
  `registeredByGeneration` were registered by the same tenure, which helps you read them as a set. Use your handover
  packet to judge which wakes the seat still needs, and register only those.
- **Read each one:** `rig watchdog show <jobId>` gives its policy, target and spec.
- **Register it again** with `rig watchdog register` (see [Recurring reminders for agents](#recurring-reminders-for-agents)).
  Register a job's prerequisite first, as below.

**A job that requires another.** A `context-usage-threshold` job registered with `--requires-job <jobId>` fires only
after that job has fired for the current occupant. A stopped job never fires, and registering it again makes a new job
with a new id, so a job that still names the stopped one's id never fires, and registration accepts that id without
an error. So register the prerequisite first, then register each job that requires it with
`--requires-job <the new id>`. A job the handover kept can name a prerequisite it stopped, and it can't be pointed
at another: `rig watchdog update` changes a job's interval or message, not its `requires`. Stop it with
`rig watchdog stop <jobId>` and register it again with the new id. The full records show each job's `requiresJobId`.

## A usage warning: "warn me when my allowance runs low"

This is a conditional watch like any other: the same task, timer, re-arm, stop and human channel. Only the check is
specific.

**The check is `rig provider status --all-hosts --json`.** It returns what every registered machine already holds,
this one included, and never starts a read on any account. With no host registry it covers this machine only, and
says so. Use it rather than the single-machine `rig provider status --json`: one allowance used from several
machines appears once, with each machine's own observation beside it, so you can't count it twice. If it answers that
usage windows are off, tell the person that before setting the watch, as you would an unreachable channel.

For a Claude login supplied by `CLAUDE_CODE_OAUTH_TOKEN`, an explicit one-credential read is available:

```sh
rig provider status --refresh --provider claude --claude-token-file /absolute/private/personal.token --credential-label Personal
```

The file must be readable by the daemon, regular, at most 8 KiB, and contain only the token. Ownership by the daemon user and mode 0600 or
0400 are recommended; different ownership, broader permissions and symlinks produce warnings, not refusals. Provision it through your existing credential
custody; never put token values in arguments, seat environment settings, evidence or a queue item. The path is on the selected daemon's
machine. Repeat the command for another labelled file when you want to compare subscriptions. This option does not fan out with
`--all-hosts` or `--hosts`.

**Each token refresh spends one model turn.** Status and TUI reads show the cached result and never probe. A timeout or refusal does not
prove no allowance was spent. The probe uses a temporary home/config/work directory and a single Haiku turn, with CLI flags requesting no tools, hooks or MCP. Unsupported CLI flags or missing events are reported as failures/unknown, not as free capacity. The event format is evidenced on
Claude Code 2.1.310; other versions may report different fields. These are credential labels you supplied, not provider-verified account
names, and do not prove a running seat uses that credential. The ordinary status-line sample/account join remains unproven.

Only actually reported window percentages and resets are measurements. A rejected window can have an unknown percentage; overage rejection
is separate from subscription rejection. Readings and their times survive daemon restart, marked historical until refreshed. Files with
different references/labels stay separate; equal resets or matching labels on another host never establish one allowance or extra room.

A Codex row also carries `items[].observations[].row.codexCredits`: the credit and spend-control facts Codex's
`account/rateLimits/read` reported for that bucket, kept as reported (the `credits.` names below are under it):
- `credits.hasCredits` and `credits.unlimited`;
- `credits.balance`, the provider's string, with no currency or precision read into it;
- `items[].observations[].row.codexCredits.spendControlReached`.

A value Codex didn't report (missing, null, or not of the schema's type) is `null`, never `false`.

The facts belong to that row's account and bucket, and carry their own `observedAt` and `freshness`, aged like the
windows. A reading from before a restart, superseded by a later read, older than a failed refresh, or more than
15 minutes old is never current.

`items[].observations[].row.codexCredits.creditAvailability` is `available` or `unavailable` only from a reported
`credits.hasCredits` on a fresh reading; otherwise it is `unknown`, with
`items[].observations[].row.codexCredits.availabilityReason` saying why.

These facts say nothing about whether a request used credits or whether a seat can run, and nothing acts on them. The
plain view prints them on one `credits:` line under the row. An older daemon's rows don't carry the field.

A Claude row read by the token probe carries `items[].observations[].row.claudeCredits`, printed on its own `credits:`
line. Its `creditAvailability` and `availabilityReason` come only from the overage status a fresh probe reported:
`allowed` or `allowed_warning` is `available`, `rejected` is `unavailable`, anything else is `unknown`. It says what the
provider reported, not that credits remain or that any were used. `--all-hosts` shows it only for the machine you run
the check on. It doesn't accept token-probe rows from other machines yet: a machine that serves one reads as
`unavailable` there with none of its rows, and its `hosts[].usageReason` says the shape isn't recognized.

**Never put `--refresh` in the timer's check.** `rig provider status --all-hosts --refresh` starts a native read on
every machine of that daemon's own login: its Codex login's usage windows and its Claude login's identity, not each
seat's account. Run it only when the person asks for a fresh reading now.

**Choose the allowance with the person once, and write its identity into the body.**
- **The allowance:** its `items[].key` and `items[].provider`, read from one run of the check. Show them the allowance
  by its label in the plain `rig provider status --all-hosts` view, never a key they have to type. An item whose key
  is null (a login that hasn't been identified) can't be watched: say so, and offer to watch it once it's identified.
- **For Codex, the login email too:** `items[].observations[].row.identity.email`, shown on each machine's line in the
  plain view. The same Codex account can appear as more than one item with the same key, one per login email (or none)
  it was seen under. So on each fire, use the one item whose key matches and whose observations carry the recorded
  email. If none or several do, you can't tell. A Codex allowance whose login email is missing can't be pinned this
  way, so it stays can't tell. A changed email isn't followed: if the person's login email changes, set the watch
  again with them.
- **The window:** `items[].observations[].row.windows[].window`. Claude's are `five_hour` and `weekly`; Codex's are
  `primary` and `secondary`, with `items[].observations[].row.windows[].durationMins` saying which is which.
- **The threshold:** on `items[].observations[].row.windows[].remainingPercent`. It's a percentage, and no absolute
  amount is served. Remaining is 100 minus `items[].observations[].row.windows[].usedPercent`. Both are null when the
  machine reported no usage for the window. Remaining alone is null when the reported percentage isn't from 0 to 100.

**What each part of the answer means:**

| Field | What it tells you |
|---|---|
| `items[].linkage` | `single`: one machine saw it. `same`: several machines saw one allowance. Compare their observations; **never add or average them**. `conflict`: the machines' fresh observations disagree (their reset times are more than 60 s apart); every observation is kept and none is chosen. `unknown`: the same id seen under another login, or with no login email, and not merged with it. `items[].notes` says why. For Codex, the one item carrying the person's recorded key and email is still theirs: its `unknown` is about the other login's item (see the decision). Any other `unknown` item is not theirs to watch |
| `items[].observations[].hostId`, `items[].observations[].readAt` | Which machine the observation is from, and when this daemon read it |
| `items[].observations[].row.windows[].observedAt` | When that machine's reading was taken: the time to tell the person |
| `items[].observations[].row.windows[].resetsAt` | When that window resets: tell the person this too |
| `items[].observations[].row.windows[].freshness` | `fresh`, `stale` or `unavailable`, with `items[].observations[].row.windows[].freshnessReason` saying why. A reading is fresh for 15 minutes |
| `items[].observations[].row.windows[].level` | The served level, with `items[].observations[].row.windows[].levelReason`. Compare the person's threshold, not this level. But **`unknown` means the number can't be used**: no usage was reported, the window's reset time has passed (the number is from before it), or Claude seats report different windows (possibly different logins) |
| `items[].observations[].row.lastRefresh` | **Codex:** that machine's last native read. When `items[].observations[].row.lastRefresh.outcome` is `failed`, the reading it kept is older and reads `stale`. **Claude:** the last read of the daemon's own Claude login (its identity) only. Claude's windows come from the seats' status-line readings at their own times, so they can stay `fresh` beside a failed identity read |
| `items[].observations[].row.identityNote` | **Claude:** which login the identity is (as of the last identity read) and which seats the windows came from. The windows aren't proven to be that login. Say so when you tell the person |
| `hosts[].usage`, `hosts[].usageReason` | Whether each machine's usage was read: `served`, `off`, `older` or `unavailable`, and why. A machine that wasn't read contributes nothing, never a zero |
| `hosts[].lastRefresh` | The last refresh started from here for that machine, per provider. A `failed` one sits beside the older observation the machine kept |
| `seatAccounts[].seats[].configured`, `seatAccounts[].seats[].allowance` | The account each seat is **configured** to use. `seatAccounts[].seats[].allowance.linked` is always false: configuration isn't proof of which allowance a running seat draws on, or that a Claude seat's windows are the identity's login. Never tell the person a seat uses this allowance because of it |
| `seatAccounts[].seats[].observed` | What the seat itself was seen reporting: whether its status line has sent windows and when (`seatAccounts[].seats[].observed.lastSampledAt`), and `seatAccounts[].seats[].observed.differsFrom`, the seats whose readings disagree with it. Observed facts, still not a link to an allowance |

**The decision on each fire,** using the table in "Every time the timer fires". A usable reading is a `fresh`
observation of the chosen window whose `level` isn't `unknown` and whose `remainingPercent` is a number.
- **Met:** a usable reading is below the threshold. Tell them the lowest one, with its machine, `observedAt` and
  `resetsAt`. If the linkage is `conflict`, also tell them the machines disagree, from `items[].notes`, rather than
  presenting the lowest as the reading.
- **Not met:** every usable reading is at or above the threshold, and there is at least one.
- **Another login on the same Codex account:** when the item matched by key and recorded email has `items[].notes`
  saying the account is also observed under another login email (or with none), its linkage reads `unknown` on one
  machine, or `same` on several. Use its own usable readings as above. When you tell the person, say that login's
  observations are unlinked: not added, and not merged.
- **Can't tell:** no usable reading: none `fresh`, or the fresh ones have `level` `unknown` or a null
  `remainingPercent` (an `exhausted` window can have one). Also when the allowance is missing from the answer or its key
  is null, or (Codex) no login email was recorded, or no item, or more than one, carries both the key and the recorded
  email. Use the once-then-quiet unknown rule, and give the reason (`freshnessReason`, `levelReason`, or the
  machine's `usageReason`).

The task body, for the person's own allowance, window and threshold:

```markdown
Person's words: "Warn me when my Claude allowance drops below 20% of its 5-hour window; check every 30 minutes."
Check: `rig provider status --all-hosts --json` (served readings only; never --refresh).
Allowance: key <allowance key>, provider claude, window five_hour. Chosen with the person.
(For Codex, also: login email <email shown in the label>.)
Usable: a fresh observation of that window whose level isn't unknown and whose remainingPercent is a number.
Met: a usable reading with remainingPercent below 20. Report the lowest, with its machine, observedAt and resetsAt.
Never add machines' numbers. If the linkage is conflict, say the machines disagree (items[].notes).
Claude: say the windows come from seats' status lines and aren't proven to be the identity's login (identityNote).
Codex: the one item with the recorded key and email is theirs even if its linkage is unknown; say the other login's
observations are unlinked (items[].notes).
Can't tell: no usable reading (none fresh, level unknown or remainingPercent null: give its levelReason), the allowance
missing or its key null, or (Codex) no email recorded, or no item, or more than one, carries both the key and the
recorded email. Give the reason.
Interval: 30m.
Tell them: <entityId>@external (human channel), once, when met.
Stop: after telling them once, or when they say stop.
Unknown: not said yet.
```

## What not to use

- **`rig watchdog register --policy periodic-reminder` for a person's watch.** It repeats every interval until it's
  stopped (the first fire comes one interval after you register it), and it can stop when the agent that registered it
  is replaced, if it wakes that same agent (which jobs stop is in
  [Across a restart or handover](#across-a-restart-or-handover)). It's fine for agent-to-agent reminders. Your own
  watch timers also show as `periodic-reminder` in `rig watchdog list`: that's the one-shot timer `--wake-after` arms,
  not a registered repeating reminder. It's retired
  after delivery, when the occurrence ends, or when the task stops being set aside. A wake held back because you were typing (a retained
  delivery) wasn't delivered, so it doesn't use the timer up. A failure known to have happened before input reached
  the seat also keeps the same wake owed and retries on the existing cadence until delivery or the park ends. If input
  may have reached the seat, the occurrence ends without automatic replay; inspect the receipt before retrying.
  A timer another task shares through `--wake-watchdog` stays live for that task when this task is
  handed off or stopped, and a held-back wake doesn't use it up. Once this task's park has ended, though,
  a failure before input to that task is retried only up to `queue.wake_retry_cap` times (a permanent
  transport failure ends it at once), and then the timer ends. None of this is a delivery guarantee.
- **An agent's context as "usage".** `context-usage-threshold` measures an agent's own context, not an account's
  allowance: its transcript bytes, or the tokens or percent of its context window in its usage samples
  (`--threshold-tokens`, `--threshold-percent`); it can also fire on the occupant's observed compaction count or on the floor in tokens after its latest compaction (`--threshold-compactions`, `--threshold-floor-tokens`), which read the observed compactions, not the current usage sample, and which need a recorded OpenRig launch of the seat (a seat adopted or attached without a recorded OpenRig launch has none: its watch says so once per occupant and doesn't act). On Claude Code 2.1.336 and later the percent is a share of the
  model's full window, so where Claude's auto-compact window is smaller it reads lower, and fires later, than Claude's
  own compaction figure. The watchdog reads a current runner- or harness-reported context observation for the current
  generation; a stale observation is reported as stale, not silently discarded, and a count without a known window
  stays a token count. For an allowance, see "A usage warning" above.

## Recurring reminders for agents

An agent-to-agent reminder can repeat until stopped. This is separate from
[a person's one-shot watch](#setting-a-watch), which uses `rig queue block --wake-after`.

Save this as `periodic-reminder.yaml`, replacing the example session names with your own:

```yaml
policy: periodic-reminder
target:
  session: worker@my-team
message: "Finish the current action, then check the pending work."
```

Register it with all five required flags:

```bash
rig watchdog register --spec periodic-reminder.yaml --policy periodic-reminder \
  --target-session worker@my-team --interval-seconds 600 \
  --registered-by coordinator@my-team
```

At registration, `--policy` selects the policy; the YAML `policy` field is not the
selector. YAML `target.session` takes precedence over `--target-session`, so keep them
aligned. If YAML omits the target, the CLI target is the fallback. Put a non-empty
`message` in YAML: `--message` is a shortcut only for `context-usage-threshold`.
The first reminder is due after the interval; this example repeats every 600 seconds.

### Pausing a reminder while the team is parked

`rig watchdog stop` is permanent. To keep a reminder but leave it quiet for a while, pause it:

```bash
rig watchdog pause <jobId> --until 66h --reason "team parked until the usage window resets"
rig watchdog resume <jobId>
```

A paused job keeps its id, history, target and queue attachments, and it doesn't fire until it is resumed by hand or
at `--until`. It stays `active` in `rig watchdog list`, with `pausedAt` (and `pausedUntil`) shown. Without `--until` it
stays paused until you resume it.

When it resumes, its schedule starts again from that moment: it next fires one interval later, and the runs it missed
while paused are not replayed. Nothing fires at the resume, except that a wake already marked on it (a blocker change on a queue wait) wakes its owner once at the next pass. The answer to `pause` and to `resume` says when it next fires.
Pausing a paused job again replaces its end time.

`--until` takes a duration from now (`90m`, `12h`, `72h`, the `--wake-after` form), `HH:MM` (its next occurrence in
the local time of the machine running the command) or an ISO time with an offset (`2026-12-26T09:00:00-05:00`).

To pause every plain reminder that wakes a rig's seats, or one seat, use `--rig` or `--session`:

```bash
rig watchdog pause --rig my-team --until 72h
rig watchdog pause --session orch@my-team
rig watchdog resume --rig my-team
```

These pause only `periodic-reminder` jobs, whether registered with `rig watchdog register` or declared in the rig
spec. They leave running, and list with the reason: recovery and delivery jobs (every other policy), queue timers and
waits (`rig queue block`), a reminder attached to a blocked row, a delivery drain's review reminder, daemon-managed
jobs and jobs already paused. Pause one of those by its id if you mean to; the answer then says what the job does.
`--rig` matches a recipient written `member@rig`, so a recipient on another host (`member@rig@host`) isn't matched by `--rig rig`; use
`--session member@rig@host` or the id. `resume --rig` or `--session` lifts every paused job the same selector would pause (a
plain reminder paused by its id included) and lists any other paused job that wakes those seats, such as a recovery
job paused by its id, as still paused, to resume by its id. OpenRig never pauses a job on
its own.

## Telling a lead when a seat sits idle

The `idle-lead-notice` watchdog tells a seat's lead, once per idle spell, that the seat has been sitting at its prompt
with no open or held queue work for longer than a threshold. It's off until you register it, and it never starts, stops
or assigns anything: it creates one ordinary queue row at the lead, who gives the seat a task or closes the row.

The lead is the seat's one `delegates_to` parent. A seat with no single parent uses its one `escalates_to` seat
instead, which may be on another host (`member@rig@host`); see
[fallback escalation across rigs](edge-types.md#fallback-escalation-across-rigs). An idle seat with no lead is noted once
in the job's history and gets no notice.

Save a spec, for example `idle-lead-notice.yaml`:

```yaml
policy: idle-lead-notice
target:
  session: idle-lead-notice@my-team
context:
  thresholdMinutes: 30
```

and register it:

```bash
rig watchdog register --spec idle-lead-notice.yaml --policy idle-lead-notice \
  --target-session idle-lead-notice@my-team --interval-seconds 300 \
  --registered-by coordinator@my-team
```

- **Target.** `idle-lead-notice@<rig>` covers every running seat of that rig. Any other target, such as
  `dev-impl@my-team`, covers that one seat. As with every spec, YAML `target.session` takes precedence over
  `--target-session`, so keep them aligned.
- **Threshold.** `context.thresholdMinutes` is how long a seat must be idle before its lead hears. Leave it out (or give
  anything but a positive number) and it is 60 minutes.
- **What counts as idle.** A seat that is working, standby, stopped or at its usage limit isn't idle, nor is one
  waiting for its person to sign in again or mid-compaction. An unknown or stale reading is never idle. The idle spell
  starts at the later of the seat going idle and its last queue work change.
- **Once per spell.** After a notice, the seat's lead hears about it again only after the seat's work or recorded
  activity changes and it sits idle again; a daemon restart or the lead closing the row doesn't start a new spell.

A rig spec's `watchdogs:` list can't declare this policy yet; register it with `rig watchdog register`. Register a
one-seat watch from another seat, such as the lead: a job the watched seat registered for itself is stopped at that
seat's handover (see [Across a restart or handover](#across-a-restart-or-handover)).
