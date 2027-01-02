# Community harness presets

A community harness is a coding harness an outside contributor maintains. You install it as one small data file, and a
rig member runs it by naming it as its `runtime`. OpenRig doesn't qualify every installed harness. It shows them as community
harnesses; plain presets use screen observations, or the hooks they declare their own script posts, while declared runners
and hosted Pi-RPC programs report their activity.

For what an integration author owns end to end, including a runner's duties and running a harness somewhere else, see
the draft [integration author contracts](author-contracts.md).

## What a community harness gets

What OpenRig does for a plain community-harness seat, capability by capability. **Partly** and **no** mean OpenRig shows that it doesn't know;
it never reads an unsupported capability as idle, working, ready or verified.

| Capability | Supported | How it works, or what you see instead |
|---|---|---|
| Launch | yes | OpenRig types the preset's `command` into the seat's pane, with its variables passed through `/usr/bin/env`. The seat reads as ready once something other than a shell runs in the pane; that's a process check, not proof of which conversation it runs. With `startup_assisted`, the seat reports attention required until a person checks it. |
| Delivery | yes | `rig send` and queue wakes paste the text into the pane and press Enter, as for any seat. A pane that's back at a shell is refused (`target_runtime_unverified`) and nothing is typed. OpenRig doesn't confirm the harness took the message; `rig send --verify` checks the pane afterwards. |
| Identity | when declared | With `launch_result`, the conversation is shown as reported by its launcher; with `names_conversation`, as named by OpenRig. Neither is observed by OpenRig. Without either, the identity is unavailable. |
| Resume | when declared | `resume: true` with one of the two above (see [Reopening a conversation](#reopening-a-conversation-resume-true)). Without it, a resume says `Resume is unsupported: community harness "<name>" is launch-only`, and a restore stops and asks; a seat the snapshot recorded with no occupant (detached when it was taken, as after a reboot) starts fresh with the harness its newest saved session names instead. |
| Activity | partly | Read from the screen only, unless the preset declares hooks. Work and attention the screen shows are kept, but a screen that looks idle reads `unknown`, never idle, because a quiet prompt can be an approval or a pause. A preset that declares the hooks its own script posts ([`activity_hooks`](#hook-reporting-presets-activity_hooks)) has them decide it instead, as a [runner preset](#runner-presets-runner-true)'s own reports do. |
| Context reporting | when declared | With `launch_result` and `context_reports`, OpenRig issues a context-only credential; the harness reports context usage to `/api/activity/hooks`, and the seat reads harness-reported. That credential cannot use the runner channel, permission requests, Pi usage, or the hook bridge. |
| Attention | partly | Read from the screen: a permission question or numbered choice that OpenRig recognizes reads as needing attention, and `rig send` won't type into it. Once the harness prints its next empty prompt (a line holding only `❯`, `›` or `»`) below an answered one, the answered one is history, even while it stays on screen. A prompt it doesn't recognize reads `unknown`. With [declared hooks](#hook-reporting-presets-activity_hooks), a screen reading counts only while it's newer than the latest hook. |
| Approval | no | Approvals stay in the harness's own pane. OpenRig relays none, so a person answers them there. A [runner preset](#runner-presets-runner-true) is the exception: its runner submits the agent's permission requests to OpenRig, which asks a person, and the default is permit (section 7 of the [harness and runner contract](harness-runner-contract.md)). |
| Cancel | no | A plain preset has no live native cancellation consumer. Its own manual controls remain available; `/abort` is ordinary input unless that program defines it. An implemented runner can support the [named native command](harness-runner-contract.md#optional-run-bound-native-input-and-wake-version-1), subject to its own capability and turn mapping. `rig seat stop` and `rig down` end the seat's tmux session; work outside that pane, such as a gateway, has separate custody and lifecycle. List those limits in the preset. Restarting in place and switching harness are refused. |
| Transport | yes | The seat is a tmux pane like any other, so `rig capture`, `rig send` and `--host` work as they do for any seat. |
| Handover | yes | `rig seat handover <seat> --source fresh` (or `rebuild`) launches the successor from the installed preset and records the harness, its runner declaration and any declared conversation on the successor's session, so its next relaunch or restore uses them. A missing preset or a launch wrapper the preset can't apply is refused before the previous occupant is ended. Whether the harness's command starts, signs in or gets ready is known only after that: such a failure leaves the binding unchanged, possibly with an unadopted successor running in the pane, so check it with `rig capture` before acting. `--recover` adopts only Claude Code successors, and a fork handover is refused before anything changes (only Claude Code and Codex conversations can be forked). A seat bound or reconciled onto a community harness, or handed over by an earlier version, has no recorded harness, which a relaunch or restore needs; a fresh handover launches its installed preset and records it. |

**Not placed:** guidance, skills and the model. Set the model in the harness's own
configuration, or let a launcher that opts in take the seat's declared model (`passes_model`, below). Startup files aren't placed either, except as text in the identity turn. If the preset sets `first_input` (below), its startup text files go in the first input, and a launch warns about any file it did not deliver. Without `first_input`, only the first file with an explicit `delivery_hint: send_text` joins the typed identity turn, if it's readable and not empty, and the launch warns about each file that doesn't join.

**Check that the harness answers on its own first.** Before writing a preset, start the harness in a terminal outside OpenRig, with the
same configuration and credentials your launcher will give it, and send it one prompt. Use the folder your launcher gives the seat, not
the harness's default one: the example launchers keep one per seat under `$OPENRIG_HOME/state/<harness>/` (`HERMES_HOME`,
`OPENCLAW_STATE_DIR` or `CURSOR_CONFIG_DIR`), so a check with your own defaults can pass while the seat's setup fails. If no answer comes
back, the problem is in the harness's own setup, such as its model, provider or login, and relaunching an OpenRig seat won't fix it. Fix
it in the harness, then connect it.

## The preset

One YAML file per harness: `$OPENRIG_HOME/community-harnesses/<name>.yaml`. `rig community-harness list` shows what's
installed.

```yaml
format: 1
name: example-harness           # must match the file name: lowercase letters, digits and hyphens
command: example-launch         # one program and its arguments, typed into the seat's pane
maintainer: Example Maintainer
limits:                         # what the maintainer says doesn't work
  - fork unsupported
launch_result: true             # optional: the launcher reports the conversation it created (below)
# names_conversation: true      # optional, instead of launch_result: OpenRig names the conversation (below)
resume: true                    # optional, needs one of those two; declare it only once your harness's resume is checked
startup_assisted: true           # optional: startup submission needs a person's check (below)
first_input: true                # optional: launcher takes the first turn, with every readable startup text file in order, from OPENRIG_FIRST_INPUT (below)
# runner: true                  # optional, needs launch_result: the launcher reports the seat's activity (below)
# passes_model: true            # optional: the launcher takes the seat's declared model from OPENRIG_MODEL (below)
# launch_wrapper: true          # optional: a runner applies OPENRIG_LAUNCH_WRAPPER to its native child (below)
# activity_hooks: [PreToolUse, PostToolUse, Stop]   # optional: the hooks the harness's own hook script posts (below)
# context_reports: true         # optional, needs launch_result: a context-only run-bound credential (below)
```

- **`command`** is a single program and its arguments. Shell syntax such as `|`, `&&`, `;`, redirections or `$(…)`
  is refused: put it in a script and name the script.
- **Built-in runtime names are reserved.** A preset can't replace `claude-code`, `codex` or the other built-ins.
- **Unknown fields are refused,** so a preset written for a newer OpenRig says so instead of half-working.
- **Fork isn't supported, and resume only as described below.** Neither is placing skills or guidance, or startup files other than as text in the identity turn: with `first_input`, the readable, non-empty startup text files that fit its 100 KiB budget; without it, only the first file with an explicit `delivery_hint: send_text`, if it's readable and not empty. Except
  for assisted startup below, the seat is called ready while something other than a shell runs in its pane, which says
  nothing about which conversation it is.

### Member identity, in the launch's environment

Every launch's command gets two more variables through the same `/usr/bin/env`, whatever the preset declares:

- **`OPENRIG_AGENT_LOGICAL_ID`** - the member's logical ID.
- **`OPENRIG_PERMISSION_POLICY`** - the member's own permission-policy REFERENCE (`builtin:<name>` or a path), not its
  resolved policy. A custom reference is relative to the declaring spec's directory. It's absent when the member has no
  override of its own, even when the rig carries a default policy - absence here means "no override on this member",
  never "no policy at all".

### An intentionally separate OpenRig home

A launcher may deliberately give its community harness a private `OPENRIG_HOME`.
That also changes where native CLI configuration and its default workspace,
System World manifest and skill catalog are found. A new home does not inherit
the original instance's project selection or copy its libraries. Configure the
private home's `config.json`; do not put reserved `OPENRIG_*` overrides in a rig
member's `env`, or change the seat's runtime to Claude Code or Codex.

Have the integration owner identify the intended project, the instance's selected
System World manifest and its referenced packs and skills. Use explicit,
non-secret sources already readable within the seat's filesystem boundary.
A scoped workspace catalog can name just this project's root. Keep the existing
instance connection and OpenRig-supplied seat identity; a private home is not a
request to start another daemon. If that connection needs authentication, the
integration must retain its existing authorized connection mechanism, rather
than copy a terminal token, credentials or the original home's other state.

In a shell already using the private home, these existing settings select the
sources (replace the example paths with the owner's actual paths):

```sh
rig config set workspace.root /approved/project
rig config set workspace.catalog_path /approved/selection/workspace.yaml
rig config set context.system_world /approved/selection/system-world.yaml
rig config set skills.root /approved/managed-skills
```

`config set` preserves other settings. Use an explicit manifest path to retain
the instance's selected System World; a replacement manifest must not quietly
substitute a different baseline. `context.system_world=default` instead expects
the installed manifest under the private home's context root. The
[instance layout](instance-layout.md#system-world) describes that selection;
[project selection](project-workspace.md#work-install-project-selection) describes
the catalog and its `--project` override. An uncatalogued single project can use
`workspace.root` alone, without an explicit catalog setting.

Put the following reads in the harness's existing startup instructions, delivered
through the preset's first input or startup text:

1. Run `rig context work-install --json`. Check `position.projectRoot`, the
   selected `systemWorld.manifestPath` and any warnings. Read the existing
   project/mission/slice files named by `pieces`, with the harness's file reader.
   A missing workspace or System World is a setup failure, not permission to
   discover other host folders or disable the baseline.
2. Read every ordered `systemWorld.context` ref, then each project `worlds` ref,
   with `rig context get <ref> --json`. Inspect the actual `bundleText` and
   `missingFiles`: a missing referenced file can accompany exit zero. A manifest
   listing a pack, or a successful work-install plan, does not prove its content
   is present. `rig context list --json` identifies the library entries the
   connected daemon actually serves.
3. Read the selected skill sources too: System World `skills`, followed by the
   topology and project selectors that apply to this seat. `skills.root` names
   the managed catalog, not a harness install directory. Its committed skill
   folders contain `SKILL.md` with the matching frontmatter `name`; read the
   selected file and its needed references, or use the community harness's own
   documented skill-loading mechanism. Keep one authoritative catalog and
   record any harness-specific placement as that integration's responsibility.

Pack reads use the connected daemon's library. Setting `context.root` in a
private CLI home does not redirect that running daemon's library. The owner must
make the selected packs available there under their declared refs. From the
instance's own configured shell, `rig context add /approved/pack --name <ref>`
installs a missing local pack; check `context.root` there and verify the reads
from the seat. Copying only `system-world.yaml` supplies selectors, not pack or
skill bytes. If selected source files are not already accessible, stop and name
the missing source; this setup does not grant new filesystem access.

For a plain community preset, these are explicit reads, not automatic guidance
or skill projection. The `work-install --runtime` / `--apply-skills` projection
path supports Claude Code and Codex; do not select either to make a community
harness appear supported. On versions whose profile delivery falls back to
Claude for an unrecognized runtime, use the whole-pack `context get` reads above
instead of `work-install --deliver` or `context profile`. They retrieve context
without composing a different runtime's profile. This preserves the actual
community runtime and leaves its model, credentials and filesystem policy alone.

### Assisted startup

Set `startup_assisted: true` when startup submission needs a person's check. The seat may start its first turn
automatically, including from input passed at launch with `first_input: true`. This declaration requires a check after
the submission attempt; it does not hold the agent back. Without `first_input`, OpenRig pastes the startup text and
presses Enter once.

After attempting startup input, OpenRig reports **attention required**: check the pane and submit any text still in the
composer. OpenRig does not resend the identity prompt. Once the seat responds, use the reported
`rig seat clear-attention <session> --reason "Startup submission checked; seat responded"` command to acknowledge the
check. A launch with no startup text needs no such check. Other presets keep their existing behavior.

## Reporting the conversation a launch created (`launch_result: true`)

Some harnesses create their own conversation id before they start. Cursor's `cursor-agent create-chat` is one. With
`launch_result: true`, the harness's launcher tells OpenRig that id for each launch.

1. **OpenRig names one file per launch attempt.** It starts `command` with two variables:
   - `OPENRIG_LAUNCH_RESULT`, a new file path inside `$OPENRIG_HOME/state/launch-results/`;
   - `OPENRIG_LAUNCH_ATTEMPT`, this attempt's id.
2. **The launcher writes one JSON record to that path,** then starts the harness:
   ```json
   { "format": 1, "attempt": "<OPENRIG_LAUNCH_ATTEMPT>", "harness": "cursor", "nativeRef": "<the conversation id>", "producer": "openrig-cursor-launch 1.0" }
   ```
3. **OpenRig reads that attempt's record once,** waiting up to 20 seconds for it. It records `nativeRef` on the session,
   and the seat shows its identity as **reported by its launcher, not observed**. That's what the launcher says, not
   proof that the harness used it.

The seat still starts, with its identity **unavailable** and the reason named, when the record:
- wasn't written;
- belongs to another attempt or another harness;
- isn't JSON, isn't format 1, or is larger than 64 KiB;
- has an unusable `nativeRef` (empty, too long, or containing spaces or control characters);
- names no producer;
- or is reached through a link.

None of these means the conversation is gone.

A record that wasn't written within the wait can still come later, for example from a harness that names its
conversation only at its first prompt. The session keeps that attempt's path, and a runtime switch's commit and the
refresh before a snapshot or a `rig down` read a late record with the same checks, filling the seat's conversation only
while it has none. A launch
that replaced the seat's agent has its own attempt, so the earlier agent's record is never read for it.

A reported id doesn't make the harness resumable on its own. Without `resume: true`, nothing resumes it: a restore
stops and asks, as it did before (re-run it with `--fresh <seat>` only if you want a new conversation), and elsewhere a
resume says it's unsupported, and a new conversation starts only where the caller allows a fresh start.

**Good to know:**
- **The variables are passed with `/usr/bin/env`,** so `launch_result` needs a POSIX system.
- **A launcher that never writes its record** adds up to 20 seconds to each launch, while OpenRig waits for it.
- **Records are kept,** one small file per attempt, under `$OPENRIG_HOME/state/launch-results/<session>/`. A record
  larger than 64 KiB isn't read.

## Letting OpenRig name the conversation (`names_conversation: true`)

Some harnesses take a conversation name from the caller and create that conversation, or reopen it. Hermes's
`hermes chat -c <name> --create-if-missing` is one. With `names_conversation: true`, OpenRig names each new conversation
and the harness uses that name, so no record is needed.
- **A new launch:** OpenRig starts `command` with `OPENRIG_CONVERSATION` set to a new name, `openrig-<seat>-<8 hex digits>`
  (at most 100 characters). Each launch gets its own name, so two seats never share a conversation.
- **What the seat shows:** OpenRig records that name on the session, and the seat shows its identity as **named by
  OpenRig, not observed**. That's the name OpenRig passed, not proof that the harness used it.
- **Not with `launch_result`:** a preset declares one or the other. Either the launcher reports the conversation, or
  OpenRig names it.

## Reopening a conversation (`resume: true`)

**A named conversation:** with `names_conversation`, a resume starts `command` with `OPENRIG_RESUME_REF` set to the saved
name. The harness reopens it and must never create one under that name. Nothing reports back, so:
- **readiness is process-only:** the seat reads as ready while something other than a shell runs in its pane. That
  doesn't show the named conversation exists: a harness (or a launcher's own check) that hasn't yet found it gone reads
  as ready, and the saved name stays unverified until something observes it;
- **never creating one is the launcher's job:** a resume must not create a conversation under the saved name. When it's
  gone, the harness or launcher ends with its error and the pane is back at a shell; the seat keeps its saved name, and
  OpenRig starts nothing new, though the seat may already have read as ready;
- **a former runtime's id** isn't passed to the harness, as below.

**A reported conversation:** with `launch_result`, a resume (a restore included) starts the launcher with `OPENRIG_RESUME_REF` set to the
conversation to reopen. The launcher reports what happened in the same attempt's file:
- **Reopened:** the usual record, with that conversation as `nativeRef`.
- **Gone:** `{ "format": 1, "attempt": "…", "harness": "cursor", "error": "missing", "producer": "…" }`. The launcher
  starts nothing. OpenRig reports the conversation missing and starts nothing either: it never replaces it with a new one.

For a reported conversation, OpenRig also says so plainly when:
- **no usable record is written:** the resume isn't confirmed. The seat needs attention and keeps the conversation it
  asked for; nothing is restarted;
- **the record names a different conversation:** the seat needs attention and keeps the conversation it asked for.
  OpenRig doesn't switch it to the reported one;
- **the saved conversation isn't this harness's own** (a former runtime's id, say): it isn't passed to the launcher. A restore stops and asks, and elsewhere the resume says it isn't possible;
- **the record's folder can't be made:** the launcher couldn't be told what to reopen, so nothing starts.

## Runner presets (`runner: true`)

A plain preset's seat reads its activity from the screen. A **runner** preset is for a launcher that hosts the agent itself
and reports what it's doing, as OpenRig's own Pi runner does. The seat's activity then follows those reports.

- **It needs `launch_result: true`.** A runner reports the conversation it opened in its launch record, so `runner: true`
  without `launch_result` is refused.
- **The declaration is fixed at launch.** Each launch, a restore's included, records on the session what the preset
  declares at that moment. Editing the preset changes the next launch, not a running seat. A session recorded before this
  field existed reads as plain.
- **No record means attention.** When a runner's launch record doesn't arrive within the wait, or its folder can't be
  made, the seat needs attention instead of reading ready. A plain `launch_result` preset still starts, with its identity
  unavailable.
- **Input is as for any seat.** A send pastes the text and presses Enter, so a runner should submit everything up to that
  Enter as one prompt.
- **`launch_wrapper: true` declares wrapper support and requires `runner: true`.** A member with a wrapper and a runner preset without this flag is refused at preflight and launch (not schema validation):
  `launch_wrapper unsupported: the community preset "<runtime>" runs a runner without launch_wrapper: true; no agent started. Add launch_wrapper: true to the preset if its runner applies OPENRIG_LAUNCH_WRAPPER, or remove launch_wrapper from this member.` See the
  [harness and runner contract](harness-runner-contract.md#2-declare-it-what-the-preset-says-fixed-at-launch)
  for the environment handoff, native-child execution and refusal requirements.

**What the runner posts.** The runner posts each event to `POST /api/activity/hooks` with the local activity hook token,
one at a time and in order, without making the agent wait. It finds the address and token in `OPENRIG_URL` (or
`OPENRIG_PORT`) and `OPENRIG_ACTIVITY_HOOK_TOKEN`, or else in `$OPENRIG_HOME/activity-endpoint.json`. Every post names:
- the seat, as `sessionName` and `nodeId`;
- `runtime`, the preset's name;
- `generation`, from `OPENRIG_OCCUPANT_GENERATION`;
- an increasing `sequence`, and `occurredAt`;
- `hookEvent` and `subtype`, as in the table.

| The runner posts | When | The seat reads |
|---|---|---|
| `UserPromptSubmit` | it gave the agent a prompt | working |
| `active` or `PreToolUse` | the agent is working | working |
| `Notification` / `permission_prompt` | the agent asked for a permission | needs input |
| `Stop` / the turn's stop reason | the turn ended | idle |
| `Stop` / `<preset name>_exited` | the agent's process ended | unknown, never idle |

- **The screen still counts,** but only as evidence of work: on its own it never reads the seat idle.
- **The generation attributes a post; it isn't authentication.** A post with an earlier occupant's generation doesn't
  count for the live seat. The hook token is one local token, so any process that holds it can post for any seat.
- **A runner's full duties** (liveness, input, cancellation and permissions) are in the draft
  [harness and runner contract](harness-runner-contract.md).

A runner declaration is not a native-input or wake declaration. The optional [run-bound channel](harness-runner-contract.md#optional-run-bound-native-input-and-wake-version-1) advertises implemented operations through an authenticated live hello; Core supports preset-owned consumers plus input-only managed OMP and hosted Pi-RPC consumers. The dsh example implements input, dedicated wake and named cancellation using its own invocation mapping. Typed remains every program's default, native selection is explicit per seat, and a Pi-compatible wrapper does not qualify or adopt another program's native operations.

## Context-reporting presets (`context_reports`)

A plain preset that declares `launch_result: true` can opt in with `context_reports: true`. OpenRig then issues a
run-bound credential for that launch with the normal grant, binding, reissue and revoke rules, but the credential may
file **context observations only**. It cannot report turns, results or completions, cannot read or answer permission
requests, and cannot use the runner channel or Pi usage routes. A plain activity hook post is refused too.

The launcher receives the credential in `OPENRIG_CONTEXT_REPORT_TOKEN` and the scoped run id in
`OPENRIG_CONTEXT_REPORT_RUN_ID`; `OPENRIG_ACTIVITY_HOOK_TOKEN` and `OPENRIG_OCCUPANT_GENERATION` keep their existing
values, and `OPENRIG_RUN_ID` is not added. Post an observation as the runner contract describes, with `observations`
containing only `context`. `context_reports` requires `launch_result`, is refused with `runner: true`, and is not
available to `pi-rpc`.

Its reading appears on the fleet table as **harness-reported** (not independently measured). With no window it stays a
count (`window_capacity_unknown`), and the context-usage watchdog reads the current accepted reading for the current
generation, including a stale one as `context_sample_stale`.

## Hook-reporting presets (`activity_hooks`)

Some harnesses run hook scripts of their own at points in a turn. When yours does, its script can report those points to
OpenRig, and the preset lists the events it posts. The seat's activity and attention then follow those posts, in `rig ps`,
the MCP team read and the TUI graph. There's no runner and no extra credential: the script posts on the install-token path
the seat's pane already has.

```yaml
activity_hooks: [PreToolUse, PostToolUse, Stop]   # the events your script posts; declare a turn start where it posts one
```

**What the script posts.** Each event goes to `POST <OPENRIG_URL>/api/activity/hooks` with `OPENRIG_ACTIVITY_HOOK_TOKEN`
as the bearer token, both from the pane's environment. Every post names:
- the seat, as `sessionName` (`OPENRIG_SESSION_NAME`) and `nodeId` (`OPENRIG_NODE_ID`);
- `runtime` (`OPENRIG_RUNTIME`, the preset's name) and `generation` (`OPENRIG_OCCUPANT_GENERATION`);
- `occurredAt`, stamped when the hook fires, and an increasing `sequence` where the harness can supply one, as a
  runner's posts do;
- `hookEvent` and `subtype`, as in the table.

| The script posts | The seat reads |
|---|---|
| `UserPromptSubmit` or `active` (a turn start) | working |
| `PreToolUse` or `PostToolUse` | working |
| `Notification` / `permission_prompt` | needs input |
| `Stop` / the turn's stop reason | idle |

**The turn-start rule.** Whether a `Stop`'s idle lasts depends on whether the preset declares a turn start
(`UserPromptSubmit` or `active`):
- **With one,** idle holds until the next post, as for a runner, so it depends on that turn start's post arriving. A post
  that states `livenessSeconds` still lapses after two missed intervals.
- **Without one,** idle lasts the 15-second hook window, and then the screen decides: a changing screen reads working, a
  quiet one `unknown`, never idle. So a turn your script doesn't report can read idle for the rest of that window.
- **A working post** counts for 15 seconds. A long tool call with no hook then reads from the screen, never working forever.

**Order.** Posts are taken in the order they happened (`occurredAt`, then `sequence`), not the order they arrived, so a
delayed `Stop` doesn't read a working seat idle. OpenRig still records the late post. A post without `occurredAt` is
stamped when it arrives, so a late one can be taken as current: send `occurredAt`. Nothing is refused for missing it.

**Attention from the screen.** A permission question or numbered choice that OpenRig recognizes on screen reads as needs
input while that reading is fresh (5 seconds) and its capture started after the seat's latest hook. The next hook post
ends it, as does a screen showing no dialog or a failed read. A draft in the input box isn't a dialog: someone typing,
or type-ahead during a long tool call, isn't a question. A dialog OpenRig doesn't recognize reads as the hooks and the
turn-start rule say.

**Good to know:**
- **The declaration is fixed at launch,** as `runner` is: each launch, a handover's successor included, records it on the
  session. Editing the preset changes the next launch, not a running seat.
- **OpenRig trusts the declaration.** A script that doesn't post what the preset declares reads wrongly until the preset
  is fixed; nothing demotes its hooks automatically.
- **Ignored with a runner.** With `runner: true` or `protocol: pi-rpc`, the runner's reports decide, and `activity_hooks`
  is ignored, not refused.
- **The generation attributes a post; it isn't authentication,** as for a runner. A post with an earlier occupant's
  generation doesn't count for the live seat.
- **What to read:** `rig ps`'s ACTIVITY column, and `activity` in `rig ps --json`, show OpenRig's decision.
  `agentActivity` is the older hook-and-screen reading and can differ from it.

## Pi-compatible RPC harnesses (`protocol: pi-rpc`)

For a community harness that is a fork of Pi or speaks Pi's CLI and JSONL RPC protocol (such as OmO Native on senpi or Prime Agent), set `protocol: pi-rpc`.

```yaml
format: 1
name: omo
command: omo
maintainer: Your name or team
protocol: pi-rpc
resume: true                   # only after you've checked a real reopen
limits:
  - checked with omo 5.1.48 (senpi engine 2026.10.25-2)
```

- **OpenRig runs the harness through its existing Pi runner.** Instead of screen scraping, the harness runs under `pi-runner` inside the seat's pane. The runner provides input buffering, paste framing, prompt/steer RPC queueing, clean transcript mirroring, and typed activity hook reporting to the daemon.
- **Native input is optional and input-only for this class.** Typed remains the default. A current hosted kind2 run can advertise the implemented input channel and accept ordered prompts with correlated native responses. It does not inherit builtin Pi wake/cancel or program qualification. See [runtime coverage and qualification](harness-runner-contract.md#runtime-coverage-and-qualification); a preset name, common ABI or stream output alone enables no operation.
- **`command` is the executable.** OpenRig resolves `command` (e.g. `omo` or `/usr/local/bin/senpi`) against the seat pane's environment, resolving symlinks and version-manager shims (such as `mise`) safely.
- **Session identity and resume come from the runner.** Transcripts and sessions are persisted as JSONL files under `$OPENRIG_HOME/state/pi/<session>/sessions/`, and the fork's `get_state` reports the session file, so `launch_result` and `names_conversation` aren't needed.
  - **With `resume: true`** declared, resuming or restoring a seat continues that exact session file via `--session <file>`. Without it, the preset is launch-only; a restore that would resume its saved conversation waits for a fresh-start decision.
  - **A fork that reports no session file** reads as needing attention, and the launch doesn't read ready.
  - **A resume that comes up on another session file** is refused, and that file's identity isn't recorded, so the seat keeps the one it asked for. The seat reads as needing attention.
- **Launch arguments a fork must accept.** When spawned under `pi-runner`, the executable named by `command` must accept Pi's core CLI arguments:
  - `--mode rpc`
  - `--session-dir <dir>`
  - `--name <session-name>`
  - `--approve` or `--no-approve` (depending on seat trust)
  - And conditionally when configured or resuming/forking: `--model <provider/id>`, `--thinking <level>`, `--session <sessionFile>`, or `--fork <sessionFile>`.
  Forks that reject these flags cannot currently run with `protocol: pi-rpc`.
- **Skills, guidance, and model passthrough.** Skills are projected into `<agentDir>/skills/` and managed guidance into `AGENTS.md`. For a fork that reads Pi's variables (`PI_CODING_AGENT_DIR`, etc.), declared models are passed as `--model provider/id` with provider API key allowlisting, and effort is passed as `--thinking <level>`. Usage is not reported for a fork, and extension dialogs are handled as Pi's (cancelled when an extension requests interactive confirmation in a managed pane).
- **Mutual exclusions:** `protocol: pi-rpc` manages session identity and activity through the Pi runner; it cannot be combined with `runner: true`, `launch_result: true`, `names_conversation: true`, `startup_assisted: true`, or `first_input: true`.

## An example: Hermes

[`community-harness-examples/hermes/`](community-harness-examples/hermes/) has a preset and a small launcher for Hermes
Agent's CLI.
- **The launcher:** it creates the session OpenRig named (`-c <name> --create-if-missing`), and on a resume reopens it
  without `--create-if-missing`, with its own Hermes home per seat. A name that matches nothing ends with Hermes's own
  "No session found" error.
- **First startup input:** the preset declares `first_input: true`. With Hermes v0.23.4, the launcher passes
  `OPENRIG_FIRST_INPUT` as `--query-file <path>`. Hermes v0.23.4's source seeds that text as the first turn of an
  interactive terminal session. The launcher passes no first input on a resume. A missing, unreadable or empty file stops the
  launch with an error; the startup text is never truncated to fit a command-line argument. This transport is covered
  with a stand-in; unattended startup still needs checking with the installed Hermes.
  A fresh handover passes its complete restore packet through the same `--query-file` route, with no later typed
  duplicate. Submission and consumption remain unconfirmed; do not resend the packet or repeat the handover because
  uptake is unknown. This native handover path still needs checking with the installed Hermes.
- **Settings go in the seat's Hermes `config.yaml`, not in flags:** Hermes's CLI creates a named session with no launch
  flags and then reopens it, refusing any creation flag (model, provider, `--max-turns`) that differs. So the preset's
  command carries none, and each seat's `config.yaml`, in its Hermes home, sets them before the seat's first start:
  the model and provider, and `agent.max_turns` if you want a cap (nothing else sets it once the flag is gone).
- **Let Hermes run `rig` as the seat:** Hermes runs every tool command in its gateway, one per Hermes home, so with
  this launcher one per seat (a two-seat run showed separate gateways, homes and sockets, and stopping one seat left
  the other's running). It runs them with that gateway's
  environment, and swaps in a session's own values only for its toolchain names and the names its profile lists in
  `terminal.client_env_passthrough`. So put the seat's OpenRig variables in that list, in each seat's `config.yaml`
  ([`config.yaml.example`](community-harness-examples/hermes/config.yaml.example)). Without it, `rig` inside Hermes
  runs as whichever seat started the gateway, or as no seat; with it, each seat runs `rig` as itself. To check, ask the
  seat's Hermes to run `rig whoami --json`. The launcher warns when a seat's `config.yaml` doesn't pass
  `OPENRIG_SESSION_NAME`. This covers Hermes's CLI and TUI, whose clients pass their environment; its ACP clients pass
  none.
- **The preset:** it declares `names_conversation` but not `resume`, until reopening a named session, and a missing one,
  have been checked with a real Hermes.
- **Stopping:** Hermes's CLI is a client of a gateway, so closing a seat's pane detaches it. Hermes finishes any turn it
  accepted. Whether the seat's gateway then exits once idle hasn't been checked: check with `ps` that a stopped seat's
  gateway has gone before relying on it. The preset says so in its limits.

Copy them and maintain them as your own.

## An example: OpenClaw

[`community-harness-examples/openclaw/`](community-harness-examples/openclaw/) has a preset and a small launcher for
OpenClaw's CLI.
- **Choose the mode:** `openclaw.yaml` runs an embedded agent with `tui --local`. `openclaw-gateway.yaml` runs a TUI client of an existing Gateway. Configure that client's Gateway route and authentication through `OPENCLAW_CONFIG_PATH`; the launcher never starts or stops the Gateway.
- **The conversation:** both examples use only agent `main`, mapping OpenRig's name to the full native key `agent:main:<OpenRig name>`. Each seat has its own client state folder.
- **Its resume check:** local mode checks `sessions --agent main --json --limit all`; Gateway mode calls the selected Gateway's `sessions.describe`. Both require the exact canonical key. An unavailable lookup stops the launch; a confirmed missing key is never recreated. A client's local cache cannot authorize Gateway resume.
- **Stopping:** a Gateway client's pane closing detaches it. The Gateway and an accepted turn can keep running; stopping that service is separate. Local mode runs its embedded agent in the pane.
- **Unattended seats:** prefer Gateway mode within the capabilities qualified for your installed version. Local interrupted-turn recovery is not supported by these launchers.
- **Local interruption:** Finish the current local turn before stopping; an interrupted local turn may retain native recovery work and refuse the next request. This launcher does not repair or retry it. OpenRig recognizes the recorded local “changed while starting work” error frame as needing attention: “OpenClaw turn not recovered; inspect the pane before retrying”. Use `rig capture <session>` to inspect the native conversation. An ordinary send still submits a new turn, with an advisory that the last local turn was not recovered; it is not an automatic replay of that turn. It does not clear native recovery records, repeat the request or start a fresh conversation; a successful process launch is not proof that the turn recovered.
- **Local startup after resume:** OpenClaw may run its database integrity check during startup. A reported resumed process does not confirm readiness for the next request; check that the TUI has finished starting before sending work.
- **Resets must stay off:** automatic session resets can create a new conversation under the same key. Typing `/new` also moves to a fresh key while the seat keeps the name OpenRig gave it.
- **The presets:** both declare `names_conversation`, `resume` and `first_input`. The launcher passes the generated first startup text through OpenClaw's `--message` option. OpenRig labels the saved name as passed, not observed by its adapter.

Copy the launcher and the preset for your mode, and maintain them as your own.

**Stopping a community seat stops its pane.** `rig down` names those seats ("Pane stopped: …"), since a harness's own
processes, a gateway say, may keep running after it. OpenRig doesn't stop them, and whether they survive isn't exercised
by OpenRig's tests, so check the harness's own processes after `rig down`. Each preset's limits say what to expect.

**Not supported for community harnesses:** restarting a seat in place (`rig seat restart` is for Codex and Claude Code seats). It says
so before anything changes. To move a running single-pane seat to or from an installed harness, use
`rig seat set-runtime <seat> --runtime <target> --reason <text>`, where the target is the harness's name, or `codex`,
`claude-code` or `pi` to move off it. It starts a new conversation with a handover. A later resume of a harness
successor's conversation works only when that harness's preset declares `resume`.

## An example: Cursor

[`community-harness-examples/cursor/`](community-harness-examples/cursor/) has a preset and a small launcher for Cursor's
CLI.
- **The launcher:** it reports the chat `cursor-agent create-chat` makes, then reopens it. Each seat gets its own Cursor
  config folder unless `CURSOR_CONFIG_DIR` is already set. Cursor keeps its chats and `cli-config.json` there, and its
  login elsewhere.
- **The preset:** it declares `launch_result` and `resume`. Cursor's `--resume` with an id it doesn't hold starts a new,
  empty chat without saying so, so on a resume the launcher first checks that the chat's store exists. When it doesn't, the
  launcher reports `error: "missing"` and starts nothing.
- **First input at launch:** the preset declares `first_input: true` and `startup_assisted: false`. The launcher passes
  the generated startup text as Cursor's positional first prompt. This route and same-chat resume were checked with
  Cursor Agent 2026.10.22-27dcf5f. Later tool approvals use Cursor's native prompts; startup submission does not answer them.
- **Sender names come from the sending session.** A command run from an unattached operator shell can arrive as
  `<unknown sender>`; that doesn't mean the receiving Cursor seat lost its identity.

Copy both and maintain them as your own.

## An example: agy

[`community-harness-examples/agy/`](community-harness-examples/agy/) has two presets for the Antigravity CLI (`agy`).
Neither is a Google-supported integration.
- **`agy.yaml` is the default:** a runner over `agy acp`, on Gemini API-key auth.
- **`agy-plain.yaml` is the fallback:** agy's own terminal UI, read from the screen.
- **Both use the same key handling:** `"modelProvider": "gemini"` in the seat's agy home, and a key file read into agy's
  environment. Google's [Authenticate page](https://antigravity.google/docs/install/) ("Using a Gemini API key") says the
  key variable alone has no effect, and that agy won't start with that setting and no key.
- **Choose data sharing yourself, for either preset.** In both checks, a fresh agy home's first start of agy's own terminal
  UI showed a "Terms & Data Use" screen with data sharing already checked. The choice isn't in `settings.json`, so start
  agy once in the seat's agy home and make it before the seat uses that home.

### The runner: `agy.yaml` and `openrig-agy-runner.mjs`

For optional automatic per-request decisions, see the runner contract's
[fail-closed policy](harness-runner-contract.md#optional-fail-closed-runner-policy-agy-example). It uses the member's
saved environment and the updated example runner. It enforces only permission callbacks; it does not force tools to
ask. A native agy 1.5.25 check exercised an allowed write, offline command refusal and plain continuation, while an
in-workspace file read ran without asking. See the contract for that scope and its limits. The older native runs
below predate that policy and do not qualify it.

- **What one run checked,** with agy 1.5.13, a Gemini API key and Gemini 4 Neon High, on OpenRig 0.7.20:
  - idle and working;
  - the model line in `rig ps`, `gemini-4-neon-high`, reported by the runner;
  - a same-conversation resume: the same `nativeRef` before and after, and agy recalled a word given before the restart;
  - permissions through OpenRig. With no registered person, OpenRig permits each of agy's requests (`allow_once`), so its
    shell commands run unattended, with `GEMINI_API_KEY` in their environment. Register a person to answer them;
  - a queue wake, typed in within seconds.

  It didn't rerun the plain preset, `rig acp serve`, or a missing-conversation refusal through a full restore.
- **Auth, by name:**
  - **The setting:** in the seat's agy home, `.gemini/antigravity-cli/settings.json` sets `"modelProvider": "gemini"`.
  - **The key:** the runner reads it from the file `--key-file` names, and sets `GEMINI_API_KEY` in agy's environment
    only. It never goes in the runner's arguments, its output or the preset.
  - **The limit:** agy's shell tools inherit `GEMINI_API_KEY`.
- **Request the model.** After opening or resuming a conversation, `--model` requests `session/set_model`. The ready line
  distinguishes conversation readiness from model confirmation. It reports an effective model only from a provider
  response, otherwise unknown; accepting the setter without reporting the model does not confirm the requested id.
  A rejected selection, or no answer within the example's five-second model-selection deadline, reports that the requested
  model could not be applied or confirmed. Late setter replies are ignored; with MCP selected, raw error diagnostics are withheld.
  The launch record still
  identifies the same conversation, and `OPENRIG_FIRST_INPUT` can still be submitted with an unconfirmed model.
  This reporting does not enforce strict model fidelity. With no explicit selection, the runner uses the model report
  from opening or resuming the conversation, if present.
- **When agy carries on by itself,** after a background task finishes, it sends output or a permission request with no
  prompt open. The runner treats that as a turn the agent started:
  - the seat reads working while agy talks, and idle after 20 seconds of quiet;
  - the permission request goes through OpenRig.

  In the check, this also fired once right after a resume, harmlessly.
- **The credential:** the runner holds the launch's activity credential and makes the reports, and agy and its tools
  don't receive it. As with any runner, the credential identifies the reporting launch, not an independently verified
  native conversation or model.
- **Resume** uses `session/resume` only, because agy's `session/load` of an unknown id succeeds silently. A conversation
  that won't reopen is reported missing only when every page of agy's own list was read and none names it. That treats
  agy's list as complete, which agy doesn't document. Any other failure leaves the resume unconfirmed, and nothing new
  starts.
- **Its base:** it's adapted from an earlier version of the [dsh example runner](#an-example-runner-dsh). It takes input
  typed into the pane and doesn't use the runner channel.
- **Quote each `limits:` item in your copy.** An unquoted item containing `: ` is read as a mapping, not text, and
  OpenRig refuses the preset with "limits must be a list of non-empty strings".

### Optional selected MCP servers

The ACP runner accepts `--mcp-config PATH` for one explicitly selected Claude-style
server map. It leaves out and names unsupported or invalid entries, validates
transports before helpers, and sends the retained declarations on both fresh and
resumed sessions. Without the flag its empty list is unchanged. Choosing a file
permits its commands and helpers to run; the native agent receives any resulting
credentials. See [the input contract, helper limits and evidence boundaries](community-harness-examples/agy/README.md).
A successful session response establishes that the list was sent, not that the
connectors authenticated or connected.

### The fallback: `agy-plain.yaml` and `openrig-agy-launch`

The plain preset runs agy's own terminal UI and doesn't use `agy acp`. It was checked twice, with agy 1.5.13 and Gemini 4
Neon: once on an agy sign-in, and once on a Gemini API key on OpenRig 0.7.20, where a queue wake and a same-conversation
resume worked.
- **The key and the model:** `--key-file` supplies the key only to agy; `--model` is passed to agy's CLI for its first
  turn and terminal UI. On an agy sign-in, leave them out and don't set `modelProvider`.
- **A fresh launch spends one small model turn.** agy allocates a conversation id only at its first prompt. So the
  launcher runs one headless turn (`agy -p "Reply with exactly: ready" --output-format json`), reads `conversation_id`
  from its JSON, reports it, then opens that conversation with `agy --conversation <id>`. On a key, that turn measured
  about 8.9k input tokens, about $0.03 at Gemini 4 Neon's list price, once per fresh launch (one launch measured). A
  resume runs no such turn.
- **The resume check:** `agy --conversation <unknown id>` doesn't fail; it starts a new conversation without refusing.
  So on a resume the launcher checks that `conversations/<id>.db` exists in the seat's agy home. When it doesn't, the
  launcher reports `error: "missing"` and starts nothing. That check was run on the launcher directly, not through an
  OpenRig restore.
- **Setup goes in the preset's `command`.** The seat's pane gets only the daemon's minimal environment. So the preset
  passes the seat's agy home, the agy executable and the folder holding `rig` as the launcher's arguments (`--agy-home`,
  `--agy`, `--rig-path`), and agy must be reachable from the pane.
- **Let agy run `rig`, mostly:** agy asks before each shell command. `permissions.allow: ["command(rig)"]` in
  `.gemini/antigravity-cli/settings.json` under the seat's agy home covers a lone `rig …` command only. Anything with `;`,
  `&&`, `|` or a redirect still prompts, even when every part is allowed, and agy chains commands often. So a person stays
  needed at the pane; OpenRig relays no approvals here.
- **What OpenRig reads:** activity comes from the screen only. In both checks the seat read `working` at rest and at
  agy's prompt, and the model reads unknown.

Copy what you use and maintain it as your own.

## An example: Pi's terminal UI

[`community-harness-examples/pi-tui/`](community-harness-examples/pi-tui/) has a preset and a small launcher that run Pi's
own terminal UI as a community harness. `pi` is the built-in managed Pi runtime, so the preset is named `pi-tui`. OpenRig
delivers to this seat as to any community seat (the Delivery row above), not as to a plain `runtime: terminal` seat, which
queue wakes don't reach. Checked once, on Pi 1.4.0 with OpenRig 0.7.4 and one model: a parked row's wake reached Pi in
the same session (the same session file) and Pi resumed the work, and a handoff reached a second `pi-tui` seat, which
picked it up unattended. The first seat's task named the commands to use, so this shows a wake reaching Pi and Pi acting
on it, not Pi choosing by itself to park or hand work on.
- **The launcher:** each seat gets its own Pi agent folder (`$OPENRIG_HOME/state/pi-tui/<node>/agent`, unless
  `PI_CODING_AGENT_DIR` is set) and its own session folder. At each launch it copies the installed `openrig-core` skills
  it's given (`queue-handoff` by default) into that agent folder. A new launch starts `pi --session-id <the name OpenRig
  gave>` and passes the first input as Pi's first prompt, byte for byte.
- **Resume isn't declared.** The launcher can reopen a named session: it opens the one session file whose header has that
  id, and starts nothing when there isn't exactly one, because Pi's own `--session-id` creates a session for an id it
  doesn't find. Declare `resume: true` only after a real Pi has reopened a named session and refused a missing one.
- **Its limits:** run a `pi-tui` seat unattended, not where a person also types into it.
  - With the seat's [typing guard](seat-delivery.md) at its default, a wake submits a person's half-typed draft in Pi's
    editor together with the wake. The guard's draft-aware mode isn't a known fix for this.
  - A send while a Pi dialog OpenRig doesn't recognize is open, such as `/settings`, types into the dialog.
  - Not shown: how Pi takes a wake that arrives while it's busy (a message sent during a busy turn was answered after
    it), and other Pi versions.
- **Give the seat a model** before its first start: its provider key in its environment, or its login and settings in its
  agent folder.

Copy both and maintain them as your own.

## An example runner: dsh

[`community-harness-examples/dsh/`](community-harness-examples/dsh/) has a runner preset (`runner: true`) and a small runner
for DeepSeek Harness, which speaks ACP on stdio and has no terminal UI of its own. It's written for dsh 0.2.1-rc.2 and
checked only against a stand-in agent.
- **The runner:**
  - it opens the conversation and writes the launch record;
  - it turns each submitted block into one prompt;
  - it reports turn boundaries as activity hooks;
  - it cancels on `/abort` or Ctrl-C, as the [runner contract](harness-runner-contract.md) describes.
- **Permissions:** it sends each request to OpenRig, which asks the default person or the seat's override.
  - **When no one can be asked, or OpenRig can't answer,** it permits with dsh's own allow option (`allow_once`, else
    `allow_always`), which is OpenRig's default. `allow_always` creates a standing grant in dsh.
  - **It refuses and holds needs input** only after `--deny`. A person's no when dsh offered no reject option, or a
    request OpenRig says isn't the current occupant's, is answered cancelled.
- **Each seat gets its own dsh home,** with dsh's session-log and plugin-list uploads to DeepSeek turned off. Give that
  home credentials, or put a provider key in the seat's environment.
- **Resume isn't declared.** The runner reopens a conversation by the method dsh advertises, and reports one missing only
  on dsh's own not-found error. Declare `resume: true` only after a real dsh has reopened a conversation and refused a
  missing one.

Its [README](community-harness-examples/dsh/README.md) has the setup and a check you can run without a model. Copy both
and maintain them as your own.

The launcher is the contributor's code, in the contributor's package. OpenRig runs no code from a preset and loads no
module into its daemon. A preset that sets `launch_result`, `names_conversation`, `startup_assisted`, `first_input`, `runner`, `passes_model`, `launch_wrapper` or `activity_hooks` is refused by an older
OpenRig that doesn't know the field.

## Community-maintained runner: nodecode (@smota)

A runner preset for [nodecode](https://nodecode.ai), a self-modifying Common Lisp agent with a headless JSON-lines mode
(`nodecode rpc`). Listed here so it can be found; it isn't certified, shipped with OpenRig or supported by OpenRig's maintainers.

| | |
|---|---|
| Maintainer | [@smota](https://github.com/smota) |
| Repository | [smota/openrig-nodecode](https://github.com/smota/openrig-nodecode), Apache-2.0, no npm dependencies |
| Tested with | Unreleased OpenRig `main` at `7078c754d` (its package version reads 0.7.1), built from source without fork-only commits; nodecode `0.1.13+98dd6dc80`; Node 22.23.4. Not tested on a released OpenRig (none knows `launch_wrapper`). |
| Needs | an OpenRig that knows `launch_wrapper` (this file documents it). OpenRig 0.7.10 and earlier refuse the preset with "unknown field launch_wrapper". |
| Test record | connector `d8dd4e6`: 95 unit checks (fake and native nodecode), `npm run test:live` (6 steps against the author's daemon built from that `main`) and an opt-in native permission-question proof with a seeded `:NOBODY` failure; results are the author's, not reproduced by OpenRig |
| Declares | `launch_result`, `runner`, `resume`, `first_input`, `passes_model`, `launch_wrapper` |
| Resume | `nodecode rpc <session>`; a session the gateway doesn't know is refused with `error: "missing"` (exit 3) and never replaced. The installer adds `--resume-policy last-completed`: when the session's last turn failed or was cancelled, the runner moves the head back to the last completed turn before taking input, so a resumed seat continues from its last good state; `--resume-policy head` (the bare runner's default) resumes at the head as left. Pass either flag to `scripts/install-preset.mjs` to choose. |
| Reports | `active`, `PreToolUse`, `Stop` and `session_identity` to `/api/activity/hooks`; permission questions through `/api/activity/permission-requests` |
| Fork commits | none needed. Stock `main` accepts the runner's `session_identity` report (the hook answers ok and the identity event is published) but does not persist a community resume token from it; the seat's identity reads unconfirmed, as for any community harness. Two fork-only daemon commits (`be17fa528`, `cbb109b62`) add that plus model and context readings, and are not part of this entry. |
| Limits | no turn cancel; permissions bridged from nodecode's `organism.questions` only, and that proof is driven by a model prompt, so it is opt-in; a question reaches OpenRig only when every choice reads as allow or reject (once or always), others are answered in the pane by typing the exact choice, and only the first four choices are offered through OpenRig; model, provider and effort apply to fresh sessions, a resumed one stays pinned; its gateway keeps running after `rig down`; the installed preset runs each seat in its own nodecode profile (`--seat-profile auto`, sharing the operator's memories and skills), while the bare runner uses the operator's organism unless `--profile` is set; `node` must be on the pane's `PATH` |

## Pass the first startup input at launch

A format-1 preset may set `first_input: true` (a boolean, default false). OpenRig composes the same initial identity turn it would otherwise paste, including every readable, non-empty startup file delivered as text (an explicit `delivery_hint: send_text`, or `auto` resolving to text) in its existing order, durable-obligation guidance and any selected orientation challenge. Before launch it writes that text to a per-attempt 0600 file under its own `state/first-input/` folder and passes the path as `OPENRIG_FIRST_INPUT`. The typed launch command carries the path, not the text; an argument-based launcher still puts the text in the native harness’s argv.

The contributor-owned launcher reads the file and uses its harness’s supported initial-prompt route: the Cursor example passes one positional prompt; OpenClaw uses `--message`; Hermes uses `--query-file <path>` to avoid putting the text on argv. Core does not choose these native options. If no initial identity turn is due (an ordinary resume, for example), the variable is absent and the launcher starts without a first message. Those files are in the launch file and are not delivered a second time; an empty or unreadable one is left out and still warned about as not delivered. Startup actions after the identity turn use their existing delivery paths. Presets without `first_input` are unchanged: only the first file with an explicit `delivery_hint: send_text` joins the identity turn, and only if it is readable and not empty. That check reads the hint as written, so an `auto` file that resolves to text never joins, even when it is listed first. A community harness isn't sent the files that don't join; the launch warns about each one, as before.

On a fresh start with `first_input`, the implicit entry for the rig's declared `culture_file` also joins that input at its existing position: after agent/profile startup files and before rig, pod and member overlays. The startup builder marks that entry separately from authored files. It replaces only the first member-level copy of the same resolved file; authored agent/profile/rig entries and further deliberate repeats keep their order. Saved entries without this provenance are not guessed from their paths or refreshed here. Resumes, restore and rebuild inputs, built-in runtimes and presets without `first_input` keep their existing delivery. This delivers culture on the first turn; it does not install standing instructions for a harness to reload after compaction.

Startup files fold into the first input while the whole input stays within 100 KiB of UTF-8. A launcher that passes it as one argument, as the Cursor, OpenClaw and Pi-TUI examples do, is bound by Linux's limit of 128 KiB for a single argument, so a startup file that would take the input past 100 KiB is left out whole, with the files after it, and warned about as not delivered. The generated identity text, durable-obligation guidance and any orientation challenge always go in whole and aren't limited: if they alone pass 100 KiB, the first input does too, and every startup file is left out.

OpenRig records `node.startup_first_input_passed` with the path and `submission: unconfirmed`. This says the input was passed at launch, not that the native harness submitted or read it. An uncertain launch is not permission to replay it. Readiness remains process-only. `startup_assisted` is independent: when declared, startup still requires a person’s acknowledgement, including when the first input was passed at launch.

A fresh `rig seat handover --source fresh` to a community preset that declares `first_input` passes the complete restore packet as that one launch input. The packet carries the seat identity, startup-file references and predecessor context; OpenRig does not type a second packet afterward. `seat.handover_first_input_passed` records the file path separately from the later handover commit. The result and completed record keep the packet's submission and consumption unconfirmed; passing the file does not prove the native harness submitted or read it. Unknown uptake does not trigger a resend or another handover. Resumes keep their existing path. A native Hermes handover still needs qualification with the installed harness.

Presets without `first_input` and built-in runtimes keep their existing behavior. Older OpenRig versions reject this new field as unknown. The private input file remains for diagnostics; it can contain private startup context. A launcher that turns its contents into one argument is subject to the platform’s argument-size limit; the launcher must report a launch error rather than silently truncate the turn. The examples’ argument transport is covered with stand-ins; native unattended startup still requires qualification with the installed harness.

## Declare a model catalog

A format-1 preset may include advisory model choices for settings clients.

```yaml
model_catalog:
  runtime_version: "1.2.3"
  models:
    - id: example/model-a
      effort_levels: [low, high]
    - id: example/model-b
```

Omit `runtime_version` when it is unknown and omit `effort_levels` when the preset has no per-model effort information. The API's `runtimeVersion` is this declaration. OpenRig does not read the installed harness version for this response. An explicit `models: []` declares an empty list. Missing or invalid catalog metadata makes the [seat catalog](seat-node-targeting.md#model-and-effort-catalog) unavailable and leaves preset launch behavior unchanged. Older OpenRig versions may reject `model_catalog` as an unknown field.

## Pass the seat's declared model at launch

A format-1 preset may set `passes_model: true` (a boolean, default false). Then a model declared for the seat (in the rig
spec, or set later with `rig seat set-model`) reaches its launcher as `OPENRIG_MODEL`, on new and resumed launches alike. A seat that declares no model gets none,
and an inherited `OPENRIG_MODEL` is cleared. The launcher maps it into its harness's own setting; Core knows no harness's
model flag or config key.

OpenRig keeps three things apart:
- **requested:** the declared model, as `rig ps --nodes` shows it ("configured", or "not-declared");
- **passed:** the launcher was handed the model. OpenRig records `node.startup_model_passed` with the model and whether the
  launch was a resume only when the launch command's send succeeded, and a later failure of the launch doesn't undo that.
  It never says passed from the declaration alone or for a launch that failed before anything was typed. When typing
  began and the send then failed, the model's dispatch is uncertain: it isn't recorded as passed, and it isn't retyped;
- **effective:** the model that actually runs. OpenRig doesn't observe it for a community harness, so it reads UNKNOWN.

Passing a model never makes OpenRig pick a default, substitute another model, or retry with one. A model the harness
refuses is the harness's own error.

The examples apply the request for a new session only; on a resume, the example launcher doesn't apply it, and which
model a resumed session runs stays unknown unless the harness's own evidence says otherwise:
- **Cursor:** `--model "$OPENRIG_MODEL"` for a new chat. What a resumed chat runs hasn't been checked: the launcher leaving
  out `--model` doesn't show that it keeps its earlier model.
- **Hermes:** Hermes takes its model only from the seat's `config.yaml`, so for a new session the launcher writes
  `model: "<id>"` there only when that file is absent or empty. A seat that has its own `config.yaml` keeps it
  byte-for-byte, and the launcher says the model wasn't applied: set it in that file. A seat set up from
  `config.yaml.example` already has a config, so set its model there. Hermes v0.22.4 fixes a session's
  launch settings when it creates it (its own source), so a resumed Hermes session runs with what it was created with.

The Cursor example ships with `passes_model: true`: it was checked with OpenRig 0.7.19 and Cursor CLI 2026.10.19-6bbf2c4
for a new chat only, and resume is not verified. The Hermes example still ships with `passes_model: false` until its
mapping has been checked with the real harness. Notes from the Cursor check, for that version:
- Cursor keeps the passed model as its own default: the seat's `cli-config.json` changed to it, so later chats in that
  config folder start on it even without `--model`.
- A fresh start in a folder whose `.cursor/mcp.json` lists MCP servers stops at Cursor's approval screen for them before
  the chat opens. The example launcher's approval flags are unchanged.
- `rig ps` still reads the effective model as unknown for a community harness. The model passed to the launcher and the
  one shown on Cursor's screen are separate facts.

Presets without the field and built-in runtimes are unchanged, and older OpenRig versions reject it as unknown.

## Interactive Pi in a terminal seat: the coordination skills

This is for a seat that runs interactive `pi` from a `runtime: terminal` member's startup, or from a community preset's
launcher. It isn't for a managed `runtime: pi` seat, which already copies its selected skill directories into the seat's own
Pi agent directory (`$OPENRIG_HOME/state/pi/<session>/agent/skills/`), or for Workshop, whose Pi profiles carry pinned skill
copies (openrig-world's `PI-SKILLS.md`). The [`pi-tui` example](#an-example-pis-terminal-ui) above does step 1 for its
seats in its launcher.

OpenRig installs no skills for a terminal or community seat: it skips their resources, places startup files only as text in a community seat's identity turn (with `first_input`, the readable, non-empty startup text files that fit its 100 KiB budget; without it, only the first file with an explicit `delivery_hint: send_text`, if it's readable and not empty), and `rig skill
loadout` covers Claude Code and Codex only. Without the coordination skills, the agent there doesn't know the queue's habits,
such as parking a row that waits on CI instead of leaving it in progress, or handing work on so the next row names its
source. The seat's setup does two things.

1. **Make the released skills readable.** The installed OpenRig's own plugin carries them, matching the installed release:
   `rig plugin list` shows `openrig-core` and its path (usually `$OPENRIG_HOME/plugins/openrig-core`), and the skills are in
   its `skills/` folder. Copy whole skill directories, keeping their helper files and modes, into the `skills/` folder of the
   Pi agent directory that seat uses (`PI_CODING_AGENT_DIR`, or `~/.pi/agent` by default). At least `queue-handoff`:

   ```bash
   CORE="$(rig plugin list | awk '$1 == "openrig-core" {print $NF}')"
   PI_AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
   mkdir -p "$PI_AGENT_DIR/skills"
   cp -Rp "$CORE/skills/queue-handoff" "$PI_AGENT_DIR/skills/"
   ```

   Copy again after each OpenRig upgrade: a copy doesn't follow the plugin.
2. **Point the agent at it when it starts.** Don't count on Pi finding the skill by itself; name it in the seat's first turn.
   For example:

   > Before you work your queue, read `<Pi agent directory>/skills/queue-handoff/SKILL.md` in full: it's how this team hands
   > work on, parks it and waits. When you wait on CI or a long job, park the row with `rig queue block <id> --on
   > external:<what> --wake-after <duration> --continuation "<what resumes>"`.

   - A community preset with `first_input: true` carries it in the seat's first input when the file is declared with
     `delivery_hint: send_text` (see "Pass the first startup input at launch" above). A `.md` file left at the `auto` hint
     counts as guidance, which a community seat doesn't take.
   - A plain terminal seat can pass it as Pi's initial message in the command its startup runs. Check `pi --help` for that
     argument in your Pi version.
   - `first_input` carries text, not files: it doesn't install the skills.

**In a plain terminal seat, a queue wake doesn't reach Pi.** OpenRig doesn't treat a `runtime: terminal` seat as an agent
seat. When a parked row's wake fires, OpenRig doesn't type it into Pi, and a handoff to that seat records a failed wake
(`failed:terminal-seat`). Parking still records the wait, but `--wake-after` won't bring Pi back. Check the seat's parked
rows yourself (`rig queue whoami --session <seat>`, or `rig queue show <id>`), or tell Pi to continue the named row.

**What this shows, and what it doesn't.** A copied folder and a startup line put the text in front of the agent. They don't
show that Pi discovered the skill by itself, or that the agent follows it. Check those separately: that the agent read the
whole file (its tool trace), and what its rows record, such as a CI wait parked on `external:` with a wake, and a handoff
made with `handoff-and-complete`, whose next row names it as its source.

## Write your own

Start from the example closest to your harness, and change it. First check that the harness answers a prompt on its own
([above](#what-a-community-harness-gets)).

1. **Choose how the conversation is named.**
   - **Your harness creates an id you can read before it starts,** as Cursor's `create-chat` does: declare `launch_result: true`, and the
     launcher writes the record.
   - **Your harness takes a name from its caller and creates or reopens it,** as Hermes's `-c <name>` and OpenClaw's session key do: declare
     `names_conversation: true`, and the launcher passes `OPENRIG_CONVERSATION` on.
   - **Neither:** leave both out. The seat starts and works, its identity shows as unavailable, and it can't be resumed.
2. **Write the launcher:** a small script your package installs on the seat's `PATH`. It reads OpenRig's variables, starts the harness with
   `exec`, and does nothing else.
   - `OPENRIG_CONVERSATION` with `names_conversation`, or `OPENRIG_LAUNCH_RESULT` and `OPENRIG_LAUNCH_ATTEMPT` with `launch_result`.
   - **On a resume,** `OPENRIG_RESUME_REF`: reopen exactly that conversation. Check that it exists first, and when it doesn't, end with an
     error (or report `error: "missing"`) instead of creating one.
   - **With `first_input: true`,** `OPENRIG_FIRST_INPUT`: pass the file's exact bytes through your harness's own first-prompt route.
   - **Keep each seat's harness state apart** (Cursor's config folder, Hermes's home, OpenClaw's state folder), so two seats never share a
     conversation.
3. **Write the preset** at `$OPENRIG_HOME/community-harnesses/<name>.yaml`, and check it with `rig community-harness list`.
   - Declare `resume` only after checking, with the real harness, that a reopen works and that a missing conversation is refused.
   - List what doesn't work under `limits`.
4. **Try it in a rig:** give a member `runtime: <name>`, then go through the checks in the promotion test below.
5. **Publish the preset and the launcher in your own package,** and maintain them. OpenRig runs no code from a preset, so the launcher is
   yours.

## The promotion test

A community harness stays a community harness: you maintain it, and OpenRig shows it as one. **Promotion** means OpenRig takes a harness on
as a built-in runtime that it maintains and tests itself. **Promotion is decided by the OpenRig maintainers, on evidence from OpenRig's own
testing.** Passing these checks isn't automatic promotion, and it isn't a promise of upstream support.

What the maintainers look at:
1. **Everything the preset declares works on a real install,** end to end through OpenRig:
   - a seat starts and takes its first turn (`rig up`);
   - a message arrives (`rig send`), and the reply can be read (`rig capture`);
   - the seat stops (`rig down`) without leaving work running that the person can't see, or the preset's `limits` say what keeps running;
   - with `resume`, `rig up <rig> --existing` reopens the same conversation, and a missing one is refused, never replaced.
2. **What it doesn't support reads as not known,** never as idle, working, ready or verified.
3. **Its `limits` are true,** and name anything a person would otherwise be surprised by.
4. **The built-in runtimes are unchanged.**
5. **It's maintained:** a named maintainer, and a launcher that keeps working with the harness's current release.

There's no score or threshold. The maintainers weigh the evidence.
