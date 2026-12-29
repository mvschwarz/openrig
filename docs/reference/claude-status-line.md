# Custom Claude status line

OpenRig supplies its silent context collector in a managed Claude session's launch
settings when your settings have no custom status line. When adopting an already-running
session, OpenRig checks only the project's `.claude/settings.local.json` for a status line.
If that file has none, OpenRig configures its collector there. To keep your own renderer
and collect telemetry in an adopted session, configure the wrapper below in that file.
If your command does not run the collector, context and
provider usage stop updating, and Claude resume-token capture at adoption or
handover loses its current session evidence. An earlier sidecar can remain and
contain an older session ID; without one, context and capture report
`missing_sidecar`, and provider usage reports `no_statusline_cache_yet` unless an
earlier cache remains. A cache that exists but cannot be read reports
`claude_statusline_cache_unreadable`; a readable cache that carried no rate
limits reports `claude_statusline_cache_had_no_windows`.

## Feed both commands the same input

On macOS, Linux or WSL2, save a wrapper such as this, replacing the two
placeholder paths and `my-statusline` with your actual commands:

```sh
#!/bin/sh
input=$(cat)
printf '%s' "$input" |
  rig claude-context-collector \
    '/instance/home/state/context-usage' \
    '/instance/home/state/provider-usage' >/dev/null 2>&1
printf '%s' "$input" | my-statusline
```

Use the selected instance's `OPENRIG_HOME` for both directories, as in the example.
Keep paths quoted. Save the status line input before running either command, since both need the same JSON.

The stable entry point is:

```sh
rig claude-context-collector <context-output-path-or-dir> [provider-usage-dir]
```

It runs the collector bundled with the installed `rig`, reads the Claude status-line
JSON on stdin, and needs no running daemon or settings change. A target ending in
`.json` is a file; otherwise it is a directory of seat-keyed JSON files. The optional
provider usage target uses the same rule. The collector stays silent on stdout.
It inherits `OPENRIG_SESSION_NAME` for the seat key and `OPENRIG_OCCUPANT_GENERATION`
(or the legacy `RIGGED_OCCUPANT_GENERATION`) for sample identity, along with
`CLAUDE_CODE_AUTO_COMPACT_WINDOW` for the configured budget. Outside a managed seat,
the key falls back to the payload's `session_name`, then `session_id`.

Claude Code's settings documentation says an `env` entry in a Claude settings file replaces
the value Claude inherited, for the session and the subprocesses Claude starts. The status-line
command that runs the collector is one of those subprocesses. So don't set
`OPENRIG_OCCUPANT_GENERATION` or `OPENRIG_SESSION_NAME` in a settings `env` block: OpenRig sets
them for each seat it launches. A stale generation there makes the daemon refuse the seat's
samples as `stale_generation`. An earlier occupant's Claude that is still running and writing
the seat's samples is refused the same way. `rig compact-plan` and
`rig ps --nodes --fields contextUsage --json` report the refusal with the generation the sample
carried. The same documentation says removing an entry doesn't unset it in a running session:
the change takes effect when Claude is next launched.

Existing wrappers invoking `<OpenRig home>/state/claude-context-collector/context-collector.cjs`
continue to work. New wrappers should use the command above.

For a managed launch, add this field in the Claude settings file that owns your renderer.
For an adopted session, add it in the project's `.claude/settings.local.json`. Keep your other settings.

```json
{
  "statusLine": {
    "type": "command",
    "command": "sh '/absolute/path/to/openrig-status-line.sh'"
  }
}
```

Use the renderer command from your user-level configuration in the wrapper. The
collector stays silent and the renderer supplies the visible status line. This
POSIX-shell example applies to WSL2's Linux installation; it does not establish
native Windows support.

## A throttled seat

A seat with `statusline_throttle` (see the rig spec reference) applies the throttle to its launch's collector command.
A status line command of your own, such as the wrapper above, keeps control of that status line.

## Earlier project-local installations

Earlier releases wrote the collector and relay hooks into `.claude/settings.local.json`. Updating the daemon leaves
those entries in place until a managed launch or `rig down` cleans them up. A managed launch preserves the project
collector and relay hooks while an adopted session or an older managed session in the same folder may still rely on them.
Cleanup preserves unrelated settings and leaves malformed files
for the owner. Until cleanup, an ordinary Claude session can read those project-local entries, and the old collector
can take precedence over a status line configured at the user scope.

## Check after an upgrade or instance change

The collector entry point and its arguments above are stable. OpenRig preserves
your wrapper; recheck its output directories after a seat-directory move or an
`OPENRIG_HOME` change.

For managed launches that keep your custom status line, `rig ps --nodes` shows
`statusLineDecision` in JSON and a human status line naming the settings layer
when known. It reports whether a sample has arrived and whether the latest sample
is fresh (less than ten minutes old) or stale. OpenRig adding no collector does
not tell you whether your wrapper collects samples.

After Claude next updates its status line, inspect context usage in `rig ps` or
`rig whoami --full` from the seat. Unknown or stale context is a reason to check
the wrapper; it does not prove the collector is running. For a direct check,
inspect the seat's JSON under the configured `state/context-usage` directory
(since 0.7.31 it's named for the seat, `<seat>.json`, with any character outside
`A-Za-z0-9@._-` written as `_`; a Claude session started without `OPENRIG_SESSION_NAME` is
named for Claude's own session name or id instead. A file from before the upgrade stops updating): its timestamp should advance and its `session_id` should
match the current Claude session. A visible custom status line alone does not verify
collection or end-to-end adoption/handover recovery. The wrapper above suppresses
collector errors; remove its stderr redirection temporarily when diagnosing it.

## Context percentage, Claude's compaction figure and configured budget

OpenRig's context percentage for a Claude seat (`contextUsage.usedPercentage`,
called raw usage here) measures input tokens against the full model context
window, on every Claude Code version:

- Before Claude Code 2.1.336, the status line's `used_percentage` is that
  measure, and OpenRig takes it as sent. It does the same when the version is
  missing or unreadable.
- From 2.1.336, Claude's
  [`used_percentage` counts against the auto-compact window](https://code.claude.com/docs/en/statusline),
  or against the full window when auto-compact is off. OpenRig computes raw usage
  from `total_input_tokens / context_window_size` as a whole percentage, and keeps
  Claude's figure beside it as `contextUsage.compactionUsedPercentage`. If either
  token field is missing, raw usage reads as unknown and Claude's figure is kept.

Claude has already applied its own settings to that figure, so a window set
through `autoCompactWindow` shows in it. `rig ps --nodes`, the graph badge and its
context ring show it beside raw usage (`18% / 69% compaction`); `rig ps` and the
badge leave it out when the two are equal. Seat context details and
`rig whoami --full` show it whenever it is reported. Claude reports a percentage
only, not the window's token count. Before 2.1.336 a window set only through
`autoCompactWindow`, `/autocompact` or `--autocompact` remains unknown.

`rig ps --nodes` also shows a configured-budget percentage when the
collector sees `CLAUDE_CODE_AUTO_COMPACT_WINDOW` as a plain integer from 100,000
to 1,000,000 tokens. The graph badge, its context ring, and seat context details
show the same sampled budget. For example, 150,000 input tokens in a 1M window
with a 200,000-token budget reads as 15% raw and 75% budget. Where Claude's
compaction figure differs from raw usage, `rig ps` and the graph badge show it in
place of the budget percentage.

The budget is capped at the reported model window. It is a configured limit,
not an observed compaction trigger or countdown; OpenRig subtracts no fixed
reserve. The configured budget deliberately leaves other native settings,
defaults, suffix values such as `200k`, and out-of-range values unknown. Suffix
support depends on the Claude version; settings can change during a session.
OpenRig does not inspect native settings files to guess a limit. The CLI omits the
footer when there is neither a budget nor a differing compaction figure; JSON and
seat context details retain the unknown budget. See Claude's
[auto-compaction settings](https://code.claude.com/docs/en/model-config#context-window-and-auto-compaction).

The ratio uses current input, cache-read and cache-creation tokens, excluding
output. Missing, invalid or all-zero current usage leaves the ratio unknown,
including immediately after compaction. Budget data shares the raw sample's
freshness and session/occupant checks. JSON exposes the additional value as
`contextUsage.configuredBudget`, with `tokens`, `usedPercentage` and `source`;
older samples have no known budget.

Managed compaction, automatic or requested, reads Claude's compaction figure when
a sample has one and raw usage otherwise, including when it compares usage with
its threshold. The `warning` and `critical` context states follow the same figure:
the `contextUsage.state` filter, the health summary counts, and the context colors
in the graph and topology views. The main percentage shown stays raw usage, and so
do the `contextUsage.percent` filter, the `context-usage-threshold` watchdog policy
and context-pressure health findings. The configured budget drives none of these.

### Where to set the managed compaction threshold

On Claude Code 2.1.336 and later, `policies.claude_compaction.threshold_percent`
is a percent of Claude's auto-compact window (of the full window when Claude's
auto-compact is off), because managed compaction compares it with Claude's
compaction figure. Claude compacts on its own about 33K tokens below that window.
Claude Code's documentation gives about 367K tokens for a 400K window and about
967K for 1M, which is about 92% and 97%.

OpenRig's preparation turn, which writes the restore map before `/compact`, adds
tokens of its own, so keep the threshold at least about 40K tokens below Claude's
point. That margin is OpenRig's estimate, not a Claude figure. The default of 80
suits windows of 400K and larger. On current Claude models with a native 1M context
window, `auto` typically uses a 400K window, so OpenRig's 80% threshold is about
320K tokens, 47K below Claude's point. `rig compact-plan` shows this room for each
Claude seat (`thresholdRoom` in `--json`) and names the seats where it may be too
small. On a 200K window, use about 60 or lower (120K, about 47K below). That
figure is inferred: Claude's documentation doesn't give the 200K point, and the
same 33K buffer would put it near 167K, about 83%. To compact later, raise Claude's
`autoCompactWindow` first, for example by setting `modelSettings.<model>.autoCompactWindow`
to `750000` in Claude's settings. When that window is already the model's full window,
Claude caps it there, so raise the threshold instead, as long as it still leaves
the room above (about 40K, OpenRig's estimate): on a 1M window, 90 moves the trigger
from 800K to 900K, about 67K below the documented 967K point.

Before 2.1.336, Claude's figure measured the full context window, so a threshold
chosen then fires earlier on 2.1.336 and later whenever the auto-compact window is
smaller than the full window.

## Claude usage-limit detection

The status line supplies subscription usage windows and their reset timestamps.
OpenRig also registers Claude's [`StopFailure` hook](https://code.claude.com/docs/en/hooks#stopfailure),
available since Claude Code 2.1.78. Its exact `error: "rate_limit"` value reports a
provider interruption even when no status line window is available. This path
requires the updated OpenRig hook configuration and the current seat's runtime
and occupant generation. Unknown identity or an expired event cannot trigger a
usage-limit pause; a hook with a newer source timestamp supersedes the event,
regardless of arrival order. The event expires after five minutes in any case.

The hook's other documented `error` values never pause work. Authentication and
billing failures raise attention with their own reason, and every other value reads
as a generic provider error; see the
[agent state taxonomy](agent-state-taxonomy.md#per-seat-attention-in-the-node-inventory).
The hooks reference says `cloud_credential_error` arrives under that name from Claude
Code 2.1.267, and an older Claude reports the same failure as `server_error` or `unknown`.

A helper Claude started from a seat's shell inherits that seat's environment,
so its rate-limit hook is attributed to that seat too. This is appropriate when
the helper uses the same login, since the quota belongs to the account. A
helper on a different login is attributed the same way, so its rate limit can
hold pending handoffs to every seat in that seat's Claude pool for one retry
interval, even when the seat's own login still has room. A reset time the
helper's message states is not used: OpenRig keeps a stated reset only when the
hook's Claude `session_id` is the seat's own resume token, so a helper never
holds the pool past that one interval.

The event carries no usage percentage or account identity. When the seat's own
Claude states when the limit resets (for example `resets Nov 10, 4pm
(America/Sao_Paulo)`, `resets in 2h 30m`, or the older `usage limit
reached|<epoch>`), the hook relay reads that time on the seat's machine and
forwards only the resulting timestamp (`resetsAt`), never the message text. It
reads the reset only after the typed `rate_limit` failure; the text never
decides that a seat is limited. A reset it can't read completely (an unknown or
truncated time zone, an unsupported unit, a date that doesn't exist such as Feb
30) or that is in the past or more than eight days away gives no reset. The
daemon applies the same eight-day bound to any sender.

The event marks the Claude provider pool as limited and preserves a current
`agentActivity.reason` of `usage_limit` over a cached idle reading. It does not
count as a request for human input; a newer permission prompt still takes
precedence in the seat's activity display. Current readings whose windows
conflict retain the existing `explicit_unknown` host diagnosis; an old reading
no longer causes one.

Pending work handled by the wake ladder uses the existing local Claude pool
(the one-account-per-host assumption), with separate pools for seats that
declare different Claude config directories. If reset windows conflict within
a proposed shared pool, only the seats reporting exhaustion are held; another
seat's pending handoffs can still retry. An exhausted status line window with
a known reset supplies the timer, and so does a reset the seat's own typed
failure stated (`provider-reset`). Otherwise a typed failure uses
`queue.wake_retry_interval_seconds` (default 300) from the event time, plus the
existing wake jitter, and records `config-fallback`. That is a retry time, not a
claim that the provider's quota will reset then. The timer releases the shared
blocker once and retains the existing durable wake delivery behavior.

A parked row's watchdog wake that a Claude seat refuses at its usage-limit
menu records `usage limit until <reset>` and retries at that stated reset,
when OpenRig holds the seat's own typed usage-limit report with a readable
reset. Otherwise, and for a Codex seat, the ordinary retry applies. The hold
is rechecked: a seat that recovers is retried sooner, and a changed or
unreadable report returns to the ordinary retry, so the wake can come before
the stated reset.

Authentication, billing and overloaded errors are not classified as usage
limits. Claude limit banners are not scraped from the terminal, and older
runtimes or failures that do not emit this hook still depend on status line
data. Without either
source, provider usage remains unknown.
