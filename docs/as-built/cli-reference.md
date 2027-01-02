---
kind: as-built
title: CLI Reference — Registered Commands and Options
status: active
topics: [orchestration, coordination, observability, knowledge-and-context]
domains: [engineering-advisor, operating-advisor]
applies-when: |
  Looking up the complete registered rig command/option surface or locating
  the source that implements a command. Use command help for invocation details.
siblings: [README.md, codemap.md]
prerequisite-reads: [../reference/help.md]
last-verified-against-source: 99c84f139c22a199f9381ebfcf7ca6d63ec389f1
last-updated: 2026-12-11
---

# CLI Reference — Registered Commands and Options

Verified against the source commit in this page's `last-verified-against-source`
frontmatter.
The inventory below comes from the actual Commander tree returned by
[`createProgram()`](../../packages/cli/src/index.ts), not a grep of command
strings or an installed CLI from a different commit.

There are **96 top-level registrations**, **509 registered command objects**
below `rig` (including groups and the hidden `restore apply` and `exec connector` commands), and
**1,797 explicitly registered option objects**, including the root version
option. Aliases do not add command objects; short and long spellings of one option do not add option
objects. Commander-generated help is additional. These counts were taken from `createProgram()` at
`99c84f13`, not from a deployed release. Rows added since, checked against main at `72e6d45a`
(`seat rename`, `network invite`, the `studio` group, `watchdog fulfill`, `workspace register`, the `gateway text-bridge`
and `human notes`/`signals` rows, and `queue tag`'s flags), aren't in these counts; the counts weren't taken again. The snapshot covers the `exec`, `environment`
and `network` families, the `roster` and `telemetry` rows, `host edit`, `host remove`,
`terminal attach`, the `terminal open --all` and `terminal close --all` flags, the herdr-app
provider's `terminal close` row and `--app-home` options, and `scope slice close --in-place`;
since `e16972d7` it adds `queue wait`, `queue relay-answer`, `queue tag`, `queue export`,
`queue import` and `queue staging`, `mcp token rotate`, `scope mission parent`, and the file
forms (`--text-file`, `--body-file`, `--note-file`, `--reason-file`) beside their inline options;
since `50b01688` it adds `claude-context-collector`, the `compaction-packets` group, `host dial-home`
and `seat move-work`.

## Reading this reference

Each table row lists one registered command, its positional arguments,
command aliases, and its **own declared options**. `<value>` denotes a
required positional/option value; `[value]` is optional; `...` is variadic.
An option marked **required** was registered with Commander's mandatory
option setting. An option marked (repeatable) collects every value when it is
given more than once. Conditional requirements enforced by an action are not
encoded by this inventory.

Use `rig <command> --help` for descriptions, choices, defaults, and examples.
Defaults may depend on the current directory, configuration, or action code;
they are not fixed by the flags table. Parent command options are listed on
the parent row, not repeated on every child. The root declares `-V, --version`;
Commander also provides `-h, --help` and applicable `help [command]` handling.
The only explicit command alias at this pin is `rig host ls` for `host list`.

An option named `--json` selects the command's JSON mode; it does not imply
that every verb shares one response schema. The handler and its daemon
route remain the source for result/error shape and side effects.

## Entry points and practical routes

Bare `rig` opens the TUI, the status dashboard rather than an agent conversation, when both
stdin and stdout are terminals. Arguments,
pipes, and redirected streams follow normal CLI parsing.
[`runFrontDoor` and `openMissionControl`](../../packages/cli/src/front-door.ts)
own the entry behavior; [`tuiCommand`](../../packages/cli/src/commands/tui.ts)
owns explicit TUI options; `rig terminal open saved:kernel --window` opens a terminal view
of the OpenRig TUI, the operator and the advisor (in a new tab or window, or the current
Herdr session), and `rig tui --shared` is the dashboard-only fallback when that view cannot open. A daemon-down transport result can still open the
recovery cockpit; it is not automatically a reason to exit before rendering.

| Need | Start here |
|---|---|
| Install, upgrade, or make a first project | [Getting started](../reference/getting-started.md), then `rig setup --help` and `rig doctor --help`. |
| Inspect live state and diagnose failures | `rig ps`, `rig health`, `rig doctor`; [health diagnosis](../reference/health-diagnosis.md). |
| Define/start rigs and seats | `rig spec`, `rig agent`, `rig up`, `rig create`, `rig grow`, `rig seat continue`; [RigSpec](../reference/rig-spec.md) and [AgentSpec](../reference/agent-spec.md). |
| Snapshot, restore, or hand over | `rig snapshot`, `rig restore`, `rig restore-check`, `rig restore-packet`, `rig handover`; [lifecycle source map](architecture/lifecycle-snapshot-restore.md). |
| Find owned work or communicate | `rig queue`, `rig send`, `rig stream`, `rig chatroom`, `rig walk`; [coordination source map](architecture/coordination-primitive.md). |
| Work with projects, missions, slices, and proof | `rig scope`, `rig proof`, `rig workflow`; [project workspace](../reference/project-workspace.md), [SDLC conventions](../reference/sdlc-conventions.md) and [workflow specs](../reference/workflow-specs.md). |
| Read/project context and skills | `rig context`, `rig skill`, `rig package`; [context source map](architecture/plugin-agent-image-context-pack.md). |
| Connect another host or human channel | `rig host`, `rig gateway`, `rig slack`; [Slack setup](../reference/slack-app-setup.md). |
| Check, share, or start a rig bundle | `rig bundle check`, `rig bundle`, `rig up <GitHub folder link>`; [packaging source map](architecture/packaging-bootstrap-bundles.md). |
| Find a specialist seat across rigs and hosts | `rig roster` (read-only). |
| Read event, queue-transition, and tenure telemetry | `rig telemetry`. |

Do not confuse `rig project`'s coordination/classification surface with
`rig scope`'s project and work-tree commands. Likewise, `rig spec` manages
rig specifications, `rig specs` browses the spec library, and
`rig workflow specs` lists workflow specifications. The tree below preserves
those distinct registrations.

A successful read, queue admission, terminal delivery, proof judgment, and
publication are different operations. Consult the relevant command handler
and [workflow runtime](architecture/workflow-runtime.md) when deciding what a
result establishes. This reference does not turn an inventory entry into
permission to perform that operation.

## Reproducing the registration inventory

In a development checkout at the stamped commit, after installing its locked
dependencies and building the daemon and CLI, this import walks the registered
tree without parsing arguments or invoking command actions:

```sh
node --input-type=module <<'JS'
import { createProgram } from './packages/cli/dist/index.js';
const root = createProgram();
const rows = [];
function walk(command, prefix = '') {
  const path = prefix ? `${prefix} ${command.name()}` : command.name();
  rows.push({
    path,
    aliases: command.aliases(),
    arguments: command.registeredArguments.map(a => ({
      name: a.name(), required: a.required, variadic: a.variadic,
    })),
    options: command.options.map(o => ({
      flags: o.flags, required: Boolean(o.mandatory),
    })),
  });
  for (const child of command.commands) walk(child, path);
}
walk(root);
console.log(JSON.stringify({
  topLevel: root.commands.length,
  registeredCommands: rows.length - 1,
  declaredOptions: rows.reduce((n, row) => n + row.options.length, 0),
  rows,
}, null, 2));
JS
```

This inspects registration, not action semantics or availability of a running
daemon. [`index.ts`](../../packages/cli/src/index.ts) imports the command
factories; their implementations live in
[`packages/cli/src/commands/`](../../packages/cli/src/commands/).
The tables below retain registration order. Only the command/argument/alias/
option cells are mechanically transcribed; the explanations above are authored.

## Registered command tree

Root: `rig`; declared option: `-V, --version`.

### resource

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig resource` | — | `--rig <name>` |
| `rig resource link <kind> <url> <ref>` | — | — |
| `rig resource unlink <kind> <url> <ref>` | — | — |
| `rig resource list` | — | `--json` |

### start

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig start` | — | `--last`<br>`--all`<br>`--rigs <names...>`<br>`--concurrency <n>`<br>`--fresh <seats...>`<br>`--json` |

### daemon

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig daemon` | — | — |
| `rig daemon start` | — | `--port <port>`<br>`--host <host>`<br>`--db <path>`<br>`--allow-db-conflict`<br>`--no-kernel`<br>`--wait-for-kernel`<br>`--wait-for-kernel-ms <ms>` |
| `rig daemon stop` | — | — |
| `rig daemon status` | — | — |
| `rig daemon restart` | — | — |
| `rig daemon startup` | `[on\|off]` | `--print` |
| `rig daemon rig-links` | — | `--point-to <path>`<br>`--json` |
| `rig daemon logs` | — | `--follow` |

A seat launch puts a folder first on the seat's PATH, holding one `rig` link to the CLI that launched it
(`$OPENRIG_HOME/run/seat-bin/<folder>/rig`). When the daemon starts, it points the links OpenRig made in its home at its
own CLI, so a seat kept running across an upgrade to an install in another folder runs that CLI at its next `rig` call.
A link counts as OpenRig's only when its folder is named for where it leads, or the home's record
(`run/seat-bin-links.json`) says OpenRig pointed it there. A folder holding anything besides `rig`, a `rig` that isn't a
link, or a link something else changed is left as it is and named in `daemon.log`. Windows folders hold scripts, not
links, and are left alone. `rig daemon rig-links` lists where each link leads, with no daemon needed; `--point-to` points
the links OpenRig made at another installed OpenRig CLI (its package folder or rig entry file) and exits 1 when one
couldn't be pointed. Run it with the daemon stopped before starting a release that doesn't point the links itself
(0.8.5 or earlier), so that release's launches find their own link, and before removing the current release, whose
`rig` has this command.

### status

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig status` | — | `--json` |

`rig status --json` prints one object: `daemon`, `kernel`, `workspaceRoot`, `rigs`, `cmux` and `version`.
`version.installed` is the installed OpenRig as `rig --version` prints it, `version.daemon` the running daemon's in the
same form, from the build stamp its `/healthz` reports (`null` when it reported none, or none that is a semantic version, or wasn't read), and `version.same`
whether they're the same build (`null` when that can't be told). `daemon.reachable` has three values. `true`: the daemon answered its health probe (it may still
report `healthy: false`, and may carry a `reason` and `eventLoop` evidence). `false`: positively down
(`state` is `stopped` or `stale`). `null`: not confirmed (`state` is `unverified`, or `running`
with `reason: "unresponsive"` because `/healthz` did not answer). When `reachable` is not `true`,
the sections that were not read are `null`. `daemon.eventLoop` appears only when `daemon.healthy` is `false` and
`/healthz` answered with event-loop evidence, and it never includes the ten-minute `recent` window. `/healthz`'s own
`eventLoop.healthy: true` doesn't rule out a recent stall: to see recent completed gaps, read
`eventLoop.recent.maxGapMs` from the daemon's `/healthz`
(see [Daemon HTTP clients](../reference/daemon-http-clients.md)). On `running` and `unverified`, `daemon.bearerChecks` says what the
daemon's two bearer checks had when it started, never a token: `operator` is `configured`, `empty`, `absent` or `unknown`,
and `terminal` is `configured`, `operator`, `absent` or `unknown` (see
[Bearer tokens](../reference/daemon-http-clients.md#bearer-tokens)). `rig daemon start` and `rig daemon status` print
the same as one line. `rig daemon status` also prints the addresses the daemon listens on and its bind plan, and warns
when a listener outside loopback and the tailnet has no operator or terminal bearer check, or when one is on a public
address (with the fix); `rig doctor`'s `daemon_exposure` check gives the same public-address warning. Its `Version:`
line names the running daemon's version beside the installed one. When the daemon is older and a restart from here would
replace it (it runs on this machine, and `OPENRIG_URL` doesn't name another daemon than this home's, which
`rig daemon restart` refuses), it says the daemon hasn't been restarted since the upgrade and how to finish it:
`rig daemon restart` when nothing is registered to start the daemon at login or the registration matches this install,
`rig daemon startup on` when it doesn't match, and when that couldn't be read, `rig daemon restart` and then
`rig daemon startup on` if the daemon still runs the older version. A newer daemon is named as newer, with no restart
advice; it adds that a restart would start the older one only when nothing is registered or the registration matches this
install. A daemon that reports no version, or one that isn't a semantic version, reads `unknown`; a stopped one shows the
installed version only. `rig daemon status`
ends with `Starts at login: yes/no/unknown`, which names the launchd agent or systemd user unit for this home and says
whether it matches this install and this shell's environment. `rig daemon startup on` registers this home's daemon with the
OS manager (a systemd user unit or a launchd agent, plus a private environment file) and hands it the running daemon;
`rig daemon startup off` removes it and starts the daemon as `rig daemon start` does; `rig daemon startup --print` prints
the unit or agent and writes and loads nothing, with `on` or `off` too. `rig destroy` removes this home's registration and
its private file before it removes the state. Once it's on, `rig daemon start`, `stop` and `restart` (and the starts
`rig up`, `rig start` and `rig context` make) go through the manager; `rig daemon restart` is a stop then a start without
one (see [Run the daemon under a supervisor](../reference/getting-started.md#run-the-daemon-under-a-supervisor)).

### snapshot

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig snapshot <rig>` | — | `--intended-seats <ids>` |
| `rig snapshot list <rig>` | — | — |
| `rig snapshot prune <rig>` | — | `--keep <n>` (required)<br>`--apply`<br>`--json` |

### restore

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig restore` | — | — |
| `rig restore apply <snapshotId>` (hidden) | — | `--rig <rig>` **required** |
| `rig restore status <attemptId>` | — | `--rig <rig>` **required**<br>`--json` |

### crash-cart

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig crash-cart` | — | `--json` |

### gateway

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig gateway` | — | — |
| `rig gateway human` | — | — |
| `rig gateway human add <entityId>` | — | `--display-name <name>` **required**<br>`--binding <kind:connectorRef:secretsRef:role[:handle=<id>]>` (repeatable; without one, the person is reached in the Feed and Steering only)<br>`--delivery-class <A\|B\|C\|D>` **required**<br>`--away`<br>`--replace`<br>`--reason <reason>`<br>`--actor <actor>`<br>`--organization <id>`<br>`--group <id>` (repeatable)<br>`--policy <text>`<br>`--policy-file <path>`<br>`--default` |
| `rig gateway human list` | — | `--json` |
| `rig gateway human quiet` | — | — |
| `rig gateway human quiet set <entityId>` | — | `--daily <window>`<br>`--until <time>`<br>`--tz <zone>`<br>`--actor <actor>`<br>`--json` |
| `rig gateway human quiet end <entityId>` | — | `--actor <actor>`<br>`--json` |
| `rig gateway human quiet clear <entityId>` | — | `--actor <actor>`<br>`--json` |
| `rig gateway human quiet show <entityId>` | — | `--json` |
| `rig gateway human mode` | — | — |
| `rig gateway human mode save <entityId> <name>` | — | `--availability <value>`<br>`--expected-back <when>`<br>`--decision-room <words>`<br>`--exclude <item...>`<br>`--quiet <rule>`<br>`--tz <zone>`<br>`--account <where>`<br>`--actor <actor>`<br>`--json` |
| `rig gateway human mode saved <entityId> [name]` | — | `--json` |
| `rig gateway human mode apply <entityId> <name>` | — | `--until <time>`<br>`--tz <zone>`<br>`--actor <actor>`<br>`--json` |
| `rig gateway human mode current <entityId>` | — | `--json` |
| `rig gateway human mode end <entityId>` | — | `--scheduled`<br>`--actor <actor>`<br>`--json` |
| `rig gateway human mode account <entityId> <applicationId>` | — | `--json` |
| `rig gateway human mode room <entityId>` | — | `--json` |
| `rig gateway human mode decide <qitemId>` | — | `--application <id>` **required**<br>`--choose <question=option...>`<br>`--reason <why>` **required**<br>`--reversible`<br>`--irreversible`<br>`--actor <actor>`<br>`--json` |
| `rig gateway human mode decisions <entityId> <applicationId>` | — | `--json` |
| `rig gateway human notes` | — | — |
| `rig gateway human notes show <entityId>` | — | `--json` |
| `rig gateway human notes set <entityId>` | — | `--file <path>` **required**<br>`--distill`<br>`--reason <words>`<br>`--expect <revision>`<br>`--archive-file <path>`<br>`--observed <time>` (with `--distill`)<br>`--observed-after <card>` (with `--observed`)<br>`--actor <actor>`<br>`--json` |
| `rig gateway human notes undo <entityId>` | — | `--of <revision>` **required**<br>`--actor <actor>`<br>`--json` |
| `rig gateway human signals <entityId>` | — | `--since <time>`<br>`--after <card>` (with `--since`)<br>`--json` |
| `rig gateway human show <entityId>` | — | `--json` |
| `rig gateway human set <entityId> <field> <value>` | — | `--reason <reason>`<br>`--actor <actor>` |
| `rig gateway human remove <entityId>` | — | `--force` |
| `rig gateway channel` | — | — |
| `rig gateway channel add <id>` | — | `--display-name <name>` **required**<br>`--binding <slack:connectorRef:secretsRef:channelId>` **required**<br>`--organization <id>`<br>`--group <id>` (repeatable)<br>`--policy <text>`<br>`--policy-file <path>`<br>`--replace` |
| `rig gateway channel remove <id>` | — | `--force` |
| `rig gateway org` | — | — |
| `rig gateway org set <id>` | — | `--name <name>`<br>`--policy <text>`<br>`--policy-file <path>` |
| `rig gateway group` | — | — |
| `rig gateway group set <id>` | — | `--organization <id>`<br>`--name <name>`<br>`--policy <text>`<br>`--policy-file <path>` |
| `rig gateway participants` | — | `--organization <id>`<br>`--json` |
| `rig gateway default [entityId]` | — | `--clear` |
| `rig gateway text-bridge` | — | — |
| `rig gateway text-bridge run` | — | `--config <path>` **required** |
| `rig gateway text-bridge join-phrase` | — | `--digits <n>` (4, 5 or 6; default 4)<br>`--config <path>`<br>`--alias <alias>` (with `--config`; the two go together)<br>`--json` |

- Several people may be registered. Organizations, groups, readable policy, shared channels and the default person are
  kept in `$OPENRIG_HOME/gateway/participants.yaml`, never in a person's fragment, so an older daemon still loads every
  person after a rollback. `human set <entityId> organization|groups|policy <value>` writes there (`unset` clears;
  `@<path>` reads a policy file). `participants --json` carries each participant's `kind`, `address`, `organization`,
  `groups`, `default` and `policy` (a list of `{ source, text }`, organization first), plus `default`, `organizations`,
  `groups`, `warnings` and `participantFile`. `default` with no argument prints the current default and its source
  (`chosen` or `only-person`), or `null` with the reason. See `docs/reference/gateway-participants.md`.
- `human set <entityId> slack-subscription <value>` — sets the person's Slack subscription: `every-ask` (the default) posts every ask to them to Slack; `urgent-only` posts only asks created with `--alert`, and other asks wait on Steering and the TUI; `unset` removes the authored subscription so the default applies. `human show` prints the value with its origin, `authored` or `default` (`slack-subscription: every-ask (default)`); `--json` carries it as `record.slackSubscription` `{ value, source }`.
- `human set <entityId> permission-alert-delay <minutes|unset>` — when a seat stops at a permission prompt, adds a minimum wait of that many minutes (a whole number, 1 or more) before OpenRig's alert posts to this person, and posts nothing if the prompt is answered first. The longer of this setting and any existing delivery deferral applies: an away escalation with the built-in 30-minute deferral still waits 30 minutes with a setting of 10. The alert still reaches agents at once. `unset` (the default) removes only this extra minimum; existing deferrals still apply. `human show` prints `permission-alert-delay: 10 minute(s) (authored)` or `none, posts at once (default)`; `--json` carries it as `record.prefs.permissionAlertDelayMinutes` `{ value, source }` (`value` is null when unset). See `docs/reference/slack-app-setup.md`.
- `human set <entityId> binding.<n> <spec|unset>` — replaces `binding.<n>` with a full `kind:connectorRef:secretsRef:role[:handle=<id>]` spec, or removes that slot when `<value>` is `unset`. Removing a binding keeps the person, their preferences, their other bindings and their open questions, and prints `remainingBindings` (with their shifted `binding.<n>` slot indexes; the primary's slot shifts down too when a lower-index secondary is removed) plus `note`. No replacement `primary` is chosen silently: unsetting a `primary` while secondary bindings remain is refused, teaching how to replace the primary slot in place, promote an existing secondary binding (first save that binding's full spec from `rig gateway human show <entityId> --json`, then unset that secondary slot, then find the primary's current slot in `remainingBindings` or `rig gateway human show <entityId> --json` and set it to the saved spec with role `primary` — promotion replaces the former primary binding, and its connector reference and inbound handle are not retained as a secondary), or unset the secondary slots first using their current slot indexes from `remainingBindings` or `rig gateway human show <entityId>` and finish at `binding.0` when removing every binding. Removing the last binding makes the current delivery episode inactive so new missing-post findings stop (an already-open recovery item for an undelivered notice may remain, and the current delivery-outcome display may disappear while historical receipt notes remain); it does not answer, close or cancel open questions, cancel or reroute already-prepared deliveries, or retract anything a bridge has already accepted.
- `human set <entityId> binding.<n> <spec>` with `<n>` equal to the number of bindings the person has now (the next free slot) adds a binding beside the others, such as a secondary relay for an urgent text route, and leaves their other settings as they are. A person with no binding yet gets their first through `rig gateway human add <entityId> --replace`.
- `human set <entityId> text-route <connectorRef|none>` — gives the person an urgent text route: the `connectorRef` of their relay binding with role `secondary` and a handle, which texts their phone through a text bridge; `none` removes the route. `text-route.filter` is `urgent-only` (the default: asks created with `--alert`, and escalations) or `every-interrupt`; `text-route.content` is `summary` (the default: the asker, one line and the reply code) or `full`; `text-route.paused` is `true` or `false`. Those three need a route set first. Text routes are kept in their own file, `$OPENRIG_HOME/gateway/text-routes.yaml`, which older daemons don't read. `human show` prints `text-route:` and `text-route-history:` lines (`text-route: none state=not-configured` when there is none); `--json` carries it as `record.textRoute`.
- `rig gateway text-bridge run --config <path>` runs the reference text bridge until stopped (Ctrl-C): it listens on loopback for the daemon's texts (point `OPENRIG_RELAY_URL` at it) and polls the phone hardware for replies. The config is a private JSON file (mode 0600; the bridge warns when others can read it) with `daemonUrl`, `listen {host, port}`, `relayEnvFile`, `people {alias: number}`, `join {alias, phrase}` or null, `backend {kind: "glinet", url, username, passwordFile, bus, pollSeconds}` and `stateDir`. A text the bridge accepted was handed to the phone hardware, which is not proof it arrived. `text-bridge join-phrase` prints a fresh one-time phrase such as `openrig join 4821` for the person to text from their own phone to the bridge's number; with `--config` and `--alias` it is also saved in that config, and a running bridge picks it up at its next poll.
- `human notes show|set|undo <entityId>` — a person's Needs you notes: what to bring them, how, and what not to, learned from what they did with past cards; agents read them before raising a card. `notes set --file <path>` replaces them: the person's own edit is theirs; anyone else's is recorded as their edit (or, with `--distill`, a distill), kept within the budget, and tells the person once. `--expect <revision>` refuses the write if the notes changed since that read. `notes undo --of <revision>` puts back the version before that change, which must still be the current one. `human signals <entityId>` lists what the person did with their cards (answers, closes, and signals such as more or fewer like this, Later, Declined, Already done), titles and their own words only, never a card's body; without `--since` it reads from the last notes change, else the last 30 days.

### parked

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig parked [seat]` | — | `--rig <rig>`<br>`--json` |

### studio

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig studio` | — | — |
| `rig studio drive <app> [body]` | — | `--since <gen>` (with no body) |
| `rig studio focus <app> [body]` | — | `--since <gen>` (with no body) |
| `rig studio context <app>` | — | — |
| `rig studio annotate <app> [body]` | — | `--scope <scope>` (with no body)<br>`--context <context>` (with no body; not with `--scope`) |

`rig studio` works with an app in this machine's Studio as the calling agent: the daemon carries the request to Studio as
this seat, and Studio records the seat as `by`. A `[body]` is the app contract's JSON object, inline or as `@file`; with
no body, `drive`, `focus` and `annotate` read instead of write (a `drive` read counts as the app polling, so its
listening reads true for a while). `context` reads what the app is showing and what the person has selected (its focus
record) without that side effect, and prints `{ app, focus }`. `annotate` with a body replaces this agent's own marks in
the body's scope and leaves everyone else's; with no body it reads every mark on a board: the app's own board, the one
`--scope` names, or, with `--context`, the board for a context the app declared.

### export

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig export <rig>` | — | `-o, --output <path>` |

### import

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig import <path>` | — | `--instantiate`<br>`--materialize-only`<br>`--operation-id <uuid>`<br>`--json`<br>`--workspace-only`<br>`--preflight`<br>`--target-rig <rigId>`<br>`--rig-root <root>`<br>`--cwd <path>` |

### ui

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig ui` | — | — |
| `rig ui open` | — | `--print`<br>`--json`<br>`--classic` |

### tui

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig tui` | — | `--shared` |
| `rig tui commands` | — | `--json` |

### package

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig package` | — | — |
| `rig package validate <path>` | — | — |
| `rig package plan <path>` | — | `--target <dir>`<br>`--runtime <runtime>`<br>`--role <name>` |
| `rig package install <path>` | — | `--target <dir>`<br>`--runtime <runtime>`<br>`--role <name>`<br>`--allow-merge` |
| `rig package rollback <installId>` | — | `--discard-edits` |
| `rig package list` | — | — |

`rig package rollback` checks the whole install first. When a file was edited since the install it stops, names the file and
changes nothing; `--discard-edits` rolls back even so and names the files whose edits it threw away. A missing backup always
stops it.

`rig package plan` and `rig package install` end with an "Outside the usual folder (installed as named):" list when a
skill or agent export lands outside its kind's usual folder but still inside the target, such as a name containing `..`
that doesn't climb above it. The usual folders are `.claude/skills/` and `.claude/agents/` for `claude-code`, and
`.agents/skills/` and `.agents/` for other runtimes. The export still installs as named; the list only says where it went.
A name that would climb above the target is still refused. The daemon's `/api/packages/plan` and `/api/packages/install`
responses carry the same lines as `warnings`, each affected plan entry carries `outsideKindFolder` (`destination` and `kindFolder`,
relative to the target), and a bootstrap's package step adds the lines to its warnings, prefixed with the package and
runtime.

### bootstrap

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig bootstrap <spec>` | — | `--plan`<br>`--yes`<br>`--cwd <path>`<br>`--target <path>`<br>`--skip-version-check`<br>`--force`<br>`--json` |

### requirements

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig requirements <spec>` | — | `--json` |

### discover

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig discover` | — | `--json`<br>`--draft` |

### attach

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig attach` | — | `--self` **required**<br>`--rig <rigId>` **required**<br>`--node <logicalId>`<br>`--pod <namespace>`<br>`--member <name>`<br>`--runtime <runtime>`<br>`--cwd <path>`<br>`--display-name <name>`<br>`--print-env`<br>`--shell <shell>` (`sh`, `powershell`)<br>`--json` |

### bind

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig bind <discoveredId>` | — | `--rig <rigId>` **required**<br>`--node <logicalId>`<br>`--pod <namespace>`<br>`--member <name>` |

### adopt

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig adopt <path>` | — | `--bind <logicalId=tmuxSessionOrDiscoveryId>` (repeatable)<br>`--bindings-file <path>`<br>`--target-rig <rigId>`<br>`--rig-root <root>`<br>`--json` |

### bundle

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig bundle` | — | — |
| `rig bundle create <spec>` | — | `-o, --output <path>` **required**<br>`--name <name>`<br>`--bundle-version <ver>`<br>`--include-login-files`<br>`--include-packages <refs...>`<br>`--rig-root <root>`<br>`--context-pack <dir>` (repeatable)<br>`--project-dir <dir>`<br>`--preset <name>`<br>`--seat <member=runtime>` (repeatable)<br>`--notes <text>`<br>`--include-builder-identity`<br>`--min-daemon-version <ver>`<br>`--min-cli-version <ver>`<br>`--allow-drift`<br>`--json` |
| `rig bundle configurations <spec>` | — | `--json` |
| `rig bundle inspect <path>` | — | `--preset <name>`<br>`--seat <member=runtime>` (repeatable)<br>`--json` |
| `rig bundle install <path>` | — | `--preset <name>`<br>`--seat <member=runtime>` (repeatable)<br>`--non-interruptive`<br>`--no-non-interruptive`<br>`--plan`<br>`--yes`<br>`--target <root>`<br>`--cwd <path>`<br>`--skip-version-check`<br>`--force`<br>`--json` |
| `rig bundle check <folder>` | — | `--json` |
| `rig bundle history` | — | `--rig <name>`<br>`--since <iso>`<br>`--json` |

### up

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig up <source>` | — | `--non-interruptive`<br>`--no-non-interruptive`<br>`--plan`<br>`--yes`<br>`--timeout <seconds>`<br>`--cwd <path>`<br>`--env <KEY=VALUE>` (repeatable)<br>`--name <rig>`<br>`--target <root>`<br>`--preset <name>`<br>`--seat <member=runtime>` (repeatable)<br>`--existing`<br>`--fresh <seats...>`<br>`--json`<br>`--host <id>` |

### down

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig down <rig>` | — | `--delete`<br>`--force`<br>`--snapshot`<br>`--yes`<br>`--json`<br>`--host <id>` |

Before closing the seats' terminals, down lets each Claude Code or Codex agent exit through its own shutdown: TERM to
Claude Code itself, `/exit` typed into Codex only while its input box is empty with no prompt open (TERM otherwise).
Each waits up to 3 s for the agent's exit, then sends KILL and waits up to 3 s again. The output and `runtimeExits` in
the JSON say, per seat, what that step saw, and why: it exited through its own shutdown (`graceful`, also when no agent
was left running), it was seen to end on a signal (`forced`), or its end wasn't seen (`unverified`). Whether each
terminal then closed is the stop's own result: the session count and any warning (`sessionsKilled` and `errors`).
`--force` closes the terminals at once, without that step.

### archive

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig archive <rig>` | — | `--force`<br>`--json` |

### unarchive

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig unarchive <rig>` | — | `--json` |

### host

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig host` | — | — |
| `rig host add` | — | `--id <id>` **required**<br>`--host-id <hostId>`<br>`--transport <transport>`<br>`--target <target>`<br>`--user <user>`<br>`--url <url>`<br>`--bearer-env <name>`<br>`--bearer-file <path>`<br>`--headers-file <path>`<br>`--queue-delivery <mode>`<br>`--queue-pull`<br>`--queue-pull-as <name>`<br>`--remote-home <path>`<br>`--remote-cli <path>`<br>`--remote-url <url>`<br>`--notes <text>`<br>`--json` |
| `rig host select <id>` | — | `--json` |
| `rig host rename <name>` | — | `--json` |
| `rig host edit <id>` | — | `--host-id <hostId>`<br>`--target <target>`<br>`--user <user>`<br>`--url <url>`<br>`--headers-file <path>`<br>`--queue-delivery <mode>`<br>`--queue-pull`<br>`--no-queue-pull`<br>`--queue-pull-as <name>`<br>`--remote-home <path>`<br>`--remote-cli <path>`<br>`--remote-url <url>`<br>`--notes <text>`<br>`--typing-off <seats>`<br>`--json` |
| `rig host remove <id>` | — | `--json` |
| `rig host pair <url>` | — | `--id <id>`<br>`--timeout <seconds>`<br>`--human <address>`<br>`--headers-file <path>`<br>`--json` |
| `rig host dial-home [address]` | — | `--attempt <id>`<br>`--status`<br>`--remove`<br>`--headers-file <path>`<br>`--bearer <token>`<br>`--json` |
| `rig host approve <request>` | — | `--bearer <token>`<br>`--json` |
| `rig host deny <request>` | — | `--bearer <token>`<br>`--json` |
| `rig host list` | `ls` | `--json` |
| `rig host doctor <id>` | — | `--posture <profile>`<br>`--public-addr <ip>`<br>`--json` |

`rig host pair` needs the target daemon to run with `OPENRIG_AUTH_BEARER_TOKEN` set,
even when it is bound to a tailnet address and so starts without one: pairing hands
over that token. Without it, the target's `POST /api/hosts/pair-request` answers 409
`pair_target_no_bearer`; it answers 409 `pair_human_required` when no single
registered person can approve (none, or several with no default; name one with
`--human`) (`packages/daemon/src/routes/hosts.ts:379-398`).

The request stays open on the target for as long as `--timeout` waits (600 seconds by default), and the person's
approval says how long and until when, in UTC. A target that reports who was asked (`person`) and who reads their answer (`owner`), or why
nobody does yet (`noReader`), has `rig host pair` name them; an older target's reply keeps the general text. With
nobody registered on the target, its refusal (409 `pair_human_required`) says to register a person there:
`rig gateway human add <entityId> --display-name <name> --delivery-class B --default`. A target older than this CLI ignores the timeout and keeps the request
10 minutes.

On a 0.7.11 or later target, its person answers the request in the TUI (`rig tui`, then `attention`: open it), on
Steering, or in Slack: with Approve or Deny, or in their own words. Typed words never deny it.
- **When the target has a receiving agent** (the one chosen in `agents.operator_session`, else its kernel operator
  `operator-agent@kernel`), it asks. The person's answer, a click or their words, comes back to it as a reply, and it
  decides with `rig host approve <code>` or `rig host deny <code>`. It asks the person back when the answer isn't clear.
  The person is told once that their answer was received. If the agent isn't running, the request and that receipt say
  so, and they name the direct controls (below). The request stays pending, never granted or denied, until a decision or
  expiry. If the agent doesn't pick up the answer, the person is told at expiry that it didn't.
- **When the target has no receiving agent** (or the queue can't send rows to it, or OpenRig couldn't read which; the
  request says which, and names a chosen agent it couldn't use), the person's answer, a click or their words, is kept on
  the request and decides nothing. (A Steering Deny or Drop, which closes the request, still refuses it.) The person
  gets one receipt naming the direct controls. If a receiving agent is set
  before the request expires, it gets their answer once and decides. (On 0.7.11, Approve and Deny decided at once here,
  and words were asked again.)
- **The direct controls:** the target's TUI pairing settings (`rig tui`, then Settings, Instance & work, Pairing
  requests; the Feed's request opens it there), or `rig host approve|deny` below. The TUI lists the open requests from
  `GET /api/hosts/pair-requests` (code, requester, expiry, status, who reads the answer, and the person's kept answer,
  so an Approve over a kept Deny is made knowingly; no credential), reads the
  request again before Approve or Deny, and decides through `POST /api/hosts/pair-decision` with its operator bearer
  token. A decision it can't confirm (a timeout, a lost connection or a server error) reads "outcome unknown" and is
  read again, never sent twice.
- **Either way,** the outcome reaches the person as its own update: approved or denied, and by whom.

On either target, `rig host approve <request>` or `rig host deny <request>` (the pairing code, or the request's
approval row id), run on the target from an agent seat or a plain terminal, decides it. It needs the target daemon's operator bearer
token: an agent seat carries `OPENRIG_AUTH_BEARER_TOKEN`, and a person sets it or passes `--bearer <token>`. Without
it the daemon answers 401, and nothing is decided. It decides once, and refuses an
unknown (404 `pair_request_unknown`), expired (409 `pair_request_expired`) or already-decided (409
`pair_request_decided`) request, including one its row already decided before the requester's next check (an agent
seat's close naming Approve, or a refusing close). A close never approves over the person's recorded Deny. It records who decided: the seat, or `human@host` from a plain terminal. The person
gets one update with the result. An agent seat's `rig queue update <id> --state done --closure-reason no-follow-on
--resolution approve` on an unanswered request still approves, and any other close that carries no answer and isn't
the person's own reply, or `--state denied`, refuses. To refuse a pairing, use Deny on the target's pairing settings or on Steering, run
`rig host deny`, or let it expire (nothing is persisted). At its deadline a request's ask closes as expired, even when the requester stopped waiting, so a late click there isn't
accepted. The decisions live in the daemon's memory, as the requests do, so a daemon restart drops an open request.

A 0.7.10 or earlier target asks no question. Its person approves with the request's Approve, in the TUI (`rig tui`,
then `attention`: open it; the TUI from 0.7.1) or on Steering, and from an agent seat `rig queue update <id> --state done
--closure-reason no-follow-on` approves. There, every close that leaves the request `done` approves it, whatever its
closure reason: a typed reply, or an agent seat's `rig queue update <id> --state done --closure-reason denied`,
included. To refuse a pairing on such a target, let it expire, or from an agent seat set the request `denied`
(`rig queue update <id> --state denied`); a `canceled` or `failed` state refuses too.

Registration makes a host visible in topology; remote FEED attention remains opt-in.
The human-readable success output of `host add` and `host pair` now includes the FEED
next step alongside the existing `host doctor` suggestion. For an HTTP entry named
`laptop`, run this on the local instance to include its attention items:

```sh
rig config set feed.subscriptions.laptop.enabled true
```

The key uses the registry id, including any dots, and defaults to `false`. Registration
does not change that setting. SSH entries instead explain that FEED needs an HTTP entry;
ids reserved by feed settings (such as `progress`) get a different-id suggestion rather
than an invalid command. `--json` keeps its single JSON result without these hints.
The host CLI tests execute the advertised command against an isolated config and cover
registration, reserved names and JSON output; pairing responses are simulated, so they
do not establish connectivity to a live peer.

### claude-context-collector

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig claude-context-collector <context-output-path-or-dir> [provider-usage-dir]` | — | — |

### ps

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig ps` | — | `--json`<br>`--no-cleanup`<br>`--resources`<br>`--nodes`<br>`--full`<br>`--verbose`<br>`--limit <n>`<br>`--fields <list>`<br>`--summary`<br>`--filter <key=value>`<br>`--active`<br>`--running`<br>`-A, --all-rigs`<br>`--rig <name>`<br>`--session <name>`<br>`--include-archived`<br>`--host <id>`<br>`--all-hosts`<br>`--hosts <ids>` |

- `--nodes --json` — each seat carries the daemon's served `needsAttention` flag; the CLI doesn't re-derive it, and it is absent when an older daemon doesn't serve it. `arbitratedNeedsInput` and `needsInputEvidence` (`{ rung, observedAt }` or null) come with `--full`, or by name through `--fields`. `startedWithoutRequired` lists the required startup files a handover's successor started without, and the compact read keeps it.

### roster

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig roster` | — | — |
| `rig roster list` | — | `--folder <path>`<br>`--json` |
| `rig roster show <id>` | — | `--folder <path>`<br>`--json` |
| `rig roster find <query>` | — | `--folder <path>`<br>`--json` |

### mcp

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig mcp` | — | — |
| `rig mcp serve` | — | `--port <port>`<br>`--http`<br>`--bind <host:port>`<br>`--grant-service <url>`<br>`--grant-service-header-file <path>`<br>`--oauth-resource <url>`<br>`--oauth-issuer <url>`<br>`--front-door`<br>`--task-destination <seat>`<br>`--tool-profile <profile>`<br>`--wait-ceiling <seconds>` |
| `rig mcp calls` | — | `--since <hour>`<br>`--json` |
| `rig mcp token` | — | — |
| `rig mcp token add <name>` | — | `--seat <session>` **required**<br>`--rig <name...>`<br>`--root <name...>`<br>`--workspace`<br>`--owner`<br>`--allow <object:actions>` (repeatable)<br>`--person <entity_id>`<br>`--seats <sessions...>` |
| `rig mcp token list` | — | `--json` |
| `rig mcp token revoke <name>` | — | — |
| `rig mcp token rotate <name>` | — | — |

The MCP `rig_network_request` tool reaches the same network request route without a shell. Pass `peer`,
`requestId`, `body`, optional `summary`, and optional `binding` (otherwise the caller's seat). Read the answer
on the same local id with `rig_queue_show`; see [network requests through MCP](../reference/network-connector.md#requesting-through-mcp)
for retry and waiting behavior, including the external client's need to check again.

### acp

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig acp` | — | — |
| `rig acp run <qitemId> <agent...>` | — | `--cwd <dir>`<br>`--permissions-to <session>`<br>`--load-session <id>`<br>`--poll-seconds <n>` |
| `rig acp serve` | — | `--to <member@rig>`<br>`--as <address>`<br>`--poll-seconds <n>` |
| `rig acp cancel <runId>` | — | — |
| `rig acp stop <runId> [stopCommand...]` | — | — |

### exec

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig exec` | — | — |
| `rig exec harnesses` | — | `--json` |
| `rig exec run <qitemId> [agent...]` | — | `--harness <name>`<br>`--cwd <dir>`<br>`--permissions-to <session>`<br>`--load-session <id>`<br>`--from-run <runId>`<br>`--wait`<br>`--plan`<br>`--again`<br>`--poll-seconds <n>` |
| `rig exec history` | — | `--rig <name>`<br>`--json` |
| `rig exec status <runIdOrQitemId>` | — | `--json` |
| `rig exec cancel <runId>` | — | — |
| `rig exec connector <runId>` (hidden) | — | — |

### agent

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig agent` | — | — |
| `rig agent validate <path>` | — | `--json` |

### spec

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig spec` | — | — |
| `rig spec show <rig-id>` | — | `--json`<br>`--as-template` |
| `rig spec audit <path>` | — | `--json` |
| `rig spec validate <path>` | — | `--json` |
| `rig spec preflight <path>` | — | `--rig-root <root>`<br>`--json` |

### transcript

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig transcript <session>` | — | `--tail <lines>`<br>`--grep <pattern>`<br>`--host <id>`<br>`--json` |

### send

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig send [session] [text]` | — | `--text-file <path>`<br>`--to <sessions>` (repeatable)<br>`--pod <name>`<br>`--rig <name>`<br>`--verify`<br>`--force`<br>`--wait-for-idle <seconds>`<br>`--raw`<br>`--dangerously-interact`<br>`--type-without-checking`<br>`--reason <text>`<br>`--urgent`<br>`--host <id>`<br>`--from <session>`<br>`--context <ref>`<br>`--json` |

### stream

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig stream` | — | — |
| `rig stream emit` | — | `--source <session>` **required**<br>`--body <text>`<br>`--body-file <path>`<br>`--hint-destination <session>`<br>`--hint-type <type>`<br>`--hint-urgency <urgency>`<br>`--hint-tags <tags>`<br>`--format <fmt>`<br>`--interrupt`<br>`--id <streamItemId>`<br>`--json` |
| `rig stream list` | — | `--source <session>`<br>`--hint-destination <session>`<br>`--tag <tag>`<br>`--since <iso>`<br>`--until <iso>`<br>`--limit <n>`<br>`--after <sortKey>`<br>`--include-archived`<br>`--metadata-only`<br>`--json` |
| `rig stream watch` | — | `--json` |
| `rig stream show <streamItemId>` | — | `--json` |
| `rig stream archive <streamItemId>` | — | `--json` |
| `rig stream subscribe <readerSession>` | — | `--tags <tags>`<br>`--type <hintType>`<br>`--actor <session>`<br>`--json` |
| `rig stream unsubscribe <readerSession>` | — | `--json` |
| `rig stream subscriptions` | — | `--json` |
| `rig stream read` | — | `--limit <n>`<br>`--reader <session>`<br>`--json` |
| `rig stream act <streamItemId>` | — | `--work <qitemId>`<br>`--decline <reason>`<br>`--duplicate <id>`<br>`--reader <session>`<br>`--json` |

Stream intake: the `stream.intake` setting (default `queue.worker`, or a canonical `<seat>@<rig>`) receives each emitted item.
It opens an intake row for that seat, which wakes it, or adds a note to that seat's intake row still pending; a `critical`
or interrupting item makes the row urgent. `rig config set stream.intake off` keeps emits passive. A runner's
default-permit record (tag `runner-permission-permit`) opens no row.

When neither the automatic path nor intake has recorded a routing decision for an item, `rig stream show` asks the daemon
where intake recorded it (`GET /api/stream/<streamItemId>/intake`) and reports one of three stages:
- `in_intake`: the item opened an intake row, or was added as a note to a pending one. The line names the row and its
  state. If that row is `done`, `failed`, `denied` or `canceled`, it says the row closed without a recorded decision for
  this item; a handed-off row isn't counted as closed, since its successor may still decide.
- `awaiting_intake`: intake has no record of the item.
- `intake_unknown`: it couldn't be checked, because the daemon doesn't serve that read (an older daemon), the read failed,
  or only a truncated intake note matches the item's long id, so it cannot identify the item exactly.

As with the other stages that have no automatic work, work a reader linked with `rig stream act --work` decides the stage.

### queue

`rig queue create --expires-at <iso>` records an informational ISO timestamp. Passing the date leaves
the item and its dependents in their current state. To wake the item owner to reassess a blocker, use
`rig queue block <qitemId> --on <blocker> --wake-after <duration> --continuation <text>`.
For example, this parks the item on an external blocker and reminds the owner in 30 minutes.

```sh
rig queue block qitem-20261010180000-abcd --on external:ci --wake-after 30m \
  --continuation "Check whether CI passed and update this item."
```

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig queue` | — | — |
| `rig queue create` | — | `--source <session>`<br>`--destination <session>` **required**<br>`--body <text>`<br>`--body-file <path>`<br>`--body-context <ref>`<br>`--mission <id>`<br>`--slice <id>`<br>`--gate <role>`<br>`--priority <priority>`<br>`--tier <tier>`<br>`--tags <tags>`<br>`--expires-at <iso>`<br>`--blocked-on <blocker>`<br>`--wake-after <duration>`<br>`--id <qitemId>`<br>`--target-repo <name>`<br>`--summary <text>`<br>`--human-intent <intent>`<br>`--alert`<br>`--human-detail-file <path>`<br>`--reply-to <qitemId>`<br>`--human-questions-file <path>`<br>`--evidence-ref <path>`<br>`--host <id>`<br>`--return-route <route>`<br>`--no-nudge`<br>`--verify`<br>`--full`<br>`--json` |
| `rig queue claim <qitemId>` | — | `--destination <session>`<br>`--full`<br>`--json` |
| `rig queue unclaim <qitemId>` | — | `--destination <session>`<br>`--reason <text>`<br>`--reason-file <path>`<br>`--full`<br>`--json` |
| `rig queue update <qitemId>` | — | `--actor <session>`<br>`--state <state>`<br>`--expect-state <state>`<br>`--reopen`<br>`--closure-reason <reason>`<br>`--closure-target <target>`<br>`--closure-required-at <iso>`<br>`--resolution <text>`<br>`--resolution-file <path>`<br>`--blocked-on <blocker>`<br>`--wake-watchdog <jobId>`<br>`--wake-after <duration>`<br>`--summary <text>`<br>`--evidence-ref <path>`<br>`--note <text>`<br>`--note-file <path>`<br>`--source <name@external>`<br>`--host <id>`<br>`--full`<br>`--json` |
| `rig queue relay-answer <qitemId>` | — | `--attributed-to <person>` **required**<br>`--channel <channel>` **required**<br>`--text <text>`<br>`--text-file <path>`<br>`--question-id <id>`<br>`--option-id <id>`<br>`--answered-at <iso>`<br>`--json` |
| `rig queue tag <qitemId>` | — | `--add <tag>` (repeatable)<br>`--remove <tag>` (repeatable; a `project:`, `mission:` or `slice:` tag only)<br>`--expect-filing <id>` (with `--remove`; a `filingTransitionId` or `none`)<br>`--json`<br>(at least one `--add` or `--remove`) |
| `rig queue block <qitemId>` | — | `--on <blocker>` **required**<br>`--actor <session>`<br>`--summary <text>`<br>`--evidence-ref <path>`<br>`--note <text>`<br>`--note-file <path>`<br>`--continuation <text>`<br>`--wake-watchdog <jobId>`<br>`--wake-after <duration>`<br>`--host <id>`<br>`--full`<br>`--json` |
| `rig queue clear-timer <qitemId>` | — | `--json` |
| `rig queue resolve <qitemId>` | — | `--decision <text>` **required**<br>`--actor <session>`<br>`--bearer <token>`<br>`--no-notify`<br>`--json` |
| `rig queue handoff <qitemId>` | — | `--from <session>`<br>`--to <session>` **required**<br>`--body <text>`<br>`--body-file <path>`<br>`--note <text>`<br>`--note-file <path>`<br>`--priority <priority>`<br>`--tier <tier>`<br>`--tags <tags>`<br>`--gate <role>`<br>`--target-repo <name>`<br>`--summary <text>`<br>`--evidence-ref <path>`<br>`--alert`<br>`--host <id>`<br>`--no-nudge`<br>`--full`<br>`--json` |
| `rig queue handoff-and-complete <qitemId>` | — | `--from <session>`<br>`--to <session>` **required**<br>`--body <text>`<br>`--body-file <path>`<br>`--note <text>`<br>`--note-file <path>`<br>`--resolution <text>`<br>`--priority <priority>`<br>`--tier <tier>`<br>`--tags <tags>`<br>`--gate <role>`<br>`--target-repo <name>`<br>`--summary <text>`<br>`--evidence-ref <path>`<br>`--alert`<br>`--host <id>`<br>`--no-nudge`<br>`--full`<br>`--json` |
| `rig queue whoami` | — | `--session <session>`<br>`--recent-limit <n>`<br>`--work-candidates`<br>`--held-work`<br>`--workflow-packets`<br>`--json` |
| `rig queue wait` | — | `--seat <session>`<br>`--since <cursor>`<br>`--timeout <seconds>`<br>`--json` |
| `rig queue fallback <qitemId>` | — | `--destination <session>` **required**<br>`--reason <text>`<br>`--reason-file <path>`<br>`--json` |
| `rig queue show <qitemId>` | — | `--full`<br>`--json`<br>`--host <id>` |
| `rig queue artifact <qitemId>` | — | `--root <name>`<br>`--json` |
| `rig queue transitions <qitemId>` | — | `--json`<br>`--full`<br>`--host <id>` |
| `rig queue list` | — | `-a, --all`<br>`-A, --all-rigs`<br>`--full`<br>`--owned`<br>`--mine`<br>`-o <format>`<br>`--destination <session>`<br>`--source <session>`<br>`--state <state>`<br>`--target-repo <name>`<br>`--tag <tag>` (repeatable, AND)<br>`--mission <id>` (repeatable)<br>`--slice <id>` (repeatable)<br>`--updated-since <time>`<br>`--limit <n>`<br>`--json`<br>`--host <id>` |
| `rig queue overdue` | — | `--rig <name>`<br>`-A, --all-rigs`<br>`--full`<br>`--limit <n>`<br>`--json` |
| `rig queue undelivered` | — | `--rig <name>`<br>`-A, --all-rigs`<br>`--full`<br>`--limit <n>`<br>`--json` |
| `rig queue pull` | — | `--host <id>` (repeatable)<br>`--json` |
| `rig queue staged` | — | `--for <host>`<br>`--state <state>` (`awaiting-pull`, `accepted`, `all`)<br>`--limit <n>`<br>`--after <qitemId>`<br>`--push`<br>`--json` |
| `rig queue staged-ack` | — | `--for <host>` **required**<br>`--sender <hostId>` **required**<br>`--json` |
| `rig queue inbox-drop <destinationSession>` | — | `--sender <session>`<br>`--body <text>`<br>`--body-file <path>`<br>`--tags <tags>`<br>`--urgency <urgency>`<br>`--audit <pointer>`<br>`--id <inboxId>`<br>`--json` |
| `rig queue inbox-absorb <inboxId>` | — | `--receiver <session>` **required**<br>`--json` |
| `rig queue inbox-deny <inboxId>` | — | `--receiver <session>` **required**<br>`--reason <text>` **required**<br>`--json` |
| `rig queue inbox-pending <destinationSession>` | — | `--json` |
| `rig queue outbox-record` | — | `--sender <session>`<br>`--destination <session>` **required**<br>`--body <text>`<br>`--body-file <path>`<br>`--tags <tags>`<br>`--urgency <urgency>`<br>`--audit <pointer>`<br>`--id <outboxId>`<br>`--json` |
| `rig queue outbox-list [senderSession]` | — | `--rig <rig>` (instead of a seat)<br>`--limit <n>` (`-1` for all)<br>`--json` |
| `rig queue erase` | — | `--members <file>`<br>`--rig <id>`<br>`--ids <file>`<br>`--action <action>` (`delete`, `scrub`)<br>`--routine`<br>`--apply`<br>`--actor <session>`<br>`--json` |
| `rig queue export` | — | `--whole-host`<br>`--rig <name...>`<br>`--mission <id...>`<br>`--slice <id...>`<br>`--qitems <id...>`<br>`--out <file>`<br>`--preview`<br>`--max-bytes <n>` |
| `rig queue import <file>` | — | `--dry-run`<br>`--max-bytes <n>` |
| `rig queue staging` | — | — |
| `rig queue staging list` | — | — |
| `rig queue staging discard <importId>` | — | — |
| `rig queue transfer` | — | — |
| `rig queue transfer authorize <importId>` | — | `--actor <name>` **required**<br>`--intervention <text>` **required**<br>`--out <file>` **required**<br>`--intervention-kind <kind>` (`online-handshake`, `operator-attestation`) **required**<br>`--limits <text>`<br>`--map <from=to...>`<br>`--disposition <qitemId=text...>` |
| `rig queue transfer relinquish` | — | `--actor <name>` **required**<br>`--intervention <text>` **required**<br>`--out <file>` **required**<br>`--archive <file>` **required**<br>`--authorization <file>` **required**<br>`--host <registered host>`<br>`--limits <text>`<br>`--dry-run` |
| `rig queue transfer attest` | — | `--actor <name>` **required**<br>`--intervention <text>` **required**<br>`--out <file>` **required**<br>`--archive <file>` **required**<br>`--authorization <file>` **required**<br>`--limits <text>` **required** |
| `rig queue transfer activate <importId>` | — | `--authorization <file>` **required**<br>`--receipt <file>` **required**<br>`--out <file>`<br>`--json`<br>`--actor <name>`<br>`--dry-run` |
| `rig queue transfer reconcile` | — | `--archive <file>` **required**<br>`--receipt <file>` **required**<br>`--out <file>`<br>`--json`<br>`--host <registered host>`<br>`--actor <name>` |
| `rig queue transfer replay <file>` | — | `--host <registered host>` |
| `rig queue transfer status` | — | `--host <registered host>`<br>`--archive <file>`<br>`--json` |

`rig queue list` accepts repeated exact, case-sensitive `--tag <tag>` filters and requires every tag to match before the result limit. `--mission <id>` and `--slice <id>` add the exact `mission:<id>` and `slice:<id>` tags. Exact duplicates collapse; blank values are rejected; commas inside a tag are literal. The CLI and MCP report a visibly unfiltered nonempty response from an older daemon, but an empty response cannot establish whether the daemon applied the filter.

### slack

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig slack` | — | — |
| `rig slack setup` | — | `--channel <id>`<br>`--inbound-destination <session>`<br>`--minimum-level-that-posts <level>`<br>`--minimum-level-that-interrupts <level>`<br>`--source-label <label>`<br>`--secrets-env-file <path>`<br>`--required-scopes <csv>`<br>`--reactions <mode>`<br>`--unfurl <mode>`<br>`--reason <reason>`<br>`--actor <actor>` |
| `rig slack status` | — | `--json` |
| `rig slack manifest` | — | `--private-channel`<br>`--url`<br>`--json` |
| `rig slack verify` | — | `--json` |
| `rig slack channel-map` | — | — |
| `rig slack channel-map list` | — | `--json` |
| `rig slack channel-map set <match> <channel>` | — | `--inbound <seat>`<br>`--reason <reason>`<br>`--actor <actor>` |
| `rig slack channel-map remove <match>` | — | `--reason <reason>`<br>`--actor <actor>` |
| `rig slack enable` | — | `--reason <reason>`<br>`--actor <actor>` |
| `rig slack disable` | — | `--reason <reason>` **required**<br>`--actor <actor>` |
| `rig slack post-open-asks` | — | `--reason <reason>`<br>`--wait <seconds>`<br>`--actor <actor>`<br>`--json` |
| `rig slack outbound` | — | `--json` |
| `rig slack inbound` | — | — |

### project

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig project` | — | — |
| `rig project experimental` | — | — |
| `rig project experimental enable` | — | `--config <file>` **required**<br>`--max-requests <n>`<br>`--timeout-ms <n>`<br>`--json` |
| `rig project experimental disable` | — | `--config <file>` **required**<br>`--max-requests <n>`<br>`--timeout-ms <n>`<br>`--json` |
| `rig project experimental status` | — | `--config <file>` **required**<br>`--max-requests <n>`<br>`--timeout-ms <n>`<br>`--json` |
| `rig project experimental capture` | — | `--config <file>` **required**<br>`--input <file>` **required**<br>`--output <file>` **required**<br>`--json` |
| `rig project decisions` | — | — |
| `rig project decisions status` | — | `--json` |
| `rig project candidates` | — | `--project <id>` **required**<br>`--taxonomy <file>` **required**<br>`--classifier-version <version>` **required**<br>`--evidence-epoch <epoch>` **required**<br>`--decisions <file>`<br>`--experiment <file>`<br>`--decide`<br>`--limit <count>`<br>`--json` |
| `rig project wake` | — | `--project <id>` **required**<br>`--taxonomy <file>` **required**<br>`--classifier-version <version>` **required**<br>`--evidence-epoch <epoch>` **required**<br>`--decisions <file>`<br>`--experiment <file>`<br>`--decide`<br>`--limit <count>`<br>`--json` |
| `rig project shadow-status` | — | — |
| `rig project shadow-drain` | — | `--actor <name>` |
| `rig project shadow-stop` | — | `--actor <name>` |
| `rig project lease-acquire` | — | `--session <session>` **required**<br>`--evaluate-deadness-first`<br>`--json` |
| `rig project lease-heartbeat` | — | `--lease-id <id>` **required**<br>`--session <session>` **required**<br>`--json` |
| `rig project lease-show` | — | `--json` |
| `rig project reclaim-classifier` | — | `--session <session>` **required**<br>`--if-dead`<br>`--reason <text>`<br>`--json` |
| `rig project classify <streamItemId>` | — | `--session <session>` **required**<br>`--lease-id <id>` **required**<br>`--attempt-id <id>`<br>`--execution-id <id>`<br>`--type <type>`<br>`--urgency <urgency>`<br>`--maturity <maturity>`<br>`--confidence <confidence>`<br>`--destination <destination>`<br>`--action <action>`<br>`--area <area>`<br>`--scope-ref <id>`<br>`--duplicate-of <streamItemId>`<br>`--needs-human <value>`<br>`--classifier-version <v>`<br>`--taxonomy-version <v>`<br>`--candidate-set-version <v>`<br>`--json` |
| `rig project list` | — | `--session <session>`<br>`--destination <destination>`<br>`--area <area>`<br>`--scope-ref <id>`<br>`--needs-human <value>`<br>`--limit <n>`<br>`--json` |
| `rig project show <projectId>` | — | `--json` |

### view

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig view` | — | — |
| `rig view list` | — | `--json` |
| `rig view show <viewName>` | — | `--rig <rig>`<br>`--limit <n>`<br>`--mission <id>`<br>`--project <name>`<br>`--json` |
| `rig view register` | — | `--name <name>` **required**<br>`--definition <sql>` **required**<br>`--session <session>` **required**<br>`--json` |

### terminal

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig terminal` | — | — |
| `rig terminal open [view]` | — | `--all`<br>`--provider <name>`<br>`--orca-workspace <selector>`<br>`--orca-reveal` (hidden; the TUI's: with `--provider orca`, not `--all`)<br>`--session <name>`<br>`--window`<br>`--app-home <dir>`<br>`--expected-plan <id>`<br>`--follow`<br>`--no-follow`<br>`--max-tiles <count>`<br>`--pin <seats...>`<br>`--unpin <seats...>`<br>`--suppress <seats...>`<br>`--unsuppress <seats...>`<br>`--suppression-ms <ms>`<br>`--grace-ms <ms>`<br>`--focus-retention-ms <ms>`<br>`--json` |
| `rig terminal views` | — | `--json` |
| `rig terminal close [view]` | — | `--all`<br>`--provider <name>`<br>`--session <name>`<br>`--app-home <dir>`<br>`--json` |
| `rig terminal status` | — | `--provider <name>`<br>`--session <name>`<br>`--app-home <dir>`<br>`--json` |
| `rig terminal attach <session>` | — | `--read-only` |

See [named terminal sessions](../reference/terminal-sessions.md) to select a
Herdr session per request, including session-bound previews and window reuse.
herdr-app views (`--provider herdr-app`, plain `rig terminal open <view>` inside an answering herdr-app terminal versus `--window` for a desktop window, `close`, `--app-home`) are in
[herdr-app](../reference/herdr-app.md).

### watchdog

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig watchdog` | — | — |
| `rig watchdog register` | — | `--spec <path>`<br>`--policy <policy>` **required**<br>`--target-session <session>` **required**<br>`--interval-seconds <n>` **required**<br>`--registered-by <session>` **required**<br>`--threshold-bytes <n>`<br>`--threshold-mb <n>`<br>`--threshold-tokens <n>`<br>`--threshold-percent <n>`<br>`--threshold-compactions <n>`<br>`--threshold-floor-tokens <n>`<br>`--watched-file <path>`<br>`--requires-job <jobId>`<br>`--message <text>`<br>`--active-wake-interval-seconds <n>`<br>`--scan-interval-seconds <n>`<br>`--json` |
| `rig watchdog list` | — | `-a, --all`<br>`--full`<br>`--limit <n>`<br>`--state <states>`<br>`--target <session>`<br>`--json` |
| `rig watchdog pause [jobId]` | — | `--until <when>`<br>`--rig <rig>`<br>`--session <seat>`<br>`--reason <text>`<br>`--json` |
| `rig watchdog resume [jobId]` | — | `--rig <rig>`<br>`--session <seat>`<br>`--json` |
| `rig watchdog show <jobId>` | — | `--json` |
| `rig watchdog status <jobId>` | — | `--json` |
| `rig watchdog fulfill <jobId>` | — | `--occurrence <id>` **required**<br>`--evidence <text>` **required**<br>`--reason <text>` **required**<br>`--completed-at <time>` (default: now)<br>`--actor <seat>`<br>`--json` |
| `rig watchdog stop <jobId>` | — | `--reason <text>`<br>`--json` |
| `rig watchdog update <jobId>` | — | `--interval-seconds <n>`<br>`--message <text>`<br>`--spec <path>`<br>`--json` |

### workflow

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig workflow` | — | — |
| `rig workflow validate <specPath>` | — | `--json` |
| `rig workflow compile <missionPath>` | — | `--operation-key <key>`<br>`--json` |
| `rig workflow revise <instanceId>` | — | `--apply`<br>`--expected-version <number>`<br>`--expected-digest <sha256>`<br>`--operation-key <key>`<br>`--actor-session <session>`<br>`--reason <text>`<br>`--json` |
| `rig workflow operation <key>` | — | `--json` |
| `rig workflow instantiate-lifecycle <missionPath>` | — | `--operation-key <key>` **required**<br>`--root-objective <text>` **required**<br>`--created-by <session>` **required**<br>`--entry-owner <session>`<br>`--rig <name>`<br>`--json` |
| `rig workflow instantiate <specPath>` | — | `--root-objective <text>` **required**<br>`--title <text>`<br>`--created-by <session>` **required**<br>`--operation-key <key>`<br>`--entry-owner <session>`<br>`--rig <name>`<br>`--pod <name>`<br>`--project <id>`<br>`--mission <id>`<br>`--slice <id>`<br>`--tags <tags>`<br>`--json` |
| `rig workflow project` | — | `--instance <id>` **required**<br>`--current-packet <qitem-id>` **required**<br>`--exit <kind>` **required**<br>`--actor-session <session>` (only when the caller's session can't be derived)<br>`--result-note <text>`<br>`--evidence-ref <ref>`<br>`--wait-for-proof <scope>`<br>`--blocked-on <ref>`<br>`--next-owner <session>`<br>`--acceptance-candidate <identity>`<br>`--acceptance-verdict <verdict>`<br>`--acceptance-evidence-ref <path>`<br>`--json` |
| `rig workflow list` | — | `--status <s>`<br>`--project <id>`<br>`--mission <id>`<br>`--slice <id>`<br>`--rig <name>`<br>`--name <workflow>`<br>`--tag <tag>` (repeatable)<br>`--limit <n>`<br>`--json` |
| `rig workflow specs` | — | `--json` |
| `rig workflow guidance <instanceId>` | — | `--packet <id>`<br>`--component <id>`<br>`--full`<br>`--json` |
| `rig workflow show <instanceId>` | — | `--json` |
| `rig workflow trace <instanceId>` | — | `--full`<br>`--json` |
| `rig workflow continue <instanceId>` | — | `--json` |
| `rig workflow run <specPath>` | — | `--root-objective <text>` **required**<br>`--title <text>`<br>`--created-by <session>` **required**<br>`--entry-owner <session>`<br>`--rig <name>`<br>`--pod <name>`<br>`--project <id>`<br>`--mission <id>`<br>`--slice <id>`<br>`--tags <tags>`<br>`--json` |
| `rig workflow unregister [spec]` | — | `--prune-missing`<br>`--json` |
| `rig workflow watch <instanceId>` | — | `--json` |
| `rig workflow route <instanceId>` | — | `--to <session>` **required**<br>`--actor-session <session>` (only when the caller's session can't be derived)<br>`--packet <qitem-id>`<br>`--reason <text>`<br>`--json` |
| `rig workflow resume <instanceId>` | — | `--actor-session <session>` (only when the caller's session can't be derived)<br>`--occurrence <failed-qitem-id>`<br>`--decision <text>`<br>`--owner <session>` (redrive to this seat instead of the role's re-resolved owner; recorded as named, also in `rig workflow trace`; an empty value resolves the owner as without it, and the output says so)<br>`--json` |
| `rig workflow abort <instanceId>` | — | `--reason <text>` **required**<br>`--actor-session <session>` (only when the caller's session can't be derived)<br>`--json` |
| `rig workflow status` | — | `--json` |

### capture

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig capture [session]` | — | `--rig <name>`<br>`--pod <name>`<br>`--lines <n>`<br>`--history-plus-pane`<br>`--readable`<br>`--size <WxH>`<br>`--host <id>`<br>`--json` |

### broadcast

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig broadcast [text]` | — | `--text-file <path>`<br>`--rig <name>`<br>`--pod <name>`<br>`--force`<br>`--host <id>`<br>`--context <ref>`<br>`--timeout <seconds>`<br>`--json` |

### walk

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig walk <seat>` | — | `--through <items...>`<br>`--through-profile <ref>`<br>`--situation <situation>`<br>`--runtime <runtime>`<br>`--profile <profile>`<br>`--rig <rig>`<br>`--seat-grant <seat>`<br>`--mission <mission>`<br>`--slice <slice>`<br>`--budget <tokens>`<br>`--pace <duration>`<br>`--consume-timeout <duration>`<br>`--consume-poll <duration>`<br>`--turn-timeout <duration>`<br>`--json` |

### ask

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig ask <rig> <question>` | — | `--json`<br>`--seat <session-name>`<br>`--session <token>`<br>`--wake <target>`<br>`--runtime <runtime>`<br>`--wake-timeout <seconds>` |

Wake seat targets must include the rig: `member@rig` or `member@rig@N` (1 = newest tenure).
Values without `@` go unchanged to the runtime as a session ID or title; a bare member
name is not resolved within `<rig>`.
Only Claude and Codex tenures can be woken.

### chatroom

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig chatroom` | — | — |
| `rig chatroom send <rig> <message>` | — | `--sender <name>` |
| `rig chatroom history <rig>` | — | `--topic <name>`<br>`--after <id>`<br>`--since <timestamp>`<br>`--sender <name>`<br>`--limit <n>`<br>`--json` |
| `rig chatroom watch <rig>` | — | `--tmux` |
| `rig chatroom topic <rig> <topic-name>` | — | `--body <text>`<br>`--sender <name>` |
| `rig chatroom wait <rig>` | — | `--after <id>`<br>`--topic <name>`<br>`--sender <name>`<br>`--timeout <seconds>`<br>`--json` |
| `rig chatroom clear <rig>` | — | — |

### specs

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig specs` | — | — |
| `rig specs ls` | — | `--kind <kind>`<br>`--include-builtins`<br>`--json` |
| `rig specs show <name-or-id>` | — | `--kind <kind>`<br>`--json` |
| `rig specs preview <name-or-id>` | — | `--kind <kind>`<br>`--json` |
| `rig specs add <path>` | — | `--json` |
| `rig specs refresh <name-or-id>` | — | `--from <path>`<br>`--json` |
| `rig specs sync` | — | `--json` |
| `rig specs remove <name-or-id>` | — | `--json` |
| `rig specs rename <name-or-id> <new-name>` | — | `--json` |

### context

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig context` | — | — |
| `rig context reconstruction` | — | — |
| `rig context reconstruction inspect <revision>` | — | `--store <absolute-path>`<br>`--store-map <file>`<br>`--project <id>`<br>`--mission <id>`<br>`--slice <id>`<br>`--cwd <path>`<br>`--item <id>`<br>`--category <name>`<br>`--tag <name>`<br>`--check-sources`<br>`--max-bytes <bytes>`<br>`--json` |
| `rig context reconstruction view <revision>` | — | `--store <absolute-path>`<br>`--store-map <file>`<br>`--project <id>`<br>`--mission <id>`<br>`--slice <id>`<br>`--cwd <path>`<br>`--item <id>`<br>`--category <name>`<br>`--tag <name>`<br>`--check-sources`<br>`--max-bytes <bytes>`<br>`--json` |
| `rig context work-install` | — | `--project <id>`<br>`--mission <id>`<br>`--slice <id>`<br>`--deliver`<br>`--runtime <runtime>`<br>`--cwd <path>`<br>`--topology <ids>`<br>`--apply-skills`<br>`--json` |
| `rig context trace` | — | `--rig <rig>` **required**<br>`--pod <pod>`<br>`--seat <seat>`<br>`--name <file>` **required**<br>`--json` |
| `rig context craft-refresh` | — | `--rig <rig>` **required**<br>`--spec <name-or-id>` **required**<br>`--replace <path>`<br>`--expect-current <sha256>`<br>`--expect-default <sha256>`<br>`--json` |
| `rig context compose` | — | `--out <ref>` **required**<br>`--from <files...>` **required** |
| `rig context list` | — | `--json` |
| `rig context show <name-or-ref>` | — | `--json` |
| `rig context preview <name-or-ref>` | — | `--json` |
| `rig context get <name-or-ref>` | — | `--json` |
| `rig context profile <name-or-ref>` | — | `--situation <situation>` **required**<br>`--runtime <runtime>`<br>`--profile <profile>`<br>`--budget <tokens>`<br>`--rig <rig>`<br>`--seat <seat>`<br>`--mission <mission>`<br>`--slice <slice>`<br>`--json` |
| `rig context recap-write` | — | `--rig <rig>` (default: the calling seat's rig)<br>`--seat <seat>` (default: the calling seat; the part of its session name before `@`)<br>`--file <path>` **required** |
| `rig context sync` | — | `--json` |
| `rig context add <source>` | — | `--name <name>`<br>`--git`<br>`--checkout`<br>`--pack <path>`<br>`--json` |
| `rig context source` | — | — |
| `rig context source inspect <ref>` | — | `--json` |
| `rig context source update <ref>` | — | `--json` |
| `rig context rm <ref>` | — | `--json` |

#### Preview and replace shipped craft files

Run `rig context craft-refresh --rig my-team --spec factory` on the daemon host to compare
the installed built-in spec's craft defaults with `topology.root`. Choose the built-in spec
explicitly; OpenRig does not infer a template from a custom rig. The preview changes nothing.
Each file starts with **same**, **different**, or **missing**. A difference may be older text
or a local edit; without an earlier baseline, OpenRig cannot tell. Full current and chosen
bytes follow as JSON-escaped text and base64, with their byte counts and SHA-256 values.

The starting topology and spec folders are resolved once, so linked starting folders work.
The preview displays canonical (resolved) destinations; use that spelling with `--replace`.
Symbolic links below either starting folder remain refused. Shipped source files may be
hard-linked; the writable target and backup must each have only one link.

To replace one existing file, copy its exact destination and both hashes from the preview:

```sh
rig context craft-refresh --rig my-team --spec factory --replace /exact/destination/CRAFT.md --expect-current CURRENT_SHA256 --expect-default DEFAULT_SHA256
```

Only shipped `CRAFT.md` files at instance, rig and seat levels, and rig-level
`ORCHESTRATION-CRAFT.md`, can be selected. Missing files cannot be replaced. Unsafe links and changed
bytes refuse the operation; no whole-tree replacement, merge or restart occurs. The command
moves the actual target to a random backup name and checks those moved bytes before publishing
complete staged text at the free target name. A late edit is preserved; if another file takes
the name, both paths are retained and named for inspection. On drives without hard links, an
exclusive copy is used and readers may briefly see incomplete copy content. Restoration always uses an
exclusive copy (or recreates a moved symlink); the real original remains at the named backup.
An unsuccessful temporary-file cleanup adds its path to the receipt or refusal without hiding the outcome;
remove that temporary file before the next preview.
POSIX owner and
permission bits are retained; a target owned by another user is refused before moving it.
On Windows, the new file inherits the folder's permissions rather than copying the original custom ACL.
If interrupted after moving the original, preview reports **Missing** and keeps the backup;
a later rig-up or rematerialization can refill the missing default through the copy-if-absent installer.
This protects ordinary saves, not another program with the same filesystem rights swapping
parent folders during the operation. Before recovery, preserve any newer target and inspect
the named backup; `--json` returns the same exact-byte preview and receipt.
Earned files such as `LEARNED.md`, `CULTURE.md` and checkpoints are never selected.

### plugin

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig plugin` | — | — |
| `rig plugin list` | — | `--runtime <runtime>`<br>`--source <source>`<br>`--json` |
| `rig plugin show <id>` | — | `--json` |
| `rig plugin used-by <id>` | — | `--json` |
| `rig plugin validate <path>` | — | `--json` |

### skill

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig skill` | — | — |
| `rig skill loadout` | — | `--runtime <runtime>` (folder mode; **required** there)<br>`--seat <session>` (seat mode; `self` is this seat)<br>`--wait-for-idle <ms>`<br>`--resend`<br>`--cwd <path>`<br>`--project-root <path>`<br>`--topology <ids>`<br>`--apply`<br>`--json` |
| `rig skill audit` | — | `--json` |

### agent-image

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig agent-image` | — | — |
| `rig agent-image list` | — | `--runtime <runtime>`<br>`--json` |
| `rig agent-image show <name-or-id>` | — | `--json` |
| `rig agent-image preview <name-or-id>` | — | `--json` |
| `rig agent-image create <source-session>` | — | `--name <name>` **required**<br>`--image-version <version>`<br>`--notes <text>`<br>`--estimated-tokens <n>`<br>`--lineage <names...>`<br>`--json` |
| `rig agent-image delete <name-or-id>` | — | `--force`<br>`--json` |
| `rig agent-image pin <name-or-id>` | — | `--json` |
| `rig agent-image unpin <name-or-id>` | — | `--json` |
| `rig agent-image prune` | — | `--dry-run`<br>`--force`<br>`--json` |
| `rig agent-image sync` | — | `--json` |

### community-harness

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig community-harness` | — | — |
| `rig community-harness list` | — | `--json` |

### environment

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig environment` | — | — |
| `rig environment setup` | — | `--directory <path>` **required**<br>`--binding <id>`<br>`--seat <address>`<br>`--rig <name>`<br>`--mcp-url <url>`<br>`--guest-base-url <origin>`<br>`--artifact-root <path>`<br>`--json` |
| `rig environment create <binding>` | — | `--seat <address>` **required**<br>`--node <id>`<br>`--gateway <ref>` **required**<br>`--workspace <ref>` **required**<br>`--name <name>` **required**<br>`--image <digest>` **required**<br>`--provider <ref>` **required**<br>`--policy <path>` **required**<br>`--guest-base-url <origin>` **required**<br>`--operation <id>`<br>`--json` |
| `rig environment attach <binding>` | — | `--seat <address>` **required**<br>`--node <id>`<br>`--gateway <ref>` **required**<br>`--workspace <ref>` **required**<br>`--name <name>` **required**<br>`--image <digest>` **required**<br>`--provider <ref>` **required**<br>`--policy <path>` **required**<br>`--guest-base-url <origin>` **required**<br>`--operation <id>`<br>`--json`<br>`--resource-id <id>` **required**<br>`--fingerprint <value>` |
| `rig environment inspect <binding>` | — | `--live`<br>`--json` |
| `rig environment connect <binding>` | — | `--generation <id>` **required** |
| `rig environment export <binding>` | — | `--request <path>` **required**<br>`--json` |
| `rig environment checkpoint <binding>` | — | `--generation <id>` **required**<br>`--operation <id>` **required**<br>`--json` |
| `rig environment recreate <binding>` | — | `--request <path>` **required**<br>`--json` |
| `rig environment completion <binding>` | — | `--request <path>` **required**<br>`--json` |
| `rig environment effect <binding>` | — | `--effect <name>` **required**<br>`--generation <id>`<br>`--resource-id <id>`<br>`--operation <id>` **required**<br>`--engine-socket <path>`<br>`--json` |

It drives the maintained OpenShell reference; see the [OpenShell example](../reference/community-harness-examples/openshell/README.md).

### fork

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig fork <source-session>` | — | `--rig <rig>` **required**<br>`--pod <pod-namespace>` **required**<br>`--member <member-id>` **required**<br>`--keep-image`<br>`--image-name <name>`<br>`--image-version <version>`<br>`--rig-root <path>`<br>`--json` |

### workspace

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig workspace` | — | — |
| `rig workspace validate [root]` | — | `--kind <kind>`<br>`--no-recursive`<br>`--require-frontmatter`<br>`--max-files <n>`<br>`--json` |
| `rig workspace doctor` | — | `--workspace <path>`<br>`--json`<br>`--strict` |
| `rig workspace register <dir>` | — | `--rig <name>`<br>`--plan`<br>`--json` |

### mode

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig mode` | — | — |
| `rig mode set <mode>` | — | `--scope <scope>`<br>`--qualifier <id>`<br>`--autonomy-scope <v>`<br>`--heartbeat-cadence <v>`<br>`--inspection-depth <v>`<br>`--update-detail <v>`<br>`--escalation-threshold <v>`<br>`--concurrency-limit <v>`<br>`--permission-prompt-posture <v>`<br>`--expiry-or-stale-rule <v>`<br>`--evidence <citation>`<br>`--confirm`<br>`--bearer <token>`<br>`--json` |
| `rig mode show` | — | `--json` |
| `rig mode effective` | — | `--rig <id>`<br>`--project <id>`<br>`--mission <id>`<br>`--workstream <id>`<br>`--qitem <id>`<br>`--json` |
| `rig mode cite` | — | `--rig <id>`<br>`--project <id>`<br>`--mission <id>`<br>`--workstream <id>`<br>`--qitem <id>` |
| `rig mode unset <scope> [qualifier]` | — | `--bearer <token>`<br>`--category <category>`<br>`--json` |
| `rig mode defaults` | — | `--json` |

### policy

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig policy` | — | — |
| `rig policy permissions` | — | — |
| `rig policy permissions list` | — | `--spec <path>`<br>`--json` |
| `rig policy permissions show <nameOrRef>` | — | `--spec <path>`<br>`--json` |
| `rig policy permissions current` | — | `--spec <path>` **required**<br>`--json` |
| `rig policy permissions apply <name>` | — | `--spec <path>`<br>`--seat <seat>`<br>`--reason <text>`<br>`--operator <address>`<br>`--json` |
| `rig policy list` | — | `--spec <path>`<br>`--json` |
| `rig policy show <nameOrRef>` | — | `--spec <path>`<br>`--json` |
| `rig policy current` | — | `--spec <path>` **required**<br>`--json` |
| `rig policy apply <name>` | — | `--spec <path>`<br>`--seat <seat>`<br>`--reason <text>`<br>`--operator <address>`<br>`--json` |

### whoami

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig whoami` | — | `--node-id <id>`<br>`--session <name>`<br>`--host <id>`<br>`--all-hosts`<br>`--hosts <ids>`<br>`--json`<br>`--full`<br>`--verbose`<br>`--all-peers` |

### config

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig config` | — | `--json`<br>`--with-source` |
| `rig config get <key>` | — | `--json`<br>`--show-source` |
| `rig config set <key> <value>` | — | — |
| `rig config reset [key]` | — | — |
| `rig config init-workspace` | — | `--root <path>`<br>`--force`<br>`--dry-run`<br>`--json` |

- `init-workspace` — `rig config init-workspace` creates missing `missions/`, `exhaust/`, `SPEC.md`, `project.yaml`, `workspace.yaml`, and `.gitignore` entries at the configured workspace root (or `--root <path>`). Initialization is additive and preserves existing files; a complete six-entry scaffold is a no-op. `--force` is deprecated compatibility and still preserves existing files. `--dry-run` reports planned additions without writing; incompatible path types are reported before any writes.

### file

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig file` | — | — |
| `rig file copy <src> <dst>` | — | `--dry-run`<br>`--json` |

### preflight

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig preflight` | — | `--json` |

### auth

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig auth` | — | — |
| `rig auth status` | — | `--runtime <runtime>`<br>`--codex-home <dir>`<br>`--host <id>` |
| `rig auth list` | — | `--runtime <runtime>`<br>`--codex-home <dir>`<br>`--host <id>` |
| `rig auth save <profile>` | — | `--runtime <runtime>`<br>`--codex-home <dir>`<br>`--host <id>` |
| `rig auth login <profile>` | — | `--runtime <runtime>`<br>`--codex-home <dir>`<br>`--host <id>`<br>`--timeout <seconds>` |
| `rig auth switch <profile>` | — | `--runtime <runtime>`<br>`--codex-home <dir>`<br>`--host <id>` |
| `rig auth sign-out` | — | `--runtime <runtime>`<br>`--profile <profile>`<br>`--codex-home <dir>`<br>`--json` |
| `rig auth validate <profile>` | — | `--runtime <runtime>` |
| `rig auth seats` | — | — |
| `rig auth seats list` | — | `--runtime <runtime>` |
| `rig auth seats show <seat>` | — | `--runtime <runtime>` |
| `rig auth seats set` | — | `--runtime <runtime>`<br>`--seat <seat>` **required**<br>`--rig <rig>` **required**<br>`--cwd <cwd>`<br>`--profile <profile>` |
| `rig auth seats report` | — | `--runtime <runtime>` |

### provider

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig provider` | — | — |
| `rig provider status` | — | `--rig <rig>`<br>`--json`<br>`--refresh`<br>`--provider <p>`<br>`--claude-token-file <path>`<br>`--credential-label <label>`<br>`--all-hosts`<br>`--hosts <ids>`<br>`--host <id>` |
| `rig provider accounts` | — | `--json`<br>`--provider <p>`<br>`--account <a>` |
| `rig provider bindings` | — | `--json`<br>`--provider <p>`<br>`--account <a>` |
| `rig provider signals` | — | `--json`<br>`--provider <p>`<br>`--account <a>`<br>`--rig <rig>` |
| `rig provider precheck` | — | `--seat <s>` **required**<br>`--to-account <a>`<br>`--token-file <path>`<br>`--api-key-file <path>`<br>`--stored-login`<br>`--json` |
| `rig provider switch` | — | `--seat <s>` **required**<br>`--to-account <a>`<br>`--token-file <path>`<br>`--api-key-file <path>`<br>`--stored-login`<br>`--force-unsafe`<br>`--clear-account-home`<br>`--account-home <path>`<br>`--reason <text>`<br>`--model <id>`<br>`--codex-config-profile <name>`<br>`--dry-run`<br>`--json` |
| `rig provider moves` | — | `--seat <seat>`<br>`--limit <n>`<br>`--json` |
| `rig provider moves report` | — | `--file <path>` **required**<br>`--to <seat>` **required**<br>`--follows <qitemId>`<br>`--evidence-ref <ref>`<br>`--json` |
| `rig provider account` | — | — |
| `rig provider account add <label>` | — | `--provider <p>`<br>`--token-file <path>`<br>`--api-key-file <path>`<br>`--codex-home <dir>`<br>`--login <name>`<br>`--host <id>`<br>`--json` |
| `rig provider account list` | — | `--provider <p>`<br>`--host <id>`<br>`--json` |
| `rig provider account remove <label>` | — | `--provider <p>`<br>`--host <id>`<br>`--json` |
| `rig provider assign <rig>` | — | `--provider <p>`<br>`--account <label>`<br>`--include-overrides`<br>`--account-home <dir>`<br>`--apply`<br>`--plan <digest>`<br>`--host <id>`<br>`--json` |

### usage

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig usage` | — | — |
| `rig usage top` | — | `--window <duration>`<br>`--top <n>`<br>`--json` |
| `rig usage cost` | — | `--seat <session>`<br>`--json` |
| `rig usage series` | — | `--seat <session>`<br>`--lane <lane>`<br>`--since <iso>`<br>`--until <iso>`<br>`--limit <n>`<br>`--json` |

### telemetry

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig telemetry` | — | — |
| `rig telemetry events` | — | `--cursor <token>`<br>`--limit <n>`<br>`--json`<br>`--start <mode>`<br>`--node <id>`<br>`--rig <id>` |
| `rig telemetry transitions` | — | `--cursor <token>`<br>`--limit <n>`<br>`--json`<br>`--start <mode>`<br>`--qitem <id>` |
| `rig telemetry tenures <node-id>` | — | `--cursor <token>`<br>`--limit <n>`<br>`--json` |

### health

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig health` | — | `--self`<br>`--seat <node-id>`<br>`--rig <rig-id>`<br>`--instance [instance-id]`<br>`--severity <severity>`<br>`--status <status>`<br>`--limit <count>`<br>`--json`<br>`--actor <name>` |
| `rig health explain <finding-id>` | — | `--json` |
| `rig health policy` | — | `--file <path>`<br>`--json` |
| `rig health checkpoint` | — | `--file <path>`<br>`--json` |
| `rig health diagnose` | — | `--apply`<br>`--json` |
| `rig health diagnosis` | — | — |
| `rig health diagnosis list` | — | `--json`<br>`--full` |
| `rig health diagnosis show <qitem-id>` | — | `--json`<br>`--full` |
| `rig health diagnosis record <qitem-id>` | — | `--file <path>` **required**<br>`--json` |
| `rig health diagnosis notify <qitem-id>` | — | `--json` |

### doctor

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig doctor` | — | `--json`<br>`--community-harnesses`<br>`--spec <path>` |

### expand

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig expand <rig> <pod-fragment-path>` | — | `--json`<br>`--rig-root <path>` |

### add

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig add <rig> <pod-namespace> <member-fragment-path>` | — | `--json`<br>`--rig-root <path>` |

### create

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig create <name>` | — | `--runtime <runtime>`<br>`--cwd <path>`<br>`--json` |

### grow

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig grow <rig-id> <members...>` | — | `--pod <pod>`<br>`--new-pod <pod>`<br>`--runtime <runtime>`<br>`--cwd <path>`<br>`--json` |

### edge

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig edge` | — | — |
| `rig edge add <rig> [from] [to]` | — | `--kind <kind>`<br>`--plan`<br>`--json` |
| `rig edge remove <rig> <edge-id>` | — | `--plan`<br>`--json` |

`add` requires `from`, `to` and `--kind`, and is idempotent: a repeat reports the
existing edge and writes nothing. `remove` deletes the edge with that ID; a repeat changes nothing and
returns `edge_not_found` (exit 1). See
[changing edges on an existing rig](../reference/rig-spec.md#changing-edges-on-an-existing-rig)
for input and receipt examples, rollback, and snapshot behavior.

### reconcile-session

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig reconcile-session <session>` | — | `--rig <rigId>`<br>`--node <logicalId>`<br>`--no-launch`<br>`--repair-missing-pane`<br>`--json` |

### env

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig env` | — | — |
| `rig env status <rig>` | — | `--json` |
| `rig env logs <rig> [service]` | — | `--tail <n>` |
| `rig env down <rig>` | — | `--volumes` |

### unclaim

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig unclaim <sessionRef>` | — | `--json` |

### release

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig release <rig>` | — | `--delete`<br>`--json` |

### launch

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig launch <rig> [nodeRef]` | — | `--seats <ids>`<br>`--hold-reason <reason>`<br>`--snapshot-id <id>`<br>`--keep-model <model>`<br>`--retry-startup-from <member-file>`<br>`--rig-root <path>`<br>`--plan`<br>`--json`<br>`--host <id>` |

### remove

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig remove <rigId> <nodeRef>` | — | `--fallback <live-seat>`<br>`--json` |

### shrink

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig shrink <rig> <podRef>` | — | `--fallback <live-seat>`<br>`--json` |

### destroy

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig destroy` | — | `--state`<br>`--all`<br>`--backup`<br>`--yes`<br>`--confirm <token>` |

### setup

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig setup` | — | `--dry-run`<br>`--json`<br>`--full`<br>`--no-herdr`<br>`--ghostty`<br>`--no-ghostty`<br>`--providers <list>`<br>`--policy <name>`<br>`--spec <path>`<br>`--guided`<br>`--router-line <answer>` |

### restore-check

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig restore-check` | — | `--json`<br>`--full`<br>`--ready`<br>`--rig <name>`<br>`--no-queue`<br>`--no-hooks` |

For a stopped Pi seat that restore would stop for lack of a resume token, `rig restore-check` and the restore preview
(`rig up <rig> --existing --plan`) end their text with `Conversation record: unused.`, `used.` or `unknown.` The line
reports what the seat's runner recorded when it last stopped. It changes no verdict and nothing restore does.

### restore-packet

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig restore-packet` | — | — |
| `rig restore-packet write` | — | `--source-session <session>`<br>`--source-jsonl <path>`<br>`--source-runtime <runtime>`<br>`--target <dir>` **required**<br>`--target-rig <rig>`<br>`--target-runtime <runtime>`<br>`--target-workspace-root <path>`<br>`--default-target-repo <path>`<br>`--role-pointer <path>`<br>`--current-work-summary <text>`<br>`--next-owner <name>`<br>`--caveat <text>` (repeatable)<br>`--authority-boundaries <text>`<br>`--source-trust-ranking <csv>`<br>`--generator-version <version>`<br>`--source-session-id-override <id>`<br>`--source-rig-override <rig>` |
| `rig restore-packet read <packet-dir>` | — | `--json` |
| `rig restore-packet validate <packet-dir>` | — | `--json` |

### compact-plan

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig compact-plan` | — | `--json`<br>`--rig <name>`<br>`--refresh`<br>`--threshold-tokens <n>`<br>`--threshold-percent <0-100>` |

- Claude-only, read-only threshold triage. Pi support in `rig compact` does not extend this planner to Pi or OMP.
- `--threshold-tokens` and `--threshold-percent` set the plan's own candidate thresholds (the percentage applies when a seat's context window size is missing). They are not the automatic compaction setting: the output labels them as the plan's own and shows `policies.claude_compaction` (`enabled`, `threshold_percent`) separately, for comparison only, or says it couldn't be read.
- `thresholdRoom` has one entry per Claude seat, built from the inventory's latest sample:
  - **The basis automatic compaction compares:** Claude's compaction figure on Claude Code 2.1.336+, else the full-window percentage.
  - **The observed input tokens.**
  - **The configured window:** `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, labelled configured.
  - **The estimates:** the window estimated from that sample (input ÷ Claude's figure), the threshold's tokens, Claude's assumed point (the window less 33,000) and the margin between them.
  - **`room`:** `may_be_too_small` under a 40,000-token allowance for the preparation turn, `estimated`, or `unknown` with `unknownReason`. A stale or missing sample, a pre-2.1.336 sample, a figure under 10% or an unreadable threshold is unknown, never zero.
  - **`sample.conversationBinding`:** the sample's conversation id against the seat's recorded `claude_id`. `verified` when they match; `mismatched` when they differ, which makes the room unknown; `unverified` when either id is missing, where the estimate stands with that label.
  - **Policy fields:** `policy.thresholdRoomAssumptions` names the assumptions, and `policy.automaticCompactionThresholdSource` says where the threshold came from (`env`, `file` or `default`).
  - **Human output:** a summary line, and each seat whose room may be too small.
  - Nothing here changes when compaction runs.

### compact

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig compact <session>` | — | `--json`<br>`--skip-map`<br>`--cancel`<br>`--state` |

Compaction semantics below were checked against omo 5.1.48 (engine senpi
2026.10.25-2), the Pi fork used for the live probe; this does not claim general Pi
support and does not revalidate the command inventory's older source snapshot. The
command targets one Claude or Pi seat, independently of the automatic threshold.
Claude retains its guided preparation/compact/restore/audit lifecycle. `--skip-map`
affects only Claude and is accepted but ignored for Pi; `--cancel` rejects Pi with
`runtime_filter` (HTTP 422).

For a Pi seat:

- `rig compact builder@my-rig` sends the reserved `/openrig-compact <attempt-id>`
  input through the same guarded send path every other message to the seat uses:
  the session transport and its delivery guard. A person's draft is respected
  only where the seat's draft protection reads the Pi editor; otherwise the
  control can join a draft, as any message to a Pi agent can, and that attempt
  reads uncertain. A hold, an interactive prompt and the bound occupant follow
  the guard's usual rules, and the send uses the transport's bounded idle wait
  so a working agent is waited for; the selected node, session and pane are
  re-checked at the actual write and at Enter, and the runner launch is checked
  there too. There is no separate state probe, no editor inspection handshake
  and no raw tmux write.
- The runner turns that input into Pi's native `compact` RPC, not a model prompt
  or interactive `/compact`. One attempt id is minted at the trigger, carried into
  that command and stamped onto the runner sidecar's compaction record, so the
  requested run is reported separately from an automatic one.
- Success means `submitted_unconfirmed`, **not completed**. If input may have been
  written but Enter was not confirmed, the trigger reports `uncertain` rather than
  "not started"; the text may sit in the seat's input box and is not retried.
- `rig compact builder@my-rig --state --json` reads authoritative runner-sidecar
  state through the logical seat address's physical session binding, while echoing
  the caller's address. It reports the requested attempt as `completed`, `failed`,
  `aborted` or `unsupported`. An attempt that may have been submitted without a
  result, or that started without an end, is reported as `uncertain` (with
  `phase: submitted_no_result` or `phase: started_no_end`), not as "not started".
  A requested completion is kept beside a later automatic run, so it still reads
  `completed` after one; an earlier completion, and an automatic threshold/overflow
  run (reported separately as `automatic`), never answers a newer request. Activity
  delivery can lag or be lost without preventing sidecar completion; the sidecar is
  authoritative.
- The caller's actor reaches the same terminal-policy check as the Claude path:
  `terminal_policy_refused` and `terminal_policy_unavailable` use the seat's
  existing self/peer/OpenRig rules, with unattributed callers unchanged. This is
  the existing rule applied to Pi, not a new permission model.
- A Pi build without native `compact` RPC records `unsupported` on its RPC error;
  even the first request may already have returned submission success. Inspect
  `--state` before retrying. The detection matches that fork's error text. There is
  no text-command fallback and no automatic retry.

OpenRig sends no Pi restore or audit prompts and offers no Pi cancellation here.
This extension is Pi-only: OMP and other non-Claude runtimes remain unsupported.
See [Pi native compaction](architecture/plugin-agent-image-context-pack.md#pi-native-compaction)
for producer/consumer wiring and launch-scoped state lifetime.

### compaction-packets

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig compaction-packets` | — | — |
| `rig compaction-packets preview` | — | `--limit <n>`<br>`--json` |
| `rig compaction-packets apply` | — | `--limit <n>` **required**<br>`--json` |
| `rig compaction-packets claim` | — | `--session <session>` **required**<br>`--job <jobId>` **required**<br>`--occupant <occupant>` **required**<br>`--attempt <attemptId>`<br>`--json` |
| `rig compaction-packets release` | — | `--session <session>` **required**<br>`--job <jobId>` **required**<br>`--claim <claimId>` **required**<br>`--attempt <attemptId>` **required**<br>`--occupant <occupant>` **required**<br>`--json` |

- The restore packets the PreCompact hook leaves under the packet root. Nothing here runs on its own, and OpenRig never removes a packet by default: `apply` takes an explicit per-session count and there is no standing setting.
- `preview` shows, per session, what the limit would remove (count, and bytes by file size, not disk space freed) and which packet folders were covered. Default output aggregates kept reasons by count and omits packet job IDs; use `--json` for per-packet reasons and eligible job IDs. It removes nothing. Without `--limit` it says the limit is off.
- `apply` checks each packet again under its own lock before it removes it, marks it unavailable first, and skips a packet a restore has taken a hold on since the preview. The recheck needs as many newer physical packet folders as the limit, each still complete (all writer files and a valid completion summary are present and readable). Shared canonical folders are kept and count once. An unreadable result or keep record protects every packet of that session; an unreadable claim record protects only its packet. Always kept: the newest published packet per session, packets held by a restore, builds still running, failed or incomplete builds, manual exports and anything whose session is unclear. A session whose kept folders exceed the limit is reported as over it; nothing held or protected is removed to meet the number.
- A restore takes a hold on the packet it is handed: the daemon's restore request does, and so does `claim`. The bridge hook's notice takes none. It names the packet's job and session and the `claim` to run before reading it, so the notice alone leaves no hold. The restore skill ends each hold with `release` after its audit and its last lookup in the packet. `release` is bound to the packet, the attempt and the occupant the hold was taken for; any other identity is refused and the hold stays open. A hold nobody released only keeps the packet.
- Each lookup without an attempt ID takes a distinct claim. Supplying the same explicit attempt, occupant and reader reuses an open claim for retries. A release whose claim is not found cannot confirm that a hold remains open or that the packet is protected.
- Packets without a keep reason (made before this feature, or whose build did not publish) are never selected.

### heartbeat

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig heartbeat` | — | `--rig <name>`<br>`--json`<br>`--nudge`<br>`--include-done` |

### seat

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig seat` | — | — |
| `rig seat history` | — | `--rig <rig>` **required** (name or ID)<br>`--node-id <id>` **required**<br>`--snapshot-id <id>`<br>`--history-session-id <id>`<br>`--json` |
| `rig seat set-typing-guard <seat>` | — | `--enabled <boolean>`<br>`--mode <mode>`<br>`--reason <text>` **required**<br>`--json` |
| `rig seat held-messages <seat>` | — | `--limit <n>`<br>`--offset <n>`<br>`--id <id>`<br>`--json` |
| `rig seat retire-held-message <seat> <id>` | — | `--reason <text>` **required**<br>`--json` |
| `rig seat status <seat>` | — | `--json` |
| `rig seat cancel <seat>` | — | `--run-id <id>` **required**<br>`--native-turn-id <id>` **required**<br>`--request-id <id>` **required**<br>`--json` |
| `rig seat set-input-route <seat>` | — | `--route <route>` **required**<br>`--reason <text>` **required**<br>`--json` |
| `rig seat set-hook-bridge <seat>` | — | `--enabled <boolean>` **required**<br>`--reason <text>` **required**<br>`--json` |
| `rig seat hook-bridge <seat>` | — | `--json` |
| `rig seat set-wake-window <seat>` | — | `--seconds <n>` **required**<br>`--reason <text>`<br>`--json` |
| `rig seat wake-window <seat>` | — | `--json` |
| `rig seat handover <seat>` | — | `--source <source>`<br>`--reason <reason>`<br>`--operator <address>`<br>`--expect-occupant <generation>`<br>`--dry-run`<br>`--recover`<br>`--json` |
| `rig seat switch-client <seat>` | — | `--to-window <n>`<br>`--client <id>`<br>`--json` |
| `rig seat clear-attention <session>` | — | `--reason <text>`<br>`--json` |
| `rig seat set-terminal-policy <seat>` | — | `--preset <preset>` **required**<br>`--helper <addresses...>`<br>`--rig-default`<br>`--reason <text>` **required**<br>`--operator <address>`<br>`--json`<br>`--peer-compaction <decision>`<br>`--peer-model <decision>`<br>`--self-compaction <decision>`<br>`--self-model <decision>`<br>`--openrig-compaction <decision>`<br>`--openrig-model <decision>` |
| `rig seat rename <seat>` | — | `--to <pod.member>` **required**<br>`--dry-run`<br>`--rename-id <id>`<br>`--reason <text>` (needed unless `--dry-run`)<br>`--operator <address>`<br>`--json` |
| `rig seat move-work <source>` | — | `--to <destination>` **required**<br>`--dry-run`<br>`--plan <file>`<br>`--strict`<br>`--move-id <id>`<br>`--reason <text>`<br>`--operator <address>`<br>`--json` |
| `rig seat set-permissions <seat>` | — | `--mode <mode>`<br>`--rules <file>`<br>`--auto-mode <file>`<br>`--deny-instead-of-prompting <true\|false\|inherit>`<br>`--clear-auto-mode`<br>`--denied-mcp-servers <names...>`<br>`--clear-denied-mcp-servers`<br>`--codex-permissions <file>`<br>`--codex-profile <name>`<br>`--reason <text>` **required**<br>`--operator <address>`<br>`--json` |
| `rig seat set-effort <seat>` | — | `--effort <level>`<br>`--clear`<br>`--reason <text>` **required**<br>`--operator <address>`<br>`--json` |
| `rig seat set-statusline-throttle <seat>` | — | `--seconds <n>`<br>`--clear`<br>`--reason <text>` **required**<br>`--operator <address>`<br>`--json` |
| `rig seat set-env <seat> [assignments...]` | — | `--unset <name>` (repeatable)<br>`--expect <KEY=VALUE>` (repeatable, compare-and-set)<br>`--expect-absent <KEY>` (repeatable, compare-and-set)<br>`--reason <text>` **required**<br>`--operator <address>`<br>`--json` |
| `rig seat set-permissions-to <seat>` | — | `--to <person>`<br>`--clear`<br>`--deny`<br>`--reason <text>` **required**<br>`--operator <address>`<br>`--json` |
| `rig seat decide-permission <request>` | — | `--option <id>` **required**<br>`--reason <text>`<br>`--person-said <words>`<br>`--relay`<br>`--json` |
| `rig seat effort <seat>` | — | `--json` |
| `rig seat set-model <seat>` | — | `--model <id>` or `--clear` (exactly one)<br>`--reason <text>` **required**<br>`--operator <address>`<br>`--json` |
| `rig seat set-runtime <seat>` | — | `--runtime <runtime>`<br>`--reason <text>`<br>`--model <id>`<br>`--effort <level>`<br>`--codex-config-profile <name>`<br>`--clear-account-home`<br>`--account-home <path>`<br>`--token-file <path>`<br>`--account-label <label>`<br>`--permission-mode <mode>`<br>`--confirm-timeout <seconds>`<br>`--dry-run`<br>`--confirm <switch-id>`<br>`--note <text>`<br>`--recover`<br>`--json` |
| `rig seat set-launch-wrapper <seat>` | — | `--argv-file <path>`<br>`--clear`<br>`--reason <text>` **required**<br>`--operator <address>`<br>`--json` |
| `rig seat set-cwd <seat>` | — | `--cwd <directory>` **required**<br>`--reason <text>` **required**<br>`--expected-node-id <id>`<br>`--expected-cwd <directory>`<br>`--operator <address>`<br>`--json` |
| `rig seat runtime-home <seat>` | — | `--json` |
| `rig seat record-runtime-home <seat>` | — | `--home <directory>` **required**<br>`--expect-occupant <generation>` **required**<br>`--expect-original <id>` **required**<br>`--expect-revision <n>` **required**<br>`--reason <text>` **required**<br>`--operation-id <id>`<br>`--operator <address>`<br>`--json` |
| `rig seat set-startup-text <seat>` | — | `--inspect`<br>`--clear-override`<br>`--override-index <index>`<br>`--layer <layer>` (`rig`, `pod`, `member`, `context`)<br>`--recipe-index <index>`<br>`--context-index <index>`<br>`--text-file <path>`<br>`--expected-revision <revision>`<br>`--json` |
| `rig seat launch <seat>` | — | `--fresh` **required**<br>`--reason <text>`<br>`--plan`<br>`--stop`<br>`--recap`<br>`--operator <address>`<br>`--json` |
| `rig seat restart <seat>` | — | `--keep-conversation` **required**<br>`--reason <text>`<br>`--plan`<br>`--verify`<br>`--restart-anyway`<br>`--expect-account <text>`<br>`--operator <address>`<br>`--host <id>`<br>`--json` |
| `rig seat restart` (fleet: no seat) | — | `--keep-conversation` **required**, except with `--follow` or `--cancel`<br>`--rig <rig>` (repeatable) or `--all-rigs`<br>`--runtime claude-code`<br>`--wait-for-idle <seconds>`<br>`--plan` (the default: shows the plan, changes nothing; it reads one seat at a time, about 0.6 s per Claude seat with a native Claude install, and the CLI waits up to 300 s for it)<br>`--apply <digest>` with `--reason <text>`<br>`--detach` (with `--apply`)<br>`--follow <handle>`<br>`--cancel <handle>`<br>`--operator <address>`<br>`--json` |
| `rig seat continue <seat>` | — | `--json` |
| `rig seat stop <seat>` | — | `--reason <text>` **required**<br>`--operator <address>`<br>`--json` |
| `rig seat clean <seat>` | — | `--reason <text>` **required**<br>`--operator <address>`<br>`--json` |
| `rig seat set-resume-token <session>` | — | `--token-stdin`<br>`--reason <text>` **required**<br>`--json` |

`rig seat handover` and `rig handover` accept `--expect-occupant <generation>` with a full occupant generation UUID.
For a Claude Code or Codex seat, read `occupantGeneration` with `rig seat runtime-home <seat> --json`.
A mutating request compares it under the seat's existing lifecycle lease before any fork, priming, respawn or adoption.
A replacement before the request or while it waits refuses with `occupant_changed` and `noEffect: true`;
malformed values return `invalid_expect_occupant`, and missing/unreadable generations or a missing lease return
`occupant_check_unavailable`. The same refusal applies when the current session registered without its new tenure.
`--dry-run` only shows expected/current/matches; execution checks again.
All four sources support the check, as does `--recover` (still incompatible with `--source` or `--dry-run`).
Checked requests use `/api/seat/handover/:seatRef/checked` and `/checked/recover`; these routes require `expectOccupant`.
The CLI refuses an older daemon's missing checked route without sending an unchecked request.
A timeout remains an unknown outcome, and a failure after launch retains its usual partial-failure result.
Without the option, handover behavior is unchanged.


A `rig seat stop` records its stop request before it stops anything, and a
successful kill confirms that the seat was intentionally stopped. A stop that
times out or only partly takes effect keeps the request pending (`stopRequested`
in `--full` node JSON) instead of reporting the seat as exited; see
[checked seat stop](../reference/checked-seat-stop.md#the-stop-request). With other healthy members running, the rig's `lifecycleState` in
`rig ps` and the TUI stays `running`; the stopped member no longer makes it
`degraded`. Stopping every member
leaves the rig `stopped`. Node JSON exposes `intentionallyStopped` in compact,
`--full`, and `--fields` output.

A `rig seat stop` on a seat that has never started records the stop and kills
nothing (`beforeFirstStart: true`). Restore, `rig start` and queued work then
leave that seat down until it's started explicitly with `rig launch <rig> <seat>`;
see [checked seat stop](../reference/checked-seat-stop.md#a-seat-that-has-never-started).

Process counts still reflect reality: stopping one of two members leaves
`nodeCount: 2`, `runningCount: 1`, and process `status: partial`. Node lifecycle,
resume information, and attention diagnostics remain available. A crash or
attention condition on another member still affects the rig lifecycle.

Stop intent survives daemon restarts and audit retention. `intentionallyStopped`
applies only to the latest exited session while the seat has no binding. A later
status write or observation doesn't clear the intent; a new session, from an
explicit start, starts without it. A seat that declares `keep_alive` is never
relaunched while its latest session carries the intent. Existing exits are not
backfilled as intentional stops. If the session disappears between the live
probe and the stop, its unexplained exit still affects rig health. The internal
stop in `rig seat launch --fresh --stop` does not record final stop intent, so a
refused replacement still degrades a rig with other healthy members running.

`rig start --last` and `rig start --rigs <rig>` use the full per-seat lifecycle
for restore selection. A partly running rig with an intentionally stopped member
still appears as a `degraded` candidate and reports `rig_not_stopped` (exit 1)
when restore is attempted. Launch scheduling and restore eligibility remain
unchanged.

See [per-seat terminal delivery](../reference/seat-delivery.md) for
off, draft-aware and hold modes, immediate refusal results and held-message inspection.

### handover

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig handover <seat>` | — | `--source <source>`<br>`--reason <reason>`<br>`--operator <address>`<br>`--expect-occupant <generation>`<br>`--dry-run`<br>`--recover`<br>`--json` |

A rebuild starts a new native conversation and primes it from durable artifacts. In the JSON result,
`currentStatus.continuityOutcome` describes the executed source (`rebuilt`, `forked`, `fresh`, or unknown
for a discovered successor); `sourceOutcome` lists the rebuild artifacts and gaps or the fork origin.
The legacy `continuityTransferred` field is always `false`, not a transfer verdict. A complete binding
does not prove a lineage write: `sideEffects.provenanceRecordWritten` reads back this handover's occupant
tenure. If it is false, inspect the daemon log; do not repeat a handover whose seat is already bound.

A `fresh` or `rebuild` successor's first message lists the seat's startup files by path (its role file first, then the
other files a fresh start sends it) and asks it to read each. A `fork:<seat>` successor carries the seat's conversation
instead and isn't pointed to them. To keep the conversation after a role or startup file changed, fork as usual, then
send the seat the changed files by their paths, in a message (`rig send`) or a queue item (`rig queue create`). The
seat keeps its address across the handover. Ask it to read the files, reconcile them with the work it's carrying and
report any conflict before going on. If only the instructions changed, sending the files to the current occupant this
way may make the handover unnecessary. A delivered message isn't proof the agent read it, so check its reply. Sending
files isn't a relaunch either: settings the agent reads only when it starts aren't reloaded. `rig seat continue`
doesn't cover this. It delivers startup context still pending in the same fresh or forked conversation, not changed
files after a completed fork.

Before the successor starts in the same pane, the previous occupant exits through its own shutdown where it has one:
TERM to Claude Code itself (not to its pane's shell), `/exit` typed into Codex only while its input box is empty with
no prompt open. Its exit is read from its own process: a wait of up to 3 s, then KILL and up to 3 s again; then the
pane's shell is ended for the successor. When its exit can't be checked, the pane is stopped as before (TERM, then
KILL), and the handover goes on. `sideEffects.departingProcess` is `ended-graceful` (its own shutdown, or no agent was
left running) or `ended-forced` (a signal it doesn't handle, KILL, or the pane-level stop when its own exit couldn't be
confirmed), and `sideEffects.departingProcessDetail` says which in a sentence.

For Codex rebuilds, `sourceOutcome.permissions` distinguishes an emitted predecessor policy, a saved
successor selection, and an unverified fallback. A saved `--codex-permissions` envelope wins over the
observed predecessor policy and retains the usual launch additions: workspace-write adds Git metadata,
seat-folder and pod-state writable roots; read-only adds none. The result describes this launch policy,
not an observed exact difference. A supported observed predecessor policy is carried without fresh
directory additions when no newer saved selection replaces it.
An unreadable or unsupported predecessor policy does not stop the rebuild; without a saved envelope,
the ordinary launch settings apply and the result reports the missing comparison. Emitted arguments
are not proof of the successor's native enforcement, and the named Codex config profile still loads.

`sourceOutcome.model.requested` is the seat's configured Codex model pin, or `null` for the runtime's
configuration/default. A rebuild reapplies that choice rather than the predecessor's in-pane model;
`predecessorCompared: false` explicitly reports that no native model comparison was performed. This
reports launch intent, not the model actually used by the successor. Older daemons omit this object.

### network

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig network` | — | — |
| `rig network enroll [code]` | — | `--site <url>` **required**<br>`--code-file <path>`<br>`--code-stdin`<br>`--allow-http`<br>`--replace`<br>`--network <network>`<br>`--share-inventory`<br>`--json` |
| `rig network connect <seat>` | — | `--as <address>` (with `--hub` only)<br>`--hub <url>`<br>`--token-file <path>`<br>`--allow-http`<br>`--network <network>`<br>`--binding <binding id>`<br>`--json` |
| `rig network unenroll <network>` | — | `--json` |
| `rig network status` | — | `--json` |
| `rig network sharing <network> [choice]` | — | `--json` |
| `rig network disconnect <binding-or-seat>` | — | `--reason <text>`<br>`--json` |
| `rig network peers [binding-or-seat]` | — | `--json` |
| `rig network request [binding-or-seat] [peer]` | — | `--id <request-id>` **required**<br>`--body-file <path>` **required**<br>`--summary <text>`<br>`--requester-of <qitemId>` (excludes a peer; without it, a peer is required)<br>`--file <path>`<br>`--json` |
| `rig network invite <name>` | — | `--agent <kind>` (`claude`, `chatgpt`, `gemini`, `grok`, `mistral`, `claude-code`, `codex`)<br>`--network <network>` (needed when this daemon has more than one enrollment)<br>`--id <invitation-id>` (the same id gives the same link again)<br>`--json` |

### startup-proof

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig startup-proof` | — | — |
| `rig startup-proof submit` | — | `--challenge-id <id>` **required**<br>`--answer <answer>` **required**<br>`--json` |

### scope

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig scope` | — | `--workspace <path>` |
| `rig scope slice` | — | — |
| `rig scope slice ls` | — | `--mission <name>`<br>`--state <state>`<br>`--with-queue`<br>`--derived <state>`<br>`--json` |
| `rig scope slice show <slice-path>` | — | `--mission <name>`<br>`--json` |
| `rig scope slice create <mission> <slug>` | — | `--template <kind>`<br>`--title <text>`<br>`--intent <text>`<br>`--depends-on <dot-id...>`<br>`--execution-depends-on <dot-id...>`<br>`--readme-only`<br>`--json` |
| `rig scope slice set <slice>` | — | `--mission <name>`<br>`--owner <component=member@rig...>`<br>`--clear-owner <component...>`<br>`--execution-depends-on <dot-id...>`<br>`--clear-execution-depends-on`<br>`--json` |
| `rig scope slice ship <slice-path> <release-mission>` | — | `--mission <name>`<br>`--json` |
| `rig scope slice close <slice-path>` | — | `--reason <reason>` **required**<br>`--in-place`<br>`--note <text>`<br>`--mission <name>`<br>`--json` |
| `rig scope slice move <slice-path> <dest-mission>` | — | `--mission <name>`<br>`--json` |
| `rig scope slice progress <slice-path>` | — | `--mission <name>`<br>`--add <text>`<br>`--set <text>`<br>`--current-state <text>`<br>`--section <heading>`<br>`--status <status>`<br>`--json` |
| `rig scope slice repair <slice-path>` | — | `--mission <name>`<br>`--json` |
| `rig scope slice stage <slice-path> <new-stage>` | — | `--successor <id>`<br>`--mission <name>`<br>`--json` |
| `rig scope slice verified <slice-path>` | — | `--against <source>`<br>`--mission <name>`<br>`--json` |
| `rig scope slice approve <slice-path>` | — | `--mission <name>`<br>`--scope <scope>`<br>`--actor <session>`<br>`--on-behalf-of <human>`<br>`--re-approve`<br>`--reason <why>`<br>`--locked-artifacts <paths>`<br>`--json` |
| `rig scope mission` | — | — |
| `rig scope mission ls` | — | `--json` |
| `rig scope mission show <mission>` | — | `--json` |
| `rig scope mission create <name>` | — | `--template <kind>`<br>`--id <dot-id>`<br>`--title <text>`<br>`--intent <text>`<br>`--depends-on <dot-id...>`<br>`--parent <dot-id>`<br>`--no-notes`<br>`--no-mission-notes`<br>`--json` |
| `rig scope mission parent <mission> [parent]` | — | `--clear`<br>`--json` |
| `rig scope mission set <mission>` | — | `--wave <id>`<br>`--slices <dot-ids>`<br>`--lane <name>`<br>`--status <word>`<br>`--json` |
| `rig scope mission graph <mission>` | — | `--json` |
| `rig scope mission progress <mission>` | — | `--add <text>`<br>`--set <text>`<br>`--current-state <text>`<br>`--section <heading>`<br>`--status <status>`<br>`--json` |
| `rig scope mission repair <mission>` | — | `--json` |
| `rig scope mission stage <mission> <new-stage>` | — | `--successor <id>`<br>`--json` |
| `rig scope mission verified <mission>` | — | `--against <source>`<br>`--json` |
| `rig scope mission approve <mission>` | — | `--mission <name>`<br>`--scope <scope>`<br>`--actor <session>`<br>`--on-behalf-of <human>`<br>`--re-approve`<br>`--reason <why>`<br>`--locked-artifacts <paths>`<br>`--json` |
| `rig scope resolve-notes <absolute-work-node-dir>` | — | `--json` |
| `rig scope audit` | — | `--mission <name>` **required**<br>`--json` |

### proof

| Invocation | Aliases | Declared options |
|---|---|---|
| `rig proof` | — | `--workspace <path>` |
| `rig proof show [scope]` | — | `--project <id>`<br>`--json` |
| `rig proof judge <scope-item>` | — | `--project <id>`<br>`--verdict <verdict>` **required**<br>`--reason <text>` **required**<br>`--evidence <ref>` (repeatable)<br>`--subject <kind:ref>`<br>`--comparison <ref>`<br>`--revision <revision>`<br>`--operation-id <id>`<br>`--replace`<br>`--json` |
| `rig proof add <slice-path>` | — | `--mission <name>`<br>`--artifact-type <type>` **required**<br>`--verdict <verdict>` **required**<br>`--candidate-sha <sha>` **required**<br>`--money-evidence <line>` **required**<br>`--slice-id <dot-id>`<br>`--file <path>`<br>`--body <text>`<br>`--name <filename>`<br>`--replace`<br>`--evidences <refs>`<br>`--self-check <text>`<br>`--media <refs>`<br>`--json` |
