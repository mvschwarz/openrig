# The Refocus Channel

**How orientation content reaches a RUNNING seat.** Editing a file is not
delivery: a running seat read its configuration at session start, and nothing
in its context re-reads disk on its own. The refocus channel closes that gap —
it is the mechanism that makes shipped chain files (see
`chain-file-convention.md`) live doctrine rather than boot-time decoration.

## The mechanism

`openrig-core` ships `hooks/scripts/refocus.cjs`, registered on both runtimes:

| event | Claude Code | Codex | why |
|---|---|---|---|
| UserPromptSubmit | ✓ | ✓ | deliver due or on-demand context at a model-visible boundary |
| Stop | ✓ | — | catch a long Claude turn crossing the growth threshold |
| PostCompact | ✓ | ✓ | retain exact compaction due-state; deliver on the next actionable prompt |

**How the hooks reach a seat.** A Claude seat whose resolved plugin selection includes the shipped `openrig-core` plugin
(for example `plugins: [shared:openrig-core]`, or the same plugin under another name) starts with `CLAUDE_CODE_PLUGIN_DIRS`
set to the vendored plugin (`$OPENRIG_HOME/plugins/openrig-core`), so Claude loads `hooks/claude.json` with no setup step, on a
fresh launch, a restore, a handover successor and a launch with a permission mode. A seat that didn't select the plugin is
launched as before and doesn't load these hooks. The folder a spec's plugin selection projects into the seat's workspace is
not what Claude loads. A list the seat declares itself in `CLAUDE_CODE_PLUGIN_DIRS` keeps working, with the vendored plugin
added after it.
Claude Code reads this variable from v2.1.280. OpenRig doesn't check the Claude version at launch: an older Claude ignores the
variable, starts normally, and doesn't load these hooks. The behaviour was checked on Claude Code 2.1.296 and not on
earlier versions.
A Claude started from inside a seat (its shell or Bash tool) inherits the seat's environment and so loads the plugin as well.
A seat-scoped tool of your own (an MCP server, a cache) should read `OPENRIG_SEAT_LAUNCH_DIR`. Every seat launched in an
absolute folder gets it, whatever plugins it selected (see "Launch environment" in [rig-spec.md](rig-spec.md)). Don't use
`OPENRIG_SEAT_PROJECT_DIR` for this: only this plugin's seats get it, and setting it switches the plugin's hooks on.
Several agents can share a launch folder, so key per-agent state on `OPENRIG_SESSION_NAME` and use this value only as the folder.
A seat that loads the plugin is also given `OPENRIG_SEAT_PROJECT_DIR`, its launch project, and the plugin's seat effects (the
activity and session-identity posts, the compaction hooks, refocus, and the first-launch marker) run only when that Claude's
`CLAUDE_PROJECT_DIR` names the same folder (compared by real path, so a trailing slash or symlink doesn't matter). A nested
Claude in another project, or in a subfolder of the seat's project, therefore changes nothing for the seat, and a `cd` inside
the seat's own session keeps working because `CLAUDE_PROJECT_DIR` is fixed when Claude starts. A nested Claude in the seat's
own project folder is the same project and still acts as the seat, as before this change. Without either variable (a seat
launched before this change, a manual run) the hooks do what they always did. The plugin's activity relay stays quiet next to
the seat's own `settings.local.json` copy only when that entry is exactly OpenRig's and the script it names is the same
script; an entry from an older install doesn't match, so both report until the seat's next launch refreshes it.
OpenRig automatically installs its Codex plugin for seats that select it. On its first installation, the six exact shipped
hook definitions and bundle content are trusted before launch, after checking the entire installed plugin against this daemon's shipped copy.
On upgrade, OpenRig renews content approval only for a previously approved OpenRig-owned bundle with unchanged approved hook definitions.
It keeps explicit disables, refusals, unknown config layers and other plugins' state. An installation without a proven prior approval stays under native review.
Codex's "continue without trusting" leaves no record: a skip of an otherwise eligible OpenRig-owned update may therefore be superseded on retry.
OpenRig records its approved bundle in `CODEX_HOME/.openrig-core-hook-trust.json` and leaves Codex's immutable `.hook-trust` baseline untouched.
Codex 0.164 checks bundle contents when hooks run; a later edit requires native approval again. Older Codex versions enforce their own trust rules.
**An upgrade waits while a Codex seat runs in that Codex home.** Codex checks each plugin hook against the approvals a
session loaded when it started, and a running session points its hooks at a newly installed version, so replacing the plugin
under it turns its refocus and compaction hooks off ("plugin contents changed; hook approval required") until it restarts
(read from Codex 0.169.0's source, #3385). So OpenRig doesn't replace an installed openrig-core in a Codex home while any
Codex seat runs there, whether or not it selected the plugin (Codex loads the installed plugin into every session in a home).
A seat with its own `CODEX_HOME` holds only that home, and a seat whose session or processes can't be read counts as running.
The running process's home is used: changing its next-launch home does not move the running session. If that home can't
be read, the warning names the seat and its unreadable home; it holds the upgrade until the process exits or its home can be read.
Such a seat holds every Codex home being upgraded, even if it runs in another one.
`rig seat restart <seat> --keep-conversation --reason "<why>"` reads that home the same way, so it helps only once OpenRig can read it again; until then the restart refuses and stops
nothing, and the upgrade waits until that Codex exits.
Seats started there meanwhile start with the installed version. The daemon log names the seats holding it
(`codex core plugin deferred: …`) at each daemon start and each Codex start that waits, and a launch or a
`rig seat restart` that waits lists them in its own warnings too. The upgrade installs at the next Codex start in that home with no other Codex seat running: a fresh launch, a
resume such as `rig up <rig> --existing`, or `rig seat restart <seat> --keep-conversation`, which installs it after the old
Codex stops and before the new one starts; a daemon start does it for the daemon's own Codex home. A first install still
comes only from a daemon start or a fresh start of a seat that selected the plugin.
The Codex
column above then applies only to a Codex seat whose plugin selection includes openrig-core: every Codex hook command
exits 0 before running anything unless OpenRig gave that seat `OPENRIG_SEAT_PROJECT_DIR` and an explicit
`OPENRIG_NODE`.

**Under managed `disableSideloadFlags`.** Claude Code refuses `CLAUDE_CODE_PLUGIN_DIRS` at startup when its managed settings
set `disableSideloadFlags`, so a Claude seat that gets it (any seat with `openrig-core`, its own skill plugin or a
`plugin_dirs` entry) doesn't start. `rig config set launch.claude_sideload false` (default `true`) launches
Claude seats without the variable on every path above. Such a seat doesn't load `openrig-core`, so these hooks don't run
there, and its activity reports come only from the `claude_activity_hooks` copy in its `settings.local.json`, when its
profile selects `claude_activity_hooks`; otherwise it reports no activity. Its skills,
`openrig-core`'s included, are sent once it's ready as a list of files to read, as a Codex seat's are, and that list tells
the agent `openrig-core`'s hooks don't run when the seat selected it; no list is sent at
launch when it keeps none, and a native resume sends none (its result names where the list is). Its router lists the same
files and says it is a file to read, not an installed skill. `rig skill loadout --seat <seat> --apply` sends a changed list
to the running seat, an empty one included. Each launch's `--settings` allows reading that list, the seat's own skills and
`openrig-core`'s, beside the restore reads, and nothing else; a relaunch that keeps the running Claude's arguments adds
those reads with `--allowedTools`. A plugin-backed `agent_file`, `plugin_dirs` and a
`CLAUDE_CODE_PLUGIN_DIRS` in the seat's `env:` are left out, and a relaunch that keeps the running Claude's arguments (a
token-only `rig provider switch`, `rig seat restart <seat> --keep-conversation`) leaves out their `--agent openrig:<name>`,
`--plugin-dir` and `--plugin-url`. Each launch names what the seat asked for and didn't get. When
Claude's refusal is on the pane and the machine's managed settings file (`/etc/claude-code/managed-settings.json`, or
`/Library/Application Support/ClaudeCode/managed-settings.json` on macOS) sets `disableSideloadFlags`, the launch's reason
suggests the setting. OpenRig changes nothing else, and retries nothing.

Claude's additional firing signal is **transcript growth** — not turns (one turn
can burn 200k tokens across fifty tool calls) and not wall-clock (the failure is
sustained work, not elapsed time). Its default threshold is ~2.6MB of JSONL
growth (≈300k tokens); tune with `OPENRIG_REFOCUS_BYTES`. Codex never uses that
threshold: its exact `PostCompact` lifecycle hook is the trigger, avoiding a
redundant double-fire around Codex's own compaction cadence. Set
`OPENRIG_REFOCUS_NOW=1` for an on-demand refocus and
`OPENRIG_REFOCUS_ENABLED=0` to disable the feature. Fresh `SessionStart` is
always a no-op: the default onboarding pack owns fresh orientation. Both
runtimes retain `PostCompact` due-state for the next prompt. After a managed Claude
compaction, the acknowledgement-only boundary and other prompts (for up to 10 minutes)
are skipped without consuming that state, so the hook delivers on the restore request
(after 10 minutes, on the next prompt);
that request asks the seat to read the refocusing skill and consume the delivered
traces rather than rerun them, and the read-depth audit accounts for them. Otherwise the hook
is a no-op (it writes a stderr advisory when the transcript shrinks or the
session has no identity), and it degrades to silence on unrelated hook errors.
**Time budget.** By default each lookup (the trace, the content REF, `rig queue whoami`, `rig config`) gets 2 seconds,
as before, and a slow one ends as a reported gap (`TRACE GAP`, `REFOCUS CONTENT REF FAILED`, or a role marked
unknown). Set `OPENRIG_REFOCUS_BUDGET_MS` in a seat's environment to give a slow trace more time, up to 52000 (52 s).
Each lookup's cap then grows in proportion (at 45000 the trace may take 20 seconds; at 52000, about 23), and every lookup
is also cut to what is left of that budget, so the attempt delivers what it has and counts as failed. After a failed
attempt, the issue report gets its own 1.5 seconds once the lookups are done. Both registrations allow `refocus.cjs` 60
seconds, where they used to stop it at 5; the other OpenRig hooks keep theirs. So a default fire whose lookups together
pass 5 seconds now completes instead of being stopped with nothing delivered, and a hook that hangs outside its lookups
can hold a prompt for up to those 60 seconds.

For native OMP seats (`runtime: omp-tui`), the wrapper allows 25 seconds. Lookups get at most 23 seconds,
leaving 1.5 seconds for the issue report and 0.5 seconds for process overhead. If
`OPENRIG_REFOCUS_BUDGET_MS` exceeds 23000, the seat displays both budgets at session start.
Refocus stays pending until OMP accepts the custom message into the conversation. If OMP cancels
or retries prompt preparation, the next preparation can deliver the pending context.

A configured REF resolution failure degrades loudly in the delivered payload while still completing the hook — a
refocus must never break a seat's turn.

**Coordinating events.** Hook runs share a per-occupant pending revision and delivery claim. A new `PostCompact`
recorded while an earlier refocus is rendering remains due. A live delivery owner is honored even when the next hook
cannot take the start guard. Before writing context, a coordinated delivery reserves the completion guard; if it is
busy, that attempt emits no context and leaves the refocus pending for the next submission. An interrupted writer can
retry, and another compaction in the same turn gets its own refocus. The guard covers the output callback and state
update, not trace rendering or the daemon health report. These are hook-process controls, not evidence of native
submission overlap or of the model consuming the output. Unavailable or unwritable coordination retains the existing
fail-open delivery behavior; it does not guarantee one delivery when coordination fails.

Failed trace or configured-content resolution keeps refocus due. After three
consecutive failed attempts for the same seat and occupant, the hook emits one
idempotent issue-stream item tagged `issue,refocus`, visible through `rig stream
list --tag refocus`. A successful delivery resets that failure episode. An
unconfirmed stream write keeps the same item ID for the next failed attempt; it
does not send a wake, change seat status, or prove the agent read the content.

Because the hook runs at the seat's own turn boundaries, delivery to a
RUNNING seat needs no relaunch, no operator action, and no message traffic:
the next prompt the seat processes carries the content. The latency bound is
"the seat's next turn," which is also the earliest moment new orientation
could have been acted on anyway.

## The content is configurable — and never project-specific in source

Resolution order:

1. `OPENRIG_REFOCUS_CONTENT_REF` — a path-like context-library ref resolved
   through `rig context get`, so refocus receives the same assembled bytes as
   on-demand pull. This wins when REF and FILE are both set.
2. `OPENRIG_REFOCUS_CONTENT_FILE` — an operator-authored file, set in the
   environment the seat's harness runs in (rig and agent specs have no `env`
   key).
3. `$OPENRIG_HOME/refocus/REFOCUS.md` — the instance's standing content.
4. The generic default at
   `skills/refocusing/references/refocus.md`: three project-neutral orientation
   questions, the ladder itself, and a pointer to the separately shipped
   onboarding assets.

The hook names a resolved REF in the delivered payload. If REF resolution
fails, the payload starts with `REFOCUS CONTENT REF FAILED`, the exact ref, and
the resolver's reason, then continues with generic orientation. A broken ref
therefore stays visible without blocking the seat's session boundary. With REF
unset, the existing FILE and generic paths are unchanged.

Mission-, project-, or box-specific refocus text belongs in a context-library
entry or one of those FILES on the instance that needs it. **It must never be committed into product
source** — the shipped default carries no path, seat name, mission, or
practice that is not generally applicable.

Every delivered refocus pairs its content with the public `refocusing` skill's
path-only trace. Configure `OPENRIG_REFOCUS_TREES=topology|work|both` and
`OPENRIG_REFOCUS_DEPTH=light|full`; optional `OPENRIG_REFOCUS_TOPOLOGY_NODE`
and `OPENRIG_REFOCUS_WORK_NODE` select starts that cannot be derived. The
script resolves `topology.root` and `workspace.root` through live config and
reports broken links as gaps rather than following pointers.

This automatic hook path is additive to one-shot manual injection through
`rig send --context`; neither mode substitutes for the other.

## The work packet (off by default on every runtime, for now)

Set `OPENRIG_REFOCUS_WORK_PACKET=1` in a seat's harness environment so its
refocus carries the work it is actually doing as text rather than as pointers.
`=0` (or `off`, `false`, `no`) turns it off. Unset, each runtime's default
applies. A runtime's default becomes on only after a native run shows the
packet reaching the agent and leading to the right next action. No runtime has
been shown that yet, so today both Claude Code and Codex default to off.
With the switch on:

- The hook asks `rig queue whoami --work-candidates` for labelled evidence.
  That is each in-progress row's own `mission:` tag (a slice tag is optional),
  or for an untagged row the nearest local handoff ancestor's mission, plus
  blocked rows as held work and pending rows as possible next work. The
  strict `currentWork` derivation is unchanged.
- One direct, resolved tag is shown as the work, labelled with its source so
  the agent can correct a stale tag. Anything less certain lists every
  candidate's one-line intent and asks the agent to name its mission (or to say
  it has no current work), giving the `--work-start` route that then shows
  that mission's intent as text. With nothing in progress and a project
  selected for the seat, the missions it lists and that route are the
  project's, under its own missions root, and the route names the project root
  as `--work-root` so it runs on its own; otherwise they are workspace.root's.
  The project-level chain appears only as labelled orientation.
- A tag that does not resolve on this host is named, never replaced. A
  retargeted handoff, a remote ancestor or a lineage id kept qualified by its
  sender (`pushed:<host>:<id>`, `pulled:<entry>:<id>`) gives no assumed
  mission, even when a local row has that id. A mission named only in body
  text is not evidence.
- A row that names a mission but no `project:` is read in the catalog project
  whose entry lists the seat's rig, when that project is healthy, and its label
  says the project was inferred from the seat's rig. A row whose mission
  resolves under the configured missions root and not in that project keeps
  the configured root, as before. Any explicit `project:` tag decides for
  itself, even another project's. With no project associated with the rig, the
  row is read under the configured missions root as before.
- The seat's `LEARNED.md` contributes its `MY JOB HERE` and `STANDING DUTIES`
  sections, and notes and each node's `PROGRESS.md` contribute their
  `Current state` section. When a file has
  no such heading, the packet says so and shows a bounded excerpt. No heading
  is required.
- A notes or `LEARNED.md` file older than
  `OPENRIG_REFOCUS_NOTES_MAX_AGE_DAYS` (default 14) is named with its age, the
  age's source (`updated:` frontmatter, else mtime) and the threshold: a cue
  for judgment, not a staleness verdict.
- `rig scope slice progress <slice> --current-state "<text>"` and the
  corresponding mission command replace the current-state section and stamp
  `current_state_updated` in UTC. Repeating the same text leaves the stamp
  unchanged. The packet reports that stamp, or an unknown write time when it
  is absent; unrelated edits to the file do not refresh it. For a readme-only
  rail, the section and stamp live in the node's spec instead of PROGRESS.md.
- Each field is bounded on its own, with no total cap. A held or next row's
  summary and continuation are one line each (about 160 characters), with
  `rig queue show <id>` named when one was shortened. At most 20 held and 10
  next rows are shown, with how many there are and the `rig queue list` command
  for the rest. A matched section's body is cut at about 1,500 characters,
  pointing to `--depth full`.

`trace-to-root.py --packet --work-candidates <path|->` renders the same packet
by hand.

## After a compaction: the work-context summary

A post-compaction refocus opens with a short summary of the seat's work, ahead of the traces:

- **The selected project install:** the project and how it was selected, its intent, the context files and skills it declares, and
  each world's exact post-compaction profile command. It's read with `rig context work-install --json`, the same resolver as that
  command.
- **The current workflow packet:** its step, objective, close command and packet-bound guidance. It's read with
  `rig queue whoami --json --workflow-packets`, which lists the seat's open packets on their instance's current frontier (up to 10).
  The close command is printed whole, or, when it's longer than 1,500 bytes, a plain line names the `rig workflow show` command that
  prints it.

When several projects or several packets apply, the summary lists them all, each with the command to settle it, and chooses none.
Missing or unavailable guidance is one plain line, and the restore continues. A seat with no project and no packet gets one line.
The install part is bounded to 1,500 bytes and the workflow part to 3,000, and a cut says what was left out and where to read it.
Because the summary comes first, the existing output limits keep it inline and move only the trace tail to the saved full text. An
on-demand refocus doesn't include it. After a managed Claude compaction, it arrives with the restore request, like the traces.

Without `--workflow-packets`, the `rig queue whoami` answer is unchanged.

## With nothing in progress: held and pending work as context

When a seat holds no in-progress row, `rig queue whoami --json --held-work` also
carries its held (blocked) and pending rows as `heldAndPendingWork`: up to 50 of
each, with which list was cut. Without `--held-work` the answer is unchanged.
Each row has its summary (or, when it has none, its body's first line with words in it), its `mission:` and `slice:` tags, and
the mission and slice folders they resolve to through the row's project, or why
they don't. When a row's project can't be used, its tags are resolved under the
configured missions root instead. If another root could hold a mission of the
same name (the catalogue lists other projects, or it or the row's project in it
can't be read), `missionsRootFallback` says why, even when the mission is found
there. With no catalogue configured the configured root is the only root, and
the field stays empty. Completed rows are never read, and none of this changes what counts
as current work. With the work packet off, the hook asks for these rows on its
one lookup and passes them to the trace; with it on, the work packet's
`workCandidates` carries the same rows and fields. The trace shows them as
context, never as current work, each tag and reason as one line of at most 160
characters, with the row's `rig queue show` pointer when one was shortened:

- When every held and pending row resolves to one mission folder through its
  own project and neither list was cut, the trace shows that mission's chain under
  `CONTEXT FROM HELD AND PENDING WORK`, down to the slice when every row
  resolves to the same slice. Missions are compared by folder, so one mission
  name in two projects is two missions. Using this context does not resume a
  task.
- Otherwise (rows naming different missions, a row with no mission tag, a tag
  that doesn't resolve here, a mission found only through the fallback missions
  root, which may be another project's mission of the same name, or a cut list)
  it lists each mission the rows name with its folder and the command that
  reads it, and keeps the broad orientation. A folder outside `workspace.root`
  gets a command that names the known root holding it as `--work-root`, so the
  command works as the agent's own call. Only when a mission has no folder does
  the generic `--work-start <missions root>/<mission>` route appear, with the
  root quoted for the shell. Held rows are listed first; that is only the order
  shown.
- When no held or pending row names a mission, the orientation is as before.
- The roster-ready notice a freshly built rig gives each started agent, when it
  names no mission, isn't the seat's work toward any mission. Other rows OpenRig
  sends can carry real work, such as a relayed network request; they still count
  toward the mission choice. The daemon marks the roster notice `openrigNotice`, and the trace sets it
  aside when deciding whether the other rows settle one mission, counting it in
  the context line ("1 OpenRig notice set aside"). It stays listed with the
  pending or held rows.

In every case the held and pending rows follow the work section, labelled as in
the work packet. `trace-to-root.py --work-basis <basis> --held-work <path|->`
renders this by hand.

## Relation to chain files

The chain files are the durable, altitude-addressed home of orientation
content; the refocus channel is its delivery schedule. A practice added to a
rig's `LEARNED.md` today reaches running seats through their next refocus
trace, which reads `LEARNED.md` at each topology level. The default light trace
shows only about the first 800 characters of each `LEARNED.md` body, so a
practice appended to a longer file reaches seats only with
`OPENRIG_REFOCUS_DEPTH=full` or through the configured refocus content. A `CRAFT.md` practice
reaches them only through the configured refocus content (REF or FILE), and future
installs through the shipped defaults
(discovery → curation → ship, per the convention doc).

## What a refocus is NOT

A refocus corrects drift; it is not a wake (which restores liveness and must
not reframe work) and not a checkpoint (a deliberate phase-boundary pause).
Sending the heavy intervention when the light one was due is the most common
self-inflicted stall — the hook fires the light one automatically, which is
the point.
